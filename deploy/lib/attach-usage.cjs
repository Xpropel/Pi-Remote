"use strict";

// One usage source for the entire computer, independent of open Pi rooms.
// Only per-day counters and model labels leave the file reader. Cache keys
// include the active directory policy and the nanosecond file identity.
const fs = require("node:fs");
const { Worker, parentPort, workerData, isMainThread } = require("node:worker_threads");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { DATA_LIMITS, requestId, usageSnapshot, usageRefresh, usageCancel } = require("./contract.generated.mjs");
const { PROTOCOL } = require("./attach-env.cjs");
const { redactDiagnosticText } = require("./diagnostic-text.cjs");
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
// Version 4 included inherited turns in the counters of each copy.
const CACHE_VERSION = 5;
const DELTA_LIMIT = 256 * 1024;
const WORKER_THRESHOLD = 1024;
const SMALL_LOG = 16 * 1024;
const WORKER_BATCH = 128;
const WORKER_BYTES = 512 * 1024;
const DELTA_AGE = 60_000;
const TURN_MS = 3;
const MIN_INDEX = 512;
// Only retain counters for a few large active sessions. Each verified
// prefix is private to the scan context and never goes into the disk cache.
const PREFIX_MIN_BYTES = 1024 * 1024;
const PREFIX_LIMIT = 8;
const PREFIX_COUNTER_BYTES = 32 * 1024;
// The symbol keeps this temporary byte position out of the JSON file.
// With a 16 MiB cache, offset * 2^16 + length is an exact safe integer.
const LINE = Symbol("cache position");
const LINE_SPAN = 65536;
const KEY_CHARS = 43; // encoded SHA-256 digest without padding
const VALUE_OFFSET = KEY_CHARS + 3; // quoted key and colon
const tokenKeys = ["total", "input", "output", "cacheRead", "cacheWrite"];
const count = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const sum = (a, b) => Math.min(Number.MAX_SAFE_INTEGER, a + b);
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const two = n => String(n).padStart(2, "0");

function timestamp(value) {
  return typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
}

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

// Each entry uses the offset at its own timestamp. A seasonal clock
// change leaves those dates intact. Match named zones by their timezone
// database release, keeping the offset check when the rules are unknown.
function cacheTimezone(zone) {
  return zone.id !== "local" && process.versions.tz ? { id: zone.id, rules: process.versions.tz } : zone;
}

function bucket(days, day) {
  return days[day] ??= {
    tokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    messages: { user: 0, assistant: 0 }, sessions: 0,
  };
}

function modelLabel(value, max) {
  if (typeof value !== "string" || value.length > max ||
      /[\u0000-\u001f\u007f]|:\/\/|[?&](?:token|key|auth)=/i.test(value)) return "unknown";
  const name = value.trim();
  // Local runtimes sometimes identify a model by its full filesystem
  // path. Keep ordinary provider/model names, including names with '/'.
  if (!name || /^(?:(?:[a-z]:|~|\.{1,2})?[\\/]|file:)/i.test(name) || redactDiagnosticText(name) !== name) return "unknown";
  return name;
}

