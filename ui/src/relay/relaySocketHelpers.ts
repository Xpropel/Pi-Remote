/**
 * Socket frame helpers extracted from
 * `useRelay.ts` to keep the main hook focused on state wiring.
 */
import type { MutableRefObject } from "react"
import { RelayError } from "./devices.ts"
import { authResponseFrame, contentKeyGrantFrame } from "./protocol.ts"
import { parseContentKeyGrantMsg, parseContentKeyRequestMsg } from "./relayFrameParsers.ts"
import type { Notice, ViewerListWaiter } from "./relayTypes.ts"
import type { ViewerIdentityCore } from "./viewerIdentity.ts"
import { t } from "../i18n/index.ts"

/** Handle `auth_challenge` during viewer key authentication. */
export function handleAuthChallengeFrame(args: {
  ws: WebSocket
  wsRef: MutableRefObject<WebSocket | null>
  authMode: "key" | "token"
  authed: boolean
  core: ViewerIdentityCore | null
  msg: Record<string, unknown>
  keyAuthBlockedFpRef: MutableRefObject<string | null>
  syncIdentityState: () => void
  setAuthError: (msg: string) => void
}): void {
  const { ws, wsRef, authMode, authed, core, msg, keyAuthBlockedFpRef, syncIdentityState, setAuthError } = args
  if (authMode !== "key" || authed) return
  const nonce = typeof msg.nonce === "string" ? msg.nonce : ""
  void (async () => {
    const sig = core ? await core.answerChallenge(nonce) : null
    if (wsRef.current !== ws) return
    if (sig) {
      try {
        ws.send(JSON.stringify(authResponseFrame(sig)))
      } catch {
        /* the close path handles a dead socket */
      }
      return
    }
    if (core) {
      core.noteAuthFailure("auth_failed")
      keyAuthBlockedFpRef.current = core.snapshot().keyFp
      syncIdentityState()
    }
    setAuthError(t("Viewer key signature failed. This key login attempt has been stopped (will not fall back to token)."))
    try {
      ws.close()
    } catch {
      /* already closed */
    }
  })()
}

type KeyExchange = {
  ws: WebSocket
  active: () => boolean
  accountId: string
  core: ViewerIdentityCore | null
  msg: Record<string, unknown>
}

/** An async unseal must not survive a sign-out, authority change or a
 * replacement connection. A conflicting delivery never overwrites a slot. */
export async function handleContentKeyGrantFrame(args: KeyExchange & {
  syncIdentityState: () => void
  drainAllDeferred: () => void
  setNotice: (next: Notice) => void
  sendAckReport: (fp: string) => void
}): Promise<void> {
  const { active, accountId, core, msg, syncIdentityState, drainAllDeferred, setNotice, sendAckReport } = args
  if (!active() || !core || core.accountId() !== accountId) return
  const grant = parseContentKeyGrantMsg(msg)
  if (!grant || grant.accountId !== accountId || grant.to !== core.snapshot().keyFp) return
  const before = core.ackFpFor(accountId)
  const accepted = await core.acceptAckGrant(grant, active)
  if (!active() || core.accountId() !== accountId) return
  syncIdentityState()
  if (!accepted) {
    const text = core.snapshot().keyMismatch
      ? t("Content keys differ. Your saved keys are unchanged. Check the fingerprints in Settings.")
      : t("Could not verify the content key. Reconnect or restore a backup in Settings.")
    setNotice({ text, tone: "warn" })
    return
  }
  const fp = core.ackFpFor(accountId)
  if (!fp || fp === before) return
  sendAckReport(fp)
  drainAllDeferred()
  setNotice({ text: t("Account content key received (ACK): this device now holds the content key."), tone: "warn" })
}

/** Normal requests are answered only by a key-authenticated holder in
 * the same account. No credential or sender data is copied into the reply. */
export async function handleContentKeyRequestFrame({ ws, active, accountId, core, msg }: KeyExchange): Promise<void> {
  const target = parseContentKeyRequestMsg(msg)
  if (!active() || !core || !target || !accountId || accountId !== core.accountId() || target.account !== accountId ||
      target.fromFp === core.snapshot().keyFp || core.snapshot().keyMismatch || !core.hasAckFor(accountId)) return
  try {
    const blob = await core.wrapAckGrant(accountId, target.fromFp, target.fromBoxPub)
    if (blob && active() && !core.snapshot().keyMismatch) ws.send(JSON.stringify(contentKeyGrantFrame({ to: target.fromFp, blob })))
  } catch {
    // Dropped sockets or invalid recipient keys never trigger a plaintext retry.
  }
}

/** Enabling viewer identity reconnects with key authentication. A roster
 * read may wait through that handshake. Register it before the first poll
 * so logout can remove both pre-auth timers and already-sent requests. */
export function requestViewerRoster(
  waiters: Map<string, ViewerListWaiter>,
  id: string,
  trySend: () => boolean,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000
    const waiter: ViewerListWaiter = { resolve, reject, timer: 0, sent: false }
    waiters.set(id, waiter)
    const fail = (error: unknown) => {
      if (!waiters.delete(id)) return
      window.clearTimeout(waiter.timer)
      reject(error)
    }
    const attempt = () => {
      if (waiters.get(id) !== waiter) return
      const left = deadline - Date.now()
      if (left <= 0) {
        fail(new RelayError("offline", typeof navigator !== "undefined" && navigator.onLine === false
          ? t("Browser is offline. Unable to read the viewer roster")
          : t("Not connected to the relay service. Unable to read the viewer roster")))
        return
      }
      try {
        waiter.sent = trySend()
      } catch (error) {
        fail(error instanceof RelayError ? error : new RelayError("offline", t("Connection lost; unable to read viewer roster")))
        return
      }
      if (waiters.get(id) !== waiter) return
      waiter.timer = waiter.sent
        ? window.setTimeout(() => fail(new RelayError("timeout", t("Timed out reading viewer roster. Please try again"))), left)
        : window.setTimeout(attempt, Math.min(250, left))
    }
    attempt()
  })
}

export function closeViewerRequests(waiters: Map<string, ViewerListWaiter>, sentOnly = false) {
  for (const [id, waiter] of waiters) {
    if (sentOnly && !waiter.sent) continue
    waiters.delete(id)
    window.clearTimeout(waiter.timer)
    waiter.reject(new RelayError("closed", t("Connection closed")))
  }
}

/** Resolve a pending `list_viewers` waiter upon receiving a `viewer_list` frame. */
export function handleViewerListFrame(
  msg: Record<string, unknown>,
  waiters: Map<string, ViewerListWaiter>,
): void {
  const waiter = typeof msg.id === "string" ? waiters.get(msg.id) : undefined
  if (!waiter) return
  waiters.delete(msg.id as string)
  window.clearTimeout(waiter.timer)
  if (Array.isArray(msg.viewers)) waiter.resolve(msg.viewers)
  else waiter.reject(new RelayError("invalid_response", t("Incomplete server response. Please try again.")))
}
