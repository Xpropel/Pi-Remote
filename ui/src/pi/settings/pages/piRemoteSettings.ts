/**
 * Pure helpers for `piRemote` runtime settings (`launcher`, `idleTimeoutMinutes`,
 * plus read-only `idleKillAt` / `managed` from room-level `get_state`).
 *
 * Kept separate from `SETTINGS_WRITE_KEYS` because `piRemote.*` writes apply live
 * with `restartRequired: false` and must not enter the pending-restart overlay.
 */
import { devicePlatformKindOf } from "./devicesLogic.ts"
import { settingsDocumentOf } from "./settingsWrite.ts"
import { t, tpl } from "../../../i18n/index.ts"

export const PI_REMOTE_LAUNCHERS = ["hidden", "tmux", "terminal", "console"] as const
export type PiRemoteLauncher = (typeof PI_REMOTE_LAUNCHERS)[number]

export const PI_REMOTE_IDLE_DEFAULT_MINUTES = 0
export const PI_REMOTE_IDLE_MAX_MINUTES = 1440
export const PI_REMOTE_IDLE_PRESETS = [0, 15, 30, 60, 120, 240] as const

export interface PiRemoteSettings {
  idleTimeoutLocked?: boolean
  launcherLocked?: boolean
  idleTimeoutMinutes: number
  launcher: PiRemoteLauncher
  /** Predicted Unix ms timestamp for idle auto-kill; null when unscheduled or device-level fallback. */
  idleKillAt: number | null
  /** Whether the current room is a managed background session; null for device-level fallback. */
  managed: boolean | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function isPiRemoteLauncher(value: unknown): value is PiRemoteLauncher {
  return typeof value === "string" && (PI_REMOTE_LAUNCHERS as readonly string[]).includes(value)
}

export function isValidIdleTimeoutMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= PI_REMOTE_IDLE_MAX_MINUTES
}

/** Settings and live process state have separate owners. Runtime fields
 * are meaningful only for an explicitly selected, connected room. */
export function parsePiRemoteSettings(raw: unknown, roomState?: unknown): PiRemoteSettings | null {
  const doc = settingsDocumentOf(raw)
  const src = doc.piRemote
  if (!isObject(src) || !isPiRemoteLauncher(src.launcher) || !isValidIdleTimeoutMinutes(src.idleTimeoutMinutes)) return null
  const runtime = isObject(roomState) && isObject(roomState.piRemote) ? roomState.piRemote : null
  const managed = typeof runtime?.managed === "boolean" ? runtime.managed : null
  const idleKillAt = managed === true && typeof runtime?.idleKillAt === "number" &&
    Number.isSafeInteger(runtime.idleKillAt) && runtime.idleKillAt > 0 ? runtime.idleKillAt : null
  return {
    idleTimeoutMinutes: src.idleTimeoutMinutes, launcher: src.launcher, idleKillAt, managed,
    ...(src.idleTimeoutLocked === true ? { idleTimeoutLocked: true } : {}),
    ...(src.launcherLocked === true ? { launcherLocked: true } : {}),
  }
}

export function piRemoteIdleTimeoutPatch(minutes: number): { piRemote: { idleTimeoutMinutes: number } } | null {
  if (!isValidIdleTimeoutMinutes(minutes)) return null
  return { piRemote: { idleTimeoutMinutes: minutes } }
}

export function piRemoteLauncherPatch(launcher: string): { piRemote: { launcher: PiRemoteLauncher } } | null {
  if (!isPiRemoteLauncher(launcher)) return null
  return { piRemote: { launcher } }
}

const LAUNCHER_LABELS: Readonly<Record<PiRemoteLauncher, string>> = {
  hidden: t("Hidden background"),
  tmux: t("tmux session"),
  terminal: t("macOS Terminal window"),
  console: t("Windows console window"),
}

/** Platform-appropriate launcher options; falls back to all four when platform is unknown. */
export function piRemoteLauncherOptionsFor(
  platform?: string | null,
  current?: PiRemoteLauncher | null,
): readonly { value: PiRemoteLauncher; label: string }[] {
  const kind = devicePlatformKindOf(platform)
  let values: PiRemoteLauncher[]
  if (kind === "windows") values = ["hidden", "console"]
  else if (kind === "mac") values = ["hidden", "terminal", "tmux"]
  else if (kind === "linux") values = ["hidden", "tmux"]
  else values = [...PI_REMOTE_LAUNCHERS]
  if (current && !values.includes(current)) values.push(current)
  return values.map((value) => ({ value, label: LAUNCHER_LABELS[value] }))
}

export function idleTimeoutLabel(minutes: number): string {
  if (minutes === 0) return t("Never auto-stop")
  if (minutes >= 60 && minutes % 60 === 0) return tpl`${minutes / 60} hr`
  return tpl`${minutes} min`
}

export function idleTimeoutOptionsFor(current?: number | null): readonly { value: string; label: string }[] {
  const values: number[] = [...PI_REMOTE_IDLE_PRESETS]
  if (typeof current === "number" && isValidIdleTimeoutMinutes(current) && !values.includes(current)) {
    values.push(current)
    values.sort((a, b) => a - b)
  }
  return values.map((minutes) => ({ value: String(minutes), label: idleTimeoutLabel(minutes) }))
}

/** Honest human-readable idle auto-stop status text for the current room or device fallback. */
export function idleKillStatusText(piRemote: PiRemoteSettings, now: number): string {
  if (piRemote.managed === false) return t("Interactive terminal session (not auto-stopped)")
  if (piRemote.idleTimeoutMinutes === 0) return t("Idle auto-stop disabled")
  if (piRemote.idleKillAt != null && piRemote.idleKillAt > now) {
    const mins = Math.max(1, Math.ceil((piRemote.idleKillAt - now) / 60_000))
    return tpl`Auto-stops in about ${mins} min if idle`
  }
  if (piRemote.managed === true) return tpl`Auto-stops after ${piRemote.idleTimeoutMinutes} min idle`
  return tpl`New background sessions auto-stop after ${piRemote.idleTimeoutMinutes} min idle`
}
