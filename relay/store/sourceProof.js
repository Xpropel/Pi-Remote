"use strict";

// A one-time comparison of the actual message bodies, independent of
// checkpoints and short append anchors. File scans run outside the relay
// event loop. No message, path or content digest is returned to the writer.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { limits } = require("../protocol.json");
const { canonicalJson } = require("../canonicalJson");
const { fileStamp, sameVersion } = require("./pressure");
const { parentPort, workerData } = require("node:worker_threads");

function requireComplete(ok) {
  if (!ok) throw new Error("Source history cannot be verified");
}

// A hint identifies a lossy transformation made by the old plaintext
// display pipeline. The host must reconstruct the original record, then
// verify the *entire* record including all omitted byte counts and fields.
function hintFor(m, index) {
  const hint = { index };
  if (m.truncated === true) hint.truncated = true;
  if (m.role === "custom" || m.role === "branchSummary" || m.role === "compactionSummary") {
    requireComplete(m.timestamp === undefined || (Number.isSafeInteger(m.timestamp) && m.timestamp >= 0));
    hint.timestamp = m.timestamp ?? null;
  }
  let image = 0;
  function visit(value, depth) {
    if (value === null || typeof value !== "object") return;
    requireComplete(depth < 128);
    if (Array.isArray(value)) {
      for (const child of value) visit(child, depth + 1);
    } else if (value.type === "image" && typeof value.data === "string") {
      requireComplete(image < 16384);
      if (!value.data && value.omitted === true) (hint.omitted ??= []).push(image);
      if (value.entryId === undefined && value.blockIndex === undefined) (hint.unaddressed ??= []).push(image);
      image++;
    } else {
      for (const key of Object.keys(value).sort()) visit(value[key], depth + 1);
    }
  }
  visit(m, 0);
  return Object.keys(hint).length > 1 ? hint : null;
}

function scanFile(part, record) {
  const fd = fs.openSync(part.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    requireComplete(sameVersion(part.stamp, fileStamp(fd)));
    const utf8 = new TextDecoder("utf-8", { fatal: true });
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let fragments = [], carried = 0, offset = 0;
    while (offset < part.stamp.size) {
      const n = fs.readSync(fd, chunk, 0, Math.min(part.stamp.size - offset, chunk.length), offset);
      requireComplete(n > 0);
      offset += n;
      const data = chunk.subarray(0, n);
      let start = 0, end;
      while ((end = data.indexOf(10, start)) !== -1) {
        requireComplete(carried + end - start <= 16 * 1024 * 1024);
        const tail = data.subarray(start, end);
        const line = utf8.decode(carried ? Buffer.concat([...fragments, tail]) : tail).trim();
        if (line) record(JSON.parse(line));
        fragments = [];
        carried = 0;
        start = end + 1;
      }
      if (start < n) {
        carried += n - start;
        requireComplete(carried <= 16 * 1024 * 1024);
        fragments.push(Buffer.from(data.subarray(start)));
      }
    }
    requireComplete(!carried && sameVersion(part.stamp, fileStamp(fd)));
  } finally { fs.closeSync(fd); }
}

function compute({ room, rev, seq, count, nonce, files, rows }) {
  const hash = crypto.createHash("sha256");
  hash.update("pi-remote-migration-source-v1\n" + room + "\n" + rev + "\n" + nonce + "\n");
  const hints = [];
  let seen = 0, sequence = 0, hintBytes = 2;
  const pending = new Set();
  function message(body) {
    requireComplete(seen < count && typeof body?.role === "string" && body.role && body.role !== "system");
    const hint = hintFor(body, seen++);
    if (hint) {
      hintBytes += Buffer.byteLength(JSON.stringify(hint)) + (hints.length ? 1 : 0);
      requireComplete(hintBytes <= limits.migrationHintBytes);
      hints.push(hint);
    }
    hash.update(canonicalJson(body)).update("\n");
  }
  function record(item) {
    if (item.k === "meta") return requireComplete(item.rev === rev && !item.enc);
    if (item.k === "ckpt" || item.k === "toolmeta") return;
    if (item.k === "drop") {
      pending.delete(item.ref);
      return;
    }
    requireComplete(!item.enc && item.seq === ++sequence);
    if (item.k === "remote") {
      pending.add(sequence);
      return;
    }
    requireComplete(item.k === "msg");
    message(item.m);
  }
  if (files) {
    for (const part of files) scanFile(part, record);
    requireComplete(seq === sequence && !pending.size);
  } else {
    for (const json of rows) message(JSON.parse(json));
  }
  requireComplete(seen === count);
  return { digest: hash.digest("hex"), hints };
}

if (parentPort && workerData?.task === "sourceProof" && require.main === module) {
  try { parentPort.postMessage(compute(workerData)); }
  catch { parentPort.postMessage(null); }
}

module.exports = { compute };
