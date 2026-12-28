import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import * as source from "../protocol/personal.mts"
import * as browser from "../ui/src/relay/data/contract.generated.ts"

const require = createRequire(import.meta.url)
const server = require("../relay/api/contract.mjs")
const protocol = require("../relay/protocol.json")
const computer = require("../deploy/lib/contract.generated.mjs")
const implementations = [source, browser, server, computer]
const deviceId = "pc"
const accessRevision = "3".repeat(32)
const revision = "0123456789abcdef"
const cursor = revision + ".100"
const roster = { rooms: [], devices: [], inbox: [], cleanupPending: false, rosterRev: 1 }
const info = { deviceId, revision, truncated: false, nextCursor: null }
const list = { ...info, total: 1 }
const row = {
  id: "session-1", fileRevision: null, name: "Hello", cwd: "/project", path: "/project/file.jsonl",
  firstMessage: null, parentSession: null, updatedAt: 100, messageCount: 5, sizeBytes: 700, active: false, online: false,
}
const catalog = { deviceId, revision: "a".repeat(32), total: 0, nextCursor: null, catalog: "installed" }
const scheduleScope = { deviceId, accessRevision, ifAccountId: "admin", roomId: row.id, clearedAt: 0 }
const scheduled = { id: "sch_abcdef0123456789", deviceId, accountId: "admin", roomId: row.id,
  state: "armed", createdAt: 500, stateAt: 500, firedCount: 0, expireAt: 100000, segment: "steer",
  kind: "once", at: 1100, nextAt: 1100, textPreview: "Ready", hasText: true }
const directoryExample = {
  accountId: "admin", revision: 1, selfId: "ctrl_0123456789ab",
  controllers: [{ id: "ctrl_0123456789ab", connectedAt: 100, platform: "linux", category: "web", appKind: "web",
    browser: "Firefox", label: "Linux", version: "" }],
  access: { publicUrl: "", lanUrls: [], viewerPort: 7002, serverName: "" },
}
const roundTrips = [
  ["pairings.lookup", { ifBoot: "current", ifAccountId: "admin", code: "AAAA4322" }, {
    boot: "current", accountId: "admin", pairRef: "6ea61882-6d80-4664-9079-52a72132e2af",
    name: "Desk", platform: "linux", checkDigits: "03", serverTime: 1, expiresAt: 2,
  }],
  ["viewers.list", { ifBoot: "current", ifAccountId: "admin" }, { boot: "current", accountId: "admin",
    revision: "d".repeat(32), total: 0, offset: 0, viewers: [], nextCursor: null }],
  ["controllers.watch", { ifAccountId: "admin" }, directoryExample],
  ["schedules.list", scheduleScope, { deviceId, accountId: "admin", accessRevision, roomId: row.id,
    clearedAt: 0, schedules: [scheduled] }],
  ["schedules.text", { ...scheduleScope, scheduleId: scheduled.id }, { deviceId, roomId: row.id,
    id: scheduled.id, text: "Ready" }],
  ["mcp.servers", { deviceId, accessRevision }, { deviceId, workspace: null, revision: catalog.revision,
    total: 0, invalidCount: 0, nextCursor: null, servers: [] }],
  ["models.providers", { deviceId }, { ...catalog, availableCount: 0, providers: [] }],
  ["models.list", { deviceId, availableOnly: true }, { ...catalog, models: [] }],
  ["models.discover", { deviceId, provider: "example", ifRevision: catalog.revision },
    { deviceId, revision: catalog.revision, provider: "example", endpoint: "https://example.invalid/v1",
      protocol: "openai-compatible", totalFound: 0, truncated: false, existingIds: [], models: [] }],
  ["sessions.export", { deviceId, accessRevision, sessionId: row.id, fileRevision: "abc", clearedAt: 0 },
    { deviceId, sessionId: row.id, fileRevision: "abc", format: "text", bytes: 0, chars: 0, text: "" }],
  ["sessions.get", { deviceId, accessRevision, sessionId: row.id }, { deviceId, revision, session: row }],
  ["sessions.searchContent", { deviceId, accessRevision, query: "term" }, { ...info, totalFiles: 10, scannedFiles: 10,
    partialFiles: 0, skippedFiles: 0, results: [] }],
  ["profile.read", { deviceId }, { deviceId, workspace: null, revision: "a".repeat(32),
    settings: { piRemote: { launcher: "hidden", idleTimeoutMinutes: 0 } }, projectOverride: null }],
  ["sessions.list", { deviceId, accessRevision, limit: 200 }, { ...list, kind: "page", sessions: [row] }],
  ["sessions.list", { deviceId, accessRevision, cursor }, { ...list, kind: "page", sessions: [{ ...row, firstMessage: { enc: 1, ct: "sealed" } }] }],
  ["sessions.list", { deviceId, accessRevision, ifRevision: revision }, { ...list, kind: "unchanged" }],
  ["sessions.list", { deviceId, accessRevision, ifRevision: revision, loaded: 2 }, { ...list, revision: "fedcba9876543210", kind: "changes",
    changes: { baseRevision: revision, baseCount: 2, removed: ["session-2"], upsert: [{ index: 0, session: row }] } }],
  ["sessions.search", { deviceId, accessRevision, cursor, query: "会话", limit: 40 }, { ...info, sessions: [row] }],
  ["sessions.check", { deviceId, accessRevision, ids: ["old", "back", "missing"] }, { deviceId, accessRevision, removed: ["old"], restored: [["back", 5]], pending: ["missing"] }],
  ["sessions.preview", { deviceId, accessRevision, sessionId: "session-1" }, { deviceId, sessionId: "session-1", state: "ready",
    session: { id: "session-1", messages: [{ id: "m1", role: "user", text: "Hello" }] } }],
  ["usage.get", { deviceId, accessRevision, force: true }, { deviceId, available: false, reason: "device_offline" }],
  ["roster.get", {}, roster],
]

