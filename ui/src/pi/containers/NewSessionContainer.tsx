import { useEffect, useMemo, useRef, useSyncExternalStore, type MouseEvent, type ReactNode } from "react"
import { decodeTextFile, insertFileBlock, TEXT_FILE_MAX_BYTES } from "@/chat/composerTools"
import { MenuItem } from "@/components/kit"
import { SuggestionPills } from "@/components/kit/composer/SuggestionPills"
import { ModelExplainerCard } from "@/components/kit/menu/ModelExplainerCard"
import { EMPTY_MODEL_FALLBACK, PiAttachMenu, PiEmptyComposer, PiFolderBrowser, PiFolderPicker, PiModelMenu, type PiAttachPick, type PiEmptyMenu } from "@/components/pi/composer"
import { C_EXPLAINER_ORANGE, TOUCH_44_DOWN } from "@/components/pi/composer/styles"
import { LaunchHelp } from "./LaunchHelp"
import { PiReceipt } from "@/components/pi/conversation/PiStreamLines"
import { PiDeviceMenu, PiMark, PiPhonePage, PiSheet, PiTopBar } from "@/components/pi/shared"
import { piBaseName } from "@/components/pi/shared/format"
import { usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { browseAccessOf, initialBrowsePathOf, knownFoldersOf } from "@/pi/model/folderBrowser"
import { modelContextWindowOf, modelExplainerOf, modelPillName } from "@/pi/model/models"
import { deviceScopeLabel, folderForDevice, newSessionDefaultsOf, offlineReasonOf, recentFoldersOf, runningRoomOf, sessionCountsOf, startingText } from "@/pi/model/newSession"
import { useMissingFolders } from "@/pi/model/folderExistence"
import { clearSessionLaunching, markSessionLaunching } from "@/pi/model/sessionLaunch"
import { rememberMobileSettingsPage, rememberSettingsPage } from "@/pi/settings/rememberPage"
import { HARNESS_START_TIMEOUT_MS, SESSION_ONLINE_WATCH_MS, pendingStartHint } from "@/relay/devices"
import { AdminTokenForm } from "@/pi/settings/ProfileAccess"
import { prepareInitialPrompt } from "@/relay/initialPrompt"
import { keepStartingDraft, newSessionDraftOf, setNewSessionDraft, subscribeNewSessionDraft } from "@/relay/drafts"
import { C_IDS, commandErrorText, useDeviceDefaultModel, useDeviceModelData } from "./cShared"
import { SheetHost } from "./ComposerContainer"
import { NoticeContainer } from "./NoticeContainer"
import { PairingContainer } from "./PairingContainer"
import { openPiDialog, PI_UI_IDS, type PiContainerProps, type Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * New session (plan section 7.3 new-session / new-session-picker, lane c): devices / selectedDevice / createSession / pendingStart;
 * cwdInProjects, pickDefaultDevice, HARNESS_START_TIMEOUT_MS (model/newSession.ts).
 * Starts pi only when sending the first message (decision 12): send -> select device -> createSession(cwd) -> new room connects -> send first message -> open session view.
 * While starting, shows "Starting pi on <device>... Ns" below box with input locked; on failure shows red text + "Retry", preserving draft.
 * If a session already runs in the same folder (already_running): switch to it and place draft in its input without sending; not counted as start failure (integration test 10). Preselects online device + first folder when no sessions exist (M-04).
 * When the selected folder already has an online session (runningRoomOf, same rule), shows a note below with "Open that session" (keeps draft on this page).
 * "Pair a new device..." in device menu / folder picker opens lane a pairing: openPiDialog(p, { id: PI_UI_IDS.pairing }).
 * Desktop renders inside shell body (ui.view === "new"); mobile is a full page with its own PiPhonePage and sheet slot.
 * Draft, selected device/folder, and start progress live in this module's small store so desktop/mobile switches and revisits preserve them (cleared on reload).
 * Auto-preselection freezes for the duration of the visit (auto) so room online/offline churn doesn't swap folders under the user.
 */

/** Empty-session suggestions (three pills from design c/new-session; clicking fills input). Equal parallel examples, all outlined with none emphasized */
const SUGGESTIONS = [
  { key: "tests", label: t("Find out why the tests failed") },
  { key: "explain", label: t("Explain this directory's structure") },
  { key: "todo", label: t("List TODOs in the code") },
]

type ChosenNewModel = { provider: string; modelId: string; name: string; thinkingLevels?: string[] }

/** phase existing: a session already runs in this folder (already_running), roomId = that room.
 *  knownRoomIds (F3): every room id that existed when the start was issued.
 *  The start phase may only treat a room change as "the new room is ready"
 *  when the room is NOT in this set -- a switch to a pre-existing room is
 *  the already-running room, never a freshly created one. */
type Starting = {
  deviceId: string
  cwd: string
  text: string
  prevRoomId: string
  askOnly: boolean
  at: number
  phase: "select" | "start" | "send" | "existing"
  launchId?: string
  tmuxSession?: string
  confirmed?: boolean
  roomId?: string
  knownRoomIds: readonly string[]
  model?: ChosenNewModel | null
  defaultModel?: ChosenNewModel | null
  thinking?: string | null
}
/** `draft` is kept only for legacy store shape compat: real draft source is the shared @/relay/drafts store (survives skin switches),
 *  synced via setStore({ draft }) writes; reads always use the useSyncExternalStore snapshot.
 *  browsing: desktop folder browser is open (mobile uses ui.sheet = C_IDS.newBrowse).
 *  auto: frozen preselection for this visit when not manually chosen; cleared on leave.
 *  model / thinking: locally staged target model and thinking level; never sent to any existing room, applied only after creating the new room before sending the first message. */
type NewState = {
  deviceId: string | null
  folder: string | null
  model: ChosenNewModel | null
  thinking: string | null
  draft: string
  starting: Starting | null
  error: string | null
  browsing: boolean
  auto: { deviceId: string; folder: string | null } | null
}

// HMR re-runs this module (it also exports presetNewSession, not a Fast Refresh boundary); persist store on import.meta.hot.data in dev (absent in prod builds)
let store: NewState = {
  deviceId: null,
  folder: null,
  model: null,
  thinking: null,
  draft: "",
  starting: null,
  error: null,
  browsing: false,
  auto: null,
  ...(import.meta.hot?.data.newSession as Partial<NewState> | undefined),
}
const listeners = new Set<() => void>()
function setStore(patch: Partial<NewState>) {
  if (patch.draft !== undefined) setNewSessionDraft(patch.draft)
  store = { ...store, ...patch }
  if (import.meta.hot) import.meta.hot.data.newSession = store
  for (const fn of [...listeners]) fn()
}

function firstLineTitleOf(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  return firstLine ? firstLine.slice(0, 36) : ""
}

/** Sidebar group header "+" (new session in this folder, m6): preselects this group's device and folder, keeps draft; no-ops while starting */
export function presetNewSession(deviceId: string, folder: string) {
  if (store.starting) return
  const deviceChanged = store.deviceId !== deviceId
  setStore({ deviceId, folder, error: null })
  if (deviceChanged) setStore({ model: null, thinking: null })
}
/** Topbar "New session" clears any lock from workspace group "+" or prior in-page choice, re-picking default device and project */
export function resetNewSessionSelection() {
  if (store.starting) return
  setStore({ deviceId: null, folder: null, model: null, thinking: null, auto: null, error: null, browsing: false })
}
function useNewState(): NewState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    () => store,
    () => store,
  )
}

