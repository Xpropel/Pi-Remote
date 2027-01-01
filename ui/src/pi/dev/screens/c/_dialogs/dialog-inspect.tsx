import type { PiScreenProps } from "@/pi/dev/registry"
import { PiInspectDialog } from "@/components/pi/composer"
import { INSPECT_PAGES, jsonTextOf } from "@/pi/model/dialogsData"
import { DialogStage } from "./_frame"

const AUTH = {
  anthropic: { type: "api_key", configured: true },
  openai: { type: "api_key", configured: true },
  google: { type: "oauth", configured: true },
  qwen: { configured: false },
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiInspectDialog static viewport={viewport} subtitle="MacBook Pro" pages={INSPECT_PAGES} active="auth" json={jsonTextOf(AUTH).text} />
    </DialogStage>
  )
}
