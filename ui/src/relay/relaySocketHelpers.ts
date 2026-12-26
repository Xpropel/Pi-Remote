/**
 * Socket frame helpers extracted from
 * `useRelay.ts` to keep the main hook focused on state wiring.
 */
import type { MutableRefObject } from "react"
import { authResponseFrame, contentKeyGrantFrame } from "./protocol.ts"
import { parseContentKeyGrantMsg, parseContentKeyRequestMsg } from "./relayFrameParsers.ts"
import type { Notice } from "./relayTypes.ts"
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