test("v5 schema, relay and browser validators are generated from the checked API definition", () => {
  const schema = JSON.parse(readFileSync(new URL("../protocol/personal-v5.schema.json", import.meta.url)))
  assert.equal(protocol.minProto, 5)
  assert.equal(protocol.proto, 5)
  for (const c of implementations) {
    assert.equal(c.DATA_PROTOCOL, 5)
    assert.deepEqual(c.dataSchema(), schema)
    for (const [key, limit] of Object.entries({
      roomCommandBytes: "roomCommandBytes", roomCommandCtMax: "roomCommandCtMax", livePreviewCtMax: "livePreviewCtMax",
      messageDeliveryCtMax: "messageDeliveryCtMax", messageDeliveryBytes: "messageDeliveryBytes",
      inventoryRows: "inventoryRows", inventoryParts: "inventoryParts",
      shellInputChars: "shellInputChars", shellPacketCtMax: "shellPacketCtMax",
      page: "sessionPageMax", changes: "sessionChangesMax", search: "sessionMatchesMax",
      searchChars: "sessionSearchChars", usageDays: "usageDaysMax", models: "usageModelsMax",
    })) assert.equal(c.DATA_LIMITS[key], protocol.limits[limit])
  }
  for (const c of [browser, server, computer]) assert.deepEqual(c.SEALED_ROOM_COMMANDS, protocol.sealedRoomCommands)
  const names = [...protocol.commands.room.read, ...protocol.commands.room.write]
  assert.ok(protocol.sealedRoomCommands.every(command => names.includes(command)))
  for (const c of [browser, server, computer]) {
    assert.deepEqual(c.ADMIN_ROOM_COMMANDS, protocol.commands.room.admin)
    assert.deepEqual(c.ADMIN_DEVICE_COMMANDS, protocol.commands.device.admin)
    assert.ok(c.ADMIN_ROOM_COMMANDS.every(command => protocol.commands.room.write.includes(command)))
  }
  const check = spawnSync(process.execPath, ["protocol/build-data.cjs", "--check"], {
    cwd: new URL("..", import.meta.url), encoding: "utf8",
  })
  assert.equal(check.status, 0, check.stderr)
})

test("query operations round trip through independent browser and relay imports", () => {
  for (const c of implementations) {
    assert.deepEqual([...new Set(roundTrips.map(([op]) => op))].sort(), [...c.queryNames].sort())
    for (const [op, params, data] of roundTrips) {
      const ref = { id: "rq_01", op }
      const req = { ...ref, type: "query", params }
      const wire = JSON.parse(JSON.stringify({ ...ref, type: "result", ok: true, data }))
      assert.ok(c.isQueryFrame(req), op)
      assert.ok(c.isCancelFrame({ ...ref, type: "cancel" }))
      assert.ok(c.isResultFrame(wire), op)
      assert.ok(c.isResultFrame({ ...ref, type: "result", ok: false,
        error: { code: "rate_limited", message: "Busy", retryable: true, retryAfterMs: 50 } }))
      for (const invalid of [{ extra: 1 }, { type: "ack" }, { id: null }, { id: "a".repeat(65) }, { op: "constructor" },
        { op: "__proto__" }, { op: "toString" }, { op: 1 }]) {
        assert.equal(c.isQueryFrame({ ...req, ...invalid }), false)
        assert.equal(c.isResultFrame({ ...wire, ...invalid }), false)
      }
      assert.equal(c.isResultFrame({ ...wire, error: { code: "busy" } }), false)
      assert.equal(c.isQueryFrame({ ...req, params: { ...params, accountId: "wrong" } }), false)
    }
  }
})

