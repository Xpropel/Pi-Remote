import { useCallback, useEffect, useState } from "react"
import { PiApprovalCard, PiPromptSignal, type PiApprovalAnswer } from "@/components/pi/conversation/PiApprovalCard"
import { usePiDockLayout } from "@/components/pi/shared/frame"
import { usePiStatic } from "@/components/pi/shared/layers"
import type { PiDialogCard } from "@/components/pi/shared/types"
import { useNow } from "@/pi/hooks/useNow"
import { approvalEndedOf, approvalReceiptOf, endedReceiptView, type PiLocalAnswer } from "@/pi/model/approvalReceipt"
import { dialogCardState, PI_DIALOG_RECEIPT_MS, type PiDialogReceiptView } from "@/pi/model/dialogCard"
import { usePrefsWriter, useSettingsPrefs } from "./cShared"
import type { PiContainerProps } from "./types"

/** Local answer progress for one card + submitted payload (resent on Retry after failure) */
type LocalAnswer = PiLocalAnswer & { answer: PiApprovalAnswer }

/** Receipt left behind by a closed card (denied / timed out / answered elsewhere), cleared after 8s or when the next card arrives */
type Ended = { dialog: PiDialogCard; receipt: PiDialogReceiptView; note?: string }

/**
 * Static mode (#/live screenshot comparison) max height for phone approval card with keyboard closed: matches gallery screen b/approval-waiting
 * (dock remainder ~148, card max 264) and design reference (changing to dock cap 266 regresses L2 diff vs R from 0.23% to 3.46%).
 * Interactive modes (product, device mode) ignore this and read phoneDockLayout.
 */
const STAGE_CARD_MAX = 264

/**
 * Approval card (plan §7.2 approval-waiting, P5.4, lane b): relay.dialogs / uiPrompt / dialogReceipts / sendDialogAnswer / dismissDialogReceipt.
 * - One card at a time (first in relay.dialogs, FIFO); six dialogCardState states + read-only observer mode (answerable !== true, M-06).
 * - Answering (PromptWaiting semantics): ok -> wait for close frame (options stay disabled); gone -> answered elsewhere; error -> inline red error + retry
 *   (relay also pops a "send failed" notice).
 * - Post-close receipt (dialog_close): pi/model/approvalReceipt.ts (denied / timed out / turn stopped / answered elsewhere; dismissed immediately if answered here), cleared after 8s or on next card.
 *   Turn stop and answered-elsewhere share the same close frame, separated by the trailing stop message (endedReceiptView waits up to 1s before labeling "answered on another device").
 * - Legacy ui_prompt signal without a dialog: single line saying a popup is waiting on the computer (F07).
 * Cross-lane contract (R2/p5-lanes.md §2): lane c's ComposerContainer places this in PiComposerDock's approval slot; renders nothing when empty.
 * Calls act.setBlockedBy("approval") when an answerable card is active (blocksComposer); clears immediately when ended or unmounted. Observer mode does not block.
 */
