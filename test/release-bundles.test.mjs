import assert from "node:assert/strict"
import test from "node:test"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { bundleRuntime, releasePath, zipEpoch } from "../scripts/package-release.mjs"

test("release timestamps use UTC DOS precision within the supported ZIP date range", () => {
  const first = Date.UTC(1980, 0, 1) / 1000
  const last = Date.UTC(2108, 0, 1) / 1000 - 2
  assert.equal(zipEpoch("0"), first)
  assert.equal(zipEpoch(String(first)), first)
  assert.equal(zipEpoch("1700000001"), 1700000000)
  assert.equal(zipEpoch(String(last + 1)), last)
  for (const invalid of ["", "-1", "1s", "1.5", "NaN", " 123", "0x23", String(last + 2), "9".repeat(30)]) {
    assert.throws(() => zipEpoch(invalid), /SOURCE_DATE_EPOCH/)
  }
})

test("release inputs include the host contract, protocol sources and nested UI data modules", () => {
  for (const name of [
    ".env.example", ".dockerignore", "deploy/docker/docker-compose.team.yml", "deploy/docker/team-tls.cjs",
    "deploy/lib/runtime-archive.cjs", "deploy/setup-runtime.cjs",
    "deploy/docker/.env.example", "deploy/relay-files.txt", "deploy/lib/contract.generated.mjs",
    "protocol/v5.json", "protocol/personal.mts", "protocol/personal-v5.schema.json", "relay/protocol.json",
    "relay/api/contract.mjs", "relay/webEncoding.js", "relay/config.example.json", "team/config.example.json", "team/protocol/models.mts",
    "team/protocol/contract.mjs", "team/protocol/openapi.cjs", "extension/pi-remote-sync.ts",
    "ui/src/relay/data/contract.generated.ts", "ui/src/pi/main.tsx", "ui/vendor/more/bui-code.json",
    "ui/public/icon-192.png", "ui/tsconfig.app.json", "ui/package-lock.json",
  ]) assert.equal(releasePath(name), true, name)
})

test("neither local state nor pre-built files become release inputs, even if staged", () => {
  for (const name of [
    ".env", ".npmrc", "team/config.json", "relay/config.json", "team/data/one.js", "relay/data/team.cjs",
    "deploy/docker/.env.production", "deploy/known_hosts", "deploy/lib/.local.cjs", "deploy/backup/other.sh",
    "deploy/runtime-ws.tgz", "ws-8.23.4.tgz",
    "deploy/web-build.json", "ui/.env", "ui/.env.local", "ui/public/private.json", "ui/node_modules/a/index.js",
    "ui/src/relay/.env", "ui/src/config.json", "ui/tests/team.spec.ts", "ui/src/../../team/config.js",
    "ui/public/asset.pem", "relay/a/../../b.js", "relay//b.js", "/relay/server.js", "relay/b.js\nteam/server.js",
    "web/index.html", "web/assets/unknown-12345678.js", "team/key.pem", "logs/a.log", "android/keystore.properties",
    "relay/api/contract.d.mts", "test/fixture.js", "relay/data/keys.jsonl", "extension/src/constants.ts",
  ]) assert.equal(releasePath(name), false, name)
})

test("release packaging obtains the original locked archive and rejects a changed download", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-archive-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = "deploy/lib/runtime-archive.cjs"
  fs.mkdirSync(path.join(dir, "deploy/lib"), { recursive: true })
  fs.copyFileSync(new URL("../" + file, import.meta.url), path.join(dir, file))
  const content = Buffer.from("pinned test archive")
  const spec = {
    version: "8.23.4", resolved: "https://registry.npmjs.org/ws/-/ws-8.23.4.tgz",
    integrity: "sha512-" + createHash("sha512").update(content).digest("base64"),
  }
  const lock = { packages: { "node_modules/ws": spec } }
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify(lock))
  const stage = bytes => (binary, args, cwd) => {
    assert.equal(cwd, dir)
    assert.equal(binary, "npm")
    assert.deepEqual(args.slice(0, 2), ["pack", spec.resolved])
    assert.ok(args.includes("--ignore-scripts"))
    fs.writeFileSync(path.join(cwd, "ws-8.23.4.tgz"), bytes)
  }
  const archive = path.join(dir, "deploy/runtime-ws.tgz")
  assert.throws(() => bundleRuntime(dir, stage("damaged")), /runtime archive/)
  assert.equal(fs.existsSync(archive), false)
  assert.equal(bundleRuntime(dir, stage(content)), "deploy/runtime-ws.tgz")
  assert.deepEqual(fs.readFileSync(archive), content)
  assert.equal(fs.existsSync(path.join(dir, "ws-8.23.4.tgz")), false)
})
