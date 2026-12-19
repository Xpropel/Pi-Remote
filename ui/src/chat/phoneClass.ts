import { useSyncExternalStore } from "react"

/**
 * Subscription for `<html class="phone">` (added by App on <1024 phone pages and /m). Extracted as-is from chat/ui.tsx (P5 integration):
 * relay/useRelay.ts -> chat/composer/useComposerUi.ts only needs this hook, and importing from chat/ui.tsx would pull NoticeStack and its stylesheet
 * into the new UI entry (index.html since P7 B1). chat/ui.tsx was removed with the legacy UI in P7 B3c.
 */
function subscribePhone(listener: () => void) {
  const obs = new MutationObserver(listener)
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
  return () => obs.disconnect()
}

function phoneSnapshot() {
  return document.documentElement.classList.contains("phone")
}

export function usePhoneClass() {
  return useSyncExternalStore(subscribePhone, phoneSnapshot, () => false)
}
