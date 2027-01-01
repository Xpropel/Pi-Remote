import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as turn } from "node:timers/promises"
import { ComputerModels, extendCatalog } from "../ui/src/relay/data/computerModels.ts"
import { decryptCtText } from "../ui/src/relay/contentDecrypt.ts"
import { isModelsData, isMutationFrame, isQueryFrame } from "../ui/src/relay/data/contract.generated.ts"

const deviceId = "desktop"
const revision = "a".repeat(32)
const next = "b".repeat(32)
const cursor = "c".repeat(16) + ".1"
const provider = "sample"
const machine = { id: deviceId, online: true, auth: "key" }
const address = { deviceId, owner: "local" }
const target = { ...address, provider, ifRevision: revision }
const entry = { provider, id: "alpha", editable: true, available: true }
const catalog = { deviceId, revision, total: 1, nextCursor: null, catalog: "configured" }
const providers = {
  ...catalog, availableCount: 1,
  providers: [{ id: provider, configured: true, inModelsJson: true, inAuthJson: false, keySource: "env",
    modelCount: 1, availableCount: 1, canDiscover: true, baseUrl: "https://provider.invalid/v1" }],
}
const models = { ...catalog, models: [entry] }
const discovered = { deviceId, revision, provider, endpoint: "https://provider.invalid/v1/models", protocol: "openai-compatible",
  models: [{ id: entry.id }], totalFound: 1, existingIds: [entry.id], truncated: false }
const receipt = { deviceId, revision: next, provider, changed: true, restartRequired: true }
const saved = { kind: "provider.save", patch: { name: "Updated" }, credential: { action: "keep" } }
const replacement = { kind: "provider.save", patch: {}, credential: { action: "replace", secret: "synthetic-fixture-value" } }
const visible = () => true
const invalid = promise => assert.rejects(promise, { code: "invalid_response" })
const makeKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])

function setup({ key = () => null, read = () => providers, write = () => receipt } = {}) {
  const calls = [], writes = []
  const models = new ComputerModels({
    async query(op, params, options) {
      assert.ok(isQueryFrame({ type: "query", id: "read", op, params }))
      calls.push({ op, params, options })
      return read(op, params, options)
    },
    async mutate(op, params, active) {
      assert.ok(isMutationFrame({ type: "mutation", id: "write", idempotencyKey: "x".repeat(32), op, params }))
      assert.ok(active())
      writes.push({ op, params })
      return write(op, params, active)
    },
  })
  models.connect(address.owner, key)
  models.roster([machine])
  return { models, calls, writes }
}

test("provider pages expose only safe descriptions and cannot automatically contact a model service", async () => {
  let value = providers
  assert.ok(isModelsData("models.providers", value))
  const ui = setup({ read: () => value })
  assert.equal(await ui.models.providers(address, {}), value)
  assert.equal(ui.calls.length, 1)
  assert.deepEqual(ui.calls[0].params, { deviceId })
  for (const patch of [
    { baseUrlHidden: true }, { availableCount: 2 }, { baseUrl: "not a URL" },
    { baseUrl: "file:///tmp/example" }, { baseUrl: "https://provider.invalid/?key=private" },
    { baseUrl: "https://name:password@provider.invalid" }, { baseUrl: "https://provider.invalid/#fragment" },
  ]) {
    value = { ...providers, providers: [{ ...providers.providers[0], ...patch }] }
    await invalid(ui.models.providers(address, {}))
  }
  assert.ok(ui.calls.every(item => item.op === "models.providers"))
  assert.deepEqual(ui.writes, [])
})

