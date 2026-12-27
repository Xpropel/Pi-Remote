import { RemoteError, remoteErrorCode } from "./constants";
import { canShareSession, checkSessionBinding } from "./session-files";
import { log } from "./diag";
import { redactDiagnosticText } from "./diagnostic-text";

type TokenCount = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
type SessionTotals = {
  linear: boolean;
  counts: { userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number };
  usage: {
    tokens: TokenCount;
    cost: number;
    usageByKind: Record<string, { count: number; tokens: TokenCount; cost: number }>;
    costByModel: Record<string, number>;
  };
};
type Accounting = {
  totals: SessionTotals;
  count: number;
  first: WeakRef<object>;
  last: WeakRef<object>;
};
type Reading = {
  room: string;
  gen: number;
  manager: WeakRef<object>;
  count: number;
  leaf: WeakRef<object>;
  messages?: number;
  accounting?: Accounting;
  context?: { model: WeakRef<object>; window: number; provider: string; id: string; usage: any };
};

// Pi 1.10 documents the session as append-only. Keep numbers and weak
// identity checks, never the manager, messages, or provider credentials.
const currentReadings = new WeakMap<object, Reading>();
const usageRequests = new WeakMap<object, { timer: NodeJS.Immediate; room: string; gen: number; socket: any }>();

export function resetLiveUsage(bridge: any) {
  const pending = usageRequests.get(bridge);
  if (pending) clearImmediate(pending.timer);
  usageRequests.delete(bridge);
  currentReadings.delete(bridge);
}

function liveReading(bridge: any, manager: any): Reading | undefined {
  if (!bridge.roomId || !manager || typeof manager.getSessionId !== "function") return;
  const room = manager.getSessionId();
  if (room !== bridge.roomId) throw new RemoteError("session_switched");
  if (typeof manager.getEntryCount !== "function" || typeof manager.getLeafEntry !== "function") return;
  const count = manager.getEntryCount();
  const leaf = manager.getLeafEntry();
  if (!Number.isSafeInteger(count) || count < 1 || !leaf || typeof leaf !== "object" || !leaf.id) return;
  const prior = currentReadings.get(bridge);
  const same = prior && prior.room === room && prior.gen === bridge.gen && prior.manager.deref() === manager;
  if (same && prior.count === count && prior.leaf.deref() === leaf) return prior;
  const next: Reading = {
    room, gen: bridge.gen, manager: new WeakRef(manager), count, leaf: new WeakRef(leaf),
    accounting: same && count > prior.count ? prior.accounting : undefined,
  };
  currentReadings.set(bridge, next);
  return next;
}

const usageTokens = (): TokenCount => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

function liveLabel(value: unknown, max: number, fallback = "?"): string {
  if (!value || typeof value !== "string" || value.length > max || value.includes("://") ||
      Object.hasOwn(Object.prototype, value) || !/^[A-Za-z0-9_.:+/@~-]+$/.test(value) ||
      /^(?:(?:[a-z]:|~|\.{1,2})?[\\/]|file:)/i.test(value) || redactDiagnosticText(value) !== value) return fallback;
  return value;
}

const tokenUnits = (n: any) => Number.isSafeInteger(n) && n > 0 ? n : 0;
const sumUnits = (a: number, b: number) => Math.min(a + b, Number.MAX_SAFE_INTEGER);

function liveTokens(to: TokenCount, usage: any) {
  const input = tokenUnits(usage.input), output = tokenUnits(usage.output);
  const read = tokenUnits(usage.cacheRead), write = tokenUnits(usage.cacheWrite);
  to.input = sumUnits(to.input, input);
  to.output = sumUnits(to.output, output);
  to.cacheRead = sumUnits(to.cacheRead, read);
  to.cacheWrite = sumUnits(to.cacheWrite, write);
  // Pi's RPC and footer total the four components. Generated summaries
  // and cache-warming entries need not carry a separate totalTokens.
  const totalOnly = usage.input == null && usage.output == null && usage.cacheRead == null && usage.cacheWrite == null;
  to.total = sumUnits(to.total, totalOnly ? tokenUnits(usage.totalTokens) : input + output + read + write);
}

