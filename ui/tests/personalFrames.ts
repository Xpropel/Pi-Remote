/** Synthetic personal viewer frames. Keep the same boundaries as the
 * real transport so that missing metadata fails in browser tests too. */
import type { QueryFrame, ResultFrame } from "../src/relay/data/contract.generated"

export const historyGrant = { sessionAccess: "all", accessRevision: "a".repeat(32) } as const

export const viewerHello = {
  type: "auth_result", ok: true, proto: 5, auth: "token", requireAdminForCommands: false, accountId: "admin", boot: "browser-test",
  caps: ["err.v5", "sync.v3", "device.token", "msg.cid"], rosterRev: 1, inbox: [], cleanupPending: false,
}

export function emptyData(frame: QueryFrame): ResultFrame {
  const { id, op } = frame
  if (frame.op === "profile.read") return {
    type: "result", id, op: frame.op, ok: true,
    data: {
      deviceId: frame.params.deviceId, revision: "0".repeat(32),
      settings: { piRemote: { launcher: "hidden", idleTimeoutMinutes: 0 } },
      ...(frame.params.workspace !== undefined
        ? { workspace: frame.params.workspace, projectOverride: {} }
        : { workspace: null, projectOverride: null }),
    },
  }
  if (frame.op === "sessions.check") return {
    type: "result", id, op: frame.op, ok: true, data: {
      deviceId: frame.params.deviceId, accessRevision: frame.params.accessRevision, removed: [], restored: [], pending: [],
    },
  }
  if (frame.op === "sessions.list") return {
    type: "result", id, op: frame.op, ok: true,
    data: {
      deviceId: frame.params.deviceId, kind: "page", revision: "0".repeat(16),
      total: 0, sessions: [], truncated: false, nextCursor: null,
    },
  }
  return { type: "result", id, op, ok: false, error: { code: "unsupported", message: "Unavailable", retryable: false } }
}
