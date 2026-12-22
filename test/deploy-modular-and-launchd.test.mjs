// Tests for Workstream B:
// 1. deploy/attach.cjs modular split under deploy/lib/, size reduction, 100% export parity,
//    push.sh kit coverage, and update_components nested deploy/lib merge + rollback.
// 2. Standalone unit tests of deploy/lib/config-bridge.cjs (settings, models, auth, MCP, prevent-sleep).
// 3. macOS launchd support in deploy/darwin/device.cjs (install-agent / uninstall-agent,
//    plist XML generation, XML escaping, guards, launchctl invocation order, idempotent cleanup).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const REPO = path.join(import.meta.dirname, "..");

const attach = require("../deploy/attach.cjs");
const configBridge = require("../deploy/lib/config-bridge.cjs");
const attachEnv = require("../deploy/lib/attach-env.cjs");
const attachKeys = require("../deploy/lib/attach-keys.cjs");
const attachLaunch = require("../deploy/lib/attach-launch.cjs");
const attachSysops = require("../deploy/lib/attach-sysops.cjs");
const attachLocalMode = require("../deploy/lib/attach-local-mode.cjs");
const darwinDevice = require("../deploy/darwin/device.cjs");

function mkTmp(t, prefix) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const EXPECTED_ATTACH_EXPORTS = [
  "AttachController", "OPS_RESTART_EXIT_CODE", "PI_PACKAGE_NAME", "PI_UPDATE_SPEC", "START_PI", "UNSAFE_PATH",
  "accountAckOf", "agentDirectory", "archiveBody", "archiveWireBody", "attachAuthFrame", "attachGetAvailableModelsFallback",
  "attachGetProviderAuthFallback", "attachKeyAuthFrame", "attachMcpReadConfigList", "attachModelsReadConfig",
  "attachProjectRegistryModel", "attachRelaySafetyError", "attachWriteSettingsPatch", "authPostureOf",
  "availableUtf8Locale", "buildSpawnSpec", "canonicalLocaleName", "classifyPiInstallMethod", "createLocalKeeper",
  "currentLocale", "currentViewerOrigin", "cwdAllowed", "defaultAttachFile", "defaultDeviceName",
  "defaultRouteAddress", "defaultSessionFindAnywhere", "defaultSessionLookup", "deleteLikePi", "deviceKeyFilePath",
  "deviceKeyState", "deviceRegisterFrame", "displayPathOf", "doctorHint", "doctorMain", "emptyOperationStatus",
  "encodeCwdDir", "ensureAccountAck", "ensureDeviceKeys", "exitCodeDir", "exitCodePath", "extractZipArchive",
  "finalizePairKeys", "findPiBinary", "findPiInfo", "findPiPackageDir", "findSessionFile", "findSessionFileAnywhere",
  "formatFingerprint", "formatPairCode", "formatRemain", "generateDeviceKeys", "hasTrashCommand", "hasUsableDeviceKey",
  "httpHealthz", "initEnvFile", "insideDir", "insideRoots", "isExecutableFile", "isLocalRelayHost", "keepAwakeWanted",
  "keeperStatePath", "keyFingerprint", "lanOrigin", "launchDir", "linkHint", "linkMain", "linkWindowStateJson",
  "listSessionsCached", "loadCloudflaredLib", "loadConfig", "loadDeviceKeys", "localModeInfo", "localeIsUtf8",
  "macComputerName", "manifestWireRow", "matchedRoot", "newClientNonce", "newDevicePairCode", "normalizeDir",
  "normalizePairCode", "npmPrefixForPackageDir", "npmShimPathForPackageDir", "nvmNodeBins", "openBrowserDefault",
  "pairHint", "pairMain", "pairResultFromMsg", "parseArgs", "parseBrowseRoots", "parseEnv", "parseHarnessArgs",
  "parseLivePiPanes", "parseSha256Sums", "persistPairResult", "piBinaryProblem", "piChildEnv", "piInstallPlan",
  "pickReleaseAsset", "pidAlive", "pidFilePath", "platformId", "platformLabel", "printLocalAccessLines", "printRemoteRelayWarning",
  "printShareOffer", "printTunnelOffer", "probeKeyAuth", "probeTmux", "processCmdline", "rankLanCandidates",
  "readExitCode", "readExitCodePath", "readLocalRelayConfig", "readPidFile", "readPreventSleepPref", "readSessionHeader",
  "relayHostOf", "removeEnvVars", "removeExitCode", "renderLinkPage", "renderSharePage", "requestLinkAttempt",
  "requestPairing", "resolveAttachFile", "resolveEnvFile", "resolveLauncher", "sealAckText", "sessionIdFromFileName",
  "sessionIdFromSessionPath", "shareMain", "shareWindowStateJson", "shellQuote", "signAuthResponse", "signPairPop",
  "splitProjects", "startLinkWindowServer", "startPiFor", "startShareWindowServer", "statusText", "storeAccountAck",
  "syncDeviceKeyId", "tcpProbe", "tmuxArg", "tmuxEnvWithLocale", "tmuxInstallHint", "tmuxLocaleOverride",
  "tunnelStatusLine", "upgradeHint", "upgradeMain", "viewerUrlFromRelay", "writeDeviceKeyFile", "writeEnvVars",
  "writeExitCodePath", "writeStopSignalFile",
];

