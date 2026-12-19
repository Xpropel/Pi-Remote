/**
 * Tabletop half-opened lower console dock for Android foldables and Surface Duo.
 *
 * Strictly confined inside the lower plane (below `--pi-fold-y` + `--pi-fold-h`)
 * so no buttons, keypad rows, or approval controls ever straddle the horizontal hinge.
 * Zero literal hex/rgb colors; consumes CSS tokens via `tablet-android.css`.
 */
import type { ReactNode } from "react"
import { t } from "../../i18n/index.ts"

export interface TabletopApprovalPrompt {
  id: string
  title: string
  detail?: string
}

export interface TabletopShellKey {
  id: string
  label: string
  data: string
  ariaLabel: string
}

export const TABLETOP_SHELL_KEYS: readonly TabletopShellKey[] = [
  { id: "esc", label: "Esc", data: "\u001b", ariaLabel: "Escape" },
  { id: "tab", label: "Tab", data: "\t", ariaLabel: "Tab" },
  { id: "ctrl-c", label: "^C", data: "\u0003", ariaLabel: "Control C" },
  { id: "up", label: "↑", data: "\u001b[A", ariaLabel: "Up arrow" },
  { id: "down", label: "↓", data: "\u001b[B", ariaLabel: "Down arrow" },
  { id: "left", label: "←", data: "\u001b[D", ariaLabel: "Left arrow" },
  { id: "right", label: "→", data: "\u001b[C", ariaLabel: "Right arrow" },
  { id: "enter", label: "Enter", data: "\r", ariaLabel: "Enter" },
] as const

export const TABLETOP_SLASH_CHIPS: readonly string[] = [
  "/status",
  "/compact",
  "/diff",
  "/model",
] as const

export interface TabletTabletopDockProps {
  /** Composer slot rendered cleanly inside the lower tabletop plane. */
  composer?: ReactNode
  /** Pending high-visibility approval bar rendered with >=48dp Allow/Deny targets. */
  approval?: TabletopApprovalPrompt | null
  onApprove?: (id: string) => void
  onDeny?: (id: string) => void
  /** Shell quick-key sender (e.g. PTY stdin write). */
  onSendKey?: (data: string, keyId: string) => void
  /** Slash command shortcut chip handler (e.g. insert into composer). */
  onSlashCommand?: (command: string) => void
  /** Toggle state for sticky Ctrl modifier chip. */
  ctrlArmed?: boolean
  onToggleCtrl?: () => void
  className?: string
}

export function TabletTabletopDock({
  composer,
  approval,
  onApprove,
  onDeny,
  onSendKey,
  onSlashCommand,
  ctrlArmed = false,
  onToggleCtrl,
  className,
}: TabletTabletopDockProps) {
  return (
    <section
      className={className ? `pi-tabletop-dock ${className}` : "pi-tabletop-dock"}
      data-pi-tabletop-dock=""
      aria-label={t("Tabletop controls")}
    >
      {approval ? (
        <div className="pi-tabletop-approval" data-pi-tabletop-approval="" role="region" aria-label={t("Approval required")}>
          <div className="pi-tabletop-approval-copy">
            <div className="pi-tabletop-approval-kicker">{t("Approval required")}</div>
            <div className="pi-tabletop-approval-title">{approval.title}</div>
            {approval.detail ? <div className="pi-tabletop-approval-detail">{approval.detail}</div> : null}
          </div>
          <div className="pi-tabletop-approval-actions">
            <button
              type="button"
              className="pi-tabletop-btn pi-tabletop-btn-deny"
              data-pi-tabletop-action="deny"
              onClick={() => onDeny?.(approval.id)}
            >
              {t("Deny")}
            </button>
            <button
              type="button"
              className="pi-tabletop-btn pi-tabletop-btn-allow"
              data-pi-tabletop-action="allow"
              onClick={() => onApprove?.(approval.id)}
            >
              {t("Allow")}
            </button>
          </div>
        </div>
      ) : null}

      {onSendKey ? (
        <div className="pi-tabletop-keypad" role="toolbar" aria-label={t("Terminal quick keys")}>
          <button
            type="button"
            className={ctrlArmed ? "pi-tabletop-key is-armed" : "pi-tabletop-key"}
            data-pi-tabletop-key="ctrl"
            aria-pressed={ctrlArmed}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onToggleCtrl?.()}
          >
            Ctrl
          </button>
          {TABLETOP_SHELL_KEYS.map((key) => (
            <button
              key={key.id}
              type="button"
              className="pi-tabletop-key"
              data-pi-tabletop-key={key.id}
              aria-label={key.ariaLabel}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => onSendKey(key.data, key.id)}
            >
              {key.label}
            </button>
          ))}
        </div>
      ) : null}

      {onSlashCommand ? (
        <div className="pi-tabletop-slashes" role="toolbar" aria-label={t("Quick commands")}>
          {TABLETOP_SLASH_CHIPS.map((cmd) => (
            <button
              key={cmd}
              type="button"
              className="pi-tabletop-chip"
              data-pi-tabletop-slash={cmd}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => onSlashCommand(cmd)}
            >
              {cmd}
            </button>
          ))}
        </div>
      ) : null}

      {composer ? <div className="pi-tabletop-composer">{composer}</div> : null}
    </section>
  )
}
