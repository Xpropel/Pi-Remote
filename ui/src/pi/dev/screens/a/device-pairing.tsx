import type { PiScreenProps } from "@/pi/dev/registry"
import { A_PAIR } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneList } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiDevicePairing } from "@/components/pi/shell"
import { MOCK_DEVICES, MOCK_NOW } from "@/pi/dev/fixtures/gallery/shared"
import { PiButton, PiDialog, PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dialog = (
    <PiDialog
      static
      title="Devices & pairing"
      viewport={viewport}
      width={560}
      footer={
        // Shared dialog footer button (PiButton, same geometry as c/dialog-usage)
        <PiButton variant={variant} className={phone ? "w-full" : undefined}>
          Done
        </PiButton>
      }
    >
      <PiDevicePairing variant={variant} devices={MOCK_DEVICES} pair={A_PAIR} now={MOCK_NOW} />
    </PiDialog>
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <APhoneList footerPressed="settings" sheet={dialog} />
      ) : (
        <ADesktop selectedId="r-s1" dock={<ADock variant="desktop" />} overlay={dialog}>
          <ATranscript variant="desktop" />
        </ADesktop>
      )}
    </PiRoot>
  )
}
