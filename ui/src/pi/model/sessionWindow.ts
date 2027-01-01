/** Single-line session rows have a uniform pitch per list, measured in
 * the active density. The exclusive end always stays within the catalog. */
export type SessionWindow = { start: number; end: number; pitch: number; gap: number }
export type SessionRange = { start: number; end: number }

const BUFFER = 12
const STEP = 8

export function sessionWindow(
  count: number, offset: number, height: number, pitch: number, gap: number,
): SessionWindow {
  if (pitch <= 0 || !Number.isFinite(pitch) || !Number.isFinite(offset) || !Number.isFinite(height)) {
    return { start: 0, end: count, pitch: 0, gap: 0 }
  }
  const start = Math.floor((offset / pitch - BUFFER) / STEP) * STEP
  const end = Math.ceil(((offset + height) / pitch + BUFFER) / STEP) * STEP
  return { start: Math.max(0, Math.min(start, count)), end: Math.max(0, Math.min(end, count)), pitch, gap }
}

/** Merge isolated focus/menu rows with the visible range. The first and
 * last items remain available to Tab, Shift+Tab and scroll-to-end. */
export function sessionRanges(count: number, visible: SessionRange, keep: readonly number[]): SessionRange[] {
  if (!count) return []
  const rows = [0, ...keep, count - 1].filter(i => i >= 0 && i < count)
    .map(i => ({ start: i, end: i + 1 }))
  if (visible.end > visible.start && visible.start < count) rows.push({ start: visible.start, end: Math.min(count, visible.end) })
  rows.sort((a, b) => a.start - b.start)
  const merged: SessionRange[] = []
  for (const row of rows) {
    const previous = merged.at(-1)
    if (previous && previous.end >= row.start) previous.end = Math.max(previous.end, row.end)
    else merged.push(row)
  }
  return merged
}
