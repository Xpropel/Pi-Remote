"use strict";
// Common validation and serialization for the timer engine and its durable table.
const crypto = require("node:crypto");
const { cleanCid } = require("./store/codec");
const { safeId } = require("./util");
const { UNREGISTERED_DEVICE } = require("./devices");
const { unspentTickets } = require("./scheduleHandoff");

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
const STATES = new Set(["armed", "held", "retired", "failed"]);
const RETIRE_REASONS = new Set(["access_changed", "replaced", "canceled", "session_ended", "expired", "max_fires", "missed", "delivery_failed", "confirmed_late"]);
const SAVE_ERROR = "Failed to save scheduled message";
const CANCEL_ERROR = "Cancellation could not be saved. Retry before restarting the relay or the message may still be sent.";
// The extension and the viewer stop waiting for a delivery verdict at ten minutes.
const SCHEDULE_CONFIRM_MS = 10 * 60 * 1000;
const UNCONFIRMED = "Delivery not confirmed (host did not acknowledge or connection closed)";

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

// A copied Pi session can have the same room id on a different machine.
// Existing schedules without a device id retain their legacy room-only binding.
// Newly scheduled standalone rooms use the same explicit identity as the roster.
function matchesTarget(entry, room) {
  return entry.roomId === room.id &&
    (!entry.deviceId || entry.deviceId === (room.deviceId || UNREGISTERED_DEVICE)) &&
    (!room.accountId || room.accountId === entry.accountId);
}

function pastRetention(entry, now) {
  return entry.state !== "armed" && entry.state !== "held" && now - entry.stateAt > SCHEDULE_RETAIN_MS;
}

function awaitingReceipt(entry) {
  return !!(entry.deliveryPending || entry._unconfirmedFire || entry._cancelPending);
}

function markFailed(entry, errorText, unconfirmedFire = 0) {
  if (unconfirmedFire) entry._unconfirmedFire = unconfirmedFire;
  else delete entry._unconfirmedFire;
  entry.state = "failed";
  entry.retireReason = "delivery_failed";
  delete entry.deliveryPending;
  if (errorText) entry.lastError = String(errorText).slice(0, 300);
  entry._firing = null;
}

function sameRequest(previous, fields) {
  const identical = ["roomId", "deviceId", "text", "segment", "kind", "at", "intervalMs", "maxFires", "expireAt", "replaces"]
    .every(field => previous[field] === fields[field]);
  return identical ? { entry: previous } : { code: "bad_args", error: "This schedule request was already used with different settings." };
}

function capStr(value, maxChars) {
  if (typeof value !== "string" || !value) return null;
  if (value.length <= maxChars) return value;
  // A code point uses at most two UTF-16 units. Never materialize the rest of a 1 MiB message.
  const chars = Array.from(value.slice(0, maxChars * 2));
  return chars.slice(0, maxChars).join("");
}

// The wire uses positive, whole milliseconds. Date's TimeClip range
// ends before Number.MAX_SAFE_INTEGER.
const CALENDAR_END = 8_640_000_000_000_000;

/** @param {unknown} value @returns {value is number} */
function validTimestamp(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= CALENDAR_END;
}

// Expiry takes precedence at equality, so an unrepresentable future run
// can only reach its expiry. Never persist a timestamp we cannot reload.
/** @param {{intervalMs: number, expireAt: number}} entry @param {number} from */
function followingRun(entry, from) {
  const next = from + entry.intervalMs;
  return next <= CALENDAR_END ? next : entry.expireAt;
}

/** The schedule table authorizes future sends. A bad counter, target or
 * dispatch marker must never be silently reset to a more permissive value.
 * Missing optional fields in legacy v1 records are still accepted. */
