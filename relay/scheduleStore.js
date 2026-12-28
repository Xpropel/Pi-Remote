"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { safeKey } = require("./index");
const { fileErrorCode, log } = require("./util");
const { isRecord, removedEntries } = require("./metadata");
const { ScheduleFile } = require("./scheduleFile");
const { prepareHandoff } = require("./scheduleHandoff");
const {
  SCHEDULE_CONFIRM_MS, SCHEDULE_RETAIN_MS, SAVE_ERROR, UNCONFIRMED, markFailed, newScheduleId, scheduleCid, matchesTarget,
  pastRetention, awaitingReceipt, decodeTable, persistOf, wireOf,
} = require("./scheduleRecord");

/**
 * @import { Entry, Fields, Target } from "./scheduleRecord"
 * @import { WriteProgress } from "./metadata"
 * @typedef {{entry: Entry, fireNo: number}} Run
 * @typedef {{shared: boolean, revision?: string | null, previous?: string | null, fenced?: boolean}} Access
 * @typedef {{now?: () => number, isDeleted?: (entry: Entry) => boolean | undefined,
 *   access?: (entry: Entry) => Access}} StoreOptions
 * @typedef {{rooms: Map<string, Entry[]>, intents: Map<string, Entry>}} Projection
 */

// Roster projection and idle eviction both examine many rooms in a row.
// Index only on demand and keep references to the existing records. State
// transitions mutate those records in place, so live receipt and retention
// decisions are still made at read time. A replacement or rollback must
// drop both projections together, including when the table size is unchanged.
/** @type {readonly Entry[]} */
const EMPTY = Object.freeze([]);
/** @extends {Map<string, Entry>} */
class ScheduleBucket extends Map {
  /** @type {ScheduleFile | null} */
  source = null;
  /** @type {Projection | undefined} */
  #index;
  /** @type {Entry[] | undefined} */
  #work;
  #oldestTerminal = Infinity;

  /** @param {string} id @param {Entry} entry */
  set(id, entry) {
    this.#index = undefined;
    this.touch(entry);
    return super.set(id, entry);
  }
  /** @param {string} id */
  delete(id) {
    this.#index = this.#work = undefined;
    return super.delete(id);
  }
  clear() {
    this.#index = this.#work = undefined;
    this.#oldestTerminal = Infinity;
    super.clear();
  }

  // A late receipt or a scope change can move the retention boundary.
  // Remember a lower bound so a replaced row can cause an early scan
  // but never postpone one. A fresh scan computes the exact bound again.
  /** @param {Entry} entry */
  touch(entry) {
    this.#work = undefined;
    if (entry.state !== "armed" && entry.state !== "held") {
      this.#oldestTerminal = Math.min(this.#oldestTerminal, entry.stateAt);
    }
  }

