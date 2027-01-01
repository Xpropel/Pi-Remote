import { accessRevision, sessionAccess, type SessionAccess } from "./contract.generated.ts"

export type WithdrawHistory = (deviceId: string, accessRevision: string | undefined) => void

export type HistoryDevice = {
  id: string
  accountId?: string
  roomOnly?: boolean
  sessionAccess?: SessionAccess
  accessRevision?: string
}

/** An online extension alone confers no access to stored sessions.
 * Even "all" has a revision: returning to an old policy cannot revive
 * an outstanding operation from its previous lifetime. */
export function historyRevision(device?: HistoryDevice | null) {
  return device && !device.roomOnly && sessionAccess.is(device.sessionAccess) && accessRevision.is(device.accessRevision)
    ? device.accessRevision : undefined
}

// Most roster patches preserve ordering and the identity of every
// untouched row. Only index a reordered list when no projection exists.
function changedIds<T extends { id: string }>(
  previous: readonly T[], next: readonly T[], differs: (before: T, after: T) => boolean,
  positions?: ReadonlyMap<string, number>,
) {
  const changed = new Set<string>()
  if (previous === next) return changed
  for (let i = 0; i < previous.length; i++) {
    const before = previous[i]
    let after: T | undefined = next[i]
    if (before === after) continue
    if (after?.id !== before.id) {
      positions ??= new Map(next.map((row, index) => [row.id, index]))
      const slot = positions.get(before.id)
      after = slot === undefined ? undefined : next[slot]
    }
    if (!after || after.id !== before.id || (before !== after && differs(before, after))) changed.add(before.id)
  }
  return changed
}

export function retiredHistory(previous: readonly HistoryDevice[], next: readonly HistoryDevice[]) {
  return changedIds(previous, next, (before, after) =>
    before.accountId !== after.accountId || before.sessionAccess !== after.sessionAccess ||
    historyRevision(before) !== historyRevision(after))
}

type RoomOwner = { id: string; deviceId?: string | null; accountId?: string | null; clearedAt?: number }

/** A room address is unique only for the lifetime of its current owner.
 * Retire keys and pending work on replacement even in a background room. */
export function replacedRoomIds(previous: readonly RoomOwner[], next: readonly RoomOwner[], positions?: ReadonlyMap<string, number>) {
  return changedIds(previous, next, (before, after) =>
    before.accountId !== after.accountId || before.deviceId !== after.deviceId ||
    (before.clearedAt ?? 0) !== (after.clearedAt ?? 0), positions)
}
