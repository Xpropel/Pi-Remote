"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("node:url");
const { check, TeamError } = require("./access");

/**
 * Immutable connections skip journal recovery. Use them only for completed
 * backup files or after taking the exclusive offline maintenance lock.
 * @param {string} file
 * @param {string} [missing]
 */
function snapshotFile(file, missing = "backup_missing") {
  const name = path.resolve(file);
  const main = fs.lstatSync(name, { throwIfNoEntry: false, bigint: true });
  if (!main) throw new TeamError(missing);
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const entry = suffix ? fs.lstatSync(name + suffix, { throwIfNoEntry: false, bigint: true }) : main;
    if (!entry) continue;
    check(entry.isFile() && entry.nlink === 1n && (process.platform === "win32" ||
      (entry.uid === BigInt(process.getuid?.() ?? -1) && !(entry.mode & 0o077n))), "unsafe_database");
    if (suffix === "-wal" || suffix === "-journal") check(!entry.size, "pending_journal");
  }
  const identity = [name, main.dev, main.ino, main.size, main.ctimeNs, main.mtimeNs].join("/");
  const url = pathToFileURL(name);
  url.searchParams.set("mode", "ro");
  url.searchParams.set("immutable", "1");
  return { name, identity, url: url.href };
}

/** @typedef {ReturnType<typeof snapshotFile>} Snapshot */

/** @param {Snapshot} snapshot @param {string} [code] */
function verifySnapshot(snapshot, code = "backup_changed") {
  check(snapshotFile(snapshot.name, code).identity === snapshot.identity, code);
}

/** @param {Snapshot} source @param {Snapshot} [comparison] */
function openSnapshot(source, comparison) {
  const db = new DatabaseSync(source.url, { readOnly: true, allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
    if (comparison) db.prepare("ATTACH DATABASE ? AS later").run(comparison.url);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

module.exports = { snapshotFile, openSnapshot, verifySnapshot };
