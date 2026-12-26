/**
 * Settings v2 host wiring (P13).
 *
 * Settings pages only write local prefs; this component wires those prefs to host behavior without modifying the pages:
 *   - Default device: auto-selected after connect (when none selected or current is offline; never overrides manual selection in this session);
 *   - Notifications: title prefix / favicon badge / sound / in-app notices respect prefs.notifications and privacyMode;
 *   - Shortcuts: window keydown -> prefs.shortcuts -> existing act / composer / relay actions;
 *   - Privacy: passes prefs.privacyMode to root (data-pi-privacy + <html> mirror);
 *   - Appearance: mirrors reduced motion, accent / font size / density / UI font to <html> (consumed by pi-theme.css).
 *
 * Shared by production PiApp and dev gallery #/live; static gallery can disable notifications/shortcuts
 * to avoid side effects in screenshots. Shortcuts yield completely while Settings is open (page handles recording/validation).
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import "@fontsource-variable/inter/wght.css"
import "@fontsource-variable/geist/wght.css"
import "@fontsource/jetbrains-mono/400.css"
import "@fontsource/jetbrains-mono/500.css"
import { PiPrivacyProvider, PiSendKeyProvider } from "@/pi/headless"
import { PiSettingsShortcutsProvider } from "./usePiShellShortcuts.ts"
import { modelRowsOf, thinkingSegmentsOf } from "@/pi/model/models"
import { openSessionRow } from "@/pi/model/sidebarSource"
import {
  appearanceAttrsOf,
  browserShortcutHintOf,
  defaultDevicePickOf,
  notificationAwayOk,
  PI_APPEARANCE_ATTRS,
  notificationGateOf,
  shortcutBlockedByFocus,
  shortcutBlockedByOverlay,
  shortcutHasStrongModifier,
  shortcutHitOf,
  shortcutIndex,
  titleCompletionEnabled,
  titleWaitingCountOf,
} from "@/pi/model/settingsHost"
import { piPlatformOf } from "@/pi/model/shortcuts"
import { focusKindOf } from "@/pi/hooks/usePiShortcuts"
import { useCompletionNotice, useWaitingNotice } from "@/pi/hooks/useCompletionNotice"
import { useAndroidLiveUpdate } from "@/pi/hooks/useAndroidLiveUpdate"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { toggleSidebarOrDrawer } from "@/pi/hooks/useSidebarDrawer"
import { sidebarSessionKeyOf } from "@/pi/sidebar/model.ts"
import { PI_SIDEBAR_COPY } from "@/pi/sidebar/types.ts"
import { useSidebarLocalState, type SidebarLocalState } from "@/pi/sidebar/useSidebarLocal"
import { usePageTitle } from "@/chat/hooks"
import { pageAway, useCompletionBadge } from "@/chat/composer/faviconBadge"
import { useCompletionSound } from "@/chat/composer/sound"
import type { PiUi, PiUiActions } from "@/pi/hooks/usePiUiState"
import type { Relay } from "@/relay/useRelay"
import { attentionItemsOf, attentionWaitingCountOf } from "@/relay/attention"
import { settingsRoomReady } from "@/pi/settings/pages/settingsWrite.ts"
import { SETTINGS_CONTENT_WIDTH_DEFAULT, type SettingsPrefs } from "@/pi/settings/types.ts"
import { t, tpl } from "../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* Default device                                                      */
/* ------------------------------------------------------------------ */

