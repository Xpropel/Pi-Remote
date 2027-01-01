// Measure one personal administration page with active viewer identities.
// node test/labs/viewer-directory.mjs [connected] [directorySize] [checkout]
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const online = Number(process.argv[2] ?? 100)
const count = Number(process.argv[3] ?? 2000)
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 10000)
assert.ok(Number.isSafeInteger(online) && online >= 0 && online <= count)
const load = createRequire(join(resolve(process.argv[4] || "."), "package.json"))
const { AccountIndex, safeKey } = load("./relay/index.js")
const { ContentKeys } = load("./relay/contentKeys.js")
const { ViewerDirectory } = load("./relay/api/viewers.js")
const { genViewerKeys } = load("./test/helpers/key-room.cjs")
const accountId = "admin", boot = "example"
const scratch = mkdtempSync(join(tmpdir(), "pi-directory-"))
try {
  const home = join(scratch, safeKey(accountId))
  mkdirSync(home)
  const index = new AccountIndex(scratch)
  const keys = new ContentKeys(index, {}, {})
  const directory = new ViewerDirectory({ contentKeys: keys })
  const groups = Array.from({ length: Math.min(16, count) }, () => genViewerKeys())
  const rows = Array.from({ length: count }, (_, i) => {
    const id = "v-" + i
    const { signPub, boxPub } = groups[i % groups.length]
    if (i < online) {
      const state = { viewerId: id, accountId, authed: true, auth: "key", connId: i }
      keys.register({ readyState: 1, _state: state }, "viewer", id, { signPub, boxPub })
    }
    return JSON.stringify({ kind: "viewer", id, viewerId: id, signPub, boxPub, name: "Browser " + i,
      admin: i === 0, createdAt: count - i, updatedAt: count - i })
  })
  writeFileSync(join(home, "viewers.jsonl"), rows.join("\n") + "\n", { mode: 0o600 })
  let reads = 0
  const open = index._map.bind(index)
  index._map = file => { reads++; return open(file) }
  const samples = []
  let bytes
  for (let n = 0; n < 55; n++) {
    if (n === 5) reads = 0
    const start = performance.now()
    const data = directory.page({ index, rooms: { boot }, accountId }, { ifAccountId: accountId, ifBoot: boot })
    bytes = Buffer.byteLength(JSON.stringify(data))
    if (n >= 5) samples.push(performance.now() - start)
    assert.equal(data.total, count)
    assert.equal(data.viewers.length, Math.min(count, 40))
    assert.equal(data.viewers.filter(item => item.online).length, Math.min(online, 40))
  }
  samples.sort((a, b) => a - b)
  console.log(JSON.stringify({ online, count, bytes, registryChecks: reads / samples.length,
    p50Ms: +samples[25].toFixed(3), p95Ms: +samples[47].toFixed(3) }))
} finally {
  rmSync(scratch, { force: true, recursive: true })
}