/* ==================== 1. Modular split, size reduction & export parity ==================== */

test("deploy/attach.cjs size reduction, deploy/lib modules, and 100% export parity", () => {
  const attachSrc = fs.readFileSync(path.join(REPO, "deploy", "attach.cjs"), "utf8");
  const lineCount = attachSrc.split("\n").length;
  assert.ok(lineCount < 4500, `expected deploy/attach.cjs to shrink well below 4500 lines (was 9023), got ${lineCount}`);

  // All 6 domain modules exist and export core domain functions
  assert.equal(typeof configBridge.attachWriteSettingsPatch, "function");
  assert.equal(typeof attachEnv.loadConfig, "function");
  assert.equal(typeof attachKeys.generateDeviceKeys, "function");
  assert.equal(typeof attachLaunch.buildSpawnSpec, "function");
  assert.equal(typeof attachSysops.piInstallPlan, "function");
  assert.equal(typeof attachLocalMode.createLocalKeeper, "function");

  // 100% export parity on deploy/attach.cjs
  const actualKeys = Object.keys(attach).sort();
  assert.deepEqual(actualKeys, EXPECTED_ATTACH_EXPORTS.slice().sort());
  for (const key of EXPECTED_ATTACH_EXPORTS) {
    assert.notEqual(attach[key], undefined, `deploy/attach.cjs export ${key} must not be undefined`);
  }

  // Re-exported references point directly to modularized implementations
  assert.equal(attach.attachWriteSettingsPatch, configBridge.attachWriteSettingsPatch);
  assert.equal(attach.agentDirectory, attachEnv.agentDirectory);
  assert.equal(attach.loadConfig, attachEnv.loadConfig);
  assert.equal(attach.generateDeviceKeys, attachKeys.generateDeviceKeys);
  assert.equal(attach.buildSpawnSpec, attachLaunch.buildSpawnSpec);
  assert.equal(attach.piInstallPlan, attachSysops.piInstallPlan);
  assert.equal(attach.createLocalKeeper, attachLocalMode.createLocalKeeper);

  // Ship every runtime helper. The full-checkout installer, unlike the
  // standalone device, also needs the relay, npm and UI build machinery.
  const pushSh = fs.readFileSync(path.join(REPO, "deploy", "linux", "push.sh"), "utf8");
  const libFiles = fs.readdirSync(path.join(REPO, "deploy", "lib")).filter((f) => f.endsWith(".cjs")).sort();
  assert.ok(libFiles.length >= 6);
  for (const runtimeFile of ["relay/access.js", "relay/readiness.js", "relay/protocol.json", "deploy/run-pi-hidden.cjs", "deploy/lib/config-io.cjs", "deploy/lib/sync-profile.cjs", "deploy/lib/diagnostic-text.cjs"]) assert.ok(pushSh.includes(runtimeFile));
  const installerOnly = new Set([
    "personal-config.cjs", "personal-diagnostics.cjs", "personal-folders.cjs", "personal-move.cjs", "personal-network.cjs", "personal-runtime.cjs", "personal-web.cjs", "web-releases.cjs",
  ]);
  for (const file of libFiles) {
    if (installerOnly.has(file)) continue;
    assert.ok(pushSh.includes(`deploy/lib/${file}`), `push.sh kit_files must include deploy/lib/${file}`);
  }
});

