/**
 * Stable key for an option list.
 *
 * Callers (projects / inactive, etc.) pass a fresh array every render, so array identity changes every frame.
 * Treating array reference equality as "options changed" causes render-time sync to misfire on every re-render
 * and reset highlight/selection back to item 0. Key strictly on the sequence of ids, not the array reference.
 *
 * Uses JSON instead of join("|") so ids containing delimiters cannot collide into the same key.
 */
export function optionsKey(options: readonly { id: string }[]): string {
  return JSON.stringify(options.map((o) => o.id))
}
