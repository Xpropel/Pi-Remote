"use strict";

const fs = require("node:fs");
const { TextDecoder } = require("node:util");
const { sameRevision } = require("./metadata");

// Credentials are small append logs or atomic snapshots. If a row is
// missing, an earlier grant could be mistaken for the current decision.
// Verify the whole file before publishing a map or compacting anything.
const maxBytes = 32 * 1024 * 1024;
const field = value => typeof value === "string" && value.length > 0 && value.length <= 256 && !/\s/.test(value);
const timestamp = value => Number.isSafeInteger(value) && value > 0;

// Never include a JSON parse error or source row in diagnostics.
class InvalidRecords extends Error {
  constructor(kind, line) {
    super(`Cannot verify ${kind} records${line ? " at line " + line : ""}`);
    this.line = line;
  }
}
function invalid(kind, line) { return new InvalidRecords(kind, line); }

function rosterInfo(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1) {
    throw Object.assign(new Error("Expected a private roster file"), {
      code: info.isDirectory() ? "EISDIR" : "roster_file",
    });
  }
  return info;
}

function parse(source, kind) {
  const rows = new Map();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let number = 0;
  for (let start = 0; start < source.length;) {
    number++;
    const newline = source.indexOf(10, start);
    const end = newline === -1 ? source.length : newline;
    const line = source.subarray(start, end);
    start = end + 1;
    let item;
    try {
      const text = decoder.decode(line).trim();
      if (!text) continue;
      item = JSON.parse(text);
    } catch { throw invalid(kind, number); }
    if (!item || item.kind !== kind || (item.revokedAt != null && !timestamp(item.revokedAt))) {
      throw invalid(kind, number);
    }
    if (kind === "token") {
      if (!field(item.deviceId) || !field(item.hash) || !timestamp(item.createdAt)) throw invalid(kind, number);
      const prior = rows.get(item.hash);
      if (prior && (prior.deviceId !== item.deviceId || prior.createdAt !== item.createdAt ||
          (prior.revokedAt && !item.revokedAt))) throw invalid(kind, number);
      rows.set(item.hash, item);
    } else {
      if (!field(item.viewerId) || item.viewerId !== item.id ||
          (item.admin !== undefined && typeof item.admin !== "boolean") ||
          (item.updatedAt !== undefined && !timestamp(item.updatedAt))) throw invalid(kind, number);
      const prior = rows.get(item.id);
      if (prior && prior.updatedAt > item.updatedAt) continue;
      if (prior?.revokedAt && !item.revokedAt && prior.signPub === item.signPub) throw invalid(kind, number);
      rows.set(item.id, item);
    }
  }
  if (source.length && !rows.size) throw invalid(kind);
  return rows;
}

function read(file, kind, before) {
  if (!before) return new Map();
  if (before.size > maxBytes) throw invalid(kind);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!sameRevision(before, fs.fstatSync(fd))) throw invalid(kind);
    const source = Buffer.allocUnsafe(before.size);
    for (let offset = 0; offset < source.length;) {
      const read = fs.readSync(fd, source, offset, source.length - offset, offset);
      if (!read) throw invalid(kind);
      offset += read;
    }
    const rows = parse(source, kind);
    if (!sameRevision(before, fs.fstatSync(fd)) || !sameRevision(before, rosterInfo(file))) throw invalid(kind);
    return rows;
  } finally {
    fs.closeSync(fd);
  }
}

class CredentialFiles {
  constructor() {
    this.versions = new WeakMap();
    this.pending = new Map();
    this.devices = new WeakMap();
  }

  get readPending() { return this.pending.size > 0; }

  pairedDevices(rows) {
    let devices = this.devices.get(rows);
    if (!devices) {
      devices = new Set();
      for (const item of rows.values()) if (!item.revokedAt) devices.add(item.deviceId);
      this.devices.set(rows, devices);
    }
    return devices;
  }

  load(file, kind, cache, key) {
    const previous = cache.get(key);
    let before;
    try {
      before = rosterInfo(file);
      if (previous && this.versions.has(previous) && sameRevision(this.versions.get(previous), before)) {
        this.pending.delete(file);
        return previous;
      }
      const issue = this.pending.get(file);
      if (issue?.invalid && sameRevision(issue.before, before)) throw invalid(kind, issue.line);
      const next = read(file, kind, before);
      // An external replacement cannot silently remove known revocations
      // or change live permissions. The directory has one authorized writer.
      // An operator can restore the last good file without restarting.
      if (previous) {
        if (next.size !== previous.size) throw invalid(kind);
        for (const [id, row] of previous) {
          if (JSON.stringify(row) !== JSON.stringify(next.get(id))) throw invalid(kind);
        }
      }
      this.versions.set(next, before);
      cache.set(key, next);
      this.pending.delete(file);
      return next;
    } catch (error) {
      this.pending.set(file, { cache, key, kind, before, invalid: error instanceof InvalidRecords, line: error.line });
      throw error;
    }
  }

  committed(rows, revision) {
    this.devices.delete(rows);
    if (revision) this.versions.set(rows, revision);
    else this.versions.delete(rows);
  }

  retry() {
    const before = this.pending.size;
    for (const [file, { kind, cache, key }] of this.pending) {
      try { this.load(file, kind, cache, key); }
      catch { /* Leave the credentials unavailable until the source is restored. */ }
    }
    return this.pending.size < before;
  }

  clear() { this.pending.clear(); }
}

// Read-only installation checks must not construct an AccountIndex.
// Its constructor owns startup migrations and can create directories.
function inspectCredentials(file, kind) {
  try {
    const before = rosterInfo(file);
    if (!before) return "absent";
    read(file, kind, before);
    return "verified";
  } catch (error) {
    return error instanceof InvalidRecords ? "invalid" : "unavailable";
  }
}

module.exports = { CredentialFiles, rosterInfo, inspectCredentials };
