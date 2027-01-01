import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { liveDetailTarget, liveStatusOnly } from "../model/livePrivacy.ts"
import { attentionRoomTitle } from "@/relay/attention"
import { contextReadout } from "@/relay/contextUsage"
import { isNativeApp } from "@/relay/relayEndpoint"
import { isLiveThinking, type Transcript } from "@/relay/transcript"
import type { Relay } from "@/relay/useRelay"
import {
  watchLiveUpdates,
  androidLiveUpdateClear,
  androidLiveUpdatePush,
  androidLiveUpdateRequestPermission,
  deriveLiveUpdatePayload,
  readAndroidLiveUpdateEnabled,
} from "@/platform/liveActivity"

/** Minimum interval between body-only text snippet updates within the same phase (prevents ColorOS flashing). */
const DETAIL_THROTTLE_MS = 2500

function isActiveWorkPhase(phase: string): boolean {
  return phase === "working" || phase === "thinking" || phase === "running"
}

function inspectLiveTranscript(transcript: Transcript | undefined, details: boolean): {
  liveThinkingActive: boolean
  liveThinkingText: string
  liveOutputText: string
} {
  const items = transcript?.items
  if (!items || !items.length) {
    return { liveThinkingActive: false, liveThinkingText: "", liveOutputText: "" }
  }
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]
    if (item.kind !== "assistant") continue
    if (!item.live) break
    const blocks = item.blocks
    let liveThinkingActive = false
    let liveThinkingText = ""
    let liveOutputText = ""
    for (let j = blocks.length - 1; j >= 0; j -= 1) {
      const b = blocks[j]
      if (b.kind === "thinking" && b.text.trim()) {
        if (details) liveThinkingText = b.text
        if (isLiveThinking(blocks, j, item.live)) liveThinkingActive = true
        break
      }
      if (details && b.kind === "text" && !liveOutputText && b.text.trim()) {
        liveOutputText = b.text
      }
    }
    return { liveThinkingActive, liveThinkingText, liveOutputText }
  }
  return { liveThinkingActive: false, liveThinkingText: "", liveOutputText: "" }
}

interface LiveDetailControl {
  available: boolean
  enabled: boolean
  change: (enabled: boolean) => void
}

export const LiveDetailContext = createContext<LiveDetailControl>({
  available: false, enabled: false, change: () => {},
})

type DetailPermission = { target: string; authority: Relay["viewerGrant"]; current: () => boolean }

/**
 * Syncs the most recent active conversation state to Android 16+ Live Updates
 * (OPPO/OnePlus ColorOS 16/17 Fluid Cloud) and iOS Live Activities.
 *
 * State mapping:
 *   - Working  (model busy, not in thinking block, not running script)
 *   - Thinking (model actively reasoning inside thinking block)
 *   - Running  (waiting for script / tool execution)
 *   - Asking   (model asking the user a question and awaiting reply)
 *   - Confirm  (waiting for tool approval / permission confirmation)
 *   - Worked   (model finished replying cleanly)
 *   - Failed   (turn ended with error)
 */
