import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"

import {
  filePathTarget,
  formatFileTarget,
  looksLikeFilePath,
  normalizeFileTarget,
  parseFileLinkTarget,
  parseFileTarget,
  fileRefChoices,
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

describe("ui/src/shell/filePreview.ts: file reference parsing and bare path detection", () => {
  test("parseFileTarget / formatFileTarget support line, line:col, range, and file:// URIs", () => {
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

  test("prose excludes controls and shell punctuation without narrowing structured tool paths", () => {
    const controls = [...Array.from({ length: 32 }, (_, n) => String.fromCharCode(n)), "\x7f"]
    for (const char of [...controls, ..."|&;<>$`*?{}[]()=!"]) {
      assert.equal(looksLikeFilePath("src/a" + char + "b.ts", { allowSpaces: true }), false, JSON.stringify(char))
    }
    for (const char of ["\r", "\n", "\0"]) {
      assert.equal(filePathTarget("src/a" + char + "b.ts"), null)
      assert.equal(parseFileLinkTarget("file:///src/a" + encodeURIComponent(char) + "b.ts"), null)
    }
    assert.equal(filePathTarget("src/表 [1](a).ts:10"), "src/表 [1](a).ts")
    assert.equal(looksLikeFilePath("src/表 🧭.ts", { allowSpaces: true }), true)
    assert.deepEqual(parseFileTarget("src/你好.ts:2-4"), { path: "src/你好.ts", line: 2, endLine: 4 })
  })

  test("looksLikeFilePath covers common extensions and extensionless names while rejecting URLs/versions/domains", () => {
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
      assert.equal(looksLikeFilePath(ok), true, `should match file: ${ok}`)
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
      assert.equal(looksLikeFilePath(bad), false, `should not match file: ${bad}`)
    }
  })

  test("parseFileLinkTarget accepts local Markdown links and file:// URIs while blocking unsafe schemes and external links", () => {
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
      assert.equal(parseFileLinkTarget(bad), null, `should not parse as local file link: ${bad}`)
    }
  })

  test("CJK Markdown and CSV references round-trip through both personal file readers", t => {
    const root = tmpDir()
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const files = ["复审结论.md", "13-审查发现与修复验收.csv", "79-剩余22字段触发与保护条件.csv"]
    const text = "材料：" + files.join("、") + "。"
    const parts = splitBareFileRefs(text)
    assert.equal(parts.map(p => p.kind === "text" ? p.text : p.raw).join(""), text)
    const targets = parts.filter(p => p.kind === "file").map(p => p.target)
    assert.deepEqual(targets.map(f => f.path), files)
    for (const [i, file] of files.entries()) {
      const content = i === 0 ? "# 完成\n" : "字段,状态\n" + i + ",已核对\n"
      fs.writeFileSync(path.join(root, file), content)
      assert.equal(readFileCjs(root, targets[i].path).data, content)
      assert.equal(ext.readFileInRoot(root, targets[i].path).data, content)
    }
  })

  test("file references preserve international paths and line ranges without promoting URLs or code terms", () => {
    const text = "目录/最终清单.CSV:12-20、D:\\资料\\复审结论.md#L2、Résumé.md，file:///home/notes%20v2.md#L1"
    assert.deepEqual(splitBareFileRefs(text).filter(x => x.kind === "file").map(x => x.target), [
      { path: "目录/最终清单.CSV", line: 12, endLine: 20 }, { path: "D:\\资料\\复审结论.md", line: 2 },
      { path: "Résumé.md" }, { path: "/home/notes v2.md", line: 1 },
    ])
    for (const text of [
      "Node.js React.tsx Next.js process.env .map .csv v2.3.4",
      "https://example.net/reports/复审结论.md user@host/report.csv https://example.net/sample(books.csv)",
      "ftp://example.net/name.txt file://remotehost/private.md \\\\server\\secret.txt",
      "https://example.net/a.ts?token=foo.js user@example.md //cdn.example.net/report.md",
    ]) assert.deepEqual(splitBareFileRefs(text), [{ kind: "text", text }])
  })

  test("splitBareFileRefs extracts bare file paths from prose with punctuation without touching URLs/libraries/versions", () => {
    const segs = splitBareFileRefs("Updated extension/src/bridge.ts:160-170, and created D:/pi-myself/AGENTS.md (new).")
    const files = segs.filter((s) => s.kind === "file")
    assert.equal(files.length, 2)
    assert.deepEqual(files[0].target, { path: "extension/src/bridge.ts", line: 160, endLine: 170 })
    assert.deepEqual(files[1].target, { path: "D:/pi-myself/AGENTS.md" })
    assert.equal(segs.map((s) => (s.kind === "text" ? s.text : s.raw)).join(""), "Updated extension/src/bridge.ts:160-170, and created D:/pi-myself/AGENTS.md (new).")

    // Full-width comma & period boundary after URL: URL stays plain text while local path remains clickable
    const mixed = splitBareFileRefs("See https://github.com/Xpropel/Pi-Remote/blob/main/README.md\uff0c local copy at deploy/attach.cjs:1190\u3002")
    const mixedFiles = mixed.filter((s) => s.kind === "file")
    assert.equal(mixedFiles.length, 1)
    assert.deepEqual(mixedFiles[0].target, { path: "deploy/attach.cjs", line: 1190 })

    // Does not falsely match library names, version numbers, slash phrases, or user@host
    for (const plain of [
      "Rendered with Node.js v22.23.4 and React.tsx",
      "Supports read/edit/write and HTTP/1.1 protocol",
      "Push to user@host/repo/file.ts",
    ]) {
      const out = splitBareFileRefs(plain)
      assert.equal(out.filter((s) => s.kind === "file").length, 0, `should not match file: ${plain}`)
    }
  })

  test("short citations are bound to the reply, block, and turn that supplied them", () => {
    const read = path => ({ kind: "tool", input: { path } })
    const items = [
      { kind: "user", key: "q1" },
      { kind: "assistant", key: "a1", blocks: [read("alpha/index.ts"), { kind: "text" }, read("later/index.ts")] },
      { kind: "user", key: "q2" },
      { kind: "assistant", key: "tools", blocks: [read("beta/index.ts")] },
      { kind: "assistant", key: "a2", blocks: [{ kind: "text" }] },
    ]
    const first = { itemKey: "a1", blockIndex: 1 }
    const second = { itemKey: "a2", blockIndex: 0 }
    assert.deepEqual(fileRefChoices("index.ts:2-4", items, first), ["alpha/index.ts#L2-L4"])
    assert.deepEqual(fileRefChoices("index.ts:2", items, second), ["beta/index.ts#L2"])
    assert.deepEqual(fileRefChoices("index.ts", items, { itemKey: "evicted", blockIndex: 0 }), ["index.ts"])
    items[3].blocks.push(read("gamma/index.ts"), read("beta/index.ts"))
    assert.deepEqual(fileRefChoices("index.ts:2", items, second).sort(), ["beta/index.ts#L2", "gamma/index.ts#L2"])
    assert.deepEqual(fileRefChoices("./index.ts:2", items, second), ["./index.ts#L2"])
    assert.deepEqual(fileRefChoices("alpha/index.ts:2", items, second), ["alpha/index.ts#L2"])
    assert.equal(resolveFileRefFromItems("index.ts", items, second), "index.ts")
  })

  test("resolveRelativeFilePath and resolveFileRefFromItems resolve relative paths and short filenames", () => {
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
    // Explicit ./ relative or absolute paths are left unchanged
    assert.equal(resolveFileRefFromItems("./PiApprovalCard.tsx#L1", items), "./PiApprovalCard.tsx#L1")
    assert.equal(resolveFileRefFromItems("/abs/PiApprovalCard.tsx", items), "/abs/PiApprovalCard.tsx")
  })
})

describe("model/filePayload.ts: supports optional resolvedPath", () => {
  test("direct replies omit resolvedPath; suffix-lookup replies preserve resolvedPath", () => {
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

describe("extension + attach.cjs: cwd suffix lookup and device-level get_file for archived sessions", () => {
  test("extension readFileInRoot: direct path keeps contract; ENOENT suffix lookup adds resolvedPath and blocks symlinks/node_modules", (t) => {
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

    // Skips node_modules and never follows escaping symlinks
    assert.throws(() => ext.readFileInRoot(root, "hidden.ts"), (e) => e.code === "not_found")
    assert.throws(() => ext.readFileInRoot(root, "escape.txt"), (e) => e.code === "not_found" || e.code === "cwd_not_allowed")
    assert.throws(() => ext.readFileInRoot(root, "../secret.txt"), (e) => e.code === "cwd_not_allowed")
  })

  test("extension and attach protect the current installation and actual private files, with ordinary templates and project names still readable", t => {
    const root = fs.realpathSync.native(tmpDir("pi-private-files-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const save = (name, content = "fixture") => {
      const file = path.join(root, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
      return file
    }
    const options = {
      env: {}, deployRoot: root, agentDir: path.join(root, "custom-profile"),
      keyFilePath: save("custom.identity"), envFile: save("private.profile"),
    }
    const blocked = [
      ".custom.identity.tmp-private", ".private.profile.tmp-private", ".pi-remote-device.key.json.tmp-001",
      "custom.identity", "private.profile", ".env", ".env.local", ".env.production", ".npmrc",
      ".ssh/id_ed25519", ".aws/credentials", ".git/config", "relay/config.json", "data/rooms/notes.txt",
      "custom-profile/auth.json", "custom-profile/settings.json", "custom-profile/models.json", "custom-profile/mcp.json",
      "custom-profile/auth.json.bak", "custom-profile/mcp-auth.json", "custom-profile/mcp.log.1",
      "custom-profile/.mcp.json.tmp-private", ".pi/settings.json", ".pi/mcp.json", ".pi/agent/models.json",
      "pi-remote-credentials-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tmp",
    ]
    const ordinary = ["config.json", "auth.json", "models.json", "docs/settings.json", "docs/relay/config.json",
      "logs/report.jsonl", ".env.example", ".env.sample", ".env.template", "version.txt"]
    for (const item of [...blocked, ...ordinary]) save(item)
    save("history/mixed.jsonl", JSON.stringify({ type: "session", id: "mixed", cwd: root }) + "\n")
    blocked.push("history/mixed.jsonl")
    if (process.platform !== "win32") {
      fs.symlinkSync(options.keyFilePath, path.join(root, "alias.txt"))
      fs.symlinkSync(path.join(root, "custom-profile"), path.join(root, "another"))
      fs.linkSync(options.keyFilePath, path.join(root, "linked.txt"))
      fs.symlinkSync(save("other.txt"), path.join(root, "auth-link"))
      options.attachFile = path.join(root, "auth-link")
      blocked.push("alias.txt", "another/auth.json", "linked.txt", "other.txt")
    }
    for (const reader of [readFileCjs, ext.readFileInRoot]) {
      const read = name => reader(root, name, process.platform, options)
      for (const name of blocked) {
        assert.throws(() => read(name), e => e.code === "fs_denied" && !e.message.includes(root), name)
      }
      for (const name of ordinary) assert.equal(read(name).data, "fixture", name)
      save("a/same.txt")
      save("b/same.txt")
      assert.throws(() => read("same.txt"), { code: "not_found" })
      assert.equal(read("a/same.txt").data, "fixture")
      if (process.platform === "linux") assert.throws(() => read("Version.txt"), { code: "not_found" })
    }
  })

  test("file preview refuses pipes before opening and rejects replacements during a read", { skip: process.platform === "win32" }, t => {
    const root = fs.realpathSync.native(tmpDir("pi-file-race-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const target = path.join(root, "note.txt")
    const pipe = path.join(root, "pipe")
    assert.equal(require("node:child_process").spawnSync("mkfifo", [pipe]).status, 0)
    for (const reader of [readFileCjs, ext.readFileInRoot]) assert.throws(() => reader(root, pipe), { code: "unsupported" })
    fs.writeFileSync(target, "old")
    const original = fs.readSync
    let swapped = false
    fs.readSync = function (...args) {
      const n = original.apply(this, args)
      if (!swapped) {
        swapped = true
        fs.renameSync(target, target + ".old")
        fs.writeFileSync(target, "new")
      }
      return n
    }
    try {
      assert.throws(() => readFileCjs(root, "note.txt"), { code: "revision_conflict" })
      assert.equal(swapped, true)
    } finally { fs.readSync = original }
    assert.equal(readFileCjs(root, "note.txt").data, "new")
  })

  test("prefetch respects protected paths, socket changes and same-size edits with restored mtime", async t => {
    const root = fs.realpathSync.native(tmpDir("pi-private-prefetch-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const note = path.join(root, "note.txt")
    fs.writeFileSync(note, "first")
    fs.writeFileSync(path.join(root, ".env"), "private contents")
    fs.utimesSync(note, 50, 50)
    const sent = []
    const bridge = {
      cwd: root, roomId: "session", authed: true, ws: {}, platform: process.platform,
      roomKeyCache: new Map(), contentReady: () => false, send: frame => sent.push(frame),
    }
    const prefetch = async content => {
      ext.bridgePrefetchMessageFiles(bridge, { role: "assistant", content })
      await new Promise(resolve => setTimeout(resolve, 90))
    }
    const stale = prefetch("\x60note.txt\x60")
    bridge.ws = {}
    await stale
    assert.equal(sent.length, 0)
    await prefetch("\x60.env\x60 and \x60note.txt\x60")
    assert.deepEqual(sent.map(frame => frame.file?.data), ["first"])
    fs.writeFileSync(note, "other")
    fs.utimesSync(note, 50, 50)
    await prefetch("\x60note.txt\x60")
    assert.deepEqual(sent.map(frame => frame.file?.data), ["first", "other"])
    ext.bridgeInvalidateFileCacheForTool(bridge, { toolName: "write", args: { path: ".env" } })
    assert.deepEqual(sent.at(-1).paths, [])
    bridge.relayAuth = "key"
    await prefetch("\x60note.txt\x60")
    assert.equal(sent.length, 3, "a missing ACK must not enable plaintext prefetch")
  })

  test("deploy/lib/read-file.cjs and attach.cjs onGetFile: allowlisted cwd, archived sessionId dir, and strict rejection", async (t) => {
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

    // 1. Allowed project dir + suffix lookup
    await ctl.onGetFile({ id: "r1", type: "command", command: "get_file", args: { path: "app.ts", cwd: projectDir } })
    assert.equal(replies.at(-1).ok, true)
    assert.equal(replies.at(-1).data.resolvedPath, "src/app.ts")
    assert.equal(replies.at(-1).data.data, "console.log(1)\n")

    // 2. Archived sessionId check (outside projects but matches real session header -> allowed)
    await ctl.onGetFile({ id: "r2", type: "command", command: "get_file", args: { path: "AGENTS.md", cwd: archivedDir, sessionId: "sess-archived" } })
    assert.equal(replies.at(-1).ok, true)
    assert.equal(replies.at(-1).data.data, "# Agent Rules\n")

    // 3. Forged cwd mismatched with sessionId -> cwd_not_allowed
    await ctl.onGetFile({ id: "r3", type: "command", command: "get_file", args: { path: "secret.txt", cwd: forbiddenDir, sessionId: "sess-archived" } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")

    // 4. Unauthorized directory read -> cwd_not_allowed
    await ctl.onGetFile({ id: "r4", type: "command", command: "get_file", args: { path: "secret.txt", cwd: forbiddenDir } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")

    // 5. Path traversal -> cwd_not_allowed
    await ctl.onGetFile({ id: "r5", type: "command", command: "get_file", args: { path: "../secret.txt", cwd: projectDir } })
    assert.equal(replies.at(-1).ok, false)
    assert.equal(replies.at(-1).code, "cwd_not_allowed")
  })
})

describe("relay/viewer.js: cwd/sessionId-aware get_file routing", () => {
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

  test("late room and device reads cannot replace another room's newer file after an edit", async (t) => {
    const dataDir = tmpDir("pi-relay-cache-order-")
    const deviceId = "dev-file-order", cwd = "/work/demo"
    const relay = await startRelay({
      localPort: 0, viewerPort: 0, localHost: "127.0.0.1", viewerHost: "127.0.0.1",
      localToken: "test-local-file-order", viewerToken: "test-viewer-file-order", dataDir, quiet: true,
    })
    t.after(async () => {
      await relay.close()
      fs.rmSync(dataDir, { recursive: true, force: true })
    })
    async function connect(role) {
      const client = wsClient(role === "local" ? relay.localPort : relay.viewerPort)
      await client.opened
      client.send({ type: "auth", proto: 5, role, token: role === "local" ? relay.cfg.localToken : relay.cfg.viewerToken })
      assert.equal((await client.wait((f) => f.type === "auth_result")).ok, true)
      return client
    }
    async function join(id) {
      const host = await connect("local")
      host.send({ type: "room_register", room: { id, cwd, deviceId, platform: "linux" } })
      await host.wait((f) => f.type === "room_registered")
      return host
    }
    const attach = await connect("local")
    attach.send({ type: "device_register", device: { sessionAccess: "all", requiresSealedContent: false, id: deviceId, name: "host", platform: "linux", projects: [cwd] } })
    await attach.wait((f) => f.type === "room_list")
    const a = await join("room-a")
    const viewer = await connect("viewer")
    const read = (id, target, path) => viewer.send({
      type: "command", command: "get_file", id, dedupeKey: id,
      ...target, args: { path, ...(target.deviceId ? { cwd } : {}) },
    })
    const ack = (id) => viewer.wait((f) => f.type === "ack" && f.id === id)
    const file = (data) => ({ encoding: "utf8", data, resolvedPath: "src/app.ts" })
    read("read-device", { deviceId }, "app.ts")
    const deviceRead = await a.wait((f) => f.type === "command" && f.command === "get_file")
    read("read-room", { room: "room-a" }, "src/app.ts")
    const roomRead = await a.wait((f) => f.type === "command" && f.command === "get_file")
    const b = await join("room-b")
    async function syncB() {
      b.send({ type: "sync", room: "room-b" })
      await b.wait((f) => f.type === "room_registered")
    }
    b.send({ type: "file_cache_invalidate", room: "room-b", paths: [cwd + "/src/app.ts"] })
    await syncB()
    a.send({ type: "command_result", id: deviceRead.id, ok: true, data: file("old") })
    assert.equal((await ack("read-device")).data.data, "old", "the original caller still gets its response")
    assert.equal(relay.fileCache.stats().count, 0, "invalidation before the first cache fill must be honored")
    b.send({ type: "file_cache_put", room: "room-b", path: "app.ts", file: file("new") })
    await syncB()
    a.send({ type: "command_result", id: roomRead.id, ok: true, data: file("old") })
    assert.equal((await ack("read-room")).data.data, "old")
    read("check-room", { room: "room-a" }, "app.ts")
    read("check-device", { deviceId }, "./src/app.ts")
    assert.equal((await ack("check-room")).data.data, "new")
    assert.equal((await ack("check-device")).data.data, "new")

    const refresh = (id, room) => viewer.send({
      type: "command", command: "get_file", id, room, args: { path: "src/app.ts", forceRefresh: true },
    })
    refresh("force-a", "room-a")
    const forceA = await a.wait((f) => f.type === "command" && f.command === "get_file")
    refresh("force-b", "room-b")
    const forceB = await b.wait((f) => f.type === "command" && f.command === "get_file")
    b.send({ type: "command_result", id: forceB.id, ok: true, data: file("latest") })
    await ack("force-b")
    a.send({ type: "command_result", id: forceA.id, ok: true, data: file("earlier") })
    await ack("force-a")
    read("after-refresh", { deviceId }, "src/app.ts")
    assert.equal((await ack("after-refresh")).data.data, "latest")
  })

  test("when room A is active, get_file for project B routes directly to attach instead of room A", async (t) => {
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

    attachConn.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOK })
    await attachConn.wait((f) => f.type === "auth_result")
    attachConn.send({
      type: "device_register",
      device: { sessionAccess: "all", requiresSealedContent: false, id: DEV, name: "Workstation", platform: "darwin", projects: ["/work/a", "/work/b"], windowExpiresAt: Date.now() + 3600_000 },
    })
    await attachConn.wait((f) => f.type === "room_list")

    roomConn.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOK })
    await roomConn.wait((f) => f.type === "auth_result")
    roomConn.send({
      type: "room_register",
      room: { id: "room-a", label: "Room A", cwd: "/work/a", deviceId: DEV, epoch: 1, instance: "inst-a" },
    })
    await roomConn.wait((f) => f.type === "room_registered")

    viewerConn.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOK })
    await viewerConn.wait((f) => f.type === "auth_result")

    const row = { id: "sess-b", cwd: "/work/b", path: "/home/u/.pi/sessions/sess-b.jsonl",
      name: "Archived", updatedAt: Date.now(), fileRevision: "confirmed" }
    assert.equal(relay.index.applyManifest("admin", DEV, { full: true, sessions: [row], updatedAt: row.updatedAt }).ok, true)
    // 1. Request file in /work/b (no online room) -> routes to attachConn, never room-a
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

    // 2. Request file in /work/a (matching online room-a) -> prefers roomConn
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

describe("UI wiring contracts: PiProse / PiFilePane / PaneContainer / TranscriptContainer / useRelay", () => {
  test("PiProse supports local Markdown file links, line ranges, and bare path chips without touching thinking blocks", () => {
    const prose = readSource("ui/src/components/pi/conversation/PiProse.tsx")
    assert.match(prose, /parseFileLinkTarget/)
    assert.match(prose, /splitBareFileRefs/)
    assert.match(prose, /InsideFileLinkContext/)
    assert.match(prose, /<MdLink href=\{href\} allowFile>/)
    const thinking = prose.slice(prose.indexOf("const THINKING_COMPONENTS"), prose.indexOf("const REMARK_PLUGINS"))
    assert.doesNotMatch(thinking, /allowFile|linkifyBareFileChildren|PiFileChip/)
  })

  test("PiFilePane / PaneContainer / TranscriptContainer / useRelay wiring is complete", () => {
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
    assert.match(transcript, /fileRefChoices\(path, pinned\.current \?\? itemsRef\.current, origin\)/)

    const relay = readSource("ui/src/relay/useRelayFilePreview.ts")
    assert.match(relay, /runDeviceCommand\(deviceId, "get_file", args\)/)
  })
})

describe("relay 5-minute ephemeral file cache and auto-prefetch (relay/fileCache.js + extension/src/file-prefetch.ts)", () => {
  test("a delayed missing response cannot erase newer content, prefetches or a moved alias", () => {
    const cache = new EphemeralFileCache({ sweepIntervalMs: 0 })
    const scope = { deviceId: "desk", cwd: "/work" }
    const name = "state.md"
    const file = (data, resolvedPath) => ({ encoding: "utf8", data, resolvedPath })
    const first = cache.beginRead(scope, name)
    assert.ok(cache.beginRead(scope, name)(file("new")))
    assert.equal(first(null), false)
    assert.equal(cache.get(scope, name).data, "new")
    const removed = cache.beginRead(scope, name)
    assert.ok(cache.put(scope, { path: name, file: file("moved", "reports/state.md") }))
    assert.equal(removed(null), false)
    assert.equal(cache.get(scope, name).data, "moved")
    const stale = cache.beginRead(scope, name)
    assert.ok(cache.beginRead(scope, "reports/state.md")(null))
    assert.equal(stale(file("old", "reports/state.md")), false)
    assert.equal(cache.get(scope, name), null)
    cache.dispose()
  })

  test("fresh inserts avoid repeated expiry scans without relying on an increasing clock", () => {
    let now = 10000
    const cache = new EphemeralFileCache({ now: () => now, ttlMs: 100, maxItems: 512, sweepIntervalMs: 0 })
    const scope = { deviceId: "desk", cwd: "/work" }
    const add = name => cache.put(scope, { path: name, file: { encoding: "utf8", data: "file" } })
    let visits = 0
    const entries = cache.entries.values.bind(cache.entries)
    cache.entries.values = function* () {
      for (const entry of entries()) {
        visits++
        yield entry
      }
    }
    for (let i = 0; i < 250; i++) assert.ok(add("report-" + i + ".csv"))
    assert.equal(visits, 0)
    now -= 30
    assert.ok(add("late.csv"))
    now += 100
    assert.equal(cache.sweep(), 1)
    assert.equal(cache.get(scope, "late.csv"), null)
    assert.equal(cache.get(scope, "report-0.csv").data, "file")
    now += 30
    assert.equal(cache.sweep(), 250)
    assert.equal(cache.stats().totalBytes, 0)
    cache.dispose()
  })

  test("a short citation never reveals an older root copy after a move or a newer folder match", () => {
    const cache = new EphemeralFileCache({ sweepIntervalMs: 0 })
    const scope = { deviceId: "desk", cwd: "/work" }
    const fresh = (path, data, resolvedPath) => cache.put(scope, { path, file: { encoding: "utf8", data, resolvedPath } })
    assert.ok(fresh("report.md", "root"))
    const late = cache.beginRead(scope, "report.md")
    assert.ok(fresh("report.md", "moved", "notes/report.md"))
    assert.equal(cache.stats().count, 1)
    assert.equal(cache.stats().totalBytes, 5)
    assert.equal(cache.get(scope, "report.md").resolvedPath, "notes/report.md")
    assert.equal(cache.invalidate(scope, ["notes/report.md"]), 1)
    assert.equal(cache.get(scope, "report.md"), null)
    assert.equal(late({ encoding: "utf8", data: "stale" }), false)
    assert.ok(fresh("report.md", "first", "a/report.md"))
    assert.ok(fresh("report.md", "second", "b/report.md"))
    assert.equal(cache.get(scope, "a/report.md").data, "first")
    assert.equal(cache.invalidate(scope, ["a/report.md"]), 1)
    assert.equal(cache.get(scope, "report.md").data, "second")
    assert.equal(cache.invalidate(scope, ["b/report.md"]), 1)
    assert.equal(cache.get(scope, "report.md"), null)
    assert.equal(cache.stats().totalBytes, 0)
    cache.dispose()
  })

  test("a fresh response larger than the memory budget retires the prior preview and blocks delayed reads", () => {
    const cache = new EphemeralFileCache({ maxBytes: 16, sweepIntervalMs: 0 })
    const scope = { deviceId: "desk", cwd: "/work" }
    const file = data => ({ encoding: "utf8", data, resolvedPath: "docs/readme.md" })
    cache.put(scope, { path: "other.txt", file: { encoding: "utf8", data: "leave" } })
    cache.put(scope, { path: "readme.md", file: file("old") })
    const early = cache.beginRead(scope, "docs/readme.md")
    const late = cache.beginRead(scope, "readme.md")
    const current = cache.beginRead(scope, "docs/readme.md")
    assert.equal(current(file("📝".repeat(6))), false)
    assert.equal(cache.get(scope, "readme.md"), null)
    assert.equal(cache.get(scope, "docs/readme.md"), null)
    assert.equal(cache.get(scope, "other.txt").data, "leave")
    assert.equal(early(file("older")), false)
    assert.equal(late(file("stale")), false)
    const slow = cache.beginRead(scope, "readme.md")
    assert.ok(cache.beginRead(scope, "readme.md")(file("new")))
    assert.equal(slow(file("📝".repeat(6))), false)
    assert.equal(cache.get(scope, "docs/readme.md").data, "new")
    cache.dispose()
  })

  test("cached binary previews report decoded size and charge the encoded payload to memory", () => {
    const cache = new EphemeralFileCache({ sweepIntervalMs: 0 })
    const scope = { roomId: "sample" }
    for (const [data, size] of [["QQ==", 1], ["AAE=", 2], ["A A E\n", 2], ["AAEC", 3], ["", 0]]) {
      assert.ok(cache.put(scope, { path: "sample.png", file: { encoding: "base64", data } }))
      assert.equal(cache.get(scope, "sample.png").size, size)
      assert.equal(cache.stats().totalBytes, data.length)
    }
    cache.dispose()
  })

  test("cache backfill respects refresh order, prefetch, alias invalidation and independent paths", () => {
    const cache = new EphemeralFileCache({ sweepIntervalMs: 0, maxItems: 4 })
    const scope = { deviceId: "dev", cwd: "C:/work", platform: "win32" }
    const file = (data) => ({ encoding: "utf8", data, resolvedPath: "src/app.ts" })
    const first = cache.beginRead(scope, "app.ts")
    const second = cache.beginRead(scope, "src/app.ts")
    assert.equal(second(file("second")), true)
    assert.equal(first(file("first")), false)
    assert.equal(cache.get(scope, "src/app.ts").data, "second")
    const early = cache.beginRead(scope, "src/app.ts")
    const late = cache.beginRead(scope, "app.ts")
    assert.equal(early(file("early")), true)
    assert.equal(late(file("late")), true)
    assert.equal(cache.get(scope, "src/app.ts").data, "late")
    const beforePrefetch = cache.beginRead(scope, "src/app.ts")
    cache.put(scope, { path: "app.ts", file: file("prefetched") })
    assert.equal(beforePrefetch(file("stale")), false)
    const beforeEdit = cache.beginRead(scope, "src/app.ts")
    cache.invalidate(scope, ["./APP.ts"])
    assert.equal(beforeEdit(file("stale")), false, "invalidating an alias also protects the canonical path")
    const other = cache.beginRead(scope, "other.md")
    cache.invalidate(scope, ["C:/work/SRC/APP.ts"])
    cache.invalidate({ ...scope, deviceId: "other" }, [])
    assert.equal(other({ encoding: "utf8", data: "ok" }), true)
    const beforeClear = cache.beginRead(scope, "app.ts")
    cache.invalidate(scope, [])
    assert.equal(beforeClear(file("stale")), false)
    cache.dispose()
  })

  test("pruning old invalidations never revives a delayed read or grows metadata without bound", () => {
    let clock = 1000
    const cache = new EphemeralFileCache({ maxItems: 2, ttlMs: 50, now: () => clock, sweepIntervalMs: 0 })
    const scope = { roomId: "r" }
    const read = cache.beginRead(scope, "0.md")
    for (let i = 0; i < 100; i++) cache.invalidate(scope, [i + ".md"])
    assert.ok(cache._changes.size <= 8)
    assert.equal(read({ encoding: "utf8", data: "stale" }), false)
    const fresh = cache.beginRead(scope, "0.md")
    assert.equal(fresh({ encoding: "utf8", data: "fresh" }), true)
    clock += 51
    cache.sweep()
    assert.equal(cache._changes.size, 0)
    assert.equal(read({ encoding: "utf8", data: "stale" }), false)
    assert.equal(cache.stats().count, 0)
    cache.dispose()
  })

  test("EphemeralFileCache: fixed 5-minute TTL, alias/abs hits, scope isolation, traversal block, and invalidation", () => {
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

    // Within 4m59s: short name, relative path, and absolute path all hit
    clock += 4 * 60 * 1000 + 59 * 1000
    const byShort = cache.get(scopeA, "read-file.cjs")
    assert.equal(byShort.data, "module.exports")
    assert.equal(byShort.resolvedPath, "deploy/lib/read-file.cjs")
    const byFull = cache.get(scopeA, "deploy/lib/read-file.cjs")
    assert.equal(byFull.data, "module.exports")
    assert.equal("resolvedPath" in byFull, false)
    const byAbs = cache.get(scopeA, "D:/pi-myself/deploy/lib/read-file.cjs")
    assert.equal(byAbs.data, "module.exports")

    // Scope isolation & traversal paths never hit cache
    assert.equal(cache.get(scopeB, "read-file.cjs"), null)
    assert.equal(cache.get(scopeA, "../pi-myself/deploy/lib/read-file.cjs"), null)

    // After 5m (reads do not renew TTL): expires and frees memory immediately
    clock += 1000
    assert.equal(cache.get(scopeA, "read-file.cjs"), null)
    assert.equal(cache.stats().count, 0)
    assert.equal(cache.stats().totalBytes, 0)

    // Write invalidation clears immediately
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

  test("relay e2e: cache hits, refresh failures, host edits and reopening a removed file", async (t) => {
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
      fileCacheTtlMs: DEFAULT_FILE_CACHE_TTL_MS,
      quiet: true,
      exitOnListenError: false,
    })
    t.after(() => relay.close())
    let now = 1000
    t.mock.method(relay.fileCache, "now", () => now)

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
        async flush() {
          // A pong follows the earlier data frames on this connection.
          // Cache writes are synchronous and have no application receipt.
          const reply = once(ws, "pong", { signal: AbortSignal.timeout(4000) })
          ws.ping()
          await reply
        },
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

    localConn.send({ type: "auth", proto: 5, role: "local", token: LOCAL_TOK })
    await localConn.wait((f) => f.type === "auth_result")
    localConn.send({
      type: "room_register",
      room: { id: "room-cache", label: "CacheRoom", cwd: "/work/demo", deviceId: "dev-cache", epoch: 1, instance: "inst-c" },
    })
    await localConn.wait((f) => f.type === "room_registered")

    viewerConn.send({ type: "auth", proto: 5, role: "viewer", token: VIEWER_TOK })
    await viewerConn.wait((f) => f.type === "auth_result")

    // 1. Auto-prefetch file referenced by model (file_cache_put)
    localConn.send({
      type: "file_cache_put",
      room: "room-cache",
      cwd: "/work/demo",
      path: "AGENTS.md",
      file: { name: "AGENTS.md", mimeType: "text/markdown", size: 8, encoding: "utf8", data: "# cached", truncated: false },
    })
    await localConn.flush()

    assert.equal(relay.fileCache.stats().count, 1)
    now += DEFAULT_FILE_CACHE_TTL_MS - 1
    // The last millisecond is still served without querying the host.
    viewerConn.send({ type: "command", id: "c-hit-1", room: "room-cache", command: "get_file", args: { path: "AGENTS.md" } })
    const ackHit = await viewerConn.wait((f) => f.type === "ack" && f.id === "c-hit-1")
    assert.equal(ackHit.ok, true)
    assert.equal(ackHit.data.data, "# cached")
    assert.equal(localConn.popMatching((f) => f.type === "command" && f.command === "get_file"), null, "cache hit must not forward get_file to host")

    // At expiry, refetch from the host and refill the cache.
    now++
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

    // 4. Subsequent click hits refreshed entry; forceRefresh: true bypasses cache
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

    // A refresh that confirms removal has to retire the last good copy.
    // A transient failure alone makes no such statement about the file.
    const refresh = async (id, code) => {
      viewerConn.send({ type: "command", id, room: "room-cache", command: "get_file", args: { path: "AGENTS.md", forceRefresh: true } })
      const request = await localConn.wait(f => f.type === "command" && f.command === "get_file")
      localConn.send({ type: "command_result", room: "room-cache", id: request.id, ok: false, code })
      const failure = await viewerConn.wait(f => f.type === "ack" && f.id === id)
      assert.equal(failure.ok, false)
      assert.equal(failure.code, code)
    }
    await refresh("temporary", "internal")
    assert.equal(relay.fileCache.stats().count, 1)
    await refresh("gone", "not_found")
    assert.equal(relay.fileCache.stats().count, 0)
    viewerConn.send({ type: "command", id: "reopened", room: "room-cache", command: "get_file", args: { path: "AGENTS.md" } })
    const reopened = await localConn.wait(f => f.type === "command" && f.command === "get_file")
    localConn.send({ type: "command_result", room: "room-cache", id: reopened.id, ok: true,
      data: { name: "AGENTS.md", encoding: "utf8", data: "new file" } })
    const newFile = await viewerConn.wait(f => f.type === "ack" && f.id === "reopened")
    assert.equal(newFile.data.data, "new file")
    assert.equal(relay.fileCache.stats().count, 1)

    for (const code of ["unsupported", "payload_too_large"]) {
      await refresh("changed-" + code, code)
      assert.equal(relay.fileCache.stats().count, 0)
      localConn.send({ type: "file_cache_put", room: "room-cache", path: "AGENTS.md",
        file: { name: "AGENTS.md", encoding: "utf8", data: "updated" } })
      await localConn.flush()
      assert.equal(relay.fileCache.stats().count, 1)
    }

    // 5. file_cache_invalidate immediately clears cache
    localConn.send({ type: "file_cache_invalidate", room: "room-cache", cwd: "/work/demo", paths: ["AGENTS.md"] })
    await localConn.flush()
    assert.equal(relay.fileCache.stats().count, 0)
  })

  test("extension file-prefetch: extracts and uploads referenced files, skips oversized/encrypted/escaping files, invalidates on write/edit", async (t) => {
    const dir = tmpDir("pi-prefetch-")
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    fs.mkdirSync(path.join(dir, "src"), { recursive: true })
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "# rules\n", "utf8")
    fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const a = 1\n", "utf8")
    fs.writeFileSync(path.join(dir, "huge.txt"), "x".repeat(600 * 1024), "utf8")

    const extracted = ext.extractFileRefsFromText(
      "Updated [AGENTS.md](./AGENTS.md#L1-L3), `app.ts:1`, and src/app.ts, skipping https://example.com/a.ts.\n```ts\nconst x = 'ignored/in/fence.ts'\n```",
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
        { type: "thinking", text: "huge.txt mentioned in thinking must not trigger upload" },
        { type: "text", text: "See `AGENTS.md`, `app.ts`, `huge.txt`, and `../outside.txt`." },
      ],
    })
    await new Promise((r) => setTimeout(r, 150))

    const puts = sent.filter((f) => f.type === "file_cache_put")
    assert.equal(puts.length, 2, "uploads only the two files inside cwd and <=512KB (skips huge.txt and ../outside.txt)")
    assert.equal(puts[0].path, "AGENTS.md")
    assert.equal(puts[0].file.data, "# rules\n")
    assert.equal(puts[1].path, "app.ts")
    assert.equal(puts[1].resolvedPath, "src/app.ts")

    // Re-referencing same unchanged file shortly after deduplicates without re-uploading
    ext.bridgePrefetchMessageFiles(bridge, { role: "assistant", content: [{ type: "text", text: "Again `AGENTS.md`" }] })
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(sent.filter((f) => f.type === "file_cache_put").length, 2)

    // After write/edit tool finishes: emits file_cache_invalidate and clears dedup entry
    ext.bridgeInvalidateFileCacheForTool(bridge, { toolName: "edit", args: { path: "AGENTS.md" }, isError: false })
    const inv = sent.filter((f) => f.type === "file_cache_invalidate")
    assert.equal(inv.length, 1)
    assert.deepEqual(inv[0].paths, ["AGENTS.md"])

    // Encrypted rooms never prefetch plaintext
    const encSent = []
    ext.bridgePrefetchMessageFiles(
      { ...bridge, contentReady: () => true, send: (f) => encSent.push(f) },
      { role: "assistant", content: [{ type: "text", text: "See `AGENTS.md`" }] },
    )
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(encSent.length, 0)
  })
})