  /** @param {number} now @returns {readonly Entry[]} */
  expire(now) {
    if (now - this.#oldestTerminal <= SCHEDULE_RETAIN_MS) return EMPTY;
    this.#oldestTerminal = Infinity;
    const expired = [];
    for (const [id, entry] of this) {
      if (pastRetention(entry, now)) {
        this.delete(id);
        expired.push(entry);
      } else if (entry.state !== "armed" && entry.state !== "held") {
        this.#oldestTerminal = Math.min(this.#oldestTerminal, entry.stateAt);
      }
    }
    return expired;
  }

  // Recovery flags also clear without a state transition. Compact the
  // working set in place on each read, in original table order. The
  // caller takes its own snapshot before running callbacks.
  /** @returns {readonly Entry[]} */
  candidates() {
    const work = this.#work ?? [];
    let count = 0;
    for (const entry of this.#work ?? this.values()) {
      if (entry.retireReason !== "access_changed" && (entry.state === "armed" || entry.state === "held" ||
          entry.deliveryPending || entry._checkReceiptUntil || entry._restoreAlert)) work[count++] = entry;
    }
    work.length = count;
    this.#work = work;
    return work;
  }

  #project() {
    if (this.#index) return this.#index;
    /** @type {Projection["rooms"]} */
    const rooms = new Map();
    /** @type {Projection["intents"]} */
    const intents = new Map();
    for (const entry of this.values()) {
      const rows = rooms.get(entry.roomId);
      if (rows) rows.push(entry);
      else rooms.set(entry.roomId, [entry]);
      if (entry.creationKey) intents.set(entry.creationKey, entry);
    }
    this.#index = { rooms, intents };
    return this.#index;
  }
  /** @param {string} id */
  room(id) {
    return this.size ? this.#project().rooms.get(id) ?? EMPTY : EMPTY;
  }
  /** @param {string} key */
  intent(key) {
    return this.size ? this.#project().intents.get(key) : undefined;
  }
}

class ScheduleStore {
  /** accountsDir matches InboxStore/PrefsStore: data/accounts/<safeKey(accountId)>/schedules.json.
   * @param {string | null | undefined} accountsDir @param {StoreOptions} [opts] */
  constructor(accountsDir, opts = {}) {
    this.dir = accountsDir ? path.resolve(accountsDir) : null;
    this._isDeleted = opts.isDeleted;
    this._access = opts.access;
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    /** @type {Map<string, ScheduleBucket>} */
    this._accounts = new Map();
    /** Room keys awaiting a broadcast. @type {Set<string>} */
    this._dirtyRooms = new Set();
    /** @type {Set<string>} */
    this._deferredRooms = new Set();
    /** @type {WeakMap<Set<() => void>, Set<string>>} */
    this._waiting = new WeakMap();
    /** @type {Set<string>} */
    this._pendingReads = new Set();
    /** @type {Set<string>} */
    this._pendingWrites = new Set();
    this._scanPending = false;
  }

  /** @param {string} accountId */
  _file(accountId) {
    return this.dir ? path.join(this.dir, safeKey(accountId), "schedules.json") : null;
  }

  /** @param {string} accountId @param {ReturnType<typeof ScheduleFile.load>} [preload] */
  _load(accountId, preload) {
    let bucket = this._accounts.get(accountId);
    if (bucket) return bucket;
    bucket = new ScheduleBucket();
    const snapshot = preload ?? ScheduleFile.load(this._file(accountId), this._pendingReads.has(accountId));
    const raw = snapshot?.raw;
    const decoded = raw && (!raw.accountId || raw.accountId === accountId) && decodeTable(accountId, raw, this._file(accountId));
    // Deletion and sharing lookups can fail independently, including
    // partway through a table. A cached prefix could fire and then
    // overwrite every remaining timer on the next whole-account save.
    let pending = raw === null ? false : null;
    if (raw && decoded) {
      try { pending = this._restore(bucket, decoded, raw.entries.some(item => isRecord(item) && !!item.handoff)); }
      catch { /* retry from the original file */ }
    }
    if (!snapshot || pending === null) {
      if (raw && !this._pendingReads.has(accountId)) log("unable to verify schedule records. No deliveries or writes until the table is readable:", this._file(accountId));
      this._pendingReads.add(accountId);
      return new ScheduleBucket();
    }
    bucket.source = snapshot.source;
    this._accounts.set(accountId, bucket);
    // Commit recovery before another batch can replace the ticket file.
    if (pending) this._pendingWrites.add(accountId);
    if (this._pendingReads.delete(accountId)) {
      for (const entry of bucket.values()) {
        if (entry.retireReason !== "access_changed") this._noteDirty(entry);
      }
    }
    return bucket;
  }

