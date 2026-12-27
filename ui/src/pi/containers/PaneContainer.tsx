import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import type { DiffRow } from "@/components/kit"
import { fileKindOf } from "@/components/kit/diff/shared"
import { InlineLink } from "@/components/kit"
import { cn } from "@/lib/utils"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { changeTotalsOf, createChangesCache } from "@/components/pi/composer/sessionChanges"
import { PiChangesPane, type PiChangedFile } from "@/components/pi/conversation/PiChangesPane"
import { PiFileLoading, PiFileOpenRow, PiFilePane, PiFileToolbar } from "@/components/pi/conversation/PiFilePane"
import { PiPaneRail, PiPaneTabs, PiPaneTitle, type PiPaneKind } from "@/components/pi/conversation/PiPaneTabs"
import { shellAccessOf } from "../model/shellAccess"
import { PiShellPane } from "@/components/pi/conversation/PiShellPane"
import { PiTerminalPane, PiTerminalToolbar, type PiTerminalActions } from "@/components/pi/conversation/PiTerminalPane"
import { PiCenteredState, PiPhonePage, PiTopBar } from "@/components/pi/shared"
import { piBaseName } from "@/components/pi/shared/format"
import type { PiFileResult } from "@/components/pi/shared/types"
import { terminalSessionItems, type TerminalItem } from "@/chat/capsules/terminalModel"
import { splitExitTrailer } from "@/components/pi/conversation/tools"
import { useNow } from "@/pi/hooks/useNow"
import { createChangesReader, type PiPaneDiffRow } from "@/pi/model/changesView"
import { fileErrorTextOf, filePayloadOf, type PiFilePayload } from "@/pi/model/filePayload"
import { formatFileTarget, parseFileTarget } from "@/shell/filePreview"
import { isAndroidNative, isIosNative, nativeSaveFile, nativeShareFile } from "@/platform/android"
import type { Item } from "@/relay/transcript"
import { sessionLoaded } from "./cShared"
import type { PiContainerProps } from "./types"
import { translate as __piT, tpl } from "../../i18n/index.ts"

/**
 * Right pane / mobile pushed page (plan §7.2 changes-pane / terminal-pane / file-pane, P5.4 lane b): view in ui.pane (act.setPane), file path in ui.file.
 * - Changes: pi/model/changesView.ts (changesOfSession logic, patch-first, G5); banner "Based on this session's edit records, not git status";
 *   line-number gaps draw "N unmodified lines" fold bars; repeated edits to the same file show "Edit N" separator; truncated patches are labeled. Files without successful edits are omitted.
 * - Terminal: commands run in this session (terminalSessionItems in terminalModel.ts: command cards from transcript in order, using live entries when available;
 *   items past retention after page reload rebuild from command cards); output expands only here, without live region.
 *   Toolbar: line numbers toggle, copy all output, jump to latest.
 * - Unloaded session (only local record selected): local records contain text only and no tool calls, so empty Changes / Terminal states say "Available after loading" rather than "none".
 * - File: relay.getFile (G10: response fields verified against extension readFileInRoot, see model/filePayload.ts; omit missing fields).
 *   Loading / error ("Load failed · Retry") / text / image; truncation notes "Showing first 5 MB" (extension's real cap); downloads are generated locally in the browser.
 * Desktop sits in shell pane slot (PiPaneTabs + view, × calls act.setPane(null)); mobile is full page (PiPhonePage + subHeader toolbar, M-10; ‹ returns to chat).
 */
