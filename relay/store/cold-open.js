"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { fileStamp, sameVersion, isUnsupportedDirSyncError } = require("./pressure");
const { PREWARM_CHUNK } = require("./codec");

// Only the files contributing to this scan. Listing the directory on every
// chunk would also revisit all the user's other conversations.
function currentFiles({ active, sealed }) {
  if (active.exists ? !sameVersion(active.stamp, fileStamp(active.file)) : fs.existsSync(active.file)) return false;
  return sealed.every(part => sameVersion(part.stamp, fileStamp(part.file)));
}

function current(job) {
  return !job.cancelled && currentFiles(job.layout);
}

// Reset uses this layout even before the live placeholder has a single
// message. Advance it in the same turn as our own rename or append.
function trackWrite(job) {
  const { staging, layout } = job;
  layout.active.stamp = staging._fileStamp;
  layout.active.exists = !!staging._fileStamp;
  layout.active.size = staging._fileStamp?.size || 0;
  layout.sealed = staging.segs;
  layout.sealedBytes = staging.sealedBytes;
  layout.total = layout.sealedBytes + layout.active.size;
}

// A checkpoint in the middle of a segment omits its prefix line count.
// Full scans already counted the events, so normally no reads are needed.
async function countEvents(handle, job, size) {
  const buf = Buffer.allocUnsafe(PREWARM_CHUNK);
  let count = 0;
  for (let pos = 0; pos < size && !job.cancelled;) {
    const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, size - pos), pos);
    if (!bytesRead) throw new Error("Short read while counting segment events");
    for (let i = 0; i < bytesRead; i++) if (buf[i] === 10) count++;
    pos += bytesRead;
  }
  return count;
}

async function syncTranscript(room, job, sealing = false) {
  const expected = room._fileStamp;
  const handle = await fs.promises.open(room.file, "r+");
  try {
    if (job?.cancelled || !sameVersion(expected, fileStamp(handle.fd))) return false;
    if (sealing && room._segLines < 0) room._segLines = await countEvents(handle, job, room._fileStamp.size);
    if (job?.cancelled) return false;
    await handle.sync();
    return true;
  } finally { await handle.close(); }
}

async function syncDirectory(store, room, currentRoom = () => true) {
  try {
    const handle = await fs.promises.open(room.dir, "r");
    try { await handle.sync(); }
    finally { await handle.close(); }
    if (currentRoom()) store._noteDirSync(room, true);
    return true;
  } catch (error) {
    store._warnDirSync(room.dir, error);
    if (currentRoom()) {
      if (isUnsupportedDirSyncError(error)) room._dirSyncUnsupported = true;
      store._noteDirSync(room, false);
    }
    return isUnsupportedDirSyncError(error);
  }
}

// The final version check and rename must not yield. A reset or deletion
// during either write must never put an obsolete sidecar back on disk.
async function publish(store, job, file, doc) {
  const tmp = file + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp";
  const handle = await fs.promises.open(tmp, "wx", 0o600);
  let installed = false;
  try {
    try {
      if (job.cancelled) return false;
      const text = JSON.stringify(doc) + "\n";
      await handle.writeFile(text);
      if ((await handle.stat()).size !== Buffer.byteLength(text)) throw new Error("Incomplete history metadata");
      await handle.sync();
    } finally { await handle.close(); }
    if (!current(job)) return false;
    fs.renameSync(tmp, file);
    installed = true;
    return await syncDirectory(store, job.staging);
  } finally {
    if (!installed) {
      try { await fs.promises.unlink(tmp); }
      catch (error) { if (error.code !== "ENOENT") console.warn("[store] temporary index cleanup failed:", job.id, error.message); }
    }
  }
}

// Until settlement, user writes stay on the live placeholder. Only the
// scan owns this staging room. Its optional restart data follows the same
// persistence order as synchronous writes, with asynchronous fsyncs.
async function saveOpenMetadata(store, job) {
  const room = job.staging;
  if (store._closing || room._indexFailed || room.indexPartial) return;
  const force = job.base.kind === "none" || !store.rooms.has(job.id);
  const started = Date.now();
  try {
    const data = store._needsCheckpoint(room, force ? { minBytes: 0 } : undefined) && store._checkpointData(room);
    const size = room._fileStamp?.size;
    if (data && store.segmentMaxBytes > 0 && size > 0 && size + data.lineBuf.length > store.segmentMaxBytes) {
      if (!await syncTranscript(room, job, true) || !current(job)) return;
      const plan = store._planSegment(room, size);
      if (!plan) return;
      if (plan.first) {
        const doc = store._manifestDocument(plan.first);
        if (!doc || !await publish(store, job, store._manifestFile(room.id, room.dir), doc) || !current(job)) return;
      }
      if (!store._moveSegment(room, plan)) return;
      trackWrite(job);
      room._captureFilled = !plan.first;
      await syncDirectory(store, room);
      if (!current(job)) return;
    }
    if (room._captureFilled) {
      const doc = store._manifestDocument(room);
      if (doc) await publish(store, job, store._manifestFile(room.id, room.dir), doc);
      room._captureFilled = false;
      if (!current(job)) return;
    }
    if (!data) return;
    const pointer = store._appendCheckpoint(room, data);
    trackWrite(job);
    if (!pointer || !await syncTranscript(room, job) || !current(job)) return;
    if (await publish(store, job, store._ckptFile(room.id, room.dir), pointer)) {
      store._acceptCheckpoint(room, pointer, started);
    }
  } catch (error) {
    if (!job.cancelled) console.warn("[store] cold index metadata unavailable (can rescan):", job.id, error.message);
  }
}

// Replayed records are already appended and visible to other callers.
// A later synchronous flush, reset or drop may finish before our sync.
// Never clear its dirty flag or retry the bytes as another append.
async function syncReplayed(store, room) {
  const expected = room._fileStamp;
  const owns = () => store.rooms.get(room.id) === room && room._fileStamp === expected;
  try {
    const synced = await syncTranscript(room);
    if (!owns() || !room._unsynced) return;
    if (!synced || !sameVersion(expected, fileStamp(room.file))) throw new Error("Transcript changed during sync");
    room._unsynced = false;
    if (!room.dirSynced && !room._dirSyncUnsupported) await syncDirectory(store, room, owns);
    if (owns()) store._budget.update(room);
  } catch (error) {
    if (!owns() || !room._unsynced || room._writeFailures) return;
    console.warn("[store] could not sync replayed messages:", room.id, error.message);
    clearTimeout(room.timer);
    room._syncPending = true;
    store._retryLater(room, !sameVersion(expected, fileStamp(room.file)));
  }
}

module.exports = { currentFiles, saveOpenMetadata, syncReplayed };
