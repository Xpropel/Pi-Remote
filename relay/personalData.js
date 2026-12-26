"use strict";

// Transcripts predate the account index. Keep the layout of an existing
// private installation while making configuration changes reversible. Called
// only with exclusive ownership of both configured directories.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { syncParent } = require("./metadata");
const { normalizeAccount } = require("./config");

function profileId(account) {
  return crypto.createHash("sha256").update(normalizeAccount(account)).digest("hex");
}

function readBinding(file) {
  try {
    if (!fs.lstatSync(file).isFile()) throw new Error();
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (info?.v !== 1 || !(info.owner === null || (typeof info.owner === "string" && /^[a-f0-9]{64}$/.test(info.owner)))) {
      throw new Error();
    }
    return info;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot verify the transcript directory owner. Restore the original .pi-remote-profile.json before restarting.");
  }
}

function bindDirectory(file, owner) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  const info = { v: 1, owner };
  try {
    fs.writeFileSync(temp, JSON.stringify(info) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(temp, file);
    syncParent(file);
  } catch (error) {
    if (error.code !== "EEXIST") {
      try { fs.unlinkSync(temp); } catch {}
    }
    throw error;
  }
  return info;
}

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
      if (error.code !== "EEXIST" || !fs.lstatSync(dir).isDirectory()) throw error;
    }
  }
  return dir;
}

module.exports = { personalDataDir, readBinding };