test("schedule writes require a complete target, a stable key and one timing mode", () => {
  for (const c of implementations) {
    const create = { ...scheduleScope, text: "Ready", segment: "steer", kind: "once", at: 1100 }
    for (const [op, params] of [
      ["schedules.create", create], ["schedules.cancel", { ...scheduleScope, scheduleId: scheduled.id }],
    ]) {
      const request = { type: "mutation", op, params, id: "submit", idempotencyKey: "original-attempt" }
      assert.ok(c.isMutationFrame(request))
      assert.ok(c.isMutationFrame({ ...request, params: { ...params, accessRevision: null } }))
      for (const key of [...Object.keys(scheduleScope), "idempotencyKey"]) {
        const partial = structuredClone(request)
        delete (key === "idempotencyKey" ? partial : partial.params)[key]
        assert.equal(c.isMutationFrame(partial), false)
      }
      for (const extra of [{ intervalMs: 60000 }, { creationKey: "another" }, { accountId: "other" }]) {
        assert.equal(c.isMutationFrame({ ...request, params: { ...params, ...extra } }), false)
      }
      const result = { type: "result", op, id: request.id, ok: true, data: scheduled }
      assert.ok(c.isMutationResult(result))
      assert.equal(c.isMutationResult({ ...result, data: { ...scheduled, text: "full text" } }), false)
    }
  }
})

test("closed payloads reject ambiguous cursors, unrecognized parameters and mixed results", () => {
  for (const [op, params] of [
    ["sessions.list", { deviceId, accessRevision, cursor, ifRevision: revision }],
    ["sessions.list", { deviceId, accessRevision, loaded: 50 }], ["sessions.list", { deviceId, accessRevision, limit: 201 }],
    ["sessions.search", { deviceId, accessRevision, query: " " }], ["sessions.search", { deviceId, accessRevision, query: "ok", limit: 41 }],
    ["sessions.check", { deviceId, accessRevision, ids: ["x", ".."] }], ["sessions.check", { deviceId, accessRevision, ids: Array(201).fill("id") }],
    ["sessions.preview", { deviceId, accessRevision, sessionId: "a/../x" }], ["usage.get", { deviceId, accessRevision, force: 1 }],
    ["roster.get", { deviceId }], ["sessions.list", JSON.parse('{"deviceId":"pc","__proto__":{}}')],
  ]) assert.equal(server.isQueryFrame({ type: "query", op, params, id: "t" }), false)
  const result = { id: "test", type: "result", op: "sessions.list", ok: true }
  for (const data of [
    { ...list, kind: "unchanged", sessions: [] }, { ...list, kind: "page" },
    { ...list, kind: "page", sessions: [{ ...row, deviceId: "alien" }] },
    { ...list, kind: "page", sessions: [{ ...row, messageCount: -1 }] },
    { ...list, kind: "page", sessions: [{ ...row, firstMessage: { enc: 1, ct: "", plaintext: "bad" } }] },
  ]) assert.equal(browser.isResultFrame({ ...result, data }), false)
  assert.ok(server.isRosterData(roster))
  assert.ok(server.isUpdateFrame({ type: "update", op: "roster", data: { ...roster, kind: "snapshot" } }))
  assert.ok(server.isUpdateFrame({ type: "update", op: "roster", data: { kind: "changes", baseRev: 1, rosterRev: 2 } }))
  assert.equal(server.isUpdateFrame({ type: "update", op: "roster", data: { kind: "changes", rosterRev: 2 } }), false)
})

