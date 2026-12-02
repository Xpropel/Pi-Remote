import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { MENU_DIVIDER_BG, MENU_ROW_HL_HOVER, MenuSurface } from "@/components/kit"
import { ArrowUp, Pencil, Plus, RotateCcw, X, type LucideIcon } from "@/components/kit/icons"
import { PiButton, PiSegmentedControl } from "@/components/pi/shared"
import { usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { agoText, DELIVERY_LABEL, hostMessageText } from "./options"
import type { CHostMessage } from "./types"
import type { PiRemoteQueueItem, PiRemoteQueueState } from "@/components/pi/shared/types"
import { scheduleDisplayText, scheduleSourceLabel, scheduleStatusLine, type ScheduleCreateInput, type ScheduleEntry } from "@/relay/schedule"
import { C_ERROR, C_SECONDARY, rowText, TOUCH_44, type CVariant } from "./styles"

export interface PiQueuePanelProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  /** remote_queue_state（网页发的，可编辑 / 取消 / 立即发送） */
  remote: PiRemoteQueueState
  /** 本机终端的 queue_update（只读；元素是 AgentMessage） */
  host: { steering: CHostMessage[]; followUp: CHostMessage[] }
  /** 相对时间基准（"40 秒前"） */
  now: number
  /** 作为 PiSheet 内容（手机）：不画卡 */
  bare?: boolean
  /** P4：true = 静态态；不传时取 PiStaticContext */
  static?: boolean
  /** P4 可交互：远程待发行的"立即发送 / 编辑 / 取消" */
  onAction?: (id: string, action: PiQueueAction) => void
  /**
   * P5（D-06，决定 5）：本页 outbox 段，排在最前（queueSectionsOf 的第一段）。title = "本页待发 · 等重连" / "本页待发"。
   * 每行"取消"（正在发的置灰）；回放失败的行红字"发送失败"+"重试 · 取消"；unknown = 可能已送达。不给 = 不出这一段（画廊屏）。
   */
  outbox?: { title: string; items: PiQueueOutboxItem[] } | null
  /** P5 可交互：outbox 行的"取消 / 重试"（按 cid） */
  onOutboxAction?: (cid: string, action: "cancel" | "retry") => void
  /**
   * P5：正在就地编辑的远程待发行（design states「编辑中」「冲突」）。loading = 被截断的条目先拉全文；
   * conflict = 保存时扩展回 queue_conflict（这条刚在别处改过）：编辑稿保留，给「用我的 / 用新的」。note = 行内红字。
   */
  editing?: { id: string; text: string; phase: "loading" | "ready" | "saving"; conflict?: boolean; note?: string | null } | null
  onEditChange?: (text: string) => void
  onEditSave?: () => void
  onEditCancel?: () => void
  onEditResolve?: (choice: "mine" | "theirs") => void
  /**
   * P6.3（design §4.3）：编辑行的"保存 / 取消"由宿主放进 PiSheet 的 footer（PiQueueEditFooter：键盘开着时钉在键盘上沿），
   * 这里不再画行内的那一排。手机 sheet 用；桌面浮层不传
   */
  editFooter?: boolean
  /**
   * 定时排期（设计 D §3.7）：当前房的排期清单（armed + 保留期内终态），与 pending
   * 排队卡同一列成段。不给 = 不出定时段（画廊屏 / 旧 relay）。
   */
  schedules?: ScheduleEntry[]
  /** 可交互：取消一条 armed 排期（排期不可原地编辑，改 = 取消重建） */
  onScheduleCancel?: (id: string) => void
  /** 可交互：新建排期；段位由 scheduleSegment 带入（跟随当前发送行为选择） */
  onScheduleCreate?: (input: ScheduleCreateInput) => Promise<unknown>
  /** 新建排期的段位：跟随 composer 当前的发送行为（steer / follow_up） */
  scheduleSegment?: "steer" | "follow_up"
}

export type PiQueueAction = "send-now" | "edit" | "cancel"

/**
 * 手机排队 sheet 编辑一条待发消息时的 footer（P6.3，design §4.3「footer（保存 / 取消等）钉在 sheet 底部、紧贴键盘上沿」）：
 * 和改名弹窗同一排法（取消描边、保存黑底，各占一半）。拉全文和保存中时"保存"不可点，保存中"取消"也不可点。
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
      <PiButton kind="outline" variant="phone" className="flex-1" disabled={saving} data-cw-id="pi-queue-edit-cancel" onClick={onCancel}>
        取消
      </PiButton>
      <PiButton variant="phone" className="flex-1" disabled={phase !== "ready"} data-cw-id="pi-queue-edit-save" onClick={onSave}>
        {saving ? "保存中…" : "保存"}
      </PiButton>
    </>
  )
}

/** outbox 段的一行（P5.6 OutboxEntry 的子集） */
export interface PiQueueOutboxItem {
  cid: string
  text: string
  status: "queued" | "replaying" | "awaiting" | "failed"
  at?: number
  /** awaiting 的交出时刻（B-3）：已到设备、等 pi 确认 */
  handedAt?: number
  error?: string
  /** 发出后没等到结果：可能已经送达 */
  unknown?: boolean
}

