"use strict";
// Aggregate usage belongs to a registered computer. The computer reads
// its own files. The relay accepts only counts and documented model labels.
const fs = require("node:fs");
const path = require("node:path");
const { hash, randomBytes } = require("node:crypto");
const { limits } = require("./protocol.json");
const { usageSnapshot, usageRefresh } = require("./api/contract.mjs");
const { ReadFailure } = require("./api/replies");
const { writeMetadata } = require("./metadata");
const { log } = require("./util");

const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const USAGE_REQUEST_TIMEOUT_MS = limits.usageRequestTimeoutMs;
const USAGE_SNAPSHOT_MAX_BYTES = limits.usageSnapshotMaxBytes;
const DAY_MS = 86400000;
const MAX_MEMORY = 16;
/**
 * @import { UsageSnapshot, UsageData, QueryMap } from "./api/contract.mjs"
 * @import { ReplyBatch } from "./api/replies"
 * @import { Reader } from "./api/queries"
 * @typedef {{ok: true, snapshot: UsageSnapshot} | {ok: false, errors: string[]}} Validation
 * @typedef {Extract<UsageData, {available: false}>["reason"]} Unavailable
 * @typedef {{snapshotId: string, receivedAt: number, freshUntil: number, snapshot: UsageSnapshot, owner?: string | null, accessRevision: string}} Entry
 * @typedef {{readers: Map<Reader, string | undefined>, owner: string, accessRevision: string,
 *   cancel: () => void, fail: (code: string) => void, reply: (snapshot: UsageSnapshot) => void}} Scan
 */

/** @param {string} account @param {string} device */
const keyOf = (account, device) => hash("sha256", JSON.stringify([account, device]));
/** @param {string} error @returns {Validation} */
const reject = error => ({ ok: false, errors: [error] });
/** @param {number} ms */
const dayKey = ms => new Date(ms).toISOString().slice(0, 10);
/** @param {UsageSnapshot} snapshot */
const localTime = snapshot => snapshot.generatedAt + snapshot.timezone.offsetMinutes * 60000;

/** @param {unknown} raw @param {string} [deviceId] @returns {Validation} */
function validateUsageSnapshot(raw, deviceId) {
  // Structural validation is closed and depth-bounded. Unknown keys
  // cannot reach the cache or be reflected in an error or log.
  if (!usageSnapshot.is(raw)) {
    const zone = raw && typeof raw === "object" && "timezone" in raw ? raw.timezone : undefined;
    const offset = zone && typeof zone === "object" && "offsetMinutes" in zone ? zone.offsetMinutes : undefined;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < -840 || offset > 840) return reject("invalid timezone");
    return reject("invalid usage snapshot");
  }
  return validateTotals(raw, deviceId);
}

