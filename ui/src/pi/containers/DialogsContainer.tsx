import { useLayoutEffect, useMemo, useRef, useState } from "react"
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
import { treeError } from "@/relay/branchTree"
import { useTreePage } from "./useTreePage"
import { noteSlashCommandUsed } from "@/chat/slashUsage"
import { DEFAULT_TREE_JUMP_MODE, treeJumpArgs, type TreeFilterMode, type TreeJumpMode } from "@/chat/treeFlatten"
import {
  exportViewOf,
  INSPECT_PAGES,
  mcpRuntimeOf,
  jsonTextOf,
  sameToolSet,
  sessionStateRowsOf,
  settingsOf,
  systemPromptChars,
  systemPromptViewOf,
  toolNamesOf,
  toolRowsOf,
  TREE_FILTER_OPTIONS,
  treeJumpNotice,
  usageStatsOf,
} from "@/pi/model/dialogsData"
import { compactionNumbersOf, compactionResultText } from "@/relay/compactionResult"
import { currentSessionIntent, selectedRow } from "../model/sessionActions.ts"
import { useSettingsDocument } from "../settings/pages/settingsWriteHooks.ts"
import { commandErrorText, copyToClipboard, currentSessionTitle, useRelayCommand } from "./cShared"
import { useSessionDownload } from "./useDownload"
import { DisplayOptionsOverlay } from "./DisplayOptionsContainer"
import { HostDiagContainer } from "./HostDiagContainer"
import { closePiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps, type Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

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

/** Active-room dialogs never fall back to a file with a matching ID. */
function useDialogShell(props: PiContainerProps) {
  const open = piDialogOf(props)
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const { relay } = props
  const current = open?.session
    ? open.session.live && currentSessionIntent(relay, open.session)
    : !open?.arg || open.arg === relay.roomId
  const title = open?.session?.row.title ?? (current ? currentSessionTitle(relay) : selectedRow(relay, open?.arg)?.title)
  return {
    viewport: piLayoutOf(props.variant),
    target: { current, title },
    close: () => { if (active.current) closePiDialog(props) },
    onOpenChange: (next: boolean) => {
      if (!next) closePiDialog(props)
    },
  }
}

function selectionChanged(data: unknown) {
  return !!(data && typeof data === "object" && (("selectionChanged" in data && data.selectionChanged === true) ||
    ("cancelled" in data && data.cancelled === true)))
}

/** Confirmation dialogs (Regenerate G03 / Clone G09): confirm -> command -> toast & close; keep open with red error on failure */
function ConfirmContainer(props: PiContainerProps & { kind: "regenerate" | "clone" }) {
  const { relay, kind } = props
  const shell = useDialogShell(props)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const offline = shell.target.current ? sessionBlockedReason(relay) : t("You can only operate on the currently open session: open it first")
  const tree = useTreePage(relay, kind === "clone" && !offline && !relay.busy, "clone")
  const confirm = () => {
    if (working || offline || relay.busy || (kind === "clone" && !tree.page)) return
    setWorking(true)
    setError(null)
    const revision = tree.page && { sessionId: tree.page.sessionId, ifRevision: tree.page.revision }
    relay.runCommand(kind, revision).then(
      (data) => {
        if (selectionChanged(data)) { setWorking(false); return }
        noteSlashCommandUsed(`/${kind}`)
        relay.notify(kind === "regenerate" ? t("Answering again") : t("Current branch copied. A new session will appear in the list"))
        shell.close()
      },
      (err: unknown) => {
        setWorking(false)
        if (kind === "clone") { tree.invalidate(treeError(err) || commandErrorText(err)); return }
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
  return (
    <PiCloneDialog
      {...common}
      offline={offline || (!tree.page && !working && !relay.busy ? tree.error || t("Reading…") : null)}
      onRefresh={tree.error ? tree.reload : undefined}
    />
  )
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
  const list = useTreePage(relay, shell.target.current && sessionReady(relay), "fork")
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = (entryId: string) => {
    if (pending || !list.page?.rows.some(row => row.id === entryId)) return
    if (relay.busy) { setError(t("Wait for the current response to finish before branching")); return }
    const originRoom = relay.roomId
    const beforeDraft = relay.draft
    setPending(entryId)
    setError(null)
    relay.runCommand("fork", { sessionId: originRoom, ifRevision: list.page.revision, entryId, position: "before" }).then(
      (data) => {
        if (selectionChanged(data)) { setPending(null); return }
        noteSlashCommandUsed("/fork")
        const text = data && typeof data === "object" && typeof (data as { text?: unknown }).text === "string" ? String((data as { text: string }).text) : ""
        const targetRoomId =
          data && typeof data === "object" && typeof (data as { sessionId?: unknown }).sessionId === "string"
            ? String((data as { sessionId: string }).sessionId).trim()
            : ""
        if (targetRoomId && targetRoomId !== originRoom && text.trim()) {
          const merged = mergeForkDraft(beforeDraft, text)
          // Either the receipt or the new subscription may arrive first.
          relay.restoreDraftAfterSwitch(
            originRoom,
            merged.text,
            merged.appended ? tpl`${FORK_BACKFILL_COPY} (${FORK_APPEND_HINT})` : FORK_BACKFILL_COPY,
            targetRoomId,
          )
        } else relay.notify(t("Check the session list before trying again. The computer may have already applied this change."))
        shell.close()
      },
      (err: unknown) => {
        setPending(null)
        list.invalidate(treeError(err) || commandErrorText(err))
      },
    )
  }
  const blocked = shell.target.current ? sessionBlockedReason(relay) : t("You can only branch from a message in an open session")
  return (
    <PiForkDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      mode="pick"
      messages={list.page?.rows.map(row => ({ id: row.id, text: row.preview || t("User messages"), subtitle: row.id }))}
      pager={list.pager}
      query={list.query}
      onQueryChange={blocked ? undefined : list.setQuery}
      phase={blocked ? "error" : list.phase}
      loadError={blocked ?? list.error}
      onRetry={blocked ? undefined : list.reload}
      pendingId={pending}
      error={error}
      onPick={pick}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** The computer pages and filters the session tree under a single revision. */
function TreeContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const ready = shell.target.current && sessionReady(relay)
  const tree = useTreePage(relay, ready, "tree")
  const [jumpMode, setJumpMode] = useState<TreeJumpMode>(DEFAULT_TREE_JUMP_MODE)
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const page = tree.page
  const nodes = useMemo(() => page?.rows.map(row => {
    const label = row.label || row.preview || row.role || row.entryType
    const details = [row.onPath && t("Active branch"), row.role || row.entryType, row.id].filter(Boolean).join(" · ")
    return { id: row.id, label, subtitle: details, depth: row.depth, current: row.id === page.leafId }
  }) ?? [], [page])
  const jump = (targetId: string) => {
    if (pending || !page?.rows.some(row => row.id === targetId)) return
    if (relay.busy) { setError(t("Wait for the current response to finish before branching")); return }
    setPending(targetId)
    setError(null)
    const params = { ...treeJumpArgs(jumpMode, targetId), sessionId: page.sessionId, ifRevision: page.revision }
    relay.runCommand("navigate_tree", params).then(
      (data) => {
        noteSlashCommandUsed("/tree")
        relay.notify(treeJumpNotice(data, jumpMode === "summarize"))
        shell.close()
      },
      (err: unknown) => {
        setPending(null)
        tree.invalidate(treeError(err) || commandErrorText(err))
      },
    )
  }
  const blocked = shell.target.current ? sessionBlockedReason(relay) : t("You can only view the tree for the currently open session: open it first")
  return (
    <PiTreeDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      nodes={nodes}
      pager={tree.pager}
      treeEmpty={page?.treeSize === 0}
      phase={blocked ? "error" : tree.phase}
      loadError={blocked ?? tree.error}
      onRetry={blocked ? undefined : tree.reload}
      jumpMode={jumpMode}
      onJumpModeChange={setJumpMode}
      filter={tree.mode}
      filterOptions={TREE_FILTER_OPTIONS}
      onFilterChange={(value) => tree.setFilter(value as TreeFilterMode)}
      query={tree.query}
      onQueryChange={blocked ? undefined : tree.setQuery}
      pendingId={pending}
      error={error}
      onJump={jump}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Live sessions can export the current text transcript. */
function ExportContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const blocked = shell.target.current ? sessionBlockedReason(relay) : t("Open this session first")
  const res = useRelayCommand(relay.runCommand, blocked ? null : "export_session", undefined, relay.roomId)
  const view = exportViewOf(res.data)
  const download = useSessionDownload(res.data, view.truncated ? "preview-session.txt" : "session.txt", !blocked && res.phase === "ready" ? view.text : undefined)
  return (
    <PiExportDialog
      viewport={shell.viewport}
      subtitle={shell.target.title}
      text={view.text}
      truncated={view.truncated}
      chars={view.chars}
      phase={blocked ? "error" : res.phase === "idle" ? "loading" : res.phase}
      loadError={blocked ?? res.error}
      onRetry={blocked ? undefined : res.reload}
      onCopy={() => void copyToClipboard(view.text).then((ok) => relay.notify(ok ? t("Copied") : t("Copy failed. Please select the text manually"), ok ? "warn" : "bad"))}
      {...download}
      onOpenChange={shell.onOpenChange}
    />
  )
}

/** Read-only JSON (host settings G14), key-value (session state G17), and system prompt (G15): fetch one command and render */
function HostSettingsContainer(props: PiContainerProps) {
  const { relay } = props
  const shell = useDialogShell(props)
  const res = useSettingsDocument(relay)
  const blocked = res.phase === "idle" ? t("Device must be online") : null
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
    if (working || relay.adminAccess === "required") return
    setWorking(true)
    setError(null)
    relay.runCommand("set_active_tools", { tools: selected }, relay.roomId).then(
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
      readOnly={relay.adminAccess === "required"}
      error={relay.adminAccess === "required" ? t("Admin token required") : error}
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
  const mcp = page.id === "mcp"
  const shown = jsonTextOf(mcp ? mcpRuntimeOf(res.data, relay.roomId) : res.data)
  return (
    <PiInspectDialog
      viewport={shell.viewport}
      subtitle={relay.selectedDevice?.name ?? null}
      pages={INSPECT_PAGES}
      active={active}
      onActiveChange={setActive}
      note={mcp ? t("This session reports registered tools. Saved servers may differ.") : page.id === "flags" ? t("Extension flags can only be read by name; if no name is specified, this is empty, and unregistered names are null.") : null}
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
      if (open.session && !open.session.live) return null
      return <ForkContainer key={key} {...props} />
    case PI_UI_IDS.tree:
      return <TreeContainer key={key} {...props} />
    case PI_UI_IDS.export:
      if (open.session && !open.session.live) return null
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
