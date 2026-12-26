"use strict";
// An interrupted component update must be recoverable before loading the
// new launcher. Keep the transaction independent of the installed modules.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const pendingFile = root => path.join(root, ".pi-remote-device.pending");
const extension = "extension/pi-remote-sync.ts";
// Stable on-disk feature declaration. A stopped swap can restart with
// either version of this module before any other code is available.
const RECEIPT_RECOVERY = 1;
const support = new Set(["protocol/v5.json", "relay/protocol.json", "relay/dirLock.js",
  "relay/util.js", "relay/access.js", "relay/readiness.js"]);
const digest = bytes => bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const scriptName = /^deploy\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:cjs|js|mjs|ps1|cmd|sh|html)$/;
const allowed = name => name === extension || support.has(name) || scriptName.test(name);
// Incoming archives also carry team, server and setup tools. Those do
// not belong to a running workstation and may target another service
// version. Keep the broader 'allowed' check above for journal recovery.
function component(name) {
  if (support.has(name) || name === extension) return true;
  if (name.startsWith("deploy/lib/")) {
    return !/^deploy\/lib\/(?:personal-|web-releases\.|relay-release\.)/.test(name);
  }
  return /^deploy\/(?:(?:linux|darwin)\/(?:device\.(?:cjs|sh)|supervise-attach\.sh)|attach\.(?:cjs|cmd|sh)|start-pi\.(?:cmd|sh)|sync-extension\.(?:ps1|sh)|(?:session-library|run-pi-hidden|qr|cloudflared)\.cjs|qrcode\.js)$/.test(name);
}
const MAX_FILES = 512;
const MAX_BYTES = 32 * 1024 * 1024;

function regular(file) {
  const info = stat(file);
  if (!info) return { bytes: null, mode: null };
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Expected a regular component file.");
  return { bytes: fs.readFileSync(file), mode: info.mode & 0o777 };
}

function target(paths, name) {
  // Recovery runs before any newly installed helper can be required.
  if (name === "@installed" || name === "@runtime" || name === "@receipt") {
    const dir = path.dirname(paths.installed);
    const info = stat(dir);
    if (info && !info.isDirectory()) throw new Error("Check the Pi extensions directory before recovering.");
    if (name === "@runtime") return path.join(dir, ".pi-remote-sync.cjs");
    if (name === "@receipt") return path.join(path.dirname(dir), ".pi-remote-extension.json");
    return paths.installed;
  }
  if (name === "@restart") return paths.marker;
  if (!allowed(name)) throw new Error("Unknown component file.");
  const parts = name.split("/");
  let file = paths.root;
  for (const part of parts.slice(0, -1)) {
    file = path.join(file, part);
    const existing = stat(file);
    if (existing && !existing.isDirectory()) throw new Error("Unexpected link or file in the component directory.");
  }
  return path.join(file, parts.at(-1));
}

function filesUnder(root, strict) {
  const names = [];
  let size = 0;
  const add = name => {
    if (!component(name)) return;
    const file = target({ root }, name);
    const info = stat(file);
    if (!info) return;
    if (!info.isFile()) {
      if (strict) throw new Error("The component package contains an unexpected link or directory.");
      return;
    }
    size += info.size;
    if (size > MAX_BYTES || names.length >= MAX_FILES) throw new Error("The component files exceed the supported size.");
    names.push(name);
  };
  function walk(relative) {
    const dir = path.join(root, relative);
    const info = stat(dir);
    if (!info) return;
    if (!info.isDirectory()) throw new Error("Expected a component directory.");
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      if (item.name.startsWith(".") || item.name === "node_modules") continue;
      const name = relative + "/" + item.name;
      if (item.isDirectory() && /^[A-Za-z0-9_-]+$/.test(item.name)) walk(name);
      else if (allowed(name)) add(name);
      else if (strict && item.isSymbolicLink()) throw new Error("Unexpected component link.");
    }
  }
  walk("deploy");
  for (const name of support) add(name);
  add(extension);
  return names;
}

