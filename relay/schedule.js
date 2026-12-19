"use strict";
/**
 * Timed/heartbeat scheduling (Wave 1, design D section 3): time-triggered remote messages --
 * one-time (once) and periodic heartbeat (every). Timers belong to the relay: schedules are persisted
 * (per-account schedules.json, tmp+fsync+rename, mode 0600, matching InboxStore/PrefsStore) so they survive
 * restarts. Extensions need zero changes: when due, the relay dispatches a normal prompt command (cid encodes
 * the schedule id and fire number for idempotency via existing cid matching).
 *
 * Semantic rules (sections 3.1/3.4/3.5):
 *  - Enqueue only, never interrupt: delivery always passes streamingBehavior (steer / followUp).
 *  - Delivery failures (command failure / remote_message_failed / queue busy) stop both once and every
 *    (state=failed) and record an inbox error entry (subkind=schedule) so dead sessions do not spam retries.
 *  - Offline: once gets a 15-minute grace period from its original `at`, then expires (missed); every skips
 *    missed ticks without backlog and restarts nextAt at recovery + intervalMs.
 *  - every advances nextAt on schedule (max(now, prevNextAt) + intervalMs), firing only once when behind.
 *  - expireAt (default creation +24h) retires silently (expired; no inbox error).
 *  - Plain text only for now: requests containing images are rejected on creation.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { safeKey } = require("./index");
const { log } = require("./util");

/** Coarse tick: 5s resolution is plenty and saves power (section 3.4). */
const SCHEDULE_TICK_MS = 5000;
/** Minimum heartbeat interval (section 3.6): every trigger runs a real billed turn. */
const SCHEDULE_MIN_INTERVAL_MS = 60 * 1000;
/** Default expiration: creation +24h to prevent zombie heartbeats (section 3.3). */
const SCHEDULE_DEFAULT_EXPIRE_MS = 24 * 60 * 60 * 1000;
/** Grace period for delayed once deliveries (measured from original at; section 3.5). */
const SCHEDULE_ONCE_GRACE_MS = 15 * 60 * 1000;
/** How long retired/failed entries remain visible before cleanup (section 3.3). */
const SCHEDULE_RETAIN_MS = 24 * 60 * 60 * 1000;
/** Armed limits per room and per account (section 3.3). */
const SCHEDULE_ROOM_ARMED_MAX = 10;
const SCHEDULE_ACCOUNT_ARMED_MAX = 30;
/** Persisted body cap: matches queue full-text limit of 1MB (section 3.3). */
const SCHEDULE_TEXT_MAX_BYTES = 1024 * 1024;
/** List-wire preview: rooms lists and schedule updates carry only this many
 * leading characters of the body (see wireOf); the full text stays in the
 * store and is fetched on demand. */
const SCHEDULE_TEXT_PREVIEW_CHARS = 60;
/** Clock-skew tolerance for `at`: accepts timestamps slightly before now (10s, section 3.6). */
const SCHEDULE_AT_TOLERANCE_MS = 10 * 1000;

const SEGMENTS = new Set(["steer", "follow_up"]);
const KINDS = new Set(["once", "every"]);
const STATES = new Set(["armed", "retired", "failed"]);
const RETIRE_REASONS = new Set(["canceled", "session_ended", "expired", "max_fires", "missed", "delivery_failed"]);

const ID_RE = /^sch_[a-z0-9]{8,32}$/;
const CID_RE = /^(sch_[a-z0-9]{8,32})_(\d{1,9})$/;

function newScheduleId() {
  return "sch_" + crypto.randomBytes(8).toString("hex");
}

/** Schedule delivery cid: sch_<random>_<fireNo> (1-based). Carried on extension queue entries for
 *  UI labeling and remote_message_failed correlation. */
function scheduleCid(entry, fireNo) {
  return `${entry.id}_${fireNo}`;
}

/** Parse a scheduled cid -> { scheduleId, fireNo }; returns null if not a scheduled cid. */
function parseScheduleCid(cid) {
  if (typeof cid !== "string") return null;
  const match = CID_RE.exec(cid);
  if (!match) return null;
  const fireNo = Number(match[2]);
  if (!Number.isSafeInteger(fireNo) || fireNo < 1) return null;
  return { scheduleId: match[1], fireNo };
}

