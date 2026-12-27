"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { check, TeamError } = require("./access");
const { snapshotName, sharedFiles, snapshotChanges, FILE_LIMIT } = require("./shared-files");
const { limits } = require("./protocol/models.mjs");

/** @typedef {import("./shared-files").SharedFile} SharedFile */

/** @param {string} a @param {string} b @param {NodeJS.Platform} [platform] */
function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Open the selected regular file once. Refuse a changed path, growth after
// the size check or an edit during the read. Never stream an unbounded file.
/** @param {string} file @param {number} limit @param {boolean} [secret] */
function readSelected(file, limit, secret = false) {
  const options = /** @type {const} */ ({ bigint: true });
  const stat = fs.lstatSync(file, options);
  check(stat.isFile() && stat.nlink === 1n && stat.size <= limit, secret ? "private_file_required" : "file_type");
  if (secret && process.platform !== "win32") {
    const uid = process.getuid?.();
    check(uid !== undefined && stat.uid === BigInt(uid) && !(stat.mode & 0o077n), "private_file_required");
  }
  /** @param {fs.BigIntStats} next */
  const same = next => next.isFile() && next.dev === stat.dev && next.ino === stat.ino && next.nlink === 1n &&
    next.size === stat.size && next.ctimeNs === stat.ctimeNs && next.mtimeNs === stat.mtimeNs;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(same(fs.fstatSync(fd, options)), "file_changed");
    const data = Buffer.allocUnsafe(Number(stat.size) + 1);
    let used = 0;
    while (used < data.length) {
      const read = fs.readSync(fd, data, used, data.length - used, null);
      if (!read) break;
      used += read;
    }
    check(used === Number(stat.size) && same(fs.fstatSync(fd, options)) && same(fs.lstatSync(file, options)), "file_changed");
    return data.subarray(0, used);
  } finally { fs.closeSync(fd); }
}

/** @param {string} file @param {number} [limit] */
function readPrivate(file, limit = 8192) {
  return readSelected(file, limit, true).toString("utf8").trim();
}

/** @param {string} root @param {readonly string[]} selections @param {string} [privateRoot] */
function collect(root, selections, privateRoot) {
  check(fs.lstatSync(root).isDirectory(), "invalid_root");
  const folder = fs.realpathSync(root);
  check(selections.length <= limits.files, "file_limit");
  return sharedFiles(selections.map(file => {
    check(!path.isAbsolute(file) && !file.includes(":"), "file_name");
    const parts = file.split(/[\\/]/);
    let current = folder;
    for (const part of parts) {
      check(part && !part.startsWith("."), "file_name");
      current = path.join(current, part);
      check(!fs.lstatSync(current).isSymbolicLink(), "file_name");
    }
    const name = snapshotName(parts.at(-1));
    if (privateRoot) {
      const relative = path.relative(privateRoot, current);
      check(relative.startsWith(".." + path.sep) || path.isAbsolute(relative), "private_content");
    }
    check(samePath(fs.realpathSync(current), current), "file_type");
    const bytes = readSelected(current, FILE_LIMIT);
    check(samePath(fs.realpathSync(current), current), "file_changed");
    let content;
    try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new TeamError("file_type"); }
    return { name, content };
  }));
}

// The operator can edit or withdraw a file while reviewing its name.
// Check the full selection again before staging enrollment or publishing.
/** @param {SharedFile[]} files @param {() => SharedFile[]} read */
function verifySelection(files, read) {
  let current;
  try { current = read(); }
  catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      throw new TeamError("file_changed");
    }
    throw error;
  }
  check(!snapshotChanges(files, current).changed, "file_changed");
}

module.exports = { readPrivate, collect, samePath, verifySelection };