function useDefaultDeviceSelection(relay: Relay, prefs: SettingsPrefs, enabled: boolean): void {
  /** Once the user manually picks a device in this session, default device never overrides it. */
  const manual = useRef(false)
  /** Default device ID already auto-applied (each ID is applied only once). */
  const applied = useRef<string | null>(null)
  /** Last observed selected device; treat a change as manual only after user interaction. */
  const lastSelected = useRef(relay.selectedDeviceId)
  const interacted = useRef(false)

  useEffect(() => {
    const mark = () => {
      interacted.current = true
    }
    window.addEventListener("pointerdown", mark, { capture: true, passive: true })
    window.addEventListener("keydown", mark, { capture: true })
    window.addEventListener("touchstart", mark, { capture: true, passive: true })
    return () => {
      window.removeEventListener("pointerdown", mark, { capture: true })
      window.removeEventListener("keydown", mark, { capture: true })
      window.removeEventListener("touchstart", mark, { capture: true })
    }
  }, [])

  useEffect(() => {
    const current = relay.selectedDeviceId
    if (current === lastSelected.current) return
    // Ignore the default device just applied by host; any other change after user interaction counts as manual.
    if (current && current !== applied.current && interacted.current) manual.current = true
    lastSelected.current = current
  }, [relay.selectedDeviceId])

  const selectDevice = relay.selectDevice
  const devices = relay.devices
  const selectedDeviceId = relay.selectedDeviceId
  const defaultDeviceId = prefs.defaultDeviceId
  const autoConnectDevice = prefs.autoConnectDevice
  const authed = relay.authed
  useEffect(() => {
    if (!enabled || !authed) return
    const pick = defaultDevicePickOf({
      devices,
      selectedDeviceId,
      defaultDeviceId,
      manual: manual.current,
      appliedDefaultId: applied.current,
      autoConnectDevice,
    })
    if (!pick) return
    applied.current = pick
    selectDevice(pick)
  }, [enabled, authed, devices, selectedDeviceId, defaultDeviceId, autoConnectDevice, selectDevice])
}

/* ------------------------------------------------------------------ */
/* Shortcut actions                                                    */
/* ------------------------------------------------------------------ */

interface ShortcutContext {
  relay: Relay
  ui: PiUi
  act: PiUiActions
  sidebar: SidebarLocalState
  keyboardOpen: boolean
}

/** When focus is on a button / link / menu item, bare keys (Enter / Space / Esc) belong to it. */
function isInteractiveTarget(target: EventTarget | null): boolean {
  const element = target as { closest?: (selector: string) => unknown } | null
  if (!element || typeof element.closest !== "function") return false
  return !!element.closest('button, a[href], [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="switch"], summary')
}

function errorTextOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message.trim() : ""
  return message || fallback
}

/** Click existing composer send button so slash commands / validation / send lock reuse the standard path. */
function clickComposerSend(): boolean {
  if (typeof document === "undefined") return false
  const button = document.querySelector<HTMLButtonElement>(
    '[data-cw-id="pi-composer-send"], [data-cw-id="pi-composer-send-muted"]',
  )
  if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return false
  button.click()
  return true
}

function sendWithDeliveryMode(ctx: ShortcutContext, mode: "steer" | "follow_up"): boolean {
  const { relay } = ctx
  const previous = relay.sendMode
  relay.setSendMode(mode)
  const clicked = clickComposerSend()
  if (!clicked) {
    if (!relay.draft.trim()) {
      relay.setSendMode(previous)
      return false
    }
    void relay.sendText()
  }
  // sendText reads sendModeRef synchronously in this tick; restore the previous delivery mode on the next tick.
  window.setTimeout(() => relay.setSendMode(previous), 0)
  return true
}

function insertNewlineIntoComposer(ctx: ShortcutContext): boolean {
  const { relay } = ctx
  const input =
    document.querySelector<HTMLTextAreaElement>('textarea[data-cw-id="pi-composer-input"]') ??
    document.querySelector<HTMLTextAreaElement>('[data-slot="pi-empty-composer"] textarea, [data-slot="pi-follow-up-composer"] textarea')
  if (!input) {
    if (!relay.draft.trim()) return false
    relay.setDraft(`${relay.draft}\n`)
    return true
  }
  input.focus({ preventScroll: true })
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? start
  const nextValue = `${input.value.slice(0, start)}\n${input.value.slice(end)}`
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
  if (setter) setter.call(input, nextValue)
  else input.value = nextValue
  input.selectionStart = start + 1
  input.selectionEnd = start + 1
  input.dispatchEvent(new Event("input", { bubbles: true }))
  return true
}

/** Expand / collapse all completed thinking blocks: if any is closed, open all; otherwise close all. */
function toggleThinkingBlocks(): boolean {
  const roots = [...document.querySelectorAll<HTMLElement>('[data-pi-part="thinking"]')]
  const triggers = roots
    .map((root) => root.querySelector<HTMLElement>('button[data-cw-id$="-toggle"]'))
    .filter((item): item is HTMLElement => item != null)
  if (!triggers.length) return false
  const anyClosed = roots.some((root) => root.getAttribute("data-state") === "closed")
  for (const trigger of triggers) {
    const root = trigger.closest('[data-pi-part="thinking"]')
    if (anyClosed && root?.getAttribute("data-state") !== "closed") continue
    trigger.click()
  }
  return true
}

