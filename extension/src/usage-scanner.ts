import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { settingsAgentDir } from "./config-bridge";
import { StringDecoder } from "node:string_decoder";
import { caseInsensitivePaths, log } from "./diag";
import type { piSessionSources } from "./session-files";

/* ================================================================================================
 * P10 Usage Activity Aggregation (usage.activity.v1)
 *
 * Data source: local pi session logs at `PI_CODING_AGENT_DIR|~/.pi/agent` + `/sessions/<project>/<session>.jsonl`
 * or a configured, flat Pi session directory (one file per session).
 * Read-only, aggregate counts only: never reads/sends cost, body text, titles, or cwd.
 * The relay caches the aggregated snapshot (see p10-usage-data-plan.md).
 * Incremental cache: `<agentDir>/usage-days.json` (file identity, revision and timezone).
 * Single-file extension install -> types mirrored in ui/src/pi/usage/types.ts, guarded by test/usage-contract.test.mjs.
 * ============================================================================================== */

export const USAGE_ACTIVITY_VERSION = "usage.activity.v1";

export const USAGE_CACHE_VERSION = 2;

export const USAGE_DAYS_MAX = 400;

export const USAGE_MODELS_MAX = 8;

const USAGE_MODELS_WINDOW_DAYS = 30;

const USAGE_MAX_FILES = 5000;

const USAGE_MAX_FILE_BYTES = 256 * 1024 * 1024;

const USAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;

const USAGE_CACHE_MAX_FILES = 2000;

const USAGE_PARSE_YIELD_LINES = 3000;

type UsageTokensShape = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

type UsageMessagesShape = { user: number; assistant: number };

type UsageDayShape = { date: string; tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number };

type UsageModelSliceShape = { provider: string; model: string; tokens: number };

type UsagePeakShape = { date: string; value: number } | null;

type UsageTimezoneShape = { id: string; offsetMinutes: number };

type UsageContribution = {
  days: Record<string, { tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number }>;
  /** date -> modelKey -> tokens (kept only for the last USAGE_DAYS_MAX days for 30-day breakdown merging) */
  models: Record<string, Record<string, number>>;
};

const usageNum = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

const usageEmptyTokens = (): UsageTokensShape => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const usageEmptyMessages = (): UsageMessagesShape => ({ user: 0, assistant: 0 });

export const usageDayKeyOf = (ms: number): string => {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const usageTodayKey = (now = Date.now()): string => usageDayKeyOf(now);

export const usageAddDays = (dayKey: string, delta: number): string => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
};

