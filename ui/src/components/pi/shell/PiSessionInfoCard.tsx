import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { InlineLink, MenuSurface } from "@/components/kit"
import { Activity, Box, Database, Folder, GitBranch, Hash, Lock, LockOpen } from "@/components/kit/icons"
import { PiContextRing, PiPlatformIcon, piPercent, piShortId, piTokens, type PiDevice, type PiUsageState } from "@/components/pi/shared"
import { cacheHitOf } from "@/pi/model/sessionInfo"
import type { SessionEncryption } from "@/relay/devices"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiSessionInfoCardProps {
  variant: "desktop" | "phone"
  title: string
  /** Device hosting the session; omit when roster is unavailable (legacy relay) to hide the entire row */
  device?: PiDevice | null
  /** Result of get_git_branch; null / omitted hides the entire row */
  branch?: string | null
  cwd: string
  /** "Claude Sonnet 4.5 · medium"; omit when model is unknown to hide the entire row */
  model?: string | null
  usage: PiUsageState
  sessionId: string
  /** Single-line live status sentence (roomStatusLine output from design D section 2.2, computed per room by container). Omitted/empty hides the row */
  statusLine?: string | null
  /** Encryption state; null / omitted hides the row */
  encryption?: SessionEncryption | null
  /** P5: click "Usage details" (opens usage dialog, lane c PI_UI_IDS.usage). Omitted = static link */
  onUsage?: () => void
  className?: string
}

interface Row {
  key: string
  label: string
  icon: ReactNode
  text: ReactNode
  value: ReactNode
  mono?: boolean
  tnum?: boolean
}

/** Context window is trustworthy when window size and percentage are present (contextUsage.percent is percentage points) */
function contextOf(usage: PiUsageState) {
  const c = usage.contextUsage
  const trusted = !!c && c.contextWindow != null && c.contextWindow > 0 && c.percent != null
  return { c, trusted }
}

/** Cache hit = cacheRead / (input + cacheRead); omitted when missing (P5: single source in pi/model/sessionInfo.ts) */
function cacheHit(usage: PiUsageState): number | null {
  return cacheHitOf(usage.tokens)
}

/**
 * Session info (design B06 / K09 / E13; composed from kit: MenuSurface(elevation popover), InlineLink; modeled on ch2/SessionHoverCard + PiContextRing).
 * Adds device, cache-hit and session-id rows over the Cursor hover card. Desktop = title hover card (320 wide); phone = the same rows inside a sheet (44 row height).
 * Rows with missing data are omitted completely (section 1.9).
 */
