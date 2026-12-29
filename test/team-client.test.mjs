import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { LoginSession } from "../ui/src/relay/loginSession.ts"
import { adminTokenReady } from "../ui/src/relay/devices.ts"
import { parseRelayInput, saveServerProfile } from "../ui/src/relay/relayEndpoint.ts"
import { changeRelayAddress } from "../ui/src/relay/loginForm.ts"
import { adjust, enterTeam, has, hostSetupCommand, rejectedWrite, rights, TeamClient, TeamError, teamOrigin } from "../ui/src/pi/team/api.ts"
import access from "../team/access.js"
import { appendProgress, TeamPreview } from "../ui/src/pi/team/stream.ts"
import { plainParagraph, replySections } from "../ui/src/components/pi/conversation/replySections.ts"
import { addEarlierPage, fillInterval, holdPage, readingLimit, visibleRows } from "../ui/src/pi/team/reading.ts"
import { limits } from "../ui/src/pi/team/generated/models.ts"
import { findMessages, searchBudget, sourceWindow } from "../ui/src/pi/team/messageSearch.ts"
import { draftLimits, TeamDrafts } from "../ui/src/pi/team/drafts.ts"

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
  const a = new TeamClient("https://team.example", "one", "session-a", member, true)
  const b = new TeamClient("https://team.example", "one", "session-b", member, true)
  const draft = { scheduled: false, due: "", message: "unsent", operationId: "new" }
  a.drafts.put("primary", 2, "thread-1", draft)
  a.drafts.put("secondary", 1, "thread-2", draft)
  assert.equal(b.drafts.get("thread-1").message, "")
  a.drafts.settle("thread-1", "old", true)
  assert.equal(a.drafts.get("thread-1").message, "unsent")
  a.drafts.prune(project => project === "primary")
  assert.equal(a.drafts.get("thread-2").message, "")
  a.close(false)
  assert.equal(a.drafts.get("thread-1").message, "")
  b.close(false)
})

