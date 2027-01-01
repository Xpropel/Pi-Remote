import test from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { openDataRelay } from "./helpers/data-relay.mjs"
import {
  isModelsFrame, isModelsData, isMutationFrame, isMutationResult, isUpdateFrame,
} from "../protocol/personal.mts"

const deviceId = "desk"
const provider = "local-1"
const revision = "a".repeat(32)
const nextRevision = "b".repeat(32)
const cursor = "abcdefghijklmnop.1"
const base = { deviceId, revision, total: 1, nextCursor: null, catalog: "installed" }
const summary = {
  id: provider, name: "Private", inModelsJson: true, inAuthJson: false, configured: true, api: "openai-completions",
  modelCount: 1, availableCount: 1, keySource: "env", canDiscover: true, baseUrl: "https://example.invalid/v1",
}
const providers = { ...base, providers: [summary], availableCount: 1 }
const candidate = { id: "alpha", input: ["text", "image"], contextWindow: 1_000_000, maxTokens: 32_768, reasoning: true }
const row = { ...candidate, provider, available: true, editable: false, thinkingLevels: ["off", "high"] }
const target = { deviceId, provider, ifRevision: revision }
const saved = { deviceId, provider, revision: nextRevision, changed: true, restartRequired: true }
const edit = { ...target, change: { kind: "model.save", model: candidate } }
const catalog = { ...base, models: [row] }
const discovery = {
  deviceId, revision, provider, endpoint: summary.baseUrl, protocol: "openai-compatible",
  models: [candidate], totalFound: 1, existingIds: ["alpha"], truncated: false,
}
const success = (frame, data) => ({ type: "models_result", requestId: frame.requestId, deviceId, ok: true, data })
const isRequest = frame => frame.type === "models_request"
const probe = async peer => {
  const seen = once(peer.socket, "pong")
  peer.socket.ping()
  await seen
}

async function fixture(t, extra = {}) {
  const h = await openDataRelay(extra)
  t.after(h.close)
  async function register() {
    const pc = await h.connect([], "local")
    pc.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId, name: "Computer", platform: "linux" } })
    await probe(pc)
    return pc
  }
  const pc = await register()
  const a = await h.connect()
  const b = await h.connect()
  async function query(op, params, response) {
    const pending = a.request(op, params)
    const frame = await pc.next(isRequest)
    assert.ok(isModelsFrame(frame))
    assert.equal(frame.op, op)
    assert.deepEqual(frame, { type: "models_request", requestId: frame.requestId, op, ...params })
    pc.send(success(frame, response))
    return pending
  }
  return { ...h, pc, a, b, query, register }
}

test("model catalog queries route to one computer and validate revision, scope, ordering and bounded pages", async t => {
  const { query, relay } = await fixture(t)
  assert.equal(relay.rooms.map.size, 0)
  for (const [op, input, data] of [
    ["models.providers", { deviceId }, providers],
    ["models.providers", { deviceId }, { ...providers, total: 0, availableCount: 0, providers: [] }],
    ["models.list", { deviceId }, { ...catalog, total: 0, models: [] }],
    ["models.providers", { deviceId, limit: 1, query: "Priv" }, { ...providers, total: 2, nextCursor: cursor }],
    ["models.list", { deviceId, provider, cursor, availableOnly: true }, { ...catalog, total: 2 }],
    ["models.discover", target, discovery],
  ]) {
    const result = await query(op, input, data)
    assert.ok(result.ok, result.error?.code)
    assert.ok(isModelsData(op, result.data))
    assert.deepEqual(result.data, data)
  }
  for (const [op, input, data] of [
    ["models.providers", { deviceId, cursor }, { ...providers, providers: [] }],
    ["models.list", { deviceId, cursor }, { ...catalog, models: [] }],
    ["models.providers", { deviceId }, { ...providers, availableCount: 2 }],
    ["models.providers", { deviceId }, { ...providers, deviceId: "other" }],
    ["models.providers", { deviceId }, { ...providers, providers: [{ ...summary, availableCount: 2 }] }],
    ["models.list", { deviceId, provider }, { ...catalog, models: [{ ...row, provider: "other" }] }],
    ["models.list", { deviceId, availableOnly: true }, { ...catalog, models: [{ ...row, available: false }] }],
    ["models.list", { deviceId }, { ...catalog, total: 2, models: [row, row] }],
    ["models.list", { deviceId }, { ...catalog, total: 2, nextCursor: cursor.replace(".1", ".2") }],
    ["models.list", { deviceId }, { ...catalog, total: 2 }],
    ["models.discover", target, { ...discovery, revision: nextRevision }],
    ["models.discover", target, { ...discovery, existingIds: ["else"] }],
    ["models.discover", target, { ...discovery, totalFound: 2 }],
  ]) assert.equal((await query(op, input, data)).error.code, "invalid_response")
})

