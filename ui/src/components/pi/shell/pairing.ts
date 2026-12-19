/**
 * Display conventions for pairing and attach (split from a/mock.ts in P3.3: UI logic, not mock data).
 * Matches formatPairCode / pairCommands / attachCommand / COPY.pairHint in ui/src/relay/devices.ts.
 */
/** Same as relay/devices.ts formatPairCode */
import { t } from "../../../i18n/index.ts"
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
export const A_PAIR_HINT = t("Pairing codes are valid for 10 minutes and can only be used once. After pairing, restart pi as prompted.")