function openAdjacentSession(ctx: ShortcutContext, delta: -1 | 1): boolean {
  const { relay, act } = ctx
  const rows = relay.sessionDirectory.sessions
  if (!rows.length) return false
  const current = rows.findIndex((row) => row.id === relay.roomId && (row.deviceId ?? null) === relay.selectedDeviceId)
  const index = current < 0 ? (delta > 0 ? -1 : 0) : current
  const next = rows[(index + delta + rows.length) % rows.length]
  if (!next) return false
  openSessionRow(relay, next, () => act.openSession())
  return true
}

function toggleSidebarFlag(ctx: ShortcutContext, kind: "pin" | "archive"): boolean {
  const { relay, sidebar } = ctx
  if (!relay.roomId) return false
  const key = sidebarSessionKeyOf(relay.selectedDeviceId ?? "", relay.roomId)
  if (kind === "pin") {
    sidebar.togglePin(key)
    relay.notify(PI_SIDEBAR_COPY.pinHint, "warn")
  } else {
    sidebar.toggleArchive(key)
    relay.notify(PI_SIDEBAR_COPY.archiveHint, "warn")
  }
  return true
}

function cycleModel(ctx: ShortcutContext): boolean {
  const { relay } = ctx
  const editor = relay.captureDraft("model")
  void relay
    .runCommand("get_available_models", { availableOnly: true })
    .then(async (data) => {
      if (!editor.active()) return
      const rows = modelRowsOf(data, { model: relay.model, modelMeta: relay.modelMeta }).filter((row) => !row.unconfigured)
      if (!rows.length) {
        relay.notify(t("Unable to load model list right now; not switched"), "warn")
        return
      }
      if (rows.length === 1) {
        relay.notify(t("Only one model is available"), "warn")
        return
      }
      const current = rows.findIndex((row) => row.current)
      const next = rows[(current + 1 + rows.length) % rows.length]
      await relay.runCommand("set_model", { provider: next.provider, modelId: next.modelId })
      if (!editor.active()) return
      relay.notify(tpl`Switched to ${next.name}`)
    })
    .catch((error: unknown) => editor.active() && relay.notify(tpl`Failed to switch model: ${errorTextOf(error, t("Command failed"))}`, "warn"))
  return true
}

function cycleThinkingLevel(ctx: ShortcutContext): boolean {
  const { relay } = ctx
  const editor = relay.captureDraft("thinking")
  void relay
    .runCommand("get_available_thinking_levels")
    .then(async (data) => {
      if (!editor.active()) return
      const levels = thinkingSegmentsOf(data).map((segment) => segment.value)
      if (!levels.length) {
        relay.notify(t("No reasoning levels available for the current model"), "warn")
        return
      }
      const current = levels.indexOf(relay.thinkingLevel)
      const next = levels[(current + 1) % levels.length]
      await relay.runCommand("set_thinking_level", { level: next })
      if (!editor.active()) return
      relay.notify(tpl`Thinking level: ${next}`)
    })
    .catch((error: unknown) => editor.active() && relay.notify(tpl`Failed to switch thinking level: ${errorTextOf(error, t("Command failed"))}`, "warn"))
  return true
}

/** Returns true if handled (caller calls preventDefault); false delegates back to the browser. */
function runShortcutAction(id: keyof SettingsPrefs["shortcuts"], ctx: ShortcutContext): boolean {
  const { relay, act } = ctx
  switch (id) {
    case "newSession":
      act.newSession()
      return true
    case "globalSearch":
      act.setPaletteOpen(true)
      return true
    case "toggleSidebar":
      toggleSidebarOrDrawer(act.toggleSidebar)
      return true
    case "openSettings":
      act.openSettings()
      return true
    case "previousSession":
      return openAdjacentSession(ctx, -1)
    case "nextSession":
      return openAdjacentSession(ctx, 1)
    case "archiveSession":
      return toggleSidebarFlag(ctx, "archive")
    case "pinSession":
      return toggleSidebarFlag(ctx, "pin")
    case "stopGeneration":
      if (!relay.busy || !relay.online) return false
      void relay.abort()
      return true
    case "sendMessage":
      return clickComposerSend() || (relay.draft.trim() ? (void relay.sendText(), true) : false)
    case "insertNewline":
      return insertNewlineIntoComposer(ctx)
    case "switchModel":
      return cycleModel(ctx)
    case "cycleThinkingLevel":
      return cycleThinkingLevel(ctx)
    case "toggleThinkingBlock":
      return toggleThinkingBlocks()
    case "queueSend":
      return sendWithDeliveryMode(ctx, "follow_up")
    case "steerSend":
      return sendWithDeliveryMode(ctx, "steer")
    default:
      return false
  }
}

