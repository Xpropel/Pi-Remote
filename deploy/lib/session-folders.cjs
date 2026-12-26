"use strict";
// Pi's default history uses one --cwd-- directory per project. A custom
// sessionDir holds JSONL files directly, sometimes for several projects.
// Remote requests supply neither these directories nor the project list.
const fs = require("node:fs");
const path = require("node:path");
const { agentDirectory, piDirectory, normalizeDir, samePinnedDir, unsafePath } = require("./attach-env.cjs");
const { encodeCwdDir, insideDir, locateForRemoval, readSessionHeader } = require("./attach-launch.cjs");
const { attachReadJsonObjectFile } = require("./config-bridge.cjs");
const { sessionProjectKey, pinnedSessionProjects } = require("./config-io.cjs");
const { filesInFolder, sessionFolders, sessionIdFromFileName } = require("../session-library.cjs");

// Match the exact environment passed to new Pi processes. An explicit
// profile must not fall back to the user's default history.
function environment(ctl) {
  return {
    PI_CODING_AGENT_DIR: ctl.childEnv?.PI_CODING_AGENT_DIR || ctl.env?.PI_CODING_AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: ctl.childEnv?.PI_CODING_AGENT_SESSION_DIR || ctl.env?.PI_CODING_AGENT_SESSION_DIR,
  };
}

function setting(file) {
  const { data } = attachReadJsonObjectFile(file, "settings.json");
  const value = data.sessionDir;
  if (value == null || typeof value === "string") return value?.trim();
  throw new Error("Invalid Pi session directory");
}

const absolute = value => path.isAbsolute(value) || /^~(?:[\\/]|$)|^file:\/\//i.test(value);

function allows(ctl, cwd) {
  if (ctl.sessionAccess === undefined || ctl.sessionAccess === "all") return true;
  if (ctl.sessionAccess !== "projects") return false;
  const key = sessionProjectKey(cwd, ctl.platform);
  if (!key) return false;
  const candidates = (ctl.projects || []).filter(dir => sessionProjectKey(dir, ctl.platform) === key);
  return pinnedSessionProjects(candidates, ctl.platform, fs).has(key);
}

function folders(ctl, activeCwd, openedFile, selectedProjects = ctl.projects) {
  const root = ctl.sessionRoot();
  const flat = new Map();
  const result = { root, tree: root, flat, excluded: new Set(), incomplete: false, platform: ctl.platform };
  if (ctl.sessionAccess === "projects") {
    // Never derive authority from an encoded folder. Two different paths
    // can produce the same --cwd-- name. Always verify the header as well.
    result.allowed = pinnedSessionProjects(selectedProjects, ctl.platform, fs);
    result.directories = new Set();
    for (const project of result.allowed.values()) {
      const name = encodeCwdDir(project, ctl.platform);
      result.directories.add(ctl.platform === "win32" ? name.toLowerCase() : name);
    }
    if (!result.allowed.size || (activeCwd && !result.allowed.has(sessionProjectKey(activeCwd, ctl.platform)))) {
      result.tree = null;
      return result;
    }
  }
  const env = environment(ctl);
  if (String(env.PI_CODING_AGENT_SESSION_DIR || "").trim()) {
    // Retain previous installations which also used project subfolders.
    flat.set(root, null);
    return result;
  }
  let global;
  try {
    global = setting(path.join(agentDirectory(env), "settings.json"));
    if (global) {
      result.tree = null;
      if (absolute(global)) {
        result.root = piDirectory(global);
        flat.set(result.root, null);
      }
    }
  } catch {
    // Never substitute the default history for an unreadable override.
    result.incomplete = true;
    result.tree = null;
    return result;
  }

  // An installation that only writes to project directories may never
  // have created the default tree. An absent root provides no coverage,
  // not evidence that previously listed files in that root were removed.
  if (result.tree) {
    try {
      if (!fs.lstatSync(result.tree, { throwIfNoEntry: false })) result.tree = null;
    } catch { result.incomplete = true; result.tree = null; }
  }

  // A missing, unrelated workspace must not stop the verified owner
  // of another project from resuming its own file.
  const projects = new Set(activeCwd && openedFile ? [activeCwd] : result.allowed?.values() || selectedProjects || []);
  if (activeCwd) projects.add(activeCwd);
  for (const cwd of projects) {
    if (!cwd || unsafePath(cwd, ctl.platform) || !path.isAbsolute(cwd)) continue;
    try {
      // Only explicitly configured workspace roots are scanned. Never let
      // a checkout redirect the device library outside its own directory.
      const real = fs.realpathSync.native(cwd);
      if (!samePinnedDir(path.resolve(cwd), real, ctl.platform)) { result.incomplete = true; continue; }
      const file = path.join(cwd, ".pi", "settings.json");
      if (fs.existsSync(file) && !insideDir(fs.realpathSync.native(file), real, ctl.platform)) {
        result.incomplete = true;
        continue;
      }
      const value = setting(file) ?? global;
      if (!value || (value === global && absolute(value))) continue;
      if (result.tree) result.excluded.add(encodeCwdDir(cwd, ctl.platform));
      const folder = absolute(value) ? piDirectory(value) : path.resolve(cwd, value);
      // An externally stored session can be resumed only when the live Pi
      // itself confirmed that exact folder. This exception is never used
      // for the device library, file operations or cold launches.
      const resuming = !!openedFile && cwd === activeCwd &&
        path.resolve(folder) === path.dirname(openedFile);
      if (!resuming && !insideDir(folder, real, ctl.platform)) continue;
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (!stat) continue;
      const dir = fs.realpathSync.native(folder);
      if (!stat.isDirectory() || (!resuming && !insideDir(dir, real, ctl.platform))) {
        result.incomplete = true;
        continue;
      }
      if (!flat.has(dir)) flat.set(dir, new Set());
      flat.get(dir)?.add(result.allowed ? sessionProjectKey(real, ctl.platform) : normalizeDir(real, ctl.platform));
    } catch { result.incomplete = true; }
  }
  return result;
}

