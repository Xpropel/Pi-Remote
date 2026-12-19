import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { Button, CodeChip, InlineLink, ReceiptLine } from "@/components/kit"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { PiSegmentedBar } from "@/components/pi/shared/PiMicroWidgets"
import { usePiStatic } from "@/components/pi/shared/layers"
import { hapticSelection, hapticSuccess, hapticWarning } from "@/platform/haptics"
import { Check, CircleHelp, ShieldCheck } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { translate } from "@/i18n"
import { localizeOptionLabel } from "@/i18n/serverMessages"
import { piClock, piDuration } from "@/components/pi/shared/format"
import {
  APPROVAL_ANNOUNCE_IDLE,
  APPROVAL_WARN_MS,
  approvalAnnounceStep,
  approvalQuestionOf,
  type ApprovalAnnounceState,
} from "@/pi/model/approvalAnnounce"
import { T_ATTENTION, T_ERROR, T_SECONDARY } from "./styles"
import type { PiDialogCard } from "@/components/pi/shared/types"
import { approvalPartsOf, ASK_FREE_TEXT_SENTINEL, dialogIsApproval, dialogSealedBlockedText } from "@/pi/model/dialogCard"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

export type PiApprovalState = "open" | "sending" | "failed" | "answered-elsewhere" | "denied" | "expired" | "stopped"

/** How long a collapsed gray receipt (denied / timed out) stays visible before disappearing (section 3.4, M-06) */
export const PI_APPROVAL_RECEIPT_MS = 8000
/** When this many ms remain, announce "10 seconds left" once more to screen readers (section 4.7; matches APPROVAL_WARN_MS in pi/model/approvalAnnounce.ts) */
export const PI_APPROVAL_WARN_MS = APPROVAL_WARN_MS

export interface PiApprovalCardProps {
  dialog: PiDialogCard
  now: number
  variant: "desktop" | "phone"
  state?: PiApprovalState
  /** Reason for failed / rationale for denied */
  note?: string
  /** Option currently being sent when state is sending */
  answering?: string
  /** Max card height (mobile dock <= 50% visual viewport; scrolls inside beyond this) */
  maxHeight?: number
  /**
   * Interactive mode (P5.4): answer callback. select option click = submit raw option text; confirm "Allow" = allow; input / editor "Submit" = submit entered text;
   * "Reject and explain why..." / confirm "Deny" expands reason input first, "Confirm rejection" = deny (note optional, human-visible only). Matches chat/composer/PromptWaiting.tsx.
   * Omitted = display-only (gallery).
   */
  onAnswer?: (answer: PiApprovalAnswer) => void
  /** In-card "Retry" when state is failed */
  onRetry?: () => void
  /** One-click enable for web answering when card is read-only (unencrypted block) and remote answer toggle is off */
  onEnableRemoteAnswer?: () => void
  className?: string
}

/** One answer (= DialogAnswer in PromptWaiting); multiselect uses submit + values (selected raw option texts) */
export type PiApprovalAnswer = { action: "allow" | "submit" | "deny"; value?: string; values?: string[]; note?: string }

/**
 * Approval card (PiApprovalCard; composed from kit: Button(solid-black), CodeChip, InlineLink, Spinner): tool approvals say "waiting for your approval", questions/dialogs say "waiting for your answer".
 * The only card pinned in the dock (section 1.7), above the tray at chat-column width, with a heavier shadow (--cw-pi-approval-shadow). Full card layout is inferred.
 * select: full-width outlined option rows; multiselect: checkbox rows + selected count + black "Confirm" (disabled below min selection);
 * confirm: black "Allow" + outlined "Deny"; input / editor: input + black "Submit".
 * Read-only observer (answerable false): "Can only answer on a computer". First answer wins: once answered elsewhere, collapses to a gray receipt line.
 */