/** Active device and folder (uses frozen auto-preselection when unchosen, or live provisional before freezing; falls back to first allowed folder if out of scope) */
function useSelection(relay: Relay, state: NewState) {
  const prefs = usePiSettingsPrefs()
  // When an unloaded session is clicked, its entry in relay.rooms is synthetic (online means device online only, lazyRoomFromRow), not "running"
  const liveRooms = useMemo(() => relay.rooms.filter(room => !room.previewOnly), [relay.rooms])
  const preferredDeviceId = useMemo(() => {
    if (relay.selectedDeviceId) return relay.selectedDeviceId
    if (prefs.autoConnectDevice && prefs.defaultDeviceId && relay.devices.some((d) => d.id === prefs.defaultDeviceId && d.online)) {
      return prefs.defaultDeviceId
    }
    return null
  }, [relay.selectedDeviceId, relay.devices, prefs.autoConnectDevice, prefs.defaultDeviceId])
  const defaultsInput = useMemo(
    () => ({ devices: relay.devices, rooms: liveRooms, sessionsByDevice: relay.sessionsByDevice, selectedDeviceId: preferredDeviceId }),
    [relay.devices, liveRooms, relay.sessionsByDevice, preferredDeviceId],
  )
  const provisional = useMemo(() => newSessionDefaultsOf(defaultsInput), [defaultsInput])
  const auto = state.auto && relay.devices.some((d) => d.id === state.auto?.deviceId) ? state.auto : null
  const device = relay.devices.find((d) => d.id === (state.deviceId ?? auto?.deviceId ?? provisional.deviceId)) ?? null
  // F3: probe the folder that would be preselected; folders proven missing
  // on the device are excluded and the defaults are recomputed without them.
  const provisionalFolder = folderForDevice(device, state.folder ?? auto?.folder ?? provisional.folder)
  const missing = useMissingFolders(relay, device, provisionalFolder)
  const defaults = missing.size ? newSessionDefaultsOf(defaultsInput, missing) : provisional
  // Frozen folder proven missing: release it and recompute from filtered defaults (NewComposer re-freezes afterward)
  const autoFolder = auto?.folder && !missing.has(auto.folder) ? auto.folder : null
  const folder = missing.size ? folderForDevice(device, state.folder ?? autoFolder ?? defaults.folder, missing) : provisionalFolder
  const sessions = device ? (relay.sessionsByDevice[device.id] ?? []) : []
  // P9 C: folders scoped to this device -- recent, allowlist + recent (deduped), scope label, and browse capability
  const recent = device ? recentFoldersOf(sessions, device, 5, missing) : []
  const knownFolders = device ? knownFoldersOf(device, sessions, missing) : []
  const scopeLabel = device ? deviceScopeLabel(device, relay.devices) : ""
  const browse = browseAccessOf(device)
  return { device, folder, recent, knownFolders, scopeLabel, browse, liveRooms, askOnly: prefs.newSessionMode === "ask" }
}

