import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { PROTOCOL } from "./constants";

/* ---------------- 对话框观察（O1：dialog_open/close、ext_status、ext_notify） ----------------
 * 机制（pi 源码查实，审查 TUI 章 §三 N2）：全部扩展共用同一个 uiContext 对象，
 * ctx.ui 是返回它的 getter，方法在调用时按属性查找——把该对象上的 dialog 与
 * fire-and-forget 方法 wrap 一层（捕获入参 → 原样透传原方法），即可被动观测。
 * 这依赖 pi 的实现细节而非文档 API，因此三件纪律是硬验收（定版说明第一部分 §1）：
 *  ①自检：ui_prompt_start 到达而 tap 未捕获到对应调用 → 判失效、回退信号模式（UI 只剩
 *    ui_prompt 等待条，即今天的行为）、Host 诊断 tap 字段可见；
 *  ②fail-open：捕获逻辑全包 try，绝不影响原方法的调用、返回值与抛出；
 *  ③本机零感知：不延迟、不改返回值、不改本机任何呈现。
 * wrap 只做一次并打标记（TAP_TAG）：模块重求值/换会话时新 Bridge 通过 tapSink 接管
 * 已 wrap 的方法，不叠第二层。宿主重设 context（ui 对象换了）时在 ui_prompt_start
 * 的自检路径里自愈重装。
 * 截断口径全部取 PROTOCOL.limits（协议登记值），不在代码里另立数字。 */

/** tap 出口：永远指向当前活跃的 Bridge。已 wrap 方法的闭包只认它，不绑旧实例。 */
export const tapSink: { bridge: any } = { bridge: null };

export const TAP_TAG = "__piRemoteTapV1";

export const DIALOG_KINDS = new Set(["select", "confirm", "input", "editor"]);

export function dialogText(value: any, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

/** select 选项封顶：最多 dialogOptionsMax 项、每项 dialogOptionChars 字；被截时带 optionsTotal 总数。 */
export function capDialogOptions(value: any): { options: string[]; optionsTotal?: number } {
  if (!Array.isArray(value)) return { options: [] };
  const all = value.map((v) => String(v ?? "").slice(0, PROTOCOL.limits.dialogOptionChars));
  const out: { options: string[]; optionsTotal?: number } = { options: all.slice(0, PROTOCOL.limits.dialogOptionsMax) };
  if (all.length > out.options.length) out.optionsTotal = all.length;
  return out;
}

/** 四种 dialog 的入参 → dialog_open 帧（观察形态）。字段口径见 protocol/v4.json 的 dialog.observe。 */
export function buildDialogOpen(kind: string, args: any[], dialogId: string, startedAt: number): any {
  const ev: any = { type: "dialog_open", dialogId, kind, startedAt };
  const title = dialogText(args[0], PROTOCOL.limits.dialogTitleMax);
  if (title !== undefined) ev.title = title;
  if (kind !== "editor") {
    const opts = args[2];
    const timeout = opts && typeof opts === "object" ? opts.timeout : undefined;
    if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) ev.timeout = timeout;
  }
  if (kind === "select" || kind === "multiselect") Object.assign(ev, capDialogOptions(args[1]));
  // Approval-gate selects carry the full command after a newline in the
  // prompt (see checkToolCallApproval): split it into title + message so
  // the card renders the complete command in its body instead of losing
  // everything past the 120-char title cap. Only the gate's own option
  // triple marks a select as an approval; other selects keep the prompt
  // verbatim in the title, exactly as before.
  if (kind === "select" && typeof args[0] === "string" && args[0].includes("\n")) {
    const opts = (ev as any).options as string[] | undefined;
    if (opts && opts.length === 3 && opts[0] === APPROVAL_CHOICE_ONCE && opts[1] === APPROVAL_CHOICE_SESSION && opts[2] === APPROVAL_CHOICE_DENY) {
      const nl = args[0].indexOf("\n");
      const rest = args[0].slice(nl + 1).trim();
      if (rest) {
        ev.title = args[0].slice(0, nl).slice(0, PROTOCOL.limits.dialogTitleMax);
        ev.message = rest.slice(0, PROTOCOL.limits.dialogTextMax);
      }
    }
  }
  if (kind === "multiselect") {
    // 多选的选择数区间随帧下发（卡面计数与确认按钮可用性靠它）：组帧时按选项数钳制一遍，
    // 与桥侧裁决（dialogAnswerValue）同口径，消费端不必再猜缺省值
    const range = multiSelectRange(Array.isArray(args[1]) ? args[1].length : 0, args[2]?.minSelect, args[2]?.maxSelect);
    ev.minSelect = range.min;
    ev.maxSelect = range.max;
  } else if (kind === "confirm") {
    const message = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (message !== undefined) ev.message = message;
  } else if (kind === "input") {
    const placeholder = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (placeholder !== undefined) ev.placeholder = placeholder;
  } else if (kind === "editor") {
    const prefill = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (prefill !== undefined) ev.prefill = prefill;
  }
  return ev;
}

