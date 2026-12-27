/**
 * Serverless local-mode keeper, LAN/tunnel discovery, QR/HTML window servers,
 * and CLI subcommand flows (`--doctor`, `--pair`, `--upgrade-to-key`, `--link`,
 * `--share`) for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const dgram = require("node:dgram");
const http = require("node:http");
const { randomUUID } = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const { redactDiagnosticText } = require("./diagnostic-text.cjs");
const localQr = require("./local-qr.cjs");

const {
  ROOT,
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  PAIR_TIMEOUT_MS,
  LIBRARY_RESCAN_MS,
  LIBRARY_RESCAN_MIN_MS,
  TERMINAL_LAUNCH_WAIT_MS,
  WIN_LAUNCH_WAIT_MS,
  DEVICE_KEY_PATH_VAR,
  platformId,
  defaultDeviceName,
  platformLabel,
  tmuxInstallHint,
  currentLocale,
  localeIsUtf8,
  tmuxLocaleOverride,
  formatPairCode,
  isLocalRelayHost,
  relayHostOf,
  attachRelaySafetyError,
  printRemoteRelayWarning,
  loadConfig,
  agentDirectory,
  defaultAttachFile,
  resolveAttachFile,
  inspectAttachWindow,
  restrictEnvFileMode,
  writeEnvVars,
  removeEnvVars,
  initHint,
  pairHint,
  linkHint,
  doctorHint,
  upgradeHint,
  writeJsonAtomic,
  removeQuiet,
} = require("./attach-env.cjs");

const {
  keyFingerprint,
  formatFingerprint,
  loadDeviceKeys,
  deviceKeyState,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  syncDeviceKeyId,
  finalizePairKeys,
  pairResultFromMsg,
  requestPairing,
  probeKeyAuth,
  authPostureOf,
} = require("./attach-keys.cjs");

const {
  hasTrashCommand,
  resolveLauncher,
  displayPathOf,
  probeTmux,
  formatRemain,
  viewerUrlFromRelay,
  openBrowserDefault,
} = require("./attach-launch.cjs");

const {
  tcpProbe,
  isExecutableFile,
  findOnPath,
  piBinaryProblem,
  findPiInfo,
  spawnPiCommand,
} = require("./attach-sysops.cjs");

/**
 * Local diagnostics: turns common connection/launch failures into actionable findings.
 * The local probe verifies the running installation without opening a session
 * or changing files. A remote relay only gets a reachability check.
 * @param {{allowRemote?: boolean}} args
 * @param {string} envPath
 * @param {{
 *   writeOut?: (line: string) => void, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform,
 *   root?: string, spawnSyncImpl?: typeof spawnSync, probe?: typeof tcpProbe,
 *   inspectRelay?: typeof import("../../relay/readiness").inspectRelay,
 *   resolveCloudflared?: (options: {allowDownload: false, env: NodeJS.ProcessEnv}) => Promise<{bin: string, source: string}>
 * }} [options]
 */
async function doctorMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const platform = options.platform || HOST_PLATFORM;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const probe = options.probe || tcpProbe;
  /** @typedef {"ok" | "warn" | "info" | "fail"} Level */
  /** @type {Array<{level: Level, name: string, detail: string}>} */
  const rows = [];
  let fails = 0;
  /** @param {Level} level @param {string} name @param {string} [detail] */
  const add = (level, name, detail = "") => {
    if (level === "fail") fails++;
    rows.push({ level, name, detail });
  };

  add("ok", `pi-remote attach ${ATTACH_VERSION}`, `${platform} · node ${process.versions.node}`);
  const major = Number(String(process.versions.node).split(".")[0]);
  const minor = Number(String(process.versions.node).split(".")[1]);
  if (major < 22 || (major === 22 && minor < 18)) add("fail", "Node version is too old", "Requires Node >= 22.18 (frontend tests and pi rely on built-in type stripping)");

  const config = loadConfig(envPath, options.env || process.env, platform);
  const modeInfo = localModeInfo(config.relay, options.root || ROOT);
  let validRelay = false;
  try {
    const url = new URL(config.relay);
    validRelay = ["ws:", "wss:"].includes(url.protocol) && !url.username && !url.password && !config.relay.includes("#");
  } catch {}
  const personal = modeInfo.local && !!modeInfo.config.personalAccess;
  if (modeInfo.invalid) add("fail", "Local configuration", "Cannot read relay/config.json. Check the JSON and file permissions.");
  if (personal && config.token !== String(modeInfo.config.localToken || "").trim()) {
    add("fail", "Local credentials", "The device and relay configuration do not match. Run npm run personal -- --diagnose.");
  }
  if (!fs.existsSync(envPath)) add("fail", ".env not found", envPath + "; run node deploy/setup.cjs <relay-url> first");
  else add("ok", ".env", envPath);
  if (!config.relay) add("fail", "Missing PI_REMOTE_RELAY", "Set ws://<server>:7001 in .env");
  else if (!validRelay) add("fail", "Invalid relay URL", "Use ws:// or wss:// without credentials or a # fragment. Set tokens separately in .env.");
  else add("ok", "Relay URL", config.relay);
  if (!config.deviceId) add("fail", "Missing device ID", "Run " + initHint(platform) + ", " + pairHint(platform) + ", or " + linkHint(platform));
  else add("ok", "Device ID", config.deviceId);
  // Read device identity key once (Phase 1): key-based devices have no device token by design (read-only).
  const keyState = deviceKeyState(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  const keyFile = keyState.file;
  const devKeys = keyState.state === "ok" || keyState.state === "unregistered" ? keyState.keys : null;
  if (config.deviceToken) add("ok", "Device token", "Paired (not printed)");
  else if (config.token) add("warn", "Shared token only", "Generate a pairing code in the web UI (\"Add or manage devices\") and run " + pairHint(platform) + ", or run " + linkHint(platform) + " to link via QR code");
  else if (keyState.state === "ok") add("ok", "Device token", "None (this device uses identity-key pairing; see next line)");
  else add("fail", "No token or key configured", "Pair first: " + pairHint(platform) + ", or QR link: " + linkHint(platform));

  // Identity key row: shows presence, fingerprint, and ACK count only; private key and ACK are never printed.
  if (keyState.state === "corrupt") add("fail", "Device identity key corrupted",
    keyState.error instanceof Error ? keyState.error.message : "Keep the file and check its format and read permissions.");
  else if (keyState.state === "mismatch") add("warn", "Device identity key", `Key file belongs to another device (ID ${keyState.keys.deviceId}) and cannot be used here: ${keyFile}`);
  else if (devKeys) {
    add("ok", "Device identity key", `Fingerprint ${formatFingerprint(keyFingerprint(devKeys.sign.pub))} · ${keyFile}`);
    const ackCount = devKeys.contentKeys && typeof devKeys.contentKeys === "object" ? Object.keys(devKeys.contentKeys).filter((k) => typeof devKeys.contentKeys[k] === "string" && devKeys.contentKeys[k]).length : 0;
    if (ackCount > 0) add("ok", "Account content key", `Holds ACKs for ${ackCount} account(s) (stored only in key file, never printed)`);
    if (keyState.state === "unregistered") add("warn", "Device identity key", "Not registered with the relay yet (no device ID inside key file); the next pairing will register it");
  } else add("warn", "Device identity key", "Not generated yet (created automatically by " + pairHint(platform) + " or " + linkHint(platform) + "); currently using token auth");

  // Authentication posture section (Phase 4, K-1): folds the local facts
  // above into one verdict — how the relay will classify this device,
  // whether a revoked token is still lying in .env, and whether the
  // one-command upgrade applies. Read-only inference; no connection is
  // opened here (the live check lives in --upgrade-to-key's verification).
  const posture = authPostureOf({ deviceId: config.deviceId, deviceToken: config.deviceToken, sharedToken: config.token, keyState: keyState.state });
  if (posture.mode === "key") add("ok", "Auth posture", "Key auth (auth=key): uses challenge-response; relay rejects token downgrade for key-registered devices");
  else if (posture.mode === "token") add("warn", "Auth posture", "Device token (auth=token) identifies this computer");
  else if (posture.mode === "shared") add("warn", "Auth posture", "Shared token (auth=shared). Pair for a separate device identity.");
  else add("fail", "Auth posture", "No usable credentials; relay will reject this device");
  if (posture.leftoverToken) add("warn", "Leftover token in .env", "PI_REMOTE_DEVICE_TOKEN is still present even though key auth superseded it (revoked on registration); remove the line, or run " + upgradeHint(platform) + " to clean it up");
  if (posture.upgrade === "eligible") add("info", "Upgrade to key mode", "Ready in one command: " + upgradeHint(platform) + " (generate a new pairing code in the web UI under \"Add or manage devices\" first)");
  else if (posture.upgrade === "not-needed") add("ok", "Upgrade to key mode", "Already using key mode");
  else if (posture.upgrade === "blocked-mismatch") add("warn", "Upgrade to key mode", "Blocked by key file mismatch: resolve the identity key warning above, then run " + upgradeHint(platform));
  else if (posture.upgrade === "blocked-corrupt") add("warn", "Upgrade to key mode", "Blocked by corrupted key file: follow the hint above, then run " + upgradeHint(platform));
  else add("info", "Upgrade to key mode", "Pair once first (" + pairHint(platform) + "); pairing registers a key and stops issuing tokens");

  if (validRelay && !modeInfo.local) {
    const safety = attachRelaySafetyError(config.relay, { allowRemote: args.allowRemote });
    if (safety) add("warn", "Non-local relay (--doctor only runs a TCP probe without auth)", "For local live tests use 127.0.0.1 + --env; pass --allow-remote when remote is intentional");
    const r = await probe(config.relay);
    if (r.ok) add("ok", "Relay port reachable", config.relay);
    else add("fail", "Relay unreachable", `${config.relay}: ${r.error || "Unknown error"}; check the URL, firewall/security group, and relay service`);
  }

  const piInfo = findPiInfo(spawnSyncImpl, { ...(options.env || process.env), PI_REMOTE_PI_BIN: config.piBin }, platform);
  if (!piInfo) add("fail", "pi not found", "Install pi or set PI_REMOTE_PI_BIN");
  else {
    // P13 deploy low-6: validate existence and execute permissions for explicit paths (plus extension on Windows).
    const problem = piInfo.path === "pi" ? "" : piBinaryProblem(piInfo.path, platform);
    if (problem) add("fail", "pi path unusable", `${problem}; update PI_REMOTE_PI_BIN or reinstall pi`);
    else {
      let version = "";
      try {
        const doctorEnv = options.env || process.env;
        const isWinShim = platform === "win32" && /\.(?:cmd|bat)$/i.test(piInfo.path);
        const spawnOpts = {
          encoding: "utf8",
          timeout: 4000,
          windowsHide: true,
          ...(isWinShim ? { env: options.env ? { ...process.env, ...options.env } : process.env } : {}),
        };
        const r = spawnPiCommand(spawnSyncImpl, piInfo.path, ["--version"], spawnOpts, platform, doctorEnv);
        if (r && r.status === 0) version = /^(?:pi\s+)?v?(\d{1,5}\.\d{1,5}\.\d{1,5})(?=$|[-+])/i.exec(String(r.stdout || "").trim())?.[1] || "";
      } catch {}
      if (version) add("ok", "pi", `${piInfo.path} · ${version}`);
      else if (piInfo.from === "PATH") add("fail", "pi failed to run", `${piInfo.path} --version did not exit cleanly; reinstall pi or update PI_REMOTE_PI_BIN`);
      else add("warn", "pi", `${piInfo.path} (--version did not exit cleanly; installation may be broken)`);
    }
  }

  const profileDir = agentDirectory(options.env || process.env);
  const extDir = path.join(profileDir, "extensions");
  const extFile = path.join(extDir, "pi-remote-sync.ts");
  const repoExt = path.join(ROOT, "extension", "pi-remote-sync.ts");
  if (!fs.existsSync(extFile)) add("fail", "pi extension not installed", "Run deploy/sync-extension.sh" + (platform === "win32" ? " (Windows: deploy\\sync-extension.ps1)" : ""));
  else {
    let state;
    try { state = require("./sync-profile.cjs").extensionStatus(repoExt, extFile); } catch {}
    if (state && "problem" in state && state.problem) add("warn", "Local extension edits were kept",
      "Review the files before running node deploy/lib/sync-profile.cjs --replace-extension to back up and replace them.");
    else if (!state) add("warn", "Cannot verify the Pi extension", "Check PI_CODING_AGENT_DIR, file permissions and links.");
    else if (!state.current) add("warn", "Extension differs from repo", "Run node deploy/lib/sync-profile.cjs before restarting pi");
    else add("ok", "pi extension", extFile);
  }

  // Same resolution as the window itself: an override that lives only in the
  // --env file must not make doctor report "no window" for a running window.
  const stateFile = resolveAttachFile(envPath, options.env || process.env);
  const state = inspectAttachWindow(stateFile);
  if (state.running) {
    if (state.state.deviceId !== config.deviceId || (state.state.relay && state.state.relay !== config.relay)) {
      add("fail", "Attach profile", "Another device or relay is using this profile. Check PI_CODING_AGENT_DIR.");
    } else add("ok", "Attach window", "pid " + state.state.pid);
  } else if (state.stale) {
    add("warn", "Stale attach state file", "The recorded process is no longer the active window.");
  } else if (fs.existsSync(stateFile)) {
    add("warn", "Unreadable attach state", "Check the Pi profile directory and file permissions.");
  } else add("ok", "Attach window", "Not running (device offline)");

  const picked = resolveLauncher(config.launcher, platform);
  if (platform === "darwin" && picked.launcher === "terminal") {
    let terminalOk = fs.existsSync("/System/Applications/Utilities/Terminal.app") || fs.existsSync("/Applications/Utilities/Terminal.app");
    if (!terminalOk) {
      try {
        const r = spawnSyncImpl("open", ["-Ra", "Terminal"], { timeout: 4000 });
        terminalOk = !!(r && !r.error && r.status === 0);
      } catch {}
    }
    add(terminalOk ? "ok" : "fail", "Terminal launcher", terminalOk ? `New Terminal window · wait ${config.launchWaitMs || TERMINAL_LAUNCH_WAIT_MS}ms for session` : "Terminal.app not found; set PI_REMOTE_LAUNCHER=tmux");
  } else if (picked.launcher === "tmux") {
    const tmux = probeTmux(spawnSyncImpl);
    // P13 deploy low-1: give a platform/distro-specific install hint (never suggest brew on Linux).
    const installHint = tmuxInstallHint(platform);
    add(tmux ? "ok" : "fail", "tmux launcher", tmux ? `${tmux.version}${tmux.keepFailed ? "" : " (<3.2, failed panes cannot be kept)"}` : "tmux not found; " + installHint);
  } else if (picked.launcher === "hidden") {
    add("ok", "Launcher", `Hidden background session (pi --mode rpc, no window) · wait ${config.launchWaitMs || 15000}ms for session`);
  } else {
    add(
      "ok",
      "Launcher",
      platform === "win32"
        ? `New console · wait ${config.launchWaitMs || WIN_LAUNCH_WAIT_MS}ms for session`
        : picked.launcher,
    );
  }
  if (picked.warning) add("warn", "Launcher config", picked.warning);

  const doctorEnv = options.env || process.env;
  if (platform !== "win32" && (picked.launcher === "tmux" || platform === "linux")) {
    const locale = currentLocale(doctorEnv);
    const injected = tmuxLocaleOverride(spawnSyncImpl, doctorEnv, platform);
    if (localeIsUtf8(locale)) add("ok", "Locale", locale);
    else if (injected) add("warn", "Locale", `${locale || "unset"}: injecting ${injected} for tmux calls (tmux 3.4 sanitizes tabs in non-UTF-8 locales)`);
    else add("warn", "Locale", `${locale || "unset"}: no UTF-8 locale available; using fallback tmux output parsing (non-ASCII text may garble); consider export LANG=C.UTF-8`);
  }

  if (platform === "darwin" && config.keepAwake) {
    const ok = isExecutableFile("/usr/bin/caffeinate");
    add(ok ? "ok" : "warn", "Keep awake", ok ? "caffeinate available" : "caffeinate not found (does not affect connectivity)");
  } else if (platform === "linux" && config.keepAwake) {
    // Verify execute permission as well as existence (P13 deploy low-2).
    const ok = ["/usr/bin/systemd-inhibit", "/bin/systemd-inhibit"].some((p) => isExecutableFile(p)) || !!findOnPath(["systemd-inhibit"], "linux", options.env || process.env);
    add(
      ok ? "ok" : "warn",
      "Keep awake",
      ok ? "systemd-inhibit available (idle/sleep inhibit; skipped automatically if polkit denies non-login sessions)" : "systemd-inhibit not found; keep-awake disabled (does not affect connectivity)",
    );
  }

  if (config.projects.length) {
    const missing = config.projects.filter((p) => {
      try {
        return !fs.statSync(p).isDirectory();
      } catch {
        return true;
      }
    });
    if (missing.length) add("warn", "Missing directories in project allowlist", missing.map(displayPathOf).join("; "));
    else add("ok", "Project allowlist", config.projects.map(displayPathOf).join("; "));
  } else {
    add("warn", "Project allowlist is empty", "No directories will appear for starting new sessions in the web UI; set PI_REMOTE_PROJECTS in .env");
  }

  // P9 C: browse roots (empty = disabled when explicitly turned off).
  if (config.browseRoots && config.browseRoots.length) {
    add("ok", "Browse roots", config.browseRoots.join("; "));
  } else {
    add("info", "Browse roots", "Disabled (PI_REMOTE_BROWSE_ROOTS defaults to home directory when empty; off/0/false disables)");
  }
  // P9 B: delete method and reverse sync.
  const trash = hasTrashCommand(platform, options.env || process.env);
  add(trash ? "ok" : "info", "Delete method", trash ? "trash found on PATH: deletes from web UI move files to Trash" : "trash not found on PATH: deletes from web UI unlink files permanently");
  const rescanMs = Number(config.libraryRescanMs) > 0 ? Math.max(LIBRARY_RESCAN_MIN_MS, Number(config.libraryRescanMs)) : LIBRARY_RESCAN_MS;
  add("info", "Manifest rescan", `Every ${Math.round(rescanMs / 1000)}s (PI_REMOTE_LIBRARY_RESCAN_MS, min 5s)`);

  const viewerPort = modeInfo.local ? modeInfo.viewerPort : Number((options.env || process.env).PI_REMOTE_VIEWER_PORT) || 7002;
  const viewer = viewerUrlFromRelay(config.relay, viewerPort);
  if (validRelay) add("ok", "Viewer URL", viewer);

  // Serverless (local) mode checks: config consistency, local relay health, cloudflared status,
  // and verification of any recorded running tunnel args (design §5.3: viewer port only).
  if (modeInfo.configExists && (modeInfo.localPort === modeInfo.viewerPort ||
      ![modeInfo.localPort, modeInfo.viewerPort].every(p => Number.isInteger(p) && p > 0 && p <= 65535))) {
    add("fail", "Local ports", "Check localPort and viewerPort in relay/config.json.");
  } else if (modeInfo.configExists) {
    if (modeInfo.local) add("ok", "Serverless mode", "Local relay config present (" + modeInfo.configPath + "); attach manages the local relay");
    else add("warn", "Local relay config mismatch", "relay/config.json exists, but PI_REMOTE_RELAY in .env does not point to its loopback port; attach will not manage it");
    const { inspectRelay, conflictMessage } = require("../../relay/readiness");
    /** @type {typeof inspectRelay} */
    const inspect = options.inspectRelay || inspectRelay;
    const inspected = await inspect(modeInfo.config, { root: options.root || ROOT });
    if (inspected.state === "conflict") add("fail", "Local relay", conflictMessage(modeInfo.config, inspected));
    else if (inspected.state === "ready") {
      add("ok", "Local relay", "Device and viewer listeners verified for this installation");
      for (const finding of require("./storage-diagnostics.cjs").storageFindings(inspected)) {
        add(finding.status, "Relay storage", [finding.message, finding.action].filter(Boolean).join(" "));
      }
      if (inspected.webReady === false) add("fail", "Web app", "The viewer page or its entry script is unavailable. Run npm run personal to repair it.");
      if (modeInfo.config.personalAccess && modeInfo.config.personalAccess !== "local" && !inspected.lanReady) {
        add("warn", "LAN access", "Selected address is unavailable. Use npm run personal -- --status.");
      }
    } else if (modeInfo.local && state.running) {
      add("fail", "Local relay", "The window is open but the local relay is unavailable. Check --status after startup.");
    } else if (modeInfo.local) {
      const hint = require("./window-control.cjs").pauseHint(stateFile, config.deviceId);
      add("info", "Local relay", "Stopped. " + (hint || "The local relay starts with the next attach window."));
    } else add("info", "Local relay", "Not currently running.");

    const cfLib = loadCloudflaredLib();
    let cfDetail = "";
    if (cfLib) {
      try {
        const resolved = await (options.resolveCloudflared || ((o) => cfLib.resolveCloudflared(o)))({ allowDownload: false, env: options.env || process.env });
        cfDetail = `${resolved.bin} (${resolved.source === "path" ? "installed on system" : resolved.source === "cache" ? "cached download" : "explicit path"})`;
      } catch {}
    }
    if (cfDetail) add("ok", "cloudflared", cfDetail);
    else add("info", "cloudflared", "Not installed yet: downloaded automatically from the pinned GitHub Release with SHA256 check on first --tunnel / --share (~40 MB)");
    let keeperRec = null;
    try {
      keeperRec = JSON.parse(fs.readFileSync(keeperStatePath({ PI_REMOTE_ATTACH_FILE: stateFile }), "utf8"));
    } catch {}
    if (keeperRec && Array.isArray(keeperRec.tunnelArgs) && keeperRec.tunnelArgs.length) {
      const verdict = cfLib ? cfLib.verifyTunnelArgsSafe(keeperRec.tunnelArgs, { viewerPort: modeInfo.viewerPort, localPort: modeInfo.localPort }) : "cloudflared module missing; unable to verify";
      if (!verdict) add("ok", "Tunnel target check", `Recorded tunnel targets viewer port ${modeInfo.viewerPort} only; local channel ${modeInfo.localPort} is excluded${keeperRec.tunnelUrl ? "; current URL " + keeperRec.tunnelUrl : ""}`);
      else add("fail", "Tunnel target anomaly", verdict);
    }
  }

  const logFile = (options.env || process.env).PI_REMOTE_LOG || path.join(profileDir, "pi-remote-sync.log");
  try {
    // Never copy arbitrary legacy log lines to a terminal or read a
    // multi-megabyte file to display its last three lines.
    const log = fs.lstatSync(logFile);
    if (log.isFile() && log.nlink === 1) add("info", "Extension log", log.size + " bytes. Review locally in Settings → Device → Diagnostics.");
    else add("warn", "Extension log", "Not a regular private file. Check PI_REMOTE_LOG.");
  } catch {}

  const icon = { ok: "✓", warn: "!", fail: "✗", info: "·" };
  out(`pi-remote doctor · ${platformLabel(platform)}`);
  const sensitive = [config.token, config.deviceToken, modeInfo.config?.localToken, modeInfo.config?.viewerToken, modeInfo.config?.adminToken]
    .filter(value => typeof value === "string" && value.length >= 4).sort((a, b) => b.length - a.length);
  for (const row of rows) out(redactDiagnosticText(`${icon[row.level]} ${row.name}${row.detail ? ": " + row.detail : ""}`, "***", sensitive));
  out(fails ? `${fails} issue(s) need attention` : "All checks passed");
  return fails ? 1 : 0;
}

