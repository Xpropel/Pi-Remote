"use strict";
// A sharable report is built from fixed findings, never from exception
// text, process output, configuration values, paths, names or log lines.
const fs = require("node:fs");
const path = require("node:path");
const { usableToken, normalizeAccount } = require("../../relay/config.js");
const { privateAddress, validateAccess, viewerAddress, usesPinnedViewer } = require("../../relay/access.js");
const { inspectRelay } = require("../../relay/readiness.js");
const { autoProfilePath, piDirectory, resolveAttachFile, inspectAttachWindow, resolvePiBinary, parseEnv } = require("./attach-env.cjs");
const { extensionStatus } = require("./sync-profile.cjs");
const { lockedWebSocket, inspectRuntime, runtimeReady, verifyEntryPoints } = require("./personal-runtime.cjs");
const { inspectWeb } = require("./personal-web.cjs");
const { regular, readObject, readPair, decodeText, EncodingError, PathError, validateProfile, validateEnvironment, autoAttachEnabled, effectiveNetwork, pairingIssue } = require("./personal-config.cjs");
const { liveOwner, pauseHint, paused } = require("./window-control.cjs");

const REPAIR = "Run npm run personal, restart Pi and check again.";
const PROFILE = "Check PI_CODING_AGENT_DIR and pi-remote.json. Use --relocate only if you moved the whole installation.";
const PRESERVE = "Restore .env and relay/config.json from the same installation. Keep the original credentials and data.";

/** @import {Document, LocalOptions, RelayConfig, Pair} from "./personal-config.cjs" */
/**
 * @typedef {"ok" | "info" | "warn" | "fail" | "skip"} Status
 * @typedef {{id: string, status: Status, code: string, message: string, action?: string}} Finding
 * @typedef {(id: string, status: Status, code: string, message: string, action?: string) => void} Add
 */

/** @param {unknown} value */
function version(value) {
  return /^\d{1,5}\.\d{1,5}\.\d{1,5}(?=$|[+-])/.exec(String(value || ""))?.[0] || "";
}

/**
 * @param {Add} add @param {string} root @param {string | undefined} agent
 * @param {((env: NodeJS.ProcessEnv) => string) | undefined} inspectPi @param {NodeJS.ProcessEnv} env
 */