export function ApprovalContainer(props: PiContainerProps) {
  const { relay, act, variant, keyboardOpen } = props
  // P6.3 (lane c single exception, design §4.2 rule 4): phone approval card maxHeight = phoneDockLayout.approvalMax (from PiPhonePage via usePiDockLayout:
  // 40% with keyboard open = stage 203; 50% dock cap closed = 422); card + composer height is capped by PiComposerDock at dockMax.
  // Static mode with keyboard closed uses STAGE_CARD_MAX (screenshot parity).
  const dockLayout = usePiDockLayout()
  const isStatic = usePiStatic()
  const dialogs = relay.dialogs
  const dialog: PiDialogCard | null = dialogs[0] ?? null
  const [local, setLocal] = useState<Record<string, LocalAnswer>>({})
  const [ended, setEnded] = useState<Ended | null>(null)
  const now = useNow(dialog || ended || relay.uiPrompt ? 1000 : 0)

  // Card closed: capture receipt per close reason (adjust state during render, per React docs comparing against previous dialogs)
  const [seen, setSeen] = useState(dialogs)
  if (seen !== dialogs) {
    setSeen(dialogs)
    if (dialogs.length > 0) {
      if (ended) setEnded(null)
    } else {
      const gone = seen.filter((d) => !dialogs.some((x) => x.dialogId === d.dialogId)).at(-1)
      const end = gone ? approvalEndedOf(gone, local[gone.dialogId], relay.dialogReceipts, now) : null
      if (gone && end) setEnded({ dialog: gone, ...end })
    }
  }

  const mine = dialog ? local[dialog.dialogId] : undefined
  const view = dialogCardState(dialog, dialog ? approvalReceiptOf(dialog.dialogId, mine) : null, now)
  const blocks = !!view?.blocksComposer

  // blockedBy: answerable card -> "approval"; gone / ended / unmounted -> null (D-08)
  useEffect(() => {
    act.setBlockedBy(blocks ? "approval" : null)
  }, [act, blocks])
  useEffect(() => () => act.setBlockedBy(null), [act])

  // Clear receipt on expiry; also dismiss denied receipts from relay
  const dismiss = relay.dismissDialogReceipt
  const endedHideAt = ended ? ended.receipt.at + PI_DIALOG_RECEIPT_MS : null
  const endedId = ended?.receipt.dialogId ?? null
  const endedDenied = ended?.receipt.status === "denied"
  useEffect(() => {
    if (endedHideAt == null || endedId == null) return
    const t = window.setTimeout(
      () => {
        setEnded((cur) => (cur?.receipt.dialogId === endedId ? null : cur))
        if (endedDenied) dismiss(endedId)
      },
      Math.max(0, endedHideAt - Date.now()),
    )
    return () => window.clearTimeout(t)
  }, [endedHideAt, endedId, endedDenied, dismiss])

  const sendAnswer = relay.sendDialogAnswer
  const settingsPrefs = useSettingsPrefs(props)
  const writePrefs = usePrefsWriter(props)
  const canEnableRemoteAnswer =
    !isStatic &&
    !!dialog &&
    dialog.answerable !== true &&
    !dialog.sealedBlocked &&
    relay.authed &&
    !!relay.roomId &&
    !settingsPrefs.dialogRemote
  const dialogId = dialog?.dialogId ?? null
  const answer = useCallback(
    (a: PiApprovalAnswer) => {
      if (!dialogId) return
      const put = (next: LocalAnswer) => setLocal((cur) => ({ ...cur, [dialogId]: next }))
      put({ status: "sending", at: Date.now(), answer: a })
      void Promise.resolve(sendAnswer(dialogId, a)).then((result) => {
        put({ status: result === "ok" ? "sent" : result === "gone" ? "answered-elsewhere" : "failed", at: Date.now(), answer: a })
      })
    },
    [dialogId, sendAnswer],
  )

  const maxHeight = variant !== "phone" ? undefined : isStatic && !keyboardOpen ? STAGE_CARD_MAX : dockLayout?.approvalMax
  if (dialog && view) {
    return (
      <PiApprovalCard
        key={dialog.dialogId}
        dialog={dialog}
        now={now}
        variant={variant}
        state={view.state}
        answering={mine && (mine.status === "sending" || mine.status === "sent") ? mine.answer.value : undefined}
        maxHeight={maxHeight}
        onAnswer={answer}
        onRetry={mine?.status === "failed" ? () => answer(mine.answer) : undefined}
        onEnableRemoteAnswer={canEnableRemoteAnswer ? () => writePrefs({ dialogRemote: true }) : undefined}
      />
    )
  }
  const endedView = ended ? endedReceiptView(ended.receipt, ended.dialog, relay.transcript.items, now) : null
  if (ended && endedView) {
    return <PiApprovalCard key={ended.dialog.dialogId} dialog={ended.dialog} now={now} variant={variant} state={endedView.status} note={ended.note} />
  }
  if (relay.uiPrompt) return <PiPromptSignal startedAt={relay.uiPrompt.startedAt} now={now} />
  return null
}