export function PiApprovalCard({
  dialog,
  now,
  variant,
  state = "open",
  note,
  answering,
  maxHeight,
  onAnswer,
  onRetry,
  onEnableRemoteAnswer,
  className,
}: PiApprovalCardProps) {
  const phone = variant === "phone"
  const rowH = phone ? "min-h-12" : "min-h-9"
  const headId = `pi-approval-${useId().replace(/:/g, "")}`
  const remainingMs = dialog.timeout != null ? dialog.startedAt + dialog.timeout - now : null
  const announce = useApprovalAnnouncement(dialog, remainingMs, state)
  const scrollRef = useScrollFade()
  // Interactive mode (P5.4): can actually answer. Static mode (gallery) renders frozen layout with no callbacks and placeholder inputs.
  const interactive = !usePiStatic() && !!onAnswer
  const [denying, setDenying] = useState(false)
  const [denyNote, setDenyNote] = useState("")
  const [text, setText] = useState(() => (dialog.kind === "editor" ? dialog.prefill || "" : ""))
  // Inline "Other (type your own)" input on single-select cards: keeps all options visible and clickable instead of swapping to a second empty card
  const [customText, setCustomText] = useState("")
  // Multiselect checked set: toggling updates local set; clicking "Confirm" submits all at once (unlike select's instant submit)
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set())
  const sending = state === "sending"
  const answer = (a: PiApprovalAnswer) => {
    if (sending) return
    if (a.action === "deny") hapticWarning()
    else hapticSuccess()
    onAnswer?.(a)
  }

  if (state === "expired") {
    return <PiExpiredReceipt />
  }
  if (state === "answered-elsewhere") {
    return <ReceiptLine className={cn("mx-0", T_SECONDARY)}>{__piT("Answered on another device")}</ReceiptLine>
  }
  if (state === "stopped") {
    return (
      <ReceiptLine data-pi-part="approval-stopped" role="status" className={cn("mx-0", T_SECONDARY)}>
        {dialogIsApproval(dialog) ? __piT("Turn stopped, not approved") : __piT("Turn stopped, no answer")}
      </ReceiptLine>
    )
  }
  if (state === "denied") {
    return (
      <ReceiptLine className={cn("mx-0", T_SECONDARY)}>{__piT("Rejected")}{note ? tpl` · Reason: ${note}` : ""}
      </ReceiptLine>
    )
  }

  const remaining = remainingMs
  const waited = now - dialog.startedAt
  const answerable = dialog.answerable === true
  const kind = dialog.kind
  const options = dialog.options ?? []
  // Approval-gate cards (tool_call gate) get their own header and a
  // question/command split; ask_user cards keep the plain layout.
  const approval = dialogIsApproval(dialog)
  const approvalParts = approval ? approvalPartsOf(dialog) : null
  const hasInlineFreeText = !approval && kind === "select" && options.includes(ASK_FREE_TEXT_SENTINEL)
  const selectOptions = hasInlineFreeText ? options.filter((opt) => opt !== ASK_FREE_TEXT_SENTINEL) : options
  // Selection count bounds for multiselect (bridge clamps when framing; re-clamp to actual option count here against old/malformed frames)
  const minSel = Math.min(Math.max(0, dialog.minSelect ?? 1), options.length)
  const maxSel = Math.min(Math.max(minSel, dialog.maxSelect ?? options.length), options.length)
  const toggleChecked = (opt: string) => {
    hapticSelection()
    setChecked((cur) => {
      const next = new Set(cur)
      if (next.has(opt)) next.delete(opt)
      else {
        if (next.size >= maxSel) return cur
        next.add(opt)
      }
      return next
    })
  }

  return (
    <section
      data-pi-part="approval-card"
      data-pi-approval-card=""
      data-approval-kind={approval ? "approval" : "question"}
      data-kind={kind}
      data-state={state}
      role="group"
      aria-labelledby={headId}
      className={cn(
        "pi-anim-panel flex w-full min-w-0 flex-col overflow-hidden rounded-(--cw-radius-bubble) bg-(--cw-surface)",
        "[box-shadow:var(--cw-pi-approval-shadow,0_0_0_.5px_rgba(0,0,0,.12),0_8px_24px_rgba(0,0,0,.14))]",
        className,
      )}
      style={maxHeight ? { maxHeight } : undefined}
    >
      <header className="flex shrink-0 items-center gap-2 px-3.5 pt-3 text-(length:--cw-text-md) leading-(--cw-leading-tight)">
        {approval ? (
          <ShieldCheck aria-hidden size={16} strokeWidth={1.75} className={cn("shrink-0", T_ATTENTION)} />
        ) : (
          <CircleHelp aria-hidden size={16} strokeWidth={1.75} className={cn("shrink-0", T_ATTENTION)} />
        )}
        <span id={headId} className="min-w-0 flex-1 truncate font-(--cw-weight-semibold) text-(--cw-text)">
          {approval ? __piT("pi is waiting for your approval") : __piT("pi is waiting for your answer")}
        </span>
        {/* Countdown isn't announced every second (section 4.7): visible text is aria-hidden, announcements go through live region below */}
        <span aria-hidden className={cn("shrink-0 tabular-nums", T_SECONDARY)}>
          {remaining != null ? tpl`${piClock(remaining)} remaining` : tpl`Waiting for ${piDuration(waited, { zero: true })}`}
        </span>
        {/* Announce title and question once on appear (polite), then once more at 10s left */}
        <span data-pi-part="approval-live" role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          {announce}
        </span>
      </header>
      {dialog.timeout != null && dialog.timeout > 0 && remaining != null && (
        <div className="px-3.5 pt-2">
          <PiSegmentedBar
            height={3}
            total={dialog.timeout}
            parts={[
              {
                key: "remaining",
                value: Math.max(0, remaining),
                tone: remaining <= APPROVAL_WARN_MS ? "red" : remaining <= APPROVAL_WARN_MS * 2 ? "amber" : approval ? "amber" : "blue",
              },
            ]}
          />
        </div>
      )}
      <div ref={scrollRef} className={cn("min-h-0 overflow-y-auto px-3.5 pt-2 pb-3", SCROLL_FADE)}>
        {approvalParts ? (
          <>
            {approvalParts.question && <div className={QUESTION}>{approvalParts.question}</div>}
            {approvalParts.command && (
              <pre className="mt-1.5 max-h-40 overflow-y-auto rounded-(--cw-radius-input) bg-(--cw-code-chip-bg) px-2.5 py-2 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) leading-[1.5] whitespace-pre-wrap break-all text-(--cw-code-chip-fg)">
                {approvalParts.command}
              </pre>
            )}
          </>
        ) : (
          <>
            {dialog.title && <div className={QUESTION}>{dialog.title}</div>}
            {dialog.message && (
              <div className="mt-1.5">
                <CodeChip className="text-(length:--cw-text-code) leading-[1.5]">{dialog.message}</CodeChip>
              </div>
            )}
          </>
        )}
        {!answerable ? (
          <div className="mt-3 flex flex-col gap-2">
            {!dialog.sealedBlocked && (kind === "select" || kind === "multiselect") && options.length > 0 && (
              <div className="flex flex-col gap-1.5" aria-label={__piT("Options preview")}>
                {options.map((opt) => (
                  <div
                    key={opt}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-(--cw-radius-button) border border-(--cw-border) bg-(--cw-surface) px-3 text-left text-(length:--cw-text-md) text-(--cw-text-3) opacity-75",
                      rowH,
                    )}
                  >
                    <span className="min-w-0 flex-1">{approval ? translate(opt) : localizeOptionLabel(opt)}</span>
                  </div>
                ))}
              </div>
            )}
            <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 text-(length:--cw-text-md)", T_SECONDARY)}>
              <span>{dialog.sealedBlocked ? dialogSealedBlockedText(dialog.sealedBlocked) : __piT("Can only answer on a computer")}</span>
              {interactive && !dialog.sealedBlocked && onEnableRemoteAnswer && (
                <InlineLink className="text-(--cw-text) underline" onClick={onEnableRemoteAnswer}>{__piT("Enable web answering")}</InlineLink>
              )}
            </div>
          </div>
        ) : kind === "select" ? (
          <div className="mt-3 flex flex-col gap-1.5">
            <div className="flex flex-col gap-1.5" role="listbox" aria-label={__piT("Option")}>
              {selectOptions.map((opt) => {
                const busy = state === "sending" && answering === opt
                return (
                  <button
                    key={opt}
                    type="button"
                    role="option"
                    aria-selected={busy}
                    disabled={state === "sending"}
                    onClick={interactive ? () => answer({ action: "submit", value: opt }) : undefined}
                    className={cn(OPTION, "border-(--cw-border)", rowH)}
                  >
                    <span className="min-w-0 flex-1">{approval ? translate(opt) : localizeOptionLabel(opt)}</span>
                    {busy && <PiSpinner size={12} tone="muted" label={__piT("Sending")} />}
                  </button>
                )
              })}
            </div>
            {hasInlineFreeText && (
              <div data-pi-part="approval-inline-input" className="mt-0.5 flex items-center gap-2">
                <input
                  type="text"
                  aria-label={__piT("Other (type your own)")}
                  value={customText}
                  placeholder={__piT("Other (type your own)…")}
                  maxLength={500}
                  disabled={!interactive || sending}
                  onChange={(e) => setCustomText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && customText.trim()) {
                      answer({ action: "submit", value: customText.trim() })
                    }
                  }}
                  className={cn(INPUT, "min-w-0 flex-1", rowH, phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
                />
                <Button
                  className={cn("shrink-0", phone ? "h-12 px-4" : "h-9 px-3.5")}
                  disabled={!interactive || sending || !customText.trim()}
                  onClick={interactive ? () => answer({ action: "submit", value: customText.trim() }) : undefined}
                >
                  {state === "sending" && answering === customText.trim() ? <PiSpinner size={12} tone="muted" label={__piT("Sending")} /> : __piT("Submit")}
                </Button>
              </div>
            )}
            {dialog.optionsTotal != null && dialog.optionsTotal > options.length && (
              <div className={cn("text-(length:--cw-text-sm)", T_SECONDARY)}>
                {tpl`${dialog.optionsTotal - options.length} more options weren't sent; select them on your computer`}
              </div>
            )}
          </div>
        ) : kind === "multiselect" ? (
          <div className="mt-3 flex flex-col gap-1.5" role="group" aria-label={__piT("Options (multiple selections allowed)")}>
            {options.map((opt) => {
              const on = checked.has(opt)
              const atMax = !on && checked.size >= maxSel
              return (
                <button
                  key={opt}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  disabled={state === "sending" || atMax}
                  onClick={interactive ? () => toggleChecked(opt) : undefined}
                  className={cn(OPTION, on ? "border-(--cw-pi-field-focus-border)" : "border-(--cw-border)", rowH)}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
                      on ? "border-(--cw-text) bg-(--cw-text) text-(--cw-surface)" : "border-(--cw-border) text-transparent",
                    )}
                  >
                    <Check size={12} strokeWidth={3} />
                  </span>
                  <span className="min-w-0 flex-1">{localizeOptionLabel(opt)}</span>
                </button>
              )
            })}
            {dialog.optionsTotal != null && dialog.optionsTotal > options.length && (
              <div className={cn("text-(length:--cw-text-sm)", T_SECONDARY)}>
                {tpl`${dialog.optionsTotal - options.length} more options weren't sent; select them on your computer`}
              </div>
            )}
            <div className="mt-1 flex items-center gap-2">
              <span className={cn("min-w-0 flex-1 text-(length:--cw-text-sm)", T_SECONDARY)}>{__piT("Selected ")}{checked.size}{__piT(" items")}{minSel > 0 ? tpl` · Select at least ${minSel} items` : ""}
                {maxSel < options.length ? tpl` · Select at most ${maxSel} items` : ""}
              </span>
              <Button
                className={cn("shrink-0", phone ? "h-11 px-4" : "")}
                disabled={state === "sending" || checked.size < minSel}
                onClick={interactive ? () => answer({ action: "submit", values: options.filter((o) => checked.has(o)) }) : undefined}
              >{__piT("Confirm")}</Button>
            </div>
          </div>
        ) : kind === "confirm" ? (
          <div className="mt-3 flex gap-2">
            <Button
              className={cn("flex-1", phone ? "h-12" : "h-9")}
              disabled={state === "sending"}
              onClick={interactive ? () => answer({ action: "allow" }) : undefined}
            >{__piT("Allow")}</Button>
            <button
              type="button"
              disabled={interactive && sending}
              onClick={interactive ? () => setDenying(true) : undefined}
              className={cn(
                "flex-1 rounded-(--cw-radius-button) border border-(--cw-border) bg-(--cw-surface) text-(length:--cw-text-md) text-(--cw-text)",
                phone ? "h-12" : "h-9",
              )}
            >{__piT("Deny")}</button>
          </div>
        ) : interactive && (kind === "input" || kind === "editor") ? (
          <div className="mt-3 flex flex-col gap-2">
            {kind === "editor" ? (
              <textarea
                data-pi-autofocus=""
                aria-label={dialog.title || __piT("Answer")}
                value={text}
                rows={4}
                disabled={sending}
                onChange={(e) => setText(e.target.value)}
                className={cn(INPUT, "min-h-20 resize-y", phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
              />
            ) : (
              <input
                type="text"
                autoFocus
                data-pi-autofocus=""
                aria-label={dialog.title || __piT("Answer")}
                value={text}
                placeholder={dialog.placeholder || __piT("Enter an answer…")}
                disabled={sending}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && text.trim()) answer({ action: "submit", value: text })
                }}
                className={cn(INPUT, phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
              />
            )}
            <Button
              className={cn("self-end", phone ? "h-11 px-4" : "")}
              disabled={sending || (kind === "input" && !text.trim())}
              onClick={() => answer({ action: "submit", value: text })}
            >{__piT("Submit")}</Button>
          </div>
        ) : (
          <div className="mt-3 flex flex-col gap-2">
            <div
              className={cn(
                "rounded-(--cw-radius-input) border border-(--cw-border) px-3 py-2 text-(--cw-text-4)",
                kind === "editor" ? "min-h-20" : "",
                phone ? "text-[16px]" : "text-(length:--cw-text-md)",
              )}
            >
              {dialog.prefill || dialog.placeholder || __piT("Enter an answer…")}
            </div>
            <Button className={cn("self-end", phone ? "h-11 px-4" : "")}>{__piT("Submit")}</Button>
          </div>
        )}
        {interactive && answerable && denying && (
          // Deny with reason (design approval-waiting states): reason is human-visible only, never sent to the model
          <div data-pi-part="approval-deny" className="mt-3 flex flex-col gap-2">
            <input
              type="text"
              aria-label={__piT("Reason for rejection (optional)")}
              value={denyNote}
              placeholder={__piT("Reason for rejection (optional, visible only to people)")}
              maxLength={500}
              disabled={sending}
              onChange={(e) => setDenyNote(e.target.value)}
              className={cn(INPUT, phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={sending}
                onClick={() => setDenying(false)}
                className={cn(
                  "rounded-(--cw-radius-button) border border-(--cw-border) bg-(--cw-surface) px-3 text-(length:--cw-text-md) text-(--cw-text)",
                  phone ? "h-11" : "h-8",
                )}
              >{__piT("Cancel")}</button>
              <Button
                className={phone ? "h-11 px-4" : "h-8"}
                disabled={sending}
                onClick={() => answer({ action: "deny", ...(denyNote.trim() ? { note: denyNote.trim() } : {}) })}
              >{__piT("Confirm rejection")}</Button>
            </div>
          </div>
        )}
        {state === "failed" && (
          <div className={cn("mt-2 text-(length:--cw-text-sm)", T_ERROR)}>{__piT("Not sent")}{note ? tpl`: ${note}` : ""} ·{" "}
            <InlineLink className="text-inherit underline" onClick={interactive ? onRetry : undefined}>{__piT("Retry")}</InlineLink>
          </div>
        )}
        {answerable && kind !== "confirm" && (!interactive || !denying) && (
          <footer className="mt-3 flex items-center justify-end text-(length:--cw-text-sm) leading-(--cw-leading-sm)">
            <InlineLink className={cn("shrink-0", phone && "py-3")} onClick={interactive ? () => setDenying(true) : undefined}>{__piT("Reject and explain why…")}</InlineLink>
          </footer>
        )}
      </div>
    </section>
  )
}