test("the personal API guide shows valid frames for every participant", () => {
  const guide = readFileSync(new URL("../DOC/personal-data-api.md", import.meta.url), "utf8")
  const examples = Array.from(guide.matchAll(/\x60\x60\x60json\n([\s\S]*?)\n\x60\x60\x60/g),
    ([, json]) => JSON.parse(json))
  for (const c of implementations) {
    const codecs = { query: c.isQueryFrame, result: c.isResultFrame, mutation: c.isMutationFrame, cancel: c.isCancelFrame }
    for (const [type, validate] of Object.entries(codecs)) {
      assert.ok(examples.some(frame => frame.type === type), `the guide must include a ${type}`)
      assert.equal(typeof validate, "function")
    }
    for (const frame of examples) {
      assert.equal(codecs[frame.type]?.(frame), true, `invalid example for ${frame.type} ${frame.op}`)
      if (frame.type === "result" && !frame.ok) {
        const expected = protocol.errors[frame.error.code]
        assert.equal(frame.error.message, expected.message)
        assert.equal(frame.error.retryable, expected.retryable)
      }
    }
  }
})

test("preview reader, cancellation and reply frames have one closed shape on every endpoint", () => {
  const target = { deviceId: "pc", sessionId: "s", previewId: "r_1" }
  const selected = { ...target, fileRevision: "f-1" }
  const read = { type: "session_preview", ...selected, requireSealed: true }
  const cancel = { type: "session_preview_cancel", ...target }
  const archive = { type: "session_archive", deviceId: "pc", previewId: "r_1", fileRevision: "f-1",
    session: { id: "s", enc: 1, ct: "sealed", messages: [] } }
  const rejected = { type: "session_preview_result", ...selected, ok: false, code: "crypto_required" }
  for (const c of implementations) {
    for (const [codec, frame] of [[c.previewRead, read], [c.previewCancel, cancel],
      [c.previewReply, rejected], [c.previewReply, archive]]) {
      assert.equal(codec.is(frame), true)
      for (const key of Object.keys(frame)) {
        const copy = { ...frame }
        delete copy[key]
        assert.equal(codec.is(copy), false, key)
      }
      for (const extra of [{ path: "local" }, { accountId: "other" }, { previewId: "x x" }, { deviceId: "../other" }]) {
        assert.equal(codec.is({ ...frame, ...extra }), false)
      }
    }
    assert.equal(c.previewReply.is({ ...rejected, code: "internal_detail" }), false)
    assert.equal(c.previewReply.is({ ...archive, session: { ...archive.session, name: "public", text: "copy" } }), false)
  }
})

test("a live approval edit carries the exact reviewed policy revision and returns a bounded policy", () => {
  const current = { revision: "4".repeat(32), scope: "read-only", allowlist: ["status", "local notes"] }
  const { revision: expectedRevision, ...policy } = current
  const change = { expectedRevision, ...policy }
  for (const api of implementations) {
    assert.equal(api.approvalQuery.is({}), true)
    assert.equal(api.approvalQuery.is({ scope: "full" }), false)
    assert.equal(api.approvalPolicy.is(current), true)
    assert.equal(api.approvalUpdate.is(change), true)
    assert.equal(api.approvalReceipt.is({ ...current, ok: true }), true)
    assert.equal(api.approvalReceipt.is(current), false)
    assert.equal(api.approvalReceipt.is({ ...current, ok: true, detail: "unrelated" }), false)
    for (const wrong of [policy, current, { ...change, scope: "unknown" }, { ...change, extra: 1 },
      { ...change, expectedRevision: "zero" }, { ...change, expectedRevision: "A".repeat(32) },
      { ...change, allowlist: ["twice", "twice"] }, { ...change, allowlist: Array.from({ length: 65 }, (_, i) => "x" + i) },
      ...["x".repeat(161), "", " ", "leading ", " trailing", 2, null,
        ...["\0", "\t", "\n", "\r", "\u007f", "\u0085", "\u009f", "\u2028", "\u2029"].map(c => "a" + c + "b"),
      ].map(item => ({ ...change, allowlist: [item] }))]) {
      assert.equal(api.approvalUpdate.is(wrong), false)
    }
    for (const scope of ["read-only", "workspace", "full"]) {
      assert.equal(api.approvalUpdate.is({ ...change, scope, allowlist: [] }), true)
      assert.equal(api.approvalUpdate.is({ ...change, scope, allowlist: ["x".repeat(160)] }), true)
    }
  }
  for (const command of ["get_approval_policy", "set_approval_policy"]) {
    assert.ok(protocol.sealedRoomCommands.includes(command))
  }
})

