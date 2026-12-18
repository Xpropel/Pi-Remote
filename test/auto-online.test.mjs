import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const { createJiti } = require("jiti");
const jiti = createJiti(import.meta.url, { moduleCache: false });
const ext = jiti(path.join(ROOT, "extension", "pi-remote-sync.ts"));

const WebSocket = require("ws");
const { startRelay } = require(path.join(ROOT, "relay", "server.js"));
const attachMod = require(path.join(ROOT, "deploy", "attach.cjs"));
const attachEnvMod = require(path.join(ROOT, "deploy", "lib", "attach-env.cjs"));

function tmpDir(prefix = "pi-auto-online-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function wsClient(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  ws.on("message", (buf) => {
    const msg = JSON.parse(buf.toString());
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      msg.__taken = true;
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(msg);
      break;
    }
  });
  return {
    ws,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    wait(pred, ms = 8000, label = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) {
        hit.__taken = true;
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          resolve,
          timer: setTimeout(() => {
            waiters.splice(waiters.indexOf(w), 1);
            reject(new Error(`Timeout waiting for ${label}; saw: ${frames.map((f) => f.type).join(",")}`));
          }, ms),
        };
        waiters.push(w);
      });
    },
    close() {
      try { ws.terminate(); } catch {}
    },
  };
}

test("writeAutoProfile writes 0600 profile and preserves explicit autoAttach:false opt-out", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const agentDir = path.join(dir, "agent");
  const envFile = path.join(dir, ".env");
  const attachScript = path.join(dir, "deploy", "attach.cjs");

  const first = attachEnvMod.writeAutoProfile({
    rootDir: dir,
    envFile,
    attachScript,
    env: { PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(first.path, path.join(agentDir, "pi-remote.json"));
  assert.equal(first.profile.autoAttach, true);
  assert.equal(first.profile.envFile, envFile);
  assert.equal(first.profile.attachScript, attachScript);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
  }

  // User opts out via pi-remote.json -> subsequent re-sync must preserve autoAttach: false
  const optedOut = { ...first.profile, autoAttach: false };
  fs.writeFileSync(first.path, JSON.stringify(optedOut, null, 2) + "\n", "utf8");
  const second = attachEnvMod.writeAutoProfile({
    rootDir: dir,
    envFile,
    attachScript,
    env: { PI_CODING_AGENT_DIR: agentDir },
  });
  assert.equal(second.profile.autoAttach, false);
});

test("hydrateAutoEnv loads missing PI_REMOTE_* keys from pi-remote.json -> .env without clobbering explicit env", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const agentDir = path.join(dir, "agent");
  const envFile = path.join(dir, ".env");
  const keyFile = path.join(dir, "pi-remote-device.key.json");
  const attachScript = path.join(dir, "deploy", "attach.cjs");
  fs.mkdirSync(path.dirname(attachScript), { recursive: true });
  fs.writeFileSync(attachScript, "// stub\n", "utf8");
  fs.writeFileSync(keyFile, JSON.stringify({ version: 1 }), "utf8");
  fs.writeFileSync(
    envFile,
    [
      "# comment",
      'PI_REMOTE_RELAY="ws://203.0.113.10:7001"',
      "PI_REMOTE_TOKEN=secret-local-token-123456",
      "PI_REMOTE_DEVICE_ID=dev-win-001",
      "PI_REMOTE_DEVICE_NAME='Windows PC'",
      "UNRELATED_KEY=should-not-load",
    ].join("\n"),
    "utf8",
  );
  attachEnvMod.writeAutoProfile({
    rootDir: dir,
    envFile,
    attachScript,
    env: { PI_CODING_AGENT_DIR: agentDir },
  });

  // Plain `pi` invocation: only PI_CODING_AGENT_DIR and an overridden device name in env
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_REMOTE_DEVICE_NAME: "Explicit Name" };
  const profile = ext.hydrateAutoEnv(env, { home: dir });
  assert.equal(profile.hydrated, true);
  assert.equal(profile.autoAttach, true);
  assert.equal(profile.envFile, envFile);
  assert.equal(profile.attachScript, attachScript);
  assert.equal(env.PI_REMOTE_RELAY, "ws://203.0.113.10:7001");
  assert.equal(env.PI_REMOTE_TOKEN, "secret-local-token-123456");
  assert.equal(env.PI_REMOTE_DEVICE_ID, "dev-win-001");
  assert.equal(env.PI_REMOTE_DEVICE_NAME, "Explicit Name", "existing process.env must win");
  assert.equal(env.PI_REMOTE_DEVICE_KEY_FILE, keyFile, "sibling device key file should be discovered automatically");
  assert.equal("UNRELATED_KEY" in env, false, "non-PI_REMOTE_* keys must never be loaded");
});