async function endpoint(t, serve) {
  const server = createServer((req, res) => {
    req.resume()
    const send = (status, data, receipt) => {
      const requestId = access.opaqueId()
      res.writeHead(status, { "Content-Type": "application/json", "X-Request-Id": requestId })
      res.end(JSON.stringify(status === 200 ? { ok: true, requestId, data, receipt } :
        { ok: false, requestId, error: data }))
    }
    serve(req, send, res)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return "http://127.0.0.1:" + server.address().port
}

const team = { id: access.opaqueId(), name: "Team" }
const member = { id: access.opaqueId(), name: "Owner", revision: 1, role: "admin" }
const thread = { id: access.opaqueId(), title: "Test", projectId: access.opaqueId() }
const message = seq => ({ seq, created: 1700000000000, body: "text", author: "Owner", role: "user", taskId: access.opaqueId() })
const page = { next: null, previous: null }
const service = { mode: "team", version: 2, team }
const key = access.issue("member", team.id)
const session = access.issue("session", team.id)
const policy = { requireAdminProof: true }
const unavailable = { code: "unavailable", retryable: true }
const signal = new AbortController().signal
const clientAt = (t, origin) => {
  const client = new TeamClient(origin, team.id, session, member, true)
  t.after(() => client.close(false))
  return client
}

test("a single version and origin are verified before sending a member credential", async t => {
  const calls = []
  let hello = { ...service, version: 1 }
  const origin = await endpoint(t, (req, send) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname
    calls.push(req.method + " " + path)
    if (path === "/team/v2/service") return send(200, hello)
    if (path === "/team/v2/auth/sessions") return send(200, { session, member, policy })
    send(200, { thread, items: [], running: null, page })
  })
  await assert.rejects(enterTeam(origin, key, null, signal), { message: "wrong_service" })
  assert.deepEqual(calls, ["GET /team/v2/service"])
  hello = { ...service, team: { ...team, id: access.opaqueId() } }
  await assert.rejects(enterTeam(origin, key, null, signal), { message: "wrong_team" })
  assert.equal(calls.length, 2)
  hello = service
  const client = await enterTeam(origin, key, null, signal)
  t.after(() => client.close(false))
  await client.history(thread.id, undefined, signal, thread.projectId)
  await client.earlier(thread.id, 2, signal, thread.projectId)
  assert.deepEqual(calls.slice(2), [
    "GET /team/v2/service", "POST /team/v2/auth/sessions",
    "GET /team/v2/threads/" + thread.id + "/messages", "GET /team/v2/threads/" + thread.id + "/messages",
  ])
})

test("history keeps a boundary row after exactly one page and leaves larger gaps explicit", async t => {
  const calls = []
  let end = 80
  let running = null
  const origin = await endpoint(t, (req, send) => {
    const since = Number(new URL(req.url, "http://127.0.0.1").searchParams.get("since"))
    calls.push(since)
    const all = Array.from({ length: (end - since) / 2 }, (_, i) => message(since + 2 * (i + 1)))
    const items = all.slice(-40)
    send(200, { thread, items, running, page: { previous: null, next: all.length > 40 ? String(items[0].seq) : null } })
  })
  const client = clientAt(t, origin)
  const history = previous => client.history(thread.id, previous, signal, thread.projectId)
  const first = await history()
  assert.equal(first.messages.length, 40)
  end = 160
  const second = await history(first)
  assert.equal(second.messages.length, 41)
  assert.equal(second.messages[0], first.messages.at(-1))
  assert.equal(second.predecessor, first.messages.at(-2).seq)
  assert(second.more)
  assert.equal(await history(second), second)
  running = access.opaqueId()
  const changed = await history(second)
  assert.equal(changed.running, running)
  assert.equal(changed.predecessor, second.predecessor)
  end = 242
  const gap = await history(changed)
  assert.equal(gap.messages[0].seq, 164)
  assert.equal(gap.messages.length, 40)
  assert.equal(gap.predecessor, undefined)
  assert(gap.more)
  assert.deepEqual(calls, [0, 80, 160, 160, 160])
})

test("only transient reads retry automatically and rate errors retain delay and request ID", async t => {
  const hits = {}
  const origin = await endpoint(t, (req, send) => {
    const path = req.url.split("/").at(-1)
    hits[path] = (hits[path] || 0) + 1
    if (path === "projects") return send(429, { code: "slow_down", retryable: true, retryAfterMs: 57000 })
    if (hits[path] === 1) return send(503, unavailable)
    send(200, { team, member, policy })
  })
  const client = clientAt(t, origin)
  assert.deepEqual(await client.read("me", {}), { team, member, policy })
  await assert.rejects(client.write("decideTask", { taskId: access.opaqueId() }, {
    action: "approve", projectRevision: 1, taskRevision: 1, operationId: access.opaqueId(),
  }), err => err instanceof TeamError && err.status === 503 && err.retryable)
  await assert.rejects(client.read("projects", {}), err => err instanceof TeamError && err.message === "slow_down" &&
    err.status === 429 && err.retryAfterMs === 57000 && /^[a-f0-9]{32}$/.test(err.requestId))
  assert.deepEqual(hits, { me: 2, decisions: 1, projects: 1 })
})

test("leaving a view aborts its request then signing out cancels every remaining read", async t => {
  const pending = new Map(["me", "projects"].map(path => [path, Promise.withResolvers()]))
  const origin = await endpoint(t, (req, _send, res) => {
    pending.get(req.url.split("/").at(-1)).resolve({ closed: once(res, "close", { signal: AbortSignal.timeout(5000) }) })
  })
  const client = clientAt(t, origin)
  const controller = new AbortController()
  const first = assert.rejects(client.read("me", {}, {}, controller.signal), { name: "AbortError" })
  const second = assert.rejects(client.read("projects", {}), { name: "AbortError" })
  const [one, two] = await Promise.all([...pending.values()].map(entry => entry.promise))
  controller.abort()
  await Promise.all([first, one.closed])
  assert(client.active)
  client.close(false)
  await Promise.all([second, two.closed])
  await assert.rejects(client.read("me", {}), new TeamError("unauthorized"))
})

test("malformed login metadata and mixed success/error objects cannot create a session", async t => {
  let hello = { ...service, capabilities: {} }, response = {}
  let logins = 0
  const origin = await endpoint(t, (req, send) => {
    if (req.url.endsWith("/service")) return send(200, hello)
    logins++
    send(200, response)
  })
  const enter = () => enterTeam(origin, key, null, signal)
  const invalid = err => err instanceof TeamError && err.message === "wrong_service"
  await assert.rejects(enter, invalid)
  assert.equal(logins, 0)
  hello = service
  for (const bad of [
    {}, { session }, { session, member: { ...member, role: "visitor" } }, { session, member, error: "bad_key" },
    { session, member: { ...member, revision: 0 } }, { session: access.issue("member", team.id), member },
    { session: access.issue("session", access.opaqueId()), member }, { session: "pts1." + team.id + ".invalid", member },
  ]) {
    response = { policy, ...bad }
    await assert.rejects(enter, invalid)
  }
})

test("runtime validation refuses wrong identities, impossible grants, mixed pages and invalid tails", async t => {
  const wrong = access.opaqueId()
  let payload
  const origin = await endpoint(t, (_req, send) => send(200, payload))
  const client = clientAt(t, origin)
  const invalid = err => err instanceof TeamError && err.message === "invalid_response"
  async function reject(operation, params, ...values) {
    for (const value of values) {
      payload = value
      await assert.rejects(client.read(operation, params), invalid, operation)
    }
  }
  const p = { id: thread.projectId, device: "Desk", name: "Demo", revision: 1, online: true, approval: true, bits: 35, owner: null }
  const me = { team, member, policy }
  const params = { projectId: p.id }
  const projects = { items: [p], total: 1, reviews: 0, page }
  payload = me
  assert.deepEqual(await client.read("me", {}), me)
  await reject("me", {}, {}, null, [], { ...me, member: { ...member, id: wrong } },
    { ...me, member: { ...member, role: "member" } }, { ...me, member: { ...member, revision: 2 } },
    { ...me, team: { ...team, id: wrong } })
  payload = { ...projects, reviews: 2, items: [{ ...p, reviews: 2 }] }
  assert.deepEqual(await client.read("projects", {}, { reviews: "pending" }), payload)
  await reject("projects", {}, { ...projects, items: [p, p] }, { ...projects, items: [{ ...p, bits: 32 }] },
    { ...projects, reviews: 1 }, { ...projects, items: [{ ...p, reviews: 2 }] },
    { ...projects, reviews: 1, items: [{ ...p, bits: 1, reviews: 1 }] },
    { ...projects, reviews: 1, items: [{ ...p, approval: false, reviews: 1 }] },
    { ...projects, items: [{ ...p, bits: 255 }] }, { ...projects, items: [{ ...p, online: 1 }] })
  await reject("project", params, { project: { ...p, reviewerAvailable: null }, files: [] },
    { project: { ...p, bits: 1, reviewerAvailable: true }, files: [] })
  const entry = { ...member, active: true, activated: true, grantCount: 1, expires: null, impact: { queued: 0, running: 0, revision: 1 } }
  const roster = { version: 1, administrators: 1, items: [entry], page }
  payload = roster
  assert.deepEqual(await client.read("members", {}), roster)
  await reject("members", {}, { ...roster, items: [{ ...entry, grantCount: -1 }] }, { ...roster, administrators: 0 })
  const row = { id: thread.id, title: "One", updated: 1700000000000 }
  const threads = { ...params, items: [row], page }
  payload = threads
  assert.deepEqual(await client.read("threads", params), threads)
  await reject("threads", params, {}, { ...threads, projectId: wrong }, { ...threads, page: null },
    { ...threads, items: [row, row] }, { ...threads, page: { ...page, next: "../bad" } },
    { ...threads, items: [row, { ...row, id: wrong, updated: row.updated + 1 }] })
  const job = { id: access.opaqueId(), threadId: thread.id, state: "queued", revision: 1 }
  const summary = { ...params, pending: [job], total: 1, reviews: 0, history: 0 }
  payload = summary
  assert.deepEqual(await client.read("summary", params), summary)
  await reject("summary", params, {}, { ...summary, total: 2 }, { ...summary, reviews: null },
    { ...summary, projectId: wrong }, { ...summary, pending: [{ ...job, state: "failed" }] })
  const item = { ...job, seq: 5, created: 1, updated: 1, issue: null, memberId: member.id, title: "One", preview: "Test", promptBytes: 4, own: true, author: "Owner", due: null }
  const tasks = { ...params, items: [item], total: 1, page }
  payload = tasks
  assert.deepEqual(await client.read("active", params), tasks)
  assert.deepEqual(await client.read("active", params, { q: " oNE ", state: "queued" }), tasks)
  for (const query of [{ q: "Owner" }, { q: "Test" }, { state: "running" }]) {
    await assert.rejects(client.read("active", params, query), invalid)
  }
  payload = { ...tasks, items: [{ ...item, own: false, memberId: wrong, author: "Élise", state: "approval" }] }
  assert.deepEqual(await client.read("reviews", params, { q: "e\u0301LISE" }), payload)
  await assert.rejects(client.read("reviews", params, { q: "Test" }), invalid)
  payload = { ...tasks, items: [{ ...item, state: "failed" }] }
  await assert.rejects(client.read("history", params, { state: "missed" }), invalid)
  await reject("active", params, {}, { ...tasks, total: -1 }, { ...tasks, projectId: wrong },
    { ...tasks, items: [{ ...item, memberId: wrong }] }, { ...tasks, page: { ...page, next: "still-more" } },
    { ...tasks, total: 2, items: [item, { ...item, id: wrong }] })
  await reject("reviews", params, tasks)
  await reject("history", params, tasks)
  const target = { threadId: thread.id }
  const transcript = { thread, items: [message(1), message(3)], running: null, page }
  await reject("messages", target, {}, { ...transcript, thread: { ...thread, id: wrong } }, { ...transcript, items: [message(3), message(1)] },
    { ...transcript, running: "invalid" }, { ...transcript, items: [message(1), message(1)] },
    { ...transcript, items: [message(1), { ...message(2), body: {} }] },
    { ...transcript, items: [{ ...message(1), stopReason: "length" }] }, { ...transcript, page: { ...page, next: "4" } })
  payload = transcript
  await assert.rejects(client.read("messages", target, { since: "1" }), invalid)
  await assert.rejects(client.read("messages", target, { before: "3" }), invalid)
  payload = { ...transcript, thread: { ...thread, projectId: wrong } }
  await assert.rejects(client.history(thread.id, undefined, signal, p.id), invalid)
  await assert.rejects(client.earlier(thread.id, 4, signal, p.id), invalid)
  payload = { ...payload, items: [message(3)] }
  await assert.rejects(client.following(thread.id, 2, signal, p.id), invalid)
})

test("a successful decision must match operation, task, action and revision in its receipt", async t => {
  const id = access.opaqueId(), operationId = access.opaqueId(), other = access.opaqueId()
  const data = { id, state: "queued", revision: 2 }
  const receipt = { operationId, resourceId: id, replayed: false }
  let response
  const origin = await endpoint(t, (_req, send) => send(200, ...response))
  const client = clientAt(t, origin)
  const decide = () => client.write("decideTask", { taskId: id }, { action: "approve", operationId, projectRevision: 1, taskRevision: 1 })
  for (response of [
    [data], [data, { ...receipt, operationId: other }], [data, { ...receipt, resourceId: other }],
    [{ ...data, id: other }, { ...receipt, resourceId: other }], [{ ...data, revision: 3 }, receipt],
    [{ ...data, state: "rejected" }, receipt], [{ ...data, state: "running" }, receipt],
  ]) await assert.rejects(decide(), { message: "invalid_response" })
  response = [data, receipt]
  assert.deepEqual(await decide(), data)
})

test("a 503 respects retry delay and leaving during backoff cancels the retry", async t => {
  const received = Promise.withResolvers()
  let calls = 0
  const started = performance.now()
  const origin = await endpoint(t, (_req, send) => {
    calls++
    if (calls === 1) return send(503, { ...unavailable, retryAfterMs: 420 })
    if (calls === 2) return send(200, { team, member, policy })
    send(503, { ...unavailable, retryAfterMs: 12000 })
    received.resolve()
  })
  const client = clientAt(t, origin)
  assert.deepEqual(await client.read("me", {}), { team, member, policy })
  assert(performance.now() - started >= 410)
  const controller = new AbortController()
  const pending = assert.rejects(client.read("me", {}, {}, controller.signal), { name: "AbortError" })
  await received.promise
  await new Promise(resolve => setTimeout(resolve, 30))
  const cancelled = performance.now()
  controller.abort()
  await pending
  assert(performance.now() - cancelled < 1500)
  assert.equal(calls, 3)
})

test("team HTTP reads reject malformed UTF-8 and oversized answers without consuming another request", async t => {
  let count = 0
  const data = { team, member, policy }
  const origin = await endpoint(t, (req, send, res) => {
    count++
    if (count === 4) return send(200, data)
    const requestId = access.opaqueId()
    const raw = JSON.stringify({ ok: true, requestId, data })
    const headers = { "Content-Type": "application/json", "X-Request-Id": requestId }
    if (count === 1) {
      const offset = raw.indexOf(team.name)
      res.writeHead(200, headers)
      return res.end(Buffer.concat([Buffer.from(raw.slice(0, offset)), Buffer.of(0xff), Buffer.from(raw.slice(offset + 1))]))
    }
    const padding = " ".repeat(1024 * 1024)
    if (count === 2) {
      res.writeHead(200, { ...headers, "Content-Length": Buffer.byteLength(raw) + padding.length })
    } else res.writeHead(200, headers)
    res.write(padding)
    res.end(raw)
  })
  const client = clientAt(t, origin)
  for (let attempt = 1; attempt <= 3; attempt++) {
    await assert.rejects(client.read("me", {}), { message: "invalid_response" })
    assert.equal(count, attempt)
  }
  assert.deepEqual(await client.read("me", {}), data)
})

test("the HTTP reader closes rejected streams early and accepts a fully escaped history page", async () => {
  const { readTeamJson } = await import("../team/protocol/http.mjs")
  const { readTeamJson: browserRead } = await import("../ui/src/pi/team/generated/http.ts")
  const { limits } = await import("../team/protocol/models.mjs")
  for (const read of [readTeamJson, browserRead]) {
    const json = { "Content-Type": "application/json" }
    for (const [headers, emit] of [
      [{ "Content-Type": "text/html" }, false],
      [{ ...json, "Content-Length": "9000000" }, false],
      [json, true],
    ]) {
      let cancelled = false
      const res = new Response(new ReadableStream({
        start(controller) {
          if (emit) controller.enqueue(new Uint8Array(1024 * 1024 + 1))
        },
        cancel() { cancelled = true },
      }), { headers })
      await assert.rejects(read(res, "me"))
      assert.equal(cancelled, true)
      assert.equal(res.body.locked, false)
    }
    const text = JSON.stringify({ value: "\u0001".repeat(limits.historyBytes), label: "界🙂" })
    const bytes = Buffer.from(text)
    const response = new Response(new ReadableStream({
      start(controller) {
        for (let start = 0; start < bytes.length; start += 32767) controller.enqueue(bytes.subarray(start, start + 32767))
        controller.close()
      },
    }), { headers: json })
    const value = await read(response, "messages")
    assert.equal(value.value.length, limits.historyBytes)
    assert.equal(value.label, "界🙂")
    assert.equal(response.body.locked, false)
  }
})

test("discarding an unauthorized reply releases its streaming connection and expires access once", async t => {
  const closed = Promise.withResolvers()
  const origin = await endpoint(t, (_req, _send, res) => {
    closed.resolve(once(res, "close", { signal: AbortSignal.timeout(2500) }))
    res.writeHead(401, { "Content-Type": "application/json" })
    res.write("partial response")
  })
  const client = clientAt(t, origin)
  let expired = 0
  client.onExpired = () => { expired++ }
  await assert.rejects(client.read("me", {}), { message: "unauthorized" })
  assert.equal(expired, 1)
  await closed.promise
})

test("HTML, mismatched request IDs and malformed JSON never advance the verified cursor", async t => {
  const seen = []
  const origin = await endpoint(t, (req, send, res) => {
    seen.push(req.url)
    switch (seen.length) {
      case 1: return send(200, { thread, items: [message(1)], running: null, page })
      case 2:
        res.writeHead(200, { "Content-Type": "text/html" })
        return res.end("<h1>Temporarily unavailable</h1>")
      case 3:
        res.writeHead(200, { "Content-Type": "application/json" })
        return res.end('{"items":[')
      case 4:
        res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": access.opaqueId() })
        return res.end(JSON.stringify({ ok: true, requestId: access.opaqueId(), data: { thread, items: [message(2)], running: null, page } }))
      default:
        return send(200, { thread, items: [message(3)], running: null, page })
    }
  })
  const client = clientAt(t, origin)
  const history = prev => client.history(thread.id, prev, signal, thread.projectId)
  const stable = await history()
  for (let i = 0; i < 3; i++) {
    await assert.rejects(history(stable), { message: "invalid_response" })
    assert.deepEqual(stable.messages.map(m => m.seq), [1])
  }
  const recovered = await history(stable)
  assert.deepEqual(recovered.messages.map(m => m.seq), [1, 3])
  assert(seen.slice(1).every(url => url.endsWith("?since=1")))
})

test("a UTF-8 stream cannot silently join overlapping, missing or oversized bytes", () => {
  const taskId = access.opaqueId()
  const append = (prev, offset, text, snapshot = false) => appendProgress(prev, thread.projectId, thread.id, { taskId, offset, text }, snapshot)
  const start = append(undefined, 0, "文💬")
  assert.equal(start.bytes, 7)
  for (const offset of [0, 1, 6, 8]) assert.throws(() => append(start, offset, "tail"))
  assert.throws(() => append(start, 7, "a".repeat(192 * 1024)))
  const replacement = append(start, 0, "fresh", true)
  assert.equal(replacement.text, "fresh")
  assert.equal(append(start, 7, "tail").text, "文💬tail")
})

test("preview observers see complete synchronous cursor changes and never retain rejected fragments", () => {
  const preview = new TeamPreview()
  const taskId = access.opaqueId()
  const offsets = []
  const stop = preview.subscribe(() => offsets.push(preview.get()?.bytes))
  const append = (offset, text) => preview.append(thread.projectId, thread.id, { taskId, offset, text }, false)
  append(0, "文")
  assert.throws(() => append(1, "x"))
  assert.equal(preview.get().text, "文")
  append(3, "💬")
  assert.deepEqual(offsets, [3, 7])
  preview.clear()
  stop()
  append(0, "Another")
  assert.deepEqual(offsets, [3, 7, undefined])
  assert.equal(preview.get().text, "Another")
})

test("progressive team replies preserve Unicode, fenced code, tables, lists, references and quotes across boundaries", () => {
  const long = "大纲 and notes ".repeat(140)
  const blocks = [
    "### Intro", long,
    "````js\n" + long + "\n\n\n```\n\nconst value = 1;\n````",
    "  ~~~~txt\n" + long + "\n\n\n~~~\n\nraw text\n  ~~~~~",
    "- " + long + "\n\n  Nested\n\n  - detail\n\n- Last item",
    "1. " + long + "\n\n2. More\n\n3. Done",
    "> " + long + "\n>\n> more\n\n> still quoted",
    "| Name | Value |\n| --- | --- |\n" + "| A | B |\n".repeat(250),
    "    " + long + "\n\n    last line of indented code",
    "### Closing paragraph", long,
  ]
  for (const newline of ["\n", "\r\n"]) {
    const normalize = value => value.replaceAll("\n", newline)
    const text = normalize(blocks.join("\n\n"))
    const sections = replySections(text)
    assert(sections.length >= 4)
    assert.equal(sections.join(""), text)
    for (const block of blocks) assert(sections.some(section => section.includes(normalize(block))), block.slice(0, 40))
    for (const prefix of ["Intro [link][id]\n\n[id]: https://example.test", "Read [^1]\n\n[^1]: Footnote", "<pre>\n\nraw\n\n</pre>"]) {
      const scoped = normalize(prefix) + newline + text
      assert.deepEqual(replySections(scoped), [scoped])
    }
    const openFence = normalize("~~~~js\n" + long + "\n\n" + long + "\n\nmore\n\n")
    const current = replySections(text + newline + newline + openFence)
    assert(current.at(-1).endsWith(openFence))
  }
})

test("large plain paragraphs append at word boundaries and keep every supported markup form on the rich renderer", () => {
  const value = "中文 A💬é ".repeat(2200) + "finish"
  const nodes = plainParagraph(value)
  assert(nodes.length > 1)
  assert.equal(nodes.join(""), value)
  assert(nodes.slice(0, -1).every(part => part.endsWith(" ")))
  const single = "零💬".repeat(4000)
  assert.deepEqual(plainParagraph(single), [single])
  for (const prefix of [
    "1) ", "1. ", "* ", "# ", "> ", "---", "    ", "![x](file) ", "www.example.com ", "README.md ",
    "test/thing ", "<code> ", "~x~ ", "a\nb ", "a\\b ", "a &amp; b ", "a_b_c ", "a@b.c ",
  ]) assert.equal(plainParagraph(prefix + value), null, prefix)
})

test("a passive conversation keeps a byte-bounded window with one anchor and can page all large turns back", async t => {
  const prompt = "x".repeat(32 * 1024)
  const response = "💬".repeat(48 * 1024)
  const rows = Array.from({ length: 28 }, (_, i) => {
    const item = message(4 * i + 1)
    return [{ ...item, body: prompt }, { ...item, seq: item.seq + 2, role: "assistant", author: "Pi", body: response }]
  }).flat()
  let available = 0
  const origin = await endpoint(t, (req, send) => {
    const params = new URL(req.url, "http://127.0.0.1").searchParams
    const before = Number(params.get("before") || Number.MAX_SAFE_INTEGER)
    const since = Number(params.get("since") || 0)
    const all = rows.slice(0, available).filter(row => row.seq > since && row.seq < before)
    const items = all.slice(-4)
    const next = all.length > items.length ? String(items[0].seq) : null
    const previous = params.has("before") && items.length ? String(items.at(-1).seq) : null
    send(200, { thread, items, running: null, page: { next, previous } })
  })
  const client = clientAt(t, origin)
  let current, peak = 0
  for (available = 2; available <= rows.length; available += 2) {
    const previous = current
    current = await client.history(thread.id, previous, signal, thread.projectId)
    const bytes = current.messages.reduce((total, row) => total + Buffer.byteLength(row.body), 0)
    peak = Math.max(peak, bytes)
    if (previous) assert(current.messages.includes(previous.messages.at(-1)))
    assert.equal(current.messages.at(-1).seq, rows[available - 1].seq)
  }
  t.diagnostic("Peak retained UTF-8 message bytes during 28 long turns " + peak)
  assert(peak <= (512 + 192) * 1024)
  assert(current.more)
  let restored = current.messages
  while (current.more) {
    current = await client.earlier(thread.id, restored[0].seq, signal, thread.projectId)
    restored = [...current.messages, ...restored]
  }
  assert.deepEqual(restored.map(row => row.seq), rows.map(row => row.seq))
  assert(restored.every((row, i) => row.body === rows[i].body))
})

test("the browser rejects mixed, impossible or over-disclosing usage reports", async t => {
  let payload
  const origin = await endpoint(t, (_req, send) => send(200, payload))
  const client = clientAt(t, origin)
  const invalid = err => err instanceof TeamError && err.message === "invalid_response"
  const day = 86400000
  const today = Date.UTC(2026, 10, 2)
  const row = { day: today, replies: 3, reported: 2, priced: 1, input: 200, output: 20, cacheRead: 5, cacheWrite: 3, estimatedUsdMicros: 379 }
  const params = { projectId: thread.projectId }
  const valid = { ...params, projectRevision: 1, from: today - 6 * day, asOf: today + 1, scope: "mine", days: 7, items: [row] }
  payload = valid
  assert.deepEqual(await client.read("usage", params), valid)
  for (const bad of [
    { scope: "project" }, { days: 30 }, { from: today - 7 * day }, { asOf: today - 1 },
    { items: [row, row] }, { projectId: access.opaqueId() }, { projectRevision: 0 },
    { items: [{ ...row, day: today - day }, row] }, { items: [{ ...row, day: today - 7 * day }] },
    ...[
      { day: today + 1 }, { day: today + day }, { replies: 1 }, { reported: 0 }, { priced: 3 },
      { estimatedUsdMicros: 0 }, { estimatedUsdMicros: null }, { priced: 0 },
      { output: 1.7 }, { input: 1500000000 }, { member: member.id }, { model: "Private" },
      { reported: 0, priced: 0, estimatedUsdMicros: null },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ].map(item => ({ items: [{ ...row, ...item }] })),
  ]) {
    payload = { ...valid, ...bad }
    await assert.rejects(client.read("usage", params), invalid)
  }
  const revised = { ...valid, scope: "project", days: 30, from: today - 29 * day }
  payload = revised
  assert.deepEqual(await client.read("usage", params, { scope: "project", days: "30" }), revised)
  const ordinary = new TeamClient(origin, team.id, session, { ...member, role: "member" }, true)
  t.after(() => ordinary.close(false))
  await assert.rejects(ordinary.read("usage", params, { scope: "project", days: "30" }), invalid)
})

test("an invitation response must identify the intended recipient and all selected grants", async t => {
  const data = {
    name: "Renée", code: access.issue("invite", team.id), id: access.opaqueId(), expires: Date.now() + 60000,
    grantCount: 1, memberRevision: 1, version: 2,
  }
  let response = data
  const receipt = { resourceId: data.id, operationId: access.opaqueId(), replayed: false }
  const origin = await endpoint(t, (_req, send) => send(200, response, receipt))
  const client = clientAt(t, origin)
  const initialGrants = { [thread.projectId]: { projectRevision: 1, ownerId: null, bits: 7 } }
  const body = { operationId: receipt.operationId, proof: key, name: " Rene\u0301e ", initialGrants }
  const send = () => client.write("invite", {}, body)
  assert.deepEqual(await send(), data)
  const invalid = error => error instanceof TeamError && error.message === "invalid_response"
  for (const changed of [{ grantCount: 0 }, { name: "Other" }, { grantCount: 2 }, { grantCount: undefined },
    { memberRevision: 2 }, { code: null }, { expires: null }, { code: null, expires: null }]) {
    response = { ...data, ...changed }
    await assert.rejects(send, invalid)
  }
  receipt.replayed = true
  assert.deepEqual(await send(), response)
  response = data
  await assert.rejects(send, invalid)
})

test("the invitation check cannot reject a project outside the selected set or speak for another login", async t => {
  const data = { memberId: member.id, invalid: [thread.projectId], version: 1 }
  let response = data
  const origin = await endpoint(t, (_req, send) => send(200, response))
  const client = clientAt(t, origin)
  const initialGrants = { [thread.projectId]: { projectRevision: 1, ownerId: member.id, bits: 1 } }
  const read = () => client.checkInvitation({ initialGrants }, signal)
  assert.deepEqual(await read(), data)
  for (const changed of [{ invalid: [thread.projectId, thread.projectId] },
    { invalid: [access.opaqueId()] }, { memberId: access.opaqueId() }]) {
    response = { ...data, ...changed }
    await assert.rejects(read, error => error instanceof TeamError && error.message === "invalid_response")
  }
})

test("an edited request holds one earlier draft with its exact schedule and operation until a deliberate settlement", () => {
  const client = new TeamClient("https://team.example", "one", "session", member, true)
  const drafts = client.drafts
  const key = thread.id, project = thread.projectId
  const base = { message: "Unsent", scheduled: true, due: "2034-11-01T01:30", occurrence: "selected", operationId: "old", submittedDue: 71674 }
  drafts.put(project, 1, key, { ...base, busy: true })
  const item = { threadId: key, id: access.opaqueId(), revision: 2, due: 1234, state: "rejected", own: true }
  assert.equal(drafts.revise(project, 1, item, "Rejected"), "busy")
  drafts.settle(key, "old", false)
  assert.equal(drafts.revise(project, 2, item, "Rejected"), "stale")
  assert.equal(drafts.revise(project, 1, { ...item, state: "running" }, "Running"), "stale")
  assert.equal(drafts.revise(project, 1, { ...item, own: false }, "Somebody else"), "stale")
  assert.equal(drafts.revise(project, 1, item, "Rejected"), "ready")
  assert.deepEqual(drafts.get(key), {
    scheduled: false, due: "", message: "Rejected",
    retry: { taskId: item.id, taskRevision: 2, held: true, wasScheduled: true, mayHaveRun: false },
  })
  drafts.put(project, 1, key, { ...drafts.get(key), message: "" })
  assert.equal(drafts.get(key).retry.held, true)
  drafts.put(project, 1, key, { ...drafts.get(key), message: "Edited" })
  assert.equal(drafts.revise(project, 1, item, "Original"), "ready")
  assert.equal(drafts.get(key).message, "Edited")
  assert.equal(drafts.revise(project, 1, { ...item, id: access.opaqueId() }, "Second"), "other")
  drafts.cancelRevision(key, "other")
  assert.equal(drafts.get(key).message, "Edited")
  drafts.cancelRevision(key, item.id)
  assert.deepEqual(drafts.get(key), { ...base, busy: false })
  drafts.revise(project, 1, item, "Original")
  drafts.put(project, 1, key, { ...drafts.get(key), operationId: "new", busy: true })
  drafts.cancelRevision(key, item.id)
  assert.equal(drafts.get(key).operationId, "new")
  drafts.settle(key, "old", true)
  assert.equal(drafts.get(key).operationId, "new")
  drafts.settle(key, "new", false)
  assert.equal(drafts.get(key).operationId, "new")
  drafts.settle(key, "new", true)
  assert.deepEqual(drafts.get(key), { ...base, busy: false, review: true })
  drafts.revise(project, 1, item, "Draft")
  drafts.prune(() => false)
  drafts.cancelRevision(key, item.id)
  assert.equal(drafts.get(key).message, "")
  client.close(false)
})

test("only definitive rejections free a draft to use a new operation ID", () => {
  for (const err of [new TypeError(), new TeamError("invalid_response"), new TeamError("slow_down", 429, true),
    new TeamError("unavailable", 503), new TeamError("invalid", 408)]) assert.equal(rejectedWrite(err), false)
  for (const err of [new TeamError("invalid"), new TeamError("past_due", 400), new TeamError("queue_full", 409)]) {
    assert.equal(rejectedWrite(err), true)
  }
})

test("the team client catches a key in shared text before any request, including truncated name fields", async t => {
  let posts = 0
  const origin = await endpoint(t, (_req, send) => {
    posts++
    send(400, { code: "invalid", retryable: false })
  })
  const client = clientAt(t, origin)
  const marker = "pts1." + "a".repeat(32) + "."
  const body = { operationId: access.opaqueId(), projectRevision: 1 }
  const guard = { version: 1, proof: key }
  for (const [operation, params, content] of [
    ["createThread", { projectId: thread.projectId }, { ...body, title: marker }],
    ["submitTask", { threadId: thread.id }, { ...body, message: "Before\n" + marker + "x".repeat(43) }],
    ["decideTask", { taskId: access.opaqueId() }, { ...body, taskRevision: 1, action: "reject", rejectionReason: marker }],
    ["invite", {}, { proof: key, operationId: body.operationId, name: marker }],
    ["registerProject", {}, { ...guard, name: "Lab", device: marker.toUpperCase() }],
  ]) {
    await assert.rejects(client.write(operation, params, content),
      error => error instanceof TeamError && error.message === "private_content" && rejectedWrite(error))
  }
  assert.equal(posts, 0)
  await assert.rejects(client.write("invite", {}, {
    proof: key, operationId: body.operationId, name: "Test",
  }), error => error.message === "invalid")
  assert.equal(posts, 1)
})

test("a reading window holds one page while a sparse live transcript rolls over for thousands of turns", () => {
  const all = Array.from({ length: 12000 }, (_, i) => message(1 + i * 17))
  const page = (start, end) => ({
    messages: all.slice(start, end), more: start > 0, thread, running: null, predecessor: all[start - 1]?.seq,
  })
  const initial = page(40, 80)
  const held = holdPage(initial)
  assert.equal(holdPage(page(0, 0)), undefined)
  assert.equal(visibleRows(undefined, initial).recent, initial.messages)
  assert.equal(visibleRows(held, initial).recent.length, 0)
  for (let i = 41; i <= all.length - 40; i++) {
    const tail = page(i, i + 40)
    const rows = visibleRows(held, tail)
    assert.equal(rows.first, initial.messages)
    assert.equal(rows.earlier, true)
    assert.equal(rows.gap, i > 80)
    assert.equal(rows.recent.length, Math.min(40, i - 40))
    assert.equal(rows.recent.at(-1), tail.messages.at(-1))
    assert(rows.first.at(-1).seq < rows.recent[0].seq)
  }
  const prior = addEarlierPage(held, page(0, 40))
  assert.equal(prior.more, false)
  const latest = page(160, 200)
  const extended = fillInterval(prior, all.slice(80, 120), all[199].seq)
  assert.equal(visibleRows(extended, latest).gap, true)
  const closed = fillInterval(extended, all.slice(120, 165), all[159].seq)
  const joined = visibleRows(closed, latest)
  assert.equal(joined.gap, false)
  assert.deepEqual([...joined.first, ...joined.recent], all.slice(0, 200))
  assert.equal(fillInterval(closed, all.slice(160, 165), all[159].seq), closed)
})

test("paging back from a search hit inside a sparse live page only reports real gaps", () => {
  const total = readingLimit.rows + 2 * limits.page
  const rows = Array.from({ length: total }, (_, i) => message(1 + i * 3))
  const page = end => ({
    thread, running: null, more: end > limits.page, messages: rows.slice(Math.max(0, end - limits.page), end),
  })
  const tail = page(total)
  // Opening the penultimate hit supplies its own successor. The search
  // page also contains the row immediately before the live page.
  let held = { ...holdPage(page(total - 1)), boundary: { older: rows.at(-2).seq, newer: rows.at(-1).seq } }
  while (held.more) {
    held = addEarlierPage(held, page(rows.indexOf(held.messages[0])), tail.messages[0].seq)
  }
  assert.equal(visibleRows(held, tail).gap, true)
  const missing = rows.slice(readingLimit.rows, -limits.page)
  assert.equal(missing.length, limits.page)
  const filled = fillInterval(held, missing, rows.at(-1).seq)
  const joined = visibleRows(filled, tail)
  assert.deepEqual([...joined.first, ...joined.recent], rows.slice(limits.page))
  assert.equal(joined.gap, false)
})

test("activity requests preserve ordered labels and reject rows outside the selected union", async t => {
  const requests = []
  const item = { seq: 37, created: 1700000000000, actor: null, action: "publish_files", version: 1,
    requestId: access.opaqueId(), target: access.opaqueId(), targetName: "Café", relatedMember: null }
  const origin = await endpoint(t, (req, send) => {
    requests.push(new URL(req.url, "http://127.0.0.1").searchParams)
    send(200, { items: [item], page })
  })
  const client = clientAt(t, origin)
  const read = query => client.read("audit", {}, query)
  assert.deepEqual((await read({ q: "Shared files", labels: ["login", "publish_files"] })).items, [item])
  assert.deepEqual(requests[0].getAll("labels"), ["login,publish_files"])
  assert.equal(requests[0].get("q"), "Shared files")
  for (const query of [{ labels: ["system"] }, { q: "cafe\u0301", labels: ["login"] },
    { q: item.requestId.toUpperCase() }, { q: item.target }]) {
    assert.deepEqual((await read(query)).items, [item])
  }
  for (const query of [{ labels: ["denied"] }, { q: access.opaqueId() }, { q: "other", labels: ["login"] }]) {
    await assert.rejects(read(query), { message: "invalid_response" })
  }
  const length = requests.length
  for (const labels of [["absent"], ["done", "done"], [], ["login,logout"], "login"]) {
    await assert.rejects(read({ labels }), error => error instanceof TeamError && error.message === "invalid" && error.status === 400)
  }
  assert.equal(requests.length, length)
})

test("manual paging keeps a bounded contiguous neighborhood and can walk back over both limits without skipping a row", () => {
  for (const [length, body] of [[1200, "note"], [180, "中".repeat(21845)], [70, "x".repeat(limits.responseBytes)]]) {
    const rows = Array.from({ length }, (_, i) => ({ ...message(1 + i * 11),
      ...(i % 2 ? { role: "assistant", body } : {}) }))
    const bytes = items => items.reduce((n, item) => n + Buffer.byteLength(item.body), 0)
    const at = item => (item.seq - 1) / 11
    function read(start, step) {
      const selected = []
      for (let i = start; i >= 0 && i < rows.length && selected.length < limits.page; i += step) {
        if (bytes(selected) + Buffer.byteLength(rows[i].body) > limits.historyBytes) break
        selected.push(rows[i])
      }
      const messages = step < 0 ? selected.reverse() : selected
      return { messages, more: messages[0] !== rows[0], thread, running: null }
    }
    const tail = read(length - 1, -1)
    const boundary = at(tail.messages[0])
    const seen = new Set(tail.messages)
    let held = holdPage(tail)
    const verify = () => {
      assert(held.messages.length <= readingLimit.rows && bytes(held.messages) <= readingLimit.bytes)
      const list = visibleRows(held, tail)
      const first = at(list.first[0]), last = at(list.first.at(-1))
      assert.deepEqual(list.first, rows.slice(first, last + 1))
      assert.equal(list.earlier, first > 0)
      assert.equal(list.gap, last + 1 < boundary)
      assert.deepEqual(list.recent, rows.slice(Math.max(last + 1, boundary)))
      for (const item of list.first) seen.add(item)
    }
    while (held.more) {
      const prior = held.messages[0]
      held = addEarlierPage(held, read(at(prior) - 1, -1))
      assert(held.messages.includes(prior))
      assert(at(held.messages[0]) < at(prior))
      verify()
    }
    assert.equal(seen.size, rows.length)
    assert(visibleRows(held, tail).gap)
    while (visibleRows(held, tail).gap) {
      const prior = held.messages.at(-1)
      held = fillInterval(held, read(at(prior) + 1, 1).messages, rows.at(-1).seq)
      assert(held.messages.includes(prior))
      assert(at(held.messages.at(-1)) > at(prior))
      verify()
    }
    assert(held.more)
  }
})

test("search uses a private request body, validates result scope and opens only a verified matching history row", async t => {
  const source = "A meeting with Camille"
  const row = { ...message(41), role: "assistant", author: "Pi", body: source }
  const { body: _body, ...identity } = row
  const hit = { ...identity, offset: 2, match: "meeting", units: source.length, prefix: "A ", suffix: " with Camille", newer: null }
  const good = {
    threadId: thread.id, projectId: thread.projectId, projectRevision: 1, upper: 41, page, items: [hit],
    scan: { first: 41, last: 41, count: 1, bytes: source.length },
  }
  const seen = []
  let result = good, target = row
  const origin = await endpoint(t, (req, send) => {
    seen.push([req.method, req.url, req.headers.referer])
    if (req.method === "POST") send(200, result)
    else send(200, { thread, running: null, items: [target], page })
  })
  const client = clientAt(t, origin)
  const read = term => client.searchMessages(thread.id, thread.projectId, { projectRevision: 1, term }, signal)
  assert.deepEqual(await read("MEETING"), good)
  const open = () => client.matchedPage(thread.id, thread.projectId, hit, signal)
  assert.deepEqual((await open()).messages, [row])
  const route = "/team/v2/threads/" + thread.id + "/messages"
  assert.deepEqual(seen, [["POST", route + "/search", undefined], ["GET", route + "?before=42", undefined]])
  const invalid = { message: "invalid_response" }
  for (const changes of [
    { threadId: access.opaqueId() }, { projectId: access.opaqueId() }, { projectRevision: 2 }, { upper: 43 },
    { items: [{ ...hit, newer: 42 }] }, { items: [{ ...hit, match: "opinion" }] }, { items: [{ ...hit, offset: 12 }] },
    { items: [hit, hit] }, { scan: { ...good.scan, bytes: 2 } },
    { items: [], scan: { first: null, last: null, count: 0, bytes: 0 }, upper: null, page: { previous: null, next: "cursor" } },
  ]) {
    result = { ...good, ...changes }
    await assert.rejects(read("MEETING"), invalid)
  }
  for (const changes of [
    { seq: 40 }, { taskId: access.opaqueId() }, { author: "Other" }, { body: "A meeting with Anabela" },
  ]) {
    target = { ...row, ...changes }
    await assert.rejects(open(), invalid)
  }
  const count = seen.length
  await assert.rejects(read("ptm1." + "9".repeat(32) + "."), { message: "private_content" })
  assert.equal(seen.length, count)
})

test("search actions stop on a match, a request or byte budget, and reject stale, repeated or non-advancing continuations", async () => {
  const scenario = (bytes, change = () => ({})) => {
    let requests = 0
    const mock = {
      async searchMessages(_threadId, _projectId, body) {
        requests++
        const n = requests
        assert.equal(body.cursor, n === 1 ? undefined : "p" + (n - 1))
        return {
          upper: 1000, scan: { first: 1001 - n, last: 1001 - n, count: 1, bytes },
          items: [], page: { previous: null, next: "p" + n }, ...change(n),
        }
      },
    }
    return {
      read: position => findMessages(mock, thread.id, thread.projectId, 1, "search", signal, position),
      requests: () => requests,
    }
  }
  for (const bytes of [1, limits.searchBytes]) {
    const task = scenario(bytes)
    const first = await task.read()
    const stopsAt = Math.min(searchBudget.requests, Math.floor(searchBudget.bytes / bytes))
    assert.equal(task.requests(), stopsAt)
    assert.equal(first.next.checked, stopsAt)
    const more = await task.read(first.next)
    assert.equal(more.checked, 2 * stopsAt)
    assert(more.next.before < first.next.before)
  }
  const hit = scenario(10, n => n === 3 ? { items: [{ seq: 998 }] } : {})
  assert.equal((await hit.read()).items.length, 1)
  assert.equal(hit.requests(), 3)
  for (const change of [{ upper: 1001 }, { scan: { first: 1000, last: 999, count: 2, bytes: 5 } },
    { page: { previous: null, next: "p1" } }]) {
    const broken = scenario(10, n => n === 2 ? change : {})
    await assert.rejects(broken.read(), { message: "invalid_response" })
    assert.equal(broken.requests(), 2)
  }
})

test("search deadline returns only confirmed progress and cancellation suppresses late matches", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const pending = Promise.withResolvers()
  const mock = {
    async searchMessages(_thread, _project, body, cancel) {
      if (!body.cursor) return {
        upper: 17, scan: { first: 17, last: 16, count: 2, bytes: 17 }, page: { previous: null, next: "continue" }, items: [],
      }
      pending.resolve()
      return new Promise((_, reject) => cancel.addEventListener("abort", () => reject(cancel.reason), { once: true }))
    },
  }
  const read = findMessages(mock, thread.id, thread.projectId, 1, "search", signal)
  await pending.promise
  t.mock.timers.tick(searchBudget.milliseconds)
  const partial = await read
  assert.equal(partial.next.cursor, "continue")
  assert.equal(partial.checked, 2)
  const controller = new AbortController()
  const late = Promise.withResolvers()
  const stalled = findMessages({ searchMessages: () => late.promise }, thread.id, thread.projectId, 1, "search", controller.signal)
  controller.abort()
  late.resolve({ items: [{ seq: 13 }] })
  await assert.rejects(stalled, { name: "AbortError" })
})

