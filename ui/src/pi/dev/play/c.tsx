/*
 * Track c interactive widgets (#/play, R2/p4-lanes.md §4): dock (composer, tray, status line), new-session page, settings page, section C sheets and overlays.
 * Owned by track c: real input, / @ menus, + / model / delivery / device / folder menus (desktop anchored menu, phone sheet), command palette (⌘K / slash /commands),
 * tray panels (queue, tasks), usage dialog, display options, and settings page. PlayApp.tsx only imports PlayDock / PlayNewSession / PlaySettings /
 * PlayCSheets / PlayCOverlays; PlayDisplayOptionsMenu + C_SHEET_DISPLAY_OPTIONS are exported for track a's account footer sliders (lane-requests/p4-c.md).
 *
 * Track c's own state (draft, mentions, model, delivery, prefs, new-session device / folder, tray panel, usage dialog) lives in this file's small store:
 * PlayDock, PlayCSheets, and PlayCOverlays sit in separate slots in PlayApp with no shared track-c ancestor. Keyed by preset id (resets on route change).
 * Shell state (view, running, active phone sheet, command palette open state) still goes through ui / act.
 */
import { useRef, useSyncExternalStore, type ReactNode } from "react"
import { MenuItem } from "@/components/kit"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { ModelExplainerCard } from "@/components/kit/menu/ModelExplainerCard"
import { PiTaskPanel } from "@/components/pi/conversation/PiTaskPanel"
import {
  PiAttachMenu,
  PiComposerDock,
  PiDeliveryOptions,
  PiDisplayOptions,
  PiFolderBrowser,
  PiFolderPicker,
  PiMenuCloseContext,
  PiModelMenu,
  PiQueuePanel,
  PiUsageDialog,
  type CImage,
  type CPrefs,
  type PiAttachPick,
  type PiTrayItem,
  type SlashRow,
} from "@/components/pi/composer"
import { PiCommandPalette, type PiPaletteRun } from "@/components/pi/composer/PiCommandPalette"
import { PiEmptyComposer, type PiEmptyMenu } from "@/components/pi/composer/PiEmptyComposer"
import { PiSettingsPage } from "@/components/pi/composer/PiSettingsPage"
import type { PiRemoteQueueState } from "@/components/pi/shared/types"
import { PiDeviceMenu, PiPhonePage, PiSheet, PiTopBar } from "@/components/pi/shared"
import { BROWSE_REASON } from "@/pi/model/folderBrowser"
import { deviceScopeLabel } from "@/pi/model/newSession"
import { TASKS, TRAY_CHANGES, TRAY_TASKS, TRAY_TERMINAL } from "@/pi/dev/fixtures/gallery/b"
import {
  C_HOST_QUEUE,
  C_MODELS,
  C_NOW,
  C_PREFS,
  C_REMOTE_QUEUE,
  C_STATS,
  GEMINI_EXPLAINER,
  MENTION_POOL,
  NEW_SESSION_SUGGESTIONS,
  PALETTE_COMMANDS,
  PALETTE_SESSIONS,
  RECENT_FOLDERS,
  THINKING_CURRENT,
  THINKING_LEVELS,
  slashBrowseGroups,
} from "@/pi/dev/fixtures/gallery/c"
import { MOCK_DEVICES, MOCK_NOW, MOCK_RELAY_HOST, MOCK_USAGE, mockSessionCounts } from "@/pi/dev/fixtures/gallery/shared"
import { PlayApproval, PlayStickTray } from "./b"
import { B_SHEET_TASKS } from "./presets-b"
import type { PlaySlotProps } from "./state"

/* ======================= sheet / overlay ids (prefixed with track name, used by act.openSheet) ======================= */

export const C_SHEET_ATTACH = "c:attach"
export const C_SHEET_MODEL = "c:model"
export const C_SHEET_DELIVERY = "c:delivery"
export const C_SHEET_QUEUE = "c:queue"
/** Display options (phone list page footer sliders -> act.openSheet(C_SHEET_DISPLAY_OPTIONS), wired by track a) */
export const C_SHEET_DISPLAY_OPTIONS = "c:display-options"
/** Four sheets on the new-session page: c:new-device / c:new-folder / c:new-plus / c:new-model */
const NEW_SHEET_PREFIX = "c:new-"

