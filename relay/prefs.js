"use strict";
/**
 * Relay-managed storage for cross-device theme preference sync (R4-1).
 *
 * One record per account {subset, rev, updatedAt}: subset contains only the shared appearance fields
 * (plus additive mobileNav; whitelist in cleanPrefsSubset), and rev is a monotonic relay counter --
 * conflicts resolve by rev and arrival order (LWW), ignoring client clocks.
 *
 * Persistence follows AccountIndex: data/accounts/<safeKey(accountId)>/prefs.json via
 * tmp + fsync + rename (mode 0o600). Memory is primary and disk is only for restart recovery:
 * write failures log and degrade to memory-only without failing sync.
 */
const { readMetadata, writeMetadata } = require("./metadata");
const path = require("node:path");
const { safeKey } = require("./index");
const { log } = require("./util");

/** Sync whitelist fields: faces/color are internal skin details; per-device behavior fields are excluded. */
const PREFS_FIELDS = ["theme", "chrome", "font", "size", "mono", "mobileNav"];
const PREFS_EDIT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FIELD_VALUE_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Ingress sanitization: keep whitelisted fields and check shapes individually (string identifiers <= 32 chars;
 * size integer in 10..32). Invalid fields are dropped instead of rejecting the entire payload; returns null
 * only when no valid fields remain. Enum validation belongs on the UI side (cleanStyleSubset / loadStyle).
 * Isomorphism with cleanStyleSubset (round 4 review A-2): every value accepted by the UI must pass here
 * (UI set is a subset of relay set), enforced by test/prefs-sync.test.mjs.
 */