/**
 * Shared persistence for --pair / --link: writes pairing output to .env (without printing tokens) and enforces 0600.
 * When keyCtx is present, stores only the key file path (design §3.1).
 * In key mode (result.keyRegistered), clears any old device token (revoked by relay, design §3.4),
 * writes the relay-assigned deviceId into the key file, and self-mints an ACK if first key device.
 */
function persistPairResult(args, envPath, config, result, keyCtx = null) {
  const vars = { PI_REMOTE_ACCOUNT: result.accountId, PI_REMOTE_DEVICE_ID: result.deviceId, PI_REMOTE_DEVICE_TOKEN: result.deviceToken || "" };
  if (keyCtx) vars[DEVICE_KEY_PATH_VAR] = keyCtx.file;
  if (args.relay && args.relay !== config.relay) vars.PI_REMOTE_RELAY = args.relay;
  if (!config.deviceName || !fs.existsSync(envPath)) vars.PI_REMOTE_DEVICE_NAME = config.deviceName;
  writeEnvVars(envPath, vars);
  // Tighten permissions explicitly even if an older .env had broader mode.
  restrictEnvFileMode(envPath);
  if (keyCtx) {
    keyCtx.keys = syncDeviceKeyId(keyCtx.file, keyCtx.keys, result.deviceId);
    if (result.keyRegistered) finalizePairKeys(keyCtx, result);
  }
}

// A rejected pairing must leave the previous credential usable. Until
// the relay confirms this key, it has no device ID and cannot be selected
// for connection or mistaken for an already-completed token upgrade.
function preparePairKeys(envPath, env, deviceId) {
  const ctx = ensureDeviceKeys(envPath, { env });
  if (deviceId && ctx.keys.deviceId && ctx.keys.deviceId !== deviceId) {
    throw new Error("This key belongs to another device. Check the selected Pi profile.");
  }
  return ctx;
}

