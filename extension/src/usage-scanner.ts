import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { StringDecoder } from "node:string_decoder";
import { log } from "./diag";

/* ================================================================================================
 * P10「使用活动」聚合（usage.activity.v1）
 *
 * 数据源：本机 pi 会话日志 `PI_CODING_AGENT_DIR|~/.pi/agent` + `/sessions/<project>/<session>.jsonl`（一个会话一个文件）。
 * 只读、只上聚合计数：**不读/不传 cost，不带正文/标题/cwd**；relay 侧缓存聚合快照（见 p10-usage-data-plan.md）。
 * 增量缓存：`<agentDir>/usage-days.json`（按文件 mtime+size 命中；时区/版本变化全量重扫）。
 * 本扩展单文件安装 → 类型镜像 ui/src/pi/usage/types.ts，由 test/usage-contract.test.mjs 防漂移。
 * ============================================================================================== */

export const USAGE_ACTIVITY_VERSION = "usage.activity.v1";

export const USAGE_CACHE_VERSION = 1;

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
  /** date -> modelKey -> tokens（只保留近 USAGE_DAYS_MAX 天，供 30 天分布合并） */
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

/** 设备本地时区（IANA + 采样偏移；分天按本地时区） */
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
 * 增量聚合器：逐行 push，不在内存里攒整份 rows/文件文本。
 * 口径：message.role=user/assistant 才计消息；assistant.usage 计 token；session header 计会话日；
 * 其他条目（system/toolResult/model_change/compaction/branchSummary/custom…）忽略。
 * usageContributionOfRows / usageContributionOfText / usageContributionOfFile 共用这一份实现。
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
    // 没有 session header 的旧文件：首个消息日补记一个会话，保证"一个文件 = 一个会话"口径
    if (sessions === 0) {
      const first = Object.keys(contribution.days).sort()[0];
      if (first) addSession(first);
    }
    return { contribution, errors, sessions, firstDay };
  };
  return { push, finish };
}

/** 解析单个会话 jsonl 文本的聚合贡献（测试直调；内部按行喂增量聚合器）。 */
export function usageContributionOfRows(rows: readonly any[], timezone: UsageTimezoneShape = usageTimezone()): UsageContributionResult {
  const agg = usageAggregator(timezone);
  for (const row of rows) agg.push(row);
  return agg.finish();
}

/** 文本入口：行为与 usageContributionOfRows 完全一致；每解析若干行让出一次事件循环。 */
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

/** 文件入口（usage 扫描用）：按块流式切行并增量聚合，不再把整份会话文件读成 string + rows。
 *  逐行语义与 usageContributionOfText 一致（含空行跳过、\r 原样交给 JSON.parse、末行无换行照常解析）。 */
async function usageContributionOfFile(file: string, timezone: UsageTimezoneShape = usageTimezone()): Promise<UsageContributionResult> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  let lines = 0;
  let pending = "";
  const feed = (line: string): void => {
    if (!line) return;
    try { agg.push(JSON.parse(line)); } catch { errors += 1; }
  };
  const stream = fs.createReadStream(file);
  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of stream) {
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (nl < 0) { pending += rest; break; }
        feed(pending + rest.slice(0, nl));
        pending = "";
        rest = rest.slice(nl + 1);
        lines += 1;
        if (lines % USAGE_PARSE_YIELD_LINES === 0) await usageYield();
      }
    }
    // 文件末尾：解码器残余 + 没有换行收尾的最后一行
    pending += decoder.end();
    feed(pending);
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

/** 会话根目录（与 pi 本体一致：PI_CODING_AGENT_DIR 可覆盖） */
export function usageSessionsRoot(env: any = process.env): string {
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "sessions");
}

export function usageCachePath(env: any = process.env): string {
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "usage-days.json");
}

function usageWalkJsonl(root: string, maxFiles: number): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  // 只有真的还有下一个 .jsonl 没装下才标 truncated：旧实现在文件数达到上限后，
  // 只要同目录还剩任意条目（日志/子目录等非 jsonl）就误标「遍历超限」。
  const walk = (dir: string): boolean => {
    let entries: any[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(p)) return true;
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (files.length >= maxFiles) { truncated = true; return true; }
        files.push(p);
      }
    }
    return false;
  };
  walk(root);
  return { files, truncated };
}

type UsageCacheFileShape = {
  v: number;
  generatedAt: number;
  timezone: UsageTimezoneShape;
  files: Record<string, { mtimeMs: number; size: number; days: UsageContribution["days"]; models: UsageContribution["models"] }>;
};

function usageReadCache(cachePath: string, timezone: UsageTimezoneShape): UsageCacheFileShape | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!raw || raw.v !== USAGE_CACHE_VERSION) return null;
    if (!raw.timezone || raw.timezone.id !== timezone.id || Number(raw.timezone.offsetMinutes) !== timezone.offsetMinutes) return null;
    if (!raw.files || typeof raw.files !== "object") return null;
    if (Object.keys(raw.files).length > USAGE_CACHE_MAX_FILES) return null;
    return raw as UsageCacheFileShape;
  } catch { return null; }
}

