import * as crypto from "node:crypto";
import { FORWARD_RAW, FRAME_MAX_BYTES, HEAVY_FIELD_CHARS, IMAGE_MAX_CHARS, PARTIAL_TAIL_CHARS, PROTOCOL } from "./constants";
import { dialogText } from "./dialog-approval";

/** pi Model 对象的官方线上形态（rpc-commands.md §Model object）+ modelId 别名字段
 *  （本通道既有契约为 {provider, modelId, name}，别名保证两种读法都能用）。 */
export function toModel(m: any): any {
  if (!m) return null;
  const out: any = {
    id: m.id,
    name: m.name,
    api: m.api,
    provider: m.provider,
    baseUrl: m.baseUrl,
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

/** 没有当前模型时回退的基础档（不含需显式开通的 xhigh/max）。 */
const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

/** pi 思考档全表。xhigh/max 只有 thinkingLevelMap 给出非 undefined 值才保留。 */
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 当前模型可用的思考级别。
 *  非空 thinkingLevels 原样返回，不看 map；没有当前模型时回退基础五档。
 *  有模型但没有这份数组：reasoning 为假只给 off；否则按 thinkingLevelMap 过滤
 *  （值为 null 的档丢掉；xhigh/max 必须该键的值不是 undefined 才保留）。 */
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
 * message_update 瘦身：SDK 事件带累积 message 快照 + assistantMessageEvent.partial，
 * wire 上只保留 {type, usage, assistantMessageEvent(无 partial)}（与官方 JSON 流一致，省流量）。
 */
/** 通知钩子载荷白名单投影（_forwardNow 用）：只放行安全字段。 */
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
      // 不上线 signal、branchEntries、整份 preparation（不可序列化 / 大体积 / 敏感）。
      // 只留计数和生效阈值（settings 是终端 /compact 面板里那套生效值）。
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

function stripPartial(event: any): any {
  if (!event || event.type !== "message_update" || !event.assistantMessageEvent) return event;
  const ame = event.assistantMessageEvent;
  const cleanAme: any = {};
  for (const k of Object.keys(ame)) {
    if (k !== "partial") cleanAme[k] = ame[k];
  }
  return { type: "message_update", usage: event.usage, assistantMessageEvent: cleanAme };
}

/** 从 getBranch() 的 entries 里取出消息：条目形如 {type:"message", message:AgentMessage} */
export function extractMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && typeof e.message.role === "string") out.push(e.message);
    else if (typeof e.role === "string") out.push(e); // 兜底：有的路径直接给 message
  }
  return out;
}

function entryTime(t: any): number {
  const n = typeof t === "number" ? t : new Date(t).getTime();
  return Number.isFinite(n) ? n : 0;
}

/** 镜像用的消息序列 = 当前分支路径上的全部条目，按 pi 的 sessionEntryToContextMessages 规则转成消息：
 *  message 原样；custom_message → role:"custom"；branch_summary → branchSummary；compaction → compactionSummary。
 *  只取 type:"message" 会丢掉自定义消息（远程 bash 输出）和压缩/分支摘要——而这些实时 message_end 是会到的，
 *  于是 relay 存储与快照条数对不上，每次重连都整库 reset 重灌。system 消息不进镜像。 */
export function mirrorMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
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
  }
  return out;
}

/* ---------------- 任务清单（task_list_state） ----------------
 * 事件契约（与网页共用，字段不可增删）：
 *   { type:"task_list_state", tasks:[{ id, content, status:"pending"|"in_progress"|"completed", activeForm? }],
 *     source?:"todo"|"plan", at? }
 * 状态只有两个来源：todo 工具结果的 details、plan-mode 扩展的 custom entry。这里只归一化，
 * 认不出就返回 null（调用方不发），不伪造内容；空数组是合法的“清空”。 */
type TaskStatus = "pending" | "in_progress" | "completed";

export type TaskSource = "todo" | "plan";