/** A directory match alone cannot prove that a room was newly created.
 * Keep the original prompt until both the device ack and a matching roster
 * agree. A late answer must never move text or settings to the next editor. */
function useStartFlow(p: PiContainerProps, state: NewState) {
  const { relay, act } = p
  const piSettings = usePiSettingsPrefs()
  const s = state.starting

  useEffect(() => {
    if (!s || store.starting !== s) return
    if (s.phase === "select") {
      if (relay.selectedDeviceId !== s.deviceId) return
      const next: Starting = { ...s, phase: "start" }
      setStore({ starting: next })
      void relay.createSession(s.cwd).then((result) => {
        if (store.starting !== next) return
        if (!result?.ok) {
          setStore({ starting: null, error: result?.error || t("Failed to start") })
        } else if (result.alreadyRunning && result.roomId) {
          setStore({ starting: { ...next, phase: "existing", roomId: result.roomId } })
        } else {
          setStore({ starting: { ...next, confirmed: true, roomId: result.roomId, launchId: result.launchId, tmuxSession: result.tmuxSession } })
        }
      }).catch(() => {
        if (store.starting === next) setStore({ starting: null, error: t("Failed to start") })
      })
      return
    }

    if (s.phase === "start" && !s.confirmed) return
    const device = relay.devices.find(d => d.id === s.deviceId)
    const id = relay.roomId
    const room = relay.rooms.find(item => item.id === id)
    const matches = !!id && (!s.roomId || s.roomId === id) && (!s.launchId || room?.launchId === s.launchId) && device?.online && relay.selectedDeviceId === s.deviceId &&
      relay.online && relay.authed && relay.lazySession?.id !== id && room && runningRoomOf([room], s.deviceId, s.cwd, device.platform)
    if (!matches) return
    if (s.phase === "existing") {
      const own = relay.captureDraft().read() || ""
      const text = newSessionDraftOf()
      relay.setDraft(own.trim() && own.trim() !== text.trim() ? `${own}\n\n${text}` : text)
      setStore({ starting: null, error: null, draft: "" })
      setStore({ deviceId: null, folder: null, model: null, thinking: null })
      act.openSession()
      return
    }
    if (s.phase === "start") {
      if (s.knownRoomIds.includes(id) || id === s.prevRoomId || relay.draft.trim()) {
        setStore({ starting: { ...s, phase: "existing", roomId: id } })
        return
      }
      setStore({ starting: { ...s, phase: "send", roomId: id } })
      return
    }

    // Transfer the text before starting asynchronous work. Room draft
    // persistence now also covers tab reload, navigation and setup failure.
    const original = newSessionDraftOf()
    const own = relay.captureDraft().read() || ""
    if (own.trim() || original.trim() !== s.text) {
      setStore({ starting: { ...s, phase: "existing", roomId: id } })
      return
    }
    relay.setDraft(original)
    const draft = relay.captureDraft()
    const askOnly = s.askOnly
    const autoTitle = piSettings.newSessionAutoTitle ? firstLineTitleOf(s.text) : ""
    setStore({ starting: null, error: null, draft: "", deviceId: null, folder: null, model: null, thinking: null })
    markSessionLaunching(id)
    act.openSession()
    void (async () => {
      try {
        const expected = await prepareInitialPrompt({
          run: relay.runCommand, roomId: id, active: draft.unchanged,
          model: s.model ?? s.defaultModel, thinkingLevel: s.thinking, askOnly, canSetTools: relay.adminAccess !== "required",
        })
        if (!expected || !draft.unchanged()) return
        await relay.sendText(s.text, undefined, {
          roomId: id, deviceId: s.deviceId, expected, unchanged: draft.unchanged,
          onAccepted: () => {
            if (autoTitle && draft.active()) void relay.runCommand("set_session_name", { name: autoTitle }, id).catch(() => {})
          },
        })
      } catch (err) {
        if (!draft.active()) return
        relay.notify(t("Message not sent. Review the draft and settings before sending.") + " " + commandErrorText(err), "bad")
        void relay.runCommand("get_state", {}, id).catch(() => {})
      } finally {
        clearSessionLaunching(id)
      }
    })()
  }, [s, relay, act, piSettings])

  // Covers a failed device selection, missing host reply and delayed roster.
  // This bounds a single startup request, never the lifetime of remote access.
  useEffect(() => {
    if (!s) return
    const wait = Math.max(0, s.at + HARNESS_START_TIMEOUT_MS + SESSION_ONLINE_WATCH_MS - Date.now())
    const timer = window.setTimeout(() => {
      if (store.starting === s) setStore({ starting: null, error: pendingStartHint(s.tmuxSession) })
    }, wait)
    return () => window.clearTimeout(timer)
  }, [s])
}

