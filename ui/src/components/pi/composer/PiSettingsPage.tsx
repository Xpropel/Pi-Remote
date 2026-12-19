import { useEffect, useRef, useState, type ReactNode } from "react"
import { CategoryNav as MarketplaceNav } from "@/components/kit/sidebar/CategoryNav"
import { Switch, TextSelector } from "@/components/kit"
import { Check, ChevronRight, Play } from "@/components/kit/icons"
import { PiCopyField, PiPlatformIcon, piDeviceStatusText, type PiDevice } from "@/components/pi/shared"
import { UsageActivityPage, type UsageActivityRelayLike } from "@/pi/usage"
import { MobileNavSetting, type PiMobileNavMode } from "@/pi/mobile"
import { usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { PI_UI_VARIANT_LIST } from "@/pi/variants/types"
import { DELIVERY_LABEL, DENSITY_OPTIONS, FONT_OPTIONS, THEME_OPTIONS } from "./options"
import type { CPrefs } from "./types"
import { PiCMenu } from "./PiCMenu"
import { PiDeliveryOptions } from "./PiComposerStatusRow"
import { PiSegments } from "./PiDisplayOptions"
import { C_ERROR, C_SECONDARY, TOUCH_44, type CVariant } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

/** P10: usage activity page follows app theme -- mirrors <html data-pi-theme> and syncs once on mount to avoid mount-order races */
function usePiUsageTheme(): "light" | "dark" {
  const read = (): "light" | "dark" => (typeof document !== "undefined" && document.documentElement.getAttribute("data-pi-theme") === "light" ? "light" : "dark")
  const [theme, setTheme] = useState(read)
  useEffect(() => {
    const sync = () => setTheme(read())
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-pi-theme"] })
    return () => observer.disconnect()
  }, [])
  return theme
}

/** Settings categories (H01): Appearance / Conversation / Notifications & sounds / Device / Connection & help / About */
export const SETTINGS_SECTIONS = [
  { id: "appearance", label: t("Appearance") },
  { id: "conversation", label: t("Conversation") },
  { id: "notify", label: t("Notifications & sounds") },
  { id: "devices", label: t("Device") },
  { id: "mobile", label: t("Mobile") },
  { id: "usage", label: t("Usage activity") },
  { id: "connection", label: t("Connection & help") },
  { id: "about", label: t("About") },
] as const

/** Explicit nav group IDs (spec §7.2: personal group ends with Usage activity; avoids fragile array slicing when sections are added) */
const PERSONAL_NAV_IDS = ["appearance", "conversation", "notify", "devices", "mobile", "usage", "connection"] as const
const SUPPORT_NAV_IDS = ["about"] as const
const SECTION_LABEL: Record<string, string> = Object.fromEntries(SETTINGS_SECTIONS.map((s) => [s.id, s.label]))

/** Settings page actions (P4 interactive: clickable nav / action rows and sound preview buttons) */
export type PiSettingsAction = "pair" | "reconnect" | "help" | "logout" | "sound-done" | "sound-fail" | "enable-identity" | `device:${string}`

/** One-line description for each tool density option (§1.5) */
const DENSITY_HINT: Record<string, string> = {
  compact: t("Merge reading and viewing into one line; show only the header line for terminal cards"),
  balanced: t("Show read lines as gray text, commands as terminal cards, and changes as diff cards"),
  detailed: t("Expand read lines to view their contents; show the last 10 lines in terminal cards"),
}

/**
 * N10 (design §4.4 full-row toggle target): expand the switch hit area across the whole row (the row is already a <label>, so clicking text toggles too; this makes the hit target belong to the switch itself).
 * The switch's relative ::after centers vertically with row min-height (52px phone, 44px desktop, never overlapping neighboring rows),
 * extending right to row padding and left past the row edge (clipped by card overflow-hidden). Screen readers and keyboard still see a single switch, visually unchanged.
 * Do not put relative on the row itself: inside rounded-clipped cards, positioned rows switch text rasterization with 1-3k px glyph diffs in L1 (measured in P4 track c).
 */
function switchFillRow(variant: CVariant): string {
  return cn(
    "cursor-pointer after:absolute after:top-1/2 after:-right-4 after:-left-[600px] after:-translate-y-1/2 after:content-['']",
    variant === "phone" ? "after:h-[52px]" : "after:h-11",
  )
}

function Card({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col overflow-hidden rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-surface)">
      {children}
    </div>
  )
}

