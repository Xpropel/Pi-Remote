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
const roundTrips = [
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
      shellInputChars: "shellInputChars", shellPacketCtMax: "shellPacketCtMax",
      page: "sessionPageMax", changes: "sessionChangesMax", search: "sessionMatchesMax",
      searchChars: "sessionSearchChars", usageDays: "usageDaysMax", models: "usageModelsMax",
    })) assert.equal(c.DATA_LIMITS[key], protocol.limits[limit])
  }
  for (const c of [browser, server, computer]) assert.deepEqual(c.SEALED_ROOM_COMMANDS, protocol.sealedRoomCommands)
  const names = [...protocol.commands.room.read, ...protocol.commands.room.write]
  assert.ok(protocol.sealedRoomCommands.every(command => names.includes(command)))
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
