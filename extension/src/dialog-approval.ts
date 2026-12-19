import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { PROTOCOL } from "./constants";

/* ---------------- Dialog observation (O1: dialog_open/close, ext_status, ext_notify) ----------------
 * Mechanism (verified in pi source, TUI review §3 N2): all extensions share the same uiContext object,
 * ctx.ui is a getter returning it, and methods are resolved by property lookup at call time. Wrapping
 * dialog and fire-and-forget methods on that object (capture args -> pass through) allows passive observation.
 * Because this relies on pi internals rather than documented APIs, three rules are mandatory:
 *  1) Self-check: if ui_prompt_start arrives without a tap capture, mark tap degraded and fall back to signal
 *     mode (UI shows only the ui_prompt waiting bar); expose tap status in host diagnostics.
 *  2) Fail-open: all capture logic is wrapped in try/catch and never affects calls, return values, or throws.
 *  3) Zero local impact: no delay, no altered return values, no changes to local rendering.
 * Wrap once and mark with TAP_TAG: on module reload or session switch, the new Bridge takes over via tapSink
 * without double-wrapping. If the host swaps the ui object, self-check reinstalls the tap.
 * All truncation limits come from PROTOCOL.limits rather than hardcoded numbers. */

/** Tap sink: always points to the currently active Bridge. Wrapped method closures never pin old instances. */
export const tapSink: { bridge: any } = { bridge: null };

export const TAP_TAG = "__piRemoteTapV1";

export const DIALOG_KINDS = new Set(["select", "confirm", "input", "editor"]);