export function useAndroidLiveUpdate(relay: Relay, enabled: boolean, privacy: boolean): LiveDetailControl {
  const [prefEnabled, setPrefEnabled] = useState(() => (isNativeApp() ? readAndroidLiveUpdateEnabled() : false))
  const seededRef = useRef(false)
  const lastTurnKeyRef = useRef<string>("")
  const lastSignatureRef = useRef<string>("")
  const lastCoreKeyRef = useRef<string>("")
  const lastPushAtRef = useRef<number>(0)
  const throttleTimerRef = useRef<number | null>(null)
  const activeStartRef = useRef<{ roomId: string; at: number } | null>(null)
  const permAskedRef = useRef(false)

  useEffect(() => {
    if (!isNativeApp()) return
    return watchLiveUpdates(setPrefEnabled)
  }, [])

  const active = isNativeApp() && enabled && prefEnabled
  const authed = relay.authed
  const target = active && !privacy ? liveDetailTarget(relay) : null
  const [permission, setPermission] = useState<DetailPermission | null>(null)
  const allowed = permission && permission.target === target && permission.authority === relay.viewerGrant ? permission : null

  // Drop a revoked permission during this render. Coming back to the
  // same room or account later must still require a fresh opt-in.
  if (permission && !allowed) setPermission(null)

  // The selected device already owns a projection of its session list.
  // Avoid rebuilding an all-device title map for every streaming delta.
  const { rooms, roomId, listedSessions, selectedDeviceId } = relay
  const sessionTitle = useMemo(() => {
    if (!allowed) return ""
    const room = rooms.find(r => r.id === roomId && r.deviceId === selectedDeviceId && !r.previewOnly)
    return listedSessions.find(row => row.id === roomId)?.title || attentionRoomTitle(room ?? null)
  }, [allowed, rooms, roomId, selectedDeviceId, listedSessions])

  useLayoutEffect(() => {
    // Treat a WebView restart as a fresh tab. Clear any prior OS card
    // even if there is no longer an authenticated connection.
    if (isNativeApp()) void androidLiveUpdateClear()
  }, [])

  useLayoutEffect(() => {
    if (!active || !authed) return
    return () => {
      // Includes a terminal card still waiting for native auto-dismiss,
      // and an earlier detail refresh that has not yet left this tab.
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current)
        throttleTimerRef.current = null
      }
      lastSignatureRef.current = ""
      lastCoreKeyRef.current = ""
      void androidLiveUpdateClear()
    }
  }, [active, authed, allowed])

  useEffect(() => {
    if (!active || permAskedRef.current) return
    permAskedRef.current = true
    void androidLiveUpdateRequestPermission()
  }, [active])

  useEffect(() => {
    const clearThrottle = () => {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current)
        throttleTimerRef.current = null
      }
    }

    if (!active || !authed) {
      seededRef.current = false
      activeStartRef.current = null
      return
    }

    // On initial connect, seed any historical turnEnd so old completions never flash "Worked"
    if (!seededRef.current) {
      seededRef.current = true
      const all = [
        ...(relay.turnEnd ? [relay.turnEnd] : []),
        ...(relay.roomTurnEnds ?? []),
      ].filter((t) => t && t.roomId)
      if (all.length > 0) {
        all.sort((a, b) => b.at - a.at || b.seq - a.seq)
        lastTurnKeyRef.current = `${all[0].roomId}:${all[0].at}:${all[0].seq}`
      }
    }

    // Resolve authoritative running tool/script in the currently subscribed room
    const runningTerminal = (relay.terminalItems ?? []).find((t) => t.state === "running") ?? null
    const activeTools = relay.activeToolCalls ?? []
    const latestActiveTool = activeTools.length ? activeTools[activeTools.length - 1] : null
    const runningToolName = runningTerminal?.toolName || latestActiveTool?.name || ""
    const details = !!allowed?.current()
    const runningToolCommand = details ? runningTerminal?.command || latestActiveTool?.command || "" : ""
    const { liveThinkingActive, liveThinkingText, liveOutputText } = inspectLiveTranscript(relay.transcript, details)
    const modelProvider = details ? relay.modelMeta?.provider || "" : ""
    const modelId = details ? relay.modelMeta?.modelId || relay.model || "" : ""
    const ctxReadout = details ? contextReadout(relay.usage) : null
    const contextPercent = ctxReadout?.state === "ok" ? ctxReadout.percent : null

    const { payload: card, turnKey } = deriveLiveUpdatePayload({
      authed,
      roomId: relay.roomId,
      busy: relay.busy,
      activity: relay.activity,
      modelProvider,
      modelId,
      contextPercent,
      runningToolName,
      runningToolCommand,
      liveThinkingActive,
      liveThinkingText,
      liveOutputText,
      taskProgress: relay.taskProgress,
      taskList: relay.taskList,
      dialogsCount: relay.dialogs.length,
      hasUiPrompt: relay.uiPrompt != null,
      dialogs: relay.dialogs,
      uiPrompt: relay.uiPrompt,
      rooms: relay.rooms,
      turnEnd: relay.turnEnd,
      roomTurnEnds: relay.roomTurnEnds,
      lastAnnouncedTurnKey: lastTurnKeyRef.current,
    })

    if (turnKey) lastTurnKeyRef.current = turnKey

    // Background work never inherits permission from the foreground
    // conversation, even when it takes priority to request user input.
    const expose = details && card.roomId === relay.roomId ? allowed : null
    if (expose) card.sessionTitle = sessionTitle || undefined
    const payload = expose ? card : liveStatusOnly(card)

    // Track continuous start timestamp across Working/Thinking/Running transitions
    if (isActiveWorkPhase(payload.phase)) {
      const rid = card.roomId || relay.roomId || "active"
      if (!activeStartRef.current || activeStartRef.current.roomId !== rid) {
        activeStartRef.current = { roomId: rid, at: Date.now() }
      }
      payload.startedAt = activeStartRef.current.at
    } else if (payload.phase === "done" || payload.phase === "error") {
      const started = activeStartRef.current
      if (started && started.roomId === card.roomId) {
        payload.startedAt = started.at
      }
      activeStartRef.current = null
    } else if (payload.phase === "idle") {
      activeStartRef.current = null
    }

    const prevSig = lastSignatureRef.current
    const hadOngoingLive =
      prevSig !== "" && prevSig !== "idle" && !prevSig.startsWith("done|") && !prevSig.startsWith("error|")

    const taskKey = payload.taskLines ? payload.taskLines.join("||") : ""
    const coreKey =
      payload.phase === "idle"
        ? "idle"
        : `${payload.phase}|${payload.chip ?? ""}|${payload.sessionTitle ?? ""}|${payload.modelProvider ?? ""}|${payload.modelId ?? ""}|${payload.contextPercent ?? ""}|${payload.activeTask ?? ""}|${taskKey}|${payload.progress ?? ""}|${payload.roomId ?? ""}|${turnKey ?? ""}`

    const fullSig = `${coreKey}|${payload.liveActivityText ?? ""}|${payload.detail ?? ""}`
    if (fullSig === prevSig) return clearThrottle()

    // Do not clear a briefly-displayed "Worked"/"Failed" card immediately when relay settles to idle;
    // LiveUpdateService auto-dismisses it smoothly after ~8.5s.
    if (payload.phase === "idle") {
      clearThrottle()
      lastSignatureRef.current = "idle"
      lastCoreKeyRef.current = "idle"
      if (hadOngoingLive) void androidLiveUpdateClear()
      return
    }

    const deliver = () => {
      clearThrottle()
      if (expose && !expose.current()) return
      lastSignatureRef.current = fullSig
      lastCoreKeyRef.current = coreKey
      lastPushAtRef.current = Date.now()
      void androidLiveUpdatePush(payload, expose?.current)
    }

    // Push phase transitions, tool switches, and task-node updates immediately;
    // throttle live streaming thinking/text detail refreshes within the same phase to prevent flashing.
    const coreChanged = coreKey !== lastCoreKeyRef.current
    const elapsedSinceLast = Date.now() - lastPushAtRef.current
    if (coreChanged || elapsedSinceLast >= DETAIL_THROTTLE_MS) {
      deliver()
    } else {
      clearThrottle()
      throttleTimerRef.current = window.setTimeout(deliver, DETAIL_THROTTLE_MS - elapsedSinceLast)
    }
  }, [
    active,
    authed,
    allowed,
    sessionTitle,
    relay.roomId,
    relay.busy,
    relay.activity,
    relay.model,
    relay.modelMeta,
    relay.usage,
    relay.terminalItems,
    relay.activeToolCalls,
    relay.taskProgress,
    relay.taskList,
    relay.transcript,
    relay.dialogs,
    relay.dialogs.length,
    relay.uiPrompt,
    relay.rooms,
    relay.turnEnd,
    relay.roomTurnEnds,
  ])

  // Updating a live notification must not invalidate every unrelated
  // context consumer in a long conversation. Only replace the settings
  // control when its target or permission actually changes.
  const issue = useRef(relay.captureTransfer)
  useLayoutEffect(() => { issue.current = relay.captureTransfer })
  const authority = relay.viewerGrant
  return useMemo<LiveDetailControl>(() => ({
    available: !!target,
    enabled: !!allowed,
    change(show) {
      if (!show || !target) return setPermission(null)
      const current = issue.current()
      if (current()) setPermission({ target, authority, current })
    },
  }), [target, authority, allowed])
}
