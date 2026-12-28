// Exercise the just-built local archives outside the checkout. A missing
// import must not be satisfied by a developer's parent node_modules.
import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { randomBytes, createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(import.meta.url)
const source = path.resolve(path.dirname(here), "../..")
const require = createRequire(import.meta.url)
const tag = "v" + require("../../package.json").version
const packages = path.join(source, "dist/release-packages")
const archive = kind => path.join(packages, "Pi-Remote-" + kind + "-" + tag + ".zip")
const digest = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
const token = () => randomBytes(24).toString("hex")

async function delivery(port, expected) {
  const url = "http://127.0.0.1:" + port
  const res = await fetch(url, { headers: { "Accept-Encoding": "gzip" } })
  assert.equal(res.status, 200)
  assert.match(res.headers.get("content-security-policy") || "", /script-src/)
  assert.equal(res.headers.get("content-encoding"), "gzip")
  assert.equal(await res.text(), expected)
  const entry = expected.match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
  assert.ok(entry)
  const js = await fetch(url + entry, { headers: { "Accept-Encoding": "br" } })
  assert.equal(js.status, 200)
  assert.ok((await js.text()).length > 0)
  assert.match(js.headers.get("cache-control") || "", /immutable/)
}

async function serverSmoke(root, scratch, teamCheck) {
  const from = createRequire(path.join(root, "package.json"))
  const page = fs.readFileSync(path.join(root, "web/index.html"), "utf8")
  const relay = await from("./relay/server.js").startRelay({
    localPort: 0, viewerPort: 0, localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    webRoot: path.join(root, "web"), dataDir: path.join(scratch, "personal/rooms"), persistTranscripts: true,
    localToken: token(), viewerToken: token(), adminToken: token(), quiet: true, exitOnListenError: false,
  })
  try {
    const health = await (await fetch("http://127.0.0.1:" + relay.viewerPort + "/healthz")).json()
    assert.ok(health.ok && health.proto === 5)
    await delivery(relay.viewerPort, page)
    relay.store.seedOrMerge("rehearsal", [{ role: "user", content: "A local history check" }])
    relay.store.flushAll()
  } finally { await relay.close() }

  const copy = path.join(scratch, "personal copy")
  const restore = path.join(scratch, "restored")
  const dataTool = (...args) => JSON.parse(execFileSync(process.execPath,
    ["--no-experimental-strip-types", "deploy/personal.cjs", ...args, "--json"],
    { cwd: root, encoding: "utf8" }))
  const report = dataTool("--backup", copy, "--data", path.join(scratch, "personal"))
  assert.ok(report.ok && report.files > 0)
  const verified = dataTool("--verify-backup", copy, "--expect", report.sha256, "--check-history")
  assert.ok(verified.ok && verified.backupVerified)
  assert.equal(verified.history.messages, 1)
  assert.equal(verified.history.needsReview, 0)
  assert.ok(dataTool("--restore-backup", copy, "--out", restore, "--expect", report.sha256).ok)
  assert.equal(digest(path.join(restore, "accounts/.relay-id")), digest(path.join(scratch, "personal/accounts/.relay-id")))

  const dir = path.join(scratch, "team")
  const user = from("./team/database.js").createTeam(dir, "Private", "First admin")
  const { BASE } = from("./team/protocol/models.mjs")
  const app = await from("./team/server.js").startTeamServer({ dir, host: "127.0.0.1", port: 0 })
  try {
    await delivery(app.port, page)
    const url = "http://127.0.0.1:" + app.port + BASE
    const res = await fetch(url + "auth/sessions", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: user.key }),
    })
    assert.equal(res.status, 200)
    const { data } = await res.json()
    const members = await fetch(url + "admin/members", { headers: { Authorization: "Bearer " + data.session } })
    assert.equal(members.status, 200)
    assert.equal(members.headers.get("cache-control"), "no-store")
    assert.equal(members.headers.get("content-encoding"), null)
    assert.equal((await members.json()).ok, true)
    if (teamCheck) {
      const readMessages = async thread => {
        const history = await fetch(url + "threads/" + encodeURIComponent(thread) + "/messages", {
          headers: { Authorization: "Bearer " + data.session },
        })
        assert.equal(history.status, 200)
        assert.equal(history.headers.get("cache-control"), "no-store")
        return (await history.json()).data
      }
      await teamCheck("http://127.0.0.1:" + app.port, url, user.key, readMessages)
    }
  } finally { await app.close() }
  const schema = execFileSync(process.execPath, ["deploy/team.cjs", "schema"], { cwd: root, encoding: "utf8" })
  assert.ok(JSON.parse(schema).openapi)
}

async function verify() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-archive-"))
  try {
    const linux = digest(archive("device-linux"))
    for (const platform of ["macos", "windows"]) assert.equal(digest(archive("device-" + platform)), linux)
    const unpack = (kind, folder = kind) => {
      const dir = path.join(temp, folder)
      fs.mkdirSync(dir)
      const file = archive(kind)
      const names = execFileSync("unzip", ["-Z1", file], { encoding: "utf8" }).trim().split(/\r?\n/)
      assert.equal(new Set(names).size, names.length)
      for (const name of names) {
        assert.match(name, /^[\w.@+-]+(?:\/[\w.@+-]+)*$/)
        assert.doesNotMatch(name, /(^|\/)(?:\.{1,2}|\.(?:env|npmrc)|node_modules|known_hosts)(?:\/|$)|^(?:team|relay)\/(?:config\.json|data\/)/)
      }
      execFileSync("unzip", ["-q", file, "-d", dir])
      return dir
    }
    const relay = unpack("relay")
    const device = unpack("device-linux")
    assert.ok(!fs.existsSync(path.join(relay, "ui")) && !fs.existsSync(path.join(relay, "extension")))
    const from = createRequire(path.join(device, "package.json"))
    const web = from("./deploy/lib/personal-web.cjs")
    const bundled = web.inspectWeb(device).bundled
    assert.ok(bundled)
    for (const [name, hash] of bundled.files) assert.equal(digest(path.join(relay, "web", name)), hash)
    web.prepareWeb(device, false, () => assert.fail("a valid build must not call npm"))
    assert.equal(web.inspectWeb(device).ready, true)
    assert.equal(fs.existsSync(path.join(device, "ui/node_modules")), false)
    from("./deploy/lib/component-update.cjs").validatePackage(device, device)
    execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"],
      { cwd: relay, stdio: "pipe" })
    const withPi = process.argv.includes("--with-pi")
    let teamCheck
    if (withPi) {
      const { installedPi, installedTeam } = await import("./installed-pi.mjs")
      const kit = unpack("device-linux", "Pi Remote 一")
      await installedPi(kit, path.join(temp, "Private home"))
      teamCheck = (...args) => installedTeam(kit, path.join(temp, "Team home"), ...args)
    }
    await serverSmoke(relay, temp, teamCheck)
    console.log(JSON.stringify({ tag, assets: bundled.files.length, personal: true, backup: true, team: true, device: true,
      ...(withPi && { automaticPi: true, teamWorker: true }) }))
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

await verify()
