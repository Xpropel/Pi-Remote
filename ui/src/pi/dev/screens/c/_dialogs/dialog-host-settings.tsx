import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { PiHostSettingsDialog } from "@/components/pi/composer"
import { jsonTextOf } from "@/pi/model/dialogsData"
import { DialogStage } from "./_frame"

export const piScreen: PiScreenMeta = {
  id: "dialog-host-settings",
  area: "c",
  title: "Host settings (G14, dev screen)",
  themes: ["light", "dark"],
  states: ["Loading", "Load failed · Retry", "Long content (truncation note)"],
  notes: "Added in P5 lane c, layout inferred (design §2 H: JSON with sensitive keys masked as ***, 560px). Mock get_settings content. Excluded from 80 screenshot diffs.",
}

const SETTINGS = {
  defaultProvider: "anthropic",
  defaultModel: "claude-sonnet-4-5",
  defaultThinkingLevel: "medium",
  theme: "dark",
  shellPath: "/bin/zsh",
  apiKeys: { anthropic: "***", openai: "***" },
  compaction: { enabled: true, reserveTokens: 16384 },
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  return (
    <DialogStage viewport={viewport} theme={theme}>
      <PiHostSettingsDialog static viewport={viewport} subtitle="MacBook Pro" json={jsonTextOf(SETTINGS).text} />
    </DialogStage>
  )
}