test("hydrateAutoEnv respects PI_REMOTE_NO_AUTO_ENV=1, PI_REMOTE_AUTO_ATTACH=0, and isolated PI_REMOTE_ATTACH_FILE", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const agentDir = path.join(dir, "agent");
  const envFile = path.join(dir, ".env");
  const attachScript = path.join(dir, "deploy", "attach.cjs");
  fs.mkdirSync(path.dirname(attachScript), { recursive: true });
  fs.writeFileSync(attachScript, "// stub\n", "utf8");
  fs.writeFileSync(envFile, "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_TOKEN=tok-1234567890123456\n", "utf8");
  attachEnvMod.writeAutoProfile({
    rootDir: dir,
    envFile,
    attachScript,
    env: { PI_CODING_AGENT_DIR: agentDir },
  });

  // 1) Explicit PI_REMOTE_NO_AUTO_ENV=1 disables hydration
  const disabledEnv = { PI_CODING_AGENT_DIR: agentDir, PI_REMOTE_NO_AUTO_ENV: "1" };
  const r1 = ext.hydrateAutoEnv(disabledEnv, { home: dir });
  assert.equal(r1.hydrated, false);
  assert.equal(r1.autoAttach, false);
  assert.equal(disabledEnv.PI_REMOTE_TOKEN, undefined);

  // 2) Isolated PI_REMOTE_ATTACH_FILE skips global profile lookup unless PI_REMOTE_AUTO_ATTACH=1
  const isolatedEnv = { PI_CODING_AGENT_DIR: agentDir, PI_REMOTE_ATTACH_FILE: path.join(dir, "isolated.json") };
  const r2 = ext.hydrateAutoEnv(isolatedEnv, { home: dir });
  assert.equal(r2.hydrated, false);
  assert.equal(r2.autoAttach, false);

  // 3) PI_REMOTE_AUTO_ATTACH=0 in .env hydrates env vars but disables silent background attach
  fs.appendFileSync(envFile, "PI_REMOTE_AUTO_ATTACH=0\n", "utf8");
  const optOutEnv = { PI_CODING_AGENT_DIR: agentDir };
  const r3 = ext.hydrateAutoEnv(optOutEnv, { home: dir });
  assert.equal(r3.hydrated, true);
  assert.equal(r3.autoAttach, false);
});

test("maybeSpawnAutoAttach launches detached hidden attach once and deduplicates concurrent locks", (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const attachFile = path.join(dir, "remote-attach.json");
  const envFile = path.join(dir, ".env");
  const attachScript = path.join(dir, "attach.cjs");
  fs.writeFileSync(envFile, "PI_REMOTE_DEVICE_ID=dev-1\n", "utf8");
  fs.writeFileSync(attachScript, "// stub\n", "utf8");

  const calls = [];
  const fakeSpawn = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    return { pid: 42424, unref() {} };
  };

  const profile = {
    hydrated: true,
    source: "pi-remote.json",
    profilePath: path.join(dir, "pi-remote.json"),
    rootDir: dir,
    envFile,
    attachScript,
    autoAttach: true,
  };
  const env = { PI_REMOTE_ATTACH_FILE: attachFile, PI_REMOTE_DEVICE_ID: "dev-1" };

  const first = ext.maybeSpawnAutoAttach({
    profile,
    env,
    cwd: dir,
    now: 1000,
    spawnImpl: fakeSpawn,
    alive: () => true,
  });
  assert.equal(first.spawned, true);
  assert.equal(first.pid, 42424);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [attachScript, "--env", envFile, "--allow-remote", "--auto-background", "--project", dir]);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.stdio, "ignore");

  // Second concurrent pi launch within lock window must not spawn a duplicate attach
  const second = ext.maybeSpawnAutoAttach({
    profile,
    env,
    cwd: dir,
    now: 2000,
    spawnImpl: fakeSpawn,
    alive: () => true,
  });
  assert.equal(second.spawned, false);
  assert.equal(second.reason, "locked");
  assert.equal(calls.length, 1);
});

test("parseArgs parses --auto-background, --status, --stop, and --project", () => {
  const parsed = attachMod.parseArgs(["--env", "/tmp/a.env", "--allow-remote", "--auto-background", "--project", "/tmp/work"]);
  assert.equal(parsed.autoBackground, true);
  assert.equal(parsed.allowRemote, true);
  assert.deepEqual(parsed.extraProjects, ["/tmp/work"]);
  assert.deepEqual(parsed.dirs, [], "--project must not populate dirs (must not spawn duplicate pi terminals)");

  assert.equal(attachMod.parseArgs(["--status"]).status, true);
  assert.equal(attachMod.parseArgs(["--stop"]).stop, true);
});

