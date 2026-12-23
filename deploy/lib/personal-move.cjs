"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { readCurrent, recoverChanges, saveChanges } = require("./local-config.cjs");
const { inspectAttachWindow, attachPidAlive, resolveAttachFile, parseEnv } = require("./attach-env.cjs");
const { readObject, readPair, validateProfile, validateEnvironment } = require("./personal-config.cjs");
const { acquireDataDirLock, releaseDataDirLock } = require("../../relay/dirLock.js");

const journal = root => path.join(root, ".pi-remote-move.pending");
const targets = (root, profile) => [path.join(root, "relay/config.json"), path.join(root, ".env"), profile];

function recoverMove(root, profile, check) {
  return recoverChanges(journal(root), targets(root, profile), { check });
}

function rebase(value, previous, current) {
  if (typeof value !== "string" || !path.isAbsolute(value)) return value;
  const rel = path.relative(previous, value);
  if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return value;
  return path.join(current, rel);
}

function rebaseEnv(text, previous, current) {
  const lists = new Set(["PI_REMOTE_PROJECTS", "PI_REMOTE_BROWSE_ROOTS"]);
  const files = new Set(["PI_REMOTE_DEVICE_KEY_FILE", "PI_REMOTE_ATTACH_FILE", "PI_REMOTE_LOG", "PI_REMOTE_PI_BIN"]);
  // Keep quoting, whitespace, line endings, comments and unrelated fields.
  return text.replace(/^([\uFEFF \t]*(PI_REMOTE_\w+)[ \t]*=[ \t]*)([^\r\n]*)/gm, (line, start, key, rest) => {
    if (!lists.has(key) && !files.has(key)) return line;
    const trimmed = rest.trimEnd();
    const quote = /^(['"]).*\1$/.test(trimmed) ? trimmed[0] : "";
    const raw = quote ? trimmed.slice(1, -1) : trimmed;
    const change = part => {
      const name = part.trim();
      if (!name) return part;
      const target = rebase(name, previous, current);
      if (lists.has(key) && name !== target && target.includes(";")) {
        throw new Error("A semicolon in this path would split " + key + ". Choose another directory.");
      }
      return part.replace(name, () => target);
    };
    const changed = lists.has(key) ? raw.split(";").map(change).join(";") : change(raw);
    return start + quote + changed + quote + rest.slice(trimmed.length);
  });
}

function changeJson(before, changes) {
  const text = before.toString("utf8");
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const value = JSON.parse(text.slice(bom.length));
  if (Object.entries(changes).every(([key, next]) => value[key] === next)) return before;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const indent = text.match(/\n([ \t]+)"/)?.[1] || (text.includes("\n") ? "  " : "");
  return bom + JSON.stringify({ ...value, ...changes }, null, indent).replace(/\n/g, eol) + (text.endsWith("\n") ? eol : "");
}

function withStoppedRelay(root, env, config, operation) {
  const { state } = inspectAttachWindow(resolveAttachFile(path.join(root, ".env"), env));
  if (attachPidAlive(Number(state?.pid), state?.birth)) throw new Error("Stop the active attach window before changing this installation.");
  const dirs = [config.dataDir || "data/rooms", config.accountsDir || "data/accounts"]
    .map(dir => path.resolve(root, dir)).filter(dir => fs.existsSync(dir));
  let locks;
  try { locks = acquireDataDirLock(...dirs); }
  catch (error) {
    if (error.code !== "LOCK_BUSY") throw error;
    throw new Error("The relay is running. Stop it before changing this installation.");
  }
  try { return operation(); }
  finally { releaseDataDirLock(locks); }
}

/** A move only rebinds an existing, complete installation. Never claim a
 * profile from a second live checkout or infer ownership from the cwd. */
function planMove(root, profileFile, env) {
  const files = targets(root, profileFile);
  const prior = files.map(readCurrent);
  const profile = readObject(profileFile, "Pi auto-attach profile");
  const previous = profile?.rootDir;
  if (!previous || typeof previous !== "string" || !path.isAbsolute(previous) || previous === path.parse(previous).root) {
    throw new Error("Relocation requires the original Pi profile. Check PI_CODING_AGENT_DIR.");
  }
  validateProfile(profile, previous, true);
  const pair = readPair(root, { requireIdentity: true });
  if (!pair) throw new Error("Move the original .env, relay/config.json and data directory together.");
  if (!path.relative(previous, root)) return null;
  if (fs.lstatSync(previous, { throwIfNoEntry: false })) {
    throw new Error("The previous checkout still exists. Keep its profile and use a separate PI_CODING_AGENT_DIR for a second installation.");
  }
  const moved = { rootDir: root, envFile: files[1], attachScript: path.join(root, "deploy/attach.cjs") };
  const config = { ...pair.config };
  for (const key of ["dataDir", "accountsDir", "webRoot"]) {
    if (config[key] != null) config[key] = rebase(config[key], previous, root);
  }
  const updated = rebaseEnv(prior[1].toString("utf8"), previous, root);
  if (pair.config.dataDir === config.dataDir && pair.config.accountsDir === config.accountsDir &&
      updated === prior[1].toString("utf8")) {
    throw new Error("This installation has no paths pointing to the previous checkout. Check the selected profile before moving.");
  }
  const vars = parseEnv(updated);
  validateEnvironment(root, profileFile, env, { ...pair, vars, config });
  const next = [changeJson(prior[0], config), updated, changeJson(prior[2], moved)];
  const apply = () => withStoppedRelay(root, env, config, () => {
    if (fs.lstatSync(previous, { throwIfNoEntry: false })) throw new Error("The previous installation has reappeared. Check both locations.");
    saveChanges(journal(root), files, prior, next);
  });
  return { vars, apply };
}

module.exports = { planMove, recoverMove, withStoppedRelay, changeJson };