/** Local device timezone (IANA ID + sampled offset; days are bucketed in local timezone) */
export function usageTimezone(): UsageTimezoneShape {
  let id = "local";
  try { id = Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch {}
  return { id, offsetMinutes: -new Date().getTimezoneOffset() };
}

export function usageModelKey(provider: any, model: any): string {
  const p = typeof provider === "string" && provider.trim() ? provider.trim() : "unknown";
  const m = typeof model === "string" && model.trim() ? model.trim() : "unknown";
  return `${p}/${m}`;
}

function usageModelParts(key: string): UsageModelSliceShape {
  const i = key.indexOf("/");
  return i < 0 ? { provider: "unknown", model: key, tokens: 0 } : { provider: key.slice(0, i), model: key.slice(i + 1), tokens: 0 };
}

const usageYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type UsageContributionResult = { contribution: UsageContribution; errors: number; sessions: number; firstDay: string | null };

/**
 * Incremental aggregator: accepts rows one by one without buffering all rows or file text in memory.
 * Rules: only message.role=user/assistant counts toward messages; assistant.usage counts tokens;
 * session header counts a session day; other entries (system/toolResult/model_change/compaction/branchSummary/custom...) are ignored.
 * Shared by usageContributionOfRows / usageContributionOfText / usageContributionOfFile.
 */
function usageAggregator(timezone: UsageTimezoneShape = usageTimezone()) {
  const contribution: UsageContribution = { days: {}, models: {} };
  let errors = 0;
  let sessions = 0;
  let firstDay: string | null = null;
  const ensureDay = (day: string) => {
    if (!contribution.days[day]) contribution.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 };
    if (!contribution.models[day]) contribution.models[day] = {};
    return contribution.days[day];
  };
  const addSession = (day: string) => {
    if (!day) return;
    sessions += 1;
    if (!firstDay || day < firstDay) firstDay = day;
    ensureDay(day).sessions += 1;
  };
  const push = (row: any): void => {
    if (!row || typeof row !== "object") { errors += 1; return; }
    if (row.type === "session") {
      const ts = Date.parse(typeof row.timestamp === "string" ? row.timestamp : "");
      const day = Number.isFinite(ts) ? usageDayKeyOf(ts) : "";
      if (day) addSession(day);
      return;
    }
    if (row.type !== "message") return;
    const m = (row as any).message;
    if (!m || typeof m !== "object") return;
    const role = m.role;
    if (role !== "user" && role !== "assistant") return;
    const tsRaw = typeof m.timestamp === "number" ? m.timestamp : (typeof m.timestamp === "string" ? Date.parse(m.timestamp) : Date.parse(typeof (row as any).timestamp === "string" ? (row as any).timestamp : ""));
    if (!Number.isFinite(tsRaw)) { errors += 1; return; }
    const day = usageDayKeyOf(tsRaw);
    if (!day) { errors += 1; return; }
    const bucket = ensureDay(day);
    if (!firstDay || day < firstDay) firstDay = day;
    if (role === "user") { bucket.messages.user += 1; return; }
    bucket.messages.assistant += 1;
    const u = m.usage && typeof m.usage === "object" ? m.usage : null;
    if (!u) return;
    const input = usageNum(u.input);
    const output = usageNum(u.output);
    const cacheRead = usageNum(u.cacheRead);
    const cacheWrite = usageNum(u.cacheWrite);
    const total = usageNum(u.totalTokens) || input + output + cacheRead + cacheWrite;
    bucket.tokens.total += total;
    bucket.tokens.input += input;
    bucket.tokens.output += output;
    bucket.tokens.cacheRead += cacheRead;
    bucket.tokens.cacheWrite += cacheWrite;
    if (total > 0) {
      const key = usageModelKey(m.provider, m.model);
      contribution.models[day][key] = (contribution.models[day][key] || 0) + total;
    }
  };
  const finish = (): UsageContributionResult => {
    // Legacy files without a session header: credit one session on the first message day to keep "one file = one session".
    if (sessions === 0) {
      const first = Object.keys(contribution.days).sort()[0];
      if (first) addSession(first);
    }
    return { contribution, errors, sessions, firstDay };
  };
  return { push, finish };
}

/** Aggregate contribution from parsed rows of a single session jsonl (called directly by tests). */
export function usageContributionOfRows(rows: readonly any[], timezone: UsageTimezoneShape = usageTimezone()): UsageContributionResult {
  const agg = usageAggregator(timezone);
  for (const row of rows) agg.push(row);
  return agg.finish();
}

/** Text entry point: identical semantics to usageContributionOfRows, yielding to the event loop periodically. */
export async function usageContributionOfText(text: string, timezone: UsageTimezoneShape = usageTimezone()): Promise<UsageContributionResult> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try { agg.push(JSON.parse(line)); } catch { errors += 1; }
    if (i > 0 && i % USAGE_PARSE_YIELD_LINES === 0) await usageYield();
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

/** File entry point (used by usage scan): streams chunks, splits lines, and aggregates incrementally without loading the whole file.
 *  Line-by-line semantics match usageContributionOfText (skips empty lines, passes \r straight to JSON.parse, handles last line without newline). */
