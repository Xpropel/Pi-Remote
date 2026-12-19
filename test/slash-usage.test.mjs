// P3-5 slash menu discoverability: slashUsage count storage (command names only, never arguments) +
// P7 B2e (decision 17): removed 6 old chat/slash.tsx / dialogs.tsx tests; wiring now checked in ComposerContainer below.
// Pure-logic tests for groupSlashBrowse (frequent pinned / resource commands browsable / prefix filtering unaffected).
// Node >= 22.18 strips TS types natively to import .ts sources directly (same pattern as mention.test.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  frequentSlashNames,
  loadSlashUsage,
  normalizeSlashName,
  noteSlashCommandUsed,
  parseSlashUsage,
  recordSlashUsage,
  serializeSlashUsage,
  SLASH_USAGE_EVENT,
  SLASH_USAGE_MAX_ENTRIES,
  SLASH_USAGE_STORAGE_KEY,
} from "../ui/src/chat/slashUsage.ts"
import { groupSlashBrowse, SLASH_GROUP_FREQUENT, SLASH_GROUP_RESOURCES } from "../ui/src/chat/slashParse.ts"

/* ---------------- normalizeSlashName ---------------- */

test("normalizeSlashName: strips slash, lowercases, trims; rejects whitespace and empty names", () => {
  assert.equal(normalizeSlashName("/Model"), "model")
  assert.equal(normalizeSlashName("  skill:Review "), "skill:review")
  assert.equal(normalizeSlashName("session"), "session")
  assert.equal(normalizeSlashName(""), "")
  assert.equal(normalizeSlashName("/"), "")
  assert.equal(normalizeSlashName("name new-name"), "")
  assert.equal(normalizeSlashName(null), "")
  assert.equal(normalizeSlashName(42), "")
})

/* ---------------- recordSlashUsage / parseSlashUsage ---------------- */

test("recordSlashUsage: increments count, updates timestamp, does not mutate input", () => {
  const t0 = {}
  const t1 = recordSlashUsage(t0, "/session", 100)
  assert.deepEqual(t0, {})
  assert.deepEqual(t1, { session: { count: 1, at: 100 } })
  const t2 = recordSlashUsage(t1, "session", 250)
  assert.deepEqual(t2.session, { count: 2, at: 250 })
  // Names failing normalization are ignored so accidental whole-line drafts never persist
  assert.equal(recordSlashUsage(t2, "name some argument", 300), t2)
})

test("recordSlashUsage: evicts least recently used when over cap", () => {
  let table = {}
  for (let i = 0; i < SLASH_USAGE_MAX_ENTRIES + 5; i++) table = recordSlashUsage(table, `cmd${i}`, i + 1)
  assert.equal(Object.keys(table).length, SLASH_USAGE_MAX_ENTRIES)
  assert.equal(table.cmd0, undefined)
  assert.equal(table.cmd4, undefined)
  assert.ok(table[`cmd${SLASH_USAGE_MAX_ENTRIES + 4}`])
})

test("parseSlashUsage: round-trips cleanly and drops malformed entries individually", () => {
  const table = { model: { count: 3, at: 9 }, "skill:x": { count: 1, at: 5 } }
  assert.deepEqual(parseSlashUsage(serializeSlashUsage(table)), table)
  assert.deepEqual(parseSlashUsage(null), {})
  assert.deepEqual(parseSlashUsage("not json"), {})
  assert.deepEqual(parseSlashUsage(JSON.stringify([1, 2])), {})
  const dirty = JSON.stringify({
    good: { count: 2, at: 3 },
    zero: { count: 0, at: 3 },
    neg: { count: -1, at: 3 },
    "Has Space": { count: 5, at: 3 },
    UPPER: { count: 5, at: 3 },
    shapeless: 7,
    nocount: { at: 3 },
  })
  assert.deepEqual(parseSlashUsage(dirty), { good: { count: 2, at: 3 } })
})

/* ---------------- frequentSlashNames ---------------- */

