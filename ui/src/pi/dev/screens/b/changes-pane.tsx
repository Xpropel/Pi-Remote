import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhonePushed } from "@/pi/dev/frames/BFrames"
import { CHANGED_FILES, CHANGES_TOTAL, CONVO_DONE, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiChangesPane } from "@/components/pi/conversation/PiChangesPane"
import { PiPaneTabs, PiPaneTitle } from "@/components/pi/conversation/PiPaneTabs"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "changes-pane",
  area: "b",
  title: "Changes pane",
  themes: ["light", "dark"],
  states: [
    "No changes ('No files edited in this session yet')",
    "Loading",
    "Multiple edits to same file (listed chronologically with 'Edit #2')",
    "New file from write expanded (all green + New)",
    "Failed edit (trailing red 'Not applied')",
  ],
  notes:
    "G7 (new) D14 B05. Session changes for r-s1 (aggregated from edit / write records, not git status): 3 files +32 -9, first file expanded as single-column unified diff + 'N unchanged lines' fold bar (count computed from hunk header). Single line-number column (kit UnifiedDiff and Cursor #15 both use one column: new line for add/context, old line for remove); dual line numbers requested on kit. No checkboxes, revert, or Commit & Push (§8). Phone diff soft-wraps (inferred).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const pane = <PiChangesPane files={CHANGED_FILES} total={CHANGES_TOTAL} variant={phone ? "phone" : "desktop"} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhonePushed title={<PiPaneTitle active="changes" />}>{pane}</BPhonePushed>
      ) : (
        <BDesktop
          roomId="r-s1"
          pane={
            <>
              <PiPaneTabs active="changes" changes={CHANGES_TOTAL} />
              {pane}
            </>
          }
          dock={
            <PiComposerDock
              variant="desktop"
              state="S0"
              model={C_MODEL_LABEL}
              tray={[{ ...TRAY_CHANGES, active: true }]}
              status={{ device: "MacBook Pro", branch: "main" }}
            />
          }
        >
          <PiTranscript static items={CONVO_DONE} variant="desktop" now={NOW} />
        </BDesktop>
      )}
    </PiRoot>
  )
}
