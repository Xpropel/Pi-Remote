"use strict";
// Run only as the device user. The SSH installer holds a kernel lock
// while this module switches the kit and the Pi profile together.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { autoProfilePath, deviceKeyFilePath, inspectAttachWindow, piDirectory, resolveAttachFile } = require("../lib/attach-env.cjs");
const { liveOwner } = require("../lib/window-control.cjs");
const { installError, syncDeviceKit } = require("../lib/sync-profile.cjs");
const { join, dirname, basename } = path;

const info = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sha = input => createHash("sha256").update(input).digest("hex");
const fail = message => { throw new Error(message); };
const changed = () => fail("The installation changed during publication. Keep both directories and the recovery record for inspection.");
const receipt = ".pi-remote-kit.json";
const inside = (file, root) => file === root || file.startsWith(root + "/");

function identity(folder) {
  const st = info(folder);
  if (!st) return null;
  if (!st.isDirectory()) fail("Expected a directory without links at " + basename(folder));
  return st.dev + ":" + st.ino + ":" + st.birthtimeNs;
}

function read(file, limit = 1024 * 1024) {
  const st = info(file);
  if (!st) return null;
  if (!st.isFile() || st.nlink !== 1n || st.size > limit) fail("Check the private file at " + basename(file));
  return fs.readFileSync(file, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW });
}

function sync(folder) {
  const fd = fs.openSync(folder, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function move(from, to, id) {
  if (!id || identity(from) !== id || info(to)) changed();
  fs.renameSync(from, to);
  sync(dirname(from));
  if (dirname(to) !== dirname(from)) sync(dirname(to));
}

function write(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600, flag: "wx", flush: true });
  sync(dirname(file));
}

// Only a previously verified, unmodified distribution with a redundant
// .env can be retired. Extra user files, permissions, links, configuration
// changes and unreadable files all keep the older copy for review.
function fingerprint(root) {
  const hash = createHash("sha256");
  let cap = 64 * 1024 * 1024, count = 4096;
  function walk(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      if (!rel && [receipt, ".env"].includes(name)) continue;
      const file = join(dir, name), key = rel + name;
      const st = info(file);
      if (!st || --count < 0) fail("Unexpected installation size.");
      hash.update(JSON.stringify([key, String(st.mode), String(st.uid), String(st.gid)]));
      if (st.isDirectory()) walk(file, key + "/");
      else if (st.isSymbolicLink()) hash.update(JSON.stringify(fs.readlinkSync(file)));
      else if (st.isFile() && st.nlink === 1n && st.size <= cap) {
        hash.update(sha(read(file, cap)));
        cap -= Number(st.size);
      } else fail("The staged distribution contains an unexpected file.");
    }
  }
  walk(root, "");
  return hash.digest("hex");
}

// Pairing writes the identity next to .env by default. Keep paths outside
// the kit in place. Resolve relative paths using the launcher's own rules
// and never copy through a symlink or into an executable part of the kit.
function deviceFiles(root) {
  const config = join(root, ".env");
  const files = new Map([[".env", read(config)]]);
  const attach = resolveAttachFile(config);
  const identityFile = deviceKeyFilePath(config);
  const control = attach + ".control.json";
  for (const file of [identityFile, control]) {
    const name = path.relative(root, file);
    if (name === ".." || name.startsWith("../")) {
      const resolved = resolvedLocation(file);
      if (inside(resolved, root)) fail("Use the direct path to a local device file.");
      if ([file, resolved].some(location => inside(location, root + ".releases"))) {
        fail("Keep the device identity and launcher state outside the rotating release directory.");
      }
      continue;
    }
    const parts = name.split("/");
    if (!name || files.has(name) || [receipt, "deploy", "protocol", "relay", "extension", "node_modules",
        "package.json", "package-lock.json", ".pi-remote-device.pending"].includes(parts[0])) {
      fail("Move private device files outside the installation code before updating.");
    }
    let dir = root;
    for (const segment of parts.slice(0, -1)) {
      dir = join(dir, segment);
      if (!identity(dir)) break;
    }
    files.set(name, read(file));
  }
  return { files, attach };
}

function sameFiles(a, b) {
  if (a.size !== b.size) return false;
  for (const [name, bytes] of a) {
    if (bytes ? !b.get(name)?.equals(bytes) : b.get(name) !== null) return false;
  }
  return true;
}

function stopped(file) {
  if (inspectAttachWindow(file).running || liveOwner(file)) {
    fail("The device launcher is active. Finish running work and stop the launcher before updating this kit.");
  }
}

