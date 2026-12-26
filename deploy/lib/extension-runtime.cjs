"use strict";

// Pi discovers .ts and .js as entries. Keep a single .ts entry and one
// non-discovered implementation so new installs do not have to translate
// the entire extension on their first interactive launch.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { stripTypeScriptTypes } = require("node:module");
const { Script } = require("node:vm");
const { spawnSync } = require("node:child_process");
const runtimeName = ".pi-remote-sync.cjs";
const runtimePath = entry => path.join(path.dirname(entry), runtimeName);
const digest = value => createHash("sha256").update(value).digest("hex");
const banner = "// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs";
const marker = "// Pi-Remote runtime v1 ";
// The Pi host still resolves the lazy package import. A native
// import from a user's profile cannot see Pi's bundled virtual modules.
const entry = Buffer.from(`// Pi-Remote managed entry v1. Use the extension sync script to update.
import { createRequire } from "node:module";
import { readFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

function load() {
  const file = fileURLToPath(new URL("./${runtimeName}", import.meta.url));
  const error = "Pi-Remote extension is incomplete. Run the extension sync script again.";
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size >= 16 * 1024 * 1024) throw new Error(error);
  const bytes = readFileSync(file);
  const end = bytes.indexOf(10);
  const header = bytes.toString("utf8", 0, end);
  if (end !== ${marker.length + 129} || !header.startsWith("${marker}") ||
      createHash("sha256").update(bytes.subarray(end + 1)).digest("hex") !== header.split(" ").at(-1)) {
    throw new Error(error);
  }
  const local = createRequire(import.meta.url);
  delete local.cache[local.resolve(file)];
  const activate = local(file);
  return activate(() => import("@earendil-works/pi-coding-agent"));
}
export default load();
`);

function installedData(bytes) {
  if (!bytes) return null;
  const stop = bytes.indexOf(10);
  if (stop !== marker.length + 129 || bytes.toString("utf8", 0, marker.length) !== marker) return null;
  const source = bytes.toString("utf8", marker.length, marker.length + 64);
  const body = bytes.subarray(stop + 1);
  const expected = bytes.toString("utf8", marker.length + 65, stop);
  if (!/^[a-f0-9]{64}$/.test(source) || digest(body) !== expected ||
      !body.subarray(0, 64).toString().startsWith('"use strict";\nmodule.exports = function piRemoteRuntime(')) return null;
  return { source, body };
}

function build(source) {
  try {
    // The compiler is used only on installation or update. Keep its
    // working memory and Node's type-strip warning out of running Pi
    // and attach processes. The child reads source, never executes it.
    const program = 'process.stdout.write(require("node:module").stripTypeScriptTypes(' +
      'require("node:fs").readFileSync(0, "utf8"), { mode: "strip" }))';
    const result = spawnSync(process.execPath, ["--permission", "--disable-warning=ExperimentalWarning", "-e", program], {
      input: source, env: { SystemRoot: process.env.SystemRoot }, stdio: ["pipe", "pipe", "ignore"],
      encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 15000, windowsHide: true,
    });
    if (result.error || result.status !== 0) throw new Error();
    const stripped = result.stdout;
    // Only the generated assembler's built-in imports and single
    // default factory are accepted. Syntax-check without executing it.
    if (!/^export default function\s*\(/m.test(stripped) || stripped.includes("__importPi")) throw new Error();
    const plain = stripped
      .replace(/^import \* as (\w+) from ("node:\w+");\r?$/gm, "const $1 = require($2);")
      .replace(/^import \{ ([\w, ]+) \} from ("node:\w+");\r?$/gm, "const { $1 } = require($2);")
      .replace(/^export \{ PROTOCOL \};\r?$/gm, "")
      .replace(/^export default function\s*\(/m, "return function (")
      .replace(/^export (?=(?:const|let|class|function|async function)\b)/gm, "")
      .replaceAll('import("@earendil-works/pi-coding-agent")', "__importPi()");
    const body = '"use strict";\nmodule.exports = function piRemoteRuntime(__importPi) {\n' + plain + "\n};\n";
    new Script(body, { filename: runtimeName });
    return Buffer.from(marker + digest(source) + " " + digest(body) + "\n" + body);
  } catch {
    throw new Error("The Pi extension could not be compiled. Check the release and Node version before retrying.");
  }
}

function payload(entryPath) {
  const file = runtimePath(entryPath);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  return stat.isFile() && stat.size < 16 * 1024 * 1024 ? fs.readFileSync(file) : false;
}

function matches(source, entryPath, installed) {
  if (!installed) return false;
  if (installed.equals(source)) return true;
  return installed.equals(entry) && installedData(payload(entryPath))?.source === digest(source);
}

// An unrelated sibling is left intact. Standalone copies and explicit
// Node configurations without type stripping use the original Pi source.
function plan(source, target) {
  if (!source.length) throw new Error("The Pi extension source is empty.");
  if (path.basename(target) !== "pi-remote-sync.ts" || !source.subarray(0, banner.length).equals(Buffer.from(banner)) ||
      process.features.typescript === false || typeof stripTypeScriptTypes !== "function") return { entry: source };
  const before = payload(target);
  const prior = installedData(before);
  if (before !== null && !prior) return { entry: source };
  const expected = digest(source);
  const next = prior?.source === expected ? before : build(source);
  if (installedData(next)?.source !== expected) throw new Error("Pi extension verification failed.");
  return { entry, next, before };
}

function installedSource(file) {
  const installed = fs.readFileSync(file);
  return installed.equals(entry) ? installedData(payload(file))?.body : installed;
}

function backupPayload(file, installed) {
  if (!installed.equals(entry)) return null;
  const bytes = payload(file);
  return installedData(bytes) ? bytes : null;
}

module.exports = { runtimeName, runtimePath, installedSource, backupPayload, matches, plan };
