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

const receiptName = ".pi-remote-extension.json";
const receiptPath = target => path.join(path.dirname(path.dirname(target)), receiptName);
const fileLimit = 16 * 1024 * 1024;
const hasCompiler = process.features.typescript !== false && typeof stripTypeScriptTypes === "function";

// The profile itself can be explicitly selected via a symlink, but its
// extensions directory must not redirect a write to some other location.
function checkDirectory(target) {
  const stat = fs.lstatSync(path.dirname(target), { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error("Pi's extensions path is not a regular directory. Check PI_CODING_AGENT_DIR and any directory link. No files were replaced.");
  }
}

function readPart(file, limit = fileLimit) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size >= limit) {
    throw new Error("Expected a single regular file for " + path.basename(file) +
      ". Check its size and any links in the selected Pi profile before retrying.");
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const current = fs.fstatSync(fd);
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size || current.nlink !== 1) {
      throw new Error("Pi extension files changed. Check the selected profile and retry.");
    }
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function receiptOf(bytes) {
  if (!bytes) return null;
  try {
    const value = JSON.parse(bytes.toString("utf8"));
    const hex = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
    if (value?.format === "pi-remote.extension.v1" && Object.keys(value).length === 4 &&
        hex(value.source) && hex(value.entry) && (value.runtime === null || hex(value.runtime))) return value;
  } catch {}
  return null;
}

function conflict(part, command = "node deploy/lib/sync-profile.cjs --replace-extension") {
  return Object.assign(new Error("The Pi extension " + part +
    " is customized or unrecognized. It was kept. Review the files first. To back up and replace this installation, run " + command + "."), {
    code: "extension_conflict",
  });
}

// Entry and runtime are checked independently. The installation receipt
// lives outside Pi discovery. It is local update bookkeeping, never a
// signature or a reason to trust a downloaded package.
function inspect(source, target) {
  checkDirectory(target);
  const canonical = path.basename(target) === "pi-remote-sync.ts" && path.basename(path.dirname(target)) === "extensions";
  const prior = readPart(target);
  const before = canonical ? readPart(runtimePath(target)) : null;
  const record = canonical ? readPart(receiptPath(target), 4096) : null;
  const known = receiptOf(record);
  const currentSource = digest(source);
  const raw = prior?.equals(source);
  const loader = prior?.equals(entry);
  const data = installedData(before);
  let owned = before && known?.runtime && known.runtime === digest(before);
  // An installation from before receipts can be adopted if both artifacts
  // are reproducible from the actual source. A generated banner on its own
  // is not evidence that a local TypeScript file is unmodified.
  if (!record && loader && before && data?.source === currentSource && hasCompiler) {
    owned = before.equals(build(source));
  }
  let problem = null;
  if (record && !known) problem = "receipt";
  else if (prior && !raw && !loader && known?.entry !== digest(prior)) problem = "entry";
  else if (before && (loader || known?.runtime) && !owned) problem = "runtime";
  const current = !problem && !!(raw || (loader && data?.source === currentSource && owned));
  return { target, canonical, prior, before, record, known, data, owned, current, problem };
}

function plan(source, state, { replace = false, managed = true } = {}) {
  if (!source.length) throw new Error("The Pi extension source is empty.");
  if (state.problem && !replace) throw conflict(state.problem);
  const expected = digest(source);
  const generated = source.subarray(0, banner.length).equals(Buffer.from(banner));
  // An unrelated, inactive sibling is left alone. A modified active
  // runtime can only be replaced after an explicit backup of the pair.
  const available = !state.before || state.owned ||
    (replace && state.problem && (state.prior?.equals(entry) || state.known?.runtime));
  const compile = managed && state.canonical && hasCompiler && generated && available;
  const next = compile ? (state.owned && state.data?.source === expected ? state.before : build(source)) : null;
  if (next && installedData(next)?.source !== expected) throw new Error("Pi extension verification failed.");
  const installed = next ? entry : source;
  const receipt = state.canonical ? Buffer.from(JSON.stringify({
    format: "pi-remote.extension.v1", source: expected, entry: digest(installed),
    runtime: next ? digest(next) : state.owned ? digest(state.before) : null,
  }) + "\n") : null;
  // A rename can overwrite a read-only file on POSIX. Respect a local
  // read-only choice even when its parent directory would allow that.
  for (const [file, previous, replacement] of [[state.target, state.prior, installed],
    [runtimePath(state.target), state.before, next], [receiptPath(state.target), state.record, receipt]]) {
    if (!previous || !replacement || previous.equals(replacement)) continue;
    if (process.platform !== "win32" && !(fs.lstatSync(file).mode & 0o222)) {
      throw Object.assign(new Error("Read-only Pi extension file. Check permissions before retrying."), { code: "EACCES" });
    }
    fs.accessSync(file, fs.constants.W_OK);
  }
  return { entry: installed, next, receipt };
}

function installedSource(file) {
  const installed = fs.readFileSync(file);
  return installed.equals(entry) ? installedData(readPart(runtimePath(file)))?.body : installed;
}

module.exports = { runtimeName, runtimePath, receiptName, receiptPath, installedSource, checkDirectory, inspect, plan, conflict };
