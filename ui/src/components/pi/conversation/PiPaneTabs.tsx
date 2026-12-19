import { FileTypeIcon, GhostIconButton, MenuItem, MenuSurface, PaneTabBar, TextSelector, type FileKind, type PaneTab } from "@/components/kit"
import { PiMenu, usePiMenuSurface, usePiStatic } from "@/components/pi/shared"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { ChevronsLeft, Diff, File, GitCompareArrows, SquareTerminal, Terminal, X } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { t } from "../../../i18n/index.ts"

export type PiPaneKind = "terminal" | "shell" | "changes" | "file"

export interface PiPaneTabsProps {
  active: PiPaneKind
  /** Summary stat on the Changes tab (sum of edit records in this session) */
  changes?: { added: number; removed: number }
  /** A command is running: Terminal tab shows a semicircular spinner */
  terminalRunning?: boolean
  /** Show the interactive Shell tab (enabled in product runtime; hidden by default in static gallery) */
  showShell?: boolean
  /** Currently open file: File tab = file icon + truncated name; otherwise "File" */
  file?: { name: string; kind: FileKind }
  /** Interactive (P4): clicking a tab switches view (§1.8: one view open at a time); omitted = highlight-only (static gallery) */
  onSelect?: (kind: PiPaneKind) => void
  /** Interactive (P4): trailing × "Close panel" */
  onClose?: () => void
  className?: string
}

const PANE_LABEL: Record<PiPaneKind, string> = { terminal: t("Terminal"), shell: "Shell", changes: t("Changes"), file: t("Files") }

/**
 * Top view tabs of the right pane (PiPaneTabs; kit PaneTabBar): Terminal / Shell / Changes +N −M / File + trailing × (§1.8: one view open at a time).
 * Height aligns with main area top bar (--cw-pi-topbar-h 44).
 */
export function PiPaneTabs({ active, changes, terminalRunning, showShell, file, onSelect, onClose, className }: PiPaneTabsProps) {
  const tabs: PaneTab[] = [
    {
      id: "terminal",
      icon: SquareTerminal,
      label: t("Terminal"),
      suffix: terminalRunning ? <PiSpinner size={11} tone="muted" arc={0.5} label={t("A command is running")} /> : undefined,
      cwId: "pi-pane-tab-terminal",
    },
    ...(showShell || active === "shell"
      ? [
          {
            id: "shell",
            icon: Terminal,
            label: "Shell",
            cwId: "pi-pane-tab-shell",
          } satisfies PaneTab,
        ]
      : []),
    {
      id: "changes",
      icon: GitCompareArrows,
      label: t("Changes"),
      stat: changes && (changes.added > 0 || changes.removed > 0) ? { added: changes.added, removed: changes.removed } : undefined,
      cwId: "pi-pane-tab-changes",
    },
    {
      id: "file",
      // File type icon (kit-requests pi b5: PaneTab.iconNode); colors match kit tab icons: active --cw-text-2, else --cw-icon-fg.
      // Lettered type badges ("TS"/"JSON", 9px bold) also use --cw-text-2 when inactive: --cw-icon-fg is only 4.18 on pane bg (P4 ui-a11y),
      // text needs 4.5; generic file icon ("File" tab with no file open) stays as before
      iconNode: (
        <FileTypeIcon
          kind={file?.kind ?? "file"}
          className={cn("size-3.5", active === "file" || (file != null && file.kind !== "file") ? "text-(--cw-text-2)" : "text-(--cw-icon-fg)")}
        />
      ),
      label: file?.name ?? t("Files"),
      labelMaxWidth: 150,
      title: file?.name,
      cwId: "pi-pane-tab-file",
    },
  ]
  return (
    <PaneTabBar
      data-pi-part="pane-tabs"
      tabs={tabs}
      selectedId={active}
      onSelectedIdChange={onSelect ? (id) => onSelect(id as PiPaneKind) : undefined}
      className={cn("h-(--cw-pi-topbar-h) bg-(--cw-surface-pane) pl-2", className)}
      actions={<GhostIconButton label={t("Close panel")} icon={<X />} onClick={onClose} />}
    />
  )
}

export interface PiPaneTitleProps {
  active: PiPaneKind
  changes?: { added: number; removed: number }
  showShell?: boolean
  file?: { name: string; kind: FileKind }
  onSelect?: (kind: PiPaneKind) => void
}

