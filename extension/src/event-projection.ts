import { redactDiagText } from "./diag";
import { compactHistoryMessage } from "./message-view";
import * as crypto from "node:crypto";
import { FORWARD_RAW, FRAME_MAX_BYTES, HEAVY_FIELD_CHARS, IMAGE_MAX_CHARS, PARTIAL_TAIL_CHARS, PROTOCOL } from "./constants";
import { dialogText } from "./dialog-approval";

/** Official wire shape of a pi Model object (rpc-commands.md §Model object) plus modelId alias
 *  (existing contract is {provider, modelId, name}; the alias supports both conventions). */
export function toModel(m: any): any {
  if (!m) return null;
  const out: any = {
    id: m.id,
    name: m.name,
    api: m.api,
    provider: m.provider,
    reasoning: m.reasoning,
    input: m.input,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
    type: m.type,
    modelId: m.modelId || m.id,
  };
  if (typeof m.fast === "boolean") out.fast = m.fast;
  if (typeof m.serviceTier === "string" && m.serviceTier) out.serviceTier = m.serviceTier;
  return out;
}

/** Fallback baseline thinking levels when no model is selected (excludes opt-in xhigh/max). */
const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

/** Full list of pi thinking levels. xhigh/max are kept only when thinkingLevelMap defines a non-undefined entry. */
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Available thinking levels for the current model.
 *  Non-empty thinkingLevels are returned as-is; without a model, returns the five base levels.
 *  With a model but no array: reasoning===false yields ["off"]; otherwise filters by thinkingLevelMap
 *  (null entries dropped; xhigh/max require the key to not be undefined). */
export function availableThinkingLevels(model: any): string[] {
  if (model && Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) return model.thinkingLevels;
  if (!model) return BASE_THINKING_LEVELS.slice();
  if (model.reasoning === false) return ["off"];
  const map = model.thinkingLevelMap;
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Slim message_update: SDK events carry a cumulative message snapshot and assistantMessageEvent.partial;
 * keep only {type, usage, assistantMessageEvent(without partial)} on the wire (matches the official JSON stream).
 */
/** Allowlisted projection for notification hooks (used by _forwardNow): passes only safe fields. */
const SAFE_RESP_HEADERS = /^(x-ratelimit|x-rate-limit|retry-after|x-request-id|x-should-retry|anthropic-ratelimit|openai-processing|cf-ray|server-timing)/i;

export const NOTIFY_PROJECTED = new Set(["after_provider_response", "session_before_compact", "ui_prompt_start", "ui_prompt_end"]);

export function projectNotifyEvent(event: any): any {
  try {
    if (event.type === "after_provider_response") {
      const out: any = { type: event.type, status: event.status ?? null };
      const h = event.headers;
      if (h && typeof h === "object") {
        const keep: any = {};
        for (const [k, v] of Object.entries(h)) {
          if (SAFE_RESP_HEADERS.test(k)) keep[k] = typeof v === "string" ? v.slice(0, 200) : v;
        }
        if (Object.keys(keep).length) out.headers = keep;
      }
      return out;
    }
    if (event.type === "session_before_compact") {
      // Exclude signal, branchEntries, and full preparation (non-serializable / large / sensitive).
      // Keep only counts and effective thresholds (settings match the terminal /compact panel).
      const p: any = event.preparation || {};
      const out: any = { type: event.type, reason: event.reason ?? null, willRetry: !!event.willRetry };
      if (p.firstKeptEntryId) out.firstKeptEntryId = String(p.firstKeptEntryId);
      if (typeof p.isSplitTurn === "boolean") out.isSplitTurn = p.isSplitTurn;
      if (typeof p.tokensBefore === "number") out.tokensBefore = p.tokensBefore;
      if (p.settings && typeof p.settings === "object") {
        out.settings = { enabled: p.settings.enabled ?? null, reserveTokens: p.settings.reserveTokens ?? null, keepRecentTokens: p.settings.keepRecentTokens ?? null };
      }
      if (p.fileOps && typeof p.fileOps === "object") {
        out.fileOps = { readFiles: Array.isArray(p.fileOps.readFiles) ? p.fileOps.readFiles.length : 0, modifiedFiles: Array.isArray(p.fileOps.modifiedFiles) ? p.fileOps.modifiedFiles.length : 0 };
      }
      if (Array.isArray(p.messagesToSummarize)) out.messagesToSummarize = p.messagesToSummarize.length;
      if (event.customInstructions) out.customInstructions = String(event.customInstructions).slice(0, 500);
      return out;
    }
    if (event.type === "ui_prompt_start" || event.type === "ui_prompt_end") {
      return { type: event.type, reason: event.reason ?? "ui_prompt", kind: event.kind ?? null, title: dialogText(event.title, PROTOCOL.limits.dialogTitleMax) };
    }
  } catch {}
  return null;
}

// Provider failures can echo headers or signed URLs. Filter only the
// diagnostic fields on the wire copy. Never rewrite Pi's session objects,
// user text, model output, or tool data.
function providerDiagnostics(value: any): any {
  if (!value || typeof value !== "object" ||
      (value.errorMessage == null && value.finalError == null)) return value;
  let out = value;
  for (const key of ["errorMessage", "finalError"]) {
    const field = value[key];
    if (field == null) continue;
    const text = typeof field === "string" ? redactDiagText(field) : "Provider error";
    if (field !== text) {
      if (out === value) out = { ...value };
      out[key] = text;
    }
  }
  return out;
}

function projectedAssistant(message: any): any {
  return message?.role === "assistant" ? providerDiagnostics(message) : message;
}

function projectedEntry(entry: any): any {
  if (entry?.type !== "message") return entry;
  const message = projectedAssistant(entry.message);
  return message === entry.message ? entry : { ...entry, message };
}

function stripPartial(event: any): any {
  if (!event || event.type !== "message_update" || !event.assistantMessageEvent) return event;
  const ame = event.assistantMessageEvent;
  const cleanAme: any = {};
  for (const k of Object.keys(ame)) {
    if (k !== "partial") cleanAme[k] = ame[k];
  }
  if (ame.type === "error") {
    if (typeof ame.error === "string") cleanAme.error = redactDiagText(ame.error);
    else if (ame.error) cleanAme.error = providerDiagnostics(ame.error);
  }
  if (ame.type === "done" && ame.message) cleanAme.message = projectedAssistant(ame.message);
  return { type: "message_update", usage: event.usage, assistantMessageEvent: cleanAme };
}

/** Extract messages from getBranch() entries (shaped as {type:"message", message:AgentMessage}). */
export function extractMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && typeof e.message.role === "string") out.push(e.message);
    else if (typeof e.role === "string") out.push(e); // Fallback: some paths supply the message directly.
  }
  return out;
}