function NewModelMenu({
  relay,
  act,
  deviceId,
  variant,
  open,
  state,
}: {
  relay: Relay
  act: PiContainerProps["act"]
  deviceId: string | null
  variant: "desktop" | "phone"
  open: boolean
  state: NewState
}) {
  const data = useDeviceModelData(relay, deviceId, open, state.model)
  const explainerFor = (key: string): ReactNode => {
    const row = data.rows.find((m) => m.key === key)
    if (!row) return null
    const ex = modelExplainerOf(row, modelContextWindowOf(data.raw, key))
    if (!ex.cost) return null
    return <ModelExplainerCard data-cw-id="pi-model-explainer" explainer={ex} className={C_EXPLAINER_ORANGE} />
  }
  const openModelConfigure = () => {
    if (variant === "phone") act.closeSheet()
    else act.closeMenu()
    rememberSettingsPage("model")
    rememberMobileSettingsPage("model")
    act.openSettings()
  }
  const effectiveThinking = state.thinking ?? ""
  return (
    <PiModelMenu
      variant={variant}
      bare={variant === "phone"}
      models={data.rows}
      thinkingLevels={data.segments}
      thinking={effectiveThinking}
      explainerFor={variant === "desktop" ? explainerFor : undefined}
      onSelectModel={async (key) => {
        const row = data.rows.find((m) => m.key === key)
        if (!row || row.unconfigured) return false
        const keepThinking = state.thinking && row.thinkingLevels?.includes(state.thinking) ? state.thinking : null
        setStore({
          model: {
            provider: row.provider,
            modelId: row.modelId,
            name: row.name,
            thinkingLevels: row.thinkingLevels,
          },
          thinking: keepThinking,
        })
        return true
      }}
      onThinkingChange={(level) => {
        setStore({ thinking: level })
      }}
      onConfigureModels={openModelConfigure}
      listPhase={data.listPhase}
      listError={data.listError}
      onRetry={data.reload}
    />
  )
}

