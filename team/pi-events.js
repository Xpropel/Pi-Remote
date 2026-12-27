"use strict";

const { objectValue } = require("./protocol/schema.mjs");

// Same envelope budget as the offline model catalog probe. Model output
// has a separate (much smaller) limit after parsing and UTF-8 decoding.
const RPC_BYTES = 12 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;

/**
 * Pi can print diagnostics alongside its JSON objects. Skip those lines
 * without collecting them. Bound incomplete objects before decoding UTF-8.
 * @param {import("node:stream").Readable} stream
 * @param {(event: Record<string, unknown>) => void} onEvent
 * @param {(issue: "response_too_large" | "invalid_result") => void} onFailure
 * @param {number} [limit]
 */
function readPiEvents(stream, onEvent, onFailure, limit = RPC_BYTES) {
  /** @type {Buffer[]} */
  const pending = [];
  const blockSize = Math.min(BLOCK_BYTES, limit);
  let size = 0, ignore = false, stopped = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    pending.length = 0;
    size = 0;
    stream.off("data", receive);
    stream.off("end", end);
    // Continue draining the pipe while the child shuts down.
    if (!stream.destroyed) stream.resume();
  }

  /** @param {"response_too_large" | "invalid_result"} issue */
  function fail(issue) {
    if (stopped) return;
    stop();
    onFailure(issue);
  }

  /** @param {string} line */
  function deliver(line) {
    let event;
    try { event = JSON.parse(line); }
    catch { return; }
    if (!objectValue(event)) return;
    try { onEvent(event); }
    catch { fail("invalid_result"); }
  }

  function flush() {
    if (!size) return;
    const bytes = pending.length === 1 ? pending[0] : Buffer.concat(pending, size);
    const line = bytes.toString("utf8", 0, size);
    // Keep one block between messages. Incomplete frames never need
    // repeated reallocation and copying as they grow.
    pending.length = 1;
    size = 0;
    deliver(line);
  }

  /** @param {Buffer} chunk @param {number} from @param {number} to @param {boolean} complete */
  function part(chunk, from, to, complete) {
    if (!size && !ignore) {
      while (from < to && (chunk[from] === 32 || chunk[from] === 9)) from++;
      if (from < to && chunk[from] !== 123) ignore = true; // '{'
    }
    if (ignore || (from === to && !size)) {
      if (complete) ignore = false;
      return;
    }
    const next = size + to - from;
    if (next > limit) return fail("response_too_large");
    if (complete && !size) return deliver(chunk.toString("utf8", from, to));

    while (from < to) {
      const block = Math.floor(size / blockSize);
      const offset = size % blockSize;
      const count = Math.min(to - from, blockSize - offset);
      pending[block] ??= Buffer.allocUnsafe(blockSize);
      chunk.copy(pending[block], offset, from, from + count);
      size += count;
      from += count;
    }
    if (complete) flush();
  }

  /** @param {Buffer} chunk */
  function receive(chunk) {
    // Advance each search independently. A burst of short LF-only events
    // must never rescan the entire remainder looking for a carriage return.
    let start = 0, lf = chunk.indexOf(10), cr = chunk.indexOf(13);
    while (!stopped && (lf >= 0 || cr >= 0)) {
      const boundary = lf < 0 ? cr : cr < 0 ? lf : Math.min(lf, cr);
      part(chunk, start, boundary, true);
      start = boundary + 1;
      if (lf === boundary) lf = chunk.indexOf(10, start);
      if (cr === boundary) cr = chunk.indexOf(13, start);
    }
    if (!stopped && start < chunk.length) part(chunk, start, chunk.length, false);
  }

  function end() {
    flush();
    stop();
  }

  const failure = () => fail("invalid_result");
  stream.on("error", failure);
  stream.once("close", () => {
    stop();
    stream.off("error", failure);
  });
  stream.once("end", end);
  stream.on("data", receive);
  return stop;
}

module.exports = { RPC_BYTES, readPiEvents };
