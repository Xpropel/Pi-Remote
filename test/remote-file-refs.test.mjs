import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"

import {
  formatFileTarget,
  looksLikeFilePath,
  normalizeFileTarget,
  parseFileLinkTarget,
  parseFileTarget,
  resolveFileRefFromItems,
  resolveRelativeFilePath,
  splitBareFileRefs,
} from "../ui/src/shell/filePreview.ts"
import { filePayloadOf } from "../ui/src/pi/model/filePayload.ts"

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")

const { readFileInRoot: readFileCjs } = require("../deploy/lib/read-file.cjs")
const attach = require("../deploy/attach.cjs")
const { startRelay } = require("../relay/server.js")
const { EphemeralFileCache, DEFAULT_FILE_CACHE_TTL_MS } = require("../relay/fileCache.js")
const { createJiti } = require("jiti")
const jiti = createJiti(import.meta.url, { interopDefault: true })
const ext = jiti(path.join(ROOT, "extension", "pi-remote-sync.ts"))

function tmpDir(prefix = "pi-file-refs-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function readSource(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8")
}

describe("ui/src/shell/filePreview.ts：文件引用解析与正文裸路径识别", () => {
  test("parseFileTarget / formatFileTarget 支持单行、行列、行范围和 file:// URI", () => {
    assert.deepEqual(parseFileTarget("extension/src/bridge.ts"), { path: "extension/src/bridge.ts" })
    assert.deepEqual(parseFileTarget("extension/src/bridge.ts:12"), { path: "extension/src/bridge.ts", line: 12 })
    assert.deepEqual(parseFileTarget("extension/src/bridge.ts:12:5"), { path: "extension/src/bridge.ts", line: 12 })
    assert.deepEqual(parseFileTarget("extension/src/bridge.ts:12-28"), { path: "extension/src/bridge.ts", line: 12, endLine: 28 })
    assert.deepEqual(parseFileTarget("extension/src/bridge.ts:12:4-28:10"), { path: "extension/src/bridge.ts", line: 12, endLine: 28 })
    assert.deepEqual(parseFileTarget("AGENTS.md#L10"), { path: "AGENTS.md", line: 10 })
    assert.deepEqual(parseFileTarget("AGENTS.md#L10-L25"), { path: "AGENTS.md", line: 10, endLine: 25 })
    assert.deepEqual(parseFileTarget("AGENTS.md#L10-25"), { path: "AGENTS.md", line: 10, endLine: 25 })
    assert.deepEqual(parseFileTarget("AGENTS.md#L10C3-L25C9"), { path: "AGENTS.md", line: 10, endLine: 25 })
    assert.deepEqual(parseFileTarget("`D:/pi-myself/AGENTS.md:5-12`"), { path: "D:/pi-myself/AGENTS.md", line: 5, endLine: 12 })
    assert.deepEqual(parseFileTarget("file:///D:/pi-myself/AGENTS.md#L10-L20"), { path: "D:/pi-myself/AGENTS.md", line: 10, endLine: 20 })
    assert.equal(normalizeFileTarget("extension/src/bridge.ts:12-28"), "extension/src/bridge.ts")
    assert.equal(formatFileTarget("extension/src/bridge.ts", 12, 28), "extension/src/bridge.ts#L12-L28")
    assert.equal(formatFileTarget("extension/src/bridge.ts", 12), "extension/src/bridge.ts#L12")
    assert.equal(formatFileTarget("extension/src/bridge.ts"), "extension/src/bridge.ts")
  })

  test("looksLikeFilePath 覆盖常见扩展名与无扩展名，排除 URL/版本/域名", () => {
    for (const ok of [
      "sessions/abc.jsonl",
      "deploy/attach.cjs:1185-1219",
      "scripts/setup.psm1",
      "prisma/schema.prisma",
      "infra/main.tf",
      "changes.diff",
      "go.mod",
      "deploy/pi-remote.service",
      ".env.local",
      "Dockerfile",
    ]) {
      assert.equal(looksLikeFilePath(ok), true, `应识别为文件: ${ok}`)
    }
    for (const bad of [
      "https://github.com/Xpropel/Pi-Remote/blob/main/README.md",
      "javascript:alert(1)",
      "github.com/foo/bar.ts",
      "2.2.0",
      "npm run build",
      "--allow-remote",
      "plainIdentifier",
    ]) {
      assert.equal(looksLikeFilePath(bad), false, `不应识别为文件: ${bad}`)
    }
  })

  test("parseFileLinkTarget 识别本地 Markdown 链接与 file:// URI，严格挡住危险协议与外链", () => {
    assert.deepEqual(parseFileLinkTarget("file:///Users/a/CLI/Pi-Remote/README.md#L10-L20"), {
      path: "/Users/a/CLI/Pi-Remote/README.md",
      line: 10,
      endLine: 20,
    })
    assert.deepEqual(parseFileLinkTarget("file:///D:/pi-myself/AGENTS.md#L4"), {
      path: "D:/pi-myself/AGENTS.md",
      line: 4,
    })
    assert.deepEqual(parseFileLinkTarget("./AGENTS.md#L2-L8"), {
      path: "./AGENTS.md",
      line: 2,
      endLine: 8,
    })
    assert.deepEqual(parseFileLinkTarget("extension/src/bridge.ts:160-170"), {
      path: "extension/src/bridge.ts",
      line: 160,
      endLine: 170,
    })
    assert.deepEqual(parseFileLinkTarget("app.ts:10-20"), {
      path: "app.ts",
      line: 10,
      endLine: 20,
    })
    assert.deepEqual(parseFileLinkTarget("docs/API%20Spec.md#overview"), {
      path: "docs/API Spec.md",
    })
    assert.deepEqual(parseFileLinkTarget("D:/pi-myself/AGENTS.md"), {
      path: "D:/pi-myself/AGENTS.md",
    })
    for (const bad of [
      "",
      "#section-1",
      "https://example.com/README.md",
      "http://localhost:7002/index.html",
      "mailto:test@example.com",
      "javascript:alert('x.ts')",
      "javascript:1",
      "data:text/plain,hello.txt",
      "//cdn.example.com/app.js",
      "file://evil.example/share/a.txt",
      "www.example.com/a.md",
    ]) {
      assert.equal(parseFileLinkTarget(bad), null, `不应解析为本地文件链接: ${bad}`)
    }
  })

  test("splitBareFileRefs 在中英文正文中精准切出裸文件路径，不误伤 URL/库名/版本号", () => {
    const segs = splitBareFileRefs("已更新 extension/src/bridge.ts:160-170，并创建 D:/pi-myself/AGENTS.md（新建）。")
    const files = segs.filter((s) => s.kind === "file")
    assert.equal(files.length, 2)
    assert.deepEqual(files[0].target, { path: "extension/src/bridge.ts", line: 160, endLine: 170 })
    assert.deepEqual(files[1].target, { path: "D:/pi-myself/AGENTS.md" })
    assert.equal(segs.map((s) => (s.kind === "text" ? s.text : s.raw)).join(""), "已更新 extension/src/bridge.ts:160-170，并创建 D:/pi-myself/AGENTS.md（新建）。")

    // URL 后紧接中文逗号与裸路径：URL 保持纯文本，后面的本地路径照样可点
    const mixed = splitBareFileRefs("详见 https://github.com/Xpropel/Pi-Remote/blob/main/README.md，本地在 deploy/attach.cjs:1190。")
    const mixedFiles = mixed.filter((s) => s.kind === "file")
    assert.equal(mixedFiles.length, 1)
    assert.deepEqual(mixedFiles[0].target, { path: "deploy/attach.cjs", line: 1190 })

    // 不误伤常见库名、版本号、斜杠词组与 user@host
    for (const plain of [
      "使用 Node.js v22.23.4 和 React.tsx 渲染",
      "支持 read/edit/write 与 HTTP/1.1 协议",
      "推送到 user@host/repo/file.ts",
    ]) {
      const out = splitBareFileRefs(plain)
      assert.equal(out.filter((s) => s.kind === "file").length, 0, `不应切出文件: ${plain}`)
    }
  })

  test("resolveRelativeFilePath 与 resolveFileRefFromItems 正确解析相对路径与短文件名", () => {
    assert.equal(resolveRelativeFilePath("docs/guide/intro.md", "../api.md#L12-L20"), "docs/api.md#L12-L20")
    assert.equal(resolveRelativeFilePath("AGENTS.md", "./README.md"), "README.md")
    assert.equal(resolveRelativeFilePath("docs/guide/intro.md", "extension/src/bridge.ts#L5"), "extension/src/bridge.ts#L5")
    assert.equal(resolveRelativeFilePath("D:/pi-myself/docs/a.md", "../AGENTS.md"), "D:/pi-myself/AGENTS.md")

    const items = [
      {
        kind: "assistant",
        blocks: [
          { kind: "tool", input: { path: "ui/src/components/pi/conversation/PiApprovalCard.tsx" } },
          { kind: "tool", input: { file_path: "extension/src/bridge-dialog.ts" } },
        ],
      },
    ]
    assert.equal(
      resolveFileRefFromItems("PiApprovalCard.tsx#L40-L55", items),
      "ui/src/components/pi/conversation/PiApprovalCard.tsx#L40-L55",
    )
    assert.equal(resolveFileRefFromItems("bridge-dialog.ts:18", items), "extension/src/bridge-dialog.ts#L18")
    // 显式 ./ 相对路径或绝对路径不改写
    assert.equal(resolveFileRefFromItems("./PiApprovalCard.tsx#L1", items), "./PiApprovalCard.tsx#L1")
    assert.equal(resolveFileRefFromItems("/abs/PiApprovalCard.tsx", items), "/abs/PiApprovalCard.tsx")
  })
})