function NewComposer(p: PiContainerProps & { onPickAttach?: (pick: PiAttachPick) => void }) {
  const { relay, ui, act, variant } = p
  const phone = variant === "phone"
  const isStatic = usePiStatic()
  const state = useNewState()
  const draft = useSyncExternalStore(subscribeNewSessionDraft, newSessionDraftOf, newSessionDraftOf)
  const { device, folder, recent, knownFolders, scopeLabel, browse, liveRooms, askOnly } = useSelection(relay, state)
  const needsAdmin = !isStatic && askOnly && relay.adminAccess === "required"
  useStartFlow(p, state)
  // Freeze preselection seen on visit when not manually chosen; wait until this device's session list arrives (avoid freezing to home dir)
  const sessionsKnown = !!device && relay.sessionsByDevice[device.id] !== undefined
  useEffect(() => {
    if (isStatic || state.deviceId || state.folder || !device || !sessionsKnown) return
    if (state.auto?.deviceId === device.id && state.auto.folder === folder) return
    setStore({ auto: { deviceId: device.id, folder } })
  })
  useEffect(() => {
    if (isStatic) return
    return () => setStore({ auto: null, browsing: false })
  }, [isStatic])
  useEffect(() => {
    if (isStatic) return
    return () => {
      if (!store.starting) setStore({ deviceId: null, folder: null })
    }
  }, [isStatic])
  const starting = state.starting
  const counts = sessionCountsOf(relay.sessionsByDevice, relay.devices, relay.sessionPages)
  const openId = phone ? ui.sheet?.id : ui.menu?.id
  const open: PiEmptyMenu | null =
    openId === C_IDS.newDevice
      ? "device"
      : openId === C_IDS.newFolder
        ? "folder"
        : openId === C_IDS.newPlus
          ? "plus"
          : openId === C_IDS.newModel
            ? "model"
            : null
  const now = useNow(starting ? 1000 : !phone && open === "device" ? 30_000 : 0)
  const idOf: Partial<Record<PiEmptyMenu, string>> = { device: C_IDS.newDevice, folder: C_IDS.newFolder, plus: C_IDS.newPlus, model: C_IDS.newModel }
  const onOpenChange = (which: PiEmptyMenu | null) => {
    const id = which ? idOf[which] : undefined
    if (phone) {
      if (id) act.openSheet({ id })
      else act.closeSheet()
    } else if (id) act.openMenu({ id })
    else act.closeMenu()
  }
  // Default to target device's default model; manual selection stays local in NewState and applies only after creating the new room (never alters existing sessions)
  const defaultModel = useDeviceDefaultModel(relay, device?.id ?? null)
  const defaultModelName = modelPillName({ model: defaultModel?.name }) ?? EMPTY_MODEL_FALLBACK
  const modelName = state.model
    ? (modelPillName({ model: state.model.name, modelMeta: { provider: state.model.provider, modelId: state.model.modelId } }) ?? state.model.name)
    : defaultModelName
  const modelThinking = state.thinking ?? ""
  const selectDevice = (id: string) => {
    const next = relay.devices.find((d) => d.id === id)
    if (!next) return
    setStore({ deviceId: id, folder: folderForDevice(next, state.folder ?? folder), model: null, thinking: null, error: null, browsing: false })
  }
  const pair = <MenuItem onSelect={() => openPiDialog(p, { id: PI_UI_IDS.pairing })}>{t("Pair a new device…")}</MenuItem>
  const start = () => {
    const text = draft.trim()
    if (!device || !folder || !text || !device.online || starting || store.starting || needsAdmin) return
    keepStartingDraft()
    setStore({
      error: null,
      starting: {
        deviceId: device.id,
        cwd: folder,
        text,
        prevRoomId: relay.roomId,
        askOnly,
        at: Date.now(),
        phase: "select",
        knownRoomIds: relay.rooms.map((room) => room.id),
        model: state.model,
        defaultModel: state.model ? null : defaultModel,
        thinking: state.thinking,
      },
    })
    if (relay.selectedDeviceId !== device.id) relay.selectDevice(device.id)
  }
  // Warn as soon as folder is picked: if an online session already exists there (same rule as already_running), sending enters it and puts draft in its input
  const runningRoom = !isStatic && !starting && !state.error && device?.online && folder ? runningRoomOf(liveRooms, device.id, folder) : null
  const openRunning = (roomId: string) => {
    if (device && device.id !== relay.selectedDeviceId) relay.selectDevice(device.id)
    relay.selectRoom(roomId)
    act.openSession()
  }
  // Below composer: starting / failed + retry / offline reason / already-running note; desktop adds suggestion pills (omitted in the first three states)
  let note: ReactNode = null
  if (starting) {
    note = phone ? null : (
      <div className="min-w-0">
        <p role="status" className="m-0 px-1 text-(length:--cw-text-sm) text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]">
          {startingText(relay.devices.find((d) => d.id === starting.deviceId)?.name ?? t("Device"), starting.at, now)}
        </p>
        {now - starting.at >= 4000 && <LaunchHelp key={starting.at} session={starting.tmuxSession} />}
      </div>
    )
  } else if (needsAdmin) {
    note = (
      <div className="profile-access is-composer" data-ask-authorization="" key={relay.viewerGrant.owner}>
        <AdminTokenForm phone={phone} relay={relay} prompt={t("Admin access is required to start in Ask only mode.")} />
      </div>
    )
  } else if (state.error) {
    note = (
      <p role="alert" className="m-0 flex items-center gap-2 px-1 text-(length:--cw-text-sm) text-[color:var(--cw-pi-error,var(--cw-red))]">
        <span className="min-w-0 [overflow-wrap:anywhere]">{state.error}</span>
        <button type="button" className="shrink-0 font-(--cw-weight-medium) underline" onClick={start}>{t("Retry")}</button>
      </p>
    )
  } else if (device && !device.online) {
    note = <p className="m-0 px-1 text-(length:--cw-text-sm) text-(--cw-text-2)">{offlineReasonOf(device.name)}</p>
  } else if (runningRoom) {
    note = (
      <p data-cw-id="pi-new-running" className="m-0 flex flex-wrap items-baseline gap-x-2 gap-y-1 px-1 text-(length:--cw-text-sm) text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]">
        <span role="status">{t("A session is already open here. Your text will be kept as a draft in that session.")}</span>
        <button
          type="button"
          data-cw-id="pi-new-open-running"
          className={cn("shrink-0 cursor-pointer text-(--cw-link) underline-offset-2 hover:underline", phone && TOUCH_44_DOWN)}
          onClick={() => openRunning(runningRoom.id)}
        >{t("Open that session")}</button>
      </p>
    )
  }
  const pickSuggestion = (event: MouseEvent<HTMLDivElement>) => {
    const id = (event.target as Element).closest("[data-cw-id]")?.getAttribute("data-cw-id") ?? ""
    const hit = SUGGESTIONS.find((s) => id.endsWith(`-${s.key}`))
    if (hit) setNewSessionDraft(hit.label)
  }
  const pills = phone ? undefined : <SuggestionPills data-cw-id="pi-new-suggestions" items={SUGGESTIONS} onClick={isStatic ? undefined : pickSuggestion} />
  const below = runningRoom && pills ? <div className="flex min-w-0 flex-col gap-3">{note}{pills}</div> : (note ?? pills)
  // P9 C: folder menu / browser show only this device's folders (scopeLabel = "On this Mac")
  const folderPicker = (v: "desktop" | "phone") =>
    device ? (
      <PiFolderPicker
        variant={v}
        scopeLabel={scopeLabel}
        platform={device.platform}
        recent={recent}
        knownFolders={knownFolders}
        canBrowse={browse.canBrowse}
        browseReason={browse.reason}
        homeRoots={device.browseRoots}
        value={folder ?? undefined}
        onBrowse={() => setStore({ browsing: true })}
        onSelect={(path) => setStore({ folder: path, error: null })}
      />
    ) : null
  // Browser: desktop PiDialog (portal to body, fine inside composer); mobile renders in NewSheets sheet slot
  const browser = !phone && device && state.browsing ? (
    <PiFolderBrowser
      viewport="desktop"
      scopeLabel={scopeLabel}
      key={JSON.stringify([device.id, device.browseRoots])}
      platform={device.platform}
      roots={device.browseRoots}
      initialPath={initialBrowsePathOf(device, folder)}
      listDirs={(path, showHidden, after) => relay.listDirs(device.id, path, showHidden, after)}
      open={state.browsing}
      onOpenChange={(open) => {
        if (!open) setStore({ browsing: false })
      }}
      // The "Open folder..." menu item closed with the menu, so return focus to the folder button
      returnFocus={() => document.querySelector<HTMLElement>('[data-cw-id="pi-new-folder"]')}
      onPick={(path) => setStore({ folder: path, error: null, browsing: false })}
    />
  ) : null
  return (
    <>
      <PiEmptyComposer
        variant={variant}
        device={relay.devices.length > 1 && device ? { name: device.name, platform: device.platform, offline: !device.online } : null}
        folder={folder ? piBaseName(folder) : null}
        model={{ name: modelName, thinking: modelThinking }}
        draft={draft}
        onDraftChange={setNewSessionDraft}
        onSend={start}
        open={isStatic ? (open === "device" || open === "folder" ? open : null) : open}
        onOpenChange={onOpenChange}
        // Static mode: dropdown hanging under open selector (desktop); interactive mode renders anchored menu
        menu={isStatic && !phone && open === "folder" ? folderPicker("desktop") : undefined}
        deviceMenu={
          phone ? undefined : (
            <PiDeviceMenu devices={relay.devices} counts={counts} value={device?.id} title={t("Running in")} now={now} onSelect={selectDevice} footer={pair} />
          )
        }
        folderMenu={phone ? undefined : folderPicker("desktop")}
        plusMenu={phone ? undefined : <PiAttachMenu variant="desktop" className="w-[280px]" commandsDisabled onPick={(pick) => p.onPickAttach?.(pick)} />}
        modelMenu={
          phone ? undefined : (
            <NewModelMenu relay={relay} act={act} deviceId={device?.id ?? null} variant="desktop" open={open === "model"} state={state} />
          )
        }
        below={below}
        sending={!!starting}
        sendDisabled={needsAdmin}
        hideSuggestedPrompts={phone}
        className={cn(starting && "opacity-90")}
      />
      {browser}
    </>
  )
}

