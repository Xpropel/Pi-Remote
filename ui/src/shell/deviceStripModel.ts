/**
 * Pure sorting logic for the desktop shell device strip (§4.3.1), without fabricating fields:
 * online first; within each group ordered by earliest initial connection time (not most recent activity).
 * The active device has no pinned slot: selection only highlights and never affects sorting or overflow.
 * Capped at 6 slots + manage button (+N hidden count).
 */
import { sortDevicesForStrip, type StripDevice } from "../chat/deviceStripModel.ts"

/** Desktop shell device strip limit: 6 devices + trailing manage button. */
export const SHELL_DEVICE_LIMIT = 6

/** Online first, then earliest initial connection; name and id break ties stably. */
export function sortShellDevices(devices: readonly StripDevice[]): StripDevice[] {
  return sortDevicesForStrip(devices)
}

export type ShellDeviceSelection = {
  /** Rendered slots: online first, earliest connect first; active device is no longer pinned to slot 1. */
  visible: StripDevice[]
  /** Count of hidden devices for manage button +N; shows plus when 0. */
  overflow: number
  /** Selected device (or null if unselected/missing). Highlight only; never affects sort order. */
  current: StripDevice | null
}

/**
 * Pick device strip slots: take the first `limit` items strictly in normal display order.
 * The active device stays in its natural slot or overflow even when offline or beyond slot 6.
 */
export function shellDeviceSelection(
  devices: readonly StripDevice[],
  selectedId: string | null | undefined,
  limit = SHELL_DEVICE_LIMIT,
): ShellDeviceSelection {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SHELL_DEVICE_LIMIT
  const all = [...devices]
  const current = selectedId ? all.find((device) => device.id === selectedId) || null : null
  const sorted = sortShellDevices(all)
  return { visible: sorted.slice(0, max), overflow: Math.max(0, all.length - Math.min(max, all.length)), current }
}
