import {
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { cn } from "@/lib/utils"
import { Button, GhostIconButton, type ButtonProps } from "@/components/kit"
import { Eye, Search, X } from "@/components/kit/icons"
import { usePiStatic } from "@/components/pi/shared/layers"
import { t } from "../../../i18n/index.ts"

/**
 * Lane a small primitives: buttons, inputs, and static screenshot anchor hooks. Built solely from kit components and --cw-* / --cw-pi-* tokens.
 */

/**
 * Login card button / input sizes: md = 32; field = 40 (desktop login card); lg = 48 (phone login card, design §3 login).
 * Dialog / sheet footer buttons use shared PiButton (unified geometry across all three lanes).
 */
export type AButtonScale = "md" | "field" | "lg"

const SCALE: Record<AButtonScale, string> = {
  md: "h-8 rounded-(--cw-radius-input) px-3 text-(length:--cw-text-md)",
  field: "h-10 rounded-(--cw-radius-input) px-4 text-(length:--cw-text-base)",
  lg: "h-12 rounded-[14px] px-4 text-[16px]",
}

export interface APrimaryButtonProps extends Omit<ButtonProps, "size" | "variant"> {
  scale?: AButtonScale
}

/** Solid black primary button (kit Button solid-black, scaled up). Disabled = --cw-primary-pending gray fill */
export function APrimaryButton({ scale = "md", className, ...rest }: APrimaryButtonProps) {
  return <Button variant="solid-black" className={cn(SCALE[scale], "font-medium", className)} {...rest} />
}

export interface ATextButtonProps extends ComponentProps<"button"> {
  /** default = secondary gray; link = link blue; danger = red (revoke, delete) */
  tone?: "default" | "link" | "danger"
  /** Phone: 44px hit height */
  touch?: boolean
}

/** Text button (no fill, light gray hover background) */
export function ATextButton({ tone = "default", touch = false, className, type = "button", ...rest }: ATextButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        "inline-flex shrink-0 items-center justify-center gap-1 rounded-(--cw-radius-button) px-1.5 whitespace-nowrap outline-none select-none hover:bg-(--cw-text)/5",
        // P5: disabled (e.g. "Regenerate" / "Revoke" without admin token) = muted text, no hover fill
        "disabled:pointer-events-none disabled:text-(--cw-text-4)",
        touch ? "h-11 px-2" : "h-7",
        tone === "danger" ? "text-(--cw-pi-error)" : tone === "link" ? "text-(--cw-link)" : "text-(--cw-pi-text-secondary)",
        className,
      )}
      {...rest}
    />
  )
}

export interface ATokenInputProps {
  /** Accessible name */
  label: string
  placeholder?: string
  /** Entered value (masked as dots) */
  value?: string
  scale?: AButtonScale
  className?: string
  /** P5 (interactive): controlled value change handler. Omitted = static (defaultValue, gallery screenshots) */
  onValueChange?: (value: string) => void
  autoFocus?: boolean
  /** Helper / error element ID below the input (aria-describedby) */
  describedBy?: string
  invalid?: boolean
  /** Eye button label (default "Show token"; pass admin-token label if needed) */
  revealLabel?: string
  /** Eye button label when plaintext is shown (defaults to matching revealLabel) */
  hideLabel?: string
  autoComplete?: string
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext */
  static?: boolean
}

/** Password-style input + trailing "Show" eye button (GhostIconButton). Phone font size 16px prevents iOS zoom on focus */
export function ATokenInput({
  label,
  placeholder,
  value = "",
  scale = "field",
  className,
  onValueChange,
  autoFocus,
  describedBy,
  invalid,
  revealLabel = t("Show token"),
  hideLabel,
  autoComplete = "current-password",
  static: staticProp,
}: ATokenInputProps) {
  const isStatic = usePiStatic(staticProp)
  const live = !isStatic && onValueChange != null
  // Interactive mode toggles plaintext / masked dots (pressed state = revealing)
  const [reveal, setReveal] = useState(false)
  const resolvedHideLabel = hideLabel ?? (revealLabel === t("Show token") ? t("Hide token") : t("Hide token"))
  return (
    <div
      data-pi-token-field=""
      className={cn(
        "flex min-w-0 items-center border border-solid border-(--cw-border) bg-(--cw-surface) pr-1 pl-3 focus-within:border-(--cw-pi-field-focus-border)",
        invalid && "border-(--cw-pi-error) focus-within:border-(--cw-pi-error)",
        SCALE[scale],
        "px-0 pr-1 pl-3",
        className,
      )}
    >
      <input
        type={live && reveal ? "text" : "password"}
        aria-label={label}
        placeholder={placeholder}
        {...(live
          ? {
              value,
              autoFocus,
              onChange: (event: ChangeEvent<HTMLInputElement>) => onValueChange(event.target.value),
              "aria-describedby": describedBy,
              "aria-invalid": invalid || undefined,
            }
          : { defaultValue: value })}
        autoComplete={autoComplete}
        spellCheck={false}
        className={cn(
          "h-full min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 [font-family:inherit] text-(--cw-text) outline-none placeholder:text-(--cw-text-4)",
          scale === "lg" ? "text-[16px]" : "text-(length:--cw-text-base)",
        )}
      />
      {/* Phone (48px field): 44x44 eye button (design §4.4; visual audit round 1 A1, previously 40) */}
      <GhostIconButton
        label={live && reveal ? resolvedHideLabel : revealLabel}
        icon={<Eye />}
        className={scale === "lg" ? "size-11 [&>svg]:size-5" : undefined}
        {...(live ? { onClick: () => setReveal((on) => !on), "aria-pressed": reveal } : {})}
      />
    </div>
  )
}