function entryTime(t: any): number {
  const n = typeof t === "number" ? t : new Date(t).getTime();
  return Number.isFinite(n) ? n : 0;
}

/** Mirrored message sequence = all entries along the current branch, converted like pi's sessionEntryToContextMessages:
 *  message as-is; custom_message -> role:"custom"; branch_summary -> branchSummary; compaction -> compactionSummary.
 *  Taking only type:"message" drops custom messages (remote bash output) and summaries that still arrive live via message_end,
 *  causing relay count mismatches and full resets on reconnect. system messages are excluded. */
export function mirrorMessages(branch: any[], ids?: string[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    const before = out.length;
    if (e.type === "message") {
      const m = e.message;
      if (m && typeof m.role === "string" && m.role !== "system") out.push(addressMirroredMessage(m, e));
    } else if (e.type === "custom_message") {
      const m = { role: "custom", customType: e.customType, content: e.content ?? [], display: e.display, details: e.details, timestamp: entryTime(e.timestamp) };
      out.push(addressMirroredMessage(m, e));
    } else if (e.type === "branch_summary" && e.summary) {
      out.push({ role: "branchSummary", summary: e.summary, fromId: e.fromId, timestamp: entryTime(e.timestamp) });
    } else if (e.type === "compaction") {
      out.push({ role: "compactionSummary", summary: e.summary, tokensBefore: e.tokensBefore, timestamp: entryTime(e.timestamp) });
    } else if (!e.type && typeof e.role === "string" && e.role !== "system") {
      out.push(addressMirroredMessage(e, e));
    }
    if (ids && out.length > before) ids.push(e.id);
  }
  return out;
}

/* ---------------- Task list (task_list_state) ----------------
 * Event contract (shared with web UI; do not add/remove fields):
 *   { type:"task_list_state", tasks:[{ id, content, status:"pending"|"in_progress"|"completed", activeForm? }],
 *     source?:"todo"|"plan", at? }
 * Exactly two sources: todo tool result details, and plan-mode custom entries. Normalize only;
 * return null if unrecognized (caller skips emitting). An empty array is a valid clear. */
type TaskStatus = "pending" | "in_progress" | "completed";

export type TaskSource = "todo" | "plan";

