#!/usr/bin/env node
// Assemble archives locally. The release workflow uploads the resulting
// files in a separate step. Nothing here can create a tag or publish.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import { isDeepStrictEqual } from "node:util"

const here = fileURLToPath(import.meta.url)
const root = path.dirname(path.dirname(here))
const common = new Set([
  ".env.example", ".dockerignore", "LICENSE", "README.md", "README.zh-CN.md", "SECURITY.md", "package.json", "package-lock.json",
  "team/config.example.json", "relay/config.example.json", "relay/protocol.json",
  "deploy/docker/.env.example", "deploy/docker/Dockerfile", "deploy/pi-remote.service", "deploy/relay-files.txt",
])
const ui = new Set([
  "ui/index.html", "ui/package.json", "ui/package-lock.json", "ui/vite.config.ts", "ui/i18n-plugin.ts",
  "ui/tsconfig.json", "ui/tsconfig.app.json", "ui/tsconfig.node.json",
])

// Unknown data, generated build outputs and credentials never enter the
// source inventory. In particular, do not recursively zip deploy/ or web/.
export function releasePath(name) {
  if (!/^[\w./@+-]+$/.test(name) || name.startsWith("/") || name.startsWith("-") ||
      name.split("/").some(part => !part || part === "." || part === "..")) return false
  if (common.has(name) || ui.has(name) || name === "extension/pi-remote-sync.ts") return true
  if (/(?:^|\/)(?:\.|node_modules\/|logs\/|backup\/)/.test(name)) return false
  if (/^ui\/(?:src|public|vendor)\/.+\.(?:tsx?|css|js|svg|html|png|ico|webmanifest)$/.test(name)) return true
  if (/^ui\/vendor\/(?:more|beautifului)\/[\w-]+\.json$/.test(name)) return true
  if (/(?:^|\/)data\//.test(name) || name.endsWith(".d.mts")) return false
  return /^(?:relay|team)\/.+\.(?:[cm]?js|mts)$/.test(name) ||
    /^protocol\/(?:.+\.(?:md|mts|cjs)|personal-v5\.schema\.json|v5\.json)$/.test(name) ||
    /^DOC\/.+\.md$/.test(name) ||
    /^deploy\/(?:.+\.(?:[cm]?js|sh|cmd|html|ps1|md)|docker\/docker-compose(?:\.(?:team|tailscale))?\.yml)$/.test(name)
}

function run(binary, args, cwd, { input, env } = {}) {
  const result = spawnSync(binary, args, { cwd, input, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.stderr.write((result.stdout + result.stderr).slice(-3000))
    throw new Error(binary + " failed while assembling the release")
  }
  return result.stdout
}

// Info-ZIP stores local calendar fields to two-second precision, with
// years counted from 1980. A SOURCE_DATE_EPOCH of zero is common in CI.
export function zipEpoch(value) {
  const seconds = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds >= Date.UTC(2108, 0, 1) / 1000) {
    throw new Error("SOURCE_DATE_EPOCH must be a nonnegative Unix timestamp in seconds before 2108.")
  }
  return Math.max(Date.UTC(1980, 0, 1) / 1000, seconds - seconds % 2)
}

function materialize(dir) {
  const executables = new Set()
  const lines = run("git", ["ls-files", "--stage", "-z"], root).split("\0").filter(Boolean)
  const paths = lines.flatMap(row => {
    const i = row.indexOf("\t")
    const name = row.slice(i + 1)
    if (!releasePath(name)) return []
    if (!/^100(?:644|755) [0-9a-f]+ 0$/.test(row.slice(0, i))) {
      throw new Error("Unexpected link or unresolved merge in release inputs")
    }
    if (row.startsWith("100755 ")) executables.add(name)
    return [name]
  })
  for (const required of [
    ...common, ...ui, "extension/pi-remote-sync.ts", "protocol/v5.json", "protocol/personal-v5.schema.json",
    "deploy/lib/runtime-archive.cjs", "deploy/setup-runtime.cjs",
    "deploy/attach.cjs", "deploy/lib/contract.generated.mjs", "deploy/lib/account-keys.cjs",
    "deploy/lib/personal-web.cjs", "deploy/lib/personal-data.cjs", "deploy/personal.cjs", "deploy/team.cjs", "team/server.js", "team/protocol/contract.mjs",
    "team/protocol/openapi.cjs", "relay/server.js", "relay/api/contract.mjs", "ui/src/pi/main.tsx",
  ]) if (!paths.includes(required)) throw new Error("Required file missing from the Git index: " + required)
  run("git", ["checkout-index", "--prefix=" + dir + path.sep, "-z", "--stdin"], root,
    { input: paths.join("\0") + "\0" })
  const relay = fs.readFileSync(path.join(dir, "deploy/relay-files.txt"), "utf8").trim().split(/\r?\n/).sort()
  const shipped = paths.filter(name => name.startsWith("relay/") && name !== "relay/config.example.json")
    .map(name => name.slice(6)).sort()
  if (!isDeepStrictEqual(shipped, relay)) throw new Error("Review deploy/relay-files.txt before building a release.")
  return { paths, executables }
}

// Obtain the original registry tarball, including its license. Never repack
// a local node_modules directory or accept an existing archive as input.
export function bundleRuntime(dir, invoke = run) {
  const from = createRequire(path.join(dir, "package.json"))
  const { archivePath, archiveSpec, readArchive } = from("./deploy/lib/runtime-archive.cjs")
  const spec = archiveSpec(dir)
  invoke("npm", ["pack", spec.url, "--ignore-scripts", "--prefer-offline", "--loglevel=error"], dir)
  const packed = path.join(dir, "ws-" + spec.version + ".tgz")
  const data = readArchive(packed, spec)
  fs.writeFileSync(path.join(dir, archivePath), data, { flag: "wx", mode: 0o644 })
  fs.unlinkSync(packed)
  return archivePath
}

function buildWeb(dir) {
  const uiDir = path.join(dir, "ui")
  const deps = path.join(uiDir, "node_modules")
  // Resolve only installed build tools. Both Vite and its public/ copy run
  // from an isolated tree. Even a stale asset with a valid hash-like name
  // in the developer's web directory is excluded.
  fs.symlinkSync(fs.realpathSync(path.join(root, "ui/node_modules")), deps, "dir")
  try {
    const env = { PATH: process.env.PATH, HOME: dir, LANG: "C.UTF-8", NODE_ENV: "production", CI: "true", PI_RELEASE_STAGE: "1" }
    run(process.execPath, ["node_modules/vite/bin/vite.js", "build"], uiDir, { env })
  } finally {
    fs.unlinkSync(deps)
  }
  const from = createRequire(path.join(dir, "package.json"))
  const web = from("./deploy/lib/personal-web.cjs")
  const inventory = web.bundleInventory(dir)
  fs.writeFileSync(path.join(dir, "deploy/web-build.json"), JSON.stringify(inventory) + "\n", { flag: "wx", mode: 0o644 })
  if (!web.inspectWeb(dir).bundled) throw new Error("The device archive would require an unexpected web rebuild.")
  return inventory.files.map(([name]) => "web/" + name)
}

function pack(cwd, target, names) {
  const paths = names.slice().sort()
  const env = { ...process.env, TZ: "UTC", ZIP: "", ZIPOPT: "", UNZIP: "", UNZIPOPT: "" }
  run("zip", ["-qX", target, "-@"], cwd, { input: paths.join("\n") + "\n", env })
  run("unzip", ["-tq", target], cwd, { env })
  const actual = run("unzip", ["-Z1", target], cwd, { env }).trim().split(/\r?\n/).sort()
  if (!isDeepStrictEqual(actual, paths)) throw new Error("Archive inventory differs from the verified file list")
}

export function packageRelease(tag, destination = path.join(root, "dist/release-packages")) {
  const epoch = zipEpoch(process.env.SOURCE_DATE_EPOCH ?? run("git", ["log", "-1", "--format=%ct"], root).trim())
  const dir = fs.mkdtempSync(path.join(root, ".release-stage-"))
  try {
    const { paths: files, executables } = materialize(dir)
    const version = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version
    tag ||= "v" + version
    if (tag !== "v" + version || !/^v\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(tag)) throw new Error("Invalid package version")
    const from = createRequire(path.join(dir, "package.json"))
    from("./deploy/lib/component-update.cjs").validateRuntime(dir)
    files.push(bundleRuntime(dir))
    const assets = buildWeb(dir)
    const server = files.filter(name => !name.startsWith("ui/") && !name.startsWith("extension/"))
    const archive = kind => "Pi-Remote-" + kind + "-" + tag + ".zip"
    const device = [...files, ...assets, "deploy/web-build.json"]
    // Only touch the private staging copies. Record Git's executable bit
    // even when extraction or the builder's umask changed a file's mode.
    for (const name of device) {
      const file = path.join(dir, name)
      if (!fs.lstatSync(file).isFile() || /[\r\n]/.test(name)) throw new Error("Only regular files can be packaged")
      fs.chmodSync(file, executables.has(name) ? 0o755 : 0o644)
      fs.utimesSync(file, epoch, epoch)
    }
    pack(dir, path.join(dir, archive("relay")), [...server, ...assets])
    pack(dir, path.join(dir, archive("device-linux")), device)
    for (const os of ["macos", "windows"]) {
      fs.copyFileSync(path.join(dir, archive("device-linux")), path.join(dir, archive("device-" + os)))
    }
    fs.mkdirSync(destination, { recursive: true })
    if (!fs.lstatSync(destination).isDirectory()) throw new Error("Expected a release directory")
    const names = ["relay", "device-linux", "device-macos", "device-windows"].map(archive)
    for (const name of names) {
      const dest = path.join(destination, name)
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false })
      if (existing && !existing.isFile()) throw new Error("Expected a regular release archive")
      fs.renameSync(path.join(dir, name), dest)
    }
    return { tag, names, assets: assets.length, server: server.length, device: files.length + 1 }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === here) {
  console.log(JSON.stringify(packageRelease(process.argv[2])))
}
