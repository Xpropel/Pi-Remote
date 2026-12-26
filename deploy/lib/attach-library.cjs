"use strict";

// Directory observations are evidence of absence only when complete. Do
// not forget a published id if the drive, a directory or a file vanished
// during a scan, or when the socket closed before the frame was queued.
const { randomBytes } = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { readLibraryPreview, sessionIdFromFileName } = require("../session-library.cjs");
const history = require("./session-folders.cjs");
const { fallbackManifestRow } = require("./attach-launch.cjs");
const { ARCHIVE_RESEND_MS } = require("./attach-env.cjs");

const ARCHIVE_LIMIT = 200; // Matches relay/sessionArchive.js.
const PAGE_BYTES = 768 * 1024;
const stamp = st => [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join("/");
const active = (ctl, op) => ctl.authed && ctl.libraryScan === op && ctl.ws === op.socket;

function cancelLibrary(ctl) {
  ctl.archiveRun = null;
  ctl.libraryScan = null;
  ctl.pendingLibraryAck = null;
  clearTimeout(ctl.archiveTimer);
  ctl.archiveTimer = null;
}

const wireBytes = value => Buffer.byteLength(JSON.stringify(value));
const pageBytes = ctl => Math.min(PAGE_BYTES, ctl.manifestBatch?.pageBytes || PAGE_BYTES);

// Under a small socket budget only a display title may be shortened.
// Never split a character, path, ID, message or sealed envelope. The
// original file and the locally cached metadata stay untouched.
function fitTitle(row, limit) {
  if (wireBytes(row) <= limit) return row;
  if (typeof row.name !== "string" || !row.name) return null;
  const chars = Array.from(row.name);
  const copy = { ...row, name: "…" };
  if (wireBytes(copy) > limit) return null;
  let low = 0, high = chars.length;
  while (low + 1 < high) {
    const mid = Math.floor((low + high) / 2);
    copy.name = chars.slice(0, mid).join("") + "…";
    if (wireBytes(copy) <= limit) low = mid;
    else high = mid;
  }
  return { ...copy, name: chars.slice(0, low).join("") + "…" };
}

function sendUpdate(ctl, row, discoveryRoot) {
  const frame = {
    type: "session_manifest", deviceId: ctl.deviceId, full: false, updatedAt: Date.now(), sessions: [],
    ...(discoveryRoot ? { discovered: true, root: discoveryRoot } : {}),
  };
  const fitted = fitTitle(row, pageBytes(ctl) - wireBytes(frame));
  if (!fitted) return false;
  frame.sessions.push(fitted);
  return ctl.send(frame);
}

function sendArchiveBody(ctl, archive, previewId) {
  const frame = { type: "session_archive", deviceId: ctl.deviceId, previewId, session: null };
  const limit = pageBytes(ctl) - wireBytes(frame) + 4; // replace "null" with the object
  const body = ctl.archiveWire(archive, limit);
  if (wireBytes(body) > limit || (archive.messages?.length && body.omitted >= archive.messages.length + (archive.omitted || 0))) {
    return "payload_too_large";
  }
  frame.session = body;
  if (!ctl.send(frame)) return "server_error";
  ctl.archiveSentAt.set(String(archive.id), Date.now());
  return null;
}

// Keep only metadata for deferred work. Never retain a whole library of
// prompts/answers or send a stale copy after a rename, delete or reconnect.
async function sendArchive(ctl, record, read) {
  if (ctl.publishedFiles.get(record.file) !== record || !record.stamp) return false;
  try {
    if (stamp(fs.statSync(record.file)) !== record.stamp) return false;
    const socket = ctl.ws;
    const current = () => ctl.authed && socket === ctl.ws && ctl.publishedFiles.get(record.file) === record &&
      (!read || ctl.previewReads.get(record.id) === read);
    const archive = await readLibraryPreview(record.file, current);
    if (!current()) return false;
    if (archive.id !== record.id || stamp(fs.statSync(record.file)) !== record.stamp) return false;
    const code = sendArchiveBody(ctl, archive, read?.previewId);
    if (read) read.code = code;
    return !code;
  } catch { return false; }
}

function replay(ctl, records, socket) {
  clearTimeout(ctl.archiveTimer);
  const queue = records.filter(row => row.stamp).sort((a, b) => b.mtime - a.mtime).slice(0, ARCHIVE_LIMIT).reverse();
  let position = 0;
  let sent = 0;
  const run = ctl.archiveRun = Symbol();
  async function step() {
    ctl.archiveTimer = null;
    if (!ctl.authed || ctl.ws !== socket) return;
    if (position === queue.length) {
      ctl.writeOut("Synced " + records.length + " local session(s), " + sent + " previews");
      return;
    }
    if (await sendArchive(ctl, queue[position++])) sent++;
    if (run !== ctl.archiveRun || !ctl.authed || ctl.ws !== socket) return;
    ctl.archiveTimer = setTimeout(step, 30);
    ctl.archiveTimer.unref?.();
  }
  step();
}

function remember(ctl, record) {
  const prior = ctl.publishedPaths.get(record.id);
  if (prior && prior !== record.file && ctl.publishedFiles.get(prior)?.id === record.id) ctl.publishedFiles.delete(prior);
  ctl.publishedPaths.set(record.id, record.file);
  ctl.publishedFiles.set(record.file, record);
  ctl.publishedIds.add(record.id);
  ctl.publishedMtimes.set(record.id, record.mtime);
}

function forget(ctl, id) {
  ctl.publishedIds.delete(id);
  ctl.publishedMtimes.delete(id);
  const file = ctl.publishedPaths.get(id);
  if (ctl.publishedFiles.get(file)?.id === id) ctl.publishedFiles.delete(file);
  ctl.publishedPaths.delete(id);
  ctl.archiveSentAt.delete(id);
}

function sendRemoved(ctl, ids, origin) {
  const gone = [...new Set(ids.filter(Boolean))];
  for (let offset = 0; offset < gone.length;) {
    const frame = {
      type: "session_manifest", deviceId: ctl.deviceId, full: false, updatedAt: Date.now(), sessions: [], removed: [],
    };
    let bytes = wireBytes(frame);
    while (offset < gone.length && frame.removed.length < 200) {
      const id = gone[offset];
      bytes += wireBytes(id) + (frame.removed.length ? 1 : 0);
      if (bytes > pageBytes(ctl)) break;
      frame.removed.push(id);
      offset++;
    }
    if (!frame.removed.length || !ctl.send(frame)) return false;
    for (const id of frame.removed) {
      if (ctl.libraryScan && ctl.libraryScan !== origin) ctl.libraryScan.changed.add(id);
      forget(ctl, id);
    }
  }
  return true;
}

function sendFull(ctl, op, records, incomplete) {
  const policy = ctl.manifestBatch;
  const base = {
    type: "session_manifest", deviceId: ctl.deviceId, scope: "device", root: op.root,
    full: true, updatedAt: Date.now(), ...(policy ? { coverage: op.coverage } : {}),
  };
  const id = policy && randomBytes(16).toString("hex");
  // Reserve the entire envelope, including the optional repair receipt.
  const header = policy ? Buffer.byteLength(JSON.stringify({
    ...base, truncated: true, sessions: [], resyncId: op.resyncId,
    batch: { id, index: policy.maxParts, count: policy.maxParts, total: records.length },
  })) : 0;
  const limit = pageBytes(ctl) - header;
  if (limit < 1) return false;
  const pages = [[]];
  let bytes = 0;
  let totalBytes = 0;
  for (const record of records) {
    const row = fitTitle(record.row, limit - 1);
    if (!row) { incomplete = true; continue; }
    const size = wireBytes(row) + 1;
    if (bytes + size > limit) { pages.push([]); bytes = 0; }
    pages.at(-1).push({ record, row });
    bytes += size;
    totalBytes += size;
  }
  const truncated = incomplete || pages.length > 1 ||
    (!policy && (op.coverage === "listed" || op.coverage === "flat"));
  // An incomplete observation, an unusually large scan or an older
  // server stays on the non-destructive, upsert-only path.
  const batch = !incomplete && op.root && policy && pages.length > 1 &&
    pages.length <= policy.maxParts && records.length <= policy.maxRows &&
    totalBytes + pages.length * header <= policy.maxBytes &&
    records.every(record => /^[A-Za-z0-9._-]{1,128}$/.test(record.id) && record.id !== "." && record.id !== "..");
  for (const [index, page] of pages.entries()) {
    if (!ctl.send({
      ...base, ...(truncated ? { truncated: true } : {}),
      ...(batch ? { batch: { id, index, count: pages.length, total: records.length } } : {}),
      ...(op.resyncId && !incomplete && index === pages.length - 1 ? { resyncId: op.resyncId } : {}),
      sessions: page.map(r => r.row),
    })) return false;
    if (!batch) for (const { record } of page) remember(ctl, record);
  }
  // Interrupted uploads have no published rows at the relay.
  if (batch) {
    for (const record of records) remember(ctl, record);
    op.batched = true;
    ctl.pendingLibraryAck = { id, socket: op.socket, checkMissing: op.checkMissing };
  }
  op.partial = incomplete || !!(policy && pages.length > 1 && !batch);
  return true;
}

async function scan(ctl, op, full) {
  let incomplete = false;
  const scope = history.folders(ctl);
  op.root = scope.root;
  op.coverage = history.coverage(scope);
  const files = history.files(scope, () => { incomplete = true; });
  const online = new Set((ctl.onlineRooms || []).map(room => String(room.id)));
  const seen = new Map();
  let slice = performance.now();
  for (const file of files) {
    if (performance.now() - slice >= 7) {
      await yieldTurn();
      if (!active(ctl, op)) return;
      slice = performance.now();
    }
    const prior = ctl.publishedFiles.get(file);
    let id = prior?.id || sessionIdFromFileName(file);
    let record;
    let st;
    const owners = scope.flat.get(path.dirname(file));
    let project;
    try {
      st = fs.lstatSync(file);
      if (!st.isFile()) throw new Error("Session file is not a regular file");
      const unchanged = stamp(st) === prior?.stamp;
      if (owners !== undefined) {
        project = (unchanged && prior?.project) || history.projectOf(file, scope);
        if (!project || (owners && !owners.has(project))) {
          // The directory can contain non-Pi JSONL files. An unrelated
          // file must not block deletion notices for every other session.
          // An unreadable known file is never proof of deletion.
          if (full && (project !== null || prior || ctl.publishedIds.has(id))) incomplete = true;
          if (id && (prior || ctl.publishedIds.has(id))) seen.set(id, null);
          continue;
        }
      }
      if (!full && (unchanged || online.has(id))) {
        record = prior || { file, id, live: true };
      } else {
        const archive = await readLibraryPreview(file, () => active(ctl, op));
        if (!archive.id || stamp(fs.statSync(file)) !== stamp(st)) throw new Error("Session file changed while reading");
        id = archive.id;
        // Break references from short previews to the full message strings.
        const row = JSON.parse(JSON.stringify(ctl.manifestWire(archive)));
        // Only a header/filename pair verified against this workspace
        // can restore a session from a project-specific history folder.
        if (owners && project && ctl.manifestBatch) row.projectFile = true;
        if (!full) delete row.active;
        else if (online.has(id)) row.active = true;
        record = { id, file, stamp: stamp(st), mtime: st.mtimeMs, row, project };
      }
    } catch {
      if (!active(ctl, op)) return;
      incomplete = true;
      if (owners !== undefined && !prior) continue;
      // Keep known metadata intact. Retry reading on the next pass even
      // if the file's mtime did not change.
      if (!id) continue;
      const mtime = st?.mtimeMs || prior?.mtime || 0;
      record = { file, id, mtime, row: fallbackManifestRow(file, id, mtime) };
    }
    if (seen.has(id)) {
      // Two files have the same Pi identity. Picking one by directory
      // order would let an operation on one file affect the other.
      incomplete = true;
      seen.set(id, null);
    } else seen.set(id, record);
  }
  if (!active(ctl, op)) return;
  const updates = [...seen.values()].filter(r => r && !r.live && !op.changed.has(r.id));
  incomplete ||= op.changed.size > 0;
  const missing = [];
  const observedFiles = new Map(updates.filter(record => record.stamp).map(record => [record.file, record]));
  if (!incomplete) for (const id of ctl.publishedIds) {
    if (seen.has(id) || online.has(id)) continue;
    const file = ctl.publishedPaths.get(id);
    const record = ctl.publishedFiles.get(file);
    if (!history.covers(scope, record)) {
      // Stop serving an old path as soon as it leaves the allowed set.
      // The existing relay copy is not evidence of a local file deletion.
      forget(ctl, id);
      continue;
    }
    // A replacement with a different verified Pi header is a new
    // identity at this path. A file recreated after the read, however,
    // must wait for a fresh observation before retiring the old ID.
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      const replacement = observedFiles.get(file);
      if (stat && (!stat.isFile() || replacement?.id === id || replacement?.stamp !== stamp(stat))) {
        incomplete = true;
        break;
      }
    } catch { incomplete = true; break; }
    missing.push(id);
  }
  op.checkMissing = missing.length > 0;
  if (full) {
    if (!sendFull(ctl, op, updates, incomplete)) return;
    incomplete ||= op.partial;
    if (!op.resyncId && (!ctl.previewOnDemand || ctl.legacyPreviews)) replay(ctl, updates, op.socket);
  } else {
    for (const record of updates) {
      if (!record.stamp || record === ctl.publishedFiles.get(record.file)) continue;
      if (performance.now() - slice >= 7) {
        await yieldTurn();
        if (!active(ctl, op)) return;
        slice = performance.now();
      }
      const { id } = record;
      if (op.changed.has(id)) continue;
      const known = ctl.publishedIds.has(id);
      if (!sendUpdate(ctl, record.row, !known && op.root)) { incomplete = true; continue; }
      remember(ctl, record);
      const last = ctl.archiveSentAt.get(id) || 0;
      if ((!ctl.previewOnDemand || ctl.legacyPreviews) && (!known || Date.now() - last >= ARCHIVE_RESEND_MS)) await sendArchive(ctl, record);
    }
  }
  if (!op.batched && !incomplete && missing.length && !op.changed.size) sendRemoved(ctl, missing, op);
  if (incomplete && !ctl.libraryIncomplete) ctl.writeOut("Some session files could not be verified. Keeping earlier entries until a complete scan succeeds.");
  ctl.libraryIncomplete = incomplete;
}

