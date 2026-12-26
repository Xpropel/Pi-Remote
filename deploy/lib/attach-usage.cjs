"use strict";

// One usage source for the entire computer, independent of open Pi rooms.
// Only per-day counters and model labels leave the file reader. Cache keys
// include the active directory policy and the nanosecond file identity.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { DATA_LIMITS, requestId, usageSnapshot } = require("./contract.generated.mjs");
const { PROTOCOL } = require("./attach-env.cjs");
const history = require("./session-folders.cjs");
const { version, stamp, scanRows } = require("./attach-rows.cjs");

const USAGE_ACTIVITY_VERSION = "usage.activity.v1";
const USAGE_DAYS_MAX = DATA_LIMITS.usageDays;
const USAGE_MODELS_MAX = DATA_LIMITS.models;
const WINDOW = 30;
const MAX_FILES = 32768;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_MODELS_PER_FILE = 1024;
const CACHE_VERSION = 4;
const DELTA_LIMIT = 256 * 1024;
const DELTA_AGE = 60_000;
const KEY_CHARS = 43; // encoded SHA-256 digest without padding
const VALUE_OFFSET = KEY_CHARS + 3; // quoted key and colon
const tokenKeys = ["total", "input", "output", "cacheRead", "cacheWrite"];
const count = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const sum = (a, b) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const two = n => String(n).padStart(2, "0");

function localDay(ms) {
  const date = new Date(ms);
  const y = date.getFullYear();
  return y >= 1000 && y <= 9999 ? y + "-" + two(date.getMonth() + 1) + "-" + two(date.getDate()) : "";
}

function shiftDay(day, by) {
  const [year, month, date] = day.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + by));
  return next.getUTCFullYear() + "-" + two(next.getUTCMonth() + 1) + "-" + two(next.getUTCDate());
}

function timezone(now) {
  const id = Intl.DateTimeFormat().resolvedOptions().timeZone || "local";
  return { id, offsetMinutes: -new Date(now).getTimezoneOffset() || 0 };
}

function bucket(days, day) {
  return days[day] ??= {
    tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    messages: { user: 0, assistant: 0 }, sessions: 0,
  };
}

function modelLabel(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max ||
      /[\u0000-\u001f\u007f]|:\/\/|[?&](?:token|key|auth)=/i.test(value)) return "unknown";
  return value.trim();
}

// Pi stores role, usage and model information on each completed message.
// One file counts once on its header day. Activity on later days still
// participates in the streak. No tool, attachment, cost or text is copied.
async function contribution(item, today, signal, deadline) {
  const days = {}, models = {};
  const modelNames = new Set();
  let sessionDay = "", errors = 0;
  const run = await scanRows(item, { signal, deadline, maxLineBytes: MAX_LINE_BYTES, skipImageData: true }, row => {
    if (!object(row)) { errors++; return; }
    const header = row.type === "session";
    const message = row.message;
    if (!header && (row.type !== "message" || (message?.role !== "user" && message?.role !== "assistant"))) return;
    const time = (header ? undefined : message.timestamp) ?? row.timestamp;
    const day = localDay(typeof time === "number" ? time : Date.parse(typeof time === "string" ? time : ""));
    if (!day || day > today) { errors++; return; }
    if (header) {
      if (!sessionDay) sessionDay = day;
      else errors++;
      return;
    }
    const activity = bucket(days, day);
    activity.messages[message.role]++;
    const usage = message.usage;
    if (message.role !== "assistant" || !object(usage)) return;
    const units = field => {
      if (usage[field] == null) return 0;
      if (count(usage[field])) return usage[field];
      errors++;
      return 0;
    };
    let subtotals = 0;
    for (const field of tokenKeys) {
      if (field === "total") continue;
      const amount = units(field);
      activity.tokens[field] = sum(activity.tokens[field], amount);
      subtotals = sum(subtotals, amount);
    }
    const total = units("totalTokens") || subtotals;
    activity.tokens.total = sum(activity.tokens.total, total);
    if (!total) return;
    const pair = [modelLabel(message.provider, 200), modelLabel(message.model, 512)];
    const key = JSON.stringify(pair);
    if (modelNames.size >= MAX_MODELS_PER_FILE && !modelNames.has(key)) { errors++; return; }
    modelNames.add(key);
    const byModel = models[day] ??= {};
    byModel[key] = sum(byModel[key] || 0, total);
  });
  // A deadline is retriable. Never cache a partial prefix as a complete
  // contribution. Stable malformed lines are counted in coverage.
  if (run.bytes < item.size || (run.partial && performance.now() >= deadline)) return null;
  sessionDay ||= Object.keys(days).sort()[0];
  if (sessionDay) bucket(days, sessionDay).sessions++;
  return {
    revision: item.stamp, size: item.size, days, models,
    errors: errors + run.invalid + run.discarded,
    // A future-dated log can become valid tomorrow without another write.
    ...(errors && { checkedDay: today }),
  };
}