/* ---------------- G1 ask_user 工具 / G2 工具审批门（design-ask-cards.md §3/§4） ----------------
 * 两者都是 dialog 的「生产者」：只调 ctx.ui 四种原生 dialog，全部流量走既有 tap 管道
 * （O1 观察 / O2 接管 / fail-open），本节不新增任何帧、不改协议。
 * G3 多选（§5 路线 B）是唯一例外：pi 无多选 dialog，ask_user 的 multi 形态由桥直接向
 * dialog 子系统登记 kind=multiselect 的持留 dialog（协议增量只有 dialog.multiselect
 * 一个 cap + dialog_answer 的 values 字段），本机兜底仍只用既有 confirm 拼装。
 * Switch defaults: ask_user ON (2026-10-30 ruling; PI_REMOTE_ASK_USER=0 opts
 * out), approval gate OFF (PI_REMOTE_APPROVAL_GATE=1 opts in). State lives in
 * bridge memory only (same discipline as dialogRemoteAnswer; a restart
 * returns to these defaults) and changes at runtime via ask_user_switch /
 * approval_gate_switch frames.
 * 审批门是本节唯一的 fail-closed 点：需要问而问不到（超时/取消/拒绝/无 UI）一律 block，
 * 那是审批语义本身（§7），其余路径维持 fail-open 红线。 */

export const ASK_USER_TOOL_NAME = "ask_user";

export const ASK_FREE_TEXT_SENTINEL = "其他（自己输入）…";

export const ASK_UNANSWERED_TEXT = "用户未作答（取消或超时）。请自行做出合理假设继续，并在回复中声明该假设。";

// Stable wire values: local labels are English, answers keep these protocol IDs.
export const APPROVAL_CHOICE_ONCE = "允许一次";

export const APPROVAL_CHOICE_SESSION = "本会话都允许";

export const APPROVAL_CHOICE_DENY = "拒绝";

export const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

export const APPROVAL_SCOPES = ["read-only", "workspace", "full"] as const;

export type ApprovalPolicyScope = (typeof APPROVAL_SCOPES)[number];

export const APPROVAL_READONLY_TOOLS = new Set(["read", "read_file", "grep", "search_files", "ls", "find", "list_files", "tool_search", "searchTools", "search_tools"]);

export const APPROVAL_WORKSPACE_WRITE_TOOLS = new Set(["edit", "edit_file", "write", "write_file"]);