/** outbox 回放失败、结果未知时的说明（P5 c 线定的文案） */
export const OUTBOX_UNKNOWN_TEXT = "可能已送达，先看会话"

/** 来源文案：web → 网页；其余照原值（推断：relay 只下发 source 字符串） */
function sourceLabel(source: string): string {
  return source === "web" ? "网页" : source
}

/** datetime-local 输入框的本地时刻串（YYYY-MM-DDTHH:mm） */
function toLocalInputValue(at: number): string {
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const SCHEDULE_INTERVAL_CHIPS = [5, 10, 20, 30, 60]

/**
 * 新建定时表单（设计 D §3.7）：一次/每隔两式；每隔式带额度提示（每次触发都是真实
 * 发送）；段位不在这里选——跟随 composer 当前发送行为，表单里只读展示。
 * 高级项（触发上限 / 总到期）默认收起一行输入，留空 = 不限 / 24 小时。
 */
function ScheduleCreateForm({
  variant,
  segment,
  onCreate,
  onClose,
}: {
  variant: CVariant
  segment: "steer" | "follow_up"
  onCreate: (input: ScheduleCreateInput) => Promise<unknown>
  onClose: () => void
}) {
  const phone = variant === "phone"
  const t = rowText(variant)
  const [text, setText] = useState("")
  const [kind, setKind] = useState<"once" | "every">("once")
  const [when, setWhen] = useState(() => toLocalInputValue(Date.now() + 10 * 60 * 1000))
  const [minutes, setMinutes] = useState(20)
  const [customMinutes, setCustomMinutes] = useState("")
  const [maxFires, setMaxFires] = useState("")
  const [expireHours, setExpireHours] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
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
  const submit = () => {
    if (saving) return
    const body = text.trim()
    if (!body) {
      setError("先写要定时发送的内容")
      return
    }
    const input: ScheduleCreateInput = { text: body, segment, kind }
    if (kind === "once") {
      const at = new Date(when).getTime()
      if (!Number.isFinite(at) || at <= Date.now()) {
        setError("目标时刻要选在未来")
        return
      }
      input.at = at
    } else {
      const m = customMinutes.trim() ? Number(customMinutes) : minutes
      if (!Number.isFinite(m) || m < 1) {
        setError("间隔至少 1 分钟")
        return
      }
      input.intervalMs = Math.round(m) * 60000
    }
    if (maxFires.trim()) {
      const n = Number(maxFires)
      if (!Number.isSafeInteger(n) || n < 1) {
        setError("触发上限要是正整数")
        return
      }
      input.maxFires = n
    }
    if (expireHours.trim()) {
      const h = Number(expireHours)
      if (!Number.isFinite(h) || h <= 0) {
        setError("到期小时数要大于 0")
        return
      }
      input.expireAt = Date.now() + h * 60 * 60 * 1000
    }
    setSaving(true)
    setError(null)
    onCreate(input).then(
      () => onClose(),
      (e: unknown) => {
        setSaving(false)
        setError(e instanceof Error && e.message ? e.message : "创建失败，请重试")
      },
    )
  }
  return (
    <div data-slot="pi-schedule-form" className="flex min-w-0 flex-col gap-2 py-2">
      <textarea
        data-cw-id="pi-schedule-text"
        aria-label="定时发送的内容"
        rows={phone ? 3 : 2}
        value={text}
        maxLength={100000}
        placeholder="到时要发送的消息"
        onChange={(event) => setText(event.currentTarget.value)}
        className={cn("w-full resize-none", inputCls)}
      />
      <div className={cn("flex flex-wrap items-center gap-2", t.sub)}>
        <PiSegmentedControl
          ariaLabel="定时类型"
          value={kind}
          onChange={setKind}
          options={[
            { value: "once", label: "一次" },
            { value: "every", label: "每隔一段时间" },
          ]}
        />
        <span className={cn("ml-auto", C_SECONDARY)}>{segment === "follow_up" ? "回合结束后发送" : "插入当前回合"}</span>
      </div>
      {kind === "once" ? (
        <input type="datetime-local" aria-label="目标时刻" value={when} onChange={(event) => setWhen(event.currentTarget.value)} className={cn("pi-tabular w-full", inputCls)} />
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
                  setMinutes(m)
                  setCustomMinutes("")
                }}
              >
                {m} 分钟
              </button>
            ))}
            <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
              <input
                aria-label="自定义间隔（分钟）"
                inputMode="numeric"
                placeholder="自定义"
                value={customMinutes}
                onChange={(event) => setCustomMinutes(event.currentTarget.value)}
                className={cn("pi-tabular w-[64px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
              />
              <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>分钟</span>
            </span>
          </div>
          <span className={cn(t.sub, C_SECONDARY)}>每次触发都是一次真实发送，会消耗模型额度。</span>
        </>
      )}
      <div className={cn("flex flex-wrap items-center gap-2.5", t.sub)}>
        <label className="inline-flex items-center gap-1.5">
          <span className={C_SECONDARY}>最多触发</span>
          <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
            <input
              aria-label="最多触发次数"
              inputMode="numeric"
              placeholder="不限"
              value={maxFires}
              onChange={(event) => setMaxFires(event.currentTarget.value)}
              className={cn("pi-tabular w-[56px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
            />
            <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>次</span>
          </span>
        </label>
        <label className="inline-flex items-center gap-1.5">
          <span className={C_SECONDARY}>到期</span>
          <span className="inline-flex items-center rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface) pr-2 focus-within:border-(--cw-pi-field-focus-border)">
            <input
              aria-label="到期小时数"
              inputMode="numeric"
              placeholder="24"
              value={expireHours}
              onChange={(event) => setExpireHours(event.currentTarget.value)}
              className={cn("pi-tabular w-[56px] border-0 bg-transparent px-2 py-1.5 text-(--cw-text) outline-none", phone ? "text-[16px] leading-[22px]" : t.main)}
            />
            <span className={cn("shrink-0 text-(length:--cw-text-xs)", C_SECONDARY)}>小时</span>
          </span>
        </label>
      </div>
      {error && (
        <span role="alert" className={cn(t.sub, C_ERROR)}>
          {error}
        </span>
      )}
      <div className={cn("flex justify-end gap-2", phone ? "pt-1" : "pt-0.5")}>
        <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={saving} onClick={onClose}>
          收起
        </PiButton>
        <PiButton variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={saving} onClick={submit}>
          {saving ? "创建中…" : "创建定时"}
        </PiButton>
      </div>
    </div>
  )
}