  /** @param {ScheduleBucket} bucket @param {Entry[]} decoded @param {boolean} pending */
  _restore(bucket, decoded, pending) {
    const removed = removedEntries(decoded, this._isDeleted);
    if (!removed) return null;
    const now = this._now();
    for (const entry of decoded) {
      // Terminal entries are kept 24h for display; prune expired ones on load to prevent unbounded growth.
      if (removed.has(entry) || pastRetention(entry, now)) {
        pending = true;
        continue;
      }
      // Scope changes can be committed just before a stop or crash.
      // Reconcile the persisted target before considering any delivery.
      if (this._applyAccess(entry, now)) pending = true;
      if (entry.retireReason === "access_changed") {
        bucket.set(entry.id, entry);
        continue;
      }
      // A stop, reset or host receipt can arrive before the first tick.
      // Publish a possibly sent run as uncertain immediately, never as
      // an armed job that could be canceled or dispatched again.
      if (entry._interrupted) {
        delete entry._interrupted;
        markFailed(entry, UNCONFIRMED, entry.firedCount + 1);
        entry.stateAt = now;
        pending = true;
      }
      // The relay can finish reading this table after a device has already
      // returned. A past heartbeat still belongs to the offline interval.
      if (entry.kind === "every" && entry.state === "armed" && !entry.deliveryPending && entry.nextAt < now) {
        entry._missedOffline = true;
      }
      if (entry.deviceId && (entry.deliveryPending || entry._unconfirmedFire)) {
        // A task may have been created many hours before the interrupted
        // run. Count read retries from recovery, not from creation.
        entry._checkReceiptUntil = now + SCHEDULE_CONFIRM_MS;
      }
      if (entry.state !== "armed" && entry.state !== "held") entry._restoreAlert = true;
      bucket.set(entry.id, entry);
    }
    return pending;
  }

  /** @param {string} accountId */
  saved(accountId) {
    return !this._pendingReads.has(accountId) && !this._pendingWrites.has(accountId);
  }

  /** @param {string} accountId */
  unavailable(accountId) {
    return this._pendingReads.has(accountId);
  }

  /** @param {string} accountId */
  current(accountId) {
    if (!this.dir) return true;
    const bucket = this._load(accountId);
    if (bucket.source?.current()) return true;
    if (!this.unavailable(accountId)) this._pendingWrites.add(accountId);
    return false;
  }

  /** @param {string} accountId @param {WriteProgress} [progress] */
  _persist(accountId, progress) {
    const file = this._file(accountId);
    if (!file) return true;
    const bucket = this._load(accountId);
    if (!bucket.source || !this.current(accountId)) return false;
    const now = this._now();
    this._pruneBucket(bucket, now);
    const payload = { v: 1, accountId, entries: [...bucket.values()].map(persistOf) };
    try {
      bucket.source.write(payload, progress);
    } catch (writeError) {
      if (!this._pendingWrites.has(accountId)) log("schedule table persist failed:", fileErrorCode(writeError) || "unverified write");
      this._pendingWrites.add(accountId);
      return false;
    }
    if (this._pendingWrites.delete(accountId)) {
      for (const entry of bucket.values()) {
        delete entry._uncertainCreation;
        if (!entry._cancelPending) continue;
        delete entry._cancelPending;
        this._noteDirty(entry);
      }
    }
    return true;
  }

  /** @param {ScheduleBucket} bucket @param {number} now */
  _pruneBucket(bucket, now) {
    const expired = bucket.expire(now);
    for (const entry of expired) this._noteDirty(entry);
    return expired.length > 0;
  }

  /** Retention also applies when no further updates occur in this account.
   * @param {number} now */
  expireRetained(now) {
    for (const [accountId, bucket] of this._accounts) {
      if (this._pruneBucket(bucket, now)) this._pendingWrites.add(accountId);
    }
  }

  get storageBacklog() {
    return { reads: this._pendingReads.size + Number(this._scanPending === true), writes: this._pendingWrites.size };
  }

  get writePending() { return this._pendingWrites.size > 0; }
  get readPending() { return this._pendingReads.size > 0 || this._scanPending === true; }

  retryWrites() {
    // Retry failed reads on the maintenance tick. Unrelated room
    // changes must not repeatedly open a temporarily unreadable file.
    if (this._deferredRooms.size) {
      for (const key of this._deferredRooms) this._dirtyRooms.add(key);
      this._deferredRooms.clear();
    }
    for (const accountId of this._pendingReads) this._load(accountId);
    if (this._scanPending) this.primeAll();
    for (const accountId of this._pendingWrites) this._persist(accountId);
  }

  /** Never hand a prompt to the extension without a durable dispatch marker.
   * @param {Entry} entry @param {number} fireNo @param {number} now */
  beginFire(entry, fireNo, now) {
    return this.beginFires([{ entry, fireNo }], now);
  }

