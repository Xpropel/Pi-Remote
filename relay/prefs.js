"use strict";
/**
 * Relay-managed storage for cross-device theme preference sync (R4-1).
 *
 * One record per account {subset, rev, updatedAt}: subset contains only the shared appearance fields
 * (plus additive mobileNav; whitelist in cleanPrefsSubset), and rev is a monotonic relay counter --
 * conflicts resolve by rev and arrival order (LWW), ignoring client clocks.
 *
 * Persistence follows AccountIndex: data/accounts/<safeKey(accountId)>/prefs.json via
 * tmp + fsync + rename (mode 0o600). Keep the live and last verified
 * disk revisions separate while a temporarily unavailable write retries.
 */
const fs = require("node:fs");
const { readMetadata, writeMetadata, sameRevision, syncParent, isRecord } = require("./metadata");
const path = require("node:path");
const { safeKey } = require("./index");
const { fileErrorCode, log } = require("./util");

/**
 * @import {Stats} from "node:fs"
 * @import {WriteProgress} from "./metadata"
 * @typedef {{theme?: string, chrome?: string, font?: string, size?: number, mono?: string, mobileNav?: "list" | "drawer"}} Subset
 * @typedef {{subset: Subset, rev: number, updatedAt: number, navRev: number, navEdit?: string}} Preference
 * @typedef {Preference & {persisted?: false, savedNavRev?: number}} Snapshot
 * @typedef {Snapshot & {changed: boolean, conflict?: true}} Receipt
 * @typedef {{info?: Stats, saved: Preference | null, live: Preference | null, savedNavRev: number}} Profile
 * @typedef {{id: string, expectedNavRev?: number}} Edit
 */

/** Sync whitelist fields: faces/color are internal skin details; per-device behavior fields are excluded. */
const PREFS_FIELDS = /** @type {const} */ (["theme", "chrome", "font", "size", "mono", "mobileNav"]);
const PREFS_EDIT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FIELD_VALUE_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Ingress sanitization: keep whitelisted fields and check shapes individually (string identifiers <= 32 chars;
 * size integer in 10..32). Invalid fields are dropped instead of rejecting the entire payload; returns null
 * only when no valid fields remain. Enum validation belongs on the UI side (cleanStyleSubset / loadStyle).
 * Isomorphism with cleanStyleSubset (round 4 review A-2): every value accepted by the UI must pass here
 * (UI set is a subset of relay set), enforced by test/prefs-sync.test.mjs.
 * @param {unknown} raw @returns {Subset | null}
 */
