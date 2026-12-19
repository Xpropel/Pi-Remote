import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhonePushed } from "@/pi/dev/frames/BFrames"
import {
  CHANGES_TOTAL,
  CONVO_STREAMING,
  LIVE_RUNNING,
  LIVE_SUBAGENTS,
  NOW,
  TERMINALS,
  TRAY_CHANGES,
  TRAY_TASKS,
  TRAY_TERMINAL,
} from "@/pi/dev/fixtures/gallery/b"
import { PiPaneTabs, PiPaneTitle } from "@/components/pi/conversation/PiPaneTabs"
import { PiTerminalPane, PiTerminalToolbar } from "@/components/pi/conversation/PiTerminalPane"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "terminal-pane",
  area: "b",
  title: "Terminal view",
  states: [
    "No commands run yet (\"No commands run in this session yet\")",
    "Retained after exit (\"Ended · removes in 30s\", 60s on failure)",
    "Disconnected with unknown result (state unknown: muted \"Connection lost, outcome unknown\")",
    "Scrolled up (\"↓ Latest\")",
  ],
  notes:
    "B10 B12 F03 K11. 3 commands in this session (TerminalItem[], matching the 3 bash blocks in the stream): git diff --stat succeeded 0.4s, npm run lint failed (red stderr, collapsed), npm test -- mobile --grep landscape running (expanded, following bottom). Both finished entries are still within retention (30 / 60s). Inline running terminal cards show only the last 4 lines; full output expands only here (§1.8). Running/failed card styles inferred; phone soft-wraps output (fixes U-15) with line numbers off by default; phone toolbar pins below top bar (PiPhonePage.subHeader, M-10).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  // Phone: toolbar pinned below top bar (PiPhonePage.subHeader, M-10), omitted inside pane; line numbers off by default
  const pane = <PiTerminalPane items={TERMINALS} now={NOW} variant={phone ? "phone" : "desktop"} toolbar={!phone} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhonePushed
          title={<PiPaneTitle active="terminal" />}
          subHeader={<PiTerminalToolbar items={TERMINALS} variant="phone" lineNumbers={false} />}
        >
          {pane}
        </BPhonePushed>
      ) : (
        <BDesktop
          roomId="r-s1"
          pane={
            <>
              <PiPaneTabs active="terminal" terminalRunning changes={CHANGES_TOTAL} />
              {pane}
            </>
          }
          dock={
            <PiComposerDock
              variant="desktop"
              state="S3"
              model={C_MODEL_LABEL}
              tray={[TRAY_TASKS, { ...TRAY_TERMINAL, active: true }, TRAY_CHANGES]}
              status={{ device: "MacBook Pro", branch: "main", delivery: "steer", running: true }}
            />
          }
        >
          <PiTranscript static items={CONVO_STREAMING} variant="desktop" now={NOW} running={LIVE_RUNNING} subagents={LIVE_SUBAGENTS} />
        </BDesktop>
      )}
    </PiRoot>
  )
}
