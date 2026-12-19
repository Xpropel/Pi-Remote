/**
 * Pure reducers and copy for local prompt waiting (ui_prompt), dialog content cards (dialog_open / close, O1 / O2), and extension status snapshots (ext_status).
 * P7 B2g: moved verbatim from chat/composer/PromptWaiting.tsx (function bodies and types unchanged); relay/useRelay.ts imports from here.
 * PromptWaiting.tsx only imports and re-exports, so removing it in B3c does not affect useRelay or tests. Pure functions loaded directly by node --test.
 */
import { t, tpl } from "../../i18n/index.ts"
export type UiPrompt = {
  /** kind from the event; leave empty if absent rather than guessing. */
  kind: string
  /** title from the event (already truncated to 120 chars by relay); leave empty if absent rather than inventing prompt copy. */
  title: string
  /** Local timestamp when this prompt was first seen (replays with the same kind/title do not reset the timer). */
  startedAt: number
}

export type UiPromptEvent = {
  type?: string
  kind?: unknown
  title?: unknown
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/**
 * Reducer for ui_prompt_start / ui_prompt_end events.
 *  - end clears immediately;
 *  - start creates or updates; replaying the same kind/title (reconnect backfill) keeps startedAt, and a different prompt restarts the timer;
 *  - unknown events return as-is; an empty start only indicates "prompt active" without filling in placeholder content.
 */
export function uiPromptAfterEvent(current: UiPrompt | null, event: UiPromptEvent, now: number): UiPrompt | null {
  if (!event || typeof event !== "object") return current
  if (event.type === "ui_prompt_end") return null
  if (event.type !== "ui_prompt_start") return current
  const kind = textField(event.kind)
  const title = textField(event.title)
  const startedAt = current && current.kind === kind && current.title === title ? current.startedAt : now
  return { kind, title, startedAt }
}

/* ---------------- Dialog observation (O1): reducers for dialog_open/close and ext_status ---------------- */

export type DialogCard = {
  dialogId: string
  /** select / confirm / input / editor / multiselect (custom is not captured per the finalized out-of-scope list). */
  kind: string
  title?: string
  options?: string[]
  /** Total option count (present only when options are truncated by the protocol limit, > options.length). */
  optionsTotal?: number
  /** Minimum selections for multiselect (clamped on the bridge when framing; defaults to 1 if omitted). */
  minSelect?: number
  /** Maximum selections for multiselect (defaults to total options if omitted). */
  maxSelect?: number
  message?: string
  placeholder?: string
  prefill?: string
  /** Host-provided timeout (ms): shows a real deadline countdown when present, otherwise elapsed wait time only. */
  timeout?: number
  /** Frame startedAt (capture time in extension): shared timing anchor across clients instead of local arrival time. */
  startedAt: number
  /** O2 takeover dialog (dialog_open.answerable): web clients can answer directly; observation mode (undefined) is read-only. */
  answerable?: boolean
  /**
   * (b+) this dialog arrived sealed (textEnc) and was opened here:
   * answers to it must be sealed under the room key (valueEnc & co),
   * never sent as plaintext.
   */
  sealed?: boolean
  /**
   * (b+) this dialog arrived sealed but cannot be read on this end:
   * "waiting" = the content key has not arrived / is not held yet,
   * "failed" = the keys held here will never open it. The card carries
   * no text fields and no answer surface; it degrades to a read-only
   * notice (no ciphertext, no invented copy).
   */
  sealedBlocked?: "waiting" | "failed"
}

export type DialogEvent = {
  type?: string
  dialogId?: unknown
  kind?: unknown
  title?: unknown
  options?: unknown
  optionsTotal?: unknown
  minSelect?: unknown
  maxSelect?: unknown
  message?: unknown
  placeholder?: unknown
  prefill?: unknown
  timeout?: unknown
  startedAt?: unknown
  answerable?: unknown
  // (b+) sealed inputs: the relay chain (resolveDialogEvent) consumes
  // these before the reducer sees the event; they are typed here so the
  // reducer can still degrade honestly if a raw sealed event arrives
  // untransformed (frame-gate miss).
  textEnc?: unknown
  sealed?: unknown
  sealedBlocked?: unknown
  outcome?: unknown
  reason?: unknown
  note?: unknown
}

function rawText(value: unknown): string {
  return typeof value === "string" ? value : ""
}

/** dialog_open frame -> content card. Malformed frames missing dialogId/kind do not create a card (returns null; reducer keeps previous state). */
export function normalizeDialogCard(event: DialogEvent, now: number): DialogCard | null {
  const dialogId = textField(event.dialogId)
  const kind = textField(event.kind)
  if (!dialogId || !kind) return null
  const card: DialogCard = {
    dialogId,
    kind,
    startedAt: typeof event.startedAt === "number" && Number.isFinite(event.startedAt) && event.startedAt > 0 ? event.startedAt : now,
  }
  // (b+) sealed-but-unreadable: the card keeps only its identity and
  // timing -- no text fields, no answerable. A raw textEnc reaching this
  // reducer means the resolve step never ran, so degrade to "failed"
  // rather than render an empty answerable shell.
  const blocked: DialogCard["sealedBlocked"] =
    event.sealedBlocked === "waiting" || event.sealedBlocked === "failed"
      ? event.sealedBlocked
      : event.textEnc !== undefined && event.textEnc !== null
        ? "failed"
        : undefined
  if (blocked) {
    card.sealed = true
    card.sealedBlocked = blocked
    if (typeof event.timeout === "number" && Number.isFinite(event.timeout) && event.timeout > 0) card.timeout = event.timeout
    return card
  }
  if (event.sealed === true) card.sealed = true
  const title = textField(event.title)
  if (title) card.title = title
  if (Array.isArray(event.options)) card.options = event.options.map((value) => String(value ?? ""))
  if (typeof event.optionsTotal === "number" && Number.isFinite(event.optionsTotal)) card.optionsTotal = event.optionsTotal
  if (typeof event.minSelect === "number" && Number.isFinite(event.minSelect) && event.minSelect >= 0) card.minSelect = Math.floor(event.minSelect)
  if (typeof event.maxSelect === "number" && Number.isFinite(event.maxSelect) && event.maxSelect >= 0) card.maxSelect = Math.floor(event.maxSelect)
  const message = textField(event.message)
  if (message) card.message = message
  const placeholder = textField(event.placeholder)
  if (placeholder) card.placeholder = placeholder
  const prefill = rawText(event.prefill)
  if (prefill) card.prefill = prefill
  if (event.answerable === true) card.answerable = true
  if (typeof event.timeout === "number" && Number.isFinite(event.timeout) && event.timeout > 0) card.timeout = event.timeout
  return card
}

/** Answer action (phase 1 decision surface): allow = Allow once / confirm acknowledgement; submit carries a value (raw option or input text);
 * deny carries an optional reason -- human-visible only, never sent back to the model (finalized).
 * multiselect (G3) uses submit + values array (set of raw options, mutually exclusive with value). */
export type DialogAnswer = { action: "allow" | "submit" | "deny"; value?: string; values?: string[]; note?: string }

/** Answer send result: ok = accepted by bridge; gone = already handled (answered elsewhere / closed); error = transport failure (retryable). */
export type DialogAnswerResult = "ok" | "gone" | "error"

/** Denied receipt: presentation carrier for dialog_close{reason:"denied"}. Independent of the dialogs list --
 * the card leaves waiting on close, and the receipt keeps only "denied + raw reason" for the user to read and dismiss manually. */
export type DialogReceipt = {
  dialogId: string
  kind: string
  title?: string
  note?: string
  at: number
}

/** dialog_close event -> denial receipt: produced only when reason==="denied"; other close reasons (answered/timeout/aborted) leave no receipt.
 * kind/title are taken from the closed card (the close event itself omits them). */
export function dialogReceiptOf(event: DialogEvent, card: DialogCard | undefined, now = Date.now()): DialogReceipt | null {
  if (!event || typeof event !== "object" || event.type !== "dialog_close") return null
  if (event.reason !== "denied") return null
  const dialogId = textField(event.dialogId) || card?.dialogId || ""
  if (!dialogId) return null
  const receipt: DialogReceipt = { dialogId, kind: card?.kind || "confirm", at: now }
  if (card?.title) receipt.title = card.title
  const note = textField(event.note)
  if (note) receipt.note = note
  return receipt
}

/**
 * Multi-slot reducer for dialog_open / dialog_close.
 *  - open creates or updates in place by dialogId (reconnect backfill with the same id does not duplicate or touch startedAt -- carried in the frame);
 *  - close removes by dialogId; unknown id / malformed frame / unrelated event returns the same reference.
 */
export function dialogsAfterEvent(current: DialogCard[], event: DialogEvent, now = Date.now()): DialogCard[] {
  if (!event || typeof event !== "object") return current
  if (event.type === "dialog_close") {
    const dialogId = textField(event.dialogId)
    if (!dialogId || !current.some((card) => card.dialogId === dialogId)) return current
    return current.filter((card) => card.dialogId !== dialogId)
  }
  if (event.type !== "dialog_open") return current
  const card = normalizeDialogCard(event, now)
  if (!card) return current
  const index = current.findIndex((item) => item.dialogId === card.dialogId)
  if (index < 0) return [...current, card]
  const next = current.slice()
  next[index] = card
  return next
}

export type ExtStatusWidget = {
  key: string
  lines?: string[]
  placement?: string
  factory?: boolean
}

/** Device-owned switch state carried by ext_status (dialog.observe):
 *  the bridge's current remote-answer, approval-gate and ask_user
 *  values. Viewers adopt these on connect instead of pushing their
 *  locally stored prefs over the device; only an explicit settings
 *  change pushes back. */
export type ExtStatusSwitches = {
  dialogRemoteAnswer: boolean
  approvalGate: { enabled: boolean; tier: string }
  askUserEnabled: boolean
}

const EXT_STATUS_GATE_TIERS: readonly string[] = ["high-risk", "all-non-readonly", "list"]

/** Validate the switches block of an ext_status event; null when the
 *  bridge did not report one (older bridges) or it is malformed. */
export function extStatusSwitchesOf(event: { switches?: unknown } | null | undefined): ExtStatusSwitches | null {
  const sw = event?.switches
  if (!sw || typeof sw !== "object" || Array.isArray(sw)) return null
  const rec = sw as { dialogRemoteAnswer?: unknown; approvalGate?: unknown; askUserEnabled?: unknown }
  const gate = rec.approvalGate
  if (typeof rec.dialogRemoteAnswer !== "boolean") return null
  if (typeof rec.askUserEnabled !== "boolean") return null
  if (!gate || typeof gate !== "object" || Array.isArray(gate)) return null
  const g = gate as { enabled?: unknown; tier?: unknown }
  if (typeof g.enabled !== "boolean" || typeof g.tier !== "string" || !EXT_STATUS_GATE_TIERS.includes(g.tier)) return null
  return { dialogRemoteAnswer: rec.dialogRemoteAnswer, approvalGate: { enabled: g.enabled, tier: g.tier }, askUserEnabled: rec.askUserEnabled }
}

export type ExtStatusSnapshot = {
  statuses: Record<string, string>
  widgets: ExtStatusWidget[]
  title: string | null
  working: Record<string, unknown> | null
  /** tap health: { state: "ok" | "failed" | "off" }; when failed, the UI falls back to signal mode and shows a notice. */
  tap: { state: string } | null
  /** Device-side switch truth (remote answer, approval gate, ask_user); null on older bridges. */
  switches: ExtStatusSwitches | null
  at: number
}

export type ExtStatusEvent = {
  type?: string
  statuses?: unknown
  widgets?: unknown
  title?: unknown
  working?: unknown
  tap?: unknown
  switches?: unknown
  at?: unknown
}

/** Full ext_status snapshot reducer: malformed frames (statuses is not an object) keep the previous snapshot instead of clearing. */
export function extStatusAfterEvent(current: ExtStatusSnapshot | null, event: ExtStatusEvent): ExtStatusSnapshot | null {
  if (!event || typeof event !== "object" || event.type !== "ext_status") return current
  if (!event.statuses || typeof event.statuses !== "object" || Array.isArray(event.statuses)) return current
  const statuses: Record<string, string> = {}
  for (const [key, value] of Object.entries(event.statuses)) {
    if (typeof value === "string") statuses[key] = value
  }
  const widgets: ExtStatusWidget[] = []
  if (Array.isArray(event.widgets)) {
    for (const raw of event.widgets) {
      if (!raw || typeof raw !== "object") continue
      const item = raw as { key?: unknown; lines?: unknown; placement?: unknown; factory?: unknown }
      if (typeof item.key !== "string" || !item.key) continue
      const widget: ExtStatusWidget = { key: item.key }
      if (Array.isArray(item.lines)) widget.lines = item.lines.map((line) => String(line ?? ""))
      if (typeof item.placement === "string") widget.placement = item.placement
      if (item.factory === true) widget.factory = true
      widgets.push(widget)
    }
  }
  const tapState = event.tap && typeof event.tap === "object" ? (event.tap as { state?: unknown }).state : undefined
  return {
    statuses,
    widgets,
    title: typeof event.title === "string" ? event.title : null,
    working: event.working && typeof event.working === "object" && !Array.isArray(event.working) ? (event.working as Record<string, unknown>) : null,
    tap: typeof tapState === "string" ? { state: tapState } : null,
    switches: extStatusSwitchesOf(event),
    at: typeof event.at === "number" && Number.isFinite(event.at) ? event.at : 0,
  }
}

const DIALOG_KIND_LABELS: Record<string, string> = {
  select: t("Select"),
  confirm: t("Confirm"),
  input: t("Input"),
  editor: t("Edit"),
  custom: t("Custom"),
}

export function dialogKindLabel(kind: string): string {
  return DIALOG_KIND_LABELS[kind] || kind || t("Popup")
}


/** Timing copy for a single dialog: shows real remaining time when timeout is set, otherwise elapsed wait time (both anchored to frame startedAt). */
export function formatDialogTiming(dialog: DialogCard, now: number): string {
  if (typeof dialog.timeout === "number" && dialog.timeout > 0) {
    return tpl`${formatPromptWait(Math.max(0, dialog.startedAt + dialog.timeout - now))} remaining`
  }
  return tpl`Waited ${formatPromptWait(now - dialog.startedAt)}`
}

/** Wait duration: ticks per second; shows hours only past one hour so the 390px status bar does not stretch. */
export function formatPromptWait(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (value: number) => String(value).padStart(2, "0")
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}
