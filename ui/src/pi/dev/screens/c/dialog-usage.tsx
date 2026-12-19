import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, C_STATS } from "@/pi/dev/fixtures/gallery/c"
import { MOCK_USAGE } from "@/pi/dev/fixtures/gallery/shared"
import { PiUsageDialog } from "@/components/pi/composer/PiUsageDialog"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "dialog-usage",
  area: "c",
  title: "Usage & cost (dialog family representative)",
  states: [
    "Loading",
    "Load failed ('Failed to load · Retry')",
    "Unreliable window (token count only, no ring)",
    "Compact (G04: optional summary instructions + primary 'Compact' -> 'Compacting...' -> before/after tokens)",
    "Fork (G08: user message list, cold fork confirmation)",
    "Clone (G09)",
    "Session tree (G10: jump mode, filter, search, indented nodes, bold active leaf)",
    "Export (G12: text preview + copy / download .txt, <=512KB)",
    "Host settings (G14: JSON, sensitive keys masked ***)",
    "System prompt (G15: full text + char count + truncation badge)",
    "Tools (G16: checkbox rows + Save)",
    "Session state (G17: key-value rows)",
    "Inspect host info (G18: category tabs + JSON)",
    "Command failed (dialog stays open, red line above buttons e.g. 'Compaction failed: pi is busy'; button re-enabled)",
  ],
  notes:
    "G05 G06 (/stats + /usage merged into one dialog). Data: get_session_stats (totalMessages 48 = you 8 + pi 20 + tool results 20; 20 tool calls — adjusted from design draft's 12/36/63 which couldn't sum to 48) + r-s1 usage_state (MOCK_USAGE: cost $3.84, context 61.8k / 200k = 30.9%, cache hit = cacheRead / (input + cacheRead) = 87%, two model rows). No green progress bar. Desktop PiDialog 480px centered with scrim; phone PiDialog becomes full-height PiSheet. Outline 'Refresh' button is custom-composed (kit Button only has solid black/blue, inferred).",
}

/** Sample session title (r-s1): widget no longer ships a default example title, so gallery screens pass it explicitly (lane-requests/p5-c.md #4) */
const SAMPLE_SUBTITLE = "Fix composer jump when mobile keyboard closes"

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  const dialog = <PiUsageDialog static viewport={viewport} usage={MOCK_USAGE} stats={C_STATS} subtitle={SAMPLE_SUBTITLE} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} sheet={dialog}>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock} overlay={dialog}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
