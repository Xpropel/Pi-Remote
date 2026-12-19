import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "@/components/kit/icons"
import { PiNoticeCard } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { t } from "../../i18n/index.ts"
import type { PiContainerProps } from "./types"

const INLINE_ICON = {
  info: <Info aria-hidden size={14} strokeWidth={1.75} className="text-(--cw-pi-text-secondary)" />,
  success: <CircleCheck aria-hidden size={14} strokeWidth={1.75} className="text-(--cw-blue)" />,
  warning: <TriangleAlert aria-hidden size={14} strokeWidth={1.75} className="text-(--cw-text-2)" />,
  error: <CircleAlert aria-hidden size={14} strokeWidth={1.75} className="text-(--cw-pi-error)" />,
} as const

/**
 * Notice surface (plan §7.1 background-alerts, line a): relay.notices (single slot, queue 5, coalescing, preemption) + noticeQueue.
 * - placement="card" (default): desktop floating PiNoticeCard.
 * - placement="composer": compact inline strip docked inside the top edge of the mobile chat/new-session composer box.
 * - placement="bottom": compact bottom strip for non-composer mobile pages (list / settings / inbox / pane / device-hub).
 */
export function NoticeContainer(props: PiContainerProps & { placement?: "card" | "composer" | "bottom" }) {
  const { relay, variant, placement } = props
  const resolvedPlacement = placement ?? (variant === "phone" ? "bottom" : "card")
  const item = relay.notices[0]
  if (!item) return null
  const pauseHandlers = {
    "data-pi-notice-host": item.id,
    onPointerEnter: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse") relay.pauseNotice(item.id, "hover")
    },
    onPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse") relay.resumeNotice(item.id, "hover")
    },
    onFocus: () => relay.pauseNotice(item.id, "focus"),
    onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      const next = event.relatedTarget as Node | null
      if (!next || !event.currentTarget.contains(next)) relay.resumeNotice(item.id, "focus")
    },
  }
  if (resolvedPlacement === "composer" || resolvedPlacement === "bottom") {
    const queueCount = relay.noticeQueue > 0 ? relay.noticeQueue : 0
    const merged = item.count > 1 ? item.count : 0
    return (
      <div
        {...pauseHandlers}
        role={item.level === "error" ? "alert" : "status"}
        data-pi-notice={item.level}
        data-pi-notice-placement={resolvedPlacement}
        className={cn(
          "flex min-w-0 items-start gap-2 text-left text-(length:--cw-text-sm) leading-[18px]",
          resolvedPlacement === "composer"
            ? "rounded-t-[inherit] border-b border-solid border-(--cw-divider-soft) px-3.5 py-2"
            : "w-full rounded-[16px] border border-solid border-(--cw-border) bg-(--cw-surface) px-3 py-2 shadow-(--cw-shadow-card)",
        )}
      >
        <span className="mt-[2px] flex size-3.5 shrink-0 items-center justify-center">{INLINE_ICON[item.level]}</span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <span className="text-(--cw-text)">{item.title}</span>
            {merged > 0 ? <span className="ml-1 text-(length:--cw-text-xs) text-(--cw-pi-text-secondary) tabular-nums">×{merged}</span> : null}
          </div>
          {item.body ? <p className="m-0 text-(length:--cw-text-xs) leading-[16px] text-(--cw-text-2)">{item.body}</p> : null}
          {item.actions.length > 0 ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-2">
              {item.actions.map((action, index) => (
                <button
                  key={action.label}
                  type="button"
                  onPointerDown={(event) => event.preventDefault()}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => relay.runNoticeAction(item, action)}
                  className={cn(
                    "relative inline-flex h-6 cursor-pointer items-center rounded-md px-1.5 text-(length:--cw-text-xs) transition hover:bg-(--cw-text)/5 after:absolute after:inset-[-6px_-2px] after:content-['']",
                    action.kind === "primary" ? "font-medium text-(--cw-text)" : "text-(--cw-pi-text-secondary)",
                    index === 0 && "-ml-1.5",
                  )}
                >
                  {action.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {queueCount > 0 ? (
            <span data-pi-notice-count="" className="text-(length:--cw-text-xs) leading-[18px] text-(--cw-pi-text-secondary) tabular-nums">
              +{queueCount}
            </span>
          ) : null}
          <button
            type="button"
            aria-label={t("Dismiss notification")}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => relay.dismissNotice(item.id)}
            className="relative -mr-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-(--cw-pi-text-secondary) transition hover:bg-(--cw-text)/8 hover:text-(--cw-text) after:absolute after:inset-[-8px] after:content-['']"
          >
            <X aria-hidden size={13} strokeWidth={2} />
          </button>
        </div>
      </div>
    )
  }
  return (
    <div {...pauseHandlers}>
      <PiNoticeCard
        level={item.level}
        title={item.title}
        body={item.body || undefined}
        actions={item.actions.map((a) => ({ label: a.label, primary: a.kind === "primary" }))}
        count={relay.noticeQueue || undefined}
        merged={item.count > 1 ? item.count : undefined}
        variant={variant}
        onAction={(index) => {
          const action = item.actions[index]
          if (action) relay.runNoticeAction(item, action)
        }}
        onDismiss={() => relay.dismissNotice(item.id)}
      />
    </div>
  )
}
