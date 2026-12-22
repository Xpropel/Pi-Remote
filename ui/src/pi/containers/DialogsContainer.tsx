import { useMemo, useState } from "react"
import {
  PiCloneDialog,
  PiCompactDialog,
  PiExportDialog,
  PiForkDialog,
  PiHostSettingsDialog,
  PiInspectDialog,
  PiRegenerateDialog,
  PiSessionStateDialog,
  PiSystemPromptDialog,
  PiToolsDialog,
  PiTreeDialog,
  PiUsageDialog,
} from "@/components/pi/composer"
import { regenerateTargetOf } from "@/components/pi/composer/regenerateTarget"
import { FORK_APPEND_HINT, FORK_BACKFILL_COPY, mergeForkDraft } from "@/chat/slashParse"
import { noteSlashCommandUsed } from "@/chat/slashUsage"
import { DEFAULT_TREE_JUMP_MODE, filterTree, flattenTree, treeJumpArgs, type TreeFilterMode, type TreeJumpMode } from "@/chat/treeFlatten"
import {
  bytesLabel,
  exportViewOf,
  fileBaseName,
  forkMessagesOf,
  INSPECT_PAGES,
  jsonTextOf,
  sameToolSet,
  sessionStateRowsOf,
  settingsOf,
  systemPromptChars,
  systemPromptViewOf,
  toolNamesOf,
  toolRowsOf,
  TREE_FILTER_OPTIONS,
  treeDataOf,
  treeJumpNotice,
  usageStatsOf,
} from "@/pi/model/dialogsData"
import { compactionNumbersOf, compactionResultText } from "@/relay/compactionResult"
import { forkedSessionRow } from "@/relay/useRelay"
import { commandErrorText, copyToClipboard, currentSessionTitle, useRelayCommand } from "./cShared"
import { DisplayOptionsOverlay } from "./DisplayOptionsContainer"
import { HostDiagContainer } from "./HostDiagContainer"
import { closePiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps, type Relay } from "./types"
import { t, tpl, getLanguage } from "../../i18n/index.ts"

/**
 * Dialog family (plan §7.3 dialog-usage, P5.5, lane c): usage / lastCompaction / runCommand / renameSessionFile / exportSessionFile / forkSessionFile;
 * host diagnostics (get_host_diag, per device) live in ./HostDiagContainer.tsx (P5 round 2);
 * compactionResult.ts, treeFlatten.ts, usageLine.ts; fetching mirrors chat/dialogs.tsx (HEAD) with parsing in pi/model/dialogsData.ts.
 * On failure, shows inline red text and keeps the dialog open (e.g. "Compaction failed: pi is busy" above buttons, M-04); export capped at 512KB per call.
 * Opening: piDialogOf(p)?.id is one of the PI_UI_IDS family IDs (arg = session id). Desktop mounts in overlay slot, phone in sheet slot (PiDialog 390 = full-height sheet).
 */

/* ======================= Usage dialog (PI_UI_IDS.usage; no fees, per the owner's rule) ======================= */

function UsageDialogContainer(props: PiContainerProps) {
  const { relay } = props
  const stats = useRelayCommand(relay.runCommand, "get_session_stats", undefined, relay.roomId)
  const view = usageStatsOf(stats.data)
  return (
    <PiUsageDialog
      viewport={piLayoutOf(props.variant)}
      usage={relay.usage ?? {}}
      stats={view}
      subtitle={currentSessionTitle(relay)}
      error={stats.phase === "error" ? tpl`Read failed · ${stats.error}` : null}
      onRefresh={stats.reload}
      onOpenChange={(next) => {
        if (!next) closePiDialog(props)
      }}
    />
  )
}

/* ======================= Dialog family (G03-G18) ======================= */

/** Session command can run when authenticated, room online, and loaded */
function sessionReady(relay: Relay): boolean {
  return relay.authed && relay.browserOnline && relay.online && !!relay.roomId && !(relay.lazySession && relay.lazySession.id === relay.roomId)
}

/** User-facing reason when command cannot run (shown next to disabled button) */
function sessionBlockedReason(relay: Relay): string | null {
  if (sessionReady(relay)) return null
  if (relay.lazySession && relay.lazySession.id === relay.roomId) return t("Session not loaded yet: send a message to load it, then come back")
  if (!relay.authed || !relay.browserOnline) return t("Not connected to the server. Try again once connected")
  return t("This device is not connected. Try again later")
}