test("source context preserves exact UTF-16 offsets and complete expansion even beside surrogate pairs", () => {
  const phrase = "📖  本期"
  for (const [before, after] of [[0, 13], [0, 4000], [7000, 0], [3000, 4000]]) {
    const prefix = "📕".repeat(before) + " ", suffix = " " + "📗".repeat(after)
    const body = prefix + phrase + suffix
    const start = prefix.length, end = start + phrase.length
    const excerpt = sourceWindow(body, start, end)
    assert.equal(excerpt.expandable, before + after > 13)
    assert(excerpt.right - excerpt.left <= 4096 + phrase.length)
    assert(excerpt.left <= start && excerpt.right >= end)
    const visible = body.slice(excerpt.left, excerpt.right)
    assert(visible.isWellFormed() && visible.includes(phrase))
    const full = sourceWindow(body, start, end, true)
    assert.equal(body.slice(full.left, full.right), body)
  }
})

test("local draft status distinguishes pending receipts, failures and held revisions without notifying every row while typing", () => {
  const drafts = new TeamDrafts()
  const project = thread.projectId, path = thread.id
  const phase = () => drafts.status(project, 1, path)
  const put = patch => drafts.put(project, 1, path, { ...drafts.get(path), ...patch })
  const counts = (draft, sending, unconfirmed) => ({ draft, sending, unconfirmed })
  let changes = 0
  const skip = drafts.subscribeStatus(() => changes++)
  assert.deepEqual(drafts.counts(), counts(0, 0, 0))
  assert(put({ message: "First" }))
  assert.equal(phase(), "draft")
  const before = drafts.project(project, 1)
  for (let i = 0; i < 1000; i++) assert(put({ message: "Unsent " + i }))
  assert.equal(drafts.project(project, 1), before)
  assert.equal(changes, 1)
  assert.deepEqual(drafts.project(project, 2), counts(0, 0, 0))
  assert.equal(drafts.status(project, 2, path), undefined)
  assert.equal(drafts.status("another", 1, path), undefined)
  assert(put({ operationId: "first", busy: true }))
  assert.equal(phase(), "sending")
  assert.deepEqual(drafts.project(project, 1), counts(0, 1, 0))
  const issue = { message: "Cannot confirm delivery" }
  drafts.settle(path, "first", false, false, issue)
  assert.equal(phase(), "unconfirmed")
  assert.equal(drafts.get(path).problem, issue)
  const item = { id: "earlier", threadId: path, own: true, state: "rejected", due: null, revision: 2 }
  assert.equal(drafts.revise(project, 1, item, "Another attempt"), "ready")
  assert(drafts.heldReceipt(path))
  assert.equal(phase(), "unconfirmed")
  assert.deepEqual(drafts.counts(), counts(1, 0, 1))
  assert(put({ operationId: "second", busy: true }))
  assert.deepEqual(drafts.counts(), counts(0, 1, 1))
  drafts.settle(path, "second", true)
  assert.equal(drafts.get(path).operationId, "first")
  assert.equal(drafts.get(path).problem, issue)
  assert.equal(drafts.get(path).review, true)
  assert.equal(drafts.heldReceipt(path), false)
  assert.deepEqual(drafts.counts(), counts(0, 0, 1))
  const denied = { message: "Queue full", requestId: access.opaqueId() }
  drafts.settle(path, "first", false, true, denied)
  assert.equal(phase(), "failed")
  assert.deepEqual(drafts.counts(), counts(1, 0, 0))
  assert.equal(drafts.get(path).problem, denied)
  assert.equal(drafts.get(path).operationId, undefined)
  assert(put({ message: "Edited", problem: undefined }))
  assert.equal(phase(), "draft")
  drafts.prune(() => false)
  drafts.settle(path, "first", false, false, issue)
  assert.deepEqual(drafts.counts(), counts(0, 0, 0))
  assert.equal(drafts.get(path).problem, undefined)
  skip()
})

