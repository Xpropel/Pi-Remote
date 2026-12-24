import type { FocusEvent, ReactNode } from "react"
import { cn } from "@/lib/utils"
import { GhostIconButton, TitleBar } from "@/components/kit"
import { ChevronLeft, Ellipsis, PanelRight, Plus, Search, SquareTerminal } from "@/components/kit/icons"
import { PiEncryptionIcon } from "./PiEncryptionIcon"
import { PiIconButton, PiMark, PiPlatformIcon } from "./PiMark"
import { usePiControllableOpen, usePiLayer, usePiStatic } from "./layers"
import type { SessionEncryption } from "@/relay/devices"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiTopBarProps {
  /**
   * desktop: main top bar 44px (kit TitleBar variant=main); phone-list: list page (PiMark + Pi-Remote, search / new on right);
   * phone-chat: chat page (< back + count, centered title + device icon, ...); phone-page: pushed page (< + page title).
   */
  variant: "desktop" | "phone-list" | "phone-chat" | "phone-page"
  /** Session title / page name (phone-page may pass nodes such as TextSelector) */
  title?: ReactNode
  /** Small device icon after title (Device.platform) */
  platform?: string
  /** desktop / phone-chat: encryption state of the open session; null or omitted = not known, nothing shown */
  encryption?: SessionEncryption | null
  /** phone-chat: blue count beside back button (other sessions needing attention); 0 or omitted = hidden */
  backCount?: number
  /** desktop: title hover card (PiSessionInfoCard) */
  hoverCard?: ReactNode
  /** desktop: hover card open state. Static = statically open (session-info screen); interactive = controlled if provided, else Radix HoverCard hover */
  hoverCardOpen?: boolean
  /** desktop: hover card open change callback (interactive) */
  onHoverCardOpenChange?: (open: boolean) => void
  /** desktop: right pane open (split button pressed state) */
  paneOpen?: boolean
  /** desktop: toggle split pane (= Cmd+.) */
  onTogglePane?: () => void
  /** Right-side actions, replacing default buttons */
  actions?: ReactNode
  /** desktop: false omits right-side action slot (empty top bar with no session; kit TitleBar showActions) */
  showActions?: boolean
  /** phone-list: replace entire bar with search input (session-search screen) */
  search?: ReactNode
  /** phone-list: search / new session handlers */
  onSearch?: () => void
  onNewSession?: () => void
  /** phone-chat / phone-page: back button click */
  onBack?: () => void
  /** phone-chat: title click (opens session info sheet, design B06). Renders title as a button in interactive mode */
  onTitleClick?: () => void
  /** phone-chat: open panels and tools (Shell / Terminal / Changes / Files) */
  onOpenPane?: () => void
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext */
  static?: boolean
  className?: string
}

/**
 * Back button for phone-chat / phone-page: ‹ + optional blue count, 48px hit height.
 * Count is folded into the accessible label (design §4.7): phone-chat "Back to session list, 3 sessions need attention"; phone-page "Back".
 */
function BackButton({ count, toList = false, onClick }: { count?: number; toList?: boolean; onClick?: () => void }) {
  return (
    <button
      type="button"
      aria-label={toList ? (count ? tpl`Back to session list, ${count} sessions need attention` : t("Back to session list")) : t("Back")}
      data-pi-back=""
      onClick={onClick}
      className="inline-flex h-12 min-w-12 shrink-0 items-center rounded-full pr-2 pl-1.5 text-(--cw-text) outline-none select-none"
    >
      <ChevronLeft aria-hidden size={26} strokeWidth={2} />
      {count ? (
        <span data-pi-back-count="" className="-ml-0.5 text-[16px] leading-5 font-medium text-(--cw-pi-attention-text) tabular-nums">
          {count}
        </span>
      ) : null}
    </button>
  )
}

/**
 * Adds focus fallback attributes to the title in interactive mode (design §4.7: when a dialog/sheet trigger vanishes, focus returns to top bar title).
 * tabIndex -1 allows programmatic focus without entering Tab order. Omitted in static mode so DOM matches the frozen version.
 */
function fallbackProps(interactive: boolean) {
  return interactive
    ? {
        "data-pi-focus-fallback": "",
        tabIndex: -1,
        // Avoid popping the title hover card when focus returns here (dialog closed and trigger gone): Radix HoverCard.Trigger skips prevented events
        onFocus: (event: FocusEvent) => event.preventDefault(),
      }
    : {}
}

/**
 * Top bar (design §6.3). Desktop uses kit TitleBar (title capsule + hover card + ... / split pane), height 44px;
 * three phone variants compose from kit GhostIconButton (48x48 hit target, design §4.4).
 * Interactive (P4.1): desktop title hover card uses TitleBar's Radix HoverCard (registered as overlay layer, Esc closes via Radix); phone title click calls onTitleClick.
 */