function capStr(value, maxChars) {
  if (typeof value !== "string" || !value) return null;
  const chars = Array.from(value);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : value;
}

function numOr(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Sanitize a persisted schedule record; drop malformed entries completely (matches inbox cleanEntry discipline). */
function cleanEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) return null;
  const accountId = capStr(raw.accountId, 128);
  const roomId = capStr(raw.roomId, 128);
  const text = typeof raw.text === "string" ? raw.text : null;
  if (!accountId || !roomId || text === null || !text) return null;
  if (Buffer.byteLength(text, "utf8") > SCHEDULE_TEXT_MAX_BYTES) return null;
  if (!SEGMENTS.has(raw.segment) || !KINDS.has(raw.kind) || !STATES.has(raw.state)) return null;
  const nextAt = numOr(raw.nextAt, NaN);
  const expireAt = numOr(raw.expireAt, NaN);
  const createdAt = numOr(raw.createdAt, NaN);
  if (!Number.isFinite(nextAt) || !Number.isFinite(expireAt) || !Number.isFinite(createdAt)) return null;
  const entry = {
    id: raw.id,
    accountId,
    roomId,
    deviceId: capStr(raw.deviceId, 128),
    text,
    segment: raw.segment,
    kind: raw.kind,
    nextAt,
    firedCount: Number.isSafeInteger(raw.firedCount) && raw.firedCount >= 0 ? raw.firedCount : 0,
    expireAt,
    state: raw.state,
    createdAt,
    stateAt: numOr(raw.stateAt, createdAt),
  };
  if (raw.kind === "once") {
    const at = numOr(raw.at, NaN);
    if (!Number.isFinite(at)) return null;
    entry.at = at;
  } else {
    const intervalMs = numOr(raw.intervalMs, NaN);
    if (!Number.isFinite(intervalMs) || intervalMs < SCHEDULE_MIN_INTERVAL_MS) return null;
    entry.intervalMs = intervalMs;
  }
  if (Number.isSafeInteger(raw.maxFires) && raw.maxFires >= 1) entry.maxFires = raw.maxFires;
  if (RETIRE_REASONS.has(raw.retireReason)) entry.retireReason = raw.retireReason;
  if (Number.isFinite(numOr(raw.lastFiredAt, NaN))) entry.lastFiredAt = Number(raw.lastFiredAt);
  const lastError = capStr(raw.lastError, 300);
  if (lastError) entry.lastError = lastError;
  return entry;
}

/**
 * Persistence shape (schedules.json on disk): the ONLY serializer that
 * carries the full body text. The store has to hold the text so the engine
 * can deliver it when the schedule fires, and the entry is read back through
 * cleanEntry, which requires the full `text`. Transient internal fields
 * (_firing/_missedOffline) never leak into this shape.
 */
function persistOf(entry) {
  const wire = {
    id: entry.id,
    accountId: entry.accountId,
    roomId: entry.roomId,
    deviceId: entry.deviceId || null,
    text: entry.text,
    segment: entry.segment,
    kind: entry.kind,
    nextAt: entry.nextAt,
    firedCount: entry.firedCount,
    expireAt: entry.expireAt,
    state: entry.state,
    createdAt: entry.createdAt,
    stateAt: entry.stateAt,
  };
  if (entry.kind === "once") wire.at = entry.at;
  else wire.intervalMs = entry.intervalMs;
  if (entry.maxFires) wire.maxFires = entry.maxFires;
  if (entry.retireReason) wire.retireReason = entry.retireReason;
  if (entry.lastFiredAt) wire.lastFiredAt = entry.lastFiredAt;
  if (entry.lastError) wire.lastError = entry.lastError;
  return wire;
}

/**
 * List/broadcast shape (rooms list, schedule_update, schedule_list, and the
 * schedule_create / schedule_cancel acks): metadata-level only. The full
 * body is deliberately not fanned out to every viewer of the account; it is
 * replaced by a leading preview plus a hasText flag. A viewer that needs
 * the full body fetches it on demand for one schedule id (the schedule_text
 * request surface, ScheduleEngine.textOf), which the relay answers to the
 * requesting viewer only. The store record itself keeps the full text —
 * see persistOf. Classification background: README "Security model" lists
 * scheduled-message text as accepted metadata-level plaintext at the relay.
 */
