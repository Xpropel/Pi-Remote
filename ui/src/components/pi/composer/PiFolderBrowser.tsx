import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { MENU_DIVIDER_BORDER, MENU_ROW_HL_HOVER, Switch } from "@/components/kit"
import { ChevronRight, CornerLeftUp, Folder } from "@/components/kit/icons"
import { PiButton, PiDialog, usePiStatic, type PiOverlayControl, type PiReturnFocus } from "@/components/pi/shared"
import { PiDialogStatus } from "./PiDialogParts"
import { cn } from "@/lib/utils"
import {
  DIR_LIST_MAX,
  breadcrumbOf,
  emptyFolderBrowserState,
  folderErrorText,
  middleEllipsis,
  type DirListResult,
  type FolderBrowserState,
} from "@/pi/model/folderBrowser"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { C_SECONDARY, ROW_FOCUS, type CVariant } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiFolderBrowserProps extends PiOverlayControl {
  viewport: PiLayout
  /** Device scope phrasing (newSession.deviceScopeLabel, e.g. "on this Mac"): title "Choose folder on this Mac" */
  scopeLabel: string
  /** Starting path on open (currently selected folder); empty or outside browseRoots makes attach use the first root (default home dir) */
  initialPath?: string | null
  /** Live data: container injects bound relay.listDirs. Called on enter / toggle "Show hidden folders" / retry; omitted in static gallery */
  listDirs?: (path?: string, showHidden?: boolean) => Promise<DirListResult>
  /** Gallery / screenshots: render this snapshot directly (used when listDirs is absent) */
  snapshot?: FolderBrowserState | null
  /** Focus target after close (default = element focused before open) */
  returnFocus?: PiReturnFocus
  /** "New session here": select the current directory */
  onPick?: (path: string) => void
}

/** list_dirs failure -> localized reason (prefers protocol error code table, falls back to relay/attach message) */
function errorTextOf(error: unknown): string {
  const rec = error && typeof error === "object" ? (error as { code?: unknown; message?: unknown }) : {}
  const code = typeof rec.code === "string" ? rec.code : ""
  const message = typeof rec.message === "string" ? rec.message : ""
  return folderErrorText(code, message)
}

const LIST_ROW = cn(
  "flex w-full min-w-0 items-center gap-2.5 rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left text-(--cw-text) disabled:pointer-events-none disabled:text-(--cw-text-4)",
  MENU_ROW_HL_HOVER,
  ROW_FOCUS,
)
const DESKTOP_ROW = "min-h-8 text-(length:--cw-text-md) leading-(--cw-leading-tight)"
const PHONE_ROW = cn("min-h-[52px] border-b border-solid px-1 text-[15px] leading-[20px] last:border-b-0", MENU_DIVIDER_BORDER)

/**
 * Folder browser (P9 C, spec §5.5): desktop PiDialog (title "Choose folder on <device>"), mobile full-height PiSheet.
 * Content: clickable breadcrumbs -> "Parent folder" -> subfolder list -> "Show hidden folders" switch (kit Switch);
 * Footer left-to-right: current path (middle-truncated), "Cancel", "New session here".
 * Four states: loading / error (red text + retry) / empty (no subfolders) / truncated (first 500 only).
 * Props-only component: container injects listDirs (relay.listDirs, command list_dirs); gallery passes snapshot statically.
 */
