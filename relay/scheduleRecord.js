"use strict";
// Common validation and serialization for the timer engine and its durable table.
const crypto = require("node:crypto");
const { cleanCid } = require("./store/codec");
const { safeId } = require("./util");
const { isRecord } = require("./metadata");
const { UNREGISTERED_DEVICE } = require("./devices");
const { unspentTickets } = require("./scheduleHandoff");

// Derive the viewer's field types from the shared codec. Keep the full
// text, persistence metadata and in-process state in separate types.
/**
 * @typedef {import("./api/contract.mjs").ScheduleUpdate["schedules"][number]} Preview
 * @typedef {NonNullable<Preview["retireReason"]> | "access_changed"} Retirement
 * @typedef {{kind: "once", at: number, intervalMs?: never} | {kind: "every", intervalMs: number, at?: never}} Timing
 * @typedef {Timing & Pick<Preview, "id" | "roomId" | "accountId" | "deviceId" | "segment" | "nextAt" |
 *   "firedCount" | "maxFires" | "expireAt" | "state" | "createdAt" | "stateAt" | "deliveryPending" |
 *   "lastFiredAt" | "lastError">} Details
 * @typedef {Timing & Pick<Details, "roomId" | "segment" | "nextAt" | "expireAt" | "maxFires"> &
 *   {text: string, replaces?: string, deviceId?: string | null, creationKey?: string | null}} Fields
 * @typedef {Details & {text: string, retireReason?: Retirement}} RecordFields
 * @typedef {RecordFields & {creationKey?: string, replaces?: string, accessRevision?: string,
 *   unconfirmedFire?: number, canceledBeforeAck?: true, lastCanceled?: true, lastConfirmed?: true,
 *   handoff?: string, inFlight?: true}} Stored
 * @typedef {{fireNo: number, at: number, cid: string, handoff?: string} &
 *   ({confirm?: never, cancel?: never} | {confirm: () => void, cancel: () => void})} Firing
 * @typedef {RecordFields & {creationKey?: string, replaces?: string, _accessRevision?: string,
 *   _firing?: Firing | null, _missedOffline?: boolean, _restoreAlert?: boolean, _interrupted?: boolean,
 *   _unconfirmedFire?: number, _confirmedFire?: number, _canceledFire?: number, _checkReceiptUntil?: number,
 *   _uncertainCreation?: boolean, _cancelPending?: "armed" | "held"}} Entry
 * @typedef {{id: string, accountId?: string | null, deviceId?: string | null}} Target
 * @typedef {{code: string, error: string, reason?: string, fields?: never}} InvalidInput
 */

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

/** @param {unknown} value @returns {value is Preview["segment"]} */
const validSegment = value => value === "steer" || value === "follow_up";
/** @param {unknown} value @returns {value is Preview["state"]} */
const validState = value => value === "armed" || value === "held" || value === "retired" || value === "failed";
/** @param {unknown} value @returns {value is Retirement} */
const validReason = value => value === "access_changed" || value === "replaced" || value === "canceled" ||
  value === "session_ended" || value === "expired" || value === "max_fires" || value === "missed" ||
  value === "delivery_failed" || value === "confirmed_late";
/** @param {unknown} value @returns {value is number} */
const wholeNumber = value => typeof value === "number" && Number.isSafeInteger(value);
const SAVE_ERROR = "Failed to save scheduled message";
const { errors } = require("./protocol.json");
const CANCEL_ERROR = errors.schedule_cancel_failed.message;
const DISMISS_ERROR = errors.schedule_dismiss_failed.message;
// The extension and the viewer stop waiting for a delivery verdict at ten minutes.
const SCHEDULE_CONFIRM_MS = 10 * 60 * 1000;
const UNCONFIRMED = "Delivery not confirmed (host did not acknowledge or connection closed)";

const ID_RE = /^sch_[a-z0-9]{8,32}$/;
const CID_RE = /^(sch_[a-z0-9]{8,32})_(\d{1,9})$/;

function newScheduleId() {
  return "sch_" + crypto.randomBytes(8).toString("hex");
}

/** Schedule delivery cid: sch_<random>_<fireNo> (1-based). Carried on extension queue entries for
 *  UI labeling and remote_message_failed correlation.
 * @param {Pick<Entry, "id">} entry @param {number} fireNo */
function scheduleCid(entry, fireNo) {
  return `${entry.id}_${fireNo}`;
}

