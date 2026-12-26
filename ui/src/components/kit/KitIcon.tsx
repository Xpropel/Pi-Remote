import type { CSSProperties } from "react"
import type { LucideProps } from "lucide-react"
import { ICON, type IconComponent } from "./iconDefinitions"
import { cn } from "@/lib/utils"

export interface KitIconProps extends LucideProps {
  icon: IconComponent
}

/** Wrapper with default size/strokeWidth: <KitIcon icon={Cloud} size={14} className="text-(--cw-icon-muted)" /> */
export function KitIcon({ icon: C, size = ICON.size, strokeWidth = ICON.stroke, className, ...rest }: KitIconProps) {
  return <C aria-hidden size={size} strokeWidth={strokeWidth} className={cn("shrink-0", className)} {...rest} />
}

/**
 * Neutral placeholder for the Cursor logo (brief forbids copying the Cursor logo). Rounded square + diagonal slash, colored by currentColor.
 */
export function LogoPlaceholder({
  size = 16,
  className,
  style,
  title = "logo placeholder",
}: {
  size?: number
  className?: string
  style?: CSSProperties
  title?: string
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      className={cn("shrink-0", className)}
      style={style}
      role="img"
      aria-label={title}
      data-cw-placeholder="logo"
    >
      <rect x="3" y="3" width="18" height="18" rx="4" />
      <path d="M8 16 16 8" />
    </svg>
  )
}
