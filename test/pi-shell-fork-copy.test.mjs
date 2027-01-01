import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { forkAtReply, readTreePage } from "../ui/src/relay/branchTree.ts"
import { createDraftActions } from "../ui/src/relay/drafts.ts"
import { PI_COPIED_MS, piCopyText } from "../ui/src/components/pi/conversation/clipboard.ts"

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

describe("reply fork helpers & UI wiring", () => {
  const items = [
    { kind: "user", key: "u1", text: "first question", images: [] },
    { kind: "assistant", key: "a1", blocks: [{ kind: "text", text: "first answer" }] },
    { kind: "user", key: "u2", text: "second question", images: [] },
    { kind: "assistant", key: "a2", blocks: [{ kind: "text", text: "second answer" }] },
    { kind: "user", key: "u3-queued", text: "queued msg", images: [], status: "awaiting" },
    { kind: "user", key: "u4-failed", text: "failed msg", images: [], failed: true },
  ]

  const sessionId = "weekly"
  const revision = "e7".repeat(16)
  const active = () => true
  const target = { view: "turn", sessionId, revision, entryId: "assistant-1", isLatest: false }
  for (const [key, latest] of [["a1", false], ["a2", true]]) {
    test("forking " + (latest ? "the latest" : "a previous") + " reply resolves the exact turn and ties the action to that version", async () => {
      const calls = []
      const run = async (name, args) => {
        calls.push({ name, args })
        return name === "get_tree" ? { ...target, isLatest: latest } : { sessionId: "new-session" }
      }
      assert.equal(await forkAtReply(run, sessionId, items, key, active), true)
      const { name, args } = calls[0]
      assert.equal(name, "get_tree")
      assert.equal(args.view, "turn")
      assert.equal(args.sessionId, sessionId)
      assert.equal(args.head[0].kind, "assistant")
      assert.equal(args.head[0].text, (latest ? "second answer" : "first answer") + "\u0001")
      assert.equal(args.head.length, latest ? 1 : 3)
      assert.equal(calls.length, 2)
      assert.deepEqual(calls[1], latest
        ? { name: "clone", args: { sessionId, ifRevision: revision } }
        : { name: "fork", args: { sessionId, ifRevision: revision, entryId: "assistant-1", position: "at" } })
    })
  }

  test("stale, live and incomplete targets cannot be cloned or replaced by a nearby entry", async () => {
    for (const item of [undefined, { live: true }, { truncated: true }, { standaloneTool: true }]) {
      const selected = item ? [{ ...items[1], ...item }] : []
      await assert.rejects(forkAtReply(async () => assert.fail("no command"), sessionId, selected, "a1", active), { code: "stale_cursor" })
    }
    for (const patch of [
      { view: "page" }, { revision: "truncated" }, { sessionId: "other" }, { isLatest: 1 }, { entryId: "" },
    ]) {
      const calls = []
      await assert.rejects(forkAtReply(async name => {
        calls.push(name)
        return { ...target, ...patch }
      }, sessionId, items, "a1", active), { code: "invalid_response" })
      assert.deepEqual(calls, ["get_tree"])
    }
  })

  test("leaving and reopening the same session before lookup completion cannot submit a branch action", async () => {
    const selection = createDraftActions()
    const owner = selection.capture()
    const calls = []
    const run = async name => {
      calls.push(name)
      selection.switched()
      selection.switched()
      return target
    }
    assert.equal(await forkAtReply(run, sessionId, items, "a1", owner.active), false)
    assert.deepEqual(calls, ["get_tree"])
  })

  test("a stale or uncertain branch result is never retried", async () => {
    for (const code of ["stale_cursor", "result_unknown"]) {
      const calls = []
      await assert.rejects(forkAtReply(async name => {
        calls.push(name)
        if (name === "get_tree") return target
        if (code === "stale_cursor") throw Object.assign(Error(), { code })
        return {}
      }, sessionId, items, "a1", active), { code })
      assert.deepEqual(calls, ["get_tree", "fork"])
    }
  })

  test("PiTurnParts & TranscriptContainer wire fork button and checkmark copy state", () => {
    const parts = code(read("ui/src/components/pi/conversation/PiTurnParts.tsx"))
    assert.match(parts, /data-cw-id="pi-reply-copy"/)
    assert.match(parts, /data-copied=\{copied \? "true" : undefined\}/)
    assert.match(parts, /text-\(--cw-green\)/)
    assert.match(parts, /data-cw-id="pi-reply-fork"/)
    assert.match(parts, /\(copied \|\| forking\) && "opacity-100"/)

    const container = code(read("ui/src/pi/containers/TranscriptContainer.tsx"))
    assert.match(container, /forkReply:\s*async\s*\(item\)/)
    assert.match(container, /forkAtReply\(runCommand, roomId, pinned\.current \?\? itemsRef\.current, item\.key, selection\.active\)/)
    assert.match(container, /forkingRef\.current/)
    assert.match(container, /sessionIntent\(relay, lazy, \{ entryId, position: "at" \}\)/)
    assert.match(container, /Wait for the current response to finish before branching/)

    const dialogs = code(read("ui/src/pi/containers/DialogsContainer.tsx"))
    assert.match(dialogs, /runCommand\("fork", \{ sessionId: originRoom, ifRevision: list\.page\.revision, entryId, position: "before" \}\)/)
    const fileDialog = code(read("ui/src/pi/containers/SessionActionDialog.tsx"))
    assert.match(fileDialog, /forkSessionFile\(ref, point\)/)
    assert.match(fileDialog, /selection\.active\(\)/)
    assert.match(fileDialog, /selectListedSession\(branch\)/)

    const transcript = code(read("ui/src/components/pi/conversation/PiTranscript.tsx"))
    assert.match(transcript, /\(!end\?\.error \|\| turnHasText\)/)
    assert.match(transcript, /\[&_\[data-cw-id=pi-reply-copy\]\]:hidden/)
  })
})

