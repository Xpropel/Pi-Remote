"use strict";
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const runtime = require("./extension-runtime.cjs");
const path = require("node:path");
const { autoProfilePath, planAutoProfile, writeAutoProfile } = require("./attach-env.cjs");
const { readCurrent, recoverChanges, saveChanges } = require("./local-config.cjs");

const extension = profile => path.join(path.dirname(profile), "extensions", "pi-remote-sync.ts");
const journal = profile => path.join(path.dirname(profile), ".pi-remote-extension.pending");

function recoverSync(profile, check = false) {
  const pending = journal(profile);
  const record = readCurrent(pending);
  if (!record) return false;
  const target = extension(profile);
  runtime.checkDirectory(target);
  const pair = [target, profile], withRuntime = [runtime.runtimePath(target), ...pair];
  const receipt = runtime.receiptPath(target);
  // Select only locally derived scopes. A three-file journal can be
  // a previous managed install or a standalone one with a receipt.
  let files = pair;
  try {
    const scope = JSON.parse(record.toString("utf8")).scope;
    files = [pair, withRuntime, [...pair, receipt], [...withRuntime, receipt]].find(list =>
      createHash("sha256").update(JSON.stringify(list)).digest("hex") === scope) || pair;
  } catch {}
  return recoverChanges(pending, files, { check });
}

function linked(source, dest) {
  const info = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (!info) return false;
  if (info.isSymbolicLink()) {
    if (fs.realpathSync(source) === fs.realpathSync(dest)) return true;
    throw new Error("The extension is linked to another checkout. Check the Pi extensions directory.");
  }
  if (!info.isFile()) throw new Error("Expected a regular extension file.");
  const src = fs.statSync(source);
  return src.ino !== 0 && src.dev === info.dev && src.ino === info.ino;
}

function extensionStatus(source, dest) {
  runtime.checkDirectory(dest);
  if (linked(source, dest)) return { linked: true, current: true };
  const bytes = fs.readFileSync(source);
  if (!bytes.length) throw new Error("The Pi extension source is empty.");
  return { ...runtime.inspect(bytes, dest), source: bytes };
}

function extensionMatches(source, dest) {
  return extensionStatus(source, dest).current;
}

// Create a new, private directory next to extensions, never inside it.
// Even an explicitly configured recursive extension loader cannot mistake
// these .bak copies for another active TypeScript entry.
function backupCustomized(state) {
  const parent = path.dirname(path.dirname(state.target));
  const dir = fs.mkdtempSync(path.join(parent, "pi-remote-extension-backup-"));
  const saved = [], created = [];
  const write = (name, bytes) => {
    const file = path.join(dir, name);
    const fd = fs.openSync(file, "wx", 0o600);
    created.push(file);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (!fs.readFileSync(file).equals(bytes)) throw new Error("Extension backup mismatch.");
  };
  try {
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
    for (const [name, bytes] of [["entry.ts", state.prior], ["runtime.cjs", state.before], ["receipt.json", state.record]]) {
      if (!bytes) continue;
      write(name + ".bak", bytes);
      saved.push(name);
    }
    const instructions = [
      "Stop Pi and the attach window. This backup belongs to the parent Pi profile.",
      "First move the current files below to a separate folder outside extensions.",
      "Copy each available backup to the indicated location, removing the .bak suffix and using the exact target name.",
      "Leave any originally absent file absent. Restart Pi when finished.",
      "",
      "entry.ts.bak -> extensions/pi-remote-sync.ts",
      "runtime.cjs.bak -> extensions/" + runtime.runtimeName,
      "receipt.json.bak -> " + runtime.receiptName,
      "",
      "Saved files: " + saved.map(name => name + ".bak").join(", "), "",
    ];
    write("RESTORE.txt", Buffer.from(instructions.join("\n")));
    if (process.platform !== "win32") {
      for (const folder of [dir, parent]) {
        const fd = fs.openSync(folder, "r");
        try { fs.fsyncSync(fd); }
        catch (error) { if (!["EINVAL", "ENOTSUP", "EISDIR"].includes(error.code)) throw error; }
        finally { fs.closeSync(fd); }
      }
    }
  } catch (error) {
    // This attempt alone owns the unique directory. Do not touch earlier
    // backups or anything else that appeared there.
    for (const file of created) { try { fs.unlinkSync(file); } catch {} }
    try { fs.rmdirSync(dir); } catch {}
    throw error;
  }
  return dir;
}

function checkComponentUpdate(root) {
  if (fs.existsSync(path.join(root, ".pi-remote-device.pending"))) {
    throw new Error("A device update is pending. Let it finish or run node deploy/attach.cjs --help with the original Pi profile to recover first.");
  }
}