test("editor positions stay with their exact draft and do not notify text or status subscribers", () => {
  const drafts = new TeamDrafts()
  const initial = { message: "Original notes", scheduled: false, due: "" }
  drafts.put("project", 1, "a", initial)
  const position = { start: 1, end: 7, top: 60, direction: "backward" }
  let updates = 0
  drafts.subscribe(() => updates++)
  drafts.subscribeStatus(() => updates++)
  drafts.remember("a", initial, position)
  assert.equal(updates, 0)
  assert.equal(drafts.position("a"), position)
  assert.equal(drafts.position("b"), undefined)

  const item = { id: "job", threadId: "a", own: true, state: "rejected", due: null, revision: 1 }
  for (const submit of [false, true]) {
    assert.equal(drafts.revise("project", 1, item, initial.message), "ready")
    assert.equal(drafts.position("a"), undefined)
    drafts.remember("a", drafts.get("a"), { ...position, top: 20 })
    if (submit) {
      drafts.put("project", 1, "a", { ...drafts.get("a"), operationId: "retry", busy: true })
      drafts.settle("a", "retry", true)
    } else drafts.cancelRevision("a", item.id)
    assert.equal(drafts.position("a"), position)
  }
  drafts.put("project", 1, "a", { ...initial, message: "Different notes" })
  drafts.remember("a", initial, position)
  assert.equal(drafts.position("a"), undefined)
  drafts.remember("a", drafts.get("a"), position)
  drafts.prune(() => false)
  assert.equal(drafts.position("a"), undefined)
})

