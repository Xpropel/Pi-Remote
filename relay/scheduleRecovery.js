"use strict";
// A backup cannot account for messages sent after it was created. Keep
// their content and cadence reviewable, but never authorize a new send
// from that snapshot alone. Called only on a new, offline recovery copy.
const fs = require("node:fs");
const path = require("node:path");
const { safeKey } = require("./index");
const { sameRevision, writeMetadata } = require("./metadata");
const { decodeTable } = require("./scheduleRecord");

function invalid() {
  throw Object.assign(new Error("Scheduled message records could not be verified."), { code: "INVALID_SCHEDULES" });
}

function tableAt(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) invalid();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  const table = JSON.parse(text);
  if (table?.v !== 1 || !Array.isArray(table.entries) || typeof table.accountId !== "string" ||
      !table.accountId || path.basename(path.dirname(file)) !== safeKey(table.accountId) ||
      !decodeTable(table.accountId, table, file) || !sameRevision(stat, fs.lstatSync(file))) invalid();
  return { table, stat };
}

function inspectSchedules(file) {
  const { table } = tableAt(file);
  let armed = 0, held = 0;
  for (const item of table.entries) {
    if (item.state === "armed") armed++;
    else if (item.state === "held") held++;
  }
  return { armed, held };
}

function holdAfterRestore(accounts) {
  let count = 0;
  const at = Date.now();
  for (const entry of fs.readdirSync(accounts, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const file = path.join(accounts, entry.name, "schedules.json");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
    const { stat, table } = tableAt(file);
    let changed = 0;
    for (const item of table.entries) {
      if (item.state !== "armed") continue;
      item.state = "held";
      item.stateAt = at;
      // Do not attribute an older queue acknowledgement or unspent
      // ticket to the restored copy. A new send requires a new identity.
      for (const key of ["deliveryPending", "inFlight", "handoff", "lastConfirmed", "lastCanceled",
        "canceledBeforeAck", "unconfirmedFire", "lastError"]) delete item[key];
      changed++;
    }
    if (!changed) continue;
    if (!decodeTable(table.accountId, table, file)) invalid();
    writeMetadata(file, table, {
      verifyCurrent() { if (!sameRevision(stat, fs.lstatSync(file))) invalid(); },
    });
    if (inspectSchedules(file).armed !== 0) invalid();
    count += changed;
  }
  return count;
}

module.exports = { inspectSchedules, holdAfterRestore };