function syncProfile({ root = path.resolve(__dirname, "../.."), env = process.env,
  profileFile = autoProfilePath(env), write = console.log, replaceExtension = false, checkPreviousKit = false } = {}) {
  checkComponentUpdate(root);
  const source = path.join(root, "extension", "pi-remote-sync.ts");
  const dest = extension(profileFile);
  const config = { profilePath: profileFile, rootDir: root, envFile: path.join(root, ".env") };
  recoverSync(profileFile);
  const plan = planAutoProfile(config);
  let state = extensionStatus(source, dest);
  if (checkPreviousKit && state.problem && !state.record) {
    // The registering launcher and the active profile can still be from
    // the previous kit until both publications have been confirmed.
    const previous = path.join(root + ".releases", "pending", "before", "extension", "pi-remote-sync.ts");
    if (fs.lstatSync(previous, { throwIfNoEntry: false })?.isFile()) {
      const installed = extensionStatus(previous, dest);
      if (installed.current && !installed.linked) state = { ...installed, source: state.source };
    }
  }
  if (state.linked) {
    writeAutoProfile(config);
    write("OK extension is already linked to source.");
  } else {
    const install = runtime.plan(state.source, state, { replace: replaceExtension === true });
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    if (state.problem) {
      const backup = backupCustomized(state);
      write("Saved the previous extension outside Pi's extensions folder. To restore it, stop Pi and follow " + path.join(backup, "RESTORE.txt"));
    }
    const files = [dest, profileFile, runtime.receiptPath(dest)];
    const before = [state.prior, plan.prior, state.record];
    const after = [install.entry, plan.next, install.receipt];
    if (install.next) {
      files.unshift(runtime.runtimePath(dest));
      before.unshift(state.before);
      after.unshift(install.next);
    }
    runtime.checkDirectory(dest);
    saveChanges(journal(profileFile), files, before, after);
    if (!extensionMatches(source, dest)) throw new Error("Extension verification failed. Retry after checking the installed files.");
    if (!state.prior?.equals(install.entry) || (install.next && !state.before?.equals(install.next))) {
      write("OK extension synced. Restart Pi to load the update.");
    }
  }
  if (process.platform !== "win32" && (fs.statSync(profileFile).mode & 0o077)) fs.chmodSync(profileFile, 0o600);
  return plan.profile;
}

// The Linux push script loads this helper from the newly staged kit.
// Check the old installation before directory rotation. If a child exits
// during publication, finish or undo *its* transaction using this same
// helper, never by executing an older unguarded installer.
function syncDeviceKit(action, root, env = process.env) {
  const profileFile = autoProfilePath(env);
  const dest = extension(profileFile);
  const source = path.resolve(__dirname, "../../extension/pi-remote-sync.ts");
  const active = path.join(root, "extension", "pi-remote-sync.ts");
  if (action === "install") {
    syncProfile({ root, env, profileFile, write() {}, checkPreviousKit: true });
    return true;
  }
  if (action !== "preflight" && action !== "recover") throw new Error("Unknown device installation phase.");
  checkComponentUpdate(root);
  recoverSync(profileFile);
  const profile = planAutoProfile({ profilePath: profileFile, rootDir: root, envFile: path.join(root, ".env") });
  if (action === "recover") {
    const state = extensionStatus(active, dest);
    return !!(state.current && state.known && profile.prior?.equals(profile.next));
  }
  const present = fs.lstatSync(active, { throwIfNoEntry: false });
  const installed = extensionStatus(present?.isFile() ? active : source, dest);
  if (installed.linked) throw new Error("The Pi extension is linked to a working copy. Keep this checkout and use a separate profile for the device kit.");
  if (installed.problem) throw runtime.conflict(installed.problem);
  if (present && installed.known && installed.known.source !== createHash("sha256").update(installed.source).digest("hex")) {
    throw runtime.conflict("source");
  }
  return true;
}

function installError(error) {
  if (["ENOSPC", "EDQUOT"].includes(error.code)) {
    return "No space for the Pi extension update. Keep any pending recovery record. Free space in the selected Pi profile and installation folder, then retry.";
  }
  if (["EACCES", "EPERM", "EROFS"].includes(error.code)) {
    return "Cannot access the Pi extension files. Check PI_CODING_AGENT_DIR, free space and permissions for the profile and extensions directory, then retry.";
  }
  return error.message;
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") {
      console.log("Usage: node deploy/lib/sync-profile.cjs [--replace-extension]\n" +
        "Synchronize Pi-Remote in the selected Pi profile. Local edits are kept by default.\n" +
        "Use --replace-extension only after reviewing them. The previous files are backed up outside extensions.");
    } else {
      if (args.length > 1 || (args.length === 1 && args[0] !== "--replace-extension")) {
        throw new Error("Unknown arguments. Run node deploy/lib/sync-profile.cjs --help.");
      }
      const profile = syncProfile({ replaceExtension: args.length === 1 });
      console.log(profile.autoAttach ? "Auto-attach profile verified. Restart Pi to apply changes." :
        "Manual mode preserved. Start the attach window before Pi.");
    }
  } catch (error) {
    console.error("Extension sync failed. " + installError(error));
    process.exitCode = 1;
  }
}

module.exports = { recoverSync, extensionMatches, extensionStatus, syncProfile, syncDeviceKit, installError };