/** Question / title inside the card: body text color (--cw-pi-stream-fg, dimmed slightly in dark mode to match transcript text) */
const QUESTION = "text-(length:--cw-text-base) leading-(--cw-leading-base) text-[color:var(--cw-pi-stream-fg,var(--cw-text))]"

/** Option row (select / multiselect): full-width outlined row, light gray on hover, darker on press; border color supplied by caller (darker when checked) */
const OPTION =
  "flex w-full cursor-pointer items-center gap-2 rounded-(--cw-radius-button) border bg-(--cw-surface) px-3 text-left text-(length:--cw-text-md) text-(--cw-text) transition-colors duration-(--pi-motion-out) enabled:hover:bg-[color:var(--cw-pi-menu-hl,var(--cw-row-hover))] enabled:active:bg-(--cw-row-selected) disabled:cursor-default disabled:text-(--cw-text-3)"

/** Interactive input box (input / editor and deny reason): matches the static placeholder box */
const INPUT =
  "w-full rounded-(--cw-radius-input) border border-(--cw-border) bg-(--cw-surface) px-3 py-2 text-(--cw-text) placeholder:text-(--cw-text-4) disabled:text-(--cw-text-3) focus-visible:border-(--cw-pi-field-focus-border)"

/**
 * 24px bottom fade when more content lies below the scroll fold (R2-B-m4: mobile card caps at 264 so "Reject and explain why..." needs scrolling); cleared at bottom.
 * Lightning CSS adds -webkit-mask-image at build time.
 */
