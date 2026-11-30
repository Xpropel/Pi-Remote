import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react"
import type { DiffRow, FileKind } from "@/components/kit"
import { InlineLink } from "@/components/kit"
import { cn } from "@/lib/utils"
import { piCopyText } from "@/components/pi/conversation/clipboard"
import { changesOfSessionCached, createChangesCache } from "@/components/pi/composer/sessionChanges"
import { PiChangesPane, type PiChangedFile } from "@/components/pi/conversation/PiChangesPane"
import { PiFileLoading, PiFileOpenRow, PiFilePane, PiFileToolbar } from "@/components/pi/conversation/PiFilePane"
import { PiPaneRail, PiPaneTabs, PiPaneTitle, type PiPaneKind } from "@/components/pi/conversation/PiPaneTabs"
import { PiShellPane } from "@/components/pi/conversation/PiShellPane"
import { PiTerminalPane, PiTerminalToolbar, type PiTerminalActions } from "@/components/pi/conversation/PiTerminalPane"
import { PiCenteredState, PiPhonePage, PiTopBar } from "@/components/pi/shared"
import { piBaseName } from "@/components/pi/shared/format"
import type { PiFileResult } from "@/components/pi/shared/types"
import { terminalSessionItems, type TerminalItem } from "@/chat/capsules/terminalModel"
import { splitExitTrailer } from "@/components/pi/conversation/tools"
import { useNow } from "@/pi/hooks/useNow"
import { changesViewOf, type PiPaneDiffRow } from "@/pi/model/changesView"
import { fileErrorTextOf, filePayloadOf, type PiFilePayload } from "@/pi/model/filePayload"
import { formatFileTarget, parseFileTarget } from "@/shell/filePreview"
import { isAndroidNative, isIosNative, nativeSaveFile, nativeShareFile } from "@/platform/android"
import type { Item } from "@/relay/transcript"
import { sessionLoaded } from "./cShared"
import type { PiContainerProps } from "./types"

/**
 * 右 pane / 手机推入页（plan §7.2 changes-pane / terminal-pane / file-pane，P5.4 b 线）：视图在 ui.pane（act.setPane），文件路径在 ui.file。
 * - 改动：pi/model/changesView.ts（changesOfSession 的口径，先读 patch，G5）；版头"根据本会话的编辑记录，不是 git 状态"；
 *   按行号断档画"N 行未改动"折叠条；同一文件第 2 次起有"第 N 次编辑"分隔条；patch 被截断时写明。没有成功编辑的文件整行不出现。
 * - 终端：本会话跑过的命令（terminalModel.ts 的 terminalSessionItems：对话里的命令卡按先后，有实时条目的用实时条目，
 *   页面重开后保留期外的也从命令卡重建）；输出只在这里展开，不设 live region。
 *   工具行：行号开关、复制全部输出、跳到最新。
 * - 没载入的会话（只点选了本机记录）：本机记录只有对话文字、没有工具调用，改动 / 终端的空态写"载入后才有"，不说"没改过 / 没跑过"。
 * - 文件：relay.getFile（G10：回包字段对照过扩展的 readFileInRoot，见 model/filePayload.ts；缺什么不显示什么）。
 *   加载中 / 失败（"读取失败 · 重试"）/ 文本 / 图片；截断写"只显示前 5 MB"（扩展的真实上限）；下载在浏览器本地生成。
 * 桌面放在外壳 pane 槽（PiPaneTabs + 视图，× 调 act.setPane(null)）；手机是整页（PiPhonePage + subHeader 放工具行，M-10；‹ 回对话页）。
 */