// Pi stores role, usage and model information on each completed message.
// One file counts once on its header day. Activity on later days still
// participates in the streak. No tool, attachment, cost or text is copied.
async function contribution(item, today, signal, deadline, workerRead = false, prefixes) {
  let days = {}, models = {};
  const modelNames = new Set();
  let lastPair, lastKey;
  let sessionDay = null, errors = 0;
  let inheritedBefore = null;
  // A cold import may have thousands of static histories. Track only
  // currently open sessions or files already observed growing. A stale
  // activity hint can affect this optimization, never the chosen files.
  const trackPrefix = !!prefixes && prefixes.remaining > 0 && item.size >= PREFIX_MIN_BYTES &&
    (item.active || item.growing || item.previous?.size < item.size);
  const previous = trackPrefix && prefixes.entries.get(item.key);
  if (trackPrefix) prefixes.remaining--;
  // Restore a private copy only after scanRows verifies the old bytes.
  // A canceled or superseded request must not modify the last good totals.
  const prefix = previous ? {
    size: previous.size, digest: previous.digest,
    restore() {
      ({ days, models, sessionDay } = JSON.parse(previous.counters));
      for (const day of Object.values(models)) for (const key of Object.keys(day)) modelNames.add(key);
    },
  } : undefined;
  const run = await scanRows(item, {
    signal, deadline, workerRead, maxLineBytes: MAX_LINE_BYTES, skipImageData: true, trackPrefix, prefix,
  }, row => {
    if (!object(row)) { errors++; return; }
    if (row.type === "session") {
      // A scan can cross midnight while Pi creates a fork. The first
      // header still separates copied turns even when the session date
      // is in the future. A malformed header also consumes this slot.
      if (sessionDay !== null) { errors++; return; }
      const created = timestamp(row.timestamp);
      sessionDay = localDay(created);
      if (!sessionDay) { errors++; return; }
      if (typeof row.parentSession === "string" && row.parentSession.trim()) inheritedBefore = created;
      if (sessionDay > today) errors++;
      return;
    }
    const message = row.message;
    if (row.type !== "message" || (message?.role !== "user" && message?.role !== "assistant")) return;
    // Pi writes copied branch entries with their original entry times.
    // Only skip a leading prefix that strictly predates this child. An
    // equal/missing timestamp or a late provider clock is not proof of
    // inheritance. Never open a path supplied by the parentSession field.
    if (inheritedBefore !== null) {
      if (timestamp(row.timestamp) < inheritedBefore) return;
      inheritedBefore = null;
    }
    const day = localDay(timestamp(message.timestamp ?? row.timestamp));
    if (!day || day > today) { errors++; return; }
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
    // Reuse only the sanitized pair during consecutive turns of a log.
    if (!lastPair || lastPair[0] !== message.provider || lastPair[1] !== message.model) {
      lastPair = [modelLabel(message.provider, 200), modelLabel(message.model, 512)];
      lastKey = JSON.stringify(lastPair);
    }
    const key = lastKey;
    if (modelNames.size >= MAX_MODELS_PER_FILE && !modelNames.has(key)) { errors++; return; }
    modelNames.add(key);
    const byModel = models[day] ??= {};
    byModel[key] = sum(byModel[key] || 0, total);
  });
  // A deadline is retriable. Never cache a partial prefix as a complete
  // contribution. Stable malformed lines are counted in coverage.
  if (run.bytes < item.size || (run.partial && performance.now() >= deadline)) return null;
  // Freeze just the completed, unambiguous prefix before crediting the
  // session day. This makes the final increment happen exactly once, even
  // after repeated appends. A fork still inside copied turns needs a rescan.
  if (run.digest && !errors && sessionDay && inheritedBefore === null) {
    const counters = JSON.stringify({ days, models, sessionDay });
    if (Buffer.byteLength(counters) <= PREFIX_COUNTER_BYTES) {
      const entries = prefixes.entries;
      entries.delete(item.key);
      if (entries.size >= PREFIX_LIMIT) entries.delete(entries.keys().next().value);
      entries.set(item.key, { size: item.size, digest: run.digest, counters });
    }
  }
  sessionDay ||= Object.keys(days).sort()[0];
  if (sessionDay && sessionDay <= today) bucket(days, sessionDay).sessions++;
  const totalErrors = errors + run.invalid + run.discarded;
  return {
    revision: item.stamp, size: item.size, days, models,
    errors: totalErrors,
    ...(totalErrors && { invalid: run.invalid, discarded: run.discarded }),
    // A future-dated log can become valid tomorrow without another write.
    ...(errors && { checkedDay: today, branchDayChecked: true }),
  };
}

