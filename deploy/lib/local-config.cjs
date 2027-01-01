"use strict";
// Configuration updates can span the checkout and the Pi profile. The
// private undo record contains prior bytes, never a list of paths to trust.
// Recovery receives the same fixed destinations from the caller.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

/**
 * @typedef {string | Buffer} Bytes
 * @typedef {{id: string, before: (Buffer | null)[], after: string[], data: Buffer}} Change
 * @typedef {{check?: boolean, legacy?: boolean}} Recovery
 */

/** @param {string} root */
const journalPath = root => path.join(root, ".pi-remote-setup.pending");
/** @param {string} root */
const paths = root => [path.join(root, "relay", "config.json"), path.join(root, ".env")];
/** @param {Bytes} bytes */
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
/** @param {Bytes | null} bytes */
const tag = bytes => bytes === null ? null : digest(bytes);

/** @param {string} file */
function readCurrent(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Expected a regular file at " + file + ". Existing files were kept.");
  return fs.readFileSync(file);
}

/** @param {string} file @param {Buffer | null} expected */
function matches(file, expected) {
  const bytes = readCurrent(file);
  return bytes === null ? expected === null : expected !== null && bytes.equals(expected);
}

/** @param {unknown} error */
function errorCode(error) {
  return error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
}

/** @param {string} file */
function syncParent(file) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = fs.openSync(path.dirname(file), "r");
    fs.fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(errorCode(error))) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** @param {string} file @param {Bytes} bytes @param {Buffer | null} prior @param {string} id */
function publish(file, bytes, prior, id) {
  const expected = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  const stage = path.join(path.dirname(file), ".pi-remote-setup-" + id + ".tmp");
  let created = false;
  try {
    const fd = fs.openSync(stage, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, expected);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    // A short staged write must never displace a complete installation.
    if (!matches(stage, expected)) throw new Error("Incomplete setup write. Check disk space and retry.");
    if (!matches(file, prior)) throw new Error("Configuration changed during setup. Review both files before retrying.");
    if (prior === null) fs.linkSync(stage, file);
    else fs.renameSync(stage, file);
    syncParent(file);
  } finally {
    if (created) fs.rmSync(stage, { force: true });
  }
}

/** @param {string} file @param {Change} change */
function verifyRecord(file, change) {
  if (!matches(file, change.data)) {
    throw new Error("The setup recovery record changed. Keep the current files and recovery record private.");
  }
}

/** @param {string} file @param {string[]} files @param {Change} change */
function clear(file, files, change) {
  verifyRecord(file, change);
  for (const dir of new Set(files.map(f => path.dirname(f)))) {
    fs.rmSync(path.join(dir, ".pi-remote-setup-" + change.id + ".tmp"), { force: true });
  }
  fs.unlinkSync(file);
  syncParent(file);
}

/** @param {string} journal @param {string[]} files @param {Change} change */
function restore(journal, files, change) {
  verifyRecord(journal, change);
  const { before, after } = change;
  const current = files.map(readCurrent);
  const changed = current.map((bytes, i) => bytes === null ? before[i] !== null :
    before[i] === null || !bytes.equals(before[i]));
  // Validate the whole set first. An unrelated edit is never reverted.
  if (current.some((bytes, i) => changed[i] && tag(bytes) !== after[i])) {
    throw new Error("Configuration was edited after an interrupted setup. Keep the affected files and the recovery record private. Reconcile them before retrying.");
  }
  for (const [i, prior] of before.entries()) {
    if (!changed[i]) continue;
    const file = files[i];
    if (prior === null) {
      if (!matches(file, current[i])) throw new Error("Configuration changed during recovery. Review the existing files.");
      fs.unlinkSync(file);
      syncParent(file);
    } else publish(file, prior, current[i], randomUUID());
  }
  if (files.some((file, i) => !matches(file, before[i]))) {
    throw new Error("Could not verify every restored file. Keep the setup recovery record.");
  }
  clear(journal, files, change);
}

// A canonical encoding alone cannot detect losing a whole group of
// base64 characters. Bind the recovery copy to this exact update.
// The separate path scope lets the Pi installer identify which files were in flight.
/**
 * @param {string[]} files @param {string} id @param {number} pid
 * @param {(string | null)[]} before @param {string[]} after
 */
function recoveryDigest(files, id, pid, before, after) {
  return digest(JSON.stringify([files, id, pid, before, after]));
}

const invalidRecord = () => new Error("Cannot read the setup recovery record. Keep it private and verify the selected profile and configuration files.");