/** Target session referenced by dialog arg: current session, or another unloaded session opened from session menu (with file path for cold ops) */
function targetSessionOf(relay: Relay, arg: string | undefined): { current: boolean; path: string | null; title: string | null } {
  if (!arg || arg === relay.roomId) {
    const lazy = relay.lazySession
    if (lazy && lazy.id === relay.roomId) {
      const preferred = lazy.deviceId ? relay.sessionsByDevice[lazy.deviceId] : undefined
      const hit =
        preferred?.find((s) => s.id === lazy.id) ??
        Object.values(relay.sessionsByDevice)
          .flatMap((list) => list)
          .find((s) => s.id === lazy.id)
      return {
        current: false,
        path: hit?.path || lazy.path || null,
        title: hit?.name || hit?.firstMessage || lazy.firstMessage || currentSessionTitle(relay),
      }
    }
    return { current: true, path: null, title: currentSessionTitle(relay) }
  }
  for (const list of Object.values(relay.sessionsByDevice)) {
    const hit = list.find((s) => s.id === arg)
    if (hit) return { current: false, path: hit.path || null, title: hit.name || hit.firstMessage || null }
  }
  return { current: false, path: null, title: null }
}

function useDialogShell(props: PiContainerProps) {
  const open = piDialogOf(props)
  return {
    viewport: piLayoutOf(props.variant),
    target: targetSessionOf(props.relay, open?.arg),
    close: () => closePiDialog(props),
    onOpenChange: (next: boolean) => {
      if (!next) closePiDialog(props)
    },
  }
}

function selectionChanged(data: unknown) {
  return !!(data && typeof data === "object" && "selectionChanged" in data && data.selectionChanged === true)
}

/** Confirmation dialogs (Regenerate G03 / Clone G09): confirm -> command -> toast & close; keep open with red error on failure */
function ConfirmContainer(props: PiContainerProps & { kind: "regenerate" | "clone" }) {
  const { relay, kind } = props
  const shell = useDialogShell(props)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const offline = shell.target.current ? sessionBlockedReason(relay) : t("You can only operate on the currently open session: open it first")
  const confirm = () => {
    if (working) return
    setWorking(true)
    setError(null)
    relay.runCommand(kind).then(
      (data) => {
        if (selectionChanged(data)) { setWorking(false); return }
        noteSlashCommandUsed(`/${kind}`)
        relay.notify(kind === "regenerate" ? t("Answering again") : t("Current branch copied. A new session will appear in the list"))
        shell.close()
      },
      (err: unknown) => {
        setWorking(false)
        setError(tpl`${kind === "regenerate" ? t("Regenerate answer") : t("Clone")} failed: ${commandErrorText(err)}`)
      },
    )
  }
  const common = {
    viewport: shell.viewport,
    subtitle: shell.target.title,
    busy: relay.busy,
    offline,
    working,
    error,
    onConfirm: confirm,
    onOpenChange: shell.onOpenChange,
  }
  // Only quote original message when runnable; an unloaded session must send a message first, so it wouldn't resend this one
  if (kind === "regenerate") return <PiRegenerateDialog {...common} resend={offline ? null : regenerateTargetOf(relay.transcript.items)} />
  return <PiCloneDialog {...common} />
}