  /** All timers of one account share an atomic file. Mark a group that
   * became due on the same tick in a single rewrite, before any send.
   * @param {readonly Run[]} group @param {number} now @param {ReturnType<typeof prepareHandoff> | null} [handoff] */
  beginFires(group, now, handoff = null) {
    const accountId = group[0]?.entry.accountId;
    if (!accountId || group.some(item => item.entry.accountId !== accountId || item.entry._firing)) return false;
    for (const [index, { entry, fireNo }] of group.entries()) {
      if (entry.lastError === SAVE_ERROR) delete entry.lastError;
      entry._firing = { fireNo, cid: scheduleCid(entry, fireNo), at: now };
      if (handoff) entry._firing.handoff = handoff.tickets[index];
    }
    /** @type {WriteProgress} */
    const commit = {};
    const saved = this._persist(accountId, commit);
    for (const { entry } of group) {
      if (!saved) {
        entry._firing = null;
        if (entry.lastError === SAVE_ERROR) continue;
        entry.lastError = SAVE_ERROR;
      }
      this._noteDirty(entry);
    }
    // The directory sync can fail after installing the in-flight
    // markers. No command was sent. Restore the armed state now, or
    // retain it for a durable retry before shutdown or the next batch.
    if (!saved && commit.installed) this.saveUpdate(accountId);
    return saved;
  }

  /** Prepare one account at a time. A failed ticket write or fsync
   * blocks that command and the remaining group. The successful prefix
   * keeps its dispatch markers and can still resolve independently.
   * @template {Run} T
   * @param {readonly T[]} pending @param {number} now
   * @param {(run: T) => boolean} ready @param {(run: T) => void} deliver */
  dispatchGroup(pending, now, ready, deliver) {
    const accountId = pending[0]?.entry.accountId;
    const bucket = this._accounts.get(accountId);
    if (!bucket) return;
    // Maintenance listeners and earlier host deliveries may settle,
    // postpone or remove work after the engine collected the due list.
    // Never arm an old object, even when a replacement has the same ID.
    const group = pending.filter(({ entry, fireNo }) =>
      bucket.get(entry.id) === entry && entry.state === "armed" && !entry.deliveryPending &&
      !entry._firing && !entry._missedOffline && entry.firedCount + 1 === fireNo &&
      entry.nextAt <= now && now < entry.expireAt);
    // A single run has no ticket for recovery. Check before installing
    // its marker. In a batch, check before spending each individual ticket.
    if (!group.length || (group.length === 1 && !ready(group[0]))) return;
    const file = this._file(accountId);
    let handoff;
    let keep = false;
    let deferred = false;
    let index = 0;
    try {
      if (group.length > 1 && file) {
        if (this._pendingWrites.has(accountId) && !this.saveUpdate(accountId)) return;
        if (!this.current(accountId)) throw new Error("Schedule table unavailable");
        handoff = prepareHandoff(file, group.length);
      }
      if (!this.beginFires(group, now, handoff)) {
        // A crash before rollback must not lose the only evidence that
        // none of these prepared commands crossed the socket boundary.
        keep = this._pendingWrites.has(accountId);
        return;
      }
      for (; index < group.length; index++) {
        const run = group[index];
        if (!run.entry._firing) continue;
        if (group.length > 1 && !ready(run)) {
          run.entry._firing = null;
          this._noteDirty(run.entry);
          deferred = true;
          continue;
        }
        if (handoff) {
          handoff.spend(index);
          if (!this.current(accountId)) throw new Error("Schedule table changed during handoff");
        }
        delete run.entry._firing.handoff;
        deliver(run);
      }
      if (deferred) keep = !this.saveUpdate(accountId);
    } catch (error) {
      log("scheduled group interrupted:", fileErrorCode(error) || "handoff failed");
      for (const { entry } of group.slice(index)) {
        if (entry._firing && !entry._firing.handoff) continue; // possibly sent
        entry._firing = null;
        if (entry.state !== "armed") continue;
        entry.lastError = SAVE_ERROR;
        this._noteDirty(entry);
      }
      if (handoff) keep = !this.saveUpdate(accountId);
    } finally {
      handoff?.close(keep);
    }
  }