function useShortcutDispatch(options: {
  relay: Relay
  ui: PiUi
  act: PiUiActions
  prefs: SettingsPrefs
  enabled: boolean
  keyboardOpen: boolean
}): void {
  const { relay, ui, act, prefs, enabled, keyboardOpen } = options
  const sidebar = useSidebarLocalState(relay.serverName || "local", relay.selectedDeviceId ?? "", relay.sidebarOwner)
  const latest = useRef({ relay, ui, act, prefs, sidebar, keyboardOpen })
  useLayoutEffect(() => {
    latest.current = { relay, ui, act, prefs, sidebar, keyboardOpen }
  })
  const platform = useMemo(() => piPlatformOf(typeof navigator === "undefined" ? null : navigator), [])
  const bindings = useMemo(() => shortcutIndex(prefs.shortcuts, platform), [prefs.shortcuts, platform])
  /** Browser-reserved key hint: shown at most once per combo per session. */
  const hinted = useRef(new Set<string>())

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const current = latest.current
      const hit = shortcutHitOf(
        current.prefs.shortcuts,
        {
          key: event.key,
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isComposing: event.isComposing,
          keyCode: event.keyCode,
          repeat: event.repeat,
        },
        platform, bindings,
      )
      if (!hit) return
      // Settings / menus / dialogs / palette own the keyboard when open; bare keys also belong to the input when mobile keyboard is open.
      if (
        shortcutBlockedByOverlay({
          menu: !!current.ui.menu,
          sheet: !!current.ui.sheet,
          dialog: !!current.ui.dialog,
          palette: current.ui.paletteOpen,
          settings: current.ui.view === "settings",
        })
      ) {
        return
      }
      if (shortcutBlockedByFocus(hit.keys, focusKindOf(event.target))) return
      if (current.keyboardOpen && !shortcutHasStrongModifier(hit.keys)) return
      if (isInteractiveTarget(event.target) && !shortcutHasStrongModifier(hit.keys)) return
      const handled = runShortcutAction(hit.id, current)
      if (!handled) return
      event.preventDefault()
      if (hit.browserConflict && !hinted.current.has(hit.signature)) {
        hinted.current.add(hit.signature)
        current.relay.notify(browserShortcutHintOf(hit), "warn")
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enabled, platform, bindings])
}

/* ------------------------------------------------------------------ */
/* Notifications                                                       */
/* ------------------------------------------------------------------ */

/** Whether the page is away (shared definition across badge / sound / in-app notices). */
function usePageAway(): boolean {
  const [away, setAway] = useState(pageAway)
  useEffect(() => {
    const update = () => setAway(pageAway())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])
  return away
}

function useAttentionState(relay: Relay): { waiting: number; waitingKeys: readonly string[]; knownWaitingKeys: readonly string[] } {
  return useMemo(() => {
    const snapshot = {
      currentRoomId: relay.roomId,
      rooms: relay.rooms,
      dialogs: relay.dialogs,
      uiPrompt: relay.uiPrompt,
      turnEnd: relay.turnEnd,
      roomTurnEnds: relay.roomTurnEnds,
      inbox: relay.inbox,
      selectedDevice: relay.selectedDevice,
    }
    const waitingKeysOf = (items: ReturnType<typeof attentionItemsOf>) => items.filter((item) => item.kind === "waiting").map((item) => item.key)
    const items = attentionItemsOf(snapshot)
    return {
      waiting: attentionWaitingCountOf(items),
      waitingKeys: waitingKeysOf(items),
      // Baseline for waiting notices: session-agnostic from roster/ledger so a late-arriving live dialog in the current room is recognized as stale
      knownWaitingKeys: waitingKeysOf(attentionItemsOf({ ...snapshot, currentRoomId: "", dialogs: [], uiPrompt: null })),
    }
  }, [relay.roomId, relay.rooms, relay.dialogs, relay.uiPrompt, relay.turnEnd, relay.roomTurnEnds, relay.inbox, relay.selectedDevice])
}

