import type { PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhonePushed } from "@/pi/dev/frames/BFrames"
import { CHANGED_FILES, CHANGES_TOTAL, CONVO_DONE, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiChangesPane } from "@/components/pi/conversation/PiChangesPane"
import { PiPaneTabs, PiPaneTitle } from "@/components/pi/conversation/PiPaneTabs"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const pane = <PiChangesPane files={CHANGED_FILES} total={CHANGES_TOTAL} variant={phone ? "phone" : "desktop"} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