function validEntry(item, entry, today, checked) {
  if (!object(entry) || entry.revision !== item.stamp || entry.size !== item.size ||
      !count(entry.errors) || !object(entry.days) || !object(entry.models) ||
      (entry.checkedDay && entry.checkedDay !== today)) return false;
  for (const [date, stats] of Object.entries(entry.days)) {
    if (!checked.dates.has(date)) {
      if (!/^\d{4}-\d\d-\d\d$/.test(date) || date > today || shiftDay(date, 0) !== date) return false;
      checked.dates.add(date);
    }
    if (!count(stats?.sessions) || !count(stats.messages?.user) || !count(stats.messages?.assistant) ||
        !tokenKeys.every(k => count(stats.tokens?.[k]))) return false;
  }
  for (const [date, byModel] of Object.entries(entry.models)) {
    if (!Object.hasOwn(entry.days, date) || !object(byModel)) return false;
    for (const [key, value] of Object.entries(byModel)) {
      if (!count(value)) return false;
      if (checked.models.has(key)) continue;
      let pair;
      try { pair = JSON.parse(key); } catch { return false; }
      if (!Array.isArray(pair) || pair.length !== 2 ||
          modelLabel(pair[0], 200) !== pair[0] || modelLabel(pair[1], 512) !== pair[1]) return false;
      checked.models.add(key);
    }
  }
  return true;
}

function cacheStamp(file) {
  try {
    const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return null;
    return info.isFile() && info.nlink === 1n ? version(info) : false;
  } catch { return false; }
}

function cacheHeader(zone) {
  return JSON.stringify({ v: CACHE_VERSION, timezone: zone }).slice(0, -1) + ',"files":{\n';
}

// Keep a normal JSON document on disk, with each entry on its own line.
// Parsing and serializing the old 16 MiB object in one turn could stall
// session delivery, even for a refresh containing a single new message.
async function readCache(file, zone, expected, signal) {
  const empty = () => new Map();
  if (!expected) return empty();
  let fd;
  try {
    fd = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_NONBLOCK || 0));
    const stat = await fd.stat({ bigint: true });
    if (stat.nlink !== 1n || version(stat) !== expected || stat.size > BigInt(MAX_CACHE_BYTES)) return empty();
    const raw = Buffer.allocUnsafe(Number(stat.size));
    for (let offset = 0; offset < raw.length;) {
      signal?.throwIfAborted();
      const size = Math.min(raw.length - offset, 256 * 1024);
      const { bytesRead } = await fd.read(raw, offset, size, offset);
      if (!bytesRead) return empty();
      offset += bytesRead;
    }
    if (cacheStamp(file) !== expected) return empty();
    const header = Buffer.from(cacheHeader(zone));
    if (!raw.subarray(0, header.length).equals(header)) {
      // Small edited documents can still contain individually valid entries.
      if (raw.length > 64 * 1024) return empty();
      const data = JSON.parse(raw.toString("utf8"));
      if (data?.v !== CACHE_VERSION || data.timezone?.id !== zone.id ||
          data.timezone?.offsetMinutes !== zone.offsetMinutes || !object(data.files)) return empty();
      return new Map(Object.entries(data.files));
    }
    if (raw.subarray(-4).toString() !== "\n}}\n") return empty();
    const cache = new Map();
    let until = performance.now() + 4;
    for (let offset = header.length; offset < raw.length - 4;) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + 4;
      }
      const end = raw.indexOf(10, offset);
      const value = offset + VALUE_OFFSET;
      if (end < value + 2 || raw[offset] !== 34 || raw[value - 2] !== 34 || raw[value - 1] !== 58) return empty();
      const key = raw.toString("latin1", offset + 1, value - 2);
      const stop = end === raw.length - 4 ? end : end - 1;
      if (stop < end && raw[stop] !== 44) return empty();
      if (cache.size >= MAX_FILES || !/^[a-zA-Z0-9_-]+$/.test(key)) return empty();
      try { cache.set(key, JSON.parse(raw.toString("utf8", value, stop))); }
      catch { cache.set(key, null); }
      offset = end + 1;
    }
    return cache;
  } catch {
    signal?.throwIfAborted();
    return empty();
  } finally {
    if (fd) try { await fd.close(); } catch {}
  }
}