export function PaneContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const phone = variant === "phone"
  const view: PiPaneKind = ui.pane ?? "changes"
  const roomEncrypted = isRoomEncrypted(relay)
  const showShell = !roomEncrypted || relay.roomCryptoStatus === "ready"
  const now = useNow(1000)
  const items: Item[] = relay.roomId ? relay.transcript.items : EMPTY_ITEMS
  const unloaded = !sessionLoaded(relay)

  const [openedShellRoom, setOpenedShellRoom] = useState<string | null>(null)
  const nextShellRoom = showShell && relay.roomId && view === "shell" ? relay.roomId : openedShellRoom === relay.roomId && showShell ? openedShellRoom : null
  if (nextShellRoom !== openedShellRoom) setOpenedShellRoom(nextShellRoom)
  const shellMounted = showShell && !!relay.roomId && (view === "shell" || openedShellRoom === relay.roomId)

  const changes = useMemo(() => changesViewOf(items), [items])
  const files = useMemo<PiChangedFile[]>(
    () => (changes?.files ?? []).map((f) => ({ path: f.path, added: f.added, removed: f.removed, isNew: f.isNew, edits: f.edits, rows: f.rows.map(kitRow), truncated: f.truncated })),
    [changes],
  )
  const total = { added: changes?.added ?? 0, removed: changes?.removed ?? 0 }

  // 终端视图 = 本会话跑过的命令：对话里的命令卡按先后，有实时条目的用实时条目（不按保留期移出，那是 tray「终端 N」的口径）
  const busy = relay.busy
  const terminals = useMemo(
    () => terminalSessionItems(items, relay.terminalItems, busy).map(withExitTrailer),
    [items, relay.terminalItems, busy],
  )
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
  const highlightRange = useMemo(
    () => (parsedFile?.line ? { start: parsedFile.line, end: parsedFile.endLine ?? parsedFile.line } : undefined),
    [parsedFile?.line, parsedFile?.endLine],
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
  const file = useFileView(relay.getFile, view === "file" ? requestPath : null, relay.roomId)

  let body: ReactNode = null
  let subHeader: ReactNode = undefined
  if (view === "changes") {
    body = <PiChangesPane files={files} total={total} variant={variant} unloaded={unloaded} onOpenFile={openFileTarget} />
  } else if (view === "terminal") {
    body = <PiTerminalPane items={terminals} now={now} key={relay.roomId} variant={variant} toolbar={!phone} lineNumbers={numbers} actions={terminalActions} unloaded={unloaded} />
    if (phone && terminals.length > 0) subHeader = <PiTerminalToolbar items={terminals} variant="phone" lineNumbers={numbers} actions={terminalActions} />
  } else if (view === "shell") {
    if (!showShell) {
      body = <PaneState title="加密终端等待内容钥" body="本机获取房间内容钥后即可开启端到端加密交互终端" />
    } else if (!relay.roomId) {
      body = <PaneState title="还没有选择会话" body="先打开一个会话再使用 Shell" />
    }
  } else if (!ui.file) {
    // 手动打开（B09）：顶部"打开文件…"输入行，回车 = openFileTarget（之后同从流里点文件名）
    body = (
      <>
        <PiFileOpenRow variant={variant} onOpen={openFileTarget} />
        <PaneState title="还没有打开文件" body="在对话里点文件名（蓝色）打开" />
      </>
    )
  } else if (file.status === "loading") {
    body = <PiFileLoading path={requestPath ?? ui.file} variant={variant} />
  } else if (file.status === "error") {
    body = (
      <>
        <PiFileOpenRow variant={variant} onOpen={openFileTarget} />
        <PaneState
          title="读取失败"
          body={
            <>
              {file.error} · <InlineLink onClick={file.retry}>重试</InlineLink>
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
        truncatedNote="文件太大，只显示前 5 MB"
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
      {shellMounted && (
        <div className={cn("min-h-0 flex-1 flex-col", view === "shell" ? "flex" : "hidden")}>
          <PiShellPane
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
  const tabFile = tabFilePath ? { name: piBaseName(tabFilePath), kind: fileKindOfPath(tabFilePath) } : undefined

  if (phone) {
    const shellActive = view === "shell" && shellMounted
    const fillViewport = shellActive || (view === "file" && !!ui.file && file.status === "loading")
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

function isRoomEncrypted(relay: PiContainerProps["relay"]): boolean {
  const room = relay.rooms.find((r) => r.id === relay.roomId)
  return room?.enc === true || relay.roomCryptoStatus != null
}

/** 桌面对话右上角悬浮操作栏：右面板收起时提供直达 展开 / Changes / Terminal / Shell / Files 的入口 */
export function PaneRailContainer(props: PiContainerProps) {
  const { relay, ui, act } = props
  const items: Item[] = relay.roomId ? relay.transcript.items : EMPTY_ITEMS
  const [changesCache] = useState(createChangesCache)
  const changes = useMemo(() => changesOfSessionCached(items, changesCache), [items, changesCache])
  const hasChanges = changes != null && changes.files.length > 0
  const showShell = !isRoomEncrypted(relay) || relay.roomCryptoStatus === "ready"
  const terminalRunning =
    relay.authed &&
    relay.browserOnline &&
    (relay.selectedDevice?.online ?? true) &&
    relay.terminalItems.some((t) => t.state === "running")
  const railFilePath = ui.file ? (parseFileTarget(ui.file)?.path ?? ui.file) : null
  return (
    <PiPaneRail
      hasChanges={hasChanges}
      changesStat={hasChanges ? { added: changes.added, removed: changes.removed } : undefined}
      terminalRunning={terminalRunning}
      showShell={showShell}
      fileName={railFilePath ? piBaseName(railFilePath) : undefined}
      onExpand={act.togglePane}
      onSelect={(kind) => act.setPane(kind)}
    />
  )
}

/** pane 里的居中状态（没打开文件 / 读取中 / 读取失败） */
function PaneState({ spinner, title, body }: { spinner?: boolean; title: ReactNode; body?: ReactNode }) {
  return (
    <div data-pi-part="pane-state" className="flex min-h-0 flex-1 flex-col items-center justify-center py-10">
      <PiCenteredState spinner={spinner} title={title} body={body} />
    </div>
  )
}

/**
 * "N 行未改动"折叠条展不开（O-R5，design §1.9）：pane 只有编辑记录里的 patch，没有整份文件，藏起来的行拿不到。
 * 所以不画 kit 把手区的 ∨∧（像能点），也不给 hover 加深；文字留在原位置（把手区 31 宽 + 间距 12 = 左缘 43）。
 * 画廊 b/changes-pane（fixture 直接给 kit 行）照旧带把手。
 */
const PANE_FOLD_STATIC = "pl-[31px] hover:bg-(--cw-diff-unmodified-bg) data-[forced=hover]:bg-(--cw-diff-unmodified-bg) [&>[data-slot=unmodified-lines-handle]]:hidden"

/** 模型的行 → kit DiffRow（行号缺的不写，不编）；未改动折叠条按展不开画（PANE_FOLD_STATIC） */
function kitRow(row: PiPaneDiffRow): DiffRow {
  if (row.kind === "fold") return row.variant ? { kind: "fold", count: row.count, label: row.label, variant: row.variant } : { kind: "fold", count: row.count, label: row.label, className: PANE_FOLD_STATIC }
  return row.n == null ? { kind: row.kind, text: row.text } : { kind: row.kind, n: row.n, text: row.text }
}

/** 页签上的文件类型图标（同 PiDiffCard 的认法） */
function fileKindOfPath(path: string): FileKind {
  const p = path.toLowerCase()
  if (p.endsWith(".json")) return "json"
  if (p.endsWith(".html")) return "html"
  if (p.endsWith(".tsx") || p.endsWith(".jsx")) return "tsx"
  if (/\.(ts|mts|cts)$/.test(p)) return "ts"
  if (/\.(js|mjs|cjs)$/.test(p)) return "js"
  if (/\.(txt|md|log|csv)$/.test(p)) return "txt"
  return "file"
}

/**
 * 退出码同流里的终端卡：数据没给时从 pi 写在输出最后一行的"Command exited with code N"取（tools.ts 的 splitExitTrailer），
 * 卡头写"失败 · 退出 N"，这行不算命令的输出
 */
function withExitTrailer(item: TerminalItem): TerminalItem {
  if (item.state === "running") return item
  const split = splitExitTrailer(item.output, item.exitCode)
  return split.output === item.output ? item : { ...item, output: split.output ?? "", exitCode: split.exitCode }
}

/** 复制输出：本会话每条命令 + 输出，空行隔开 */
function terminalsText(items: readonly { command: string; output: string; stderr?: string }[]): string {
  return items.map((t) => [`$ ${t.command}`, t.output, t.stderr].filter((s) => s && s.trim()).join("\n")).join("\n\n")
}

/** 跳到最新：桌面滚 pane 里的命令列表，手机滚整页 */
function jumpToLatest(phone: boolean) {
  const el = document.querySelector<HTMLElement>(phone ? "[data-pi-scroller]" : "[data-pi-pane] [data-pi-terminal-scroll]")
  if (el) el.scrollTop = el.scrollHeight
}

/** get_file 回包 → 部件的 PiFileResult（大小缺了按拿到的内容算：文本按 UTF-8 字节，base64 按解码后的字节） */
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

/** 下载：用拿到的内容在浏览器本地生成文件（不把内容再发回服务端）；文件名只取名字部分 */
function downloadFile(payload: PiFilePayload, path: string, onNotify?: (text: string, tone?: "warn" | "bad") => void) {
  // 控制字符和路径 / 系统保留字符换成下划线（防目录穿越，同旧界面 fileDownloadName）
  const name = [...(payload.name || piBaseName(path) || "download")].map((ch) => (ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch) ? "_" : ch)).join("")
  if (isIosNative()) {
    void nativeShareFile({
      name,
      data: payload.data,
      encoding: payload.encoding,
      mimeType: payload.mimeType,
    }).then((res) => {
      if (res.handled && !res.ok) {
        onNotify?.("导出文件失败，请重试", "bad")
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
        onNotify?.(`已保存到下载目录：${res.relativePath || `Download/Pi-Remote/${name}`}`)
      } else {
        onNotify?.("下载失败：无法保存到设备下载目录", "bad")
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
      onNotify?.("下载失败：文件内容解码出错", "bad")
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
 * 读文件：路径（或会话、重试/刷新次数）变了重新 get_file。结果按"路径 + 会话 + 第几次"记，对不上就是加载中，
 * 所以切文件或点击“重新拉取”时立刻进入文件加载动画，不闪上一份内容。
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
        setResult(payload ? { key, payload } : { key, payload: null, error: "返回的文件数据不完整" })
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
  return { status: "error", error: result.error ?? "读取文件失败，请重试", retry: refresh }
}