async function usageContributionOfFile(file: string, timezone: UsageTimezoneShape, owners?: Set<string> | null, signal?: AbortSignal): Promise<UsageContributionResult | null> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  let lines = 0;
  let pending = "";
  // Do not assemble a multi-megabyte base64 image just to read the usage
  // fields after it. Drop only whole interior chunks of an unused JSON
  // string. Keep all quotes, escapes, control characters and line ends so
  // JSON.parse still checks the structure and numeric fields unchanged.
  let insidePayload = false;
  let tail = "";
  const continueLine = (part: string) => {
    if (insidePayload && !/["\\\u0000-\u001f]/.test(part)) return;
    const end = tail + part;
    insidePayload = /"(?:data|text|thinking|content)"\s*:\s*"[^"\\\u0000-\u001f]*$/.test(end);
    tail = end.slice(-128);
    pending += part;
  };
  // Preserve legacy headerless logs in Pi's private default directory.
  // In shared directories require the Pi header before reading any messages.
  let header = owners === undefined;
  const feed = (line: string): boolean => {
    if (!line.trim()) return true;
    try {
      const row = JSON.parse(line);
      if (!header) {
        if (row?.type !== "session" || typeof row.id !== "string" || !row.id ||
            typeof row.cwd !== "string" || !path.isAbsolute(row.cwd)) return false;
        if (owners && !owners.has(usageCanonical(row.cwd))) return false;
        header = true;
      }
      agg.push(row);
    } catch {
      if (!header) return false;
      errors += 1;
    }
    return true;
  };
  const stream = fs.createReadStream(file, { signal });
  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of stream) {
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (nl < 0) { continueLine(rest); break; }
        if (!feed(pending + rest.slice(0, nl))) return null;
        pending = "";
        insidePayload = false;
        tail = "";
        rest = rest.slice(nl + 1);
        lines += 1;
        if (lines % USAGE_PARSE_YIELD_LINES === 0) { await usageYield(); signal?.throwIfAborted(); }
      }
    }
    // End of file: flush decoder remainder + final line with no trailing newline.
    pending += decoder.end();
    if (!feed(pending) || !header) return null;
  } finally {
    try { stream.destroy(); } catch {}
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

const usageMergeContribution = (into: UsageContribution, from: UsageContribution): void => {
  for (const [day, bucket] of Object.entries(from.days)) {
    const target = into.days[day] || (into.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 });
    target.sessions += bucket.sessions;
    for (const k of ["total", "input", "output", "cacheRead", "cacheWrite"] as const) target.tokens[k] += bucket.tokens[k];
    target.messages.user += bucket.messages.user;
    target.messages.assistant += bucket.messages.assistant;
  }
  for (const [day, models] of Object.entries(from.models)) {
    const target = into.models[day] || (into.models[day] = {});
    for (const [key, tokens] of Object.entries(models)) target[key] = (target[key] || 0) + tokens;
  }
};

/** Sessions root directory (matches pi: overridable via PI_CODING_AGENT_DIR) */
export function usageSessionsRoot(env: any = process.env): string {
  const custom = String(env?.PI_CODING_AGENT_SESSION_DIR || "").trim();
  if (custom) return settingsAgentDir({ PI_CODING_AGENT_DIR: custom });
  return path.join(settingsAgentDir(env), "sessions");
}

export function usageCachePath(env: any = process.env): string {
  return path.join(settingsAgentDir(env), "usage-days.json");
}

type UsageSources = Pick<ReturnType<typeof piSessionSources>, "tree" | "flat" | "excluded" | "incomplete">;
type UsageFile = { path: string; stat: fs.Stats; owners?: Set<string> | null };
const usageCanonical = (file: string) => caseInsensitivePaths(process.platform) ? path.resolve(file).toLowerCase() : path.resolve(file);
const usageRevision = (st: fs.Stats) => [st.dev, st.ino, st.ctimeMs, st.mtimeMs, st.size].join("/");