async function writeCache(file, zone, records, expected, signal) {
  if (expected === false) return false;
  const temp = file + "." + randomUUID() + ".tmp";
  let fd, created = false;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    fd = await fs.promises.open(temp, "wx", 0o600);
    created = true;
    let chunk = cacheHeader(zone);
    let bytes = Buffer.byteLength(chunk) + 4;
    let separator = "";
    let until = performance.now() + 4;
    // Large files cost more to parse on the next request.
    for (const [key, value] of records.sort((a, b) => b[1].size - a[1].size)) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + 4;
      }
      const line = separator + '"' + key + '":' + JSON.stringify(value);
      const size = Buffer.byteLength(line);
      if (bytes + size > MAX_CACHE_BYTES) continue;
      bytes += size;
      chunk += line;
      separator = ",\n";
      if (chunk.length >= 65536) {
        await fd.writeFile(chunk);
        chunk = "";
      }
    }
    await fd.writeFile(chunk + "\n}}\n");
    await fd.close();
    fd = null;
    signal?.throwIfAborted();
    if (cacheStamp(file) !== expected) return false;
    fs.renameSync(temp, file);
    created = false;
    return cacheStamp(file);
  } catch {
    signal?.throwIfAborted();
    return false;
  } finally {
    if (fd) try { await fd.close(); } catch {}
    if (created) try { fs.unlinkSync(temp); } catch {}
  }
}

function mergeRecord(merged, tokensByModel, start, record) {
  for (const [date, row] of Object.entries(record.days)) {
    const dest = bucket(merged, date);
    dest.sessions = sum(dest.sessions, row.sessions);
    for (const field of tokenKeys) dest.tokens[field] = sum(dest.tokens[field], row.tokens[field]);
    for (const who of ["assistant", "user"]) dest.messages[who] = sum(dest.messages[who], row.messages[who]);
  }
  for (const [date, models] of Object.entries(record.models)) {
    if (date < start) continue;
    for (const [key, value] of Object.entries(models)) tokensByModel[key] = sum(tokensByModel[key] || 0, value);
  }
}

function summary(merged, tokensByModel, today, coverage) {
  const start = shiftDay(today, 1 - WINDOW);
  const dates = Object.keys(merged).sort();
  if (dates.length > USAGE_DAYS_MAX) coverage.truncated = true;
  const days = dates.slice(-USAGE_DAYS_MAX).map(date => ({ date, ...merged[date] }));
  const totals = { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 };
  const peaks = { tokens: null, messages: null };
  const active = new Set();
  let run = 0, longest = 0, previous = "";
  for (const { date, sessions, messages, tokens } of days) {
    if (!peaks.tokens || tokens.total > peaks.tokens.value) peaks.tokens = { date, value: tokens.total };
    if (!peaks.messages || messages.user > peaks.messages.value) peaks.messages = { date, value: messages.user };
    if (!sessions && !messages.user && !messages.assistant) continue;
    active.add(date);
    run = previous && shiftDay(previous, 1) === date ? run + 1 : 1;
    longest = Math.max(run, longest);
    previous = date;
    if (date < start) continue;
    totals.tokens = sum(totals.tokens, tokens.total);
    totals.messagesUser = sum(totals.messagesUser, messages.user);
    totals.messagesAssistant = sum(totals.messagesAssistant, messages.assistant);
    totals.sessions = sum(totals.sessions, sessions);
    totals.activeDays++;
  }
  let current = 0;
  for (let d = active.has(today) ? today : shiftDay(today, -1); active.has(d); d = shiftDay(d, -1)) current++;
  const models = Object.entries(tokensByModel)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, USAGE_MODELS_MAX)
    .map(([key, tokens]) => {
      const [provider, model] = JSON.parse(key);
      return { provider, model, tokens };
    });
  return {
    days,
    range: { firstDay: days[0]?.date ?? null, lastDay: days.at(-1)?.date ?? null, days: days.length },
    summary: { totals, streaks: { current, longest }, peaks, models, modelsWindowDays: WINDOW },
  };
}