/** --pair: exchange a pairing code for credentials and save to .env (preserving existing device ID). */
async function pairMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const config = loadConfig(envPath, options.env || process.env, options.platform || HOST_PLATFORM);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("Relay URL is unknown: pass --relay ws://<server>:7001 or set PI_REMOTE_RELAY in .env");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }
  // Identity key (Phase 1): ensure a key exists before pairing; stop loudly if corrupt (never silently fall back to token).
  let keyCtx = null;
  try {
    keyCtx = preparePairKeys(envPath, options.env || process.env, config.deviceId);
    config.deviceId ||= keyCtx.keys.deviceId;
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  out(`Pairing with ${relay}...`);
  const result = await requestPairing({
    relay,
    code: args.pair,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    deviceToken: config.deviceToken,
    deviceKeys: keyCtx.keys,
    platform: options.platform || HOST_PLATFORM,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (!result.ok) {
    error(`Pairing failed (${result.code}): ${result.error}`);
    return 1;
  }
  persistPairResult(args, envPath, config, result, keyCtx);
  // The plain pair flow recognizes the token-to-key upgrade on its own
  // (Phase 4 design 3.3): this install presented an old device token and the
  // relay registered keys (revoking that token), so the token line comes out
  // of .env entirely instead of being left blanked.
  const pairWasUpgrade = !!(result.keyRegistered && config.deviceToken);
  if (pairWasUpgrade) removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
  if (result.keyRegistered) {
    out(`Paired: device ${result.deviceId}, identity key registered (fingerprint ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}); device tokens are no longer used`);
    if (pairWasUpgrade) out("This device previously used a token: upgraded to key mode and removed PI_REMOTE_DEVICE_TOKEN from .env (old token revoked on relay).");
    out(`Key file: ${keyCtx.file} (mode 0600, contains private key -- do not share); .env stores only its path`);
    if (accountAckOf(keyCtx.keys, result.accountId)) out("This device holds the account content key (ACK) (stored only in key file, never printed).");
    else if (result.hasKeyHolder === true) out("Another key-holding device already exists for this account; this device will request the ACK automatically when online. If that device is gone, manage it there or redistribute the key.");
    out("Next: restart any running pi instances (the extension loads the key file on startup), then run attach to open a connection window.");
  } else {
    out(`Paired: device ${result.deviceId}, token saved to ${envPath} (token not printed, mode 0600)`);
    out("Next: restart any running pi instances (the extension reads the token on startup), then run attach to open a connection window.");
  }
  return 0;
}

/* ---------- --upgrade-to-key: one-command token-to-key upgrade (Phase 4, K-2; design ch. 3.3) ----------
 * The mechanics shipped in Phase 1 (a pairing that presents keys + the old
 * token registers the keys and revokes the token row); this command is the
 * productized flow on top: preconditions, ensure keys, one pairing round,
 * token-line removal and a challenge-auth self-check. No
 * failure path ever deletes the key file — a retry reuses the same key, so
 * the roster never collects orphan fingerprints from aborted attempts. */

/**
 * --upgrade-to-key <code>: move this install from a device token to its
 * identity key. Returns 0 on success (and when already in key mode, with an
 * explanation); 1 when preconditions fail, the relay is too old, or the
 * post-upgrade self-check does not pass.
 */
async function upgradeMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("Relay URL is unknown: pass --relay ws://<server>:7001 or set PI_REMOTE_RELAY in .env");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }

  // Preconditions (design 3.3 step 1): the relay's anti-takeover check needs
  // the OLD device token presented alongside the new keys, so both a
  // deviceId and a token must be on disk; a usable key must NOT already be
  // bound to this device (that install is done), and a key file belonging to
  // a different device must never be presented for this one.
  const ks = deviceKeyState(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  if (ks.state === "corrupt") {
    error(ks.error && ks.error.message ? ks.error.message : String(ks.error));
    return 1;
  }
  if (ks.state === "mismatch") {
    error(`Key file belongs to another device (ID ${ks.keys.deviceId}) and cannot upgrade this host: ${ks.file}. Back up and move that key file, then re-run; no local files were changed.`);
    return 1;
  }
  if (ks.state === "ok") {
    out(`Already in key mode (fingerprint ${formatFingerprint(keyFingerprint(ks.keys.sign.pub))}); no upgrade needed.`);
    if (config.deviceToken) {
      // Key mode is in effect but a token line is still on disk: dead weight
      // (the relay refuses token auth for key-registered devices) — remove
      // the whole line, like a completed upgrade would have.
      removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
      out("Removed leftover PI_REMOTE_DEVICE_TOKEN line from .env (unused in key mode).");
    }
    return 0;
  }
  if (!config.deviceId) {
    error("No device ID configured yet: run " + initHint(platform) + " and pair once before upgrading.");
    return 1;
  }
  if (!config.deviceToken) {
    error("No device token found: upgrading requires the old token to prove ownership. Run " + pairHint(platform) + " directly to pair with a key.");
    return 1;
  }

  // Step 2: ensure this install has identity keys (generated 0600 on first
  // use). An "unregistered" own key is reused as-is; a failed run keeps the
  // file, so a retry presents the SAME key and the roster never collects
  // orphan fingerprints from aborted attempts (design 3.3 step 6).
  let keyCtx = null;
  try {
    keyCtx = preparePairKeys(envPath, options.env || process.env, config.deviceId);
    config.deviceId ||= keyCtx.keys.deviceId;
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  out(keyCtx.created ? `Generated device identity key (fingerprint ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}), key file: ${keyCtx.file} (mode 0600, contains private key -- do not share)` : `Using existing local identity key (fingerprint ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))})`);

  // Step 3: one pairing round presenting keys + the old token together.
  out(`Starting upgrade pairing with ${relay}...`);
  const result = await requestPairing({
    relay,
    code: args.upgradeToKey,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    deviceToken: config.deviceToken,
    deviceKeys: keyCtx.keys,
    platform,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (!result.ok) {
    error(`Upgrade pairing failed (${result.code}): ${result.error}. Key file was kept; retrying will reuse the same key.`);
    return 1;
  }
  // Step 5: keys are registered and the relay has revoked the token row.
  // Persist, then remove the token line outright (not blanked), then verify
  // live: a fresh challenge-response auth must come back classified "key".
  persistPairResult(args, envPath, config, result, keyCtx);
  removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
  const freshCfg = loadConfig(envPath, options.env || process.env, platform);
  const freshKeys = loadDeviceKeys(keyCtx.file) || keyCtx.keys;
  const probe = await (options.probeKeyAuth || probeKeyAuth)({
    relay,
    deviceId: result.deviceId,
    keys: freshKeys,
    platform,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (freshCfg.deviceToken) {
    error("Self-check failed: PI_REMOTE_DEVICE_TOKEN is still present in .env. Key registration succeeded on the relay; remove the PI_REMOTE_DEVICE_TOKEN line manually and re-check with " + doctorHint(platform) + ".");
    return 1;
  }
  if (!probe.ok || probe.auth !== "key") {
    error(`Self-check failed: key registered and token removed, but challenge-response auth did not return auth=key (${probe.code || "auth=" + String(probe.auth)}${probe.error ? ": " + probe.error : ""}). Run ${doctorHint(platform)} or retry.`);
    return 1;
  }
  out(`Upgrade complete: device ${result.deviceId} is now in key mode (fingerprint ${formatFingerprint(keyFingerprint(freshKeys.sign.pub))}).`);
  out("Old device token revoked on the relay and removed from .env; self-check passed (auth=key).");
  if (accountAckOf(freshKeys, result.accountId)) out("This device holds the account content key (ACK) (stored only in key file, never printed).");
  else if (result.hasKeyHolder === true) out("Another key-holding device exists for this account; this device will request the ACK automatically when online.");
  out("Next: restart any running pi instances (the extension loads the key file on startup), then run attach to open a connection window.");
  return 0;
}

/* ---------- --link: display QR / pairing code locally; persist after mobile approval ----------
 * Flow (findings/qr-pairing-design.md §2/§3/§6): connect to the relay local channel, send pair_request
 * (relay issues the code from the same one-time TTL table), show QR + code in terminal and local web page;
 * once approved in the viewer landing page, relay returns pair_result over this waiting socket and we
 * persist with persistPairResult. Disconnecting invalidates the code; manual --pair stays as fallback.
 */

let qrLibCache = null;
/** Vendored QR encoder (deploy/qrcode.js); returns null if missing so callers degrade to printing URL + code. */
function loadQrLib() {
  if (qrLibCache) return qrLibCache;
  try {
    qrLibCache = require("../qrcode.js");
  } catch {
    qrLibCache = null;
  }
  return qrLibCache;
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/** Terminal output: half-block QR code (4-module quiet zone) + full URL + formatted code + check digits + warning.
 *  Degrades to URL + code if version is too high or terminal is too narrow. */
function printLinkOffer(state, { out, terminalWidth }) {
  if (state.localOnly) {
    state.qrSvg = "";
    out("Open this link on the same computer to approve the device.");
    out("  " + state.url);
    out("Device pairing code: " + state.codeFormatted);
    if (state.checkDigits) out("Verification digits: " + state.checkDigits + " (compare before approving)");
    out(`The code is single-use and expires in about ${formatRemain(state.expiresAt - Date.now())}. Please do not share screenshots.`);
    out("To use a phone, enable private LAN access first.");
    return;
  }
  const qr = loadQrLib();
  let svg = "";
  let lines = null;
  if (qr) {
    try {
      const m = qr.createQrMatrix(state.url);
      svg = qr.matrixToSvg(m.modules);
      if (m.version <= 16) {
        const rendered = qr.matrixToTerminalLines(m.modules, { quiet: 4 });
        if (rendered.length && rendered[0].length <= terminalWidth) lines = rendered;
      }
    } catch {}
  }
  state.qrSvg = svg;
  out("");
  out("Scan the QR code below with your phone and confirm to link this device:");
  if (lines) {
    for (const line of lines) out(line);
  } else {
    out("(QR code omitted in terminal: window too narrow, URL too long, or encoder unavailable. Use the URL and code below, or open the local browser window.)");
  }
  out("");
  out("If you cannot scan the QR code, open this URL on your phone and enter the code:");
  out("  " + state.url);
  out("Device pairing code: " + state.codeFormatted);
  if (state.checkDigits) out("Verification digits: " + state.checkDigits + " (confirm they match on your phone before approving)");
  out(`This link code is single-use and expires in about ${formatRemain(state.expiresAt - Date.now())}; do not share screenshots with others.`);
}

/** `/state` polling payload for the link window: display fields only; tokens never enter this channel. */
function linkWindowStateJson(state) {
  const live = state.phase === "waiting" || state.phase === "processing";
  return {
    phase: state.phase,
    windowRequest: state.windowRequest,
    deviceName: state.deviceName,
    platformLabel: state.platformLabel,
    codeFormatted: live ? state.codeFormatted || "" : "",
    checkDigits: live ? state.checkDigits || "" : "",
    localOnly: !!state.localOnly,
    qrSvg: live && !state.localOnly ? state.qrSvg || "" : "",
    url: live ? state.url || "" : "",
    expiresAt: state.expiresAt || 0,
    ttlMs: state.ttlMs || 0,
    serverNow: Date.now(),
  };
}

/**
 * Link window page (qr-window-design, 4 states in one window).
 * Server embeds initial state JSON and the page polls /state every 900ms;
 * QR code is an inline SVG rendered by qrcode.js with a 4-module quiet zone.
 */
function renderLinkPage(state) {
  const initial = JSON.stringify(linkWindowStateJson(state)).replace(/</g, "\\u003c");
  const deviceName = escapeHtml(state.deviceName || "");
  const platform = escapeHtml(state.platformLabel || "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pi-Remote · Link This Device</title>
<style>
  :root{
    --page-bg:#0e0e10; --main-bg:rgba(20,20,23,.55);
    --t1:#ededf0; --t2:#c9c9cf; --t3:#a9a9b1; --t4:#7c7c84; --t5:#5f5f66;
    --ic:#8e8e96; --ink:#ececf1;
    --line:rgba(255,255,255,.08); --card-line:rgba(255,255,255,.07);
    --accent:#a78bfa; --wait:#e0a63f; --ok:#3fb96f;
    --hover:rgba(255,255,255,.045); --sel:rgba(255,255,255,.07);
    --font:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,"Roboto Mono",monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box;}
  body{ font-family:var(--font); color:var(--t1); background:var(--page-bg); -webkit-font-smoothing:antialiased; }
  .stage{
    min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:34px 20px 56px;
    background:
      radial-gradient(880px 520px at 10% -8%, rgba(106,74,224,.16), rgba(106,74,224,0) 60%),
      radial-gradient(760px 520px at 96% 108%, rgba(47,90,160,.12), rgba(47,90,160,0) 62%),
      linear-gradient(160deg,#17181b 0%,#0e0e10 58%,#101013 100%);
  }
  .win{
    width:400px; max-width:92vw; border-radius:16px; overflow:hidden; background:var(--main-bg);
    -webkit-backdrop-filter:blur(28px) saturate(1.2); backdrop-filter:blur(28px) saturate(1.2);
    border:1px solid var(--line); box-shadow:0 24px 64px rgba(0,0,0,.5), 0 4px 16px rgba(0,0,0,.35);
  }
  .whead{ display:flex; align-items:flex-start; padding:20px 22px 0; }
  .whead .tt{ flex:1; min-width:0; }
  .whead h1{ font-size:15px; font-weight:600; color:var(--t1); line-height:21px; }
  .whead .sub{ margin-top:3px; font-size:12.5px; line-height:17px; color:var(--t3); }
  .xbtn{
    width:26px; height:26px; flex:none; margin:-2px -4px 0 10px; border:0; border-radius:6px;
    background:transparent; color:var(--ic); cursor:pointer; display:flex; align-items:center; justify-content:center;
  }
  .xbtn:hover{ background:var(--hover); color:var(--t1); }
  .devrow{ margin:16px 22px 0; display:flex; align-items:center; gap:10px; background:rgba(255,255,255,.05); border-radius:10px; padding:9px 12px; }
  .devtile{ width:30px; height:30px; flex:none; border-radius:8px; background:rgba(255,255,255,.09); color:#dcdce0; display:flex; align-items:center; justify-content:center; }
  .devrow .dn{ flex:1; min-width:0; }
  .devrow .dn .n{ font-size:13.5px; font-weight:600; color:var(--t1); line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .devrow .dn .m{ font-size:11.5px; color:var(--t4); line-height:15px; margin-top:1px; }
  .ondot{ width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; }
  .devrow .st{ font-size:11.5px; color:var(--t3); flex:none; }
  .wbody{ padding:20px 22px 22px; }
  .qrcard{ position:relative; width:260px; margin:0 auto; border-radius:12px; background:#f4f4f5; padding:26px; box-shadow:0 2px 10px rgba(0,0,0,.35); }
  .qrbox{ width:208px; height:208px; }
  .qrbox svg{ display:block; width:208px; height:208px; }
  .qrcard .veil{
    position:absolute; inset:0; border-radius:12px; display:none;
    align-items:center; justify-content:center; flex-direction:column; gap:9px;
    background:rgba(16,16,18,.58); color:#f2f2f4; text-align:center; padding:0 18px;
  }
  .qrcard .veil.show{ display:flex; }
  .qrcard .veil .vt{ font-size:13.5px; font-weight:600; line-height:19px; }
  .qrcard .veil .vs{ font-size:11.5px; line-height:16px; color:rgba(242,242,244,.72); }
  .spin{ width:26px; height:26px; border-radius:50%; flex:none; border:3px solid rgba(255,255,255,.22); border-top-color:#fff; animation:sp 0.9s linear infinite; }
  @keyframes sp{ to{ transform:rotate(360deg);} }
  .qr-hint{ margin-top:14px; text-align:center; font-size:13px; line-height:18px; color:var(--t3); }
  .qr-hint b{ color:var(--t2); font-weight:600; }
  .is-expired .qrbox{ filter:grayscale(1); opacity:.28; }
  .is-processing .qrbox{ opacity:.35; }
  .divider{ height:1px; background:var(--card-line); margin:20px 0 16px; }
  .codelab{ display:flex; align-items:baseline; justify-content:space-between; }
  .codelab .lb{ font-size:11px; letter-spacing:.12em; color:var(--t4); text-transform:uppercase; }
  .codelab .alt{ font-size:11.5px; color:var(--t5); }
  .coderow{ margin-top:8px; display:flex; align-items:center; gap:8px; }
  .code{
    flex:1; text-align:center; font-family:var(--mono); font-size:27px; font-weight:600; letter-spacing:3px; color:var(--ink);
    line-height:36px; background:rgba(255,255,255,.04); border:1px solid var(--card-line); border-radius:10px; padding:7px 4px 8px;
  }
  .code .dash{ color:var(--t5); }
  .is-expired .code{ color:var(--t5); text-decoration:line-through; text-decoration-thickness:1px; }
  .copybtn{
    width:38px; height:38px; flex:none; border:1px solid var(--card-line); border-radius:10px;
    background:rgba(255,255,255,.04); color:var(--ic); cursor:pointer; display:flex; align-items:center; justify-content:center;
  }
  .copybtn:hover{ background:var(--hover); color:var(--t1); }
  .is-expired .copybtn, .is-processing .copybtn{ opacity:.35; pointer-events:none; }
  .cdrow{ margin-top:16px; display:flex; align-items:center; gap:10px; }
  .cdrow .ct{ font-size:12.5px; color:var(--t3); white-space:nowrap; }
  .cdrow .ct b{ font-family:var(--mono); font-weight:600; color:var(--t2); font-size:12.5px; }
  .cdrow .ct.warn b{ color:var(--wait); }
  .cdrow .ct .digits{ font-size:15px; color:var(--t1); }
  .track{ flex:1; height:3px; border-radius:99px; background:rgba(255,255,255,.09); overflow:hidden; }
  .track i{ display:block; height:100%; border-radius:99px; background:var(--accent); transition:width 1s linear; }
  .is-expired .track i{ background:var(--t5); }
  .foot{ margin-top:14px; font-size:11.5px; line-height:16px; color:var(--t5); }
  .actions{ margin-top:18px; display:flex; gap:8px; }
  .btn{
    flex:1; height:36px; border-radius:9px; border:0; cursor:pointer; font-family:var(--font); font-size:13.5px; font-weight:600;
    display:flex; align-items:center; justify-content:center; gap:7px;
  }
  .btn.pri{ background:#ececf1; color:#17181b; }
  .btn.pri:hover{ background:#ffffff; }
  .btn.ghost{ background:rgba(255,255,255,.06); color:var(--t2); flex:0 0 104px; }
  .btn.ghost:hover{ background:rgba(255,255,255,.09); color:var(--t1); }
  .okwrap{ padding:8px 0 2px; text-align:center; }
  .okring{
    width:64px; height:64px; margin:6px auto 0; border-radius:50%; border:2px solid var(--ok);
    display:flex; align-items:center; justify-content:center; color:var(--ok); box-shadow:0 0 0 8px rgba(63,185,111,.10);
  }
  .okwrap h2{ margin-top:16px; font-size:16px; font-weight:600; color:var(--t1); }
  .okwrap p{ margin-top:6px; font-size:13px; line-height:19px; color:var(--t3); }
  .okwrap .auto{ margin-top:12px; font-size:12px; color:var(--t5); }
  .okwrap .auto b{ font-family:var(--mono); color:var(--t3); font-weight:600; }
  .statepane{ display:none; }
  .statepane.on{ display:block; }
  [hidden]{display:none!important}
  .qr-hint a { display:block; padding:12px; border-radius:10px; background:#f4f4f5; color:#17181b; font-weight:600; text-decoration:none; }
  .digit-check { text-align:center; margin-top:18px; padding:14px; background:var(--hover); border-radius:12px; font-size:13px; line-height:1.5; color:var(--t2); }
  .digit-check .digits { display:block; color:var(--t1); font:600 34px/44px var(--mono); letter-spacing:.2em; padding-left:.2em; }
  #cancel { margin-top:16px; color:var(--t2); border:1px solid var(--line); background:transparent; cursor:pointer; width:100%; }
  #linkstatus { margin-top:12px; color:var(--t2); font-size:13px; line-height:1.5; }
  #linkstatus:empty { display:none; }
  @media(max-width:420px) {
    .stage { padding:12px 8px; }
    .win { width:100%; max-width:100%; }
    .wbody { padding:14px; }
    .qrcard { max-width:100%; }
    .coderow .code { font-size:20px; }
    .cdrow { flex-wrap:wrap; }
  }
</style>
</head>
<body>
<div class="stage">
  <section class="win" id="win" aria-label="Device link window">
    <div class="whead">
      <div class="tt">
        <h1>Link this device</h1>
        <div class="sub" id="linkintro">Approve this device in a signed-in browser.</div>
      </div>
      <button class="xbtn" id="closeLink" title="Close" aria-label="Close" onclick="doneClose()">
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="devrow">
      <div class="devtile">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 14h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      </div>
      <div class="dn">
        <div class="n">${deviceName}</div>
        <div class="m">${platform}</div>
      </div>
    </div>
    <div class="wbody">

      <div class="statepane on" data-pane="1">
        <div class="qrcard">
          <div class="qrbox"></div>
          <div class="veil" id="veilConn">
            <div class="spin"></div>
            <div class="vt">Requesting link code from relay...</div>
            <div class="vs">Just a moment</div>
          </div>
        </div>
        <div class="qr-hint" id="scanhint"><b>Scan</b> the QR code above with your phone camera or browser</div>
        <div class="qr-hint" id="localhint" hidden><a id="localapprove" target="_blank" rel="noopener noreferrer">Open on this computer to approve</a></div>
        <div class="divider"></div>
        <div class="codelab"><span class="lb">Device code</span><span class="alt">Enter in a signed-in browser</span></div>
        <div class="coderow">
          <div class="code paircode">····<span class="dash">-</span>····</div>
          <button class="copybtn" title="Copy pairing code" aria-label="Copy pairing code" onclick="copyCode()">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M11 5V3.6A1.6 1.6 0 0 0 9.4 2H3.6A1.6 1.6 0 0 0 2 3.6v5.8A1.6 1.6 0 0 0 3.6 11H5" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>
        <div class="digit-check" id="digitsrow" hidden>
          Verification digits <b class="digits"></b>Compare these digits before confirming.
        </div>
        <div class="cdrow">
          <span class="ct cdtext">Expires in <b>--:--</b></span>
          <div class="track"><i class="cdbar"></i></div>
          <span class="ct" style="color:var(--t5)">Auto-expires</span>
        </div>
        <div class="foot">Keep this single-use code private. Do not share screenshots.</div>
      </div>

      <div class="statepane is-processing" data-pane="2">
        <div class="qr-hint" role="status"><b>Waiting for approval</b></div>
        <div class="digit-check">
          Verification digits <b class="digits"></b>
          Confirm only if these digits match the ones on the approval page.
        </div>
        <div class="qr-hint" id="reopen" hidden><a id="reopenapprove" target="_blank" rel="noopener noreferrer">Reopen approval on this computer</a></div>
        <div class="cdrow">
          <span class="ct cdtext">Expires in <b>--:--</b></span>
          <div class="track"><i class="cdbar"></i></div>
        </div>
        <div class="foot">If you did not open this link, cancel the request here or press Ctrl-C in the terminal.</div>
      </div>

      <div class="statepane" data-pane="3">
        <div class="okwrap">
          <div class="okring">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M4.5 12.5l5 5L19.5 7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </div>
          <h2>Device linked</h2>
          <p>Your device is registered. Restart Pi to load its new credentials.</p>
          <div class="auto">This window will close in <b id="autoclose">5</b>s</div>
        </div>
        <div class="actions">
          <button class="btn ghost" onclick="regen()">Link another</button>
          <button class="btn pri" onclick="doneClose()">Done</button>
        </div>
        <div class="foot" style="text-align:center">This link code has been used and invalidated. Screenshots cannot be reused.</div>
      </div>

      <div class="statepane is-expired" data-pane="4">
        <div class="qrcard">
          <div class="qrbox"></div>
          <div class="veil show">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/><path d="M12 7v5.2l3.4 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
            <div class="vt">This link code has expired</div>
            <div class="vs">Codes expire automatically for security</div>
          </div>
        </div>
        <div class="qr-hint">QR code expired; scanning it will have no effect</div>
        <div class="divider"></div>
        <div class="codelab"><span class="lb">Device code</span><span class="alt">Expired</span></div>
        <div class="coderow">
          <div class="code paircode">····<span class="dash">-</span>····</div>
          <button class="copybtn" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M11 5V3.6A1.6 1.6 0 0 0 9.4 2H3.6A1.6 1.6 0 0 0 2 3.6v5.8A1.6 1.6 0 0 0 3.6 11H5" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>
        <div class="actions">
          <button class="btn pri" onclick="regen()">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89M13.5 1.8v2.6h-2.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            Generate new link code
          </button>
        </div>
        <div class="foot">Generating a new code invalidates the old one. If the button does not respond, attach has exited -- re-run it from your terminal.</div>
      </div>

      <button class="btn" id="cancel" hidden onclick="cancelLink()">Cancel request</button>
      <div role="status" id="linkstatus"></div>
    </div>
  </section>
</div>
<script>
  var S = ${initial};
  var phase = "";
  var closeTimer = null;
  var closeLeft = 0;
  function el(id){ return document.getElementById(id); }
  function all(sel){ return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function setPane(n){
    all('.statepane').forEach(function(p){ p.classList.toggle('on', +p.getAttribute('data-pane') === n); });
  }
  function fmtRemain(ms){
    if (ms < 0) ms = 0;
    var s = Math.ceil(ms / 1000);
    var mm = String(Math.floor(s / 60)); var ss = String(s % 60);
    if (mm.length < 2) mm = '0' + mm;
    if (ss.length < 2) ss = '0' + ss;
    return mm + ':' + ss;
  }
  function tickCountdown(){
    if (!S.expiresAt) return;
    var remain = S.expiresAt - Date.now();
    var total = S.ttlMs > 0 ? S.ttlMs : 600000;
    all('.cdtext').forEach(function(t){
      t.innerHTML = 'Expires in <b>' + fmtRemain(remain) + '</b>';
      t.classList.toggle('warn', remain <= 60000);
    });
    all('.cdbar').forEach(function(b){ b.style.width = Math.max(0, Math.min(100, remain / total * 100)) + '%'; });
    if (remain <= 0 && (phase === 'waiting' || phase === 'processing')) setPane(4);
  }
  function startCloseCountdown(){
    stopCloseCountdown();
    closeLeft = 5;
    var e = el('autoclose');
    if (e) e.textContent = closeLeft;
    closeTimer = setInterval(function(){
      closeLeft--;
      if (closeLeft <= 0){ stopCloseCountdown(); doneClose(); return; }
      if (e) e.textContent = closeLeft;
    }, 1000);
  }
  function stopCloseCountdown(){ if (closeTimer){ clearInterval(closeTimer); closeTimer = null; } }
  function applyState(s){
    S = s;
    var local = !!s.localOnly;
    el('scanhint').style.display = local ? 'none' : '';
    el('localhint').hidden = !local;
    el('localhint').style.display = local ? '' : 'none';
    el('linkintro').textContent = local ? 'Only this computer can open this link.' : 'Approve this device in a signed-in browser.';
    var live = s.phase === 'waiting' || s.phase === 'processing';
    el('cancel').hidden = !live;
    el('closeLink').hidden = live;
    el('reopen').hidden = !local;
    ['localapprove', 'reopenapprove'].forEach(function(id){
      el(id).removeAttribute('href');
      if (local && live && s.url) {
        try {
          var target = new URL(s.url);
          if ((target.protocol === 'http:' || target.protocol === 'https:') && !target.username && !target.password)
            el(id).href = target.href;
        } catch {}
      }
    });
    all('.qrcard').forEach(function(c){ c.style.display = local && s.phase === 'waiting' ? 'none' : ''; });
    all('.qrbox').forEach(function(b){
      if (!s.qrSvg) { b.textContent = ''; b.removeAttribute('data-svg'); return; }
      if (b.getAttribute('data-svg') !== s.qrSvg){ b.innerHTML = s.qrSvg; b.setAttribute('data-svg', s.qrSvg); }
    });
    if (s.codeFormatted){
      var html = s.codeFormatted.replace('-', '<span class="dash">-</span>');
      all('.paircode').forEach(function(c){ c.innerHTML = html; });
    }
    else all('.paircode').forEach(function(c){ c.textContent = '—'; });
    el('digitsrow').hidden = !s.checkDigits;
    all('.digits').forEach(function(d){ d.textContent = s.checkDigits || ''; });
    el('veilConn').style.display = s.phase === 'connecting' ? 'flex' : 'none';
    if (s.phase !== phase){
      phase = s.phase;
      stopCloseCountdown();
      if (phase === 'done'){ setPane(3); startCloseCountdown(); }
      else if (phase === 'expired') setPane(4);
      else if (phase === 'processing') setPane(2);
      else setPane(1);
    }
    tickCountdown();
  }
  var stopped = false;
  var posting = false;
  var reading = false;
  function stopUpdates(message){
    stopped = true;
    clearInterval(clockTimer);
    clearInterval(readTimer);
    stopCloseCountdown();
    setPane(0);
    el('cancel').hidden = true;
    el('closeLink').hidden = false;
    el('linkstatus').textContent = message;
    el('linkintro').textContent = 'Check the terminal for the current status.';
    all('.paircode,.digits,.qrbox').forEach(function(c){ c.textContent = ''; c.removeAttribute('data-svg'); });
    all('a').forEach(function(a){ a.removeAttribute('href'); });
    S = {};
  }
  async function updateLink(action){
    if (stopped || posting || !S.windowRequest) return;
    posting = true;
    try {
      var result = await fetch('/' + action, {method:'POST', headers:{'X-Pi-Link':S.windowRequest}});
      if (!result.ok) throw new Error();
      if (action === 'cancel') stopUpdates('Request canceled. Check your device list if approval was already sent.');
      else {
        stopCloseCountdown();
        el('linkstatus').textContent = '';
        phase = '';
      }
    } catch {
      el('linkstatus').textContent = 'Could not confirm the change. Check the terminal before trying again.';
    } finally {
      posting = false;
    }
  }
  function regen(){ updateLink('regen'); }
  function cancelLink(){ updateLink('cancel'); }
  function doneClose(){
    try { window.close(); } catch {}
    if (phase === 'done') stopUpdates('Device linked. You can close this tab.');
  }
  function copyCode(){
    var t = (S.codeFormatted || '').replace(/-/g, '');
    if (t && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).catch(function(){});
  }
  var failedReads = 0;
  var clockTimer = setInterval(tickCountdown, 500);
  var readTimer = setInterval(async function(){
    if (stopped || reading || posting) return;
    reading = true;
    try {
      var r = await fetch('/state');
      if (!r.ok) throw new Error();
      var next = await r.json();
      failedReads = 0;
      if (!posting && !stopped) applyState(next);
    } catch {
      if (!stopped && !posting && phase !== 'done' && ++failedReads >= 2)
        stopUpdates('The link window disconnected. Check the terminal before starting a new request.');
    } finally {
      reading = false;
    }
  }, 900);
  applyState(S);
</script>
</body>
</html>`;
}

/** Bind the window to loopback. A stale tab cannot act on a new request. */
function startLinkWindowServer(state, options = {}) {
  const onRegen = typeof options.onRegen === "function" ? options.onRegen : () => {};
  const server = http.createServer((request, response) => {
    try {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader("Content-Security-Policy", "default-src 'none'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
      const host = "127.0.0.1:" + request.socket.localPort;
      const origin = "http://" + host;
      const u = new URL(String(request.url || "/"), origin);
      if (request.headers.host !== host || u.origin !== origin ||
          (request.headers.origin && request.headers.origin !== origin)) {
        response.writeHead(403);
        response.end();
        return;
      }
      if (request.method === "GET" && u.pathname === "/state") {
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        response.end(JSON.stringify(linkWindowStateJson(state)));
        return;
      }
      if (request.method === "POST" && (u.pathname === "/regen" || u.pathname === "/cancel")) {
        const cancel = u.pathname === "/cancel";
        if (!state.windowRequest || request.headers["x-pi-link"] !== state.windowRequest) {
          response.writeHead(403);
        } else if (cancel ? !["waiting", "processing"].includes(state.phase) : !["done", "expired"].includes(state.phase)) {
          response.writeHead(409);
        } else {
          response.writeHead(204);
          if (cancel) options.onCancel?.();
          else onRegen();
        }
        response.end();
        return;
      }
      if (request.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end(renderLinkPage(state));
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("not found");
    } catch {
      try {
        response.writeHead(500);
        response.end();
      } catch {}
    }
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => {
          try {
            server.close();
          } catch {}
        },
      });
    });
  });
}

/**
 * One --link attempt: connect to local channel, send pair_request, await pair_request_result (onCode),
 * then await pair_result (same shape as requestPairing). Expiration arrives via pair_expired frame,
 * pair_result/error code, or local timer; all normalize to { ok:false, code:"pair_expired", expired:true }.
 * Old relays returning unknown_type normalize to code:"unsupported".
 */
function requestLinkAttempt({ relay, deviceId, deviceName, deviceToken, deviceKeys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS, onCode, onClaimed, registerAbort }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, code: "internal", error: "Unable to load ws: " + (e && e.message ? e.message : e) });
        return;
      }
    }
    const expiredResult = () => ({
      ok: false,
      code: "pair_expired",
      expired: true,
      error: (PROTOCOL.errors.pair_expired && PROTOCOL.errors.pair_expired.message) || "Pairing code expired. Please generate a new one",
    });
    let done = false;
    let ws;
    let expiryTimer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const hardTimer = setTimeout(() => finish({ ok: false, code: "timeout", error: "Relay did not respond to link request" }), timeoutMs);
    if (typeof registerAbort === "function") registerAbort(() => finish({ ok: false, code: "aborted", error: "Canceled" }));
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, code: "offline", error: "Cannot connect to relay: " + (e && e.message ? e.message : e) });
      return;
    }
    const device = { name: deviceName || defaultDeviceName(platform), platform: platformId(platform) };
    if (deviceId) device.id = deviceId;
    // Key-bearing request (Phase 1): pop must bind a concrete code, so the client supplies frame.code
    // and signs it; relay adopts the code and upgrades check digits to SAS v2.
    const selfCode = deviceKeys ? newDevicePairCode() : "";
    let sentAt;
    const onOpen = () => {
      if (done) return;
      try {
        sentAt = Date.now();
        const frame = { type: "pair_request", proto: PROTOCOL.proto, device };
        if (deviceToken) frame.deviceToken = String(deviceToken);
        if (deviceKeys) {
          frame.code = selfCode;
          frame.keys = { signPub: deviceKeys.sign.pub, boxPub: deviceKeys.box.pub, pop: signPairPop(deviceKeys, selfCode) };
        }
        ws.send(JSON.stringify(frame));
      } catch (e) {
        finish({ ok: false, code: "offline", error: "Failed to send link request: " + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (done || !frame || typeof frame.type !== "string") return;
      if (frame.type === "pair_request_result") {
        if (expiryTimer) return;
        // Error shape: {ok:false, code:<errorCode>, error} -- do not parse error code as a pairing code.
        if (frame.ok === false) {
          finish({ ok: false, code: typeof frame.code === "string" && frame.code ? frame.code : "pair_invalid", error: frame.error || "Relay rejected the link request" });
          return;
        }
        if (frame.proto !== PROTOCOL.proto || frame.ok !== true) {
          finish({ ok: false, code: "unsupported", error: "A protocol v5 relay is required for device linking." });
          return;
        }
        clearTimeout(hardTimer);
        const code = typeof frame.code === "string" ? frame.code.toUpperCase().replace(/[\s-]+/g, "") : "";
        const ttl = frame.expiresAt - frame.serverTime;
        if (!sentAt || !/^[2-9A-HJ-NP-Z]{8}$/.test(code) || (selfCode && selfCode !== code) ||
            !Number.isSafeInteger(frame.serverTime) || frame.serverTime <= 0 ||
            !Number.isSafeInteger(frame.expiresAt) || ttl <= 0 || ttl > 0x7fffffff ||
            typeof frame.checkDigits !== "string" || !/^[0-9]{2}$/.test(frame.checkDigits)) {
          finish({ ok: false, code: "pair_invalid", error: "Relay returned incomplete link details" });
          return;
        }
        // Treat the duration, not the remote timestamp, as the deadline.
        // Count the round trip against it so network delay cannot extend it.
        const expiresAt = sentAt + ttl;
        if (expiresAt <= Date.now()) return finish(expiredResult());
        const info = { code, expiresAt, checkDigits: frame.checkDigits };
        try {
          if (onCode) onCode(info);
        } catch {}
        expiryTimer = setTimeout(() => finish(expiredResult()), Math.max(0, expiresAt - Date.now()));
        return;
      }
      if (frame.type === "pair_claimed") {
        if (!expiryTimer) return;
        try {
          if (onClaimed) onClaimed();
        } catch {}
        return;
      }
      if (frame.type === "pair_expired") {
        finish(expiredResult());
        return;
      }
      if (frame.type === "pair_result") {
        if (!expiryTimer && frame.ok) return finish({ ok: false, code: "pair_invalid", error: "Missing link review" });
        const r = pairResultFromMsg(frame, !!deviceKeys, deviceId);
        if (r && r.ok) finish(r);
        else if ((frame.code || "") === "pair_expired") finish(expiredResult());
        else finish(r);
        return;
      }
      if (frame.type === "error" && typeof frame.code === "string") {
        if (frame.code === "unknown_type") {
          finish({ ok: false, code: "unsupported", error: "A protocol v5 relay is required for device linking." });
        } else if (frame.code === "pair_expired") {
          finish(expiredResult());
        } else {
          finish({ ok: false, code: frame.code, error: frame.error || "Relay rejected the link request" });
        }
      }
    };
    const onClose = () => finish({ ok: false, code: "offline", error: "Relay disconnected while waiting for linking" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/** --link: request a link code -> display in terminal + local window -> await approval -> persistPairResult. */
async function linkMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("Relay URL is unknown: pass --relay ws://<server>:7001 or set PI_REMOTE_RELAY in .env");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }
  // Identity key (Phase 1): ensure key exists before displaying QR; fail loudly if corrupt.
  let keyCtx = null;
  try {
    keyCtx = preparePairKeys(envPath, options.env || process.env, config.deviceId);
    config.deviceId ||= keyCtx.keys.deviceId;
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  const deviceName = config.deviceName || defaultDeviceName(platform);
  const viewerPort = args.viewerPort || Number((options.env || process.env).PI_REMOTE_VIEWER_PORT) || 7002;
  // Overridden by the keeper's active origin in local mode below.
  let viewer = viewerUrlFromRelay(relay, viewerPort);
  const state = {
    phase: "connecting",
    deviceName,
    platformLabel: platformLabel(platform),
    code: "",
    codeFormatted: "",
    checkDigits: "",
    url: "",
    qrSvg: "",
    expiresAt: 0,
    ttlMs: 0,
    issuedAt: 0,
  };
  // Local-mode keeper (remains null in remote/server mode).
  let keeper = null;

  // Waiter for "Generate new link code" / "Link another" buttons in the window page.
  let regenResolve = null;
  const pokeRegen = (why) => {
    if (regenResolve) regenResolve(why || "regen");
  };
  const waitRegen = (ms) =>
    new Promise((resolve) => {
      if (!(ms > 0)) {
        resolve("timeout");
        return;
      }
      const timer = setTimeout(() => {
        regenResolve = null;
        resolve("timeout");
      }, ms);
      regenResolve = (why) => {
        clearTimeout(timer);
        regenResolve = null;
        resolve(why || "regen");
      };
    });

  let aborted = false;
  let abortAttempt = null;
  const signalSource = options.signalSource || process;
  const onSignal = () => {
    aborted = true;
    if (abortAttempt) abortAttempt();
    pokeRegen("abort");
  };
  let win = null;
  if (options.linkWindow !== false) {
    win = await startLinkWindowServer(state, { onRegen: () => pokeRegen("regen"), onCancel: onSignal });
    if (win && options.openBrowser !== false) openBrowserDefault(win.url, platform, options.spawnImpl || spawn);
  }

  const bindSignals = options.bindSignals !== false;
  if (bindSignals) {
    signalSource.on("SIGINT", onSignal);
    signalSource.on("SIGTERM", onSignal);
  }

  const terminalWidth = Number(options.terminalWidth) || (process.stdout && process.stdout.columns) || 80;

  // Serverless mode: start local relay first before sending pair_request; with --tunnel, re-display the
  // same link code with the new tunnel origin once ready. Tests can pass options.keeperFactory === null to disable.
  if (options.keeperFactory !== null) {
    const info = localModeInfo(relay, options.root || ROOT);
    if (info.local || options.keeperFactory) {
      const factory = options.keeperFactory || ((keeperOptions) => createLocalKeeper(keeperOptions));
      keeper = factory({
        config: info.config || {},
        relay,
        root: options.root || ROOT,
        platform,
        out,
        env: options.env || process.env,
        stateFile: options.stateFile,
        healthz: options.healthz,
        spawnImpl: options.keeperSpawnImpl,
        spawnSyncImpl: options.spawnSyncImpl,
        readyTimeoutMs: options.readyTimeoutMs,
        lanDeps: options.lanDeps,
        resolveCloudflared: options.resolveCloudflared,
        tunnelSpawnImpl: options.tunnelSpawnImpl,
        tunnelHome: options.tunnelHome,
        onTunnel: (t) => {
          if (t.status === "failed") error(tunnelStatusLine(t));
        },
      });
    }
    if (keeper) {
      try {
        await keeper.ensureRelay();
      } catch (e) {
        error("Failed to start local relay: " + (e && e.message ? e.message : e));
        if (bindSignals) {
          signalSource.removeListener("SIGINT", onSignal);
          signalSource.removeListener("SIGTERM", onSignal);
        }
        if (win) win.close();
        await keeper.stop();
        return 1;
      }
      viewer = keeper.origin();
      keeper.setOnOriginChange(() => {
        if (!state.code || (state.phase !== "waiting" && state.phase !== "processing")) return;
        const next = keeper.origin() + "#pair=" + state.code;
        if (next === state.url) return;
        state.url = next;
        state.localOnly = isLocalRelayHost(relayHostOf(next));
        out("The access address changed. Use the updated link for the same device code.");
        printLinkOffer(state, { out, terminalWidth });
      });
      if (args.tunnel) Promise.resolve(keeper.startTunnel()).catch(() => {});
    }
  }

  out(`Requesting link code from ${relay}...`);
  if (win) out(`Link window: ${win.url} (127.0.0.1 only; open in your browser if it did not launch automatically, or use the terminal output)`);

  let exitCode = 1;
  try {
    for (;;) {
      state.windowRequest = randomUUID();
      state.phase = "connecting";
      state.code = "";
      state.codeFormatted = "";
      state.checkDigits = "";
      state.url = "";
      state.qrSvg = "";
      state.expiresAt = 0;
      state.ttlMs = 0;
      const result = await requestLinkAttempt({
        relay,
        deviceId: config.deviceId,
        deviceName,
        deviceToken: config.deviceToken,
        deviceKeys: keyCtx.keys,
        platform,
        WebSocketImpl: options.WebSocketImpl,
        timeoutMs: options.timeoutMs,
        registerAbort: (callback) => {
          abortAttempt = callback;
        },
        onClaimed: () => {
          state.phase = "processing";
        },
        onCode: (info) => {
          state.phase = "waiting";
          state.code = info.code;
          state.codeFormatted = formatPairCode(info.code);
          state.checkDigits = info.checkDigits;
          state.expiresAt = info.expiresAt;
          state.issuedAt = Date.now();
          state.ttlMs = Math.max(0, info.expiresAt - state.issuedAt);
          state.url = (keeper ? keeper.origin() : viewer) + "#pair=" + info.code;
          state.localOnly = isLocalRelayHost(relayHostOf(state.url));
          printLinkOffer(state, { out, terminalWidth });
        },
      });
      abortAttempt = null;
      if (aborted || result.code === "aborted") {
        out("Linking canceled.");
        exitCode = 130;
        break;
      }
      if (result.ok) {
        persistPairResult(args, envPath, config, result, keyCtx);
        state.phase = "done";
        // Same auto-recognition as --pair (design 3.3): an old device token
        // was presented and keys got registered, so this link was also the
        // token-to-key upgrade — drop the token line instead of blanking it.
        const linkWasUpgrade = !!(result.keyRegistered && config.deviceToken);
        if (linkWasUpgrade) removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
        if (result.keyRegistered) {
          out(`Linked: device ${result.deviceId}, identity key registered (fingerprint ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}); device tokens are no longer used`);
          if (linkWasUpgrade) out("This device previously used a token: upgraded to key mode and removed PI_REMOTE_DEVICE_TOKEN from .env (old token revoked on relay).");
          out(`Key file: ${keyCtx.file} (mode 0600, contains private key -- do not share); .env stores only its path`);
          if (accountAckOf(keyCtx.keys, result.accountId)) out("This device holds the account content key (ACK) (stored only in key file, never printed).");
          else if (result.hasKeyHolder === true) out("Another key-holding device already exists for this account; this device will request the ACK automatically when online. If that device is gone, manage it there or redistribute the key.");
          out("Next: restart any running pi instances (the extension loads the key file on startup), then run attach to open a connection window.");
        } else {
          out(`Linked: device ${result.deviceId}, token saved to ${envPath} (token not printed, mode 0600)`);
          out("Next: restart any running pi instances (the extension reads the token on startup), then run attach to open a connection window.");
        }
        const linger = options.doneLingerMs == null ? 6000 : Number(options.doneLingerMs);
        const why = await waitRegen(linger);
        if (why === "regen" && !aborted) continue;
        exitCode = aborted ? 130 : 0;
        break;
      }
      if (result.expired || result.code === "pair_expired") {
        state.phase = "expired";
        error("This link code expired before linking completed.");
        out("Re-run " + linkHint(platform) + " to generate a new code, or pair manually with " + pairHint(platform));
        const grace = options.regenGraceMs == null ? (win ? 30000 : 0) : Number(options.regenGraceMs);
        const why = grace > 0 ? await waitRegen(grace) : "timeout";
        if (why === "regen" && !aborted) {
          out("Generating a new link code...");
          continue;
        }
        exitCode = aborted ? 130 : 1;
        break;
      }
      error(`Linking failed (${result.code}): ${result.error}`);
      if (result.code === "unsupported") error("Update the relay and the computer before pairing again.");
      exitCode = 1;
      break;
    }
  } finally {
    if (bindSignals) {
      signalSource.removeListener("SIGINT", onSignal);
      signalSource.removeListener("SIGTERM", onSignal);
    }
    if (win) win.close();
    if (keeper) {
      try {
        await keeper.stop();
      } catch {}
    }
  }
  return exitCode;
}

/* ---------- Serverless (local) mode: attach acts as local keeper ----------
 * Design: findings/local-tunnel-design.md §2/§3/§4/§5. Enabled when .env relay points to loopback
 * and relay/config.json exists (from setup.cjs --local). Responsibilities: start and supervise the
 * local relay before allowing the extension to connect, compute LAN origin, and optionally open a
 * Cloudflare quick tunnel (--tunnel / --share). The local channel port is never tunneled.
 */

let cloudflaredLibCache;
function loadCloudflaredLib() {
  if (cloudflaredLibCache !== undefined) return cloudflaredLibCache;
  try {
    cloudflaredLibCache = require("../cloudflared.cjs");
  } catch {
    cloudflaredLibCache = null;
  }
  return cloudflaredLibCache;
}

const LOCAL_RELAY_READY_TIMEOUT_MS = 15000;
const RELAY_RESTART_MIN_MS = 2000;
const RELAY_RESTART_MAX_MS = 30000;
const KEEPER_STATE_NAME = "pi-remote-local.json";

/** Keeper state file lives beside the attach window state file (~/.pi/agent/): tracks owned relay/tunnel PIDs. */
function keeperStatePath(environ = process.env) {
  return path.join(path.dirname(defaultAttachFile(environ)), KEEPER_STATE_NAME);
}

/** Read relay/config.json (produced by setup --local); returns null if missing or invalid. */
function readLocalRelayConfig(root = ROOT) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, "relay", "config.json"), "utf8").replace(/^\uFEFF/, ""));
    return config && typeof config === "object" && !Array.isArray(config) ? config : null;
  } catch {
    return null;
  }
}

/**
 * Local mode check: config exists + relay URL is loopback + port matches config.localPort.
 * A port mismatch means .env points at another local relay; attach will not manage or stop it.
 */
function localModeInfo(relayUrl, root = ROOT) {
  const configPath = path.join(root, "relay", "config.json");
  const config = readLocalRelayConfig(root);
  const info = {
    invalid: !config && fs.existsSync(configPath),
    local: false,
    configExists: !!config,
    configPath,
    config,
    localPort: config?.localPort === undefined ? 7001 : config.localPort,
    viewerPort: config?.viewerPort === undefined ? 7002 : config.viewerPort,
  };
  if (!config || !relayUrl) return info;
  const host = relayHostOf(relayUrl);
  if (!host || !isLocalRelayHost(host)) return info;
  let port = 7001;
  try {
    const url = new URL(relayUrl);
    if (url.protocol !== "ws:" || url.username || url.password || relayUrl.includes("#")) return info;
    port = Number(url.port) || 80;
  } catch {
    return info;
  }
  info.local = port === info.localPort;
  return info;
}

const VIRTUAL_IFACE_TOKENS = ["utun", "tun", "tap", "vmnet", "vbox", "wsl", "docker", "loopback", "vethernet", "hyper-v", "virtual"];

/** Score network interfaces (pure): drop internal/non-IPv4/link-local; boost default route; penalize virtual NICs. */
function rankLanCandidates(interfaces, routeAddress = "") {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || item.internal) continue;
      if (item.family !== "IPv4" && item.family !== 4) continue;
      const address = String(item.address || "");
      const m = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (!m || m.slice(1).some((n) => Number(n) > 255)) continue;
      if (address.startsWith("169.254.")) continue;
      // 198.18.0.0/15 (RFC 2544) is commonly used by proxy TUN modes as fake IPs unreachable on LAN.
      if (address.startsWith("198.18.") || address.startsWith("198.19.")) continue;
      let score = 100;
      const lower = String(name).toLowerCase();
      const isVirtual = VIRTUAL_IFACE_TOKENS.some((t) => lower.includes(t));
      if (isVirtual) score -= 500;
      if (routeAddress && address === routeAddress) score += isVirtual ? 50 : 1000;
      out.push({ name, address, score });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** Default-route source address: UDP connect without sending packets to query the OS egress interface. */
function defaultRouteAddress(deps = {}) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = deps.createSocket ? deps.createSocket("udp4") : dgram.createSocket("udp4");
    } catch {
      resolve("");
      return;
    }
    let done = false;
    const finish = (addr) => {
      if (done) return;
      done = true;
      try {
        socket.close();
      } catch {}
      resolve(addr || "");
    };
    const timer = setTimeout(() => finish(""), deps.timeoutMs || 1000);
    try {
      socket.on("error", () => {
        clearTimeout(timer);
        finish("");
      });
      socket.connect(80, deps.target || "223.5.5.5", () => {
        clearTimeout(timer);
        let addr = "";
        try {
          addr = String(socket.address().address || "");
        } catch {}
        finish(addr);
      });
    } catch {
      clearTimeout(timer);
      finish("");
    }
  });
}

/** LAN display origin (does not affect listening): primary origin + candidates + alternatives. */
async function lanOrigin(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  const routeAddress = deps.defaultRouteAddress !== undefined ? deps.defaultRouteAddress : await defaultRouteAddress(deps);
  const interfaces = deps.networkInterfaces ? deps.networkInterfaces() : os.networkInterfaces();
  const ranked = rankLanCandidates(interfaces, routeAddress || "");
  const chosen = ranked[0] || null;
  const toOrigin = (address) => `http://${address}:${port}/`;
  return {
    address: chosen ? chosen.address : "",
    origin: chosen ? toOrigin(chosen.address) : "",
    candidates: ranked.map((c) => ({ name: c.name, address: c.address, origin: toOrigin(c.address) })),
    alternatives: ranked.filter((c) => !chosen || c.address !== chosen.address).map((c) => toOrigin(c.address)),
  };
}

/**
 * Active viewer origin (pure, 3-level priority): tunnel URL > LAN origin (for loopback relay) > viewerUrlFromRelay.
 * Accepts a precomputed `lan` string so status lines can call this synchronously.
 */
function currentViewerOrigin({ relay, viewerPort, tunnelUrl = "", lan = "" } = {}) {
  if (tunnelUrl) return String(tunnelUrl).replace(/\/?$/, "/");
  const derived = viewerUrlFromRelay(relay, viewerPort);
  if (lan && isLocalRelayHost(relayHostOf(relay) || "")) return lan;
  return derived;
}

/** GET http://127.0.0.1:<port>/healthz === 200 (relay liveness probe without tokens). */
function httpHealthz(port, timeoutMs = 1500, httpImpl = http) {
  return new Promise((resolve) => {
    let request;
    try {
      request = httpImpl.get({ host: "127.0.0.1", port: Number(port), path: "/healthz", timeout: timeoutMs }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      });
    } catch {
      resolve(false);
      return;
    }
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
  });
}

function pidAlive(pid, birth) {
  return require("../../relay/dirLock").processActive(Number(pid), birth);
}

/** Read process command line to verify stale PIDs before killing: /proc on Linux, ps on macOS, "" elsewhere. */
function processCmdline(pid, platform = HOST_PLATFORM, spawnSyncImpl = spawnSync) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return "";
  try {
    if (platform === "linux") return fs.readFileSync(`/proc/${n}/cmdline`, "utf8").replace(/\0/g, " ");
    if (platform === "darwin") {
      const r = spawnSyncImpl("ps", ["-p", String(n), "-o", "command="], { encoding: "utf8", timeout: 3000 });
      return r && !r.error && r.status === 0 ? String(r.stdout || "") : "";
    }
  } catch {}
  return "";
}

/** Linux start ticks identify PID reuse without relying on wall time.
 * Cmdline verification remains necessary for legacy installations. */
function processBirth(pid, platform = HOST_PLATFORM) {
  return require("../../relay/dirLock").processIdentity(pid, platform)?.birth || "";
}

function ownsCommand(pid, executable, args, born, platform, spawnSyncImpl) {
  if (!pidAlive(pid) || pid === process.pid) return false;
  if (born && processBirth(pid, platform) !== born) return false;
  if (platform === "linux") {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0$/, "").split("\0");
      const bin = argv.shift();
      return path.basename(bin) === executable && argv.length === args.length && argv.every((arg, i) => arg === args[i]);
    } catch { return false; }
  }
  if (platform !== "darwin") return false;
  const cmd = processCmdline(pid, platform, spawnSyncImpl).trim();
  const suffix = " " + args.join(" ");
  return cmd.endsWith(suffix) && path.basename(cmd.slice(0, -suffix.length)) === executable;
}

/** Kill process group (POSIX spawns detached children; negative pid reaps the group). Falls back to single-pid kill on win32. */
function killProcessGroup(child, signal, platform = HOST_PLATFORM, killImpl) {
  if (!child || child.pid == null) return;
  if (platform !== "win32") {
    try {
      (killImpl || ((pid, sig) => process.kill(pid, sig)))(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null || child.signalCode != null) {
      resolve(true);
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(false);
      }
    }, timeoutMs);
    child.once("exit", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

/**
 * Local relay keeper. Lifecycle (design §2.2):
 *   ensureRelay: clean stale PIDs -> probe existing healthy relay (do not take over) -> spawn relay/server.js
 *                -> wait for /healthz; restarts owned relay with 2s->30s backoff on unexpected exit.
 *   startTunnel: start quick tunnel on demand (never throws; tunnel failure does not affect LAN).
 *   stop: stop tunnel -> stop owned relay -> remove keeper state file.
 */
function createLocalKeeper(options = {}) {
  const root = options.root || ROOT;
  const config = options.config || {};
  const platform = options.platform || HOST_PLATFORM;
  const localPort = Number(config.localPort) || 7001;
  const viewerPort = Number(options.viewerPort) || Number(config.viewerPort) || 7002;
  const relay = options.relay || `ws://127.0.0.1:${localPort}`;
  const out = typeof options.out === "function" ? options.out : (line) => console.log(line);
  const spawnImpl = options.spawnImpl || spawn;
  const probe = async () => {
    if (options.healthz) return { state: await options.healthz(viewerPort) ? "ready" : "offline", webReady: true };
    return require("../../relay/readiness").inspectRelay(config, { root, timeout: options.probeTimeoutMs });
  };
  function conflict(status) {
    const error = new Error(require("../../relay/readiness").conflictMessage(config, status));
    error.code = "PORT_CONFLICT";
    return error;
  }
  let pending = null;
  let launched = false;
  const readyTimeoutMs = options.readyTimeoutMs != null ? Number(options.readyTimeoutMs) : LOCAL_RELAY_READY_TIMEOUT_MS;
  const stateFile = options.stateFile || keeperStatePath(options.env || process.env);
  const relayEntry = path.join(root, "relay", "server.js");

  let active = false;
  let stopped = false;
  let stopping = null;
  let terminating = null;
  let startingTunnel = null;
  let relayChild = null;
  let relayOwned = false;
  let foreignOwner = false;
  let relayExitInfo = null;
  const ownerId = randomUUID();
  let outputTail = [];
  let restartTimer = null;
  let restartDelay = RELAY_RESTART_MIN_MS;
  let stopWatching = () => {};
  let lan = { address: "", origin: "", candidates: [], alternatives: [] };
  let tunnel = null;
  let tunnelUrlValue = "";
  let tunnelStatus = "off";
  let wroteState = false;
  let originChangeCb = typeof options.onOriginChange === "function" ? options.onOriginChange : null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pushTail(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      outputTail.push(line);
      if (outputTail.length > 30) outputTail.shift();
    }
  }
  function tailText() {
    return outputTail.slice(-12).join("\n");
  }
  function notifyTunnel(info) {
    if (typeof options.onTunnel === "function") {
      try {
        options.onTunnel(info);
      } catch {}
    }
  }
  function fireOriginChange() {
    if (originChangeCb) {
      try {
        originChangeCb(origin());
      } catch {}
    }
  }
  function writeState() {
    if (stopped) return;
    try {
      writeJsonAtomic(stateFile, {
        ownerPid: process.pid,
        ownerId,
        ownerBirth: processBirth(process.pid, platform),
        relayBirth: processBirth(relayChild?.pid, platform),
        tunnelBirth: processBirth(tunnel?.child?.()?.pid, platform),
        root,
        localPort,
        viewerPort,
        relayPid: relayChild ? relayChild.pid : 0,
        relayOwned,
        tunnelPid: tunnel && tunnel.child() ? tunnel.child().pid : 0,
        tunnelUrl: tunnelUrlValue,
        tunnelArgs: tunnel ? tunnel.args || [] : [],
        updatedAt: Date.now(),
      });
      wroteState = true;
    } catch {}
  }

  /** §5.4 Stale cleanup: reap orphan relay/cloudflared after verifying cmdline; mark foreign if owner is alive. */
  async function cleanupStale() {
    let rec, raw;
    try {
      raw = fs.readFileSync(stateFile, "utf8");
      rec = JSON.parse(raw);
    } catch { return; }
    if (!rec || typeof rec !== "object") return;
    if (Number(rec.ownerPid) === process.pid && rec.ownerId === ownerId) return;
    if (pidAlive(rec.ownerPid) && (!rec.ownerBirth || rec.ownerBirth === processBirth(Number(rec.ownerPid), platform))) {
      foreignOwner = true;
      return;
    }
    const killed = [];
    const matching = (!rec.root || rec.root === root) && (!rec.localPort || rec.localPort === localPort) &&
      (!rec.viewerPort || rec.viewerPort === viewerPort);
    const relayPid = Number(rec.relayPid);
    if (matching && rec.relayOwned === true &&
        ownsCommand(relayPid, path.basename(process.execPath), [relayEntry], rec.relayBirth, platform, options.spawnSyncImpl)) {
      try {
        process.kill(relayPid, "SIGTERM");
        killed.push(relayPid);
        out(`Cleaned up stale local relay (pid ${relayPid}, previous attach window is gone)`);
      } catch {}
    }
    const tunnelPid = Number(rec.tunnelPid);
    if (matching && rec.root === root && Array.isArray(rec.tunnelArgs) && rec.tunnelArgs.length &&
        ownsCommand(tunnelPid, "cloudflared", rec.tunnelArgs, rec.tunnelBirth, platform, options.spawnSyncImpl)) {
      const cf = loadCloudflaredLib();
      if (cf && !cf.verifyTunnelArgsSafe(rec.tunnelArgs, { viewerPort, localPort })) {
        try {
          process.kill(tunnelPid, "SIGTERM");
          killed.push(tunnelPid);
        } catch {}
      }
    }
    // A process still shutting down may briefly answer readiness probes.
    // Never adopt that process as a separately managed live relay.
    for (const pid of killed) {
      const deadline = Date.now() + 5500;
      while (pidAlive(pid) && Date.now() < deadline) await sleep(100);
      if (pidAlive(pid)) throw new Error("The previous service has not stopped. Check --status before retrying.");
    }
    try { if (fs.readFileSync(stateFile, "utf8") === raw) removeQuiet(stateFile); } catch {}
  }

  async function spawnRelayChild() {
    outputTail = [];
    relayExitInfo = null;
    const child = spawnImpl(process.execPath, [relayEntry], {
      cwd: root,
      detached: platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...(options.env || process.env), PI_REMOTE_ATTACH_FILE: options.attachFile || path.join(path.dirname(stateFile), "remote-attach.json") },
    });
    relayChild = child;
    relayOwned = true;
    if (child.stdout && typeof child.stdout.on === "function") child.stdout.on("data", pushTail);
    if (child.stderr && typeof child.stderr.on === "function") child.stderr.on("data", pushTail);
    // Keep the owner alive until the child's exit is observed. Its pipes
    // can close first, and reconnecting clients may all be offline.
    child.once("error", error => {
      if (relayChild !== child) return;
      relayExitInfo = { code: error.code || "spawn" };
      relayChild = null;
      if (!stopped && active && launched) scheduleRestart();
    });
    child.once("exit", (code, signal) => {
      if (relayChild !== child) return;
      relayChild = null;
      relayExitInfo = { code, signal };
      writeState();
      if (!stopped && active && launched && relayOwned) scheduleRestart();
    });
    writeState();
    return child;
  }

  async function waitRelayReady() {
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      if (relayExitInfo) throw new Error(`Local relay exited immediately after start (code ${relayExitInfo.code}):\n${tailText()}`);
      if (stopped) throw new Error("Relay startup canceled.");
      const result = await probe();
      if (result.state === "ready") return result;
      if (Date.now() > deadline) {
        if (result.state === "conflict") throw conflict(result);
        throw new Error(`Local relay was not ready within ${Math.round(readyTimeoutMs / 1000)}s. Check device port ${localPort} and viewer port ${viewerPort}.\n${tailText()}`);
      }
      await sleep(250);
    }
  }

  function scheduleRestart() {
    if (restartTimer || stopped || !active) return;
    const delay = restartDelay;
    restartDelay = Math.min(RELAY_RESTART_MAX_MS, restartDelay * 2);
    out(`Local relay exited; restarting in ${Math.round(delay / 1000)}s (window stays open and extension will reconnect)`);
    restartTimer = setTimeout(async () => {
      restartTimer = null;
      if (stopped || !active) return;
      try {
        const current = await probe();
        if (stopped || !active) return;
        if (current.state === "conflict") throw conflict(current);
        if (current.state === "ready") {
          relayOwned = false;
          launched = false;
          writeState();
        } else {
          await spawnRelayChild();
          await waitRelayReady();
        }
        await updateLan();
        restartDelay = RELAY_RESTART_MIN_MS;
        out("Local relay recovered");
      } catch (e) {
        out("Local relay restart failed: " + (e && e.message ? e.message : e));
        await killRelayChild();
        scheduleRestart();
      }
    }, delay);
    // The retry itself is work. Keep its timer referenced until stop()
    // cancels it, including between a crash and the next listener.
  }

  function killRelayChild() {
    if (terminating) return terminating;
    const child = relayChild;
    relayChild = null;
    if (!child) return Promise.resolve();
    terminating = terminateRelay(child).finally(() => { terminating = null; });
    return terminating;
  }

  async function terminateRelay(child) {
    killProcessGroup(child, "SIGTERM", platform, options.killImpl);
    const exited = await waitForExit(child, 3000);
    if (!exited) {
      killProcessGroup(child, "SIGKILL", platform, options.killImpl);
      if (!await waitForExit(child, 1000)) {
        // A stuck child must not delay an explicit stop forever.
        child.unref?.();
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
      }
    }
  }

  async function updateLan() {
    const cfg = { ...config, viewerPort };
    lan = await localQr.lanForViewer(cfg, options.lanDeps, lanOrigin);
    if (stopped) return;
    stopWatching();
    stopWatching = localQr.watchLan(cfg, lan, next => {
      lan = next;
      out(next.hint);
      options.onLan?.(next);
      fireOriginChange();
    }, options.lanDeps);
  }

  function ensureRelay() {
    if (!pending) pending = startOrReuse().finally(() => { pending = null; });
    return pending;
  }

  async function startOrReuse() {
    if (stopped) throw new Error("This attach window has stopped.");
    if (options.viewerPort && Number(options.viewerPort) !== Number(config.viewerPort)) {
      throw new Error("The viewer port must match relay/config.json. Change both listeners with npm run personal -- --ports=7101,7102.");
    }
    if (!active) await cleanupStale();
    if (stopped) throw new Error("Relay startup canceled.");
    let result = await probe();
    if (stopped) throw new Error("Relay startup canceled.");
    if (result.state !== "ready") {
      if (active || foreignOwner) {
        if (foreignOwner) out("Waiting for the other attach window to finish starting the local relay.");
        result = await waitRelayReady();
      } else {
        if (result.state === "conflict") throw conflict(result);
        try {
          await spawnRelayChild();
          result = await waitRelayReady();
        } catch (error) {
          await killRelayChild();
          relayOwned = false;
          throw error;
        }
      }
    }
    if (stopped) throw new Error("Relay startup canceled.");
    active = true;
    launched = relayOwned;
    await updateLan();
    if (!result.webReady) out("The local relay is ready, but the web app needs repair. Run npm run personal to restore it.");
    return { owned: relayOwned, healthy: true, foreignOwner, webReady: result.webReady };
  }

  function startTunnel() {
    if (!startingTunnel) {
      startingTunnel = Promise.resolve().then(openTunnel).finally(() => { startingTunnel = null; });
    }
    return startingTunnel;
  }

  async function openTunnel() {
    if (stopped || tunnel) return { status: tunnelStatus, url: tunnelUrlValue };
    const cf = loadCloudflaredLib();
    if (!cf) {
      tunnelStatus = "failed";
      notifyTunnel({ status: "failed", url: "", error: "cloudflared module missing (deploy/cloudflared.cjs not found)" });
      return { status: "failed", url: "" };
    }
    tunnelStatus = "starting";
    notifyTunnel({ status: "starting", url: "" });
    let resolved;
    try {
      resolved = await (options.resolveCloudflared || ((o) => cf.resolveCloudflared(o)))({ log: out });
    } catch (e) {
      if (stopped) return { status: "off", url: "" };
      tunnelStatus = "failed";
      notifyTunnel({ status: "failed", url: "", error: e && e.message ? e.message : String(e) });
      return { status: "failed", url: "" };
    }
    if (stopped) return { status: "off", url: "" };
    out(`Starting tunnel (cloudflared ${resolved.version || cf.CLOUDFLARED_VERSION}, source: ${resolved.source === "path" ? "installed on system" : resolved.source})...`);
    let ended = false;
    tunnel = (options.tunnelStartImpl || ((o) => cf.startTunnel(o)))({
      bin: resolved.bin,
      viewerPort,
      localPort,
      home: options.tunnelHome || path.join(os.homedir(), ".pi-remote", "cloudflared", "tunnel-home"),
      spawnImpl: options.tunnelSpawnImpl,
      onUrl: (url) => {
        if (stopped || ended) return;
        tunnelUrlValue = url;
        writeState();
        fireOriginChange();
      },
      onReady: (url) => {
        if (stopped || ended) return;
        tunnelStatus = "ready";
        notifyTunnel({ status: "ready", url: url || tunnelUrlValue });
      },
      onExit: () => {
        if (stopped || ended) return;
        ended = true;
        const had = tunnelUrlValue;
        tunnelUrlValue = "";
        writeState();
        // Report post-ready exits here; startup exits are reported by the `ready` rejection with log tail.
        if (tunnelStatus === "ready") {
          tunnelStatus = "failed";
          notifyTunnel({ status: "failed", url: "", error: "Tunnel process exited. Check the local access settings." });
        }
        if (had) fireOriginChange();
      },
    });
    writeState();
    tunnel.ready.then(
      () => {},
      (e) => {
        if (stopped) return;
        if (tunnelStatus === "failed") return; // Already reported via onExit (post-ready drop)
        ended = true;
        const had = tunnelUrlValue;
        tunnelUrlValue = "";
        if (had) { writeState(); fireOriginChange(); }
        tunnelStatus = "failed";
        notifyTunnel({ status: "failed", url: "", error: e && e.message ? e.message : String(e) });
      },
    );
    return { status: tunnelStatus, url: tunnelUrlValue };
  }

  function origin() {
    return currentViewerOrigin({ relay, viewerPort, tunnelUrl: tunnelUrlValue, lan: lan.origin });
  }

  // Signal handlers and the device window can stop the same service at
  // once. All callers wait for the same ports and state file to be released.
  function stop() {
    return stopping ??= shutdown();
  }

  async function shutdown() {
    stopped = true;
    tunnelStatus = "off";
    tunnelUrlValue = "";
    stopWatching();
    active = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    // Shutdown order (design §2.2): tunnel -> owned relay -> keeper state file.
    if (tunnel) {
      const t = tunnel;
      tunnel = null;
      try {
        await t.stop();
      } catch {}
    }
    if (relayOwned || terminating) await killRelayChild();
    relayOwned = false;
    if (wroteState) {
      try {
        const current = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (current.ownerId === ownerId && current.ownerPid === process.pid) removeQuiet(stateFile);
      } catch {}
      wroteState = false;
    }
  }

  /** Synchronous exit fallback: send SIGKILL immediately when there is no time to await stop(). */
  function killAllSync() {
    try {
      if (tunnel && tunnel.child()) killProcessGroup(tunnel.child(), "SIGKILL", platform, options.killImpl);
    } catch {}
    try {
      if (relayOwned && relayChild) killProcessGroup(relayChild, "SIGKILL", platform, options.killImpl);
    } catch {}
  }

  return {
    ensureRelay,
    startTunnel,
    stop,
    killAllSync,
    origin,
    setOnOriginChange: (callback) => {
      originChangeCb = typeof callback === "function" ? callback : null;
    },
    lanInfo: () => lan,
    tunnelUrl: () => tunnelUrlValue,
    tunnelState: () => ({ status: tunnelStatus, url: tunnelUrlValue }),
    isRelayOwned: () => relayOwned,
    localPort,
    viewerPort,
    stateFile,
  };
}

/** Human-readable tunnel status line (ready/failed only; starting is contextual). */
function tunnelStatusLine(t) {
  if (!t) return "";
  if (t.status === "ready") return `Public tunnel ready: ${t.url} (URL changes on every restart; closes with this window)`;
  if (t.status === "failed") return `Public tunnel failed to start: ${t.error || "Unknown reason"}`;
  if (t.status === "starting") return "Starting public tunnel...";
  return "";
}

/** Print LAN access URLs on local-mode startup (primary + alternatives + fallback hint). */
function printLocalAccessLines(keeper, out) {
  const lan = keeper.lanInfo();
  if (lan.hint) return out(lan.hint + " Open http://127.0.0.1:" + keeper.viewerPort + "/ here.");
  if (lan.origin) {
    out(`LAN URL (open on your phone on the same Wi-Fi): ${lan.origin}`);
    if (lan.alternatives && lan.alternatives.length) out(`  Alternatives if unreachable: ${lan.alternatives.join(", ")}`);
  } else {
    out(`No LAN address detected (not connected to Wi-Fi/Ethernet?): use http://127.0.0.1:${keeper.viewerPort}/ locally, or pass --tunnel for remote access`);
  }
}

/* ---------- --share: display access URLs only (no pairing) ----------
 * Serverless mode only: starts the local relay and optional tunnel, displays LAN and tunnel URLs
 * with one-tap join / App link / URL-only QR codes via deploy/lib/local-qr.cjs.
 */

function shareQrSvg(state, key, url) {
  if (!url) return "";
  state._svgCache = state._svgCache || {};
  const hit = state._svgCache[key];
  if (hit && hit.url === url) return hit.svg;
  const svg = localQr.qrSvgForText(url);
  state._svgCache[key] = { url, svg };
  return svg;
}

/** Share window `/state` payload: dual origins + tunnel state + SVG QR codes; never exposes plaintext viewerToken. */
function shareWindowStateJson(state) {
  return localQr.buildQrWindowStateJson(state);
}

function renderSharePage(state, options) {
  return localQr.renderQrWindowPage(state, options);
}

/** Share window server: binds strictly to 127.0.0.1 random port, with /state polling and nonce-guarded POST /copy-link. */
function startShareWindowServer(state, options) {
  return localQr.startQrWindowServer(state, options);
}

/** Print a terminal QR code for a URL (falls back to plain URL if too narrow/long). */
function printUrlQr(url, { out, terminalWidth }) {
  localQr.printTerminalQr(url, { out, terminalWidth });
}

function printShareOffer(state, { out, terminalWidth, viewerToken, serverName, urlOnlyQr } = {}) {
  const token = urlOnlyQr || (state && state.urlOnlyQr)
    ? ""
    : String(viewerToken != null ? viewerToken : (state && state.viewerToken) || "").trim();
  const name = String(serverName != null ? serverName : (state && (state.serverName || state.deviceName)) || "").trim();
  if (state.lanUrl) {
    localQr.printMobileJoinOffer({
      title: "LAN URL (connect your phone to the same Wi-Fi, then scan or enter URL):",
      url: state.lanUrl,
      viewerToken: token,
      serverName: name,
      urlOnlyQr: !token,
      alternatives: state.lanCandidates,
      out,
      terminalWidth,
    });
  } else {
    out("");
    out(state.lanHint || "No LAN address detected. Check Wi-Fi or Ethernet.");
  }
}

function printTunnelOffer(url, { out, terminalWidth, viewerToken, serverName, urlOnlyQr } = {}) {
  const token = urlOnlyQr ? "" : String(viewerToken || "").trim();
  localQr.printMobileJoinOffer({
    title: "Public URL (temporary random domain; scan on mobile to join remotely):",
    url,
    viewerToken: token,
    serverName: String(serverName || "").trim(),
    urlOnlyQr: !token,
    footer: "This URL changes on every restart; closing the attach window shuts down the tunnel immediately.",
    out,
    terminalWidth,
  });
}

/** --share: serverless mode only. Starts local relay + tunnel, shows dual URLs and QR codes until Ctrl-C. */
async function shareMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const root = options.root || ROOT;
  const terminalWidth = Number(options.terminalWidth) || (process.stdout && process.stdout.columns) || 80;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("Relay URL is unknown: run node deploy/setup.cjs --local first to initialize serverless mode");
    return 1;
  }
  const info = localModeInfo(relay, root);
  if (!info.local) {
    error("--share is only for serverless (local relay) mode: .env does not point to a local relay.");
    error("  Run node deploy/setup.cjs --local first, then run attach --share.");
    return 1;
  }
  const urlOnlyQr = !!args.urlOnlyQr;
  const viewerToken = urlOnlyQr ? "" : String((info.config && info.config.viewerToken) || "").trim();
  const serverName = String((info.config && info.config.serverName) || config.deviceName || "").trim();
  const state = {
    deviceName: config.deviceName || defaultDeviceName(platform),
    serverName,
    platformLabel: platformLabel(platform),
    lanUrl: "",
    lanCandidates: [],
    viewerToken,
    urlOnlyQr,
    tunnel: { status: "off", url: "", error: "" },
  };
  let tunnelPrinted = false;
  const factory = options.keeperFactory || ((o) => createLocalKeeper(o));
  const keeper = factory({
    config: info.config,
    relay,
    root,
    platform,
    out,
    env: options.env || process.env,
    stateFile: options.stateFile,
    healthz: options.healthz,
    spawnImpl: options.spawnImpl,
    spawnSyncImpl: options.spawnSyncImpl,
    readyTimeoutMs: options.readyTimeoutMs,
    lanDeps: options.lanDeps,
    resolveCloudflared: options.resolveCloudflared,
    tunnelSpawnImpl: options.tunnelSpawnImpl,
    tunnelHome: options.tunnelHome,
    onLan: next => {
      state.lanUrl = "";
      state.lanCandidates = [];
      state.lanHint = next.hint;
      state._svgCache = {};
    },
    onTunnel: (t) => {
      state.tunnel.status = t.status;
      if (t.url) state.tunnel.url = t.url;
      if (t.error) state.tunnel.error = t.error;
      const line = tunnelStatusLine(t);
      if (line) out(line);
      if (t.status === "ready" && t.url && !tunnelPrinted) {
        tunnelPrinted = true;
        printTunnelOffer(t.url, { out, terminalWidth, viewerToken, serverName, urlOnlyQr });
      }
    },
  });

  let win = null;
  let aborted = false;
  const signalSource = options.signalSource || process;
  const bindSignals = options.bindSignals !== false;
  let resolveWait = null;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });
  const onSignal = () => {
    aborted = true;
    if (resolveWait) resolveWait();
  };
  if (bindSignals) {
    signalSource.on("SIGINT", onSignal);
    signalSource.on("SIGTERM", onSignal);
  }
  try {
    let ensured;
    try {
      ensured = await keeper.ensureRelay();
    } catch (e) {
      error("Failed to start local relay: " + (e && e.message ? e.message : e));
      return 1;
    }
    const lan = keeper.lanInfo();
    state.lanUrl = lan.origin;
    state.lanHint = lan.hint;
    state.lanCandidates = lan.alternatives;
    out(ensured.owned ? "Serverless mode: local relay started" : "Serverless mode: local relay is already running (not managed by this window)");
    if (options.shareWindow !== false) {
      win = await startShareWindowServer(state);
      if (win && options.openBrowser !== false && !args.noBrowser) {
        openBrowserDefault(win.url, platform, options.spawnImplForBrowser || spawn);
      }
    }
    printShareOffer(state, { out, terminalWidth, viewerToken, serverName, urlOnlyQr });
    if (win) out(`Share window: ${win.url} (127.0.0.1 only; switch join / App link / URL only, auto-updates when tunnel is ready)`);
    state.tunnel.status = "starting";
    await keeper.startTunnel();
    out("Keep this window open while sharing. Press Ctrl-C to stop the tunnel and any relay started here.");
    await waitPromise;
  } finally {
    if (bindSignals) {
      signalSource.removeListener("SIGINT", onSignal);
      signalSource.removeListener("SIGTERM", onSignal);
    }
    if (win) win.close();
    await keeper.stop();
  }
  return aborted ? 130 : 0;
}

module.exports = {
  doctorMain,
  persistPairResult,
  pairMain,
  upgradeMain,
  loadQrLib,
  escapeHtml,
  printLinkOffer,
  linkWindowStateJson,
  renderLinkPage,
  startLinkWindowServer,
  requestLinkAttempt,
  linkMain,
  loadCloudflaredLib,
  LOCAL_RELAY_READY_TIMEOUT_MS,
  RELAY_RESTART_MIN_MS,
  RELAY_RESTART_MAX_MS,
  KEEPER_STATE_NAME,
  keeperStatePath,
  readLocalRelayConfig,
  localModeInfo,
  VIRTUAL_IFACE_TOKENS,
  rankLanCandidates,
  defaultRouteAddress,
  lanOrigin,
  currentViewerOrigin,
  httpHealthz,
  pidAlive,
  processCmdline,
  killProcessGroup,
  waitForExit,
  createLocalKeeper,
  tunnelStatusLine,
  printLocalAccessLines,
  shareQrSvg,
  shareWindowStateJson,
  renderSharePage,
  startShareWindowServer,
  printUrlQr,
  printShareOffer,
  printTunnelOffer,
  shareMain,
};