describe("model/filePayload.ts：支持可选 resolvedPath", () => {
  test("直达回包不凭空多出 resolvedPath；后缀反查回包保留 resolvedPath", () => {
    const direct = filePayloadOf({ name: "a.ts", mimeType: "text/plain", size: 5, encoding: "utf8", data: "hello", truncated: false })
    assert.equal("resolvedPath" in direct, false)

    const resolved = filePayloadOf({
      name: "a.ts",
      mimeType: "text/plain",
      size: 5,
      encoding: "utf8",
      data: "hello",
      truncated: false,
      resolvedPath: "src/nested/a.ts",
    })
    assert.equal(resolved.resolvedPath, "src/nested/a.ts")
  })
})

describe("扩展 + attach.cjs：cwd 内后缀反查与归档会话设备级 get_file", () => {
  test("extension readFileInRoot：直达保持原契约，ENOENT 后缀反查附带 resolvedPath 且不穿透符号链接/node_modules", (t) => {
    const root = tmpDir("pi-ext-file-")
    const outside = tmpDir("pi-ext-out-")
    t.after(() => {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    })
    fs.mkdirSync(path.join(root, "ui", "src"), { recursive: true })
    fs.mkdirSync(path.join(root, "node_modules", "pkg"), { recursive: true })
    fs.writeFileSync(path.join(root, "root.txt"), "root-ok", "utf8")
    fs.writeFileSync(path.join(root, "ui", "src", "PiFilePane.tsx"), "export const x = 1\n", "utf8")
    fs.writeFileSync(path.join(root, "node_modules", "pkg", "hidden.ts"), "should skip", "utf8")
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret", "utf8")
    try {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "ui", "escape.txt"))
    } catch {}

    const direct = ext.readFileInRoot(root, "root.txt")
    assert.deepEqual(Object.keys(direct).sort(), ["data", "encoding", "mimeType", "name", "size", "truncated"])

    const byBase = ext.readFileInRoot(root, "PiFilePane.tsx")
    assert.equal(byBase.name, "PiFilePane.tsx")
    assert.equal(byBase.data, "export const x = 1\n")
    assert.equal(byBase.resolvedPath, "ui/src/PiFilePane.tsx")

    const byPartial = ext.readFileInRoot(root, "src/PiFilePane.tsx")
    assert.equal(byPartial.resolvedPath, "ui/src/PiFilePane.tsx")

    // node_modules 跳过，逃逸符号链接绝不返回
    assert.throws(() => ext.readFileInRoot(root, "hidden.ts"), (e) => e.code === "not_found")
    assert.throws(() => ext.readFileInRoot(root, "escape.txt"), (e) => e.code === "not_found" || e.code === "cwd_not_allowed")
    assert.throws(() => ext.readFileInRoot(root, "../secret.txt"), (e) => e.code === "cwd_not_allowed")
  })

  test("deploy/lib/read-file.cjs 与 attach.cjs onGetFile：支持白名单 cwd、sessionId 归档目录与严格越界拒绝", async (t) => {
    const projectDir = tmpDir("pi-proj-")
    const archivedDir = tmpDir("pi-arch-")
    const forbiddenDir = tmpDir("pi-forbid-")
    const attachHome = tmpDir("pi-attach-home-")
    t.after(() => {
      for (const d of [projectDir, archivedDir, forbiddenDir, attachHome]) {
        fs.rmSync(d, { recursive: true, force: true })
      }
    })
    fs.mkdirSync(path.join(projectDir, "src"), { recursive: true })
    fs.writeFileSync(path.join(projectDir, "src", "app.ts"), "console.log(1)\n", "utf8")
    fs.writeFileSync(path.join(archivedDir, "AGENTS.md"), "# Agent Rules\n", "utf8")
    fs.writeFileSync(path.join(forbiddenDir, "secret.txt"), "nope", "utf8")

    const cjsDirect = readFileCjs(projectDir, "app.ts")
    assert.equal(cjsDirect.resolvedPath, "src/app.ts")
    assert.equal(cjsDirect.data, "console.log(1)\n")

    const replies = []
    const ctl = new attach.AttachController({
      platform: process.platform,
      relay: "ws://127.0.0.1:7001",
      token: "tok",
      deviceId: "dev-file-test",
      accountId: "admin",
      deviceName: "TestHost",
      projects: [projectDir],
      attachFile: path.join(attachHome, "remote-attach.json"),
      exitHome: attachHome,
      maxHours: 12,
      launchWaitMs: 0,
      sessionLookup: async (id) => {
        if (id === "sess-archived") return { id, cwd: archivedDir, path: path.join(attachHome, "sess-archived.jsonl") }
        return null
      },
    })
    ctl.send = (frame) => {
      replies.push(frame)
      return true
    }

    // 1. 允许项目目录 + 后缀反查
    await ctl.onGetFile({ id: "r1", type: "command", command: "get_file", args: { path: "app.ts", cwd: projectDir } })
    assert.equal(replies.at(-1).ok, true)
    assert.equal(replies.at(-1).data.resolvedPath, "src/app.ts")
    assert.equal(replies.at(-1).data.data, "console.log(1)\n")

    // 2. 归档会话 sessionId 校验（目录虽不在 projects，但与真实会话头一致 → 允许）
    await ctl.onGetFile({ id: "r2", type: "command", command: "get_file", args: { path: "AGENTS.md", cwd: archivedDir, sessionId: "sess-archived" } })
    assert.equal(replies.at(-1).ok, true)
    assert.equal(replies.at(-1).data.data, "# Agent Rules\n")

    // 3. 伪造 cwd 与 sessionId 不一致 → 拒绝 cwd_not_allowed
    await ctl.onGetFile({ id: "r3", type: "command", command: "get_file", args: { path: "secret.txt", cwd: forbiddenDir, sessionId: "sess-archived" } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")

    // 4. 未授权目录直接读取 → 拒绝 cwd_not_allowed
    await ctl.onGetFile({ id: "r4", type: "command", command: "get_file", args: { path: "secret.txt", cwd: forbiddenDir } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")

    // 5. 路径穿越 → 拒绝 cwd_not_allowed
    await ctl.onGetFile({ id: "r5", type: "command", command: "get_file", args: { path: "../secret.txt", cwd: projectDir } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")
  })
})

describe("relay/viewer.js：带 cwd/sessionId 的 get_file 精准路由", () => {
  function wsClient(port) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    const queue = []
    const waiters = []
    ws.on("message", (raw) => {
      const f = JSON.parse(String(raw))
      const idx = waiters.findIndex((w) => w.pred(f))
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1)
        w.resolve(f)
      } else {
        queue.push(f)
      }
    })
    return {
      opened: new Promise((res, rej) => {
        ws.once("open", res)
        ws.once("error", rej)
      }),
      send: (f) => ws.send(JSON.stringify(f)),
      wait: (pred, timeoutMs = 4000) => {
        const idx = queue.findIndex(pred)
        if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0])
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeoutMs)
          waiters.push({
            pred,
            resolve: (f) => {
              clearTimeout(timer)
              resolve(f)
            },
          })
        })
      },
      close: () => {
        try { ws.close() } catch {}
      },
    }
  }

  test("活动房间在项目 A 时，针对项目 B 的 get_file 直达 attach 设备连接而非误发给项目 A", async (t) => {
    const dataDir = tmpDir("pi-relay-file-")
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
    const LOCAL_TOK = "test-local-token-file-refs"
    const VIEWER_TOK = "test-viewer-token-file-refs"
    const relay = await startRelay({
      localPort: 0,
      viewerPort: 0,
      host: "127.0.0.1",
      localToken: LOCAL_TOK,
      viewerToken: VIEWER_TOK,
      dataDir,
      quiet: true,
      exitOnListenError: false,
    })
    t.after(() => relay.close())

    const DEV = "dev-route-file"
    const attachConn = wsClient(relay.localPort)
    const roomConn = wsClient(relay.localPort)
    const viewerConn = wsClient(relay.viewerPort)
    t.after(() => {
      attachConn.close()
      roomConn.close()
      viewerConn.close()
    })
    await Promise.all([attachConn.opened, roomConn.opened, viewerConn.opened])

    attachConn.send({ type: "auth", role: "local", token: LOCAL_TOK })
    await attachConn.wait((f) => f.type === "auth_result")
    attachConn.send({
      type: "device_register",
      device: { id: DEV, name: "Workstation", platform: "darwin", projects: ["/work/a", "/work/b"], windowExpiresAt: Date.now() + 3600_000 },
    })
    await attachConn.wait((f) => f.type === "room_list")

    roomConn.send({ type: "auth", role: "local", token: LOCAL_TOK })
    await roomConn.wait((f) => f.type === "auth_result")
    roomConn.send({
      type: "room_register",
      room: { id: "room-a", label: "Room A", cwd: "/work/a", deviceId: DEV, epoch: 1, instance: "inst-a" },
    })
    await roomConn.wait((f) => f.type === "room_registered")

    viewerConn.send({ type: "auth", role: "viewer", token: VIEWER_TOK })
    await viewerConn.wait((f) => f.type === "auth_result")

    // 1. 请求 /work/b 的文件（没有对应在线房间）→ 应路由给 attachConn，绝不落到 room-a
    viewerConn.send({
      type: "command",
      id: "gf-b",
      deviceId: DEV,
      command: "get_file",
      args: { path: "AGENTS.md", cwd: "/work/b", sessionId: "sess-b" },
    })
    const fwdAttach = await attachConn.wait((f) => f.type === "command" && f.command === "get_file")
    assert.deepEqual(fwdAttach.args, { path: "AGENTS.md", cwd: "/work/b", sessionId: "sess-b" })
    attachConn.send({ type: "command_result", id: fwdAttach.id, ok: true, data: { name: "AGENTS.md", mimeType: "text/markdown", size: 2, encoding: "utf8", data: "ok", truncated: false } })
    const ackB = await viewerConn.wait((f) => f.type === "ack" && f.id === "gf-b")
    assert.equal(ackB.ok, true)
    assert.equal(ackB.data.data, "ok")

    // 2. 请求 /work/a 的文件（有同 cwd 在线房间 room-a）→ 优先路由给 roomConn
    viewerConn.send({
      type: "command",
      id: "gf-a",
      deviceId: DEV,
      command: "get_file",
      args: { path: "README.md", cwd: "/work/a" },
    })
    const fwdRoom = await roomConn.wait((f) => f.type === "command" && f.command === "get_file")
    assert.equal(fwdRoom.args.path, "README.md")
    roomConn.send({ type: "command_result", id: fwdRoom.id, ok: true, data: { name: "README.md", mimeType: "text/markdown", size: 4, encoding: "utf8", data: "from", truncated: false } })
    const ackA = await viewerConn.wait((f) => f.type === "ack" && f.id === "gf-a")
    assert.equal(ackA.ok, true)
    assert.equal(ackA.data.data, "from")
  })
})

