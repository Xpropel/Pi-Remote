import { useEffect, useRef, useState } from "react"
import { sidebarSessionsOf } from "@/pi/model/sidebarSource"
import { attentionRoomTitle } from "@/relay/attention"
import { contextReadout } from "@/relay/contextUsage"
import { isNativeApp } from "@/relay/relayEndpoint"
import { isLiveThinking, type Transcript } from "@/relay/transcript"
import type { Relay } from "@/relay/useRelay"
import {
  LIVE_UPDATE_PREF_EVENT,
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

function inspectLiveTranscript(transcript: Transcript | undefined): {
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
        if (!liveThinkingText) liveThinkingText = b.text
        if (isLiveThinking(blocks, j, item.live)) liveThinkingActive = true
        break
      }
      if (b.kind === "text" && b.text.trim() && !liveOutputText) {
        liveOutputText = b.text
      }
    }
    return { liveThinkingActive, liveThinkingText, liveOutputText }
  }
  return { liveThinkingActive: false, liveThinkingText: "", liveOutputText: "" }
}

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
export function useAndroidLiveUpdate(relay: Relay, enabled = true): void {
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
    const sync = () => setPrefEnabled(readAndroidLiveUpdateEnabled())
    window.addEventListener(LIVE_UPDATE_PREF_EVENT, sync)
    window.addEventListener("storage", sync)
    return () => {
      window.removeEventListener(LIVE_UPDATE_PREF_EVENT, sync)
      window.removeEventListener("storage", sync)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (throttleTimerRef.current !== null) {
        window.clearTimeout(throttleTimerRef.current)
        throttleTimerRef.current = null
      }
    }
  }, [])

  const active = isNativeApp() && enabled && prefEnabled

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

    if (!active) {
      clearThrottle()
      if (lastSignatureRef.current && lastSignatureRef.current !== "idle") {
        lastSignatureRef.current = "idle"
        lastCoreKeyRef.current = "idle"
        void androidLiveUpdateClear()
      }
      return
    }
    if (!relay.authed) {
      clearThrottle()
      seededRef.current = false
      activeStartRef.current = null
      if (lastSignatureRef.current && lastSignatureRef.current !== "idle") {
        lastSignatureRef.current = "idle"
        lastCoreKeyRef.current = "idle"
        void androidLiveUpdateClear()
      }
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
    const runningToolCommand = runningTerminal?.command || latestActiveTool?.command || ""

    const { liveThinkingActive, liveThinkingText, liveOutputText } = inspectLiveTranscript(relay.transcript)

    // Build roomId -> conversation title lookup matching the exact top-bar session name
    const sessionTitlesByRoom: Record<string, string> = {}
    const listedSessions = sidebarSessionsOf(relay.devices, relay.rooms, relay.sessionsByDevice)
    for (const s of listedSessions) {
      if (s.id && s.title) sessionTitlesByRoom[s.id] = s.title
    }
    for (const r of relay.rooms) {
      if (r.id && !sessionTitlesByRoom[r.id]) {
        const t = attentionRoomTitle(r)
        if (t) sessionTitlesByRoom[r.id] = t
      }
    }
    const currentRoomObj = relay.roomId ? relay.rooms.find((r) => r.id === relay.roomId) ?? null : null
    const sessionTitle =
      (relay.roomId && sessionTitlesByRoom[relay.roomId]) ||
      (currentRoomObj ? attentionRoomTitle(currentRoomObj) : "") ||
      ""

    const modelProvider = relay.modelMeta?.provider || ""
    const modelId = relay.modelMeta?.modelId || relay.model || ""
    const ctxReadout = contextReadout(relay.usage)
    const contextPercent = ctxReadout.state === "ok" ? ctxReadout.percent : null

    const { payload, turnKey } = deriveLiveUpdatePayload({
      authed: relay.authed,
      roomId: relay.roomId,
      busy: relay.busy,
      activity: relay.activity,
      sessionTitle,
      sessionTitlesByRoom,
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

    if (turnKey) {
      lastTurnKeyRef.current = turnKey
    }

    // Track continuous start timestamp across Working/Thinking/Running transitions
    if (isActiveWorkPhase(payload.phase)) {
      const rid = payload.roomId || relay.roomId || "active"
      if (!activeStartRef.current || activeStartRef.current.roomId !== rid) {
        activeStartRef.current = { roomId: rid, at: Date.now() }
      }
      payload.startedAt = activeStartRef.current.at
    } else if (payload.phase === "done" || payload.phase === "error") {
      const started = activeStartRef.current
      if (started) {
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
    if (fullSig === prevSig) return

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
      lastSignatureRef.current = fullSig
      lastCoreKeyRef.current = coreKey
      lastPushAtRef.current = Date.now()
      void (async () => {
        if (!permAskedRef.current) {
          permAskedRef.current = true
          await androidLiveUpdateRequestPermission()
        }
        await androidLiveUpdatePush(payload)
      })()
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
    relay.authed,
    relay.roomId,
    relay.busy,
    relay.activity,
    relay.model,
    relay.modelMeta,
    relay.usage,
    relay.devices,
    relay.sessionsByDevice,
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
}
