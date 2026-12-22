import { useCallback, useRef } from "react"
import type { NoticeStore } from "../chat/composer/noticeStore.ts"
import { t } from "../i18n/index.ts"

/** Follow the currently displayed generation. A replacement can clear
 * a storage cap without changing the selected room or the connection. */
export function useFileLimit({ push, retract }: Pick<NoticeStore, "push" | "retract">) {
  const active = useRef("")
  return useCallback((room: string, capped: boolean) => {
    const next = capped && room ? "file-capped:" + room : ""
    if (active.current === next) return
    if (active.current) retract(active.current)
    active.current = next
    if (next) push({
      level: "error",
      title: t("This session has reached the relay's storage limit. New messages will no longer be saved to the relay; live conversation is unaffected, and saved history remains readable."),
      scope: next,
      context: "room:" + room,
      dedupeKey: next,
      sticky: true,
    })
  }, [push, retract])
}
