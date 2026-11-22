"use strict";
/**
 * ackFp reconciliation (design §3.5 / §7): keyed ends (devices and viewers) report the
 * fingerprint of the account content key (ACK) they hold after auth. The relay never
 * sees or stores the ACK itself — only 16-hex fingerprints, kept in memory only.
 * When the ends of one account disagree, every reporting end receives a key_mismatch
 * warning frame so the user can re-sync the key. Convergence clears the warned state,
 * so a later divergence warns again instead of being swallowed by the earlier one.
 */
const { errorFrame } = require("./wire");

/** A valid ackFp is exactly contentKeyFpChars lowercase hex characters. */
function isAckFp(value) {
  return typeof value === "string" && /^[0-9a-f]{16}$/.test(value);
}

function createAckTracker() {
  // accountId -> Map(endId -> { ackFp, notify })
  const accounts = new Map();
  // accountId -> signature of the divergence that was already warned about
  // (the sorted distinct fingerprints joined), to avoid warning on every report
  // while the same disagreement persists.
  const warned = new Map();

  const distinctFps = (accountId) => {
    const ends = accounts.get(accountId);
    if (!ends) return [];
    return [...new Set([...ends.values()].map((end) => end.ackFp))].sort();
  };

  /** The one agreed fingerprint for an account, or null while unknown or diverged. */
  const knownAckFp = (accountId) => {
    const fingerprints = distinctFps(accountId);
    return fingerprints.length === 1 ? fingerprints[0] : null;
  };

  /**
   * Record (or refresh) one end's report. notify(frame) fires on every reporting end
   * of the account when a NEW divergence appears. Returns the consensus afterwards.
   */
  function report(accountId, endId, ackFp, notify) {
    if (!accountId || !endId || !isAckFp(ackFp) || typeof notify !== "function") return knownAckFp(accountId);
    let reportedEnds = accounts.get(accountId);
    if (!reportedEnds) {
      reportedEnds = new Map();
      accounts.set(accountId, reportedEnds);
    }
    const prevEnd = reportedEnds.get(endId);
    const currentEnd = { ackFp, notify, warnedSig: prevEnd ? prevEnd.warnedSig : null };
    reportedEnds.set(endId, currentEnd);
    const fingerprints = distinctFps(accountId);
    if (fingerprints.length > 1) {
      const signature = fingerprints.join(",");
      // The warning frame lists the conflicting fingerprints so each end can show
      // exactly which copies disagree; the ACK itself is never part of any frame.
      const frame = errorFrame("key_mismatch");
      frame.ackFps = fingerprints;
      if (warned.get(accountId) !== signature) {
        warned.set(accountId, signature);
        for (const end of reportedEnds.values()) {
          end.warnedSig = signature;
          try { end.notify(frame); } catch {}
        }
      } else if (currentEnd.warnedSig !== signature) {
        // Late-joining endpoint reporting during an already-warned divergence:
        // warn only this newly reporting end without re-spamming already-warned ends.
        currentEnd.warnedSig = signature;
        try { currentEnd.notify(frame); } catch {}
      }
    } else {
      warned.delete(accountId);
      for (const end of reportedEnds.values()) end.warnedSig = null;
    }
    return knownAckFp(accountId);
  }

  /** Drop one end (disconnect / revoke). If the rest agree again afterwards, a future
   *  divergence must warn again, so the warned marker is cleared on convergence. */
  function forget(accountId, endId) {
    const reportedEnds = accounts.get(accountId);
    if (!reportedEnds) return;
    reportedEnds.delete(endId);
    if (!reportedEnds.size) {
      accounts.delete(accountId);
      warned.delete(accountId);
      return;
    }
    if (distinctFps(accountId).length <= 1) {
      warned.delete(accountId);
      for (const end of reportedEnds.values()) end.warnedSig = null;
    }
  }

  /** Drop all connection-scoped ends for a revoked device/viewer prefix. */
  function forgetPrefix(accountId, prefix) {
    if (!accountId || !prefix) return;
    const reportedEnds = accounts.get(accountId);
    if (!reportedEnds) return;
    let removed = false;
    for (const key of [...reportedEnds.keys()]) {
      if (key === prefix || key.startsWith(prefix)) {
        reportedEnds.delete(key);
        removed = true;
      }
    }
    if (!removed) return;
    if (!reportedEnds.size) {
      accounts.delete(accountId);
      warned.delete(accountId);
      return;
    }
    if (distinctFps(accountId).length <= 1) {
      warned.delete(accountId);
      for (const end of reportedEnds.values()) end.warnedSig = null;
    }
  }

  return { report, forget, forgetPrefix, knownAckFp };
}

/** One tracker per relay process, lazily attached to the shared relay context so the
 *  local and viewer channels reconcile against the same per-account state. */
function ackTrackerOf(relayContext) {
  if (!relayContext.ackTracker) relayContext.ackTracker = createAckTracker();
  return relayContext.ackTracker;
}

module.exports = { createAckTracker, ackTrackerOf, isAckFp };
