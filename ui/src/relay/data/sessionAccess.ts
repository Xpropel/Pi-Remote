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

export function retiredHistory(previous: readonly HistoryDevice[], next: readonly HistoryDevice[]) {
  const devices = new Map(next.map(device => [device.id, device]))
  const retired = new Set<string>()
  for (const before of previous) {
    const after = devices.get(before.id)
    if (!after || before.accountId !== after.accountId || before.sessionAccess !== after.sessionAccess ||
        historyRevision(before) !== historyRevision(after)) retired.add(before.id)
  }
  return retired
}
