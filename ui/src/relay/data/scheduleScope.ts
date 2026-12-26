import type { SessionTarget } from "../sessionTarget.ts"
import type { ScheduleTarget, ScheduleUpdate } from "./contract.generated.ts"

type Item = ScheduleUpdate["schedules"][number]

export function scheduleTarget(roomId: string, target: SessionTarget): ScheduleTarget {
  return { roomId, deviceId: target.deviceId, ifAccountId: target.accountId,
    clearedAt: target.clearedAt ?? 0, accessRevision: target.accessRevision ?? null }
}

export function matchingSchedule(target: ScheduleTarget, item: Item) {
  return item.accountId === target.ifAccountId && item.deviceId === target.deviceId && item.roomId === target.roomId
}

export function matchingSchedules(target: ScheduleTarget, data: ScheduleUpdate) {
  return data.roomId === target.roomId && data.deviceId === target.deviceId && data.accountId === target.ifAccountId &&
    data.clearedAt === target.clearedAt && data.accessRevision === target.accessRevision &&
    data.schedules.every(item => matchingSchedule(target, item))
}
