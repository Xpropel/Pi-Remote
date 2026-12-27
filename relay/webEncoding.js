"use strict";

// Only the static application is eligible. Authentication, private data,
// event streams, images and already-compressed fonts never use this cache.
const fs = require("node:fs");
const zlib = require("node:zlib");
const { createHash } = require("node:crypto");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

/**
 * @typedef {import("node:http").ServerResponse} Response
 * @typedef {Record<string, string | number>} Headers
 * @typedef {"br" | "gzip"} Coding
 * @typedef {Buffer | null | undefined} Encoded
 * @typedef {{finish: (bytes: Encoded) => void}} Reader
 * @typedef {{key: string, file: string, stamp: string, coding: Coding, readers: Set<Reader>,
 *   controller: AbortController, started: boolean, page?: Buffer}} Job
 */

const MAX_SOURCE = 1024 * 1024;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 128;
const PARALLEL = 3;
const MAX_JOBS = 32;
const MAX_READERS = 128;
const identity = "identity";

/** @param {unknown} value @param {boolean} eligible @returns {Coding | "identity" | null} */
function negotiate(value, eligible) {
  if (!value) return identity;
  /** @type {Map<string, number>} */
  const q = new Map();
  for (const token of String(value).toLowerCase().split(",")) {
    const [name, ...params] = token.trim().split(";").map(item => item.trim());
    if (name !== "br" && name !== "gzip" && name !== "*" && name !== identity) continue;
    const match = params.length === 1 && /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params[0]);
    const quality = !params.length ? 1 : match ? Number(match[1]) : 0;
    q.set(name, Math.max(q.get(name) ?? 0, quality));
  }
  const br = q.get("br") ?? q.get("*") ?? 0;
  const gzip = q.get("gzip") ?? q.get("*") ?? 0;
  const plain = q.get(identity) ?? (q.get("*") === 0 ? 0 : null);
  if (eligible && Math.max(br, gzip) > 0 && Math.max(br, gzip) >= (plain ?? 0)) return br >= gzip ? "br" : "gzip";
  return plain === 0 ? null : identity;
}

/** @param {Response} res @param {Headers} headers */
function addVary(res, headers) {
  const previous = res.getHeader?.("Vary");
  const vary = String(previous || "").split(",").map(item => item.trim()).filter(Boolean);
  if (!vary.some(item => item === "*" || item.toLowerCase() === "accept-encoding")) vary.push("Accept-Encoding");
  headers.Vary = vary.join(", ");
}

/** @param {fs.Stats} stat */
function stamp(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

/** @param {unknown} raw @param {string} tag */
function matches(raw, tag) {
  if (!raw) return false;
  return String(raw).split(",").some(part => {
    const value = part.trim();
    return value === "*" || value === tag || value === tag.slice(2);
  });
}

/**
 * Ordinary entry pages use the same verified bytes for every coding
 * and the page policy. Other files stream from a verified descriptor.
 * @param {Job} job
 * @param {Readable} stream
 * @param {number} size
 */
async function compress(job, stream, size) {
  const codec = job.coding === "br" ? zlib.createBrotliCompress({
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: size },
  }) : zlib.createGzip({ level: 3 });
  /** @type {Buffer[]} */
  const chunks = [];
  await pipeline(stream, codec,
    async source => { for await (const chunk of source) chunks.push(chunk); },
    { signal: job.controller.signal },
  );
  return Buffer.concat(chunks);
}

/** A changed descriptor returns null for one fresh lookup. @param {Job} job */
async function encode(job) {
  if (job.page) return compress(job, Readable.from([job.page]), job.page.length);
  const fd = await fs.promises.open(job.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = await fd.stat();
    if (!before.isFile() || job.controller.signal.aborted) return;
    if (stamp(before) !== job.stamp) return null;
    const stream = fd.createReadStream({ autoClose: false, end: before.size - 1 });
    const bytes = await compress(job, stream, before.size);
    return stamp(await fd.stat()) === job.stamp ? bytes : null;
  } finally { await fd.close(); }
}