// Hundreds of tiny histories would otherwise enqueue five separate
// filesystem jobs per file. Batch those in a single helper thread. It
// receives only observed files and returns counters in exactly that order.
if (!isMainThread && require.main === module && workerData?.kind === "usage") {
  parentPort.on("message", async items => {
    const entries = [];
    for (const item of items) {
      try {
        entries.push(performance.now() >= workerData.deadline ? null :
          await contribution(item, workerData.today, null, workerData.deadline, true));
      } catch { entries.push(null); }
    }
    parentPort.postMessage(entries);
  });
}

let workerBusy = false;
function beginReader(today, signal, deadline) {
  // A cancelled read can still be returning from the operating system.
  // Never accumulate more threads waiting on a slow or sleeping volume.
  if (workerBusy || !isMainThread || performance.now() + 50 >= deadline) return;
  let worker;
  try {
    worker = new Worker(__filename, {
      workerData: { kind: "usage", today, deadline }, name: "pi-usage",
      execArgv: [], env: process.env.TZ ? { TZ: process.env.TZ } : {},
    });
  } catch { return; }
  workerBusy = true;
  let waiting, finished = false;
  const settle = entries => {
    waiting?.(entries);
    waiting = null;
  };
  function close() {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    settle(null);
    worker.terminate().catch(() => {});
    worker.unref();
  }
  const left = deadline - performance.now();
  const timer = left < 2 ** 31 ? setTimeout(close, Math.max(0, left)) : null;
  signal?.addEventListener("abort", close, { once: true });
  worker.on("message", settle);
  worker.once("error", close);
  worker.once("exit", () => {
    workerBusy = false;
    close();
  });
  return {
    close,
    read(items) {
      if (finished) return null;
      return new Promise(resolve => {
        waiting = resolve;
        try { worker.postMessage(items.map(({ file, stamp, size }) => ({ file, stamp, size }))); }
        catch { close(); }
      });
    },
  };
}

