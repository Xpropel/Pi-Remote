import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { LoginSession } from "../ui/src/relay/loginSession.ts"
import { adminTokenReady } from "../ui/src/relay/devices.ts"
import { parseRelayInput, saveServerProfile } from "../ui/src/relay/relayEndpoint.ts"
import { changeRelayAddress } from "../ui/src/relay/loginForm.ts"
import { adjust, enterTeam, has, rights, TeamClient, TeamError, teamOrigin } from "../ui/src/pi/team/api.ts"
import access from "../team/access.js"

test("the private team address uses HTTPS except for explicit local HTTP, and accepts the team landing link", () => {
  for (const [input, expected] of [
    ["192.168.1.20:8443", "https://192.168.1.20:8443"],
    ["  https://Team.Example:443/?team=1 ", "https://team.example"],
    ["http://127.0.0.1:8443", "http://127.0.0.1:8443"],
    ["http://[::1]:8443", "http://[::1]:8443"],
    ["[fd00::10]:9443", "https://[fd00::10]:9443"],
    ["team.example", "https://team.example"],
  ]) assert.equal(teamOrigin(input), expected)
  for (const input of [
    "http://192.168.1.20:8443","https://name@team.example","https://team.example/anything",
    "http://localhost.example","team.example:0","team.example:65536","ws://example.net",
    "https://team.example/?team=1&t=untrusted","https://team.example/#t=untrusted","a\\b", "a b",
    "//team.example","https://team.example:","ptm1." + "0".repeat(32) + "." + "x".repeat(43),
  ]) assert.equal(teamOrigin(input), "")
})

test("the client and server apply exactly the same dependencies for every permission combination", () => {
  assert.deepEqual(rights, access.rights)
  for (let bits = 0; bits < 128; bits++) {
    for (const right of Object.keys(rights)) {
      assert.equal(has(bits, right), access.permits(bits, right))
      if (!Object.keys(rights).every(k => !(bits & rights[k]) || has(bits, k))) continue
      const granted = adjust(bits, right, true)
      const revoked = adjust(bits, right, false)
      assert.equal(access.checkedMask(granted), granted)
      assert.equal(access.checkedMask(revoked), revoked)
      assert.equal(has(granted, right), true)
      assert.equal(has(revoked, right), false)
    }
  }
})

test("all team credential kinds are refused by personal addresses, viewer profiles and administrator settings", () => {
  const data = new Map()
  const storage = { getItem: k => data.get(k) || null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k) }
  const url = "wss://private.example/"
  const session = new LoginSession(storage, url)
  for (const kind of ["member","invite","host","enrollment","session"]) {
    const secret = access.issue(kind, access.opaqueId())
    assert("error" in parseRelayInput(secret))
    assert.equal(changeRelayAddress(url, "earlier", secret).address, "")
    assert.equal(adminTokenReady(secret), false)
    assert.equal(saveServerProfile({ url, token: secret }, storage).length, 0)
    session.begin("", url)
    session.accept(url, secret)
    session.setAdmin(secret)
    assert(!session.admin && !session.viewer)
    assert(!JSON.stringify([...data]).includes(secret))
  }
})

test("drafts follow one in-memory login, cannot settle a newer request and do not survive access removal", () => {
  const a = new TeamClient("https://team.example", "one", "session-a")
  const b = new TeamClient("https://team.example", "one", "session-b")
  const draft = { scheduled: false, due: "", message: "unsent", request: "new" }
  a.drafts.put("primary", "sessions/1", draft)
  a.drafts.put("secondary", "sessions/2", draft)
  assert.equal(b.drafts.get("sessions/1").message, "")
  a.drafts.settle("sessions/1", "old", true)
  assert.equal(a.drafts.get("sessions/1").message, "unsent")
  a.drafts.prune(project => project === "primary")
  assert.equal(a.drafts.get("sessions/2").message, "")
  a.close(false)
  assert.equal(a.drafts.get("sessions/1").message, "")
  b.close(false)
})

