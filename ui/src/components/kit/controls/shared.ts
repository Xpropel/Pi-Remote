/**
 * Shared helpers internal to the controls family (not components, excluded from catalog).
 */
export type { Forced } from "@/components/kit/types"

/**
 * Keyboard focus ring. Not captured in reference frames, inferred here: thin confirmation-blue ring shown only on :focus-visible
 * or static forced="focus".
 */
export const focusRing =
  "outline-none focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--cw-blue) data-[forced=focus]:outline-2 data-[forced=focus]:outline-offset-1 data-[forced=focus]:outline-(--cw-blue)"
