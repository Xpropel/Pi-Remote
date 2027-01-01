// Local, disposable data. No existing team profile, external model or network
// endpoint is accepted. This is a measurement lab, not a timing gate for CI.
import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { parseArgs } from "node:util"
import { WebSocket } from "ws"
import { fixture, service } from "../helpers/team.js"
import { openTeam } from "../../team/database.js"
import { TeamStore } from "../../team/jobs.js"
import { TeamLive } from "../../team/live.js"
import { dimensions, populate, stamp } from "./team-data.mjs"
import { issue, opaqueId } from "../../team/access.js"
import { limits } from "../../team/protocol/models.mjs"

const { values } = parseArgs({ options: { rounds: { type: "string", default: "3" } } })
const rounds = Number(values.rounds)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)
const tidy = []
const t = { after: operation => tidy.push(operation) }
const size = value => Buffer.byteLength(JSON.stringify(value))
const write = () => ({ operationId: opaqueId(), projectRevision: 1 })

function sample(count, fn) {
  const observations = []
  for (let i = -5; i < count; i++) {
    const then = performance.now()
    fn()
    if (i >= 0) observations.push(performance.now() - then)
  }
  observations.sort((a, b) => a - b)
  const percentile = fraction => Number(observations[Math.floor(observations.length * fraction)].toFixed(4))
  return { samples: count, p50Ms: percentile(0.5), p95Ms: percentile(0.95) }
}

function seed(profile) {
  const db = openTeam(profile.dir)
  try {
    const store = new TeamStore(db)
    const owner = store.session(store.login({ key: profile.first.key }).session)
    const guard = () => ({ proof: profile.first.key, version: db.team().version })
    const workspace = name => {
      const p = store.propose(owner, { ...guard(), device: "Device", name })
      const key = issue("host", profile.first.id)
      store.enroll({
        projectId: p.id, code: p.code, hostKey: key, files: [], approval: false, grantOwner: true,
      })
      const thread = store.start(owner, p.id, { ...write(), title: "Trial" })
      return { key, projectId: p.id, threadId: thread.id }
    }
    const shared = workspace("Workspace")
    const busy = workspace("Busy")
    const readers = []
    for (let i = 0; i < dimensions.viewers; i++) {
      const name = "Viewer " + i
      const invite = store.invite(owner, { proof: profile.first.key, operationId: opaqueId(), name })
      const { key } = store.join({ name, code: invite.code })
      store.login({ key })
      const { member } = store.grant(owner, invite.id, shared.projectId)
      store.edit(owner, invite.id, {
        proof: profile.first.key, memberRevision: member.revision, impact: member.impact,
        grants: { [shared.projectId]: { projectRevision: 1, ownerId: owner.id, before: 0, bits: 1 } },
      })
      readers.push(key)
    }
    populate(db, busy.projectId, busy.threadId)
    const worker = store.host(busy.key)
    assert.equal(store.candidate(worker).id, stamp(500000))
    const measurements = {
      scheduler: sample(150, () => store.candidate(worker)),
      directory: sample(30, () => store.members(owner)),
      directoryDataBytes: size(store.members(owner)),
    }
    return { readers, shared, busy, measurements }
  } finally { db.close() }
}

async function stream(f, shared, worker, viewers) {
  const { fragments } = dimensions
  const { id: taskId } = await f.owner.submit(shared.threadId, { message: "Compute" })
  assert.equal((await worker.wait("offer")).taskId, taskId)
  worker.send({ type: "claim", taskId })
  await worker.wait("run")
  const text = "答😊", expected = text.repeat(fragments - 1) + "END"
  const started = performance.now()
  const consumed = Promise.all(viewers.map(async viewer => {
    let received = "", frames = 0
    while (!received.endsWith("END")) {
      const frame = await viewer.wait("progress")
      assert.equal(frame.taskId, taskId)
      assert.equal(frame.offset, Buffer.byteLength(received))
      received += frame.text
      frames++
    }
    assert.equal(received, expected)
    return frames
  }))
  for (let i = 0; i < fragments; i++) {
    worker.send({ type: "progress", taskId, offset: i * Buffer.byteLength(text), text: i === fragments - 1 ? "END" : text })
  }
  const counts = await consumed
  const elapsedMs = Number((performance.now() - started).toFixed(2))
  worker.send({ type: "result", taskId, state: "done", text: "Committed" })
  assert.equal((await worker.wait("settled")).disposition, "committed")
  assert.equal((await f.owner.history(shared.threadId)).items.at(-1).body, "Committed")
  return { bodyBytes: Buffer.byteLength(expected), deliveredFrames: counts.reduce((a, b) => a + b, 0), elapsedMs }
}