function checkFiles(add, root, agent, inspectPi, env) {
  const sources = ["extension/pi-remote-sync.ts", "deploy/attach.cjs", "relay/server.js", "deploy/setup.cjs",
    "deploy/lib/personal-move.cjs", "deploy/lib/personal-network.cjs", "deploy/lib/local-config.cjs", "deploy/lib/diagnostic-text.cjs",
    "deploy/lib/storage-diagnostics.cjs", "relay/storageStatus.js",
    "deploy/lib/attach-paths.cjs", "deploy/lib/component-update.cjs", "deploy/lib/launch-values.sh",
    "deploy/lib/session-folders.cjs", "deploy/lib/managed-pi.cjs", "deploy/lib/config-io.cjs", "deploy/lib/config-bridge.cjs", "deploy/lib/personal-folders.cjs"];
  let sourceReady = false;
  try {
    sourceReady = sources.every(name => {
      const file = path.join(root, name);
      return regular(file, name) && fs.statSync(file).size > 0;
    });
  } catch { /* fixed finding below */ }
  if (!sourceReady) add("source", "fail", "incomplete", "Some launcher or server files are missing.", "Restore the source files from one release.");
  else add("source", "ok", "present", "Server and launcher files are present.");

  try {
    const file = path.join(root, ".env");
    const vars = regular(file, ".env") ? parseEnv(decodeText(fs.readFileSync(file), ".env")) : {};
    const piEnv = { ...env, PI_REMOTE_PI_BIN: resolvePiBinary(file, env, vars) };
    const result = inspectPi ? { version: inspectPi(piEnv), warning: null } : inspectRuntime(piEnv);
    const pi = version(result.version);
    if (!pi) throw new Error();
    if (result.warning) add("pi", "warn", "node_version", result.warning, "Use a Node.js version supported by Pi and rerun the check.");
    else add("pi", "ok", "available", "Pi " + pi + " supports extensions and RPC.");
  } catch (error) {
    if (error instanceof EncodingError) add("pi", "skip", "configuration", "Check the encoding of .env before resolving the Pi executable.");
    else add("pi", "fail", "unavailable", "Pi is missing or incompatible.",
      "Check PI_REMOTE_PI_BIN and PATH. Run pi --version. Install with npm install -g @earendil-works/pi-coding-agent if needed.");
  }

  let ws;
  try { ws = lockedWebSocket(root); } catch { /* missing or mismatched package pair */ }
  const ready = ws && runtimeReady(root, ws);
  if (!ws) add("runtime", "fail", "manifest", "The relay dependency lock is incomplete.", "Restore matching package.json and package-lock.json files.");
  else if (!ready) add("runtime", "fail", "dependency", "The installed ws dependency is missing or cannot be loaded.", REPAIR);
  else add("runtime", "ok", "ready", "The local ws dependency matches the lockfile.");
  if (!ready || !sourceReady) add("launchers", "skip", "prerequisite", "Restore the sources and dependencies before checking the entry points.");
  else {
    try {
      verifyEntryPoints(root);
      add("launchers", "ok", "loadable", "The extension parses and the server and launcher modules load.");
    } catch {
      add("launchers", "fail", "invalid", "The extension, server or launcher cannot load.", "Restore the matching sources and generated extension.");
    }
  }
  try {
    const web = inspectWeb(root);
    if (web.ready) add("web", "ok", "verified", "Web files and their recovery copy are intact.");
    else if (web.state.pending) add("web", "fail", "interrupted", "A web update was interrupted.", REPAIR);
    else if (web.bundled) add("web", "fail", "uninstalled", "The bundled web app is verified and ready to install.", REPAIR);
    else if (web.reusePrevious) add("web", "fail", "uninstalled", "A verified web build matching this checkout is ready to restore.", REPAIR);
    else if (web.changed) add("web", "fail", "build", "The web app needs a build.", REPAIR);
    else add("web", "fail", "damaged", "The web app or its recovery copy is damaged.", REPAIR);
  } catch {
    add("web", "fail", "unreadable", "Could not verify the web release.", "Check the UI sources and .personal-web. Keep the release history while repairing.");
  }

  if (!agent) return add("extension", "skip", "profile", "Requires a valid Pi profile directory.");
  try {
    const source = path.join(root, sources[0]);
    const target = path.join(agent, "extensions", "pi-remote-sync.ts");
    const state = fs.existsSync(source) && extensionStatus(source, target);
    if (state && "problem" in state && state.problem) add("extension", "fail", "conflict", "Pi's installed extension has local edits or unrecognized files. They were kept.",
      "Review the installed extension. To back it up and replace it, stop Pi and run npm run personal -- --replace-extension.");
    else if (state && state.current) add("extension", "ok", "current", "Pi has the matching extension.");
    else add("extension", "fail", "outdated", "The installed Pi extension is missing or out of date.", REPAIR);
  } catch {
    add("extension", "fail", "conflict", "The extension cannot be verified.", "Check permissions and any link to another installation in Pi's extensions directory.");
  }
}

