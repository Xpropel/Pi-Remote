import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { A_PAIR } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneList } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiDevicePairing } from "@/components/pi/shell"
import { MOCK_DEVICES, MOCK_NOW } from "@/pi/dev/fixtures/gallery/shared"
import { PiButton, PiDialog, PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "device-pairing",
  area: "a",
  title: "Devices & pairing",
  states: [
    "Empty admin token (Generate code and Revoke disabled + muted hint \"Admin token required to generate pairing codes or revoke devices\")",
    "Expired pairing code (\"Pairing code expired, generate a new one\")",
    "Paired (blue ✓ \"ThinkPad paired\" + restart pi and attach hint)",
    "Revoke armed (\"Click again to revoke\", explains token is invalidated immediately)",
    "Click \"Replace\" to enter admin token with keyboard open (phone full-height PiDialog = PiSheet keyboardOpen, anchored to visual viewport per §4.3 sheetLayout in pi/model/phoneDock.ts: height ≤ 508 − 47 − 24 = 437, \"Save / Cancel\" pinned above keyboard, 8px bottom padding, content scrolls inside; desktop unaffected)",
    "Relay lacks device.token capability (shows unsupported notice only)",
  ],
  notes:
    "C05 G19. Token saved, valid pairing code (pairings.create: 8-char code formatted as K7Q4-MX2P by formatPairCode, 9:12 remaining), waiting for new device; commands match pairCommands in relay/devices.ts (macOS / Linux: deploy/attach.sh --pair …; Windows: node deploy\\attach.cjs --pair …). Registered devices = MOCK_DEVICES. Desktop PiDialog 560 dimmed, phone full-height sheet. Inferred: full layout (Cursor has no pairing UI).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
