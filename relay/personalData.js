"use strict";

// Transcripts predate the account index. Keep the layout of an existing
// private installation while making configuration changes reversible. Called
// only with exclusive ownership of both configured directories.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { sameRevision, syncParent } = require("./metadata");
const { fileErrorCode } = require("./util");
const { normalizeAccount } = require("./config");

/** @typedef {{v: 1, owner: string | null}} Binding */

/** @param {string} [account] */
function profileId(account) {
  return crypto.createHash("sha256").update(normalizeAccount(account)).digest("hex");
}

/** @param {string} file @returns {Binding | null} */
function readBinding(file) {
  try {
    const before = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!before) return null;
    if (!before.isFile()) throw new Error();
    /** @type {unknown} */
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!info || typeof info !== "object" || !("v" in info) || info.v !== 1 || !("owner" in info) ||
        !(info.owner === null || (typeof info.owner === "string" && /^[a-f0-9]{64}$/.test(info.owner))) ||
        !sameRevision(before, fs.lstatSync(file))) throw new Error();
    return { v: 1, owner: info.owner };
  } catch {
    // Disappearance after the first stat is a changed binding, not a
    // new installation. Leave both the directory and its profiles alone.
    throw new Error("Cannot verify the transcript directory owner. Restore the original .pi-remote-profile.json before restarting.");
  }
}

/** @param {string} file @param {string | null} owner @returns {Binding} */
function bindDirectory(file, owner) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  let staged = false;
  try {
    fs.writeFileSync(temp, JSON.stringify({ v: 1, owner }) + "\n", { mode: 0o600, flag: "wx", flush: true });
    staged = true;
    // Publish with the same exclusive link used for the directory lock.
    // A restored binding arriving after discovery always wins.
    fs.linkSync(temp, file);
  } catch (error) {
    if (fileErrorCode(error) !== "EEXIST") {
      if (!staged) { try { fs.unlinkSync(temp); } catch {} }
      throw error;
    }
    throw new Error("The transcript directory owner changed during startup. Preserve the existing files and retry.");
  } finally {
    if (staged) fs.unlinkSync(temp);
  }
  syncParent(file);
  const installed = readBinding(file);
  if (installed?.owner !== owner) throw new Error("The transcript directory owner changed during startup. Preserve the existing files and retry.");
  return installed;
}

/** @param {{dataDir: string, accountId?: string}} config @param {{accountIds(): string[]}} index */
function personalDataDir(config, index) {
  const root = config.dataDir;
  const file = path.join(root, ".pi-remote-profile.json");
  const current = profileId(config.accountId);
  let info = readBinding(file);
  if (!info) {
    const accounts = index.accountIds();
    // Multiple historical owners cannot be distinguished by looking at
    // the room ID. Leave the old files intact and outside all live stores.
    const owner = accounts.length > 1 ? null : accounts.length === 1 ? profileId(accounts[0]) : current;
    info = bindDirectory(file, owner);
  }
  if (info.owner === current) return root;
  if (info.owner === null) {
    console.warn("[relay] Several accounts share this installation. Earlier unassigned transcripts remain in the original directory. Check the original files in Pi.");
  }
  // The legacy room scanner visits two directory levels. Put all profile
  // contents one level deeper to keep cleanup and recovery disjoint.
  let dir = root;
  for (const part of [".profiles", current, "rooms"]) {
    dir = path.join(dir, part);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      syncParent(dir);
    } catch (error) {
      if (fileErrorCode(error) !== "EEXIST" || !fs.lstatSync(dir).isDirectory()) throw error;
    }
  }
  return dir;
}

module.exports = { personalDataDir, readBinding };