test("frequentSlashNames: sorts by count desc, then recency, capped by limit", () => {
  const table = {
    a: { count: 2, at: 100 },
    b: { count: 5, at: 50 },
    c: { count: 5, at: 200 },
    d: { count: 1, at: 999 },
  }
  assert.deepEqual(frequentSlashNames(table, 10), ["c", "b", "a", "d"])
  assert.deepEqual(frequentSlashNames(table, 2), ["c", "b"])
  assert.deepEqual(frequentSlashNames({}, 5), [])
})

/* ---------------- Persistence round-trip and privacy ---------------- */

function fakeStore() {
  const data = new Map()
  return {
    data,
    get: (key) => (data.has(key) ? data.get(key) : null),
    set: (key, value) => (data.set(key, value), true),
    remove: (key) => data.delete(key),
  }
}

test("persistence round-trip: readable after write; clearing resets to empty table", () => {
  const store = fakeStore()
  noteSlashCommandUsed("session", store, 1000)
  noteSlashCommandUsed("session", store, 2000)
  noteSlashCommandUsed("/compact", store, 3000)
  assert.deepEqual(loadSlashUsage(store), {
    session: { count: 2, at: 2000 },
    compact: { count: 1, at: 3000 },
  })
  store.remove(SLASH_USAGE_STORAGE_KEY)
  assert.deepEqual(loadSlashUsage(store), {})
})

test("privacy: storage keeps only command names and counts/timestamps; arguments never persist", () => {
  const store = fakeStore()
  // Simulates /name secret-new-name and /follow private text: wiring passes only the command name.
  noteSlashCommandUsed("name", store, 100)
  noteSlashCommandUsed("follow", store, 200)
  const raw = store.get(SLASH_USAGE_STORAGE_KEY)
  assert.ok(raw)
  assert.ok(!raw.includes("secret"), "arguments must never persist")
  const parsed = JSON.parse(raw)
  for (const [key, value] of Object.entries(parsed)) {
    assert.ok(!/\s/.test(key), `key must be bare command name: ${key}`)
    assert.deepEqual(Object.keys(value).sort(), ["at", "count"])
    assert.equal(typeof value.count, "number")
    assert.equal(typeof value.at, "number")
  }
  // Even if a caller passes a full line, names with whitespace are rejected.
  noteSlashCommandUsed("name secret-new-name", store, 300)
  assert.ok(!store.get(SLASH_USAGE_STORAGE_KEY).includes("secret"))
  assert.deepEqual(loadSlashUsage(store).name, { count: 1, at: 100 })
})

test("unavailable storage degrades silently without throwing", () => {
  const broken = {
    get() { throw new Error("denied") },
    set() { throw new Error("denied") },
    remove() { throw new Error("denied") },
  }
  assert.deepEqual(loadSlashUsage(broken), {})
  assert.deepEqual(noteSlashCommandUsed("model", broken, 1), { model: { count: 1, at: 1 } })
})

/* ---------------- groupSlashBrowse (empty-query grouping) ---------------- */

const row = (name) => ({ name })
const BUILTINS = [row("/model"), row("/thinking"), row("/name"), row("/compact"), row("/session"), row("/copy")]
const RESOURCES = [row("/review"), row("/skill:deep"), row("/session")] // /session collides with builtin; builtin wins

test("groupSlashBrowse: without counts returns untitled builtins group + titled resources group", () => {
  const groups = groupSlashBrowse(BUILTINS, RESOURCES, [], 5)
  assert.equal(groups.length, 2)
  assert.equal(groups[0].title, null)
  assert.deepEqual(groups[0].rows.map((r) => r.name), BUILTINS.map((r) => r.name))
  assert.equal(groups[1].title, SLASH_GROUP_RESOURCES)
  assert.deepEqual(groups[1].rows.map((r) => r.name), ["/review", "/skill:deep"])
})

test("groupSlashBrowse: without resources or counts returns single builtin group", () => {
  const groups = groupSlashBrowse(BUILTINS, [], [], 5)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].title, null)
  assert.deepEqual(groups[0].rows, BUILTINS)
  assert.deepEqual(groupSlashBrowse([], [], [], 5), [])
})

