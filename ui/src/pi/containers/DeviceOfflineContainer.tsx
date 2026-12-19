import { createElement } from "react"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiCopyField } from "@/components/pi/shared"
import { attachCommand } from "@/relay/devices"
import type { PiContainerProps, PiSessionExtras } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Device offline (plan §7.1 device-offline, lane a): selectedDevice / rooms (room.online) / roomDown / online / transcript;
 * attachCommand(platform) (devices.ts; Windows uses deploy\attach.cmd). Never auto-jumps to another session (fix U-18); composer stays editable and sends to outbox (decision 5).
 * Placeholder and "<device> offline · sends when back online" come from composerReasonOf (lane c); this hook only returns shell extras:
 * top notice line (topLine "<device> offline, history only" for lane b TranscriptContainer) and attach command (compact statusTrailing copy box on desktop /
 * full-width statusCopy row on phone for lane c ComposerContainer).
 * Returns null when device is online or no session is open. Exports only this hook (no components, per Fast Refresh rules).
 */
export function useDeviceOfflineExtras(props: PiContainerProps): PiSessionExtras | null {
  const { relay, variant } = props
  const device = relay.selectedDevice
  if (!relay.deviceMode || !device || device.online || !relay.roomId) return null
  const name = device.name || t("Device")
  const command = attachCommand(device.platform)
  const topLine = createElement(PiStreamTopLine, { lines: [{ text: tpl`${name} disconnected; history only` }] })
  if (variant === "phone") return { topLine, statusCopy: command }
  // Desktop: design places "status row + PiCopyField" inline, using compact copy box in statusTrailing (omit statusCopy to avoid a second row)
  return { topLine, statusTrailing: createElement(PiCopyField, { value: command, size: "sm", className: "w-[220px]" }) }
}