/* ======================= track c store ======================= */

interface CPlayState {
  draft: string
  mentions: string[]
  images: CImage[]
  /** Active model (key in C_MODELS) */
  model: string
  thinking: string
  delivery: "steer" | "follow_up"
  prefs: CPrefs
  /** New session: device id, folder (full path), draft, open desktop menu */
  device: string
  folder: string
  newDraft: string
  newMenu: PiEmptyMenu | null
  /** P9 C: folder browser open (desktop PiDialog / phone full-height sheet) */
  browsing: boolean
  /** Desktop dock + / model menus */
  plus: boolean
  modelMenu: boolean
  /** Panel above desktop tray */
  panel: "queue" | "tasks" | null
  /** Usage dialog; focus return target on close (data-cw-id; omitted = prior focus) */
  usage: boolean
  usageReturn: string | null
  queue: PiRemoteQueueState
  /** Last track-c action (reflected on dock's data-pi-play-c-last for inspection and test assertions) */
  last: string | null
}

type CPatch = Partial<CPlayState> | ((cur: CPlayState) => Partial<CPlayState>)

function initialState(screen: string): CPlayState {
  return {
    draft: "",
    mentions: [],
    images: [],
    model: C_MODELS.find((m) => m.current)?.key ?? C_MODELS[0]!.key,
    thinking: THINKING_CURRENT,
    delivery: "steer",
    prefs: { ...C_PREFS },
    device: MOCK_DEVICES[0]?.id ?? "",
    folder: "/Users/dev/code/pi-remote",
    newDraft: "",
    newMenu: screen === "new-session-picker" ? "folder" : null,
    browsing: false,
    plus: false,
    modelMenu: false,
    panel: screen === "queue-panel" ? "queue" : null,
    usage: screen === "dialog-usage",
    usageReturn: null,
    queue: C_REMOTE_QUEUE,
    last: null,
  }
}

let current: { screen: string; state: CPlayState } | null = null
const listeners = new Set<() => void>()
function readState(screen: string): CPlayState {
  if (!current || current.screen !== screen) current = { screen, state: initialState(screen) }
  return current.state
}
function writeState(screen: string, patch: CPatch) {
  const cur = readState(screen)
  current = { screen, state: { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) } }
  for (const listener of [...listeners]) listener()
}
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function useCPlay(screen: string): [CPlayState, (patch: CPatch) => void] {
  const state = useSyncExternalStore(
    subscribe,
    () => readState(screen),
    () => readState(screen),
  )
  return [state, (patch) => writeState(screen, patch)]
}

/* ======================= Helpers ======================= */

const SLASH_GROUPS = slashBrowseGroups()
/** Commands taking arguments: selecting inserts "/cmd " into the input for the user to finish; others execute immediately */
const SLASH_WITH_ARG = new Set(["model", "thinking", "name", "follow"])
const GEMINI = "google/gemini-2.5-pro"

const byCwId = (id: string) => () => document.querySelector<HTMLElement>(`[data-cw-id="${id}"]`)
const focusLater = (id: string) => window.setTimeout(() => byCwId(id)()?.focus({ preventScroll: true }), 30)

function modelsOf(key: string) {
  return C_MODELS.map((m) => ({ ...m, current: m.key === key }))
}
/** Short model label in composer: strips vendor prefix (matching "Sonnet 4.5" in C_MODEL_LABEL) */
function modelLabel(key: string): string {
  const m = C_MODELS.find((x) => x.key === key)
  return (m?.name ?? key).replace(/^Claude /, "")
}
function queueCount(q: PiRemoteQueueState): number {
  return q.items.filter((i) => i.status === "pending").length + C_HOST_QUEUE.steering.length + C_HOST_QUEUE.followUp.length
}
function baseName(path: string): string {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? path
}

