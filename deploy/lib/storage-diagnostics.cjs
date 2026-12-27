"use strict";

/**
 * @typedef {Extract<import("../../relay/readiness").Inspection, {state: "ready"}>} Ready
 * @typedef {{id: string, status: "fail" | "warn" | "info", code: string, message: string, action?: string}} Finding
 */

/** @param {number} count @param {string} item */
function quantity(count, item) {
  return count + " " + item + (count === 1 ? "" : "s");
}

/**
 * Both local commands report the same counts and recovery instructions.
 * A prior on-disk registration check can already have identified a damaged file.
 * @param {Ready} result
 * @param {boolean} [registrationFailure]
 * @returns {Finding[]}
 */
function storageFindings(result, registrationFailure = false) {
  /** @type {Finding[]} */
  const rows = [];
  if (result.deviceListUnavailable && !registrationFailure) {
    rows.push({
      id: "device_list", status: "fail", code: "device_list_unavailable",
      message: "The running relay cannot read the registered computer list.",
      action: "Keep the original records. Check access to the data folder and restore any missing files from a verified backup before pairing again.",
    });
  } else if (result.credentialsPending && !registrationFailure) {
    rows.push({
      id: "registration_files", status: "fail", code: "registration_pending",
      message: "The relay cannot confirm its active registrations.",
      action: "Check whether a synchronization tool replaced local data. Restore the last verified files and check again before changing access.",
    });
  }

  const { storage } = result;
  const action = "Keep Pi and the relay running. Check free space and access to the relay data folder, then run this check again before restarting.";
  if (storage?.state === "pending") {
    const { reads, writes, transcripts, observedSeconds } = storage;
    const unsaved = writes > 0 || transcripts > 0;
    if (unsaved || !result.credentialsPending) {
      const items = [
        reads && quantity(reads, "read"),
        writes && quantity(writes, "metadata write"),
        transcripts && quantity(transcripts, "transcript"),
      ].filter(Boolean);
      rows.push({
        id: "storage", status: unsaved ? "fail" : "warn",
        code: unsaved ? "storage_writes_pending" : "storage_reads_pending",
        message: "Waiting for storage for " + observedSeconds + " s. Retries pending for " + items.join(", ") + ".",
        action,
      });
    }
  } else if (result.metadataPending && !result.credentialsPending) {
    rows.push({ id: "storage", status: "warn", code: "metadata_pending",
      message: "Some relay settings or delivery records are waiting for storage.", action });
  } else if (storage?.state === "cleared" && !rows.length && !registrationFailure) {
    rows.push({ id: "storage", status: "info", code: "storage_cleared",
      message: "Storage retries cleared after " + storage.observedSeconds + " s of observed delays. Check recent messages in Pi." });
  }
  return rows;
}

module.exports = { storageFindings };