function redundant(dir, target) {
  try {
    const marker = read(join(dir, receipt), 512);
    if (!marker || marker.toString() !== fingerprint(dir)) return false;
    const { files } = deviceFiles(target);
    for (const [name, current] of files) {
      const previous = read(join(dir, name));
      if (previous && !current?.equals(previous)) return false;
    }
    return true;
  } catch { return false; }
}

function paths(target) {
  const store = target + ".releases", root = join(store, "pending");
  return { target, store, root, before: join(root, "before"), next: join(root, "next"),
    previous: join(store, "previous"), plan: join(root, "plan.json"), commit: join(root, "confirmed") };
}

// Resolve the nearest existing ancestor so a selected (possibly
// symlinked) Pi profile cannot disappear inside the kit being switched.
function resolvedLocation(file) {
  let cursor = path.resolve(file);
  while (!info(cursor)) cursor = dirname(cursor);
  return join(fs.realpathSync.native(cursor), path.relative(cursor, file));
}

function separateProfile(target) {
  const profile = dirname(autoProfilePath());
  const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  const sessions = override ? piDirectory(override) : join(profile, "sessions");
  // A link itself can move with the old kit, even if its destination
  // remains accessible. Neither end may depend on a rotating directory.
  for (const file of [profile, sessions]) {
    if ([file, resolvedLocation(file)].some(location => inside(location, target) || inside(location, target + ".releases"))) {
      fail("Keep the Pi profile and session directory outside the device kit and its release directory. " +
        "Check PI_CODING_AGENT_DIR and PI_CODING_AGENT_SESSION_DIR.");
    }
  }
}

function storeFor(target, create) {
  const loc = paths(target);
  const owner = "pi-remote.device-kit.v1\n" + sha(target);
  if (!identity(loc.store)) {
    if (!create) return null;
    const init = fs.mkdtempSync(loc.store + ".init-");
    write(join(init, "owner"), owner);
    move(init, loc.store, identity(init));
  }
  if (read(join(loc.store, "owner"), 256)?.toString() !== owner) {
    fail("This directory already exists and does not belong to the device installer. Keep it and check the selected path.");
  }
  return loc;
}

function confirm(loc, state) {
  // A short write, full disk or crash must never leave a partial commit
  // flag. The real profile receipt can be checked again on the next run.
  const stage = join(loc.root, "confirm-" + randomUUID());
  try {
    write(stage, state.id);
    if (info(loc.commit)) changed();
    fs.renameSync(stage, loc.commit);
    sync(loc.root);
  } finally {
    try { fs.unlinkSync(stage); } catch {}
  }
}

function finish(loc, state) {
  const saved = join(loc.store, "saved-" + state.id);
  if (identity(loc.target) !== state.next) changed();
  if (state.before) {
    if (state.previous && identity(loc.previous) === state.previous) move(loc.previous, saved, state.previous);
    if (identity(loc.previous) !== state.before) move(loc.before, loc.previous, state.before);
  }
  if (identity(loc.previous) !== (state.before || state.previous)) changed();
  const done = join(loc.store, "completed-" + state.id);
  move(loc.root, done, identity(loc.root));
  // Never remove a directory supplied by the operator while cleaning
  // metadata. Cleanup cannot change a completed installation into a rollback.
  try {
    for (const file of ["confirmed", "plan.json"]) fs.unlinkSync(join(done, file));
    fs.rmdirSync(done);
  } catch { console.log("WARN kept " + done); }
  if (state.previous && state.before) {
    try {
      if (identity(saved) === state.previous && redundant(saved, loc.target)) {
        fs.rmSync(saved, { recursive: true });
        return;
      }
    } catch {}
    console.log("WARN kept " + saved);
  }
}

function restore(loc, state) {
  const current = identity(loc.target);
  if (identity(loc.previous) !== state.previous || (current && ![state.before, state.next].includes(current))) changed();
  if (state.before && current !== state.before && identity(loc.before) !== state.before) changed();
  if (current === state.next) move(loc.target, loc.next, state.next);
  if (state.before && current !== state.before) move(loc.before, loc.target, state.before);
  if (identity(loc.target) !== state.before || identity(loc.next) !== state.next) changed();
  const failed = join(loc.store, "failed-" + state.id);
  move(loc.root, failed, identity(loc.root));
  console.log("OK restored " + failed);
}