/* P9 C: folder menu / browser for new session (fake device on #/play): mocks a newer attach whose browse root is the user's home directory */
const PLAY_HOME = "/Users/dev"
const PLAY_DIR_TREE: Record<string, { name: string; path: string }[]> = {
  "/Users/dev": [
    { name: "code", path: "/Users/dev/code" },
    { name: "work", path: "/Users/dev/work" },
    { name: "Desktop", path: "/Users/dev/Desktop" },
    { name: ".config", path: "/Users/dev/.config" },
  ],
  "/Users/dev/code": [
    { name: "pi-remote", path: "/Users/dev/code/pi-remote" },
    { name: "notes-app", path: "/Users/dev/code/notes-app" },
    { name: "dotfiles", path: "/Users/dev/code/dotfiles" },
    { name: ".git", path: "/Users/dev/code/.git" },
  ],
  "/Users/dev/work": [
    { name: "billing-service", path: "/Users/dev/work/billing-service" },
    { name: "infra", path: "/Users/dev/work/infra" },
  ],
  "/Users/dev/code/pi-remote": [
    { name: "src", path: "/Users/dev/code/pi-remote/src" },
    { name: "test", path: "/Users/dev/code/pi-remote/test" },
  ],
  "/Users/dev/code/pi-remote/src": [
    { name: "components", path: "/Users/dev/code/pi-remote/src/components" },
    { name: "pi", path: "/Users/dev/code/pi-remote/src/pi" },
  ],
}

/** Mock list_dirs: recognizes directories in PLAY_DIR_TREE only; filters dotfiles when showHidden is false */
async function playListDirs(path?: string, showHidden?: boolean) {
  const dir = path || PLAY_HOME
  const entries = (PLAY_DIR_TREE[dir] ?? []).filter((entry) => showHidden === true || !entry.name.startsWith("."))
  const parent = dir === PLAY_HOME ? null : dir.split("/").slice(0, -1).join("/") || PLAY_HOME
  return { root: PLAY_HOME, path: dir, parent, entries, truncated: false }
}

/** Folder data for this mock device: allowlist + recent (deduped); browsing degrades when offline */
function playFolderData(device: (typeof MOCK_DEVICES)[number]) {
  const knownFolders = [...device.projects]
  for (const path of RECENT_FOLDERS) if (device.projects.some((p) => path.startsWith(p)) && !knownFolders.includes(path)) knownFolders.push(path)
  const online = device.online
  return {
    scopeLabel: deviceScopeLabel(device, MOCK_DEVICES),
    knownFolders,
    canBrowse: online,
    browseReason: online ? null : BROWSE_REASON.offline,
  }
}

/** Provides PiMenuCloseContext to menu content inside a sheet so picking a listbox row (model, folder) closes the sheet */
function SheetHost({ close, children }: { close: () => void; children: ReactNode }) {
  return <PiMenuCloseContext.Provider value={close}>{children}</PiMenuCloseContext.Provider>
}

/** Desktop model menu content (shared by dock and new session) */
function ModelMenuContent({ c, set, variant }: { c: CPlayState; set: (patch: CPatch) => void; variant: "desktop" | "phone" }) {
  return (
    <PiModelMenu
      variant={variant}
      models={modelsOf(c.model)}
      thinkingLevels={THINKING_LEVELS}
      thinking={c.thinking}
      onSelectModel={(model) => set({ model, last: `model:${model}` })}
      onThinkingChange={(thinking) => set({ thinking })}
      explainerFor={(key) =>
        key === GEMINI ? (
          // Pricing row uses Pi warning amber (--cw-orange is only 3.1:1 on white), matching screen c/model-menu
          <ModelExplainerCard data-cw-id="pi-model-explainer" explainer={GEMINI_EXPLAINER} className="[--cw-orange:var(--cw-pi-warning,#8A6516)]" />
        ) : null
      }
    />
  )
}

/** Handles picking an item in the + menu (used by dock) */
function useAttachPick(screen: string, set: (patch: CPatch) => void) {
  const imageInput = useRef<HTMLInputElement>(null)
  const textInput = useRef<HTMLInputElement>(null)
  const pick = (key: PiAttachPick) => {
    if (key === "image") imageInput.current?.click()
    else if (key === "text") textInput.current?.click()
    else if (key === "commands") {
      // "Commands…" types / into the input (slash menu opens from input content)
      set({ draft: "/", last: "attach:commands" })
      focusLater("pi-composer-input")
    } else set({ usage: true, usageReturn: "pi-composer-plus", last: "attach:usage" })
  }
  const inputs = (
    <>
      <input
        ref={imageInput}
        type="file"
        hidden
        multiple
        accept="image/png,image/jpeg,image/gif,image/webp"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? [])
          event.currentTarget.value = ""
          writeState(screen, (cur) => ({
            images: [...cur.images, ...files.map((f) => ({ mimeType: f.type || "image/png", bytes: f.size }))].slice(0, 5),
            last: "attach:image",
          }))
        }}
      />
      <input
        ref={textInput}
        type="file"
        hidden
        accept="text/*,.md,.txt,.json,.ts,.tsx,.js,.py,.sh,.go"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (!file || file.size > 64 * 1024) return
          void file.text().then((text) => writeState(screen, (cur) => ({ draft: cur.draft + text, last: "attach:text" })))
        }}
      />
    </>
  )
  return { pick, inputs }
}