/** Compaction (G04): optional summary instructions -> compact (waits for completion) -> show before/after tokens */
function CompactContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const [instructions, setInstructions] = useState("")
  const [phase, setPhase] = useState<"idle" | "working" | "done">("idle")
  const [result, setResult] = useState("")
  const [error, setError] = useState<string | null>(null)
  const offline = shell.target.current ? sessionBlockedReason(relay) : t("You can only compact the currently open session: open it first")
  const start = () => {
    if (phase !== "idle") return
    setPhase("working")
    setError(null)
    const custom = instructions.trim()
    relay.runCommand("compact", custom ? { customInstructions: custom } : {}).then(
      (data) => {
        noteSlashCommandUsed("/compact")
        setResult(compactionResultText(compactionNumbersOf(data)))
        setPhase("done")
      },
      (err: unknown) => {
        setPhase("idle")
        setError(tpl`Compaction failed: ${commandErrorText(err)}`)
      },
    )
  }
  return (
    <PiCompactDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      instructions={instructions}
      onInstructionsChange={setInstructions}
      phase={phase}
      result={result}
      busy={relay.busy && phase === "idle"}
      offline={phase === "idle" ? offline : null}
      error={error}
      onStart={start}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Fork (G08): branch from a user message in the current session (backfills draft), or cold-fork an unloaded session from the session menu */
function ForkContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const cold = !shell.target.current && !!shell.target.path
  const list = useRelayCommand(relay.runCommand, !cold && sessionReady(relay) ? "get_fork_messages" : null, undefined, relay.roomId)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = (entryId: string) => {
    if (pending) return
    const originRoom = relay.roomId
    const beforeDraft = relay.draft
    setPending(entryId)
    setError(null)
    relay.runCommand("fork", { entryId, position: "before" }).then(
      (data) => {
        if (selectionChanged(data)) { setPending(null); return }
        noteSlashCommandUsed("/fork")
        const text = data && typeof data === "object" && typeof (data as { text?: unknown }).text === "string" ? String((data as { text: string }).text) : ""
        const targetRoomId =
          data && typeof data === "object" && typeof (data as { sessionId?: unknown }).sessionId === "string"
            ? String((data as { sessionId: string }).sessionId).trim()
            : ""
        if (text.trim()) {
          const merged = mergeForkDraft(beforeDraft, text)
          // Command reply and new room subscription can arrive in either order: hand off to relay to backfill once actually inside the new room (same entry as legacy UI)
          relay.restoreDraftAfterSwitch(
            originRoom,
            merged.text,
            merged.appended ? tpl`${FORK_BACKFILL_COPY} (${FORK_APPEND_HINT})` : FORK_BACKFILL_COPY,
            targetRoomId || undefined,
          )
        } else relay.notify(t("Branched from this message. A new session will appear in the list"))
        shell.close()
      },
      (err: unknown) => {
        setPending(null)
        setError(tpl`Branching failed: ${commandErrorText(err)}`)
      },
    )
  }
  const coldFork = () => {
    const path = shell.target.path
    if (!path || pending) return
    const selection = relay.captureDraft()
    setPending("cold")
    setError(null)
    relay.forkSessionFile(path).then(
      (data) => {
        if (!selection.active()) { setPending(null); return }
        noteSlashCommandUsed("/fork")
        const forked = forkedSessionRow(data)
        if (forked) relay.selectListedSession(forked)
        relay.notify(t("Branched into a new session"))
        shell.close()
      },
      (err: unknown) => {
        setPending(null)
        setError(tpl`Branching failed: ${commandErrorText(err)}`)
      },
    )
  }
  const blocked = cold ? null : shell.target.current ? sessionBlockedReason(relay) : t("You can only branch from a message in an open session")
  return (
    <PiForkDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      mode={cold ? "cold" : "pick"}
      messages={forkMessagesOf(list.data)}
      phase={blocked ? "error" : list.phase === "idle" ? "loading" : list.phase}
      loadError={blocked ?? list.error}
      onRetry={blocked ? undefined : list.reload}
      pendingId={pending}
      file={shell.target.path ? fileBaseName(shell.target.path) : undefined}
      error={error}
      onPick={pick}
      onColdFork={coldFork}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Session tree (G10): get_tree -> flattenTree -> filter / search -> navigate_tree */
function TreeContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const ready = shell.target.current && sessionReady(relay)
  const tree = useRelayCommand(relay.runCommand, ready ? "get_tree" : null, undefined, relay.roomId)
  const [filter, setFilter] = useState<TreeFilterMode>("default")
  const [query, setQuery] = useState("")
  const [jumpMode, setJumpMode] = useState<TreeJumpMode>(DEFAULT_TREE_JUMP_MODE)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const nodes = useMemo(() => {
    const { tree: raw, leafId } = treeDataOf(tree.data)
    return tree.phase === "ready" ? flattenTree(raw, leafId) : []
  }, [tree.phase, tree.data])
  const shown = filterTree(nodes, filter, query)
  const jump = (targetId: string) => {
    if (pending) return
    setPending(targetId)
    setError(null)
    relay.runCommand("navigate_tree", treeJumpArgs(jumpMode, targetId)).then(
      (data) => {
        noteSlashCommandUsed("/tree")
        relay.notify(treeJumpNotice(data, jumpMode === "summarize"))
        shell.close()
      },
      (err: unknown) => {
        setPending(null)
        setError(tpl`Jump failed: ${commandErrorText(err)}`)
      },
    )
  }
  const blocked = shell.target.current ? sessionBlockedReason(relay) : t("You can only view the tree for the currently open session: open it first")
  return (
    <PiTreeDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      nodes={shown}
      treeEmpty={tree.phase === "ready" && nodes.length === 0}
      phase={blocked ? "error" : tree.phase === "idle" ? "loading" : tree.phase}
      loadError={blocked ?? tree.error}
      onRetry={blocked ? undefined : tree.reload}
      jumpMode={jumpMode}
      onJumpModeChange={setJumpMode}
      filter={filter}
      filterOptions={TREE_FILTER_OPTIONS}
      onFilterChange={(value) => setFilter(value as TreeFilterMode)}
      query={query}
      onQueryChange={setQuery}
      pendingId={pending}
      error={error}
      onJump={jump}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Trigger browser text download (delay revoking object URL because synchronous revoke breaks downloads in some browsers) */
function downloadText(text: string, filename: string, mime: string) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Export (G12): export_session for active session; export_session_file directly for unloaded sessions (text / JSONL, <= 512KB per call) */
function ExportContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const path = shell.target.path
  const cold = !shell.target.current && !!path
  const [format, setFormat] = useState<"text" | "jsonl">("text")
  const active = useRelayCommand(relay.runCommand, !cold && shell.target.current && sessionReady(relay) ? "export_session" : null, undefined, relay.roomId)
  const exportFile = relay.exportSessionFile
  const coldRun = useMemo(() => (cold && path ? (command: string) => exportFile(path, command === "export_jsonl" ? "jsonl" : "text") : null), [cold, path, exportFile])
  const file = useRelayCommand(coldRun ?? relay.runCommand, coldRun ? (format === "jsonl" ? "export_jsonl" : "export_text") : null, undefined, `${path}|${format}`)
  const res = cold ? file : active
  const view = exportViewOf(res.data)
  const blocked = cold ? null : shell.target.current ? sessionBlockedReason(relay) : t("This session has no file path, so it can't be exported")
  const ext = cold && format === "jsonl" ? "jsonl" : "txt"
  const base = path ? fileBaseName(path).replace(/\.jsonl$/i, "") : "session"
  return (
    <PiExportDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      cold={cold}
      format={format}
      onFormatChange={setFormat}
      text={view.text}
      truncated={view.truncated}
      chars={view.chars}
      sizeNote={cold && view.text ? tpl`${format === "jsonl" ? t("Full JSONL") : t("Convert using this file's active branch")}, ${bytesLabel(view.bytes ?? 0)} / ${view.text.length.toLocaleString(getLanguage())} characters total` : null}
      ext={ext}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onCopy={() => void copyToClipboard(view.text).then((ok) => relay.notify(ok ? t("Copied") : t("Copy failed. Please select the text manually"), ok ? "warn" : "bad"))}
      onDownload={() => downloadText(view.text, `${base}.${ext}`, ext === "jsonl" ? "application/x-ndjson" : "text/plain")}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Read-only JSON (host settings G14), key-value (session state G17), and system prompt (G15): fetch one command and render */
function HostSettingsContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const blocked = sessionBlockedReason(relay)
  const res = useRelayCommand(relay.runCommand, blocked ? null : "get_settings", undefined, relay.roomId)
  const shown = jsonTextOf(settingsOf(res.data))
  return (
    <PiHostSettingsDialog
      viewport={shell.viewport}
      subtitle={relay.selectedDevice?.name ?? null}
      json={res.phase === "ready" ? shown.text : ""}
      clipped={shown.clipped}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onOpenChange={shell.onOpenChange}
    />
  )
}

function SystemPromptContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const blocked = sessionBlockedReason(relay)
  const res = useRelayCommand(relay.runCommand, blocked ? null : "get_system_prompt", undefined, relay.roomId)
  const view = systemPromptViewOf(res.data)
  return (
    <PiSystemPromptDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      view={res.phase === "ready" ? view : undefined}
      chars={systemPromptChars(view)}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onOpenChange={shell.onOpenChange}
    />
  )
}

function SessionStateContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const blocked = sessionBlockedReason(relay)
  const res = useRelayCommand(relay.runCommand, blocked ? null : "get_state", undefined, relay.roomId)
  return (
    <PiSessionStateDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      rows={sessionStateRowsOf(res.data)}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Tools (G16): get_active_tools + get_all_tools (shows active only if full list fails) -> toggle -> set_active_tools */
function ToolsContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const blocked = sessionBlockedReason(relay)
  const active = useRelayCommand(relay.runCommand, blocked ? null : "get_active_tools", undefined, relay.roomId)
  const all = useRelayCommand(relay.runCommand, blocked ? null : "get_all_tools", undefined, relay.roomId)
  const loaded = active.phase === "ready" && all.phase !== "loading"
  const view = useMemo(() => toolRowsOf(active.data, all.phase === "ready" ? all.data : null), [active.data, all.phase, all.data])
  const [picked, setPicked] = useState<string[] | null>(null)
  const selected = picked ?? view.enabled
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const save = () => {
    if (working) return
    setWorking(true)
    setError(null)
    relay.runCommand("set_active_tools", { tools: selected }).then(
      (data) => {
        noteSlashCommandUsed("/tools")
        const tools = toolNamesOf(data)
        const shown = tools.length || (data && typeof data === "object" && Array.isArray((data as { tools?: unknown }).tools)) ? tools : selected
        relay.notify(shown.length ? tpl`Enabled: ${shown.join(t(","))}` : t("Cleared enabled tools"))
        shell.close()
      },
      (err: unknown) => {
        setWorking(false)
        setError(tpl`Save failed: ${commandErrorText(err)}`)
      },
    )
  }
  return (
    <PiToolsDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      rows={view.rows}
      selected={selected}
      fallback={view.fallback}
      phase={blocked ? "error" : !loaded ? (active.phase === "error" ? "error" : "loading") : "ready"}
      loadError={blocked ?? active.error}
      onRetry={blocked ? undefined : () => (active.reload(), all.reload())}
      dirty={!sameToolSet(selected, view.enabled)}
      working={working}
      error={error}
      onToggle={(name) => setPicked(selected.includes(name) ? selected.filter((n) => n !== name) : [...selected, name])}
      onSave={save}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Local info inspector (G18): category tabs, each backed by one read-only JSON command */
function InspectContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const [active, setActive] = useState(INSPECT_PAGES[0]!.id)
  const page = INSPECT_PAGES.find((p) => p.id === active) ?? INSPECT_PAGES[0]!
  const blocked = sessionBlockedReason(relay)
  const res = useRelayCommand(relay.runCommand, blocked ? null : page.command, page.args, `${relay.roomId}|${page.id}`)
  const shown = jsonTextOf(res.data)
  return (
    <PiInspectDialog
      viewport={shell.viewport}
      subtitle={relay.selectedDevice?.name ?? null}
      pages={INSPECT_PAGES}
      active={active}
      onActiveChange={setActive}
      note={page.id === "flags" ? t("Extension flags can only be read by name; if no name is specified, this is empty, and unregistered names are null.") : null}
      json={res.phase === "ready" ? shown.text : ""}
      clipped={shown.clipped}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onRefresh={res.reload}
      onOpenChange={shell.onOpenChange}
    />
  )
}

function DialogBody(props: PiContainerProps) {
  const open = piDialogOf(props)
  if (!open) return null
  // key: reset local dialog state (input, selection, pending) whenever dialog id or target changes
  const key = `${open.id}|${open.arg ?? ""}`
  switch (open.id) {
    case PI_UI_IDS.usage:
      return <UsageDialogContainer key={key} {...props} />
    case PI_UI_IDS.regenerate:
      return <ConfirmContainer key={key} {...props} kind="regenerate" />
    case PI_UI_IDS.clone:
      return <ConfirmContainer key={key} {...props} kind="clone" />
    case PI_UI_IDS.compact:
      return <CompactContainer key={key} {...props} />
    case PI_UI_IDS.fork:
      return <ForkContainer key={key} {...props} />
    case PI_UI_IDS.tree:
      return <TreeContainer key={key} {...props} />
    case PI_UI_IDS.export:
      return <ExportContainer key={key} {...props} />
    case PI_UI_IDS.hostSettings:
      return <HostSettingsContainer key={key} {...props} />
    case PI_UI_IDS.systemPrompt:
      return <SystemPromptContainer key={key} {...props} />
    case PI_UI_IDS.tools:
      return <ToolsContainer key={key} {...props} />
    case PI_UI_IDS.sessionState:
      return <SessionStateContainer key={key} {...props} />
    case PI_UI_IDS.inspect:
      return <InspectContainer key={key} {...props} />
    default:
      return null
  }
}

export function DialogsContainer(props: PiContainerProps) {
  return (
    <>
      <DialogBody {...props} />
      {/* Host diagnostics (PI_UI_IDS.hostDiag, arg = device id): opened from device row in settings (mobile settings renders full-page via SettingsContainer sheet slot) */}
      <HostDiagContainer {...props} />
      {/* Static desktop display options menu (only rendered in #/live screenshots; interactive mode pops from lane a's PiSidebar optionsMenu) */}
      <DisplayOptionsOverlay {...props} />
    </>
  )
}
