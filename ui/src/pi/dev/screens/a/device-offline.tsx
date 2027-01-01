import type { PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { aHead } from "@/pi/dev/fixtures/gallery/shared"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { aAttachCommand } from "@/components/pi/shell"
import { CONVO_OFFLINE } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiCopyField, PiRoot } from "@/components/pi/shared"

const ROOM = "r-s8"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const head = aHead(ROOM)
  const name = head.device?.name ?? "Device"
  const command = aAttachCommand(head.device?.platform)
  const topLine = <PiStreamTopLine lines={[{ text: `${name} disconnected; history only` }]} />
  // v1.2 (D-02, design §1.6): keep placeholder short and put the reason in the dock status row; attach command stays on status.copy (phone) / statusTrailing (desktop).
  // Device name is already in the reason and git branch requires an online device, so omit " · device · branch" on desktop
  const status = { note: `${name} disconnected · will send when online`, tone: "warn" as const }
  const placeholder = "Draft to queue"
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <APhoneChat
          roomId={ROOM}
          // Phone: command uses lane c's status.copy contract (full-width PiCopyField row below status line, 44px touch target)
          dock={<ADock variant="phone" state="S5" tray={[]} placeholder={placeholder} status={{ ...status, copy: command }} />}
        >
          <ATranscript variant="phone" items={CONVO_OFFLINE} topLine={topLine} />
        </APhoneChat>
      ) : (
        <ADesktop
          selectedId={ROOM}
          dock={
            <ADock
              variant="desktop"
              state="S5"
              tray={[]}
              placeholder={placeholder}
              status={status}
              // Desktop: design places status row and PiCopyField on one line; pass compact copy box in statusTrailing (omit status.copy to avoid wrapping)
              statusTrailing={<PiCopyField value={command} size="sm" className="w-[220px]" />}
            />
          }
        >
          <ATranscript variant="desktop" items={CONVO_OFFLINE} topLine={topLine} />
        </ADesktop>
      )}
    </PiRoot>
  )
}