export interface TaskItem {
  id: string;
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

/** pi 的 todo 示例扩展叫 todo；兼容常见别名，不做模糊匹配防误伤其他工具。 */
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

/** 空数组保持空（清空）；非空数组一条都认不出时返回 null，避免坏帧把远端清单清空。 */
function normalizeTaskItems(list: any): TaskItem[] | null {
  if (!Array.isArray(list)) return null;
  const out: TaskItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeTaskItem(list[i], i);
    if (item) out.push(item);
  }
  return list.length && !out.length ? null : out;
}

/** todo 工具结果 details：优先 tasks（Claude 风格），其次 todos（pi todo 示例）。 */
export function taskListFromDetails(details: any): TaskItem[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  if (Array.isArray(details.tasks)) return normalizeTaskItems(details.tasks);
  if (Array.isArray(details.todos)) return normalizeTaskItems(details.todos);
  return null;
}

function isPlanModeType(value: any): boolean {
  return typeof value === "string" && value.trim().toLowerCase().replace(/_/g, "-") === "plan-mode";
}

/** plan-mode 扩展 appendEntry("plan-mode", { enabled, executing, todos:[{step,text,completed}] })。 */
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

/** 当前分支最后一份 todo 工具结果 / plan-mode 条目：按分支顺序，后出现的覆盖先出现的。
 *  两者都没有返回 null（调用方据此不发空帧）。 */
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

/** 与 relay/store.js 的 contentText/hashOf **逐字一致**：append 模式靠它判断 relay 存储是不是本机分支的前缀 */
function contentTextForHash(m: any): string {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b && b.type === "text" ? b.text || "" : b && b.type === "toolCall" ? `[tool:${b.name}]` : "")).join("");
  if (m && typeof m.summary === "string") return m.summary;
  if (m && typeof m.output === "string") return `${m.command || ""}\n${m.output}`;
  return "";
}

/** 只有这些角色的 timestamp 在实时 message_end 与会话条目里是同一个值；
 *  custom_message / 摘要条目的时间戳是落盘时另取的，参与 hash 就永远对不齐 */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

