import { useCallback, useRef } from "react"
import { t } from "@/i18n"
import { planSendImages } from "@/chat/composerTools"
import { roomDeviceId } from "@/relay/devices"
import { prepareInitialPrompt } from "@/relay/initialPrompt"
import type { PiUserItem } from "@/components/pi/shared/types"
import type { Relay } from "./types"
import { commandErrorText } from "./cShared"

/** Resend the content of the failed card, never the user's current draft.
 * A repeated click must not queue a second model switch or a second turn. */
export function useMessageRetry(relay: Relay) {
  const inFlight = useRef(new Set<string>())
  return useCallback((item: PiUserItem) => {
    if (item.truncated) {
      relay.notify(t("Only part of this message is shown. Open the original in Pi on your computer."), "warn")
      return
    }
    if (!relay.retryReady) {
      relay.notify(t("Message not sent. Review the draft and settings before sending."), "warn")
      return
    }
    if (item.outboxOrigin && item.cid) {
      // A late receipt or an action in another tab may already have
      // removed this item. Always verify ownership inside the transaction.
      void relay.outboxRetry(item.cid, item.deliveryUnknown === true)
      return
    }
    if (!item.expectedSelection && !item.images.length) {
      void relay.sendText(item.text, item.key, item.intent ? { intent: item.intent } : undefined)
      return
    }
    const roomId = relay.roomId
    const deviceId = relay.lazySession?.deviceId || roomDeviceId(relay.rooms.find(room => room.id === roomId))
    const lock = JSON.stringify([deviceId, roomId, item.key])
    if (inFlight.current.has(lock)) return
    const plan = planSendImages(item.images)
    if (plan.notice || item.images.some(image => image.omitted) || (plan.images?.length ?? 0) !== item.images.length) {
      relay.notify(t("The original images are unavailable. Add them again before sending."), "bad")
      return
    }
    const ticket = relay.captureDraft()
    inFlight.current.add(lock)
    void (async () => {
      try {
        const expected = relay.lazySession ? item.expectedSelection ?? {} : await prepareInitialPrompt({
          ...item.expectedSelection, roomId, run: relay.runCommand, active: ticket.active, canSetTools: relay.adminAccess !== "required",
        })
        if (expected && ticket.active()) {
          if (item.cid) relay.retractNoticeScope(`first-send:${item.cid}`)
          await relay.sendText(item.text, item.key, { roomId, deviceId, expected, intent: item.intent === "follow" ? "follow" : undefined, unchanged: ticket.active, retryImages: plan.images })
        }
      } catch (error) {
        if (ticket.active()) relay.notify(commandErrorText(error, t("Send failed")), "bad")
      } finally {
        inFlight.current.delete(lock)
      }
    })()
  }, [relay])
}