test("update_components: nested deploy/lib merge, backup, and rollback clean up added files & dirs", (t) => {
  const dir = mkTmp(t, "pi-comp-nested-");
  const kit = path.join(dir, "kit");
  fs.mkdirSync(path.join(kit, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true });
  fs.writeFileSync(path.join(kit, "deploy", "attach.cjs"), "OLD_ATTACH\n");
  fs.writeFileSync(path.join(kit, "deploy", "local-only.txt"), "KEEP_ME\n");
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "OLD_EXT\n");

  const extracted = path.join(dir, "extracted");
  fs.mkdirSync(path.join(extracted, "deploy", "lib", "nested"), { recursive: true });
  fs.mkdirSync(path.join(extracted, "extension"), { recursive: true });
  fs.writeFileSync(path.join(extracted, "deploy", "attach.cjs"), "NEW_ATTACH\n");
  fs.writeFileSync(path.join(extracted, "deploy", "lib", "config-bridge.cjs"), "NEW_BRIDGE\n");
  fs.writeFileSync(path.join(extracted, "deploy", "lib", "nested", "extra.cjs"), "NEW_EXTRA\n");
  fs.writeFileSync(path.join(extracted, "extension", "pi-remote-sync.ts"), "NEW_EXT\n");

  const ctl = new attach.AttachController({
    platform: "darwin",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-nested",
    attachFile: path.join(dir, "agent", "remote-attach.json"),
    deployRoot: kit,
    status: false,
    exit: () => {},
    writeOut: () => {},
  });

  // Case 1: old install had NO deploy/lib/ -> install adds it, rollback removes files AND empty dirs
  const backup1 = ctl.backupComponentFiles();
  ctl.installComponentFiles(extracted);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "NEW_ATTACH\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "config-bridge.cjs"), "utf8"), "NEW_BRIDGE\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "nested", "extra.cjs"), "utf8"), "NEW_EXTRA\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "local-only.txt"), "utf8"), "KEEP_ME\n");

  ctl.restoreComponentBackup(backup1);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "attach.cjs"), "utf8"), "OLD_ATTACH\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "local-only.txt"), "utf8"), "KEEP_ME\n");
  assert.equal(fs.readFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "utf8"), "OLD_EXT\n");
  assert.equal(fs.existsSync(path.join(kit, "deploy", "lib")), false, "newly created deploy/lib/ must be pruned on rollback");

  // Case 2: old install ALREADY had deploy/lib/ -> overwrite + new file -> rollback restores old and keeps pre-existing dir
  fs.mkdirSync(path.join(kit, "deploy", "lib"), { recursive: true });
  fs.writeFileSync(path.join(kit, "deploy", "lib", "config-bridge.cjs"), "OLD_BRIDGE\n");
  fs.writeFileSync(path.join(kit, "deploy", "lib", "user-keep.cjs"), "USER_KEEP\n");

  const backup2 = ctl.backupComponentFiles();
  ctl.installComponentFiles(extracted);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "config-bridge.cjs"), "utf8"), "NEW_BRIDGE\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "user-keep.cjs"), "utf8"), "USER_KEEP\n");

  ctl.restoreComponentBackup(backup2);
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "config-bridge.cjs"), "utf8"), "OLD_BRIDGE\n");
  assert.equal(fs.readFileSync(path.join(kit, "deploy", "lib", "user-keep.cjs"), "utf8"), "USER_KEEP\n");
  assert.equal(fs.existsSync(path.join(kit, "deploy", "lib", "nested")), false, "new nested subdir pruned");
});

