/**
 * Child element data-cw-id: root data-cw-id + suffix (e.g. "um-1" → "um-1-undo").
 * Frame interactions use it to target inner buttons without extra props.
 */
export function subId(rootProps: object, suffix: string): string | undefined {
  const id = (rootProps as Record<string, unknown>)["data-cw-id"]
  return typeof id === "string" && id ? `${id}-${suffix}` : undefined
}
