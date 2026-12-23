"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { newRev } = require("./codec");
const { crc32 } = require("node:zlib");
const { fileStamp, stamp, unchanged, sameVersion } = require("./pressure");
const { repairTail } = require("./tail");

// Keep a rolling checksum only when we have seen every byte of a small
// active segment. This lets a timestamp-only change pass without retaining
// a second copy of the transcript or re-reading a large file on the hot path.
// Identity and version checks remain mandatory for a different file.
const VERIFY_MAX = 256 * 1024;

function rememberBytes(room, off, data) {
  const size = off + data.length;
  if (size > VERIFY_MAX || (off && room._observed?.size !== off)) {
    room._observed = null;
    return;
  }
  room._observed = { size, sum: crc32(data, off ? room._observed.sum : 0) };
}

function matchesBytes(room, current) {
  const known = room._observed;
  if (!known || known.size !== room._fileStamp.size) return null;
  const buf = Buffer.allocUnsafe(known.size);
  const fd = fs.openSync(room.file, "r");
  try {
    return sameVersion(current, fileStamp(fd)) &&
      fs.readSync(fd, buf, 0, known.size, 0) === known.size &&
      sameVersion(current, fileStamp(fd)) && crc32(buf) === known.sum;
  } finally { fs.closeSync(fd); }
}

// An open room owns only the file it read or created. A sync client can
// temporarily remove it or install another generation at the same path.
// Leave pending lines in the normal bounded retry queue in either case.
function changedFile(room, actual) {
  const old = room._fileStamp;
  if (old && (!actual || old.dev !== actual.dev || old.ino !== actual.ino)) room._away = old;
  const error = new Error("Transcript changed on disk. Restore the original file to resume saving.");
  error.code = "TRANSCRIPT_CHANGED";
  throw error;
}

function prepareAppend(room, allowRepair = true) {
  const old = room._fileStamp;
  if (!old) return;
  const current = fileStamp(room.file);
  if (sameVersion(old, current)) return;
  if (!current || current.dev !== old.dev || current.ino !== old.ino || current.size < old.size) changedFile(room, current);
  const match = matchesBytes(room, current);
  if (match === false) changedFile(room, current);
  // Renaming the original back or restoring write permissions changes the
  // ctime. Require the original identity, size and modification time.
  if ((match && old.size === current.size) ||
      (unchanged(old, current) && (room._away === old || current.mode !== old.mode))) {
    room._fileStamp = current;
    room._away = null;
    return;
  }
  if (allowRepair && old.size > 0 && current.size > old.size) {
    const layout = { active: { stamp: current }, sealedBytes: room.sealedBytes || 0 };
    if (repairTail(room, old.size - 1, layout, old.size)) {
      room._fileStamp = layout.active.stamp;
      return;
    }
  }
  changedFile(room, current);
}

function openForAppend(room) {
  const expected = room._fileStamp;
  // O_APPEND without O_CREAT for existing transcripts: disappearance
  // between validation and open must not create a blank replacement.
  const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | (expected ? 0 : fs.constants.O_CREAT);
  let fd;
  try {
    fd = fs.openSync(room.file, flags);
    const actual = stamp(fs.fstatSync(fd));
    if (expected ? !sameVersion(expected, actual) : actual?.size !== 0) changedFile(room, actual);
    if (!sameVersion(actual, fileStamp(room.file))) changedFile(room, null);
    return { fd, off: actual.size };
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    if (expected && error.code === "ENOENT") changedFile(room, null);
    throw error;
  }
}

// There is no preceding newline to recover from if the first batch
// tears. Stage the batch alongside the empty file. It has no retired
// files to restore and is independent of any history migration.
// The caller syncs the published file and directory before confirming.
function stageFirstBatch(room, expected) {
  if (expected?.size !== 0) changedFile(room, expected);
  room._fileStamp = expected;
  const file = path.join(room.dir, ".append!" + room.id + "!" + newRev() + ".tmp");
  let fd = fs.openSync(file, "wx", 0o600);
  let published = false;
  return {
    fd,
    publish(bytes) {
      const saved = fileStamp(fd);
      if (saved?.size !== bytes || !sameVersion(saved, fileStamp(file))) throw new Error("Incomplete staged segment");
      const current = fileStamp(room.file);
      if (!sameVersion(expected, current)) changedFile(room, current);
      // Close before renaming so Windows does not reject renaming an open handle.
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(file, room.file);
      published = true;
      room.dirSynced = false;
      room._dirSyncUnsupported = false;
    },
    discard() {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} fd = undefined; }
      if (!published) { try { fs.unlinkSync(file); } catch {} }
    },
  };
}

const RETURN_CHECK_MS = 2000;
const MAX_RETURN_CHECKS = 8;

// A sync client can hold a transcript somewhere else for minutes. Keep
// the normal exponential backoff for writes, but notice a returning
// original without making the user wait another full 30 seconds. This
// probe is only a wake-up hint. prepareAppend still validates the bytes
// and the opened descriptor before a single pending line can be written.
function scheduleRetry(store, room, delay) {
  const target = room._replaceTarget || room;
  const expected = room._writeConflict && target._away === target._fileStamp ? target._fileStamp : null;
  const deadline = performance.now() + delay;
  function arm(ms) {
    const probe = expected && ms > RETURN_CHECK_MS;
    const timer = setTimeout(async () => {
      if (store._closing || room.timer !== timer) return;
      if (probe && performance.now() < deadline) {
        let returned = false;
        if (store._returnChecks < MAX_RETURN_CHECKS) {
          store._returnChecks++;
          try {
            const current = stamp(await fs.promises.lstat(target.file));
            returned = unchanged(expected, current);
          } catch { /* The original is still unavailable. */ }
          finally { store._returnChecks--; }
        }
        if (room.timer !== timer || store._closing || store.rooms.get(room.id) !== room) return;
        const left = deadline - performance.now();
        if (!returned && left > 0) return arm(left);
      }
      room.timer = null;
      store._flush(room, { force: true });
    }, probe ? RETURN_CHECK_MS : ms);
    timer.unref?.();
    room.timer = timer;
  }
  arm(delay);
}

// A pending full replacement may outlive the old room object. Keep only
// its file identities so the retry cannot take over a different history.
function replacementTarget(previous, scanning) {
  if (previous._replaceTarget) return previous._replaceTarget;
  // A reset can arrive while the placeholder still has no cached records.
  // Only the scan's original layout describes the version being reset.
  const segments = scanning?.sealed ?? previous.segs;
  const active = scanning ? scanning.active.stamp : previous._fileStamp;
  if (!active && !segments.length) return null;
  const parts = segments.map(({ file, stamp }) => ({ file, stamp }));
  return { file: previous.file, _fileStamp: active, _away: previous._away, _observed: previous._observed, parts };
}

function verifyTarget(target, checkParts = false) {
  if (!target) return;
  if (target._fileStamp) prepareAppend(target, false);
  else if (fs.existsSync(target.file)) changedFile(target, null);
  // A previous attempt can rename sidecars away and then restore them.
  if (checkParts && target.parts.some(part => !unchanged(part.stamp, fileStamp(part.file)))) {
    changedFile(target, null);
  }
}

module.exports = { rememberBytes, prepareAppend, openForAppend, stageFirstBatch, scheduleRetry, replacementTarget, verifyTarget };
