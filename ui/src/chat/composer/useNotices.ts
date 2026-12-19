/** React wrapper for the ch5 notification stack: global singleton + responsive max-visible cap.
 *
 *  Lifecycle/merging/replacement/priority/ttl are all decided by the pure reducer in noticeCore.ts;
 *  storage and expiry timers live in noticeStore.ts (shared across pages). This only handles:
 *  - useSyncExternalStore subscription
 *  - set-max-visible of 1 on both desktop and mobile (V2; keeps responsive entry point for future tuning)
 */

import { useEffect, useRef, useSyncExternalStore } from "react"
import { NOTICE_MAX_VISIBLE } from "../noticeCore.ts"
import { getNoticeSnapshot, noticeStore, subscribeNotices, type NoticesApi } from "./noticeStore.ts"

function subscribeNarrow(listener: () => void) {
  const query = window.matchMedia("(max-width: 767.98px)")
  query.addEventListener("change", listener)
  return () => query.removeEventListener("change", listener)
}

function narrowSnapshot() {
  return window.matchMedia("(max-width: 767.98px)").matches
}

function useNarrow() {
  return useSyncExternalStore(subscribeNarrow, narrowSnapshot, () => false)
}

/** Any component can subscribe; only useNotices sets the cap of 1 (always mounted once in App). */
export function useNoticeSnapshot() {
  return useSyncExternalStore(subscribeNotices, getNoticeSnapshot, getNoticeSnapshot)
}

export function useNotices(): NoticesApi {
  const state = useNoticeSnapshot()
  // Both desktop and mobile show 1 toast: keep narrow-screen subscription only for backward-compatible call shape; cap no longer changes.
  useNarrow()
  const lastMax = useRef<number | null>(null)

  useEffect(() => {
    if (lastMax.current === NOTICE_MAX_VISIBLE) return
    lastMax.current = NOTICE_MAX_VISIBLE
    noticeStore.setMaxVisible(NOTICE_MAX_VISIBLE)
  }, [])

  return { ...noticeStore, visible: state.visible, queue: state.queue }
}