describe("HTTP clipboard copy fallback & feedback duration", () => {
  test("PI_COPIED_MS is 1500ms", () => {
    assert.equal(PI_COPIED_MS, 1500)
  })

  test("piCopyText rejects empty string immediately", async () => {
    assert.equal(await piCopyText(""), false)
  })

  test("piCopyText uses synchronous textarea execCommand fallback on insecure HTTP and restores focus", async () => {
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevNavigator = globalThis.navigator
    const prevHTMLElement = globalThis.HTMLElement

    class FakeEl {}
    let restored = 0
    const prevFocus = new FakeEl()
    prevFocus.focus = () => {
      restored += 1
    }

    let appended = null
    let removed = 0
    let focusedTa = 0
    let selected = 0
    let selectionRange = null
    let execCmd = null
    let asyncClipboardCalled = false

    const ta = {
      value: "",
      style: {},
      attributes: new Map(),
      setAttribute(k, v) {
        this.attributes.set(k, v)
      },
      focus() {
        focusedTa += 1
      },
      select() {
        selected += 1
      },
      setSelectionRange(a, b) {
        selectionRange = [a, b]
      },
      remove() {
        removed += 1
      },
    }

    Object.defineProperty(globalThis, "HTMLElement", { value: FakeEl, configurable: true })
    Object.defineProperty(globalThis, "window", { value: { isSecureContext: false }, configurable: true })
    Object.defineProperty(globalThis, "navigator", {
      value: {
        clipboard: {
          writeText: async () => {
            asyncClipboardCalled = true
          },
        },
      },
      configurable: true,
    })
    Object.defineProperty(globalThis, "document", {
      value: {
        activeElement: prevFocus,
        body: {
          appendChild(el) {
            appended = el
          },
        },
        createElement(tag) {
          assert.equal(tag, "textarea")
          return ta
        },
        execCommand(cmd) {
          execCmd = cmd
          return true
        },
      },
      configurable: true,
    })

    try {
      const ok = await piCopyText("Hello clipboard!")
      assert.equal(ok, true)
      assert.equal(asyncClipboardCalled, false)
      assert.equal(appended, ta)
      assert.equal(ta.value, "Hello clipboard!")
      assert.equal(ta.style.left, "-9999px")
      assert.equal(focusedTa, 1)
      assert.equal(selected, 1)
      assert.deepEqual(selectionRange, [0, "Hello clipboard!".length])
      assert.equal(execCmd, "copy")
      assert.equal(removed, 1)
      assert.equal(restored, 1)
    } finally {
      Object.defineProperty(globalThis, "HTMLElement", { value: prevHTMLElement, configurable: true })
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true })
      Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true })
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true })
    }
  })
})

