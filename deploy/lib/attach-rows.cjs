"use strict";

// One bounded JSONL reader for on-demand content search and usage. Callers
// supply a locally observed file identity. The wire never contains an inode.
const fs = require("node:fs");
const { isMainThread } = require("node:worker_threads");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const CHUNK = 64 * 1024;
const PARTIAL_DATA_KEY = /"data"\s*(?::\s*)?$|"(?:d|da|dat|data)?$/;

const { sessionFileStamp: version } = require("./read-file.cjs");

/**
 * @import { BigIntStats } from "node:fs"
 * @typedef {{file: string, stamp: string}} Source
 * @typedef {{signal?: AbortSignal, deadline?: number, maxBytes?: number, maxLineBytes: number,
 *   skipImageData?: boolean, fullLineLimit?: boolean, workerRead?: boolean}} ScanOptions
 * @typedef {(row: unknown, bytes: number) => boolean | void} Visit
 * @typedef {{bytes: number, partial: boolean, invalid: number, discarded: number}} Report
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
        const text = imagePrefix + part.toString("latin1");
        if (image && /^[a-zA-Z0-9+/]+$/.test(text)) return;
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

    while (!stop && bytes < end && performance.now() < deadline) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, end - bytes));
      const bytesRead = typeof input === "number" ? fs.readSync(input, chunk, 0, chunk.length, bytes) :
        (await input.read(chunk, 0, chunk.length, bytes)).bytesRead;
      if (!bytesRead) throw new Error("Short session read");
      signal?.throwIfAborted();
      bytes += bytesRead;
      const data = chunk.subarray(0, bytesRead);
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
    return { bytes, invalid, discarded, partial: stop || bytes < size || discarded > 0 || invalid > 0 };
  } finally {
    if (typeof input === "number") fs.closeSync(input);
    else await input.close();
  }
}

module.exports = { stamp, version, scanRows };