test("background choice labels read one page, an explicit selection resolves all available models at one revision", async () => {
  const first = { ...models, total: 2, nextCursor: cursor }
  const last = { ...models, total: 2, models: [{ ...entry, id: "beta" }] }
  const ui = setup({ read: (_, params) => params.cursor ? last : first })
  assert.deepEqual(await ui.models.available(deviceId, { background: true }), {
    partial: true, revision, available: first.models,
  })
  assert.equal(ui.calls.length, 1)
  const choices = await ui.models.available(deviceId)
  assert.equal(choices.partial, false)
  assert.deepEqual(choices.available.map(model => model.id), ["alpha", "beta"])
  assert.equal(ui.calls.at(-1).params.cursor, cursor)
  assert.ok(ui.calls.every(call => call.op === "models.list" && call.params.availableOnly && call.params.limit === 100))
  for (const patch of [{ revision: next }, { total: 1 }, { catalog: "installed" }, { deviceId: "other" }]) {
    assert.throws(() => extendCatalog(first, { ...last, ...patch }), { code: "stale_cursor" })
  }
  assert.throws(() => extendCatalog(first, { ...last, models: first.models }), { code: "invalid_response" })
})

test("a selection bound stops after one page without limiting later chooser reads", async () => {
  const first = { ...models, total: 2, nextCursor: cursor }
  const last = { ...models, total: 2, models: [{ ...entry, id: "b" }] }
  const ui = setup({ read: (_, params) => params.cursor ? last : first })
  await assert.rejects(ui.models.available(deviceId, { maxChoices: 1 }), { code: "payload_too_large" })
  assert.equal(ui.calls.length, 1)
  assert.equal(Object.hasOwn(ui.calls[0].options, "maxChoices"), false)
  assert.equal((await ui.models.available(deviceId, { maxChoices: 2 })).available.length, 2)
  assert.equal(ui.calls.length, 3)
  assert.equal((await ui.models.available(deviceId)).available.length, 2)
})

test("the explicit chooser visits model identities linearly and leaves shared pages intact", async () => {
  const total = 2403
  let visits = 0
  const rows = Array.from({ length: total }, (_, i) => Object.freeze({
    ...entry, provider: "service-" + (i % 3),
    get id() { visits++; return "choice-" + Math.floor(i / 3) },
  }))
  const pages = []
  const ui = setup({ read: (_, params) => {
    const start = Number(params.cursor?.split(".")[1] ?? 0)
    const end = Math.min(total, start + params.limit)
    const page = Object.freeze({
      ...catalog, total, models: Object.freeze(rows.slice(start, end)),
      nextCursor: end === total ? null : "c".repeat(16) + "." + end,
    })
    pages.push(page)
    return page
  } })
  const all = await ui.models.available(deviceId)
  assert.equal(all.partial, false)
  assert.equal(all.available.length, total)
  assert.equal(pages.length, 25)
  assert.equal(visits, total, "the chooser should visit each identity once")
  assert.ok(all.available.every((row, i) => row === rows[i]))
  assert.equal(pages[0].models.length, 100)
  assert.equal(pages.at(-1).models.length, 3)
})

test("the explicit chooser rejects cross-page duplicates, displaced cursors and an aborted final reply", async () => {
  const first = { ...models, total: 2, nextCursor: cursor }
  const other = { ...entry, provider: "other" }
  const tail = { ...models, total: 2, models: [other] }
  const ui = setup({ read: (_, params) => params.cursor ? { ...tail, models: [entry] } : first })
  await invalid(ui.models.available(deviceId))
  assert.throws(() => extendCatalog({ ...first, nextCursor: cursor.replace(".1", ".2") }, tail),
    { code: "invalid_response" })
  assert.throws(() => extendCatalog(first, { ...tail, models: [] }), { code: "invalid_response" })
  const controller = new AbortController()
  const late = setup({ read: (_, params) => {
    if (!params.cursor) return first
    controller.abort()
    return tail
  } })
  await assert.rejects(late.models.available(deviceId, { signal: controller.signal }), { name: "AbortError" })
  assert.equal(late.calls.length, 2)
})

