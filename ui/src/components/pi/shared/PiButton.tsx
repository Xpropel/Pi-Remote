import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"
import { Button } from "@/components/kit"

export interface PiButtonProps extends ComponentProps<"button"> {
  /** primary = dark primary button (kit Button solid-black); outline = white subtle-border secondary action (kit Button outline, regular weight per dialog-usage) */
  kind?: "primary" | "outline"
  /** desktop = 32px height, radius --cw-radius-button; phone = 44px height (= --cw-pi-touch), radius 10. Default desktop */
  variant?: "desktop" | "phone"
}

/**
 * Rectangular button in dialog / sheet footers (PiDialog, PiSheet footer slot). kit Button size="lg" (32px height, 14px px) + variant solid-black / outline
 * (kit-requests pi c2; previously duplicated as COutlineButton / CPrimaryButton in area c). Shared across areas: phone 44px height, radius 10, font size tracks --cw-text-md
 * (desktop 13 / phone 15). Caller controls width (commonly flex-1 / w-full on phone).
 */
export function PiButton({ kind = "primary", variant = "desktop", className, type = "button", ...rest }: PiButtonProps) {
  const phone = variant === "phone"
  return (
    <Button
      variant={kind === "primary" ? "solid-black" : "outline"}
      size="lg"
      type={type}
      // P4.5: focus the primary button when a dialog opens with no input (piInitialFocusOf in PiDialog checks this attribute)
      data-pi-primary={kind === "primary" ? "" : undefined}
      className={cn(kind === "outline" && "font-normal", phone && "h-11 rounded-[10px]", className)}
      {...rest}
    />
  )
}