/** Device, folder, attachment and model sheets on the new-session page. */
function NewSheets(p: PiContainerProps & { onPickAttach?: (pick: PiAttachPick) => void }) {
  const { relay, ui, act } = p
  const state = useNewState()
  const { device, folder, recent, knownFolders, scopeLabel, browse } = useSelection(relay, state)
  const id = ui.sheet?.id
  const now = useNow(id === C_IDS.newDevice ? 30_000 : 0)
  const close = act.closeSheet
  const onOpenChange = (open: boolean) => {
    if (!open) close()
  }
  const byCwId = (cw: string) => () => document.querySelector<HTMLElement>(`[data-cw-id="${cw}"]`)
  // P9 C: browser is a full-height mobile sheet entered from "Open folder..."; cancel / x returns to folder sheet.
  // Tracked as ui.sheet (C_IDS.newBrowse) so mobile back closes only it and leaving the page won't leave it stuck open.
  const closeBrowser = (open: boolean) => {
    if (!open) act.openSheet({ id: C_IDS.newFolder })
  }
  // PiFolderPicker's "Open folder..." calls onBrowse then immediately calls host close: skip that single close when switching to browser sheet
  const keepSheet = useRef(false)
  const closeFolder = () => {
    if (keepSheet.current) keepSheet.current = false
    else close()
  }
  const openBrowser = () => {
    keepSheet.current = true
    act.openSheet({ id: C_IDS.newBrowse })
    queueMicrotask(() => {
      keepSheet.current = false
    })
  }
  if (id === C_IDS.newBrowse && device) {
    return (
      <PiFolderBrowser
        viewport="phone"
        scopeLabel={scopeLabel}
        key={JSON.stringify([device.id, device.browseRoots])}
        platform={device.platform}
        roots={device.browseRoots}
        initialPath={initialBrowsePathOf(device, folder)}
        listDirs={(path, showHidden, after) => relay.listDirs(device.id, path, showHidden, after)}
        open
        onOpenChange={closeBrowser}
        returnFocus={byCwId("pi-new-folder")}
        onPick={(path) => {
          setStore({ folder: path, error: null })
          close()
        }}
      />
    )
  }
  if (id === C_IDS.newDevice) {
    return (
      <PiSheet title={t("Running in")} bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-device")}>
        <PiDeviceMenu
          devices={relay.devices}
          counts={sessionCountsOf(relay.sessionsByDevice, relay.devices, relay.sessionPages)}
          value={device?.id}
          asSheet
          now={now}
          onSelect={(next) => {
            const d = relay.devices.find((x) => x.id === next)
            setStore({ deviceId: next, folder: folderForDevice(d, state.folder ?? folder), model: null, thinking: null, error: null, browsing: false })
            close()
          }}
          footer={<MenuItem onSelect={() => openPiDialog(p, { id: PI_UI_IDS.pairing })}>{t("Pair a new device…")}</MenuItem>}
        />
      </PiSheet>
    )
  }
  if (id === C_IDS.newFolder && device) {
    return (
      <PiSheet title={t("Select folder")} bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-folder")}>
        <SheetHost close={closeFolder}>
          <PiFolderPicker
            variant="phone"
            scopeLabel={scopeLabel}
            platform={device.platform}
            recent={recent}
            knownFolders={knownFolders}
            canBrowse={browse.canBrowse}
            browseReason={browse.reason}
            homeRoots={device.browseRoots}
            value={folder ?? undefined}
            onBrowse={openBrowser}
            onSelect={(path) => setStore({ folder: path, error: null })}
          />
        </SheetHost>
      </PiSheet>
    )
  }
  if (id === C_IDS.newModel) {
    return (
      <PiSheet title={t("Model & thinking")} bodyClassName="px-4" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-model")}>
        <SheetHost close={close}>
          <NewModelMenu relay={relay} act={act} deviceId={device?.id ?? null} variant="phone" open state={state} />
        </SheetHost>
      </PiSheet>
    )
  }
  if (id === C_IDS.newPlus) {
    return (
      <PiSheet title={t("Add")} bodyClassName="px-2" onOpenChange={onOpenChange} returnFocus={byCwId("pi-new-plus")}>
        <PiAttachMenu
          variant="phone"
          bare
          commandsDisabled
          onPick={(pick) => {
            close()
            p.onPickAttach?.(pick)
          }}
        />
      </PiSheet>
    )
  }
  return null
}