// Invoked only after the standalone or host envelope codec has checked
// the report shape. Avoid another walk of the same daily counters.
/** @param {UsageSnapshot} raw @param {string} [deviceId] @returns {Validation} */
function validateTotals(raw, deviceId) {
  if (deviceId !== undefined && raw.deviceId !== deviceId) return reject("invalid deviceId");
  if (Buffer.byteLength(JSON.stringify(raw)) > USAGE_SNAPSHOT_MAX_BYTES) return reject("snapshot exceeds limit");
  const { range, coverage, days, summary } = raw;
  if (range.days !== days.length || range.firstDay !== (days[0]?.date ?? null) ||
      range.lastDay !== (days.at(-1)?.date ?? null)) return reject("range does not match days");
  if (coverage.parsedFiles + coverage.cacheHitFiles + coverage.skippedFiles !== coverage.files) return reject("invalid coverage");
  const receivedDay = localTime(raw);
  if (receivedDay > 253402300799999) return reject("invalid generatedAt");
  const today = dayKey(receivedDay);
  const start = dayKey(receivedDay - 29 * DAY_MS);
  const totals = { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 };
  const peaks = { tokens: 0, messages: 0 };
  /** @type {Map<string, UsageSnapshot["days"][number]>} */
  const byDate = new Map();
  /** @type {Set<string>} */
  const active = new Set();
  let prior = -Infinity, lastActive = -Infinity, longest = 0, run = 0;
  for (const day of days) {
    const at = Date.parse(day.date + "T00:00:00Z");
    if (!Number.isFinite(at) || at <= prior || dayKey(at) !== day.date) return reject("invalid days");
    prior = at;
    byDate.set(day.date, day);
    const hasActivity = day.messages.user || day.messages.assistant || day.sessions;
    if (hasActivity) {
      active.add(day.date);
      run = at === lastActive + DAY_MS ? run + 1 : 1;
      longest = Math.max(longest, run);
      lastActive = at;
    }
    peaks.tokens = Math.max(peaks.tokens, day.tokens.total);
    peaks.messages = Math.max(peaks.messages, day.messages.user);
    if (day.date < start || day.date > today) continue;
    totals.tokens += day.tokens.total;
    totals.messagesUser += day.messages.user;
    totals.messagesAssistant += day.messages.assistant;
    totals.sessions += day.sessions;
    if (hasActivity) totals.activeDays++;
  }
  for (const field of /** @type {const} */ (["tokens", "messagesUser", "messagesAssistant", "sessions", "activeDays"])) {
    if (summary.totals[field] !== totals[field]) return reject("summary.totals." + field + " inconsistent with days");
  }
  let current = 0;
  let cursor = active.has(today) ? receivedDay : receivedDay - DAY_MS;
  while (active.has(dayKey(cursor))) {
    current++;
    cursor -= DAY_MS;
  }
  if (summary.streaks.current !== current || summary.streaks.longest !== longest) return reject("invalid summary.streaks");
  for (const key of /** @type {const} */ (["tokens", "messages"])) {
    const peak = summary.peaks[key];
    if (!days.length && !peak) continue;
    if (!peak) return reject("peak date not in days");
    const day = byDate.get(peak.date);
    if (!day) return reject("peak date not in days");
    const actual = key === "tokens" ? day.tokens.total : day.messages.user;
    if (actual !== peak.value || peak.value !== peaks[key]) return reject("peak inconsistent with days");
  }
  if (summary.models.reduce((sum, model) => sum + model.tokens, 0) > totals.tokens) return reject("invalid summary.models");
  return { ok: true, snapshot: raw };
}

// An identity belongs to the exact report and grant held in memory.
// Never restore an old client validator from disk or a timestamp.
const reportId = () => randomBytes(16).toString("hex");

/**
 * @param {string} deviceId @param {Entry | null} cached @param {Unavailable | null} reason
 * @param {string} [ifSnapshotId] @returns {UsageData}
 */
function response(deviceId, cached, reason, ifSnapshotId) {
  if (!cached) return { deviceId, available: false, reason: reason ?? "no_data" };
  const { receivedAt, snapshotId, freshUntil } = cached;
  // A reader can join yesterday's in-flight scan just after midnight.
  const stale = !!reason || receivedAt >= freshUntil;
  const data = /** @type {const} */ ({ deviceId, available: true, receivedAt, snapshotId, stale });
  if (snapshotId === ifSnapshotId) return { ...data, unchanged: true };
  return { ...data, snapshot: cached.snapshot };
}

/** @param {UsageSnapshot} snapshot */
function completeCoverage({ coverage }) {
  return !coverage.skippedFiles && !coverage.errors && !coverage.truncated;
}

class UsageBroker {
  /**
   * @param {{index: import("./index").AccountIndex, devices: import("./api/host").Devices,
   *   host: import("./api/host").HostRequests}} services
   */
  constructor({ index, devices, host }) {
    this.index = index;
    this.devices = devices;
    this.host = host;
    this.cacheDir = path.join(index.dir, "usage");
    /** @type {Map<string, Scan>} */
    this.pending = new Map();
    /** @type {Map<string, Entry>} */
    this.cache = new Map();
  }