/** Parse a scheduled cid -> { scheduleId, fireNo }; returns null if not a scheduled cid.
 * @param {unknown} cid */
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
/** @param {Pick<Entry, "roomId" | "accountId" | "deviceId">} entry @param {Target} room */
function matchesTarget(entry, room) {
  return entry.roomId === room.id &&
    (!entry.deviceId || entry.deviceId === (room.deviceId || UNREGISTERED_DEVICE)) &&
    (!room.accountId || room.accountId === entry.accountId);
}

/** @param {Entry} entry @param {number} now */
function pastRetention(entry, now) {
  return entry.state !== "armed" && entry.state !== "held" && now - entry.stateAt > SCHEDULE_RETAIN_MS;
}

/** @param {Entry} entry */
function awaitingReceipt(entry) {
  return !!(entry.deliveryPending || entry._unconfirmedFire || entry._cancelPending);
}

/** @param {Entry} entry @param {unknown} errorText */
function markFailed(entry, errorText, unconfirmedFire = 0) {
  if (unconfirmedFire) entry._unconfirmedFire = unconfirmedFire;
  else delete entry._unconfirmedFire;
  entry.state = "failed";
  entry.retireReason = "delivery_failed";
  delete entry.deliveryPending;
  if (errorText) entry.lastError = String(errorText).slice(0, 300);
  entry._firing = null;
}

/** @param {Entry} previous @param {Fields} fields */
function sameRequest(previous, fields) {
  const identical = /** @type {const} */ (["roomId", "deviceId", "text", "segment", "kind", "at", "intervalMs", "maxFires", "expireAt", "replaces"])
    .every(field => previous[field] === fields[field]);
  return identical ? { entry: previous } : { code: "bad_args", error: "This schedule request was already used with different settings." };
}

/** @param {unknown} value @param {number} maxChars */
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
  return wholeNumber(value) && value > 0 && value <= CALENDAR_END;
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
 * Missing optional fields in legacy v1 records are still accepted.
 * @param {unknown} raw @returns {Entry | null} */