function scopeKey(scope) {
  return hash([
    scope.tree, [...scope.flat].map(([dir, owners]) => [dir, owners ? [...owners].sort() : null]),
    [...scope.excluded].sort(), !!scope.incomplete, scope.allowed ? [...scope.allowed.keys()].sort() : null,
    scope.destinations ? history.sources(scope) : null,
  ]);
}

function usageEmptySnapshot({ deviceId, now = Date.now() }) {
  const coverage = {
    files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0,
    truncated: false, errors: 0, scanMs: 0, source: "pi-sessions",
  };
  return {
    v: USAGE_ACTIVITY_VERSION, deviceId, generatedAt: now, timezone: timezone(now),
    ...summary({}, {}, localDay(now), coverage), coverage, cache: { hit: false, generatedFrom: "full" },
  };
}

async function usageScanSnapshot(options) {
  const {
    deviceId, now = Date.now(), sessionRoot, cachePath, signal,
    maxFileBytes = MAX_FILE_BYTES, maxFiles = MAX_FILES, deadline = Infinity,
    useCache = true, sources, checkScope, memo, indexed,
  } = options;
  signal?.throwIfAborted();
  const started = performance.now();
  const scope = sources ?? { tree: sessionRoot, flat: new Map(), excluded: new Set(), incomplete: false };
  const scopeId = scopeKey(scope);
  const snapshot = usageEmptySnapshot({ deviceId, now });
  const coverage = snapshot.coverage;
  const today = localDay(now);
  const skip = n => { coverage.skippedFiles += n; coverage.truncated = true; };
  const incomplete = () => { coverage.truncated = true; coverage.errors++; };
  const disk = useCache && cachePath;
  const original = disk ? cacheStamp(cachePath) : null;
  const identityKey = disk && memo ? hash([scopeId, deviceId, cachePath, snapshot.timezone, today, maxFileBytes, maxFiles]) : null;
  const digest = identityKey ? createHash("sha256").update(identityKey) : null;
  const recent = identityKey && original && memo.key === identityKey && memo.stamp === original;
  function ready() {
    signal?.throwIfAborted();
    if (checkScope && scopeKey(checkScope()) !== scopeId) throw new Error("Usage scope changed");
    coverage.scanMs = Math.round(performance.now() - started);
    return { snapshot, diagnostics: { ...coverage, cacheHit: snapshot.cache.hit } };
  }
  const candidates = [];
  const records = [];
  let files = [];
  try {
    const tree = scope.tree && fs.lstatSync(scope.tree, { throwIfNoEntry: false }) ? scope.tree : null;
    files = history.files({ ...scope, tree }, incomplete);
  } catch { incomplete(); }

  let until = performance.now() + 5;
  for (const file of files) {
    if (performance.now() >= until) {
      await yieldTurn();
      until = performance.now() + 5;
    }
    signal?.throwIfAborted();
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) { skip(1); continue; }
      const stamp = version(stat);
      const owners = scope.flat.size ? scope.flat.get(path.dirname(file)) : undefined;
      if (owners !== undefined || scope.allowed || scope.destinations?.size) {
        // An exact, previously verified header can save a disk read. It
        // never grants access: check it against today's project pins and
        // the actual containing directory before accepting the owner.
        const known = indexed?.get(file);
        const owner = known?.stamp === stamp && known.file === file && known.project &&
          history.containsSource(scope, file, known.row?.cwd) &&
          (!scope.allowed || scope.allowed.has(known.project)) ? known.project : history.projectOf(file, scope);
        if (!owner || (owners && !owners.has(owner))) continue;
      }
      digest?.update(file).update("\0").update(stamp).update("\0");
      candidates.push({ file, stamp, modified: Number(stat.mtimeMs), size: Number(stat.size) });
    } catch { skip(1); }
  }
  const newestFirst = (a, b) => b.modified - a.modified || a.file.localeCompare(b.file);
  const limit = Math.min(maxFiles, MAX_FILES);
  if (candidates.length > limit) {
    candidates.sort(newestFirst);
    skip(candidates.length - limit);
    candidates.length = limit;
  }
  coverage.files = candidates.length + coverage.skippedFiles;
  const identity = digest?.digest("hex");
  if (recent && memo.identity === identity && !coverage.truncated && candidates.length) {
    // Keep only the bounded, validated aggregate. Re-observe the selected
    // files (including project ownership) and independently check every
    // version before using it. Never trust directory mtime for appends.
    let unchanged = true;
    for (const item of candidates) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + 4;
      }
      try { if (stamp(item.file) !== item.stamp) { unchanged = false; break; } }
      catch { unchanged = false; break; }
    }
    if (unchanged && cacheStamp(cachePath) === original) {
      Object.assign(snapshot, JSON.parse(memo.summary));
      coverage.cacheHitFiles = candidates.length;
      snapshot.cache = { hit: true, generatedFrom: "incremental" };
      return ready();
    }
  }
  const cache = disk ? await readCache(cachePath, snapshot.timezone, original, signal) : new Map();
  const checked = { dates: new Set(), models: new Set() };
  if (recent && memo.delta) for (const [key, entry] of memo.delta) cache.set(key, entry);
  const pending = [];
  const accept = (item, entry, reused) => {
    item.record = entry;
    item.reused = reused;
  };
  for (const item of candidates) {
    if (performance.now() >= until) {
      await yieldTurn();
      signal?.throwIfAborted();
      until = performance.now() + 4;
    }
    if (item.size > maxFileBytes) { skip(1); continue; }
    item.key = hash([scopeId, item.file]);
    const cached = cache.get(item.key);
    if (validEntry(item, cached, today, checked)) accept(item, cached, true);
    else pending.push(item);
  }
  const cachedFiles = cache.size;
  cache.clear();
  pending.sort(newestFirst);
  // Give previously unread files the entire parse budget. Completed
  // unchanged files are reused on the next refresh after a short scan.
  const parse = async item => {
    try {
      const entry = await contribution(item, today, signal, deadline);
      if (entry) accept(item, entry, false);
      else skip(1);
    } catch { skip(1); }
  };
  for (let i = 0; i < pending.length;) {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) { skip(pending.length - i); break; }
    // Overlap small asynchronous reads. Parse large transcripts alone to
    // keep the maximum retained line buffer independent of concurrency.
    const batch = [];
    do { batch.push(parse(pending[i++])); }
    while (i < pending.length && batch.length < 4 && pending[i - 1].size < 65536 && pending[i].size < 65536);
    await Promise.all(batch);
  }
  signal?.throwIfAborted();
  const merged = {}, tokensByModel = {}, start = shiftDay(today, 1 - WINDOW);
  for (const item of candidates) {
    if (!item.record) continue;
    if (performance.now() >= until) {
      await yieldTurn();
      until = performance.now() + 5;
    }
    signal?.throwIfAborted();
    try { if (stamp(item.file) !== item.stamp) { skip(1); continue; } }
    catch { skip(1); continue; }
    records.push([item.key, item.record]);
    mergeRecord(merged, tokensByModel, start, item.record);
    if (item.reused) coverage.cacheHitFiles++;
    else coverage.parsedFiles++;
    coverage.errors = sum(coverage.errors, item.record.errors);
    if (item.record.errors) coverage.truncated = true;
  }
  signal?.throwIfAborted();
  if (checkScope && scopeKey(checkScope()) !== scopeId) throw new Error("Usage scope changed");
  const data = summary(merged, tokensByModel, today, coverage);
  Object.assign(snapshot, data);
  if (coverage.cacheHitFiles) snapshot.cache = { hit: true, generatedFrom: "incremental" };
  if (!usageSnapshot.is(snapshot) || Buffer.byteLength(JSON.stringify(snapshot)) > PROTOCOL.limits.usageSnapshotMaxBytes) {
    throw new Error("Invalid usage result");
  }
  let saved = original;
  let delta, since;
  // Avoid replacing a multi-megabyte cache on each refresh of a live
  // session. A restart just re-parses the affected files. A bounded set
  // of counters survives until the next checkpoint, never their content.
  if (recent && cachedFiles >= 512 && cachedFiles === records.length && !coverage.truncated &&
      coverage.parsedFiles > 0 && coverage.parsedFiles <= 64 && (!memo.since || Date.now() - memo.since < DELTA_AGE)) {
    delta = new Map(memo.delta);
    since = memo.since || Date.now();
    for (const item of pending) delta.set(item.key, item.record);
    let bytes = 0;
    for (const [key, row] of delta) {
      bytes += key.length + Buffer.byteLength(JSON.stringify(row));
      if (delta.size > 128 || bytes > DELTA_LIMIT) { delta = undefined; break; }
    }
  }
  if (disk && !delta && (coverage.parsedFiles || cachedFiles !== records.length || memo?.delta)) {
    saved = await writeCache(cachePath, snapshot.timezone, records, original, signal);
  }
  const result = ready();
  if (identity && saved && !coverage.truncated) {
    Object.assign(memo, { key: identityKey, identity, stamp: saved, delta, since: delta ? since : undefined,
      summary: JSON.stringify(data) });
  }
  return result;
}