const APPROVAL_COMPOUND_SHELL_RE = /(?:&&|\|\||[;|`<>]|\$\(|&)/;

/** ask_user 的参数 schema（手写 JSON Schema，与本文件零依赖口径一致；pi 按 TypeBox 结构校验）。 */
export const ASK_USER_PARAMETERS: any = {
  type: "object",
  properties: {
    question: { type: "string", description: "要问用户的问题（一句话，建议 ≤120 字，会原样显示为对话框标题）" },
    options: { type: "array", items: { type: "string" }, description: "可选项（2-20 项，每项 ≤80 字）。给出 options 即单选提问；不给则为自由文本提问" },
    recommended: { type: "number", description: "推荐项下标（0 起）。只加「（推荐）」标记，不预选" },
    allowFreeText: { type: "boolean", description: "单选时是否在末尾加「其他（自己输入）…」供用户自己输入（默认 true）" },
    multi: { type: "boolean", description: "true 时 options 为多选提问（可勾选多项后统一提交）。与 kind:\"confirm\" 互斥；多选不支持「其他（自己输入）…」自由项" },
    minSelect: { type: "number", description: "多选最少选几项（缺省 1；传 0 表示可以一项都不选）" },
    maxSelect: { type: "number", description: "多选最多选几项（缺省为选项总数）" },
    kind: { type: "string", enum: ["confirm"], description: "传 \"confirm\" 时为二元确认提问（忽略 options），detail 作为确认说明" },
    detail: { type: "string", description: "confirm 提问的说明文本" },
    placeholder: { type: "string", description: "自由文本输入框的占位提示" },
    timeoutSec: { type: "number", description: "等待作答的超时秒数（10-600）。复杂问题可给更长；缺省走 120 秒兜底" },
  },
  required: ["question"],
};

/** timeoutSec → dialog 的 opts.timeout（毫秒）：钳制 10-600 秒，非法/缺省回 undefined（走协议兜底）。 */
export function askTimeoutMs(timeoutSec: any): number | undefined {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec)) return undefined;
  return Math.min(600, Math.max(10, Math.round(timeoutSec))) * 1000;
}

/** options 校验（§3.1）：超限直接拒绝让模型改问法，不静默截断——截断选项会改变语义。 */
export function validateAskOptions(options: any): { ok: true; options: string[] } | { ok: false; error: string } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  if (!Array.isArray(options)) return { ok: false, error: "ask_user 的 options 必须是字符串数组。请重新提问。" };
  if (options.length < 2) return { ok: false, error: `ask_user 的 options 至少需要 2 项（当前 ${options.length} 项）。请补足选项，或改用自由文本提问（不传 options）。` };
  if (options.length > max) return { ok: false, error: `ask_user 的 options 最多 ${max} 项（当前 ${options.length} 项）。请精简选项后重新提问。` };
  const out: string[] = [];
  for (const o of options) {
    if (typeof o !== "string" || !o) return { ok: false, error: "ask_user 的 options 必须是非空字符串数组。请重新提问。" };
    if (o.length > chars) return { ok: false, error: `ask_user 的选项「${o.slice(0, 20)}…」超过 ${chars} 字上限。请缩短选项文案后重新提问。` };
    out.push(o);
  }
  return { ok: true, options: out };
}

/** 展示用选项组装：推荐项加「（推荐）」标记（只标记不预选，§3.1）；末尾按需加哨兵自由项。
 *  标记后总长不许超 dialogOptionChars——超了先截正文再加标记，否则远程帧截断会让
 *  应答值与原始选项对不上（dialogAnswerValue 按原文校验）。选项已满 dialogOptionsMax 时
 *  不再加哨兵（帧里放不下，远程端看不见）。 */
export function prepareAskOptions(options: string[], recommended: number, allowFreeText: boolean): { display: string[]; recAt: number; sentinelAt: number } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  const display = options.slice();
  let recAt = -1;
  if (Number.isInteger(recommended) && recommended >= 0 && recommended < display.length) {
    recAt = recommended;
    const marker = "（推荐）";
    const base = display[recAt];
    display[recAt] = (base.length + marker.length > chars ? base.slice(0, Math.max(0, chars - marker.length)) : base) + marker;
  }
  let sentinelAt = -1;
  if (allowFreeText && display.length < max && !display.includes(ASK_FREE_TEXT_SENTINEL)) {
    display.push(ASK_FREE_TEXT_SENTINEL);
    sentinelAt = display.length - 1;
  }
  return { display, recAt, sentinelAt };
}

/* ---------------- A-1: safe local (terminal) select for ask_user ----------------
 * pi's own ctx.ui.select selector owns the keyboard while it is open: it
 * handles only up/down/confirm/cancel, silently drops every printable
 * character, and resolves ANY Enter as "confirm the highlighted option"
 * (index 0 at first). A user who types a follow-up message at the
 * terminal while a question is pending therefore loses the message (the
 * editor is displaced, the keystrokes go nowhere) and unintentionally
 * answers the question with option 1. The renderer below restores the
 * web card's semantics at the terminal: selection is explicit (arrow
 * keys, then Enter with an empty input buffer); typed text accumulates
 * in a buffer instead, and Enter with a non-empty buffer resolves as
 * the free-text answer when the question allows one, or is ignored
 * (selector stays open) when it does not. The key handling is a pure
 * state machine so it can be unit-tested without a TUI; the component
 * built on top of it is a thin shell. */

export interface AskSelectState { selectedIndex: number; typed: string }

export type AskSelectKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "confirm" }
  | { kind: "cancel" }
  | { kind: "backspace" }
  | { kind: "chars"; text: string };

export type AskSelectOutcome =
  | { type: "continue" }
  | { type: "pick"; value: string }
  | { type: "text"; value: string }
  | { type: "cancel" };

/** Marker object a settled local select returns for a typed free-text
 *  answer, so the caller can tell it apart from a picked display option
 *  (a picked option is always one of the display strings). */
export interface AskLocalFreeText { __askLocalFreeText: string }

export function isAskLocalFreeText(value: any): value is AskLocalFreeText {
  return !!value && typeof value === "object" && typeof value.__askLocalFreeText === "string";
}

export function createAskSelectState(): AskSelectState {
  return { selectedIndex: 0, typed: "" };
}

/** Normalize one raw terminal input chunk into semantic keys. A chunk is
 *  usually a single key event, but a paste (or a batched send) can carry
 *  many characters at once, so this returns a list. Inside a multi-char
 *  chunk CR/LF count as spaces (a pasted multi-line message must not
 *  fire confirm mid-paste); a chunk that is only CR/LF is the Enter key.
 *  `kb` is the host keybindings manager when available (its select
 *  bindings win over the raw-sequence fallbacks). */
export function normalizeAskSelectKeys(data: string, kb?: any): AskSelectKey[] {
  if (typeof data !== "string" || data === "") return [];
  const matches = (action: string): boolean => {
    try { return !!(kb && typeof kb.matches === "function" && kb.matches(data, action)); } catch { return false; }
  };
  if (matches("tui.select.cancel") || data === "\x03") return [{ kind: "cancel" }];
  if (matches("tui.select.up") || data === "\x1b[A" || data === "\x1bOA") return [{ kind: "up" }];
  if (matches("tui.select.down") || data === "\x1b[B" || data === "\x1bOB") return [{ kind: "down" }];
  if (matches("tui.select.confirm")) return [{ kind: "confirm" }];
  if (data === "\x1b") return [{ kind: "cancel" }];
  if (data === "\r" || data === "\n") return [{ kind: "confirm" }];
  if (data === "\x7f" || data === "\b") return [{ kind: "backspace" }];
  // Bracketed paste: unwrap it and treat the payload as typed text.
  let text = data;
  const paste = text.match(/^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/);
  if (paste) text = paste[1];
  if (text.startsWith("\x1b")) return []; // any other escape sequence (mouse, function keys): ignore
  // A batched chunk can end with the Enter key (send-keys style): split a
  // trailing CR/LF off so it still confirms after the text has landed.
  let trailingConfirm = false;
  if (text.length > 1 && /[\r\n]$/.test(text)) {
    trailingConfirm = true;
    text = text.replace(/[\r\n]+$/, "");
  }
  const clean = text.replace(/[\r\n]+/g, " ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const out: AskSelectKey[] = [];
  if (clean) out.push({ kind: "chars", text: clean });
  if (trailingConfirm) out.push({ kind: "confirm" });
  return out;
}

/** Advance the local-select state machine by one semantic key. Note what
 *  is deliberately NOT here: j/k are ordinary typed characters (a
 *  message may start with them), and digits never select an option (a
 *  message may start with a digit). Only the arrow keys move the
 *  highlight, and only Enter on an empty buffer confirms it. */
export function askSelectApplyKey(state: AskSelectState, display: string[], key: AskSelectKey, allowFreeText: boolean): AskSelectOutcome {
  switch (key.kind) {
    case "up":
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      return { type: "continue" };
    case "down":
      state.selectedIndex = Math.min(Math.max(0, display.length - 1), state.selectedIndex + 1);
      return { type: "continue" };
    case "backspace":
      state.typed = Array.from(state.typed).slice(0, -1).join("");
      return { type: "continue" };
    case "chars":
      state.typed += key.text;
      return { type: "continue" };
    case "cancel":
      return { type: "cancel" };
    case "confirm": {
      if (!state.typed.trim()) {
        const value = display[state.selectedIndex];
        return value === undefined ? { type: "continue" } : { type: "pick", value };
      }
      // Text was typed: it must never silently turn into "option 1".
      // With a free-text slot the text IS the answer; without one the
      // Enter is ignored and the selector stays open (text stays
      // editable, Esc still cancels the question).
      if (!allowFreeText) return { type: "continue" };
      return { type: "text", value: state.typed };
    }
  }
  return { type: "continue" };
}

/** The ctx.ui.custom() component factory for the safe local select: a
 *  thin shell over normalizeAskSelectKeys + askSelectApplyKey. Settles
 *  exactly once -- a picked display string, an AskLocalFreeText marker,
 *  or undefined for cancel / timeout / abort (pi's select cancel value,
 *  so the caller normalizes it to "unanswered" as before). Rendering is
 *  plain text on purpose: no theme or width-helper dependency. */
export function askSelectComponentFactory(title: string, display: string[], opts: any, allowFreeText: boolean): (tui: any, theme: any, kb: any, done: (result: any) => void) => any {
  return (tui: any, _theme: any, kb: any, done: (result: any) => void) => {
    const state = createAskSelectState();
    let settled = false;
    let timer: any = null;
    let tick: any = null;
    let onAbort: (() => void) | null = null;
    const signal = opts && typeof opts === "object" ? opts.signal : null;
    const timeoutMs = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? opts.timeout : 0;
    const deadline = timeoutMs ? Date.now() + timeoutMs : 0;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (tick) { clearInterval(tick); tick = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
        onAbort = null;
      }
    };
    const settle = (result: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      done(result);
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        // Settle on the next tick so the host finishes mounting first.
        setTimeout(() => settle(undefined), 0);
      } else {
        onAbort = () => settle(undefined);
        try { signal.addEventListener("abort", onAbort, { once: true }); } catch { onAbort = null; }
      }
    }
    if (timeoutMs) {
      timer = setTimeout(() => settle(undefined), timeoutMs);
      // 不 unref：超时一到就要 settle 掉宿主弹窗，unref 会让进程在定时器触发前退出。
      // 倒计时 tick 只是重绘，仍然可以 unref。
      // Keep the countdown in the title roughly current.
      tick = setInterval(() => { try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {} }, 1000);
      if (tick && typeof tick.unref === "function") tick.unref();
    }
    const clip = (line: string, width: number): string => {
      if (!width || width <= 0) return line;
      const chars = Array.from(line);
      return chars.length > width ? chars.slice(0, width).join("") : line;
    };
    return {
      render(width: number): string[] {
        const lines: string[] = [];
        let heading = title;
        if (deadline) heading = `${title} (${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s)`;
        lines.push(heading, "");
        for (let i = 0; i < display.length; i++) {
          lines.push((i === state.selectedIndex ? "→ " : "  ") + display[i]);
        }
        lines.push("");
        if (state.typed) {
          lines.push(`Typing: ${state.typed}`);
          lines.push(allowFreeText
            ? "Enter = submit this text · Backspace to edit · Esc to cancel"
            : "Choose an option: clear typed text with Backspace, then use ↑↓ + Enter · Esc to cancel");
        } else {
          lines.push(allowFreeText
            ? "↑↓ to choose · Enter to confirm · Type a custom answer"
            : "↑↓ to choose · Enter to confirm");
        }
        return lines.map((l) => clip(l, width));
      },
      handleInput(data: string) {
        if (settled) return;
        for (const key of normalizeAskSelectKeys(data, kb)) {
          const out = askSelectApplyKey(state, display, key, allowFreeText);
          if (out.type === "pick") { settle(out.value); return; }
          if (out.type === "text") { settle({ __askLocalFreeText: out.value }); return; }
          if (out.type === "cancel") { settle(undefined); return; }
        }
        try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {}
      },
      dispose() { cleanup(); },
    };
  };
}

/** 多选的选择数区间（§5）：minSelect 缺省 1、maxSelect 缺省选项总数；两者钳进
 *  [0, 选项数] 且 min ≤ max。组帧（buildDialogOpen）、桥侧裁决、本机兜底共用同一口径。 */
export function multiSelectRange(optionCount: number, minSelect?: any, maxSelect?: any): { min: number; max: number } {
  const total = Number.isFinite(optionCount) && optionCount > 0 ? Math.floor(optionCount) : 0;
  let min = Number.isInteger(minSelect) ? minSelect : 1;
  let max = Number.isInteger(maxSelect) ? maxSelect : total;
  min = Math.min(Math.max(0, min), total);
  max = Math.min(Math.max(min, max), total);
  return { min, max };
}

/** 多选应答校验（§5）：values 必须为字符串数组；不在选项表内的伪造值过滤掉、重复值去重
 *  （按提交顺序保留）；过滤后的项数不满足 [min, max] 回 { ok:false }——桥侧据此回
 *  bad_args 且不落定（卡留在原地改选重交），本机兜底产出同理按未作答收口。 */
export function validateMultiValues(options: string[], values: any, min: number, max: number): { ok: true; values: string[] } | { ok: false } {
  if (!Array.isArray(values)) return { ok: false };
  const allowed = new Set(options);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" || !allowed.has(v) || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  if (out.length < min || out.length > max) return { ok: false };
  return { ok: true, values: out };
}

export function askResultOk(answer: string, kind: string): any {
  return { content: [{ type: "text", text: `用户回答：${answer}` }], details: { answer, cancelled: false, kind } };
}

/** 多选的规范结果（§3.3 的多选形态）：content 为顿号连接的全文，details 同时带
 *  answers 数组（逐项）与 answer 连接串（与单值形态同名字段，方便渲染/重建共用）。 */
export function askResultMultiOk(answers: string[]): any {
  const joined = answers.join("、");
  return {
    content: [{ type: "text", text: answers.length ? `用户回答：${joined}` : "用户回答：（未选择任何项）" }],
    details: { answer: joined, answers, cancelled: false, kind: "multiselect" },
  };
}

export function askResultUnanswered(reason?: string): any {
  const details: any = { cancelled: true };
  if (reason) details.reason = reason;
  return { content: [{ type: "text", text: ASK_UNANSWERED_TEXT }], details };
}

export function askResultError(message: string): any {
  return { content: [{ type: "text", text: message }], details: { cancelled: false, error: true }, isError: true };
}

/** 判断单条 bash 命令是否命中免审名单。包含换行或复合/重定向/子壳元字符的命令一律拒绝免审。 */
export function approvalCommandMatchesAllowlist(command: string, allowlist: readonly string[]): boolean {
  if (typeof command !== "string" || !Array.isArray(allowlist) || allowlist.length === 0) return false;
  const trimmedEnd = command.replace(/[\r\n]+$/, "");
  if (!trimmedEnd.trim() || /[\r\n]/.test(trimmedEnd)) return false;
  const normalized = trimmedEnd.trim();
  if (APPROVAL_COMPOUND_SHELL_RE.test(normalized)) return false;
  for (const rawPattern of allowlist) {
    if (typeof rawPattern !== "string") continue;
    const pattern = rawPattern.trim();
    if (!pattern || /[\u0000-\u001f\u007f]/.test(pattern)) continue;
    if (pattern.indexOf("*") < 0) {
      if (normalized === pattern) return true;
      continue;
    }
    const regexSource = "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
    try {
      if (new RegExp(regexSource).test(normalized)) return true;
    } catch {}
  }
  return false;
}

/** 解析真实路径（含尚未创建的子路径与悬空符号链接）：逐级上溯到最近存在的祖先并解开符号链接，
 *  防止工作区内符号链接指向 /etc 或 ~/.ssh 等越界位置绕过 workspace 边界检查。符号链接循环返回 null（fail-closed）。 */
function resolveRealOrAncestor(p: string, maxLinks = 40): string | null {
  let cur = path.resolve(p);
  let remaining = maxLinks;
  while (remaining-- > 0) {
    try {
      return fs.realpathSync(cur);
    } catch {}
    const suffix: string[] = [];
    let walk = cur;
    let followedLink = false;
    for (;;) {
      try {
        const lst = fs.lstatSync(walk);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(walk);
          const resolvedLink = path.resolve(path.dirname(walk), linkTarget);
          cur = suffix.length ? path.join(resolvedLink, ...suffix) : resolvedLink;
          followedLink = true;
          break;
        }
      } catch {}
      const parent = path.dirname(walk);
      if (parent === walk) return cur;
      suffix.unshift(path.basename(walk));
      walk = parent;
      try {
        const realAncestor = fs.realpathSync(walk);
        return path.join(realAncestor, ...suffix);
      } catch {}
    }
    if (!followedLink) return cur;
  }
  return null;
}

/** 判断目标路径是否落在工作区根目录内（展开 ~ 并解析真实路径与符号链接，准确识别越界写入）。 */
export function approvalPathWithinRoot(targetPath: string, rootDir: string): boolean {
  if (typeof targetPath !== "string" || typeof rootDir !== "string") return false;
  const raw = targetPath.trim();
  const rootRaw = rootDir.trim();
  if (!raw || !rootRaw || raw.includes("\0") || rootRaw.includes("\0")) return false;
  let expanded = raw;
  if (raw === "~") expanded = os.homedir();
  else if (/^~[\\/]/.test(raw)) expanded = path.join(os.homedir(), raw.slice(2));
  const resolvedRoot = path.resolve(rootRaw);
  const resolvedTarget = path.resolve(resolvedRoot, expanded);
  const realRoot = resolveRealOrAncestor(resolvedRoot);
  const realTarget = resolveRealOrAncestor(resolvedTarget);
  if (!realRoot || !realTarget) return false;
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 审批门策略判定（§4.2 三档）：返回 true = 需要弹窗确认。
 *  high-risk（建议默认）：destructive 问；readOnly 放行；hints 缺失/未知按「非只读、可能破坏」问。
 *  all-non-readonly：非 readOnly 一律问。list：名单命中才问，hints 不参与。 */
export function approvalGateDecision(tier: string, toolName: string, annotations: any, list: string[]): boolean {
  if (tier === "list") return Array.isArray(list) && list.includes(toolName);
  const readOnly = !!annotations && annotations.readOnlyHint === true;
  const destructive = !!annotations && annotations.destructiveHint === true;
  if (tier === "all-non-readonly") return !readOnly;
  if (destructive) return true;
  if (readOnly) return false;
  return true;
}

/** 审批卡入参摘要（§4.3，只供人看、不回模型）：bash 取命令首行，write/edit 取路径，其余 JSON 截断。 */
export function approvalSummary(toolName: string, input: any): string {
  const max = PROTOCOL.limits.dialogTextMax;
  try {
    const inp = input && typeof input === "object" ? input : {};
    if ((toolName === "bash" || toolName === "powershell") && typeof inp.command === "string") {
      // Full command, not just the first line: the approval card shows this
      // as its message body (buildDialogOpen splits it out of the prompt),
      // and approving a command you cannot fully read is the failure mode
      // the gate exists to prevent. Capped at dialogTextMax like every
      // other dialog text field.
      return inp.command.slice(0, max);
    }
    if ((toolName === "write" || toolName === "edit") && typeof inp.path === "string") {
      return inp.path.slice(0, max);
    }
    const s = JSON.stringify(input ?? {});
    return (typeof s === "string" ? s : "").slice(0, max);
  } catch { return ""; }
}

/** Block-reason text for an approval prompt that did not approve (§4):
 *  the model (and anyone reading the transcript) must be able to tell WHY
 *  the call did not run. Only an explicit refusal -- the local pick of the
 *  deny option, or a remote dialog_answer with action "deny" (settle
 *  reason "denied") -- may be reported as the user rejecting the call. A
 *  bridge-side timeout means nobody answered; any other unresolved
 *  outcome (terminal Esc, abort, session teardown) means the confirmation
 *  never completed. Neither may borrow the rejection wording. */
export function approvalBlockReason(picked: any, settleReason: string): string {
  if (picked === APPROVAL_CHOICE_DENY || settleReason === "denied") return "The user denied this tool call.";
  if (settleReason === "timeout") return "Pi-Remote approval gate: confirmation timed out; nobody responded. This tool call was blocked.";
  return "Pi-Remote approval gate: confirmation was not completed (cancelled or interrupted). This tool call was blocked.";
}

/** dialog 方法的 wrap：O2 接管判定 → 命中则桥持 promise 等远程裁决；否则 O1 观察路径
 * （捕获 → 原样透传 → settle 时发 dialog_close，原 promise 本体返回，不换对象）。
 * 接管判定全包 try：任何异常都落回透传（fail-open 红线，定版说明第一部分 §2）。 */
export function makeDialogMethod(ui: any, orig: any, kind: string): any {
  const wrapped: any = function (...args: any[]) {
    const bridge = tapSink.bridge;
    if (bridge) {
      try {
        const held = bridge.beginDialog(kind, args, () => orig.apply(ui, args));
        if (held) return held;
      } catch {}
    }
    let dialogId: string | null = null;
    try { dialogId = tapSink.bridge ? tapSink.bridge.noteDialogCapture(kind, args) : null; } catch {}
    let result: any;
    try {
      result = orig.apply(ui, args);
    } catch (e) {
      try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "error"); } catch {}
      throw e;
    }
    try {
      if (result && typeof result.then === "function") {
        result.then(
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "resolved"); } catch {} },
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "rejected"); } catch {} },
        );
      } else if (dialogId && tapSink.bridge) {
        tapSink.bridge.noteDialogClosed(dialogId, "resolved");
      }
    } catch {}
    return result;
  };
  wrapped[TAP_TAG] = kind;
  return wrapped;
}

/** fire-and-forget 方法的 wrap：先捕获、再原样透传，返回值不动。 */
export function makeObserveMethod(ui: any, orig: any, name: string): any {
  const wrapped: any = function (...args: any[]) {
    try { if (tapSink.bridge) tapSink.bridge.noteUiObserve(name, args); } catch {}
    return orig.apply(ui, args);
  };
  wrapped[TAP_TAG] = name;
  return wrapped;
}
