import type { PiScreenProps } from "@/pi/dev/registry"
import { A_NOTICE } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { PiNoticeCard, PiRoot } from "@/components/pi/shared"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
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
