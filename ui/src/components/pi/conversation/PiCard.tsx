import { ChevronDown } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { ROW_HL_HOVER } from "./styles"

/**
 * Shared geometry for stream cards (diff card, terminal card, code block); change once to update all:
 * - Frame: radius --cw-radius-card, 1px --cw-border, --cw-surface bg, no shadow; 10px vertical gap (same tier as tables and images).
 * - Header: desktop 31px + 1px divider = 32px (kit InlineDiffCard measured), phone 36px (clickable terminal card header 44px);
 *   left 10 → 14px icon → 8 → title, aligning all card titles at left edge 32.
 * - Collapsed: show whole lines plus CARD_PEEK fading into card bg; expand chevron sits in its own footer strip (PiCardFoot), never over code.
 */
export const CARD = "relative w-full min-w-0 overflow-hidden rounded-(--cw-radius-card) border border-(--cw-border) bg-(--cw-surface)"
/** Card vertical margin 10px (kit measured card gap, = STREAM_CARD_GAP and prose tables) */
export const CARD_GAP = "my-(--cw-space-2-5)"
export const CARD_HEAD =
  "flex min-w-0 items-center gap-2 pr-2 pl-2.5 font-(family-name:--cw-font-sans) text-(length:--cw-text-base) leading-(--cw-leading-tight) whitespace-nowrap"
export const CARD_HEAD_H = "h-[31px]"
export const CARD_HEAD_H_PHONE = "h-9"
export const CARD_TERMINAL_HEAD_H = "h-[26px]"
export const CARD_DIVIDER = "border-b border-(--cw-divider)"
/** Card header icon and expand chevron size */
export const CARD_ICON = 14
/** Extra height revealed below the last full line when collapsed (CSS px) */
export const CARD_PEEK = 10
/** Full-edge button along card border: inset focus ring 2px so overflow-hidden does not clip it (global focus ring is outside @layer, hence !) */
export const INSET_FOCUS = "focus-visible:outline-offset-[-2px]!"

/** Expand / collapse chevron: 14px, 1.5 stroke, --cw-text-3; rotates to › when collapsed (when rotate=false, down when collapsed, up when expanded, for footer strip) */
export function PiDisclosure({ open, sideways = true, className }: { open: boolean; sideways?: boolean; className?: string }) {
  return (
    <ChevronDown
      aria-hidden
      size={CARD_ICON}
      strokeWidth={1.5}
      className={cn(
        "shrink-0 text-(--cw-text-3) transition-transform duration-(--pi-motion-in) ease-(--pi-ease-out)",
        sideways ? !open && "-rotate-90" : open && "rotate-180",
        className,
      )}
    />
  )
}

/** Fade at bottom of collapsed content: covers only the peek strip, leaving the last full line unobstructed; starts semi-transparent so peeking glyph tops read as a soft shadow */
export function PiCardPeekFade() {
  return (
    <div
      aria-hidden
      data-pi-part="card-fade"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-[10px] bg-linear-to-b from-(--cw-surface)/50 to-(--cw-surface)"
    />
  )
}

/** Phone ([data-pi-layout=phone]): 32px footer expand strip, hit area expanded upward to 44px (over the fade strip, unclipped inside card) */
const FOOT_PHONE =
  "in-data-[pi-layout=phone]:h-8 in-data-[pi-layout=phone]:after:absolute in-data-[pi-layout=phone]:after:inset-x-0 in-data-[pi-layout=phone]:after:bottom-0 in-data-[pi-layout=phone]:after:h-11 in-data-[pi-layout=phone]:after:content-['']"

/** Card footer expand strip: whole strip clickable, centered chevron (down collapsed, up expanded). Desktop 24px, phone see FOOT_PHONE */
export function PiCardFoot({ open, onToggle, label }: { open: boolean; onToggle?: () => void; label: string }) {
  return (
    <button
      type="button"
      data-pi-part="card-foot"
      aria-expanded={open}
      aria-label={label}
      onClick={onToggle}
      className={cn("group/foot relative flex h-6 w-full items-center justify-center", ROW_HL_HOVER, INSET_FOCUS, FOOT_PHONE)}
    >
      <PiDisclosure open={open} sideways={false} className="group-hover/foot:text-(--cw-text-2)" />
    </button>
  )
}
