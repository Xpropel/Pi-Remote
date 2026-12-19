import { useEffect, useRef, useState, type ReactNode } from "react"
import { PiMenu } from "@/components/pi/shared"
import { FilterIcon, GearIcon, ServerIcon } from "./icons"
import { t, tpl } from "../../../i18n/index.ts"

/**
 * Display options button (filter / group / theme): opens above the button, left edge aligned to sidebar left + 8 (matches gallery c/quick-settings).
 * Offset is measured from the button's position in the sidebar on open; button stays pressed while open.
 */
function OptionsButton({ menu, pressed }: { menu: ReactNode; pressed?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  // Mount menu content only while open (contains a 1s ticking clock); keep mounted until exit animation finishes
  const [mounted, setMounted] = useState(false)
  const [alignOffset, setAlignOffset] = useState(0)
  useEffect(() => {
    if (open || !mounted) return
    const timer = window.setTimeout(() => setMounted(false), 200)
    return () => window.clearTimeout(timer)
  }, [open, mounted])
  return (
    <PiMenu
      side="top"
      align="start"
      sideOffset={6}
      alignOffset={alignOffset}
      onOpenChange={(next) => {
        const el = ref.current
        const bar = el?.closest("[data-pi-sidebar]")?.getBoundingClientRect()
        if (next && el && bar) setAlignOffset(bar.left + 8 - el.getBoundingClientRect().left)
        if (next) setMounted(true)
        setOpen(next)
      }}
      trigger={
        <button
          ref={ref}
          type="button"
          className="sb-iconbtn sb-iconbtn-weak sb-identity-options"
          data-pressed={open || pressed ? "" : undefined}
          aria-label={t("Display options")}
          title={t("Display options")}
        >
          <FilterIcon size={16} />
        </button>
      }
    >
      {mounted ? menu : null}
    </PiMenu>
  )
}

/** P11-SIDE-11: bottom identity row (relay server name + display options + right-aligned gear); serverName derived by host/model. Collapses to gear only in narrow rail. */
export function SidebarIdentity({
  serverName,
  serverUrl,
  online,
  settingsShortcut,
  onSettings,
  optionsMenu,
  optionsPressed,
}: {
  serverName: string
  serverUrl?: string
  online: boolean
  settingsShortcut?: string
  onSettings: () => void
  /** Display options menu content (button hidden if omitted) */
  optionsMenu?: ReactNode
  /** Static visual match: display options menu open */
  optionsPressed?: boolean
}) {
  return (
    <div className="sb-identity" data-p11-surface="P11-SIDE-11">
      <div className="sb-identity-row">
        <span className="sb-identity-tile" data-online={online ? "" : undefined} aria-hidden>
          <ServerIcon />
        </span>
        <span className="sb-identity-name" title={serverUrl || serverName}>{serverName}</span>
        {online ? null : <span className="sb-identity-state">{t("Not connected")}</span>}
        {optionsMenu != null ? <OptionsButton menu={optionsMenu} pressed={optionsPressed} /> : null}
        <button
          type="button"
          className="sb-iconbtn sb-iconbtn-weak sb-identity-gear"
          aria-label={t("Settings")}
          title={settingsShortcut ? tpl`Settings (${settingsShortcut})` : t("Settings")}
          onClick={onSettings}
        >
          <GearIcon size={16} />
        </button>
      </div>
    </div>
  )
}