describe("UI 接线契约：PiProse / PiFilePane / PaneContainer / TranscriptContainer / useRelay", () => {
  test("PiProse 支持 Markdown 本地文件链接、行号范围与裸路径芯片，思考块不受影响", () => {
    const prose = readSource("ui/src/components/pi/conversation/PiProse.tsx")
    assert.match(prose, /parseFileLinkTarget/)
    assert.match(prose, /splitBareFileRefs/)
    assert.match(prose, /InsideFileLinkContext/)
    assert.match(prose, /<MdLink href=\{href\} allowFile>/)
    const thinking = prose.slice(prose.indexOf("const THINKING_COMPONENTS"), prose.indexOf("const REMARK_PLUGINS"))
    assert.doesNotMatch(thinking, /allowFile|linkifyBareFileChildren|PiFileChip/)
  })

  test("PiFilePane / PaneContainer / TranscriptContainer / useRelay 接线完整", () => {
    const pane = readSource("ui/src/components/pi/conversation/PiFilePane.tsx")
    assert.match(pane, /data-pi-line=\{lineNo\}/)
    assert.match(pane, /data-highlighted=\{highlighted \? "true" : undefined\}/)
    assert.match(pane, /data-cw-id="pi-file-markdown-toggle"/)
    assert.match(pane, /data-cw-id="pi-file-refresh"/)
    assert.match(pane, /export function PiFileLoading/)
    assert.match(pane, /data-pi-part="file-loading"/)
    assert.match(pane, /data-pi-part="file-loading-card"/)
    assert.match(pane, /pi-file-loading-bar/)
    assert.match(pane, /pi-file-skeleton-line/)
    assert.match(pane, /pi-file-loading-dot/)
    assert.match(pane, /PiTranscriptActionsContext\.Provider/)

    const themeCss = readSource("ui/src/components/pi/shared/pi-theme.css")
    assert.match(themeCss, /@keyframes pi-file-progress-slide/)
    assert.match(themeCss, /@keyframes pi-file-skeleton-pulse/)
    assert.match(themeCss, /@keyframes pi-file-dot-bounce/)

    const container = readSource("ui/src/pi/containers/PaneContainer.tsx")
    assert.match(container, /parseFileTarget\(ui\.file\)/)
    assert.match(container, /file\.payload\.resolvedPath/)
    assert.match(container, /highlightRange=\{highlightRange\}/)
    assert.match(container, /<PiFileLoading/)
    assert.match(container, /forceRefresh: true/)

    const transcript = readSource("ui/src/pi/containers/TranscriptContainer.tsx")
    assert.match(transcript, /resolveFileRefFromItems\(path, itemsRef\.current\)/)

    const relay = readSource("ui/src/relay/useRelay.ts")
    assert.match(relay, /runDeviceCommand\(deviceId, "get_file", args\)/)
  })
})

