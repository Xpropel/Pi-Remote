/** The single hook that folds relay facts into ComposerUi. Components no longer assemble canSend / canType manually. */

import { useMemo, useSyncExternalStore } from "react"
import { usePhoneClass } from "@/chat/phoneClass"
import { deriveComposer, type ComposerFacts, type ComposerUi } from "../composerMachine.ts"

function subscribeNarrow(listener: () => void) {
  const query = window.matchMedia("(max-width: 767.98px)")
  query.addEventListener("change", listener)
  return () => query.removeEventListener("change", listener)
}

function narrowSnapshot() {
  return window.matchMedia("(max-width: 767.98px)").matches
}

/** Mobile placeholders never show the Enter key name.
 *  App's .phone covers <1024 phone pages + /m; the media query covers narrow viewports below 768 (storybook/standalone preview). */
export function useComposerMobile(): boolean {
  const phone = usePhoneClass()
  const narrow = useSyncExternalStore(subscribeNarrow, narrowSnapshot, () => false)
  return phone || narrow
}

export function useComposerUi(facts: Omit<ComposerFacts, "mobile">): ComposerUi {
  const mobile = useComposerMobile()
  return useMemo(() => deriveComposer({ ...facts, mobile }), [facts, mobile])
}