function wireOf(entry) {
  const wire = persistOf(entry);
  const fullText = typeof entry.text === "string" ? entry.text : "";
  delete wire.text;
  wire.textPreview = Array.from(fullText).slice(0, SCHEDULE_TEXT_PREVIEW_CHARS).join("");
  wire.hasText = fullText.length > 0;
  return wire;
}

/**
 * Validate schedule creation input (shared by viewer command handler and tests): returns { fields } or { code, error }.
 * Uses existing error codes: bad_args (shape/time/interval), payload_too_large (body over limit).
 * Rejects non-empty images in phase 1 (section 3.6).
 */
function validateScheduleInput(raw, now) {
  const bad = (error) => ({ code: "bad_args", error });
  if (!raw || typeof raw !== "object") return bad("Invalid schedule parameters");
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  if (!roomId) return bad("Scheduled message requires a target room");
  const text = typeof raw.text === "string" ? raw.text : "";
  if (!text.trim()) return bad("Scheduled message body is empty");
  if (Buffer.byteLength(text, "utf8") > SCHEDULE_TEXT_MAX_BYTES) {
    return { code: "payload_too_large", error: "Scheduled message body exceeds the 1 MB limit" };
  }
  if (Array.isArray(raw.images) && raw.images.length) {
    return bad("Scheduled messages currently support plain text only (messages with images cannot be scheduled)");
  }
  const segment = raw.segment === "follow_up" ? "follow_up" : raw.segment === "steer" ? "steer" : null;
  if (!segment) return bad("Scheduled message requires a lane (steer / follow_up)");
  const kind = raw.kind === "every" ? "every" : raw.kind === "once" ? "once" : null;
  if (!kind) return bad("Invalid schedule mode (once / every)");
  const fields = { roomId, text, segment, kind };
  if (kind === "once") {
    const at = Number(raw.at);
    if (!Number.isFinite(at) || at <= 0) return bad("One-time schedule requires a target time");
    if (at < now - SCHEDULE_AT_TOLERANCE_MS) return bad("Target time is in the past");
    fields.at = at;
    fields.nextAt = at;
  } else {
    const intervalMs = Number(raw.intervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs < SCHEDULE_MIN_INTERVAL_MS) {
      return bad("Heartbeat interval must be at least 60 seconds");
    }
    fields.intervalMs = Math.floor(intervalMs);
    fields.nextAt = now + fields.intervalMs;
  }
  if (raw.maxFires != null) {
    const maxFires = Number(raw.maxFires);
    if (!Number.isSafeInteger(maxFires) || maxFires < 1 || maxFires > 10000) return bad("Invalid maximum run count");
    fields.maxFires = maxFires;
  }
  if (raw.expireAt != null) {
    const expireAt = Number(raw.expireAt);
    if (!Number.isFinite(expireAt) || expireAt <= now) return bad("Expiration time must be in the future");
    fields.expireAt = expireAt;
  } else {
    fields.expireAt = now + SCHEDULE_DEFAULT_EXPIRE_MS;
  }
  return { fields };
}