test("E2E: plain pi profile auto-spawns attach --auto-background, brings device & room online, deduplicates second attach, and --stop cleans up", async (t) => {
  const dir = tmpDir("pi-auto-e2e-");
  const relayData = path.join(dir, "relay-data");
  const agentDir = path.join(dir, "agent");
  const attachFile = path.join(agentDir, "remote-attach.json");
  const envFile = path.join(dir, ".env");
  const projectDir = path.join(dir, "my-win-app");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const LOCAL_TOKEN = "auto-e2e-local-token-123456";
  const VIEWER_TOKEN = "auto-e2e-viewer-token-123456";
  const ADMIN_TOKEN = "auto-e2e-admin-token-123456";
  const DEV_ID = "dev-auto-e2e-001";

  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: relayData,
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    perMessageDeflate: false,
    flushIntervalMs: 10,
  });
  let spawnedPid = null;
  t.after(async () => {
    if (spawnedPid) {
      try { process.kill(spawnedPid, "SIGTERM"); } catch {}
    }
    try {
      const st = JSON.parse(fs.readFileSync(attachFile, "utf8"));
      if (st && st.pid) try { process.kill(Number(st.pid), "SIGTERM"); } catch {}
    } catch {}
    await relay.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Write .env WITHOUT PI_REMOTE_DEVICE_ID first? Here set explicit DEV_ID + PI_REMOTE_ATTACH_FILE in .env
  fs.writeFileSync(
    envFile,
    [
      `PI_REMOTE_RELAY=ws://127.0.0.1:${relay.localPort}`,
      `PI_REMOTE_TOKEN=${LOCAL_TOKEN}`,
      `PI_REMOTE_DEVICE_ID=${DEV_ID}`,
      `PI_REMOTE_DEVICE_NAME=AutoTestPC`,
      `PI_REMOTE_ATTACH_FILE=${attachFile}`,
      `PI_REMOTE_PROJECTS=${projectDir}`,
      `PI_REMOTE_KEEP_AWAKE=0`,
    ].join("\n") + "\n",
    { encoding: "utf8", mode: 0o600 },
  );

  // Simulate what sync-extension writes into ~/.pi/agent/pi-remote.json
  attachEnvMod.writeAutoProfile({
    rootDir: ROOT,
    envFile,
    attachScript: path.join(ROOT, "deploy", "attach.cjs"),
    env: { PI_CODING_AGENT_DIR: agentDir },
  });

  // Connect viewer first to observe device coming online automatically
  const viewer = wsClient(relay.viewerPort);
  t.after(() => viewer.close());
  await viewer.opened;
  viewer.send({ type: "auth", role: "viewer", proto: 4, caps: ["err.v4"], token: VIEWER_TOKEN });
  const authRes = await viewer.wait((f) => f.type === "auth_result");
  assert.equal(authRes.ok, true);

  // Simulate plain `pi`: clean env with ONLY PI_CODING_AGENT_DIR (no PI_REMOTE_* vars at all!)
  const simulatedPiEnv = { PI_CODING_AGENT_DIR: agentDir, PATH: process.env.PATH || "" };
  const profile = ext.hydrateAutoEnv(simulatedPiEnv, { home: dir });
  assert.equal(profile.hydrated, true);
  assert.equal(profile.autoAttach, true);
  assert.equal(simulatedPiEnv.PI_REMOTE_DEVICE_ID, DEV_ID);

  // Trigger silent background attach spawn just like Bridge.evaluateGate does when window is closed
  const spawned = ext.maybeSpawnAutoAttach({
    profile,
    env: simulatedPiEnv,
    cwd: projectDir,
  });
  assert.equal(spawned.spawned, true);
  spawnedPid = spawned.pid;

  // Verify the remote viewer automatically sees the device come ONLINE!
  const onlineList = await viewer.wait(
    (f) => f.type === "room_list" && (f.devices || []).some((d) => d.id === DEV_ID && d.online === true && d.name === "AutoTestPC"),
    10_000,
    "device online room_list",
  );
  assert.ok(onlineList.devices.some((d) => d.id === DEV_ID && d.online === true));

  // Verify remote-attach.json has mode: "auto-background" and valid live PID
  const info = attachEnvMod.inspectAttachWindow(attachFile);
  assert.equal(info.running, true);
  assert.equal(info.state.mode, "auto-background");
  assert.equal(info.state.deviceId, DEV_ID);

  // Verify a second --auto-background invocation exits 0 cleanly without replacing the live window
  const dupRun = spawnSync(
    process.execPath,
    [path.join(ROOT, "deploy", "attach.cjs"), "--env", envFile, "--allow-remote", "--auto-background"],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8", timeout: 8000 },
  );
  assert.equal(dupRun.status, 0);
  const infoAfterDup = attachEnvMod.inspectAttachWindow(attachFile);
  assert.equal(infoAfterDup.state.pid, info.state.pid, "duplicate --auto-background must not replace live attach");

  // Verify --status reports running
  const statusRun = spawnSync(
    process.execPath,
    [path.join(ROOT, "deploy", "attach.cjs"), "--env", envFile, "--status"],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8", timeout: 8000 },
  );
  assert.equal(statusRun.status, 0);
  assert.match(statusRun.stdout, /auto-background/);

  // Verify --stop cleanly stops the background attach and device goes offline
  const stopRun = spawnSync(
    process.execPath,
    [path.join(ROOT, "deploy", "attach.cjs"), "--env", envFile, "--stop"],
    { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8", timeout: 8000 },
  );
  assert.equal(stopRun.status, 0);
  await viewer.wait(
    (f) => f.type === "room_list" && (f.devices || []).some((d) => d.id === DEV_ID && d.online === false),
    8000,
    "device offline after --stop",
  );
});
