/**
 * Settings v2 · radiogroup arrow navigation (WAI-ARIA radio convention).
 *
 * Left/Up = previous, Right/Down = next; wraps around and skips disabled options.
 * Moves selection and focus together; Space still uses native button click (not handled here).
 * Pure helper for Node contract tests; components simply focus / call onChange with the result.
 */

export type RadioArrowStep = -1 | 0 | 1

export function radioArrowStep(key: string): RadioArrowStep {
  if (key === "ArrowRight" || key === "ArrowDown") return 1
  if (key === "ArrowLeft" || key === "ArrowUp") return -1
  return 0
}

/**
 * Starting from `current`, wrap by `step` to find the next enabled item (`current=-1` means none selected).
 * Returns -1 when no enabled items exist.
 */
export function nextEnabledOptionIndex(
  options: readonly { disabled?: boolean }[],
  current: number,
  step: Exclude<RadioArrowStep, 0>,
): number {
  const count = options.length
  if (count === 0) return -1
  let index = current
  for (let i = 0; i < count; i += 1) {
    if (index < 0) index = step === 1 ? 0 : count - 1
    else index = (index + step + count) % count
    if (!options[index]?.disabled) return index
  }
  return -1
}
