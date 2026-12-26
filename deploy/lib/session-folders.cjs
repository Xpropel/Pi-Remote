"use strict";
// Pi's default history uses one --cwd-- directory per project. A custom
// sessionDir holds JSONL files directly, sometimes for several projects.
// Remote requests supply neither these directories nor the project list.
const fs = require("node:fs");
const path = require("node:path");
const { hash } = require("node:crypto");
const { collect, collectAsync } = require("./session-stream.cjs");
const { DATA_LIMITS } = require("./contract.generated.mjs");
const { agentDirectory, piDirectory, normalizeDir, samePinnedDir, unsafePath } = require("./attach-env.cjs");
const { encodeCwdDir, encodePinnedCwd, insideDir, locateForRemovalSteps, readSessionHeader } = require("./attach-launch.cjs");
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

// Only cache the configured names and their possible aliases. Names
// select which project settings to inspect, never whether a file is
// permitted. Path ownership and local settings are checked on every use.
const selections = new WeakMap();
function selection(ctl) {
  const { deviceId, accountId, platform, sessionAccess } = ctl;
  const projects = ctl.projects || [];
  const { PI_CODING_AGENT_DIR: profile, PI_CODING_AGENT_SESSION_DIR: root } = environment(ctl);
  const old = selections.get(ctl);
  if (old && old.deviceId === deviceId && old.accountId === accountId && old.platform === platform &&
      old.sessionAccess === sessionAccess && old.profile === profile && old.root === root &&
      old.projects.length === projects.length && old.projects.every((p, i) => projects[i] === p)) return old;
  const next = { deviceId, accountId, platform, sessionAccess, projects: projects.slice(), profile, root };
  selections.set(ctl, next);
  return next;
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

// Resolve one location per explicit workspace. An unreadable setting
// suspends that workspace alone. Do not advertise old files in a shared
// global folder after Pi starts writing this project's history elsewhere.
function containsSource(scope, file, cwd) {
  if (scope.unavailable) return false;
  if (!scope.destinations?.size) return true;
  const key = sessionProjectKey(cwd, scope.platform);
  if (!key) return false;
  const folder = scope.destinations.get(key);
  return folder === undefined || (!!folder && samePinnedDir(folder, path.dirname(file), scope.platform));
}

// These identifiers inform the relay that its cached observations are
// stale. They do not grant file access. Keep the settings paths local.
function sources(scope) {
  if (scope.unavailable || scope.destinations.size > DATA_LIMITS.sourceOverrides) {
    return { root: null, overrides: [] };
  }
  const root = hash("sha256", JSON.stringify([scope.kind, scope.root, scope.relative]));
  const overrides = [];
  for (const [key, dir] of scope.destinations) {
    const source = dir ? hash("sha256", JSON.stringify(["project", dir])) : null;
    overrides.push({ project: hash("sha256", key), source });
  }
  overrides.sort((a, b) => a.project < b.project ? -1 : a.project > b.project ? 1 : 0);
  return { root, overrides };
}

function folders(ctl, activeCwd, openedFile, selectedProjects = ctl.projects) {
  const root = ctl.sessionRoot();
  const flat = new Map();
  const result = {
    root, tree: root, flat, excluded: new Set(), incomplete: false, platform: ctl.platform,
    kind: "tree", destinations: new Map(),
  };
  if (ctl.sessionAccess === "projects") {
    // Never derive authority from an encoded folder. Two different paths
    // can produce the same --cwd-- name. Always verify the header as well.
    result.allowed = pinnedSessionProjects(selectedProjects, ctl.platform, fs);
    for (const cwd of selectedProjects || []) {
      const key = sessionProjectKey(cwd, ctl.platform);
      if (key && !result.allowed.has(key)) result.destinations.set(key, null);
    }
    result.directories = new Set();
    for (const project of result.allowed.values()) {
      const name = ctl.platform === process.platform ? encodePinnedCwd(project) : encodeCwdDir(project, ctl.platform);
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
    result.kind = "environment";
    flat.set(root, null);
    return result;
  }
  let global;
  try {
    global = setting(path.join(agentDirectory(env), "settings.json"));
    if (global) {
      result.tree = null;
      if (absolute(global)) {
        result.kind = "global";
        result.root = piDirectory(global);
        flat.set(result.root, null);
      } else {
        result.kind = "relative";
        result.relative = global;
      }
    }
  } catch {
    // Never substitute the default history for an unreadable override.
    result.incomplete = result.unavailable = true;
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
    const key = sessionProjectKey(cwd, ctl.platform);
    if (!key) continue;
    try {
      // Only explicitly configured workspace roots are scanned. Never let
      // a checkout redirect the device library outside its own directory.
      const real = fs.realpathSync.native(cwd);
      if (!samePinnedDir(path.resolve(cwd), real, ctl.platform)) { result.destinations.set(key, null); continue; }
      const file = path.join(cwd, ".pi", "settings.json");
      // Missing project settings are common. Do one non-throwing check
      // for ENOENT and keep all permission errors on the incomplete path.
      const local = fs.lstatSync(file, { throwIfNoEntry: false });
      if (local && !insideDir(fs.realpathSync.native(file), real, ctl.platform)) {
        result.destinations.set(key, null);
        continue;
      }
      const value = local ? setting(file) ?? global : global;
      if (!value || (value === global && absolute(value))) continue;
      const folder = absolute(value) ? piDirectory(value) : path.resolve(cwd, value);
      // An externally stored session can be resumed only when the live Pi
      // itself confirmed that exact folder. This exception is never used
      // for the device library, file operations or cold launches.
      const resuming = !!openedFile && cwd === activeCwd &&
        path.resolve(folder) === path.dirname(openedFile);
      result.destinations.set(key, null);
      if (!resuming && !insideDir(folder, real, ctl.platform)) continue;
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (!stat) continue;
      const dir = fs.realpathSync.native(folder);
      if (!stat.isDirectory() || (!resuming && !insideDir(dir, real, ctl.platform))) continue;
      result.destinations.set(key, dir);
      if (!flat.has(dir)) flat.set(dir, new Set());
      flat.get(dir)?.add(result.allowed ? sessionProjectKey(real, ctl.platform) : normalizeDir(real, ctl.platform));
    } catch { result.destinations.set(key, null); }
  }
  if (result.destinations.size > DATA_LIMITS.sourceOverrides) {
    result.incomplete = result.unavailable = true;
    result.tree = null;
    result.flat.clear();
  }
  return result;
}

// A known file can only belong to its own workspace, an explicit flat
// directory, or a project whose encoded folder name collides with its own.
// Reevaluate those settings on every read without opening unrelated projects.
function forRecord(ctl, record) {
  return forRecords(ctl, [record]);
}

function forRecords(ctl, records) {
  if (!ctl.projects?.length || !records.length || records.some(record => !record)) return folders(ctl);
  const config = selection(ctl);
  const fold = value => ctl.platform === "win32" || ctl.platform === "darwin" ? value.toLowerCase() : value;
  const restricted = ctl.sessionAccess === "projects";
  if (!config.names) {
    config.names = new Map();
    for (const project of config.projects) {
      const workspace = restricted ? sessionProjectKey(project, ctl.platform) : fold(project);
      for (const key of [workspace, encodePinnedCwd(fold(project))]) {
        if (!config.names.has(key)) config.names.set(key, []);
        config.names.get(key).push(project);
      }
    }
  }
  const selected = new Set();
  for (const record of records) {
    const cwd = restricted ? sessionProjectKey(record.row?.cwd, ctl.platform) :
      fold(record.project || record.row.cwd || "");
    const dir = fold(path.basename(path.dirname(record.file)));
    for (const key of [cwd, dir]) for (const project of config.names.get(key) || []) selected.add(project);
  }
  return folders(ctl, null, null, [...selected]);
}

// A project directory may also hold unrelated files. Require an exact
// filename/header pair and a matching workspace before extracting previews.
function projectOf(file, scope) {
  return headerProject(file, scope, readSessionHeader(file));
}

function headerProject(file, scope, header) {
  const id = sessionIdFromFileName(file);
  if (header && header.type !== "session") return null;
  if (!id || header?.type !== "session" || header.id !== id ||
      typeof header.cwd !== "string" || !path.isAbsolute(header.cwd)) return "";
  if (!containsSource(scope, file, header.cwd)) return null;
  if (scope.allowed) {
    if (scope.allowed.has(header.cwd)) return header.cwd;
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
  if (!scope.directories) return true;
  const name = path.basename(dir);
  return scope.directories.has(scope.platform === "win32" ? name.toLowerCase() : name);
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
  if (!record?.file || !record.file.endsWith(".jsonl") || !containsSource(scope, record.file, record.row?.cwd)) return false;
  if (scope.allowed) {
    const cwd = record.row?.cwd;
    const pinned = record.project && typeof cwd === "string" && scope.allowed.get(record.project) === cwd;
    if (!pinned && !scope.allowed.has(sessionProjectKey(cwd, scope.platform))) return false;
  }
  const directory = path.dirname(record.file);
  const owners = scope.flat.get(directory);
  if (owners === null || owners?.has(record.project)) return true;
  if (record.row?.projectFile) return false;
  if (!scope.tree || !samePinnedDir(path.dirname(directory), scope.tree, scope.platform)) return false;
  return treeDirectory(scope, directory) && (!scope.excluded.size || !scope.excluded.has(path.basename(directory)));
}

// The relay can infer removals only at the exact depths scanned. With
// excluded projects, prefer individually verified explicit removals.
function coverage(scope) {
  if (scope.allowed || scope.destinations?.size) return "listed";
  const flat = scope.flat.get(scope.root) === null;
  const tree = scope.tree === scope.root && !scope.excluded.size;
  return tree ? (flat ? "both" : "tree") : flat ? "flat" : "listed";
}

// Writes retain a synchronous, uninterrupted check. A read-only export
// can use the same directory and header checks in cancellable slices.
function locate(scope, id, hint, empty = false) {
  return collect(locateSteps(scope, id, hint, empty));
}

function locateAsync(scope, id, hint, current) {
  return collectAsync(locateSteps(scope, id, hint, false), current, 3);
}

function* locateSteps(scope, id, hint, empty) {
  const failed = { ok: false, code: "session_switched", error: "Could not verify this session. Check the Pi history folder on the computer." };
  if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(id) || scope.incomplete) return failed;
  const suffix = id + ".jsonl";
  let visited = 0;
  if (scope.allowed || scope.destinations?.size) {
    // Look only in the selected storage directories, then recheck each
    // matching identity against its actual header. Unrelated projects can
    // share the flat store, even when their default directories differ.
    try {
      let found = null;
      let incomplete = false;
      for (const file of files(scope, () => { incomplete = true; })) {
        if (++visited % 256 === 0) yield;
        if (!file.endsWith(suffix) || sessionIdFromFileName(file) !== id) continue;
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
    return yield* locateForRemovalSteps(scope.tree, id, hint, scope.platform, scope.excluded);
  }
  try {
    let found = null;
    let missing = false;
    if (scope.tree) {
      if (!fs.lstatSync(scope.tree, { throwIfNoEntry: false })) missing = true;
      else {
        const legacy = yield* locateForRemovalSteps(scope.tree, id, null, scope.platform, scope.excluded);
        if (!legacy.ok) return legacy;
        found = legacy.file;
      }
    }
    for (const [dir, owners] of scope.flat) {
      yield;
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) { missing = true; continue; }
      for (const name of fs.readdirSync(dir)) {
        if (++visited % 256 === 0) yield;
        if (!name.endsWith(suffix)) continue;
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

module.exports = { environment, selection, containsSource, sources, allows, folders, forRecord, forRecords, files, covers, coverage, locate, locateAsync, flatFile, find, projectOf, headerProject };