test("a full local draft store rejects only the new edit and still accepts receipts, shrinkage and pruning", () => {
  const drafts = new TeamDrafts()
  const put = (path, message, patch = {}) => drafts.put("local", 1, path, { scheduled: false, due: "", message, ...patch })
  const full = "a".repeat(draftLimits.messageUnits)
  const n = draftLimits.totalUnits / full.length
  for (let i = 0; i < n; i++) assert(put(String(i), full))
  const original = drafts.get("0")
  assert(!drafts.fits("0", full.length + 1))
  assert(!put("0", full + "x"))
  assert(!drafts.fits("another", 1))
  assert(!put("another", "x"))
  const item = { threadId: "0", own: true, id: "job", due: null, state: "failed", revision: 3 }
  assert.equal(drafts.revise("local", 1, item, "x"), "limit")
  assert.equal(drafts.get("0"), original)
  assert(put("0", full.slice(0, -1)))
  assert.equal(drafts.revise("local", 1, item, "x"), "ready")
  assert(!drafts.fits("0", 2))
  assert(!put("0", "xx", { retry: drafts.get("0").retry }))
  assert.equal(drafts.get("0").message, "x")
  drafts.cancelRevision("0", item.id)
  assert.equal(drafts.get("0").message, full.slice(0, -1))
  assert(put("another", "x", { busy: true, operationId: "queued" }))
  drafts.settle("another", "queued", true)
  assert.equal(drafts.get("another").message, "")
  drafts.prune(() => false)
  for (let i = 0; i < draftLimits.sessions; i++) assert(put(String(i), "draft"))
  assert(!put("overflow", "more"))
  assert(put("1", ""))
  assert(put("overflow", "more"))
  drafts.prune(() => false)
  assert.deepEqual(drafts.counts(), { draft: 0, sending: 0, unconfirmed: 0 })
})