/* ==================== 2. Direct unit tests of deploy/lib/config-bridge.cjs ==================== */

test("config-bridge: settings patch write, nested fields, nullable deletion, redaction, and validation", (t) => {
  const agentDir = mkTmp(t, "pi-cfg-settings-");

  const res = configBridge.attachWriteSettingsPatch(agentDir, {
    steeringMode: "all",
    hideThinkingBlock: true,
    defaultThinkingLevel: "high",
    defaultProvider: "openai",
    defaultModel: "gpt-5",
    compaction: { enabled: true, reserveTokens: 2048 },
    "images.autoResize": false,
    enabledModels: ["openai/gpt-5", "openai/gpt-5"],
  });
  assert.equal(res.applied.steeringMode, "all");
  assert.deepEqual(res.applied.enabledModels, ["openai/gpt-5"]);
  assert.equal(res.applied["compaction.reserveTokens"], 2048);

  const settingsFile = path.join(agentDir, "settings.json");
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  }
  const saved = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.equal(saved.defaultProvider, "openai");
  assert.equal(saved.defaultModel, "gpt-5");
  assert.equal(saved.compaction.enabled, true);
  assert.equal(saved.compaction.reserveTokens, 2048);
  assert.equal(saved.images.autoResize, false);

  // Nullable field reset removes key
  configBridge.attachWriteSettingsPatch(agentDir, { patch: { enabledModels: null, defaultThinkingLevel: null } });
  const afterReset = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  assert.equal("enabledModels" in afterReset, false);
  assert.equal("defaultThinkingLevel" in afterReset, false);

  // Validation errors throw AttachCommandError with bad_args
  assert.throws(
    () => configBridge.attachWriteSettingsPatch(agentDir, { defaultModel: "only-model" }),
    (err) => err instanceof configBridge.AttachCommandError && err.code === "bad_args",
  );
  assert.throws(
    () => configBridge.attachWriteSettingsPatch(agentDir, { unknownField: 1 }),
    (err) => err instanceof configBridge.AttachCommandError && err.code === "bad_args",
  );
  assert.throws(
    () => configBridge.attachSafeId("__proto__", "id"),
    (err) => err instanceof configBridge.AttachCommandError && err.code === "bad_args",
  );

  // Deep redaction masks sensitive keys and URL query strings
  const redacted = configBridge.attachRedactDeep({
    apiKey: "sk-secret-1234",
    nested: { authorization: "Bearer xyz", safe: "ok" },
  });
  assert.equal(redacted.apiKey, "***");
  assert.equal(redacted.nested.authorization, "***");
  assert.equal(redacted.nested.safe, "ok");
  assert.equal(configBridge.attachRedactUrl("https://mcp.example.com/sse?token=secret"), "https://mcp.example.com/sse");
});

