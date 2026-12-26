import type { ReactNode } from "react"
import { cn } from "@/lib/utils"
import { PaneTabBar } from "@/components/kit"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { Check, KeyRound } from "@/components/kit/icons"
import { PiButton, PiCopyField, PiPlatformIcon, piAgo, piClock, type PiDevice } from "@/components/pi/shared"
import { A_PAIR_HINT, aFormatPairCode, aPairCommands } from "./pairing"
import { ASectionLabel, ATextButton, ATokenInput } from "./parts"
import { t, tpl } from "../../../i18n/index.ts"

/** Muted second line for registered devices (matches relay/devices.ts deviceAuthState) */
export function aDeviceRosterText(device: PiDevice, now: number): string {
  return aDeviceRosterParts(device, now).join(" · ")
}

/** Same content split into segments so mobile wraps at segment boundaries (never mid-label) */
export function aDeviceRosterParts(device: PiDevice, now: number): string[] {
  const parts: string[] = []
  if (device.online) {
    parts.push(t("Online"))
    if (device.auth === "token") parts.push(t("Device token"))
    else if (device.auth === "key") parts.push(t("Paired"))
    else if (device.auth === "shared") parts.push(t("Shared token connection"))
  } else {
    const ago = piAgo(device.lastAttachAt, now)
    parts.push(ago ? tpl`Disconnected · ${ago} online` : t("Not connected"))
    parts.push(device.paired ? t("Paired") : t("Not paired"))
  }
  parts.push(tpl`${device.projects.length} allowed directories`)
  return parts
}

function Section({ title, children, phone, className }: { title: ReactNode; children: ReactNode; phone: boolean; className?: string }) {
  return (
    <section className={cn("flex flex-col", phone ? "py-3" : "py-2.5", className)}>
      <ASectionLabel className="mb-2">{title}</ASectionLabel>
      {children}
    </section>
  )
}

/** P5: admin token section (interactive). Defaults to gallery copy "Available in this tab · Change" */
export interface PiPairingAdmin {
  signed?: boolean
  /** Saved (adminTokenReady): shows "Available in this tab · Change" */
  saved: boolean
  /** Currently editing (not saved yet, or user clicked "Change") */
  editing: boolean
  value: string
  onChange: (value: string) => void
  onEdit: () => void
  onSave: () => void
  /** Cancel editing (present only when a token is already saved) */
  onCancel?: () => void
  /** Browser-only storage note (ADMIN_TOKEN_COPY.hint); followed by "Admin token required..." when unset */
  hint: string
  required: string
}

/** P5: pairing code section (interactive). Defaults to gallery copy (active code, waiting for device) */
export interface PiPairingFlow {
  creating: boolean
  resume?: boolean
  retryCancel?: boolean
  onCancelCode?: () => void
  status?: string | null
  /** Only a device with the matching registration reference can complete the dialog. */
  pairedName?: string | null
  /** Post-pairing message (relay/devices.ts COPY.pairDone) */
  pairedHint: string
  /** Expired pairing code message (COPY.pairExpired) */
  expiredText: string
  /** Generate / Regenerate / Add another */
  onGenerate: () => void
  /** Red error text for generate / revoke failures (result of adminTokenErrorText) */
  error?: string | null
}

/** P5: revoke controls (interactive). Defaults to gallery copy (red "Revoke" on every device row) */
export interface PiPairingRevoke {
  /** Device armed after first click, awaiting confirmation */
  armedId: string | null
  /** Device currently being revoked */
  busyId: string | null
  /** Hide button when canRevoke(device) is false (unregistered legacy device, no token to revoke) */
  canRevoke: (device: PiDevice) => boolean
  /** No admin token: disable button */
  disabled: boolean
  /** Click "Revoke": first click arms, second click executes revoke */
  onRevoke: (device: PiDevice) => void
  /** Inline hint below armed row (COPY.revokeExplain) */
  explain: string
}

export interface PiDevicePairingProps {
  variant: "desktop" | "phone"
  devices: PiDevice[]
  /** Secret delivered by pairings.create, visible only in the current dialog. */
  pair: { code: string; expiresAt: number } | null
  now: number
  /** Currently selected command tab */
  commandPlatform?: "unix" | "windows"
  /** P4 (interactive inside interactive PiDialog): switch command tab. Omit for static mode */
  onCommandPlatformChange?: (platform: "unix" | "windows") => void
  /** P5 (PairingContainer): interactive state for all three sections above */
  admin?: PiPairingAdmin
  flow?: PiPairingFlow
  revoke?: PiPairingRevoke
  className?: string
}