  /** @param {Entry} entry */
  _noteDirty(entry) {
    const key = `${entry.accountId}|${entry.roomId}`;
    this._deferredRooms.delete(key);
    this._dirtyRooms.add(key);
  }

  get hasDirtyRooms() { return this._dirtyRooms.size > 0; }

  // Retain only the key. The next flush must resolve current coordinates,
  // recipients and previews from scratch.
  /** @param {string} key */
  deferRoomUpdate(key) {
    if (!this._dirtyRooms.has(key)) this._deferredRooms.add(key);
  }

  // Coalesce updates behind a single catalog transaction. Its owner
  // invalidates the old read handle before resuming registered callbacks.
  /** @param {string} key @param {Set<() => void>} barrier @param {() => void} resume */
  afterCommit(key, barrier, resume) {
    const waiting = this._waiting.get(barrier);
    if (waiting) {
      waiting.add(key);
      return;
    }
    const keys = new Set([key]);
    this._waiting.set(barrier, keys);
    barrier.add(() => {
      this._waiting.delete(barrier);
      for (const name of keys) this._dirtyRooms.add(name);
      resume();
    });
  }

  /** Drain room keys (accountId|roomId) modified since the previous broadcast flush. */
  drainDirtyRooms() {
    if (!this._dirtyRooms.size) return [];
    const out = [...this._dirtyRooms];
    this._dirtyRooms.clear();
    return out;
  }

  /** Preload the primary account during wiring.
   * @param {string} accountId */
  prime(accountId) {
    if (accountId) this._load(accountId);
  }

  /**
   * Scan accountsDir and load every existing schedules.json: timers are relay-global, so every account's
   * armed schedules must resume on restart without waiting for room activity (bucketed by payload.accountId).
   */
  primeAll() {
    if (!this.dir) return;
    const loaded = new Set([...this._accounts.keys(), ...this._pendingReads].map(safeKey));
    let names;
    try { names = fs.readdirSync(this.dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name); }
    catch (error) { this._scanPending = fileErrorCode(error) !== "ENOENT"; return; }
    let pending = false;
    for (const name of names) {
      if (loaded.has(name)) continue;
      const file = path.join(this.dir, name, "schedules.json");
      const snapshot = ScheduleFile.load(file, this._scanPending);
      const raw = snapshot?.raw;
      if (raw === undefined) { pending = true; continue; }
      if (!raw) continue;
      const first = raw.entries[0];
      const accountId = raw.accountId || (first && typeof first === "object" && "accountId" in first ? first.accountId : null);
      if (typeof accountId === "string" && accountId && name === safeKey(accountId)) this._load(accountId, snapshot);
    }
    this._scanPending = pending;
  }

  _knownAccounts() {
    return [...this._accounts.keys()];
  }

  /** Create an armed schedule (caller has already validated input and enforced limits).
   * @param {string} accountId @param {Fields} fields @returns {Entry | null} */
  create(accountId, fields, now = this._now()) {
    const bucket = this._load(accountId);
    if (this.unavailable(accountId) || (fields.creationKey && this.findCreation(accountId, fields.creationKey, now))) return null;
    /** @type {Entry} */
    const entry = {
      id: newScheduleId(),
      accountId,
      roomId: fields.roomId,
      deviceId: fields.deviceId || null,
      text: fields.text,
      segment: fields.segment,
      ...(fields.kind === "once" ? { kind: fields.kind, at: fields.at } : { kind: fields.kind, intervalMs: fields.intervalMs }),
      nextAt: fields.nextAt,
      firedCount: 0,
      expireAt: fields.expireAt,
      state: "armed",
      createdAt: now,
      stateAt: now,
    };
    if (this._access && entry.deviceId) {
      const access = this._access(entry);
      if (!access.shared) return null;
      if (access.revision) entry._accessRevision = access.revision;
    }
    // Replacing an offline recovery copy must commit both states at once.
    // Retain the earlier creation key so a replay can only reconcile it.
    const held = fields.replaces && bucket.get(fields.replaces);
    /** @type {Entry | undefined} */
    let retired;
    if (fields.replaces) {
      if (!held || held.state !== "held" || held.roomId !== entry.roomId || held.deviceId !== entry.deviceId) return null;
      retired = { ...held, state: "retired", retireReason: "replaced", stateAt: now };
      bucket.set(held.id, retired);
      entry.replaces = held.id;
    }
    if (fields.creationKey) entry.creationKey = fields.creationKey;
    if (fields.maxFires) entry.maxFires = fields.maxFires;
    bucket.set(entry.id, entry);
    /** @type {WriteProgress} */
    const commit = {};
    if (!this._persist(accountId, commit)) {
      bucket.delete(entry.id);
      if (held) bucket.set(held.id, held);
      if (!commit.installed) return null;
      // The rename happened but directory sync failed. Try to restore
      // the previous table before reporting a failed creation. If even
      // replacement fails, keep the visible timer and its original retry
      // key. A second request may only reconcile this same timer.
      /** @type {WriteProgress} */
      const rollback = {};
      if (this._persist(accountId, rollback)) return null;
      this._pendingWrites.add(accountId);
      if (rollback.installed) return null;
      entry._uncertainCreation = true;
      if (held && retired) bucket.set(held.id, retired);
      bucket.set(entry.id, entry);
    }
    this._noteDirty(entry);
    return entry;
  }

