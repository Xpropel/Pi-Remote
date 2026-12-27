"use strict";

const { check, TeamError, exact, text, digest } = require("./access");
const { hasTeamCredential, limits } = require("./protocol/models.mjs");

/** @typedef {import("./protocol/contract.mjs").Body<"enrollHost">["files"][number]} SharedFile */
/** @typedef {Pick<import("./protocol/contract.mjs").Result<"hostSnapshots">["files"][number], "name" | "bytes" | "sha256">} FileInfo */

const FILE_LIMIT = limits.fileBytes;
const TOTAL_LIMIT = limits.snapshotBytes;

/** @param {unknown} value @returns {string} */
function snapshotName(value) {
  const name = text(value, 150);
  check(!/[\\/:]/.test(name) && !name.startsWith("."), "file_name");
  check(!/^(?:auth|models|host|credentials|secrets?)\.json$|^id_(rsa|ed25519|dsa|ecdsa)|\.(?:pfx|pem|key|env|sqlite|p12|jks)$/i.test(name), "file_name");
  return name;
}

/** @param {unknown} files @returns {SharedFile[]} */
function sharedFiles(files) {
  if (!Array.isArray(files) || files.length > limits.files) throw new TeamError("file_limit");
  let bytes = 0;
  const names = new Set();
  return files.map(f => {
    exact(f, ["name","content"]);
    const name = snapshotName(f.name);
    check(!names.has(name), "file_name");
    names.add(name);
    check(typeof f.content === "string" && !f.content.includes("\0"), "file_type");
    check(!/-----BEGIN [\w ]*PRIVATE KEY-----/i.test(f.content) && !hasTeamCredential(f.content), "private_content");
    const size = Buffer.byteLength(f.content);
    bytes += size;
    check(size <= FILE_LIMIT && bytes <= TOTAL_LIMIT, "file_limit");
    return { name, content: f.content };
  });
}

/** @param {SharedFile} file @returns {FileInfo} */
function snapshotInfo({ name, content }) {
  return { name, bytes: Buffer.byteLength(content), sha256: digest(content) };
}

/** @param {FileInfo | SharedFile} a @param {FileInfo | SharedFile} b */
function equalSnapshot(a, b) {
  if ("content" in a || "content" in b) return "content" in a && "content" in b && a.content === b.content;
  return a.bytes === b.bytes && a.sha256 === b.sha256;
}

/**
 * Compare local contents directly. Remote inventories only have metadata.
 * Ordering alone is never a reason to rotate a file ID.
 * @param {readonly (SharedFile | FileInfo)[]} current
 * @param {readonly (SharedFile | FileInfo)[]} proposed
 */
function snapshotChanges(current, proposed) {
  const existing = new Map(current.map(file => [file.name, file]));
  const added = [], updated = [], kept = [];
  for (const file of proposed) {
    const prior = existing.get(file.name);
    if (!prior) added.push(file.name);
    else if (!equalSnapshot(prior, file)) updated.push(file.name);
    else kept.push(file.name);
    existing.delete(file.name);
  }
  const removed = [...existing.keys()];
  return { added, updated, removed, kept, changed: added.length + updated.length + removed.length > 0 };
}

module.exports = { sharedFiles, snapshotName, snapshotInfo, snapshotChanges, FILE_LIMIT, TOTAL_LIMIT };