function makeWebEncoding() {
  /** @type {Map<string, Buffer>} */
  const cache = new Map();
  /** @type {Map<string, Job>} */
  const jobs = new Map();
  let used = 0, running = 0;

  /** @param {string} key @param {Buffer} bytes */
  function remember(key, bytes) {
    if (bytes.length > MAX_BYTES) return;
    while (used + bytes.length > MAX_BYTES || cache.size >= MAX_FILES) {
      const oldest = cache.entries().next().value;
      if (!oldest) break;
      used -= oldest[1].length;
      cache.delete(oldest[0]);
    }
    cache.set(key, bytes);
    used += bytes.length;
  }

  /** @param {Job} job @param {Encoded} [bytes] */
  function complete(job, bytes) {
    running--;
    if (jobs.get(job.key) === job) {
      jobs.delete(job.key);
      if (bytes) remember(job.key, bytes);
    }
    for (const reader of job.readers) reader.finish(bytes);
    job.readers.clear();
    pump();
  }

  // Leave capacity in libuv's default thread pool for the relay's I/O.
  // Concurrent tabs share work, and a disconnected tab owns no queue slot.
  function pump() {
    for (const job of jobs.values()) {
      if (running >= PARALLEL) return;
      if (job.started) continue;
      job.started = true;
      running++;
      encode(job).then(bytes => complete(job, bytes), () => complete(job));
    }
  }

  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {Response} res
   * @param {string} file
   * @param {fs.Stats} stat
   * @param {Headers} headers
   * @param {(res: Response, status: number) => void} sendStatus
   * @param {() => void} [recheck]
   * @param {Buffer} [page]
   */
  return function serveEncoded(req, res, file, stat, headers, sendStatus, recheck, page) {
    if (res.destroyed || res.writableEnded) return true;
    const compressible = /^(?:text\/(?:javascript|css|html)|image\/svg\+xml)\b/.test(String(headers["Content-Type"]));
    const eligible = compressible && stat.size >= 1024 && stat.size <= MAX_SOURCE;
    if (compressible) addVary(res, headers);
    const accept = req.headers?.["accept-encoding"];
    const coding = negotiate(accept, eligible);
    if (!coding) { sendStatus(res, 406); return true; }
    const version = stamp(stat);
    // A weak validator denotes the same decoded asset for both codings.
    const tag = 'W/"' + createHash("sha256").update(file).update("\0").update(version).digest("base64url").slice(0, 24) + '"';
    headers.ETag = tag;
    if (matches(req.headers?.["if-none-match"], tag)) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    if (coding === identity) return false;
    const key = coding + tag;
    const ready = cache.get(key);
    if (ready) {
      cache.delete(key);
      cache.set(key, ready);
    }
    if (ready || req.method === "HEAD") {
      headers["Content-Encoding"] = coding;
      if (ready) headers["Content-Length"] = ready.length;
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : ready);
      return true;
    }

    let job = jobs.get(key);
    if ((!job && jobs.size >= MAX_JOBS) || (job && job.readers.size >= MAX_READERS)) {
      if (negotiate(accept, false)) return false;
      sendStatus(res, 503);
      return true;
    }
    if (!job) {
      job = { key, file, page, stamp: version, coding, readers: new Set(), controller: new AbortController(), started: false };
      jobs.set(key, job);
    }
    /** @type {Reader} */
    const reader = {
      finish(bytes) {
        res.off("close", close);
        if (res.destroyed || res.writableEnded) return;
        if (bytes === null && recheck) return recheck();
        if (!bytes) return sendStatus(res, 503);
        res.writeHead(200, { ...headers, "Content-Encoding": coding, "Content-Length": bytes.length });
        res.end(bytes);
      },
    };
    const close = () => {
      job.readers.delete(reader);
      if (job.readers.size || jobs.get(key) !== job) return;
      jobs.delete(key);
      job.controller.abort();
    };
    job.readers.add(reader);
    res.once("close", close);
    pump();
    return true;
  };
}

module.exports = { makeWebEncoding, negotiate, stamp, MAX_SOURCE };
