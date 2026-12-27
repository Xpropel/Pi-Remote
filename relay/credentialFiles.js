"use strict";

const fs = require("node:fs");
const { TextDecoder } = require("node:util");
const { sameRevision, syncParent } = require("./metadata");
const { randomUUID } = require("node:crypto");
const { validate: validatePolicy } = require("./sessionAccess");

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

// Uncommitted activity can end mid-line on a power loss. Credential
// changes are atomic snapshots. Only a final unfinished activity object,
// after a valid prefix and before any authority-bearing field, is eligible
// for recovery. A malformed complete record never falls back to an older one.
const fragments = new WeakMap();
const registry = kind => kind === "device" || kind === "account";
function interrupted(line) {
  if (line.length > 64 * 1024) return false;
  const text = line.toString("utf8").trim();
  return /^\{\s*"(?:kind|name|id|lastSeenAt|lastAttachAt|firstSeenAt)"\s*:/.test(text) &&
    !text.endsWith("}") &&
    !/"(?:keys|pairedAt|pairRef|prevKeyFps|sessionPolicy|contentKeyEstablished|revokedAt|admin)"\s*:/.test(text);
}

function preserveFragment(file, rows) {
  const partial = fragments.get(rows);
  if (!partial) return false;
  if (!partial.saved) {
    const name = file + ".incomplete-" + randomUUID();
    fs.writeFileSync(name, partial.bytes, { flag: "wx", mode: 0o600, flush: true });
    syncParent(name);
    partial.saved = true;
  }
  return true;
}

function registryItem(rows, kind, item, number) {
  const reject = () => { throw invalid(kind, number); };
  if (typeof item.id !== "string" || !item.id || item.id.trim() !== item.id ||
      (item.updatedAt != null && (!Number.isFinite(item.updatedAt) || item.updatedAt < 0))) reject();
  const prior = rows.get(item.id);
  // Older rows from a merged installation never supersede newer records.
  if (prior && item.updatedAt != null && prior.updatedAt > item.updatedAt) return;
  if (kind === "account") {
    if ((item.contentKeyEstablished !== undefined && typeof item.contentKeyEstablished !== "boolean") ||
        (prior?.contentKeyEstablished && !item.contentKeyEstablished)) reject();
  } else {
    if ((item.pairedAt !== undefined && item.pairedAt !== 0 && !timestamp(item.pairedAt)) ||
        (prior?.pairedAt && !item.pairedAt) || (prior?.sessionPolicy && !item.sessionPolicy) ||
        (item.projects !== undefined && (!Array.isArray(item.projects) || item.projects.some(p => typeof p !== "string")))) reject();
    if (item.sessionPolicy !== undefined) {
      try { validatePolicy(item.sessionPolicy); } catch { reject(); }
      if (prior?.sessionPolicy?.fenced && !item.sessionPolicy.fenced) reject();
    }
    const sign = item.keys?.sign;
    if (item.keys !== undefined && (!sign || typeof sign.pub !== "string" || !sign.pub ||
        (sign.revokedAt != null && !timestamp(sign.revokedAt)))) reject();
    if (prior?.keys?.sign && (!sign || (prior.keys.sign.pub === sign.pub && prior.keys.sign.revokedAt && !sign.revokedAt))) reject();
  }
  rows.set(item.id, item);
}

function accept(rows, kind, item, number) {
  if (!item || item.kind !== kind || (item.revokedAt != null && !timestamp(item.revokedAt))) {
    throw invalid(kind, number);
  }
  if (registry(kind)) {
    registryItem(rows, kind, item, number);
  } else if (kind === "token") {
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
    if (prior && prior.updatedAt > item.updatedAt) return;
    if (prior?.revokedAt && !item.revokedAt && prior.signPub === item.signPub) throw invalid(kind, number);
    rows.set(item.id, item);
  }
}

// Enforce the same invariants before a write as on restart. Keep a
// small overlay for a rotation batch instead of cloning a large roster.
function checkChanges(existing, kind, changes) {
  const touched = new Map();
  const view = {
    get(key) { return touched.get(key) ?? existing.get(key); },
    set(key, value) { touched.set(key, value); },
  };
  for (const row of changes) {
    accept(view, kind, row);
    if (touched.get(kind === "token" ? row.hash : row.id) !== row) throw invalid(kind);
  }
}

function checkSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes > maxBytes) {
    throw Object.assign(new Error("Registration storage limit reached. Keep the existing file and check its size."), {
      code: "ROSTER_CAPACITY",
    });
  }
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
    } catch {
      if (registry(kind) && newline === -1 && rows.size && interrupted(line)) {
        fragments.set(rows, { bytes: Buffer.from(line), saved: false });
        break;
      }
      throw invalid(kind, number);
    }
    accept(rows, kind, item, number);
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

  get storageBacklog() { return { reads: this.pending.size, writes: 0 }; }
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
        if (next.size !== previous.size || (fragments.has(next) &&
            !fragments.get(next).bytes.equals(fragments.get(previous)?.bytes || Buffer.alloc(0)))) throw invalid(kind);
        for (const [id, row] of previous) {
          if (JSON.stringify(row) !== JSON.stringify(next.get(id))) throw invalid(kind);
        }
      }
      // Keep the same frozen project grant when the verified state
      // did not change. A restored file alone does not rotate authority.
      const verified = previous || next;
      if (!fragments.has(next)) fragments.delete(verified);
      this.versions.set(verified, before);
      cache.set(key, verified);
      this.pending.delete(file);
      return verified;
    } catch (error) {
      this.pending.set(file, { cache, key, kind, before, invalid: error instanceof InvalidRecords, line: error.line });
      throw error;
    }
  }

  committed(rows, revision) {
    fragments.delete(rows);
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
    return fragments.has(read(file, kind, before)) ? "interrupted" : "verified";
  } catch (error) {
    return error instanceof InvalidRecords ? "invalid" : "unavailable";
  }
}

function verifiedRows(file, kind) {
  return read(file, kind, rosterInfo(file));
}

module.exports = { CredentialFiles, checkChanges, checkSize, rosterInfo, inspectCredentials, preserveFragment, verifiedRows };