function runScan(ctl, full, resyncId) {
  if (!ctl.authed || !ctl.deviceId) return;
  if (!full && ctl.libraryScan) return ctl.libraryScan.promise;
  // A lost commit receipt must not let the next ordinary rescan bypass
  // the batch. Repeat observation instead of replaying a delete list.
  if (ctl.pendingLibraryAck) full = true;
  if (full) cancelLibrary(ctl);
  const op = { socket: ctl.ws, root: null, changed: new Set(), resyncId };
  ctl.libraryScan = op;
  op.promise = scan(ctl, op, full).catch(error => {
    if (!ctl.libraryIncomplete) ctl.writeOut("Could not verify the local session directory. Keeping earlier entries. " + (error.code || ""));
    ctl.libraryIncomplete = true;
  }).finally(() => {
    if (ctl.libraryScan === op) ctl.libraryScan = null;
  });
  return op.promise;
}

function confirmed(ctl, frame) {
  const pending = ctl.pendingLibraryAck;
  if (!pending || pending.socket !== ctl.ws || frame.deviceId !== ctl.deviceId || frame.batchId !== pending.id) return;
  ctl.pendingLibraryAck = null;
  // A custom folder can be outside the primary root. Re-check both
  // scope and absence after the relay has accepted every page.
  if (pending.checkMissing) void runScan(ctl, false);
}

