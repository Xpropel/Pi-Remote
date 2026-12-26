import type { UsageSnapshotFrame } from "../pi/usage/types.ts"
import { errorCode } from "./devices.ts"
import type { SendRelayQuery, UsageRequest } from "./relayQueries.ts"

/** Keep empty states meaningful. A transport loss does not imply the
 * connected relay lacks usage support. Corrupt frames remain errors. */
export async function sendUsageQueryFrame(
  request: UsageRequest,
  sendQuery: SendRelayQuery,
  signal?: AbortSignal,
): Promise<UsageSnapshotFrame> {
  const deviceId = typeof request.deviceId === "string" ? request.deviceId.trim() : ""
  const unavailable = (reason: UsageSnapshotFrame["reason"]): UsageSnapshotFrame =>
    ({ type: "usage_snapshot", deviceId, available: false, reason })
  if (!deviceId) return unavailable("no_data")
  try {
    return await sendQuery({ ...request, deviceId }, signal)
  } catch (error) {
    switch (errorCode(error)) {
      case "offline":
      case "closed":
      case "device_offline":
        return unavailable("device_offline")
      case "timeout":
        return unavailable("timeout")
      case "unsupported":
      case "unknown_type":
        return unavailable("unsupported")
      default:
        throw error
    }
  }
}