/** Local fsync matching prefs.js/inbox.js: logs a warning and returns false on failure. */
function fsyncFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r+");
    fs.fsyncSync(fd);
    return true;
  } catch (fsyncError) {
    log("schedule table fsync failed (data may only be in page cache):", file, fsyncError.message);
    return false;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

class ScheduleStore {
  /** accountsDir matches InboxStore/PrefsStore: data/accounts/<safeKey(accountId)>/schedules.json. */
  constructor(accountsDir, opts = {}) {
    this.dir = accountsDir ? path.resolve(accountsDir) : null;
    this._now = typeof opts.now === "function" ? opts.now : Date.now;
    /** accountId -> Map<id, entry>, lazy-loaded */
    this._accounts = new Map();
    /** Dirty room keys `${accountId}|${roomId}` changed since last drain (used by rooms to broadcast schedule_update). */
    this._dirtyRooms = new Set();
  }

  _file(accountId) {
    return this.dir ? path.join(this.dir, safeKey(accountId), "schedules.json") : null;
  }

  _load(accountId) {
    let bucket = this._accounts.get(accountId);
    if (bucket) return bucket;
    bucket = new Map();
    this._accounts.set(accountId, bucket);
    const file = this._file(accountId);
    if (!file) return bucket;
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { raw = null; }
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return bucket;
    const now = this._now();
    for (const item of raw.entries) {
      const entry = cleanEntry(item);
      if (!entry || entry.accountId !== accountId) continue;
      // Terminal entries are kept 24h for display; prune expired ones on load to prevent unbounded growth.
      if (entry.state !== "armed" && now - entry.stateAt > SCHEDULE_RETAIN_MS) continue;
      bucket.set(entry.id, entry);
    }
    return bucket;
  }

  _persist(accountId) {
    const file = this._file(accountId);
    if (!file) return;
    const bucket = this._load(accountId);
    const now = this._now();
    for (const [scheduleId, entry] of bucket) {
      if (entry.state !== "armed" && now - entry.stateAt > SCHEDULE_RETAIN_MS) bucket.delete(scheduleId);
    }
    const payload = { v: 1, accountId, entries: [...bucket.values()].map(persistOf) };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporaryFile = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporaryFile, JSON.stringify(payload), { mode: 0o600 });
      if (!fsyncFile(temporaryFile)) throw new Error("temp file fsync failed");
      fs.renameSync(temporaryFile, file);
    } catch (writeError) {
      log("schedule table persist failed (continuing in memory):", writeError && writeError.message ? writeError.message : writeError);
    }
  }

  _noteDirty(entry) {
    this._dirtyRooms.add(`${entry.accountId}|${entry.roomId}`);
  }

  /** Drain room keys (accountId|roomId) modified since the previous broadcast flush. */
  drainDirtyRooms() {
    if (!this._dirtyRooms.size) return [];
    const out = [...this._dirtyRooms];
    this._dirtyRooms.clear();
    return out;
  }

  /** Preload the primary account during wiring. */
  prime(accountId) {
    if (accountId) this._load(accountId);
  }

  /**
   * Scan accountsDir and load every existing schedules.json: timers are relay-global, so every account's
   * armed schedules must resume on restart without waiting for room activity (bucketed by payload.accountId).
   */
  primeAll() {
    if (!this.dir) return;
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const name of names) {
      const file = path.join(this.dir, name, "schedules.json");
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (!raw || typeof raw !== "object") continue;
      const accountId = typeof raw.accountId === "string" && raw.accountId ? raw.accountId
        : (Array.isArray(raw.entries) && raw.entries[0] && typeof raw.entries[0].accountId === "string" ? raw.entries[0].accountId : null);
      if (accountId) this._load(accountId);
    }
  }

  _knownAccounts() {
    return [...this._accounts.keys()];
  }

  /** Create an armed schedule (caller has already validated input and enforced limits). */
  create(accountId, fields, now = this._now()) {
    const bucket = this._load(accountId);
    const entry = {
      id: newScheduleId(),
      accountId,
      roomId: fields.roomId,
      deviceId: fields.deviceId || null,
      text: fields.text,
      segment: fields.segment,
      kind: fields.kind,
      nextAt: fields.nextAt,
      firedCount: 0,
      expireAt: fields.expireAt,
      state: "armed",
      createdAt: now,
      stateAt: now,
    };
    if (fields.kind === "once") entry.at = fields.at;
    else entry.intervalMs = fields.intervalMs;
    if (fields.maxFires) entry.maxFires = fields.maxFires;
    bucket.set(entry.id, entry);
    this._persist(accountId);
    this._noteDirty(entry);
    return entry;
  }

  get(accountId, id) {
    return this._load(accountId).get(id) || null;
  }

  /** Look up a schedule across all loaded accounts (for remote_message_failed correlation / room retirement). */
  findById(id) {
    for (const accountId of this._knownAccounts()) {
      const entry = this._accounts.get(accountId).get(id);
      if (entry) return entry;
    }
    return null;
  }

  /** Persist state transition and mark the room dirty (all engine transitions go through here). */
  update(entry, now = this._now()) {
    entry.stateAt = now;
    this._persist(entry.accountId);
    this._noteDirty(entry);
    return entry;
  }

  /** Outbound room schedule list: all armed plus retained retired/failed entries (section 3.7), sorted by createdAt. */
  listRoom(accountId, roomId, now = this._now()) {
    const bucket = this._load(accountId);
    const out = [];
    for (const entry of bucket.values()) {
      if (entry.roomId !== roomId) continue;
      if (entry.state !== "armed" && now - entry.stateAt > SCHEDULE_RETAIN_MS) continue;
      out.push(wireOf(entry));
    }
    out.sort((left, right) => left.createdAt - right.createdAt);
    return out;
  }

  /** All armed entries (tick working set) in internal shape including transient fields. */
  armedEntries() {
    const out = [];
    for (const accountId of this._knownAccounts()) {
      for (const entry of this._accounts.get(accountId).values()) {
        if (entry.state === "armed") out.push(entry);
      }
    }
    return out;
  }

  armedCount(accountId, roomId = null) {
    let armed = 0;
    for (const entry of this._load(accountId).values()) {
      if (entry.state !== "armed") continue;
      if (roomId && entry.roomId !== roomId) continue;
      armed += 1;
    }
    return armed;
  }

  /** All armed entries for a room across accounts (used when retiring on session end). */
  armedOfRoom(roomId) {
    return this.armedEntries().filter((entry) => entry.roomId === roomId);
  }
}