test("config-bridge: models, provider auth, fallback catalogs, MCP CRUD, and prevent-sleep pref", (t) => {
  const agentDir = mkTmp(t, "pi-cfg-models-mcp-");

  // 1. Provider + model upsert & read (secret masked)
  configBridge.attachUpsertModelProvider(agentDir, {
    id: "custom-ai",
    name: "Custom AI",
    baseUrl: "https://api.custom.example/v1",
    api: "openai-completions",
    apiKey: "sk-live-secret-9876",
  });
  configBridge.attachUpsertProviderModel(agentDir, {
    provider: "custom-ai",
    model: {
      id: "custom-1",
      name: "Custom 1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 128000,
      maxTokens: 16384,
    },
  });
  // Auth-only provider in auth.json
  configBridge.attachUpsertModelProvider(agentDir, {
    id: "anthropic",
    apiKey: "sk-ant-12345678",
  });

  const cfg = configBridge.attachModelsReadConfig(agentDir);
  const custom = cfg.providers.find((p) => p.id === "custom-ai");
  const anth = cfg.providers.find((p) => p.id === "anthropic");
  assert.ok(custom && anth);
  assert.equal(custom.hasApiKey, true);
  assert.equal(custom.apiKeySource, "models.json");
  assert.match(custom.apiKeyHint, /\*\*\*\*9876/);
  assert.equal(JSON.stringify(cfg).includes("sk-live-secret-9876"), false, "raw API key must never leak");
  assert.equal(anth.inAuthJson, true);
  assert.equal(anth.inModelsJson, false);

  const fallbackModels = configBridge.attachGetAvailableModelsFallback(agentDir);
  assert.equal(fallbackModels.models.length, 1);
  assert.equal(fallbackModels.available.length, 1);
  assert.equal(fallbackModels.available[0].id, "custom-1");
  assert.ok(fallbackModels.available[0].thinkingLevels.includes("high"));

  const fallbackAuth = configBridge.attachGetProviderAuthFallback(agentDir);
  assert.equal(fallbackAuth.providers.length, 2);
  assert.equal(fallbackAuth.providers.every((p) => p.configured === true), true);

  // Delete model & provider
  assert.equal(configBridge.attachDeleteProviderModel(agentDir, { provider: "custom-ai", modelId: "custom-1" }).deleted, true);
  assert.equal(configBridge.attachDeleteModelProvider(agentDir, { id: "custom-ai" }).deleted, true);
  assert.equal(configBridge.attachModelsReadConfig(agentDir).providers.some((p) => p.id === "custom-ai"), false);

  // 2. MCP CRUD + query-string redaction
  configBridge.attachUpsertMcpServer(agentDir, {
    name: "local-fs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem"],
    env: { SECRET_TOKEN: "hidden-val" },
  });
  configBridge.attachUpsertMcpServer(agentDir, {
    name: "remote-sse",
    transport: "sse",
    url: "https://remote.example/mcp?key=supersecret",
    headers: { Authorization: "Bearer secret" },
    exposure: "direct",
  });
  const mcpList = configBridge.attachMcpReadConfigList(agentDir);
  assert.equal(mcpList.length, 2);
  const sse = mcpList.find((m) => m.name === "remote-sse");
  assert.equal(sse.url, "https://remote.example/mcp");
  assert.equal(sse.hasUrlQuery, true);
  assert.deepEqual(sse.headerKeys, ["Authorization"]);
  assert.equal(JSON.stringify(mcpList).includes("supersecret"), false);
  assert.equal(JSON.stringify(mcpList).includes("hidden-val"), false);

  configBridge.attachToggleMcpServer(agentDir, { name: "local-fs", enabled: false });
  assert.equal(configBridge.attachMcpReadConfigList(agentDir).find((m) => m.name === "local-fs").enabled, false);
  assert.equal(configBridge.attachDeleteMcpServer(agentDir, { name: "local-fs" }).deleted, true);
  assert.equal(configBridge.attachMcpReadConfigList(agentDir).length, 1);

  // 3. Prevent-sleep preference
  assert.equal(configBridge.readPreventSleepPref(agentDir), null);
  assert.equal(configBridge.writePreventSleepPref(agentDir, false), true);
  assert.deepEqual(configBridge.readPreventSleepPref(agentDir), { enabled: false });
  assert.equal(configBridge.writePreventSleepPref(agentDir, true), true);
  assert.deepEqual(configBridge.readPreventSleepPref(agentDir), { enabled: true });
});

/* ==================== 3. macOS launchd install-agent / uninstall-agent ==================== */