function PaneTitleMenu({
  active,
  changes,
  showShell,
  file,
  onSelect,
}: PiPaneTitleProps & { onSelect: (kind: PiPaneKind) => void }) {
  const surface = usePiMenuSurface()
  const hasDiff = !!changes && (changes.added > 0 || changes.removed > 0)
  return (
    <MenuSurface {...surface} className="w-[196px]">
      <MenuItem icon={<SquareTerminal />} checked={active === "terminal"} onSelect={() => onSelect("terminal")}>{t("Terminal")}</MenuItem>
      {(showShell || active === "shell") && (
        <MenuItem icon={<Terminal />} checked={active === "shell"} onSelect={() => onSelect("shell")}>
          Shell
        </MenuItem>
      )}
      <MenuItem
        icon={<GitCompareArrows />}
        detail={hasDiff ? `+${changes.added} −${changes.removed}` : undefined}
        checked={active === "changes"}
        onSelect={() => onSelect("changes")}
      >{t("Changes")}</MenuItem>
      <MenuItem
        icon={<FileTypeIcon kind={file?.kind ?? "file"} className="size-4 text-(--cw-icon-fg)" />}
        checked={active === "file"}
        onSelect={() => onSelect("file")}
      >
        {file?.name ?? t("Files")}
      </MenuItem>
    </MenuSurface>
  )
}

/** Mobile pushed-page title: switchable "Changes ∨" (TextSelector, unbordered; wired to PiMenu when interactive to switch panes) */
export function PiPaneTitle({ active, changes, showShell, file, onSelect }: PiPaneTitleProps) {
  const isStatic = usePiStatic()
  const trigger = (
    <TextSelector
      data-pi-part="pane-title"
      label={PANE_LABEL[active]}
      tone="primary"
      size="lg"
      // Visual 17/22 unchanged; button itself is 44px tall (top bar truncate slot clips ::after so avoid outset), expanded 8px horizontally (§4.4 text selector; B3)
      className="relative h-11 text-[17px] leading-[22px] font-semibold text-(--cw-text) after:absolute after:-inset-x-2 after:inset-y-0 after:content-[''] [&>svg]:size-4"
    />
  )
  if (isStatic || !onSelect) return trigger
  return (
    <PiMenu kind="dropdown" trigger={trigger} side="bottom" align="center">
      <PaneTitleMenu active={active} changes={changes} showShell={showShell} file={file} onSelect={onSelect} />
    </PiMenu>
  )
}

export interface PiPaneRailProps {
  hasChanges?: boolean
  changesStat?: { added: number; removed: number }
  terminalRunning?: boolean
  showShell?: boolean
  fileName?: string
  onExpand: () => void
  onSelect: (kind: PiPaneKind) => void
  className?: string
}

/**
 * Floating quick-entry bar at top-right of desktop conversation: floats above body text when right pane is closed,
 * offering "Expand right panel", "Changes (±)", "Terminal (>_)", "Shell", and "Files".
 */
export function PiPaneRail({
  hasChanges,
  changesStat,
  terminalRunning,
  showShell = true,
  fileName,
  onExpand,
  onSelect,
  className,
}: PiPaneRailProps) {
  const btnCls =
    "relative inline-flex size-[30px] items-center justify-center text-(--cw-icon-fg) transition-colors hover:bg-(--cw-row-hover) hover:text-(--cw-text) active:bg-(--cw-row-selected)"
  const changesTitle =
    hasChanges && changesStat ? `Changes (+${changesStat.added} −${changesStat.removed})` : "Changes"
  return (
    <nav
      aria-label="Workspace panels"
      data-pi-part="pane-rail"
      className={cn("flex flex-col items-center gap-0.5 p-1", className)}
    >
      <button
        type="button"
        data-cw-id="pi-pane-rail-expand"
        aria-label="Open right sidebar"
        title="Open right sidebar"
        onClick={onExpand}
        className={btnCls}
      >
        <ChevronsLeft size={16} strokeWidth={1.6} aria-hidden />
      </button>
      <button
        type="button"
        data-cw-id="pi-pane-rail-changes"
        aria-label="Open changes"
        title={changesTitle}
        onClick={() => onSelect("changes")}
        className={btnCls}
      >
        <Diff size={16} strokeWidth={1.6} aria-hidden />
        {hasChanges && <span data-pi-part="pane-rail-dot" aria-hidden />}
      </button>
      <button
        type="button"
        data-cw-id="pi-pane-rail-terminal"
        aria-label="Open terminal"
        title={terminalRunning ? "Terminal (running)" : "Terminal"}
        onClick={() => onSelect("terminal")}
        className={btnCls}
      >
        <SquareTerminal size={16} strokeWidth={1.6} aria-hidden />
        {terminalRunning && <span data-pi-part="pane-rail-dot" data-running="" aria-hidden />}
      </button>
      {showShell !== false && (
        <button
          type="button"
          data-cw-id="pi-pane-rail-shell"
          aria-label="Open interactive shell"
          title="Interactive shell"
          onClick={() => onSelect("shell")}
          className={btnCls}
        >
          <Terminal size={16} strokeWidth={1.6} aria-hidden />
        </button>
      )}
      <button
        type="button"
        data-cw-id="pi-pane-rail-file"
        aria-label="Open files"
        title={fileName ? `Files (${fileName})` : "Files"}
        onClick={() => onSelect("file")}
        className={btnCls}
      >
        <File size={16} strokeWidth={1.6} aria-hidden />
      </button>
    </nav>
  )
}