test("groupSlashBrowse: pins frequent commands across builtins and resources without duplicates", () => {
  let table = {}
  for (let i = 0; i < 3; i++) table = recordSlashUsage(table, "session", 100 + i)
  for (let i = 0; i < 2; i++) table = recordSlashUsage(table, "review", 200 + i)
  table = recordSlashUsage(table, "model", 300)
  const order = frequentSlashNames(table, SLASH_USAGE_MAX_ENTRIES)
  const groups = groupSlashBrowse(BUILTINS, RESOURCES, order, 5)
  assert.equal(groups[0].title, SLASH_GROUP_FREQUENT)
  assert.deepEqual(groups[0].rows.map((r) => r.name), ["/session", "/review", "/model"])
  const rest = groups.slice(1).flatMap((g) => g.rows.map((r) => r.name))
  assert.deepEqual(rest, ["/thinking", "/name", "/compact", "/copy", "/skill:deep"])
  const all = groups.flatMap((g) => g.rows.map((r) => r.name))
  assert.equal(new Set(all).size, all.length, "no row may appear twice")
})

test("groupSlashBrowse: frequent group obeys cap; overflow stays in original group", () => {
  const order = ["session", "review", "model"]
  const groups = groupSlashBrowse(BUILTINS, RESOURCES, order, 2)
  assert.deepEqual(groups[0].rows.map((r) => r.name), ["/session", "/review"])
  const rest = groups.slice(1).flatMap((g) => g.rows.map((r) => r.name))
  assert.ok(rest.includes("/model"), "overflow frequent command remains reachable in builtins group")
})

test("groupSlashBrowse: unknown names in counts are skipped silently; builtin wins on collision", () => {
  const groups = groupSlashBrowse(BUILTINS, RESOURCES, ["ghost", "session"], 5)
  assert.deepEqual(groups[0].rows.map((r) => r.name), ["/session"])
  assert.ok(BUILTINS.includes(groups[0].rows[0]), "keeps builtin row object instead of resource row")
})

/* ---------------- Wiring (source-level, same pattern as ui-sync) ---------------- */





/* ---------------- Cross-instance sync (B-4) ---------------- */

test("cross-instance sync: recording broadcasts SLASH_USAGE_EVENT so sibling instances reload", () => {
  assert.equal(SLASH_USAGE_EVENT, "pi-slash-usage")
  const seen = []
  globalThis.window = { dispatchEvent: (event) => (seen.push(event.type), true) }
  try {
    noteSlashCommandUsed("model", fakeStore(), 500)
  } finally {
    delete globalThis.window
  }
  assert.deepEqual(seen, [SLASH_USAGE_EVENT])
  // Works without window (SSR/Node tests)
  assert.deepEqual(noteSlashCommandUsed("model", fakeStore(), 600), { model: { count: 1, at: 600 } })
})


/* ---------------- Dialog path counting (B-2) ---------------- */
test("wiring (P7 B2e): ComposerContainer records usage via noteSlashCommandUsed and listens to event + storage; builtins live in slashCommands.ts", () => {
  const container = readFileSync(new URL("../ui/src/pi/containers/ComposerContainer.tsx", import.meta.url), "utf8")
  assert.match(container, /noteSlashCommandUsed\(/, "records via single seam")
  assert.match(container, /window\.addEventListener\(SLASH_USAGE_EVENT, refresh\)/, "same-page broadcast")
  assert.match(container, /window\.addEventListener\("storage", onStorage\)/, "other tabs")
  assert.match(container, /frequentSlashNames\(usage, SLASH_USAGE_MAX_ENTRIES\)/)
  const commands = readFileSync(new URL("../ui/src/chat/slashCommands.ts", import.meta.url), "utf8")
  assert.match(commands, /export const COMMANDS: readonly SlashCommandRow\[\] = \[/)
  assert.equal((commands.match(/\{ key: "/g) || []).length, 19)
})