function cleanEntry(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || !ID_RE.test(raw.id)) return null;
  const { accountId, roomId, text, segment, kind, nextAt, firedCount, expireAt, state, createdAt } = raw;
  if (typeof accountId !== "string" || !accountId || !safeId(roomId)) return null;
  if (raw.deviceId != null && (typeof raw.deviceId !== "string" || !raw.deviceId || raw.deviceId.length > 128)) return null;
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text, "utf8") > SCHEDULE_TEXT_MAX_BYTES) return null;
  if (!SEGMENTS.has(segment) || !KINDS.has(kind) || !STATES.has(state)) return null;
  if (![nextAt, expireAt, createdAt, raw.stateAt ?? createdAt].every(validTimestamp)) return null;
  if (!Number.isSafeInteger(firedCount) || firedCount < 0) return null;
  const entry = { id: raw.id, accountId, roomId, deviceId: raw.deviceId ?? null, text, segment, kind,
    nextAt, firedCount, expireAt, state, createdAt, stateAt: raw.stateAt ?? createdAt };
  if (raw.accessRevision != null) {
    if (typeof raw.accessRevision !== "string" || !/^[a-f0-9]{32}$/.test(raw.accessRevision)) return null;
    entry._accessRevision = raw.accessRevision;
  }
  if (raw.replaces !== undefined) {
    if (typeof raw.replaces !== "string" || !ID_RE.test(raw.replaces) || raw.replaces === raw.id || !raw.creationKey) return null;
    entry.replaces = raw.replaces;
  }
  if (raw.creationKey != null) {
    if (!cleanCid(raw.creationKey)) return null;
    entry.creationKey = raw.creationKey;
  }
  if (kind === "once") {
    if (!validTimestamp(raw.at) || raw.at !== nextAt || firedCount > 1 || (state === "armed" && firedCount)) return null;
    entry.at = raw.at;
  } else {
    if (!Number.isSafeInteger(raw.intervalMs) || raw.intervalMs < SCHEDULE_MIN_INTERVAL_MS) return null;
    entry.intervalMs = raw.intervalMs;
  }
  if (raw.maxFires != null) {
    if (!Number.isSafeInteger(raw.maxFires) || raw.maxFires < 1 || raw.maxFires > 10000 ||
        firedCount > raw.maxFires || (state === "armed" && firedCount === raw.maxFires)) return null;
    entry.maxFires = raw.maxFires;
  }
  if (raw.retireReason != null) {
    if (!RETIRE_REASONS.has(raw.retireReason) || state === "armed" || state === "held") return null;
    entry.retireReason = raw.retireReason;
  }
  for (const flag of ["deliveryPending", "inFlight", "lastConfirmed", "lastCanceled", "canceledBeforeAck"]) {
    if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") return null;
  }
  if (raw.inFlight && (state !== "armed" || raw.deliveryPending)) return null;
  if (raw.unconfirmedFire != null && (state !== "failed" || !Number.isSafeInteger(raw.unconfirmedFire) ||
      raw.unconfirmedFire < 1 || (raw.unconfirmedFire !== firedCount && raw.unconfirmedFire !== firedCount + 1))) return null;
  if ((raw.lastConfirmed || raw.lastCanceled) &&
      (!firedCount || raw.deliveryPending || (raw.lastConfirmed && raw.lastCanceled) || raw.unconfirmedFire === firedCount)) return null;
  if (raw.canceledBeforeAck && (state !== "retired" || raw.retireReason !== "canceled" || raw.deliveryPending)) return null;
  if (raw.deliveryPending) {
    if (!firedCount || (state !== "retired" && !(kind === "every" && state === "armed"))) return null;
    entry.deliveryPending = true;
  }
  if (raw.lastFiredAt != null) {
    if (!validTimestamp(raw.lastFiredAt)) return null;
    entry.lastFiredAt = raw.lastFiredAt;
  }
  const lastError = capStr(raw.lastError, 300);
  if (lastError) entry.lastError = lastError;
  return entry;
}

/** Validate the complete table before publishing any entries. All writes,
 * including the pre-dispatch marker, replace the entire file. */
function decodeTable(accountId, raw, file) {
  let unused;
  const tickets = new Set();
  const ids = new Set();
  const keys = new Set();
  const entries = [];
  for (const item of raw.entries) {
    const entry = cleanEntry(item);
    if (!entry || entry.accountId !== accountId || ids.has(entry.id)) return null;
    ids.add(entry.id);
    if (entry.creationKey) {
      if (keys.has(entry.creationKey)) return null;
      keys.add(entry.creationKey);
    }
    if (item.unconfirmedFire) entry._unconfirmedFire = item.unconfirmedFire;
    if (item.canceledBeforeAck) entry._canceledFire = entry.firedCount + 1;
    else if (item.lastCanceled) entry._canceledFire = entry.firedCount;
    if (item.lastConfirmed) entry._confirmedFire = entry.firedCount;
    if (item.handoff !== undefined) {
      if (!item.inFlight || typeof item.handoff !== "string" || !/^[a-f0-9]{32}$/.test(item.handoff) || tickets.has(item.handoff)) return null;
      tickets.add(item.handoff);
      unused ??= unspentTickets(file, SCHEDULE_ACCOUNT_ARMED_MAX);
    }
    if (item.inFlight && !unused?.has(item.handoff)) entry._interrupted = true;
    entries.push(entry);
  }
  return entries;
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
  if (entry.deliveryPending) wire.deliveryPending = true;
  if (entry.lastFiredAt) wire.lastFiredAt = entry.lastFiredAt;
  if (entry.lastError) wire.lastError = entry.lastError;
  return wire;
}