test("a server never echoes upstream bodies, credential metadata or secret URL fields", async t => {
  const { a, pc, query } = await fixture(t)
  const secret = randomUUID()
  for (const fields of [
    { keySuffix: secret }, { apiKey: secret }, { headers: { Authorization: secret } },
    { baseUrl: "https://example.invalid/?key=" + secret }, { baseUrl: "https://example.invalid/#" + secret },
    { baseUrl: "https://user:" + secret + "@example.invalid" }, { baseUrlHidden: true },
  ]) {
    const reply = await query("models.providers", { deviceId }, { ...providers, providers: [{ ...summary, ...fields }] })
    assert.equal(reply.error.code, "invalid_response")
    assert.ok(!JSON.stringify(reply).includes(secret))
  }
  const pending = a.request("models.discover", target)
  const request = await pc.next(isRequest)
  pc.send({ type: "models_result", requestId: request.requestId, deviceId, ok: false, code: "provider_denied", detail: secret })
  const rejected = await pending
  assert.equal(rejected.error.code, "invalid_response")
  assert.ok(!JSON.stringify(rejected).includes(secret))
  const denied = a.request("models.discover", target)
  const retry = await pc.next(isRequest)
  pc.send({ type: "models_result", requestId: retry.requestId, deviceId, ok: false, code: "provider_denied" })
  assert.equal((await denied).error.code, "provider_denied")
  assert.ok((await query("models.providers", { deviceId }, providers)).ok)
})

test("discovery cancellation and connection replacement cannot surface stale data or trigger remote retries", async t => {
  const { a, pc, register, connect } = await fixture(t)
  const other = await connect([], "local")
  a.send({ type: "query", id: "lookup", op: "models.discover", params: target })
  const request = await pc.next(isRequest)
  other.send(success(request, discovery))
  await probe(other)
  a.send({ type: "cancel", id: "lookup", op: "models.discover" })
  assert.deepEqual(await pc.next(x => x.type === "models_cancel"), {
    type: "models_cancel", deviceId, requestId: request.requestId,
  })
  pc.send(success(request, discovery))
  await probe(pc)
  await probe(a)
  assert.equal(a.messages.some(f => f.id === "lookup"), false)
  const read = a.request("models.list", { deviceId })
  await pc.next(isRequest)
  const previous = a.mutate("models.update", edit)
  await pc.next(isRequest)
  const next = await register()
  assert.equal((await read).error.code, "device_offline")
  assert.equal((await previous).error.code, "result_unknown")
  assert.equal(next.messages.some(isRequest), false)
})

test("model mutations have one durable intent, one validated reply and only a device invalidation", async t => {
  const adminToken = randomUUID()
  const { pc, a, b } = await fixture(t, { requireAdminForCommands: true, adminToken })
  const idempotencyKey = randomUUID()
  const mutate = (peer, params = edit) => peer.mutate("models.update", params, { adminToken, idempotencyKey })
  assert.equal((await a.mutate("models.update", edit)).error.code, "admin_required")
  const first = mutate(a), copy = mutate(b)
  const sent = await pc.next(isRequest)
  assert.deepEqual(sent, { type: "models_request", requestId: sent.requestId, op: "models.update", ...edit })
  pc.send(success(sent, saved))
  for (const result of [await first, await copy, await mutate(a)]) {
    assert.ok(isMutationResult(result))
    assert.deepEqual(result.data, saved)
  }
  assert.equal((await mutate(a, { ...target, change: { kind: "provider.remove" } })).error.code, "idempotency_conflict")
  for (const peer of [a, b]) {
    const update = await peer.next(f => f.type === "update" && f.op === "models")
    assert.ok(isUpdateFrame(update))
    assert.deepEqual(update.data, { deviceId, revision: nextRevision })
    assert.equal(peer.messages.filter(x => x.op === "models").length, 0)
  }
  assert.equal(pc.messages.some(isRequest), false)
})