function makeDarwinSandbox(t, { withSpecialChars = false } = {}) {
  const base = mkTmp(t, "pi-launchd-");
  const root = withSpecialChars ? path.join(base, "my & <kit> 'dir'") : base;
  const home = path.join(root, "home");
  const kit = path.join(root, "kit");
  const launchAgentsDir = path.join(home, "Library", "LaunchAgents");
  const agentLogDir = path.join(home, ".pi", "agent", "logs");
  fs.mkdirSync(path.join(kit, "deploy", "darwin"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(kit, "deploy", "darwin", "device.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // Fake nvm bin so PATH builder picks it up
  const nvmBin = path.join(home, ".nvm", "versions", "node", "v22.20.0", "bin");
  fs.mkdirSync(nvmBin, { recursive: true });
  return { root, home, kit, launchAgentsDir, agentLogDir, envPath: path.join(kit, ".env"), nvmBin };
}

function writePairedEnv(envPath, { keyMode = false } = {}) {
  const lines = [
    "PI_REMOTE_RELAY=ws://127.0.0.1:7001",
    "PI_REMOTE_DEVICE_ID=dev-launchd-1",
    keyMode ? "" : "PI_REMOTE_DEVICE_TOKEN=tok-launchd-abc",
  ].filter(Boolean);
  fs.writeFileSync(envPath, lines.join("\n") + "\n", { mode: 0o600 });
  if (keyMode) {
    const keys = attachKeys.generateDeviceKeys("dev-launchd-1");
    attachKeys.writeDeviceKeyFile(attachKeys.deviceKeyFilePath(envPath), keys);
  }
}

function makeDarwinCtx(box, extra = {}) {
  const out = [];
  const err = [];
  const launchctlCalls = [];
  const runCmd = extra.runCmd || ((cmd, argv) => {
    launchctlCalls.push({ cmd, argv: argv.slice() });
    if (extra.onLaunchctl) return extra.onLaunchctl(cmd, argv);
    return { status: 0, stdout: "", stderr: "" };
  });
  const ctx = darwinDevice.makeContext({
    kit: box.kit,
    home: box.home,
    launchAgentsDir: box.launchAgentsDir,
    agentLogDir: box.agentLogDir,
    platform: extra.platform || "darwin",
    uid: extra.uid !== undefined ? extra.uid : 501,
    user: "alice",
    env: { HOME: box.home, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", ...(extra.env || {}) },
    tmux: extra.tmux || ((argv) => (argv[0] === "-V" ? { status: 0, stdout: "tmux 3.4\n" } : { status: 0, stdout: "" })),
    ...(extra.useSpawnSync ? { spawnSync: runCmd } : { runCmd }),
    out: (line) => out.push(String(line)),
    err: (line) => err.push(String(line)),
    ...extra.opts,
  });
  return { ctx, out, err, text: () => out.join("\n"), errText: () => err.join("\n"), launchctlCalls };
}

test("darwin launchd helpers: launchAgentPath and buildLaunchAgentPlist with XML escaping", { skip: process.platform === "win32" }, (t) => {
  const box = makeDarwinSandbox(t, { withSpecialChars: true });

  // Path helper: default label, custom label, context override, invalid label rejection
  assert.equal(
    darwinDevice.launchAgentPath(box.home),
    path.join(box.home, "Library", "LaunchAgents", "com.pi-remote.attach.plist"),
  );
  assert.equal(
    darwinDevice.launchAgentPath(box.home, "com.example.custom_1"),
    path.join(box.home, "Library", "LaunchAgents", "com.example.custom_1.plist"),
  );
  assert.throws(() => darwinDevice.launchAgentPath(box.home, "../escape"), /--label/);
  assert.throws(() => darwinDevice.launchAgentPath(box.home, "bad/label"), /--label/);

  const xml = darwinDevice.buildLaunchAgentPlist({
    label: "com.pi-remote.attach",
    deviceSh: path.join(box.kit, "deploy", "darwin", "device.sh"),
    kit: box.kit,
    hours: 48,
    home: box.home,
    env: { HOME: box.home, LANG: "en_US.UTF-8" },
    nodeBin: "/opt/custom/node/bin/node",
  });

  // Valid plist header & required keys
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<key>Label<\/key>\s*<string>com\.pi-remote\.attach<\/string>/);
  assert.match(xml, /<key>RunAtLoad<\/key>\s*<true\/>/);
  assert.doesNotMatch(xml, /<key>KeepAlive<\/key>/, "device.sh up spawns detached tmux and exits 0; KeepAlive must not be set");
  assert.match(xml, /<string>\/bin\/sh<\/string>/);
  assert.match(xml, /<string>up<\/string>/);
  assert.ok(xml.includes("PI_REMOTE_LOGIN_START"));
  assert.doesNotMatch(xml, /--max-hours|--hours/);
  assert.doesNotMatch(darwinDevice.buildLaunchAgentPlist({ hours: 0 }), /--max-hours|--hours/);

  // PATH contains Homebrew, nvm, current node dir, and /usr/bin
  assert.match(xml, /\/opt\/homebrew\/bin/);
  assert.match(xml, /\/usr\/local\/bin/);
  assert.match(xml, /\/usr\/bin/);
  assert.match(xml, /\/opt\/custom\/node\/bin/);
  assert.match(xml, /v22\.20\.0\/bin/);

  // Logs placed under ~/.pi/agent/logs/
  assert.match(xml, /<key>StandardOutPath<\/key>\s*<string>[^<]*\.pi\/agent\/logs\/com\.pi-remote\.attach\.out\.log<\/string>/);
  assert.match(xml, /<key>StandardErrorPath<\/key>\s*<string>[^<]*\.pi\/agent\/logs\/com\.pi-remote\.attach\.err\.log<\/string>/);

  // Special XML chars (&, <, >, ') properly escaped, never raw in values
  assert.ok(xml.includes("my &amp; &lt;kit&gt; &apos;dir&apos;"), "special chars in path must be XML-escaped");
  assert.equal(xml.includes("my & <kit>"), false, "unescaped & or < must never appear in plist XML");

  // On macOS, verify the generated XML actually passes Apple's plutil -lint!
  if (process.platform === "darwin" && fs.existsSync("/usr/bin/plutil")) {
    const tmpPlist = path.join(box.root, "lint-check.plist");
    fs.writeFileSync(tmpPlist, xml, "utf8");
    const lint = spawnSync("/usr/bin/plutil", ["-lint", tmpPlist], { encoding: "utf8" });
    assert.equal(lint.status, 0, `plutil -lint failed: ${lint.stdout} ${lint.stderr}`);
  }
});

test("darwin install-agent: guards (root, missing .env, unpaired, missing tmux, bad args) never write plist or call launchctl", async (t) => {
  const box = makeDarwinSandbox(t);

  // 1. Root rejected
  const rootRun = makeDarwinCtx(box, { uid: 0 });
  assert.equal(await darwinDevice.main(["install-agent"], rootRun.ctx), 2);
  assert.match(rootRun.errText(), /Do not run pi as root/);
  assert.equal(rootRun.launchctlCalls.length, 0);

  // 2. Missing .env rejected
  const noEnv = makeDarwinCtx(box);
  assert.equal(await darwinDevice.main(["install-agent"], noEnv.ctx), 1);
  assert.match(noEnv.errText(), /Missing .*\.env/);
  assert.equal(noEnv.launchctlCalls.length, 0);

  // 3. Unpaired .env rejected
  fs.writeFileSync(box.envPath, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\n", { mode: 0o600 });
  const unpaired = makeDarwinCtx(box);
  assert.equal(await darwinDevice.main(["install-agent"], unpaired.ctx), 1);
  assert.match(unpaired.errText(), /Not paired yet/);
  assert.equal(unpaired.launchctlCalls.length, 0);

  // 4. Missing tmux rejected
  writePairedEnv(box.envPath);
  const noTmux = makeDarwinCtx(box, { tmux: () => ({ status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) }) });
  assert.equal(await darwinDevice.main(["install-agent"], noTmux.ctx), 1);
  assert.match(noTmux.errText(), /brew install tmux/);
  assert.equal(noTmux.launchctlCalls.length, 0);

  // 5. Invalid --hours / --label rejected with exit code 2
  const badHours = makeDarwinCtx(box);
  assert.equal(await darwinDevice.main(["install-agent", "--hours", "bad"], badHours.ctx), 2);
  const badLabel = makeDarwinCtx(box);
  assert.equal(await darwinDevice.main(["install-agent", "--label", "../bad"], badLabel.ctx), 2);

  assert.equal(fs.existsSync(box.launchAgentsDir), false, "no plist directory should be created when guards reject");
});

test("darwin install-agent & uninstall-agent: launchctl bootout -> bootstrap order, key-mode auth, and idempotent cleanup", async (t) => {
  const box = makeDarwinSandbox(t);
  writePairedEnv(box.envPath, { keyMode: true });

  // Install with custom label & hours via context.runCmd; bootout returns 3 (not loaded) which is ignored
  const install = makeDarwinCtx(box, {
    onLaunchctl: (_cmd, argv) => {
      if (argv[0] === "bootout") return { status: 3, stderr: "Boot-out failed: 3: No such process" };
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const code = await darwinDevice.main(["install-agent", "--hours", "72", "--label", "com.pi-remote.test"], install.ctx);
  assert.equal(code, 0, install.errText());

  const expectedPlist = path.join(box.launchAgentsDir, "com.pi-remote.test.plist");
  assert.equal(fs.existsSync(expectedPlist), true, "plist must be written in isolated temp LaunchAgents dir");
  assert.equal(fs.existsSync(box.agentLogDir), true, "log dir must be created");

  const plistContent = fs.readFileSync(expectedPlist, "utf8");
  assert.match(plistContent, /<string>com\.pi-remote\.test<\/string>/);
  assert.doesNotMatch(plistContent, /--max-hours|--hours/);

  // Verify exact launchctl invocation order: bootout first, then bootstrap!
  assert.deepEqual(install.launchctlCalls, [
    { cmd: "launchctl", argv: ["bootout", "gui/501/com.pi-remote.test"] },
    { cmd: "launchctl", argv: ["bootstrap", "gui/501", expectedPlist] },
  ]);
  assert.match(install.text(), /Installed and enabled macOS LaunchAgent: com\.pi-remote\.test/);

  // Also verify injection via context.spawnSync + bootstrap failure reporting
  const failBoot = makeDarwinCtx(box, {
    useSpawnSync: true,
    onLaunchctl: (_cmd, argv) => (argv[0] === "bootstrap" ? { status: 5, stderr: "Bootstrap failed: 5: Input/output error" } : { status: 0 }),
  });
  assert.equal(await darwinDevice.main(["install-agent", "--label", "com.pi-remote.test"], failBoot.ctx), 1);
  assert.match(failBoot.errText(), /launchctl bootstrap failed/);

  // Uninstall removes plist and calls bootout
  const uninstall = makeDarwinCtx(box, {
    useSpawnSync: true,
    onLaunchctl: () => ({ status: 0 }),
  });
  assert.equal(await darwinDevice.main(["uninstall-agent", "--label", "com.pi-remote.test"], uninstall.ctx), 0);
  assert.deepEqual(uninstall.launchctlCalls, [
    { cmd: "launchctl", argv: ["bootout", "gui/501/com.pi-remote.test"] },
  ]);
  assert.equal(fs.existsSync(expectedPlist), false, "plist must be removed on uninstall");
  assert.match(uninstall.text(), /Uninstalled macOS LaunchAgent: com\.pi-remote\.test/);

  // Second uninstall is idempotent even when launchctl bootout reports not-loaded error
  const uninstallAgain = makeDarwinCtx(box, {
    onLaunchctl: () => ({ status: 113, stderr: "Could not find specified service" }),
  });
  assert.equal(await darwinDevice.main(["uninstall-agent", "--label", "com.pi-remote.test"], uninstallAgain.ctx), 0);
  assert.match(uninstallAgain.text(), /not installed/);

  // Help documents install-agent and uninstall-agent
  const helpRun = makeDarwinCtx(box);
  assert.equal(await darwinDevice.main(["help"], helpRun.ctx), 0);
  assert.match(helpRun.text(), /device\.sh install-agent/);
  assert.match(helpRun.text(), /device\.sh uninstall-agent/);
});