/* ------------------------------------------------------------------ */
/* Host component                                                      */
/* ------------------------------------------------------------------ */

function useApprovalPolicySync(relay: Relay, prefs: SettingsPrefs, enabled: boolean): void {
  const effectiveScope =
    prefs.approvalScope === "full" && !prefs.approvalUnlockHighRisk ? "workspace" : prefs.approvalScope
  const allowlistKey = JSON.stringify(prefs.approvalUseAllowlist ? prefs.approvalAllowlist : [])
  const canSync =
    enabled &&
    settingsRoomReady({
      authed: relay.authed,
      browserOnline: relay.browserOnline,
      online: relay.online,
      roomId: relay.roomId,
      lazySession: relay.lazySession,
    }) &&
    typeof relay.runCommand === "function"

  const runCommand = relay.runCommand
  const revision = relay.rooms.find(room => room.id === relay.roomId)?.hostRevision
  const sent = useRef(new Map<string, { policy: string }>())
  const notify = relay.notify
  useEffect(() => {
    if (!relay.authed) sent.current.clear()
    const live = new Set(relay.rooms.map(room => room.hostRevision))
    for (const tag of sent.current.keys()) if (!live.has(tag)) sent.current.delete(tag)
  }, [relay.authed, relay.rooms])
  useEffect(() => {
    if (!canSync || !relay.roomId || typeof runCommand !== "function") return
    const allowlist = JSON.parse(allowlistKey) as string[]
    // A preference write is not a metadata read. Do not send another
    // copy simply because a user looked at this running session again.
    const current = { policy: JSON.stringify([effectiveScope, allowlist]) }
    if (revision && sent.current.get(revision)?.policy === current.policy) return
    if (revision) sent.current.set(revision, current)
    let active = true
    void runCommand("set_approval_policy", { scope: effectiveScope, allowlist }, relay.roomId)
      .catch((error: unknown) => {
        if (revision && sent.current.get(revision) !== current) return
        if (revision) sent.current.delete(revision)
        if (active && (error as { code?: unknown } | null)?.code !== "unknown_command") {
          notify(t("Approval settings were not confirmed. Check them before continuing."), "warn")
        }
      })
    return () => { active = false }
  }, [canSync, runCommand, relay.roomId, revision, effectiveScope, allowlistKey, notify])
}

export interface PiSettingsHostProps {
  relay: Relay
  ui: PiUi
  act: PiUiActions
  keyboardOpen?: boolean
  /** Consume notification prefs (title / badge / sound / in-app notices). Default true. */
  notifications?: boolean
  /** Consume shortcut prefs (window keydown). Default true. */
  shortcuts?: boolean
  /** Consume default device pref (auto-select after connect). Default true. */
  defaultDevice?: boolean
  children: ReactNode
}

