"use strict";
// Launch folders, directory browsing and permission to share a session
// are distinct. Editing one preference must never widen another.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sessionAccess, parseEnv, parseBrowseRoots, splitProjects, BROWSE_ROOTS_MAX, unsafePath, withEnvValues } = require("./attach-env.cjs");
const { profileDirectories, pinnedSessionProjects } = require("./config-io.cjs");
const { withStoppedRelay } = require("./personal-move.cjs");
const { saveChanges } = require("./local-config.cjs");
const { readPairSnapshot, validateEnvironment } = require("./personal-config.cjs");

/** @import {LocalOptions, Snapshot, Variables} from "./personal-config.cjs" */

const PROJECT_LIMIT = 64;
const PATH_LIMIT = 1024;
const NEXT = "Run npm run personal -- --plan --workspace=\"/path/to/project\" with an existing folder. Use --projects-only to share just those projects.";

/** @param {Variables} vars @param {NodeJS.ProcessEnv} env */
function accessOf(vars, env) {
  return sessionAccess(Object.hasOwn(vars, "PI_REMOTE_SESSION_ACCESS")
    ? vars.PI_REMOTE_SESSION_ACCESS : env.PI_REMOTE_SESSION_ACCESS);
}

// A mounted directory may still stat successfully even when Pi can no
// longer read it or enter it. Check the same operations at setup and later.
/** @param {string} directory @param {boolean} [allowMissing] */
function usableDirectory(directory, allowMissing = false) {
  try {
    const info = fs.statSync(directory, { throwIfNoEntry: false });
    if (!info) return allowMissing;
    if (!info.isDirectory()) return false;
    fs.accessSync(directory, fs.constants.R_OK | (process.platform === "win32" ? 0 : fs.constants.X_OK));
    return true;
  } catch { return false; }
}

/** @param {readonly string[]} args @param {string} root @returns {Variables | null} */
function folderOptions(args, root) {
  if (!args.some(a => a === "--projects-only" || a === "--workspace" ||
    a.startsWith("--workspace=") || a.startsWith("--session-access"))) return null;
  /** @type {Set<string>} */
  const unique = new Set();
  const settings = args.filter(a => a.startsWith("--session-access="));
  if (settings.length > 1 || (settings.length && args.includes("--projects-only"))) {
    throw new Error("Choose a single session sharing rule.");
  }
  const access = args.includes("--projects-only") ? "projects" :
    settings.length ? sessionAccess(settings[0].slice("--session-access=".length)) : null;
  const exact = access === "projects";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--projects-only" || arg.startsWith("--session-access=") || arg === "--plan") continue;
    if (arg !== "--workspace" && !arg.startsWith("--workspace=")) throw new Error("Use workspace options alone or with --plan.");
    const raw = arg === "--workspace" ? args[++i] : arg.slice("--workspace=".length);
    if (!raw || raw.startsWith("--") || raw.trim() !== raw || /[;\x00-\x1f\x7f]/.test(raw)) {
      throw new Error("Give each --workspace an existing folder. Use separate options for multiple folders.");
    }
    const [resolved] = profileDirectories(raw, process.platform, os.homedir(), root);
    let directory;
    try {
      directory = fs.realpathSync.native(resolved);
      if (!usableDirectory(directory)) throw new Error();
    } catch { throw new Error("A workspace folder is missing, unreadable or not a directory. Check the path and permissions."); }
    if (directory.includes(";") || directory.length > PATH_LIMIT || unsafePath(directory) || directory.trim() !== directory) {
      throw new Error("The workspace path cannot be represented in the device configuration. Check path characters and length.");
    }
    unique.add(directory);
  }
  const limit = PROJECT_LIMIT;
  if (unique.size > limit) throw new Error("Select up to " + limit + " different workspace folders.");
  const list = [...unique].join(";");
  return {
    ...(list && { PI_REMOTE_PROJECTS: list }),
    ...((exact || list) && { PI_REMOTE_BROWSE_ROOTS: exact ? "off" : list }),
    ...(access && { PI_REMOTE_SESSION_ACCESS: access }),
  };
}

/**
 * @param {Variables | null} folders @param {Variables | undefined} vars
 * @param {NodeJS.ProcessEnv} env @returns {Variables | null}
 */
function effectiveFolders(folders, vars, env) {
  const access = accessOf({ ...vars, ...folders }, env);
  if (!folders) return null;
  // Retain a previous restriction even when just replacing the list.
  // Only an explicit --session-access=all widens sharing.
  if (access === "projects") return { ...folders, PI_REMOTE_BROWSE_ROOTS: "off", PI_REMOTE_SESSION_ACCESS: access };
  if (folders.PI_REMOTE_BROWSE_ROOTS && splitProjects(folders.PI_REMOTE_BROWSE_ROOTS).length > BROWSE_ROOTS_MAX) {
    throw new Error("Select up to " + BROWSE_ROOTS_MAX + " browse roots or use --projects-only.");
  }
  return folders;
}