function Group({ variant, id, title, children, note }: { variant: CVariant; id: string; title: string; children: ReactNode; note?: ReactNode }) {
  const phone = variant === "phone"
  return (
    <section data-settings-section={id} aria-label={title} className={phone ? "mt-6 first:mt-3" : "mt-7 first:mt-0"}>
      <h2 className={cn("m-0 mb-2 px-1 font-normal", phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>
        {title}
      </h2>
      <Card>{children}</Card>
      {note != null && (
        <p className={cn("m-0 mt-2 px-1", phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm) leading-[17px]", C_SECONDARY)}>{note}</p>
      )}
    </section>
  )
}

function Row({
  variant,
  label,
  hint,
  control,
  stacked,
  danger,
  toggle,
  onClick,
  radio,
}: {
  variant: CVariant
  label: ReactNode
  hint?: ReactNode
  control?: ReactNode
  /** Stack control onto the next line (segmented controls on phone) */
  stacked?: boolean
  danger?: boolean
  /** Toggle row: whole row is a <label> with full-row switch hit area (N10, §4.4) */
  toggle?: boolean
  /** P4 interactive: whole row is a button (nav row, action row, radio row) */
  onClick?: () => void
  /** P4 interactive: radio row (role="radio", aria-checked) */
  radio?: { checked: boolean }
}) {
  const phone = variant === "phone"
  const Tag = onClick ? "button" : toggle ? "label" : "div"
  return (
    <Tag
      {...(onClick
        ? { type: "button" as const, onClick, role: radio ? "radio" : undefined, "aria-checked": radio ? radio.checked : undefined }
        : {})}
      className={cn(
        "flex min-w-0 gap-3 border-b border-solid border-(--cw-divider-soft) px-4 last:border-b-0",
        stacked ? "flex-col items-stretch py-3" : "items-center",
        !stacked && (phone ? "min-h-[52px] py-2" : "min-h-11 py-2"),
        toggle && "cursor-pointer select-none",
        onClick && "w-full text-left hover:bg-(--cw-row-hover)",
      )}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn(phone ? "text-[15px] leading-5" : "text-(length:--cw-text-md) leading-(--cw-leading-tight)", danger ? C_ERROR : "text-(--cw-text)")}>
          {label}
        </span>
        {hint != null && (
          <span className={cn(phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm) leading-[17px]", "mt-0.5", C_SECONDARY)}>{hint}</span>
        )}
      </span>
      {control != null && <span className={cn("flex shrink-0 items-center", stacked && "w-full")}>{control}</span>}
    </Tag>
  )
}

/** Radio row (H03: trailing check mark on selected item only); renders as a role="radio" button when interactive */
function RadioRow({ variant, label, checked, onSelect }: { variant: CVariant; label: string; checked?: boolean; onSelect?: () => void }) {
  return (
    <Row
      variant={variant}
      label={label}
      control={checked ? <Check aria-hidden strokeWidth={1.75} className="size-4 text-(--cw-icon-fg)" /> : null}
      onClick={onSelect}
      radio={onSelect ? { checked: !!checked } : undefined}
    />
  )
}

function TextButton({ variant, children, icon, onClick }: { variant: CVariant; children: ReactNode; icon?: ReactNode; onClick?: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-(--cw-radius-button) border border-solid border-(--cw-border) bg-(--cw-surface) px-3 text-(--cw-text) hover:bg-(--cw-row-hover)",
        variant === "phone" ? "h-11 flex-1 justify-center text-[15px]" : "h-7 text-(length:--cw-text-sm)",
      )}
    >
      {icon}
      {children}
    </button>
  )
}

/** Settings body (six groups shared by desktop and phone; phone turns category nav into inline sections) */
/** Settings page data: prefs, devices ("Device" section), relay host ("Connection & help"), relative time anchor */
export interface PiSettingsData {
  prefs: CPrefs
  devices: PiDevice[]
  relayHost: string
  now: number
  /** P4: true = static mode; defaults to PiStaticContext */
  static?: boolean
  /** P4 interactive: update a preference (segmented control, switch, radio, busy delivery) */
  onPrefsChange?: (patch: Partial<CPrefs>) => void
  /** P4 interactive: nav / action rows and preview buttons */
  onAction?: (action: PiSettingsAction) => void
  /* ---------- P5 optional fields (real container data; omitted on gallery screens to keep frozen baseline) ---------- */
  /** Relay protocol version (serverProto); omit = gallery v4, null = "—" */
  proto?: number | null
  /** "Version" row value; omit = gallery example, null = no source, hide entire row (§1.9) */
  version?: string | null
  /** Footer note under "About"; omit = gallery default */
  aboutNote?: string
  /** Log out already clicked once (A02: first click arms confirmation; second click logs out) */
  logoutArmed?: boolean
  /** P10: device id for usage activity (relay.selectedDeviceId; shared page picks default if omitted) */
  deviceId?: string
  /** P10: relay handle (live getUsage/server.caps/authed; falls back to built-in data source if omitted) */
  usageRelay?: UsageActivityRelayLike
  /** P11: mobile navigation UI preference (global prefs.mobileNav; active only at mobile breakpoint) */
  mobileNav?: PiMobileNavMode
  onMobileNavChange?: (mode: PiMobileNavMode) => void
  /** Device-owned switches (remote answer / ask_user / approval gate):
   *  true while the current room's device report has not arrived yet --
   *  the three switches and the gate tier radios stay inert, because the
   *  local value is not settled truth. Container supplies it from the
   *  relay switch-sync view; galleries omit it (never pending). */
  switchesPending?: boolean
  /** D-1: true when the pending state can never resolve because this
   *  viewer has no usable identity (device reports only reach
   *  registered, key-authenticated viewers). The three switches and the
   *  gate tier then render an explicit identity-required state -- the
   *  local values are NOT shown as the switch state -- plus an
   *  "enable-identity" action row. Container supplies it from the relay
   *  switch-sync view + viewer identity; galleries omit it. */
  switchesIdentityRequired?: boolean
}
export function PiSettingsSections({
  variant,
  prefs,
  devices,
  relayHost,
  now,
  static: staticProp,
  onPrefsChange,
  onAction,
  proto,
  version,
  aboutNote,
  logoutArmed,
  deviceId,
  usageRelay,
  mobileNav,
  onMobileNavChange,
  switchesPending,
  switchesIdentityRequired,
}: { variant: CVariant } & PiSettingsData) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  const usageTheme = usePiUsageTheme()
  const segW = phone ? "w-full" : "w-[228px]"
  const change = isStatic ? undefined : onPrefsChange
  const act = isStatic || !onAction ? undefined : (action: PiSettingsAction) => () => onAction(action)
  // Device-owned switches stay inert while the device report is pending
  // (sound is a purely local preference and is not one of them).
  const toggle = (key: "dialogRemote" | "sound" | "askUser" | "approvalGate") =>
    switchesPending && key !== "sound"
      ? { checked: prefs[key], disabled: true }
      : change
        ? { checked: prefs[key], onCheckedChange: (v: boolean) => change({ [key]: v }) }
        : { defaultChecked: prefs[key] }
  const busySelector = (
    <TextSelector
      tone="primary"
      size={phone ? "lg" : "md"}
      label={DELIVERY_LABEL[prefs.busyDelivery]}
      aria-label={change ? tpl`When pi is busy, send message: ${DELIVERY_LABEL[prefs.busyDelivery]}, switch` : undefined}
      className={cn(phone && TOUCH_44)}
    />
  )
  return (
    <div data-slot="pi-settings-sections" className="flex flex-col">
      <Group variant={variant} id="appearance" title={t("Appearance")}>
        {/*
          P1 architecture track (PI-UI-REFS): three "Interface" cards switch between the three UI designs (brief architecture contract 2).
          Takes effect immediately (writes only prefs.ui: PiApp swaps presentation tree without rebuilding relay/room/draft or reconnecting).
          data-testid is fixed to pi-ui-variant-<id> (PI_UI_VARIANT_META.testId) for Playwright verification tests.
          Static mode (gallery) has no onPrefsChange, so cards only display the active selection.
        */}
        <Row
          variant={variant}
          label={t("Interface")}
          hint={t("Each of the three designs is independent; switching takes effect immediately, without reconnecting or losing the current session or draft")}
          stacked
          control={
            <div data-slot="pi-ui-variants" role="radiogroup" aria-label={t("Interface")} className="grid w-full grid-cols-3 gap-2">
              {PI_UI_VARIANT_LIST.map((item) => {
                const active = prefs.ui === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-testid={item.testId}
                    data-ui-variant={item.id}
                    onClick={change ? () => change({ ui: item.id }) : undefined}
                    className={cn(
                      "flex min-w-0 flex-col gap-1 rounded-(--cw-radius-button) border border-solid px-3 py-2 text-left",
                      active ? "border-(--cw-blue) bg-(--cw-chip-bg)" : "border-(--cw-border) bg-(--cw-surface)",
                      change ? "cursor-pointer hover:bg-(--cw-row-hover)" : "cursor-default",
                    )}
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="text-(length:--cw-text-md) text-(--cw-text)">{item.label}</span>
                      {active ? <Check aria-hidden strokeWidth={1.75} className="size-4 text-(--cw-blue)" /> : null}
                    </span>
                    <span className={cn("text-(length:--cw-text-sm) leading-[17px]", C_SECONDARY)}>{item.description}</span>
                  </button>
                )
              })}
            </div>
          }
        />
        <Row
          variant={variant}
          label={t("Theme")}
          hint={phone ? undefined : t("When following system settings, switch between light and dark mode based on your computer or phone settings")}
          stacked={phone}
          control={
            <PiSegments
              variant={variant}
              label={t("Theme")}
              options={THEME_OPTIONS}
              value={prefs.theme}
              className={segW}
              onValueChange={change && ((v) => change({ theme: v as CPrefs["theme"] }))}
            />
          }
        />
        <Row
          variant={variant}
          label={t("Font size")}
          stacked={phone}
          control={
            <PiSegments
              variant={variant}
              label={t("Font size")}
              options={FONT_OPTIONS}
              value={prefs.fontSize}
              className={segW}
              onValueChange={change && ((v) => change({ fontSize: v as CPrefs["fontSize"] }))}
            />
          }
        />
        <Row
          variant={variant}
          label={t("Tool display")}
          hint={DENSITY_HINT[prefs.density]}
          stacked={phone}
          control={
            <PiSegments
              variant={variant}
              label={t("Tool display")}
              options={DENSITY_OPTIONS}
              value={prefs.density}
              className={segW}
              onValueChange={change && ((v) => change({ density: v as CPrefs["density"] }))}
            />
          }
        />
      </Group>
      <Group variant={variant} id="conversation" title={t("Conversation")}>
        {switchesIdentityRequired ? (
          <Row
            variant={variant}
            label={t("Enable viewer identity")}
            hint={t("Web answers, questions, and approval gates below belong to the device; without an identity, device status can't be read. Values saved locally aren't device status, so they aren't shown")}
            onClick={act?.("enable-identity")}
          />
        ) : null}
        <Row
          variant={variant}
          label={t("When pi is busy, send message")}
          hint={t("Default delivery method; can also be changed temporarily below the input box")}
          control={
            change ? (
              <PiCMenu trigger={busySelector} side="bottom" align="end" sideOffset={6}>
                <PiDeliveryOptions variant={variant} value={prefs.busyDelivery} onValueChange={(v) => change({ busyDelivery: v })} />
              </PiCMenu>
            ) : (
              busySelector
            )
          }
        />
        <Row variant={variant} label={t("When you click “Send now” on a queued message")} hint={t("Messages queued on the web")} />
        <RadioRow
          variant={variant}
          label={t("Interrupt the current operation")}
          checked={prefs.sendNow === "interrupt"}
          onSelect={change && (() => change({ sendNow: "interrupt" }))}
        />
        <RadioRow
          variant={variant}
          label={t("Wait for the current tool to finish")}
          checked={prefs.sendNow === "after_tool"}
          onSelect={change && (() => change({ sendNow: "after_tool" }))}
        />
        <Row
          variant={variant}
          label={t("Answer confirmation prompts on your computer from the web")}
          hint={t("When turned off, confirmation prompts can only be answered in the computer terminal")}
          toggle={!switchesIdentityRequired}
          control={
            switchesIdentityRequired ? (
              <span className={cn(phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm)", C_SECONDARY)}>{t("Enable identity first")}</span>
            ) : (
              <Switch
                tone="blue"
                size={phone ? "lg" : "sm"}
                {...toggle("dialogRemote")}
                aria-label={t("Answer confirmation prompts on your computer from the web")}
                className={switchFillRow(variant)}
              />
            )
          }
        />
        <Row
          variant={variant}
          label={t("Allow the agent to ask me questions")}
          hint={t("When enabled, the agent can use the ask_user tool to send multiple-choice or fill-in-the-blank questions for you to answer on the web; when turned off, it won't ask you")}
          toggle={!switchesIdentityRequired}
          control={
            switchesIdentityRequired ? (
              <span className={cn(phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm)", C_SECONDARY)}>{t("Enable identity first")}</span>
            ) : (
              <Switch
                tone="blue"
                size={phone ? "lg" : "sm"}
                {...toggle("askUser")}
                aria-label={t("Allow the agent to ask me questions")}
                className={switchFillRow(variant)}
              />
            )
          }
        />
        <Row
          variant={variant}
          label={t("Tool execution approval gate")}
          hint={t("When enabled, the agent will show a prompt and wait for your approval before executing a tool; this is a separate switch from answering the confirmation prompts above")}
          toggle={!switchesIdentityRequired}
          control={
            switchesIdentityRequired ? (
              <span className={cn(phone ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm)", C_SECONDARY)}>{t("Enable identity first")}</span>
            ) : (
              <Switch
                tone="blue"
                size={phone ? "lg" : "sm"}
                {...toggle("approvalGate")}
                aria-label={t("Tool execution approval gate")}
                className={switchFillRow(variant)}
              />
            )
          }
        />
        <Row variant={variant} label={t("Which tools should the approval gate ask about?")} hint={t("For allowlist mode, manage the list in the computer-side bridge configuration")} />
        <RadioRow
          variant={variant}
          label={t("Ask only about high-risk actions")}
          checked={!switchesIdentityRequired && prefs.approvalGateTier === "high-risk"}
          onSelect={change && !switchesPending ? () => change({ approvalGateTier: "high-risk" }) : undefined}
        />
        <RadioRow
          variant={variant}
          label={t("Ask about all non-read-only actions")}
          checked={!switchesIdentityRequired && prefs.approvalGateTier === "all-non-readonly"}
          onSelect={change && !switchesPending ? () => change({ approvalGateTier: "all-non-readonly" }) : undefined}
        />
        <RadioRow
          variant={variant}
          label={t("Ask only about allowlisted tools")}
          checked={!switchesIdentityRequired && prefs.approvalGateTier === "list"}
          onSelect={change && !switchesPending ? () => change({ approvalGateTier: "list" }) : undefined}
        />
      </Group>
      <Group
        variant={variant}
        id="notify"
        title={t("Notifications & sounds")}
        note={t("System notifications when the page isn't in the foreground are configured by the relay; they can't be toggled here.")}
      >
        <Row
          variant={variant}
          label={t("Completion sound")}
          hint={t("Play a sound when a turn ends or an error occurs; no sound plays while the page is in the foreground")}
          toggle
          control={<Switch tone="blue" size={phone ? "lg" : "sm"} {...toggle("sound")} aria-label={t("Completion sound")} className={switchFillRow(variant)} />}
        />
        <div className={cn("flex gap-2 px-4 py-2.5", phone && "py-3")}>
          <TextButton variant={variant} icon={<Play aria-hidden strokeWidth={1.5} className="size-3.5" />} onClick={act?.("sound-done")}>{t("Preview completion sound")}</TextButton>
          <TextButton variant={variant} icon={<Play aria-hidden strokeWidth={1.5} className="size-3.5" />} onClick={act?.("sound-fail")}>{t("Preview error sound")}</TextButton>
        </div>
      </Group>
      <Group variant={variant} id="devices" title={t("Device")}>
        {devices.map((d) => (
          <Row
            key={d.id}
            variant={variant}
            label={
              <span className="inline-flex items-center gap-2">
                <PiPlatformIcon platform={d.platform} size={phone ? 18 : 16} className="text-(--cw-icon-fg)" />
                {d.name}
              </span>
            }
            hint={tpl`${piDeviceStatusText(d, now)} · ${d.projects.length} allowed directories`}
            control={<ChevronRight aria-hidden strokeWidth={1.5} className="size-4 text-(--cw-icon-fg)" />}
            onClick={act?.(`device:${d.id}`)}
          />
        ))}
        <Row
          variant={variant}
          label={t("Pair a new device…")}
          control={<ChevronRight aria-hidden strokeWidth={1.5} className="size-4 text-(--cw-icon-fg)" />}
          onClick={act?.("pair")}
        />
      </Group>
      {!isStatic ? (
        <Group variant={variant} id="mobile" title={t("Mobile")}>
          <div className={phone ? "px-3 py-2" : "px-4 py-3"}>
            <MobileNavSetting value={mobileNav ?? "list"} onChange={(mode) => onMobileNavChange?.(mode)} disabled={!onMobileNavChange} />
          </div>
        </Group>
      ) : null}
      {!isStatic ? (
        <section
          data-settings-section="usage"
          data-pi-usage-host="cursor"
          data-pi-usage-surface="P10-USAGE-12-CW"
          aria-label={t("Usage activity")}
          className={phone ? "mt-6" : "mt-7"}
        >
          <UsageActivityPage deviceId={deviceId} relay={usageRelay} theme={usageTheme} />
        </section>
      ) : null}
      <Group variant={variant} id="connection" title={t("Connection & help")}>
        <div className="px-4 py-3">
          <PiCopyField label={t("Server")} value={relayHost} />
        </div>
        <Row
          variant={variant}
          label={t("Protocol")}
          control={<span className={cn("tabular-nums", C_SECONDARY)}>{proto === undefined ? "v4" : proto == null ? "—" : `v${proto}`}</span>}
        />
        <Row variant={variant} label={t("Reconnect now")} hint={t("You can also reconnect manually while the connection is working normally")} onClick={act?.("reconnect")} />
        <Row
          variant={variant}
          label={t("Setup guide & keyboard shortcuts")}
          control={<ChevronRight aria-hidden strokeWidth={1.5} className="size-4 text-(--cw-icon-fg)" />}
          onClick={act?.("help")}
        />
      </Group>
      <Group variant={variant} id="about" title={t("About")} note={aboutNote ?? t("These settings sync to other browsers you're logged into.")}>
        {version !== null && (
          <Row variant={variant} label={t("Version")} control={<span className={cn("tabular-nums", C_SECONDARY)}>{version ?? t("Web client 0.9.0")}</span>} />
        )}
        <Row
          variant={variant}
          label={logoutArmed ? t("Click once more to log out") : t("Log out")}
          hint={logoutArmed ? t("Click once more within 3 seconds to log out") : t("Clear the token saved in this browser")}
          danger
          onClick={act?.("logout")}
        />
      </Group>
    </div>
  )
}

/**
 * Settings page (H01-H05 H08 H09 B07 B08 A02 I03 K13). Desktop: left sidebar stays, main pane becomes Settings:
 * middle category nav (ch5/MarketplaceNav, 200px) + right card groups (560px). Phone: pushed page with category nav turned into inline groups.
 * Three Appearance controls use segmented controls (matching Display options, inferred); "Send now" behavior uses radio rows (§H03).
 * Toggle rows are full-row clickable (N10, both modes); in P4 interactive mode, nav/action/radio rows are buttons and controls call onPrefsChange.
 */
export function PiSettingsPage({ variant, ...data }: { variant: CVariant } & PiSettingsData) {
  const isStatic = usePiStatic(data.static)
  const [activeSection, setActiveSection] = useState("appearance")
  const pageRef = useRef<HTMLDivElement>(null)
  if (variant === "phone") {
    return (
      <div data-slot="pi-settings-page" data-pi-usage-host="cursor" className="px-4 pb-6">
        <PiSettingsSections variant={variant} {...data} />
      </div>
    )
  }
  return (
    <div ref={pageRef} data-slot="pi-settings-page" data-pi-usage-host="cursor" className="absolute inset-0 overflow-y-auto [scrollbar-width:none]">
      <div className="mx-auto flex w-[800px] items-start gap-10 pt-11 pb-12">
        <MarketplaceNav
          title={t("Settings")}
          // Nav title contrast (§4.6, similar to R2-C-m1): default --cw-text-3 is 3.59 on #F7F7F7; use secondary (4.98; both are #8E8E93 in dark mode)
          titleClassName={C_SECONDARY}
          groups={[
            {
              items: PERSONAL_NAV_IDS.filter((id) => !(isStatic && (id === "usage" || id === "mobile"))).map((id) => ({ id, label: SECTION_LABEL[id] })),
            },
            { items: SUPPORT_NAV_IDS.map((id) => ({ id, label: SECTION_LABEL[id] })) },
          ]}
          selectedId={activeSection}
          onSelect={(id) => {
            setActiveSection(id)
            pageRef.current?.querySelector<HTMLElement>(`[data-settings-section="${id}"]`)?.scrollIntoView({ block: "start" })
          }}
          data-cw-id="pi-settings-nav"
          className="sticky top-11 w-[200px] shrink-0"
        />
        <div className="w-[560px] min-w-0 pt-[3px]">
          <PiSettingsSections variant={variant} {...data} />
        </div>
      </div>
    </div>
  )
}
