import { issuePairing } from "../helpers/device-admin.cjs";
// node test/labs/attach-catalog.mjs [rows=30000] [projects=16] [older v5 checkout]
// Rows 256–100000 and projects 1–min(rows, 500). Creates a temporary home
// with synthetic Pi logs, real pairing, a loopback relay and two viewers.
// The optional comparison runs the older host against the same relay code.
// One JSON line per phase. Only application payloads are counted on the wire.
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { setTimeout as pause } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const file = fileURLToPath(import.meta.url)
const here = path.resolve(path.dirname(file), "../..")
const load = createRequire(path.join(here, "package.json"))
const { join } = path
const now = () => performance.now()
const round = value => Math.round(value * 10) / 10
const elapsedCpu = start => {
  const { user, system } = process.cpuUsage(start)
  return round((user + system) / 1000)
}
const json = value => JSON.stringify(value) + "\n"
const idOf = n => "log-" + String(n).padStart(6, "0")
const directory = dir => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir }
const timeout = 120000

function seed(root, rows, projects) {
  const { encodeCwdDir } = load("./deploy/lib/attach-launch.cjs")
  const profile = directory(join(root, "profile"))
  const roots = Array.from({ length: projects }, (_, i) => directory(join(root, "project-" + i)))
  const dirs = roots.map(cwd => directory(join(profile, "sessions", encodeCwdDir(cwd, process.platform))))
  const sample = []
  const timestamp = Date.now() - 60000
  const content = (id, parentId, role, text) => json({
    type: "message", id, parentId, message: { role, timestamp, content: [{ type: "text", text }] },
  })
  const messages = content("q", null, "user", "Review the sample 示例") +
    content("a", "q", "assistant", "A synthetic reply")
  for (let i = 0; i < rows; i++) {
    const dir = i % projects
    const item = join(dirs[dir], "2026-01-01T12-00-00-000Z_" + idOf(i) + ".jsonl")
    fs.writeFileSync(item, json({ type: "session", version: 3, cwd: roots[dir], id: idOf(i) }) + messages, { mode: 0o600 })
    if (i <= 16) sample.push(item)
  }
  return { profile, roots, sample }
}

async function host(home, target) {
  const { profile, roots, sample } = JSON.parse(fs.readFileSync(join(home, "fixture.json")))
  const hostLib = createRequire(join(target, "package.json"))
  const { AttachController, loadConfig, loadDeviceKeys } = hostLib("./deploy/attach.cjs")
  const WS = hostLib("ws")
  const env = { ...process.env, PI_CODING_AGENT_DIR: profile }
  const { relay, accountId, deviceId } = loadConfig(join(home, ".env"), env)
  const keyFilePath = join(home, "pi-remote-device.key.json")
  let stats, start
  class Wire extends WS {
    constructor(...args) {
      super(...args)
      this.on("message", raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "session_manifest_applied") {
          stats.acks++
          if (!frame.ok) stats.rejected++
        }
      })
    }
    send(raw, ...args) {
      if (typeof raw === "string" && raw.startsWith('{"type":"session_')) {
        const frame = JSON.parse(raw)
        if (frame.type === "session_manifest" || frame.type === "session_catalog_check" || frame.type === "session_catalog_patch") {
          if (!stats.frames++) stats.firstFrameMs = round(now() - start)
          stats.bytes += Buffer.byteLength(raw)
          stats.uploaded += frame.sessions?.length ?? 0
          stats.replaced += frame.replacements?.length ?? 0
          if (frame.type === "session_catalog_check") stats.checks++
        }
      }
      return super.send(raw, ...args)
    }
  }
  const ctl = new AttachController({
    env, accountId, deviceId, relay, deviceName: "Catalog test", keyFilePath, deviceKeys: loadDeviceKeys(keyFilePath),
    agentDir: profile, exitHome: home, projects: roots, launcher: "hidden", sessionAccess: "all",
    attachFile: join(home, "window.json"), WebSocketImpl: Wire, libraryRescanMs: 300000,
    writeOut() {}, exit() {}, status: false,
  })
  const append = n => fs.appendFileSync(sample[n], json({
    type: "message", id: "b", parentId: "a",
    message: { role: "user", content: "New sample entry", timestamp: Date.now() },
  }))
  const lag = monitorEventLoopDelay({ resolution: 5 })
  process.on("disconnect", () => ctl.shutdown())
  process.on("message", async phase => {
    stats = { frames: 0, bytes: 0, uploaded: 0, replaced: 0, checks: 0, acks: 0, rejected: 0 }
    const generation = ctl.manifestBatch?.generation
    lag.reset()
    lag.enable()
    const cpu = process.cpuUsage()
    start = now()
    if (phase === "cold") ctl.connect()
    if (phase === "full") await ctl.publishLibrary()
    if (phase === "edit") { append(0); await ctl.publishLibrary() }
    if (phase === "active") {
      for (let n = 1; n <= 16; n++) {
        append(n)
        ctl.handleMessage({ type: "session_changed", deviceId, sessionId: idOf(n) })
      }
    }
    if (phase === "reconnect") {
      ctl.backoff = 30
      ctl.ws.terminate()
    }
    while (!ctl.authed || ctl.librarySequence < 2 || ctl.libraryTimer || ctl.libraryScan || ctl.libraryRequest ||
           (phase === "reconnect" && generation === ctl.manifestBatch?.generation)) {
      if (now() - start > timeout) throw new Error("Catalog did not settle")
      await pause(5)
    }
    lag.disable()
    process.send({
      ...stats, hostMs: round(now() - start), hostCpuMs: elapsedCpu(cpu),
      hostGapMaxMs: round(lag.max / 1e6), hostGap99Ms: round(lag.percentile(99) / 1e6),
      hostRssMiB: round(process.memoryUsage().rss / 1048576),
      confirmed: ctl.publishedSessions.size, presence: !!ctl.catalogBaseline?.presence,
    })
  })
}

