import { t } from "../i18n/index.ts"

// The banner, composer and sidebar consume the same transition. A retry
// deadline exists only while waiting. OPEN still means authenticating.
type History = { everConnected: boolean; attempt: number }
export type ConnectionState =
  | { phase: "idle"; everConnected: boolean }
  | { phase: "connected" }
  | (History & { phase: "dialing" | "authenticating" | "offline" })
  | (History & { phase: "waiting"; at: number })

export type ConnectionEvent =
  | "reset" | "blocked" | "dial" | "authenticate" | "connected" | "offline"
  | { type: "retry"; at: number; attempt: number }

export const initialConnection: ConnectionState = { phase: "idle", everConnected: false }

export function transitionConnection(current: ConnectionState, event: ConnectionEvent): ConnectionState {
  const everConnected = current.phase === "connected" || current.everConnected
  const attempt = "attempt" in current ? current.attempt : 0
  switch (event) {
    case "reset": return initialConnection
    case "blocked": return { phase: "idle", everConnected }
    case "dial": return { phase: "dialing", everConnected, attempt }
    case "authenticate": return current.phase === "dialing" ? { ...current, phase: "authenticating" } : current
    case "connected": return current.phase === "authenticating" ? { phase: "connected" } : current
    case "offline": return current.phase === "idle" || current.phase === "offline" ? current :
      { phase: "offline", everConnected, attempt }
    default: return { phase: "waiting", at: event.at, attempt: event.attempt, everConnected }
  }
}

function status(phase: ConnectionState["phase"]) {
  switch (phase) {
    case "dialing": return t("Connecting")
    case "authenticating": return t("Authenticating")
    case "connected": return t("Connected")
    case "waiting":
    case "offline": return t("Disconnected")
    case "idle": return t("Not connected")
  }
}

export function connectionView(state: ConnectionState) {
  return {
    authed: state.phase === "connected",
    status: status(state.phase),
    everConnected: state.phase === "connected" || state.everConnected,
    trying: state.phase === "dialing" || state.phase === "authenticating",
    retryCount: "attempt" in state ? state.attempt : 0,
    retryAt: state.phase === "waiting" ? state.at : null,
  }
}
