import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { A_OUTBOX } from "@/pi/dev/fixtures/gallery/a"
import { ADesktop, APhoneChat } from "@/pi/dev/frames/AFrames"
import { ADock, ATranscript } from "@/pi/dev/frames/AConversation"
import { CONVO_SHORT, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { MOCK_LINK_WAITING, MOCK_RETRY_COUNT, piLinkSummary } from "@/pi/dev/fixtures/gallery/shared"
import { PiRoot, PiStatusLine, type PiItem } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "reconnecting",
  area: "a",
  title: "Disconnected from server",
  states: [
    "Reconnecting (Spinner + \"Reconnecting…\")",
    "Disconnected 30s+ (\"Disconnected · Reconnect now\")",
    "Recovered (\"Reconnected\" fades out after 1s; outbox flushes in order with cid + dedupeKey)",
    "First connection fails (\"Cannot reach server, retrying in 8s\")",
  ],
  notes:
    "A03 A04 K02 A07 K07. Disconnected waiting for retry #3 in 4s (LinkView waiting); user sent one message while offline into local outbox: muted \"Queued for reconnect\" under user card, tray \"Queued 1 · offline\". List and transcript preserve last state; connection status appears only in the status line under the top bar (matching footer line 2), never in the notice slot. v1.2 (D-02): composer placeholder \"Draft to queue\", reason in status line \"Offline · messages will queue\" (tone=warn); phone shows reason only, desktop appends \" · MacBook Pro · main\"; phone stays a single-line capsule. Inferred: status line and outbox styling.",
}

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

export default function Screen({ viewport, theme }: PiScreenProps) {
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
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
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