export function PiFolderBrowser({
  viewport,
  scopeLabel,
  initialPath,
  listDirs,
  snapshot,
  static: staticProp,
  open,
  onOpenChange,
  returnFocus,
  onPick,
}: PiFolderBrowserProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v: CVariant = phone ? "phone" : "desktop"
  const [state, setState] = useState<FolderBrowserState | null>(() => snapshot ?? (isStatic ? emptyFolderBrowserState() : null))
  const initialRef = useRef(initialPath ?? null)
  const requestRef = useRef(0)
  const startedRef = useRef(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /** Who initiated this directory read: determines where focus lands after load (see effect below); null = leave focus alone */
  const settleRef = useRef<{ from: Element | null } | null>(null)

  const load = useCallback(
    async (target: string | undefined, showHidden: boolean) => {
      if (!listDirs) return
      const seq = ++requestRef.current
      setState((prev) => ({ ...(prev ?? emptyFolderBrowserState()), loading: true, error: null, showHidden }))
      try {
        const result = await listDirs(target, showHidden)
        if (seq !== requestRef.current) return
        setState({
          path: result.path,
          root: result.root,
          parent: result.parent,
          entries: result.entries,
          truncated: result.truncated,
          loading: false,
          error: null,
          showHidden,
        })
      } catch (error) {
        if (seq !== requestRef.current) return
        setState((prev) => ({ ...(prev ?? emptyFolderBrowserState()), loading: false, error: errorTextOf(error), showHidden }))
      }
    },
    [listDirs],
  )

  // Load starting directory once on open (skip in static/gallery mode)
  useEffect(() => {
    if (startedRef.current || isStatic || !listDirs) return
    startedRef.current = true
    settleRef.current = { from: null }
    void load(initialRef.current ?? undefined, false)
  }, [isStatic, listDirs, load])

  const current = state ?? emptyFolderBrowserState({ loading: !isStatic })

  /*
   * Keep focus anchored while navigating directories: before initial load finishes, focus lands on the list container
   * (data-pi-autofocus, avoiding the bottom "Show hidden folders" switch). Clicked subfolders/breadcrumbs/retry unmounting or
   * disabling drops focus to the dialog or body. After load, if focus is stranded (including still on the list container),
   * return it to the initiator (if still enabled, e.g. "Parent folder"), else first subfolder -> "Parent folder" -> retry.
   * If the user moved focus manually while loading, leave it alone.
   */
  useEffect(() => {
    const settle = settleRef.current
    const root = bodyRef.current
    if (!settle || current.loading || !root) return
    settleRef.current = null
    const active = document.activeElement
    const lost =
      !active ||
      active === document.body ||
      active === settle.from ||
      active === root.closest('[role="dialog"]') ||
      active === listRef.current
    if (!lost) return
    const usable = (el: Element | null): el is HTMLElement => el instanceof HTMLElement && el.isConnected && root.contains(el) && !el.matches(":disabled")
    const target = [
      settle.from,
      root.querySelector('[role="option"]'),
      root.querySelector('[data-cw-id="pi-folder-browser-up"]'),
      root.querySelector('[data-phase="error"] button'),
    ].find(usable)
    if (target && target !== active) target.focus({ preventScroll: true })
  }, [current.loading])

  const navigate = (path: string) => {
    if (isStatic) return
    settleRef.current = { from: document.activeElement }
    void load(path, current.showHidden)
  }
  const toggleHidden = (next: boolean) => {
    if (isStatic) return
    void load(current.path || initialRef.current || undefined, next)
  }
  const retry = () => {
    if (isStatic) return
    settleRef.current = { from: document.activeElement }
    void load(current.path || initialRef.current || undefined, current.showHidden)
  }
  const pick = () => {
    if (isStatic || !current.path) return
    onPick?.(current.path)
  }
  const crumbs = breadcrumbOf(current.path, current.root)
  const footer: ReactNode = (
    <>
      <span
        data-slot="pi-folder-browser-path"
        title={current.path || undefined}
        className={cn("min-w-0 flex-1 truncate text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}
      >
        {current.path ? middleEllipsis(current.path, phone ? 30 : 52) : "…"}
      </span>
      <PiButton kind="outline" variant={v} onClick={isStatic ? undefined : () => onOpenChange?.(false)}>{t("Cancel")}</PiButton>
      <PiButton variant={v} disabled={!current.path || current.loading} onClick={isStatic ? undefined : pick}>{t("Start a new session here")}</PiButton>
    </>
  )
  return (
    <PiDialog
      title={tpl`${scopeLabel} Select folder`}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={footer}
    >
      <div ref={bodyRef} data-slot="pi-folder-browser" data-state={current.loading ? "loading" : current.error ? "error" : "ready"} className="flex flex-col gap-3 pt-1">
        <div className="flex min-w-0 flex-col gap-1">
          <nav aria-label={t("Directory path")} className="flex min-w-0 items-center overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {crumbs.map((crumb, index) => {
              const last = index === crumbs.length - 1
              return (
                <span key={crumb.path} className="flex shrink-0 items-center">
                  {index > 0 && <ChevronRight aria-hidden strokeWidth={1.5} className="size-3.5 shrink-0 text-(--cw-text-4)" />}
                  <button
                    type="button"
                    disabled={isStatic || last}
                    onClick={() => navigate(crumb.path)}
                    className={cn(
                      "max-w-[160px] truncate rounded-[4px] px-1 text-(length:--cw-text-sm) leading-[22px] disabled:pointer-events-none",
                      MENU_ROW_HL_HOVER,
                      ROW_FOCUS,
                      last ? "font-(--cw-weight-medium) text-(--cw-text)" : C_SECONDARY,
                    )}
                  >
                    {crumb.label}
                  </button>
                </span>
              )
            })}
          </nav>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <button
            type="button"
            data-cw-id="pi-folder-browser-up"
            disabled={isStatic || current.loading || !current.parent}
            onClick={() => current.parent && navigate(current.parent)}
            className={cn(LIST_ROW, phone ? PHONE_ROW : DESKTOP_ROW)}
          >
            <CornerLeftUp aria-hidden strokeWidth={1.5} className="size-4 shrink-0 text-(--cw-icon-fg)" />
            <span className="min-w-0 flex-1 truncate">{t("Up one level")}</span>
          </button>
          <div
            ref={listRef}
            role="group"
            aria-label={t("Folder list")}
            aria-busy={current.loading || undefined}
            tabIndex={isStatic ? undefined : -1}
            data-pi-autofocus={isStatic ? undefined : ""}
            data-slot="pi-folder-browser-list"
            className="flex min-w-0 flex-col gap-1 rounded-[var(--cw-menu-item-radius,6px)] focus-visible:outline-offset-[-2px]!"
          >
            <PiDialogStatus
              variant={v}
              phase={current.loading ? "loading" : current.error ? "error" : "ready"}
              error={current.error}
              onRetry={retry}
            >
              {current.entries.length === 0 ? (
                <p data-slot="pi-folder-browser-empty" className={cn("m-0 flex min-h-11 items-center", phone ? "text-[15px]" : "text-(length:--cw-text-md)", C_SECONDARY)}>{t("No subfolders in this folder")}</p>
              ) : (
                <div role="listbox" aria-label={t("Subfolders")} className="flex min-w-0 flex-col">
                  {current.entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      role="option"
                      aria-selected={false}
                      onClick={() => navigate(entry.path)}
                      className={cn(LIST_ROW, phone ? PHONE_ROW : DESKTOP_ROW)}
                    >
                      <Folder aria-hidden strokeWidth={1.5} className="size-4 shrink-0 text-(--cw-icon-fg)" />
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    </button>
                  ))}
                </div>
              )}
              {current.truncated && (
                <p data-slot="pi-folder-browser-truncated" className={cn("m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>{t("Show only the first ")}{DIR_LIST_MAX}{t(" items")}</p>
              )}
            </PiDialogStatus>
          </div>
        </div>
        <div className={cn("flex min-h-11 items-center justify-between gap-3 border-t border-solid pt-2", MENU_DIVIDER_BORDER)}>
          <span className={cn("text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>{t("Show hidden folders")}</span>
          <Switch checked={current.showHidden} onCheckedChange={isStatic ? undefined : toggleHidden} aria-label={t("Show hidden folders")} />
        </div>
      </div>
    </PiDialog>
  )
}
