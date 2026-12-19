import { useLayoutEffect, useMemo, useState } from "react"
import type { PiScreenMeta, PiScreenProps } from "@/pi/dev/registry"
import { BDesktop, BPhoneChat } from "@/pi/dev/frames/BFrames"
import { CONVO_DONE, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock } from "@/components/pi/composer"
import { PiRoot, PiStaticProvider } from "@/components/pi/shared"
import { STRESS_ITEMS, stressItems } from "./stressData"

/**
 * Underscore dev screen (excluded from 32-screen count and visual diffs): long transcript stress screen (PLAN 4.3 verification).
 * Feeds 10,000 items into PiTranscript while mounting only the last 300; transcript runs in interactive mode (PiStaticProvider value=false: auto-stick, scroll detach,
 * clickable "Show 300 earlier items"), while the frame stays static.
 * Records two performance markers for R2 probes: pi-long-transcript:render (render start to commit, including building 10k items),
 * and pi-long-transcript:frame (first frame after commit).
 */
export const piScreen: PiScreenMeta = {
  id: "long-transcript",
  area: "b",
  title: "Long transcript stress test (dev)",
  states: [
    "10,000 items (= TRANSCRIPT_MAX_ITEMS), 300-item render window",
    "Click \"Show 300 earlier items\" to mount another page without scroll jump",
    "Scroll up to detach, scroll to bottom to re-stick",
    "Top-right \"Switch session (dev)\": resets render window to 300, scrolls to bottom, fades in (skipped under reduced motion)",
  ],
  notes: `PLAN 4.3. ${STRESS_ITEMS} items, 10 items per turn (user card, explore row, read, prose, terminal card, ts code block, diff card, test output). First-frame target < 500 ms (estimated); probe-long under R2/logs/p4/lane-b records Chrome timings.`,
}

export default function Screen({ viewport, theme }: PiScreenProps) {
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const [t0] = useState(() => performance.now())
  const stress = useMemo(() => stressItems(), [])
  // Dev helper: top-right "Switch session" toggles between 10,000 items and a short conversation (tests window reset to 300, scroll to bottom, fade-in)
  const [session, setSession] = useState<"stress" | "short">("stress")
  useLayoutEffect(() => {
    performance.measure("pi-long-transcript:render", { start: t0 })
    const raf = requestAnimationFrame(() => performance.mark("pi-long-transcript:frame"))
    return () => cancelAnimationFrame(raf)
  }, [t0])
  const dock = (
    <PiComposerDock variant={variant} state="S0" model={C_MODEL_LABEL} tray={[TRAY_CHANGES]} status={{ device: "MacBook Pro", branch: "main" }} />
  )
  const transcript = (
    <PiStaticProvider value={false}>
      <PiTranscript items={session === "stress" ? stress : CONVO_DONE} variant={variant} now={NOW} sessionKey={session} />
    </PiStaticProvider>
  )
  const switcher = (
    <button
      type="button"
      data-cw-id="dev-switch-session"
      onClick={() => setSession((s) => (s === "stress" ? "short" : "stress"))}
      className="absolute top-14 right-3 z-(--cw-pi-z-popover) h-11 rounded-(--cw-radius-button) border border-(--cw-border) bg-(--cw-surface) px-3 text-(length:--cw-text-sm) text-(--cw-text)"
    >
      Switch session (dev)
    </button>
  )
  return (
    <PiRoot viewport={viewport} theme={theme} keyboard={piScreen.keyboard}>
      {phone ? (
        <BPhoneChat roomId="r-s1" dock={dock}>
          {transcript}
        </BPhoneChat>
      ) : (
        <BDesktop roomId="r-s1" dock={dock}>
          {transcript}
        </BDesktop>
      )}
      {switcher}
    </PiRoot>
  )
}