  // A withdrawn intent still reserves its key until retention expires.
  // Losing the reservation can create two records with one key, making
  // the entire table ambiguous and unreadable on the next restart.
  /** @param {string} accountId @param {string} key @param {number} now @returns {Entry | {withdrawn: true} | null} */
  findCreation(accountId, key, now) {
    const entry = this._load(accountId).intent(key);
    if (!entry || pastRetention(entry, now)) return null;
    return entry.retireReason === "access_changed" ? { withdrawn: true } : entry;
  }

  /** @param {string} accountId @param {string} id */
  get(accountId, id) {
    const entry = this._load(accountId).get(id);
    return entry && entry.retireReason !== "access_changed" && !pastRetention(entry, this._now()) ? entry : null;
  }

  /** IDs are unique within a table. Never use load order to route a receipt.
   * @param {string} id @param {Target | null} [sourceRoom] */
  findById(id, sourceRoom) {
    if (sourceRoom?.accountId) {
      const entry = this.get(sourceRoom.accountId, id);
      return entry && matchesTarget(entry, sourceRoom) ? entry : null;
    }
    let found = null;
    for (const accountId of this._accounts.keys()) {
      const entry = this.get(accountId, id);
      if (!entry || (sourceRoom && !matchesTarget(entry, sourceRoom))) continue;
      if (found) return null;
      found = entry;
    }
    return found;
  }

  // Keep a withdrawn job only for the normal terminal retention period.
  // Never expose its body, revive an old handoff, or reinterpret a wider
  // project list as consent to run a prompt queued under an earlier grant.
  /** @param {Entry} entry @param {number} now */
  _applyAccess(entry, now) {
    if (!this._access || entry.retireReason === "access_changed") return false;
    const access = this._access(entry);
    if (access.shared && (!access.fenced || !entry._accessRevision ||
        entry._accessRevision === access.revision || entry._accessRevision === access.previous)) {
      if (!access.revision || entry._accessRevision === access.revision) return false;
      entry._accessRevision = access.revision;
      return true;
    }
    entry.state = "retired";
    entry.retireReason = "access_changed";
    entry.stateAt = now;
    entry._firing = null;
    for (const flag of /** @type {const} */ (["deliveryPending", "_checkReceiptUntil", "_restoreAlert", "_interrupted",
      "_unconfirmedFire", "_canceledFire", "_confirmedFire", "_cancelPending"])) delete entry[flag];
    return true;
  }

  /** @param {string} accountId @param {string} deviceId */
  restrict(accountId, deviceId) {
    const now = this._now();
    let changed = false;
    const bucket = this._load(accountId);
    for (const entry of bucket.values()) {
      if (entry.deviceId && entry.deviceId !== deviceId) continue;
      if (this._applyAccess(entry, now)) {
        bucket.touch(entry);
        changed = true;
      }
    }
    if (changed) this.saveUpdate(accountId);
  }