function cleanPrefsSubset(raw) {
  if (!isRecord(raw)) return null;
  /** @type {Subset} */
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
 * @param {Subset} left @param {Subset} right
 */
function prefsSubsetsEqual(left, right) {
  if (!left || !right) return false;
  for (const field of PREFS_FIELDS) {
    if (left[field] !== right[field]) return false;
  }
  return true;
}

/** An unreadable record stays unavailable. Do not overwrite it with defaults.
 * @param {Record<string, unknown>} raw @returns {Preference | null} */
function cleanRecord(raw) {
  const subset = cleanPrefsSubset(raw.subset);
  const rev = typeof raw.rev === "number" && Number.isSafeInteger(raw.rev) && raw.rev >= 0 ? raw.rev : null;
  if (!subset || rev == null) return null;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  // Pre-confirm records have only a global revision. Count that as the
  // last possible nav change. Appearance-only writes leave this stamp alone.
  const navRev = subset.mobileNav ? (raw.navRev ?? rev) : 0;
  if (typeof navRev !== "number" || !Number.isSafeInteger(navRev) || navRev < 0 || navRev > rev) return null;
  const navEdit = subset.mobileNav && typeof raw.navEdit === "string" && PREFS_EDIT_RE.test(raw.navEdit) ? raw.navEdit : null;
  return { subset, rev, updatedAt, navRev, ...(navEdit ? { navEdit } : {}) };
}

/** @param {string} file */
function revision(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid preference file");
  return info;
}

/** @param {string} file @param {Stats | undefined} info */
function readPreferences(file, info) {
  if (!info) return null;
  const data = readMetadata(file, () => true, true);
  const row = data && cleanRecord(data);
  if (!row || !sameRevision(info, revision(file))) throw new Error("Cannot verify preferences");
  return row;
}

/** @param {Preference | null} first @param {Preference | null} other */
function equivalent(first, other) {
  return first === other || !!(first && other && first.rev === other.rev &&
    first.updatedAt === other.updatedAt && first.navRev === other.navRev &&
    first.navEdit === other.navEdit && prefsSubsetsEqual(first.subset, other.subset));
}

/** @param {Preference | null} previous @param {Preference | null} next */
function newer(previous, next) {
  if (!next) return false;
  if (!previous) return true;
  if (next.rev <= previous.rev || next.navRev < previous.navRev) return false;
  return next.navRev > previous.rev || (next.navRev === previous.navRev &&
    next.navEdit === previous.navEdit && next.subset.mobileNav === previous.subset.mobileNav);
}

class PrefsStore {
  /**
   * @param {string} accountsDir same root as AccountIndex
   * @param {(account: string, record: Snapshot | null) => void} [onRecovered]
   * @param {(account: string, record: Preference) => void} [onSaved]
   */
  constructor(accountsDir, onRecovered, onSaved) {
    this.onSaved = onSaved;
    this.onRecovered = onRecovered;
    this.dir = accountsDir;
    /** @type {Set<string>} */
    this._pendingReads = new Set();
    /** @type {Set<string>} */
    this._pendingWrites = new Set();
    /** @type {Map<string, Profile>} */
    this.cache = new Map();
  }

  /** @param {string} accountId */
  _file(accountId) {
    return path.join(this.dir, safeKey(accountId), "prefs.json");
  }

  // A stable identity needs no reparse. Accept a later complete revision
  // only when we have no unsaved work. A lost file, an older revision or
  // two different values for the same revision must never enable an edit.
  /** @param {string} accountId */
  _current(accountId) {
    let profile = this.cache.get(accountId);
    let advanced = false;
    try {
      const file = this._file(accountId);
      const info = revision(file);
      if (!profile || !sameRevision(info, profile.info)) {
        const row = readPreferences(file, info);
        if (!profile) {
          profile = { info, saved: row, live: row, savedNavRev: row?.navRev ?? 0 };
          this.cache.set(accountId, profile);
        } else if (equivalent(row, profile.saved)) {
          profile.info = info;
        } else if (equivalent(row, profile.live)) {
          // A rename may have succeeded before directory sync failed.
          profile.saved = profile.live;
          profile.info = info;
        } else if (!this._pendingWrites.has(accountId) && newer(profile.saved, row)) {
          profile.live = profile.saved = row;
          profile.savedNavRev = row?.navRev ?? 0;
          profile.info = info;
          advanced = true;
        } else throw new Error("Preference revision changed");
      }
    } catch {
      this._pendingReads.add(accountId);
      return;
    }
    if (this._pendingReads.delete(accountId) || advanced) {
      this.onRecovered?.(accountId, this._snapshot(accountId, profile.live));
    }
    return profile;
  }

  /** @param {string} accountId */
  get(accountId) {
    return this._current(accountId)?.live;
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
   * @param {string} accountId @param {Subset} subset @param {number} [now]
   * @param {number | null} [baseRev] @param {Edit | null} [edit] @returns {Receipt | null}
   */
  set(accountId, subset, now = Date.now(), baseRev = null, edit = null) {
    const profile = this._current(accountId);
    if (!profile) return null;
    const current = profile.live;
    if (edit?.expectedNavRev !== undefined && edit.expectedNavRev !== (current?.navRev ?? 0)) {
      const snapshot = current ?? { subset: {}, rev: 0, navRev: 0, updatedAt: 0 };
      return { ...this._receipt(accountId, snapshot, false), conflict: true };
    }
    const merged = current && current.subset ? { ...current.subset, ...subset } : { ...subset };
    if (current && prefsSubsetsEqual(merged, current.subset)) return this._receipt(accountId, current, false);
    if (current && baseRev !== null && Number.isInteger(baseRev) && baseRev >= 0 && baseRev < current.rev) {
      log("prefs sync: stale baseRev (baseRev=" + baseRev + ", current rev=" + current.rev + "); merging fields in arrival order");
    }
    const rev = (current?.rev ?? 0) + 1;
    if (!Number.isSafeInteger(rev)) return null;
    const navChanged = merged.mobileNav !== current?.subset.mobileNav;
    const navRev = navChanged ? rev : (current?.navRev ?? 0);
    const navEdit = navChanged ? edit?.id : current?.navEdit;
    const record = { subset: merged, rev, updatedAt: now, navRev, ...(navEdit ? { navEdit } : {}) };
    if (!this._persist(accountId, profile, record)) return null;
    profile.live = record;
    return this._receipt(accountId, record, true);
  }

  /** @param {string} accountId @param {Preference} record @param {boolean} changed @returns {Receipt} */
  _receipt(accountId, record, changed) {
    return { ...record, changed, ...this._durability(accountId) };
  }

  get storageBacklog() {
    return { reads: this._pendingReads.size, writes: this._pendingWrites.size };
  }

  /** @param {string} accountId @param {Preference | null} record @returns {Snapshot | null} */
  _snapshot(accountId, record) {
    return record && this._pendingWrites.has(accountId) ? { ...record, ...this._durability(accountId) } : record;
  }

  /** @param {string} accountId @returns {{persisted?: false, savedNavRev?: number}} */
  _durability(accountId) {
    return this._pendingWrites.has(accountId) ?
      { persisted: false, savedNavRev: this.cache.get(accountId)?.savedNavRev } : {};
  }

  /** @param {string} accountId */
  snapshot(accountId) {
    const record = this.get(accountId);
    return record === undefined ? undefined : this._snapshot(accountId, record);
  }

  get writePending() { return this._pendingWrites.size > 0; }
  get readPending() { return this._pendingReads.size > 0; }

  retryWrites() {
    for (const accountId of this._pendingReads) if (!this._pendingWrites.has(accountId)) this.get(accountId);
    for (const accountId of this._pendingWrites) {
      const profile = this._current(accountId);
      if (!profile?.live) continue;
      this._persist(accountId, profile, profile.live);
      if (!this._pendingWrites.has(accountId)) this.onSaved?.(accountId, profile.live);
    }
  }

  /** @param {string} accountId @param {Profile} profile @param {Preference} record */
  _persist(accountId, profile, record) {
    const file = this._file(accountId);
    let stale = false;
    /** @type {WriteProgress} */
    const commit = {
      verifyCurrent: () => {
        if (!sameRevision(revision(file), profile.info)) {
          stale = true;
          throw new Error("Preferences changed before publication");
        }
      },
    };
    try {
      if (record === profile.saved) {
        syncParent(file);
        if (!sameRevision(revision(file), profile.info)) throw new Error("Preferences changed during sync");
      } else {
        writeMetadata(file, record, commit);
        const info = revision(file);
        if (!info || !commit.staged || info.ino !== commit.staged.ino || info.dev !== commit.staged.dev ||
            info.size !== commit.staged.size || !equivalent(record, readPreferences(file, info))) {
          throw new Error("Preference write could not be verified");
        }
        profile.info = info;
        profile.saved = record;
      }
      profile.savedNavRev = record.navRev;
      this._pendingWrites.delete(accountId);
    } catch (writeError) {
      if (stale) {
        this._pendingReads.add(accountId);
        return false;
      }
      if (!this._pendingWrites.has(accountId)) {
        if (commit.syncing || commit.installed) log("prefs fsync failed (will retry)", fileErrorCode(writeError) || "io");
        else log("failed to persist prefs (will retry)", fileErrorCode(writeError) || "io");
      }
      this._pendingWrites.add(accountId);
    }
    return true;
  }
}

module.exports = { PrefsStore, cleanPrefsSubset, PREFS_FIELDS, PREFS_EDIT_RE };
