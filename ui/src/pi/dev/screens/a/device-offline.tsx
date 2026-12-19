import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { ADesktop, APhoneChat, aHead } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { aAttachCommand } from "@/components/pi/shell"
import { CONVO_OFFLINE } from "@/pi/dev/fixtures/gallery/b"
import { PiStreamTopLine } from "@/components/pi/conversation/PiStreamLines"
import { PiCopyField, PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "device-offline",
  area: "a",
  title: "Device offline",
  states: [
    "Local pi not running (A08: stream top 'This session has ended: pi is not running on the computer' + 'Re-enable'; keeps current session and body)",
    "Offline with no snapshot ('No history available')",
  ],
  notes:
    "C04 A08. Opens r-s8 on offline ThinkPad: reads last snapshot stored by relay (CONVO_OFFLINE from area b), composer still accepts text and queues into outbox (S5); v1.2 (D-02): placeholder 'Draft to queue', status row 'ThinkPad disconnected · will send when online' (tone=warn) + attach command copy field (Windows: deploy\\attach.cmd, matching relay/devices.ts attachCommand). ThinkPad group dimmed in sidebar with '· Disconnected'. Inferred: status row + copy field layout (phone puts copy field on its own 44px row).",
}

const ROOM = "r-s8"

export default function Screen({ viewport, theme }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