// The journal contains identities, never arbitrary paths to rename or
// delete. Resolve a partial extension transaction before choosing a tree.
function recover(loc) {
  if (!loc || !identity(loc.root)) return false;
  let state;
  try { state = JSON.parse(read(loc.plan, 4096)); } catch {}
  const valid = id => typeof id === "string" && /^\d+:\d+:\d+$/.test(id);
  if (state?.version !== 1 || typeof state.id !== "string" || !/^[a-f0-9-]{36}$/.test(state.id) ||
      !valid(state.next) || ![state.previous, state.before].every(id => id === null || valid(id)) ||
      state.scope !== sha(JSON.stringify([loc.target, autoProfilePath()]))) {
    fail("Cannot identify the interrupted update. Check the original device directory and Pi profile.");
  }
  const commit = read(loc.commit, 64);
  if (commit && commit.toString() !== state.id) changed();
  if (commit || (identity(loc.target) === state.next && syncDeviceKit("recover", loc.target))) {
    if (!commit) confirm(loc, state);
    finish(loc, state);
    console.log("OK recovered");
    return true;
  }
  restore(loc, state);
  return false;
}

function publish(stage, target) {
  const before = identity(target);
  if (before) {
    const extras = fs.readdirSync(target).filter(name => name !== ".env");
    if (extras.length && (!info(join(target, "deploy/linux/device.cjs"))?.isFile() ||
        !info(join(target, "deploy/attach.cjs"))?.isFile() || info(join(target, ".git")) || info(join(target, "ui")))) {
      fail("Choose an empty directory or a Pi Remote device kit. This path contains other files.");
    }
  }
  const { files, attach } = deviceFiles(target);
  stopped(attach);
  for (const [name, bytes] of files) {
    if (!bytes) continue;
    const destination = join(stage, name);
    fs.mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    write(destination, bytes);
    if (!read(destination)?.equals(bytes)) fail("Could not verify the local device configuration.");
  }
  console.log(files.get(".env") ? "OK env_kept" : "OK env_absent");
  syncDeviceKit("preflight", target);
  const loc = storeFor(target, true);
  if (identity(loc.root)) fail("Resolve the interrupted device update first.");
  const state = { version: 1, id: randomUUID(), scope: sha(JSON.stringify([target, autoProfilePath()])),
    next: identity(stage), before, previous: identity(loc.previous) };
  write(join(stage, receipt), fingerprint(stage));
  const prep = join(loc.store, "start-" + state.id);
  fs.mkdirSync(prep, { mode: 0o700 });
  write(join(prep, "plan.json"), JSON.stringify(state));
  stopped(attach);
  if (!sameFiles(files, deviceFiles(target).files)) changed();
  move(stage, join(prep, "next"), state.next);
  move(prep, loc.root, identity(prep));
  try {
    if (before) move(target, loc.before, before);
    move(loc.next, target, state.next);
    // A separate process can be interrupted mid-profile-write. Its receipt
    // and undo log decide which installation should survive.
    // Resolve relative profile overrides from the same login directory
    // as preflight and recovery, even after moving the candidate into place.
    const child = spawnSync(process.execPath, ["-e",
      'require(process.argv[1]).syncDeviceKit("install", process.argv[2])',
      join(target, "deploy/lib/sync-profile.cjs"), target],
      { stdio: ["ignore", "ignore", "pipe"] });
    if (child.status !== 0 || !syncDeviceKit("recover", target)) {
      fail("The Pi extension could not be installed. Check the device profile and available space.");
    }
    confirm(loc, state);
    finish(loc, state);
  } catch (error) {
    if (!recover(loc)) throw error;
  }
  console.log("OK swapped " + target);
  console.log("OK extension_synced");
}

function main(action, stage, target) {
  if (process.platform !== "linux" || !["recover", "install"].includes(action) ||
      !target || !path.isAbsolute(target) || target === "/" || dirname(stage) !== dirname(target) ||
      !basename(stage).startsWith(basename(target) + ".new.") || !identity(stage)) fail("Invalid device staging directory.");
  separateProfile(target);
  const loc = storeFor(target, false);
  recover(loc);
  if (action === "install") publish(stage, target);
}

if (require.main === module) {
  try {
    main(process.argv[2], process.argv[3], process.argv[4]);
  } catch (error) {
    console.error("Device update stopped.", error instanceof SyntaxError ? "Check the device installation files." : installError(error));
    process.exitCode = 1;
  }
}
module.exports = { main, fingerprint };
