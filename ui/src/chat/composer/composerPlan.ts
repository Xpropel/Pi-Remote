/** Pure send-action planner: collapses "busy or not" into a single delivery command.
 *
 *  Spec 5.2: S4 (draft present while generating) must use pi native `follow_up`, never falling back to
 *  `deliveryPlan("auto", true)` -- that combination is steer, which interrupts the current turn.
 *  Always use prompt when idle (guaranteed by deliveryPlan).
 *
 *  No React dependency; importable directly from Node tests.
 */

import { S4_SEND_MODE } from "../composerMachine.ts"
import { deliveryPlan, type DeliveryPlan } from "../composerTools.ts"
import { t } from "../../i18n/index.ts"

/** Explicit notice when clicking Send while offline/disconnected: do not pretend sent or clear input. */
export const OFFLINE_SEND_COPY = t("Message not queued. Check the connection and browser storage, then send it again from the input box.")

/** Which command to dispatch when Send is pressed. Busy only affects S4; S1 always uses prompt. */
export function planForSend(busy: boolean): DeliveryPlan {
  if (busy) return deliveryPlan(S4_SEND_MODE, true)
  return deliveryPlan("auto", false)
}