/* ======================= dock ======================= */

/** Session dock: running = S3 / S4 (filled stop/send circle + bare stop, Esc layer 3 stops it), otherwise S0 / S1 */
export function PlayDock({ ui, act, variant }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  const phone = variant === "phone"
  const { pick, inputs } = useAttachPick(ui.screen, set)
  const hasContent = c.draft.trim().length > 0 || c.images.length > 0
  const state = ui.running ? (hasContent ? "S4" : "S3") : hasContent ? "S1" : "S0"
  const queueN = queueCount(c.queue)
  // Track b's approval-waiting: approval card sits inside dock (PlayApproval), input is read-only with reason under the box (matching gallery screen b/approval-waiting)
  const approval = ui.screen === "approval-waiting"
  const tray: PiTrayItem[] = approval
    ? [{ ...TRAY_CHANGES, active: !phone && ui.pane === "changes" }]
    : ui.running
    ? [
        // Phone task sheet belongs to track b (PlayBSheets, B_SHEET_TASKS); desktop task popover above tray lives here
        { ...TRAY_TASKS, active: phone ? ui.sheet === B_SHEET_TASKS : c.panel === "tasks" },
        ...(ui.screen === "queue-panel" && queueN > 0
          ? [{ kind: "queue" as const, label: `Queue ${queueN}`, active: phone ? ui.sheet === C_SHEET_QUEUE : c.panel === "queue" }]
          : []),
        { ...TRAY_TERMINAL, active: !phone && ui.pane === "terminal" },
        { ...TRAY_CHANGES, active: !phone && ui.pane === "changes" },
      ]
    : [{ ...TRAY_CHANGES, active: ui.pane === "changes" }]
  const panelKind = phone ? null : c.panel === "queue" && queueN === 0 ? null : c.panel
  const onTrayItem = (kind: PiTrayItem["kind"]) => {
    if (kind === "tasks" || kind === "queue") {
      if (phone) act.openSheet(kind === "tasks" ? B_SHEET_TASKS : C_SHEET_QUEUE)
      else set({ panel: c.panel === kind ? null : kind })
      return
    }
    if (kind !== "terminal" && kind !== "changes") return
    // Terminal / Changes: toggle right pane (phone pushed page belongs to track b)
    if (!phone) act.setPane(ui.pane === kind ? null : kind)
  }
  const runSlash = (row: SlashRow) => {
    if (SLASH_WITH_ARG.has(row.key)) {
      set({ draft: `${row.name} ` })
      return
    }
    set({ draft: "", last: `slash:${row.name}` })
    if (row.key === "new") act.newSession()
    else if (row.key === "settings") act.openSettings()
    else if (row.key === "commands") act.setPaletteOpen(true)
    else if (row.key === "stats" || row.key === "usage") set({ usage: true, usageReturn: "pi-composer-input" })
  }
  const sheetToggle = (id: string) => (open: boolean) => (open ? act.openSheet(id) : act.closeSheet())
  return (
    <>
      {/* Track b stick state (D21): when transcript scrolls off bottom, tray shows "Scroll to bottom" button and new message count */}
      <PlayStickTray>
        {(stick) => (
          <PiComposerDock
            {...stick}
            data-pi-play-c-last={c.last ?? undefined}
            variant={variant}
            state={state}
            approval={approval ? <PlayApproval ui={ui} act={act} variant={variant} /> : undefined}
            blockedBy={approval ? "approval" : null}
            draft={c.draft}
            onDraftChange={(draft) => set({ draft })}
            mentions={c.mentions}
            onMentionsChange={(mentions) => set({ mentions })}
            images={c.images}
            onRemoveImage={(index) => set({ images: c.images.filter((_, i) => i !== index) })}
            model={{ name: modelLabel(c.model), thinking: c.thinking }}
            tray={tray}
            onTrayItem={onTrayItem}
            panel={panelKind === "queue" ? (
              <PiQueuePanel
                variant="desktop"
                remote={c.queue}
                host={C_HOST_QUEUE}
                now={C_NOW}
                onAction={(id, action) =>
                  action === "cancel"
                    ? set({ queue: { ...c.queue, items: c.queue.items.filter((i) => i.id !== id) }, last: `queue:cancel:${id}` })
                    : set({ last: `queue:${action}:${id}` })
                }
              />
            ) : panelKind === "tasks" ? (
              <PiTaskPanel tasks={TASKS} />
            ) : undefined}
            onPanelClose={() => set({ panel: null })}
            status={
              approval
                ? { device: "MacBook Pro", branch: "main", note: "Answer the question above first", tone: "warn" }
                : ui.running
                  ? { device: "MacBook Pro", branch: "main", delivery: c.delivery, running: true }
                  : { device: "MacBook Pro", branch: "main" }
            }
            onDeliveryChange={(delivery) => set({ delivery })}
            deliveryOpen={phone ? ui.sheet === C_SHEET_DELIVERY : undefined}
            onDeliveryOpenChange={phone ? sheetToggle(C_SHEET_DELIVERY) : undefined}
            plusOpen={phone ? ui.sheet === C_SHEET_ATTACH : c.plus}
            onPlusOpenChange={phone ? sheetToggle(C_SHEET_ATTACH) : (plus) => set({ plus })}
            plusMenu={phone ? undefined : <PiAttachMenu variant="desktop" className="w-[280px]" onPick={pick} />}
            modelOpen={phone ? ui.sheet === C_SHEET_MODEL : c.modelMenu}
            onModelOpenChange={phone ? sheetToggle(C_SHEET_MODEL) : (modelMenu) => set({ modelMenu })}
            modelMenu={phone ? undefined : <ModelMenuContent c={c} set={set} variant="desktop" />}
            slashGroups={SLASH_GROUPS}
            onSlashCommand={runSlash}
            mentionPool={MENTION_POOL}
            onSend={() => set({ draft: "", mentions: [], images: [], last: "send" })}
            onStop={act.stop}
          />
        )}
      </PlayStickTray>
      {inputs}
    </>
  )
}

