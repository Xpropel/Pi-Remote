"use strict";
const fs = require("node:fs");
const { hash } = require("node:crypto");
const { hasEntries, readMetadata, sameRevision, writeText } = require("./metadata");

/** @typedef {import("node:fs").Stats} Stats */
/** @typedef {{size: number, digest: string}} Content */

/** @param {string} file */
function inspect(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Schedule table unavailable");
  return info;
}

/** Read exactly one complete UTF-8 copy, including the terminating
 * newline when present. Recovery and normal startup must agree.
 * @param {string} file @param {number | undefined} expected */
function readScheduleText(file, expected) {
  const bytes = fs.readFileSync(file);
  if (bytes.length !== expected) throw new Error("Incomplete schedule table");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  return { bytes, text };
}

// A file sync or recovery tool may replace an entire account table. Keep
// only its fingerprint alongside the live schedules. A changed revision
// must match the accepted bytes before we write or authorize any send.
class ScheduleFile {
  /** @type {Stats | undefined} */
  #revision;
  /** @type {Stats | undefined} */
  #conflict;
  /** @type {Content | undefined} */
  #accepted;
  /** @type {Content | undefined} */
  #installed;

  /** @param {string} file */
  constructor(file) {
    this.file = file;
  }

  /** @param {string | null} file @param {boolean} [retry] */
  static load(file, retry) {
    if (!file) return { raw: null, source: null };
    const source = new ScheduleFile(file);
    try {
      const info = inspect(file);
      const raw = readMetadata(file, hasEntries, retry, path => {
        const { bytes, text } = readScheduleText(path, info?.size);
        source.#accepted = { size: bytes.length, digest: hash("sha256", bytes) };
        return text;
      });
      if (raw === undefined || Boolean(raw) !== Boolean(info) || !sameRevision(info, inspect(file))) return;
      source.#revision = info;
      return { raw, source };
    } catch { /* An unstable table must be read again in full. */ }
  }

  current() {
    try {
      const info = inspect(this.file);
      if (sameRevision(info, this.#revision)) return true;
      if (!info || sameRevision(info, this.#conflict)) return false;
      const allowed = [this.#accepted, this.#installed].filter(value => value?.size === info.size);
      if (!allowed.length) return false;
      const digest = hash("sha256", fs.readFileSync(this.file));
      if (!sameRevision(info, inspect(this.file))) return false;
      const matching = allowed.find(value => value?.digest === digest);
      if (!matching) {
        this.#conflict = info;
        return false;
      }
      this.#accept(info, matching);
      return true;
    } catch { return false; }
  }

  /** @param {Stats} info @param {Content} identity */
  #accept(info, identity) {
    this.#revision = info;
    this.#accepted = identity;
    this.#installed = this.#conflict = undefined;
  }

  /** @param {object} payload @param {import("./metadata").WriteProgress} [progress] */
  write(payload, progress = {}) {
    // Encode once for both the fingerprint and the file. On large
    // multilingual prompts repeated conversions can dominate the write.
    const body = Buffer.from(JSON.stringify(payload) + "\n");
    const identity = { size: body.length, digest: hash("sha256", body) };
    progress.verifyCurrent = () => {
      if (!this.current()) throw new Error("Schedule table changed during write");
    };
    try {
      writeText(this.file, body, progress);
    } finally {
      // A directory sync can fail after rename. Allow a rollback from
      // either known copy, even if the first post-rename stat also fails.
      if (progress.installed) this.#installed = identity;
    }
    const info = inspect(this.file);
    const staged = progress.staged;
    if (!info || !staged || info.dev !== staged.dev || info.ino !== staged.ino ||
        info.size !== staged.size || info.mtimeMs !== staged.mtimeMs) {
      throw new Error("Saved schedule table unavailable");
    }
    this.#accept(info, identity);
  }
}

module.exports = { ScheduleFile, readScheduleText };