// Check data and shell dependencies that a require() of attach cannot see.
// All four runtime copies must agree before setup or a component swap.
function validateRuntime(root) {
  const text = name => regular(target({ root }, name)).bytes?.toString("utf8");
  const scripts = ["deploy/start-pi.sh", "deploy/linux/supervise-attach.sh", "deploy/darwin/supervise-attach.sh"];
  const shells = scripts.map(text).filter(Boolean);
  const helper = text("deploy/lib/launch-values.sh") || "";
  if ((shells.some(code => code.includes("lib/launch-values.sh")) && !/\bread_pi_launch_values\s*\(\s*\)/.test(helper)) ||
      (shells.some(code => code.includes("run_pi_with_signals")) && !/\brun_pi_with_signals\s*\(\s*\)/.test(helper))) {
    throw new Error("Missing launcher helper. Restore deploy/lib/launch-values.sh from the same release.");
  }
  if (text("deploy/lib/sync-profile.cjs")?.includes("./extension-runtime.cjs") &&
      !text("deploy/lib/extension-runtime.cjs")) {
    throw new Error("Missing extension installer. Restore deploy/lib from the same release.");
  }
  const source = text("protocol/v5.json");
  const relay = text("relay/protocol.json");
  const ext = text(extension) || "";
  const parse = value => {
    try { return JSON.parse(value); }
    catch { throw new Error("Invalid protocol data in the device package."); }
  };
  const equal = require("node:util").isDeepStrictEqual;
  if (!source || !relay) throw new Error("The device package is missing a required protocol file.");
  const proto = parse(source);
  if (!equal(proto, parse(relay))) throw new Error("Device and relay protocol files differ.");
  if (proto?.proto !== 5 || proto.minProto !== 5) {
    throw new Error("This installation requires a complete protocol 5 device package.");
  }
  const contract = text("deploy/lib/contract.generated.mjs");
  if (!contract || !/^export const DATA_PROTOCOL = 5;?\r?$/m.test(contract)) {
    throw new Error("Missing or incompatible device data contract. Restore the complete release.");
  }
  const block = /^\/\/ @@PROTOCOL_BEGIN[^\n]*\nconst PROTOCOL = ([\s\S]*?) as const;\r?\n\/\/ @@PROTOCOL_END\s*$/m.exec(ext);
  if (!block || ext.match(/^\/\/ @@PROTOCOL_(?:BEGIN|END)/gm)?.length !== 2 || !equal(proto, parse(block[1]))) {
    throw new Error("Device and extension protocol files differ. Restore them from the same release.");
  }
}

