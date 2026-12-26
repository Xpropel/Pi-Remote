"use strict";

// One bounded JSONL reader for on-demand content search and usage. Callers
// supply a locally observed file identity. The wire never contains an inode.
const fs = require("node:fs");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const CHUNK = 64 * 1024;

const { sessionFileStamp: version } = require("./read-file.cjs");

function stamp(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st ? version(st) : null;
}

async function scanRows(record, options, visit) {
  const { signal, deadline = Infinity, maxBytes = Infinity, maxLineBytes, skipImageData = false } = options;
  signal?.throwIfAborted();
  const { file, stamp: expected } = record;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  const input = await fs.promises.open(file, flags);
  try {
    const inspect = async () => {
      const st = await input.stat({ bigint: true });
      if (st.nlink !== 1n || version(st) !== expected) throw new Error("Session changed");
      return Number(st.size);
    };
    const size = await inspect();
    const end = Math.min(size, maxBytes);
    const parts = [];
    let bytes = 0, length = 0, invalid = 0, discarded = 0;
    let tooLong = false, image = false, stop = false;
    let slice = performance.now() + 5;
    function feed(part, final) {
      // Usage never consumes image data. Drop only interior ASCII base64
      // chunks of a data field, keeping its delimiters, escapes and tail.
      if (skipImageData && !final && image && /^[a-zA-Z0-9+/]+$/.test(part.toString("latin1"))) return;
      if (skipImageData && !final) {
        image = /"data"\s*:\s*"[a-zA-Z0-9+/]*$/.test(part.toString("latin1"));
      }
      length += part.length;
      if (length > maxLineBytes) {
        tooLong = true;
        parts.length = 0;
      } else if (part.length) parts.push(part);
      if (!final) return;
      if (tooLong) discarded++;
      else if (length) {
        const raw = (parts.length === 1 ? parts[0] : Buffer.concat(parts, length)).toString("utf8");
        if (raw.trim()) {
          let row;
          try { row = JSON.parse(raw); } catch { invalid++; }
          if (row !== undefined && visit(row) === false) stop = true;
        }
      }
      length = 0;
      parts.length = 0;
      tooLong = image = false;
    }

    while (!stop && bytes < end && performance.now() < deadline) {
      signal?.throwIfAborted();
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, end - bytes));
      const { bytesRead } = await input.read(chunk, 0, chunk.length, bytes);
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
    await inspect();
    if (stamp(file) !== expected) throw new Error("Session replaced");
    return { bytes, invalid, discarded, partial: stop || bytes < size || discarded > 0 || invalid > 0 };
  } finally {
    await input.close();
  }
}

module.exports = { stamp, version, scanRows };