// A known file can only belong to its own workspace, an explicit flat
// directory, or a project whose encoded folder name collides with its own.
// Reevaluate those settings on every read without opening unrelated projects.
function forRecord(ctl, record) {
  if (!record || !ctl.projects?.length) return folders(ctl);
  if (ctl.sessionAccess === "projects") {
    const cwd = sessionProjectKey(record.row?.cwd, ctl.platform);
    return folders(ctl, null, null, ctl.projects.filter(project => sessionProjectKey(project, ctl.platform) === cwd));
  }
  const fold = value => ctl.platform === "win32" || ctl.platform === "darwin" ? value.toLowerCase() : value;
  const cwd = fold(record.project || record.row.cwd || "");
  const dir = fold(path.basename(path.dirname(record.file)));
  const selected = ctl.projects.filter(project => {
    const key = fold(project);
    return key === cwd || "--" + key.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-") + "--" === dir;
  });
  return folders(ctl, null, null, selected);
}

// A project directory may also hold unrelated files. Require an exact
// filename/header pair and a matching workspace before extracting previews.
function projectOf(file, scope) {
  const header = readSessionHeader(file);
  const id = sessionIdFromFileName(file);
  if (header && header.type !== "session") return null;
  if (!id || header?.type !== "session" || header.id !== id ||
      typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return "";
  if (scope.allowed) {
    const key = sessionProjectKey(header.cwd, scope.platform);
    return scope.allowed.has(key) ? key : null;
  }
  return normalizeDir(header.cwd, scope.platform);
}

function verified(file, scope, owners) {
  if (!fs.lstatSync(file).isFile()) return false;
  const cwd = projectOf(file, scope);
  return !!cwd && (!owners || owners.has(cwd));
}

// Yield each directory separately. A large library can give the socket
// time between folders, with no second copy of every path in a Set.
function treeDirectory(scope, dir) {
  const name = path.basename(dir);
  return !scope.directories || scope.directories.has(scope.platform === "win32" ? name.toLowerCase() : name);
}

function* files(scope, incomplete, cache) {
  function* selectedDirectory(dir) {
    try {
      if (scope.allowed && !samePinnedDir(dir, fs.realpathSync.native(dir), scope.platform)) {
        incomplete();
        return;
      }
      yield* filesInFolder(dir, incomplete, cache);
    } catch { incomplete(); }
  }
  if (scope.incomplete) incomplete();
  if (scope.tree) {
    try {
      for (const dir of sessionFolders(scope.tree, incomplete, scope.excluded)) {
        if (scope.flat.has(dir) || !treeDirectory(scope, dir)) continue;
        yield* selectedDirectory(dir);
      }
    } catch { incomplete(); }
  }
  for (const dir of scope.flat.keys()) yield* selectedDirectory(dir);
}

// A folder removed from settings was not scanned. Absence from the
// *new* scope says nothing about files in that earlier folder.
function covers(scope, record) {
  if (!record?.file || !record.file.endsWith(".jsonl")) return false;
  if (scope.allowed && !scope.allowed.has(sessionProjectKey(record.row?.cwd, scope.platform))) return false;
  const directory = path.dirname(record.file);
  const owners = scope.flat.get(directory);
  if (owners === null || owners?.has(record.project)) return true;
  if (record.row?.projectFile) return false;
  if (!scope.tree || !samePinnedDir(path.dirname(directory), scope.tree, scope.platform)) return false;
  return treeDirectory(scope, directory) && !scope.excluded.has(path.basename(directory));
}

// The relay can infer removals only at the exact depths scanned. With
// excluded projects, prefer individually verified explicit removals.
function coverage(scope) {
  if (scope.allowed) return "listed";
  const flat = scope.flat.get(scope.root) === null;
  const tree = scope.tree === scope.root && !scope.excluded.size;
  return tree ? (flat ? "both" : "tree") : flat ? "flat" : "listed";
}

function locate(scope, id, hint, empty = false) {
  const failed = { ok: false, code: "session_switched", error: "Could not verify this session. Check the Pi history folder on the computer." };
  if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(id) || scope.incomplete) return failed;
  if (scope.allowed) {
    // Look only in the selected storage directories, then recheck each
    // matching identity against its actual header. Unrelated projects can
    // share the flat store, even when their default directories differ.
    try {
      let found = null;
      let incomplete = false;
      for (const file of files(scope, () => { incomplete = true; })) {
        if (sessionIdFromFileName(file) !== id) continue;
        const project = projectOf(file, scope);
        if (project === null) continue;
        const owners = scope.flat.get(path.dirname(file));
        if (!project || (owners && !owners.has(project)) || found) return failed;
        if (!samePinnedDir(file, fs.realpathSync.native(file), scope.platform)) return failed;
        found = file;
      }
      if (incomplete || (hint && (!found || !samePinnedDir(hint, found, scope.platform)))) return failed;
      return { ok: true, file: found };
    } catch { return failed; }
  }
  if (!scope.flat.size && scope.tree) {
    if (empty && !fs.lstatSync(scope.tree, { throwIfNoEntry: false })) return { ok: true, file: null };
    return locateForRemoval(scope.tree, id, hint, scope.platform, scope.excluded);
  }
  try {
    let found = null;
    let missing = false;
    if (scope.tree) {
      if (!fs.lstatSync(scope.tree, { throwIfNoEntry: false })) missing = true;
      else {
        const legacy = locateForRemoval(scope.tree, id, null, scope.platform, scope.excluded);
        if (!legacy.ok) return legacy;
        found = legacy.file;
      }
    }
    for (const [dir, owners] of scope.flat) {
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) { missing = true; continue; }
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        if (sessionIdFromFileName(name) !== id) {
          if (name.endsWith("_" + id + ".jsonl")) return failed;
          continue;
        }
        const file = path.join(dir, name);
        if (!verified(file, scope, owners)) return failed;
        const real = fs.realpathSync.native(file);
        if (path.dirname(real) !== fs.realpathSync.native(dir) || (found && found !== real)) return failed;
        found = real;
      }
    }
    if (hint && !unsafePath(hint, scope.platform) && sessionIdFromFileName(hint) === id) {
      try { if (fs.realpathSync.native(hint) !== found) return failed; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!found && !empty && (missing || (!scope.tree && !scope.flat.size))) return failed;
    return { ok: true, file: found };
  } catch { return failed; }
}

// Resolve a client-supplied path only within an already selected folder.
// A flat session folder confers no access to any of its subdirectories.
function flatFile(scope, file) {
  const dir = path.dirname(file);
  if (!scope.flat.has(dir)) return false;
  try {
    return verified(file, scope, scope.flat.get(dir)) &&
      path.dirname(fs.realpathSync.native(file)) === fs.realpathSync.native(dir);
  } catch { return false; }
}

function find(ctl, id) {
  const scope = folders(ctl);
  const result = locate(scope, String(id), null);
  if (!result.ok || !result.file) return null;
  const header = readSessionHeader(result.file);
  if (header?.type !== "session" || header.id !== String(id) || !header.cwd || !allows(ctl, header.cwd)) return null;
  return { id: String(id), path: result.file, cwd: String(header.cwd), deleted: false };
}

module.exports = { environment, allows, folders, forRecord, files, covers, coverage, locate, flatFile, find, projectOf };