// Use only paths selected by our scan. A viewer never supplies a file
// path and cannot cause the device to start a session to obtain a preview.
function preview(ctl, frame) {
  if (frame.deviceId !== ctl.deviceId) return;
  if (frame.legacy === true) {
    if (ctl.legacyPreviews) return;
    ctl.legacyPreviews = true;
    if (!ctl.libraryScan && ctl.publishedFiles.size) replay(ctl, [...ctl.publishedFiles.values()], ctl.ws);
    return;
  }
  const id = frame.sessionId;
  if (typeof id !== "string" || typeof frame.previewId !== "string") return;
  const reads = ctl.previewReads ??= new Map();
  const read = { previewId: frame.previewId, socket: ctl.ws };
  reads.set(id, read);
  const current = () => reads.get(id) === read && ctl.authed && read.socket === ctl.ws;
  return (async () => {
    try {
      if (ctl.libraryScan) await ctl.libraryScan.promise;
      if (!current()) return;
      const record = ctl.publishedFiles.get(ctl.publishedPaths.get(id));
      if (record && record.id === id && await sendArchive(ctl, record, read)) return;
      if (current() && ctl.previewStatus) {
        ctl.send({
          type: "session_preview_result", deviceId: ctl.deviceId, sessionId: id, previewId: read.previewId,
          ok: false, code: read.code || (record ? "server_error" : "not_found"),
        });
      }
    } finally {
      if (reads.get(id) === read) reads.delete(id);
    }
  })();
}

function cancelPreview(ctl, frame) {
  if (frame.deviceId !== ctl.deviceId || typeof frame.previewId !== "string") return;
  const read = ctl.previewReads?.get(frame.sessionId);
  if (read?.socket === ctl.ws && read?.previewId === frame.previewId) ctl.previewReads.delete(frame.sessionId);
}

module.exports = { runScan, sendUpdate, sendRemoved, sendArchiveBody, cancelLibrary, confirmed, preview, cancelPreview };