/** @param {Buffer} data @param {string[]} files @param {boolean} legacy @returns {Change & {pid: number}} */
function readRecord(data, files, legacy) {
  /** @type {unknown} */
  let value;
  try { value = JSON.parse(data.toString("utf8")); } catch { throw invalidRecord(); }
  if (!value || typeof value !== "object" || !("v" in value) ||
      !("pid" in value) || typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0 ||
      !("id" in value) || typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id) ||
      !("before" in value) || !Array.isArray(value.before) || value.before.length !== files.length ||
      !("after" in value) || !Array.isArray(value.after) || value.after.length !== files.length ||
      !value.after.every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x))) throw invalidRecord();
  const scope = "scope" in value ? value.scope : undefined;
  const scoped = (value.v === 2 || value.v === 3) && scope === digest(JSON.stringify(files));
  if (!scoped && !(legacy && value.v === 1)) throw invalidRecord();
  if (value.v === 3 && (!("checksum" in value) ||
      value.checksum !== recoveryDigest(files, value.id, value.pid, value.before, value.after))) throw invalidRecord();
  const before = value.before.map(source => {
    if (source === null) return null;
    if (typeof source !== "string") throw invalidRecord();
    // Buffer's decoder tolerates incomplete input. Undo needs exact bytes.
    const bytes = Buffer.from(source, "base64");
    if (bytes.toString("base64") !== source) throw invalidRecord();
    return bytes;
  });
  return { id: value.id, pid: value.pid, before, after: value.after, data };
}

/** No setup should ever repair a pair solely because one file is missing.
 * Only interrupted writes initiated by this checkout carry an undo record.
 * @param {string} journal @param {string[]} files @param {Recovery} [options]
 */
function recoverChanges(journal, files, { check = false, legacy = false } = {}) {
  const data = readCurrent(journal);
  if (!data) return false;
  if (check) throw new Error("Installation was interrupted. Run npm run personal to recover the configuration.");
  const record = readRecord(data, files, legacy);
  if (record.pid !== process.pid) {
    let active = true;
    try { process.kill(record.pid, 0); } catch (error) { active = errorCode(error) !== "ESRCH"; }
    if (active) throw new Error("Another setup is still running. Wait for it to finish.");
  }
  const completed = files.every((file, i) => tag(readCurrent(file)) === record.after[i]);
  if (completed) clear(journal, files, record);
  else restore(journal, files, record);
  return true;
}

/** @param {string} root @param {Pick<Recovery, "check">} [options] */
function recoverSetup(root, options = {}) {
  return recoverChanges(journalPath(root), paths(root), { ...options, legacy: true });
}

/** @param {string} root @param {object} config @param {string} envText @param {boolean} [force] */
function savePair(root, config, envText, force) {
  const files = paths(root);
  const prior = files.map(readCurrent);
  if (!force && prior.some(Boolean)) throw new Error("Another setup already created a configuration. Existing files were kept.");
  const next = [JSON.stringify(config, null, 2) + "\n", envText];
  saveChanges(journalPath(root), files, prior, next);
}

/** @param {string} journal @param {string[]} files @param {(Buffer | null)[]} prior @param {Bytes[]} next */
function saveChanges(journal, files, prior, next) {
  if (files.length !== prior.length || prior.length !== next.length || !files.length) throw new Error("Incomplete configuration update.");
  // Check every destination before opening a recovery record. An editor
  // may already have saved the last file while the first was being reviewed.
  // Each publish still checks again immediately before replacing its file.
  if (!files.every((file, i) => matches(file, prior[i]))) {
    throw new Error("Files changed during setup. Review the current configuration and retry.");
  }
  const after = next.map(digest);
  const changed = after.map((version, i) => tag(prior[i]) !== version);
  if (!changed.some(Boolean)) return;
  const id = randomUUID();
  const pid = process.pid;
  const before = prior.map(s => s === null ? null : s.toString("base64"));
  const scope = digest(JSON.stringify(files));
  const checksum = recoveryDigest(files, id, pid, before, after);
  const data = Buffer.from(JSON.stringify({ v: 3, scope, id, pid, before, after, checksum }));
  const change = { id, before: prior, after, data };
  publish(journal, data, null, id);
  verifyRecord(journal, change);
  try {
    for (let i = 0; i < files.length; i++) {
      if (changed[i]) publish(files[i], next[i], prior[i], id);
      else if (!matches(files[i], prior[i])) throw new Error("Files changed during setup. Retry after checking the profile.");
    }
    if (!files.every((file, i) => tag(readCurrent(file)) === after[i])) {
      throw new Error("Configuration changed during setup. Review the existing files.");
    }
  } catch (error) {
    restore(journal, files, change);
    throw error;
  }
  clear(journal, files, change);
}

module.exports = { readCurrent, recoverChanges, saveChanges, recoverSetup, savePair };