/** @param {Add} add @param {Document} settings @param {NodeJS.ProcessEnv} env */
function checkHistoryFolder(add, settings, env) {
  const override = String(env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  const value = override || settings.sessionDir;
  if (value == null) return;
  const field = override ? "PI_CODING_AGENT_SESSION_DIR" : "sessionDir in Pi settings.json";
  let folder;
  try {
    if (typeof value !== "string") throw new Error();
    const raw = value.trim();
    // Project-relative settings are resolved in each workspace. Checking
    // them under the installer directory would report unrelated files.
    if (!raw || (!override && !path.isAbsolute(raw) && !/^~(?:[\\/]|$)|^file:\/\//i.test(raw))) return;
    folder = piDirectory(raw);
  } catch {
    add("history_folder", "fail", "invalid", "The selected Pi history folder is invalid.",
      "Check " + field + ". Use a directory path and keep existing conversations.");
    return;
  }
  // Pi may create the folder only when the first session is saved.
  if (!require("./personal-folders.cjs").usableDirectory(folder, true)) {
    add("history_folder", "warn", "unavailable", "Pi cannot open the selected history folder.",
      "Check " + field + " and directory permissions. Restore access before moving any conversations.");
  }
}

/** @param {Add} add @param {string} root @param {string} profileFile @param {NodeJS.ProcessEnv} env */
function checkProfile(add, root, profileFile, env) {
  const agent = path.dirname(profileFile);
  const journals = [path.join(root, ".pi-remote-setup.pending"), path.join(root, ".pi-remote-move.pending"),
    path.join(root, ".pi-remote-device.pending"), path.join(agent, ".pi-remote-extension.pending")];
  if (journals.some(f => fs.existsSync(f))) {
    add("setup", "fail", "interrupted", "An installation or profile update did not finish.", "Let any installer finish first. " + REPAIR);
  } else add("setup", "ok", "clean", "No pending configuration changes.");

  let profile;
  try {
    profile = readObject(profileFile, "profile");
    if (!profile) add("profile", "fail", "missing", "This Pi profile has not been set up.", REPAIR);
    else {
      validateProfile(profile, root, true);
      add("profile", "ok", "matched", "Pi points to this checkout.");
    }
  } catch (error) {
    profile = null;
    if (error instanceof EncodingError) {
      add("profile", "fail", "encoding", "Pi profile data is not valid UTF-8.", "Keep the original pi-remote.json. Check its encoding before setup.");
    } else add("profile", "fail", "mismatch", "The Pi profile is unreadable, has moved or belongs to a different checkout.", PROFILE);
  }

  try {
    // Match the computer's interpretation of an empty file, UTF-8 and
    // the profile size limit. Never load a large file just to diagnose it.
    const { data: settings } = require("./config-bridge.cjs").attachReadJsonObjectFile(path.join(agent, "settings.json"), "settings.json");
    checkHistoryFolder(add, settings, env);
    if (["defaultProvider", "defaultModel"].some(key => settings[key] != null && typeof settings[key] !== "string")) throw new Error();
    if (settings?.defaultProvider?.trim() && settings?.defaultModel?.trim()) {
      add("settings", "ok", "configured", "Pi has a default model. No provider requests were made.");
    } else add("settings", "info", "choose_model", "No saved default model was found.", "Choose a model in Pi and confirm a short reply before using the browser.");
  } catch {
    add("settings", "fail", "invalid", "Pi settings.json cannot be read or has invalid model fields.", "Check settings.json syntax, UTF-8 encoding, the 1 MiB size limit and file permissions. Keep your model configuration.");
  }
  return profile;
}

/**
 * @param {Add} add @param {string} root @param {string} profileFile @param {NodeJS.ProcessEnv} env
 * @param {typeof import("node:os").networkInterfaces} [getInterfaces]
 */
function configuration(add, root, profileFile, env, getInterfaces) {
  const files = [path.join(root, "relay/config.json"), path.join(root, ".env")];
  let pair;
  try {
    pair = readPair(root);
    if (!pair) add("configuration", "fail", "missing", "No personal installation found.", REPAIR);
    else if (!pair.vars.PI_REMOTE_DEVICE_ID) add("configuration", "fail", "device_id", "The device ID is missing.", REPAIR);
    else add("configuration", "ok", "matched", "The relay and device use matching local settings.");
  } catch (error) {
    if (error instanceof EncodingError) {
      add("configuration", "fail", "encoding", "A local configuration file is not valid UTF-8.",
        "Keep the original .env and relay/config.json. Check their encoding before setup.");
    } else if (error instanceof PathError) {
      add("configuration", "fail", "path", "Invalid directory setting in relay/config.json (" + error.key + ").",
        "Check the configured path. Keep existing data in place and use the original directory.");
    } else add("configuration", "fail", "mismatch", "The local configuration is incomplete, unreadable or inconsistent.", PRESERVE);
  }
  if (!pair) {
    for (const name of ["credentials", "permissions", "environment", "access"]) {
      add(name, "skip", "configuration", "Requires a valid local configuration.");
    }
    return null;
  }

  let { config } = pair;
  const admin = usableToken(config.adminToken);
  if (config.localToken.trim() === config.viewerToken.trim() || (admin && [config.localToken.trim(), config.viewerToken.trim()].includes(admin))) {
    add("credentials", "warn", "reused", "More than one role uses the same token.",
      "Use distinct random tokens for each role. Keep PI_REMOTE_TOKEN in sync with localToken.");
  } else if (!admin) {
    add("credentials", "warn", "admin_disabled", "Administrator actions are disabled. Viewing still works.",
      "To pair or revoke devices, set a separate adminToken and restart the relay.");
  } else add("credentials", "ok", "separate", "The three role tokens are separate.");

  try {
    if (process.platform === "win32") add("permissions", "info", "windows", "Review local file permissions in Windows.");
    else if (files.some(f => fs.statSync(f).mode & 0o077)) {
      add("permissions", "warn", "shared", "Local configuration files are readable or writable by other users.",
        "Verify ownership before restricting access to .env and relay/config.json on this computer.");
    } else add("permissions", "ok", "private", "Local credential files use owner-only permissions.");
  } catch {
    add("permissions", "warn", "unavailable", "Could not verify the permissions of both local files.");
  }

  try {
    validateEnvironment(root, profileFile, env, pair);
    add("environment", "ok", "matched", "No conflicting Pi or relay override was found.");
  } catch (error) {
    // Only known variable identifiers may cross into a report, never a value.
    const key = /^((?:PI_REMOTE|PI_CODING_AGENT)_[A-Z_]{1,40}|pi-remote\.env) overrides this installation\./.exec(error instanceof Error ? error.message : "")?.[1];
    add("environment", "fail", "override", key ? "An override conflicts with this installation (" + key + ")." : "Pi and the relay do not resolve to the same profile.",
      "Check the current shell, Pi profile and .env. Use separate PI_CODING_AGENT_DIR values for different installations.");
  }

  try {
    config = effectiveNetwork(config, env, getInterfaces);
    validateAccess(config);
    pair.config = config;
    const issue = pairingIssue(root, config, pair.vars, env);
    if (issue) add("pairing", "fail", "required", "The relay requires a paired device. The local profile is not ready.", issue);
    else if (config.allowLegacyLocal === false) add("pairing", "ok", "configured", "Device credentials are configured. Live authentication was not tested.");
    if (config.lanPolicy === "private-subnet" && config.viewerHost === "127.0.0.1") {
      add("access", "warn", "loopback_override", "The viewer listens only on this computer despite private-subnet mode.",
        "Keep this setting for local use, or run npm run personal -- --lan on a trusted network.");
    } else if (!config.personalAccess || config.publicUrl || config.viewerHost !== "127.0.0.1" || config.localHost !== "127.0.0.1") {
      add("access", "warn", "custom", "An existing custom network configuration may allow access from other computers.",
        "For local access only, stop any external proxy and run npm run personal -- --local-only.");
    } else if (usesPinnedViewer(config) && privateAddress(config.personalAccess)) {
      if (!viewerAddress(config, getInterfaces)) add("access", "warn", "missing_lan", "The selected LAN address is unavailable.",
        "Local access is still possible. Stop the relay and choose the address again on trusted Wi-Fi with npm run personal -- --lan.");
      else add("access", "info", "lan", "Viewer access is enabled on a private LAN over HTTP. The device channel stays local.");
    } else add("access", "ok", "local", "This installation listens on the local computer only.");
  } catch {
    add("access", "fail", "invalid", "The selected personal network settings are invalid.", "Check relay/config.json. Use --local-only after stopping the relay.");
  }
  return pair;
}

/**
 * @param {Add} add @param {string} root @param {Document | null} profile
 * @param {Pair | null} pair @param {NodeJS.ProcessEnv} env
 */
function windowState(add, root, profile, pair, env) {
  if (!pair?.vars.PI_REMOTE_DEVICE_ID || !profile) {
    add("window", "skip", "profile", "Requires matching profile and device settings.");
    return null;
  }
  try {
    const file = resolveAttachFile(path.join(root, ".env"), env);
    const owner = liveOwner(file);
    const current = inspectAttachWindow(file);
    const device = pair.vars.PI_REMOTE_DEVICE_ID;
    if ((owner && owner.deviceId !== device) || (current.running &&
        (current.state.deviceId !== device || current.state.relay !== pair.vars.PI_REMOTE_RELAY))) {
      add("window", "fail", "different", "Another installation is using this profile.", PROFILE);
    } else if (current.running) add("window", "ok", "running", "The attach window belongs to this installation.");
    else if (owner) add("window", "info", "transition", "The attach window is starting or stopping.", "Check again shortly.");
    else if (paused(file, device)) add("window", "info", "paused", "Automatic access is paused.", "To go online, run node deploy/attach.cjs --resume.");
    else if (current.stale || (!current.state && fs.existsSync(file))) {
      add("window", "warn", "stale", "An old attach state was found.", "Check node deploy/attach.cjs --status before starting Pi.");
    } else if (!autoAttachEnabled(profile, pair.vars, env)) {
      add("window", "info", "manual", "Automatic startup is disabled.", "Open node deploy/attach.cjs before starting Pi.");
    } else if (pauseHint(file, device)) {
      add("window", "info", "closed", "You stopped access for the existing Pi processes.", "Start a new Pi or run node deploy/attach.cjs --resume.");
    } else add("window", "info", "automatic", "Pi is set to open the connection automatically.", "Start pi in your project.");
    return current;
  } catch {
    add("window", "fail", "unreadable", "The attach state or manual pause setting is unreadable.", "Check permissions in the selected Pi profile.");
    return null;
  }
}

/** @param {string} root @param {RelayConfig} config */
function accountDirectory(root, config) {
  const { safeKey } = require("../../relay/index.js");
  return path.resolve(root, config.accountsDir || "data/accounts", safeKey(normalizeAccount(config.accountId)));
}

// Only inspect the selected account while both listeners are idle. A
// running relay owns its cleanup queue and reports live storage status.
/** @param {Add} add @param {string} root @param {RelayConfig} config */
function checkOfflineCleanup(add, root, config) {
  try {
    const directory = accountDirectory(root, config);
    const file = path.join(directory, "pending-removals.json");
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
    const { inspectCleanupJournal } = require("../../relay/sessionCleanup.js");
    const count = inspectCleanupJournal(file, path.basename(directory));
    if (count) {
      add("cleanup", "warn", "cleanup_pending",
        "Relay cleanup is pending for " + count + (count === 1 ? " session." : " sessions."),
        "Check disk space and write access. Start the relay to resume cleanup. Do not delete the original sessions again.");
    }
  } catch {
    add("cleanup", "fail", "cleanup_unreadable", "Cannot verify pending relay cleanup.",
      "Keep pending-removals.json and the original account files. Check file access and your last verified backup before restarting.");
  }
}

/** @param {Add} add @param {string} root @param {RelayConfig} config */
function checkRegistrations(add, root, config) {
  // Never run migrations or reveal an account, ID, path or error detail
  // in a shareable report. These files can be absent on a fresh install.
  const recover = "Keep a private copy of the data folder. Check access and free space. Restore complete registration records from a verified backup before pairing again.";
  let failed = false;
  try {
    const { inspectCredentials } = require("../../relay/credentialFiles.js");
    const dir = accountDirectory(root, config);
    for (const [kind, name, label] of [
      ["account", "../index.jsonl", "Account registrations"],
      ["device", "devices.jsonl", "Computer registrations"],
      ["viewer", "viewers.jsonl", "Viewer registrations"],
      ["token", "device-tokens.jsonl", "Device credentials"],
    ]) {
      const result = inspectCredentials(path.join(dir, name), kind);
      if (result === "verified" || result === "absent") continue;
      if (result === "interrupted") {
        add(kind + "_records", "warn", "registration_interrupted",
          label + " end with an interrupted activity record.",
          "Keep a private backup. The next successful update will save the unfinished line separately.");
        continue;
      }
      failed = true;
      add(kind + "_records", "fail", "registration_" + result, label + " could not be verified.", recover);
    }
  } catch {
    failed = true;
    add("registration_files", "fail", "registration_check_unavailable",
      "Registration records could not be checked.", "Check that the relay support files are installed.");
  }
  return failed;
}

/**
 * @param {Add} add @param {string} root @param {Pair | null} pair
 * @param {ReturnType<typeof windowState>} window @param {typeof inspectRelay} inspect
 */
async function checkPorts(add, root, pair, window, inspect) {
  if (!pair) {
    add("ports", "skip", "configuration", "No network check was made without valid local settings.");
    return;
  }
  try {
    const registrationFailure = checkRegistrations(add, root, pair.config);
    const result = await inspect(pair.config, { root });
    if (result.state === "offline") {
      if (window?.running) add("ports", "fail", "unreachable", "The window is open but both ports are idle.", "Check --status after startup and review the local relay service.");
      else {
        add("ports", "info", "stopped", "Stopped. Both local ports are idle.");
        checkOfflineCleanup(add, root, pair.config);
      }
    } else if (result.state !== "ready") {
      add("ports", "fail", "conflict", "The two ports do not belong to one verified relay for this installation.",
        "Check npm run personal -- --status. Stop only your own service or select two free ports with --ports.");
    } else if (!result.webReady) {
      add("ports", "fail", "no_page", "The verified relay cannot serve the browser or its entry script.", REPAIR);
    } else if (usesPinnedViewer(pair.config) && privateAddress(pair.config.personalAccess) && !result.lanReady) {
      add("ports", "warn", "no_lan", "The local relay is available but the extra LAN listener is not.",
        "Check --status, stop the relay and select the trusted address again.");
    } else add("ports", "ok", "ready", "Both local listeners and the web entry point were verified.");
    if (result.state === "ready" && result.viewerStall) {
      add("viewers", "warn", "viewer_backlog", "A slow viewer had to reconnect in the past five minutes.",
        "Close unused tabs and check the network on the affected device. Verify pending results in Pi before sending again.");
    }
    if (result.state === "ready" && result.viewerLimited) {
      add("history", "warn", "viewer_limit", "A reply or session exceeded the viewer connection limit in the past five minutes.",
        "Read the full session in Pi. If you reduced viewerMaxBufferBytes, check its value in relay/config.json.");
    }
    if (result.state === "ready") {
      for (const finding of require("./storage-diagnostics.cjs").storageFindings(result, registrationFailure)) {
        add(finding.id, finding.status, finding.code, finding.message, finding.action);
      }
    }
    if (result.state === "ready" && result.cachePressure === true) {
      add("memory", "warn", "transcript_cache", "Recent messages exceed the relay cache target.",
        "Close unused projects and check disk health if transcript storage is enabled. Allow idle sessions to clear, then check again.");
    }
  } catch {
    add("ports", "fail", "unavailable", "The local port checks could not finish.", "Check npm run personal -- --status.");
  }
}

/** @returns {Promise<{hasPublicProfile: boolean} | null>} */
function probeWindowsFirewall() {
  if (process.platform !== "win32") return Promise.resolve(null);
  const { execFile } = require("node:child_process");
  return new Promise(resolve => {
    execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", "Get-NetConnectionProfile | Where-Object { $_.InterfaceAlias -notmatch 'Tailscale' } | Select-Object -ExpandProperty NetworkCategory"],
      { encoding: "utf8", timeout: 2500, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve({ hasPublicProfile: /\bPublic\b/i.test(String(stdout || "")) });
      },
    );
  });
}

/**
 * @param {{
 *   root: string, env: NodeJS.ProcessEnv, nodeReady: boolean,
 *   inspectPi?: (env: NodeJS.ProcessEnv) => string,
 *   inspect?: typeof inspectRelay, getInterfaces?: typeof import("node:os").networkInterfaces,
 *   probeTailscale?: (args: {port: number}) => {running?: boolean, funnelEnabled?: boolean, serveUrl?: string, ips?: string[]} | null | Promise<{running?: boolean, funnelEnabled?: boolean, serveUrl?: string, ips?: string[]} | null>,
 *   probeFirewall?: () => {hasPublicProfile: boolean} | null | Promise<{hasPublicProfile: boolean} | null>
 * }} options
 */
async function diagnose({ root, env, inspectPi, inspect = inspectRelay, getInterfaces, probeTailscale, probeFirewall, nodeReady }) {
  /** @type {Finding[]} */
  const checks = [];
  /** @type {Add} */
  const add = (id, status, code, message, action) => {
    checks.push({ id, status, code, message, ...(action ? { action } : {}) });
  };
  add("node", nodeReady ? "ok" : "fail", nodeReady ? "supported" : "upgrade", "Node.js " + version(process.versions.node),
    nodeReady ? undefined : "Install Node.js 24 LTS, then rerun the check.");
  let profileFile;
  try { profileFile = autoProfilePath(env); }
  catch {
    add("profile", "fail", "directory", "The selected Pi profile directory is invalid.",
      "Check PI_CODING_AGENT_DIR. Use an absolute path or a valid local file URL.");
  }
  checkFiles(add, root, profileFile && path.dirname(profileFile), inspectPi, env);
  const profile = profileFile ? checkProfile(add, root, profileFile, env) : null;
  const pair = profileFile ? configuration(add, root, profileFile, env, getInterfaces) : null;
  if (!profileFile) {
    for (const id of ["setup", "settings", "configuration", "credentials", "permissions", "environment", "access"]) {
      add(id, "skip", "profile", "Requires a valid Pi profile directory.");
    }
  }
  if (pair) {
    const info = require("./personal-folders.cjs").describeFolders(root, pair.vars, env);
    add("folders", info.status, info.code, info.message, info.action);
  } else add("folders", "skip", "configuration", "Requires a valid local configuration.");
  const state = windowState(add, root, profile, pair, env);
  await checkPorts(add, root, pair, state, inspect);
  try {
    const fw = typeof probeFirewall === "function"
      ? await probeFirewall()
      : await probeWindowsFirewall();
    if (fw && fw.hasPublicProfile) {
      add("firewall", "warn", "public_profile", "A non-Tailscale network adapter uses the Windows Public firewall profile, which blocks inbound LAN/IPv6 connections.",
        "Prefer Tailscale for private access rather than changing shared/campus Wi-Fi to Private.");
    }
  } catch {
    // Optional read-only probe.
  }
  if (pair && pair.config) {
    if (pair.config.lanPolicy === "private-subnet" && pair.config.viewerHost !== "127.0.0.1") {
      add("lan_policy", "ok", "private_subnet", "LAN access uses private-subnet source filtering (resilient to DHCP changes).");
    }
    if (pair.config.allowIpv6Lan === true && pair.config.lanPolicy !== "off" && pair.config.viewerHost === "::") {
      add("ipv6_lan", "warn", "enabled", "Same-/64 IPv6 LAN access is enabled; verify TLS or firewall rules since ISP/campus IPv6 is globally routable.");
    }
    try {
      const ts = typeof probeTailscale === "function"
        ? await probeTailscale({ port: pair.config.viewerPort })
        : await require("../../relay/tailscale").probeTailscaleStatusAsync({ port: pair.config.viewerPort, getInterfaces });
      if (ts && ts.running) {
        if (ts.funnelEnabled) {
          add("tailscale", "warn", "funnel_enabled", "Tailscale Funnel is enabled on the viewer port, exposing it beyond your private tailnet.",
            "Disable Tailscale Funnel if you intend tailnet-only private access.");
        } else if (ts.serveUrl) {
          add("tailscale", "ok", "serve_ready", "Tailscale is running with private HTTPS serve configured for the viewer port.");
        } else if (Array.isArray(ts.ips) && ts.ips.length) {
          add("tailscale", "info", "available", "Tailscale is running without HTTPS serve for the viewer port.",
            "Optional: run `tailscale serve --bg https / http://127.0.0.1:" + pair.config.viewerPort + "` for private HTTPS access.");
        }
      }
    } catch {
      // Optional read-only probe: never fail personal diagnostics when Tailscale is absent.
    }
  }
  const failures = checks.filter(item => item.status === "fail").length;
  const warnings = checks.filter(item => item.status === "warn").length;
  return { format: "pi-remote-personal.v1", ok: failures === 0, failures, warnings, checks };
}

/** @param {Awaited<ReturnType<typeof diagnose>>} report @param {boolean} json @param {LocalOptions["write"]} write */
function present(report, json, write) {
  if (json) return write(JSON.stringify(report, null, 2));
  write("Pi Remote personal diagnostics");
  write("Read-only checks. No model calls or uploads.");
  for (const row of report.checks) write("[" + row.status.toUpperCase() + "] " + row.id + "  " + row.message);
  write(report.ok ? "No blocking issues. Warnings " + report.warnings + "." :
    "Blocking issues " + report.failures + ". Warnings " + report.warnings + ".");
  const rows = report.checks.filter(item => item.action && (report.ok || item.status !== "info"));
  // Keep repairs behind prerequisites such as restoring paired files.
  /** @param {Finding} row */
  const priority = row => row.action === REPAIR ? 3 : row.status === "fail" ? 0 : row.status === "warn" ? 1 : 2;
  rows.sort((a, b) => priority(a) - priority(b));
  const actions = [...new Set(rows.map(item => item.action))];
  if (actions.length) {
    write("Next steps");
    actions.forEach((action, i) => write("  " + (i + 1) + ". " + action));
  }
}

module.exports = { diagnose, present };
