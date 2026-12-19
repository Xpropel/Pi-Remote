import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiComposerDock } from "@/components/pi/composer"
import { CDesktop, CPhoneChat, CTranscript } from "@/pi/dev/frames/CFrames"
import { C_DRAFT, C_DRAFT_IMAGES, C_DRAFT_MENTIONS, C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiRoot } from "@/components/pi/shared"

export const piScreen: PiScreenMeta = {
  id: "composer-keyboard",
  area: "c",
  title: "Composer · Keyboard open",
  themes: ["light", "dark"],
  keyboard: true,
  states: [
    "S0 idle & empty (muted ↑, disabled)",
    "S2 sending (↑ briefly disabled; shows \"Sending…\" below box if ack > 200ms)",
    "S5 offline / device offline (placeholder \"Draft to queue\", reason in status line, sends to outbox)",
    "S7 revoked or read-only (whole input disabled, placeholder \"Input disabled\", reason in status line)",
    "Reason while keyboard is open (status line collapses; reason moves to top row of the 2-layer composer: 13px, --cw-pi-text-secondary, single-line truncate above mention chips; returns to status line on dismiss)",
    "Over length limit (red \"Too long, max 100,000 characters\" below box)",
    "Scrolls internally after reaching 132px cap",
    "Context ≥70% warning ring (shown at right end of status line only when keyboard is closed)",
    "Desktop ↑ / ↓ prompt history (K04)",
  ],
  notes:
    "E01 E02 E06 E15 J06 K04. S1: 2-line draft + 1 @ mention chip + 1 pending image (jpeg 96 KB). Phone keyboard open: 2-layer composer sits 8px above keyboard placeholder; tray, status line, and Home indicator collapse; transcript stays pinned to bottom; input font is 16px (prevents iOS zoom), Enter inserts newline, black circle sends. 336px keyboard height is estimated and unverified on hardware. 20px layered radius inferred.",
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const dock = (
    <PiComposerDock static
      variant={variant}
      state="S1"
      draft={C_DRAFT}
      mentions={C_DRAFT_MENTIONS}
      images={C_DRAFT_IMAGES}
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      layered
      keyboardOpen={phone}
      caret
    />
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <CPhoneChat roomId="r-s1" dock={dock} keyboardOpen>
          <CTranscript variant={variant} />
        </CPhoneChat>
      ) : (
        <CDesktop roomId="r-s1" dock={dock}>
          <CTranscript variant={variant} />
        </CDesktop>
      )}
    </PiRoot>
  )
}
