"use strict";

// One bounded JSONL reader for on-demand content search and usage. Callers
// supply a locally observed file identity. The wire never contains an inode.
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { isMainThread } = require("node:worker_threads");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const CHUNK = 64 * 1024;
const READ_AHEAD_BYTES = CHUNK * 4;
const IMAGE_BYTES = new Uint8Array(256);
for (const byte of Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")) IMAGE_BYTES[byte] = 1;

// A chunk wholly inside an image can be discarded without creating a
// 64 KiB string. Any other byte still takes the normal JSON path.
/** @param {Uint8Array} bytes */
function imagePart(bytes) {
  for (let i = 0; i < bytes.length; i++) if (!IMAGE_BYTES[bytes[i]]) return false;
  return bytes.length > 0;
}
const PARTIAL_DATA_KEY = /"data"\s*(?::\s*)?$|"(?:d|da|dat|data)?$/;

const { sessionFileStamp: version } = require("./read-file.cjs");

/**
 * @import { BigIntStats } from "node:fs"
 * @typedef {{file: string, stamp: string}} Source
 * @typedef {{size: number, digest: string, restore: () => void}} Prefix
 * @typedef {{signal?: AbortSignal, deadline?: number, maxBytes?: number, maxLineBytes: number,
 *   skipImageData?: boolean, fullLineLimit?: boolean, workerRead?: boolean,
 *   trackPrefix?: boolean, prefix?: Prefix}} ScanOptions
 * @typedef {(row: unknown, bytes: number) => boolean | void} Visit
 * @typedef {{bytes: number, partial: boolean, invalid: number, discarded: number, digest?: string}} Report
 */

/** @param {string} file */
function stamp(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? version(st) : null;
}

/** @param {Source} record @param {ScanOptions} options @param {Visit} visit @returns {Promise<Report>} */
async function scanRows(record, options, visit) {
  const { signal, deadline = Infinity, maxBytes = Infinity, maxLineBytes, skipImageData = false } = options;
  signal?.throwIfAborted();
  const { file, stamp: expected } = record;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  // Only a short-lived usage worker may use blocking reads. The main
  // attach thread and ordinary on-demand readers always remain asynchronous.
  const direct = !isMainThread && options.workerRead === true;
  const input = direct ? fs.openSync(file, flags) : await fs.promises.open(file, flags);
  try {
    signal?.throwIfAborted();
    /** @param {BigIntStats} st */
    const inspect = st => {
      if (st.nlink !== 1n || version(st) !== expected) throw new Error("Session changed");
      return Number(st.size);
    };
    const stat = () => typeof input === "number" ? fs.fstatSync(input, { bigint: true }) : input.stat({ bigint: true });
    const size = inspect(await stat());
    const end = Math.min(size, maxBytes);
    /** @type {Buffer[]} */
    const parts = [];
    let bytes = 0, length = 0, invalid = 0, discarded = 0, span = 0;
    let firstLine = true, tooLong = false, image = false, imagePrefix = "", stop = false;
    // A larger file may have been rewritten. Only resume a whole-line
    // prefix after checking every old byte on the very same handle. The
    // caller restores counters only on a match. Search never opts in.
    let hash = options.trackPrefix && end === size ? createHash("sha256") : null;
    const prior = options.prefix;
    if (hash && prior && prior.size > 0 && prior.size < end && typeof input !== "number") {
      const scratch = Buffer.allocUnsafe(Math.min(READ_AHEAD_BYTES, prior.size));
      while (bytes < prior.size && performance.now() < deadline) {
        signal?.throwIfAborted();
        const { bytesRead } = await input.read(scratch, 0, Math.min(scratch.length, prior.size - bytes), bytes);
        signal?.throwIfAborted();
        if (!bytesRead) throw new Error("Short session read");
        hash.update(scratch.subarray(0, bytesRead));
        bytes += bytesRead;
      }
      if (bytes === prior.size && hash.copy().digest("hex") === prior.digest) {
        prior.restore();
        firstLine = false;
      } else {
        bytes = 0;
        hash = createHash("sha256");
      }
    }
    let terminated = false;
    let slice = performance.now() + 5;
    /** @param {Buffer} part @param {boolean} final */
    function feed(part, final) {
      // Search still treats the original on-disk length as the line
      // budget. Ignoring unneeded image data cannot expand that limit.
      if (options.fullLineLimit) {
        span += part.length;
        if (span > maxLineBytes) { tooLong = true; parts.length = 0; }
        if (final) span = 0;
      }
      // Neither reader consumes image data. Drop only interior ASCII base64
      // chunks of a data field, keeping its delimiters, escapes and tail.
      if (!tooLong && skipImageData && !final) {
        if (image && imagePart(part)) return;
        const text = imagePrefix + part.toString("latin1");
        image = /"data"\s*:\s*"[a-zA-Z0-9+/]*$/.test(text);
        // The field name or separator can cross a read boundary.
        // Carry at most the unfinished key, never its value or padding.
        imagePrefix = image ? "" : (text.match(PARTIAL_DATA_KEY)?.[0] || "").replace(/\s/g, "");
      }
      length += part.length;
      if (length > maxLineBytes) {
        tooLong = true;
        parts.length = 0;
      } else if (!tooLong && part.length) parts.push(part);
      if (!final) return;
      if (tooLong) discarded++;
      else if (length) {
        const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts, length)).toString("utf8");
        // Match the catalog and Pi header readers. The BOM is valid
        // only at the start of the file and still counts on disk.
        const raw = firstLine && line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
        if (raw.trim()) {
          let row;
          try { row = JSON.parse(raw); } catch { invalid++; }
          if (row !== undefined && visit(row, bytes) === false) stop = true;
        }
      }
      length = 0;
      parts.length = 0;
      firstLine = false;
      tooLong = image = false;
      imagePrefix = "";
    }

    // Batch file reads for long usage logs, keeping logical 64 KiB
    // boundaries for image clipping, including a resumed partial block.
    // Other callers retain their existing read and cancellation behavior.
    /** @type {Buffer | null} */
    let buffered = null;
    while (!stop && bytes < end && performance.now() < deadline) {
      signal?.throwIfAborted();
      if (!buffered?.length) {
        // Finish the initial partial block, then land on a normal
        // boundary. A short OS read must not create an extra image cut.
        const capacity = hash ? READ_AHEAD_BYTES : CHUNK;
        const chunk = Buffer.allocUnsafe(Math.min(capacity - bytes % CHUNK, end - bytes));
        let read = 0;
        do {
          const n = typeof input === "number" ? fs.readSync(input, chunk, read, chunk.length - read, bytes + read) :
            (await input.read(chunk, read, chunk.length - read, bytes + read)).bytesRead;
          if (!n) throw new Error("Short session read");
          signal?.throwIfAborted();
          read += n;
        } while (read < chunk.length && performance.now() < deadline);
        if (read < chunk.length) break;
        buffered = chunk;
        if (hash) {
          hash.update(chunk);
          terminated = chunk[chunk.length - 1] === 10;
        }
      }
      /** @type {number} */
      const bytesRead = Math.min(CHUNK - bytes % CHUNK, buffered.length);
      const data = bytesRead < buffered.length ? buffered.subarray(0, bytesRead) : buffered;
      buffered = bytesRead < buffered.length ? buffered.subarray(bytesRead) : null;
      bytes += bytesRead;
      let from = 0;
      while (!stop && from < bytesRead) {
        const lineEnd = data.indexOf(10, from);
        if (lineEnd < 0) {
          feed(data.subarray(from), bytes === size);
          break;
        }
        feed(data.subarray(from, lineEnd), true);
        from = lineEnd + 1;
        if (performance.now() >= slice) {
          await yieldTurn();
          signal?.throwIfAborted();
          slice = performance.now() + 5;
          if (performance.now() >= deadline) stop = true;
        }
      }
    }
    signal?.throwIfAborted();
    inspect(await stat());
    if (stamp(file) !== expected) throw new Error("Session replaced");
    const partial = stop || bytes < size || discarded > 0 || invalid > 0;
    if (!partial && terminated && hash) return { bytes, invalid, discarded, partial, digest: hash.digest("hex") };
    return { bytes, invalid, discarded, partial };
  } finally {
    if (typeof input === "number") fs.closeSync(input);
    else await input.close();
  }
}

module.exports = { stamp, version, scanRows };