/* ======================= New session ======================= */

function NewComposer({ ui, act, variant }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  const phone = variant === "phone"
  const device = MOCK_DEVICES.find((d) => d.id === c.device) ?? MOCK_DEVICES[0]!
  const folders = playFolderData(device)
  const phoneOpen = ui.sheet?.startsWith(NEW_SHEET_PREFIX) ? (ui.sheet.slice(NEW_SHEET_PREFIX.length) as PiEmptyMenu) : null
  const selectDevice = (id: string) => {
    const next = MOCK_DEVICES.find((d) => d.id === id)
    if (!next) return
    // Switched device: fall back to its first project if current folder is outside its allowed list
    set((cur) => ({ device: id, folder: next.projects.includes(cur.folder) ? cur.folder : (next.projects[0] ?? ""), last: `device:${id}` }))
  }
  return (
    <PiEmptyComposer
      variant={variant}
      data-pi-play-c-last={c.last ?? undefined}
      device={{ name: device.name, platform: device.platform, offline: !device.online }}
      folder={c.folder ? baseName(c.folder) : null}
      model={{ name: modelLabel(c.model), thinking: c.thinking }}
      draft={c.newDraft}
      onDraftChange={(newDraft) => set({ newDraft })}
      // pi starts only on send (awaiting user confirmation 12): jump straight to session view here
      onSend={() => {
        set({ newDraft: "", last: "new:send" })
        act.openSession()
      }}
      open={phone ? phoneOpen : c.newMenu}
      onOpenChange={phone ? (which) => (which ? act.openSheet(`${NEW_SHEET_PREFIX}${which}`) : act.closeSheet()) : (newMenu) => set({ newMenu })}
      deviceMenu={
        phone ? undefined : (
          <PiDeviceMenu
            devices={MOCK_DEVICES}
            counts={mockSessionCounts()}
            value={device.id}
            title="Run on"
            now={MOCK_NOW}
            onSelect={selectDevice}
            footer={<MenuItem onSelect={() => set({ last: "device:pair" })}>Pair new device…</MenuItem>}
          />
        )
      }
      folderMenu={
        phone ? undefined : (
          <PiFolderPicker
            variant="desktop"
            scopeLabel={folders.scopeLabel}
            platform={device.platform}
            recent={RECENT_FOLDERS.filter((p) => device.projects.includes(p))}
            knownFolders={folders.knownFolders}
            canBrowse={folders.canBrowse}
            browseReason={folders.browseReason}
            homeRoots={[PLAY_HOME]}
            value={c.folder}
            onBrowse={() => set({ browsing: true, last: "folder:browse" })}
            onSelect={(folder) => set({ folder, last: `folder:${folder}` })}
          />
        )
      }
      plusMenu={phone ? undefined : <PiAttachMenu variant="desktop" className="w-[280px]" commandsDisabled onPick={(k) => set({ last: `new-attach:${k}` })} />}
      below={variant === "desktop" ? <SuggestionPills data-cw-id="pi-new-suggestions" items={NEW_SESSION_SUGGESTIONS} /> : undefined}
    />
  )
}