/** 只取文本前 2048 字符：超大消息过线时会被截断（oversizeFallback 保留头部），hash 必须不受影响 */
export function hashOf(m: any): string {
  if (!m || typeof m !== "object") return "";
  const ts = STAMPED_ROLES.has(m.role) ? m.timestamp || "" : "";
  const raw = `${m.role}|${ts}|${contentTextForHash(m).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** 深度降级图片（不改原对象）：没命中返回原引用；命中则只复制命中路径上的容器。
 *  **必须不可变**：输入是会话条目/事件的活引用，就地改写会把 base64 永久换掉——后续模型请求、落盘全被污染。 */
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

/** 条目里 get_image 能按 blockIndex 读到的内容块数组；与 cmdGetImage 的 entryContentBlocks 同口径。
 *  没有数组就不返回（不猜位置），调用方也就不写可寻址字段。 */
export function entryAddressableBlocks(entry: any): any[] | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) return entry.message.content;
  if (Array.isArray(entry.content)) return entry.content;
  return null;
}

/** 给内容块里的 image 补 entryId/blockIndex（不改原数组/原块）。blockIndex 必须是条目原始 content
 *  的下标——get_image 按这个下标读原图，投影后数组的下标不能拿来顶替。 */
function addressImageBlocks(blocks: any[], entryId: string): any[] {
  let out: any[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    // 空 data 的图片块没有可补拉的原图（get_image 会报 not_found），不提供假的可点位置。
    if (typeof block.data !== "string" || !block.data) continue;
    if (block.entryId === entryId && block.blockIndex === i) continue;
    if (!out) out = blocks.slice();
    out[i] = { ...block, entryId, blockIndex: i };
  }
  return out || blocks;
}

/** 给消息的顶层图片块补可寻址字段。调用方必须保证 message.content 与条目原始 content 同序。 */
export function addressMessageImages(message: any, entryId: string): any {
  if (!message || typeof message !== "object" || !entryId) return message;
  if (!Array.isArray(message.content)) return message;
  const content = addressImageBlocks(message.content, entryId);
  return content === message.content ? message : { ...message, content };
}

/** 会话条目 → 带图片可寻址字段的副本。只在 entry.id 是字符串且 content 能定位时添加。 */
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

/** 镜像消息 → 只有当 message.content 就是条目原始 content（同一引用）时才补地址：
 *  context_edit / 合成消息的 content 是新数组，blockIndex 对不上 get_image 的原始下标，不能写。 */
function addressMirroredMessage(message: any, entry: any): any {
  const entryId = entry && typeof entry.id === "string" ? entry.id : "";
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  const raw = entryAddressableBlocks(entry);
  if (!raw || message.content !== raw) return message;
  return addressMessageImages(message, entryId);
}

/** 投影后的消息里有没有因超限被换成占位的图片块（data 已清空、omitted=true）。 */
export function projectedHasOmittedImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && b.omitted === true);
}

/** 原始消息里有没有可补拉的真实图片数据。 */
export function rawHasAddressableImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && typeof b.data === "string" && b.data.length > 0);
}

/** 把原始 content 的真实下标写到**投影后**的图片块上（message_end 投影发生在持久化之前）。
 *  shrinkDeep 对数组逐位映射，所以两边长度与块类型必须完全对齐才写；任何一位对不上就整体不写，
 *  绝不拿投影数组的下标去猜 get_image 的原始下标。 */
function addressProjectedMessage(message: any, rawContent: any[], entryId: string): any {
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  if (!Array.isArray(rawContent) || rawContent.length !== message.content.length) return message;
  let out: any[] | null = null;
  for (let i = 0; i < message.content.length; i += 1) {
    const shown = message.content[i];
    const raw = rawContent[i];
    if (!shown || typeof shown !== "object" || shown.type !== "image") {
      // 投影只在原块结构上做同类替换；这一位不是图片就要求原位也不是图片，否则说明错位了。
      if (raw && typeof raw === "object" && raw.type === "image") return message;
      continue;
    }
    if (!raw || typeof raw !== "object" || raw.type !== "image") return message;
    if (typeof raw.data !== "string" || !raw.data) continue;
    if (shown.entryId === entryId && shown.blockIndex === i) continue;
    if (!out) out = message.content.slice();
    out[i] = { ...shown, entryId, blockIndex: i };
  }
  return out ? { ...message, content: out } : message;
}

/** 给 message_end 帧补图片地址；只处理带 message 字段的帧。 */
export function addressProjectedFrame(frame: any, rawContent: any[], entryId: string): any {
  if (!frame || frame.type !== "message_end" || !frame.message) return frame;
  const message = addressProjectedMessage(frame.message, rawContent, entryId);
  return message === frame.message ? frame : { ...frame, message };
}

/** 原始条目：先补可寻址字段再走图片降级（shrinkDeep 的展开会保留这些字段）。 */
export function shrinkEntryDeep(entry: any): any {
  return shrinkDeep(addressEntryImages(entry));
}

/** 大字段摘要：{omitted:true, kind, length?, chars} */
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

/** bash / powershell 的结束文本后缀：超时与中断。只在文本末尾命中时写 termStatus。 */
const TERM_TIMEOUT_SUFFIX = /Command timed out after \d+(?:\.\d+)? seconds\s*$/;

const TERM_ABORTED_SUFFIX = /Command aborted\s*$/;

/** tool_execution_end 的 result.content 文本：数组只拼 text 块；旧形态直接是字符串时照收。 */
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

/** structuredContent 在 bash 的 tool result 上（tool_execution_end.result.structuredContent）；
 *  兼容未来把同源字段挂到事件顶层的形态。没有就返回 null，不伪造。 */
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

/** end 帧的自有字段：退出码/墙钟从 structuredContent 抄出，超时/中断从文本后缀识别成枚举。
 *  pi 的 toolResult 落盘历史不带 structuredContent，end 帧是这些信息唯一能带走的时机；
 *  只在命中时写字段，UI 不解析文本。 */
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
  // 只有失败的 end 才认后缀：成功命令的普通输出也可能以 "Command aborted" 结尾，
  // 若写进 termStatus 会被 UI 的状态映射（termStatus 优先）误判成已取消。
  if (event && event.isError === true) {
    if (TERM_TIMEOUT_SUFFIX.test(text)) extra.termStatus = "timeout";
    else if (TERM_ABORTED_SUFFIX.test(text)) extra.termStatus = "aborted";
  }
  return extra;
}

/** 文本内容只留尾部（工具中间输出是累积全量，实时预览只需要末尾） */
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
 * 事件载荷投影（见 FORWARD_EVENTS 注释）。返回 null = 不转发。
 * 只换掉 UI 不消费、且体积随会话线性增长的字段；事件本身一个不少。
 */
/** 用户停止后要打 stopped 标的收尾事件：消息终态、回合/运行结束、流错误。 */
export function stoppedMarkable(ev: any): boolean {
  const t = ev && ev.type;
  if (t === "message_end" || t === "turn_end" || t === "agent_end" || t === "agent_settled") return true;
  return t === "message_update" && !!ev.assistantMessageEvent && ev.assistantMessageEvent.type === "error";
}

export function projectEvent(event: any): any {
  if (!event || typeof event !== "object") return event;
  const t = event.type;
  switch (t) {
    case "message_update":
      return stripPartial(event);
    case "message_start":
    case "message_end": {
      const m = event.message;
      if (m && m.role === "system") {
        const chars = typeof m.content === "string" ? m.content.length : safeLen(m.content);
        return { type: t, message: { role: "system", timestamp: m.timestamp, chars, omitted: true } };
      }
      const sm = shrinkDeep(m);
      return sm === m ? event : { ...event, message: sm };
    }
    case "entry_appended": {
      // 这条事件自带条目 id：图片块能真实定位，补 entryId/blockIndex 后再降级。
      const entry = event.entry ? addressEntryImages(event.entry) : event.entry;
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
        else if (k === "message" || k === "toolResults") out[k] = shrinkDeep(v);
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
        if ("details" in npr && safeLen(npr.details) > HEAVY_FIELD_CHARS) npr.details = summarizeField(npr.details, safeLen(npr.details));
        return { ...event, partialResult: npr };
      }
      return capHeavyFields(event, []);
    }
    case "tool_execution_end": {
      const out = capHeavyFields(shrinkDeep(event), ["result", "args"]);
      const extra = toolEndFields(event);
      // 有字段才复制一层：绝不改写 pi 的活事件对象（会话条目引用同一份）
      return Object.keys(extra).length ? { ...out, ...extra } : out;
    }
    case "tool_execution_start":
      return capHeavyFields(shrinkDeep(event), ["result", "args"]);
    case "tool_result": {
      // 与随后的 toolResult message_end 重复：只留身份与错误位
      const out: any = { type: t };
      for (const k of ["toolCallId", "toolName", "isError"]) if (k in event) out[k] = event[k];
      return out;
    }
    case "provider_stream_event":
      if (!FORWARD_RAW) return null;
      return capHeavyFields(event, []);
    case "queue_update":
      // 自己记的待发队列：两侧都原样留下。不走大字段摘要，8000 字以内的正文要到网页。
      return {
        type: "queue_update",
        steering: Array.isArray(event.steering) ? event.steering : [],
        followUp: Array.isArray(event.followUp) ? event.followUp : [],
      };
    case "remote_queue_state":
      // 扩展自管待发缓冲：item 已在 publish 前做过投影（正文截断、图片只留元数据）。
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

/** 兜底：除 keep 外，任何超过 HEAVY_FIELD_CHARS 的顶层字段换成摘要（防未来新事件带 O(会话) 载荷） */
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

/** 可合并的流式 delta：同类型、同 contentIndex、只有 type/contentIndex/delta 三个字段 */
const MERGEABLE_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

export function mergeableDelta(ev: any): boolean {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || !MERGEABLE_DELTAS.has(a.type) || typeof a.delta !== "string") return false;
  for (const k of Object.keys(a)) if (k !== "type" && k !== "contentIndex" && k !== "delta") return false;
  return true;
}

/** 单条消息过线上限：超长字符串保留头部 + 截断标记（头部保留 ⇒ hashOf 不变） */
export const OVERSIZE_STRING_KEEP = 256 * 1024;

export function truncateStringsDeep(v: any, max: number, depth = 0): any {
  if (typeof v === "string") return v.length > max ? v.slice(0, max) + `\n…[远端镜像已截断 ${v.length - max} 字符]` : v;
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) return v.map((x) => truncateStringsDeep(x, max, depth + 1));
  const o: any = {};
  for (const k of Object.keys(v)) o[k] = truncateStringsDeep(v[k], max, depth + 1);
  return o;
}

/** 超过单帧上限时的降级帧：消息截断长字符串；命令结果改报错；其余事件只留类型 */
export function oversizeFallback(obj: any, bytes: number): any {
  if (!obj || typeof obj !== "object") return null;
  const mb = (bytes / 1048576).toFixed(1);
  if (obj.type === "command_result") {
    return { type: "command_result", room: obj.room, id: obj.id, ok: false, code: "payload_too_large", error: `结果过大（${mb}MB，超过单帧上限 ${FRAME_MAX_BYTES / 1048576}MB）；请缩小范围后重试（如 get_entries 的 limit）` };
  }
  if (obj.type === "event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event;
    if (ev.message) return { ...obj, event: { ...ev, message: { ...truncateStringsDeep(ev.message, OVERSIZE_STRING_KEEP), truncated: true } } };
    // 工具卡的身份字段必须留下：丢了 toolCallId，UI 上的卡片永远停在"运行中"。
    // 终端胶囊的退出码/超时枚举同样很小，降级时不能跟着丢掉。
    const keep: any = { type: ev.type, omitted: true, bytes };
    for (const k of ["toolCallId", "toolName", "isError", "exit_code", "wall_time_seconds", "termStatus"]) if (k in ev) keep[k] = ev[k];
    return { ...obj, event: keep };
  }
  return null;
}

/** 发给网页的 queue_update 正文上限。待发镜像留全文，发出去再截到前 8000 字。 */
const QUEUE_BODY_MAX = 8000;

/** 无正文只有图片时的队列占位。pi 1.0.2 正文为空时不从待发数组删除，不能靠 hasPendingMessages() 清掉。 */
export const IMAGE_QUEUE_BODY = "（附图）";

/** 待发镜像正文：有 text 留全文，停止交回才能和输入框里的完整排队对上。
 *  没有正文但有图片记「（附图）」；都没有则不记。网页那一帧另截到 QUEUE_BODY_MAX。 */
export function queueBody(text: any, images: any): string | null {
  if (typeof text === "string" && text.length > 0) return text;
  if (Array.isArray(images) && images.length > 0) return IMAGE_QUEUE_BODY;
  return null;
}

/** queue_update 上的一条正文。超过上限只留开头，镜像里的全文不动。 */
export function clipQueueBody(body: string): string {
  return body.length > QUEUE_BODY_MAX ? body.slice(0, QUEUE_BODY_MAX) : body;
}

/* ---------- 远程自管待发缓冲（P1 §6） ----------
 * 只缓冲远程消息，不碰 pi 原生 steer/followUp 队列（那两套仍由上面的 queue_update 镜像）。
 * 状态机：pending → injected（交给 pi，终态，不可改）/ failed（注入失败，终态）。
 * 编辑/取消只对 pending 生效；位置由数组下标固定，编辑不移动。
 */
export type RemoteQueueSegment = "steer" | "follow_up";

type RemoteQueueStatus = "pending" | "injected" | "failed";

export type RemoteQueueItem = {
  id: string;
  segment: RemoteQueueSegment;
  source: string;
  text: string;
  /** pi 的图片块（完整 base64）；上线投影只给 mimeType/bytes，不搬图片本体 */
  images: any[];
  status: RemoteQueueStatus;
  cid: string | null;
  at: number;
  updatedAt?: number;
  injectedAt?: number;
  error?: string;
  code?: string;
  /** 用户取消（内部终态标记）：队列里已经移除，但可能还有 cmdQueueSend 的打断等待
   *  持有这条引用——它必须能认出「已取消」，绝不把取消了的消息再注入。 */
  canceled?: boolean;
};

/** 单房间同时待发的远程消息上限；超过就拒绝新消息，不无限吃 TUI 进程内存。 */
export const REMOTE_QUEUE_PENDING_MAX = 20;

/** 终态（已注入/失败）只留最近这么多条，给网页标记用；待发条目永不因修剪丢失。 */
export const REMOTE_QUEUE_TERMINAL_MAX = 10;

export const REMOTE_QUEUE_SOURCE = "web";

/** 单条上线正文上限：20 条 pending + 10 条终态 × 4000 仍能装进 relay 256KB 的补发预算。
 *  注入与扩展内存仍保留全文；只有状态帧/queue_get 快照会截。截断必须带 truncated/textLen
 *  标记（R3-3 第 1 项）：UI 拿截断文本当编辑初值保存会静默丢全文，编辑前须按 id 拉全文。 */
const REMOTE_QUEUE_WIRE_TEXT_MAX = 4000;

/** 单条全文回包（queue_get 的 {id, full:true} 模式）字节上限：一次性命令回包不进状态帧与
 *  relay 补发缓存，但仍须装进单帧（扩展侧帧上限 12MB）。1MB 远超手打长文（网页编辑框上限
 *  10 万字），超过即明确报 payload_too_large，不许再截了假装全文（R3-3 第 1 项定版）。 */
export const REMOTE_QUEUE_FULL_TEXT_MAX_BYTES = 1024 * 1024;

export function newRemoteQueueId(): string {
  return "rq_" + crypto.randomBytes(6).toString("hex");
}

/** 图片只上报元数据：排队区要显示张数，但 128KB+ 的 base64 不该每帧重发。 */
function remoteQueueImageMeta(images: any[]): { mimeType: string; bytes: number }[] {
  const out: { mimeType: string; bytes: number }[] = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (!img || typeof img !== "object" || typeof img.data !== "string") continue;
    const mimeType = typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png";
    out.push({ mimeType, bytes: Math.floor((img.data.length * 3) / 4) });
  }
  return out;
}

/** 待发正文的版本指纹（FNV-1a 32 位，对全文逐字计算）：queue_edit 乐观并发的基线。
 *  必须对全文算——投影里的截断文本算出的指纹没有比对意义。UI 从状态帧/queue_get
 *  回包拿到它、编辑保存时以 baseHash 回带，扩展比对不符即 queue_conflict，
 *  不许拿旧稿无声覆盖他端的修改（第 3 轮代码审 C-8）。 */
export function remoteQueueTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** 网页/命令看到的单条形状。正文截到 REMOTE_QUEUE_WIRE_TEXT_MAX；图片只带元数据。
 *  截断时必带 truncated:true + textLen（全文长度）——无标记的截断曾让 UI 以截断文本
 *  为编辑初值、保存即丢全文（R3-3 第 1 项）；全文只许经 queue_get 的 full 模式按需拉。
 *  textHash 恒带（全文指纹，与正文是否截断无关），供编辑基线比对与 UI 缓存失效判定。 */
export function projectRemoteQueueItem(item: RemoteQueueItem): any {
  const truncated = item.text.length > REMOTE_QUEUE_WIRE_TEXT_MAX;
  const out: any = {
    id: item.id,
    segment: item.segment,
    source: item.source,
    text: truncated ? item.text.slice(0, REMOTE_QUEUE_WIRE_TEXT_MAX) : item.text,
    textHash: remoteQueueTextHash(item.text),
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

/** 远程消息送达确认用的文本指纹（空白归一 + 截前 500 字） */
export function deliveryKey(s: string): string {
  return String(s || "").trim().replace(/\s+/g, " ").slice(0, 500);
}

/** 已归一的指纹是否是同一条消息。pi 会在文本后追加 "\\n\\n[Image ...]"（缩放/转码提示），
 *  空白归一后是 " [Image"。不能用裸 startsWith：短消息 "ok" 会把 "ok, 我来处理" 误认成送达。 */
export function deliveryMatches(pendingKey: string, seenKey: string): boolean {
  if (!pendingKey || !seenKey) return false;
  if (seenKey === pendingKey) return true;
  const prefix = pendingKey + " ";
  if (!seenKey.startsWith(prefix)) return false;
  return seenKey.slice(prefix.length).startsWith("[Image");
}

/** 远程消息送达确认窗口：pi 空闲且这么久都没出现这条 user 消息 → 报失败 */
export const DELIVERY_TIMEOUT_MS = 15000;

/** 已空闲后仍未被消费的确认窗口。忙时只续等、不按墙钟杀长回合：排队消息可能等一小时以上的工具，
 *  只有 pi 已经空闲、且从登记起超过这个时长仍未出现这条 user 消息，才判送达失败。 */
export const DELIVERY_MAX_WAIT_MS = 10 * 60 * 1000;

/** 远程 bash：命令长度上限 / 结果回包保留的输出尾部 / 进模型上下文的输出尾部 */
export const BASH_COMMAND_MAX_CHARS = 16000;

export const BASH_RESULT_MAX_CHARS = 1024 * 1024;

export const BASH_CONTEXT_MAX_CHARS = 100 * 1024;

export function normalizeImages(list: any): any[] {
  if (!Array.isArray(list)) return [];
  const out: any[] = [];
  for (const x of list) {
    if (!x || typeof x !== "object" || typeof x.data !== "string" || !x.data) continue;
    out.push({ type: "image", data: x.data, mimeType: typeof x.mimeType === "string" && x.mimeType ? x.mimeType : "image/png" });
  }
  return out;
}

/** 取消息纯文本（string content 或 text 块数组） */
export function msgText(m: any): string {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
  return "";
}

/** content 里有没有图片块。纯附图的 user message_start 正文为空，图片在这里。 */
export function contentHasImage(message: any): boolean {
  const c = message && message.content;
  if (!Array.isArray(c)) return false;
  for (const block of c) {
    if (block && block.type === "image") return true;
  }
  return false;
}

/** 敏感键脱敏（键名命中即打码，值递归处理）——get_settings 用。
 *  命中即打码，**不限于 string**：数值型 token/id、布尔开关同样可能泄密。
 *  `token$` 而不是 `token`：maxTokens / reserveTokens / keepRecentTokens 这类**计数**设置
 *  不能被打成 "***"（压缩阈值面板会全变星号）；accessToken / github_token / token 仍命中。 */
const SENSITIVE_KEY = /api[-_]?key|access[-_]?key|signing[-_]?key|private[-_]?key|session[-_]?key|client[-_]?secret|refresh[-_]?token|auth[-_]?token|jwt|passphrase|authorization|secret|password|passwd|credential|bearer|cookie|token$/i;

export function redactDeep(v: any): any {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, val] of Object.entries(v)) {
      // 命中敏感键 → 只把**这一个值**换成占位符并继续循环。
      // 绝不整个 return：否则 get_settings 会返回 {settings:"***"}，整个设置对象丢失。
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