function usageWriteCache(cachePath: string, cache: UsageCacheFileShape): void {
  try {
    const json = JSON.stringify(cache);
    if (Buffer.byteLength(json, "utf8") > USAGE_CACHE_MAX_BYTES) {
      // 太大就只留 fingerprint（下次全量重扫），避免缓存无限膨胀
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const slim = { v: USAGE_CACHE_VERSION, generatedAt: cache.generatedAt, timezone: cache.timezone, files: {} as any };
      const tmp = `${cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(slim), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, cachePath);
      return;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch (e: any) { try { log("usage 缓存写入失败（忽略）:", e?.message); } catch {} }
}

/**
 * 某本地日是否「活跃」：有任意活动（会话 / 用户消息 / assistant 回复）。
 * 口径必须与 summary.totals.activeDays、streak 完全一致——真实数据里会话 header 只落在开始日，
 * 后续几天"只有消息、没有新会话"也是活跃日；只按 sessions>0 会把连续 streak 切断（R9 bug）。
 */
function usageDayIsActive(bucket: { sessions: number; messages: { user: number; assistant: number } }): boolean {
  return bucket.sessions > 0 || bucket.messages.user > 0 || bucket.messages.assistant > 0;
}

/** 由合并后的日数据生成快照（近 30 天 totals + 全期 streak/峰值 + 近 30 天模型分布） */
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
  // streak：全期最长；current 以今天（无今天数据则昨天）为准往回数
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
  // peaks（快照覆盖窗口内）：tokens = 单日 totalTokens 峰；messages = 单日 **user 消息数**峰（不叠加 assistant）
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
 * 扫描 + 聚合（extension 收到 usage_refresh 时调用；也可被测试直接调用）。
 * @returns snapshot（usage.activity.v1）与诊断信息；永不抛出（出错回空快照 + errors 计数）。
 */
export async function usageScanSnapshot(options: any = {}): Promise<any> {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  const root = String(options.sessionRoot || usageSessionsRoot());
  const cachePath = String(options.cachePath || usageCachePath());
  const maxFiles = Number(options.maxFiles) || USAGE_MAX_FILES;
  const maxFileBytes = Number(options.maxFileBytes) || USAGE_MAX_FILE_BYTES;
  const useCache = options.useCache !== false;
  const started = Date.now();
  const merged: UsageContribution = { days: {}, models: {} };
  const filesMeta: Record<string, any> = {};
  let files = 0, parsedFiles = 0, cacheHitFiles = 0, skippedFiles = 0, errors = 0, truncated = false;
  try {
    const walk = usageWalkJsonl(root, maxFiles);
    truncated = walk.truncated;
    files = walk.files.length;
    const cache = useCache ? usageReadCache(cachePath, timezone) : null;
    const cacheHit = !!cache;
    for (const file of walk.files) {
      const rel = path.relative(root, file);
      let st: any;
      try { st = fs.statSync(file); } catch { skippedFiles += 1; continue; }
      if (!st.isFile()) continue;
      // 超过单文件上限仍跳过（避免一次刷新被超大文件拖死），但必须让 coverage.truncated 诚实：
      // 旧实现只 +skippedFiles、truncated 仍为 false，等于把整份会话静默漏掉。
      if (st.size > maxFileBytes) { skippedFiles += 1; truncated = true; continue; }
      const cached = cache && cache.files[rel];
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        cacheHitFiles += 1;
        usageMergeContribution(merged, { days: cached.days, models: cached.models });
        filesMeta[rel] = { mtimeMs: st.mtimeMs, size: st.size, days: cached.days, models: cached.models };
        continue;
      }
      parsedFiles += 1;
      let parsed: any;
      try {
        // 流式解析：大文件不再先 readFileSync 成整份 string 再 split/rows（低-1 内存尖峰）。
        parsed = await usageContributionOfFile(file, timezone);
      } catch { skippedFiles += 1; continue; }
      errors += parsed.errors;
      usageMergeContribution(merged, parsed.contribution);
      filesMeta[rel] = { mtimeMs: st.mtimeMs, size: st.size, days: parsed.contribution.days, models: parsed.contribution.models };
    }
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
    try { log("usage 扫描失败（回空快照）:", e?.message); } catch {}
    const empty = usageSnapshotFromContributions({ days: {}, models: {} }, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated,
      scanMs: Date.now() - started, cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
    });
    return { snapshot: empty, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated, scanMs: Date.now() - started, cacheHit: false } };
  }
}

/** 空快照（与 shared 的 piUsageEmptySnapshot 同形状；relay 降级/无数据用） */
export function usageEmptySnapshot(options: any = {}): any {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  return usageSnapshotFromContributions({ days: {}, models: {} }, {
    files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0, errors: 0, truncated: false, scanMs: 0,
    cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
  });
}