async function broadcast(f, shared, worker, viewers, readers) {
  // Independent logins and watch numbers force per-recipient sequence
  // handling, even when all viewers have read the same prefix.
  const clients = [...viewers]
  while (clients.length < 64) {
    const key = readers[clients.length % readers.length]
    const viewer = await f.connect((await f.login(key)).session)
    await viewer.watch(shared.projectId, shared.threadId)
    clients.push(viewer)
  }
  for (const [i, client] of clients.entries()) {
    for (let j = 0; j < i % 8; j++) await client.watch(shared.projectId, shared.threadId)
  }
  const text = "💬".repeat(limits.responseBytes / 4)
  const milliseconds = n => Number(n.toFixed(2))
  const samples = []
  // Only this disposable service runs in this process. Time its synchronous
  // flush separately from WebSocket delivery and the 64 receiving clients.
  const original = TeamLive.prototype.flush
  const send = WebSocket.prototype.send
  const spans = []
  let packets, encodedBytes, copies
  // Count immutable server buffers only during the synchronous flush.
  // Weak references keep the sampler from extending their lifetimes.
  WebSocket.prototype.send = function (data, ...rest) {
    if (packets && Buffer.isBuffer(data) && !packets.has(data)) {
      packets.add(data)
      encodedBytes += data.length
      copies++
    }
    return send.call(this, data, ...rest)
  }
  TeamLive.prototype.flush = function (...args) {
    packets = new WeakSet()
    encodedBytes = copies = 0
    const then = performance.now()
    try { return original.apply(this, args) }
    finally {
      spans.push(performance.now() - then)
      packets = null
    }
  }
  try {
    for (let round = -1; round < rounds; round++) {
      const { id: taskId } = await f.owner.submit(shared.threadId, { message: "One large update" })
      assert.equal((await worker.wait("offer")).taskId, taskId)
      worker.send({ type: "claim", taskId })
      await worker.wait("run")
      spans.length = 0
      const pending = Promise.all(clients.map(viewer => viewer.wait("progress")))
      const start = performance.now(), cpu = process.cpuUsage()
      worker.send({ type: "progress", taskId, offset: 0, text })
      const frames = await pending
      const elapsed = performance.now() - start, usage = process.cpuUsage(cpu)
      assert.equal(spans.length, 1)
      for (const [i, frame] of frames.entries()) {
        assert.equal(frame.taskId, taskId)
        assert.equal(frame.offset, 0)
        assert.equal(frame.watchId, 1 + i % 8)
        assert(frame.text === text)
      }
      const sequences = new Set(frames.map(frame => frame.seq + ":" + frame.watchId)).size
      assert(sequences >= 8)
      assert.equal(copies, 1, "the large UTF-8 body is encoded only once")
      assert(encodedBytes >= Buffer.byteLength(text) && encodedBytes < Buffer.byteLength(text) + 1024)
      worker.send({ type: "result", taskId, state: "done", text: "Complete" })
      assert.equal((await worker.wait("settled")).disposition, "committed")
      if (round >= 0) samples.push({
        sequences, copies, encodedBytes, flushMs: milliseconds(spans[0]), elapsedMs: milliseconds(elapsed), processCpuMs: milliseconds((usage.user + usage.system) / 1000),
      })
    }
    return { viewers: clients.length, bodyBytes: Buffer.byteLength(text), samples }
  } finally {
    TeamLive.prototype.flush = original
    WebSocket.prototype.send = send
  }
}

try {
  const profile = fixture(t)
  const { shared, busy, readers, measurements } = seed(profile)
  const f = await service(t, profile)
  const viewers = []
  for (const key of readers) {
    const viewer = await f.connect((await f.login(key)).session)
    const ack = await viewer.watch(shared.projectId, shared.threadId)
    assert(ack.available)
    viewers.push(viewer)
  }
  const worker = await f.connect(shared.key, true)
  const streams = []
  for (let i = 0; i < rounds; i++) streams.push(await stream(f, shared, worker, viewers))
  const directory = await f.owner.exchange("admin/members")
  assert.equal(directory.data.items.length, limits.page)
  const body = "private ".padEnd(limits.promptBytes, "x")
  for (let i = 0; i < limits.page; i++) await f.owner.submit(busy.threadId, { message: body })
  const list = await f.owner.exchange("projects/" + busy.projectId + "/tasks/active")
  assert.equal(list.data.items.length, limits.page)
  assert(list.data.items.every(row => row.promptBytes === limits.promptBytes && row.preview.length === limits.taskPreviewBytes))
  const large = await broadcast(f, shared, worker, viewers, readers)
  const report = {
    node: process.version, dimensions, ...measurements, directoryResponseBytes: size(directory), streams, broadcast: large,
    taskList: { fullBodyBytes: limits.promptBytes * limits.page, dataBytes: size(list.data), responseBytes: size(list) },
  }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n")
} finally {
  for (const close of tidy) await close()
}