  /** Drop all matching entries in one write. A late command callback must not restore a purged timer.
   * @param {string} accountId @param {(entry: Entry) => boolean} matches */
  purgeSessions(accountId, matches) {
    const bucket = this._load(accountId);
    let removed = 0;
    for (const [id, entry] of bucket) {
      if (!matches(entry)) continue;
      entry._firing = null;
      bucket.delete(id);
      this._noteDirty(entry);
      removed++;
    }
    if (removed && !this._persist(accountId)) this._pendingWrites.add(accountId);
    return removed;
  }

  /** Persist state transition and mark the room dirty (all engine transitions go through here).
   * @param {Entry} entry @param {number} [now] @param {Set<string> | null} [writes] */
  update(entry, now = this._now(), writes = null) {
    entry.stateAt = now;
    this._accounts.get(entry.accountId)?.touch(entry);
    this._noteDirty(entry);
    if (writes) {
      writes.add(entry.accountId);
      return false; // not yet committed
    }
    return this.saveUpdate(entry.accountId);
  }

  /** @param {string} accountId */
  saveUpdate(accountId) {
    const saved = this._persist(accountId);
    if (!saved) this._pendingWrites.add(accountId);
    return saved;
  }

  /** Outbound room schedule list: all armed plus retained retired/failed entries (section 3.7), sorted by createdAt.
   * @param {string} accountId @param {string} roomId @param {number} [now] @param {string | null} [deviceId] */
  listRoom(accountId, roomId, now = this._now(), deviceId) {
    const rows = this._load(accountId).room(roomId);
    if (!rows.length) return [];
    const out = [];
    for (const entry of rows) {
      if (deviceId && entry.deviceId && entry.deviceId !== deviceId) continue;
      if (entry.retireReason === "access_changed" || entry.retireReason === "replaced") continue;
      if (pastRetention(entry, now)) continue;
      out.push(wireOf(entry));
    }
    if (out.length > 1) out.sort((left, right) => left.createdAt - right.createdAt);
    return out;
  }

  /** Pending final receipts need a deadline even after retirement. They do not count as armed. */
  armedEntries(includePending = false, includeRecovery = false) {
    const out = [];
    for (const bucket of this._accounts.values()) {
      for (const entry of bucket.candidates()) {
        if (entry.state === "armed" || (includePending && entry.deliveryPending) || (includeRecovery && (entry.state === "held" || entry._checkReceiptUntil || entry._restoreAlert))) out.push(entry);
      }
    }
    return out;
  }

  /** @param {string} accountId @param {string | null} [roomId] */
  armedCount(accountId, roomId = null, includeHeld = false) {
    let armed = 0;
    const bucket = this._load(accountId);
    for (const entry of roomId ? bucket.room(roomId) : bucket.candidates()) {
      if (entry.state === "armed" || (includeHeld && entry.state === "held")) armed += 1;
    }
    return armed;
  }

  /** @param {string} roomId @param {string | null} [accountId] @returns {readonly Entry[]} */
  _roomEntries(roomId, accountId) {
    if (accountId) return this._accounts.get(accountId)?.room(roomId) ?? EMPTY;
    const entries = [];
    for (const bucket of this._accounts.values()) {
      for (const entry of bucket.room(roomId)) entries.push(entry);
    }
    return entries;
  }

  /** @param {Target} room */
  keepsRoom(room, now = this._now()) {
    for (const entry of this._roomEntries(room.id, room.accountId)) {
      if (pastRetention(entry, now) || !matchesTarget(entry, room)) continue;
      if (entry.state === "armed" || entry.state === "held" || awaitingReceipt(entry)) return true;
    }
    return false;
  }

  /** Session end applies only to the copy whose host is leaving.
   * @param {string} roomId @param {Target | null} [target] */
  armedOfRoom(roomId, target) {
    const armed = [];
    for (const entry of this._roomEntries(roomId, target?.accountId)) {
      if (entry.state === "armed" && entry.retireReason !== "access_changed" && (!target || matchesTarget(entry, target))) armed.push(entry);
    }
    return armed;
  }
}

module.exports = { ScheduleStore };
