"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { stamp, MAX_SOURCE } = require("./webEncoding");

/** @param {string} html */
function scriptHashes(html) {
  const hashes = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(html))) {
    if (/\bsrc\s*=/i.test(match[1])) continue;
    const normalized = match[2].replace(/\r\n?/g, "\n");
    const hash = crypto.createHash("sha256").update(normalized, "utf8").digest("base64");
    hashes.push(`'sha256-${hash}'`);
  }
  return hashes;
}

/** Synchronous convenience for offline tools. @param {string} webRoot */
function readInlineScriptHashes(webRoot) {
  if (!webRoot) return [];
  try { return scriptHashes(fs.readFileSync(path.join(webRoot, "index.html"), "utf8")); }
  catch { return []; }
}

/**
 * Read the entry page once, after it has passed the same path and file
 * checks as the rest of the application. The validator includes ctime,
 * even when a release tool preserves both the file size and mtime.
 * @param {string} file
 * @param {string} version
 */
async function readPage(file, version) {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || stamp(before) !== version) return null;
    const bytes = await handle.readFile();
    if (bytes.length !== before.size || stamp(await handle.stat()) !== version) return null;
    // Serve ordinary entry pages from the exact bytes used for the policy.
    // Larger custom pages retain only the hashes and continue to stream.
    return { hashes: scriptHashes(bytes.toString("utf8")), bytes: bytes.length <= MAX_SOURCE ? bytes : undefined };
  } finally { await handle.close(); }
}

function makeWebIndex() {
  /** @type {{version: string, result: ReturnType<typeof readPage>} | undefined} */
  let latest;
  /** @type {string[]} */
  let hashes = [];
  return {
    get hashes() { return hashes; },
    /** @param {string} file @param {fs.Stats} stat */
    read(file, stat) {
      const version = stamp(stat);
      if (latest?.version === version) return latest.result;
      const pending = { version, result: readPage(file, version) };
      latest = pending;
      pending.result.then(page => {
        if (latest !== pending) return;
        if (page) hashes = page.hashes;
        else latest = undefined;
      }, () => {
        if (latest === pending) latest = undefined;
      });
      return pending.result;
    },
  };
}

module.exports = { makeWebIndex, readInlineScriptHashes };
