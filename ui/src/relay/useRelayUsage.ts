/**
 * Usage snapshot query helper (`usage_get` -> `usage_snapshot`, P10).
 * Keeps usage timeout & honest fallback states cohesive and testable.
 */
import type { MutableRefObject } from "react"
import type { UsageSnapshotFrame } from "../pi/usage/types.ts"
import type { RelayQueryWaiter } from "./relayTypes.ts"

export const USAGE_QUERY_TIMEOUT_MS = 12_000

/** Build an honest unavailable `usage_snapshot` frame. */
export function usageUnavailableFrame(
  deviceId: string,
  reason: UsageSnapshotFrame["reason"],
): UsageSnapshotFrame {
  return { type: "usage_snapshot", deviceId, available: false, reason }
}

/** Register a usage query waiter and send one `usage_get` frame over `ws`. */
export function sendUsageQueryFrame(input: {
  type?: "usage_get"
  deviceId: string
  force?: boolean
  ws: WebSocket | null
  seqRef: MutableRefObject<number>
  queriesRef: MutableRefObject<Map<string, RelayQueryWaiter>>
  timeoutMs?: number
}): Promise<UsageSnapshotFrame> {
  const target = typeof input.deviceId === "string" ? input.deviceId.trim() : ""
  if (!target) return Promise.resolve(usageUnavailableFrame(target, "no_data"))
  const ws = input.ws
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    return Promise.resolve(usageUnavailableFrame(target, "device_offline"))
  }
  const requestId = "u" + (++input.seqRef.current) + "_" + Math.random().toString(36).slice(2, 8)
  return new Promise<UsageSnapshotFrame>((resolve) => {
    const timer = window.setTimeout(() => {
      input.queriesRef.current.delete(requestId)
      resolve(usageUnavailableFrame(target, "timeout"))
    }, input.timeoutMs ?? USAGE_QUERY_TIMEOUT_MS)
    input.queriesRef.current.set(requestId, {
      resolve: (msg) => resolve(msg as unknown as UsageSnapshotFrame),
      reject: () => resolve(usageUnavailableFrame(target, "unsupported")),
      timer,
    })
    try {
      ws.send(
        JSON.stringify({
          type: input.type ?? "usage_get",
          deviceId: target,
          requestId,
          ...(input.force === true ? { force: true } : null),
        }),
      )
    } catch {
      window.clearTimeout(timer)
      input.queriesRef.current.delete(requestId)
      resolve(usageUnavailableFrame(target, "device_offline"))
    }
  })
}
