"use strict";
const fs = require("node:fs");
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
  const files = [extension(profile), profile];
  // Only choose between fixed, locally derived destination lists.
  // recoverChanges verifies the complete scope and private undo record.
  try {
    if (JSON.parse(record.toString("utf8")).before?.length === 3) files.unshift(runtime.runtimePath(files[0]));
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

function extensionMatches(source, dest) {
  if (linked(source, dest)) return true;
  return runtime.matches(fs.readFileSync(source), dest, readCurrent(dest));
}

function syncProfile({ root = path.resolve(__dirname, "../.."), env = process.env,
  profileFile = autoProfilePath(env), write = console.log } = {}) {
  const source = path.join(root, "extension", "pi-remote-sync.ts");
  const dest = extension(profileFile);
  const config = { profilePath: profileFile, rootDir: root, envFile: path.join(root, ".env") };
  recoverSync(profileFile);
  const plan = planAutoProfile(config);
  const next = fs.readFileSync(source);
  if (!next.length) throw new Error("The Pi extension source is empty.");
  if (linked(source, dest)) {
    writeAutoProfile(config);
    write("OK extension is already linked to source.");
  } else {
    const prior = readCurrent(dest);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const install = runtime.plan(next, dest);
    const files = [dest, profileFile], before = [prior, plan.prior], after = [install.entry, plan.next];
    if (install.next) {
      files.unshift(runtime.runtimePath(dest));
      before.unshift(install.before);
      after.unshift(install.next);
    }
    saveChanges(journal(profileFile), files, before, after);
    if (!extensionMatches(source, dest)) throw new Error("Extension verification failed. Retry after checking the installed files.");
    if (!prior?.equals(install.entry) || (install.next && !install.before?.equals(install.next))) {
      write("OK extension synced. Restart Pi to load the update.");
    }
  }
  if (process.platform !== "win32" && (fs.statSync(profileFile).mode & 0o077)) fs.chmodSync(profileFile, 0o600);
  return plan.profile;
}

if (require.main === module) {
  try {
    const profile = syncProfile();
    console.log(profile.autoAttach ? "Auto-attach profile verified. Restart Pi to apply changes." :
      "Manual mode preserved. Start the attach window before Pi.");
  } catch (error) {
    console.error("Extension sync failed. " + error.message);
    process.exitCode = 1;
  }
}

module.exports = { recoverSync, extensionMatches, syncProfile };
