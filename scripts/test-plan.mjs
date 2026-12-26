import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../", import.meta.url))
const groups = ["isolated", "parallel"]
const suffix = /\.test\.(js|mjs|cjs)$/

export function testPlan(directory = root) {
  const { scripts } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"))
  if (scripts?.test !== "node scripts/run-tests.mjs") throw new Error("npm test must run the checked manifest")
  const testDir = join(directory, "test")
  const plan = JSON.parse(readFileSync(join(testDir, "suite.json"), "utf8"))
  if (Object.keys(plan).some(name => !groups.includes(name))) throw new Error("Unknown test group")
  const tests = readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && suffix.test(entry.name))
    .map(entry => "test/" + entry.name)
  const missing = new Set(tests)
  const seen = new Set()
  const errors = []
  for (const group of groups) {
    if (!Array.isArray(plan[group]) || !plan[group].length) throw new Error("Empty test group " + group)
    for (const file of plan[group]) {
      if (seen.has(file)) errors.push("Duplicate test " + file)
      else if (!missing.delete(file)) errors.push("Test file missing from checkout " + file)
      seen.add(file)
    }
  }
  for (const file of missing) errors.push("Test missing from test/suite.json " + file)
  if (errors.length) throw new Error(errors.join("\n"))
  return { ...plan, count: tests.length }
}

// Spawn Node directly so the file list never passes through cmd.exe.
// Leave room in the Windows process command line for Node, optional
// flags, quoting and the interpreter path even as the suite grows.
export function batches(files, budget = 16000) {
  const work = []
  let current = [], width = 0
  for (const file of files) {
    const cost = file.length + 3
    if (current.length && width + cost > budget) {
      work.push(current)
      current = []
      width = 0
    }
    current.push(file)
    width += cost
  }
  if (current.length) work.push(current)
  return work
}
