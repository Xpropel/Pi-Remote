"use strict";
// Configuration updates can span the checkout and the Pi profile. The
// private undo record contains prior bytes, never a list of paths to trust.
// Recovery receives the same fixed destinations from the caller.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const journalPath = root => path.join(root, ".pi-remote-setup.pending");
const paths = root => [path.join(root, "relay", "config.json"), path.join(root, ".env")];
const tag = bytes => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");

function readCurrent(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("Expected a regular file at " + file + ". Existing files were kept.");
  return fs.readFileSync(file);
}

function syncParent(file) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = fs.openSync(path.dirname(file), "r");
    fs.fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function publish(file, bytes, prior, id) {
  const stage = path.join(path.dirname(file), ".pi-remote-setup-" + id + ".tmp");
  let created = false;
  try {
    const fd = fs.openSync(stage, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (tag(readCurrent(file)) !== tag(prior)) throw new Error("Configuration changed during setup. Review both files before retrying.");
    if (prior === null) fs.linkSync(stage, file);
    else fs.renameSync(stage, file);
    syncParent(file);
  } finally {
    if (created) fs.rmSync(stage, { force: true });
  }
}

function clear(file, files, id) {
  for (const dir of new Set(files.map(f => path.dirname(f)))) {
    fs.rmSync(path.join(dir, ".pi-remote-setup-" + id + ".tmp"), { force: true });
  }
  fs.unlinkSync(file);
  syncParent(file);
}

function restore(journal, files, record) {
  const current = files.map(readCurrent);
  const before = record.before.map(s => s === null ? null : Buffer.from(s, "base64"));
  const changed = current.map((bytes, i) => tag(bytes) !== tag(before[i]));
  // Validate the entire pair first. If another program edited even one file,
  // preserve both and the recovery record for a deliberate manual decision.
  if (current.some((bytes, i) => changed[i] && tag(bytes) !== record.after[i])) {
    throw new Error("Configuration was edited after an interrupted setup. Keep the affected files and the recovery record private. Reconcile them before retrying.");
  }
  for (let i = 0; i < files.length; i++) {
    if (!changed[i]) continue;
    const file = files[i];
    if (before[i] === null) {
      fs.unlinkSync(file);
      syncParent(file);
    } else publish(file, before[i], current[i], randomUUID());
  }
  clear(journal, files, record.id);
}

/** No setup should ever repair a pair solely because one file is missing.
 * Only interrupted writes initiated by this checkout carry an undo record. */
function recoverChanges(journal, files, { check = false, legacy = false } = {}) {
  const data = readCurrent(journal);
  if (!data) return false;
  if (check) throw new Error("Installation was interrupted. Run npm run personal to recover the configuration.");
  let record;
  try { record = JSON.parse(data); } catch { /* use a content-free error */ }
  const sameTargets = (legacy && record?.v === 1) || (record?.v === 2 && record.scope === tag(JSON.stringify(files)));
  if (!sameTargets || !Number.isSafeInteger(record.pid) || record.pid <= 0 ||
      typeof record.id !== "string" || !/^[a-f0-9-]{36}$/.test(record.id) ||
      !Array.isArray(record.before) || record.before.length !== files.length || !record.before.every(x => x === null || typeof x === "string") ||
      !Array.isArray(record.after) || record.after.length !== files.length || !record.after.every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x))) {
    throw new Error("Cannot read the setup recovery record. Keep it private and verify the selected profile and configuration files.");
  }
  if (record.pid !== process.pid) {
    let active = true;
    try { process.kill(record.pid, 0); } catch (error) { active = error.code !== "ESRCH"; }
    if (active) throw new Error("Another setup is still running. Wait for it to finish.");
  }
  const completed = files.every((file, i) => tag(readCurrent(file)) === record.after[i]);
  if (completed) clear(journal, files, record.id);
  else restore(journal, files, record);
  return true;
}

function recoverSetup(root, options = {}) {
  return recoverChanges(journalPath(root), paths(root), { ...options, legacy: true });
}

function savePair(root, config, envText, force) {
  const files = paths(root);
  const prior = files.map(readCurrent);
  if (!force && prior.some(Boolean)) throw new Error("Another setup already created a configuration. Existing files were kept.");
  const next = [JSON.stringify(config, null, 2) + "\n", envText];
  saveChanges(journalPath(root), files, prior, next);
}

function saveChanges(journal, files, prior, next) {
  if (files.length !== prior.length || prior.length !== next.length || !files.length) throw new Error("Incomplete configuration update.");
  const record = {
    v: 2, scope: tag(JSON.stringify(files)), id: randomUUID(), pid: process.pid,
    before: prior.map(s => s === null ? null : s.toString("base64")),
    after: next.map(tag),
  };
  if (files.every((file, i) => tag(prior[i]) === record.after[i])) return;
  publish(journal, JSON.stringify(record), null, record.id);
  try {
    for (let i = 0; i < files.length; i++) {
      if (tag(prior[i]) === record.after[i]) {
        if (tag(readCurrent(files[i])) !== record.after[i]) throw new Error("Files changed during setup. Retry after checking the profile.");
        continue;
      }
      publish(files[i], next[i], prior[i], record.id);
    }
  } catch (error) {
    restore(journal, files, record);
    throw error;
  }
  clear(journal, files, record.id);
}

module.exports = { readCurrent, recoverChanges, saveChanges, recoverSetup, savePair };
