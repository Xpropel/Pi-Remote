"use strict";

// Read-only. Use --data-dir for rooms and --accounts-dir for registrations.
// A running service can change a catalog during a check. Stop it before
// the definitive check, backup or upgrade. Never start it to inspect data.
const fs = require("node:fs");
const path = require("node:path");
const { RESTORE_MARKER, BACKUP_MARKER, processActive } = require("../../relay/dirLock.js");
const { inspectDataFile } = require("../../relay/inspectData.js");
const { sameRevision } = require("../../relay/metadata.js");

const ROOT = path.resolve(__dirname, "..", "..");
const counts = { files: 0, bytes: 0, registries: 0, catalogs: 0, pendingRemovals: 0, armedSchedules: 0, heldSchedules: 0 };
const warnings = new Set();
const failures = new Set();
let busy = false;
// An offline copy may be mounted read-only in a throwaway container.
// Require a complete stopped volume, but do not require write access.
const offline = process.argv.slice(2).includes("--offline");

function paths(args) {
  const parsed = {};
  let modeSeen = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--offline" && !modeSeen) {
      modeSeen = true;
      continue;
    }
    const name = { "--data-dir": "rooms", "--accounts-dir": "accounts" }[args[i]];
    const value = args[++i];
    if (typeof name !== "string" || parsed[name] || !value?.trim() || value.startsWith("--")) return null;
    parsed[name] = value;
  }
  const rooms = path.resolve(ROOT, parsed.rooms || process.env.PI_REMOTE_DATA_DIR || "data/rooms");
  const accounts = path.resolve(ROOT, parsed.accounts || process.env.PI_REMOTE_ACCOUNTS_DIR || "data/accounts");
  return rooms === accounts ? null : { rooms, accounts };
}

function checkLock(dir, label) {
  const file = path.join(dir, ".relay.lock");
  const version = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!version) return;
  if (!version.isFile() || version.size > 4096 || version.nlink !== 1) {
    failures.add("Cannot verify the " + label + " lock.");
    return;
  }
  let owner;
  try { owner = JSON.parse(fs.readFileSync(file, "utf8").split("\n", 1)[0]); }
  catch { warnings.add("The " + label + " lock is incomplete. Check the previous service."); }
  const pid = Number(owner?.pid ?? owner);
  if (processActive(pid, owner?.birth)) {
    busy = true;
    warnings.add("A relay process (pid " + pid + ") still holds the " + label + " directory. Stop it before upgrading.");
  }
}

function inspect(relative, file) {
  switch (inspectDataFile(relative, file, counts)) {
    case "invalid_cleanup":
      failures.add("The relay cleanup journal is incomplete or belongs to another account. Preserve the original data.");
      break;
    case "invalid_schedules":
      failures.add("A scheduled message table is invalid or belongs to another account.");
      break;
    case "invalid_owner":
      failures.add("The transcript owner binding cannot be verified. Restore the original profile marker.");
      break;
    case "invalid_credentials":
      failures.add("Registration data is incomplete or invalid. Keep the original files and use a verified backup.");
      break;
    case "invalid_operations":
      failures.add("Operation receipts are incomplete or unavailable. Preserve the database and its journal together.");
      break;
    case "invalid_catalog":
      failures.add("A session catalog is incomplete, belongs to another location or has an outstanding journal.");
      break;
    case "registry":
      counts.registries++;
      break;
    case "interrupted":
      counts.registries++;
      warnings.add("A registration ends with an interrupted activity record. Keep a private backup.");
      break;
    case "legacy":
    case "catalog":
      counts.catalogs++;
      break;
  }
}

function walk(dir, relative, depth, roots) {
  const before = fs.lstatSync(dir);
  if (!before.isDirectory() || depth > 40) {
    failures.add("A data directory is linked, unreadable or too deeply nested.");
    return;
  }
  fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK | (offline ? 0 : fs.constants.W_OK));
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (file === roots.accounts || file === roots.rooms) continue;
    const entry = fs.lstatSync(file);
    const child = relative + "/" + name;
    if (entry.isDirectory()) {
      inspect(child, file);
      walk(file, child, depth + 1, roots);
    } else if (entry.isFile() && entry.nlink === 1) {
      fs.accessSync(file, fs.constants.R_OK);
      counts.files++;
      counts.bytes += entry.size;
      inspect(child, file);
    } else {
      failures.add("Data contains a link or a non-regular file. Inspect the private volume.");
    }
  }
  if (!sameRevision(before, fs.lstatSync(dir))) failures.add("Data changed during the check. Check again while stopped.");
}

function checkTree(roots, label) {
  const dir = roots[label];
  if (fs.lstatSync(path.join(path.dirname(dir), RESTORE_MARKER), { throwIfNoEntry: false })) {
    failures.add("The selected data is part of an unfinished restore.");
    return;
  }
  if (fs.lstatSync(path.join(path.dirname(dir), BACKUP_MARKER), { throwIfNoEntry: false })) {
    failures.add("This is an offline backup. Restore it to a separate directory before use.");
    return;
  }
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
    if (offline) failures.add("Missing " + label + " directory. Verify the selected volume.");
    else console.log("[check] " + label + " directory is not initialized.");
    return;
  }
  if (!fs.lstatSync(dir).isDirectory()) {
    failures.add("Expected a regular " + label + " directory.");
    return;
  }
  checkLock(dir, label);
  walk(dir, label, 0, roots);
  try {
    const volume = fs.statfsSync(dir);
    if (volume.bavail * volume.bsize < counts.bytes) warnings.add("Free space may be insufficient for a backup on the same disk.");
  } catch { /* Optional capacity estimate. */ }
}

function main() {
  const roots = paths(process.argv.slice(2));
  if (!roots) failures.add("Use distinct --data-dir and --accounts-dir directories.");
  else for (const label of ["rooms", "accounts"]) {
    try { checkTree(roots, label); }
    catch { failures.add("Could not inspect " + label + ". Check mounts and file permissions."); }
  }
  console.log("[check] " + counts.files + " files, " + counts.bytes + " bytes, " +
    counts.registries + " registration files, " + counts.catalogs + " session catalogs.");
  if (counts.pendingRemovals) {
    console.log("[check] Pending relay removals " + counts.pendingRemovals + ". Local cleanup resumes on startup.");
  }
  if (counts.armedSchedules || counts.heldSchedules) {
    console.log("[check] Schedules active " + counts.armedSchedules + ", held for review " + counts.heldSchedules + ".");
  }
  for (const message of warnings) console.log("[check] WARNING: " + message);
  if (busy && offline) failures.add("An offline check requires a stopped relay.");
  if (failures.size) {
    for (const message of failures) console.error("[check] FAILURE: " + message);
    console.error("[check] Stop and resolve these issues before upgrading. No data was modified.");
    process.exitCode = 1;
  } else {
    console.log(busy ? "[check] Preliminary check only. Repeat with the relay stopped." :
      "[check] Data verification passed. No data was modified.");
  }
}

main();
