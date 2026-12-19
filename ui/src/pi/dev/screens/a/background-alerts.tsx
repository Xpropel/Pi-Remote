import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { A_NOTICE } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiNoticeCard, PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "background-alerts",
  area: "a",
  title: "Notices & background alerts",
  states: [
    "info (\"\\\"Tidy up pairing steps in README\\\" completed · View\", 5s)",
    "success (4s)",
    "error (persistent)",
    "Deduplicated same key (\"×3\" after title)",
    "Tab title (\"● Fix composer jump… · pi\" running, \"✓ …\" finished in background, \"Disconnected · …\")",
    "favicon (gray PiMark + blue dot = done / red '!' circle = error)",
    "Notification sound (no visual, toggled in Settings)",
  ],
  notes:
    "F10 A05 I01 I02 C09. Returned from background: relay restarted (boot changed), a command with side effects (compact context) has an unknown outcome and is not auto-resent; 2 more notices queued (\"+2\" top-right). On desktop, centered 420px wide 12px below top bar without covering dock; on phone, full width minus 32px with back count \"‹ 4\" for other sessions' attention items. Needs-attention group stays in sidebar. Inferred: notice card styling (no notice card in Cursor frames).",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const notice = (
    <PiNoticeCard
      level={A_NOTICE.level}
      title={A_NOTICE.title}
      body={A_NOTICE.body}
      actions={A_NOTICE.actions}
      count={A_NOTICE.count}
      variant={phone ? "phone" : "desktop"}
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <APhoneChat roomId="r-s1" notice={notice} dock={<ADock variant="phone" />}>
          <ATranscript variant="phone" />
        </APhoneChat>
      ) : (
        <ADesktop selectedId="r-s1" notice={notice} dock={<ADock variant="desktop" />}>
          <ATranscript variant="desktop" />
        </ADesktop>
      )}
    </PiRoot>
  )
}