test("draft cleanup uses only complete, current, unfiltered directories and never follows a late read into a new draft", async () => {
  const drafts = new TeamDrafts()
  const put = (project, path, revision = 1) =>
    drafts.put(project, revision, path, { scheduled: false, due: "", message: "Text for " + path })
  put("A", "before")
  put("B", "other")
  const page = { previous: null, next: null }
  const empty = { projectId: "A", items: [], page }
  function read(value, { unfiltered = true, signal = new AbortController().signal } = {}) {
    return drafts.directory({ key: "directory", read: () => value }, unfiltered).read(signal)
  }
  for (const cursor of ["next", "previous"]) {
    await read({ ...empty, items: [{ id: "separate" }], page: { ...page, [cursor]: "another page" } })
  }
  await read(empty, { unfiltered: false })
  await read({ page, items: [] }, { unfiltered: false })
  assert.equal(drafts.counts().draft, 2)
  const stop = new AbortController()
  const aborted = read(empty, { signal: stop.signal })
  stop.abort()
  await aborted
  assert.equal(drafts.counts().draft, 2)
  const pending = Promise.withResolvers()
  const inFlight = read(pending.promise)
  put("A", "later")
  pending.resolve(empty)
  await inFlight
  assert.equal(drafts.get("before").message, "")
  assert.equal(drafts.get("later").message, "Text for later")
  assert.equal(drafts.get("other").message, "Text for other")
  const stale = read({ page, items: [{ id: "A", bits: 3, revision: 1 }] })
  put("B", "other", 2)
  await stale
  assert.equal(drafts.counts().draft, 2)
  await read({ page, items: [{ id: "A", bits: 1, revision: 1 }, { id: "B", bits: 3, revision: 2 }] })
  assert.equal(drafts.get("later").message, "")
  assert.equal(drafts.get("other").message, "Text for other")
  await read({ page, items: [{ id: "B", bits: 3, revision: 3 }] })
  assert.equal(drafts.counts().draft, 0)
})