const SCROLL_FADE = "data-[pi-fade]:[mask-image:linear-gradient(to_bottom,black_calc(100%_-_24px),transparent)]"

/** Set data-pi-fade when more than 1px remains below, otherwise remove it */
function syncFade(el: HTMLElement | null) {
  if (el) el.toggleAttribute("data-pi-fade", el.scrollHeight - el.clientHeight - el.scrollTop > 1)
}

/**
 * Toggle callback for scroll-region bottom fade (passed as ref). Mutates DOM attribute directly to avoid re-renders during scroll; syncs after each render (content/maxHeight can change),
 * and hooks scroll + ResizeObserver for scrolling and resizes (keyboard, visual viewport). Attaches/detaches cleanly on mount/unmount
 * (React 19 ref callbacks can return a cleanup function), so receipt <-> answerable transitions never leak.
 */
function useScrollFade() {
  const elRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => syncFade(elRef.current))
  return useCallback((el: HTMLDivElement | null) => {
    elRef.current = el
    if (!el) return
    const sync = () => syncFade(el)
    el.addEventListener("scroll", sync, { passive: true })
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync)
    ro?.observe(el)
    return () => {
      elRef.current = null
      el.removeEventListener("scroll", sync)
      ro?.disconnect()
    }
  }, [])
}

