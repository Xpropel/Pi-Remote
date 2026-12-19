// Inbox ledger (wave 1, D section 1): relay-side single source of truth for the global "awaiting attention" list.
// Stores metadata only (room, dialog id, kind, short title, timestamp) -- never bodies (no options/message/prefill).
// Titles are the short summaries already present on dialog_open (<= 120 chars, same limit as slots).
// Persistence follows PrefsStore: per-account inbox.json (data/accounts/<safeKey>/inbox.json),
// tmp + fsync + rename, mode 0600. Persistence exists only to preserve unread items across restarts; memory is primary.
// Write failures (disk full / read-only) are logged and memory keeps serving without taking down the relay.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { safeKey } = require("./index");
const { log } = require("./util");

/** Local fsync matching prefs.js (the one in index.js is unexported): warns and returns false on failure. */
function fsyncFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
    return true;
  } catch (fsyncError) {
    log("inbox fsync failed (data may reside only in page cache):", file, fsyncError.message);
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

/** Pending cap per account: overflow evicts done first, then error; waiting is never evicted (section 1.2). */
const INBOX_PENDING_MAX = 50;
/** Tombstone retention: expired tombstones are pruned during load/persist (section 1.2). */
const INBOX_TOMB_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Field caps matching slot/protocol limits (dialogId <= 64, title <= 120). */
const INBOX_TITLE_MAX = 120;
/** Sealed title ct cap: mirrors protocol limits.inboxTitleEncMax ((b+), crypto.dialog). */
const INBOX_TITLE_ENC_MAX = 1024;
const INBOX_KEY_MAX = 240;

const KINDS = new Set(["waiting", "error", "done"]);
const SUBKINDS = new Set(["dialog", "prompt", "ask", "turn", "schedule"]);
const GONE_REASONS = new Set(["answered", "resolved", "timeout", "dismissed", "stale"]);

function capStr(value, maxChars) {
  if (typeof value !== "string" || !value) return null;
  const chars = Array.from(value);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : value;
}

/** Sanitize fields before persisting or emitting: malformed entries are dropped whole. */
function cleanEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const key = capStr(raw.key, INBOX_KEY_MAX);
  const roomId = capStr(raw.roomId, 128);
  if (!key || !roomId) return null;
  if (!KINDS.has(raw.kind) || !SUBKINDS.has(raw.subkind)) return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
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

/** Wire shape: whitelisted fields (section 1.5); internal flags (_restored) are never exposed. */
function wireOf(entry) {
  const wire = {
    key: entry.key,
    accountId: entry.accountId,
    roomId: entry.roomId,
    deviceId: entry.deviceId || null,
    kind: entry.kind,
    subkind: entry.subkind,
    at: entry.at,
  };
  if (entry.dialogKind) wire.dialogKind = entry.dialogKind;
  if (entry.title) wire.title = entry.title;
  if (entry.titleEnc) wire.titleEnc = entry.titleEnc;
  if (typeof entry.answerable === "boolean") wire.answerable = entry.answerable;
  return wire;
}

function sameWire(left, right) {
  return left.roomId === right.roomId && left.deviceId === right.deviceId && left.kind === right.kind &&
    left.subkind === right.subkind && left.dialogKind === right.dialogKind && left.title === right.title &&
    left.titleEnc === right.titleEnc &&
    left.answerable === right.answerable && left.at === right.at;
}

class InboxStore {
  /** Same accountsDir root as AccountIndex/PrefsStore: data/accounts/<safeKey(accountId)>/inbox.json. */
  constructor(accountsDir, opts = {}) {
    this.dir = accountsDir ? path.resolve(accountsDir) : null;
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    /** accountId -> { entries: Map<key, entry>, tombs: Map<key, {goneAt, goneReason}> }, lazy-loaded */
    this._accounts = new Map();
    /** Pending deltas for broadcast (drained during rooms.flush): key -> wire entry / removed keys */
    this._changeUpserts = new Map();
    this._changeRemoved = new Set();
    /** Section 1.6 push hook: notify subscribers receive transition events (created/updated/removed), deduped by entry key. */
    this._listeners = new Set();
  }

  _file(accountId) {
    return this.dir ? path.join(this.dir, safeKey(accountId), "inbox.json") : null;
  }

  _load(accountId) {
    let bucket = this._accounts.get(accountId);
    if (bucket) return bucket;
    bucket = { entries: new Map(), tombs: new Map() };
    this._accounts.set(accountId, bucket);
    const file = this._file(accountId);
    if (!file) return bucket;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { raw = null; }
    if (!raw || typeof raw !== "object") return bucket;
    const now = this._now();
    if (Array.isArray(raw.entries)) {
      for (const item of raw.entries) {
        const entry = cleanEntry(item);
        if (!entry || entry.accountId !== accountId) continue;
        // Waiting entries restored after restart start unconfirmed until room replay reconciles them
        // (confirm or sweep to stale); turn entries restore as-is so unread state survives restarts (section 1.4).
        if (entry.kind === "waiting") entry._restored = true;
        bucket.entries.set(entry.key, entry);
      }
    }
    if (raw.tombs && typeof raw.tombs === "object") {
      for (const [key, tomb] of Object.entries(raw.tombs)) {
        if (!tomb || typeof tomb !== "object") continue;
        const goneAt = Number(tomb.goneAt);
        if (!Number.isFinite(goneAt) || now - goneAt > INBOX_TOMB_RETENTION_MS) continue;
        bucket.tombs.set(key, { goneAt, goneReason: GONE_REASONS.has(tomb.goneReason) ? tomb.goneReason : "resolved" });
      }
    }
    return bucket;
  }

  _persist(accountId, now = this._now()) {
    const file = this._file(accountId);
    if (!file) return;
    const bucket = this._load(accountId);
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
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporaryFile = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryFile, JSON.stringify(payload), { mode: 0o600 });
      if (!fsyncFile(temporaryFile)) throw new Error("temp file fsync failed");
      fs.renameSync(temporaryFile, file);
    } catch (writeError) {
      log("failed to persist inbox ledger (continuing in memory):", writeError && writeError.message ? writeError.message : writeError);
    }
  }

  _emit(transition) {
    for (const listener of this._listeners) {
      try { listener(transition); } catch {}
    }
  }

  /** Section 1.6: push (design C) subscription hook -- transitions {type, entry|key, reason?}, deduped by entry.key. */
  onTransition(listener) {
    if (typeof listener === "function") this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _noteUpsert(entry) {
    this._changeRemoved.delete(entry.key);
    this._changeUpserts.set(entry.key, wireOf(entry));
  }

  _noteRemoved(key) {
    this._changeUpserts.delete(key);
    this._changeRemoved.add(key);
  }

  /** Drain accumulated changes since the last flush (wire-shaped upserts, removed key list). */
  drainChanges() {
    if (!this._changeUpserts.size && !this._changeRemoved.size) return null;
    const out = { upserts: [...this._changeUpserts.values()], removed: [...this._changeRemoved] };
    this._changeUpserts.clear();
    this._changeRemoved.clear();
    return out;
  }

  /**
   * Create or update a pending entry. Source events (live slots/settlements) always override tombstones:
   * tombstones only prevent restarts from resurrecting dismissed items as unconfirmed waiting entries (section 1.4).
   * Returns { entry, created }, or null when nothing changed (no persist or transition, keeping reconciliation idempotent).
   */
  upsert(raw, now = this._now()) {
    const entry = cleanEntry(raw);
    if (!entry) return null;
    const bucket = this._load(entry.accountId);
    bucket.tombs.delete(entry.key);
    const prev = bucket.entries.get(entry.key);
    if (prev && !prev._restored && sameWire(prev, entry)) return null;
    const created = !prev;
    bucket.entries.set(entry.key, entry);
    this._evictOverflow(entry.accountId, bucket);
    this._persist(entry.accountId, now);
    this._noteUpsert(entry);
    this._emit({ type: created ? "created" : "updated", entry: wireOf(entry), at: now });
    return { entry, created };
  }

  /** Evict oldest done first, then oldest error when over the pending cap; waiting is never evicted (section 1.2). */
  _evictOverflow(accountId, bucket) {
    let pending = bucket.entries.size;
    if (pending <= INBOX_PENDING_MAX) return;
    for (const kind of ["done", "error"]) {
      if (pending <= INBOX_PENDING_MAX) break;
      const victims = [...bucket.entries.values()]
        .filter((entry) => entry.kind === kind)
        .sort((left, right) => left.at - right.at);
      for (const victim of victims) {
        if (pending <= INBOX_PENDING_MAX) break;
        bucket.entries.delete(victim.key);
        pending -= 1;
        this._noteRemoved(victim.key);
        this._emit({ type: "removed", key: victim.key, reason: "resolved", entry: wireOf(victim), at: this._now() });
      }
    }
  }

  /** Remove an entry and write a tombstone. Returns false when absent (idempotent). */
  remove(accountId, key, reason, now = this._now()) {
    const bucket = this._load(accountId);
    const prev = bucket.entries.get(key);
    const goneReason = GONE_REASONS.has(reason) ? reason : "resolved";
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
    this._persist(accountId, now);
    this._noteRemoved(key);
    this._emit({ type: "removed", key, reason: goneReason, entry: wireOf(prev), at: now });
    return true;
  }

  /**
   * Manual dismiss (inbox_dismiss): allowed only for done/error; waiting items are genuinely pending and
   * must not be dismissed (section 1.3). Searches loaded accounts by key (matching room_list visibility
   * on single-account relays). Returns the removed entry or null.
   */
  dismiss(key, now = this._now()) {
    for (const accountId of this._knownAccounts()) {
      const bucket = this._load(accountId);
      const entry = bucket.entries.get(key);
      if (!entry) continue;
      if (entry.kind === "waiting") return null;
      this.remove(accountId, key, "dismissed", now);
      return entry;
    }
    return null;
  }

  /** Preload an account's persisted ledger during startup so the first room_list carries restored items. */
  prime(accountId) {
    if (accountId) this._load(accountId);
  }

  _knownAccounts() {
    // Search only loaded accounts: directory names are safeKey-hashed and irreversible.
    // The primary account is primed at startup; others load lazily on first room event, before dismiss runs.
    return [...this._accounts.keys()];
  }

  /**
   * Backfill tombstone reason: dialog_close's reason arrives after reconciliation removes the entry, so
   * rooms updates the tombstone with the exact reason (answered/timeout) in observeRoomTurnEvent.
   */
  amendTombReason(accountId, key, reason) {
    if (!GONE_REASONS.has(reason)) return false;
    const bucket = this._load(accountId);
    const tomb = bucket.tombs.get(key);
    if (!tomb || bucket.entries.has(key) || tomb.goneReason === reason) return false;
    tomb.goneReason = reason;
    // Prune against the tombstone's own timestamp so real clock won't immediately drop a just-amended entry.
    this._persist(accountId, tomb.goneAt);
    return true;
  }

  /** Recovery sweep: move unconfirmed waiting entries for a room to gone(stale) (section 1.4). Returns count swept. */
  sweepRestored(roomId, now = this._now()) {
    let swept = 0;
    for (const accountId of this._knownAccounts()) {
      for (const entry of this.roomEntries(accountId, roomId)) {
        if (entry.kind === "waiting" && entry._restored) {
          this.remove(accountId, entry.key, "stale", now);
          swept += 1;
        }
      }
    }
    return swept;
  }

  /** Current pending entries for a room (internal shape including _restored, used by rooms reconciliation). */
  roomEntries(accountId, roomId) {
    const bucket = this._load(accountId);
    return [...bucket.entries.values()].filter((entry) => entry.roomId === roomId);
  }

  /** Set of restored waiting keys not yet reconfirmed by replay (stale sweep surface for rooms). */
  restoredWaitingKeys(accountId, roomId) {
    return new Set(this.roomEntries(accountId, roomId)
      .filter((entry) => entry.kind === "waiting" && entry._restored)
      .map((entry) => entry.key));
  }

  /**
   * Replace a room's turn entry: retire any prior turn entry with reason=resolved (silent replacement,
   * matching UI RoomTurnTracker's one-latest-entry-per-room rule), then upsert the new entry.
   */
  replaceRoomTurn(raw, now = this._now()) {
    const entry = cleanEntry(raw);
    if (!entry || entry.subkind !== "turn") return null;
    const bucket = this._load(entry.accountId);
    for (const prev of [...bucket.entries.values()]) {
      if (prev.roomId === entry.roomId && prev.subkind === "turn" && prev.key !== entry.key) {
        this.remove(entry.accountId, prev.key, "resolved", now);
      }
    }
    return this.upsert(entry, now);
  }

  /** Entering a room marks it read: remove all turn entries for that room. Returns count removed. */
  clearRoomTurns(accountId, roomId, now = this._now()) {
    let removed = 0;
    for (const entry of this.roomEntries(accountId, roomId)) {
      if (entry.subkind !== "turn") continue;
      if (this.remove(accountId, entry.key, "resolved", now)) removed += 1;
    }
    return removed;
  }

  /**
   * Section 3 (schedule) reserved entry point: scheduling/queue failures enter the ledger as
   * subkind:"schedule" error entries (key format sched:<scheduleId>).
   */
  upsertScheduleError(raw, now = this._now()) {
    const entry = cleanEntry({ ...raw, kind: "error", subkind: "schedule" });
    if (!entry) return null;
    return this.upsert(entry, now);
  }

  /** Section B (ask) reserved entry point: structured questions enter the ledger with key ask:<askId>. */
  upsertAsk(raw, now = this._now()) {
    const entry = cleanEntry({ ...raw, kind: "waiting", subkind: "ask" });
    if (!entry) return null;
    return this.upsert(entry, now);
  }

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
