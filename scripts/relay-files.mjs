#!/usr/bin/env node
// A release ships this exact list. A deploy never recursively copies a
// working relay directory, locally added scripts, credentials or state.
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = dirname(fileURLToPath(new URL("../relay/server.js", import.meta.url)))
const list = new URL("../deploy/relay-files.txt", import.meta.url)
const files = ["protocol.json"]

function visit(folder) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || ["node_modules", "data", "backup", "logs"].includes(entry.name)) continue
    const path = join(folder, entry.name)
    if (entry.isDirectory()) visit(path)
    else if (/\.(?:cjs|mjs|js)$/.test(entry.name)) {
      const name = relative(root, path).split(sep).join("/")
      if (!entry.isFile() || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) {
        throw new Error("Invalid relay source path: " + name)
      }
      files.push(name)
    }
  }
}

visit(root)
const content = files.sort().join("\n") + "\n"
if (process.argv.includes("--check")) {
  if (readFileSync(list, "utf8").replaceAll("\r\n", "\n") !== content) {
    console.error("The relay file list has changed. Review the new files and run npm run sync:deploy.")
    process.exitCode = 1
  } else console.log("Verified " + files.length + " relay files")
} else {
  writeFileSync(list, content)
  console.log("Updated deploy/relay-files.txt with " + files.length + " files")
}
