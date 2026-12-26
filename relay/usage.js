"use strict";
/**
 * P10 usage activity (relay side): validation / per-(account, device) caching / viewer dispatch (usage.activity.v1).
 *
 * Flow: viewer usage_get -> relay checks cache (returns immediately if fresh) -> otherwise sends usage_refresh to device extension
 *       -> extension incrementally scans and returns usage_snapshot -> relay validates, caches to disk, and replies to waiting viewers.
 *
 * Compatibility: devices without usage.activity.v1 receive an unsupported empty state (non-blocking, no retry).
 * Privacy: caches aggregated snapshots only; validation rejects payloads containing sensitive keys such as cost/content/title/cwd.
 * Cache files live under data/accounts/usage/, named by account+device hash, and persist across restarts (returns stale when offline).
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const PROTOCOL = require("./protocol.json");
const { log } = require("./util");
const { hasCap, send } = require("./wire");

const USAGE_CAP = "usage.activity.v1";
const USAGE_VERSION = "usage.activity.v1";
const USAGE_DAYS_MAX = Number(PROTOCOL.limits.usageDaysMax) || 400;
const USAGE_MODELS_MAX = Number(PROTOCOL.limits.usageModelsMax) || 8;
const USAGE_SNAPSHOT_MAX_BYTES = Number(PROTOCOL.limits.usageSnapshotMaxBytes) || 262144;
const USAGE_REQUEST_TIMEOUT_MS = Number(PROTOCOL.limits.usageRequestTimeoutMs) || 8000;
const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const USAGE_CACHE_VERSION = 1;
const FORBIDDEN_KEYS = new Set(["cost", "content", "cwd", "title", "text", "path", "body", "prompt"]);

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const isNonNegInt = (value) => typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
// Timezone offset follows the extension's -getTimezoneOffset() convention: east positive, west negative, valid range UTC-14..UTC+14.
const TZ_OFFSET_MIN = -840;
const TZ_OFFSET_MAX = 840;
const isTimezoneOffset = (value) => typeof value === "number" && Number.isInteger(value) && value >= TZ_OFFSET_MIN && value <= TZ_OFFSET_MAX;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (value) => typeof value === "string" && DATE_RE.test(value) && !Number.isNaN(Date.parse(value + "T00:00:00Z"));
const keyHash = (value) => crypto.createHash("sha1").update(String(value)).digest("hex").slice(0, 24);

/** Deep scan for sensitive keys (snapshots allow aggregate counts only; reject if found). Returns hit path or null. */
function sensitivePath(value, at = "$") {
  if (Array.isArray(value)) {
    for (let itemIndex = 0; itemIndex < value.length; itemIndex++) {
      const hit = sensitivePath(value[itemIndex], at + "[" + itemIndex + "]");
      if (hit) return hit;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return at + "." + key;
    const hit = sensitivePath(nested, at + "." + key);
    if (hit) return hit;
  }
  return null;
}

/** Validate a usage.activity.v1 snapshot (the relay does not trust extensions; drop and log on failure). */
function validateUsageSnapshot(raw, deviceId) {
  const errors = [];
  if (!isRecord(raw)) return { ok: false, errors: ["snapshot must be an object"] };
  const sensitive = sensitivePath(raw);
  if (sensitive) return { ok: false, errors: ["contains sensitive field: " + sensitive] };
  if (raw.v !== USAGE_VERSION) errors.push("invalid v");
  // Legacy extensions can omit this field. A named snapshot belongs to
  // one computer, including when it was loaded from a previous installation.
  if (raw.deviceId != null && (typeof raw.deviceId !== "string" ||
      (deviceId && raw.deviceId.trim() && raw.deviceId.trim() !== deviceId))) errors.push("invalid deviceId");
  if (!isNonNegInt(raw.generatedAt) || raw.generatedAt <= 0) errors.push("invalid generatedAt");
  if (!isRecord(raw.timezone) || typeof raw.timezone.id !== "string" || !isTimezoneOffset(raw.timezone.offsetMinutes)) errors.push("invalid timezone");
  if (!isRecord(raw.range)) errors.push("invalid range");
  // Aggregate daily totals to reconcile against summary (L-23): validating only that summary is an object
  // lets mismatched totals and charts slip through. Verify every bound derivable from days.
  const dayStats = { tokens: 0, user: 0, assistant: 0, sessions: 0, activeDays: 0, maxTokens: 0, maxMessages: 0, dates: new Set() };
  let daysOk = true;
  if (!Array.isArray(raw.days)) {
    errors.push("invalid days");
    daysOk = false;
  } else {
    if (raw.days.length > USAGE_DAYS_MAX) errors.push("days exceeds limit");
    let previousDate = "";
    for (let dayIndex = 0; dayIndex < raw.days.length; dayIndex++) {
      const day = raw.days[dayIndex];
      if (!isRecord(day) || !isDate(day.date) || !isRecord(day.tokens) || !isRecord(day.messages) || !isNonNegInt(day.sessions)) { errors.push("invalid days[" + dayIndex + "]"); daysOk = false; break; }
      if (day.date <= previousDate) { errors.push("days must be strictly ascending"); daysOk = false; break; }
      previousDate = day.date;
      let dayOk = true;
      for (const tokenKey of ["total", "input", "output", "cacheRead", "cacheWrite"]) if (!isNonNegInt(day.tokens[tokenKey])) { errors.push("invalid tokens." + tokenKey); dayOk = false; break; }
      for (const messageKey of ["user", "assistant"]) if (!isNonNegInt(day.messages[messageKey])) { errors.push("invalid messages." + messageKey); dayOk = false; break; }
      if (!dayOk) { daysOk = false; break; }
      dayStats.dates.add(day.date);
      dayStats.tokens += day.tokens.total;
      dayStats.user += day.messages.user;
      dayStats.assistant += day.messages.assistant;
      dayStats.sessions += day.sessions;
      if (day.sessions > 0 || day.messages.user > 0 || day.messages.assistant > 0 || day.tokens.total > 0) dayStats.activeDays++;
      if (day.tokens.total > dayStats.maxTokens) dayStats.maxTokens = day.tokens.total;
      const messagesOfDay = day.messages.user + day.messages.assistant;
      if (messagesOfDay > dayStats.maxMessages) dayStats.maxMessages = messagesOfDay;
    }
    if (isRecord(raw.range) && isNonNegInt(raw.range.days) && raw.range.days !== raw.days.length) errors.push("range.days mismatch");
  }
  const summary = raw.summary;
  if (!isRecord(summary)) errors.push("invalid summary");
  else {
    const totals = summary.totals;
    let totalsOk = isRecord(totals);
    if (!totalsOk) errors.push("invalid summary.totals");
    else {
      for (const totalKey of ["tokens", "messagesUser", "messagesAssistant", "sessions", "activeDays"]) {
        if (isNonNegInt(totals[totalKey])) continue;
        errors.push("invalid summary.totals." + totalKey);
        totalsOk = false;
        break;
      }
    }
    if (!isRecord(summary.streaks) || !isNonNegInt(summary.streaks.current) || !isNonNegInt(summary.streaks.longest)) errors.push("invalid summary.streaks");
    else if (summary.streaks.current > summary.streaks.longest) errors.push("summary.streaks mismatch");
    const peaks = summary.peaks;
    if (!isRecord(peaks)) errors.push("invalid summary.peaks");
    else if (!Object.prototype.hasOwnProperty.call(peaks, "tokens") || !Object.prototype.hasOwnProperty.call(peaks, "messages")) errors.push("summary.peaks missing fields");
    if (!Array.isArray(summary.models) || summary.models.length > USAGE_MODELS_MAX) errors.push("summary.models invalid or exceeds limit");
    else {
      for (let modelIndex = 0; modelIndex < summary.models.length; modelIndex++) {
        const model = summary.models[modelIndex];
        if (!isRecord(model) || typeof model.provider !== "string" || typeof model.model !== "string" || !isNonNegInt(model.tokens)) {
          errors.push("invalid summary.models[" + modelIndex + "]");
          break;
        }
      }
    }
    if (summary.modelsWindowDays !== 30) errors.push("modelsWindowDays must be 30");
    // Summary vs details: totals cover the last 30 days so must be <= full days sums; peaks must exist in days and not exceed daily maxima.
    if (daysOk && totalsOk) {
      if (totals.tokens > dayStats.tokens) errors.push("summary.totals.tokens exceeds days sum");
      if (totals.messagesUser > dayStats.user) errors.push("summary.totals.messagesUser exceeds days sum");
      if (totals.messagesAssistant > dayStats.assistant) errors.push("summary.totals.messagesAssistant exceeds days sum");
      if (totals.sessions > dayStats.sessions) errors.push("summary.totals.sessions exceeds days sum");
      if (totals.activeDays > dayStats.activeDays || totals.activeDays > raw.days.length) errors.push("summary.totals.activeDays inconsistent with days");
    }
    if (daysOk && isRecord(peaks)) {
      for (const peakName of ["tokens", "messages"]) {
        const peak = peaks[peakName];
        if (peak == null) continue;
        if (!isRecord(peak) || !isDate(peak.date) || !isNonNegInt(peak.value)) { errors.push("invalid summary.peaks." + peakName); continue; }
        if (!dayStats.dates.has(peak.date)) errors.push("summary.peaks." + peakName + " date not in days");
        if (peak.value > (peakName === "tokens" ? dayStats.maxTokens : dayStats.maxMessages)) errors.push("summary.peaks." + peakName + " inconsistent with days");
      }
    }
  }
  if (!isRecord(raw.coverage)) errors.push("invalid coverage");
  if (!isRecord(raw.cache)) errors.push("invalid cache");
  if (errors.length) return { ok: false, errors };
  const bytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
  if (bytes > USAGE_SNAPSHOT_MAX_BYTES) return { ok: false, errors: ["snapshot " + bytes + "B exceeds limit " + USAGE_SNAPSHOT_MAX_BYTES] };
  return { ok: true, snapshot: raw };
}

/** Empty-state frame (no data / offline / legacy client / timeout; UI renders an empty state and reason instead of an error). */
function usageUnavailable(reason, requestId, deviceId = "") {
  const frame = { type: "usage_snapshot", deviceId, available: false, reason };
  if (requestId) frame.requestId = requestId;
  return frame;
}

class UsageBroker {
  constructor({ config, index, devices, rooms }) {
    this.config = config;
    this.index = index;
    this.devices = devices;
    this.rooms = rooms;
    /** deviceId -> { relayRequestId, accountId, viewers: [{ws, requestId}], timer } (coalesces concurrent requests per device) */
    this.pending = new Map();
    this.seq = 0;
    this.cacheDir = path.join(index.dir, "usage");
  }

  cacheFile(accountId, deviceId) {
    return path.join(this.cacheDir, keyHash(accountId) + "-" + keyHash(deviceId) + ".json");
  }

  readCache(accountId, deviceId) {
    try {
      const raw = JSON.parse(fs.readFileSync(this.cacheFile(accountId, deviceId), "utf8"));
      if (!raw || raw.v !== USAGE_CACHE_VERSION) return null;
      if (raw.accountId !== accountId || raw.deviceId !== deviceId) return null;
      if (!isNonNegInt(raw.receivedAt)) return null;
      const checked = validateUsageSnapshot(raw.snapshot, deviceId);
      if (!checked.ok) return null;
      return { accountId, deviceId, receivedAt: raw.receivedAt, snapshot: checked.snapshot };
    } catch {
      return null;
    }
  }

  writeCache(accountId, deviceId, snapshot) {
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true });
      const file = this.cacheFile(accountId, deviceId);
      const temporaryFile = file + "." + process.pid + ".tmp";
      fs.writeFileSync(temporaryFile, JSON.stringify({ v: USAGE_CACHE_VERSION, accountId, deviceId, receivedAt: Date.now(), snapshot }), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temporaryFile, file);
    } catch (writeError) {
      log("usage cache write failed (ignored):", writeError && writeError.message);
    }
  }

  /** extension -> relay: validate / cache / reply to waiting viewers (mismatched requestId is treated as stale and dropped). */
  onSnapshot(deviceId, accountId, msg, source) {
    const owner = this.devices.get(deviceId)?.accountId;
    if (owner && owner !== accountId) return;
    const pending = this.pending.get(deviceId);
    const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
    if (pending && (requestId !== pending.relayRequestId || accountId !== pending.accountId || (source && source !== pending.conn))) {
      log("usage_snapshot missing or mismatched requestId; ignored:", deviceId);
      return;
    }
    // A reply to a completed or timed-out scan is never an unsolicited push.
    if (!pending && requestId) return;
    const checked = validateUsageSnapshot(msg?.snapshot, deviceId);
    if (!checked.ok) {
      log("usage_snapshot dropped:", (checked.errors || []).join("; "), deviceId);
      return;
    }
    if (!pending) {
      const cached = this.readCache(accountId, deviceId);
      if (cached && cached.snapshot.generatedAt >= checked.snapshot.generatedAt) return;
    }
    this.writeCache(accountId, deviceId, checked.snapshot);
    if (!pending) return;
    this.pending.delete(deviceId);
    clearTimeout(pending.timer);
    const frame = { type: "usage_snapshot", deviceId, available: true, snapshot: checked.snapshot, receivedAt: Date.now(), stale: false };
    for (const viewer of pending.viewers) {
      try { send(viewer.ws, { ...frame, requestId: viewer.requestId }, this.config); } catch {}
    }
  }

  /**
   * P10 link fix: `dev.conn` is the **attach window** connection (which declares only session.files/fs.browse),
   * whereas the extension's usage capability lives on its own **room connection** (room.local). usage_refresh must be
   * sent to a connection declaring usage.activity.v1, otherwise attach ignores it and times out after 8s.
   */
  usageConnOf(deviceId, exclude = null) {
    const usable = (conn) => conn && conn !== exclude && conn.readyState === 1 && hasCap(conn, USAGE_CAP);
    const deviceRecord = this.devices.get(deviceId);
    if (usable(deviceRecord?.conn)) return deviceRecord.conn;
    for (const room of this.rooms.map.values()) {
      if (room.deviceId !== deviceId || (room.accountId && deviceRecord && room.accountId !== deviceRecord.accountId)) continue;
      if (usable(room.local)) return room.local;
    }
    return null;
  }

  _sendRefresh(deviceId, entry, conn) {
    entry.conn = conn;
    entry.relayRequestId = "u-" + (++this.seq) + "-" + Date.now().toString(36);
    return send(conn, { type: "usage_refresh", deviceId, requestId: entry.relayRequestId }, this.config);
  }

  _stop(deviceId, entry) {
    if (this.pending.get(deviceId) !== entry) return;
    this.pending.delete(deviceId);
    clearTimeout(entry.timer);
    if (hasCap(entry.conn, "usage.cancel") && entry.relayRequestId) {
      send(entry.conn, { type: "usage_cancel", deviceId, requestId: entry.relayRequestId }, this.config);
    }
  }

  cancel(ws, msg, accountId) {
    const { deviceId, requestId } = msg;
    if (typeof requestId !== "string" || !requestId || requestId.length > 64) return;
    const entry = this.pending.get(deviceId);
    if (!entry || entry.accountId !== accountId) return;
    entry.viewers = entry.viewers.filter(reader => reader.ws !== ws || reader.requestId !== requestId);
    if (!entry.viewers.length) this._stop(deviceId, entry);
  }

  _finishUnavailable(deviceId, entry, reason) {
    if (this.pending.get(deviceId) !== entry) return;
    this._stop(deviceId, entry);
    const last = this.readCache(entry.accountId, deviceId);
    for (const { ws, requestId } of entry.viewers) {
      const reply = last
        ? { type: "usage_snapshot", deviceId, available: true, requestId, snapshot: last.snapshot, receivedAt: last.receivedAt, stale: true }
        : usageUnavailable(reason, requestId, deviceId);
      send(ws, reply, this.config);
    }
  }

  hostDisconnected(socket) {
    for (const [deviceId, entry] of this.pending) {
      if (entry.conn !== socket) continue;
      // A second extension on the same device can finish the read. Preserve
      // the original deadline and viewer IDs but give the new scan a fresh ID.
      const owner = this.devices.get(deviceId)?.accountId;
      const alternate = owner && owner !== entry.accountId ? null : this.usageConnOf(deviceId, socket);
      if (alternate && entry.viewers.length && this._sendRefresh(deviceId, entry, alternate)) continue;
      this._finishUnavailable(deviceId, entry, "device_offline");
    }
  }

  viewerDisconnected(socket) {
    for (const [deviceId, entry] of this.pending) {
      entry.viewers = entry.viewers.filter(viewer => viewer.ws !== socket);
      if (!entry.viewers.length) this._stop(deviceId, entry);
    }
  }

  /** viewer -> relay: return fresh cache immediately; otherwise ask device to refresh incrementally (stale/empty on timeout). */
  handleGet(ws, msg, accountId) {
    const deviceId = typeof msg.deviceId === "string" ? msg.deviceId.trim() : "";
    const requestId = typeof msg.requestId === "string" ? msg.requestId.slice(0, 64) : "";
    const force = msg.force === true;
    if (!deviceId) { send(ws, usageUnavailable("no_data", requestId, deviceId), this.config); return; }
    const deviceRecord = this.devices.get(deviceId);
    if (deviceRecord && deviceRecord.accountId !== accountId) {
      send(ws, usageUnavailable("no_data", requestId, deviceId), this.config);
      return;
    }
    const cached = this.readCache(accountId, deviceId);
    const age = cached ? Date.now() - cached.receivedAt : Infinity;
    const fresh = cached && !force && age >= 0 && age <= USAGE_CACHE_TTL_MS;
    if (fresh) {
      // Even when cached data is fresh, mark stale if the device is offline or missing from the roster (e.g. after restart).
      // L-21: check the connection that can actually refresh usage (usage.activity.v1 on the extension's room socket),
      // not dev.conn (the attach window, which lacks usage capability).
      const usageConn = this.usageConnOf(deviceId);
      const stale = !deviceRecord || !deviceRecord.online || !usageConn || usageConn.readyState !== 1;
      send(ws, { type: "usage_snapshot", deviceId, available: true, requestId, snapshot: cached.snapshot, receivedAt: cached.receivedAt, stale }, this.config);
      return;
    }
    // Device missing from roster (after restart or removed): return stale cache if present, else empty state
    if (!deviceRecord) {
      if (cached && cached.accountId === accountId) send(ws, { type: "usage_snapshot", deviceId, available: true, requestId, snapshot: cached.snapshot, receivedAt: cached.receivedAt, stale: true }, this.config);
      else send(ws, usageUnavailable("no_data", requestId, deviceId), this.config);
      return;
    }
    // Capability lives on the extension's room connection (not attach's dev.conn)
    const usageConn = this.usageConnOf(deviceId);
    if (!usageConn || usageConn.readyState !== 1) {
      if (cached) send(ws, { type: "usage_snapshot", deviceId, available: true, requestId, snapshot: cached.snapshot, receivedAt: cached.receivedAt, stale: true }, this.config);
      else send(ws, usageUnavailable(deviceRecord.online ? "unsupported" : "device_offline", requestId, deviceId), this.config);
      return;
    }
    const existing = this.pending.get(deviceId);
    if (existing && existing.accountId === accountId) {
      // Coalesce: send only one usage_refresh; all waiting viewers receive the same snapshot
      if (!requestId || !existing.viewers.some(reader => reader.ws === ws && reader.requestId === requestId)) {
        existing.viewers.push({ ws, requestId });
      }
      return;
    }
    // Re-registration under a new owner retires the old scan. It cannot
    // settle the new request, even when the device id stayed the same.
    if (existing) this._finishUnavailable(deviceId, existing, "device_offline");
    const entry = { accountId, viewers: [{ ws, requestId }], timer: null };
    entry.timer = setTimeout(() => this._finishUnavailable(deviceId, entry, "timeout"), USAGE_REQUEST_TIMEOUT_MS);
    if (entry.timer.unref) entry.timer.unref();
    this.pending.set(deviceId, entry);
    if (!this._sendRefresh(deviceId, entry, usageConn)) this._finishUnavailable(deviceId, entry, "timeout");
  }

  dispose() {
    for (const [deviceId, entry] of this.pending) this._stop(deviceId, entry);
  }
}

module.exports = {
  UsageBroker,
  validateUsageSnapshot,
  usageUnavailable,
  USAGE_CAP,
  USAGE_VERSION,
  USAGE_DAYS_MAX,
  USAGE_MODELS_MAX,
  USAGE_SNAPSHOT_MAX_BYTES,
  USAGE_REQUEST_TIMEOUT_MS,
  USAGE_CACHE_TTL_MS,
  USAGE_CACHE_VERSION,
  TZ_OFFSET_MIN,
  TZ_OFFSET_MAX,
  isTimezoneOffset,
};
