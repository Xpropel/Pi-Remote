"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { check } = require("./access");

/** @param {string} folder */
function privateDir(folder) {
  const absolute = path.resolve(folder);
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(absolute);
  check(stat.isDirectory() && !stat.isSymbolicLink(), "unsafe_directory");
  if (process.platform !== "win32") {
    check(stat.uid === process.getuid?.() && !(stat.mode & 0o077), "private_directory_required");
  }
  return outsideWeb(fs.realpathSync(absolute));
}

/** @param {string} root */
function outsideWeb(root) {
  const web = path.resolve(__dirname, "../web");
  const served = fs.existsSync(web) ? fs.realpathSync(web) : web;
  const lhs = process.platform === "win32" ? root.toLowerCase() : root;
  const rhs = process.platform === "win32" ? served.toLowerCase() : served;
  check(lhs !== rhs && !lhs.startsWith(rhs + path.sep), "unsafe_directory");
  return root;
}

/** @param {string} dir */
function syncFolder(dir) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

module.exports = { privateDir, outsideWeb, syncFolder };
