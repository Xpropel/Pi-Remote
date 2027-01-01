#!/usr/bin/env node
"use strict";

// Keep this entry point dependency-free. It runs before node_modules exists.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const ROOT = path.resolve(__dirname, "..");
const HELP = `npm run personal
  Prepare this computer for private use. Existing keys stay in place.
npm run personal -- --plan
  Preview setup without installing packages or writing configuration.
npm run personal -- --replace-extension [--plan]
  Review the plan first if Pi already has a customized extension. This option
  saves the existing files outside Pi's extensions folder before replacing
  them. Stop Pi first. The command prints the path to the restore instructions.
npm run personal -- --workspace="PATH" [--workspace="PATH"] [--projects-only]
  Replace the project list with existing folders. Existing sharing
  restrictions stay in place. Combine with --plan to preview.
npm run personal -- --projects-only
  Limit shared sessions, usage and remote starts to the exact listed
  folders and disable browsing. An empty list shares no sessions.
npm run personal -- --session-access=all
  Share sessions and usage from all projects again. This alone does
  not enable folder browsing. Change these settings while stopped.
npm run personal -- --check
  Check the local installation without changing files.
npm run personal -- --diagnose
  Check installation, profile, local service and recovery steps without changing files.
npm run --silent personal -- --diagnose --json
  Print a shareable JSON report to stdout. No file paths, credentials or logs.
npm run personal -- --backup=NEW_FOLDER [--data=DATA_FOLDER]
  Stop the personal relay first. Copy its account and room data and verify the copy.
npm run personal -- --verify-backup=FOLDER [--expect=SHA256] [--check-history]
  Check a saved copy without changing it or starting a service.
  Add --check-history to compare stored transcript sequences and checkpoint counts.
npm run personal -- --restore-backup=FOLDER --out=NEW_DATA_FOLDER [--expect=SHA256]
  Verify before restoring into a new folder. Existing installations stay in place.
npm run personal -- --status
  Check the two running listeners and web app without starting a service.
npm run personal -- --lan[=<private IPv4 address>]
  After installation, enable phone access on one trusted network. Stop the relay first.
npm run personal -- --local-only
  Remove personal LAN access and keep the local viewer.
npm run personal -- --ports=<device>,<viewer>
  Change both ports while stopped. For example, --ports=7101,7102.
npm run personal -- --relocate
  Reconnect Pi after moving the entire installation with its data. Stop Pi and the relay first.
npm run personal -- --rebuild
  Rebuild web assets from this checkout.
npm run personal -- --rollback-web
  Restore the previous compatible web app without changing Pi or credentials.`;

function readyNode(value) {
  const [major, minor] = value.split(".").map(Number);
  return major > 22 || (major === 22 && minor >= 18);
}