function cancel(ctl, frame) {
  const active = ctl.usageRead;
  if (!active) return;
  if (frame) {
    if (frame.deviceId !== ctl.deviceId || active.socket !== ctl.ws || !active.requests.delete(frame.requestId)) return;
    if (active.requests.size) return;
  }
  ctl.usageRead = null;
  active.controller.abort();
}

function refresh(ctl, frame) {
  const { deviceId } = ctl;
  if (!ctl.authed || frame.deviceId !== deviceId || !requestId.is(frame.requestId)) return;
  const reply = (id, status) => ctl.send({ type: "usage_snapshot", requestId: id, deviceId, ...status });
  if (Object.keys(frame).some(key => !["type", "requestId", "deviceId"].includes(key))) {
    reply(frame.requestId, { ok: false, code: "bad_args" });
    return;
  }
  if (ctl.usageRead && ctl.usageRead.socket === ctl.ws) {
    const job = ctl.usageRead;
    if (!job.requests.has(frame.requestId) && job.requests.size >= 32) {
      reply(frame.requestId, { ok: false, code: "busy" });
      return;
    }
    job.requests.add(frame.requestId);
    return job.promise;
  }
  cancel(ctl);
  const job = { requests: new Set([frame.requestId]), socket: ctl.ws, controller: new AbortController() };
  ctl.usageRead = job;
  const current = () => ctl.usageRead === job && ctl.authed && ctl.ws === job.socket && !ctl.closing;
  job.promise = (async () => {
    await yieldTurn();
    if (!current()) return;
    let result;
    try {
      const { snapshot } = await usageScanSnapshot({
        deviceId, signal: job.controller.signal,
        sources: history.folders(ctl), checkScope: () => history.folders(ctl),
        indexed: ctl.publishedFiles, memo: ctl.usageMemo ??= {},
        cachePath: path.join(ctl.configAgentDir(), "usage-days-v5.json"),
        deadline: performance.now() + PROTOCOL.limits.usageRequestTimeoutMs * 0.75,
      });
      result = { ok: true, snapshot };
    } catch {
      result = { ok: false, code: "internal" };
    }
    for (const id of job.requests) if (current()) reply(id, result);
  })().finally(() => { if (ctl.usageRead === job) ctl.usageRead = null; });
  return job.promise;
}

module.exports = {
  USAGE_ACTIVITY_VERSION, USAGE_DAYS_MAX, USAGE_MODELS_MAX,
  usageEmptySnapshot, usageScanSnapshot, refresh, cancel,
};
