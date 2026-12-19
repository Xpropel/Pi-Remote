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

/** Resolve a pending `list_viewers` waiter upon receiving a `viewer_list` frame. */
export function handleViewerListFrame(
  msg: Record<string, unknown>,
  waiters: Map<string, ViewerListWaiter>,
): void {
  const waiter = typeof msg.id === "string" ? waiters.get(msg.id) : undefined
  if (!waiter) return
  waiters.delete(msg.id as string)
  window.clearTimeout(waiter.timer)
  waiter.resolve(Array.isArray(msg.viewers) ? msg.viewers : [])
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
