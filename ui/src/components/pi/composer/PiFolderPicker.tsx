import { useRef, useState, type ComponentProps, type ReactNode } from "react"
import { MENU_DIVIDER_BG, MENU_DIVIDER_BORDER, MenuItem, MenuLabel, MenuSearch, MenuSeparator, MenuSurface, Submenu } from "@/components/kit"
import { Check, ChevronLeft, ChevronRight, Folder, FolderOpen, Search } from "@/components/kit/icons"
import { PiPlatformIcon } from "@/components/pi/shared"
import { usePiMenuSurface, usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { filterFolders } from "@/pi/model/folderBrowser"
import { homeShort } from "@/pi/model/newSession"
import { usePiMenuClose } from "./menuClose"
import { PiSheetSearch } from "./PiSheetSearch"
import { C_SECONDARY, ROW_FOCUS, type CVariant } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiFolderPickerProps extends Omit<ComponentProps<"div">, "children" | "onSelect"> {
  variant: CVariant
  /** Workspace row phrasing: "on this Mac" / "on MacBook Pro" (newSession.deviceScopeLabel) */
  scopeLabel: string
  /** Device platform (darwin / macos / win32 / windows / linux...): workspace row icon + submenu search placeholder */
  platform: string
  /** Folders recently used on this device (full paths, ordered by session updatedAt) */
  recent: string[]
  /** Submenu folder list: allowlisted dirs + recent dirs, deduplicated (folderBrowser.knownFoldersOf) */
  knownFolders: string[]
  /** Whether the folder browser can open (device online, attach supports fs.browse, browseRoots non-empty) */
  canBrowse: boolean
  /** Reason "Open folder..." is disabled when canBrowse=false (three messages from spec §5.1-6) */
  browseReason?: string | null
  /** Display helper: shorten browse root prefix to "~/" (device.browseRoots); shows full path if omitted */
  homeRoots?: string[]
  /** Currently selected folder (full path); checked in "Recent" group */
  value?: string
  /** true = static mode; defaults to PiStaticContext */
  static?: boolean
  /** Select a folder (full path). Desktop menu dismisses itself; host dismisses mobile sheet (PiMenuCloseContext) */
  onSelect?: (path: string) => void
  /** "Open folder...": host opens PiFolderBrowser */
  onBrowse?: () => void
  /** Report input changes from both search fields (does not affect local filtering; reserved for telemetry/assertions) */
  onSearch?: (query: string) => void
  /** Static mode: expand desktop submenu / start mobile sheet on page 2 by default (for gallery screenshots) */
  initialPage?: "root" | "folders"
}

/** Friendly platform name (for submenu search placeholder "Search this Mac..."; falls back to "this device") */
function platformScopeName(platform: string): string {
  const key = (platform || "").trim().toLowerCase()
  if (key === "macos" || key === "darwin" || key === "mac") return "Mac"
  if (key === "windows" || key === "win32" || key === "win") return "Windows"
  if (key === "linux") return "Linux"
  return t("Device")
}

const PHONE_ROW = cn("flex min-h-[52px] w-full items-center gap-3 border-b border-solid px-1 text-left last:border-b-0", MENU_DIVIDER_BORDER, ROW_FOCUS)
const PHONE_DIVIDER = cn("my-2 h-px shrink-0", MENU_DIVIDER_BG)
const GROUP_LABEL = "pt-1 pb-1 text-[13px] leading-[18px]"
const EMPTY_NOTE = "px-2 py-1.5 text-(length:--cw-text-sm) leading-(--cw-leading-sm)"

/**
 * Folder picker (P9 C, spec §5.1-2 / §5.5): pick device first, then list only that device's folders -- two levels, never mixed.
 * Top level = search "Search folders..." -> "Recent" (recent dirs on this device, "~/" prefix, current checked) -> divider ->
 * "Workspace" row (platform icon + scopeLabel, opens submenu).
 * Submenu = search "Search this Mac..." -> folder list (allowlisted + recent, deduped) -> divider -> "Open folder..."
 * (FolderOpen; disabled with reason underneath when canBrowse=false).
 * compose from kit: MenuSurface / MenuSearch / MenuLabel / MenuItem / MenuSeparator / Submenu, modeled on replica kit RepoPicker (fig 18).
 * Supports interactive/static desktop menu modes; mobile drills page-by-page inside PiSheet with a back arrow and 52px rows.
 */
export function PiFolderPicker(props: PiFolderPickerProps) {
  const {
    variant,
    scopeLabel,
    platform,
    recent,
    knownFolders,
    canBrowse,
    browseReason,
    homeRoots,
    value,
    static: staticProp,
    onSelect,
    onBrowse,
    onSearch,
    initialPage,
    className,
    ...rest
  } = props
  const isStatic = usePiStatic(staticProp)
  // Desktop menu behavior layer (static / Radix dropdown); unused in mobile sheet, called before early returns
  const menuSurface = usePiMenuSurface()
  const close = usePiMenuClose()
  const scopeName = platformScopeName(platform)
  const searchPlaceholder = tpl`Search this ${scopeName}…`
  const [query, setQuery] = useState("")
  const [subQuery, setSubQuery] = useState("")
  const [page, setPage] = useState<"root" | "folders">(initialPage === "folders" ? "folders" : "root")
  const searchRef = useRef<HTMLInputElement>(null)
  const display = (path: string) => homeRoots && homeRoots.length > 1 ? path : homeShort(path, homeRoots, platform)
  const pick = (path: string) => {
    onSelect?.(path)
    close?.()
  }
  const browse = () => {
    onBrowse?.()
    close?.()
  }
  const changeQuery = (next: string) => {
    setQuery(next)
    onSearch?.(next)
  }
  const changeSubQuery = (next: string) => {
    setSubQuery(next)
    onSearch?.(next)
  }
  const recentShown = filterFolders(query, recent)
  const knownShown = filterFolders(subQuery, knownFolders)
  const emptyRecent = query.trim() ? t("No matching folders") : t("No folders have been used on this device yet")
  const emptyKnown = subQuery.trim() ? t("No matching folders") : t("No known folders on this device")

  /**
   * Desktop: MenuSurface (static div or Radix dropdown determined by parent MenuSurface) + Submenu attached to "Workspace" row.
   * Anchored menus with search focus the input on open (design §4.7 focus table); static mode skips autofocus.
   */
  const focusSearch = (event: Event) => {
    event.preventDefault()
    searchRef.current?.focus({ preventScroll: true })
  }

  if (variant === "desktop") {
    return (
      <MenuSurface
        {...menuSurface}
        onOpenAutoFocus={isStatic ? undefined : focusSearch}
        data-slot="pi-folder-picker"
        data-cw-id="pi-folder-picker"
        aria-label={t("Select folder")}
        className={cn("w-[300px]", className)}
        {...rest}
      >
        <MenuSearch
          ref={searchRef}
          placeholder={t("Search folders…")}
          aria-label={t("Search folders")}
          value={query}
          onValueChange={changeQuery}
        />
        <MenuLabel className={C_SECONDARY}>{t("Recent")}</MenuLabel>
        {recentShown.length === 0 ? (
          <div data-slot="pi-folder-empty" className={cn(EMPTY_NOTE, C_SECONDARY)}>
            {emptyRecent}
          </div>
        ) : (
          recentShown.map((path, index) => (
            <MenuItem
              key={path}
              data-cw-id={`pi-folder-recent-${index}`}
              icon={<Folder />}
              checked={path === value}
              textValue={path}
              onSelect={() => pick(path)}
            >
              {display(path)}
            </MenuItem>
          ))
        )}
        <MenuSeparator />
        <MenuLabel className={C_SECONDARY}>{t("Workspace")}</MenuLabel>
        <Submenu
          data-cw-id="pi-folder-workspace"
          icon={<PiPlatformIcon platform={platform} size={16} className="text-(--cw-icon-fg)" />}
          label={scopeLabel}
          open={isStatic && initialPage === "folders" ? true : undefined}
          sideOffset={5.5}
          alignOffset={-2.5}
          contentProps={{ elevation: "popover", className: "w-[300px]" }}
        >
          <MenuSearch
            placeholder={searchPlaceholder}
            aria-label={tpl`Search this ${scopeName}`}
            value={subQuery}
            onValueChange={changeSubQuery}
          />
          {knownShown.length === 0 ? (
            <div data-slot="pi-folder-empty" className={cn(EMPTY_NOTE, C_SECONDARY)}>
              {emptyKnown}
            </div>
          ) : (
            knownShown.map((path, index) => (
              <MenuItem
                key={path}
                data-cw-id={`pi-folder-known-${index}`}
                icon={<Folder />}
                checked={path === value}
                textValue={path}
                onSelect={() => pick(path)}
              >
                {display(path)}
              </MenuItem>
            ))
          )}
          <MenuSeparator />
          <MenuItem data-cw-id="pi-folder-browse" icon={<FolderOpen />} disabled={!canBrowse} onSelect={browse}>{t("Open folder…")}</MenuItem>
          {!canBrowse && browseReason ? <BrowseReason>{browseReason}</BrowseReason> : null}
        </Submenu>
      </MenuSurface>
    )
  }

  // Mobile: two pages inside sheet (Recent / Workspace), back arrow on subpage header; 52px rows (spec §5.1-7)
  const phoneRows = page === "root" ? recentShown : knownShown
  return (
    <div
      data-slot="pi-folder-picker"
      data-cw-id="pi-folder-picker"
      data-page={page}
      className={cn("flex flex-col", className)}
      {...rest}
    >
      {page === "folders" && (
        <button
          type="button"
          data-cw-id="pi-folder-back"
          onClick={isStatic ? undefined : () => setPage("root")}
          className={cn(PHONE_ROW, "mb-1 gap-2")}
        >
          <ChevronLeft aria-hidden strokeWidth={1.5} className="size-5 shrink-0 text-(--cw-icon-fg)" />
          <span className="min-w-0 flex-1 truncate text-[15px] leading-[20px] text-(--cw-text)">{scopeLabel}</span>
        </button>
      )}
      <PhoneSearch
        placeholder={page === "root" ? t("Search folders…") : searchPlaceholder}
        ariaLabel={page === "root" ? t("Search folders") : tpl`Search this ${scopeName}`}
        isStatic={isStatic}
        value={page === "root" ? query : subQuery}
        onValueChange={page === "root" ? changeQuery : changeSubQuery}
      />
      {page === "root" && <div className={cn(GROUP_LABEL, C_SECONDARY)}>{t("Recent")}</div>}
      <div role="menu" aria-label={t("Folder")} className="flex flex-col">
        {phoneRows.length === 0 ? (
          <div data-slot="pi-folder-empty" className={cn(EMPTY_NOTE, C_SECONDARY)}>
            {page === "root" ? emptyRecent : emptyKnown}
          </div>
        ) : (
          phoneRows.map((path, index) => (
            <button
              key={path}
              type="button"
              data-cw-id={page === "root" ? `pi-folder-recent-${index}` : `pi-folder-known-${index}`}
              aria-checked={path === value}
              role="menuitemradio"
              onClick={() => pick(path)}
              className={PHONE_ROW}
            >
              <Folder aria-hidden strokeWidth={1.5} className="size-5 shrink-0 text-(--cw-icon-fg)" />
              <span className="min-w-0 flex-1 truncate text-[15px] leading-[20px] text-(--cw-text)">{display(path)}</span>
              {path === value && <Check aria-hidden strokeWidth={1.75} className="size-5 shrink-0 text-(--cw-icon-fg)" />}
            </button>
          ))
        )}
        {page === "root" ? (
          <>
            <div aria-hidden className={PHONE_DIVIDER} />
            <div className={cn(GROUP_LABEL, C_SECONDARY)}>{t("Workspace")}</div>
            <button
              type="button"
              data-cw-id="pi-folder-workspace"
              onClick={isStatic ? undefined : () => setPage("folders")}
              className={PHONE_ROW}
            >
              <PiPlatformIcon platform={platform} size={20} />
              <span className="min-w-0 flex-1 truncate text-[15px] leading-[20px] text-(--cw-text)">{scopeLabel}</span>
              <ChevronRight aria-hidden strokeWidth={1.5} className="size-5 shrink-0 text-(--cw-icon-fg)" />
            </button>
          </>
        ) : (
          <>
            <div aria-hidden className={PHONE_DIVIDER} />
            <button
              type="button"
              data-cw-id="pi-folder-browse"
              disabled={!canBrowse}
              onClick={isStatic ? undefined : browse}
              className={cn(PHONE_ROW, "disabled:text-(--cw-text-4)")}
            >
              <FolderOpen aria-hidden strokeWidth={1.5} className="size-5 shrink-0" />
              <span className={cn("min-w-0 flex-1 truncate text-[15px] leading-[20px]", canBrowse ? "text-(--cw-text)" : "text-(--cw-text-4)")}>{t("Open folder…")}</span>
            </button>
            {!canBrowse && browseReason ? <BrowseReason>{browseReason}</BrowseReason> : null}
          </>
        )}
      </div>
    </div>
  )
}

/** Reason canBrowse=false: rendered beneath "Open folder..." (muted, wrapping allowed) */
function BrowseReason({ children }: { children: ReactNode }) {
  return (
    <div
      data-slot="pi-folder-browse-reason"
      role="note"
      className={cn("px-2 pt-1 pb-1.5 text-(length:--cw-text-xs) leading-[16px]", C_SECONDARY)}
    >
      {children}
    </div>
  )
}

interface PhoneSearchProps {
  placeholder: string
  ariaLabel: string
  isStatic: boolean
  value: string
  onValueChange: (value: string) => void
}

/** Mobile sheet top search row (interactive = 16px real input to prevent iOS zoom; static = matching placeholder row) */
function PhoneSearch({ placeholder, ariaLabel, isStatic, value, onValueChange }: PhoneSearchProps) {
  if (isStatic) {
    return (
      <div className="mb-3 flex h-11 items-center gap-2 rounded-[10px] bg-(--cw-chip-bg) px-3 text-[16px] text-(--cw-text-4)">
        <Search aria-hidden strokeWidth={1.5} className="size-[18px] shrink-0" />
        {placeholder}
      </div>
    )
  }
  return (
    <PiSheetSearch
      className="mb-3"
      value={value}
      onChange={(event) => onValueChange(event.currentTarget.value)}
      placeholder={placeholder}
      aria-label={ariaLabel}
    />
  )
}
