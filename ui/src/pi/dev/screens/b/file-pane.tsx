import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhonePushed } from "@/pi/dev/frames/BFrames"
import { piBaseName } from "@/components/pi/shared/format"
import { CHANGES_TOTAL, CONVO_DONE, FILE_RESULT, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiFilePane, PiFileToolbar } from "@/components/pi/conversation/PiFilePane"
import { PiPaneTabs, PiPaneTitle } from "@/components/pi/conversation/PiPaneTabs"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "file-pane",
  area: "b",
  title: "File pane",
  states: [
    "Manual open (B09: top 'Open file...' input row)",
    "Loading",
    "Not found ('File not found · ENOENT')",
    "Truncated ('Showing first 256 KB only')",
    "Binary ('Binary file cannot be previewed · Download')",
    "Image (MediaImage)",
  ],
  notes:
    "B09 B11 K11. Opened ui/src/mobile/useMobileViewport.ts via FileChip click in stream (get_file result, post-two-edits version matching changes pane). Breadcrumbs + 'size · language' + download; code shows muted line numbers, low-saturation syntax highlight, no minimap / LSP / blame. Breadcrumbs composed from kit rather than ch5/FileBreadcrumbs (which hardcodes outline / in-file find / back / forward buttons Pi lacks). Phone soft-wraps code with line numbers (inferred); toolbar pins below top bar via PiPhonePage.subHeader (M-10). File size matches actual byte count of mock text.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  // Phone: breadcrumbs + 'size · language' pinned under top bar (PiPhonePage.subHeader, M-10); pane omits its own toolbar
  const pane = <PiFilePane file={FILE_RESULT} variant={phone ? "phone" : "desktop"} toolbar={!phone} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhonePushed title={<PiPaneTitle active="file" />} subHeader={<PiFileToolbar file={FILE_RESULT} variant="phone" />}>
          {pane}
        </BPhonePushed>
      ) : (
        <BDesktop
          roomId="r-s1"
          pane={
            <>
              <PiPaneTabs active="file" changes={CHANGES_TOTAL} file={{ name: piBaseName(FILE_RESULT.path), kind: "ts" }} />
              {pane}
            </>
          }
          dock={
            <PiComposerDock
              variant="desktop"
              state="S0"
              model={C_MODEL_LABEL}
              tray={[TRAY_CHANGES]}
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