function cleanPrefsSubset(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const key of PREFS_FIELDS) {
    const value = raw[key];
    if (key === "size") {
      if (typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 32) out.size = value;
    } else if (key === "mobileNav") {
      // P11 additive: mobile navigation mode; accepts only list/drawer (legacy relays omit it and clients keep default list)
      if (value === "list" || value === "drawer") out.mobileNav = value;
    } else if (typeof value === "string" && value.length >= 1 && value.length <= 32 && FIELD_VALUE_RE.test(value)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Subset equality for the no-change short-circuit in PrefsStore.set. Cleaned
 * subsets are flat maps of primitives (strings plus the integer `size`) over a
 * fixed field whitelist, so comparing field by field over PREFS_FIELDS is a
 * full deep comparison here — no nested values can exist after cleaning.
 */
function prefsSubsetsEqual(left, right) {
  if (!left || !right) return false;
  for (const field of PREFS_FIELDS) {
    if (left[field] !== right[field]) return false;
  }
  return true;
}

/** An unreadable record stays unavailable. Do not overwrite it with defaults. */
function cleanRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const subset = cleanPrefsSubset(raw.subset);
  const rev = Number.isSafeInteger(raw.rev) && raw.rev >= 0 ? raw.rev : null;
  if (!subset || rev == null) return null;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  // Pre-confirm records have only a global revision. Count that as the
  // last possible nav change. Appearance-only writes leave this stamp alone.
  const navRev = subset.mobileNav ? (raw.navRev ?? rev) : 0;
  if (!Number.isSafeInteger(navRev) || navRev < 0 || navRev > rev) return null;
  const navEdit = subset.mobileNav && typeof raw.navEdit === "string" && PREFS_EDIT_RE.test(raw.navEdit) ? raw.navEdit : null;
  return { subset, rev, updatedAt, navRev, ...(navEdit ? { navEdit } : {}) };
}

class PrefsStore {
  /** @param {string} accountsDir same root as AccountIndex (data/accounts) */
  constructor(accountsDir, onRecovered) {
    this.onRecovered = onRecovered;
    this.dir = accountsDir;
    /** @type {Map<string, {subset: object, rev: number, updatedAt: number} | null>} accountId -> record (null = checked, absent) */
    this._pendingReads = new Set();
    this._pendingWrites = new Set();
    this.cache = new Map();
  }

  _file(accountId) {
    return path.join(this.dir, safeKey(accountId), "prefs.json");
  }

  /** Current record (or null). Lazy-loads from disk on first access, then serves from memory. */
  get(accountId) {
    if (this.cache.has(accountId)) return this.cache.get(accountId);
    const raw = readMetadata(this._file(accountId), cleanRecord, this._pendingReads.has(accountId));
    if (raw === undefined) {
      this._pendingReads.add(accountId);
      return undefined;
    }
    const record = raw ? cleanRecord(raw) : null;
    this.cache.set(accountId, record);
    if (this._pendingReads.delete(accountId)) this.onRecovered?.(accountId, record);
    return record;
  }

  /**
   * Write a subset. Legacy clients send all fields while newer clients send only changed fields
   * (e.g., P11 {mobileNav}), so fields are merged: omitted fields keep their current values instead
   * of being wiped (audit relay low-25). Full payloads behave identically under LWW.
   * baseRev is diagnostic only: stale values still resolve by arrival order, with a log line.
   * rev increments from the current value (starting at 1); updatedAt uses the relay clock.
   * Updates memory first, then attempts disk persistence (failures degrade to memory-only).
   * No-change short-circuit: when the merged subset deep-equals the current
   * one, the write is an echo, not a change — return the live record flagged
   * changed:false without bumping rev, touching updatedAt, or persisting.
   * The viewer handler uses the flag to skip the prefs_changed broadcast
   * while still answering the sender with prefs_saved. The flag rides on a
   * shallow copy so the stored record (and its on-disk JSON) never carries it.
   */
  set(accountId, subset, now = Date.now(), baseRev = null, edit = null) {
    const current = this.get(accountId);
    if (current === undefined) return null;
    if (edit?.expectedNavRev !== undefined && edit.expectedNavRev !== (current?.navRev ?? 0)) {
      const snapshot = current ?? { subset: {}, rev: 0, navRev: 0, updatedAt: 0 };
      return { ...this._receipt(accountId, snapshot, false), conflict: true };
    }
    const merged = current && current.subset ? { ...current.subset, ...subset } : { ...subset };
    if (current && prefsSubsetsEqual(merged, current.subset)) return this._receipt(accountId, current, false);
    if (current && Number.isInteger(baseRev) && baseRev >= 0 && baseRev < current.rev) {
      log("prefs sync: stale baseRev (baseRev=" + baseRev + ", current rev=" + current.rev + "); merging fields in arrival order");
    }
    const rev = (current?.rev ?? 0) + 1;
    if (!Number.isSafeInteger(rev)) return null;
    const navChanged = merged.mobileNav !== current?.subset.mobileNav;
    const navRev = navChanged ? rev : (current?.navRev ?? 0);
    const navEdit = navChanged ? edit?.id : current?.navEdit;
    const record = { subset: merged, rev, updatedAt: now, navRev, ...(navEdit ? { navEdit } : {}) };
    this.cache.set(accountId, record);
    this._persist(accountId, record);
    return this._receipt(accountId, record, true);
  }

  _receipt(accountId, record, changed) {
    return { ...record, changed, ...(this._pendingWrites.has(accountId) ? { persisted: false } : {}) };
  }

  get storageBacklog() {
    return { reads: this._pendingReads.size, writes: this._pendingWrites.size };
  }

  get writePending() { return this._pendingWrites.size > 0; }
  get readPending() { return this._pendingReads.size > 0; }

  retryWrites() {
    for (const accountId of this._pendingReads) this.get(accountId);
    for (const accountId of this._pendingWrites) this._persist(accountId, this.cache.get(accountId));
  }

  _persist(accountId, record) {
    const file = this._file(accountId);
    const commit = {};
    try {
      writeMetadata(file, record, commit);
      this._pendingWrites.delete(accountId);
    } catch (writeError) {
      if (!this._pendingWrites.has(accountId)) {
        if (commit.syncing || commit.installed) log("prefs fsync failed (will retry)", writeError.code || "io");
        else log("failed to persist prefs (will retry)", writeError.code || "io");
      }
      this._pendingWrites.add(accountId);
    }
  }
}

module.exports = { PrefsStore, cleanPrefsSubset, PREFS_FIELDS, PREFS_EDIT_RE };