/** 面板里的表单按钮（新建定时、就地编辑）：比弹窗底部的按钮矮一档，跟 13px 的行字配 */
const FORM_BUTTON = "h-7 px-3"

/** 桌面行尾的小图标钮：24 见方、悬停才出底色；名字给读屏（aria-label），悬停提示给鼠标（title） */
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

/** 文字钮：手机的行内动作（没有悬停提示，光给图标不够直白；点击区 44），桌面只用在冲突提示的「用我的 / 用新的」 */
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

/** outbox 行的动作：等着的"取消"、正在发的"取消"置灰、失败的"重试 / 取消"；awaiting 已在设备手里，本页取消不了（同置灰） */
function OutboxActions({ variant, item, on }: { variant: CVariant; item: PiQueueOutboxItem; on?: (action: "cancel" | "retry") => void }) {
  const replaying = item.status === "replaying" || item.status === "awaiting"
  const retry = on && (() => on("retry"))
  const cancel = on && !replaying ? () => on("cancel") : undefined
  if (variant !== "phone") {
    return (
      <span className="inline-flex shrink-0 items-center gap-0.5">
        {item.status === "failed" && <IconAction icon={RotateCcw} label={`重试：${item.text}`} title="重试" onClick={retry} />}
        <IconAction icon={X} label={`取消：${item.text}`} title={replaying ? "正在发送，取消不了" : "取消"} disabled={replaying} onClick={cancel} />
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {item.status === "failed" && (
        <TextButton variant={variant} strong label={`重试：${item.text}`} onClick={retry}>
          重试
        </TextButton>
      )}
      <TextButton variant={variant} disabled={replaying} label={`取消：${item.text}`} onClick={cancel}>
        取消
      </TextButton>
    </span>
  )
}

function Actions({ variant, on }: { variant: CVariant; on?: (action: PiQueueAction) => void }) {
  if (variant !== "phone") {
    return (
      <span className="inline-flex shrink-0 items-center gap-0.5">
        <IconAction icon={ArrowUp} label="立即发送" onClick={on && (() => on("send-now"))} />
        <IconAction icon={Pencil} label="编辑" onClick={on && (() => on("edit"))} />
        <IconAction icon={X} label="取消" onClick={on && (() => on("cancel"))} />
      </span>
    )
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <TextButton variant={variant} strong onClick={on && (() => on("send-now"))}>
        立即发送
      </TextButton>
      <TextButton variant={variant} onClick={on && (() => on("edit"))}>
        编辑
      </TextButton>
      <TextButton variant={variant} onClick={on && (() => on("cancel"))}>
        取消
      </TextButton>
    </span>
  )
}

/**
 * 排队面板（F08 F09；排队消息编辑 / 取消属未核实项，版式推断）：
 * 段一"网页发的"（remote_queue_state：pending 行 = 正文一行截断 + 灰字"投递方式 · 来源 · 时间" + 文字按钮；injected 只剩灰字"已插入"），
 * 段二"终端里排的 · 只读"（queue_update）。
 * 桌面是 tray 上方的浮层（宽 360）；手机是半高 PiSheet 的内容，文字按钮点击区 44、换到第二行右对齐。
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
  const [scheduleFormOpen, setScheduleFormOpen] = useState(false)
  // 进入一条的编辑（面板里的「编辑」、对话流里排队气泡的「编辑」）或全文拉到、保存失败回来：焦点放进编辑框、光标在末尾
  // （点下去的「编辑」钮已经换成编辑框，不放的话焦点掉到 body）
  const editRef = useRef<HTMLTextAreaElement>(null)
  const editReadyId = !isStatic && editing?.phase === "ready" ? editing.id : null
  useEffect(() => {
    const el = editRef.current
    if (!editReadyId || !el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editReadyId])
  const pending = remote.items.filter((i) => i.status === "pending").length + host.steering.length + host.followUp.length + outboxItems.length + armedSchedules
  const rowY = phone ? "py-2" : "py-1.5"
  // 段名是灰色小字；不是第一段时上面先画一条细线（和菜单分隔线同一种，桌面卡里贯穿卡宽）
  const sectionHead = (label: ReactNode, first: boolean) => (
    <>
      {!first && <div aria-hidden className={cn("mt-1.5 mb-1 h-px shrink-0", MENU_DIVIDER_BG, !bare && "-mx-4")} />}
      <div className={cn("pt-1.5 pb-0.5", t.sub, C_SECONDARY)}>{label}</div>
    </>
  )
  const outboxRow = (item: PiQueueOutboxItem, index: number) => {
    const failed = item.status === "failed"
    const on = isStatic || !onOutboxAction ? undefined : (action: "cancel" | "retry") => onOutboxAction(item.cid, action)
    const sub = failed
      ? item.unknown
        ? OUTBOX_UNKNOWN_TEXT
        : item.error
          ? `发送失败 · ${item.error}`
          : "发送失败"
      : item.status === "replaying"
        ? "正在发送…"
        : item.status === "awaiting"
          ? item.handedAt != null
            ? `已到设备 · 等待 pi 处理（${agoText(item.handedAt, now)}交出）`
            : "已到设备 · 等待 pi 处理"
          : item.at != null
            ? `${agoText(item.at, now)} · 连上后按顺序发送`
            : "连上后按顺序发送"
    return (
      // 行的 key 不用 cid：重试会换新 cid（等同重新发一条），用 cid 当 key 行会重建、焦点丢掉；按在队里的位置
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
          <span className={cn("ml-auto shrink-0", C_SECONDARY)}>已插入</span>
        </div>
      )
    }
    // 定时投递的条目带 sch_<id>_<拍号> 的 cid：来源标注换成「来自定时 · 第 N 次」（§3.7）
    const meta = `${DELIVERY_LABEL[item.segment]} · ${scheduleSourceLabel(item.cid) ?? sourceLabel(item.source)} · ${agoText(item.at, now)}`
    if (!isStatic && editing?.id === item.id) {
      const busy = editing.phase !== "ready"
      return (
        <div key={item.id} data-slot="pi-queue-editing" className="flex min-w-0 flex-col gap-1.5 py-2">
          {editing.phase === "loading" ? (
            <span role="status" className={cn(t.sub, C_SECONDARY)}>
              正在拉取全文…
            </span>
          ) : (
            <textarea
              ref={editRef}
              data-cw-id="pi-queue-edit"
              aria-label="编辑排队的消息"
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
                  <TextButton variant={variant} strong onClick={() => onEditResolve("mine")}>
                    用我的
                  </TextButton>
                  <TextButton variant={variant} onClick={() => onEditResolve("theirs")}>
                    用新的
                  </TextButton>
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
              >
                取消
              </PiButton>
              <PiButton variant={variant} className={phone ? "flex-1" : FORM_BUTTON} disabled={busy} onClick={busy ? undefined : onEditSave}>
                {editing.phase === "saving" ? "保存中…" : "保存"}
              </PiButton>
            </div>
          )}
        </div>
      )
    }
    // UI·perf 中-6：failed 是终态（扩展已经不会再注入它），不渲染「立即发送 / 编辑 / 取消」这一排——
    // 那排按钮点下去只会回一句"这条已经在发了，改不了"。失败行只留正文和原因。
    const actionable = item.status === "pending"
    return (
      <div key={item.id} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
        <div className="flex min-w-0 items-center gap-3">
          <span className={cn("min-w-0 flex-1 truncate text-(--cw-text)", t.main)}>{item.text}</span>
          {!phone && actionable && <Actions variant={variant} on={actionsOf(item.id)} />}
        </div>
        <span className={cn(t.sub, item.status === "failed" ? C_ERROR : C_SECONDARY)}>
          {item.status === "failed" ? `发送失败 · ${item.error ?? "重试"}` : meta}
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
    ...host.steering.map((m, i) => ({ key: `s${i}`, text: hostMessageText(m), meta: "插入当前回合" })),
    ...host.followUp.map((m, i) => ({ key: `f${i}`, text: hostMessageText(m), meta: "回合结束后发送" })),
  ]
  const body = (
    <>
      {!bare && (
        <div className={cn("flex items-center justify-between pb-1", t.main)}>
          <span className="font-(--cw-weight-semibold) text-(--cw-text)">排队</span>
          <span className={cn(t.sub, C_SECONDARY)}>{pending} 条在等</span>
        </div>
      )}
      {outboxItems.length > 0 && (
        <>
          {sectionHead(outbox?.title, true)}
          <div className="flex flex-col">{outboxItems.map(outboxRow)}</div>
        </>
      )}
      {/* 空段不出（queueSectionsOf）；不是第一段时段头上加分隔线 */}
      {remote.items.length > 0 && (
        <>
          {sectionHead("网页发的", outboxItems.length === 0)}
          <div className="flex flex-col">{remote.items.map(remoteRow)}</div>
        </>
      )}
      {hostRows.length > 0 && (
        <>
          {sectionHead("终端里排的 · 只读", outboxItems.length === 0 && remote.items.length === 0)}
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
      {/* 定时段（D-§3.7）：与排队卡同一列；armed 可取消（不可原地编辑，改 = 取消重建），终态只报结局 */}
      {schedules !== undefined && (scheduleItems.length > 0 || (!isStatic && onScheduleCreate)) && (
        <>
          {sectionHead("定时", outboxItems.length === 0 && remote.items.length === 0 && hostRows.length === 0)}
          <div className="flex flex-col">
            {scheduleItems.map((s) => (
              <div key={s.id} data-slot="pi-schedule-row" data-state={s.state} className={cn("flex min-w-0 flex-col gap-0.5", rowY)}>
                <div className="flex min-w-0 items-center gap-3">
                  <span className={cn("min-w-0 flex-1 truncate text-(--cw-text)", t.main)}>{scheduleDisplayText(s)}</span>
                  {!phone && s.state === "armed" && !isStatic && onScheduleCancel && (
                    <IconAction icon={X} label={`取消定时：${scheduleDisplayText(s)}`} title="取消定时" onClick={() => onScheduleCancel(s.id)} />
                  )}
                </div>
                <span className={cn(t.sub, s.state === "failed" ? C_ERROR : C_SECONDARY)}>{scheduleStatusLine(s, now)}</span>
                {phone && s.state === "armed" && !isStatic && onScheduleCancel && (
                  <div className={cn("-mr-2 flex justify-end", t.sub)}>
                    <TextButton variant={variant} label={`取消定时：${scheduleDisplayText(s)}`} onClick={() => onScheduleCancel(s.id)}>
                      取消
                    </TextButton>
                  </div>
                )}
              </div>
            ))}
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
                <Plus aria-hidden strokeWidth={1.5} className="size-[15px] shrink-0 text-(--cw-icon-fg)" />
                定时发送…
              </button>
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
      aria-label="排队"
      // P4 可交互：tray 上方的非模态面板，读屏当作一个区域（静态态照冻结版是 MenuSurface 的 role=menu）
      {...(isStatic ? {} : { role: "region" })}
      className={cn("w-[360px] px-4 pt-3 pb-3 select-text", className)}
      {...rest}
    >
      {body}
    </MenuSurface>
  )
}