function validatePackage(root, source) {
  const incoming = filesUnder(source, true);
  if (!incoming.includes("deploy/attach.cjs") || !incoming.includes(extension)) {
    throw new Error("The device package is missing deploy/attach.cjs or extension/pi-remote-sync.ts");
  }
  // Verify the incoming runtime alone. A healthy older install must not
  // conceal a missing import. The destination is touched only by prepare().
  const scratch = fs.mkdtempSync(path.join(path.dirname(source), "verify-"));
  try {
    for (const name of incoming) {
      const file = path.join(scratch, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.copyFileSync(target({ root: source }, name), file);
      target({ root }, name);
    }
    validateRuntime(scratch);
    const parse = [
      'const src = require("node:fs").readFileSync("extension/pi-remote-sync.ts", "utf8")',
      'const js = require("node:module").stripTypeScriptTypes(src, { mode: "transform" })',
      'new (require("node:vm").SourceTextModule)(js)',
      'if (!/^export default /m.test(js)) process.exitCode = 1',
      'if (require("./deploy/lib/contract.generated.mjs").DATA_PROTOCOL !== 5) process.exitCode = 1',
      'if (typeof require("./deploy/attach.cjs").AttachController !== "function") process.exitCode = 1',
    ].join("; ");
    const check = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + fs.realpathSync(scratch),
      "--experimental-vm-modules", "-e", parse], {
      cwd: scratch, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, stdio: "ignore", timeout: 15000,
    });
    if (check.error || check.status !== 0) throw new Error("The device package could not load its launcher or extension. Check the package and Node version.");
    return incoming;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

// Do not download or rotate a customized extension. Repeat this check
// immediately before preparing the transaction in case a local edit raced
// the download. Only an interactive local installer can accept replacement.
function inspectInstalled(root, installed) {
  const runtime = require("./extension-runtime.cjs");
  const profile = path.dirname(path.dirname(installed));
  if (path.basename(path.dirname(installed)) === "extensions" && stat(path.join(profile, ".pi-remote-extension.pending"))) {
    throw new Error("A Pi extension sync is pending. Let it finish or rerun the local extension sync before updating components.");
  }
  const previous = regular(target({ root }, extension)).bytes;
  const state = runtime.inspect(previous || Buffer.alloc(0), installed);
  if (state.problem) throw runtime.conflict(state.problem);
  if (state.known && previous && state.known.source !== digest(previous)) throw runtime.conflict("source");
  return state;
}

function copyBackup(root, agent, installed) {
  const state = inspectInstalled(root, installed);
  const parent = path.join(agent, "component-backup");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, Date.now() + "-"));
  for (const name of filesUnder(root, false)) {
    const dest = path.join(dir, name === extension ? "extension-pi-remote-sync.ts" : name);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(root, name), dest);
  }
  const backup = (name, bytes) => fs.writeFileSync(path.join(dir, name), bytes, { flag: "wx", mode: 0o600 });
  if (state.prior) backup("previous-installed-extension.ts", state.prior);
  if (state.owned) backup(".pi-remote-sync.cjs", state.before);
  if (state.record) backup(".pi-remote-extension.json", state.record);
  return dir;
}

function syncParent(file) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = fs.openSync(path.dirname(file), "r");
    fs.fsyncSync(fd);
  } catch (e) {
    if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(e.code)) throw e;
  } finally { if (fd != null) fs.closeSync(fd); }
}

const temporary = (file, id) => path.join(path.dirname(file), ".pi-component-" + id + ".tmp");
const content = file => digest(regular(file).bytes);
function publish(file, bytes, mode, prior, id) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = temporary(file, id);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      if (fs.fstatSync(fd).size !== bytes.length) throw new Error("Incomplete component write.");
      if (process.platform !== "win32") fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (content(file) !== prior) throw new Error("A component changed during the update.");
    if (prior === null) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
    syncParent(file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function stateOf(paths, entry) {
  const now = regular(target(paths, entry.name));
  const hash = digest(now.bytes);
  const matches = mode => process.platform === "win32" || now.mode === mode;
  if (hash === entry.after && matches(entry.mode)) return "after";
  if (hash === entry.before && matches(entry.priorMode)) return "before";
  return "conflict";
}

// A crash can occur just after an exclusive link, before the temporary
// name is removed. Include the journal's own parent in that cleanup.
function clearTemps(paths, record) {
  const files = [pendingFile(paths.root), ...record.entries.map(entry => target(paths, entry.name))];
  for (const tmp of new Set(files.map(file => temporary(file, record.id)))) {
    fs.rmSync(tmp, { force: true });
  }
}

function clearRecord(paths, record) {
  const journal = pendingFile(paths.root);
  clearTemps(paths, record);
  fs.unlinkSync(journal);
  syncParent(journal);
}

function rollback(paths, record) {
  const states = record.entries.map(entry => stateOf(paths, entry));
  if (states.includes("conflict")) {
    throw new Error("Files changed after an interrupted device update. Keep the private recovery record and compare the component backup before retrying.");
  }
  clearTemps(paths, record);
  for (let i = record.entries.length - 1; i >= 0; i--) {
    if (states[i] === "before") continue;
    const entry = record.entries[i];
    const file = target(paths, entry.name);
    if (entry.bytes === null) {
      if (content(file) !== entry.after) throw new Error("A new component changed. Its recovery record was kept.");
      fs.unlinkSync(file);
      syncParent(file);
    } else {
      publish(file, Buffer.from(entry.bytes, "base64"), entry.priorMode, entry.after, record.id);
    }
  }
  for (const name of record.dirs.slice().sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(path.join(paths.root, name)); } catch { /* Keep any new user files. */ }
  }
}

