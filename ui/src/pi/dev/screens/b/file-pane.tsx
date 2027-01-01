import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhonePushed } from "@/pi/dev/frames/BFrames"
import { piBaseName } from "@/components/pi/shared/format"
import { CHANGES_TOTAL, CONVO_DONE, FILE_RESULT, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiFilePane, PiFileToolbar } from "@/components/pi/conversation/PiFilePane"
import { PiPaneTabs, PiPaneTitle } from "@/components/pi/conversation/PiPaneTabs"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  // Phone: breadcrumbs + 'size · language' pinned under top bar (PiPhonePage.subHeader, M-10); pane omits its own toolbar
  const pane = <PiFilePane file={FILE_RESULT} variant={phone ? "phone" : "desktop"} toolbar={!phone} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
