// Local safety guard for deploy/attach.cjs (Round 1 incident patch):
// 1. env source is explicitly configurable (--env > ATTACH_ENV_FILE > default root .env, with a risk notice by default)
// 2. Non-local relay without --allow-remote -> exit before startup; 3. This file verifies only pure functions / static CLI behavior without real connections.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"

const require = createRequire(import.meta.url)
const attach = require("../deploy/attach.cjs")
const ROOT = path.resolve(import.meta.dirname, "..")

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-"))

test("isLocalRelayHost: accepts only localhost / 127.0.0.0/8 / ::1", () => {
  for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.8.9.10", "::1", "[::1]", " 127.0.0.1 "]) {
    assert.equal(attach.isLocalRelayHost(host), true, host)
  }
  for (const host of ["relay.prod.example", "10.0.0.5", "192.168.1.2", "0.0.0.0", "localhost.evil.com", "", null, "128.0.0.1"]) {
    assert.equal(attach.isLocalRelayHost(host), false, String(host))
  }
})

test("relayHostOf: parses ws/wss and returns null for invalid URLs", () => {
  assert.equal(attach.relayHostOf("ws://127.0.0.1:7001"), "127.0.0.1")
  assert.equal(attach.relayHostOf("wss://relay.example.com/path"), "relay.example.com")
  assert.equal(attach.relayHostOf("not a url"), null)
  assert.equal(attach.relayHostOf(""), null)
})

test("attachRelaySafetyError: allows local; blocks remote by default; allows with --allow-remote; blocks invalid URLs", () => {
  assert.equal(attach.attachRelaySafetyError("ws://127.0.0.1:7001"), null)
  assert.equal(attach.attachRelaySafetyError("ws://localhost:7001"), null)
  const blocked = attach.attachRelaySafetyError("ws://relay.prod.example:7001")
  assert.ok(blocked, "remote relay must be blocked by default")
  assert.match(blocked, /Non-local relay/)
  assert.match(blocked, /relay\.prod\.example/)
  assert.match(blocked, /--allow-remote/)
  assert.equal(attach.attachRelaySafetyError("ws://relay.prod.example:7001", { allowRemote: true }), null)
  assert.match(attach.attachRelaySafetyError("nope"), /Unable to parse/)
})

test("resolveEnvFile: --env > ATTACH_ENV_FILE > default root .env (traceable source)", () => {
  const def = attach.resolveEnvFile([], {})
  assert.deepEqual(def, { path: path.join(ROOT, ".env"), source: "default root .env", explicit: false })
  assert.deepEqual(attach.resolveEnvFile([], { ATTACH_ENV_FILE: "/tmp/pi-attach.env" }), {
    path: path.resolve("/tmp/pi-attach.env"),
    source: "ATTACH_ENV_FILE",
    explicit: true,
  })
  assert.deepEqual(attach.resolveEnvFile(["--env", "/tmp/cli.env"], { ATTACH_ENV_FILE: "/tmp/var.env" }), {
    path: path.resolve("/tmp/cli.env"),
    source: "--env",
    explicit: true,
  })
  assert.deepEqual(attach.resolveEnvFile(["--env=/tmp/eq.env"], {}).path, path.resolve("/tmp/eq.env"))
  assert.deepEqual(attach.resolveEnvFile([], {}, "/tmp/custom-root"), {
    path: path.join("/tmp/custom-root", ".env"),
    source: "default root .env",
    explicit: false,
  })
})

test("parseArgs: parses --env / --allow-remote; throws when --env lacks a value", () => {
  const args = attach.parseArgs(["--env", "/tmp/x.env", "--allow-remote"])
  assert.equal(args.env, "/tmp/x.env")
  assert.equal(args.allowRemote, true)
  assert.equal(attach.parseArgs(["--env=/tmp/y.env"]).env, "/tmp/y.env")
  assert.equal(attach.parseArgs([]).allowRemote, false, "remote disallowed by default")
  assert.throws(() => attach.parseArgs(["--env"]), /--env requires/)
})

test("doctor: non-local relay only emits a warning (read-only probe, no exit, no auth)", async () => {
  const dir = tmpDir()
  const envPath = path.join(dir, ".env")
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://relay.prod.example:7001\nPI_REMOTE_DEVICE_ID=d1\nPI_REMOTE_TOKEN=t\n", "utf8")
  const agentDir = path.join(dir, "agent")
  const extDir = path.join(agentDir, "extensions")
  fs.mkdirSync(extDir, { recursive: true })
  fs.copyFileSync(path.join(ROOT, "extension", "pi-remote-sync.ts"), path.join(extDir, "pi-remote-sync.ts"))
  const lines = []
  const code = await attach.doctorMain({}, envPath, {
    writeOut: (line) => lines.push(String(line)),
    platform: "darwin",
    probe: async () => ({ ok: true }),
    env: { PI_REMOTE_ATTACH_FILE: path.join(dir, "none.json"), PI_REMOTE_PI_BIN: process.execPath, PI_CODING_AGENT_DIR: agentDir },
    spawnSyncImpl: () => ({ status: 0, stdout: "" }),
  })
  assert.equal(code, 0)
  assert.ok(lines.some((line) => line.includes("Non-local relay")), lines.join("\n"))
  fs.rmSync(dir, { recursive: true, force: true })
})

test("CLI guard: exits before starting on remote relay (exit 2); local test never connects out", () => {
  const dir = tmpDir()
  const envPath = path.join(dir, "local-test.env")
  fs.writeFileSync(envPath, "PI_REMOTE_RELAY=ws://relay.prod.example:7001\nPI_REMOTE_DEVICE_ID=guard-device\nPI_REMOTE_TOKEN=guard-token\n", "utf8")
  const r = spawnSync(process.execPath, [path.join(ROOT, "deploy/attach.cjs"), "--env", envPath], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15000,
  })
  assert.equal(r.status, 2, r.stdout + r.stderr)
  assert.match(r.stderr, /Non-local relay/)
  assert.match(r.stderr, /relay\.prod\.example/)
  assert.match(r.stderr, /--allow-remote/)
  // env source log (1): explicit --env must print source
  assert.match(r.stdout, /env file:.*local-test\.env \(source: --env\)/)
  // Local test env file has no production token; guard exits before creating a relay connection
  fs.rmSync(dir, { recursive: true, force: true })
})

test("CLI guard: --env pointing to missing file exits 1 with error (never falls back to default root .env)", () => {
  const missing = path.join(tmpDir(), "missing.env")
  const r = spawnSync(process.execPath, [path.join(ROOT, "deploy/attach.cjs"), "--env", missing], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 15000,
  })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stderr, /Env file specified by --env\/ATTACH_ENV_FILE not found/)
})