function PhoneNewHero({ relay }: { relay: Relay }) {
  const state = useNewState()
  const starting = state.starting
  const now = useNow(starting ? 1000 : 0)
  if (starting) {
    const devName = relay.devices.find((d) => d.id === starting.deviceId)?.name ?? t("Device")
    return (
      <div className="pi-new-hero-stage flex flex-1 flex-col items-center justify-center py-6 text-center">
        <PiMark size={38} />
        <h2 className="mt-4 mb-0 text-[22px] leading-[28px] font-semibold tracking-[-0.025em] text-(--cw-text)">{t("Starting local session…")}</h2>
        <div className="mt-3 flex justify-center">
          <PiReceipt spinner>{startingText(devName, starting.at, now)}</PiReceipt>
        </div>
        {now - starting.at >= 4000 && <div className="mt-4 w-full max-w-[420px]">
          <LaunchHelp key={starting.at} session={starting.tmuxSession} />
        </div>}
      </div>
    )
  }
  return (
    <div className="pi-new-hero-stage flex flex-1 flex-col items-center justify-center py-6 text-center">
      <PiMark size={38} />
      <h2 className="mt-4 mb-0 text-[22px] leading-[28px] font-semibold tracking-[-0.025em] text-(--cw-text)">{t("Start a new session")}</h2>
      <p className="mt-1.5 mb-0 max-w-[260px] text-(length:--cw-text-sm) leading-[20px] text-(--cw-pi-text-secondary)">{t("Pick a device and workspace below, or tap a prompt to begin.")}</p>
    </div>
  )
}