async function viewer(relay) {
  const WS = load("ws")
  const ws = new WS("ws://127.0.0.1:" + relay.viewerPort + "/", { perMessageDeflate: false })
  const pending = new Map()
  ws.on("error", () => { for (const fail of pending.values()) fail({ code: "socket_error" }) })
  ws.on("message", raw => {
    const msg = JSON.parse(String(raw))
    pending.get(msg.type === "auth_result" ? "auth" : msg.id)?.(msg)
  })
  const request = frame => new Promise((resolve, reject) => {
    const id = frame.id || "auth"
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Viewer request timed out")) }, 15000)
    pending.set(id, msg => {
      clearTimeout(timer)
      pending.delete(id)
      if (!msg.ok) reject(new Error("Viewer request failed " + (msg.code || msg.error?.code)))
      else resolve(msg.data)
    })
    ws.send(JSON.stringify(frame))
  })
  await once(ws, "open")
  try {
    await request({ type: "auth", role: "viewer", token: relay.cfg.viewerToken, proto: 5, caps: ["err.v5", "room.delta"] })
    const query = (op, params) => request({ type: "query", id: randomUUID(), op, params })
    return { request, query, close: () => ws.terminate() }
  } catch (err) { ws.terminate(); throw err }
}

async function run(root, target, label, rows, projects) {
  const home = directory(join(root, label))
  const fixture = seed(root, rows, projects)
  fs.writeFileSync(join(home, "fixture.json"), json(fixture))
  const { startRelay } = load("./relay/server.js")
  const { pairMain, loadConfig } = load("./deploy/attach.cjs")
  const token = () => randomBytes(32).toString("hex")
  const relay = await startRelay({
    dataDir: join(home, "rooms"), accountsDir: join(home, "accounts"), quiet: true,
    viewerHost: "127.0.0.1", localHost: "127.0.0.1", viewerPort: 0, localPort: 0,
    adminToken: token(), viewerToken: token(), localToken: token(), exitOnListenError: false,
  })
  const viewers = []
  let child
  try {
    viewers.push(await viewer(relay))
    viewers.push(await viewer(relay))
    const [admin, other] = viewers
    const { code } = await admin.request(issuePairing(relay, randomUUID(), relay.cfg.adminToken, { name: "Catalog test" }))
    const envFile = join(home, ".env")
    const env = {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, LANG: "C.UTF-8", TMPDIR: home, TEMP: home, TMP: home,
      PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", DO_NOT_TRACK: "1",
    }
    const paired = await pairMain({ relay: "ws://127.0.0.1:" + relay.localPort, pair: code }, envFile,
      { env, WebSocketImpl: load("ws"), writeOut() {}, writeErr() {}, timeoutMs: 5000 })
    assert.equal(paired, 0)
    const { deviceId } = loadConfig(envFile, env)
    child = fork(file, ["--host", home, target], { env, cwd: home, execArgv: [] })
    const measure = async phase => {
      const abort = new AbortController()
      const stop = () => abort.abort(new Error("Host stopped before completing " + phase))
      const guard = setTimeout(stop, timeout + 5000)
      child.once("exit", stop)
      try {
        const response = once(child, "message", { signal: abort.signal })
        child.send(phase)
        return (await response)[0]
      } finally {
        clearTimeout(guard)
        child.off("exit", stop)
      }
    }
    let scope, previous
    for (const phase of ["cold", "full", "edit", "active", "reconnect"]) {
      const cpu = process.cpuUsage()
      const concurrentRead = async () => {
        if (!scope || phase === "reconnect") return
        await pause(10)
        const start = now()
        await Promise.all([
          admin.query("sessions.list", { ...scope, limit: 30 }),
          other.query("sessions.get", { ...scope, sessionId: idOf(0) }),
        ])
        return round(now() - start)
      }
      const [result, viewerMs] = await Promise.all([measure(phase), concurrentRead()])
      const relayCpuMs = elapsedCpu(cpu)
      const roster = await admin.query("roster.get", {})
      scope = { deviceId, accessRevision: roster.devices.find(d => d.id === deviceId)?.accessRevision }
      assert.ok(scope.accessRevision)
      const page = await other.query("sessions.list", { ...scope, limit: 10 })
      const { session } = await admin.query("sessions.get", { ...scope, sessionId: idOf(0) })
      assert.equal(page.total, rows)
      assert.equal(session.firstMessage?.enc, 1)
      assert.equal(session.messageCount, phase === "cold" || phase === "full" ? 2 : 3)
      if (previous) {
        assert.equal(previous.fileRevision === session.fileRevision, phase !== "edit")
        assert.equal(previous.revision === page.revision, phase === "full" || phase === "reconnect")
      }
      previous = { revision: page.revision, fileRevision: session.fileRevision }
      assert.equal(result.confirmed, rows)
      assert.equal(result.rejected, 0)
      if (label === "current") {
        if (phase === "full" || phase === "reconnect") assert.equal(result.checks, 1)
        if (phase === "edit" || phase === "active") assert.equal(result.replaced, phase === "edit" ? 1 : 16)
        assert.equal(result.uploaded, phase === "cold" ? rows : 0)
      }
      console.log(JSON.stringify({ label, rows, projects, phase, ...result, relayCpuMs, viewerMs }))
    }
  } finally {
    if (child?.connected) {
      const ended = once(child, "exit")
      child.disconnect()
      const guard = setTimeout(() => child.kill("SIGKILL"), 3000)
      await ended
      clearTimeout(guard)
    }
    for (const client of viewers) client.close()
    await relay.close()
  }
}

if (process.send && process.argv[2] === "--host") {
  await host(process.argv[3], process.argv[4])
} else {
  const rows = Number(process.argv[2] || 30000)
  const projects = Number(process.argv[3] || 16)
  assert.ok(Number.isSafeInteger(rows) && rows >= 256 && rows <= 100000, "rows must be 256–100000")
  assert.ok(Number.isSafeInteger(projects) && projects >= 1 && projects <= Math.min(rows, 500), "invalid project count")
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "pi-catalog-")))
  for (const key of Object.keys(process.env)) if (/^PI_(REMOTE|CODING_AGENT)_/.test(key)) delete process.env[key]
  Object.assign(process.env, { HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root, PI_OFFLINE: "1" })
  try {
    if (process.argv[4]) await run(root, path.resolve(process.argv[4]), "earlier", rows, projects)
    await run(root, here, "current", rows, projects)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
}