test("the viewer matches provider totals and page defaults and rejects an empty continuation", async () => {
  const empty = { ...models, total: 0, models: [] }
  const ui = data => setup({ read: () => data }).models
  assert.equal(await ui(empty).list(address, {}), empty)
  await invalid(ui({ ...empty, total: 1 }).list(address, { cursor }))
  const many = { ...models, total: 51, models: Array.from({ length: 51 }, (_, i) => ({ ...entry, id: "m" + i })) }
  await invalid(ui(many).list(address, {}))
  assert.equal(await ui(many).list(address, { limit: 51 }), many)
  for (const availableCount of [0, 2]) await invalid(ui({ ...providers, availableCount }).providers(address, {}))
  const first = { ...providers, total: 2, availableCount: 3, nextCursor: cursor }
  const final = { ...first, nextCursor: null, providers: [{ ...providers.providers[0], id: "next" }] }
  assert.throws(() => extendCatalog(first, final), { code: "invalid_response" })
  const two = { ...first, availableCount: 2 }
  assert.equal(extendCatalog(two, { ...final, availableCount: 2 }).providers.length, 2)
})

test("model replies must match the device, provider, availability and cursor position", async () => {
  let value = models
  const ui = setup({ read: () => value })
  for (const change of [
    { deviceId: "other" }, { total: 0 }, { total: 2 }, { nextCursor: cursor },
    { total: 2, nextCursor: cursor.replace(".1", ".2") }, { total: 2, models: [entry, entry] },
    { models: [{ ...entry, provider: "other" }] }, { models: [{ ...entry, available: false }] },
  ]) {
    value = { ...models, ...change }
    await invalid(ui.models.list(address, { provider, availableOnly: true }))
  }
})

test("discovery uses the saved provider and rejects an unsafe endpoint or an inconsistent import set", async () => {
  let value = discovered
  const ui = setup({ read: () => value })
  const discover = () => ui.models.discover(target, new AbortController().signal)
  assert.ok(isModelsData("models.discover", value))
  assert.equal(await discover(), value)
  assert.deepEqual(ui.calls[0].params, { deviceId, provider, ifRevision: revision })
  for (const patch of [
    { provider: "other" }, { endpoint: "https://provider.invalid/?secret=fixture" }, { totalFound: 0 },
    { existingIds: ["missing"] }, { existingIds: ["alpha", "alpha"] }, { truncated: true },
    { totalFound: 2, models: [{ id: "alpha" }, { id: "alpha" }] },
  ]) {
    value = { ...discovered, ...patch }
    await invalid(discover())
  }
  value = { ...discovered, revision: next }
  await assert.rejects(discover(), { code: "stale_cursor" })
  assert.deepEqual(ui.writes, [])
})

test("credential changes require both keyed ends and are bound to the exact provider, revision and patch", async () => {
  const key = await makeKey()
  const ui = setup({ key: () => key })
  for (const auth of ["shared", "token", undefined]) {
    ui.models.roster([{ ...machine, auth }])
    await assert.rejects(ui.models.update(target, replacement, visible), { code: "crypto_required" })
  }
  ui.models.roster([machine])
  await assert.rejects(setup().models.update(target, replacement, visible), { code: "crypto_required" })
  for (const secret of ["", " ", "new\nline", "!read-file", "$VARIABLE", "x".repeat(2001)]) {
    await assert.rejects(ui.models.update(target, { ...replacement, credential: { action: "replace", secret } }, visible), { code: "bad_args" })
  }
  assert.equal(ui.writes.length, 0)
  const seen = new Set()
  for (const patch of [{}, { name: "New provider", baseUrl: "https://provider.invalid/api" }]) {
    await ui.models.update(target, { ...replacement, patch }, visible)
    const wire = ui.writes.at(-1)
    assert.equal(JSON.stringify(wire).includes(replacement.credential.secret), false)
    assert.equal(wire.op, "models.update")
    const { credential, patch: committed } = wire.params.change
    assert.deepEqual(committed, patch)
    assert.equal(seen.has(credential.binding), false)
    seen.add(credential.binding)
    const inner = JSON.parse(await decryptCtText(key, credential.key.ct))
    assert.deepEqual(inner, { type: "models.credential", deviceId, provider, ifRevision: revision, patch,
      key: replacement.credential.secret, binding: credential.binding })
  }
})