/** Four phone sheets on the new-session page (device, folder, +, model) */
function NewSheets({ ui, act }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  const device = MOCK_DEVICES.find((d) => d.id === c.device) ?? MOCK_DEVICES[0]!
  const folders = playFolderData(device)
  const close = act.closeSheet
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  const which = ui.sheet?.startsWith(NEW_SHEET_PREFIX) ? ui.sheet.slice(NEW_SHEET_PREFIX.length) : null
  if (c.browsing) {
    return (
      <PiFolderBrowser
        viewport="phone"
        scopeLabel={folders.scopeLabel}
        initialPath={c.folder}
        listDirs={playListDirs}
        open={c.browsing}
        onOpenChange={(open) => {
          if (open) return
          set({ browsing: false })
          act.openSheet(`${NEW_SHEET_PREFIX}folder`)
        }}
        onPick={(folder) => set({ folder, browsing: false, last: `folder:${folder}` })}
      />
    )
  }
  if (which === "device") {
    return (
      <PiSheet title="Run on" bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-device")}>
        <PiDeviceMenu
          devices={MOCK_DEVICES}
          counts={mockSessionCounts()}
          value={device.id}
          asSheet
          now={MOCK_NOW}
          onSelect={(id) => {
            const next = MOCK_DEVICES.find((d) => d.id === id)
            set((cur) => ({ device: id, folder: next?.projects.includes(cur.folder) ? cur.folder : (next?.projects[0] ?? ""), last: `device:${id}` }))
            close()
          }}
        />
      </PiSheet>
    )
  }
  if (which === "folder") {
    return (
      <PiSheet title="Select folder" bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-folder")}>
        <SheetHost close={close}>
          <PiFolderPicker
            variant="phone"
            scopeLabel={folders.scopeLabel}
            platform={device.platform}
            recent={RECENT_FOLDERS.filter((p) => device.projects.includes(p))}
            knownFolders={folders.knownFolders}
            canBrowse={folders.canBrowse}
            browseReason={folders.browseReason}
            homeRoots={[PLAY_HOME]}
            value={c.folder}
            onBrowse={() => {
              close()
              set({ browsing: true, last: "folder:browse" })
            }}
            onSelect={(folder) => set({ folder, last: `folder:${folder}` })}
          />
        </SheetHost>
      </PiSheet>
    )
  }
  if (which === "plus") {
    return (
      <PiSheet title="Add" bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-plus")}>
        <PiAttachMenu
          variant="phone"
          bare
          commandsDisabled
          onPick={(k) => {
            set({ last: `new-attach:${k}` })
            close()
          }}
        />
      </PiSheet>
    )
  }
  if (which === "model") {
    return (
      <PiSheet title="Model & thinking" bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-model")}>
        <SheetHost close={close}>
          <ModelMenuContent c={c} set={set} variant="phone" />
        </SheetHost>
      </PiSheet>
    )
  }
  return null
}

