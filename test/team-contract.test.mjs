import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { operations, routePath } from "../team/protocol/contract.mts"
import { BASE, failure } from "../team/protocol/models.mts"
import { sockets } from "../team/protocol/events.mts"
import { operations as browser } from "../ui/src/pi/team/generated/contract.ts"
import { sockets as browserSockets } from "../ui/src/pi/team/generated/events.ts"
import { openapi } from "../team/protocol/openapi.cjs"
import { handlers, resolve as resolveOperation } from "../team/routes.js"
import { service } from "./helpers/team.js"
import { issue, opaqueId } from "../team/access.js"

const run = path => spawnSync(process.execPath, [fileURLToPath(new URL(path, import.meta.url)), "--check"], { encoding: "utf8" })

test("the deployed team server, worker and CLI run without a TypeScript loader", () => {
  const boot = spawnSync(process.execPath, [
    "--no-experimental-strip-types", "-e",
    'require("./team/server"); require("./team/host"); require("./team/protocol/openapi.cjs")',
  ], { cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8" })
  assert.equal(boot.status, 0, boot.stderr)
  const cli = spawnSync(process.execPath, [
    "--no-experimental-strip-types", fileURLToPath(new URL("../deploy/team.cjs", import.meta.url)), "schema",
  ], { encoding: "utf8" })
  assert.equal(cli.status, 0, cli.stderr)
  assert.deepEqual(JSON.parse(cli.stdout), JSON.parse(JSON.stringify(openapi)))
})

test("every client route resolves to the same operation, exact IDs and supported method on the server", () => {
  for (const [operation, spec] of Object.entries(operations)) {
    const params = Object.fromEntries([...spec.path.matchAll(/\{(\w+)\}/g)].map(match => [match[1], opaqueId()]))
    const query = operation === "taskPrompt" ? { revision: "3" } : {}
    const path = routePath(operation, params, query)
    const url = new URL(path, "https://studio.example")
    const route = resolveOperation(spec.method, url)
    assert.equal(route.operation, operation)
    assert.deepEqual(route.params, params)
    assert.deepEqual(route.query, query)
    assert.equal(route.spec.surface, spec.surface)
    assert.equal(route.spec.durable, spec.durable)
    assert.equal(typeof handlers[route.operation], "function")
    assert.throws(() => resolveOperation("HEAD", url), { code: "method", status: 405 })
    const different = new URL(url)
    different.pathname += "/extra"
    assert.throws(() => resolveOperation(spec.method, different), { code: "missing", status: 404 })
  }
})

test("machine-readable HTTP and socket contracts, browser mirror and handlers stay in sync", () => {
  const generated = run("../team/protocol/sync.mjs")
  assert.equal(generated.status, 0, generated.stderr)
  const schema = run("../team/protocol/openapi.cjs")
  assert.equal(schema.status, 0)
  assert.deepEqual(JSON.parse(schema.stdout), JSON.parse(JSON.stringify(openapi)))
  assert.equal(openapi.openapi, "3.1.0")
  const expected = Object.keys(operations).sort()
  assert.deepEqual(Object.keys(handlers).sort(), expected)
  assert.deepEqual(Object.keys(browser).sort(), expected)
  assert.deepEqual(browserSockets, sockets)
  const paths = Object.entries(openapi.paths)
  assert.deepEqual(paths.flatMap(([, methods]) => Object.values(methods).map(m => m.operationId)).sort(), expected)
  for (const [path, methods] of paths) {
    assert(path.startsWith(BASE))
    for (const [method, entry] of Object.entries(methods)) {
      const route = operations[entry.operationId]
      assert.equal(method, route.method.toLowerCase())
      assert.equal(path, BASE + route.path)
      assert.equal(entry["x-replayable"], route.durable)
      assert.equal(!!entry["x-read-only"], !!route.readOnly)
      assert.deepEqual(entry.responses[200].content["application/json"].schema, browser[entry.operationId].success.json)
      if (method !== "get") assert.deepEqual(entry.requestBody.content["application/json"].schema, route.body.json)
      const names = [...path.matchAll(/\{(\w+)\}/g)].map(match => match[1])
      assert.deepEqual(entry.parameters.filter(p => p.in === "path").map(p => p.name), names)
      assert(entry.parameters.filter(p => p.in === "path").every(p => p.required))
      const queries = entry.parameters.filter(p => p.in === "query")
      assert.deepEqual(queries.filter(p => p.required).map(p => p.name), route.query.json.required)
      assert.deepEqual(Object.fromEntries(queries.map(p => [p.name, p.schema])), route.query.json.properties)
      const directions = ["after", "before", "since"].filter(key => queries.some(p => p.name === key))
      assert.deepEqual(entry["x-exclusive-query"] ?? [], directions)
      for (const response of Object.values(entry.responses)) assert(response.headers["X-Request-Id"].required)
      const secured = route.surface === "member" || route.surface === "admin"
      assert.deepEqual(entry.security, secured ? [{ session: [] }] : route.surface === "host" ? [{ host: [] }] : [])
      if (method === "put") assert.equal(entry["x-idempotent"], true)
    }
  }
  for (const channel of Object.values(sockets)) {
    const frames = openapi["x-websockets"][channel]
    for (const name of [...frames.receive, ...frames.send]) assert(openapi.components.schemas[name], name)
  }
  let refs = 0
  function resolve(value) {
    if (!value || typeof value !== "object") return
    if ("$ref" in value) {
      const match = /^#\/components\/schemas\/(\w+)$/.exec(value.$ref)
      assert(match && openapi.components.schemas[match[1]], value.$ref)
      refs++
    }
    for (const child of Object.values(value)) resolve(child)
  }
  resolve(openapi)
  assert(refs > expected.length)
  assert.equal(openapi["x-limits"].logins, 32)
  assert.equal(openapi["x-credentialKinds"].host, "pth1")
  const privacy = openapi["x-privateText"]
  const marker = new RegExp(privacy.pattern, privacy.flags)
  for (const prefix of Object.values(openapi["x-credentialKinds"])) assert(marker.test(prefix + "." + "1".repeat(32) + "."))
  assert(!marker.test("The ptm1 format"))
  assert.deepEqual(privacy.body, ["name", "device", "title", "message", "rejectionReason", "term"])
  assert.equal(openapi.components.schemas.Name["x-maxUtf16Units"], 64)
  assert.equal(openapi.components.schemas.Prompt.pattern, "\\S")
  const body = { message: "  \n", operationId: randomUUID(), projectRevision: 1 }
  for (const table of [browser, operations]) {
    assert.equal(table.submitTask.body.is(body), false)
    assert.equal(table.submitTask.body.is({ ...body, message: "    x\n" }), true)
    const pending = { taskId: opaqueId(), taskRevision: 2 }
    const edited = { ...body, message: "Updated", replacePending: pending }
    assert.equal(table.submitTask.body.is(edited), true)
    assert.equal(table.submitTask.body.is({ ...edited, retryOf: pending }), false)
    assert.equal(table.submitTask.body.is({ ...edited, replacePending: { ...pending, taskRevision: 0 } }), false)
  }
  assert.throws(() => routePath("threads", { projectId: "../auth" }))
  assert.throws(() => routePath("messages", { threadId: opaqueId() }, { since: "1", before: "2" }))
  assert.throws(() => routePath("me", {}, { extra: "x" }))
})

// This client discovers the routes from the public document and sends raw
// fetch requests. It never calls the app client, URL builder or fixture
// helpers for resource operations. Cover every advertised success response.
test("an independently routed HTTP client completes every team operation using the served OpenAPI document", async t => {
  const f = await service(t)
  const spec = await fetch(f.base + "/team/v2/openapi.json")
  assert.equal(spec.status, 200)
  assert.equal(spec.headers.get("cache-control"), "no-store")
  const advertised = await spec.json()
  const routes = new Map()
  for (const [path, methods] of Object.entries(advertised.paths)) {
    for (const [method, operation] of Object.entries(methods)) routes.set(operation.operationId, { path, method, operation })
  }
  const called = new Set(), requests = new Set()
  async function call(operation, token, params = {}, body, query) {
    const route = routes.get(operation)
    assert(route, operation)
    const path = route.path.replace(/\{(\w+)\}/g, (_, key) => params[key])
    const paramsOnWire = new URLSearchParams()
    for (const [name, value] of Object.entries(query ?? {})) {
      const field = route.operation.parameters.find(item => item.in === "query" && item.name === name)
      assert(field)
      if (field.schema.type === "array") {
        assert.equal(field.style, "form")
        assert.equal(field.explode, false)
        assert.equal(field.schema.uniqueItems, true)
        assert(Array.isArray(value) && value.every(option => field.schema.items.enum.includes(option)))
        paramsOnWire.set(name, value.join(","))
      } else paramsOnWire.set(name, value)
    }
    const response = await fetch(f.base + path + (query ? "?" + paramsOnWire : ""), {
      method: route.method.toUpperCase(),
      headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body && JSON.stringify(body),
    })
    const json = await response.json()
    assert.equal(response.status, 200, operation + " " + (json.error?.code || ""))
    assert.equal(json.requestId, response.headers.get("x-request-id"))
    assert(!requests.has(json.requestId))
    requests.add(json.requestId)
    assert.equal(operations[operation].success.is(json), true, operation)
    assert.equal(browser[operation].success.is(json), true, operation)
    assert.equal(!!json.receipt, route.operation["x-replayable"])
    if (json.receipt) {
      assert.equal(json.receipt.operationId, body.operationId)
      assert.equal(json.receipt.resourceId, json.data.id)
      assert.equal(json.receipt.replayed, false)
    }
    called.add(operation)
    return json.data
  }
  const { team } = await call("service")
  assert.equal(team.id, f.first.id)
  const proof = f.first.key
  const { session: admin } = await call("login", null, {}, { key: proof })
  const { member } = await call("me", admin)
  assert.equal((await call("serviceStatus", admin)).workers, 0)
  assert.equal(member.name, "Owner")
  const sessions = await call("logins", admin)
  await call("revokeLogin", admin, { sessionId: sessions.items.find(item => !item.current).id }, { proof })
  const guard = async () => ({ proof, version: (await call("members", admin)).version })
  const invitation = await call("invite", admin, {}, { operationId: randomUUID(), proof, name: "Writer" })
  assert.equal(invitation.grantCount, 0)
  const pending = await call("member", admin, { memberId: invitation.id })
  assert.equal(pending.member.activated, false)
  const { key } = await call("join", null, {}, { code: invitation.code, name: invitation.name })
  await call("login", null, {}, { key })
  const project = await call("registerProject", admin, {}, { ...await guard(), name: "Lab", device: "Test host" })
  const p = { projectId: project.id }
  const initial = await call("device", admin, p)
  assert.equal(initial.memberId, member.id)
  assert.equal(initial.enrollmentVersion, project.version)
  assert.ok(Number.isSafeInteger(initial.asOf) && initial.asOf < project.expires)
  assert.equal(initial.project.revision, project.projectRevision)
  assert.equal(initial.project.expires, project.expires)
  assert.equal(initial.bits, 0)
  const ticket = await call("renewProject", admin, p, { ...await guard(), projectRevision: 1 })
  assert.equal(ticket.version, project.version + 1)
  for (const path of ["hosts/inspections", "hosts/confirmations"]) {
    const lookup = openapi.paths[BASE + path].post
    assert.equal(lookup["x-read-only"], true)
    assert.equal(lookup["x-replayable"], false)
    assert.match(lookup.description, /enrollment/)
    assert.doesNotMatch(lookup.description, /messages|invitations/)
  }
  const { operator } = await call("inspectHost", null, {}, { code: ticket.code })
  assert.equal(operator, member.name)
  const hostKey = issue("host", team.id)
  const enrolled = await call("enrollHost", null, {}, {
    ...p, code: ticket.code, approval: true, hostKey, files: [{ name: "demo.txt", content: "Snapshot" }],
    grantOwner: true,
  })
  assert.deepEqual(Object.keys(enrolled), ["project"])
  const confirmation = await call("confirmHost", null, {}, { ...p, key: hostKey })
  assert.deepEqual(await call("confirmHost", null, {}, { ...p, key: hostKey }), confirmation)
  const accepted = await call("device", admin, p)
  assert.equal(accepted.enrollmentVersion, ticket.version)
  assert.equal(accepted.project.enrolled, true)
  assert.equal(accepted.project.expires, null)
  assert.equal(accepted.bits, 127)
  const visible = await call("devices", admin, {}, undefined, { enrolled: "true" })
  assert.equal(visible.items[0].id, project.id)
  const initialGrants = { [project.id]: { projectRevision: 1, ownerId: member.id, bits: 1 } }
  const check = await call("checkInvitation", admin, {}, { initialGrants })
  assert.equal(check.memberId, member.id)
  assert.deepEqual(check.invalid, [])
  const assigned = await call("invite", admin, {}, {
    proof, operationId: randomUUID(), name: "New observer", initialGrants,
  })
  assert.equal(assigned.grantCount, 1)
  const { items } = await call("projects", admin)
  assert.equal(items.length, 1)
  const { files } = await call("project", admin, p)
  const file = await call("file", admin, { ...p, fileId: files[0].id })
  assert.equal(file.content, "Snapshot")
  const inventory = await call("hostSnapshots", hostKey, p)
  assert.equal(inventory.files[0].id, file.id)
  assert.equal(inventory.files[0].content, undefined)
  const publication = await call("publishSnapshots", hostKey, p, {
    snapshotRevision: inventory.snapshotRevision, projectRevision: inventory.project.revision,
    files: [{ name: file.name, content: "A new snapshot" }],
  })
  assert(publication.changed)
  assert.notEqual(publication.snapshotRevision, inventory.snapshotRevision)
  const updated = await call("file", admin, { ...p, fileId: publication.files[0].id })
  assert.equal(updated.content, "A new snapshot")
  const target = { memberId: invitation.id }
  const before = await call("grants", admin, target)
  const one = await call("grant", admin, { ...target, ...p })
  assert.deepEqual(one.member, before.member)
  assert.deepEqual(one.project, before.items[0])
  assert.equal(one.project.bits, 0)
  const changed = await call("editMember", admin, target, {
    proof, memberRevision: before.member.revision, impact: before.member.impact,
    grants: { [project.id]: { projectRevision: one.project.revision, ownerId: one.project.owner.id, before: 0, bits: 7 } },
  })
  assert.deepEqual(changed, { id: invitation.id, memberRevision: before.member.revision + 1,
    version: before.version + 1, invitation: null, changed: true })
  const directory = await call("projectMembers", admin, p)
  assert.equal(directory.owner.id, member.id)
  const contact = await call("assignOwner", admin, p, { ...await guard(), projectRevision: 1, ownerId: invitation.id })
  assert.equal(contact.owner.name, invitation.name)
  const { session: writer } = await call("login", null, {}, { key })
  const mutation = () => ({ projectRevision: 1, operationId: randomUUID() })
  const thread = await call("createThread", writer, p, { ...mutation(), title: "Plan" })
  const th = { threadId: thread.id }
  assert.equal((await call("threads", writer, p)).items.length, 1)
  const task = await call("submitTask", writer, th, { ...mutation(), message: "Please review" })
  const taskRef = { taskId: task.id }
  await call("task", writer, taskRef)
  await call("taskPrompt", writer, taskRef, undefined, { revision: String(task.revision) })
  await call("summary", writer, p)
  const usage = await call("usage", writer, p, undefined, { days: "7", scope: "mine" })
  assert.equal(usage.scope, "mine")
  assert.equal(usage.projectId, p.projectId)
  assert.deepEqual(usage.items, [])
  await call("active", writer, p)
  await call("reviews", admin, p)
  const inbox = await call("projects", admin, {}, undefined, { reviews: "pending" })
  assert.equal(inbox.reviews, 1)
  assert.equal(inbox.items[0].reviews, 1)
  assert.equal((await call("project", writer, p)).project.reviewerAvailable, true)
  assert.equal((await call("project", admin, p)).project.reviewerAvailable, false)
  await call("decideTask", admin, taskRef, { ...mutation(), taskRevision: task.revision, action: "reject" })
  assert.equal((await call("history", writer, p)).items[0].id, task.id)
  const revised = await call("submitTask", writer, th, {
    ...mutation(), message: "Revision", retryOf: { ...taskRef, taskRevision: 2 },
  })
  assert.equal(revised.state, "approval")
  assert.equal((await call("history", writer, p)).total, 0)
  assert.equal((await call("task", writer, taskRef)).state, "dismissed")
  assert.deepEqual((await call("messages", writer, th)).items, [])
  const lookup = routes.get("searchMessages")
  assert.equal(lookup.method, "post")
  assert.equal(lookup.operation["x-read-only"], true)
  assert.equal(lookup.operation["x-replayable"], false)
  assert.equal(lookup.operation.parameters.some(param => param.in === "query"), false)
  const hidden = await call("searchMessages", writer, th, { projectRevision: 1, term: "review" })
  assert.deepEqual(hidden.items, [])
  assert.deepEqual(hidden.scan, { first: null, last: null, count: 0, bytes: 0 })
  assert.equal(hidden.upper, null)
  assert.deepEqual(hidden.page, { previous: null, next: null })
  await call("deleteThread", admin, th, { ...mutation(), proof })
  await call("logout", writer, {}, {})
  const current = await call("grants", admin, target)
  await call("resetMember", admin, target, { ...await guard(), impact: current.member.impact })
  const replacement = await call("replaceHost", admin, p, { ...await guard(), projectRevision: 1 })
  assert.equal(replacement.projectRevision, 2)
  assert.equal((await call("device", admin, p)).enrollmentVersion, replacement.version)
  const { revision } = (await call("devices", admin)).items[0]
  await call("removeProject", admin, p, { ...await guard(), projectRevision: revision })
  const log = await call("audit", admin)
  assert(!JSON.stringify(log).includes("Please review"))
  const sessionLog = await call("audit", admin, {}, undefined, { labels: ["create_session", "delete_session"] })
  assert.deepEqual(sessionLog.items.map(row => row.action), ["delete_session", "create_session"])
  const labeled = await call("audit", admin, {}, undefined, { labels: ["reject"], q: "resubmit" })
  assert.deepEqual(labeled.items.map(row => row.action), ["resubmit", "reject"])
  assert.deepEqual([...called].sort(), [...routes.keys()].sort())
})

test("the service rejects old paths and partially upgraded writes before committing any data", async t => {
  const f = await service(t)
  const p = await f.project("Boundary")
  const root = "projects/" + p.id
  const wrong = await fetch(f.base + "/team/v1/info")
  assert.equal(wrong.status, 404)
  assert(failure.is(await wrong.json()))
  await f.owner.call(root + "/sessions", undefined, 404)
  await f.owner.call(root + "/threads", { title: "Missing identity" }, 400)
  await f.owner.call(root + "/threads", { title: "Old request", request: randomUUID(), projectRevision: 1 }, 400)
  await f.owner.call(root + "/threads", { title: "Missing revision", operationId: randomUUID() }, 400)
  await f.owner.call(root + "/threads", { title: "Unknown field", operationId: randomUUID(), projectRevision: 1, extra: true }, 400)
  await f.owner.call(root + "/threads?before=x", { title: "Unexpected query", operationId: randomUUID(), projectRevision: 1 }, 400)
  assert.deepEqual((await f.owner.call(root + "/threads")).items, [])
  await f.owner.call(root + "/threads", {}, 405, "PATCH")
  const th = await f.owner.start(p.id, { title: "Real request" })
  const task = await f.owner.submit(th.id, { message: "Queued" })
  await f.owner.call("tasks/" + task.id + "/decisions", { action: "cancel", projectRevision: 1, operationId: randomUUID() }, 400)
  assert.equal((await f.owner.call("tasks/" + task.id)).state, "queued")
  await f.owner.call("threads/" + th.id, { projectRevision: 1, operationId: randomUUID() }, 403, "DELETE")
  assert.equal((await f.owner.history(th.id)).thread.id, th.id)
})

test("the member edit contract distinguishes account changes from nonempty guarded grants", () => {
  const raw = openapi.paths[BASE + "admin/members/{memberId}"].patch.requestBody.content["application/json"].schema
  assert.equal(raw.$ref, "#/components/schemas/MemberEdit")
  assert.equal(openapi.components.schemas.MemberEdit.oneOf.length, 3)
  assert.equal(openapi.components.schemas.GrantEdits.minProperties, 1)
  assert.equal(openapi.components.schemas.GrantEdits.maxProperties, openapi["x-limits"].grantChanges)
  const observed = { memberRevision: 8, impact: { revision: 2, queued: 0, running: 0 } }
  const project = opaqueId()
  const change = { projectRevision: 1, ownerId: null, before: 1, bits: 7 }
  const account = { version: 12, role: "admin", active: true }
  const grant = { ...observed, grants: { [project]: change } }
  for (const table of [operations, browser]) {
    const valid = table.editMember.body.is
    for (const value of [grant, { ...grant, account }, { ...observed, account },
      { ...observed, account: { ...account, active: false } }]) assert(valid(value))
    for (const value of [observed, { ...observed, grants: {} }, { ...grant, version: 12 },
      { ...grant, memberRevision: 0 }, { ...grant, account: { ...account, active: false } },
      { ...grant, account: { role: "admin", active: true } }, { ...grant, grants: { x: change } },
      { version: 1, impact: observed.impact, active: true, role: "member", grantChanges: { [project]: 7 } }]) {
      assert(!valid(value))
    }
    for (const key of Object.keys(change)) {
      const missing = { ...change }
      delete missing[key]
      assert(!valid({ ...observed, grants: { [project]: missing } }))
    }
  }
})
