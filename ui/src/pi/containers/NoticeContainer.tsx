import { PiNoticeCard } from "@/components/pi/shared"
import type { PiContainerProps } from "./types"

/**
 * Notice card (plan §7.1 background-alerts, line a): relay.notices (noticeCore / noticeStore / useNotices: single slot, queue 5, coalescing, preemption) + noticeQueue.
 * Centered below the top bar (shell notice slot: 420px wide on desktop avoiding send/stop buttons, fix U-20; full width minus 32px on mobile);
 * connection and progress stay out of notices (they live in single-slot relay.notice, rendered by status line and composer status row). PiNoticeCard uses role="alert" for error and role="status" otherwise.
 * Top-right "+N" = queued count; title suffix "×N" = coalesced count for same key. Timer pauses on hover/focus inside card (N8).
 * Card buttons: × -> dismissNotice; text button i -> runNoticeAction(item, actions[i]) (dismiss behavior decided by noticeCore).
 * Title prefix / badge / sound chime (P5.7) live in PiApp. Shell mounts this slot only when relay.notices is non-empty.
 */
export function NoticeContainer(props: PiContainerProps) {
  const { relay, variant } = props
  const item = relay.notices[0]
  if (!item) return null
  return (
    <div
      data-pi-notice-host={item.id}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") relay.pauseNotice(item.id, "hover")
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") relay.resumeNotice(item.id, "hover")
      }}
      onFocus={() => relay.pauseNotice(item.id, "focus")}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null
        if (!next || !event.currentTarget.contains(next)) relay.resumeNotice(item.id, "focus")
      }}
    >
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
