import type { PiScreenProps } from "@/pi/dev/registry"
import { PiHostSettingsDialog } from "@/components/pi/composer"
import { jsonTextOf } from "@/pi/model/dialogsData"
import { DialogStage } from "./_frame"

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