/** New session (⇧⌘O): desktop = main area body; phone = full page */
export function PlayNewSession(p: PlaySlotProps) {
  const { act, variant } = p
  if (variant === "phone") {
    return (
      <PiPhonePage
        topBar={<PiTopBar variant="phone-page" title="New session" onBack={() => act.openSession()} />}
        contentClassName="h-full"
        dock={
          <div className="px-4 pt-2 pb-2">
            <NewComposer {...p} />
          </div>
        }
        sheet={<NewSheets {...p} />}
      >
        <div className="flex h-full flex-col justify-center px-4">
          <SuggestionPills
            data-cw-id="pi-new-suggestions"
            items={NEW_SESSION_SUGGESTIONS}
            className="flex-col items-stretch gap-2.5"
            pillClassName="h-11 w-full justify-center text-[15px]"
          />
        </div>
      </PiPhonePage>
    )
  }
  return (
    <div className="absolute inset-0 flex justify-center px-10 pt-[268px]">
      <div className="w-full max-w-[640px]">
        <NewComposer {...p} />
      </div>
    </div>
  )
}

/* ======================= Settings ======================= */

/** Settings (⌘,): desktop = main area body; phone = full page. Prefs live in track c store (replaced by prefs.ts in P5) */
export function PlaySettings({ ui, act, variant }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  const page = (
    <PiSettingsPage
      variant={variant}
      prefs={c.prefs}
      devices={MOCK_DEVICES}
      relayHost={MOCK_RELAY_HOST}
      now={C_NOW}
      onPrefsChange={(patch) => set((cur) => ({ prefs: { ...cur.prefs, ...patch } }))}
      onAction={(action) => set({ last: `settings:${action}` })}
    />
  )
  if (variant === "phone") {
    return (
      <PiPhonePage topBar={<PiTopBar variant="phone-page" title="Settings" onBack={() => act.openSession()} />} scrollTop={0}>
        {page}
      </PiPhonePage>
    )
  }
  return <div data-pi-play-c-last={c.last ?? undefined} className="contents">{page}</div>
}

/* ======================= Command palette, usage, display options ======================= */

/** Command palette (desktop ⌘K; phone via slash /commands): running a row closes the palette then executes the shell action */
function PlayPalette({ ui, act, variant }: PlaySlotProps) {
  const [, set] = useCPlay(ui.screen)
  const close = () => act.setPaletteOpen(false)
  const run = (row: PiPaletteRun) => {
    close()
    if (row.kind === "session") {
      act.openSession(row.id)
      return
    }
    if (row.kind === "bodyHit") return
    if (row.key === "new") act.newSession()
    else if (row.key === "sidebar") act.toggleSidebar()
    else if (row.key === "pane") act.togglePane()
    else if (row.key === "settings") act.openSettings()
    else if (row.key === "usage") set({ usage: true, usageReturn: null, last: "palette:usage" })
    else set({ last: `palette:${row.key}` })
  }
  return (
    <PiCommandPalette
      variant={variant}
      commands={PALETTE_COMMANDS}
      sessions={PALETTE_SESSIONS}
      onOpenChange={(open) => {
        if (!open) close()
      }}
      onRun={run}
    />
  )
}

function PlayUsage({ ui, variant }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  if (!c.usage) return null
  return (
    <PiUsageDialog
      viewport={variant}
      usage={MOCK_USAGE}
      stats={C_STATS}
      subtitle="Fix composer jump when mobile keyboard dismisses"
      returnFocus={c.usageReturn ? byCwId(c.usageReturn) : undefined}
      onOpenChange={(open) => {
        if (!open) set({ usage: false, usageReturn: null })
      }}
      onRefresh={() => set({ last: "usage:refresh" })}
    />
  )
}

/** Display options content (anchored menu on desktop footer sliders; entry point lives in track a's PiAccountFooter, see lane-requests/p4-c.md) */
export function PlayDisplayOptionsMenu({ ui, act, variant }: PlaySlotProps) {
  const [c, set] = useCPlay(ui.screen)
  return (
    <PiDisplayOptions
      variant={variant}
      bare={variant === "phone"}
      prefs={c.prefs}
      onPrefsChange={(patch) => set((cur) => ({ prefs: { ...cur.prefs, ...patch }, last: `prefs:${Object.keys(patch).join(",")}` }))}
      onOpenSettings={() => {
        if (variant === "phone") act.closeSheet()
        act.openSettings()
      }}
    />
  )
}