function foldLiveEntries(entries: any[], prior?: Accounting): SessionTotals {
  // A previous reply may still be held by a caller. Extend a small copy
  // instead of mutating it, and never scan prior message bodies again.
  const totals: SessionTotals = prior ? structuredClone(prior.totals) : {
    linear: true,
    counts: { userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0 },
    usage: { tokens: usageTokens(), cost: 0, usageByKind: {}, costByModel: {} },
  };
  const { counts, usage } = totals;
  const kinds = usage.usageByKind, models = usage.costByModel;
  let kindCount = Object.keys(kinds).length, modelCount = Object.keys(models).length;
  let lastProvider: string, lastModel: string, lastKey: string;
  const costModel = (provider: unknown, model: unknown) => {
    if (!lastKey || provider !== lastProvider || model !== lastModel) {
      lastProvider = liveLabel(provider, 200);
      lastModel = liveLabel(model, 512);
      lastKey = lastProvider + "/" + lastModel;
    }
    return lastKey;
  };
  for (let i = prior?.count ?? 0; i < entries.length; i++) {
    const e = entries[i];
    // On a single unbranched history the active count is already
    // available. A tree still uses Pi's actual active branch when asked.
    if (totals.linear && (!e?.id || e.parentId !== (i ? entries[i - 1].id : null) ||
        typeof e.role === "string" || (e.type === "message" && typeof e.message?.role !== "string"))) totals.linear = false;
    if (!e || typeof e !== "object") continue;
    let item, kind, model;
    if (e.type === "message" && e.message) {
      const m = e.message;
      counts.totalMessages++;
      if (m.role === "user") counts.userMessages++;
      else if (m.role === "assistant") {
        counts.assistantMessages++;
        if (Array.isArray(m.content)) for (const block of m.content) if (block?.type === "toolCall") counts.toolCalls++;
        item = m.usage;
        if (item) model = costModel(m.provider || e.provider, m.responseModel || m.model || m.modelId);
      } else if (m.role === "toolResult") {
        counts.toolResults++;
        item = m.usage;
      }
    } else if (e.type === "usage") {
      item = e.usage;
      kind = liveLabel(e.kind, 80, "unknown");
      model = costModel(e.provider, e.model || e.modelId);
    } else if (e.type === "compaction" || e.type === "branch_summary") {
      item = e.usage;
      kind = e.type;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    liveTokens(usage.tokens, item);
    const cost = Number.isFinite(item.cost?.total) && item.cost.total > 0 ? item.cost.total : 0;
    usage.cost = Math.min(Number.MAX_VALUE, usage.cost + cost);
    if (kind) {
      if (!Object.hasOwn(kinds, kind)) {
        if (kindCount >= 63) kind = "unknown";
        if (!Object.hasOwn(kinds, kind)) {
          kinds[kind] = { count: 0, tokens: usageTokens(), cost: 0 };
          kindCount++;
        }
      }
      const slot = kinds[kind];
      slot.count++;
      liveTokens(slot.tokens, item);
      slot.cost = Math.min(Number.MAX_VALUE, slot.cost + cost);
    }
    model ??= "Tools/summaries";
    if (!Object.hasOwn(models, model)) {
      if (modelCount >= 127) model = "?/?";
      if (!Object.hasOwn(models, model)) { models[model] = 0; modelCount++; }
    }
    models[model] = Math.min(Number.MAX_VALUE, models[model] + cost);
  }
  return totals;
}

function liveTotals(manager: any, reading?: Reading) {
  const previous = reading?.accounting;
  if (previous && previous.count === reading?.count) return previous.totals;
  const entries = manager?.getEntries?.() || [];
  // getEntries is a shallow copy in append order, even across branches.
  // A reset, replacement or ambiguous entry count invalidates the prefix.
  const reliable = !!reading && entries.length === reading.count && !!entries[0]?.id && !!entries.at(-1)?.id;
  const extend = reliable && previous && entries.length > previous.count &&
    previous.first.deref() === entries[0] && previous.last.deref() === entries[previous.count - 1];
  const totals = foldLiveEntries(entries, extend ? previous : undefined);
  if (reliable) {
    if (totals.linear && reading.leaf.deref() === entries.at(-1)) reading.messages = totals.counts.totalMessages;
    reading.accounting = {
      totals, count: entries.length, first: new WeakRef(entries[0]), last: new WeakRef(entries.at(-1)),
    };
  }
  return totals;
}

export function liveMessageCount(bridge: any, manager: any): number | null {
  if (typeof manager?.getBranch !== "function") return null;
  const reading = liveReading(bridge, manager);
  if (reading?.messages !== undefined) return reading.messages;
  let count = 0;
  for (const entry of manager.getBranch() || []) {
    if ((entry?.type === "message" && typeof entry.message?.role === "string") || typeof entry?.role === "string") count++;
  }
  if (reading) reading.messages = count;
  return count;
}

function contextReading(ctx: any, reading?: Reading) {
  if (typeof ctx?.getContextUsage !== "function") return null;
  const model = ctx.model;
  const cached = reading?.context;
  if (cached && model && cached.model.deref() === model && cached.window === model.contextWindow &&
      cached.id === model.id && cached.provider === model.provider) return cached.usage;
  const raw = ctx.getContextUsage();
  if (!raw || !Number.isFinite(raw.contextWindow) || raw.contextWindow <= 0) return null;
  const count = (n: any) => Number.isFinite(n) && n >= 0 ? n : null;
  const usage = { tokens: count(raw.tokens), contextWindow: raw.contextWindow, percent: count(raw.percent) };
  if (reading && model && typeof model === "object") {
    reading.context = { model: new WeakRef(model), id: model.id, window: model.contextWindow, provider: model.provider, usage };
  }
  return usage;
}

export function liveContextUsage(bridge: any) {
  const context = contextReading(bridge.ctx, liveReading(bridge, bridge.ctx?.sessionManager));
  return context ? { ...context } : null;
}

export function liveSessionUsage(bridge: any, withCounts: boolean) {
  const manager = bridge.ctx?.sessionManager;
  const reading = liveReading(bridge, manager);
  const { counts, usage } = liveTotals(manager, reading);
  let contextUsage;
  try { contextUsage = contextReading(bridge.ctx, reading); } catch {}
  return {
    ...(withCounts && {
      sessionId: manager?.getSessionId?.() ?? manager?.sessionId ?? null,
      sessionFile: manager?.getSessionFile?.() ?? manager?.sessionFile ?? null,
      ...counts,
    }),
    ...structuredClone(usage),
    ...(contextUsage && { contextUsage: { ...contextUsage } }),
  };
}

// The extension's message_end hook fires before Pi commits that message.
// Read once on the next event-loop turn, after the write and after the
// first snapshot has had a chance to leave. No idle work or polling.
export function requestLiveUsage(bridge: any) {
  const { roomId: room, ws: socket, gen } = bridge;
  if (!room || !bridge.authed || bridge.shareBlocked || bridge.confirmedRoom !== room ||
      (bridge.keyState && bridge.keyState.stage !== "ready")) return;
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.afterUsage = true;
    return;
  }
  const pending = usageRequests.get(bridge);
  if (pending && pending.room === room && pending.gen === gen && pending.socket === socket) return;
  if (pending) clearImmediate(pending.timer);
  const timer = setImmediate(() => {
    usageRequests.delete(bridge);
    if (!bridge.authed || bridge.closing || bridge.ws !== socket || bridge.roomId !== room ||
        bridge.confirmedRoom !== room || bridge.gen !== gen || bridge.shareBlocked ||
        (bridge.keyState && bridge.keyState.stage !== "ready")) return;
    if (bridge.pendingImageAddress) {
      bridge.pendingImageAddress.afterUsage = true;
      return;
    }
    try {
      if (!checkSessionBinding(bridge) || !canShareSession(bridge)) return;
      const usage = bridge.buildUsage();
      const payload = JSON.stringify(usage);
      if (payload === bridge._lastUsagePayload) return;
      if (bridge.send({ type: "usage", room, usage })) bridge._lastUsagePayload = payload;
    } catch (e) {
      log("Usage update failed:", remoteErrorCode(e));
    }
  });
  timer.unref?.();
  usageRequests.set(bridge, { room, socket, gen, timer });
}