// Directory order tends to put the oldest sessions first. Keep the latest
// files even after hitting the cap, with a bounded working set.
async function usageWalkJsonl(sources: UsageSources, limit: number, signal?: AbortSignal) {
  const files: UsageFile[] = [];
  const flat = new Set([...sources.flat.keys()].map(usageCanonical));
  let truncated = sources.incomplete;
  let skipped = 0;
  const trim = () => {
    if (files.length <= limit) return;
    truncated = true;
    files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.path.localeCompare(b.path));
    files.length = limit;
  };
  let slice = performance.now();
  const walk = async (dir: string, owners?: Set<string> | null): Promise<void> => {
    try {
      for await (const entry of await fs.promises.opendir(dir)) {
        if (performance.now() - slice >= 7) { await usageYield(); slice = performance.now(); }
        signal?.throwIfAborted();
        const file = path.join(dir, entry.name);
        if (entry.isDirectory() && owners === undefined) {
          const key = usageCanonical(file);
          if (!sources.excluded.has(key) && !flat.has(key)) await walk(file);
        } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
          try {
            const stat = fs.lstatSync(file);
            if (stat.isFile()) files.push({ path: file, stat, owners });
            else { truncated = true; skipped++; }
          } catch { truncated = true; skipped++; }
          if (files.length >= limit * 2) trim();
        }
      }
    } catch (error: any) {
      signal?.throwIfAborted();
      if (error?.code !== "ENOENT") { truncated = true; skipped++; }
    }
  };
  if (sources.tree && !flat.has(usageCanonical(sources.tree))) await walk(sources.tree);
  for (const [dir, owners] of sources.flat) await walk(dir, owners);
  trim();
  return { files, truncated, skipped };
}

type UsageCacheEntry = UsageContribution & { revision: string; size: number; errors: number };
type UsageCacheFileShape = {
  v: number;
  generatedAt: number;
  timezone: UsageTimezoneShape;
  files: Record<string, UsageCacheEntry>;
};

function validUsageEntry(record: UsageCacheEntry): boolean {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!record || !count(record.errors) || !record.days || !record.models ||
      typeof record.days !== "object" || typeof record.models !== "object") return false;
  for (const [day, row] of Object.entries(record.days)) {
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !row?.messages || !row.tokens ||
        ![row.sessions, row.messages.user, row.messages.assistant, row.tokens.total,
          row.tokens.input, row.tokens.output, row.tokens.cacheRead, row.tokens.cacheWrite].every(count)) return false;
  }
  for (const [day, totals] of Object.entries(record.models)) {
    if (!Object.hasOwn(record.days, day) || !totals || typeof totals !== "object" ||
        Object.entries(totals).some(([key, value]) => !key.includes("/") || !count(value))) return false;
  }
  return true;
}

function usageReadCache(cachePath: string, timezone: UsageTimezoneShape): UsageCacheFileShape | null {
  try {
    const stat = fs.lstatSync(cachePath);
    if (!stat.isFile() || stat.size > USAGE_CACHE_MAX_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!raw || raw.v !== USAGE_CACHE_VERSION) return null;
    if (!raw.timezone || raw.timezone.id !== timezone.id || Number(raw.timezone.offsetMinutes) !== timezone.offsetMinutes) return null;
    if (!raw.files || typeof raw.files !== "object" || Array.isArray(raw.files)) return null;
    if (Object.keys(raw.files).length > USAGE_CACHE_MAX_FILES) return null;
    return raw as UsageCacheFileShape;
  } catch { return null; }
}