/**
 * List/broadcast shape (rooms list, schedules update, schedules.list, and the
 * schedules.create / schedules.cancel results): metadata-level only. The full
 * body is deliberately not fanned out to every viewer of the account; it is
 * replaced by a leading preview plus a hasText flag. A viewer that needs
 * the full body fetches it on demand for one schedule id (the schedules.text
 * request surface, ScheduleEngine.textOf), which the relay answers to the
 * requesting viewer only. The store record itself keeps the full text —
 * see persistOf. Classification background: README "Security model" lists
 * scheduled-message text as accepted metadata-level plaintext at the relay.
 */
function wireOf(entry) {
  const wire = persistOf(entry);
  if (entry._firing) wire.dispatching = true;
  if (entry._canceledFire === entry.firedCount + 1) wire.lastDelivery = "canceled";
  else if (entry.firedCount > 0 && !entry.deliveryPending && !entry._firing && !entry._unconfirmedFire) {
    if (entry._confirmedFire === entry.firedCount) wire.lastDelivery = "delivered";
    if (entry._canceledFire === entry.firedCount) wire.lastDelivery = "canceled";
  }
  if (entry._unconfirmedFire) wire.deliveryUnknown = true;
  // A failed cancel is paused here, but the last durable version is still armed.
  // Keep the cancel action available until a retry commits the new state.
  if (entry._cancelPending) {
    wire.state = entry._cancelPending === "held" ? "held" : "armed";
    delete wire.retireReason;
    wire.lastError = CANCEL_ERROR;
  }
  const fullText = typeof entry.text === "string" ? entry.text : "";
  delete wire.text;
  wire.textPreview = capStr(fullText, SCHEDULE_TEXT_PREVIEW_CHARS) || "";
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
  if (!safeId(roomId)) return bad("Scheduled message requires a target room");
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
  if (raw.creationKey !== undefined && !cleanCid(raw.creationKey)) return bad("Invalid schedule parameters");
  const fields = { roomId, text, segment, kind };
  if (raw.replaces !== undefined) {
    if (typeof raw.replaces !== "string" || !ID_RE.test(raw.replaces) || !raw.creationKey) return bad("Invalid schedule to replace");
    fields.replaces = raw.replaces;
  }
  if (kind === "once") {
    const at = Number(raw.at);
    if (!validTimestamp(at)) return bad("One-time schedule requires a target time");
    if (at < now - SCHEDULE_AT_TOLERANCE_MS) return bad("Target time is in the past");
    fields.at = at;
    fields.nextAt = at;
  } else {
    const intervalMs = Number(raw.intervalMs);
    if (!Number.isSafeInteger(intervalMs) || intervalMs < SCHEDULE_MIN_INTERVAL_MS || !validTimestamp(now + intervalMs)) {
      return bad("Heartbeat interval must be at least 60 seconds");
    }
    fields.intervalMs = intervalMs;
    fields.nextAt = now + fields.intervalMs;
  }
  if (raw.maxFires != null) {
    const maxFires = Number(raw.maxFires);
    if (!Number.isSafeInteger(maxFires) || maxFires < 1 || maxFires > 10000) return bad("Invalid maximum run count");
    fields.maxFires = maxFires;
  }
  if (raw.expireAt != null) {
    const expireAt = Number(raw.expireAt);
    if (!validTimestamp(expireAt) || expireAt <= now) return bad("Expiration time must be in the future");
    fields.expireAt = expireAt;
  } else {
    fields.expireAt = Math.min(now + SCHEDULE_DEFAULT_EXPIRE_MS, CALENDAR_END);
  }
  // Expiration wins at equality in tick(). Never acknowledge a timer that cannot fire.
  if (fields.nextAt >= fields.expireAt) return {
    ...bad("Set the expiration after the first scheduled run."), reason: "schedule_expiration",
  };
  return { fields };
}

module.exports = {
  SCHEDULE_TICK_MS, SCHEDULE_MIN_INTERVAL_MS, SCHEDULE_DEFAULT_EXPIRE_MS, SCHEDULE_ONCE_GRACE_MS,
  SCHEDULE_RETAIN_MS, SCHEDULE_ROOM_ARMED_MAX, SCHEDULE_ACCOUNT_ARMED_MAX, SCHEDULE_CONFIRM_MS,
  SCHEDULE_TEXT_MAX_BYTES, SCHEDULE_TEXT_PREVIEW_CHARS, SAVE_ERROR, CANCEL_ERROR, UNCONFIRMED,
  validateScheduleInput, cleanEntry, wireOf, scheduleCid, parseScheduleCid,
  sameRequest, followingRun, matchesTarget, awaitingReceipt, markFailed,
  newScheduleId, pastRetention, decodeTable, persistOf,
};
