import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_MODEL_LABEL, C_PREFS } from "@/pi/dev/fixtures/gallery/c"
import { PiDisplayOptions } from "@/components/pi/composer/PiDisplayOptions"
import {
  MOCK_ATTENTION,
  MOCK_DEVICES,
  MOCK_LINK,
  MOCK_NOW,
  piLinkSummary,
  piSessionGroups,
} from "@/pi/dev/fixtures/gallery/shared"
import {
  PiAccountFooter,
  PiPhonePage,
  PiRoot,
  PiSheet,
  PiSidebar,
  PiTopBar,
} from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "quick-settings",
  area: "c",
  title: "Display options",
  states: ["Filtered (top sidebar chip \"MacBook Pro only ×\", group headers show folder name only)"],
  notes:
    "K01 C03 H06 (awaiting user confirmation 6). Quick settings moved off the top bar to the sliders icon at the right end of the account footer (hunt-fullwindow-poster#9 shows icon only; menu contents inferred): Grouping -> Theme -> Tool display -> All settings…. Desktop opens above sliders at 260px wide aligned with sidebar left edge; phone = list page + PiSheet with 48px rows.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const link = piLinkSummary(MOCK_LINK)
  if (phone) {
    return (
      <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
        <PiPhonePage
          topBar={<PiTopBar variant="phone-list" />}
          footer={<PiAccountFooter link={link} variant="phone" pressed="options" />}
          scrollTop={0}
          sheet={
            <PiSheet static title="Display options" bodyClassName="px-2">
              <PiDisplayOptions static variant="phone" bare prefs={C_PREFS} />
            </PiSheet>
          }
        >
          <PiSidebar
            variant="phone"
            groups={piSessionGroups()}
            attention={MOCK_ATTENTION}
            link={link}
            now={MOCK_NOW}
            devices={MOCK_DEVICES}
          />
        </PiPhonePage>
      </PiRoot>
    )
  }
  const dock = (
    <PiComposerDock static variant="desktop" state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      <CDesktop
        roomId="r-s1"
        dock={dock}
        footerPressed="options"
        overlay={
          // Non-modal: no backdrop dim; popover sits 4px above the 52px footer
          <div className="pointer-events-none absolute inset-0">
            <div className="pointer-events-auto absolute bottom-[56px] left-2">
              <PiDisplayOptions static variant="desktop" prefs={C_PREFS} />
            </div>
          </div>
        }
      >
        <CTranscript variant="desktop" />
      </CDesktop>
    </PiRoot>
  )
}
