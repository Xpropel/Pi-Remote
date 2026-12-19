import type { ComponentProps, MouseEvent, ReactNode } from "react"
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import type { Forced } from "@/components/kit/types"
import { Check, ChevronRight } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { KbdHint } from "../controls/KbdHint"
import { MENU_ROW_HL, MENU_ROW_HL_DATA, MENU_ROW_HL_HOVER, useMenuContext, type MenuKind } from "./MenuSurface"

export interface MenuItemProps extends Omit<ComponentProps<"div">, "onSelect"> {
  /** Leading icon (16px box, stroke 1.5, --cw-icon-fg). Multi-select rows may pass <><Checkbox variant="menu" /><Folder /></>. */
  icon?: ReactNode
  /** Inline secondary text after the main label (11px --cw-text-3, e.g. ModelMenu "Efficiency", "Medium 1M"). */
  detail?: ReactNode
  /** Second-line subtitle (12px --cw-text-3, left-aligned with main label, e.g. "anysphere/cursor-sh-landing" under Cloud submenu #5). */
  subtitle?: ReactNode
  /** Trailing shortcut hint, e.g. '⌘D', '⇧⌘E' (12px). */
  shortcut?: string
  /** Trailing custom slot: count "0", Switch, "↺ Edit", etc. (default 13px --cw-text-2). */
  trailing?: ReactNode
  /** Trailing checkmark (selection uses a plain check only, no background change or bold, #17). */
  checked?: boolean
  /** Trailing chevron (added automatically by Submenu triggers). */
  chevron?: boolean
  /** Statically forced highlight (frame state). Automatically yields to live highlight once pointer or keyboard moves in this card. */
  highlighted?: boolean
  /** Equivalent to highlighted (menu hover = highlight). */
  forced?: Forced
  /** Muted item: both text and icon use --cw-text-4 (#18 No Repo / New Folder); still clickable. */
  weak?: boolean
  disabled?: boolean
  /** md = row height --cw-menu-row-h (26) + 13px (default); lg = --cw-popover-row-h (28) + 14px (#20 zoomed frame). */
  size?: "md" | "lg"
  /** Plain text used by Radix typeahead. */
  textValue?: string
  /** Selected (click / Enter). In Radix mode, event.preventDefault() keeps the menu open. */
  onSelect?: (event: Event) => void
}

interface RowClassOptions {
  kind: MenuKind
  size?: "md" | "lg"
  weak?: boolean
  dim: boolean
  forcedOn: boolean
  twoLine: boolean
}

/** Menu row styling (shared by MenuItem and Submenu trigger). */
export function menuItemClass({ kind, size = "md", weak, dim, forcedOn, twoLine }: RowClassOptions): string {
  const dimmed = dim && !weak
  return cn(
    "group/menu-item relative flex w-full min-w-0 shrink-0 cursor-default items-center gap-2 rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left outline-none select-none",
    size === "lg"
      ? "min-h-(--cw-popover-row-h) text-(length:--cw-text-base)"
      : "min-h-(--cw-menu-row-h) text-(length:--cw-text-md)",
    "leading-(--cw-leading-tight)",
    twoLine && "items-start py-1",
    weak ? "text-(--cw-text-4)" : dimmed ? "text-(--cw-text-2)" : "text-(--cw-text)",
    // Highlight: Radix data-highlighted, open submenu data-state=open, static :hover, and forced frame state.
    MENU_ROW_HL_DATA,
    kind === "static" && MENU_ROW_HL_HOVER,
    forcedOn && MENU_ROW_HL,
    dimmed && "data-[highlighted]:text-(--cw-text) data-[state=open]:text-(--cw-text)",
    dimmed && kind === "static" && "hover:text-(--cw-text)",
    dimmed && forcedOn && "text-(--cw-text)",
    "data-[disabled]:pointer-events-none data-[disabled]:text-(--cw-text-4)",
  )
}

interface MenuItemContentProps {
  icon?: ReactNode
  label?: ReactNode
  detail?: ReactNode
  subtitle?: ReactNode
  shortcut?: string
  trailing?: ReactNode
  checked?: boolean
  chevron?: boolean
  weak?: boolean
  dim: boolean
  forcedOn: boolean
}