function scopeOf(paths) {
  return digest(JSON.stringify([paths.root, paths.installed, paths.marker]));
}

function validateRecord(record, paths) {
  const validMode = n => Number.isSafeInteger(n) && n >= 0 && n <= 0o777;
  const validDigest = s => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
  const entries = record?.entries;
  const valid = record?.v === 1 && /^[a-f0-9-]{36}$/.test(record.id) &&
    record.scope === scopeOf(paths) && Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff &&
    (record.birth == null || (typeof record.birth === "string" && /^\d+$/.test(record.birth))) &&
    Array.isArray(entries) && entries.length > 0 && entries.length <= MAX_FILES + 4 &&
    new Set(entries.map(e => e?.name)).size === entries.length &&
    entries.every(e => typeof e?.name === "string" && (allowed(e.name) || e.name === "@installed" || e.name === "@runtime" || e.name === "@receipt" || e.name === "@restart") &&
      validDigest(e.after) && validMode(e.mode) && (e.before === null
        ? e.bytes === null && e.priorMode === null
        : validMode(e.priorMode) && validDigest(e.before) && typeof e.bytes === "string" && digest(Buffer.from(e.bytes, "base64")) === e.before)) &&
    Array.isArray(record.dirs) && record.dirs.every(dir => typeof dir === "string" && entries.some(e => e.name.startsWith(dir + "/")));
  if (!valid) throw new Error("Check the checkout, Pi profile and private device update record before retrying.");
}

// The files being repaired can include relay/dirLock.js. Do not import
// them to decide whether another process is still writing this checkout.
function writerIdentity(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { stopped: /^[ZX]$/.test(fields[0]), birth: /^\d+$/.test(fields[19]) ? fields[19] : null };
  } catch { return null; }
}

function writerActive(record) {
  if (record.pid === process.pid) return false;
  try { process.kill(record.pid, 0); }
  catch (e) { return e.code !== "ESRCH"; }
  const identity = writerIdentity(record.pid);
  return !identity?.stopped && !(record.birth && identity?.birth && record.birth !== identity.birth);
}

function recover(paths, checkOnly = false) {
  const journal = pendingFile(paths.root);
  if (!stat(journal)) return false;
  if (checkOnly) throw new Error("A device update was interrupted. Start attach with the original profile to recover.");
  const bytes = regular(journal).bytes;
  let record;
  try { record = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("Unreadable private device update record. Keep the record and check the component backup."); }
  validateRecord(record, paths);
  if (writerActive(record)) throw new Error("Another device update is still running.");
  if (!record.entries.every(entry => stateOf(paths, entry) === "after")) rollback(paths, record);
  clearRecord(paths, record);
  return true;
}

function recoverAtStartup(root, env, argv, checkOnly = false) {
  if (!stat(pendingFile(root))) return false;
  const settings = require("./attach-paths.cjs");
  const file = settings.resolveEnvFile(argv, env, root);
  const agent = path.dirname(settings.resolveAttachFile(file.path, env));
  const profile = env.PI_CODING_AGENT_DIR ? settings.agentDirectory(env) : agent;
  return recover({ root, installed: path.join(profile, "extensions", "pi-remote-sync.ts"),
    marker: path.join(agent, "operation-pending.json") }, checkOnly);
}