export function dialogText(value: any, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

/** Cap select options: at most dialogOptionsMax items, each dialogOptionChars chars; includes optionsTotal when truncated. */
export function capDialogOptions(value: any): { options: string[]; optionsTotal?: number } {
  if (!Array.isArray(value)) return { options: [] };
  const all = value.map((v) => String(v ?? "").slice(0, PROTOCOL.limits.dialogOptionChars));
  const out: { options: string[]; optionsTotal?: number } = { options: all.slice(0, PROTOCOL.limits.dialogOptionsMax) };
  if (all.length > out.options.length) out.optionsTotal = all.length;
  return out;
}

/** Convert dialog args -> dialog_open frame (observation form). Field rules: protocol/v4.json dialog.observe. */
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
    // Send the selection count range on the frame (used for UI counter and confirm button state),
    // clamped identically to bridge-side validation (dialogAnswerValue) so clients need not guess defaults.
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

/* ---------------- G1 ask_user tool / G2 tool approval gate (design-ask-cards.md §3/§4) ----------------
 * Both produce dialogs by calling the four native ctx.ui methods, so traffic flows through the existing tap
 * pipeline (O1 observe / O2 takeover / fail-open) with no extra protocol frames.
 * G3 multi-select (§5 route B) is the single exception: pi has no native multi-select dialog, so ask_user's
 * multi mode registers a held kind=multiselect dialog directly on the bridge (protocol addition: dialog.multiselect
 * cap + dialog_answer.values); local fallback composes sequential confirm prompts.
 * Switch defaults: ask_user ON (2026-10-30 ruling; PI_REMOTE_ASK_USER=0 opts
 * out), approval gate OFF (PI_REMOTE_APPROVAL_GATE=1 opts in). State lives in
 * bridge memory only (same discipline as dialogRemoteAnswer; a restart
 * returns to these defaults) and changes at runtime via ask_user_switch /
 * approval_gate_switch frames.
 * The approval gate is the only fail-closed point here: if approval cannot be obtained
 * (timeout/cancel/deny/no UI), block the call (§7). Other paths remain fail-open. */

export const ASK_USER_TOOL_NAME = "ask_user";

export const ASK_FREE_TEXT_SENTINEL = "Other (type your own)...";

export const ASK_UNANSWERED_TEXT = "The user did not answer (cancelled or timed out). Make a reasonable assumption to continue and state that assumption in your reply.";

// Pure English wire protocol IDs (no legacy Chinese compatibility).
export const APPROVAL_CHOICE_ONCE = "Allow once";

export const APPROVAL_CHOICE_SESSION = "Allow for this session";

export const APPROVAL_CHOICE_DENY = "Deny";

export const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

export const APPROVAL_SCOPES = ["read-only", "workspace", "full"] as const;

export type ApprovalPolicyScope = (typeof APPROVAL_SCOPES)[number];

export const APPROVAL_READONLY_TOOLS = new Set(["read", "read_file", "grep", "search_files", "ls", "find", "list_files", "tool_search", "searchTools", "search_tools"]);

export const APPROVAL_WORKSPACE_WRITE_TOOLS = new Set(["edit", "edit_file", "write", "write_file"]);

const APPROVAL_COMPOUND_SHELL_RE = /(?:&&|\|\||[;|`<>]|\$\(|&)/;

/** JSON Schema for ask_user parameters (handwritten to stay zero-dependency; pi validates against TypeBox shape). */
export const ASK_USER_PARAMETERS: any = {
  type: "object",
  properties: {
    question: { type: "string", description: "The question to ask the user (single sentence, ideally <= 120 chars; shown verbatim as the dialog title)" },
    options: { type: "array", items: { type: "string" }, description: "Selectable options (2-20 items, each <= 80 chars). Provide options for choice questions; omit for free-text input" },
    recommended: { type: "number", description: "0-based index of the recommended option. Adds the \" (Recommended)\" suffix without pre-selecting" },
    allowFreeText: { type: "boolean", description: "For single-select, append \"Other (type your own)...\" for custom input (default true)" },
    multi: { type: "boolean", description: "When true, options render as a multi-select question (pick multiple items and submit together). Mutually exclusive with kind:\"confirm\"; free-text option is not supported in multi-select" },
    minSelect: { type: "number", description: "Minimum selections required in multi-select (default 1; pass 0 to allow selecting none)" },
    maxSelect: { type: "number", description: "Maximum selections allowed in multi-select (default: number of options)" },
    kind: { type: "string", enum: ["confirm"], description: "Pass \"confirm\" for a binary confirmation prompt (ignores options); detail serves as the description" },
    detail: { type: "string", description: "Description text for kind:\"confirm\" prompts" },
    placeholder: { type: "string", description: "Placeholder text for free-text input" },
    timeoutSec: { type: "number", description: "Response timeout in seconds (10-600). Use longer values for complex questions; defaults to 120 seconds" },
  },
  required: ["question"],
};

/** timeoutSec -> dialog opts.timeout (ms): clamped to 10-600s; invalid/omitted returns undefined (uses protocol default). */
export function askTimeoutMs(timeoutSec: any): number | undefined {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec)) return undefined;
  return Math.min(600, Math.max(10, Math.round(timeoutSec))) * 1000;
}

/** Validate options (§3.1): reject out-of-range inputs so the model rephrases instead of silently truncating semantics. */
export function validateAskOptions(options: any): { ok: true; options: string[] } | { ok: false; error: string } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  if (!Array.isArray(options)) return { ok: false, error: "ask_user options must be an array of strings. Please ask again." };
  if (options.length < 2) return { ok: false, error: `ask_user options require at least 2 items (got ${options.length}). Add more options or omit options for free-text input.` };
  if (options.length > max) return { ok: false, error: `ask_user options allow at most ${max} items (got ${options.length}). Trim the options and ask again.` };
  const out: string[] = [];
  for (const o of options) {
    if (typeof o !== "string" || !o) return { ok: false, error: "ask_user options must be an array of non-empty strings. Please ask again." };
    if (o.length > chars) return { ok: false, error: `ask_user option "${o.slice(0, 20)}..." exceeds the ${chars}-char limit. Shorten the option text and ask again.` };
    out.push(o);
  }
  return { ok: true, options: out };
}

/** Build display options: append " (Recommended)" to the recommended item (marked only, never pre-selected) and optionally
 *  append the free-text sentinel. Total length must not exceed dialogOptionChars (truncate base text before appending marker
 *  so remote frames do not mismatch dialogAnswerValue). Do not append the sentinel when options are already at dialogOptionsMax. */
export function prepareAskOptions(options: string[], recommended: number, allowFreeText: boolean): { display: string[]; recAt: number; sentinelAt: number } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  const display = options.slice();
  let recAt = -1;
  if (Number.isInteger(recommended) && recommended >= 0 && recommended < display.length) {
    recAt = recommended;
    const marker = " (Recommended)";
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
      // Do not unref: the timeout must settle the host dialog; unref would let the process exit before it fires.
      // The countdown tick only triggers redraws and can remain unref'd.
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

/** Multi-select selection count range (§5): minSelect defaults to 1, maxSelect defaults to optionCount;
 *  both clamp into [0, optionCount] with min <= max. Shared by buildDialogOpen, bridge validation, and local fallback. */
export function multiSelectRange(optionCount: number, minSelect?: any, maxSelect?: any): { min: number; max: number } {
  const total = Number.isFinite(optionCount) && optionCount > 0 ? Math.floor(optionCount) : 0;
  let min = Number.isInteger(minSelect) ? minSelect : 1;
  let max = Number.isInteger(maxSelect) ? maxSelect : total;
  min = Math.min(Math.max(0, min), total);
  max = Math.min(Math.max(min, max), total);
  return { min, max };
}

/** Validate multi-select response (§5): values must be a string array; unknown entries are dropped and duplicates
 *  deduplicated (preserving submission order). Returns { ok: false } if the filtered count is outside [min, max],
 *  causing the bridge to reply bad_args without settling the dialog. */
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
  return { content: [{ type: "text", text: `User answered: ${answer}` }], details: { answer, cancelled: false, kind } };
}

/** Canonical multi-select result (§3.3): content joins answers with ", "; details carries both
 *  answers (array) and answer (joined string, matching single-value results for shared renderers). */
export function askResultMultiOk(answers: string[]): any {
  const joined = answers.join(", ");
  return {
    content: [{ type: "text", text: answers.length ? `User answered: ${joined}` : "User answered: (no options selected)" }],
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

/** Check whether a single bash command matches the auto-allow list. Commands with newlines or compound/redirection/subshell metacharacters are rejected. */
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

/** Resolve a real path (including non-existent child segments and dangling symlinks): walk up to the nearest existing
 *  ancestor and expand symlinks so workspace symlinks pointing at /etc or ~/.ssh cannot bypass boundary checks.
 *  Returns null on symlink loops (fail-closed). */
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

/** Check whether targetPath stays inside rootDir (expands ~ and resolves symlinks to catch out-of-bounds writes). */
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

/** Approval gate policy (§4.2): returns true if confirmation is required.
 *  high-risk (default): prompt on destructive or unknown hints; allow readOnly.
 *  all-non-readonly: prompt on everything except readOnly. list: prompt only for names in list (ignores hints). */
export function approvalGateDecision(tier: string, toolName: string, annotations: any, list: string[]): boolean {
  if (tier === "list") return Array.isArray(list) && list.includes(toolName);
  const readOnly = !!annotations && annotations.readOnlyHint === true;
  const destructive = !!annotations && annotations.destructiveHint === true;
  if (tier === "all-non-readonly") return !readOnly;
  if (destructive) return true;
  if (readOnly) return false;
  return true;
}

/** Summary of tool input for the approval card (§4.3, human-facing only): bash/powershell command, write/edit path, or truncated JSON. */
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

/** Wrap a dialog method: check O2 takeover first (hold promise awaiting remote decision); otherwise run O1 observation
 *  (capture -> pass through -> emit dialog_close on settle, returning the original promise unchanged).
 *  Takeover checks are wrapped in try/catch and fall back to pass-through (fail-open). */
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

/** Wrap a fire-and-forget UI method: capture args first, then pass through unchanged. */
export function makeObserveMethod(ui: any, orig: any, name: string): any {
  const wrapped: any = function (...args: any[]) {
    try { if (tapSink.bridge) tapSink.bridge.noteUiObserve(name, args); } catch {}
    return orig.apply(ui, args);
  };
  wrapped[TAP_TAG] = name;
  return wrapped;
}