export function PiSessionInfoCard({ variant, title, device, branch, cwd, model, usage, sessionId, statusLine, encryption, onUsage, className }: PiSessionInfoCardProps) {
  const phone = variant === "phone"
  const iconSize = phone ? 18 : 14
  const { c, trusted } = contextOf(usage)
  const hit = cacheHit(usage)
  const rows: Row[] = []
  // Design D section 2.2: shares the same status line sentence as the sidebar (roomStatusLine), placed first so current state is scanned first
  if (statusLine) rows.push({ key: "status", label: t("Status"), icon: <Activity size={iconSize} strokeWidth={1.5} />, text: statusLine, value: statusLine })
  if (device) {
    const deviceText = `${device.name} · ${device.online ? t("Online") : t("Not connected")}`
    rows.push({
      key: "device",
      label: t("Device"),
      icon: <PiPlatformIcon platform={device.platform} size={iconSize} className="text-(--cw-text-3)" />,
      text: deviceText,
      value: deviceText,
    })
  }
  if (encryption) {
    const Icon = encryption.encrypted ? Lock : LockOpen
    rows.push({ key: "encryption", label: t("Encryption"), icon: <Icon size={iconSize} strokeWidth={1.5} />, text: encryption.label, value: encryption.label })
  }
  if (branch) rows.push({ key: "branch", label: t("Branch"), icon: <GitBranch size={iconSize} strokeWidth={1.5} />, text: branch, value: branch, mono: true })
  if (cwd) rows.push({ key: "cwd", label: t("Directory"), icon: <Folder size={iconSize} strokeWidth={1.5} />, text: cwd, value: cwd, mono: true })
  if (model) rows.push({ key: "model", label: t("Model"), icon: <Box size={iconSize} strokeWidth={1.5} />, text: model, value: model })
  if (c) {
    const ctxVal = trusted
      ? `${piPercent(c.percent ?? 0)}% · ${piTokens(c.tokens ?? 0)} / ${piTokens(c.contextWindow ?? 0)}`
      : `${c.tokens != null ? piTokens(c.tokens) : "—"} tokens`
    rows.push({
      key: "context",
      label: t("Context"),
      icon: <PiContextRing percent={c.percent ?? null} trusted={trusted} size={phone ? 16 : 13} />,
      text: tpl`Context ${ctxVal}`,
      value: ctxVal,
      tnum: true,
    })
  }
  // Fees are never shown on any usage surface (owner's ruling); the row
  // carries the cache-hit rate instead and appears only when it is known.
  if (hit != null) {
    rows.push({
      key: "cache",
      label: t("Cache hit"),
      icon: <Database size={iconSize} strokeWidth={1.5} />,
      text: tpl`Cache hit ${hit}%`,
      value: `${hit}%`,
      tnum: true,
    })
  }
  const shortId = piShortId(sessionId)
  rows.push({ key: "session", label: t("Sessions"), icon: <Hash size={iconSize} strokeWidth={1.5} />, text: tpl`Session ${shortId}`, value: shortId, mono: true, tnum: true })

  if (phone) {
    return (
      <div data-pi-session-info="phone" className={cn("flex flex-col px-2", className)}>
        {/* Sheet itself is titled "Session info": step session name down (16/600) so it doesn't compete */}
        <div className="pb-3 text-[16px] leading-[22px] font-semibold tracking-[-0.01em] text-(--cw-text)">{title}</div>
        {/* Key-Value Alignment + Divider vs. Space: replace full-width hard dividers with compact two-column key-value pairs */}
        <div className="flex flex-col gap-1 rounded-[14px] bg-(--cw-surface) px-3.5 py-2.5">
          {rows.map((row) => (
            <div
              key={row.key}
              data-pi-info-row={row.key}
              className="flex min-h-[38px] min-w-0 items-center justify-between gap-4 py-1 text-[14px]"
            >
              <span className="flex shrink-0 items-center gap-2.5 text-(--cw-pi-text-secondary)">
                <span className="flex w-4 shrink-0 items-center justify-center text-(--cw-text-3)">{row.icon}</span>
                <span>{row.label}</span>
              </span>
              <span
                className={cn(
                  "min-w-0 truncate text-right font-medium text-(--cw-text)",
                  row.mono && "font-mono text-[13px]",
                  row.tnum && "tabular-nums",
                )}
                title={typeof row.value === "string" ? row.value : undefined}
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      </div>
    )
  }
  return (
    <MenuSurface
      data-pi-session-info="desktop"
      elevation="popover"
      className={cn("w-80 gap-0 px-3 pt-2.5 pb-2", className)}
    >
      <div className="pb-1.5 text-(length:--cw-text-md) leading-[18px] font-medium text-(--cw-text)">{title}</div>
      {rows.map((row) => (
        <div
          key={row.key}
          data-pi-info-row={row.key}
          className="flex h-[22px] min-w-0 items-center gap-2.5 text-(length:--cw-text-sm) text-(--cw-text-2)"
        >
          <span className="flex w-3.5 shrink-0 items-center justify-center text-(--cw-text-3)">{row.icon}</span>
          <span className="min-w-0 truncate">{row.text}</span>
        </div>
      ))}
      <div className="mt-1.5 border-t border-solid border-(--cw-pi-menu-divider) pt-1.5 text-(length:--cw-text-sm)">
        {/* kit InlineLink calls preventDefault itself without modifying the URL hash */}
        <InlineLink href="#usage" onClick={onUsage ? () => onUsage() : undefined}>{t("Usage details")}</InlineLink>
      </div>
    </MenuSurface>
  )
}
