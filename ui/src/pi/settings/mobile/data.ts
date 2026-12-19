/**
 * Mobile settings · host read-only command hook (shared across pages).
 *
 * Prefers the active online room, falling back to the attach channel on the selected/online device when no room is open.
 * Stays idle without dispatching commands while unauthenticated or offline.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import {
  settingsCommandsReady,
  settingsFallbackDeviceIdOf,
  settingsRunCommand,
  type SettingsRelayLike,
} from "../pages/settingsWrite.ts"
import { t } from "../../../i18n/index.ts"

export type HostCommandPhase = "idle" | "loading" | "ready" | "error"

export interface HostCommandState<T = unknown> {
  phase: HostCommandPhase
  data: T | undefined
  error: string
  reload: () => void
}

/** Whether settings / host read-only commands can run (active room + attach device fallback). */
export function hostCommandsReady(relay: SettingsRelayLike, command?: string): boolean {
  return settingsCommandsReady(relay, command)
}

function commandErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : ""
  return message || t("Read failed")
}

/**
 * Run a single read-only command. Stays idle when `enabled=false`;
 * discards late responses after unmount; re-runs when `key` (session/device) changes.
 */
export function useHostCommand(
  relay: SettingsRelayLike | null | undefined,
  command: string | null,
  enabled = true,
  key = "",
): HostCommandState {
  const relayRef = useRef(relay)
  relayRef.current = relay
  const canRun = Boolean(command && enabled && relay && settingsCommandsReady(relay, command))
  const deviceKey = relay ? (settingsFallbackDeviceIdOf(relay) ?? relay.selectedDeviceId ?? "") : ""
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState<{ phase: HostCommandPhase; data: unknown; error: string; sig: string }>({
    phase: canRun ? "loading" : "idle",
    data: undefined,
    error: "",
    sig: "",
  })
  const sig = `${command ?? ""}|${canRun ? "on" : "off"}|${deviceKey}|${key}|${nonce}`

  useEffect(() => {
    if (!command || !canRun) return
    const targetRelay = relayRef.current
    if (!targetRelay) return
    let alive = true
    Promise.resolve()
      .then(() => settingsRunCommand(targetRelay, command))
      .then(
        (data: unknown) => {
          if (alive) setState({ phase: "ready", data, error: "", sig })
        },
        (error: unknown) => {
          if (alive) setState({ phase: "error", data: undefined, error: commandErrorText(error), sig })
        },
      )
    return () => {
      alive = false
    }
  }, [command, canRun, sig])

  const reload = useCallback(() => setNonce((value) => value + 1), [])
  if (!command || !canRun) return { phase: "idle", data: undefined, error: "", reload }
  const fresh = state.sig === sig
  return { phase: fresh ? state.phase : "loading", data: fresh ? state.data : undefined, error: fresh ? state.error : "", reload }
}