test("a member edit confirms the exact target and outcome, and a grant alone never returns a new invitation", async t => {
  let count = 0, payload
  const origin = await endpoint(t, (_req, send) => { count++; send(200, payload) })
  const client = clientAt(t, origin)
  const id = access.opaqueId()
  const edit = body => client.write("editMember", { memberId: id }, body)
  const observed = { proof: key, memberRevision: 5, impact: { revision: 8, queued: 0, running: 0 } }
  const change = { projectRevision: 1, ownerId: member.id, before: 0, bits: 7 }
  const grants = { [thread.projectId]: change }
  const grant = { ...observed, grants }
  const account = { ...observed, account: { version: 11, active: true, role: "member" } }
  const released = { id, memberRevision: 6, version: 12, changed: true, invitation: null }
  const invitation = {
    id, name: "Member", code: access.issue("invite", team.id), expires: Date.now() + 30000, grantCount: 0,
    version: 12, memberRevision: 6,
  }
  const invalid = err => err instanceof TeamError && err.message === "invalid_response"
  const unchanged = { ...released, memberRevision: 5, changed: false }
  for (const body of [observed, { ...observed, grants: {} }, { ...grant, version: 11 }]) {
    await assert.rejects(edit(body), { message: "invalid" })
  }
  assert.equal(count, 0)
  for (const bad of [{ ...released, id: member.id }, { ...released, memberRevision: 5 }, unchanged, { ...released, invitation }]) {
    payload = bad
    await assert.rejects(edit(grant), invalid)
  }
  payload = { ...released, version: 15 }
  assert.equal((await edit(grant)).version, 15)
  await assert.rejects(edit(account), invalid)
  payload = { ...released, invitation }
  assert.equal((await edit(account)).invitation.id, id)
  await assert.rejects(edit({ ...observed, account: { ...account.account, active: false } }), invalid)
  payload = unchanged
  const same = { ...observed, grants: { [thread.projectId]: { ...change, bits: 0 } } }
  assert.equal((await edit(same)).changed, false)
  payload = released
  await assert.rejects(edit(same), invalid)
})