/** Section C phone sheets: + menu, model, delivery, queue, display options, command palette (full-height), usage (full-height). Task sheet belongs to track b (PlayBSheets, B_SHEET_TASKS) */
export function PlayCSheets(p: PlaySlotProps) {
  const { ui, act } = p
  const [c, set] = useCPlay(ui.screen)
  const { pick, inputs } = useAttachPick(ui.screen, set)
  const close = act.closeSheet
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  return (
    <>
      {ui.sheet === C_SHEET_ATTACH && (
        <PiSheet title="Add" bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-composer-plus")}>
          <PiAttachMenu
            variant="phone"
            bare
            onPick={(k) => {
              close()
              pick(k)
            }}
          />
        </PiSheet>
      )}
      {ui.sheet === C_SHEET_MODEL && (
        <PiSheet title="Model & thinking" bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-composer-model")}>
          <SheetHost close={close}>
            <ModelMenuContent c={c} set={set} variant="phone" />
          </SheetHost>
        </PiSheet>
      )}
      {ui.sheet === C_SHEET_DELIVERY && (
        <PiSheet title="Sending while pi is busy" bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-delivery")}>
          <PiDeliveryOptions
            variant="phone"
            bare
            value={c.delivery}
            onValueChange={(delivery) => {
              set({ delivery })
              close()
            }}
          />
        </PiSheet>
      )}
      {ui.sheet === C_SHEET_QUEUE && (
        <PiSheet
          title="Queue"
          subtitle={`${queueCount(c.queue)} waiting`}
          size="half"
          bodyClassName="px-4"
          onOpenChange={onOpenChange}
          returnFocus={byCwId("pi-tray-queue")}
        >
          <PiQueuePanel
            variant="phone"
            bare
            remote={c.queue}
            host={C_HOST_QUEUE}
            now={C_NOW}
            onAction={(id, action) =>
              action === "cancel"
                ? set({ queue: { ...c.queue, items: c.queue.items.filter((i) => i.id !== id) }, last: `queue:cancel:${id}` })
                : set({ last: `queue:${action}:${id}` })
            }
          />
        </PiSheet>
      )}
      {ui.sheet === C_SHEET_DISPLAY_OPTIONS && (
        <PiSheet title="Display options" bodyClassName="px-2" onOpenChange={onOpenChange}>
          <PlayDisplayOptionsMenu {...p} variant="phone" />
        </PiSheet>
      )}
      {ui.paletteOpen && <PlayPalette {...p} variant="phone" />}
      <PlayUsage {...p} variant="phone" />
      {inputs}
    </>
  )
}

/**
 * Section C full-screen overlays (desktop): command palette (opened via ⌘K, PiOverlay registers itself as an overlay layer so Esc closes via Radix without stopping generation), usage dialog (PiDialog).
 * Both portal to body; the overlay slot stays empty (empty:hidden, doesn't block clicks).
 */
export function PlayCOverlays(p: PlaySlotProps) {
  const [c, set] = useCPlay(p.ui.screen)
  if (p.variant === "phone") return null
  const device = MOCK_DEVICES.find((d) => d.id === c.device) ?? MOCK_DEVICES[0]!
  if (!c.browsing) {
    return (
      <>
        {p.ui.paletteOpen && <PlayPalette {...p} />}
        <PlayUsage {...p} />
      </>
    )
  }
  const folders = playFolderData(device)
  return (
    <>
      {p.ui.paletteOpen && <PlayPalette {...p} />}
      <PlayUsage {...p} />
      <PiFolderBrowser
        viewport="desktop"
        scopeLabel={folders.scopeLabel}
        initialPath={c.folder}
        listDirs={playListDirs}
        open={c.browsing}
        onOpenChange={(open) => {
          if (!open) set({ browsing: false })
        }}
        onPick={(folder) => set({ folder, browsing: false, last: `folder:${folder}` })}
      />
    </>
  )
}
