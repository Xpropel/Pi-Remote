"use strict";

// Both the synchronous append path and asynchronous cold opens must find
// the last complete record before appending to a torn transcript. A failed
// read provides no evidence that earlier records should be discarded.
const fs = require("node:fs");
const { fileStamp, sameVersion } = require("./pressure");

/**
 * @typedef {Pick<import("./pressure").CacheRoom, "id" | "file">} TailRoom
 * @typedef {{active: {stamp: import("./pressure").FileStamp | null, size?: number}, sealedBytes: number, total?: number}} TailLayout
 */

/** @param {number} size @param {number} minimum */
function* tailRanges(size, minimum) {
  // Healthy files require a single byte, even for a multi-megabyte record.
  if (size > minimum) yield { position: size - 1, length: 1 };
  for (let end = size; end > minimum;) {
    const length = Math.min(65536, end - minimum);
    end -= length;
    yield { position: end, length };
  }
}

/** @param {Buffer} buf @param {number} bytesRead @param {number} position */
function newlineEnd(buf, bytesRead, position) {
  if (bytesRead !== buf.length) throw new Error("Short read during transcript tail repair");
  const index = buf.lastIndexOf(0x0a);
  return index < 0 ? -1 : position + index + 1;
}

/**
 * @param {TailRoom} room
 * @param {number} fd
 * @param {fs.Stats} original
 * @param {number} cut
 * @param {TailLayout} [layout]
 * @param {number} [expectedEnd]
 */
function finish(room, fd, original, cut, layout, expectedEnd) {
  // A live writer can discard only an unfinished suffix directly after its
  // own last confirmed newline. Never trim through someone else's append.
  if (expectedEnd !== undefined && cut !== expectedEnd) return false;
  if (cut >= original.size) return true;
  if (cut <= 0) {
    console.error(`[store] room ${room.id} has no complete newline within ${original.size} bytes; leaving corrupt file untruncated`);
    return false;
  }
  // The handle and path must still refer to the same unchanged file.
  // Keep the final check and the trim in one turn, including during reset.
  if (!sameVersion(original, fileStamp(fd)) || !sameVersion(original, fileStamp(room.file))) {
    throw new Error("Transcript changed during tail repair");
  }
  fs.ftruncateSync(fd, cut);
  if (layout) {
    const trimmed = fileStamp(fd);
    if (!trimmed || trimmed.size !== cut) throw new Error("Transcript changed after tail repair");
    layout.active.stamp = trimmed;
    layout.active.size = cut;
    layout.total = layout.sealedBytes + cut;
  }
  console.warn(`[store] room ${room.id} incomplete tail line truncated to ${cut} (was ${original.size})`);
  return true;
}

/** @param {TailRoom} room @param {unknown} error */
function failed(room, error) {
  console.warn("[store] failed to repair file tail:", room.id, error instanceof Error ? error.message : "unknown error");
  return false;
}

// A checkpoint boundary is only meaningful in the file it came from.
// null asks the caller to inspect the replacement before trying any repair.
// A positive minimum is the byte after a previously verified checkpoint.
/**
 * @param {TailRoom} room
 * @param {number} [minimum]
 * @param {TailLayout} [layout]
 * @param {number} [expectedEnd]
 * @returns {boolean | null}
 */
function repairTail(room, minimum = 0, layout, expectedEnd) {
  let fd;
  try {
    fd = fs.openSync(room.file, "r+");
    const original = fs.fstatSync(fd);
    if (layout && !sameVersion(layout.active.stamp, original)) return null;
    for (const { position, length } of tailRanges(original.size, minimum)) {
      const buf = Buffer.allocUnsafe(length);
      const cut = newlineEnd(buf, fs.readSync(fd, buf, 0, length, position), position);
      if (cut >= 0) return finish(room, fd, original, cut, layout, expectedEnd);
    }
    return finish(room, fd, original, minimum, layout, expectedEnd);
  } catch (error) {
    return failed(room, error);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * @param {{staging: TailRoom, layout: TailLayout, cancelled: boolean}} job
 * @param {number} minimum
 * @returns {Promise<boolean | null>}
 */
async function repairTailAsync(job, minimum) {
  const room = job.staging;
  let handle;
  try {
    handle = await fs.promises.open(room.file, "r+");
    const original = await handle.stat();
    if (!sameVersion(job.layout.active.stamp, original)) return null;
    for (const { position, length } of tailRanges(original.size, minimum)) {
      if (job.cancelled) return false;
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, position);
      if (job.cancelled) return false;
      const cut = newlineEnd(buf, bytesRead, position);
      if (cut >= 0) return finish(room, handle.fd, original, cut, job.layout);
    }
    return !job.cancelled && finish(room, handle.fd, original, minimum, job.layout);
  } catch (error) {
    return failed(room, error);
  } finally {
    await handle?.close();
  }
}

module.exports = { repairTail, repairTailAsync };
