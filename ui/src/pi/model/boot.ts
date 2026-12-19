/**
 * Startup branches and empty states (plan section 7.1 boot-loading / no-devices, P5.3; design sections 3.3, 5). Pure functions, directly loadable by node --test.
 * Mirrors legacy shell/Shell.tsx firstDataReady + shell/skeletonModel.ts:
 *   - Never connected yet (!authed && !everConnected) = initial connect: list skeleton + main spinner, never empty-session card (fixes U-12);
 *   - Session list loading with zero rows = list skeleton;
 *   - Roster active (rosterActive) with zero devices = no-devices empty state (shows "Pair new device" only if relay declares device.token).
 * Post-open snapshotPending belongs to the transcript itself (lane b), not here.
 */
import { rosterActive } from "../../relay/devices.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiBootInput = {
  token: string
  authed: boolean
  everConnected: boolean
  deviceMode: boolean
  devices: readonly { id: string; online: boolean }[]
  rooms: readonly { id: string }[]
  sessionsLoading: boolean
  /** Total session rows held by the sidebar across all devices */
  sessionCount: number
  /** Relay declares device.token (supports pairing) */
  canManageDevices: boolean
  roomId: string
}

/** Relay slice -> PiBootInput (field names match useRelay return; sessionCount = sidebar row count) */
export function bootInputOf(r: Omit<PiBootInput, "sessionCount">, sessionCount: number): PiBootInput {
  return {
    token: r.token,
    authed: r.authed,
    everConnected: r.everConnected,
    deviceMode: r.deviceMode,
    devices: r.devices,
    rooms: r.rooms,
    sessionsLoading: r.sessionsLoading,
    sessionCount,
    canManageDevices: r.canManageDevices,
    roomId: r.roomId,
  }
}

export type PiBootView =
  /** Never connected yet: list skeleton + main "Connecting to <host>..." */
  | { kind: "connecting" }
  /** Roster active with zero devices */
  | { kind: "no-devices"; pairing: boolean }
  /** Devices exist but all are offline and no session is open: main shows "All N devices are offline" */
  | { kind: "all-offline"; count: number }
  | { kind: "ready" }

export function bootViewOf(input: PiBootInput): PiBootView {
  if (input.token && !input.authed && !input.everConnected) return { kind: "connecting" }
  if (rosterActive({ deviceMode: input.deviceMode, devices: [...input.devices], rooms: [...input.rooms] }) && input.devices.length === 0) {
    return { kind: "no-devices", pairing: input.canManageDevices }
  }
  if (!input.roomId && input.devices.length > 0 && input.devices.every((d) => !d.online)) return { kind: "all-offline", count: input.devices.length }
  return { kind: "ready" }
}

/** Whether sidebar should render skeleton rows: initial connect, or loading with zero rows (matches second branch of firstDataReady) */
export function listLoadingOf(input: Pick<PiBootInput, "token" | "authed" | "everConnected" | "sessionsLoading" | "sessionCount">): boolean {
  if (input.token && !input.authed && !input.everConnected) return true
  return input.sessionsLoading && input.sessionCount === 0
}

/**
 * Relay host (login card footnote "Connecting to ...", main "Connecting to ..."): precedence matches useRelay wsUrl (VITE_RELAY_URL > same origin > local 127.0.0.1:7002).
 */
export function relayHostOf(envUrl: string | null | undefined, loc: { host: string; protocol: string }): string {
  if (envUrl) {
    try {
      return new URL(envUrl).host || envUrl
    } catch {
      return envUrl
    }
  }
  if (loc.host && loc.protocol.startsWith("http")) return loc.host
  return "127.0.0.1:7002"
}

/** Main area "Connecting to relay.example.com..." */
export function connectingText(host: string | null | undefined): string {
  return host ? tpl`Connecting to ${host}…` : t("Connecting…")
}