describe("中转 5 分钟临时内存缓存与自动预上传（relay/fileCache.js + extension/src/file-prefetch.ts）", () => {
  test("EphemeralFileCache：默认 5 分钟固定 TTL，支持别名/绝对路径命中、作用域隔离、越界拒绝与写后失效", () => {
    assert.equal(DEFAULT_FILE_CACHE_TTL_MS, 5 * 60 * 1000)
    let clock = 1000
    const cache = new EphemeralFileCache({
      ttlMs: 5 * 60 * 1000,
      maxBytes: 1024,
      maxItems: 4,
      sweepIntervalMs: 0,
      now: () => clock,
    })
    const scopeA = { accountId: "admin", deviceId: "dev-1", cwd: "D:\\pi-myself", platform: "win32" }
    const scopeB = { accountId: "admin", deviceId: "dev-1", cwd: "D:\\pi-work", platform: "win32" }

    assert.equal(
      cache.put(scopeA, {
        path: "read-file.cjs",
        resolvedPath: "deploy/lib/read-file.cjs",
        file: { name: "read-file.cjs", mimeType: "text/javascript", size: 12, encoding: "utf8", data: "module.exports", truncated: false, resolvedPath: "deploy/lib/read-file.cjs" },
      }),
      true,
    )

    // 4 分 59 秒内：短文件名、相对路径、绝对路径均命中
    clock += 4 * 60 * 1000 + 59 * 1000
    const byShort = cache.get(scopeA, "read-file.cjs")
    assert.equal(byShort.data, "module.exports")
    assert.equal(byShort.resolvedPath, "deploy/lib/read-file.cjs")
    const byFull = cache.get(scopeA, "deploy/lib/read-file.cjs")
    assert.equal(byFull.data, "module.exports")
    assert.equal("resolvedPath" in byFull, false)
    const byAbs = cache.get(scopeA, "D:/pi-myself/deploy/lib/read-file.cjs")
    assert.equal(byAbs.data, "module.exports")

    // 作用域隔离 & 越界路径绝不命中缓存
    assert.equal(cache.get(scopeB, "read-file.cjs"), null)
    assert.equal(cache.get(scopeA, "../pi-myself/deploy/lib/read-file.cjs"), null)

    // 满 5 分钟（不因上面读取而续期）：立即过期并释放内存
    clock += 1000
    assert.equal(cache.get(scopeA, "read-file.cjs"), null)
    assert.equal(cache.stats().count, 0)
    assert.equal(cache.stats().totalBytes, 0)

    // 写后失效：立即清除
    assert.equal(
      cache.put(scopeA, {
        path: "AGENTS.md",
        file: { name: "AGENTS.md", mimeType: "text/markdown", size: 4, encoding: "utf8", data: "v1\n", truncated: false },
      }),
      true,
    )
    assert.equal(cache.invalidate(scopeA, ["D:/pi-myself/AGENTS.md"]), 1)
    assert.equal(cache.get(scopeA, "AGENTS.md"), null)
    cache.dispose()
  })

  test("relay 端到端：file_cache_put 5 分钟内秒回不惊动本机；过期后立即回拉并回填；forceRefresh 与 invalidate 生效", async (t) => {
    const dataDir = tmpDir("pi-relay-cache-")
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
    const LOCAL_TOK = "test-local-token-file-cache"
    const VIEWER_TOK = "test-viewer-token-file-cache"
    const relay = await startRelay({
      localPort: 0,
      viewerPort: 0,
      host: "127.0.0.1",
      localToken: LOCAL_TOK,
      viewerToken: VIEWER_TOK,
      dataDir,
      fileCacheTtlMs: 90,
      quiet: true,
      exitOnListenError: false,
    })
    t.after(() => relay.close())

    function makeClient(port) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const queue = []
      const waiters = []
      ws.on("message", (raw) => {
        const f = JSON.parse(String(raw))
        const idx = waiters.findIndex((w) => w.pred(f))
        if (idx >= 0) {
          const [w] = waiters.splice(idx, 1)
          w.resolve(f)
        } else {
          queue.push(f)
        }
      })
      return {
        opened: new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej) }),
        send: (f) => ws.send(JSON.stringify(f)),
        wait: (pred, timeoutMs = 4000) => {
          const idx = queue.findIndex(pred)
          if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0])
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("timeout waiting for frame")), timeoutMs)
            waiters.push({ pred, resolve: (f) => { clearTimeout(timer); resolve(f) } })
          })
        },
        popMatching: (pred) => {
          const idx = queue.findIndex(pred)
          return idx >= 0 ? queue.splice(idx, 1)[0] : null
        },
        close: () => { try { ws.close() } catch {} },
      }
    }

    const localConn = makeClient(relay.localPort)
    const viewerConn = makeClient(relay.viewerPort)
    t.after(() => { localConn.close(); viewerConn.close() })
    await Promise.all([localConn.opened, viewerConn.opened])

    localConn.send({ type: "auth", role: "local", token: LOCAL_TOK })
    await localConn.wait((f) => f.type === "auth_result")
    localConn.send({
      type: "room_register",
      room: { id: "room-cache", label: "CacheRoom", cwd: "/work/demo", deviceId: "dev-cache", epoch: 1, instance: "inst-c" },
    })
    await localConn.wait((f) => f.type === "room_registered")

    viewerConn.send({ type: "auth", role: "viewer", token: VIEWER_TOK })
    await viewerConn.wait((f) => f.type === "auth_result")

    // 1. 模型引用文件自动预上传（file_cache_put）
    localConn.send({
      type: "file_cache_put",
      room: "room-cache",
      cwd: "/work/demo",
      path: "AGENTS.md",
      file: { name: "AGENTS.md", mimeType: "text/markdown", size: 8, encoding: "utf8", data: "# cached", truncated: false },
    })
    await new Promise((r) => setTimeout(r, 20))

    // 2. TTL 内点击文件 → 直接命中中转内存缓存，不发命令给本机
    viewerConn.send({ type: "command", id: "c-hit-1", room: "room-cache", command: "get_file", args: { path: "AGENTS.md" } })
    const ackHit = await viewerConn.wait((f) => f.type === "ack" && f.id === "c-hit-1")
    assert.equal(ackHit.ok, true)
    assert.equal(ackHit.data.data, "# cached")
    assert.equal(localConn.popMatching((f) => f.type === "command" && f.command === "get_file"), null, "命中缓存不应向本机发 get_file")

    // 3. 超过 TTL 后点击 → 立即实时向本机拉取，拉取后回填临时缓存
    await new Promise((r) => setTimeout(r, 110))
    viewerConn.send({ type: "command", id: "c-miss-2", room: "room-cache", command: "get_file", args: { path: "AGENTS.md" } })
    const pullFwd = await localConn.wait((f) => f.type === "command" && f.command === "get_file")
    localConn.send({
      type: "command_result",
      room: "room-cache",
      id: pullFwd.id,
      ok: true,
      data: { name: "AGENTS.md", mimeType: "text/markdown", size: 7, encoding: "utf8", data: "# fresh", truncated: false },
    })
    const ackMiss = await viewerConn.wait((f) => f.type === "ack" && f.id === "c-miss-2")
    assert.equal(ackMiss.ok, true)
    assert.equal(ackMiss.data.data, "# fresh")

    // 4. 刚回拉写入缓存，立刻再点命中新版本；带 forceRefresh: true 时强制穿透缓存
    viewerConn.send({ type: "command", id: "c-hit-3", room: "room-cache", command: "get_file", args: { path: "AGENTS.md" } })
    const ackHit2 = await viewerConn.wait((f) => f.type === "ack" && f.id === "c-hit-3")
    assert.equal(ackHit2.data.data, "# fresh")
    assert.equal(localConn.popMatching((f) => f.type === "command" && f.command === "get_file"), null)

    viewerConn.send({ type: "command", id: "c-force-4", room: "room-cache", command: "get_file", args: { path: "AGENTS.md", forceRefresh: true } })
    const forceFwd = await localConn.wait((f) => f.type === "command" && f.command === "get_file")
    localConn.send({
      type: "command_result",
      room: "room-cache",
      id: forceFwd.id,
      ok: true,
      data: { name: "AGENTS.md", mimeType: "text/markdown", size: 9, encoding: "utf8", data: "# forced!", truncated: false },
    })
    const ackForce = await viewerConn.wait((f) => f.type === "ack" && f.id === "c-force-4")
    assert.equal(ackForce.data.data, "# forced!")

    // 5. file_cache_invalidate 立即清除缓存
    localConn.send({ type: "file_cache_invalidate", room: "room-cache", cwd: "/work/demo", paths: ["AGENTS.md"] })
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(relay.fileCache.stats().count, 0)
  })

  test("extension file-prefetch：回复结束自动提取并上传引用文件、跳过超大/加密/越界文件、write/edit 后失效", async (t) => {
    const dir = tmpDir("pi-prefetch-")
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, "src"), { recursive: true })
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n", "utf8")
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1\n", "utf8")
    fs.writeFileSync(path.join(dir, "huge.txt"), "x".repeat(600 * 1024), "utf8")

    const extracted = ext.extractFileRefsFromText(
      "已更新 [AGENTS.md](./AGENTS.md#L1-L3)、`app.ts:1` 和 src/app.ts，跳过 https://example.com/a.ts。\n```ts\nconst x = 'ignored/in/fence.ts'\n```",
    )
    assert.deepEqual(extracted, ["./AGENTS.md", "app.ts", "src/app.ts"])

    const sent = []
    const bridge = {
      authed: true,
      noFileCache: false,
      roomId: "room-pre",
      cwd: dir,
      platform: process.platform,
      prefetchedFiles: new Map(),
      roomKeyCache: new Map(),
      contentReady: () => false,
      send: (frame) => sent.push(frame),
    }

    ext.bridgePrefetchMessageFiles(bridge, {
      role: "assistant",
      content: [
        { type: "thinking", text: "思考里提到的 huge.txt 不应触发上传" },
        { type: "text", text: "请看 `AGENTS.md`、`app.ts`、`huge.txt` 和 `../outside.txt`。" },
      ],
    })
    await new Promise((r) => setTimeout(r, 150))

    const puts = sent.filter((f) => f.type === "file_cache_put")
    assert.equal(puts.length, 2, "只上传 cwd 内且 <=512KB 的两个文件（跳过 huge.txt 与 ../outside.txt）")
    assert.equal(puts[0].path, "AGENTS.md")
    assert.equal(puts[0].file.data, "# rules\n")
    assert.equal(puts[1].path, "app.ts")
    assert.equal(puts[1].resolvedPath, "src/app.ts")

    // 短时内再次引用同一未改动文件：去重不重复上传
    ext.bridgePrefetchMessageFiles(bridge, { role: "assistant", content: [{ type: "text", text: "再看 `AGENTS.md`" }] })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(sent.filter((f) => f.type === "file_cache_put").length, 2)

    // write/edit 工具完成后：发出 file_cache_invalidate 并清空本地去重项
    ext.bridgeInvalidateFileCacheForTool(bridge, { toolName: "edit", args: { path: "AGENTS.md" }, isError: false })
    const inv = sent.filter((f) => f.type === "file_cache_invalidate")
    assert.equal(inv.length, 1)
    assert.deepEqual(inv[0].paths, ["AGENTS.md"])

    // 加密房间绝不预上传明文
    const encSent = []
    ext.bridgePrefetchMessageFiles(
      { ...bridge, contentReady: () => true, send: (f) => encSent.push(f) },
      { role: "assistant", content: [{ type: "text", text: "看 `AGENTS.md`" }] },
    )
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(encSent.length, 0)
  })
})