/** Internal menu row layout (shared by MenuItem and Submenu trigger). */
export function MenuItemContent({
  icon,
  label,
  detail,
  subtitle,
  shortcut,
  trailing,
  checked,
  chevron,
  weak,
  dim,
  forcedOn,
}: MenuItemContentProps) {
  const dimmed = dim && !weak && !forcedOn
  const hasTrailing = trailing != null || !!shortcut || !!checked || !!chevron
  return (
    <>
      {icon != null && (
        <span
          data-slot="menu-item-icon"
          className={cn(
            "flex h-(--cw-leading-tight) min-w-4 shrink-0 items-center justify-center gap-2 [&>svg]:size-(--cw-icon-size) [&>svg]:stroke-[1.5]",
            weak
              ? "text-(--cw-text-4)"
              : dimmed
                ? "text-(--cw-text-4) group-data-[highlighted]/menu-item:text-(--cw-icon-fg) group-data-[state=open]/menu-item:text-(--cw-icon-fg)"
                : "text-(--cw-icon-fg)",
          )}
        >
          {icon}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-1">
          <span data-slot="menu-item-label" className="min-w-0 truncate">
            {label}
          </span>
          {detail != null && (
            <span
              data-slot="menu-item-detail"
              className="shrink-0 truncate text-(length:--cw-text-xs) text-(--cw-text-3)"
            >
              {detail}
            </span>
          )}
        </span>
        {subtitle != null && (
          <span
            data-slot="menu-item-subtitle"
            className="truncate text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-text-3)"
          >
            {subtitle}
          </span>
        )}
      </span>
      {hasTrailing && (
        <span
          data-slot="menu-item-trailing"
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1.5 pl-2 text-(--cw-text-2)",
            subtitle != null && "h-(--cw-leading-tight)",
          )}
        >
          {trailing}
          {shortcut && <KbdHint keys={shortcut} size="sm" tone="muted" />}
          {checked && (
            <Check aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" />
          )}
          {chevron && (
            <ChevronRight aria-hidden strokeWidth={1.5} className="size-(--cw-icon-size-sm) text-(--cw-icon-fg)" />
          )}
        </span>
      )}
    </>
  )
}

/**
 * Menu item: icon + label (+ inline detail / subtitle) + trailing (shortcut / check / chevron / custom).
 * Enclosing MenuSurface `kind` decides whether it renders a Radix Item or a plain div.
 */
export function MenuItem({
  icon,
  detail,
  subtitle,
  shortcut,
  trailing,
  checked,
  chevron,
  highlighted,
  forced,
  weak,
  disabled,
  size,
  textValue,
  onSelect,
  className,
  children,
  onClick,
  ...rest
}: MenuItemProps) {
  const { kind, dim, interacted } = useMenuContext()
  const forcedOn = (!!highlighted || forced != null) && !interacted
  const cls = cn(menuItemClass({ kind, size, weak, dim, forcedOn, twoLine: subtitle != null }), className)
  const data = {
    "data-slot": "menu-item",
    "data-forced": forcedOn ? "hover" : undefined,
    "data-weak": weak ? "" : undefined,
    "data-checked": checked ? "" : undefined,
  }
  const content = (
    <MenuItemContent
      icon={icon}
      label={children}
      detail={detail}
      subtitle={subtitle}
      shortcut={shortcut}
      trailing={trailing}
      checked={checked}
      chevron={chevron}
      weak={weak}
      dim={dim}
      forcedOn={forcedOn}
    />
  )

  if (kind === "dropdown") {
    return (
      <DropdownMenuPrimitive.Item
        {...data}
        disabled={disabled}
        textValue={textValue}
        onSelect={onSelect}
        onClick={onClick}
        className={cls}
        {...rest}
      >
        {content}
      </DropdownMenuPrimitive.Item>
    )
  }
  if (kind === "context") {
    return (
      <ContextMenuPrimitive.Item
        {...data}
        disabled={disabled}
        textValue={textValue}
        onSelect={onSelect}
        onClick={onClick}
        className={cls}
        {...rest}
      >
        {content}
      </ContextMenuPrimitive.Item>
    )
  }
  return (
    <div
      role="menuitem"
      tabIndex={disabled ? undefined : -1}
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "" : undefined}
      {...data}
      className={cls}
      onClick={(event: MouseEvent<HTMLDivElement>) => {
        onClick?.(event)
        if (!disabled) onSelect?.(event.nativeEvent)
      }}
      {...rest}
    >
      {content}
    </div>
  )
}