export interface TaskItem {
  id: string;
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

/** pi's sample todo extension is named "todo"; accept common aliases without fuzzy matching to avoid false positives. */
const TODO_TOOL_NAMES = new Set(["todo", "todos", "todowrite", "todo_write"]);

export function isTodoToolName(name: any): boolean {
  return typeof name === "string" && TODO_TOOL_NAMES.has(name.trim().toLowerCase());
}

function normalizeTaskStatus(value: any): TaskStatus | null {
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active") return "in_progress";
  if (s === "completed" || s === "complete" || s === "done") return "completed";
  if (s === "pending" || s === "todo" || s === "open" || s === "not_started") return "pending";
  return null;
}

function normalizeTaskItem(raw: any, index: number): TaskItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const content =
    typeof raw.content === "string" ? raw.content
    : typeof raw.text === "string" ? raw.text
    : typeof raw.title === "string" ? raw.title
    : "";
  if (!content.trim()) return null;
  let id = "";
  if (typeof raw.id === "string" && raw.id) id = raw.id;
  else if (typeof raw.id === "number" && Number.isFinite(raw.id)) id = String(raw.id);
  else if (typeof raw.step === "number" && Number.isFinite(raw.step)) id = String(raw.step);
  if (!id) id = String(index + 1);
  let status = normalizeTaskStatus(raw.status);
  if (!status) {
    if (typeof raw.done === "boolean") status = raw.done ? "completed" : "pending";
    else if (typeof raw.completed === "boolean") status = raw.completed ? "completed" : "pending";
    else status = "pending";
  }
  const item: TaskItem = { id, content, status };
  if (typeof raw.activeForm === "string" && raw.activeForm.trim()) item.activeForm = raw.activeForm;
  return item;
}

/** Keep empty arrays empty (clear); return null if a non-empty array yields zero valid items so bad frames do not wipe the UI list. */
function normalizeTaskItems(list: any): TaskItem[] | null {
  if (!Array.isArray(list)) return null;
  const out: TaskItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeTaskItem(list[i], i);
    if (item) out.push(item);
  }
  return list.length && !out.length ? null : out;
}

/** Details from todo tool results: prefer tasks (Claude style), then todos (pi todo sample). */
export function taskListFromDetails(details: any): TaskItem[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  if (Array.isArray(details.tasks)) return normalizeTaskItems(details.tasks);
  if (Array.isArray(details.todos)) return normalizeTaskItems(details.todos);
  return null;
}

function isPlanModeType(value: any): boolean {
  return typeof value === "string" && value.trim().toLowerCase().replace(/_/g, "-") === "plan-mode";
}

/** plan-mode extension appendEntry("plan-mode", { enabled, executing, todos:[{step,text,completed}] }). */
export function taskListFromPlanEntry(entry: any): { tasks: TaskItem[]; at?: number } | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type !== "custom" && entry.type !== "custom_message") return null;
  if (!isPlanModeType(entry.customType)) return null;
  const data = entry.data && typeof entry.data === "object" ? entry.data : entry.details;
  if (!data || typeof data !== "object" || !Array.isArray(data.todos)) return null;
  const tasks = normalizeTaskItems(data.todos);
  if (!tasks) return null;
  const out: { tasks: TaskItem[]; at?: number } = { tasks };
  const at = entryTime(entry.timestamp);
  if (at) out.at = at;
  return out;
}

/** Last todo tool result or plan-mode entry on the current branch (later entries override earlier ones).
 *  Returns null if neither is present (caller skips sending an empty frame). */
export function taskListFromBranch(branch: any[]): any | null {
  if (!Array.isArray(branch)) return null;
  let found: any = null;
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && e.message.role === "toolResult" && isTodoToolName(e.message.toolName)) {
      const tasks = taskListFromDetails(e.message.details);
      if (!tasks) continue;
      found = { type: "task_list_state", tasks, source: "todo" as TaskSource };
      const at = entryTime(e.message.timestamp);
      if (at) found.at = at;
    } else if (e.customType) {
      const plan = taskListFromPlanEntry(e);
      if (!plan) continue;
      found = { type: "task_list_state", tasks: plan.tasks, source: "plan" as TaskSource };
      if (plan.at) found.at = plan.at;
    }
  }
  return found;
}

/** Matches relay/store.js contentText/hashOf verbatim: append mode relies on it to detect prefix agreement. */
function contentTextForHash(m: any): string {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b && b.type === "text" ? b.text || "" : b && b.type === "toolCall" ? `[tool:${b.name}]` : "")).join("");
  if (m && typeof m.summary === "string") return m.summary;
  if (m && typeof m.output === "string") return `${m.command || ""}\n${m.output}`;
  return "";
}

/** Only these roles keep the same timestamp in live message_end and stored entries;
 *  custom_message and summary timestamps are assigned on write, so hashing them would never align. */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

