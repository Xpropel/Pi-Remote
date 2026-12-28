"use strict";

// Read-only checks for backups and container upgrades. These must not
// construct a live index or open a catalog in read/write mode. Return
// categories only, so an operator report cannot contain a private row.
const { safeKey } = require("./index");
const { inspectCleanupJournal } = require("./sessionCleanup");
const { inspectOperations } = require("./operationLedger");
const { readBinding } = require("./personalData");
const { inspectCredentials } = require("./credentialFiles");
const { inspectCatalog, inspectLegacyCatalog } = require("./catalogDatabase");
const rosters = new Map([["device-tokens.jsonl", "token"], ["viewers.jsonl", "viewer"], ["devices.jsonl", "device"]]);

/**
 * @param {string} relative
 * @param {string} file
 * @param {{armedSchedules: number, heldSchedules: number, pendingRemovals: number}} [counts]
 */
function inspectDataFile(relative, file, counts) {
  if (relative === "rooms/.pi-remote-profile.json") {
    try { return readBinding(file) ? "owner" : "invalid_owner"; }
    catch { return "invalid_owner"; }
  }
  if (!relative.startsWith("accounts/")) return null;
  if (relative === "accounts/operations.sqlite") {
    try { inspectOperations(file); return "operations"; }
    catch { return "invalid_operations"; }
  }
  if (/^accounts\/operations\.sqlite-(?:journal|wal|shm)$/.test(relative)) return "invalid_operations";
  const parts = relative.split("/");
  if (parts.length === 3 && parts[2] === "pending-removals.json") {
    try {
      const pending = inspectCleanupJournal(file, parts[1]);
      if (counts) counts.pendingRemovals += pending;
      return "cleanup";
    } catch { return "invalid_cleanup"; }
  }
  if (parts.length === 3 && parts[2] === "schedules.json") {
    try {
      const { armed, held } = require("./scheduleRecovery").inspectSchedules(file);
      if (counts) {
        counts.armedSchedules += armed;
        counts.heldSchedules += held;
      }
      return "schedules";
    } catch { return "invalid_schedules"; }
  }
  if (parts.length === 4 && parts[2] === "sessions") {
    if (/\.sqlite-(?:journal|shm|wal)$/.test(parts[3])) return "invalid_catalog";
    try {
      if (parts[3].endsWith(".sqlite")) {
        const { account, device } = inspectCatalog(file);
        if (parts[1] !== safeKey(account) || parts[3] !== safeKey(device) + ".sqlite") return "invalid_catalog";
        return "catalog";
      }
      if (parts[3].endsWith(".jsonl")) {
        inspectLegacyCatalog(file);
        return "legacy";
      }
    } catch { return "invalid_catalog"; }
    return null;
  }
  const kind = relative === "accounts/index.jsonl" ? "account" : parts.length === 3 && rosters.get(parts[2]);
  if (!kind) return null;
  const result = inspectCredentials(file, kind);
  if (result === "interrupted") return result;
  return result === "verified" ? "registry" : "invalid_credentials";
}

module.exports = { inspectDataFile };