/** Fixed inbox error titles: report status only, never message body (matches push-content minimization). */
const INBOX_TITLES = {
  delivery_failed: "Failed to deliver scheduled message",
  missed: "Scheduled message expired (missed delivery window)",
  session_ended: "Scheduled message canceled (session ended)",
};

/**
 * Schedule engine: owns the tick loop and all state transitions; room lookup/delivery are injected via host
 * (rooms wiring: peekRoom / deliver), and inbox notifications via inbox (skipped when absent).
 * deliver(room, entry, fireNo, done): done({ok:true}) / done({ok:false, error}); a token guard ensures
 * single settlement and ignores late callbacks.
 */
class ScheduleEngine {
  constructor({ store, inbox = null, now, tickMs, graceMs, startGraceMs } = {}) {
    if (!store) throw new Error("ScheduleEngine requires a ScheduleStore");
    this.store = store;
    this.inbox = inbox;
    this._now = typeof now === "function" ? now : Date.now;
    this.tickMs = Number.isFinite(tickMs) && tickMs > 0 ? tickMs : SCHEDULE_TICK_MS;
    this.graceMs = Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : SCHEDULE_ONCE_GRACE_MS;
    // Startup grace period: after a relay restart, extensions need time to reconnect and register.
    // Within this window, missing rooms are treated as offline rather than ended.
    this.startGraceMs = Number.isFinite(startGraceMs) && startGraceMs >= 0 ? startGraceMs : 60 * 1000;
    this.host = null;
    this._timer = null;
    this._startedAt = 0;
  }

  bindHost(host) {
    this.host = host || null;
  }

  /** Notify the wiring layer when schedules change (rooms drains dirty rooms and broadcasts schedule_update). */
  _changed() {
    if (this.host && typeof this.host.onDirty === "function") {
      try { this.host.onDirty(); } catch {}
    }
  }