/** Hash only the first 2048 text chars so oversize truncation (which preserves the head) does not change hashOf. */
export function hashOf(m: any): string {
  if (!m || typeof m !== "object") return "";
  const ts = STAMPED_ROLES.has(m.role) ? m.timestamp || "" : "";
  const raw = `${m.role}|${ts}|${contentTextForHash(m).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** Immutably downgrade oversized images: returns input by reference when unchanged; otherwise clones only along changed paths.
 *  Must remain immutable because inputs are live session objects (mutating base64 would corrupt future requests and disk state). */
export function shrinkDeep(v: any, depth = 0): any {
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) {
    let out: any[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = v[i];
      const y = shrinkDeep(x, depth + 1);
      if (y !== x) {
        if (!out) out = v.slice();
        out[i] = y;
      }
    }
    return out || v;
  }
  if (v.type === "image" && typeof v.data === "string" && v.data.length > IMAGE_MAX_CHARS) {
    return { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
  }
  let out: any = null;
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (!x || typeof x !== "object") continue;
    const y = shrinkDeep(x, depth + 1);
    if (y !== x) {
      if (!out) out = { ...v };
      out[k] = y;
    }
  }
  return out || v;
}

/** Content block array addressable by get_image via blockIndex; matches cmdGetImage's entryContentBlocks.
 *  Returns null if absent so callers never fabricate addressing fields. */
export function entryAddressableBlocks(entry: any): any[] | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) return entry.message.content;
  if (Array.isArray(entry.content)) return entry.content;
  return null;
}

/** Attach entryId/blockIndex to image blocks without mutating the source array/blocks. blockIndex must be the index
 *  in the entry's original content array so get_image fetches the right original image. */
function addressImageBlocks(blocks: any[], entryId: string): any[] {
  let out: any[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    // Image blocks with empty data have no original to fetch (get_image returns not_found); do not attach fake addresses.
    if (typeof block.data !== "string" || !block.data) continue;
    if (block.entryId === entryId && block.blockIndex === i) continue;
    if (!out) out = blocks.slice();
    out[i] = { ...block, entryId, blockIndex: i };
  }
  return out || blocks;
}

/** Attach addressing fields to top-level image blocks. Caller must guarantee message.content aligns with the original entry content. */
export function addressMessageImages(message: any, entryId: string): any {
  if (!message || typeof message !== "object" || !entryId) return message;
  if (!Array.isArray(message.content)) return message;
  const content = addressImageBlocks(message.content, entryId);
  return content === message.content ? message : { ...message, content };
}

/** Copy a session entry with image addressing fields when entry.id is a string and content is addressable. */
export function addressEntryImages(entry: any): any {
  if (!entry || typeof entry !== "object") return entry;
  const entryId = typeof entry.id === "string" ? entry.id : "";
  if (!entryId) return entry;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) {
    const message = addressMessageImages(entry.message, entryId);
    return message === entry.message ? entry : { ...entry, message };
  }
  if (Array.isArray(entry.content)) {
    const content = addressImageBlocks(entry.content, entryId);
    return content === entry.content ? entry : { ...entry, content };
  }
  return entry;
}

/** Mirrored message: add addresses only when message.content is the exact original entry content array
 *  (context_edit / synthetic messages build new arrays whose indices do not match get_image). */
function addressMirroredMessage(message: any, entry: any): any {
  message = projectedAssistant(message);
  const entryId = entry && typeof entry.id === "string" ? entry.id : "";
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  const raw = entryAddressableBlocks(entry);
  if (!raw || message.content !== raw) return message;
  return addressMessageImages(message, entryId);
}

/** Whether a raw message contains any image block with fetchable base64 data. */
export function rawHasAddressableImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && typeof b.data === "string" && b.data.length > 0);
}

/** Write raw content indices onto projected image blocks (message_end projection runs before persistence).
 *  shrinkDeep maps arrays 1:1, so length and block types must match completely; bail out on any mismatch. */
function addressProjectedMessage(message: any, rawContent: any[], entryId: string): any {
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  if (!Array.isArray(rawContent) || rawContent.length !== message.content.length) return message;
  let out: any[] | null = null;
  for (let i = 0; i < message.content.length; i += 1) {
    const shown = message.content[i];
    const raw = rawContent[i];
    if (!shown || typeof shown !== "object" || shown.type !== "image") {
      // Projection replaces blocks in place; if this slot is non-image, the raw slot must also be non-image.
      if (raw && typeof raw === "object" && raw.type === "image") return message;
      continue;
    }
    if (!raw || typeof raw !== "object" || raw.type !== "image") return message;
    if (typeof raw.data !== "string" || !raw.data) continue;
    if (shown.entryId === entryId && shown.blockIndex === i) continue;
    out ??= message.content.slice() as any[];
    out[i] = { ...shown, entryId, blockIndex: i };
  }
  return out ? { ...message, content: out } : message;
}

/** Attach image addresses to a message_end frame. */
export function addressProjectedFrame(frame: any, rawContent: any[], entryId: string): any {
  if (!frame || frame.type !== "message_end" || !frame.message) return frame;
  const message = addressProjectedMessage(frame.message, rawContent, entryId);
  return message === frame.message ? frame : { ...frame, message };
}

/** Raw entry: add addressing fields before image shrinking (shrinkDeep spread preserves them). */
export function shrinkEntryDeep(entry: any): any {
  return shrinkDeep(addressEntryImages(projectedEntry(entry)));
}

/** Heavy field summary: {omitted:true, kind, length?, chars}. */
function summarizeField(v: any, chars: number): any {
  return { omitted: true, kind: Array.isArray(v) ? "array" : typeof v, length: Array.isArray(v) ? v.length : undefined, chars };
}

function safeLen(v: any): number {
  try {
    const s = JSON.stringify(v);
    return s ? s.length : 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** Suffixes in bash / powershell output indicating timeout or abort (written to termStatus only when matching at end). */
const TERM_TIMEOUT_SUFFIX = /Command timed out after \d+(?:\.\d+)? seconds\s*$/;

const TERM_ABORTED_SUFFIX = /Command aborted\s*$/;

/** Extract text from tool_execution_end result.content (joins text blocks; accepts legacy string form). */
function toolResultText(result: any): string {
  if (typeof result === "string") return result;
  const content = result && typeof result === "object" ? result.content : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text;
}

/** structuredContent lives on bash tool results (tool_execution_end.result.structuredContent),
 *  also checking top-level event for forward compatibility. Returns null if absent. */
function toolStructuredContent(event: any): any {
  const result = event && typeof event === "object" ? event.result : null;
  if (result && typeof result === "object" && result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
    return result.structuredContent;
  }
  if (event && event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)) {
    return event.structuredContent;
  }
  return null;
}

/** Extra fields for tool_execution_end: exit_code/wall_time_seconds from structuredContent, timeout/abort enum from suffix.
 *  pi does not persist structuredContent in toolResult history, so the end frame is the only chance to carry them. */
function toolEndFields(event: any): any {
  const extra: any = {};
  const structured = toolStructuredContent(event);
  if (structured) {
    if (typeof structured.exit_code === "number" && Number.isFinite(structured.exit_code)) extra.exit_code = structured.exit_code;
    if (typeof structured.wall_time_seconds === "number" && Number.isFinite(structured.wall_time_seconds)) {
      extra.wall_time_seconds = structured.wall_time_seconds;
    }
  }
  const text = toolResultText(event && event.result);
  // Check suffixes only on failed ends: a successful command may legitimately print "Command aborted"
  // and must not be misclassified as cancelled (UI gives termStatus precedence).
  if (event && event.isError === true) {
    if (TERM_TIMEOUT_SUFFIX.test(text)) extra.termStatus = "timeout";
    else if (TERM_ABORTED_SUFFIX.test(text)) extra.termStatus = "aborted";
  }
  return extra;
}

/** Keep only the tail of text blocks (partial tool output is cumulative; live previews only need the tail). */
function tailContent(content: any, max: number): { content: any; cut: boolean } {
  if (!Array.isArray(content)) return { content, cut: false };
  let cut = false;
  const out = content.map((b: any) => {
    if (b && b.type === "text" && typeof b.text === "string" && b.text.length > max) {
      cut = true;
      return { ...b, text: b.text.slice(-max) };
    }
    return b;
  });
  return { content: out, cut };
}

/**
 * Event payload projection (see FORWARD_EVENTS comments). Returns null to skip forwarding.
 * Replaces only fields unused by the UI that grow linearly with session length; never drops events.
 */
/** Terminal events that receive a stopped marker after user cancellation. */
export function stoppedMarkable(ev: any): boolean {
  const t = ev && ev.type;
  if (t === "message_end" || t === "turn_end" || t === "agent_end" || t === "agent_settled") return true;
  return t === "message_update" && !!ev.assistantMessageEvent && ev.assistantMessageEvent.type === "error";
}

export function projectEvent(event: any): any {
  if (!event || typeof event !== "object") return event;
  const t = event.type;
  switch (t) {
    case "auto_retry_start":
    case "auto_retry_end":
    case "session_compact_failed":
    case "compaction_end":
      return capHeavyFields(shrinkDeep(providerDiagnostics(event)), []);
    case "model_select":
      // Registry objects can carry live headers and provider credentials.
      return { type: t, model: toModel(event.model), previousModel: toModel(event.previousModel), source: event.source };
    case "message_update":
      return stripPartial(event);
    case "message_start":
    case "message_end": {
      const m = event.message;
      if (m && m.role === "system") {
        const chars = typeof m.content === "string" ? m.content.length : safeLen(m.content);
        return { type: t, message: { role: "system", timestamp: m.timestamp, chars, omitted: true } };
      }
      const sm = shrinkDeep(projectedAssistant(m));
      return sm === m ? event : { ...event, message: sm };
    }
    case "entry_appended": {
      // This event carries an entry id: attach entryId/blockIndex before shrinking images.
      const entry = event.entry ? addressEntryImages(projectedEntry(event.entry)) : event.entry;
      const out = entry === event.entry ? event : { ...event, entry };
      return capHeavyFields(shrinkDeep(out), []);
    }
    case "turn_end": {
      const out: any = { type: t };
      for (const k of Object.keys(event)) {
        if (k === "type") continue;
        const v = event[k];
        if (k === "context") out.context = summarizeContext(v);
        else if (k === "entries" && Array.isArray(v)) out.entries = { omitted: true, kind: "array", length: v.length };
        else if (k === "message") out[k] = shrinkDeep(projectedAssistant(v));
        else if (k === "toolResults") out[k] = shrinkDeep(v);
        else out[k] = v;
      }
      return capHeavyFields(out, ["message", "toolResults"]);
    }
    case "agent_before_settle": {
      const out: any = { ...event };
      if ("context" in out) out.context = summarizeContext(out.context);
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return capHeavyFields(out, []);
    }
    case "agent_end": {
      const out: any = { ...event };
      if (Array.isArray(out.messages)) {
        out.messageCount = out.messages.length;
        delete out.messages;
      }
      return capHeavyFields(out, []);
    }
    case "context":
    case "context_with_system":
      return { type: t, messageCount: Array.isArray(event.messages) ? event.messages.length : 0 };
    case "before_agent_start": {
      const out: any = { type: t };
      if (typeof event.prompt === "string") out.prompt = event.prompt;
      if (Array.isArray(event.images)) out.images = shrinkDeep(event.images);
      if (typeof event.systemPrompt === "string") out.systemPromptChars = event.systemPrompt.length;
      const o = event.systemPromptOptions;
      if (o && typeof o === "object") {
        out.systemPromptOptions = {
          selectedTools: Array.isArray(o.selectedTools) ? o.selectedTools : undefined,
          contextFiles: Array.isArray(o.contextFiles) ? o.contextFiles.length : undefined,
          skills: Array.isArray(o.skills) ? o.skills.length : undefined,
        };
      }
      return out;
    }
    case "tool_execution_update": {
      const pr = event.partialResult;
      if (pr && typeof pr === "object" && Array.isArray(pr.content)) {
        const { content, cut } = tailContent(pr.content, PARTIAL_TAIL_CHARS);
        const npr: any = { ...pr, content: shrinkDeep(content) };
        if (cut) npr.truncatedHead = true;
        if ("details" in npr) {
          const chars = safeLen(npr.details);
          if (chars > HEAVY_FIELD_CHARS) npr.details = summarizeField(npr.details, chars);
        }
        return { ...event, partialResult: npr };
      }
      return capHeavyFields(event, []);
    }
    case "tool_execution_end": {
      const out = capHeavyFields(shrinkDeep(event), ["result", "args"]);
      const extra = toolEndFields(event);
      // Clone only when adding fields: never mutate pi's live event object.
      return Object.keys(extra).length ? { ...out, ...extra } : out;
    }
    case "tool_execution_start":
      return capHeavyFields(shrinkDeep(event), ["result", "args"]);
    case "tool_result": {
      // Duplicates the following toolResult message_end: keep only identity and error flag.
      const out: any = { type: t };
      for (const k of ["toolCallId", "toolName", "isError"]) if (k in event) out[k] = event[k];
      return out;
    }
    case "provider_stream_event":
      if (!FORWARD_RAW) return null;
      return capHeavyFields(event, []);
    case "queue_update":
      // Locally tracked pending queue: keep both lanes verbatim (text under 8000 chars goes to web UI).
      return {
        type: "queue_update",
        steering: Array.isArray(event.steering) ? event.steering : [],
        followUp: Array.isArray(event.followUp) ? event.followUp : [],
      };
    case "remote_queue_state":
      // Extension-managed pending buffer: items are already projected before publish (text clipped, images metadata-only).
      return {
        type: "remote_queue_state",
        rev: Number.isFinite(event.rev) && event.rev >= 0 ? Math.floor(event.rev) : 0,
        items: Array.isArray(event.items) ? event.items.slice(0, 120) : [],
      };
    default:
      return capHeavyFields(shrinkDeep(event), []);
  }
}

function summarizeContext(c: any): any {
  if (!c || typeof c !== "object") return c;
  const out: any = { omitted: true };
  for (const k of Object.keys(c)) {
    const v = c[k];
    if (Array.isArray(v)) out[k] = v.length;
    else if (typeof v === "boolean" || typeof v === "number" || v === null) out[k] = v;
  }
  return out;
}

/** Fallback: replace any top-level field outside keep exceeding HEAVY_FIELD_CHARS with a summary. */
function capHeavyFields(ev: any, keep: string[]): any {
  if (!ev || typeof ev !== "object") return ev;
  let out: any = null;
  for (const k of Object.keys(ev)) {
    if (k === "type" || keep.includes(k)) continue;
    const v = ev[k];
    if (!v || typeof v !== "object") {
      if (typeof v === "string" && v.length > HEAVY_FIELD_CHARS) {
        if (!out) out = { ...ev };
        out[k] = v.slice(0, HEAVY_FIELD_CHARS);
        out[k + "Truncated"] = v.length;
      }
      continue;
    }
    const n = safeLen(v);
    if (n > HEAVY_FIELD_CHARS) {
      if (!out) out = { ...ev };
      out[k] = summarizeField(v, n);
    }
  }
  return out || ev;
}

/** Mergeable streaming deltas: same type and contentIndex, containing only type/contentIndex/delta. */
const MERGEABLE_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

export function mergeableDelta(ev: any): boolean {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || !MERGEABLE_DELTAS.has(a.type) || typeof a.delta !== "string") return false;
  for (const k of Object.keys(a)) if (k !== "type" && k !== "contentIndex" && k !== "delta") return false;
  return true;
}

/** Fallback frame when exceeding the per-frame limit: truncate long message strings, error command results, or keep event type only. */
export function oversizeFallback(obj: any, bytes: number): any {
  if (!obj || typeof obj !== "object") return null;
  const mb = (bytes / 1048576).toFixed(1);
  if (obj.type === "command_result") {
    return { type: "command_result", room: obj.room, id: obj.id, ok: false, code: "payload_too_large", error: `Result is too large (${mb} MB, exceeding the ${FRAME_MAX_BYTES / 1048576} MB frame limit). Narrow the scope and retry (e.g. lower limit in get_entries).` };
  }
  if (obj.type === "event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event;
    if (ev.enc === 1 || ev.message?.enc === 1 || ev.assistantMessageEvent?.enc === 1) return null;
    if (ev.message) return { ...obj, event: { type: ev.type, message: compactHistoryMessage(ev.message) } };
    // Keep tool card identity fields (without toolCallId the card stays stuck on "running")
    // and small terminal exit/status metadata.
    const keep: any = { type: ev.type, omitted: true, bytes };
    for (const k of ["toolCallId", "toolName", "isError", "exit_code", "wall_time_seconds", "termStatus"]) if (k in ev) keep[k] = ev[k];
    return { ...obj, event: keep };
  }
  return null;
}

/** Body cap for queue_update sent to web UI. The mirror retains full text and clips to 8000 chars on wire. */
const QUEUE_BODY_MAX = 8000;

/** Queue placeholder for image-only messages (pi 1.0.2 does not remove empty-text entries from pending arrays). */
export const IMAGE_QUEUE_BODY = " (image attached)";

/** Pending mirror body: keep full text when present so cancellation reconciles with the composer;
 *  use IMAGE_QUEUE_BODY for image-only entries; otherwise null. Wire frames clip separately to QUEUE_BODY_MAX. */
export function queueBody(text: any, images: any): string | null {
  if (typeof text === "string" && text.length > 0) return text;
  if (Array.isArray(images) && images.length > 0) return IMAGE_QUEUE_BODY;
  return null;
}

function queuePreviewText(body: string, limit: number) {
  return body.length > limit ? body.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : body;
}

/** Clip one queue_update body entry without mutating the full mirrored text. */
export function clipQueueBody(body: string): string {
  return queuePreviewText(body, QUEUE_BODY_MAX);
}

/* ---------- Extension-managed remote pending buffer (P1 §6) ----------
 * Buffers only remote messages, separate from pi's native steer/followUp queues (still mirrored via queue_update).
 * State machine: pending -> injected (handed to pi, terminal, immutable) / failed (terminal).
 * Edit/cancel apply only to pending; array position is stable across edits.
 */
export type RemoteQueueSegment = "steer" | "follow_up";

type RemoteQueueStatus = "pending" | "injected" | "failed";

export type RemoteQueueItem = {
  id: string;
  segment: RemoteQueueSegment;
  source: string;
  text: string;
  /** Computed once per version of the complete editable text. */
  textHash: string;
  /** pi image blocks (full base64); wire projection exposes only mimeType/bytes. */
  images: any[];
  status: RemoteQueueStatus;
  cid: string | null;
  at: number;
  updatedAt?: number;
  injectedAt?: number;
  error?: string;
  code?: string;
  /** The user's choice must still hold when a queued turn reaches Pi.
   * Never copied into remote_queue_state. */
  expectedSelection?: unknown;
  /** Local room binding at enqueue time. Never sent to the relay. */
  sessionRevision: number;
  /** Internal cancellation flag: already removed from queue, but cmdQueueSend may still hold this reference
   *  while awaiting abort and must never inject a canceled message. */
  canceled?: boolean;
};

/** Max concurrent pending remote messages per room to bound TUI memory use. */
export const REMOTE_QUEUE_PENDING_MAX = 20;

/** Keep only this many recent terminal items (injected/failed) for UI badges; pending items are never evicted. */
export const REMOTE_QUEUE_TERMINAL_MAX = 10;

export const REMOTE_QUEUE_SOURCE = "web";

/** Character preview cap. The relay may shorten replay previews further to fit its byte budget.
 *  Injection and memory retain full text; truncation carries truncated/textLen so UI fetches full text before editing. */
const REMOTE_QUEUE_WIRE_TEXT_MAX = 4000;

/** Single-item full-text fetch cap (queue_get with {id, full:true}): must fit within the 12 MB frame limit.
 *  1 MB exceeds normal composer input; reject larger entries with payload_too_large instead of truncating. */
export const REMOTE_QUEUE_FULL_TEXT_MAX_BYTES = 1024 * 1024;

export function newRemoteQueueId(): string {
  return "rq_" + crypto.randomBytes(6).toString("hex");
}

/** Report image metadata only so 128 KB+ base64 payloads are not resent every frame. */
function remoteQueueImageMeta(images: any[]): { mimeType: string; bytes: number }[] {
  const out: { mimeType: string; bytes: number }[] = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (!img || typeof img !== "object" || typeof img.data !== "string") continue;
    const mimeType = typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png";
    out.push({ mimeType, bytes: Buffer.byteLength(img.data, "base64") });
  }
  return out;
}

/** FNV-1a 32-bit version hash over the full pending text: baseline for optimistic concurrency in queue_edit.
 *  Always hashed over full text (never truncated previews); mismatch returns queue_conflict. */
export function remoteQueueTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Wire/command projection for one remote queue item. Clips text to REMOTE_QUEUE_WIRE_TEXT_MAX and omits image bodies.
 *  Includes truncated:true + textLen when clipped; always includes textHash of the full text. */
export function projectRemoteQueueItem(item: RemoteQueueItem): any {
  const truncated = item.text.length > REMOTE_QUEUE_WIRE_TEXT_MAX;
  const out: any = {
    id: item.id,
    segment: item.segment,
    source: item.source,
    text: queuePreviewText(item.text, REMOTE_QUEUE_WIRE_TEXT_MAX),
    textHash: item.textHash,
    images: remoteQueueImageMeta(item.images),
    status: item.status,
    at: item.at,
  };
  if (truncated) {
    out.truncated = true;
    out.textLen = item.text.length;
  }
  if (item.cid) out.cid = item.cid;
  if (typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)) out.updatedAt = item.updatedAt;
  if (typeof item.injectedAt === "number" && Number.isFinite(item.injectedAt)) out.injectedAt = item.injectedAt;
  if (typeof item.error === "string" && item.error) out.error = item.error;
  if (typeof item.code === "string" && item.code) out.code = item.code;
  return out;
}

/** Compatibility helper for short previews only. Never settle a delivery using this truncated key. */
export function deliveryKey(s: string): string {
  return String(s || "").trim().replace(/\s+/g, " ").slice(0, 500);
}

/** Check if normalized fingerprints match. pi appends "\n\n[Image ...]" after text, which normalizes to " [Image".
 *  Avoid bare startsWith so "ok" does not falsely match "ok, I'll handle it". */
export function deliveryMatches(pendingKey: string, seenKey: string): boolean {
  if (!pendingKey || !seenKey) return false;
  if (seenKey === pendingKey) return true;
  const prefix = pendingKey + " ";
  if (!seenKey.startsWith(prefix)) return false;
  return seenKey.slice(prefix.length).startsWith("[Image");
}

/** Delivery confirmation window when pi is idle before failing a pending message. */
export const DELIVERY_TIMEOUT_MS = 15000;

/** First delivery check. A busy Pi gets more time. An idle Pi without a matching message reports an unknown outcome. */
export const DELIVERY_MAX_WAIT_MS = 10 * 60 * 1000;

/** Remote bash caps: command length / output tail returned / output tail added to model context. */
export const BASH_COMMAND_MAX_CHARS = 16000;

export const BASH_RESULT_MAX_CHARS = 1024 * 1024;

export const BASH_CONTEXT_MAX_CHARS = 100 * 1024;

/** Extract plain text from a message (string content or text blocks). */
export function msgText(m: any): string {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
  return "";
}

/** Whether message content contains an image block (image-only user message_start has empty text). */
export function contentHasImage(message: any): boolean {
  const c = message && message.content;
  if (!Array.isArray(c)) return false;
  for (const block of c) {
    if (block && block.type === "image") return true;
  }
  return false;
}

/** Redact sensitive keys recursively.
 *  Matches any value type (not just strings). Uses `token$` rather than `token` so count fields
 *  like maxTokens / reserveTokens / keepRecentTokens remain visible while accessToken / github_token / token are masked. */
const SENSITIVE_KEY = /api[-_]?key|access[-_]?key|signing[-_]?key|private[-_]?key|session[-_]?key|client[-_]?secret|refresh[-_]?token|auth[-_]?token|jwt|passphrase|authorization|secret|password|passwd|credential|bearer|cookie|token$/i;

export function redactDeep(v: any): any {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, val] of Object.entries(v)) {
      // Mask only the matched key's value and continue; never return early or the whole settings object disappears.
      if (SENSITIVE_KEY.test(k) && val !== null && val !== undefined) {
        o[k] = "***";
        continue;
      }
      o[k] = redactDeep(val);
    }
    return o;
  }
  return v;
}