/**
 * @param {string} root @param {Variables} vars @param {NodeJS.ProcessEnv} env
 * @returns {{status: "warn" | "info", code: string, message: string, action?: string}}
 */
function describeFolders(root, vars, env) {
  const limited = accessOf(vars, env) === "projects";
  const projects = String(limited && Object.hasOwn(vars, "PI_REMOTE_PROJECTS") ? vars.PI_REMOTE_PROJECTS :
    vars.PI_REMOTE_PROJECTS || env.PI_REMOTE_PROJECTS || "").trim();
  const browse = String(vars.PI_REMOTE_BROWSE_ROOTS || env.PI_REMOTE_BROWSE_ROOTS || "").trim();
  const projectBase = vars.PI_REMOTE_PROJECTS ? root : process.cwd();
  const browseBase = vars.PI_REMOTE_BROWSE_ROOTS ? root : process.cwd();
  const directories = profileDirectories(projects, process.platform, os.homedir(), projectBase);
  const enabled = !/^(off|false|0)$/i.test(browse);
  const roots = parseBrowseRoots(browse, process.platform, { base: browseBase });
  const configured = profileDirectories(browse, process.platform, os.homedir(), browseBase);
  /** @type {Set<string>} */
  const checked = new Set();
  /** @param {string} directory */
  const unavailable = directory => {
    if (checked.has(directory)) return false;
    checked.add(directory);
    return directory.length > PATH_LIMIT || unsafePath(directory) || !usableDirectory(directory);
  };
  const shared = limited ? pinnedSessionProjects(directories, process.platform, fs).size : null;
  const problem = directories.length > PROJECT_LIMIT || directories.some(unavailable) ||
    (limited && shared !== directories.length) ||
    (projects && splitProjects(projects).length && !directories.length) ||
    (enabled && (!roots.length || configured.length > BROWSE_ROOTS_MAX || (browse ? configured : roots).some(unavailable)));
  const listed = directories.length === 1 ? "1 launch folder is configured." :
    directories.length ? directories.length + " launch folders are configured." : "No launch folders are configured.";
  const sharing = !limited ? "Sessions and usage are shared from all projects." :
    !shared ? "No sessions or usage are shared." :
    "Sessions and usage are limited to " + shared + (shared === 1 ? " exact project folder." : " exact project folders.");
  const count = listed + " " + sharing;
  if (problem) return { status: "warn", code: "unavailable", message: count + " Some configured folders cannot be used. Check their paths and permissions.", action: NEXT };
  if (limited) return { status: "info", code: "projects",
    message: shared ? count + " Subfolders require their own entries." : count };
  if (!enabled) return { status: "info", code: "exact", message: count + " Folder browsing is off. Remote starts use listed folders only." };
  if (!browse) return { status: "info", code: "home", message: count + " The browser can also open folders under this user’s home directory." };
  const scope = roots.length === 1 ? "1 folder and its subfolders" : roots.length + " folders and their subfolders";
  return { status: "info", code: "roots", message: count + " Remote starts are allowed in " + scope + "." };
}

/** @param {string} root @param {Variables} vars @param {NodeJS.ProcessEnv} env @param {LocalOptions["write"]} write */
function reportFolders(root, vars, env, write) {
  const info = describeFolders(root, vars, env);
  write(info.message);
  if (info.action) write(info.action);
  else if (info.code === "home") write("Use --workspace to choose folders or --projects-only to restrict sharing.");
}

/** @param {LocalOptions & { folders: Variables, snapshot?: Snapshot }} options */
function changeFolders({ root, env, profileFile, folders: selected, write, snapshot }) {
  const current = snapshot || readPairSnapshot(root, { requireIdentity: true });
  if (!current) throw new Error("Check the existing installation and the encoding of .env.");
  const { pair, files: paths, prior } = current;
  if (!pair.vars.PI_REMOTE_DEVICE_ID) throw new Error("Missing PI_REMOTE_DEVICE_ID in .env. Run npm run personal to initialize the device.");
  const folders = effectiveFolders(selected, pair.vars, env);
  if (!folders) throw new Error("Choose a workspace or a session sharing rule.");
  const text = withEnvValues(prior[1].toString("utf8"), folders);
  const vars = parseEnv(text);
  if (Object.keys(folders).some(key => vars[key] !== folders[key])) throw new Error("The workspace selection could not be stored safely.");
  validateEnvironment(root, profileFile, env, { ...pair, vars });
  if (prior[1].equals(Buffer.from(text))) write("Workspace settings are unchanged.");
  else {
    withStoppedRelay(root, env, pair.config, () => saveChanges(path.join(root, ".pi-remote-setup.pending"), paths, prior, [prior[0], text]));
    write("Workspace settings saved. Restart Pi to use them.");
  }
  reportFolders(root, vars, env, write);
}

module.exports = { usableDirectory, effectiveFolders, folderOptions, describeFolders, reportFolders, changeFolders };