/**
 * Devices & Pairing (design C05; compose from kit: PaneTabBar (command switch), Spinner; + PiCopyField, PiPlatformIcon, text buttons).
 * Rendered inside PiDialog (desktop 560 / mobile full-height sheet). Admin token row -> pairing code (large mono + countdown + regenerate) -> command tabs + copy field
 * -> waiting for new device -> registered devices (red revoke with two-step confirm). Inferred: no Cursor equivalent.
 * P5: admin / flow / revoke props wire live actions (PairingContainer): input when empty, ungenerated / expired / paired states, revoke arming.
 * Omitting them renders the gallery frame (L1 unchanged). Admin token stays in the input only and is never logged.
 */
export function PiDevicePairing({
  variant,
  devices,
  pair,
  now,
  commandPlatform = "unix",
  onCommandPlatformChange,
  admin,
  flow,
  revoke,
  className,
}: PiDevicePairingProps) {
  const phone = variant === "phone"
  const adminReady = admin ? admin.saved && !admin.editing : true
  const expired = !!pair && pair.expiresAt - now <= 0
  const activeStep = flow?.pairedName ? 3 : pair && !expired ? 2 : adminReady ? 1 : 0
  const stepItems = [admin?.signed ? t("Administrator") : t("Verify token"), t("Generate pairing code"), t("Pair host")]
  return (
    <div data-pi-device-pairing="" className={cn("flex flex-col", className)}>
      {/* 3-step visual Step Indicator for device pairing flow */}
      <ol
        aria-label={t("Pairing steps")}
        data-pi-step-indicator=""
        className="m-0 mb-3 flex list-none items-center gap-1.5 rounded-[12px] bg-(--cw-chip-bg)/70 px-3 py-2 p-0"
      >
        {stepItems.map((stepLabel, idx) => {
          const done = activeStep > idx
          const current = activeStep === idx
          return (
            <li key={stepLabel} className="flex min-w-0 flex-1 items-center gap-1.5">
              <span
                aria-hidden
                className={cn(
                  "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums transition-colors",
                  done
                    ? "bg-(--cw-pi-ok-soft) text-(--cw-green)"
                    : current
                      ? "bg-(--cw-pi-accent) text-(--cw-pi-accent-fg)"
                      : "bg-(--cw-surface) text-(--cw-text-3)",
                )}
              >
                {done ? <Check size={11} strokeWidth={2.4} /> : idx + 1}
              </span>
              <span
                className={cn(
                  "truncate text-[12px]",
                  current ? "font-semibold text-(--cw-text)" : done ? "text-(--cw-text-2)" : "text-(--cw-text-3)",
                )}
              >
                {stepLabel}
              </span>
            </li>
          )
        })}
      </ol>
      <Section title={admin?.signed ? t("Administrator") : t("Admin token")} phone={phone} className="pt-0">
        {admin?.signed ? (
          <div className="flex items-center gap-2 text-(length:--cw-text-md) text-(--cw-text-2)">
            <Check size={16} aria-hidden />{t("Using this viewer’s administrator access.")}
          </div>
        ) : admin && (admin.editing || !admin.saved) ? (
          <div data-pi-admin-token="" className="flex flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-2">
              <ATokenInput
                label={t("Admin token")}
                placeholder={t("Enter admin token")}
                value={admin.value}
                onValueChange={admin.onChange}
                revealLabel={t("Show token")}
                hideLabel={t("Hide token")}
                autoComplete="off"
                scale={phone ? "lg" : "md"}
                className="min-w-0 flex-1"
              />
              <ATextButton tone="link" touch={phone} disabled={!admin.value.trim()} onClick={admin.onSave}>{t("Use in this tab")}</ATextButton>
              {admin.saved && admin.onCancel ? (
                <ATextButton touch={phone} onClick={admin.onCancel}>{t("Cancel")}</ATextButton>
              ) : null}
            </div>
            <p className="m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">
              {admin.hint}
              {admin.saved ? "" : tpl`${admin.required}.`}
            </p>
          </div>
        ) : (
          <div className={cn("flex min-w-0 items-center gap-2 text-(length:--cw-text-md) text-(--cw-text-2)", phone && "min-h-11")}>
            <KeyRound aria-hidden size={phone ? 18 : 14} strokeWidth={1.5} className="shrink-0 text-(--cw-text-3)" />
            <span className="min-w-0 truncate">{t("Available in this tab")}</span>
            <span aria-hidden className="text-(--cw-text-4)">·</span>
            <ATextButton tone="link" touch={phone} className="-ml-1" onClick={admin?.onEdit}>{t("Change")}</ATextButton>
          </div>
        )}
      </Section>
      <div aria-hidden className="h-px bg-(--cw-divider-soft)" />
      <Section title={t("Pair a new device")} phone={phone}>
        {flow?.pairedName ? (
          <div data-pi-pair-done="" role="status" className="flex flex-col gap-1">
            <div className="flex items-center gap-1.5 text-(length:--cw-text-md) font-medium text-(--cw-text)">
              <Check aria-hidden size={phone ? 18 : 16} strokeWidth={2} className="text-(--cw-blue)" />
              {flow.pairedName}{t(" Paired")}</div>
            <p className="m-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{flow.pairedHint}</p>
            <ATextButton tone="link" touch={phone} disabled={!adminReady || flow.creating} className="-ml-1.5 self-start" onClick={flow.onGenerate}>
              {flow.creating ? t("Generating…") : t("Add another")}
            </ATextButton>
          </div>
        ) : !pair ? (
          <div data-pi-pair-idle="" className="flex flex-col items-start gap-2">
            <p className="m-0 text-(length:--cw-text-md) leading-[19px] text-(--cw-text-2)">
              {flow?.retryCancel ? t("Cancellation is unconfirmed. Check again before sharing a code.")
                : flow?.resume ? t("Check the previous request to see whether the code is still active.")
                : t("Generate a one-time pairing code here, then run the pairing command on the computer you want to add.")}
            </p>
            {!flow?.retryCancel && (
              <PiButton variant={variant} disabled={!adminReady || !!flow?.creating} onClick={flow?.onGenerate}>
                {flow?.creating ? t("Generating…") : flow?.resume ? t("Check previous request") : t("Generate pairing code")}
              </PiButton>
            )}
          </div>
        ) : (
          <>
            {/* Desktop: code · countdown · regenerate on one row; mobile wraps into 4+4 code blocks above countdown and "Regenerate" */}
            <div className={cn(phone ? "flex flex-col gap-2" : "flex flex-wrap items-center gap-x-3 gap-y-1.5")}>
              <code
                data-pi-pair-code=""
                aria-label={aFormatPairCode(pair.code)}
                className={cn(
                  "inline-flex max-w-full items-center gap-1 font-mono font-semibold tabular-nums",
                  expired ? "text-(--cw-text-4) line-through opacity-70" : "text-(--cw-text)",
                )}
              >
                {aFormatPairCode(pair.code)
                  .split("")
                  .map((ch, idx) =>
                    ch === "-" ? (
                      <span key={idx} className="px-0.5 text-[18px] text-(--cw-text-4)">
                        -
                      </span>
                    ) : (
                      <span
                        key={idx}
                        className={cn(
                          "inline-flex items-center justify-center rounded-[10px] border border-(--cw-pi-hairline-strong) bg-(--cw-surface) shadow-(--cw-shadow-card)",
                          phone ? "h-11 w-9 min-w-0 text-[22px]" : "h-10 w-8 text-[20px]",
                        )}
                      >
                        {ch}
                      </span>
                    ),
                  )}
              </code>
              <div className={phone ? "-mt-0.5 flex flex-wrap items-center gap-x-2" : "contents"}>
                {/* Keep countdown outside live region (ticks every second; design §4.7 forbids announcing countdowns) */}
                <span className={cn("text-(length:--cw-text-md) tabular-nums", expired ? "text-(--cw-pi-error)" : "text-(--cw-pi-text-secondary)")}>
                  {expired && flow ? flow.expiredText : tpl`Expires in ${piClock(pair.expiresAt - now)}`}
                </span>
                <ATextButton tone="link" touch={phone} className="-ml-1.5" disabled={flow ? !adminReady || flow.creating : undefined} onClick={flow?.onGenerate}>
                  {flow?.creating ? t("Generating…") : t("Regenerate")}
                </ATextButton>
              </div>
            </div>
            {expired && flow ? null : (
              <>
                <p className="mt-1 mb-3 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{A_PAIR_HINT}</p>
                <ASectionLabel className="mb-1.5">{t("Run on the computer you want to add")}</ASectionLabel>
                <PairCommands phone={phone} code={pair.code} platform={commandPlatform} onCommandPlatformChange={onCommandPlatformChange} />
                <div className="mt-3 flex items-center gap-2 text-(length:--cw-text-md) text-(--cw-pi-text-secondary)">
                  <PiSpinner size={phone ? 14 : 12} tone="muted" label={t("Wait for the new device to appear")} />{t("Waiting for the new device to appear…")}</div>
              </>
            )}
          </>
        )}
        {flow?.onCancelCode && !flow.pairedName && (
          <ATextButton tone="danger" touch={phone} className="mt-1 -ml-1.5 self-start" disabled={!adminReady || flow.creating} onClick={flow.onCancelCode}>
            {flow.retryCancel ? t("Retry cancellation") : t("Cancel pairing code")}
          </ATextButton>
        )}
        {flow?.status ? <p role="status" className="mt-2 mb-0 text-(length:--cw-text-md) text-(--cw-text-2)">{flow.status}</p> : null}
        {flow?.error ? (
          <p role="alert" className="mt-2 mb-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
            {flow.error}
          </p>
        ) : null}
      </Section>
      <div aria-hidden className="h-px bg-(--cw-divider-soft)" />
      <Section title={tpl`Registered devices ${devices.length}`} phone={phone} className="pb-0">
        <ul className="m-0 flex list-none flex-col p-0">
          {devices.map((device) => {
            const armed = revoke?.armedId === device.id
            return (
              <li key={device.id} data-pi-roster={device.id} className="flex flex-col">
                <div className={cn("flex min-w-0 items-center gap-3", phone ? "min-h-[52px] py-1" : "min-h-11 py-1")}>
                  <PiPlatformIcon platform={device.platform} size={phone ? 20 : 16} className="text-(--cw-icon-fg)" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text)">{device.name}</span>
                    {/* Allow status line to wrap to two lines on mobile (connection state + allowed dirs); truncate to one line on desktop */}
                    <span
                      className={cn(
                        "text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)",
                        phone ? "mt-0.5" : "truncate",
                      )}
                    >
                      {phone
                        ? aDeviceRosterParts(device, now).map((part, i, all) => (
                            <span key={i}>
                              <span className="whitespace-nowrap">
                                {part}
                                {i < all.length - 1 ? " ·" : ""}
                              </span>
                              {i < all.length - 1 ? " " : null}
                            </span>
                          ))
                        : aDeviceRosterText(device, now)}
                    </span>
                  </span>
                  {!revoke || revoke.canRevoke(device) ? (
                    <ATextButton
                      tone="danger"
                      touch={phone}
                      disabled={revoke ? revoke.disabled || (revoke.busyId != null && revoke.busyId !== device.id) : undefined}
                      onClick={revoke ? () => revoke.onRevoke(device) : undefined}
                    >
                      {revoke?.busyId === device.id ? t("Revoking…") : armed ? t("Click revoke again") : t("Revoke")}
                    </ATextButton>
                  ) : null}
                </div>
                {armed && revoke ? (
                  <p className="mt-0 mb-1.5 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-error)">{revoke.explain}</p>
                ) : null}
              </li>
            )
          })}
        </ul>
      </Section>
    </div>
  )
}

/** Command tabs + copy field (macOS / Linux use attach.sh, Windows uses attach.cjs; matches relay/devices.ts pairCommands) */
function PairCommands({
  phone,
  code,
  platform,
  onCommandPlatformChange,
}: {
  phone: boolean
  code: string
  platform: "unix" | "windows"
  onCommandPlatformChange?: (platform: "unix" | "windows") => void
}) {
  const commands = aPairCommands(code)
  const command = commands.find((c) => c.platform === platform) ?? commands[0]
  return (
    <>
      <PaneTabBar
        tabs={commands.map((c) => ({ id: c.platform, label: c.label }))}
        selectedId={command.platform}
        onSelectedIdChange={onCommandPlatformChange && ((id) => onCommandPlatformChange(id === "windows" ? "windows" : "unix"))}
        showNewTab={false}
        showPanelToggle={false}
        className={cn(
          "mb-2 h-auto border-0 bg-transparent p-0",
          phone && "[&_[data-slot=pane-tab]]:h-11 [&_[data-slot=pane-tab]]:rounded-[10px] [&_[data-slot=pane-tab]]:px-3 [&_[data-slot=pane-tab]]:text-[15px]",
        )}
      />
      <PiCopyField value={command.command} />
    </>
  )
}