function prepare(paths, source, names, restart) {
  const changes = new Map();
  const dirs = new Set();
  let size = 0;
  function add(name, next, mode, expected) {
    const file = target(paths, name);
    const previous = regular(file);
    const priorMode = previous.mode;
    const before = digest(previous.bytes);
    if (expected !== undefined && digest(expected) !== before) throw new Error("A component changed during the update.");
    const after = digest(next);
    // Only a newly installed executable gets the conventional 0755.
    // Preserve any narrower group and other permissions on existing scripts.
    if (name.endsWith(".sh") && next.subarray(0, 2).toString() === "#!") {
      mode = priorMode == null ? 0o755 : priorMode | 0o100;
    }
    mode ??= priorMode ?? 0o644;
    if (before === after && (process.platform === "win32" || mode === priorMode)) return;
    if (!name.startsWith("@")) {
      for (let dir = path.posix.dirname(name); dir !== "."; dir = path.posix.dirname(dir)) {
        if (!stat(path.join(paths.root, dir))) dirs.add(dir);
      }
    }
    size += previous.bytes?.length || 0;
    if (size > MAX_BYTES / 2) throw new Error("The existing device files are too large for a safe automatic update.");
    changes.set(name, { next, entry: { name, before, priorMode, bytes: previous.bytes?.toString("base64") ?? null, after, mode } });
  }
  // Keep the small recovery path usable even if a later dependency has
  // not yet been installed. Rollback visits the reverse order.
  const first = ["deploy/lib/attach-paths.cjs", "deploy/lib/component-update.cjs", "deploy/lib/launch-values.sh"];
  const order = [...first.filter(name => names.includes(name)), ...names.filter(name => !first.includes(name))];
  for (const name of order) {
    const { bytes } = regular(target({ root: source }, name));
    if (!bytes) throw new Error("A component package file is missing.");
    add(name, bytes);
  }
  if (restart) {
    const original = target(paths, extension);
    if (paths.installed !== original) {
      const runtime = require("./extension-runtime.cjs");
      const state = inspectInstalled(paths.root, paths.installed);
      const helper = "deploy/lib/extension-runtime.cjs";
      // A future release may use a different loader. The incoming
      // standalone source is portable across both installers.
      const compatible = !names.includes("deploy/lib/sync-profile.cjs") || (names.includes(helper) &&
        regular(target({ root: source }, helper)).bytes.equals(fs.readFileSync(require.resolve("./extension-runtime.cjs"))));
      const install = runtime.plan(regular(target({ root: source }, extension)).bytes, state, { managed: compatible });
      if (install.next) add("@runtime", install.next, 0o600, state.before);
      add("@installed", install.entry, 0o600, state.prior);
      if (install.receipt) add("@receipt", install.receipt, 0o600, state.record);
    }
    const recovery = changes.get("deploy/lib/component-update.cjs");
    if (changes.has("@receipt") && recovery) {
      const declared = /^const RECEIPT_RECOVERY = (\d+);\r?$/m.exec(recovery.next.toString("utf8"));
      if (!declared || Number(declared[1]) < RECEIPT_RECOVERY) {
        throw new Error("This device package cannot recover an extension receipt update. No files were replaced. Use a newer device package.");
      }
    }
    if (stat(paths.marker)) throw new Error("An earlier device operation is still pending. Check the operation record.");
    add("@restart", Buffer.from(JSON.stringify(restart)), 0o600);
  }
  const record = { v: 1, scope: scopeOf(paths), id: randomUUID(), pid: process.pid, birth: writerIdentity(process.pid)?.birth ?? null,
    entries: [...changes.values()].map(change => change.entry), dirs: [...dirs] };
  const journal = pendingFile(paths.root);
  let active = false;
  return {
    record,
    begin() {
      if (!changes.size) return;
      validateRecord(record, paths);
      publish(journal, Buffer.from(JSON.stringify(record)), 0o600, null, record.id);
      active = true;
    },
    apply(group) {
      for (const [name, { entry, next }] of changes) {
        const phase = name === "@runtime" || name === "@receipt" ? "@installed" : name.startsWith("@") ? name : "source";
        if (group !== phase) continue;
        if (stateOf(paths, entry) !== "before") throw new Error("A component changed during the update.");
        publish(target(paths, name), next, entry.mode, entry.before, record.id);
      }
    },
    commit() {
      if (!active) return;
      if (!record.entries.every(entry => stateOf(paths, entry) === "after")) throw new Error("Component verification failed.");
      clearRecord(paths, record);
      active = false;
    },
    restore() {
      rollback(paths, record);
      if (active) clearRecord(paths, record);
      active = false;
    },
  };
}

module.exports = { validateRuntime, validatePackage, filesUnder, inspectInstalled, copyBackup, prepare, recover, recoverAtStartup };