async function endpoint(t, serve) {
  const server = createServer((req, res) => {
    req.resume()
    serve(req, (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }, res)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return "http://127.0.0.1:" + server.address().port
}

const member = { id: access.opaqueId(), name: "Owner", revision: 1, role: "admin" }
const thread = { id: access.opaqueId(), title: "Test", project: access.opaqueId() }
const message = seq => ({ seq, created: 1700000000000, body: "text", author: "Owner", role: "user", job: access.opaqueId() })

test("a legacy v1 service receives the original session paths and mutation fields", async t => {
  const id = access.opaqueId()
  const session = access.issue("session", id)
  const calls = []
  const origin = await endpoint(t, (req, send) => {
    const path = req.url.slice("/team/v1/".length)
    calls.push(path)
    if (path === "info") return send(200, { mode: "team", version: 1, id })
    if (path === "login") return send(200, { session, member })
    send(200, { thread, messages: [], running: null, more: false })
  })
  const signal = new AbortController().signal
  const client = await enterTeam(origin, access.issue("member", id), null, signal)
  t.after(() => client.close(false))
  const path = "sessions/" + thread.id
  await client.history(path, { messages: [{ seq: 3 }] }, signal)
  await client.earlier(path, 2, signal)
  assert.deepEqual(calls, ["info", "login", path, path + "?before=2"])
  assert.deepEqual(client.forProject({ revision: 2 }, { title: "Test" }), { title: "Test" })
  assert.deepEqual(client.capabilities, {})
})

test("history keeps one boundary row after exactly one page and leaves larger gaps explicit", async t => {
  const calls = []
  let end = 80
  let running = null
  const origin = await endpoint(t, (req, send) => {
    const after = Number(new URL(req.url, "http://127.0.0.1").searchParams.get("after"))
    calls.push(after)
    const messages = Array.from({ length: (end - after) / 2 }, (_, i) => message(after + 2 * (i + 1)))
    const more = messages.length > 40
    send(200, { thread, messages: messages.slice(-40), running, more })
  })
  const client = new TeamClient(origin, "test", "local", { incrementalHistory: true, projectRevision: true })
  t.after(() => client.close(false))
  const signal = new AbortController().signal
  const path = "sessions/" + thread.id
  const first = await client.history(path, undefined, signal)
  assert.equal(first.messages.length, 40)
  end = 160
  const second = await client.history(path, first, signal)
  assert.equal(second.messages.length, 41)
  assert.equal(second.messages[0], first.messages.at(-1))
  assert(second.more)
  assert.equal(await client.history(path, second, signal), second)
  running = access.opaqueId()
  const changed = await client.history(path, second, signal)
  assert.equal(changed.running, running)
  end = 242
  const gap = await client.history(path, changed, signal)
  assert.equal(gap.messages[0].seq, 164)
  assert.equal(gap.messages.length, 40)
  assert(gap.more)
  assert.deepEqual(calls, [0, 80, 160, 160, 160])
  assert.deepEqual(client.forProject({ revision: 2 }, { title: "Test" }), { title: "Test", projectRevision: 2 })
})

test("only transient reads retry automatically and rate errors retain their recovery delay", async t => {
  const hits = {}
  const self = { team: { id: access.opaqueId(), name: "Team" }, member, projects: [] }
  const origin = await endpoint(t, (req, send) => {
    const path = req.url.split("/").at(-1)
    hits[path] = (hits[path] || 0) + 1
    if (path === "limited") return send(429, { error: "slow_down", retryable: true, retryAfterMs: 57000 })
    if (hits[path] === 1) return send(503, { error: "unavailable", retryable: true })
    send(200, self)
  })
  const client = new TeamClient(origin, self.team.id, "local")
  t.after(() => client.close(false))
  assert.deepEqual(await client.call("self"), self)
  await assert.rejects(client.call("decision", { action: "approve", request: "same-decision-id" }),
    err => err instanceof TeamError && err.status === 503 && err.retryable)
  await assert.rejects(client.call("limited"), err => err instanceof TeamError && err.message === "slow_down" &&
    err.status === 429 && err.retryable && err.retryAfterMs === 57000)
  assert.deepEqual(hits, { self: 2, decision: 1, limited: 1 })
})

test("leaving one view aborts its request, then signing out cancels all remaining reads", async t => {
  const pending = new Map(["first", "second"].map(path => [path, Promise.withResolvers()]))
  const origin = await endpoint(t, (req, _send, res) => {
    pending.get(req.url.split("/").at(-1)).resolve({ closed: once(res, "close", { signal: AbortSignal.timeout(5000) }) })
  })
  const client = new TeamClient(origin, "test", "local")
  t.after(() => client.close(false))
  const controller = new AbortController()
  const first = assert.rejects(client.call("first", undefined, "GET", controller.signal), { name: "AbortError" })
  const second = assert.rejects(client.call("second"), { name: "AbortError" })
  const [one, two] = await Promise.all([...pending.values()].map(entry => entry.promise))
  controller.abort()
  await Promise.all([first, one.closed])
  assert(client.active)
  client.close(false)
  await Promise.all([second, two.closed])
  await assert.rejects(client.call("self"), new TeamError("unauthorized"))
})

test("the client rejects malformed login metadata and 200 responses carrying an error", async t => {
  const team = access.opaqueId()
  const key = access.issue("member", team)
  const session = access.issue("session", team)
  const info = { mode: "team", version: 1, id: team }
  let hello = info, response = {}
  let logins = 0
  const origin = await endpoint(t, (req, send) => {
    if (req.url.endsWith("/info")) return send(200, hello)
    logins++
    send(200, response)
  })
  const enter = () => enterTeam(origin, key, null, new AbortController().signal)
  const invalid = err => err instanceof TeamError && err.message === "wrong_service"
  hello = { ...info, capabilities: { pagedProjects: "yes" } }
  await assert.rejects(enter, invalid)
  assert.equal(logins, 0)
  hello = info
  for (const bad of [
    {}, { session }, { session, member: { ...member, role: "visitor" } },
    { session, member: { ...member, revision: 0 } }, { session: access.issue("member", team), member },
    { session: access.issue("session", access.opaqueId()), member }, { session: "pts1." + team + ".invalid", member },
  ]) {
    response = bad
    await assert.rejects(enter, invalid)
  }
  response = { session, member, error: "bad_key" }
  await assert.rejects(enter, err => err instanceof TeamError && err.status === 200 && err.message === "bad_key")
})

test("runtime validation refuses wrong identities, impossible grants, mixed pages and invalid tails", async t => {
  const team = access.opaqueId()
  const wrong = access.opaqueId()
  let payload
  const origin = await endpoint(t, (_req, send) => send(200, payload))
  const client = new TeamClient(origin, team, "local", { pagedProjects: true, incrementalHistory: true }, member)
  t.after(() => client.close(false))
  const signal = new AbortController().signal
  const invalid = err => err instanceof TeamError && err.message === "invalid_response"
  async function reject(path, ...values) {
    for (const value of values) {
      payload = value
      await assert.rejects(client.call(path), invalid, path)
    }
  }
  const p = { id: thread.project, device: "Desk", name: "Demo", revision: 1, online: true, approval: true, bits: 35 }
  const self = { team: { id: team, name: "Team" }, member, projects: [p] }
  payload = self
  assert.deepEqual(await client.call("self"), self)
  await reject("self", {}, null, [], { ...self, member: { ...member, id: wrong } },
    { ...self, member: { ...member, role: "member" } }, { ...self, member: { ...member, revision: 2 } },
    { ...self, team: { ...self.team, id: wrong } }, { ...self, projects: [p, p] },
    { ...self, projects: [{ ...p, bits: 32 }] }, { ...self, projects: [{ ...p, bits: 255 }] },
    { ...self, projects: [{ ...p, online: 1 }] })
  const entry = { ...member, active: true, activated: true, queued: 0, running: 0, expires: null, grants: { [p.id]: 35 } }
  const roster = { version: 1, members: [entry], projects: [{ ...p, expires: null, enrolled: true }] }
  payload = roster
  assert.deepEqual(await client.call("members"), roster)
  await reject("members", {}, { ...roster, members: [{ ...entry, grants: { [p.id]: 2 } }] },
    { ...roster, members: [{ ...entry, running: -1 }] })
  const path = "projects/" + p.id
  const row = { id: thread.id, title: "One", updated: 1700000000000 }
  const page = { project: p.id, threads: [row], files: [], previous: null, next: null }
  payload = page
  assert.deepEqual(await client.call(path + "/sessions"), page)
  await reject(path + "/sessions", {}, { ...page, project: wrong }, { ...page, files: null },
    { ...page, threads: [row, row] }, { ...page, next: "bad" },
    { ...page, threads: [row, { ...row, id: wrong, updated: row.updated + 1 }] })
  const job = { id: access.opaqueId(), thread: thread.id, state: "queued" }
  const summary = { project: p.id, pending: [job], pendingTotal: 1, reviews: { total: 0 }, history: { total: 0 } }
  payload = summary
  assert.deepEqual(await client.call(path + "/tasks"), summary)
  await reject(path + "/tasks", {}, { ...summary, pendingTotal: 2 }, { ...summary, reviews: null },
    { ...summary, project: wrong }, { ...summary, pending: [{ ...job, state: "failed" }] })
  const item = { ...job, seq: 5, created: 1, member: member.id, title: "One", prompt: "Test", own: true, author: "Owner", due: null }
  const tasks = { project: p.id, items: [item], total: 1, next: null, previous: null }
  payload = tasks
  assert.deepEqual(await client.call(path + "/active"), tasks)
  await reject(path + "/active", {}, { ...tasks, total: -1 }, { ...tasks, project: wrong },
    { ...tasks, items: [{ ...item, member: wrong }] }, { ...tasks, next: 7 },
    { ...tasks, total: 2, items: [item, { ...item, id: wrong }] })
  await reject(path + "/reviews", tasks)
  await reject(path + "/history", tasks)
  const pagePath = "sessions/" + thread.id
  const transcript = { thread, messages: [message(1), message(3)], running: null, more: false }
  await reject(pagePath, {}, { ...transcript, thread: { ...thread, id: wrong } }, { ...transcript, messages: [message(3), message(1)] },
    { ...transcript, running: "invalid" }, { ...transcript, messages: [message(1), message(1)] },
    { ...transcript, messages: [message(1), { ...message(2), body: {} }] })
  await reject(pagePath + "?after=1", transcript)
  await reject(pagePath + "?before=3", transcript)
  payload = { ...transcript, thread: { ...thread, project: wrong } }
  await assert.rejects(client.history(pagePath, undefined, signal, p.id), invalid)
  await assert.rejects(client.earlier(pagePath, 4, signal, p.id), invalid)
  payload = { error: "forbidden", ...summary }
  await assert.rejects(client.call(path + "/tasks"), err => err instanceof TeamError && err.message === "forbidden")
})

test("a 503 respects the server retry delay and leaving during backoff cancels the retry", async t => {
  const self = { team: { id: access.opaqueId(), name: "Lab" }, member, projects: [] }
  const received = Promise.withResolvers()
  let calls = 0
  const started = performance.now()
  const origin = await endpoint(t, (_req, send) => {
    calls++
    if (calls === 1) return send(503, { error: "unavailable", retryable: true, retryAfterMs: 420 })
    if (calls === 2) return send(200, self)
    send(503, { error: "unavailable", retryable: true, retryAfterMs: 12000 })
    received.resolve()
  })
  const client = new TeamClient(origin, self.team.id, "local")
  t.after(() => client.close(false))
  assert.deepEqual(await client.call("self"), self)
  assert(performance.now() - started >= 410)
  const controller = new AbortController()
  const pending = assert.rejects(client.call("self", undefined, "GET", controller.signal), { name: "AbortError" })
  await received.promise
  await new Promise(resolve => setTimeout(resolve, 30))
  const cancelled = performance.now()
  controller.abort()
  await pending
  assert(performance.now() - cancelled < 1500)
  assert.equal(calls, 3)
})

test("HTML and malformed JSON never replace the last valid conversation or advance its cursor", async t => {
  const seen = []
  const origin = await endpoint(t, (req, send, res) => {
    seen.push(req.url)
    switch (seen.length) {
      case 1: return send(200, { thread, messages: [message(1)], running: null, more: false })
      case 2:
        res.writeHead(200, { "Content-Type": "text/html" })
        return res.end("<h1>Temporarily unavailable</h1>")
      case 3:
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
        return res.end('{"messages":[')
      case 4:
        return send(200, { error: "unavailable", thread, messages: [message(2)], running: null, more: false })
      default:
        return send(200, { thread, messages: [message(3)], running: null, more: false })
    }
  })
  const client = new TeamClient(origin, "test", "local", { incrementalHistory: true })
  t.after(() => client.close(false))
  const signal = new AbortController().signal
  const path = "sessions/" + thread.id
  const stable = await client.history(path, undefined, signal)
  for (const code of ["invalid_response", "invalid_response", "unavailable"]) {
    await assert.rejects(client.history(path, stable, signal), err => err instanceof TeamError && err.message === code)
    assert.deepEqual(stable.messages.map(m => m.seq), [1])
  }
  const recovered = await client.history(path, stable, signal)
  assert.deepEqual(recovered.messages.map(m => m.seq), [1, 3])
  assert(seen.slice(1).every(url => url.endsWith("?after=1")))
})