export function PaneContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const phone = variant === "phone"
  const view: PiPaneKind = ui.pane ?? "changes"
  const { available: showShell, encrypted: roomEncrypted } = shellAccessOf(relay)
  const items: Item[] = relay.roomId ? relay.transcript.items : EMPTY_ITEMS
  const unloaded = !sessionLoaded(relay)

  const shellKey = useMemo(() => showShell ? JSON.stringify([
    relay.settingsSession?.id, relay.selectedDeviceId, relay.roomId, relay.draftKey,
  ]) : null, [showShell, relay.settingsSession?.id, relay.selectedDeviceId, relay.roomId, relay.draftKey])
  const [openedShell, setOpenedShell] = useState<string | null>(null)
  const mountedShellKey = view === "shell" || openedShell === shellKey ? shellKey : null
  if (openedShell !== mountedShellKey) setOpenedShell(mountedShellKey)

  // The inactive Changes tab needs only its count. Defer file rows,
  // hunk separators and line folding until that tab is actually visible.
  const [counts] = useState(createChangesCache)
  const [readChanges] = useState(createChangesReader)
  const changes = useMemo(() => readChanges(view === "changes" ? items : null), [readChanges, view, items])
  const summary = useMemo(() => view === "changes" ? changes : changeTotalsOf(items, counts), [view, changes, items, counts])
  const files = useMemo<PiChangedFile[]>(
    () => (changes?.files ?? []).map((f) => ({ path: f.path, added: f.added, removed: f.removed, isNew: f.isNew, edits: f.edits, rows: f.rows.map(kitRow), truncated: f.truncated })),
    [changes],
  )
  const total = useMemo(() => ({ added: summary?.added ?? 0, removed: summary?.removed ?? 0 }), [summary])

  // Terminal view = commands run in this session: transcript command cards in order, using live entries when present (not evicted by retention, unlike tray "Terminal N")
  const busy = relay.busy
  const terminals = useMemo(
    () => terminalSessionItems(items, relay.terminalItems, busy).map(withExitTrailer),
    [items, relay.terminalItems, busy],
  )
  const timing = view === "terminal" && terminals.some(t => t.state === "running" && t.startedAt != null)
  const now = useNow(timing ? 1000 : 0)
  const [lineNumbers, setLineNumbers] = useState<boolean | null>(null)
  const numbers = lineNumbers ?? !phone
  const terminalActions = useMemo<PiTerminalActions>(
    () => ({
      onToggleLineNumbers: () => setLineNumbers(!numbers),
      onCopyOutput: () => void piCopyText(terminalsText(terminals)),
      onJumpLatest: () => jumpToLatest(phone),
      onOpenShell: showShell ? () => act.setPane("shell") : undefined,
    }),
    [numbers, terminals, phone, showShell, act],
  )

  const parsedFile = useMemo(() => (ui.file ? parseFileTarget(ui.file) : null), [ui.file])
  const requestPath = parsedFile?.path ?? (ui.file || null)
  const startLine = parsedFile?.line
  const endLine = parsedFile?.endLine
  const highlightRange = useMemo(
    () => startLine ? { start: startLine, end: endLine ?? startLine } : undefined,
    [startLine, endLine],
  )
  const openFileTarget = useCallback(
    (raw: string) => {
      const parsed = parseFileTarget(raw)
      act.openFile(parsed ? formatFileTarget(parsed.path, parsed.line, parsed.endLine) : raw.trim())
    },
    [act],
  )
  const [mdPreviewState, setMdPreviewState] = useState<{ key: string | null; preview: boolean }>({ key: null, preview: false })
  const mdPreview = mdPreviewState.key === ui.file ? mdPreviewState.preview : false
  const file = useFileView(relay.getFile, view === "file" ? requestPath : null, relay.draftKey)

  let body: ReactNode = null
  let subHeader: ReactNode = undefined
  if (view === "changes") {
    body = <PiChangesPane key={JSON.stringify([relay.settingsSession?.id, relay.roomId, relay.historyEpoch])} files={files} total={total} variant={variant} unloaded={unloaded} onOpenFile={openFileTarget} />
  } else if (view === "terminal") {
    body = <PiTerminalPane items={terminals} now={now} key={relay.roomId} variant={variant} toolbar={!phone} lineNumbers={numbers} actions={terminalActions} unloaded={unloaded} />
    if (phone && terminals.length > 0) subHeader = <PiTerminalToolbar items={terminals} variant="phone" lineNumbers={numbers} actions={terminalActions} />
  } else if (view === "shell") {
    if (!showShell && (unloaded || !roomEncrypted)) {
      body = <PaneState title={__piT("Session not loaded")} body={__piT("Send a message or load this session first to open an interactive shell")} />
    } else if (!showShell) {
      body = <PaneState title={__piT("Encrypted shell waiting for content key")} body={__piT("An end-to-end encrypted interactive shell will be available once this device obtains the room content key")} />
    } else if (!relay.roomId) {
      body = <PaneState title={__piT("No session selected yet")} body={__piT("Open a session before using Shell")} />
    }
  } else if (!ui.file) {
    // Manual open (B09): top "Open file..." input row; Enter = openFileTarget (same flow as clicking a file name in stream)
    body = (
      <>
        <PiFileOpenRow variant={variant} onOpen={openFileTarget} />
        <PaneState title={__piT("No file open yet")} body={__piT("Click a filename (in blue) in the conversation to open it")} />
      </>
    )
  } else if (file.status === "loading") {
    body = <PiFileLoading path={requestPath ?? ui.file} variant={variant} />
  } else if (file.status === "error") {
    body = (
      <>
        <PiFileOpenRow variant={variant} onOpen={openFileTarget} />
        <PaneState
          title={__piT("Read failed")}
          body={
            <>
              {file.error} · <InlineLink onClick={file.retry}>{__piT("Retry")}</InlineLink>
            </>
          }
        />
      </>
    )
  } else {
    const displayPath = file.payload.resolvedPath || requestPath || ui.file
    const result = fileResultOf(file.payload, displayPath)
    const download = () => downloadFile(file.payload, displayPath, relay.notify)
    const isMarkdown = result.encoding === "utf-8" && /\.(?:md|markdown)$/i.test(result.path)
    const toggleMarkdown = isMarkdown
      ? () => setMdPreviewState({ key: ui.file, preview: !mdPreview })
      : undefined
    body = (
      <PiFilePane
        file={result}
        variant={variant}
        toolbar={!phone}
        truncatedNote={__piT("File is too large; showing only the first 5 MB")}
        onDownload={download}
        onOpenPath={openFileTarget}
        onRefresh={file.refresh}
        highlightRange={highlightRange}
        focusKey={ui.file}
        markdownPreview={isMarkdown && mdPreview}
        onToggleMarkdownPreview={toggleMarkdown}
      />
    )
    if (phone) {
      subHeader = (
        <PiFileToolbar
          file={result}
          variant="phone"
          onDownload={download}
          onOpenPath={openFileTarget}
          onRefresh={file.refresh}
          markdownPreview={isMarkdown && mdPreview}
          onToggleMarkdownPreview={toggleMarkdown}
        />
      )
    }
  }

  const content = (
    <>
      {mountedShellKey && (
        <div className={cn("min-h-0 flex-1 flex-col", view === "shell" ? "flex" : "hidden")}>
          <PiShellPane
            key={mountedShellKey}
            roomId={relay.roomId}
            variant={variant}
            online={relay.authed && relay.online && (relay.selectedDevice?.online ?? true)}
            unloaded={unloaded}
            roomEncrypted={roomEncrypted}
            encryptShellInput={relay.encryptShellInput}
            decryptShellText={relay.decryptShellText}
            runCommand={relay.runCommand}
            subscribeShellEvents={relay.subscribeShellEvents}
            onNotify={relay.notify}
          />
        </div>
      )}
      {body}
    </>
  )

  const tabFilePath = file.status === "ready" ? (file.payload.resolvedPath || requestPath || ui.file) : requestPath
  const tabFile = tabFilePath ? { name: piBaseName(tabFilePath), kind: fileKindOf(tabFilePath) } : undefined

  if (phone) {
    const shellActive = view === "shell" && !!mountedShellKey
    // The change list owns the scrollport used to decorate nearby rows.
    // Keep its totals and collapse button reachable on a long mobile diff.
    const fillViewport = shellActive || view === "changes" || (view === "file" && !!ui.file && file.status === "loading")
    return (
      <PiPhonePage
        topBar={
          <PiTopBar
            variant="phone-page"
            title={
              <PiPaneTitle
                active={view}
                changes={total}
                showShell={showShell}
                file={tabFile}
                onSelect={(kind) => act.setPane(kind)}
              />
            }
            onBack={() => act.setPane(null)}
            className="border-b border-(--cw-divider)"
          />
        }
        subHeader={subHeader}
        selfScroll={fillViewport}
        contentClassName={fillViewport ? "flex flex-col" : undefined}
      >
        {content}
      </PiPhonePage>
    )
  }
  return (
    <>
      <PiPaneTabs
        active={view}
        changes={total}
        terminalRunning={terminals.some((t) => t.state === "running")}
        showShell={showShell}
        file={tabFile}
        onSelect={(kind) => act.setPane(kind)}
        onClose={() => act.setPane(null)}
      />
      {content}
    </>
  )
}