function findWindowsNpmCli(env, execPath = process.execPath) {
  const besideNode = path.join(path.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js");
  if (fs.existsSync(besideNode)) return besideNode;
  const rawPath = String(env.PATH || env.Path || "");
  for (const entry of rawPath.split(path.win32.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || !path.win32.isAbsolute(dir)) continue;
    const candidate = path.join(dir, "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(path.join(dir, "npm.cmd")) && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function runNpm(cwd, args, { platform = process.platform, env = process.env, spawn = spawnSync } = {}) {
  const script = env.npm_execpath;
  let cmd = script ? process.execPath : "npm";
  let cmdArgs = script ? [script, ...args] : args;
  let extra = {};
  const extraEnv = {};
  if (!script && platform === "win32") {
    const cli = findWindowsNpmCli(env);
    if (cli) {
      cmd = process.execPath;
      cmdArgs = [cli, ...args];
    } else {
      cmd = env.ComSpec || env.COMSPEC || "cmd.exe";
      if (/["\r\n]/.test(cmd)) throw new Error("Command contains disallowed characters.");
      const q = (value, idx) => {
        const s = String(value);
        if (/[\r\n]/.test(s)) throw new Error("Command argument contains disallowed newline characters.");
        if (s.includes('"')) throw new Error("Command argument contains disallowed quote characters.");
        // cmd.exe /c expands %VAR% even inside double quotes and does not treat %% as a literal %.
        // Pass %-containing args through env vars with /v:off; quotes and newlines are rejected above.
        if (s.includes("%")) {
          const key = `PI_NPM_ARG_${idx}`;
          extraEnv[key] = s;
          return `"%${key}%"`;
        }
        if (!s) return '""';
        return /[\s&|<>^()]/.test(s) ? `"${s}"` : s;
      };
      const tokens = ["npm.cmd", ...args].map((value, idx) => q(value, idx));
      cmdArgs = ["/d", "/v:off", "/s", "/c", `"${tokens.join(" ")}"`];
      extra = { windowsVerbatimArguments: true };
    }
  }
  const result = spawn(cmd, cmdArgs, {
    cwd, stdio: "inherit", windowsHide: true, ...extra, env: { ...env, ...extraEnv, PI_GALLERY: "0" },
  });
  if (result.error || result.status !== 0) {
    const error = new Error("npm " + args[0] + " failed. Check the npm output above, then retry the setup command.");
    // A compiler can fail after its initial import. Do not retry startup
    // errors, interrupted commands or dependency installation failures.
    if (args[0] === "run" && args[1] === "build" && !result.error && !result.signal &&
        result.status > 0 && result.status < 128) error.code = "WEB_BUILD_FAILED";
    throw error;
  }
}

function prepareWeb(root, rebuild, run = runNpm, write) {
  return require("./lib/personal-web.cjs").prepareWeb(root, rebuild, run, write);
}

function webReady(...args) {
  return require("./lib/personal-web.cjs").webReady(...args);
}

function dataCommand(args) {
  return args.some(value => /^--(?:backup|verify-backup|restore-backup|check-history)(?:=|$)/.test(value));
}

function configure({ root = ROOT, env = process.env, args = [], write = console.log, run = runNpm, inspectPi, getInterfaces, inspect, probeTailscale, probeFirewall } = {}) {
  if (args.includes("--help")) return write(HELP);
  if (args.includes("--diagnose")) {
    if (args.length !== 1 && !(args.length === 2 && args.includes("--json"))) {
      const error = new Error("Use --diagnose alone or with --json. Diagnostics never run installation or repair.");
      error.code = "DIAGNOSTIC_OPTIONS";
      throw error;
    }
    const { diagnose, present } = require("./lib/personal-diagnostics.cjs");
    return diagnose({
      root: path.resolve(root),
      env,
      inspectPi,
      getInterfaces,
      ...(inspect ? { inspect } : {}),
      ...(probeTailscale ? { probeTailscale } : {}),
      ...(probeFirewall ? { probeFirewall } : {}),
      nodeReady: readyNode(process.versions.node),
    }).then(report => {
      present(report, args.includes("--json"), write);
      return report;
    });
  }
  if (dataCommand(args)) {
    if (!readyNode(process.versions.node)) throw new Error("Install Node.js 22.18 or newer, then retry.");
    return require("./lib/personal-data.cjs").run({ root: path.resolve(root), env, args, write });
  }
  const { networkOption } = require("./lib/personal-network.cjs");
  const { restorePrevious } = require("./lib/personal-web.cjs");
  const { withProcessLock } = require("../relay/dirLock.js");
  const replaceExtension = args.includes("--replace-extension");
  if (replaceExtension && (args.length > 2 || (args.length === 2 && !args.includes("--plan")))) {
    throw new Error("Use --replace-extension alone or with --plan.");
  }
  const folders = require("./lib/personal-folders.cjs").folderOptions(args, path.resolve(root));
  const network = networkOption(args[0]);
  if (!replaceExtension && !folders && (args.length > 1 || args.some(arg => !network && !["--check", "--status", "--plan", "--rebuild", "--rollback-web", "--relocate"].includes(arg)))) {
    throw new Error("Unknown or incompatible options. Try npm run personal -- --help.");
  }
  if (!readyNode(process.versions.node)) throw new Error("Install Node.js 22.18 or newer, then retry.");
  root = path.resolve(root);
  const status = args.includes("--status");
  const check = status || args.includes("--check");
  const preview = args.includes("--plan");
  const rebuild = args.includes("--rebuild");
  const execute = () => args.includes("--rollback-web") ? restorePrevious(root, write)
    : install({ root, env, write, run, inspectPi, check, status, preview, rebuild, network, folders, getInterfaces, replaceExtension, relocate: args.includes("--relocate") });
  if (check || preview) return execute();
  try { return withProcessLock(path.join(root, ".personal-setup.lock"), execute); }
  catch (error) {
    if (error.code === "LOCK_BUSY") throw new Error("Personal setup is already in progress. Wait for the other installer to finish and retry.");
    throw error;
  }
}

function install({ root, env, write, run, inspectPi, check, status, preview, rebuild, network, folders, getInterfaces, replaceExtension, relocate }) {
  if (fs.existsSync(path.join(root, ".pi-remote-device.pending"))) {
    require("./lib/component-update.cjs").recoverAtStartup(root, env, [], check || preview);
  }
  const { changeFolders, reportFolders, effectiveFolders } = require("./lib/personal-folders.cjs");
  const { recoverSetup } = require("./lib/local-config.cjs");
  const { setupLocal, localTemplate } = require("./setup.cjs");
  const { initEnvFile, autoProfilePath, resolvePiBinary } = require("./lib/attach-env.cjs");
  const { recoverSync, extensionMatches, extensionStatus, syncProfile, installError } = require("./lib/sync-profile.cjs");
  const { inspectWeb } = require("./lib/personal-web.cjs");
  const { inspectRuntime, verifyEntryPoints, lockedWebSocket, runtimeReady, prepareRuntime } = require("./lib/personal-runtime.cjs");
  const { reportNetwork, setNetwork, showStatus } = require("./lib/personal-network.cjs");
  const { planMove, recoverMove } = require("./lib/personal-move.cjs");
  const { regular, readObject, readPair, readPairSnapshot, validateProfile, validateEnvironment, autoAttachEnabled, effectiveNetwork, pairingIssue } = require("./lib/personal-config.cjs");
  const source = path.join(root, "extension", "pi-remote-sync.ts");
  const profileFile = autoProfilePath(env);
  const dest = path.join(path.dirname(profileFile), "extensions", "pi-remote-sync.ts");
  recoverMove(root, profileFile, check || preview);
  recoverSync(profileFile, check || preview);
  recoverSetup(root, { check: check || preview });
  const move = relocate ? planMove(root, profileFile, env) : null;
  const profile = readObject(profileFile, "Pi auto-attach profile");
  if (!move) validateProfile(profile, root, check || !!network);
  if (status) return showStatus({ root, profileFile, env, write, profile });
  if (network) return setNetwork({ root, profileFile, env, write, network, getInterfaces });
  if (!regular(source, "Pi extension") || !fs.statSync(source).size ||
      !regular(path.join(root, "deploy", "attach.cjs"), "attach launcher")) {
    throw new Error("Incomplete checkout. Restore the extension and attach launcher from the same release.");
  }
  const snapshot = readPairSnapshot(root, { requireIdentity: check });
  let pair = snapshot?.pair ?? null;
  folders = effectiveFolders(folders, pair?.vars, env);
  if (!move) validateEnvironment(root, profileFile, env, pair);
  if (pair) require("../relay/access").validateAccess(effectiveNetwork(pair.config, env, getInterfaces));
  if (folders && snapshot && profile && !preview) return changeFolders({ root, env, profileFile, folders, write, snapshot });
  const initial = !pair && !check ? localTemplate(root, folders) : null;
  const installedExtension = extensionStatus(source, dest);
  if (installedExtension.problem && !replaceExtension) {
    const issue = require("./lib/extension-runtime.cjs").conflict(installedExtension.problem, "npm run personal -- --replace-extension");
    if (!preview) throw issue;
    return write("Setup would stop. " + issue.message + " Add --plan to preview the replacement.");
  }
  const piBin = resolvePiBinary(path.join(root, ".env"), env, move?.vars || pair?.vars || initial?.vars);
  const piEnv = { ...env, PI_REMOTE_PI_BIN: piBin };
  const { version: piVersion, warning } = inspectPi ? { version: inspectPi(piEnv) } : inspectRuntime(piEnv);
  if (warning) write("[WARN] " + warning + " Use a compatible Node.js version when starting Pi.");
  const wsVersion = lockedWebSocket(root);
  if (preview) {
    write("Personal setup preview for Node " + process.versions.node + " and Pi " + piVersion);
    write(runtimeReady(root, wsVersion) ? "Keep the installed relay dependencies." : "Install or repair the locked relay dependencies.");
    const web = inspectWeb(root);
    write(web.state.pending ? "Finish the interrupted web update." : web.ready ? "Keep the existing web app." :
      web.bundled ? "Use the verified bundled web app without installing UI dependencies." :
      web.reusePrevious ? "Restore the verified web build matching this checkout without reinstalling UI dependencies." :
      web.changed || (!web.intact && !web.saved) ? "Build and verify the web app." : "Repair damaged web files from the verified copy.");
    write(!pair ? "Create local credentials and a device ID." : "Keep the existing credentials and initialize any missing device ID.");
    if (folders?.PI_REMOTE_PROJECTS) write("Replace the configured project list.");
    reportFolders(root, { ...(pair?.vars || initial?.vars), ...folders }, env, write);
    if (pair) {
      const effective = effectiveNetwork(pair.config, env, getInterfaces);
      reportNetwork(effective, write, getInterfaces);
      const issue = pairingIssue(root, effective, pair.vars, env);
      if (issue) write(issue);
    }
    if (installedExtension.problem) write("Back up the customized extension outside Pi's extensions folder, then replace it. The backup includes RESTORE.txt.");
    else if (installedExtension.current && !installedExtension.linked && !installedExtension.known) {
      write("Adopt the matching Pi extension and record the installed files for updates.");
    } else write(installedExtension.current ? "Keep the installed Pi extension." : "Install the Pi extension.");
    write(profile ? "Preserve existing Pi profile settings." : "Register this checkout with Pi.");
    return;
  }
  if (!check) {
    write("Preparing personal setup for Node " + process.versions.node + " and Pi " + piVersion);
    prepareRuntime(root, run, write);
    verifyEntryPoints(root);
    if (prepareWeb(root, rebuild, run, write)) write("Web app built and verified.");
    if (move) {
      move.apply();
      write("Reconnected Pi to the moved installation. Existing credentials and data were kept.");
    }
    if (!pair) {
      const made = setupLocal({ root, localOnly: true, folders, expectedTemplate: initial.text, writeOut() {} });
      if (made.code !== 0) throw new Error("Could not initialize this computer.");
    }
    initEnvFile(path.join(root, ".env"), { env: {} });
    if (folders && pair) changeFolders({ root, env, profileFile, folders, write });
    try { syncProfile({ root, env, profileFile, write, replaceExtension }); }
    catch (error) { throw new Error(installError(error)); }
    pair = readPair(root, { requireIdentity: true });
  }
  const missing = !pair ? "configuration" : !runtimeReady(root, wsVersion) ? "relay dependency (ws)" :
    !inspectWeb(root).ready ? "web app" : !extensionMatches(source, dest) ? "Pi extension" : null;
  if (missing) throw new Error("Incomplete installation. Check the " + missing + " and run npm run personal to repair it.");
  if (check) verifyEntryPoints(root);
  const installed = readObject(profileFile, "Pi auto-attach profile");
  validateProfile(installed, root, true);
  validateEnvironment(root, profileFile, env, pair);
  const { vars } = pair;
  const config = effectiveNetwork(pair.config, env, getInterfaces);
  const issue = pairingIssue(root, config, vars, env);
  if (check && issue) throw new Error(issue);
  write("Personal installation files verified. Pi " + piVersion + ", ws " + wsVersion + ".");
  if (!issue && !autoAttachEnabled(installed, vars, env)) {
    write("Manual mode. Auto-attach is disabled. Start node deploy/attach.cjs in this directory before starting Pi.");
  }
  reportFolders(root, vars, env, write);
  write(issue || "Run pi in your project. On first use, select a model and confirm Pi can reply.");
  write("Open http://127.0.0.1:" + config.viewerPort + "/ on this computer.");
  reportNetwork(config, write, getInterfaces);
  write("The sign-in field uses viewerToken from relay/config.json. Keep all tokens private.");
}

if (require.main === module) {
  const args = process.argv.slice(2);
  Promise.resolve().then(() => configure({ args })).then(report => {
    if ((report?.format === "pi-remote-personal.v1" || report?.operation === "verify-backup") && !report.ok) process.exitCode = 1;
  }).catch(error => {
    if (args.includes("--diagnose")) {
      // This branch must work even if a required source file is missing
      // or cannot be parsed. No exception messages or require stacks.
      const options = error.code === "DIAGNOSTIC_OPTIONS";
      const source = error.code === "MODULE_NOT_FOUND" || error instanceof SyntaxError;
      const message = options ? "Use --diagnose alone or with --json." :
        source ? "Incomplete source files. Restore deploy/ and relay/ from the same release. Preserve local configuration and data." :
        "Check the installation files and Pi profile permissions.";
      if (args.includes("--json")) {
        console.log(JSON.stringify({ format: "pi-remote-personal.v1", ok: false, failures: 1, warnings: 0, checks: [
          { id: source ? "source" : "diagnostics", status: "fail",
            code: options ? "options" : source ? "incomplete" : "unavailable", message },
        ] }));
      } else console.error(message);
      process.exitCode = 1;
      return;
    }
    if (dataCommand(args)) {
      const known = error.name === "PersonalDataError";
      const message = known ? error.message : "The data tool could not start. Check Node.js and the installation files.";
      if (args.includes("--json")) console.log(JSON.stringify({ ok: false, code: known ? error.code : "unavailable", message }));
      else console.error(message);
      process.exitCode = 1;
      return;
    }
    console.error((args.includes("--status") ? "Status check failed. " : "Personal setup failed. ") + error.message);
    console.error("For a read-only overview run npm run personal -- --diagnose.");
    process.exitCode = 1;
  });
}

module.exports = { configure, readyNode, webReady, prepareWeb, runNpm };