function validEntry(item, entry, today, checked) {
  if (!object(entry) || entry.revision !== item.stamp || entry.size !== item.size ||
      !count(entry.errors) || !object(entry.days) || !object(entry.models) ||
      (entry.checkedDay && entry.checkedDay !== today)) return false;
  // Earlier readers could miss a BOM-prefixed header or discard an
  // image-bearing message across chunks. Recheck old partial records
  // once, keeping the healthy counters even for a large installation.
  if (entry.errors) {
    if (!count(entry.invalid) || !count(entry.discarded)) return false;
    const unreadable = entry.invalid + entry.discarded;
    if (unreadable > entry.errors) return false;
    // Early v5 readers could count a future fork's copied turns. Revisit
    // only entries with row errors, leaving the healthy cache intact.
    if (unreadable < entry.errors && (entry.checkedDay !== today || entry.branchDayChecked !== true)) return false;
  }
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
async function readCache(file, zone, expected, signal, remember) {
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
    // Older v5 documents carry only the observed offset. Accept those
    // under the same exact zone and offset as the original reader.
    const zones = [cacheTimezone(zone), zone];
    const header = zones.map(key => Buffer.from(cacheHeader(key)))
      .find(prefix => raw.subarray(0, prefix.length).equals(prefix));
    if (!header) {
      // Small edited documents can still contain individually valid entries.
      if (raw.length > 64 * 1024) return empty();
      const data = JSON.parse(raw.toString("utf8"));
      const saved = data?.timezone;
      if (data?.v !== CACHE_VERSION || !object(data.files) || !zones.some(key =>
        saved?.id === key.id && saved.rules === key.rules && saved.offsetMinutes === key.offsetMinutes)) return empty();
      return new Map(Object.entries(data.files));
    }
    if (raw.subarray(-4).toString() !== "\n}}\n") return empty();
    const cache = new Map();
    let until = performance.now() + TURN_MS;
    for (let offset = header.length; offset < raw.length - 4;) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + TURN_MS;
      }
      const end = raw.indexOf(10, offset);
      const value = offset + VALUE_OFFSET;
      if (end < value + 2 || raw[offset] !== 34 || raw[value - 2] !== 34 || raw[value - 1] !== 58) return empty();
      const key = raw.toString("latin1", offset + 1, value - 2);
      const stop = end === raw.length - 4 ? end : end - 1;
      if (stop < end && raw[stop] !== 44) return empty();
      if (cache.size >= MAX_FILES || !/^[a-zA-Z0-9_-]+$/.test(key)) return empty();
      try {
        const row = JSON.parse(raw.toString("utf8", value, stop));
        const length = stop - offset;
        if (remember && object(row) && length < LINE_SPAN) row[LINE] = offset * LINE_SPAN + length;
        cache.set(key, row);
      }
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

async function writeCache(file, zone, records, expected, signal, positions) {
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
    let until = performance.now() + TURN_MS;
    // Large files cost more to parse on the next request.
    for (const { key, record, index } of records.sort((a, b) => b.size - a.size)) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + TURN_MS;
      }
      const line = separator + '"' + key + '":' + JSON.stringify(record);
      const size = Buffer.byteLength(line);
      if (positions) positions.length[index] = 0;
      if (bytes + size > MAX_CACHE_BYTES) continue;
      if (positions && size - separator.length < LINE_SPAN) {
        positions.start[index] = bytes - 4 + separator.length;
        positions.length[index] = size - separator.length;
      }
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

function boundedDelta(prior, changed) {
  const delta = new Map(prior);
  for (const item of changed) delta.set(item.key, item.record);
  if (delta.size > 128) return;
  let bytes = 0;
  for (const [key, row] of delta) {
    bytes += key.length + Buffer.byteLength(JSON.stringify(row));
    if (bytes > DELTA_LIMIT) return;
  }
  return delta;
}

// A previously saturated total cannot be decremented exactly. Rebuild
// from the individual contributions in this uncommon case.
function subtract(a, b) {
  if (a < b || a === Number.MAX_SAFE_INTEGER) throw new Error("Rebuild usage totals");
  return a - b;
}

function mergeRecord(merged, tokensByModel, start, record, remove = false) {
  const add = remove ? subtract : sum;
  for (const [date, row] of Object.entries(record.days)) {
    const dest = bucket(merged, date);
    dest.sessions = add(dest.sessions, row.sessions);
    for (const field of tokenKeys) dest.tokens[field] = add(dest.tokens[field], row.tokens[field]);
    for (const who of ["assistant", "user"]) dest.messages[who] = add(dest.messages[who], row.messages[who]);
    if (remove && !dest.sessions && !dest.messages.user && !dest.messages.assistant) delete merged[date];
  }
  for (const [date, models] of Object.entries(record.models)) {
    if (date < start) continue;
    for (const [key, value] of Object.entries(models)) {
      tokensByModel[key] = add(tokensByModel[key] || 0, value);
      if (remove && !tokensByModel[key]) delete tokensByModel[key];
    }
  }
}

// Hints identify likely edits. Only the complete digest can prove them.
const hint = item => (item.modified ^ item.size) & 255;

function packModels(models) {
  if (Object.keys(models).length > 512) return;
  const data = JSON.stringify(models);
  if (Buffer.byteLength(data) <= 32 * 1024) return data;
}

// Seven bytes per file and at most 32 KiB for model totals. Lines
// that cannot fit the length field take the ordinary full-cache path.
function offsets(n) {
  return { start: new Uint32Array(n), length: new Uint16Array(n), hints: new Uint8Array(n) };
}

async function updateCounters(memo, items, options) {
  const { cachePath, identityKey, scopeId, today, signal, deadline, maxFileBytes } = options;
  const { start, length, hints } = memo.offsets;
  if (items.length !== hints.length || (memo.since && Date.now() - memo.since >= DELTA_AGE)) return;
  const changes = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (hints[i] === hint(item)) continue;
    if (item.size > maxFileBytes || changes.length >= 64) return;
    changes.push({ ...item, index: i, key: hash([scopeId, item.file]) });
  }
  if (!changes.length) return;
  let fd;
  try {
    const checked = { dates: new Set(), models: new Set() };
    for (const item of changes) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) return;
      const { key, index } = item;
      let previous = memo.delta?.get(key);
      if (!previous) {
        if (!length[index]) return;
        if (!fd) {
          fd = await fs.promises.open(cachePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
            (fs.constants.O_NONBLOCK || 0));
          const st = await fd.stat({ bigint: true });
          if (st.nlink !== 1n || version(st) !== memo.stamp || st.size > BigInt(MAX_CACHE_BYTES)) return;
        }
        const chunk = Buffer.allocUnsafe(length[index]);
        const { bytesRead } = await fd.read(chunk, 0, chunk.length, start[index]);
        if (bytesRead !== chunk.length) return;
        previous = JSON.parse("{" + chunk.toString("utf8") + "}")[key];
        if (typeof previous?.revision !== "string" || !count(previous.size) || previous.errors ||
            !validEntry({ stamp: previous.revision, size: previous.size }, previous, today, checked)) return;
      }
      item.previous = previous;
    }
    if (fd) {
      await fd.close();
      fd = null;
    }
    // The small hints may collide or point at different files. Only a
    // reconstruction of the complete old identity proves all changes.
    const digest = createHash("sha256").update(identityKey);
    let next = 0, until = performance.now() + TURN_MS;
    for (let i = 0; i < items.length; i++) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + TURN_MS;
      }
      const item = items[i];
      const stamp = changes[next]?.index === i ? changes[next++].previous.revision : item.stamp;
      digest.update(item.file).update("\0").update(stamp).update("\0");
    }
    if (digest.digest("hex") !== memo.identity) return;
    const merged = {}, models = JSON.parse(memo.offsets.models);
    const prior = JSON.parse(memo.summary);
    const boundary = prior.range.hasEarlierDays && prior.range.firstDay;
    // A clipped window does not retain counters for the earlier days.
    // Rebuild from the file cache if an edit could remove one of them.
    if (boundary && changes.some(item => Object.keys(item.previous.days).some(date => date < boundary))) return;
    for (const { date, ...stats } of prior.days) merged[date] = stats;
    const first = shiftDay(today, 1 - WINDOW);
    for (const item of changes) mergeRecord(merged, models, first, item.previous, true);
    const nextHints = hints.slice();
    for (const item of changes) {
      if (performance.now() >= deadline) return;
      item.record = await contribution(item, today, signal, deadline, false, options.prefixes);
      if (!item.record || item.record.errors) return;
      mergeRecord(merged, models, first, item.record);
      nextHints[item.index] = hint(item);
    }
    // Losing a visible date may promote a hidden one. Even if a new
    // earlier date was added we cannot know which would come first.
    if (boundary && Object.keys(merged).filter(date => date >= boundary).length < USAGE_DAYS_MAX) return;
    const packed = packModels(models);
    const delta = boundedDelta(memo.delta, changes);
    if (packed && delta) return { merged, models, delta, parsed: changes.length, hasEarlierDays: !!boundary,
      offsets: { start, length, hints: nextHints, models: packed } };
  } catch { signal?.throwIfAborted(); }
  finally { if (fd) try { await fd.close(); } catch {} }
}