const EMPTY_ITEMS: Item[] = []

/** Floating quick-action bar at top-right of desktop chat: when right pane is collapsed, offers direct access to Expand / Changes / Terminal / Shell / Files */
export function PaneRailContainer(props: PiContainerProps) {
  const { relay, ui, act } = props
  const items: Item[] = relay.roomId ? relay.transcript.items : EMPTY_ITEMS
  const [changesCache] = useState(createChangesCache)
  const changes = useMemo(() => changeTotalsOf(items, changesCache), [items, changesCache])
  const hasChanges = changes !== null
  const showShell = shellAccessOf(relay).available
  const terminalRunning =
    relay.authed &&
    relay.browserOnline &&
    (relay.selectedDevice?.online ?? true) &&
    relay.terminalItems.some((t) => t.state === "running")
  const railFilePath = ui.file ? (parseFileTarget(ui.file)?.path ?? ui.file) : null
  return (
    <PiPaneRail
      hasChanges={hasChanges}
      changesStat={changes ?? undefined}
      terminalRunning={terminalRunning}
      showShell={showShell}
      fileName={railFilePath ? piBaseName(railFilePath) : undefined}
      onExpand={act.togglePane}
      onSelect={(kind) => act.setPane(kind)}
    />
  )
}

/** Centered state inside pane (no file open / loading / load failed) */
function PaneState({ spinner, title, body }: { spinner?: boolean; title: ReactNode; body?: ReactNode }) {
  return (
    <div data-pi-part="pane-state" className="flex min-h-0 flex-1 flex-col items-center justify-center py-10">
      <PiCenteredState spinner={spinner} title={title} body={body} />
    </div>
  )
}

