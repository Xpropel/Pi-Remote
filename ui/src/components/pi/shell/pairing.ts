/**
 * Display conventions for pairing and attach (split from a/mock.ts in P3.3: UI logic, not mock data).
 * Matches formatPairCode / pairCommands / attachCommand / COPY.pairHint in ui/src/relay/devices.ts.
 */
/** Same as relay/devices.ts formatPairCode */
import { t, tpl } from "../../../i18n/index.ts"
import type { PiDevice } from "../shared/types.ts"
import { piDeviceStatusText } from "../shared/format.ts"
export function aFormatPairCode(code: string): string {
  const raw = code.replace(/[^0-9A-Za-z]/g, "").toUpperCase()
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw
}

/** Same as relay/devices.ts pairCommands (macOS and Linux share attach.sh) */
export function aPairCommands(code: string): { platform: "windows" | "unix"; label: string; command: string }[] {
  const shown = aFormatPairCode(code)
  return [
    { platform: "unix", label: "macOS / Linux", command: `deploy/attach.sh --pair ${shown}` },
    { platform: "windows", label: "Windows", command: `node deploy\\attach.cjs --pair ${shown}` },
  ]
}

/** Same as relay/devices.ts attachCommand: deploy/attach.sh on Mac / Linux, deploy\attach.cmd on Windows */
export function aAttachCommand(platform?: string | null): string {
  return platform === "windows" || platform === "win32" ? "deploy\\attach.cmd" : "deploy/attach.sh"
}

/** relay/devices.ts COPY.pairHint */
export const A_PAIR_HINT = t("Use this code once. Closing the dialog hides the code. Cancel it to prevent pairing before it expires.")

/** Muted second line for registered devices (matches relay/devices.ts deviceAuthState) */
export function aDeviceRosterText(device: PiDevice, now: number): string {
  return aDeviceRosterParts(device, now).join(" · ")
}

/** Same content split into segments so mobile wraps at segment boundaries (never mid-label) */
export function aDeviceRosterParts(device: PiDevice, now: number): string[] {
  const parts = [piDeviceStatusText(device, now)]
  if (device.online) {
    if (device.auth === "token") parts.push(t("Device token"))
    else if (device.auth === "key") parts.push(t("Paired"))
    else if (device.auth === "shared") parts.push(t("Shared token connection"))
  } else {
    parts.push(device.paired ? t("Paired") : t("Not paired"))
  }
  parts.push(tpl`${device.projects.length} allowed directories`)
  return parts
}
