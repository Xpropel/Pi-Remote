// Inbox ledger (wave 1, D section 1): relay-side single source of truth for the global "awaiting attention" list.
// Stores metadata only (room, dialog id, kind, short title, timestamp) -- never bodies (no options/message/prefill).
// Titles are the short summaries already present on dialog_open (<= 120 chars, same limit as slots).
// Persistence follows PrefsStore: per-account inbox.json (data/accounts/<safeKey>/inbox.json),
// tmp + fsync + rename, mode 0600. Persistence exists only to preserve unread items across restarts; memory is primary.
// Write failures (disk full / read-only) are logged and memory keeps serving without taking down the relay.
"use strict";
const fs = require("node:fs");
const { randomBytes } = require("node:crypto");
const { readMetadata, hasEntries, writeMetadata, removedEntries } = require("./metadata");
const path = require("node:path");
const { safeKey } = require("./index");
const { fileErrorCode, log } = require("./util");

/** Pending cap per account: overflow evicts done first, then error; waiting is never evicted (section 1.2). */
const INBOX_PENDING_MAX = 50;
/** Tombstone retention: expired tombstones are pruned during load/persist (section 1.2). */
const INBOX_TOMB_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Field caps matching slot/protocol limits (dialogId <= 64, title <= 120). */
const INBOX_TITLE_MAX = 120;
/** Sealed title ct cap: mirrors protocol limits.inboxTitleEncMax ((b+), crypto.dialog). */
const INBOX_TITLE_ENC_MAX = 1024;
const INBOX_KEY_MAX = 240;

const KINDS = /** @type {const} */ (["waiting", "error", "done"]);
const SUBKINDS = /** @type {const} */ (["dialog", "prompt", "ask", "turn", "schedule"]);
const GONE_REASONS = /** @type {const} */ (["answered", "resolved", "timeout", "dismissed", "stale"]);

/**
 * @typedef {typeof GONE_REASONS[number]} GoneReason
 * @typedef {{key: string, accountId: string, roomId: string, deviceId: string | null, at: number,
 *   dialogKind?: string, title?: string, titleEnc?: string, answerable?: boolean}} Alert
 * @typedef {Alert & {kind: typeof KINDS[number], subkind: typeof SUBKINDS[number], receiptId?: string}} WireEntry
 * @typedef {WireEntry & {_restored?: boolean}} Entry
 * @typedef {{entries: Map<string, Entry>, tombs: Map<string, {goneAt: number, goneReason: GoneReason}>,
 *   changedTurns?: Set<string>}} Bucket
 * @typedef {{entry: Entry, prev?: Entry, created: boolean, retained: boolean, evicted: Entry[]}} Upsert
 * @typedef {{entry: WireEntry, at: number} & ({type: "created" | "updated"} |
 *   {type: "removed", key: string, reason: GoneReason})} Transition
 * @typedef {{key: string, roomId: string, deviceId: string | null, expectedAt: number, ifReceiptId: string}} Target
 * @typedef {{upserts: WireEntry[], removed: string[]}} Changes
 * @typedef {Record<string, unknown> & {receiptId?: string}} StoredRow
 */