/**
 * "N unmodified lines" fold bar cannot expand (O-R5, design §1.9): pane only has edit patches, not full files, so hidden lines are unavailable.
 * So skip kit handle ∨∧ (which looks clickable) and hover darkening; keep text aligned at original position (handle 31 + gap 12 = left 43).
 * Gallery b/changes-pane (fixtures pass kit rows directly) still shows handles.
 */
const PANE_FOLD_STATIC = "pl-[31px] hover:bg-(--cw-diff-unmodified-bg) data-[forced=hover]:bg-(--cw-diff-unmodified-bg) [&>[data-slot=unmodified-lines-handle]]:hidden"

/** Model row -> kit DiffRow (omit missing line numbers, never invent); unmodified fold bar renders non-expandable (PANE_FOLD_STATIC) */
function kitRow(row: PiPaneDiffRow): DiffRow {
  if (row.kind === "fold") return row.variant ? { kind: "fold", count: row.count, label: row.label, variant: row.variant } : { kind: "fold", count: row.count, label: row.label, className: PANE_FOLD_STATIC }
  return row.n == null ? { kind: row.kind, text: row.text } : { kind: row.kind, n: row.n, text: row.text }
}


/**
 * Exit code matches stream terminal cards: when absent, parse "Command exited with code N" appended by pi on the last line (splitExitTrailer in tools.ts);
 * header shows "Failed · exit N", and that line is excluded from command output
 */
function withExitTrailer(item: TerminalItem): TerminalItem {
  if (item.state === "running") return item
  const split = splitExitTrailer(item.output, item.exitCode)
  return split.output === item.output ? item : { ...item, output: split.output ?? "", exitCode: split.exitCode }
}

/** Copy output: each command + output in this session, separated by blank lines */
function terminalsText(items: readonly { command: string; output: string; stderr?: string }[]): string {
  return items.map((t) => [`$ ${t.command}`, t.output, t.stderr].filter((s) => s && s.trim()).join("\n")).join("\n\n")
}

/** Jump to latest: desktop scrolls command list inside pane; mobile scrolls full page */
function jumpToLatest(phone: boolean) {
  const el = document.querySelector<HTMLElement>(phone ? "[data-pi-scroller]" : "[data-pi-pane] [data-pi-terminal-scroll]")
  if (el) el.scrollTop = el.scrollHeight
}