/** Wait this long after mount before populating the live region: screen readers need to register the empty region first or initial text is often skipped */
const ANNOUNCE_DELAY_MS = 150

/**
 * Screen-reader announcement text (section 4.7; rules in pi/model/approvalAnnounce.ts): announces once on appear ("pi is waiting for your answer: <title>, <question>", or "approval" for tools),
 * then updates to "10 seconds remaining" at 10s left; resets per card. Remaining time is never announced every second (visible countdown is aria-hidden).
 * Renders an empty live region first and fills text after ANNOUNCE_DELAY_MS. Primitive deps keep frequent parent re-renders from pushing the timer out.
 */
function useApprovalAnnouncement(dialog: PiDialogCard, remainingMs: number | null, state: PiApprovalState): string {
  const [said, setSaid] = useState<ApprovalAnnounceState>(APPROVAL_ANNOUNCE_IDLE)
  const active = state === "open" || state === "sending" || state === "failed"
  const next = approvalAnnounceStep(said, {
    dialogId: dialog.dialogId,
    active,
    question: approvalQuestionOf(dialog),
    remainingMs,
    approval: dialogIsApproval(dialog),
  })
  const pending = next !== said
  const { dialogId, text, warned } = next
  const delay = said.dialogId !== dialogId ? ANNOUNCE_DELAY_MS : 0
  useEffect(() => {
    if (!pending) return
    const t = window.setTimeout(() => setSaid({ dialogId, text, warned }), delay)
    return () => window.clearTimeout(t)
  }, [pending, dialogId, text, warned, delay])
  return said.dialogId === dialog.dialogId ? said.text : ""
}

/** Timeout receipt (state "expired", M-06): single gray line "Timed out; pi handled it by default", disappears after 8s (replaced immediately when a new card arrives) */
function PiExpiredReceipt() {
  const [shown, setShown] = useState(true)
  useEffect(() => {
    const t = window.setTimeout(() => setShown(false), PI_APPROVAL_RECEIPT_MS)
    return () => window.clearTimeout(t)
  }, [])
  if (!shown) return null
  return (
    <ReceiptLine data-pi-part="approval-expired" role="status" className={cn("mx-0", T_SECONDARY)}>{__piT("Timed out; pi handled it by default")}</ReceiptLine>
  )
}

/** Legacy ui_prompt signal (F07; composed from kit: ReceiptLine): read-only single line */
export function PiPromptSignal({ startedAt, now }: { startedAt: number; now: number }) {
  return (
    <ReceiptLine data-pi-part="prompt-signal" className={cn("mx-0 flex items-center gap-1.5", T_SECONDARY)}>
      <CircleHelp aria-hidden size={14} strokeWidth={1.75} className={T_ATTENTION} />{__piT("A popup on your computer is waiting for your answer · waiting for ")}{piDuration(now - startedAt, { zero: true })}
    </ReceiptLine>
  )
}