export interface ASearchFieldProps {
  value: string
  placeholder?: string
  variant: "desktop" | "phone"
  className?: string
  /** P4 (interactive): controlled value change handler. Omitted = static (defaultValue, gallery screenshots) */
  onValueChange?: (value: string) => void
  /** P4: click X (clears search, keeps focus in input) */
  onClear?: () => void
  /** P4: Esc inside input exits search (design C10). Calls preventDefault so shell Esc layers do not fire */
  onEscape?: () => void
  /** P4: focus input on mount (entering from Search row / phone search button) */
  autoFocus?: boolean
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext */
  static?: boolean
}

/** Search field (below left-rail entry row / phone top bar): magnifier + input + clear X. Darker border on focus (inferred) */
export function ASearchField({
  value,
  placeholder = t("Search sessions"),
  variant,
  className,
  onValueChange,
  onClear,
  onEscape,
  autoFocus,
  static: staticProp,
}: ASearchFieldProps) {
  const isStatic = usePiStatic(staticProp)
  const live = !isStatic && onValueChange != null
  const inputRef = useRef<HTMLInputElement>(null)
  const phone = variant === "phone"
  return (
    <div
      data-pi-search-field=""
      className={cn(
        "flex min-w-0 items-center gap-2 border border-solid border-(--cw-border-strong) bg-(--cw-surface) focus-within:border-(--cw-pi-field-focus-border)",
        // Phone height --cw-pi-field-h (44px; visual audit round 1 A3, previously 40)
        phone ? "h-(--cw-pi-field-h) flex-1 rounded-[10px] pr-1 pl-3" : "h-8 rounded-(--cw-radius-input) pr-1 pl-2.5",
        className,
      )}
    >
      <Search aria-hidden size={phone ? 17 : 14} strokeWidth={1.5} className="shrink-0 text-(--cw-text-3)" />
      <input
        ref={inputRef}
        type="search"
        aria-label={t("Search sessions")}
        placeholder={placeholder}
        {...(live
          ? {
              value,
              autoFocus,
              onChange: (event: ChangeEvent<HTMLInputElement>) => onValueChange(event.target.value),
              onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => {
                // Default Esc on search input clears it; override to exit search (stop before shell Esc layers)
                if (event.key !== "Escape" || !onEscape || event.nativeEvent.isComposing) return
                event.preventDefault()
                onEscape()
              },
            }
          : { defaultValue: value })}
        spellCheck={false}
        className={cn(
          "min-w-0 flex-1 appearance-none border-0 bg-transparent p-0 [font-family:inherit] text-(--cw-text) outline-none placeholder:text-(--cw-text-4) [&::-webkit-search-cancel-button]:hidden",
          // Phone: input covers top/bottom 1px border so hit height = full 44px field height
          phone ? "-my-px h-[calc(100%+2px)] text-[16px]" : "h-full text-(length:--cw-text-md)",
        )}
      />
      {/* Phone: keep 36px circle visual, expand hit area to 44x44 via ::after (A3) */}
      <GhostIconButton
        size="sm"
        label={t("Clear search")}
        icon={<X />}
        onClick={
          live && onClear
            ? () => {
                onClear()
                inputRef.current?.focus()
              }
            : undefined
        }
        className={phone ? "relative size-9 rounded-full after:absolute after:-inset-1 after:content-[''] [&>svg]:size-4" : undefined}
      />
    </div>
  )
}

export interface AAnchoredProps {
  /** Anchor selector (queried within the same PiRoot) */
  selector: string
  /** Compute overlay top-left corner from anchor rect (relative to this layer covering parent) */
  place: (rect: AAnchorRect) => { left: number; top: number }
  children: ReactNode
}

/**
 * Anchored overlay for static screenshots (context menu, hover card): fills parent without intercepting pointers, measures anchor, places children at place().
 * Replaced by Radix positioning (e.g. MenuSurface kind="context") in the live app.
 */
export function AAnchored({ selector, place, children }: AAnchoredProps) {
  const ref = useRef<HTMLDivElement>(null)
  const rect = useAnchorRect(ref, selector)
  const pos = rect ? place(rect) : null
  return (
    <div ref={ref} data-pi-anchored={selector} className="pointer-events-none absolute inset-0">
      {pos && (
        <div className="pointer-events-auto absolute" style={{ left: pos.left, top: pos.top }}>
          {children}
        </div>
      )}
    </div>
  )
}

/** Small section label (group heading inside menus / dialogs / sheets) */
export function ASectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)", className)}>{children}</div>
  )
}

export interface AAnchorRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Static screenshot overlay positioning: measures the element matching selector inside PiRoot relative to container (fixed row heights unaffected by fonts).
 * Remeasures when container resizes.
 */
export function useAnchorRect(containerRef: RefObject<HTMLElement | null>, selector: string): AAnchorRect | null {
  const [rect, setRect] = useState<AAnchorRect | null>(null)
  useLayoutEffect(() => {
    const box = containerRef.current
    if (!box) return
    const scope: ParentNode = box.closest("[data-pi-root]") ?? document
    const measure = () => {
      const el = scope.querySelector(selector)
      if (!el) return
      const a = el.getBoundingClientRect()
      const b = box.getBoundingClientRect()
      setRect((prev) => {
        const next = { left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height }
        if (prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height) return prev
        return next
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [containerRef, selector])
  return rect
}
