/** The single hook that folds relay facts into ComposerUi. Components no longer assemble canSend / canType manually. */

import { mediaQuery } from "../../platform/mediaQuery.ts"
import { useMemo, useSyncExternalStore } from "react"
import { usePhoneClass } from "@/chat/phoneClass"
import { deriveComposer, type ComposerFacts, type ComposerUi } from "../composerMachine.ts"

const mobileQuery = mediaQuery("(max-width: 767.98px)")

/** Mobile placeholders never show the Enter key name.
 *  App's .phone covers <1024 phone pages + /m; the media query covers narrow viewports below 768 (storybook/standalone preview). */
export function useComposerMobile(): boolean {
  const phone = usePhoneClass()
  const narrow = useSyncExternalStore(mobileQuery.subscribe, mobileQuery.read, () => false)
  return phone || narrow
}

export function useComposerUi(facts: Omit<ComposerFacts, "mobile">): ComposerUi {
  const mobile = useComposerMobile()
  return useMemo(() => deriveComposer({ ...facts, mobile }), [facts, mobile])
}