test("all three search readers decode the offered session files once in the same order", () => {
  const files = Array.from({ length: 200 }, (_, i) => ({ id: "paper-" + i, fileRevision: "revision-" + i, clearedAt: i }))
  const frame = { type: "content_search", requestId: "request", deviceId, query: "hello", limit: 20, files }
  const { ContentSearch } = JSON.parse(readFileSync(new URL("../protocol/personal-v5.schema.json", import.meta.url))).$defs
  assert.equal(ContentSearch.properties.files.maxItems, 200)
  for (const api of implementations) {
    const decoded = api.readContentSearch(frame)
    assert.ok(decoded)
    assert.equal(decoded.frame, frame)
    assert.deepEqual([...decoded.offered], files.map(file => file.id))
    assert.equal(api.readContentSearch({ ...frame, files: [] }).offered.size, 0)
    for (const patch of [
      { requestId: "" }, { type: "session_file" }, { files: [...files, { ...files[0], id: "last" }] },
      { files: [files[0], { ...files[0], fileRevision: "newer" }] },
      { files: [{ ...files[0], clearedAt: -1 }] }, { files: [{ ...files[0], path: "/other" }] },
    ]) assert.equal(api.readContentSearch({ ...frame, ...patch }), null)
  }
})

test("multiline search excludes NUL everywhere in the input, wire query and published schema", () => {
  const { ContentQuery, ContentInput } = JSON.parse(readFileSync(new URL("../protocol/personal-v5.schema.json", import.meta.url))).$defs
  const patterns = [ContentQuery, ContentInput].map(shape => new RegExp(shape.properties.query.anyOf[0].pattern, "u"))
  for (const separator of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    for (const [query, expected] of [
      ["π" + separator + "🧭", true],
      ["ab\0" + separator + "cd", false],
      ["ab" + separator + "\0cd", false],
      ["ab" + separator + "c\0d", false],
      ["ab" + separator + "cd\0", false],
    ]) {
      for (const client of implementations) {
        assert.equal(client.isContentInput({ deviceId, query, limit: 3 }), expected, JSON.stringify(query))
        assert.equal(client.isQueryFrame({ type: "query", id: "read", op: "sessions.searchContent",
          params: { deviceId, accessRevision, query } }), expected, JSON.stringify(query))
      }
      for (const pattern of patterns) assert.equal(pattern.test(query), expected)
    }
  }
})

test("label, absolute workspace and rename validators agree on controls while keeping distinct name policies", () => {
  const invalid = [...Array.from({ length: 32 }, (_, n) => String.fromCharCode(n)), "\x7f", "\u2028", "\u2029"]
  const patterns = source.dataSchema().$defs
  for (const client of implementations) {
    const accept = (op, params) => client.isQueryFrame({ type: "query", op, id: "request", params: { deviceId, ...params } })
    for (const [name, valid, reserved = false] of [
      ...invalid.map(c => ["a" + c + "b", false]),
      ["valid 🧭 名称", true], ["a\u0080b", true], ["a\u009fb", true], ["extra ", false],
      ...["__proto__", "prototype", "constructor"].map(text => [text, true, true]),
    ]) {
      assert.equal(accept("models.discover", { provider: name, ifRevision: catalog.revision }), valid && !reserved, name)
      assert.equal(accept("profile.read", { workspace: "/" + name }), valid, name)
      assert.equal(client.isSessionFileData("sessions.rename", { deviceId, sessionId: "a", fileRevision: "R", name }), valid, name)
      assert.equal(new RegExp(patterns.ProviderId.pattern, "u").test(name), valid && !reserved)
      assert.equal(new RegExp(patterns.Workspace.pattern, "u").test("/" + name), valid)
      assert.equal(new RegExp(patterns.Renamed.properties.name.pattern, "u").test(name), valid)
    }
    for (const workspace of ["/", "C:\\folder name\\file", "D:/folder", "\\\\server\\folder", "/根目录/🧭"]) {
      assert.ok(accept("profile.read", { workspace }), workspace)
    }
    for (const workspace of ["dir/file", "C:folder", "/home/ ", " /relative"]) {
      assert.equal(accept("profile.read", { workspace }), false, workspace)
    }
  }
})

const { respond, failure, dataBudget } = require("../relay/api/replies.js")

function wireReplies() {
  const messages = []
  const socket = { readyState: 1, bufferedAmount: 0, send: body => messages.push(JSON.parse(body)) }
  return { socket, messages }
}