test("device setup commands use only canonical origins and opaque registration identifiers", () => {
  const id = thread.projectId
  for (const server of ["http://127.0.0.1:8443", "http://[::1]", "https://team.example"]) {
    assert.equal(hostSetupCommand(server, id, 4),
      'npm run team -- enroll --server "' + server + '" --host-dir "$HOME/.pi-remote-team-hosts/' + id + '-4"')
  }
  for (const address of ["https://localhost/path", "https://example.org?team=1", "http://example.org",
    "https://$HOME", 'https://host";echo', 'https://thing.example&&other', "https://" + access.issue("enrollment", team.id)]) {
    assert.equal(hostSetupCommand(address, id, 2), "")
  }
  for (const value of ["short", id + "/unsafe", "$(anything)", key]) assert.equal(hostSetupCommand("https://test", value, 2), "")
  for (const version of [0, -1, "8"]) assert.equal(hostSetupCommand("https://test", id, version), "")
})

test("registration replies and single-device views are bound to the authenticated administrator and exact issuance", async t => {
  let payload
  const origin = await endpoint(t, (_req, send) => send(200, payload))
  const app = clientAt(t, origin)
  const projectId = thread.projectId
  const name = "Board", device = "Desk"
  const code = access.issue("enrollment", team.id)
  const ticket = { id: projectId, name, device, version: 9, projectRevision: 1, code, expires: Date.now() + 60000 }
  const submit = () => app.write("registerProject", {}, { name, device, version: 8, proof: key })
  const invalid = err => err instanceof TeamError && err.message === "invalid_response"
  payload = ticket
  assert.equal((await submit()).id, projectId)
  for (const change of [
    { name: "Other" }, { device: "Other" }, { projectRevision: 2 }, { version: 8 },
    { code: access.issue("invite", team.id) }, { code: access.issue("enrollment", access.opaqueId()) },
  ]) {
    payload = { ...ticket, ...change }
    await assert.rejects(submit(), invalid)
  }
  const params = { projectId }
  const guard = { projectRevision: 1, version: 8, proof: key }
  payload = ticket
  assert.equal((await app.write("renewProject", params, guard)).version, 9)
  await assert.rejects(app.write("replaceHost", params, guard), invalid)
  payload = { ...ticket, projectRevision: 2 }
  await assert.rejects(app.write("renewProject", params, guard), invalid)
  assert.equal((await app.write("replaceHost", params, guard)).projectRevision, 2)
  const project = { id: projectId, name, device, revision: 1, enrolled: false, expires: ticket.expires, approval: false,
    online: false, owner: null, reviewers: null }
  const view = { project, asOf: Date.now(), version: 9, enrollmentVersion: 9, memberId: member.id, bits: 0 }
  payload = view
  assert.deepEqual(await app.read("device", params), view)
  for (const change of [
    { asOf: undefined }, { asOf: ticket.expires }, { asOf: ticket.expires + 1 },
    { enrollmentVersion: 12 }, { memberId: access.opaqueId() }, { bits: 1 }, { code }, { project: { ...project, online: true } },
    { project: { ...project, id: access.opaqueId() } }, { project: { ...project, enrolled: true } },
    { project: { ...project, enrolled: true, expires: null }, bits: 4 },
  ]) {
    payload = { ...view, ...change }
    await assert.rejects(app.read("device", params), invalid)
  }
  payload = view
  const ordinary = new TeamClient(origin, team.id, session, { ...member, role: "member" }, true)
  t.after(() => ordinary.close(false))
  await assert.rejects(ordinary.read("device", params), invalid)
})

test("pending edits preserve the exact scheduled instant and isolate an earlier draft and any uncertain receipt", () => {
  const client = new TeamClient("https://team.example", "one", "session", member, true)
  const drafts = client.drafts
  const path = thread.id, project = thread.projectId
  const previous = { message: "Private draft", scheduled: false, due: "" }
  const item = { id: access.opaqueId(), threadId: path, own: true, state: "queued", revision: 2, due: 2_000_000_001_237 }
  drafts.put(project, 1, path, previous)
  assert.equal(drafts.revise(project, 1, { ...item, own: false }, "Other member"), "stale")
  assert.equal(drafts.revise(project, 1, item, "Scheduled"), "ready")
  assert.equal(drafts.get(path).retry.replacePending, "queued")
  assert.equal(drafts.get(path).originalDue, item.due)
  assert.equal(drafts.get(path).scheduled, true)
  drafts.put(project, 1, path, { ...drafts.get(path), message: "Edited" })
  assert.equal(drafts.revise(project, 1, { ...item, revision: 3 }, "Updated elsewhere"), "other")
  assert.equal(drafts.get(path).message, "Edited")
  drafts.cancelRevision(path, item.id)
  assert.deepEqual(drafts.get(path), previous)
  assert.equal(drafts.revise(project, 1, { ...item, state: "approval", due: null }, "Review"), "ready")
  assert.equal(drafts.get(path).retry.replacePending, "approval")
  drafts.put(project, 1, path, { ...drafts.get(path), busy: true, operationId: "replace" })
  drafts.settle(path, "replace", false)
  assert.equal(drafts.get(path).operationId, "replace")
  assert.equal(drafts.get(path).retry.taskRevision, 2)
  drafts.settle(path, "replace", true)
  assert.deepEqual(drafts.get(path), { ...previous, review: true })
  client.close(false)
})

test("a pending replacement receipt cannot name the original task as the newly created one", async t => {
  const taskId = access.opaqueId(), operationId = access.opaqueId()
  const origin = await endpoint(t, (_req, send) => send(200, { id: taskId, state: "queued", revision: 1 },
    { operationId, resourceId: taskId, replayed: false }))
  const client = clientAt(t, origin)
  await assert.rejects(client.write("submitTask", { threadId: thread.id }, {
    operationId, projectRevision: 1, message: "Changed", replacePending: { taskId, taskRevision: 1 },
  }), error => error instanceof TeamError && error.message === "invalid_response")
})

test("only administrators can consume a consistent team status snapshot", async t => {
  const ready = { state: "ready", lastSuccessAgoMs: 600, recoveredAgoMs: 700 }
  const delayed = { state: "delayed", failures: 1, delayMs: 10, lastSuccessAgoMs: 100 }
  const valid = {
    asOf: Date.now(), uptimeMs: 4000, viewers: 10, workers: 7, running: 3, pendingInterruptions: 1,
    viewerResets: 1, lastResetAgoMs: 700, expiry: ready, recovery: delayed,
  }
  let payload = valid
  const origin = await endpoint(t, (_req, send) => send(200, payload))
  const client = clientAt(t, origin)
  const invalid = error => error instanceof TeamError && error.message === "invalid_response"
  assert.deepEqual(await client.read("serviceStatus", {}), valid)
  for (const bad of [
    { viewers: 250 }, { running: 8 }, { workers: -1 }, { projectId: thread.projectId },
    { expiry: { ...ready, lastSuccessAgoMs: 750 } }, { expiry: { ...ready, recoveredAgoMs: 4100 } },
    { recovery: { ...delayed, delayMs: 101 } }, { recovery: { ...delayed, failures: 0 } },
    { recovery: { ...delayed, lastSuccessAgoMs: 4001 } }, { viewerResets: 0 }, { lastResetAgoMs: null },
  ]) {
    payload = { ...valid, ...bad }
    await assert.rejects(client.read("serviceStatus", {}), invalid)
  }
  payload = valid
  const reader = new TeamClient(origin, team.id, session, { ...member, role: "member" }, true)
  t.after(() => reader.close(false))
  await assert.rejects(reader.read("serviceStatus", {}), invalid)
})
