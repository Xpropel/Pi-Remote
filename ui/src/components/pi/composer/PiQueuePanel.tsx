import { useEffect, useEffectEvent, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { MENU_DIVIDER_BG, MENU_ROW_HL_HOVER, MenuSurface } from "@/components/kit"
import { ArrowUp, Pencil, Plus, RotateCcw, X, type LucideIcon } from "@/components/kit/icons"
import { PiButton, PiSegmentedControl } from "@/components/pi/shared"
import { PiDeliveryReview } from "@/components/pi/shared/PiDeliveryReview"
import { queueSummary } from "@/pi/model/tray"
import { watchAppVisibility } from "@/platform/appVisibility"
import { usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { agoText, DELIVERY_LABEL, hostMessageText } from "./options"
import type { CHostMessage } from "./types"
import type { PiRemoteQueueItem, PiRemoteQueueState } from "@/components/pi/shared/types"
import { ScheduleBody, type FetchScheduleText } from "./ScheduleBody"
import { localScheduleTimes, toLocalInputValue, utcOffset, scheduleCancelAction, scheduleSourceLabel, scheduleStatusLine, type ScheduleCreateInput, type ScheduleEntry } from "@/relay/schedule"
import { C_ERROR, C_SECONDARY, rowText, TOUCH_44, type CVariant } from "./styles"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

export interface PiQueuePanelProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  /** `remote_queue_state` (sent from web; editable / cancellable / send now). */
  remote: PiRemoteQueueState
  /** Local terminal `queue_update` (read-only; elements are AgentMessage). */
  host: { steering: CHostMessage[]; followUp: CHostMessage[] }
  /** Relative time anchor (e.g. "40s ago"). */
  now: number
  /** Rendered inside a PiSheet (phone): omit outer card chrome. */
  bare?: boolean
  /** P4: true = static mode; defaults to PiStaticContext. */
  static?: boolean
  /** P4 interactive: "Send now / Edit / Cancel" actions for remote pending rows. */
  onAction?: (id: string, action: PiQueueAction) => void
  /**
   * P5 (D-06, decision 5): local outbox section placed first (first section of `queueSectionsOf`), titled "Pending locally · waiting to reconnect" / "Pending locally".
   * Each row has "Cancel" (disabled while sending); failed replays show red "Send failed" + "Retry · Cancel"; unknown = may already be delivered. Omitted = hide section (gallery).
   */
  outbox?: { title: string; items: PiQueueOutboxItem[] } | null
  /** P5 interactive: outbox row "Cancel / Retry" actions (keyed by cid). */
  onOutboxAction?: (cid: string, action: "cancel" | "retry", reviewed?: boolean) => void
  /**
   * P5: remote pending row currently being edited inline (design states "editing", "conflict"). `loading` = fetching full text for a truncated item;
   * `conflict` = extension returned `queue_conflict` on save (modified elsewhere): keep draft and offer "Use mine / Use new". `note` = inline red error text.
   */
  editing?: { id: string; text: string; phase: "loading" | "ready" | "saving"; conflict?: boolean; note?: string | null } | null
  onEditChange?: (text: string) => void
  onEditSave?: () => void
  onEditCancel?: () => void
  onEditResolve?: (choice: "mine" | "theirs") => void
  /**
   * P6.3 (design §4.3): on phone sheets, "Save / Cancel" for the edit row are placed by the host in PiSheet footer (PiQueueEditFooter, pinned above keyboard),
   * so the inline row buttons are omitted here. Used by phone sheet; unset on desktop popover.
   */
  editFooter?: boolean
  /**
   * Scheduled messages (design D §3.7): room schedule list (armed + retained terminal items), rendered in the same column as the pending
   * queue card. Omitted = hide section (gallery / old relay).
   */
  fetchScheduleText?: FetchScheduleText
  schedules?: ScheduleEntry[]
  /** Interactive: cancel an armed schedule (schedules cannot be edited in place; change = cancel and recreate). */
  onScheduleCancel?: (id: string) => void
  /** Interactive: create a schedule; segment comes from `scheduleSegment` (tracks current composer delivery mode). */
  onScheduleCreate?: (input: ScheduleCreateInput) => Promise<unknown>
  /** Segment for new schedules: follows current composer delivery mode (steer / follow_up). */
  scheduleSegment?: "steer" | "follow_up"
}

export type PiQueueAction = "send-now" | "edit" | "cancel"

/**
 * Footer for editing a queued message inside the phone queue sheet (P6.3, design §4.3 "footer pinned to sheet bottom above keyboard"):
 * same layout as rename dialog (outlined Cancel, solid black Save, split 50/50). Save disabled while loading/saving; Cancel also disabled while saving.
 */
export function PiQueueEditFooter({
  phase,
  onSave,
  onCancel,
}: {
  phase: "loading" | "ready" | "saving"
  onSave?: () => void
  onCancel?: () => void
}) {
  const saving = phase === "saving"
  return (
    <>
      <PiButton kind="outline" variant="phone" className="flex-1" disabled={saving} data-cw-id="pi-queue-edit-cancel" onClick={onCancel}>{__piT("Cancel")}</PiButton>
      <PiButton variant="phone" className="flex-1" disabled={phase !== "ready"} data-cw-id="pi-queue-edit-save" onClick={onSave}>
        {saving ? __piT("Saving…") : __piT("Save")}
      </PiButton>
    </>
  )
}

/** One row in the outbox section (subset of P5.6 OutboxEntry). */
export interface PiQueueOutboxItem {
  cid: string
  text: string
  status: "queued" | "replaying" | "awaiting" | "failed"
  at?: number
  /** Handoff timestamp when awaiting (B-3): reached device, waiting for pi ack. */
  handedAt?: number
  error?: string
  /** Sent without receiving a result: may already be delivered. */
  unknown?: boolean
}

/** Source label: "web" -> localized Web label; otherwise keep raw value (relay sends source string only). */
function sourceLabel(source: string): string {
  return source === "web" ? __piT("Web") : source
}

// Expiration is exclusive at the relay. Preserve the full inclusive
// 15-minute grace period even on older servers with a 24-hour default.
const ONCE_WINDOW_MS = 15 * 60 * 1000 + 1
const SCHEDULE_INTERVAL_CHIPS = [5, 10, 20, 30, 60]

const deviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

// Keep the displayed date, offset and possible instants from the same zone.
// Typing in the message must not reinterpret an otherwise unchanged time.
function scheduleTime(when: string, zone = deviceTimeZone(), choice?: number, submitted = false) {
  const times = localScheduleTimes(when).map(at => ({ at, offset: utcOffset(at) }))
  const instant = times.length === 1 ? times[0].at : times.find(time => time.at === choice)?.at
  return { when, zone, times, instant, submitted }
}

function inDeviceZone(time: ReturnType<typeof scheduleTime>) {
  const zone = deviceTimeZone()
  if (time.zone === zone) return time
  // An unsent local minute follows the phone. Once submitted, show the
  // same instant in the new zone, including the correct repeated hour.
  if (time.submitted && time.instant !== undefined) {
    return scheduleTime(toLocalInputValue(time.instant), zone, time.instant, true)
  }
  return scheduleTime(time.when, zone, time.times.length > 1 ? time.instant : undefined)
}

/**
 * New schedule form (design D §3.7): one-shot / interval modes; interval mode notes quota usage (every trigger is a real
 * send); segment is read-only here and tracks the current composer delivery mode.
 * Recurring schedules default to 24 hours. One-time sends use the selected local minute.
 */
export function ScheduleCreateForm({
  variant,
  segment,
  review,
  onCreate,
  onClose,
}: {
  variant: CVariant
  segment: "steer" | "follow_up"
  review?: { id: string; text: string }
  onCreate: (input: ScheduleCreateInput) => Promise<unknown>
  onClose: () => void
}) {
  const phone = variant === "phone"
  const t = rowText(variant)
  const [text, setText] = useState(review?.text ?? "")
  const [kind, setKind] = useState<"once" | "every">("once")
  const [time, setTime] = useState(() => scheduleTime(review ? "" : toLocalInputValue(Date.now() + 10 * 60 * 1000)))
  const [minutes, setMinutes] = useState(20)
  const [customMinutes, setCustomMinutes] = useState("")
  const [maxFires, setMaxFires] = useState("")
  const [expireHours, setExpireHours] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // Keep the entire submitted request (including absolute expiry) until
  // confirmation. A changed form starts a new operation.
  const attempted = useRef<{ signature: string; input: ScheduleCreateInput } | null>(null)
  const inFlight = useRef(false)
  const refreshTime = useEffectEvent(() => {
    const next = inDeviceZone(time)
    if (next === time) return
    setTime(next)
    if (!time.submitted) setError(null)
  })
  useEffect(() => {
    if (kind !== "once") return
    const focus = () => refreshTime()
    const release = watchAppVisibility(visible => { if (visible) refreshTime() })
    window.addEventListener("focus", focus)
    return () => {
      window.removeEventListener("focus", focus)
      release()
    }
  }, [kind])
  const chipCls = (active: boolean) =>
    cn(
      "rounded-full border border-solid px-2.5 py-1",
      active ? "border-(--cw-text) text-(--cw-text) font-(--cw-weight-medium)" : "border-(--cw-border) text-(--cw-text-2)",
      phone && "py-1.5",
    )
  const inputCls = cn(
    "rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) px-2.5 py-1.5 text-(--cw-text) outline-none focus-visible:border-(--cw-pi-field-focus-border)",
    phone ? "text-[16px] leading-[22px]" : t.main,
  )
  const save = async (input: ScheduleCreateInput) => {
    inFlight.current = true
    setSaving(true)
    setError(null)
    try {
      await onCreate(input)
      onClose()
    } catch (e) {
      inFlight.current = false
      setSaving(false)
      setError(e instanceof Error && e.message ? e.message : __piT("Creation failed. Please try again"))
    }
  }
  // An open form can outlive the selected instant. Validate at the click,
  // while retries of an identical request keep their original expiry.
  const submit = (now: number) => {
    if (inFlight.current) return
    const body = text.trim()
    if (!body) {
      setError(__piT("Enter the content to schedule first"))
      return
    }
    const timing = kind === "once" ? time.instant : [customMinutes.trim() || String(minutes), maxFires.trim()]
    const signature = JSON.stringify([body, segment, kind, timing, expireHours.trim()])
    const previous = attempted.current
    if (previous?.signature === signature) {
      if (kind === "once") setTime(inDeviceZone({ ...time, submitted: true }))
      void save(previous.input)
      return
    }
    const current = kind === "once" ? inDeviceZone(time) : time
    if (current !== time) setTime(current)
    const { when, instant, times } = current
    const input: ScheduleCreateInput = { text: body, segment, kind, ...(review && { replaces: review.id }) }
    if (kind === "once") {
      if (when && !times.length) {
        setError(__piT("This time does not exist in your time zone. Choose another time."))
        return
      }
      if (times.length > 1 && instant === undefined) {
        setError(__piT("This time occurs twice. Choose the UTC offset."))
        return
      }
      if (instant === undefined || instant <= now) {
        setError(__piT("Select a time in the future"))
        return
      }
      if (instant !== time.instant) {
        setError(__piT("Your time zone changed. Review the scheduled time and try again."))
        return
      }
      input.at = instant
      if (!expireHours.trim()) input.expireAt = instant + ONCE_WINDOW_MS
    } else {
      const m = customMinutes.trim() ? Number(customMinutes) : minutes
      if (!Number.isFinite(m) || m < 1) {
        setError(__piT("Interval must be at least 1 minute"))
        return
      }
      if (!Number.isSafeInteger(m)) {
        setError(__piT("Enter a whole number of minutes."))
        return
      }
      input.intervalMs = m * 60000
      if (!Number.isFinite(new Date(now + input.intervalMs).getTime())) {
        setError(__piT("Expiration time is outside the supported range."))
        return
      }
    }
    if (kind === "every" && maxFires.trim()) {
      const n = Number(maxFires)
      if (!Number.isSafeInteger(n) || n < 1) {
        setError(__piT("Trigger limit must be a positive integer"))
        return
      }
      if (n > 10000) {
        setError(__piT("Choose 10,000 triggers or fewer."))
        return
      }
      input.maxFires = n
    }
    if (expireHours.trim()) {
      const h = Number(expireHours)
      if (!Number.isFinite(h) || h <= 0) {
        setError(__piT("Expiration hours must be greater than 0"))
        return
      }
      input.expireAt = Math.round(now + h * 60 * 60 * 1000)
      if (!Number.isFinite(new Date(input.expireAt).getTime())) {
        setError(__piT("Expiration time is outside the supported range."))
        return
      }
    }
    const firstRun = input.at ?? now + (input.intervalMs ?? 0)
    if (firstRun >= (input.expireAt ?? now + 24 * 60 * 60 * 1000)) {
      setError(__piT("Set the expiration after the first scheduled run."))
      return
    }
    attempted.current = { signature, input }
    if (kind === "once") setTime({ ...current, submitted: true })
    void save(input)
  }
  return (
    <fieldset disabled={saving} data-slot="pi-schedule-form" className="m-0 flex min-w-0 flex-col gap-2 border-0 px-0 py-2" onChange={() => setError(null)}>
      {review && <p className={cn(t.sub, C_SECONDARY)}>
        {__piT("Choose a new time or interval. The previous schedule will not resume.")}
      </p>}
      <textarea
        data-cw-id="pi-schedule-text"
        aria-label={__piT("Scheduled message content")}
        rows={phone ? 3 : 2}
        value={text}
        maxLength={100000}
        placeholder={__piT("Message to send when due")}
        onChange={(event) => setText(event.currentTarget.value)}
        className={cn("w-full resize-none", inputCls)}
      />
      <div className={cn("flex flex-wrap items-center gap-2", t.sub)}>
        <PiSegmentedControl
          ariaLabel={__piT("Schedule type")}
          value={kind}
          onChange={(next) => { setError(null); setKind(next) }}
          options={[
            { value: "once", label: __piT("Once") },
            { value: "every", label: __piT("At intervals") },
          ]}
        />
        <span className={cn("ml-auto", C_SECONDARY)}>{segment === "follow_up" ? __piT("Send after the turn ends") : __piT("Insert into current turn")}</span>
      </div>
      {kind === "once" ? (
        <>
          <input
            type="datetime-local"
            aria-label={__piT("Scheduled time")}
            value={time.when}
            onChange={(event) => setTime(scheduleTime(event.currentTarget.value))}
            className={cn("pi-tabular w-full min-w-0", inputCls)}
          />
          <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5", t.sub, C_SECONDARY)}>
            <span className="[overflow-wrap:anywhere]">{time.zone}{time.times.length === 1 && ` · ${time.times[0].offset}`}</span>
            {time.times.length > 1 && (
              <select
                aria-label={__piT("UTC offset")}
                className={cn("pi-tabular min-w-0 max-w-full", inputCls)}
                value={time.instant ?? ""}
                onChange={event => {
                  const choice = time.times.find(item => String(item.at) === event.currentTarget.value)
                  setTime({ ...time, instant: choice?.at, submitted: false })
                }}
              >
                <option value="">{__piT("UTC offset")}</option>
                {time.times.map(({ at, offset }) => <option key={at} value={at}>{offset}</option>)}
              </select>
            )}
          </div>
          <span className={cn(t.sub, C_SECONDARY)}>{__piT("If Pi is offline, delivery can be up to 15 minutes late.")}</span>
        </>
      ) : (
        <>
          <div className={cn("flex flex-wrap items-center gap-1.5", t.sub)}>
            {SCHEDULE_INTERVAL_CHIPS.map((m) => (
              <button
                key={m}
                type="button"
                data-pi-press="sm"
                className={cn("pi-tabular", chipCls(!customMinutes.trim() && minutes === m))}
                onClick={() => {
                  setError(null)
                  setMinutes(m)
                  setCustomMinutes("")
                }}
              >
                {m}{__piT(" Minutes")}</button>
            ))}
            <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
              <input
                aria-label={__piT("Custom interval (minutes)")}
                inputMode="numeric"
                placeholder={__piT("Custom")}
                value={customMinutes}
                onChange={(event) => setCustomMinutes(event.currentTarget.value)}
                className={cn("pi-tabular w-[88px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
              />
              <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>{__piT("Minutes")}</span>
            </span>
          </div>
          <span className={cn(t.sub, C_SECONDARY)}>{__piT("Each trigger sends a real message and uses model quota.")}</span>
        </>
      )}
      <div className={cn("flex flex-wrap items-center gap-2.5", t.sub)}>
        {kind === "every" && (
          <label className="inline-flex items-center gap-1.5">
            <span className={C_SECONDARY}>{__piT("Maximum triggers")}</span>
            <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
              <input
                aria-label={__piT("Maximum number of triggers")}
                inputMode="numeric"
                placeholder={__piT("Unlimited")}
                value={maxFires}
                onChange={(event) => setMaxFires(event.currentTarget.value)}
                className={cn("pi-tabular w-[104px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
              />
              <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>{__piT("times")}</span>
            </span>
          </label>
        )}
        <label className="inline-flex items-center gap-1.5">
          <span className={C_SECONDARY}>{__piT("Expires in")}</span>
          <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
            <input
              aria-label={__piT("Expiration hours")}
              inputMode="decimal"
              placeholder={kind === "every" ? "24" : "—"}
              value={expireHours}
              onChange={(event) => setExpireHours(event.currentTarget.value)}
              className={cn("pi-tabular w-[56px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
            />
            <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>{__piT("hours")}</span>
          </span>
        </label>
      </div>
      {error && (
        <span role="alert" className={cn(t.sub, C_ERROR)}>
          {error}
        </span>
      )}
      <div className={cn("flex justify-end gap-2", phone ? "pt-1" : "pt-0.5")}>
        <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={saving} onClick={onClose}>{__piT("Collapse")}</PiButton>
        <PiButton variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={saving} onClick={() => submit(Date.now())}>
          {saving ? __piT("Creating…") : __piT("Create schedule")}
        </PiButton>
      </div>
    </fieldset>
  )
}

/** Form buttons inside the panel (new schedule, inline edit): one step shorter than dialog footer buttons to fit 13px rows. */
const FORM_BUTTON = "h-7 px-3"

/** Small desktop trailing icon button: 24px square, background on hover; aria-label for screen readers, title for hover tooltip. */
function IconAction({ icon: Icon, label, title, disabled, onClick }: { icon: LucideIcon; label: string; title?: string; disabled?: boolean; onClick?: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-6 shrink-0 items-center justify-center rounded-[6px]",
        disabled ? "text-(--cw-text-4)" : cn("text-(--cw-icon-fg) hover:text-(--cw-text)", MENU_ROW_HL_HOVER),
      )}
    >
      <Icon aria-hidden strokeWidth={1.5} className="size-[15px]" />
    </button>
  )
}

/** Text button: inline actions on phone (no hover tooltip; 44px hit target); on desktop used only for "Use mine / Use new" conflict actions. */
function TextButton({
  variant,
  children,
  strong,
  disabled,
  label,
  onClick,
}: {
  variant: CVariant
  children: ReactNode
  strong?: boolean
  disabled?: boolean
  label?: string
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center rounded-[6px]",
        variant === "phone" ? cn(TOUCH_44, "h-8 px-2") : cn("h-6 px-1.5", MENU_ROW_HL_HOVER),
        strong ? "font-(--cw-weight-medium) text-(--cw-text)" : "text-(--cw-text-2)",
        disabled && "text-(--cw-text-4) hover:bg-transparent",
      )}
    >
      {children}
    </button>
  )
}

/** Outbox row actions: queued "Cancel", sending "Cancel" disabled, failed "Retry / Cancel"; awaiting is already on the device and cannot be cancelled locally (disabled). */
function OutboxActions({ variant, item, on }: { variant: CVariant; item: PiQueueOutboxItem; on?: (action: "cancel" | "retry") => void }) {
  const replaying = item.status === "replaying" || item.status === "awaiting"
  const retry = on && (() => on("retry"))
  const cancel = on && !replaying ? () => on("cancel") : undefined
  if (variant !== "phone") {
    return (
      <span className="inline-flex shrink-0 items-center gap-0.5">
        {item.status === "failed" && <IconAction icon={RotateCcw} label={tpl`Retry: ${item.text}`} title={__piT("Retry")} onClick={retry} />}
        <IconAction icon={X} label={tpl`Cancel: ${item.text}`} title={replaying ? __piT("Sending; cannot cancel") : __piT("Cancel")} disabled={replaying} onClick={cancel} />
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {item.status === "failed" && (
        <TextButton variant={variant} strong label={tpl`Retry: ${item.text}`} onClick={retry}>{__piT("Retry")}</TextButton>
      )}
      <TextButton variant={variant} disabled={replaying} label={tpl`Cancel: ${item.text}`} onClick={cancel}>{__piT("Cancel")}</TextButton>
    </span>
  )
}

function Actions({ variant, on }: { variant: CVariant; on?: (action: PiQueueAction) => void }) {
  if (variant !== "phone") {
    return (
      <span className="inline-flex shrink-0 items-center gap-0.5">
        <IconAction icon={ArrowUp} label={__piT("Send now")} onClick={on && (() => on("send-now"))} />
        <IconAction icon={Pencil} label={__piT("Edit")} onClick={on && (() => on("edit"))} />
        <IconAction icon={X} label={__piT("Cancel")} onClick={on && (() => on("cancel"))} />
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <TextButton variant={variant} strong onClick={on && (() => on("send-now"))}>{__piT("Send now")}</TextButton>
      <TextButton variant={variant} onClick={on && (() => on("edit"))}>{__piT("Edit")}</TextButton>
      <TextButton variant={variant} onClick={on && (() => on("cancel"))}>{__piT("Cancel")}</TextButton>
    </span>
  )
}

/**
 * Queue panel (F08 F09; editing/cancelling queued messages is unverified, layout inferred):
 * Section 1 "Sent from web" (`remote_queue_state`: pending row = single-line truncated text + gray "mode · source · time" + text actions; injected shows gray "Injected"),
 * Section 2 "Queued in terminal · read-only" (`queue_update`).
 * Desktop renders as a popover above the tray (360px wide); phone renders inside a half-height PiSheet with 44px right-aligned wrapped action buttons.
 */
export function PiQueuePanel({
  variant,
  remote,
  host,
  now,
  bare,
  static: staticProp,
  onAction,
  outbox,
  onOutboxAction,
  editing,
  onEditChange,
  onEditSave,
  onEditCancel,
  onEditResolve,
  editFooter,
  fetchScheduleText,
  schedules,
  onScheduleCancel,
  onScheduleCreate,
  scheduleSegment,
  className,
  ...rest
}: PiQueuePanelProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  const t = rowText(variant)
  const actionsOf = (id: string) => (isStatic || !onAction ? undefined : (action: PiQueueAction) => onAction(id, action))
  const outboxItems = outbox?.items ?? []
  const scheduleItems = schedules ?? []
  const armedSchedules = scheduleItems.filter((s) => s.state === "armed").length
  const heldSchedules = scheduleItems.filter((s) => s.state === "held").length
  const [scheduleFormOpen, setScheduleFormOpen] = useState(false)
  // Entering edit mode (panel "Edit" or transcript queued-bubble "Edit"), finishing full-text load, or returning after save error: focus editor and place caret at end
  // (the clicked "Edit" button was replaced by the editor, so without this focus falls back to body).
  const editRef = useRef<HTMLTextAreaElement>(null)
  const editReadyId = !isStatic && editing?.phase === "ready" ? editing.id : null
  useEffect(() => {
    const el = editRef.current
    if (!editReadyId || !el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editReadyId])
  const pending = remote.items.filter((i) => i.status === "pending").length + host.steering.length + host.followUp.length + outboxItems.length + armedSchedules + heldSchedules
  const rowY = phone ? "py-2" : "py-1.5"
  // Section headers are small gray text; non-first sections get a hairline divider above (same as menu separators, spanning card width on desktop).
  const sectionHead = (label: ReactNode, first: boolean) => (
    <>
      {!first && <div aria-hidden className={cn("mt-1.5 mb-1 h-px shrink-0", MENU_DIVIDER_BG, !bare && "-mx-4")} />}
      <div className={cn("pt-1.5 pb-0.5", t.sub, C_SECONDARY)}>{label}</div>
    </>
  )
  const outboxRow = (item: PiQueueOutboxItem, index: number) => {
    const failed = item.status === "failed"
    const on = isStatic || !onOutboxAction ? undefined : (action: "cancel" | "retry") => onOutboxAction(item.cid, action)
    if (failed && item.unknown) return (
      <div key={item.cid} data-slot="pi-queue-outbox-row" data-status="failed" className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
        <span className={cn("max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere text-(--cw-text)", t.main)}>{item.text}</span>
        <div className={t.sub}>
          <PiDeliveryReview label={tpl`Retry: ${item.text}`} onSend={on ? () => onOutboxAction?.(item.cid, "retry", true) : undefined} onDismiss={on ? () => on("cancel") : undefined} />
        </div>
      </div>
    )
    const sub = failed
      ? item.error
        ? tpl`Send failed · ${item.error}`
        : __piT("Send failed")
      : item.status === "replaying"
        ? __piT("Sending…")
        : item.status === "awaiting"
          ? item.handedAt != null
            ? tpl`Device received it ${agoText(item.handedAt, now)} · Waiting for Pi`
            : __piT("Delivered to device · Waiting for pi to process")
          : item.at != null
            ? tpl`${agoText(item.at, now)} · Will send in order when connected`
            : __piT("Will send in order when connected")
    return (
      // Do not key rows by cid: retry assigns a new cid (like re-sending), which would remount the row and lose focus; key by queue position.
      <div key={`outbox-${index}`} data-slot="pi-queue-outbox-row" data-status={item.status} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
        <div className="flex min-w-0 items-center gap-3">
          <span className={cn("min-w-0 flex-1 truncate text-(--cw-text)", t.main)}>{item.text}</span>
          {!phone && <OutboxActions variant={variant} item={item} on={on} />}
        </div>
        <span className={cn(t.sub, failed ? C_ERROR : C_SECONDARY)}>{sub}</span>
        {phone && (
          <div className={cn("-mr-2 flex justify-end", t.sub)}>
            <OutboxActions variant={variant} item={item} on={on} />
          </div>
        )}
      </div>
    )
  }
  const remoteRow = (item: PiRemoteQueueItem) => {
    if (item.status === "injected") {
      return (
        <div key={item.id} className={cn("flex min-w-0 items-center gap-2", rowY, t.sub)}>
          <span className={cn("min-w-0 truncate", C_SECONDARY)}>{item.text}</span>
          <span className={cn("ml-auto shrink-0", C_SECONDARY)}>{__piT("Inserted")}</span>
        </div>
      )
    }
    // Items delivered by a schedule carry cid `sch_<id>_<tick>`: swap source label to "From schedule · #N" (§3.7).
    const meta = `${DELIVERY_LABEL[item.segment]} · ${scheduleSourceLabel(item.cid) ?? sourceLabel(item.source)} · ${agoText(item.at, now)}`
    if (!isStatic && editing?.id === item.id) {
      const busy = editing.phase !== "ready"
      return (
        <div key={item.id} data-slot="pi-queue-editing" className="flex min-w-0 flex-col gap-1.5 py-2">
          {editing.phase === "loading" ? (
            <span role="status" className={cn(t.sub, C_SECONDARY)}>{__piT("Fetching full text…")}</span>
          ) : (
            <textarea
              ref={editRef}
              data-cw-id="pi-queue-edit"
              aria-label={__piT("Edit queued message")}
              rows={phone ? 3 : 2}
              value={editing.text}
              disabled={editing.phase === "saving"}
              onChange={(event) => onEditChange?.(event.currentTarget.value)}
              className={cn(
                "w-full resize-none rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) px-2.5 py-1.5 text-(--cw-text) outline-none focus-visible:border-(--cw-pi-field-focus-border)",
                phone ? "text-[16px] leading-[22px]" : t.main,
              )}
            />
          )}
          {editing.note && (
            <span role="alert" className={cn("inline-flex flex-wrap items-center gap-x-1", t.sub, C_ERROR)}>
              <span className="mr-1">{editing.note}</span>
              {editing.conflict && onEditResolve && (
                <>
                  <TextButton variant={variant} strong onClick={() => onEditResolve("mine")}>{__piT("Use mine")}</TextButton>
                  <TextButton variant={variant} onClick={() => onEditResolve("theirs")}>{__piT("Use new")}</TextButton>
                </>
              )}
            </span>
          )}
          {!editFooter && (
            <div className="flex justify-end gap-2">
              <PiButton
                kind="outline"
                variant={variant}
                className={phone ? "flex-1" : FORM_BUTTON}
                disabled={editing.phase === "saving"}
                onClick={editing.phase === "saving" ? undefined : onEditCancel}
              >{__piT("Cancel")}</PiButton>
              <PiButton variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={busy} onClick={busy ? undefined : onEditSave}>
                {editing.phase === "saving" ? __piT("Saving…") : __piT("Save")}
              </PiButton>
            </div>
          )}
        </div>
      )
    }
    // UI perf med-6: `failed` is terminal (extension will not inject it), so omit "Send now / Edit / Cancel" --
    // clicking them would only say "already sending, cannot edit". Show text and reason only.
    const actionable = item.status === "pending"
    return (
      <div key={item.id} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
        <div className="flex min-w-0 items-center gap-3">
          <span className={cn("min-w-0 flex-1 truncate text-(--cw-text)", t.main)}>{item.text}</span>
          {!phone && actionable && <Actions variant={variant} on={actionsOf(item.id)} />}
        </div>
        <span className={cn(t.sub, item.status === "failed" ? C_ERROR : C_SECONDARY)}>
          {item.status === "failed" ? tpl`Send failed · ${item.error ?? __piT("Retry")}` : meta}
        </span>
        {phone && actionable && (
          <div className={cn("-mr-2 flex justify-end", t.sub)}>
            <Actions variant={variant} on={actionsOf(item.id)} />
          </div>
        )}
      </div>
    )
  }
  const hostRows = [
    ...host.steering.map((m, i) => ({ key: `s${i}`, text: hostMessageText(m), meta: __piT("Insert into current turn") })),
    ...host.followUp.map((m, i) => ({ key: `f${i}`, text: hostMessageText(m), meta: __piT("Send after the turn ends") })),
  ]
  const body = (
    <>
      {!bare && (
        <div className={cn("flex items-center justify-between pb-1", t.main)}>
          <span className="font-(--cw-weight-semibold) text-(--cw-text)">{__piT("Queue")}</span>
          <span className={cn(t.sub, C_SECONDARY)}>{queueSummary(pending, outboxItems.filter(item => item.status === "failed").length + heldSchedules, armedSchedules)}</span>
        </div>
      )}
      {outboxItems.length > 0 && (
        <>
          {sectionHead(outbox?.title, true)}
          <div className="flex flex-col">{outboxItems.map(outboxRow)}</div>
        </>
      )}
      {/* Empty sections are omitted (`queueSectionsOf`); non-first sections add a divider above the header. */}
      {remote.items.length > 0 && (
        <>
          {sectionHead(__piT("Sent from web"), outboxItems.length === 0)}
          <div className="flex flex-col">{remote.items.map(remoteRow)}</div>
        </>
      )}
      {hostRows.length > 0 && (
        <>
          {sectionHead(__piT("Queued in terminal · Read-only"), outboxItems.length === 0 && remote.items.length === 0)}
          <div className="flex flex-col">
            {hostRows.map((r) => (
              <div key={r.key} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
                <span className={cn("min-w-0 truncate text-(--cw-text)", t.main)}>{r.text}</span>
                <span className={cn(t.sub, C_SECONDARY)}>{r.meta}</span>
              </div>
            ))}
          </div>
        </>
      )}
      {/* Scheduled section (D-§3.7): same column as queue card; armed can be cancelled (no in-place edit; change = cancel and recreate), terminal shows outcome only. */}
      {schedules !== undefined && (scheduleItems.length > 0 || (!isStatic && onScheduleCreate)) && (
        <>
          {sectionHead(__piT("Scheduled"), outboxItems.length === 0 && remote.items.length === 0 && hostRows.length === 0)}
          <div className="flex flex-col">
            {scheduleItems.map((s) => {
              const cancel = scheduleCancelAction(s)
              return (
                <div key={s.id} data-slot="pi-schedule-row" data-state={s.state} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
                  <ScheduleBody entry={s} phone={phone} fetchText={isStatic ? undefined : fetchScheduleText} className={t.main}
                    review={s.state === "held" && !isStatic && onScheduleCreate ? (text, close) =>
                      <ScheduleCreateForm variant={variant} segment={s.segment} review={{ id: s.id, text }}
                        onCreate={onScheduleCreate} onClose={close} /> : undefined}>
                    {!phone && (s.state === "armed" || s.state === "held") && !(s.kind === "once" && s.dispatching) && !isStatic && onScheduleCancel && (
                      <IconAction icon={X} label={cancel.label} title={cancel.title} onClick={() => onScheduleCancel(s.id)} />
                    )}
                  </ScheduleBody>
                  <span className={cn(t.sub, "[overflow-wrap:anywhere]", s.state === "failed" || s.pendingAction ? C_ERROR : C_SECONDARY)}>{scheduleStatusLine(s, now)}</span>
                  {phone && (s.state === "armed" || s.state === "held") && !(s.kind === "once" && s.dispatching) && !isStatic && onScheduleCancel && (
                    <div className={cn("-mr-2 flex justify-end", t.sub)}>
                      <TextButton variant={variant} label={cancel.label} onClick={() => onScheduleCancel(s.id)}>{cancel.text}</TextButton>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
          {!isStatic &&
            onScheduleCreate &&
            (scheduleFormOpen ? (
              <ScheduleCreateForm variant={variant} segment={scheduleSegment ?? "steer"} onCreate={onScheduleCreate} onClose={() => setScheduleFormOpen(false)} />
            ) : (
              <button
                type="button"
                data-slot="pi-schedule-add"
                className={cn(
                  "-mx-2 mt-0.5 inline-flex items-center gap-1.5 self-start rounded-[6px] px-2 text-(--cw-text-2) hover:text-(--cw-text)",
                  phone ? "h-11" : cn("h-7", MENU_ROW_HL_HOVER),
                  t.main,
                )}
                onClick={() => setScheduleFormOpen(true)}
              >
                <Plus aria-hidden strokeWidth={1.5} className="size-[15px] shrink-0 text-(--cw-icon-fg)" />{__piT("New schedule")}</button>
            ))}
        </>
      )}
    </>
  )
  if (bare) {
    return (
      <div data-slot="pi-queue-panel" data-cw-id="pi-queue-panel" className={cn("flex flex-col", className)} {...rest}>
        {body}
      </div>
    )
  }
  return (
    <MenuSurface
      data-slot="pi-queue-panel"
      data-cw-id="pi-queue-panel"
      elevation="popover"
      aria-label={__piT("Queue")}
      // P4 interactive: non-modal popover above the tray exposed as a region (static mode keeps MenuSurface role=menu).
      {...(isStatic ? {} : { role: "region" })}
      className={cn("w-[360px] px-4 pt-3 pb-3 select-text", className)}
      {...rest}
    >
      {body}
    </MenuSurface>
  )
}