export function PiSettingsHost({
  relay,
  ui,
  act,
  keyboardOpen = false,
  notifications = true,
  shortcuts = true,
  defaultDevice = true,
  children,
}: PiSettingsHostProps) {
  const prefs = usePiSettingsPrefs()
  const gate = useMemo(() => notificationGateOf(prefs), [prefs])
  const attention = useAttentionState(relay)
  const waiting = attention.waiting
  const away = usePageAway()

  useDefaultDeviceSelection(relay, prefs, defaultDevice)
  useApprovalPolicySync(relay, prefs, relay.authed)
  useShortcutDispatch({ relay, ui, act, prefs, enabled: shortcuts, keyboardOpen })

  // Four notification consumers: disabled prefs suppress notices; privacyMode keeps session text out of the title.
  // "Only when away" also applies to waiting badge; "Always notify" keeps waiting badge visible.
  const waitingVisible = notifications ? titleWaitingCountOf(gate, notificationAwayOk(gate, away) ? waiting : 0) : 0
  usePageTitle(relay, waitingVisible, {
    completion: notifications && titleCompletionEnabled(gate),
    privacy: gate.privacy,
    always: !gate.onlyWhenAway,
  })
  useCompletionBadge(relay, waitingVisible, {
    enabled: notifications && gate.badge,
    waitingEnabled: gate.waiting,
    doneEnabled: gate.complete,
    errorEnabled: gate.error,
    onlyWhenAway: gate.onlyWhenAway,
  })
  useCompletionSound(relay, {
    enabled: notifications && gate.sound,
    doneEnabled: gate.complete,
    errorEnabled: gate.error,
    onlyWhenAway: gate.onlyWhenAway,
  })
  useCompletionNotice(relay, { gate, enabled: notifications })
  useAndroidLiveUpdate(relay, notifications)
  // Waiting notices: newly appearing waiting entries -> in-app notice + sound (still gated by toggles / only-when-away / always);
  // build baseline only after connecting and receiving roster/ledger so items already pending at load do not fire.
  useWaitingNotice(relay, {
    gate,
    enabled: notifications,
    waitingKeys: attention.waitingKeys,
    knownKeys: attention.knownWaitingKeys,
    ready: relay.authed,
  })

  // Sync host theme when prefs.appearanceTheme changes (reset, import, or cross-tab sync).
  const prevAppearanceTheme = useRef(prefs.appearanceTheme)
  useEffect(() => {
    if (prevAppearanceTheme.current === prefs.appearanceTheme) return
    prevAppearanceTheme.current = prefs.appearanceTheme
    if (ui.prefs.theme !== prefs.appearanceTheme) {
      act.setPref("theme", prefs.appearanceTheme)
    }
  }, [prefs.appearanceTheme, ui.prefs.theme, act])

  // Reduce motion (settings v2 pref -> app root): mirror the pref onto <html> so the
  // pi-theme.css kill switch keyed on [data-pi-reduced-motion="on"] stills the whole app,
  // not just the settings subtree. prefs come from usePiSettingsPrefs above, so toggling
  // the Appearance setting lands here on the same frame it is written. The JS gates read
  // the same pref through useReducedMotion (OR with the OS preference).
  useLayoutEffect(() => {
    const el = document.documentElement
    if (prefs.reducedMotion) el.setAttribute("data-pi-reduced-motion", "on")
    else el.removeAttribute("data-pi-reduced-motion")
    return () => {
      if (el.getAttribute("data-pi-reduced-motion") === "on") el.removeAttribute("data-pi-reduced-motion")
    }
  }, [prefs.reducedMotion])

  // Mirror appearance attrs (accent / font size / density / UI font) onto <html>: pi-theme.css §5 updates tokens by attribute
  // so portaled menus, sidebar, and settings update together; default values omit the attribute
  const { accent, fontSize, density, uiFont } = prefs
  useLayoutEffect(() => {
    const el = document.documentElement
    const attrs = appearanceAttrsOf({ accent, fontSize, density, uiFont })
    for (const name of PI_APPEARANCE_ATTRS) {
      const value = attrs[name]
      if (value) el.setAttribute(name, value)
      else el.removeAttribute(name)
    }
    return () => {
      for (const name of PI_APPEARANCE_ATTRS) el.removeAttribute(name)
    }
  }, [accent, fontSize, density, uiFont])

  // Apply monospace font and content width globally: defaults are JetBrains Mono / 860px; overrides sync to <html> and CSS var
  const { monoFont, contentWidth } = prefs
  useLayoutEffect(() => {
    const el = document.documentElement
    if (monoFont === "system") el.setAttribute("data-pi-mono-font", "system")
    else el.removeAttribute("data-pi-mono-font")
    if (contentWidth !== SETTINGS_CONTENT_WIDTH_DEFAULT) {
      el.setAttribute("data-pi-content-width", "custom")
      el.style.setProperty("--cw-pi-user-content-w", `${contentWidth}px`)
    } else {
      el.removeAttribute("data-pi-content-width")
      el.style.removeProperty("--cw-pi-user-content-w")
    }
    return () => {
      el.removeAttribute("data-pi-mono-font")
      el.removeAttribute("data-pi-content-width")
      el.style.removeProperty("--cw-pi-user-content-w")
    }
  }, [monoFont, contentWidth])

  return (
    <PiPrivacyProvider value={gate.privacy}>
      <PiSendKeyProvider value={prefs.sendKey}>
        <PiSettingsShortcutsProvider value={shortcuts}>{children}</PiSettingsShortcutsProvider>
      </PiSendKeyProvider>
    </PiPrivacyProvider>
  )
}
