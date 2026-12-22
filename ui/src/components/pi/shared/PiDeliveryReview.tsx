import { useRef, useState } from "react"
import { t } from "@/i18n"

/** A missing acknowledgement is not proof of failure. Both the transcript
 * and the outbox use this review, keyed by the original message ID. */
export function PiDeliveryReview({ label, onSend, onDismiss }: {
  label?: string
  onSend?: () => void
  onDismiss?: () => void
}) {
  const [review, setReview] = useState(false)
  const back = useRef<HTMLButtonElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const action = "min-h-8 px-2 [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 rounded-md text-(--cw-text) hover:underline focus-visible:outline-2"
  const toggle = (next: boolean) => {
    setReview(next)
    requestAnimationFrame(() => (next ? back : retry).current?.focus({ preventScroll: true }))
  }
  return (
    <span data-slot="delivery-review" className={"inline-flex min-w-0 flex-wrap items-center gap-x-2 " + (onDismiss ? "w-full justify-between" : "justify-end")} onKeyDown={event => {
      if (review && event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        toggle(false)
      }
    }}>
      <span role="status" className="min-w-0 wrap-anywhere text-(--cw-text-2)">
        {review ? t("Sending again may run the same task twice.") : t("Delivery unconfirmed. Check the session before sending again.")}
      </span>
      {review ? (
        <span className="ml-auto inline-flex flex-wrap justify-end">
          <button type="button" className={action} onClick={onSend}>{t("Send again")}</button>
          <button type="button" className={action} ref={back} onClick={() => toggle(false)}>{t("Back")}</button>
        </span>
      ) : (
        <span className="ml-auto inline-flex flex-wrap justify-end">
          {onDismiss && <button type="button" className={action} onClick={onDismiss}>{t("Remove")}</button>}
          <button type="button" className={action} ref={retry} aria-label={label} disabled={!onSend} onClick={() => toggle(true)}>{t("Retry")}</button>
        </span>
      )}
    </span>
  )
}