export function PiTopBar({
  variant,
  title,
  platform,
  encryption,
  backCount,
  hoverCard,
  hoverCardOpen,
  onHoverCardOpenChange,
  paneOpen,
  onTogglePane,
  actions,
  showActions = true,
  search,
  onSearch,
  onNewSession,
  onBack,
  onTitleClick,
  onOpenPane,
  static: staticProp,
  className,
}: PiTopBarProps) {
  const isStatic = usePiStatic(staticProp)
  const interactive = !isStatic
  const [cardOpen, setCardOpen] = usePiControllableOpen(hoverCardOpen, onHoverCardOpenChange)
  usePiLayer(interactive && hoverCard != null && cardOpen, "overlay", () => setCardOpen(false))

  if (variant === "desktop") {
    const titleNode =
      title != null ? (
        <span className="inline-flex min-w-0 items-center" {...fallbackProps(interactive)}>
          <span className="min-w-0 truncate">{title}</span>
          {platform && <PiPlatformIcon platform={platform} size={14} className="ml-[9px]" />}
          {encryption && <PiEncryptionIcon state={encryption} className="ml-[7px]" />}
        </span>
      ) : undefined
    return (
      <TitleBar
        data-pi-topbar="desktop"
        variant="main"
        title={titleNode}
        titleMaxWidth={560}
        hoverCard={hoverCard}
        {...(isStatic ? { hoverCardOpen } : { hoverCardOpen: cardOpen, onHoverCardOpenChange: setCardOpen })}
        // Hover card sits 6px from title (design §3.3 session-info; kit default 10, kit-requests pi a3)
        hoverCardOffset={6}
        showActions={showActions}
        actions={
          actions ?? (
            <>
              <GhostIconButton label={t("Session menu")} title={t("Session menu")} icon={<Ellipsis />} />
              <GhostIconButton
                data-pi-pane-toggle=""
                label={t("Right panel")}
                title={t("Right panel")}
                icon={<PanelRight />}
                forced={paneOpen ? "pressed" : undefined}
                onClick={onTogglePane}
                aria-pressed={interactive ? !!paneOpen : undefined}
              />
            </>
          )
        }
        className={cn("h-(--cw-pi-topbar-h) pb-0", className)}
      />
    )
  }

  const bar = "relative flex h-(--cw-pi-topbar-h-phone) shrink-0 items-center"

  if (variant === "phone-list") {
    if (search != null) {
      return (
        <div data-pi-topbar="phone-search" className={cn(bar, "gap-2 pr-2 pl-4", className)}>
          {search}
        </div>
      )
    }
    return (
      <div data-pi-topbar="phone-list" className={cn(bar, "pr-1 pl-4", className)}>
        <PiMark size={22} />
        <span className="ml-2.5 text-[17px] leading-[22px] font-semibold text-(--cw-text)" {...fallbackProps(interactive)}>
          Pi-Remote
        </span>
        <span className="ml-auto flex items-center">
          {actions ?? (
            <>
              <PiIconButton label={t("Search sessions")} icon={<Search />} onClick={onSearch} />
              <PiIconButton label={t("New session")} icon={<Plus />} onClick={onNewSession} />
            </>
          )}
        </span>
      </div>
    )
  }

  if (variant === "phone-chat") {
    const titleClass = "min-w-0 truncate text-[17px] leading-[22px] font-semibold text-(--cw-text)"
    return (
      <div data-pi-topbar="phone-chat" className={cn(bar, "grid grid-cols-[92px_minmax(0,1fr)_92px] px-1", className)}>
        <span className="flex items-center">
          <BackButton count={backCount} toList onClick={onBack} />
        </span>
        <span className="flex min-w-0 items-center justify-center">
          {interactive && onTitleClick ? (
            // Title tap opens session info sheet (design B06); button is programmatically focusable, so fallback attribute lives directly on it.
            // Hit height 44px (design §4.4): h-11 vertically centered matches static text position; truncation lives on the inner span
            <button
              type="button"
              aria-haspopup="dialog"
              data-pi-focus-fallback=""
              onClick={onTitleClick}
              className="inline-flex h-11 min-w-0 items-center text-[17px] leading-[22px] font-semibold text-(--cw-text) outline-none select-none"
            >
              <span className="min-w-0 truncate">{title}</span>
            </button>
          ) : (
            <span className={titleClass} {...fallbackProps(interactive)}>
              {title}
            </span>
          )}
          {platform && <PiPlatformIcon platform={platform} size={15} className="ml-1.5 text-(--cw-pi-text-secondary)" />}
          {encryption && <PiEncryptionIcon state={encryption} size={15} className="ml-1.5" />}
        </span>
        <span className="flex items-center justify-end">
          {actions ?? (
            <>
              {onOpenPane && (
                <PiIconButton
                  data-cw-id="pi-topbar-pane"
                  label={t("Panels & tools")}
                  title={t("Open Shell / Changes / Files")}
                  icon={<SquareTerminal />}
                  onClick={onOpenPane}
                />
              )}
              <PiIconButton label={t("Session menu")} icon={<Ellipsis />} />
            </>
          )}
        </span>
      </div>
    )
  }

  return (
    <div data-pi-topbar="phone-page" className={cn(bar, "pr-1 pl-1", className)}>
      <BackButton onClick={onBack} />
      <span className="min-w-0 flex-1 truncate text-[17px] leading-[22px] font-semibold text-(--cw-text)" {...fallbackProps(interactive)}>
        {title}
      </span>
      {actions != null && <span className="ml-auto flex items-center">{actions}</span>}
    </div>
  )
}