/** @template {string} T @param {readonly T[]} allowed @param {unknown} value @returns {value is T} */
function oneOf(allowed, value) {
  return allowed.some(item => value === item);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @param {number} maxChars */
function capStr(value, maxChars) {
  if (typeof value !== "string" || !value) return null;
  if (value.length <= maxChars) return value;
  let characters = 0, offset = 0;
  for (const codePoint of value) {
    if (characters++ === maxChars) return value.slice(0, offset);
    offset += codePoint.length;
  }
  return value;
}

/** Sanitize fields before persisting or emitting: malformed entries are dropped whole.
 * @param {unknown} raw @returns {Entry | null} */
function cleanEntry(raw) {
  if (!object(raw)) return null;
  const key = capStr(raw.key, INBOX_KEY_MAX);
  const roomId = capStr(raw.roomId, 128);
  if (!key || !roomId) return null;
  if (!oneOf(KINDS, raw.kind) || !oneOf(SUBKINDS, raw.subkind)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  /** @type {Entry} */
  const entry = {
    key,
    accountId: capStr(raw.accountId, 128) || "default",
    roomId,
    deviceId: capStr(raw.deviceId, 128),
    kind: raw.kind,
    subkind: raw.subkind,
    at,
  };
  const dialogKind = capStr(raw.dialogKind, 32);
  if (dialogKind) entry.dialogKind = dialogKind;
  const title = capStr(raw.title, INBOX_TITLE_MAX);
  if (title) entry.title = title;
  // (b+) sealed title (crypto.dialog): an opaque ACK-envelope ct string. An
  // entry carries titleEnc instead of a plaintext title, never both from the
  // sync path; old files without the field load unchanged.
  const titleEnc = capStr(raw.titleEnc, INBOX_TITLE_ENC_MAX);
  if (titleEnc) entry.titleEnc = titleEnc;
  if (typeof raw.answerable === "boolean") entry.answerable = raw.answerable;
  return entry;
}

/** Wire shape: whitelisted fields (section 1.5); internal flags (_restored) are never exposed.
 * @param {Entry} entry @returns {WireEntry} */
function wireOf(entry) {
  /** @type {WireEntry} */
  const wire = {
    key: entry.key,
    accountId: entry.accountId,
    roomId: entry.roomId,
    deviceId: entry.deviceId || null,
    kind: entry.kind,
    subkind: entry.subkind,
    at: entry.at,
  };
  if (entry.receiptId) wire.receiptId = entry.receiptId;
  if (entry.dialogKind) wire.dialogKind = entry.dialogKind;
  if (entry.title) wire.title = entry.title;
  if (entry.titleEnc) wire.titleEnc = entry.titleEnc;
  // A restored title is useful context, but authority to answer must
  // come from the current host replay, never from yesterday's disk state.
  if (typeof entry.answerable === "boolean") wire.answerable = !entry._restored && entry.answerable;
  return wire;
}

/** @param {Entry} left @param {Entry} right */
function sameWire(left, right) {
  return left.roomId === right.roomId && left.deviceId === right.deviceId && left.kind === right.kind &&
    left.subkind === right.subkind && left.dialogKind === right.dialogKind && left.title === right.title &&
    left.titleEnc === right.titleEnc &&
    left.answerable === right.answerable && left.at === right.at;
}

// A valid JSON envelope may still contain an incomplete ledger. Reject
// it as a whole so that the first new alert cannot silently overwrite
// unknown entries. The live overlay is merged on the next successful read.
/** @param {Record<string, unknown>} data @param {string} accountId
 * @returns {data is {entries: StoredRow[], tombs?: Record<string, {goneAt: number, goneReason?: unknown}>}} */
function validLedger(data, accountId) {
  if (!Array.isArray(data.entries)) return false;
  /** @type {Set<string>} */
  const keys = new Set();
  for (const raw of data.entries) {
    if (!object(raw)) return false;
    const entry = cleanEntry(raw);
    if (!entry || entry.accountId !== accountId || entry.key !== raw.key || entry.roomId !== raw.roomId ||
        keys.has(entry.key) || (raw.deviceId != null && entry.deviceId !== raw.deviceId)) return false;
    if (raw.receiptId !== undefined && (typeof raw.receiptId !== "string" || !/^[a-f0-9]{32}$/.test(raw.receiptId))) return false;
    keys.add(entry.key);
  }
  if (data.tombs === undefined) return true;
  if (!data.tombs || typeof data.tombs !== "object" || Array.isArray(data.tombs)) return false;
  // A key cannot be pending and retired in the same saved revision.
  // Keep the overlay until the table can be read unambiguously.
  return Object.entries(data.tombs).every(([key, tomb]) => !keys.has(key) && tomb && Number.isFinite(tomb.goneAt));
}

class InboxStore {
  /** Same accountsDir root as AccountIndex/PrefsStore: data/accounts/<safeKey(accountId)>/inbox.json.
   * @param {string | null} accountsDir
   * @param {{isDeleted?: (entry: StoredRow) => boolean | undefined, now?: () => number}} [opts] */
  constructor(accountsDir, opts = {}) {
    this.dir = accountsDir ? path.resolve(accountsDir) : null;
    this._isDeleted = opts.isDeleted;
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    /** accountId -> { entries: Map<key, entry>, tombs: Map<key, {goneAt, goneReason}> }, lazy-loaded */
    /** @type {Map<string, Bucket>} */
    this._accounts = new Map();
    /** Pending deltas for broadcast (drained during rooms.flush): `${accountId}\0${key}` -> wire entry / { accountId, key } */
    /** @type {Map<string, WireEntry>} */
    this._changeUpserts = new Map();
    /** @type {Map<string, {accountId:string, key:string}>} */
    this._changeRemoved = new Map();
    this._scanPending = false;
    /** Section 1.6 push hook: notify subscribers receive transition events (created/updated/removed), deduped by entry key. */
    /** @type {Set<string>} */
    this._pendingReads = new Set();
    /** @type {Set<string>} */
    this._pendingWrites = new Set();
    /** @type {Set<(event: Transition) => void>} */
    this._listeners = new Set();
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
  _file(accountId) {
    return this.dir ? path.join(this.dir, safeKey(accountId), "inbox.json") : null;
  }

  /** @param {string} accountId */
  _load(accountId) {
    let bucket = this._accounts.get(accountId);
    if (bucket) return bucket;
    bucket = { entries: new Map(), tombs: new Map() };
    this._accounts.set(accountId, bucket);
    this._restore(accountId, bucket);
    return bucket;
  }

  /** Merge restored entries into the live overlay. Live changes, explicit
   * removals and rooms already marked read always take precedence.
   * @param {string} accountId @param {Bucket} bucket */
  _restore(accountId, bucket) {
    const retry = this._pendingReads.has(accountId);
    const raw = readMetadata(this._file(accountId), data => validLedger(data, accountId), retry);
    const removed = removedEntries(raw?.entries, this._isDeleted);
    if (raw === undefined || !removed) {
      this._pendingReads.add(accountId);
      bucket.changedTurns ??= new Set();
      return false;
    }
    this._pendingReads.delete(accountId);
    if (!raw) { delete bucket.changedTurns; return true; }
    const now = this._now();
    if (Array.isArray(raw.entries)) {
      for (const item of raw.entries) {
        const entry = cleanEntry(item);
        if (!entry || entry.accountId !== accountId) continue;
        if (removed.has(item)) {
          this._pendingWrites.add(accountId);
          continue;
        }
        if (bucket.entries.has(entry.key) || bucket.tombs.has(entry.key)) continue;
        if (entry.subkind === "turn" && bucket.changedTurns?.has(entry.roomId)) {
          this._pendingWrites.add(accountId);
          continue;
        }
        // Waiting entries restored after restart start unconfirmed until room replay reconciles them
        // (confirm or sweep to stale); turn entries restore as-is so unread state survives restarts (section 1.4).
        if (entry.kind === "waiting") entry._restored = true;
        else entry.receiptId = item.receiptId ?? randomBytes(16).toString("hex");
        bucket.entries.set(entry.key, entry);
        if (retry) this._noteUpsert(entry);
      }
    }
    if (raw.tombs && typeof raw.tombs === "object") {
      for (const [key, tomb] of Object.entries(raw.tombs)) {
        if (!tomb || typeof tomb !== "object") continue;
        const goneAt = Number(tomb.goneAt);
        if (!Number.isFinite(goneAt) || now - goneAt > INBOX_TOMB_RETENTION_MS) continue;
        if (bucket.entries.has(key) || bucket.tombs.has(key)) continue;
        const reason = tomb.goneReason;
        const goneReason = oneOf(GONE_REASONS, reason) ? reason : "resolved";
        bucket.tombs.set(key, { goneAt, goneReason });
      }
    }
    delete bucket.changedTurns;
    if (retry) {
      for (const old of this._evictOverflow(bucket)) {
        this._pendingWrites.add(accountId);
        this._noteRemoved(accountId, old.key);
      }
    }
    return true;
  }

  /** @param {string} accountId */
  _persist(accountId, now = this._now()) {
    const file = this._file(accountId);
    if (!file) return true;
    const bucket = this._load(accountId);
    if (this._pendingReads.has(accountId)) {
      this._pendingWrites.add(accountId);
      return false;
    }
    // Prune expired tombstones using the caller's clock (event timestamp): mixing real wall clock here
    // would wrongly purge freshly written tombstones under small test timestamps.
    for (const [key, tomb] of bucket.tombs) {
      if (now - tomb.goneAt > INBOX_TOMB_RETENTION_MS) bucket.tombs.delete(key);
    }
    const payload = {
      v: 1,
      entries: [...bucket.entries.values()].map(wireOf),
      tombs: Object.fromEntries(bucket.tombs),
    };
    try {
      writeMetadata(file, payload);
      this._pendingWrites.delete(accountId);
      return true;
    } catch (writeError) {
      if (!this._pendingWrites.has(accountId)) log("failed to persist inbox ledger (will retry):", fileErrorCode(writeError) ?? "io");
      this._pendingWrites.add(accountId);
      return false;
    }
  }

  // Retry the current bucket, never a stale serialized snapshot or its notifications.
  get storageBacklog() {
    return { reads: this._pendingReads.size + Number(this._scanPending === true), writes: this._pendingWrites.size };
  }

  get writePending() { return this._pendingWrites.size > 0; }
  get readPending() { return this._pendingReads.size > 0 || this._scanPending; }

  retryWrites() {
    let recovered = false;
    if (this._scanPending) {
      const before = this._accounts.size;
      this.primeAll();
      if (this._accounts.size > before) recovered = true;
    }
    for (const accountId of this._pendingReads) {
      const bucket = this._accounts.get(accountId);
      if (bucket && this._restore(accountId, bucket)) recovered = true;
    }
    for (const accountId of this._pendingWrites) this._persist(accountId);
    return recovered;
  }

  /** @param {Transition} transition */
  _emit(transition) {
    for (const listener of this._listeners) {
      try { listener(transition); } catch {}
    }
  }

  /** Section 1.6: push (design C) subscription hook -- transitions {type, entry|key, reason?}, deduped by entry.key.
   * @param {(transition: Transition) => void} listener */
  onTransition(listener) {
    if (typeof listener === "function") this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  /** @param {string} accountId @param {string} key */
  _changeKey(accountId, key) {
    return `${accountId}\0${key}`;
  }

  /** @param {Entry} entry */
  _noteUpsert(entry) {
    const ck = this._changeKey(entry.accountId, entry.key);
    this._changeRemoved.delete(ck);
    this._changeUpserts.set(ck, wireOf(entry));
  }

  /** @param {string} accountId @param {string} key */
  _noteRemoved(accountId, key) {
    const ck = this._changeKey(accountId, key);
    this._changeUpserts.delete(ck);
    this._changeRemoved.set(ck, { accountId, key });
  }

  /** Drain accumulated changes grouped per account: Map<accountId, { upserts, removed }>, or null if empty. */
  drainChangesByAccount() {
    if (!this._changeUpserts.size && !this._changeRemoved.size) return null;
    /** @type {Map<string, Changes>} */
    const byAccount = new Map();
    /** @param {string} accountId */
    const bucket = (accountId) => {
      let out = byAccount.get(accountId);
      if (!out) {
        out = { upserts: [], removed: [] };
        byAccount.set(accountId, out);
      }
      return out;
    };
    for (const entry of this._changeUpserts.values()) bucket(entry.accountId).upserts.push(entry);
    for (const { accountId, key } of this._changeRemoved.values()) bucket(accountId).removed.push(key);
    this._changeUpserts.clear();
    this._changeRemoved.clear();
    return byAccount;
  }

  /** Drain accumulated changes since the last flush (wire-shaped upserts, removed key list). */
  drainChanges() {
    if (!this._changeUpserts.size && !this._changeRemoved.size) return null;
    const out = {
      upserts: [...this._changeUpserts.values()],
      removed: [...this._changeRemoved.values()].map(item => item.key),
    };
    this._changeUpserts.clear();
    this._changeRemoved.clear();
    return out;
  }

  /**
   * Create or update a pending entry. Source events (live slots/settlements) always override tombstones:
   * tombstones only prevent restarts from resurrecting dismissed items as unconfirmed waiting entries (section 1.4).
   * Returns { entry, created }, or null when nothing changed (no persist or transition, keeping reconciliation idempotent).
   * @param {unknown} raw */
  upsert(raw, now = this._now()) {
    const change = this._stageUpsert(cleanEntry(raw), now);
    if (!change) return null;
    this._persist(change.entry.accountId, now);
    return this._publishUpsert(change, now);
  }

  /** @param {Entry | null} entry @param {number} now @returns {Upsert | null} */
  _stageUpsert(entry, now) {
    if (!entry) return null;
    const bucket = this._load(entry.accountId);
    const prev = bucket.entries.get(entry.key);
    if (prev && !prev._restored && sameWire(prev, entry)) return null;
    const created = !prev;
    // Keys and timestamps can recur. Only the relay may issue the identity
    // of a displayed reminder, and unchanged reconciliations keep it.
    if (entry.kind !== "waiting") entry.receiptId = randomBytes(16).toString("hex");
    bucket.entries.set(entry.key, entry);
    const evicted = this._evictOverflow(bucket);
    // A new done row can itself be the first eviction candidate. Publish only
    // changes to the retained ledger, including removals of previously visible rows.
    const retained = bucket.entries.has(entry.key);
    for (const victim of evicted) {
      // A scheduled error can be reconstructed from the timer on boot.
      // Remember capacity eviction just like a manual dismissal.
      if (victim.subkind === "schedule") bucket.tombs.set(victim.key, { goneAt: now, goneReason: "stale" });
    }
    if (!retained && created && evicted.length === 1 && entry.subkind !== "schedule") return null;
    if (retained) bucket.tombs.delete(entry.key);
    return { entry, created, prev, evicted, retained };
  }

  /** @param {Upsert} change @param {number} now */
  _publishUpsert({ entry, created, prev, evicted, retained }, now) {
    for (const victim of evicted) {
      const removed = victim === entry ? prev : victim;
      if (!removed) continue;
      this._noteRemoved(removed.accountId, removed.key);
      this._emit({ type: "removed", key: removed.key, reason: "resolved", entry: wireOf(removed), at: now });
    }
    // A removal listener can mark the room read or replace the pending
    // notification before we publish it. Honor the newer state.
    if (!retained || this._accounts.get(entry.accountId)?.entries.get(entry.key) !== entry) return null;
    this._noteUpsert(entry);
    this._emit({ type: created ? "created" : "updated", entry: wireOf(entry), at: now });
    return { entry, created };
  }

  /** Evict oldest done first, then oldest error when over the pending cap; waiting is never evicted (section 1.2).
   * @param {Bucket} bucket */
  _evictOverflow(bucket) {
    const evicted = [];
    for (const kind of ["done", "error"]) {
      if (bucket.entries.size <= INBOX_PENDING_MAX) break;
      const victims = [...bucket.entries.values()]
        .filter((entry) => entry.kind === kind)
        .sort((left, right) => left.at - right.at);
      for (const victim of victims) {
        if (bucket.entries.size <= INBOX_PENDING_MAX) break;
        bucket.entries.delete(victim.key);
        evicted.push(victim);
      }
    }
    return evicted;
  }

  /** Remove an entry and write a tombstone. Returns false when absent (idempotent).
   * @param {string} accountId @param {string} key @param {string} reason */
  remove(accountId, key, reason, now = this._now(), requireSave = false) {
    const bucket = this._load(accountId);
    const prev = bucket.entries.get(key);
    const goneReason = oneOf(GONE_REASONS, reason) ? reason : "resolved";
    if (!prev) {
      // Entry is already absent: write a tombstone only if none exists yet (guards against stale replay
      // after restart). Never overwrite an existing tombstone -- the first close time and reason win.
      if (!bucket.tombs.has(key)) {
        bucket.tombs.set(key, { goneAt: now, goneReason });
        this._persist(accountId, now);
      }
      return false;
    }
    bucket.tombs.set(key, { goneAt: now, goneReason });
    bucket.entries.delete(key);
    if (!this._persist(accountId, now) && requireSave) {
      // The write is synchronous. No delta or push has been emitted yet.
      // Leave the old entry visible so the user can retry the same action.
      bucket.tombs.delete(key);
      bucket.entries.set(key, prev);
      return false;
    }
    this._noteRemoved(accountId, key);
    this._emit({ type: "removed", key, reason: goneReason, entry: wireOf(prev), at: now });
    return true;
  }

  /** Both visible reads and explicit dismissals must commit before any
   * viewer observes a removal. Never look up an item outside its account.
   * @param {string} accountId @param {Target} target */
  dismissChecked(accountId, target, seen = false, now = this._now()) {
    const { key, expectedAt, ifReceiptId, deviceId, roomId } = target;
    const entry = this._load(accountId).entries.get(key);
    if (this.unavailable(accountId)) return { code: "inbox_save_failed" };
    if (!entry) return { absent: true };
    if (entry.kind === "waiting") return { code: "inbox_pending" };
    if (entry.at !== expectedAt || entry.deviceId !== deviceId || entry.roomId !== roomId ||
        !entry.receiptId || entry.receiptId !== ifReceiptId) return { code: "inbox_changed" };
    if (seen && entry.subkind !== "turn") return { code: "bad_args" };
    if (!this.remove(accountId, key, seen ? "resolved" : "dismissed", now, true)) return { code: "inbox_save_failed" };
    return { entry };
  }

  /** Load saved items before the first roster.
   * @param {string} accountId */
  prime(accountId) {
    if (accountId) this._load(accountId);
  }

  /** Scan accountsDir and load every existing inbox.json so all accounts' unread entries survive restarts. */
  primeAll() {
    if (!this.dir) return;
    const loaded = new Set([...this._accounts.keys(), ...this._pendingReads].map(safeKey));
    let names;
    try { names = fs.readdirSync(this.dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name); }
    catch (error) { this._scanPending = fileErrorCode(error) !== "ENOENT"; return; }
    let pending = false;
    for (const name of names) {
      if (loaded.has(name)) continue;
      const file = path.join(this.dir, name, "inbox.json");
      const raw = readMetadata(file, hasEntries, this._scanPending);
      if (raw === undefined) { pending = true; continue; }
      if (!raw) continue;
      const accountId = raw.entries.find(
        /** @returns {e is {accountId: string}} */
        e => !!e && typeof e === "object" && "accountId" in e && typeof e.accountId === "string" && !!e.accountId)?.accountId;
      if (typeof accountId === "string" && accountId && name === safeKey(accountId)) this._load(accountId);
    }
    this._scanPending = pending;
  }

  _knownAccounts() {
    // Search only loaded accounts: directory names are safeKey-hashed and irreversible.
    // The primary account is primed at startup; others load lazily on first room event, before dismiss runs.
    return [...this._accounts.keys()];
  }

  /**
   * Backfill tombstone reason: dialog_close's reason arrives after reconciliation removes the entry, so
   * rooms updates the tombstone with the exact reason (answered/timeout) in observeRoomTurnEvent.
   * @param {string} accountId @param {string} key @param {string} reason */
  amendTombReason(accountId, key, reason) {
    if (!oneOf(GONE_REASONS, reason)) return false;
    const bucket = this._load(accountId);
    const tomb = bucket.tombs.get(key);
    if (!tomb || bucket.entries.has(key) || tomb.goneReason === reason) return false;
    tomb.goneReason = reason;
    // Prune against the tombstone's own timestamp so real clock won't immediately drop a just-amended entry.
    this._persist(accountId, tomb.goneAt);
    return true;
  }

  /** Recovery sweep: move unconfirmed waiting entries for a room to gone(stale) (section 1.4). Returns count swept.
   * @param {string} roomId */
  sweepRestored(roomId, now = this._now()) {
    let swept = 0;
    for (const accountId of this._knownAccounts()) {
      swept += this._changeRoom(accountId, roomId, entry => entry.kind === "waiting" && !!entry._restored, "stale", now).removed;
    }
    return swept;
  }

  /** Current pending entries for a room (internal shape including _restored, used by rooms reconciliation).
   * @param {string} accountId @param {string} roomId */
  roomEntries(accountId, roomId) {
    const bucket = this._load(accountId);
    return [...bucket.entries.values()].filter((entry) => entry.roomId === roomId);
  }

  /** Set of restored waiting keys not yet reconfirmed by replay (stale sweep surface for rooms).
   * @param {string} accountId @param {string} roomId */
  restoredWaitingKeys(accountId, roomId) {
    return new Set(this.roomEntries(accountId, roomId)
      .filter((entry) => entry.kind === "waiting" && entry._restored)
      .map((entry) => entry.key));
  }

  // Stage all changes before writing or notifying. An interrupted
  // replacement must leave the previous reminder or the complete next
  // state on disk. Never persist a gap between the two.
  /** @param {string} accountId @param {string} roomId
   * @param {(entry: Entry) => boolean} matches @param {GoneReason} reason @param {number} now @param {Entry | null} [replacement] */
  _changeRoom(accountId, roomId, matches, reason, now, replacement = null) {
    const bucket = this._load(accountId);
    const retired = [];
    for (const prior of bucket.entries.values()) {
      if (prior.roomId !== roomId || !matches(prior)) continue;
      bucket.entries.delete(prior.key);
      bucket.tombs.set(prior.key, { goneAt: now, goneReason: reason });
      retired.push(prior);
    }
    const change = replacement && this._stageUpsert(replacement, now);
    if (retired.length || change) this._persist(accountId, now);
    for (const prior of retired) {
      if (bucket.entries.has(prior.key)) continue;
      this._noteRemoved(accountId, prior.key);
      this._emit({ type: "removed", key: prior.key, entry: wireOf(prior), reason, at: now });
    }
    return { removed: retired.length, updated: change ? this._publishUpsert(change, now) : null };
  }

  /** Keep only the latest settled turn for a room.
   * @param {unknown} raw */
  replaceRoomTurn(raw, now = this._now()) {
    const entry = cleanEntry(raw);
    if (!entry || entry.subkind !== "turn") return null;
    this._load(entry.accountId).changedTurns?.add(entry.roomId);
    return this._changeRoom(entry.accountId, entry.roomId,
      prior => prior.subkind === "turn" && prior.key !== entry.key, "resolved", now, entry).updated;
  }

  /** Remove even unresolved prompts on explicit deletion, coalescing the disk write.
   * @param {string} accountId @param {(entry: Entry) => boolean} matches */
  purgeSessions(accountId, matches, now = this._now()) {
    const bucket = this._load(accountId);
    const gone = [...bucket.entries.values()].filter(matches);
    if (!gone.length) return 0;
    for (const entry of gone) bucket.entries.delete(entry.key);
    this._persist(accountId, now);
    for (const entry of gone) {
      this._noteRemoved(accountId, entry.key);
      this._emit({ type: "removed", key: entry.key, reason: "stale", entry: wireOf(entry), at: now });
    }
    return gone.length;
  }

  /** Entering a room marks it read: remove all turn entries for that room. Returns count removed.
   * @param {string} accountId @param {string} roomId */
  clearRoomTurns(accountId, roomId, now = this._now()) {
    this._load(accountId).changedTurns?.add(roomId);
    return this._changeRoom(accountId, roomId, entry => entry.subkind === "turn", "resolved", now).removed;
  }

  /**
   * Section 3 (schedule) reserved entry point: scheduling/queue failures enter the ledger as
   * subkind:"schedule" error entries (key format sched:<scheduleId>).
   * @param {Alert} raw */
  upsertScheduleError(raw, now = this._now()) {
    return this.upsert({ ...raw, kind: "error", subkind: "schedule" }, now);
  }

  /** Timers expiring together share an account write. Preserve the
   * original per-entry transitions when capacity or repeated keys could
   * remove or replace an alert from this same group.
   * @param {readonly Alert[]} rows */
  upsertScheduleErrors(rows, now = this._now()) {
    /** @type {Map<string, Entry[]>} */
    const groups = new Map();
    for (const raw of rows) {
      const entry = cleanEntry({ ...raw, kind: "error", subkind: "schedule" });
      if (!entry) continue;
      const group = groups.get(entry.accountId);
      if (group) group.push(entry);
      else groups.set(entry.accountId, [entry]);
    }
    for (const [accountId, entries] of groups) {
      if (entries.length === 1 || this._load(accountId).entries.size + entries.length > INBOX_PENDING_MAX ||
          new Set(entries.map(entry => entry.key)).size !== entries.length) {
        for (const entry of entries) this.upsert(entry, now);
        continue;
      }
      const changes = entries.map(entry => this._stageUpsert(entry, now)).filter(change => change !== null);
      if (!changes.length) continue;
      this._persist(accountId, now);
      for (const change of changes) this._publishUpsert(change, now);
    }
  }

  /** A completed timer with no error can only remove an existing alert.
   * A failed read must retry before we can rule out a stale notification.
   * @param {string} accountId */
  needsScheduleCleanup(accountId) {
    const bucket = this._load(accountId);
    if (this.unavailable(accountId)) return true;
    for (const entry of bucket.entries.values()) if (entry.subkind === "schedule") return true;
    return false;
  }

  /** A crash can leave the timer newer than its notification. Rebuild
   * only the corresponding schedule row, respecting prior dismissals.
   * Do not replace a restored row with an unrelated target.
   * @param {Alert} raw */
  reconcileSchedule(raw, now = this._now()) {
    return this.reconcileSchedules([raw], now);
  }

  /** A restart can rebuild more alerts than fit in the pending list.
   * Apply dismissals, replacements and evictions in their original order.
   * Persist the final ledger once, then publish only visible changes.
   * @param {readonly Alert[]} rows */
  reconcileSchedules(rows, now = this._now()) {
    if (!rows.length) return true;
    const accountId = rows[0].accountId;
    if (rows.some(row => row.accountId !== accountId)) return false;
    const bucket = this._load(accountId);
    if (this.unavailable(accountId)) return false;
    const before = new Map(bucket.entries);
    let changed = false;
    for (const raw of rows) {
      const current = bucket.entries.get(raw.key);
      if (current && (current.subkind !== "schedule" || current.roomId !== raw.roomId ||
          current.deviceId !== raw.deviceId)) continue;
      if (!raw.title) {
        if (!current) continue;
        bucket.tombs.set(raw.key, { goneAt: now, goneReason: "resolved" });
        bucket.entries.delete(raw.key);
        changed = true;
      } else if (!bucket.tombs.has(raw.key)) {
        const entry = cleanEntry({ ...raw, kind: "error", subkind: "schedule" });
        if (this._stageUpsert(entry, now)) changed = true;
      }
    }
    if (!changed) return true;
    this._persist(accountId, now);
    // Listener callbacks may replace or dismiss another row. Snapshot
    // first and check each identity again before publishing it.
    const updated = [...bucket.entries.values()].filter(entry => before.get(entry.key) !== entry);
    const removed = [...before.values()].filter(entry => !bucket.entries.has(entry.key));
    for (const entry of removed) {
      if (bucket.entries.has(entry.key)) continue;
      this._noteRemoved(accountId, entry.key);
      this._emit({ type: "removed", key: entry.key, reason: "resolved", entry: wireOf(entry), at: now });
    }
    for (const entry of updated) {
      const prev = before.get(entry.key);
      this._publishUpsert({ entry, prev, created: !prev, evicted: [], retained: true }, now);
    }
    return true;
  }

  /** @param {string} accountId @param {string} roomId @param {string | null} [deviceId] */
  hasScheduleAlert(accountId, roomId, deviceId) {
    for (const entry of this._accounts.get(accountId)?.entries.values() || []) {
      if (entry.roomId === roomId && entry.subkind === "schedule" &&
          (!deviceId || !entry.deviceId || entry.deviceId === deviceId)) return true;
    }
    return false;
  }

  /** Section B (ask) reserved entry point: structured questions enter the ledger with key ask:<askId>.
   * @param {Alert} raw */
  upsertAsk(raw, now = this._now()) {
    const entry = cleanEntry({ ...raw, kind: "waiting", subkind: "ask" });
    if (!entry) return null;
    return this.upsert(entry, now);
  }

  /** @param {string} accountId @param {string} askId @param {boolean} answered */
  removeAsk(accountId, askId, answered, now = this._now()) {
    return this.remove(accountId, `ask:${askId}`, answered ? "answered" : "resolved", now);
  }

  /** Pending wire snapshot across all loaded accounts (attached to room_list / auth_result). */
  snapshot() {
    const out = [];
    for (const accountId of this._accounts.keys()) {
      for (const entry of this._load(accountId).entries.values()) out.push(wireOf(entry));
    }
    out.sort((left, right) => left.at - right.at);
    return out;
  }
}

module.exports = {
  InboxStore,
  cleanEntry,
  wireOf,
  INBOX_PENDING_MAX,
  INBOX_TOMB_RETENTION_MS,
  INBOX_TITLE_MAX,
};