function summary(merged, tokensByModel, today) {
  const start = shiftDay(today, 1 - WINDOW);
  const dates = Object.keys(merged).sort();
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
    range: {
      firstDay: days[0]?.date ?? null, lastDay: days.at(-1)?.date ?? null, days: days.length,
      ...(dates.length > days.length && { hasEarlierDays: true }),
    },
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
    ...summary({}, {}, localDay(now)), coverage, cache: { hit: false, generatedFrom: "full" },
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
  const zone = cacheTimezone(snapshot.timezone);
  const identityKey = disk && memo ? hash([scopeId, deviceId, cachePath, zone, today, maxFileBytes, maxFiles]) : null;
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

  let until = performance.now() + TURN_MS;
  for (const file of files) {
    if (performance.now() >= until) {
      await yieldTurn();
      until = performance.now() + TURN_MS;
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
  // A hot result still needs an independent check of the exact files
  // selected today. A directory timestamp cannot prove an append.
  async function unchanged() {
    for (const item of candidates) {
      if (performance.now() >= until) {
        await yieldTurn();
        signal?.throwIfAborted();
        until = performance.now() + TURN_MS;
      }
      try { if (stamp(item.file) !== item.stamp) return false; }
      catch { return false; }
    }
    return cacheStamp(cachePath) === original;
  }
  if (recent && memo.identity === identity && !coverage.truncated && candidates.length && await unchanged()) {
    Object.assign(snapshot, JSON.parse(memo.summary));
    coverage.cacheHitFiles = candidates.length;
    snapshot.cache = { hit: true, generatedFrom: "incremental" };
    return ready();
  }

  const prefixes = identityKey && !coverage.truncated
    ? { entries: new Map(recent ? memo.prefixes : undefined), remaining: PREFIX_LIMIT }
    : null;
  if (recent && !coverage.truncated && memo.offsets) {
    const update = await updateCounters(memo, candidates, {
      cachePath, identityKey, today, deadline, signal, scopeId, maxFileBytes, prefixes,
    });
    if (update && await unchanged()) {
      const next = { ...coverage, parsedFiles: update.parsed, cacheHitFiles: candidates.length - update.parsed };
      const data = summary(update.merged, update.models, today);
      if (update.hasEarlierDays) data.range.hasEarlierDays = true;
      const cache = { hit: true, generatedFrom: "incremental" };
      const candidate = { ...snapshot, ...data, coverage: next, cache };
      if (usageSnapshot.is(candidate) &&
          Buffer.byteLength(JSON.stringify(candidate)) <= PROTOCOL.limits.usageSnapshotMaxBytes) {
        Object.assign(snapshot, data, { cache });
        Object.assign(coverage, next);
        const result = ready();
        Object.assign(memo, { identity, offsets: update.offsets, delta: update.delta, prefixes: prefixes.entries,
          since: memo.since || Date.now(), summary: JSON.stringify(data) });
        return result;
      }
    }
  }
  const remember = identityKey && candidates.length >= MIN_INDEX && !coverage.truncated;
  const cache = disk ? await readCache(cachePath, snapshot.timezone, original, signal, remember) : new Map();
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
      until = performance.now() + TURN_MS;
    }
    if (item.size > maxFileBytes) { skip(1); continue; }
    item.key = hash([scopeId, item.file]);
    const cached = cache.get(item.key);
    if (validEntry(item, cached, today, checked)) accept(item, cached, true);
    else {
      if (prefixes && item.size >= PREFIX_MIN_BYTES) {
        item.active = indexed?.get(item.file)?.row?.active === true;
        item.growing = count(cached?.size) && cached.size < item.size;
      }
      pending.push(item);
    }
  }
  const cachedFiles = cache.size;
  cache.clear();
  pending.sort(newestFirst);
  // Give previously unread files the entire parse budget. Completed
  // unchanged files are reused on the next refresh after a short scan.
  const parse = async item => {
    try {
      const entry = await contribution(item, today, signal, deadline, false, prefixes);
      if (entry) accept(item, entry, false);
      else skip(1);
    } catch { skip(1); }
  };
  let reader, attempted = false;
  if (pending.length >= WORKER_THRESHOLD) {
    await yieldTurn();
    signal?.throwIfAborted();
  }
  try {
    for (let i = 0; i < pending.length;) {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) { skip(pending.length - i); break; }
      if ((reader || (!attempted && pending.length - i >= WORKER_THRESHOLD)) && pending[i].size <= SMALL_LOG) {
        let end = i, bytes = 0;
        while (end < pending.length && end - i < WORKER_BATCH && pending[end].size <= SMALL_LOG &&
            bytes + pending[end].size <= WORKER_BYTES) bytes += pending[end++].size;
        if (!attempted && end - i >= 16) {
          attempted = true;
          reader = beginReader(today, signal, deadline);
        }
        if (reader) {
          const entries = await reader.read(pending.slice(i, end));
          signal?.throwIfAborted();
          if (!Array.isArray(entries) || entries.length !== end - i) {
            // Retry unfinished work through the regular path.
            reader.close();
            reader = null;
            continue;
          }
          for (const entry of entries) {
            if (entry) accept(pending[i], entry, false);
            else skip(1);
            i++;
          }
          continue;
        }
      }
      // Overlap small asynchronous reads. Parse large transcripts alone to
      // keep the maximum retained line buffer independent of concurrency.
      const batch = [];
      do { batch.push(parse(pending[i++])); }
      while (i < pending.length && batch.length < 4 && pending[i - 1].size < 65536 && pending[i].size < 65536);
      await Promise.all(batch);
    }
  } finally { reader?.close(); }
  signal?.throwIfAborted();
  const merged = {}, tokensByModel = {}, start = shiftDay(today, 1 - WINDOW);
  const positions = remember && !coverage.truncated ? offsets(candidates.length) : null;
  for (let index = 0; index < candidates.length; index++) {
    const item = candidates[index];
    if (!item.record) continue;
    if (performance.now() >= until) {
      await yieldTurn();
      until = performance.now() + TURN_MS;
    }
    signal?.throwIfAborted();
    try { if (stamp(item.file) !== item.stamp) { skip(1); continue; } }
    catch { skip(1); continue; }
    if (positions) {
      item.index = index;
      const line = item.record[LINE] || 0;
      positions.start[index] = Math.floor(line / LINE_SPAN);
      positions.length[index] = line % LINE_SPAN;
      positions.hints[index] = hint(item);
    }
    records.push(item);
    mergeRecord(merged, tokensByModel, start, item.record);
    if (item.reused) coverage.cacheHitFiles++;
    else coverage.parsedFiles++;
    coverage.errors = sum(coverage.errors, item.record.errors);
    if (item.record.errors) coverage.truncated = true;
  }
  signal?.throwIfAborted();
  if (checkScope && scopeKey(checkScope()) !== scopeId) throw new Error("Usage scope changed");
  const data = summary(merged, tokensByModel, today);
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
  if (recent && cachedFiles >= MIN_INDEX && cachedFiles === records.length && !coverage.truncated &&
      coverage.parsedFiles > 0 && coverage.parsedFiles <= 64 && (!memo.since || Date.now() - memo.since < DELTA_AGE)) {
    delta = boundedDelta(memo.delta, pending);
    if (delta) since = memo.since || Date.now();
  }
  if (disk && !delta && (coverage.parsedFiles || cachedFiles !== records.length || memo?.delta)) {
    saved = await writeCache(cachePath, zone, records, original, signal, positions);
  }
  const result = ready();
  if (identity && saved && !coverage.truncated) {
    const models = positions && packModels(tokensByModel);
    Object.assign(memo, { key: identityKey, identity, stamp: saved, prefixes: prefixes?.entries,
      offsets: models ? { ...positions, models } : undefined,
      delta, since: delta ? since : undefined,
      summary: JSON.stringify(data) });
  }
  return result;
}

function cancel(ctl, frame) {
  const active = ctl.usageRead;
  if (!active) return;
  if (frame) {
    if (!usageCancel.is(frame) || frame.deviceId !== ctl.deviceId || active.socket !== ctl.ws ||
        !active.requests.delete(frame.requestId)) return;
    if (active.requests.size) return;
  }
  ctl.usageRead = null;
  active.controller.abort();
}

function refresh(ctl, frame) {
  const { deviceId } = ctl;
  if (!ctl.authed || frame.deviceId !== deviceId || !requestId.is(frame.requestId)) return;
  const reply = (id, status) => ctl.send({ type: "usage_snapshot", requestId: id, deviceId, ...status });
  if (!usageRefresh.is(frame)) {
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
