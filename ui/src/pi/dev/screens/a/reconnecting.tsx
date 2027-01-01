import type { PiScreenProps } from "@/pi/dev/registry"
import { A_OUTBOX } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { CONVO_SHORT, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { MOCK_LINK_WAITING, MOCK_RETRY_COUNT, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiRoot, PiStatusLine, type PiItem } from "@/components/pi/shared"

const OUTBOX_ITEMS: PiItem[] = A_OUTBOX.map((o) => ({
  kind: "user",
  key: `outbox-${o.cid}`,
  text: o.text,
  images: [],
  timestamp: o.at,
  from: "remote",
  cid: o.cid,
  outbox: true,
}))

const ITEMS: PiItem[] = [...CONVO_SHORT, ...OUTBOX_ITEMS]
const TRAY = [{ kind: "queue" as const, label: `Queued ${A_OUTBOX.length} · offline` }, TRAY_CHANGES]
/** v1.2 (D-02, design §1.6): keep placeholder short; put the reason in the status line below the box */
const PLACEHOLDER = "Draft to queue"
const NOTE = "Offline · messages will queue"

export default function Screen({ viewport, theme, keyboard }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const link = MOCK_LINK_WAITING.kind === "waiting" ? MOCK_LINK_WAITING : { seconds: 0, first: false }
  const statusLine = <PiStatusLine state="waiting" seconds={link.seconds} first={link.first} attempt={MOCK_RETRY_COUNT} />
  // Phone shows reason only; desktop appends " · MacBook Pro · main" (§1.6). Supplied explicitly per viewport rather than relying on automatic handling in c
  // v1.3 (§12.3-4, R2-M-11): PiStatusLine already announces via role="status", so live: false avoids duplicate announcements
  const status = phone
    ? { note: NOTE, tone: "warn" as const, live: false }
    : { note: NOTE, tone: "warn" as const, device: "MacBook Pro", branch: "main", live: false }
  const dock = <ADock variant={variant} state="S5" tray={TRAY} placeholder={PLACEHOLDER} status={status} />
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={keyboard}>
      {phone ? (
        <APhoneChat roomId="r-s1" statusLine={statusLine} dock={dock}>
          <ATranscript variant="phone" items={ITEMS} />
        </APhoneChat>
      ) : (
        <ADesktop selectedId="r-s1" link={piLinkSummary(MOCK_LINK_WAITING)} statusLine={statusLine} dock={dock}>
          <ATranscript variant="desktop" items={ITEMS} />
        </ADesktop>
      )}
    </PiRoot>
  )
}
