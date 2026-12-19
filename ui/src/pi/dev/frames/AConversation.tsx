import type { ReactNode } from "react"
import { CONVO_SHORT, NOW, TRAY_CHANGES } from "@/pi/dev/fixtures/gallery/b"
import { PiTranscript } from "@/components/pi/conversation/PiTranscript"
import { PiComposerDock, type PiComposerDockProps } from "@/components/pi/composer"
import { C_MODEL_LABEL } from "@/pi/dev/fixtures/gallery/c"
import type { PiItem } from "@/components/pi/shared"

/**
 * Main pane for current session (r-s1) in area a screens: PiTranscript from area b (CONVO_SHORT = final turn of r-s1) + PiComposerDock from area c.
 * Composes exports from other areas without duplicating them (design §6.6 rule 4).
 */
export interface ATranscriptProps {
  variant: "desktop" | "phone"
  items?: readonly PiItem[]
  topLine?: ReactNode
}

export function ATranscript({ variant, items = CONVO_SHORT, topLine }: ATranscriptProps) {
  return <PiTranscript items={items} variant={variant} now={NOW} topLine={topLine} />
}

export type ADockProps = Partial<Omit<PiComposerDockProps, "variant">> & { variant: "desktop" | "phone" }

/** Post-turn dock for r-s1: S0, tray with only "Changes +28 -9", footer "MacBook Pro · main" (matches b/conversation) */
export function ADock({ variant, ...overrides }: ADockProps) {
  return (
    <PiComposerDock
      variant={variant}
      state="S0"
      model={C_MODEL_LABEL}
      tray={[TRAY_CHANGES]}
      status={{ device: "MacBook Pro", branch: "main" }}
      {...overrides}
    />
  )
}
