import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiInspectDialog } from "@/components/pi/composer"
import { INSPECT_PAGES, jsonTextOf } from "@/pi/model/dialogsData"
import { DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-inspect",
  area: "c",
  title: "Inspect host info (G18, dev)",
  themes: ["light", "dark"],
  states: ["Extension flags (extra description line)", "Loading", "Load failed · Retry"],
  notes: "Added in P5 track c; layout inferred (design §2 H: category tabs + JSON, 560; opened from command palette \"Inspect host info\"). Shows mocked \"Provider auth\" tab. Excluded from 80 screenshot diffs.",
}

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