// A layout switch can replace this component in one commit. Give its
// successor the current request, but release it on actual navigation.
let currentStartView: symbol | null = null

export function NewSessionContainer(props: PiContainerProps) {
  const { act, variant, relay } = props
  const { starting } = useNewState()
  const cancel = relay.cancelSessionStart
  useEffect(() => {
    const view = Symbol()
    currentStartView = view
    return () => {
      queueMicrotask(() => {
        if (currentStartView !== view) return
        currentStartView = null
        if (!store.starting) return
        cancel(store.starting.deviceId)
        setStore({ starting: null, error: null, model: null, thinking: null, deviceId: null, folder: null })
      })
    }
  }, [cancel])
  const textInputRef = useRef<HTMLInputElement>(null)
  const onPickAttach = (pick: PiAttachPick) => {
    if (pick === "text") {
      textInputRef.current?.click()
      return
    }
    relay.notify(pick === "image" ? t("Send text as the first message in a new session; add images after the session starts") : t("View commands or usage after the new session starts"), "warn")
  }
  const textInput = (
    <input
      ref={textInputRef}
      type="file"
      hidden
      accept="text/*,.md,.txt,.json,.ts,.tsx,.js,.mjs,.cjs,.py,.sh,.go,.rs,.yaml,.yml,.toml,.css,.html"
      onChange={(event) => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ""
        if (!file) return
        if (file.size > TEXT_FILE_MAX_BYTES) {
          relay.notify(tpl`${file.name} exceeds 64 KB and wasn’t inserted`, "warn")
          return
        }
        void file.arrayBuffer().then((buffer) => {
          const decoded = decodeTextFile(new Uint8Array(buffer))
          if (!decoded.ok) {
            relay.notify(decoded.reason, "warn")
            return
          }
          const inserted = insertFileBlock(newSessionDraftOf(), file.name, decoded.text)
          if (!inserted.ok) {
            relay.notify(inserted.reason, "warn")
            return
          }
          setNewSessionDraft(inserted.text)
          if (inserted.truncated) relay.notify(tpl`${file.name} is too long; truncated ${inserted.omittedChars} characters`, "warn")
        })
      }}
    />
  )
  if (variant === "phone") {
    return (
      <PiPhonePage
        topBar={<PiTopBar variant="phone-page" title={t("New session")} onBack={() => act.openSession()} />}
        contentClassName="h-full"
        dock={
          <div className="px-4 pt-2 pb-2">
            {relay.notices.length > 0 ? (
              <div data-pi-notice-slot="" data-pi-notice-placement="inline-dock" className="mb-2">
                <NoticeContainer {...props} />
              </div>
            ) : null}
            <NewComposer {...props} onPickAttach={onPickAttach} />
          </div>
        }
        sheet={
          <>
            <NewSheets {...props} onPickAttach={onPickAttach} />
            {/* New session is a full page on mobile (outside PhoneApp's shared sheet slot): host lane a's pairing sheet here for "Pair a new device..." */}
            <PairingContainer {...props} />
            {textInput}
          </>
        }
      >
        <div className="flex h-full flex-col justify-between px-4 pt-6 pb-3">
          <PhoneNewHero relay={relay} />
          {!starting && <SuggestionPills
            data-cw-id="pi-new-suggestions"
            items={SUGGESTIONS}
            className="pi-edge-fade-x shrink-0 flex-row flex-nowrap items-center gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            pillClassName="pi-new-suggestion-card h-10 shrink-0 justify-center rounded-full border-0 bg-(--cw-chip-bg) px-4 text-[14px] whitespace-nowrap text-(--cw-text-2)"
            onClick={(event) => {
              const id = (event.target as Element).closest("[data-cw-id]")?.getAttribute("data-cw-id") ?? ""
              const hit = SUGGESTIONS.find((s) => id.endsWith(`-${s.key}`))
              if (hit) setNewSessionDraft(hit.label)
            }}
          />}
        </div>
      </PiPhonePage>
    )
  }
  return (
    <div className="absolute inset-0 flex justify-center overflow-y-auto px-10 pt-[min(28vh,268px)]">
      <div className="w-full max-w-[640px]">
        <NewComposer {...props} onPickAttach={onPickAttach} />
      </div>
      {textInput}
    </div>
  )
}