describe("interactive PTY shell contracts across UI, relay, and extension", () => {
  test("PiShellPane drives xterm over shell_open, shell_input, shell_resize and subscribeShellEvents", () => {
    const pane = code(read("ui/src/components/pi/conversation/PiShellPane.tsx"))
    assert.match(pane, /data-cw-id="pi-shell-viewport"/)
    assert.match(pane, /data-cw-id="pi-shell-sigint"/)
    assert.match(pane, /data-cw-id="pi-shell-clear"/)
    assert.match(pane, /data-cw-id="pi-shell-copy"/)
    assert.match(pane, /data-cw-id="pi-shell-restart"/)
    assert.match(pane, /runCommand\("shell_open"/)
    assert.match(pane, /runCommand\("shell_input"/)
    assert.match(pane, /runCommand\("shell_resize"/)
    assert.match(pane, /subscribeShellEvents\(/)
  })

  test("PaneContainer and PiPaneTabs integrate shell view", () => {
    const container = code(read("ui/src/pi/containers/PaneContainer.tsx"))
    assert.match(container, /view === "shell"/)
    assert.match(container, /<PiShellPane\b/)
    assert.match(container, /showShell/)

    const tabs = code(read("ui/src/components/pi/conversation/PiPaneTabs.tsx"))
    assert.match(tabs, /id:\s*"shell"/)
    assert.match(tabs, /cwId:\s*"pi-pane-tab-shell"/)
    assert.match(tabs, /data-cw-id="pi-pane-rail-shell"/)
  })

  test("extension implements shell commands, encrypted-room guard, and token env stripping", () => {
    const ext = read("extension/pi-remote-sync.ts")
    for (const cmd of ["shell_open", "shell_input", "shell_resize", "shell_close"]) {
      assert.match(ext, new RegExp(`case "${cmd}"`))
    }
    assert.match(ext, /PI_REMOTE_DISABLE_SHELL/)
    assert.match(ext, /Encrypted rooms do not support plaintext interactive shell/)
    for (const tok of ["PI_REMOTE_TOKEN", "PI_REMOTE_DEVICE_TOKEN", "PI_REMOTE_VIEWER_TOKEN", "PI_REMOTE_ADMIN_TOKEN", "PI_REMOTE_LOCAL_TOKEN"]) {
      assert.match(ext, new RegExp(tok))
    }
    assert.match(ext, /e\.message\.role === "user"/)
  })
})

describe("paginated active session tree", () => {
  const sessionId = "active-1"
  const revision = "12".repeat(16)
  const base = { sessionId, mode: "user-only", query: "", activeOnly: true }
  const data = {
    view: "page", sessionId, revision, leafId: "m100", treeSize: 6000, offset: 40, total: 100,
    rows: Array.from({ length: 60 }, (_, i) => ({
      id: "m" + (41 + i), parentId: "m" + (40 + i), entryType: "message", role: "user",
      depth: 0, onPath: true, preview: "Repeated message", label: i % 2 ? "" : "Bookmark",
    })),
  }

  test("a narrow page starts near the active leaf and later requests pin its revision", async () => {
    const requests = []
    const run = async (command, params) => {
      requests.push({ command, params })
      return { ...data, offset: params.offset ?? data.offset }
    }
    const page = await readTreePage(run, base)
    assert.equal(page.total, 100)
    assert.equal(page.rows.length, 60)
    assert.equal(page.rows.at(-1).id, page.leafId)
    assert.equal(page.rows.at(-1).label, "", "an empty bookmark is still a bookmark")
    const position = { ifRevision: page.revision, offset: 0 }
    await readTreePage(run, { ...base, position })
    const params = { view: "page", sessionId, mode: "user-only", query: "", activeOnly: true, limit: 60 }
    assert.deepEqual(requests, [
      { command: "get_tree", params },
      { command: "get_tree", params: { ...params, ...position } },
    ])
  })

  test("the confirmation dialog only reads one row to capture the current branch", async () => {
    const page = await readTreePage(async (command, params) => {
      assert.equal(params.limit, 1)
      assert.equal(params.activeOnly, undefined)
      return { ...data, offset: 99, rows: [data.rows.at(-1)] }
    }, { sessionId, query: "", mode: "default", summary: true })
    assert.equal(page.revision, revision)
  })

  test("only the same session and page can satisfy a request", async () => {
    const position = { ifRevision: revision, offset: data.offset }
    for (const change of [
      { sessionId: "another" }, { offset: 39 }, { revision: "34".repeat(16) }, { revision: "bad" },
      { rows: data.rows.slice(1) }, { rows: [...data.rows, data.rows[0]] },
      { rows: [data.rows[1], ...data.rows.slice(1)] }, { total: 1 }, { total: 7000 }, { total: 99 },
    ]) {
      await assert.rejects(readTreePage(async () => ({ ...data, ...change }), { ...base, position }),
        err => ["invalid_response", "stale_cursor"].includes(err.code))
    }
  })

  test("the fork picker rejects hidden and unrelated entries before exposing any rows", async () => {
    for (const change of [
      { onPath: false }, { role: "assistant" }, { entryType: "usage" }, { id: "../file" },
      { preview: "a".repeat(121) }, { parentId: "m41" }, { depth: -1 },
    ]) {
      const rows = [{ ...data.rows[0], ...change }, ...data.rows.slice(1)]
      await assert.rejects(readTreePage(async () => ({ ...data, rows }), base), { code: "invalid_response" })
    }
  })

  test("query and position validation happens before issuing a second request", async () => {
    const run = () => assert.fail("no command")
    for (const change of [
      { query: "x".repeat(241) }, { sessionId: "" }, { mode: "default" }, { position: { offset: 0 } },
    ]) await assert.rejects(readTreePage(run, { ...base, ...change }), { code: "stale_cursor" })
  })
})