test("the wire accepts only explicit credential changes, safe selectors and bounded imports", async t => {
  const { pc, a } = await fixture(t)
  const save = { kind: "provider.save", patch: { name: "Demo" }, credential: { action: "keep" } }
  const sealed = { action: "replace", binding: "f".repeat(32), key: { enc: 1, ct: "encrypted" } }
  const mutation = change => ({
    type: "mutation", id: "update", idempotencyKey: randomUUID(), op: "models.update", params: { ...target, change },
  })
  for (const change of [
    save, { ...save, patch: {}, credential: sealed }, { ...save, patch: {}, credential: { action: "clear" } },
    { kind: "provider.remove" }, { kind: "model.remove", modelId: "archived" },
    { kind: "model.save", model: { id: "next", name: null, contextWindow: 1_000_000, maxTokens: null }, originalId: "prev" },
    { kind: "models.import", models: [candidate, { id: "second" }] },
  ]) {
    assert.ok(isMutationFrame(mutation(change)))
    assert.ok(isModelsFrame({ type: "models_request", requestId: "host-1", op: "models.update", ...target, change }))
  }
  for (const change of [
    { ...save, patch: {} }, { ...save, patch: { apiKey: "anything" } }, { ...save, credential: { ...sealed, key: "plain" } },
    { ...save, credential: { ...sealed, binding: undefined } }, { ...save, credential: { action: "remove" } },
    { kind: "model.save", model: { id: "constructor" } }, { kind: "model.save", model: { id: "a\nb" } },
    { kind: "model.save", model: { id: "x", maxTokens: 0 } }, { kind: "models.import", models: [] },
    { kind: "models.import", models: Array(201).fill(candidate) }, { kind: "provider.remove", force: true },
  ]) {
    assert.equal(isMutationFrame(mutation(change)), false)
    assert.equal((await a.mutate("models.update", { ...target, change })).error.code, "bad_args")
  }
  for (const link of ["file:///etc/hosts", "https://user@example.invalid/api", "https://example.invalid?a=1"]) {
    const change = { ...save, patch: { baseUrl: link } }
    assert.equal((await a.mutate("models.update", { ...target, change })).error.code, "bad_args")
  }
  const unsealed = { ...target, change: { ...save, credential: sealed } }
  assert.equal((await a.mutate("models.update", unsealed)).error.code, "crypto_required")
  const repeated = { ...target, change: { kind: "models.import", models: [candidate, candidate] } }
  assert.equal((await a.mutate("models.update", repeated)).error.code, "bad_args")
  assert.equal((await a.request("models.discover", { ...target, url: summary.baseUrl })).error.code, "bad_args")
  assert.equal((await a.request("models.list", { deviceId, limit: 101 })).error.code, "bad_args")
  assert.equal((await a.request("models.list", { deviceId, provider: "__proto__" })).error.code, "bad_args")
  assert.equal((await a.request("models.list", { deviceId: "unpaired" })).error.code, "no_device")
  assert.equal(pc.messages.some(isRequest), false)
})

test("an invalid mutation confirmation cannot announce an edit or authorize a second write", async t => {
  const { a, pc, b } = await fixture(t)
  for (const data of [
    { ...saved, revision }, { ...saved, provider: "different" }, { ...saved, unknown: 1 },
    { ...saved, added: 1, existing: 0 }, { ...saved, changed: "yes" },
    { ...saved, changed: false, restartRequired: false }, { ...saved, revision, changed: false },
  ]) {
    const options = { idempotencyKey: randomUUID() }
    const pending = a.mutate("models.update", edit, options)
    const request = await pc.next(isRequest)
    pc.send(success(request, data))
    assert.equal((await pending).error?.code, "result_unknown")
    assert.equal((await a.mutate("models.update", edit, options)).error.code, "result_unknown")
  }
  await probe(pc)
  await probe(b)
  assert.equal(pc.messages.some(isRequest), false)
  assert.equal(b.messages.some(f => f.op === "models"), false)
})

test("an import counts both added and retained entries and a no-op does not invalidate other viewers", async t => {
  const { a, pc, b } = await fixture(t)
  const params = { ...target, change: { kind: "models.import", models: [candidate, { id: "beta" }] } }
  const unchanged = { ...saved, revision, changed: false, restartRequired: false, added: 0, existing: 2 }
  const same = a.mutate("models.update", params)
  pc.send(success(await pc.next(isRequest), unchanged))
  assert.deepEqual((await same).data, unchanged)
  for (const bad of [
    { ...saved, added: 1, existing: 0 }, { ...saved, added: 0, existing: 2 },
    { ...unchanged, added: 1, existing: 1 },
  ]) {
    const wrong = a.mutate("models.update", params)
    pc.send(success(await pc.next(isRequest), bad))
    assert.equal((await wrong).error?.code, "result_unknown")
  }
  await probe(b)
  assert.equal(b.messages.some(f => f.op === "models"), false)
})