// Keep expensive files first within both limits. An oversized entry
// should not evict the entire cache or make the next refresh reject it.
function usageWriteCache(cachePath: string, cache: UsageCacheFileShape): void {
  const tmp = cachePath + "." + crypto.randomUUID() + ".tmp";
  try {
    const files: UsageCacheFileShape["files"] = {};
    const output = { ...cache, files };
    let bytes = Buffer.byteLength(JSON.stringify(output));
    let count = 0;
    const entries = Object.entries(cache.files).sort((a, b) => b[1].size - a[1].size);
    for (const [key, record] of entries) {
      const length = Buffer.byteLength(JSON.stringify(record)) + key.length + 4;
      if (bytes + length > USAGE_CACHE_MAX_BYTES) continue;
      files[key] = record;
      bytes += length;
      if (++count === USAGE_CACHE_MAX_FILES) break;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(output), { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, cachePath);
  } catch (e: any) { try { log("usage cache write failed (ignored):", e?.code); } catch {} }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

/**
 * Whether a local day counts as active (any session / user message / assistant reply).
 * Must match summary.totals.activeDays and streaks: session headers only appear on the start day,
 * so subsequent days with messages and no new session still count as active (otherwise streaks break).
 */
function usageDayIsActive(bucket: { sessions: number; messages: { user: number; assistant: number } }): boolean {
  return bucket.sessions > 0 || bucket.messages.user > 0 || bucket.messages.assistant > 0;
}

/** Build a snapshot from merged daily contributions (30-day totals + all-time streak/peaks + 30-day model breakdown). */
export function usageSnapshotFromContributions(
  merged: UsageContribution,
  meta: { files: number; parsedFiles: number; cacheHitFiles: number; skippedFiles: number; errors: number; truncated: boolean; scanMs: number; cacheHit: boolean; generatedFrom: "incremental" | "full"; timezone: UsageTimezoneShape; deviceId?: string; now: number; daysCapped?: boolean },
): any {
  const allDates = Object.keys(merged.days).sort();
  let truncated = meta.truncated;
  let dates = allDates;
  if (dates.length > USAGE_DAYS_MAX) { dates = dates.slice(dates.length - USAGE_DAYS_MAX); truncated = true; }
  const today = usageTodayKey(meta.now);
  const windowStart = usageAddDays(today, -(USAGE_MODELS_WINDOW_DAYS - 1));
  const days: UsageDayShape[] = [];
  const totals = { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 };
  let allTimeActive = 0;
  const modelsWindow: Record<string, number> = {};
  for (const date of dates) {
    const bucket = merged.days[date];
    days.push({ date, tokens: { ...bucket.tokens }, messages: { ...bucket.messages }, sessions: bucket.sessions });
    if (date >= windowStart) {
      totals.tokens += bucket.tokens.total;
      totals.messagesUser += bucket.messages.user;
      totals.messagesAssistant += bucket.messages.assistant;
      totals.sessions += bucket.sessions;
      if (usageDayIsActive(bucket)) totals.activeDays += 1;
      for (const [key, tokens] of Object.entries(merged.models[date] || {})) modelsWindow[key] = (modelsWindow[key] || 0) + tokens;
    }
    if (bucket.sessions > 0) allTimeActive += 1;
  }
  // Streaks: longest across the full window; current counts backward from today (or yesterday if today has no activity).
  const activeSet = new Set(dates.filter((d) => usageDayIsActive(merged.days[d])));
  let longest = 0, run = 0, prev = "";
  for (const date of [...activeSet].sort()) {
    run = prev && usageAddDays(prev, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = date;
  }
  let current = 0;
  let cursor = activeSet.has(today) ? today : usageAddDays(today, -1);
  while (activeSet.has(cursor)) { current += 1; cursor = usageAddDays(cursor, -1); }
  // Peaks (within the snapshot window): tokens = daily totalTokens peak; messages = daily user message peak (excluding assistant).
  let peakTokens: UsagePeakShape = null, peakMessages: UsagePeakShape = null;
  for (const day of days) {
    if (!peakTokens || day.tokens.total > peakTokens.value) peakTokens = { date: day.date, value: day.tokens.total };
    if (!peakMessages || day.messages.user > peakMessages.value) peakMessages = { date: day.date, value: day.messages.user };
  }
  const models: UsageModelSliceShape[] = Object.entries(modelsWindow)
    .map(([key, tokens]) => ({ ...usageModelParts(key), tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
    .slice(0, USAGE_MODELS_MAX);
  const snapshot = {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: meta.now,
    ...(meta.deviceId ? { deviceId: meta.deviceId } : null),
    timezone: meta.timezone,
    range: { firstDay: dates.length ? dates[0] : null, lastDay: dates.length ? dates[dates.length - 1] : null, days: days.length },
    days,
    summary: {
      totals,
      streaks: { current, longest },
      peaks: { tokens: peakTokens, messages: peakMessages },
      models,
      modelsWindowDays: USAGE_MODELS_WINDOW_DAYS,
    },
    coverage: {
      files: meta.files, parsedFiles: meta.parsedFiles, cacheHitFiles: meta.cacheHitFiles, skippedFiles: meta.skippedFiles,
      truncated, errors: meta.errors, scanMs: meta.scanMs, source: "pi-sessions",
    },
    cache: { hit: meta.cacheHit, generatedFrom: meta.generatedFrom },
  };
  return snapshot;
}

/**
 * Scan and aggregate (called when the extension receives usage_refresh, or directly by tests).
 * Returns a snapshot and diagnostics. An explicit abort rejects instead of publishing partial counts.
 */
export async function usageScanSnapshot(options: any = {}): Promise<any> {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  const root = String(options.sessionRoot || usageSessionsRoot());
  const cachePath = String(options.cachePath || usageCachePath());
  const maxFiles = Math.min(USAGE_MAX_FILES, Math.max(1, Math.floor(Number(options.maxFiles) || USAGE_MAX_FILES)));
  const maxFileBytes = Number(options.maxFileBytes) || USAGE_MAX_FILE_BYTES;
  const useCache = options.useCache !== false;
  const signal: AbortSignal | undefined = options.signal;
  signal?.throwIfAborted();
  const started = Date.now();
  const merged: UsageContribution = { days: {}, models: {} };
  const filesMeta: UsageCacheFileShape["files"] = {};
  let files = 0, parsedFiles = 0, cacheHitFiles = 0, skippedFiles = 0, errors = 0, truncated = false;
  try {
    const sources: UsageSources = options.sources || { tree: root, flat: new Map(), excluded: new Set(), incomplete: false };
    const walk = await usageWalkJsonl(sources, maxFiles, signal);
    signal?.throwIfAborted();
    truncated = walk.truncated;
    skippedFiles = walk.skipped;
    files = walk.files.length;
    const cache = useCache ? usageReadCache(cachePath, timezone) : null;
    const cacheHit = !!cache;
    let slice = performance.now();
    for (const { path: file, stat, owners } of walk.files) {
      if (performance.now() - slice >= 7) { await usageYield(); slice = performance.now(); }
      signal?.throwIfAborted();
      if (stat.size > maxFileBytes) { skippedFiles++; truncated = true; continue; }
      // The path and folder policy remain local. Changing a root or the
      // authorized projects must not reuse another directory's statistics.
      const key = crypto.createHash("sha256").update(JSON.stringify([file, owners ? [...owners].sort() : owners === null])).digest("hex");
      const revision = usageRevision(stat);
      const cached = cache?.files[key];
      if (cached && cached.revision === revision && validUsageEntry(cached)) {
        cacheHitFiles++;
        errors += cached.errors;
        usageMergeContribution(merged, cached);
        filesMeta[key] = cached;
        continue;
      }
      let parsed;
      try {
        parsed = await usageContributionOfFile(file, timezone, owners, signal);
        if (!parsed) { files--; continue; }
        if (usageRevision(fs.lstatSync(file)) !== revision) { skippedFiles++; truncated = true; continue; }
      } catch { signal?.throwIfAborted(); skippedFiles++; truncated = true; continue; }
      parsedFiles++;
      errors += parsed.errors;
      usageMergeContribution(merged, parsed.contribution);
      filesMeta[key] = { revision, size: stat.size, errors: parsed.errors, ...parsed.contribution };
    }
    signal?.throwIfAborted();
    if (useCache) {
      usageWriteCache(cachePath, { v: USAGE_CACHE_VERSION, generatedAt: now, timezone, files: filesMeta });
    }
    const snapshot = usageSnapshotFromContributions(merged, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated,
      scanMs: Date.now() - started, cacheHit, generatedFrom: cacheHit ? "incremental" : "full",
      timezone, deviceId: options.deviceId, now,
    });
    return { snapshot, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated, scanMs: Date.now() - started, cacheHit } };
  } catch (e: any) {
    signal?.throwIfAborted();
    try { log("usage scan failed (returning empty snapshot):", e?.message); } catch {}
    const empty = usageSnapshotFromContributions({ days: {}, models: {} }, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated,
      scanMs: Date.now() - started, cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
    });
    return { snapshot: empty, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated, scanMs: Date.now() - started, cacheHit: false } };
  }
}

/** Empty snapshot (same shape as shared piUsageEmptySnapshot; used for relay fallback / no data). */
export function usageEmptySnapshot(options: any = {}): any {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  return usageSnapshotFromContributions({ days: {}, models: {} }, {
    files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0, errors: 0, truncated: false, scanMs: 0,
    cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
  });
}
