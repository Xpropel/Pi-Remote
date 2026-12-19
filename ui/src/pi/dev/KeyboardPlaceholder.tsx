import { createPortal } from "react-dom"
import { PI_KEYBOARD_H, PI_STAGE, type PiTheme, type PiStageSize } from "./registry"

/**
 * Neutral on-screen keyboard placeholder: only indicates the area covered by the keyboard without drawing keys (keyboard appearance unverified).
 * Portaled to body and anchored to the bottom of the stage in document coordinates (stage is at (0,0)), with the highest z-index so menus portaled from the screen are covered by it, just like on a real device.
 * Shared by the design screen stage (#/pi) and live stage (#/live, P5); moved out verbatim from PiStage.tsx before P5.
 */
export function KeyboardPlaceholder({ viewport, theme }: { viewport: PiStageSize; theme: PiTheme }) {
  const dark = theme === "dark"
  const stage = PI_STAGE[viewport]
  return createPortal(
    <div
      data-pi-keyboard-placeholder=""
      role="note"
      className="flex flex-col items-center justify-center gap-1 border-t border-dashed text-[13px] leading-[18px]"
      style={{
        position: "absolute",
        left: 0,
        top: stage.height - PI_KEYBOARD_H,
        width: stage.width,
        height: PI_KEYBOARD_H,
        boxSizing: "border-box",
        zIndex: 2147483647,
        fontFamily: "var(--cw-font-sans)",
        background: dark ? "#2c2c2e" : "#d1d4da",
        borderColor: dark ? "#5c5c60" : "#9a9ea6",
        color: dark ? "#b4b4b8" : "#45484d",
      }}
    >
      <span className="font-medium">On-screen keyboard placeholder</span>
      <span>Height ~{PI_KEYBOARD_H}px (inferred/estimated)</span>
    </div>,
    document.body,
  )
}