  start() {
    if (this._timer) return;
    this._startedAt = this._now();
    // Run an initial reconciliation pass (section 3.4: evaluate persisted nextAt vs now) before starting the interval.
    try { this.tick(); } catch (startupError) { log("schedule startup tick failed:", startupError.message); }
    this._timer = setInterval(() => {
      try { this.tick(); } catch (tickError) { log("schedule tick failed:", tickError.message); }
    }, this.tickMs);
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  /* ---------------- Command surface (viewer -> rooms -> engine) ---------------- */

  /** Create a schedule: validate, enforce caps, persist. Returns { entry } or { code, error }. */
  create(accountId, raw, now = this._now()) {
    const validated = validateScheduleInput(raw, now);
    if (!validated.fields) return validated;
    if (this.store.armedCount(accountId, validated.fields.roomId) >= SCHEDULE_ROOM_ARMED_MAX) {
      return { code: "queue_locked", error: `This session has reached the scheduled message limit (${SCHEDULE_ROOM_ARMED_MAX})` };
    }
    if (this.store.armedCount(accountId) >= SCHEDULE_ACCOUNT_ARMED_MAX) {
      return { code: "queue_locked", error: `Total scheduled message limit reached (${SCHEDULE_ACCOUNT_ARMED_MAX})` };
    }
    const room = this.host && typeof this.host.peekRoom === "function" ? this.host.peekRoom(validated.fields.roomId) : null;
    const entry = this.store.create(accountId, {
      ...validated.fields,
      deviceId: room && room.deviceId ? room.deviceId : null,
    }, now);
    this._changed();
    return { entry };
  }

  /**
   * On-demand full-text fetch (the schedule_text command surface): the list
   * wire shape never carries the body, so this is the one path that hands
   * it out — as a payload for the requesting viewer only, never broadcast.
   * Returns { id, roomId, text } or null when the id is unknown.
   */
  textOf(accountId, id) {
    const entry = typeof id === "string" ? this.store.get(accountId, id) : null;
    if (!entry) return null;
    return { id: entry.id, roomId: entry.roomId, text: entry.text };
  }

  /** Cancel: only armed entries can be canceled (terminal entries never fire again). Returns canceled entry or null. */
  cancel(accountId, id, now = this._now()) {
    const entry = typeof id === "string" ? this.store.get(accountId, id) : null;
    if (!entry || entry.state !== "armed") return null;
    entry._firing = null;
    this._retire(entry, "canceled", now);
    this._changed();
    return entry;
  }

  /* ---------------- State transitions ---------------- */

  _retire(entry, reason, now) {
    entry.state = "retired";
    entry.retireReason = reason;
    entry._firing = null;
    this.store.update(entry, now);
  }

  _fail(entry, now, errorText) {
    entry.state = "failed";
    entry.retireReason = "delivery_failed";
    if (errorText) entry.lastError = String(errorText).slice(0, 300);
    entry._firing = null;
    this.store.update(entry, now);
    this._inboxError(entry, "delivery_failed", now);
  }

  _inboxError(entry, reason, now) {
    if (!this.inbox || typeof this.inbox.upsertScheduleError !== "function") return;
    try {
      this.inbox.upsertScheduleError({
        key: `sched:${entry.id}`,
        accountId: entry.accountId,
        roomId: entry.roomId,
        deviceId: entry.deviceId || null,
        title: INBOX_TITLES[reason] || INBOX_TITLES.delivery_failed,
        at: now,
      }, now);
      if (typeof this.host?.flushInbox === "function") this.host.flushInbox();
    } catch (inboxError) {
      log("failed to write schedule failure to inbox:", entry.id, inboxError.message);
    }
  }

  /** Session ended/reset (clearSessionState hook in rooms): retire all armed entries for the room and record inbox notice. */
  retireRoom(roomId, now = this._now()) {
    let retired = 0;
    for (const entry of this.store.armedOfRoom(roomId)) {
      this._retire(entry, "session_ended", now);
      this._inboxError(entry, "session_ended", now);
      retired += 1;
    }
    if (retired) this._changed();
    return retired;
  }

  /**
   * Delivery failure reported via remote_message_failed (correlated by cid): the command ack may already have
   * succeeded (queued on the extension), so a later injection failure must still halt the schedule (section 3.4).
   * Fails either the in-flight fire or the latest counted fire; stale/unrelated cids are ignored.
   */
  noteRemoteFailed(cid, errorText, now = this._now()) {
    const parsed = parseScheduleCid(cid);
    if (!parsed) return false;
    const entry = this.store.findById(parsed.scheduleId);
    if (!entry || entry.state !== "armed") return false;
    if (entry._firing && entry._firing.fireNo === parsed.fireNo) {
      this._fail(entry, now, errorText || "Message was not injected");
      this._changed();
      return true;
    }
    if (entry.firedCount === parsed.fireNo) {
      this._fail(entry, now, errorText || "Message was not injected");
      this._changed();
      return true;
    }
    return false;
  }

  /* ---------------- tick and delivery ---------------- */

  tick(now = this._now()) {
    if (!this.host) return;
    for (const entry of this.store.armedEntries()) {
      if (entry.state !== "armed" || entry._firing) continue;
      // Overall expiration takes priority: retire silently without writing an inbox error.
      if (now >= entry.expireAt) {
        this._retire(entry, "expired", now);
        continue;
      }
      const room = typeof this.host.peekRoom === "function" ? this.host.peekRoom(entry.roomId) : null;
      if (!room && now - this._startedAt >= this.startGraceMs) {
        // Room is gone from the in-memory table (evicted / never registered): retire as session_ended
        // once outside the startup grace window.
        this._retire(entry, "session_ended", now);
        this._inboxError(entry, "session_ended", now);
        continue;
      }
      if (!room || !room.online) {
        if (entry.kind === "once") {
          if (now > entry.at + this.graceMs) {
            this._retire(entry, "missed", now);
            this._inboxError(entry, "missed", now);
          }
          // Within grace window: stay armed until the room returns and the next tick catches up.
        } else if (entry.nextAt <= now) {
          entry._missedOffline = true; // In-memory flag only: restart rhythm on recovery (section 3.5)
        }
        continue;
      }
      if (entry.kind === "every" && entry._missedOffline) {
        // Do not replay missed offline ticks: restart interval from recovery time.
        entry._missedOffline = false;
        entry.nextAt = now + entry.intervalMs;
        this.store.update(entry, now);
        continue;
      }
      if (entry.kind === "once" && now > entry.at + this.graceMs) {
        // Relay downtime exceeded the grace window: expire just like offline (section 3.5).
        this._retire(entry, "missed", now);
        this._inboxError(entry, "missed", now);
        continue;
      }
      if (entry.nextAt <= now) this._fire(entry, room, now);
    }
    this._changed();
  }

  _fire(entry, room, now) {
    const fireNo = entry.firedCount + 1;
    const prevNextAt = entry.nextAt;
    entry._firing = { fireNo, cid: scheduleCid(entry, fireNo), at: now };
    const done = (outcome) => {
      // Token guard: settle each firing at most once (first of ack/timeout/remote failure wins).
      if (!entry._firing || entry._firing.fireNo !== fireNo) return;
      entry._firing = null;
      const settledAt = this._now();
      if (entry.state !== "armed") return; // Canceled/retired while in flight: ignore late result
      if (outcome && outcome.ok) {
        entry.firedCount = fireNo;
        entry.lastFiredAt = settledAt;
        delete entry.lastError;
        if (entry.kind === "once") {
          this._retire(entry, "max_fires", settledAt); // once retires on completion (section 3.4)
        } else if (entry.maxFires && entry.firedCount >= entry.maxFires) {
          this._retire(entry, "max_fires", settledAt);
        } else {
          // Advance on schedule: max(settledAt, prevNextAt) + intervalMs avoids drift and burst catch-up.
          entry.nextAt = Math.max(settledAt, prevNextAt) + entry.intervalMs;
          this.store.update(entry, settledAt);
        }
      } else {
        this._fail(entry, settledAt, (outcome && outcome.error) || "Delivery failed");
      }
      this._changed();
    };
    try {
      this.host.deliver(room, entry, fireNo, done);
    } catch (deliverError) {
      done({ ok: false, error: deliverError && deliverError.message ? deliverError.message : "Delivery failed" });
    }
  }
}

module.exports = {
  ScheduleStore,
  ScheduleEngine,
  validateScheduleInput,
  cleanEntry,
  wireOf,
  scheduleCid,
  parseScheduleCid,
  INBOX_TITLES,
  SCHEDULE_TICK_MS,
  SCHEDULE_MIN_INTERVAL_MS,
  SCHEDULE_DEFAULT_EXPIRE_MS,
  SCHEDULE_ONCE_GRACE_MS,
  SCHEDULE_RETAIN_MS,
  SCHEDULE_ROOM_ARMED_MAX,
  SCHEDULE_ACCOUNT_ARMED_MAX,
  SCHEDULE_TEXT_MAX_BYTES,
  SCHEDULE_TEXT_PREVIEW_CHARS,
};