/** get_file response -> component PiFileResult (compute missing size from received content: UTF-8 bytes for text, decoded bytes for base64) */
function fileResultOf(payload: PiFilePayload, path: string): PiFileResult {
  const size =
    payload.size ??
    (payload.encoding === "utf8" ? new TextEncoder().encode(payload.data).length : Math.floor((payload.data.length * 3) / 4))
  return {
    path,
    size,
    mime: payload.mimeType,
    encoding: payload.encoding === "utf8" ? "utf-8" : "base64",
    truncated: payload.truncated,
    text: payload.data,
  }
}

/** Download: generate file locally in browser from received content (never re-sent to server); use base filename only */
function downloadFile(payload: PiFilePayload, path: string, onNotify?: (text: string, tone?: "warn" | "bad") => void) {
  // Replace control chars and path / OS-reserved chars with underscores (prevents path traversal, matching legacy fileDownloadName)
  const name = [...(payload.name || piBaseName(path) || "download")].map((ch) => (ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch) ? "_" : ch)).join("")
  if (isIosNative()) {
    void nativeShareFile({
      name,
      data: payload.data,
      encoding: payload.encoding,
      mimeType: payload.mimeType,
    }).then((res) => {
      if (res.handled && !res.ok) {
        onNotify?.(__piT("Failed to export file, please retry"), "bad")
      }
    })
    return
  }
  if (isAndroidNative()) {
    void nativeSaveFile({
      name,
      mimeType: payload.mimeType || (payload.encoding === "utf8" ? "text/plain" : "application/octet-stream"),
      encoding: payload.encoding,
      data: payload.data,
    }).then((res) => {
      if (res?.saved) {
        onNotify?.(tpl`Saved to Downloads: ${res.relativePath || `Download/Pi-Remote/${name}`}`)
      } else {
        onNotify?.(__piT("Download failed: could not save to device Downloads"), "bad")
      }
    })
    return
  }
  let blob: Blob
  if (payload.encoding === "utf8") blob = new Blob([payload.data], { type: payload.mimeType || "text/plain" })
  else {
    try {
      const bin = atob(payload.data.replace(/\s+/g, ""))
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      blob = new Blob([bytes], { type: payload.mimeType || "application/octet-stream" })
    } catch {
      onNotify?.(__piT("Download failed: error decoding file contents"), "bad")
      return
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type FileView =
  | { status: "loading" }
  | { status: "error"; error: string; retry: () => void }
  | { status: "ready"; payload: PiFilePayload; refresh: () => void }

/**
 * Load file: re-runs get_file when path (or session, retry/refresh count) changes. Stores result keyed by "path + session + seq"; mismatches show loading,
 * so switching files or clicking "Refresh" immediately enters the file loading animation without flashing stale content.
 */
function useFileView(
  getFile: (path: string, opts?: { forceRefresh?: boolean }) => Promise<unknown>,
  path: string | null,
  roomId: string,
): FileView {
  const scope = path ? `${roomId}\n${path}` : null
  const [req, setReq] = useState<{ scope: string | null; nonce: number }>({ scope: null, nonce: 0 })
  const forceRefresh = !!scope && req.scope === scope && req.nonce > 0
  const key = scope ? `${scope}\n${forceRefresh ? req.nonce : 0}` : null
  const [result, setResult] = useState<{ key: string; payload: PiFilePayload | null; error?: string } | null>(null)
  useEffect(() => {
    if (!key || !path) return
    let alive = true
    const promise = forceRefresh ? getFile(path, { forceRefresh: true }) : getFile(path)
    promise.then(
      (data) => {
        if (!alive) return
        const payload = filePayloadOf(data)
        setResult(payload ? { key, payload } : { key, payload: null, error: __piT("The returned file data is incomplete") })
      },
      (error: unknown) => {
        if (alive) setResult({ key, payload: null, error: fileErrorTextOf(error) })
      },
    )
    return () => {
      alive = false
    }
  }, [getFile, key, path, forceRefresh])
  const refresh = useCallback(() => setReq((cur) => ({ scope, nonce: cur.nonce + 1 })), [scope])
  if (!key || result?.key !== key) return { status: "loading" }
  if (result.payload) return { status: "ready", payload: result.payload, refresh }
  return { status: "error", error: result.error ?? __piT("Failed to read file. Please try again"), retry: refresh }
}
