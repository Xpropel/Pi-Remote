/**
 * Socket frame helper functions and history-window runners extracted from
 * `useRelay.ts` to keep the main hook focused on state wiring.
 */
import type { MutableRefObject } from "react"
import { RelayError, errorCode } from "./devices.ts"
import {
  HISTORY_DISCOVERY_START,
  chainInWindow,
  entryIdOf,
  findAnchor,
  headFingerprints,
  parseEntriesResult,
  windowStartOf,
  type ChainEntry,
  type EntriesResult,
} from "./history.ts"
import { authResponseFrame, contentKeyGrantFrame } from "./protocol.ts"
import { parseContentKeyGrantMsg, parseContentKeyRequestMsg } from "./relayFrameParsers.ts"
import type { Notice, ViewerListWaiter } from "./relayTypes.ts"
import type { Transcript } from "./transcript.ts"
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

/** Handle `content_key_grant` addressed to this viewer. */
export function handleContentKeyGrantFrame(args: {
  ws: WebSocket
  wsRef: MutableRefObject<WebSocket | null>
  authed: boolean
  core: ViewerIdentityCore | null
  msg: Record<string, unknown>
  syncIdentityState: () => void
  drainAllDeferred: () => void
  setNotice: (next: Notice) => void
  sendAckReport: (fp: string) => void
}): void {
  const { ws, wsRef, authed, core, msg, syncIdentityState, drainAllDeferred, setNotice, sendAckReport } = args
  if (!core || !authed) return
  const grant = parseContentKeyGrantMsg(msg)
  void core.acceptAckGrant(grant).then((accepted) => {
    syncIdentityState()
    if (!accepted) return
    drainAllDeferred()
    setNotice({ text: t("Account content key received (ACK): this device now holds the content key."), tone: "warn" })
    const fp = core.ackFpFor(core.accountId())
    if (fp && wsRef.current === ws) sendAckReport(fp)
  })
}

/** Handle `content_key_request` from another keyed endpoint. */
export function handleContentKeyRequestFrame(args: {
  ws: WebSocket
  wsRef: MutableRefObject<WebSocket | null>
  authed: boolean
  core: ViewerIdentityCore | null
  msg: Record<string, unknown>
}): void {
  const { ws, wsRef, authed, core, msg } = args
  if (!core || !authed) return
  const { fromFp, fromBoxPub, account } = parseContentKeyRequestMsg(msg, core.accountId())
  if (!fromFp || !fromBoxPub || fromFp === core.snapshot().keyFp) return
  void core.wrapAckGrant(account, fromFp, fromBoxPub).then((blob) => {
    if (blob && wsRef.current === ws) {
      try {
        ws.send(JSON.stringify(contentKeyGrantFrame({ to: fromFp, blob })))
      } catch {
        /* the close path handles a dead socket */
      }
    }
  })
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

/** Fetch one `get_entries` window, halving `limit` up to 3 times on `payload_too_large`. */
export async function fetchHistoryWindow(
  runCommand: (command: string, args?: Record<string, unknown>) => Promise<unknown>,
  limit: number,
): Promise<EntriesResult> {
  let lim = Math.max(1, Math.floor(limit))
  for (let tries = 0; ; tries += 1) {
    try {
      const data = await runCommand("get_entries", { limit: lim })
      const parsed = parseEntriesResult(data)
      if (!parsed) throw new RelayError("bad_args", t("get_entries response has an unexpected shape; unable to fetch missing entries"))
      return parsed
    } catch (error) {
      if (errorCode(error) === "payload_too_large" && lim > 64 && tries < 3) {
        lim = Math.floor(lim / 2)
        continue
      }
      throw error
    }
  }
}

/** Locate the initial history cursor by fingerprinting the current transcript head against expanding windows. */
export async function discoverHistoryAnchor(args: {
  items: Transcript["items"]
  alive: () => boolean
  fetchWindow: (limit: number) => Promise<EntriesResult>
  remember: (page: EntriesResult) => void
}): Promise<{ cursor: { entryId: string; index: number }; chain: ChainEntry[] } | null> {
  const head = headFingerprints(args.items)
  if (!head.length) throw new RelayError("bad_args", t("No historical entries available to align with the current transcript"))
  let limit = HISTORY_DISCOVERY_START
  for (let round = 0; round < 6; round += 1) {
    const page = await args.fetchWindow(limit)
    if (!args.alive()) return null
    args.remember(page)
    const tail = page.entries[page.entries.length - 1]
    const seg = chainInWindow(page, page.leafId || entryIdOf(tail))
    const hit = findAnchor(seg, head)
    if (hit) return { cursor: { entryId: hit.id, index: hit.index }, chain: seg }
    if (windowStartOf(page) <= 0) {
      throw new RelayError("bad_args", t("Transcript entries don't align with local session entries (possibly due to a recent branch switch). Reopen the session and try again"))
    }
    limit *= 2
  }
  throw new RelayError("bad_args", t("History is too long to locate the loaded beginning for now. Reopen the session and try again."))
}