test("one edit at a time per computer, no write replay, no stale read adoption after a reconnect", async () => {
  let resolveRead, resolveWrite
  const ui = setup({
    read: () => new Promise(resolve => { resolveRead = resolve }),
    write: () => new Promise(resolve => { resolveWrite = resolve }),
  })
  const notices = []
  const detach = ui.models.observe(id => notices.push(id))
  const edit = ui.models.update(target, saved, visible)
  await assert.rejects(ui.models.update(target, saved, visible), { code: "busy" })
  const pending = ui.models.providers(address, {})
  const event = { type: "update", op: "models", data: { deviceId, revision: next } }
  ui.models.receive(event)
  assert.deepEqual(notices, [])
  resolveWrite(receipt)
  assert.equal(await edit, receipt)
  ui.models.receive(event)
  assert.deepEqual(notices, [deviceId])
  resolveRead(providers)
  await assert.rejects(pending, { code: "stale_cursor" })
  const old = ui.models.providers(address, {})
  ui.models.disconnect()
  ui.models.connect("other", () => null)
  ui.models.roster([machine])
  resolveRead(providers)
  await assert.rejects(old, { code: "stale_cursor" })
  await assert.rejects(ui.models.update(target, saved, visible), { code: "device_offline" })
  assert.equal(ui.writes.length, 1)
  detach()
})

test("a withdrawn edit and a changed credential during sealing never reach the mutation transport", async () => {
  let key = await makeKey()
  const ui = setup({ key: () => key })
  const edit = ui.models.update(target, replacement, visible)
  key = null
  await assert.rejects(edit, { code: "stale_cursor" })
  await assert.rejects(ui.models.update(target, saved, () => false), { code: "stale_cursor" })
  assert.deepEqual(ui.writes, [])
})

test("unknown or contradictory receipts invalidate the catalog once and never repeat a write", async () => {
  for (const response of [
    () => ({ ...receipt, provider: "other" }), () => ({ ...receipt, added: 1, existing: 0 }),
    () => ({ ...receipt, revision }), () => ({ ...receipt, revision, changed: false }),
    () => ({ ...receipt, changed: false, restartRequired: false }),
    ...["revision_conflict", "result_unknown", "already_applied"].map(code => () => { throw Object.assign(new Error(code), { code }) }),
  ]) {
    const ui = setup({ write: response })
    const version = ui.models.version(deviceId)
    await assert.rejects(ui.models.update(target, saved, visible))
    await turn()
    assert.ok(ui.models.version(deviceId) > version)
    assert.equal(ui.writes.length, 1)
  }
})

test("only a consistent model import receipt can refresh the chooser", async () => {
  const edit = { kind: "models.import", models: [{ id: "one" }, { id: "two" }] }
  const unchanged = { ...receipt, changed: false, revision, added: 0, existing: 2, restartRequired: false }
  const changed = { ...receipt, added: 1, existing: 1 }
  for (const wrong of [{ ...unchanged, added: 1, existing: 1 }, { ...changed, added: 0, existing: 2 }]) {
    const ui = setup({ write: () => wrong })
    await assert.rejects(ui.models.update(target, edit, visible), { code: "result_unknown" })
    assert.equal(ui.writes.length, 1)
  }
  for (const data of [unchanged, changed]) {
    const ui = setup({ write: () => data })
    const before = ui.models.version(deviceId)
    assert.equal(await ui.models.update(target, edit, visible), data)
    assert.equal(ui.models.version(deviceId) > before, data.changed)
  }
})