test("the relay encodes each operation and accounts for the exact UTF-8 response envelope", () => {
  for (const [op, , sample] of roundTrips) {
    const { socket, messages } = wireReplies()
    const ref = { op, id: "test_01" }
    const data = op === "sessions.get" ? { ...sample, session: { ...row, name: "会话📄" } } : sample
    const expected = { type: "result", ...ref, ok: true, data }
    const bytes = Buffer.byteLength(JSON.stringify(expected))
    const config = { viewerMaxBufferBytes: bytes }
    assert.equal(dataBudget(ref, config), Buffer.byteLength(JSON.stringify(data)), op)
    assert.equal(respond(socket, ref, config, data), true, op)
    assert.deepEqual(messages, [expected], op)
  }
})

test("an invalid or unserializable result produces one correlated failure without suggesting a replay of a write", () => {
  const { socket, messages } = wireReplies()
  const write = { id: "apply", op: "inbox.dismiss" }
  const read = { id: "get", op: "roster.get" }
  const circular = {}
  circular.self = circular
  assert.equal(respond(socket, write, {}, { changed: true }), false)
  assert.equal(respond(socket, read, {}, { ...roster, devices: [{ id: "pc", online: true, extra: circular }] }), false)
  assert.equal(messages.length, 2)
  assert.ok(browser.isMutationResult(messages[0]))
  assert.deepEqual(messages[0], failure(write, "result_unknown"))
  assert.equal(messages[0].error.retryable, false)
  assert.ok(browser.isResultFrame(messages[1]))
  assert.deepEqual(messages[1], failure(read, "server_error"))
})

test("oversized replies distinguish saved changes, preview updates and normal reads", () => {
  const { socket, messages } = wireReplies()
  const write = { id: "apply", op: "inbox.read" }
  const read = { id: "get", op: "roster.get" }
  const preview = { id: "preview", op: "sessions.preview" }
  const config = { viewerMaxBufferBytes: 300 }
  const data = { accountId: "admin", roomId: "room", deviceId: "pc", key: "订".repeat(100),
    at: 1, receiptId: "a".repeat(32), changed: true }
  assert.equal(respond(socket, write, config, data), false)
  assert.equal(respond(socket, read, config, { ...roster, devices: [{ id: "pc", online: true, name: "订".repeat(100) }] }), false)
  const session = { id: "room", messages: [{ id: "m", role: "user", text: "订".repeat(100) }] }
  assert.equal(respond(socket, preview, config, { deviceId: "pc", sessionId: "room", state: "ready", session }, "update"), false)
  assert.deepEqual(messages, [failure(write, "already_applied"), failure(read, "payload_too_large"),
    { ...failure(preview, "payload_too_large"), type: "update" }])
  assert.equal(messages[0].error.retryable, false)
  assert.ok(browser.isUpdateFrame(messages[2]))
})

test("only known string error codes and bounded retry delays reach the viewer", () => {
  const ref = { id: "get", op: "roster.get" }
  assert.deepEqual(failure(ref, ["busy"]), failure(ref, "internal"))
  assert.deepEqual(failure(ref, "unknown_host_code"), failure(ref, "internal"))
  assert.equal(failure(ref, "busy", 0.3).error.retryAfterMs, 1)
  assert.equal(failure(ref, "busy", 80000).error.retryAfterMs, 60000)
  assert.equal(failure(ref, "busy", Infinity).error.retryAfterMs, undefined)
  assert.equal(failure(ref, "result_unknown", 100).error.retryAfterMs, undefined)
})

test("joined reads validate one shared body while preserving each ID, byte limit and operation", () => {
  const { socket, messages } = wireReplies()
  const op = "sessions.get"
  const data = { deviceId, revision, session: { ...row, name: '资料 "a" 📄' } }
  const batch = { op, value: data }
  const first = { op, id: "a" }
  const second = { op, id: "long-second" }
  const next = { ...data, session: { ...row, name: "Changed" } }
  const expected = ref => ({ ...ref, type: "result", ok: true, data })
  const bytes = Buffer.byteLength(JSON.stringify(expected(first)))
  assert.ok(respond(socket, first, { viewerMaxBufferBytes: bytes }, data, "result", batch))
  assert.ok(!respond(socket, second, { viewerMaxBufferBytes: bytes }, data, "result", batch))
  assert.ok(respond(socket, second, {}, data, "result", batch))
  assert.ok(respond(socket, second, {}, next, "result", batch))
  const different = { id: "a", op: "usage.get" }
  assert.ok(!respond(socket, different, {}, data, "result", batch))
  assert.deepEqual(messages, [expected(first), failure(second, "payload_too_large"), expected(second),
    { ...expected(second), data: next }, failure(different, "server_error")])
  for (const message of messages) assert.ok(browser.isResultFrame(message))
})