function cleanEntry(raw) {
  if (!isRecord(raw) || typeof raw.id !== "string" || !ID_RE.test(raw.id)) return null;
  const { accountId, roomId, text, segment, kind, nextAt, firedCount, expireAt, state, createdAt } = raw;
  if (typeof accountId !== "string" || !accountId || !safeId(roomId)) return null;
  if (raw.deviceId != null && (typeof raw.deviceId !== "string" || !raw.deviceId || raw.deviceId.length > 128)) return null;
  if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text, "utf8") > SCHEDULE_TEXT_MAX_BYTES) return null;
  if (!validSegment(segment) || !validState(state)) return null;
  const stateAt = raw.stateAt ?? createdAt;
  if (!validTimestamp(nextAt) || !validTimestamp(expireAt) || !validTimestamp(createdAt) || !validTimestamp(stateAt)) return null;
  if (!wholeNumber(firedCount) || firedCount < 0) return null;
  /** @type {Timing} */
  let timing;
  if (kind === "once") {
    if (raw.at !== nextAt || firedCount > 1 || (state === "armed" && firedCount)) return null;
    timing = { kind, at: nextAt };
  } else if (kind === "every") {
    if (!wholeNumber(raw.intervalMs) || raw.intervalMs < SCHEDULE_MIN_INTERVAL_MS) return null;
    timing = { kind, intervalMs: raw.intervalMs };
  } else return null;
  /** @type {Entry} */
  const entry = Object.assign({ id: raw.id, accountId, roomId, deviceId: raw.deviceId ?? null, text, segment,
    nextAt, firedCount, expireAt, state, createdAt, stateAt }, timing);
  if (raw.accessRevision != null) {
    if (typeof raw.accessRevision !== "string" || !/^[a-f0-9]{32}$/.test(raw.accessRevision)) return null;
    entry._accessRevision = raw.accessRevision;
  }
  if (raw.replaces !== undefined) {
    if (typeof raw.replaces !== "string" || !ID_RE.test(raw.replaces) || raw.replaces === raw.id || !raw.creationKey) return null;
    entry.replaces = raw.replaces;
  }
  if (raw.creationKey != null) {
    if (typeof raw.creationKey !== "string" || !cleanCid(raw.creationKey)) return null;
    entry.creationKey = raw.creationKey;
  }
  if (raw.maxFires != null) {
    if (!wholeNumber(raw.maxFires) || raw.maxFires < 1 || raw.maxFires > 10000 ||
        firedCount > raw.maxFires || (state === "armed" && firedCount === raw.maxFires)) return null;
    entry.maxFires = raw.maxFires;
  }
  if (raw.retireReason != null) {
    if (!validReason(raw.retireReason) || state === "armed" || state === "held") return null;
    entry.retireReason = raw.retireReason;
  }
  for (const flag of ["deliveryPending", "inFlight", "lastConfirmed", "lastCanceled", "canceledBeforeAck"]) {
    if (raw[flag] !== undefined && typeof raw[flag] !== "boolean") return null;
  }
  if (raw.inFlight && (state !== "armed" || raw.deliveryPending)) return null;
  if (raw.unconfirmedFire != null && (state !== "failed" || !wholeNumber(raw.unconfirmedFire) ||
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
 * including the pre-dispatch marker, replace the entire file.
 * @param {string} accountId @param {{entries: unknown[]}} raw @param {string | null} file
 * @returns {Entry[] | null} */
function decodeTable(accountId, raw, file) {
  /** @type {Set<string> | undefined} */
  let unused;
  const tickets = new Set();
  const ids = new Set();
  const keys = new Set();
  const entries = [];
  for (const item of raw.entries) {
    const entry = cleanEntry(item);
    if (!entry || !isRecord(item) || entry.accountId !== accountId || ids.has(entry.id)) return null;
    ids.add(entry.id);
    if (entry.creationKey) {
      if (keys.has(entry.creationKey)) return null;
      keys.add(entry.creationKey);
    }
    if (wholeNumber(item.unconfirmedFire)) entry._unconfirmedFire = item.unconfirmedFire;
    if (item.canceledBeforeAck) entry._canceledFire = entry.firedCount + 1;
    else if (item.lastCanceled) entry._canceledFire = entry.firedCount;
    if (item.lastConfirmed) entry._confirmedFire = entry.firedCount;
    if (item.handoff !== undefined) {
      if (!item.inFlight || typeof item.handoff !== "string" || !/^[a-f0-9]{32}$/.test(item.handoff) || tickets.has(item.handoff)) return null;
      tickets.add(item.handoff);
      unused ??= unspentTickets(file, SCHEDULE_ACCOUNT_ARMED_MAX);
    }
    if (item.inFlight && (item.handoff === undefined || !unused?.has(item.handoff))) entry._interrupted = true;
    entries.push(entry);
  }
  return entries;
}

/** Only fields shared by a viewer preview and an on-disk record.
 * @param {Entry} entry @returns {Details} */
function detailsOf(entry) {
  const common = {
    id: entry.id,
    accountId: entry.accountId,
    roomId: entry.roomId,
    deviceId: entry.deviceId || null,
    segment: entry.segment,
    nextAt: entry.nextAt,
    firedCount: entry.firedCount,
    expireAt: entry.expireAt,
    state: entry.state,
    createdAt: entry.createdAt,
    stateAt: entry.stateAt,
  };
  /** @type {Details} */
  const details = entry.kind === "once"
    ? { ...common, kind: "once", at: entry.at }
    : { ...common, kind: "every", intervalMs: entry.intervalMs };
  if (entry.maxFires) details.maxFires = entry.maxFires;
  if (entry.deliveryPending) details.deliveryPending = true;
  if (entry.lastFiredAt) details.lastFiredAt = entry.lastFiredAt;
  if (entry.lastError) details.lastError = entry.lastError;
  return details;
}

/** Only the on-disk record retains full text, retry keys and dispatch markers.
 * @param {Entry} entry @returns {Stored} */
function persistOf(entry) {
  /** @type {Stored} */
  const record = Object.assign(detailsOf(entry), { text: entry.text });
  if (entry.retireReason) record.retireReason = entry.retireReason;
  if (entry.creationKey) record.creationKey = entry.creationKey;
  if (entry.replaces) record.replaces = entry.replaces;
  if (entry._accessRevision) record.accessRevision = entry._accessRevision;
  if (entry._unconfirmedFire) record.unconfirmedFire = entry._unconfirmedFire;
  if (entry._canceledFire === entry.firedCount + 1) record.canceledBeforeAck = true;
  if (entry.firedCount && entry._canceledFire === entry.firedCount) record.lastCanceled = true;
  if (entry.firedCount && entry._confirmedFire === entry.firedCount) record.lastConfirmed = true;
  if (entry._firing?.handoff) record.handoff = entry._firing.handoff;
  if (entry._firing) record.inFlight = true;
  return record;
}

/** Only schedules.text returns a full message to a requesting viewer.
 * Lists, updates and acknowledgements share the preview contract.
 * @param {Entry} entry @returns {Preview} */
function wireOf(entry) {
  if (entry.retireReason === "access_changed") throw new Error("Withdrawn schedule");
  const fullText = typeof entry.text === "string" ? entry.text : "";
  /** @type {Preview} */
  const wire = Object.assign(detailsOf(entry), {
    textPreview: capStr(fullText, SCHEDULE_TEXT_PREVIEW_CHARS) || "",
    hasText: fullText.length > 0,
  });
  if (entry.retireReason) wire.retireReason = entry.retireReason;
  if (entry._firing) wire.dispatching = true;
  if (entry._canceledFire === entry.firedCount + 1) wire.lastDelivery = "canceled";
  else if (entry.firedCount > 0 && !entry.deliveryPending && !entry._firing && !entry._unconfirmedFire) {
    if (entry._confirmedFire === entry.firedCount) wire.lastDelivery = "delivered";
    if (entry._canceledFire === entry.firedCount) wire.lastDelivery = "canceled";
  }
  // A stored stop reason is relevant again only once the verdict arrives.
  if (entry._unconfirmedFire) {
    wire.deliveryUnknown = true;
    wire.retireReason = "delivery_failed";
  }
  // A failed cancel is paused here, but the last durable version is still armed.
  // Keep the cancel action available until a retry commits the new state.
  if (entry._cancelPending) {
    wire.state = entry._cancelPending === "held" ? "held" : "armed";
    delete wire.retireReason;
    wire.pendingAction = entry._cancelPending === "held" ? "dismiss" : "cancel";
    wire.lastError = wire.pendingAction === "dismiss" ? DISMISS_ERROR : CANCEL_ERROR;
  }
  return wire;
}

/**
 * Validate schedule creation input (shared by viewer command handler and tests): returns { fields } or { code, error }.
 * Uses existing error codes: bad_args (shape/time/interval), payload_too_large (body over limit).
 * Rejects non-empty images in phase 1 (section 3.6).
 * @param {unknown} raw @param {number} now
 * @returns {{fields: Fields} | InvalidInput}
 */
function validateScheduleInput(raw, now) {
  /** @param {string} error @returns {InvalidInput} */
  const bad = error => ({ code: "bad_args", error });
  if (!isRecord(raw)) return bad("Invalid schedule parameters");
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
  const { segment, kind, replaces } = raw;
  if (!validSegment(segment)) return bad("Scheduled message requires a lane (steer / follow_up)");
  if (raw.creationKey !== undefined && !cleanCid(raw.creationKey)) return bad("Invalid schedule parameters");
  if (replaces !== undefined && (typeof replaces !== "string" || !ID_RE.test(replaces) || !raw.creationKey)) {
    return bad("Invalid schedule to replace");
  }
  /** @type {Timing & {nextAt: number}} */
  let timing;
  if (kind === "once") {
    const at = raw.at;
    if (!validTimestamp(at)) return bad("One-time schedule requires a target time");
    if (at < now - SCHEDULE_AT_TOLERANCE_MS) return bad("Target time is in the past");
    timing = { kind, at, nextAt: at };
  } else if (kind === "every") {
    const intervalMs = raw.intervalMs;
    if (!wholeNumber(intervalMs) || intervalMs < SCHEDULE_MIN_INTERVAL_MS || !validTimestamp(now + intervalMs)) {
      return bad("Heartbeat interval must be at least 60 seconds");
    }
    timing = { kind, intervalMs, nextAt: now + intervalMs };
  } else return bad("Invalid schedule mode (once / every)");
  const expireAt = raw.expireAt ?? Math.min(now + SCHEDULE_DEFAULT_EXPIRE_MS, CALENDAR_END);
  if (!validTimestamp(expireAt) || expireAt <= now) return bad("Expiration time must be in the future");
  /** @type {Fields} */
  const fields = { roomId, text, segment, ...timing, expireAt };
  if (replaces !== undefined) fields.replaces = replaces;
  if (raw.maxFires != null) {
    const maxFires = raw.maxFires;
    if (!wholeNumber(maxFires) || maxFires < 1 || maxFires > 10000) return bad("Invalid maximum run count");
    fields.maxFires = maxFires;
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
  SCHEDULE_TEXT_MAX_BYTES, SCHEDULE_TEXT_PREVIEW_CHARS, SAVE_ERROR, CANCEL_ERROR, DISMISS_ERROR, UNCONFIRMED,
  validateScheduleInput, cleanEntry, wireOf, scheduleCid, parseScheduleCid,
  sameRequest, followingRun, matchesTarget, awaitingReceipt, markFailed,
  newScheduleId, pastRetention, decodeTable, persistOf,
};