  /** @param {string} accountId @param {string} deviceId */
  cacheFile(accountId, deviceId) {
    return path.join(this.cacheDir, keyOf(accountId, deviceId) + ".json");
  }

  /** @param {string} key @param {Entry} value */
  remember(key, value) {
    this.cache.delete(key);
    this.cache.set(key, value);
    if (this.cache.size > MAX_MEMORY) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    return value;
  }

  /** @param {string} accountId @param {string} deviceId */
  withdraw(accountId, deviceId) {
    const key = keyOf(accountId, deviceId);
    this.cache.delete(key);
    const job = this.pending.get(key);
    if (!job) return;
    job.cancel();
    job.fail("access_changed");
  }

  /** @param {string} accountId @param {string} deviceId @param {string} accessRevision */
  readCache(accountId, deviceId, accessRevision) {
    const key = keyOf(accountId, deviceId);
    const hit = this.cache.get(key);
    if (hit?.accessRevision === accessRevision && accessRevision) return this.remember(key, hit);
    if (hit) this.cache.delete(key);
    const file = this.cacheFile(accountId, deviceId);
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > USAGE_SNAPSHOT_MAX_BYTES + 4096) return null;
      const row = JSON.parse(fs.readFileSync(file, "utf8"));
      if (row.v !== 3 || !accessRevision || row.accessRevision !== accessRevision || row.accountId !== accountId || row.deviceId !== deviceId ||
          !Number.isSafeInteger(row.receivedAt) || row.receivedAt <= 0) return null;
      const checked = validateUsageSnapshot(row.snapshot, deviceId);
      if (!checked.ok || !completeCoverage(checked.snapshot)) return null;
      return this.remember(key, {
        snapshotId: reportId(), receivedAt: row.receivedAt, freshUntil: 0, snapshot: checked.snapshot, accessRevision,
      });
    } catch { return null; }
  }

  /**
   * @param {string} accountId @param {string} deviceId @param {UsageSnapshot} snapshot
   * @param {string} owner @param {string} accessRevision @param {number} [requestedAt]
   */
  writeCache(accountId, deviceId, snapshot, owner, accessRevision, requestedAt) {
    const receivedAt = Date.now();
    // Totals and streaks change at the computer's midnight even without a
    // file edit. Anchor its remaining day to the start of this request so
    // a slow scan or different system clocks cannot extend that window.
    const local = localTime(snapshot);
    const remaining = (Math.floor(local / DAY_MS) + 1) * DAY_MS - local;
    const start = Math.min(requestedAt ?? receivedAt, receivedAt);
    const freshUntil = Math.min(receivedAt + USAGE_CACHE_TTL_MS, start + remaining);
    const entry = { snapshotId: reportId(), receivedAt, freshUntil, snapshot, owner, accessRevision };
    // A short scan is useful now, but cannot replace the last verified
    // offline report or satisfy a later request as fresh.
    if (!completeCoverage(snapshot)) {
      const cached = this.cache.get(keyOf(accountId, deviceId));
      if (cached) cached.owner = null;
      return entry;
    }
    this.remember(keyOf(accountId, deviceId), entry);
    try {
      writeMetadata(this.cacheFile(accountId, deviceId), { v: 3, accountId, deviceId, accessRevision, receivedAt, snapshot });
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      log("usage cache write failed", typeof code === "string" ? code : "io");
    }
    return entry;
  }

  /**
   * @param {string} key @param {string} accountId @param {string} deviceId @param {string} owner
   * @param {string} accessRevision @param {Entry | null} cached
   */
  _scan(key, accountId, deviceId, owner, accessRevision, cached) {
    const requestedAt = Date.now();
    /** @type {Scan["readers"]} */
    const readers = new Map();
    const finish = () => this.pending.get(key) === job && this.pending.delete(key);
    /** @param {Entry | null} entry @param {Unavailable | null} reason */
    const complete = (entry, reason) => {
      if (!finish()) return;
      // Only the full report can be shared. Resolve each reader's
      // condition independently, including on an offline fallback.
      /** @type {ReplyBatch | undefined} */
      const batch = entry && readers.size > 1 ? { op: "usage.get", value: response(deviceId, entry, reason) } : undefined;
      for (const [peer, match] of readers) {
        if (batch && match !== entry?.snapshotId) peer.reply(batch.value, batch);
        else peer.reply(response(deviceId, entry, reason, match));
      }
    };
    /** @type {Scan} */
    const job = {
      readers, owner, accessRevision, cancel() {},
      fail: code => {
        if (code === "device_offline" || code === "timeout" || code === "unsupported") return complete(cached, code);
        if (!finish()) return;
        for (const peer of readers.keys()) peer.fail(code);
      },
      reply: snapshot => {
        if (this.pending.get(key) !== job) return;
        complete(this.writeCache(accountId, deviceId, snapshot, owner, accessRevision, requestedAt), null);
      },
    };
    return job;
  }

  /** @param {string} accountId @param {QueryMap["usage.get"]["params"]} params @param {Reader} reader */
  read(accountId, { deviceId, force, accessRevision, ifSnapshotId }, reader) {
    const condition = force ? undefined : ifSnapshotId;
    const current = this.devices.get(deviceId);
    if (current && current.accountId !== accountId) return reader.reply(response(deviceId, null, "no_data"));
    const known = this.index.getDeviceRow(accountId, deviceId);
    if (!known) return reader.reply(response(deviceId, null, "no_data"));
    const cached = this.readCache(accountId, deviceId, accessRevision);
    let device;
    try { device = this.host.select(accountId, deviceId); }
    catch { return reader.reply(response(deviceId, cached, "device_offline", condition)); }
    const key = keyOf(accountId, deviceId);
    const owner = device.conn._state.connId;
    let job = this.pending.get(key);
    if (job && (job.accessRevision !== accessRevision || job.owner !== owner)) {
      // Connection replacement and grant changes normally cancel the old
      // scan first. A late observer must never join a different selection.
      job.cancel();
      job.fail(job.accessRevision === accessRevision ? "device_offline" : "access_changed");
      job = undefined;
    }
    const now = Date.now();
    if (cached && !force && cached.owner === owner && now >= cached.receivedAt && now < cached.freshUntil) {
      return reader.reply(response(deviceId, cached, null, condition));
    }
    const starting = !job;
    const scan = job ?? this._scan(key, accountId, deviceId, owner, accessRevision, cached);
    if (scan.readers.size >= 128) throw new ReadFailure("busy", 500);
    scan.readers.set(reader, condition);
    reader.cancel = () => {
      scan.readers.delete(reader);
      if (!scan.readers.size && this.pending.get(key) === scan) {
        this.pending.delete(key);
        scan.cancel();
      }
    };
    if (!starting) return;
    this.pending.set(key, scan);
    try {
      this.host.request({
        device, type: "usage_refresh", result: "usage_snapshot", cancel: "usage_cancel",
        params: {}, timeout: USAGE_REQUEST_TIMEOUT_MS, check: usageRefresh.is,
      }, scan, data => {
        const checked = validateUsageSnapshot(data, deviceId);
        return checked.ok ? checked.snapshot : null;
      });
    } catch (error) {
      reader.cancel();
      throw error;
    }
  }

  dispose() {
    for (const job of this.pending.values()) job.cancel();
    this.pending.clear();
    this.cache.clear();
  }
}

module.exports = { UsageBroker, validateUsageSnapshot, USAGE_CACHE_TTL_MS, USAGE_REQUEST_TIMEOUT_MS, USAGE_SNAPSHOT_MAX_BYTES };
