// Disposable local service and directory. Never takes an existing profile,
// origin or login. --browser requires the production UI and Playwright Chromium.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { performance } from "node:perf_hooks"
import { parseArgs } from "node:util"
import { openTeam } from "../../team/database.js"
import { fixture, service } from "../helpers/team.js"
import { dimensions, stamp } from "./team-data.mjs"

const { values } = parseArgs({ options: {
  records: { type: "string", default: "55000" },
  rounds: { type: "string", default: "6" },
  browser: { type: "boolean", default: false },
  writes: { type: "string", default: "48" },
  cpu: { type: "string", default: "4" },
} })
const records = Number(values.records), rounds = Number(values.rounds)
const writes = Number(values.writes), cpu = Number(values.cpu)
assert(Number.isInteger(records) && records >= 10000 && records <= 200000)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 20)
assert(Number.isInteger(writes) && writes >= 42 && writes <= 120)
assert(Number.isInteger(cpu) && cpu >= 1 && cpu <= 8)
const { extraMembers: members, extraProjects: projects } = dimensions

function populate(profile) {
  const db = openTeam(profile.dir)
  try {
    db.write(() => {
      const people = ["Søren VÉGA", "李萍", "JÓSEPH", "İpek", "Анна", "García", "Camille", "Jūratė"]
      const actions = ["dispatch", "done", "schedule", "queue", "permissions", "deny_verify_key", "login", "dispatch", "done", "approve"]
      const member = db.db.prepare("INSERT INTO members(id,name,login,role,active,revision,key_hash,created) VALUES(?,?,?,'member',1,1,?,?)")
      const project = db.db.prepare("INSERT INTO projects(id,device,name,active,revision,host_hash) VALUES(?,?,?,1,1,?)")
      const event = db.db.prepare("INSERT INTO audit(created,actor,action,target,version,request_id,related_member) VALUES(?,?,?,?,1,?,?)")
      const now = Date.now()
      for (let i = 0; i < members; i++) {
        const name = people[i % people.length] + " " + i
        member.run(stamp(1 + i), name, name.toLowerCase(), stamp(400000 + i), now - members + i)
      }
      for (let i = 0; i < projects; i++) project.run(stamp(100000 + i), "Lab " + i, "Workspace " + i, stamp(300000 + i))
      for (let i = 0; i < records; i++) {
        const action = i % 12013 === 0 ? "publish_files" : actions[i % actions.length]
        const actor = action === "done" || action === "publish_files" ? null : stamp(1 + (i * 43) % members)
        const target = action === "publish_files" || action === "permissions" ? stamp(100000 + i % projects) : stamp(2000000 + i)
        const related = action === "permissions" ? stamp(1 + (i * 11 + 5) % members) : null
        event.run(now - records + i, actor, action, target, stamp(3000000 + i), related)
      }
    })
  } finally { db.close() }
}

const summary = times => {
  const sorted = times.slice().sort((a, b) => a - b)
  const pick = p => Number(sorted[Math.ceil(p * sorted.length) - 1].toFixed(2))
  return { samples: times.length, p50: pick(.5), p95: pick(.95), max: pick(1) }
}

async function pressure(f, viewer) {
  const search = q => f.owner.call("admin/audit?q=" + encodeURIComponent(q))
  const name = await search("VE\u0301GA")
  assert(name.items.some(row => row.actor?.includes("VÉGA")))
  const published = await f.owner.call("admin/audit?q=Shared+files+updated&labels=publish_files")
  assert.equal(published.items.length, Math.ceil(records / 12013))
  assert(published.items.every(row => row.action === "publish_files"))
  const activity = [], foreground = []
  for (let i = 0; i < rounds; i++) {
    for (const term of ["No matching term", "Workspace 202", "García 645", "publish_files"]) {
      const start = performance.now()
      await Promise.all([
        search(term).then(() => activity.push(performance.now() - start)),
        viewer.call("projects").then(() => foreground.push(performance.now() - start)),
      ])
    }
  }
  return { activityMs: summary(activity), memberProjectsMs: summary(foreground) }
}

async function phone(f, project, t) {
  const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
  t.after(() => browser.close())
  const viewport = { width: 390, height: 844 }
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, locale: "en-US", serviceWorkers: "block" })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
  const errors = []
  let reads = 0
  page.on("pageerror", error => errors.push(error.name))
  page.on("request", req => { if (req.url().startsWith(f.api + "admin/audit")) reads++ })
  await page.goto(f.base)
  await page.getByLabel("Member login key").fill(f.owner.key)
  const button = name => page.getByRole("button", { name })
  await button("Sign in to team").tap()
  await button(/Manage members/).tap()
  await button("Activity").tap()
  const rows = page.locator(".pt-admin .pt-card .pt-item")
  const frames = count => page.evaluate(async n => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame)
  }, count)
  const code = rows.nth(14).locator("code")
  await code.waitFor()
  await frames(6)
  await code.evaluate(node => node.scrollIntoView({ block: "center" }))
  const marker = page.getByText(await code.textContent(), { exact: true })
  await frames(6)
  const top = (await marker.boundingBox()).y
  const first = reads
  for (let i = 0; i < writes; i++) {
    await f.owner.start(project.id, { title: "Review " + i })
    await frames(2)
  }
  const jump = button("Jump to latest")
  await jump.waitFor()
  const driftPx = Math.abs((await marker.boundingBox()).y - top)
  assert(driftPx < 3)
  const activeReads = reads - first
  await jump.tap()
  await marker.waitFor({ state: "detached" })
  await rows.nth(20).waitFor()
  assert.deepEqual(errors, [])
  return { viewport, cpu, browser: browser.version(), writes, readsWhileHeld: activeReads, driftPx }
}

const cleanup = []
const t = { after: callback => cleanup.push(callback) }
try {
  const profile = fixture(t)
  populate(profile)
  const f = await service(t, profile)
  const viewer = await f.member("Observer")
  const project = await f.project("Release")
  const result = { records, members, projects, ...await pressure(f, viewer) }
  if (values.browser) result.phone = await phone(f, project, t)
  console.log(JSON.stringify(result, null, 2))
} finally {
  while (cleanup.length) await cleanup.pop()()
}
