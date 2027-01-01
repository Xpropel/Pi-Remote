import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { assembleExtension, MANIFEST, AUTO_GEN_BANNER } from "../scripts/build-extension.mjs";

const REPO = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ext-mod-e2ee-"));
const LOG_PATH = path.join(TMP, "ext.log");
process.env.PI_REMOTE_LOG = LOG_PATH;
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json");
process.env.PI_REMOTE_TOKEN = "";

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(path.join(REPO, "extension", "pi-remote-sync.ts"));

function waitFor(pred, timeoutMs = 4000, label = "condition") {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        const v = pred();
        if (v) return resolve(v);
      } catch (e) {
        return reject(e);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${label}`));
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function makeDeviceKey(accountId = "admin") {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ack = crypto.randomBytes(32);
  const signPub = sign.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const signPriv = sign.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const boxPub = box.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const boxPriv = box.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const keyFile = path.join(TMP, `devkey-${crypto.randomBytes(4).toString("hex")}.json`);
  const payload = {
    v: 1,
    deviceId: "dev-e2ee-shell-test",
    createdAt: Date.now(),
    sign: { alg: "ed25519", pub: signPub, priv: signPriv },
    box: { alg: "p256", pub: boxPub, priv: boxPriv },
    contentKeys: { [accountId]: ack.toString("base64") },
  };
  fs.writeFileSync(keyFile, JSON.stringify(payload, null, 2), { mode: 0o600 });
  const parsed = ext.parseDeviceKeyData(payload, keyFile);
  assert.ok(parsed.key, `parseDeviceKeyData failed: ${parsed.error}`);
  return { key: parsed.key, ack, keyFile };
}

function readyEncBridge(roomId) {
  const { key, ack } = makeDeviceKey("admin");
  const bridge = new ext.Bridge();
  const sent = [];
  bridge.ws = {
    bufferedAmount: 0,
    readyState: 1,
    send(s) {
      sent.push(JSON.parse(s));
    },
    close() {},
  };
  bridge.connected = true;
  bridge.authed = true;
  bridge.relayAuth = "key";
  bridge.relayCaps = new Set(["crypto.auth", "crypto.content", "crypto.dialog"]);
  bridge.deviceKey = key;
  bridge.roomId = roomId;
  bridge.confirmedRoom = roomId;
  bridge.cwd = TMP;
  const entry = bridge.ensureRoomKey(roomId);
  assert.ok(entry && Buffer.isBuffer(entry.rck), "ensureRoomKey must mint room key");
  bridge.relayEncRooms.add(roomId);
  return { bridge, sent, roomId, rck: entry.rck, ack };
}

/* ==================== 1. Modular source + deterministic assembler ==================== */

test("scripts/build-extension.mjs --check passes with 0 drift and protocol/sync.cjs --check passes", () => {
  const buildCheck = spawnSync(process.execPath, [path.join(REPO, "scripts", "build-extension.mjs"), "--check"], {
    cwd: REPO,
    encoding: "utf8",
  });
  assert.equal(buildCheck.status, 0, `build-extension --check failed: ${buildCheck.stderr || buildCheck.stdout}`);

  const protoCheck = spawnSync(process.execPath, [path.join(REPO, "protocol", "sync.cjs"), "--check"], {
    cwd: REPO,
    encoding: "utf8",
  });
  assert.equal(protoCheck.status, 0, `protocol/sync.cjs --check failed: ${protoCheck.stderr || protoCheck.stdout}`);

  // Deterministic double-assembly check
  const first = assembleExtension();
  const second = assembleExtension();
  assert.equal(first, second, "assembleExtension must be deterministic");
  const onDisk = fs.readFileSync(path.join(REPO, "extension", "pi-remote-sync.ts"), "utf8");
  assert.equal(onDisk, first, "extension/pi-remote-sync.ts must match assembled output byte-for-byte");
  assert.ok(onDisk.startsWith(AUTO_GEN_BANNER), "must start with auto-generated banner");
  for (const modName of MANIFEST) {
    assert.ok(
      onDisk.includes(`// ================ [source: extension/src/${modName}] ================`),
      `assembled file missing section banner for ${modName}`,
    );
  }
});

test("all extension/src/*.ts modules exist, are cleanly sized (<= 1500 lines), and preserve all exports", async () => {
  const srcDir = path.join(REPO, "extension", "src");
  assert.ok(fs.existsSync(srcDir), "extension/src directory must exist");

  const onDisk = fs
    .readdirSync(srcDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  assert.deepEqual(onDisk, [...MANIFEST].sort(), "MANIFEST must match extension/src/*.ts 1-to-1");

  for (const modName of MANIFEST) {
    const lines = fs.readFileSync(path.join(srcDir, modName), "utf8").split("\n").length - 1;
    assert.ok(lines > 0 && lines <= 1500, `extension/src/${modName} has ${lines} lines (expected 1..1500)`);
  }

  // Importing extension/src/index.ts directly via jiti works and every export is preserved on assembled bundle
  const srcJiti = createJiti(import.meta.url, { interopDefault: false });
  const srcMod = await srcJiti.import(path.join(srcDir, "index.ts"));
  assert.equal(typeof srcMod.default, "function", "src/index.ts must default-export extension factory");
  assert.equal(typeof ext.default, "function", "pi-remote-sync.ts must default-export extension factory");

  const srcExports = Object.keys(srcMod);
  assert.equal("settingsWritePatch" in srcMod, false, "profile changes are owned by attach");
  assert.equal("modelsReadConfig" in srcMod, false, "provider credentials stay on the computer");
  assert.equal("usageScanSnapshot" in srcMod, false, "device usage is owned by attach");
  assert.equal("mcpReadConfigList" in srcMod, false, "saved MCP settings remain on the computer");
  assert.equal(typeof srcMod.Bridge.prototype.cmdGetMcpRuntime, "function");
  for (const key of srcExports) {
    assert.ok(key in ext, `assembled extension/pi-remote-sync.ts missing export "${key}"`);
  }

  // Spot-check critical exports across every domain
  const required = [
    "Bridge",
    "RemoteError",
    "PROTOCOL",
    "CLIENT_CAPS",
    "authFrame",
    "validCid",
    "encryptTextCt",
    "decryptTextCt",
    "sealBody",
    "openBody",
    "projectEvent",
    "buildDialogOpen",
    "approvalGateDecision",
    "modelPreferences",
    "PY_PTY_SCRIPT",
    "buildShellEnv",
    "resolveInteractiveShell",
    "clampShellSize",
  ];
  for (const sym of required) {
    assert.ok(sym in ext && ext[sym] !== undefined, `missing required export: ${sym}`);
  }
});

/* ==================== 2. End-to-End Encrypted PTY Shell (enc: 1) ==================== */

test("E2EE shell: rejects plaintext cmdShellOpen and key_stale/pre-ACK encrypted rooms", () => {
  const { bridge, roomId } = readyEncBridge("room-e2ee-guard");
  try {
    // Plaintext shell_open (no enc: 1) on ready encrypted room -> rejected with exact legacy message
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24 }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted rooms do not support plaintext interactive shell",
    );
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24, enc: 0 }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted rooms do not support plaintext interactive shell",
    );

    // key_stale room without openable RCK (wrap sealed under an unheld ACK) -> even enc: 1 is rejected
    const unheldAck = crypto.randomBytes(32);
    const unheldRck = crypto.randomBytes(32);
    bridge.roomKeyCache.delete(roomId);
    bridge.deviceKey.roomKeys[roomId] = ext.wrapRoomKey(unheldAck, unheldRck);
    bridge.keyStaleRooms.add(roomId);
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24, enc: 1 }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted rooms do not support plaintext interactive shell",
    );

    // Pre-ACK relayEnc room (no usable ACK / contentReady false) -> even enc: 1 is rejected
    bridge.keyStaleRooms.delete(roomId);
    bridge.relayCaps = new Set(["crypto.auth"]);
    bridge.relayEncRooms.add(roomId);
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24, enc: 1 }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted rooms do not support plaintext interactive shell",
    );
  } finally {
    bridge.closeActiveShell("test_cleanup");
    bridge.clearTimers();
  }
});

test("E2EE shell: full encrypted PTY lifecycle (open, sealed output, sealed input, reject plaintext input, sealed bufferEnc reuse, key_stale suppression)", async () => {
  const { bridge, sent, roomId, rck } = readyEncBridge("room-e2ee-live");
  const MARKER = "E2EE_SHELL_SECRET_94721";
  let opened;
  try {
    opened = bridge.cmdShellOpen({ enc: 1, cols: 80, rows: 24 });
    assert.equal(opened.enc, 1, "shell_open reply must advertise enc: 1");
    assert.equal(opened.buffer, "", "shell_open reply must never carry plaintext buffer");
    const coords = { shellId: opened.shellId, inputId: opened.inputId, seq: 1 };
    assert.match(opened.inputId, /^[a-f0-9]{32}$/);
    const initial = JSON.parse(ext.decryptTextCt(rck, opened.bufferEnc));
    assert.deepEqual(initial, { type: "shell.buffer", room: roomId, ...coords, seq: 0, data: "" });
    const input = (data, extra = {}) => ext.encryptTextCt(rck, JSON.stringify({
      type: "shell.input", room: roomId, ...coords, data, ...extra,
    }));
    assert.equal(opened.reused, false);
    assert.equal(bridge.activeShell?.encrypted, true);

    // Plaintext shell_input must be rejected on encrypted shell
    assert.throws(
      () => bridge.cmdShellInput({ shellId: opened.shellId, data: `echo ${MARKER}\n` }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted shell requires encrypted input",
    );

    // Tampered ciphertext must be rejected with bad_args
    assert.throws(
      () => bridge.cmdShellInput({ ...coords, enc: 1, ct: "AAAA" }),
      (e) => e instanceof ext.RemoteError && e.code === "bad_args" && e.message === "Failed to decrypt shell input",
    );

    // Decrypted input > 65536 chars must be rejected with bad_args
    for (const changed of [{ type: "shell.output" }, { room: "elsewhere" }, { seq: 2 },
        { inputId: crypto.randomBytes(16).toString("hex") }, { shellId: "sh_other" }]) {
      assert.throws(() => bridge.cmdShellInput({ ...coords, enc: 1, ct: input("sample", changed) }),
        e => e.code === "bad_args");
    }
    const oversizeCt = input("x".repeat(65537));
    assert.throws(
      () => bridge.cmdShellInput({ ...coords, enc: 1, ct: oversizeCt }),
      (e) => e instanceof ext.RemoteError && e.code === "bad_args" && /maximum chunk size/.test(e.message),
    );

    // Sealed input succeeds and executes in the shell (powershell.exe on win32, POSIX sh elsewhere)
    const cmdLine = process.platform === "win32" ? `Write-Output '${MARKER}'\r\n` : `printf '%s\\n' '${MARKER}'\n`;
    const sealedCmd = input(cmdLine);
    const inpRes = bridge.cmdShellInput({ ...coords, enc: 1, ct: sealedCmd });
    assert.deepEqual(inpRes, { ok: true, ...coords });
    assert.throws(() => bridge.cmdShellInput({ ...coords, enc: 1, ct: sealedCmd }), e => e.code === "session_switched");
    assert.throws(() => bridge.cmdShellInput({ ...coords, seq: 3, enc: 1, ct: input("x", { seq: 3 }) }), e => e.code === "session_switched");

    const decryptedAll = () => {
      const chunks = sent.filter((f) => f.event?.type === "shell_output");
      return chunks.map((f) => {
        assert.equal(f.event.enc, 1, "every shell_output must carry enc: 1");
        assert.equal(f.event.data, undefined, "encrypted shell_output must NEVER carry plaintext data");
        assert.equal(typeof f.event.ct, "string", "encrypted shell_output must carry ct");
        const plain = ext.decryptTextCt(rck, f.event.ct);
        assert.notEqual(plain, null, "shell_output ct must decrypt cleanly with room RCK");
        const { type, room, shellId, seq, data } = JSON.parse(plain);
        assert.deepEqual({ type, room, shellId, seq }, { type: "shell.output", room: roomId, shellId: opened.shellId, seq: f.event.seq });
        return data;
      }).join("");
    };

    await waitFor(() => decryptedAll().includes(MARKER), 15000, "sealed shell_output containing marker");

    // Verify ZERO plaintext leakage anywhere on the wire
    const wireJson = JSON.stringify(sent);
    assert.equal(wireJson.includes(MARKER), false, "shell output plaintext must never appear on wire");

    // Reusing the encrypted shell returns buffer === "" and sealed bufferEnc
    const reused = bridge.cmdShellOpen({ enc: 1, cols: 100, rows: 30 });
    assert.equal(reused.reused, true);
    assert.equal(reused.shellId, opened.shellId);
    assert.equal(reused.enc, 1);
    assert.equal(reused.buffer, "", "reused encrypted shell must NEVER return plaintext buffer");
    assert.ok(typeof reused.bufferEnc === "string" && reused.bufferEnc.length > 0, "reused encrypted shell must return sealed bufferEnc");
    assert.notEqual(reused.inputId, opened.inputId);
    const decryptedBuf = JSON.parse(ext.decryptTextCt(rck, reused.bufferEnc));
    assert.equal(decryptedBuf.seq, reused.seq);
    assert.equal(decryptedBuf.inputId, reused.inputId);
    assert.ok(decryptedBuf.data.includes(MARKER), "decrypted bufferEnc must contain prior shell output");

    // noteRoomCrypto on an already-encrypted shell keeps the shell running!
    bridge.noteRoomCrypto({ enc: 1, msgCount: 0 });
    assert.equal(bridge.activeShell?.id, opened.shellId, "already-encrypted shell must stay open on noteRoomCrypto");

    // If room enters key_stale / loses usable RCK mid-session: flush must NOT emit plaintext and input is rejected
    const shellOutputsBeforeStale = sent.filter((f) => f.event?.type === "shell_output").length;
    const unheldAck = crypto.randomBytes(32);
    const unheldRck = crypto.randomBytes(32);
    bridge.roomKeyCache.delete(roomId);
    bridge.deviceKey.roomKeys[roomId] = ext.wrapRoomKey(unheldAck, unheldRck);
    bridge.keyStaleRooms.add(roomId);
    bridge.activeShell.coalesceText = "SHOULD_NEVER_LEAK_STALE";
    bridge.activeShell.flush();
    assert.equal(
      sent.filter((f) => f.event?.type === "shell_output").length,
      shellOutputsBeforeStale,
      "flush must not emit shell_output when RCK is unavailable",
    );
    assert.equal(JSON.stringify(sent).includes("SHOULD_NEVER_LEAK_STALE"), false, "stale output must never appear on wire");
    assert.throws(
      () => bridge.cmdShellInput({ ...coords, enc: 1, ct: sealedCmd }),
      (e) => e instanceof ext.RemoteError && e.code === "unsupported" && e.message === "Encrypted shell requires encrypted input",
    );
  } finally {
    if (opened?.shellId) bridge.cmdShellClose({ shellId: opened.shellId });
    else bridge.closeActiveShell("test_cleanup");
    bridge.clearTimers();
  }
});

test("E2EE shell: plaintext room migrating to encrypted still closes pre-existing plaintext shell", () => {
  const { bridge, roomId } = readyEncBridge("room-migrate-plain-shell");
  try {
    let killed = false;
    bridge.activeShell = {
      id: "sh_plain_legacy",
      roomId,
      shell: "/bin/sh",
      cwd: TMP,
      pty: false,
      detachedGroup: false,
      encrypted: false,
      cols: 80,
      rows: 24,
      proc: { kill() { killed = true; }, once() {} },
      buffer: "",
      outputSeq: 0,
      closed: false,
      coalesceText: "",
      coalesceTimer: null,
      flush() {},
    };
    bridge.migrationPending = { roomId, msgCount: 1, lastHash: "ab" };
    bridge.migrationTrailerSent = true;
    bridge.handle({ type: "migration_result", room: roomId, ok: true, msgCount: 1, lastHash: "ab" });
    assert.equal(bridge.activeShell, null, "migration_result ok must close pre-existing plaintext shell");
    assert.equal(killed, true);
  } finally {
    bridge.clearTimers();
  }
});

test("window-launched PID file registration & .stop signal handler cleanly stop and exit pi", async () => {
  const pidDir = fs.mkdtempSync(path.join(TMP, "pid-signal-"));
  const pidFile = path.join(pidDir, "win-demo.pid");
  const stopFile = `${pidFile}.stop`;
  let stopped = false;
  let shutdownCalled = false;
  let exitCode = null;
  const fakeBridge = {
    pidFilePath: null,
    pidStopTimer: null,
    pidStopping: false,
    ctx: { shutdown() { shutdownCalled = true; } },
    stop() {
      stopped = true;
      ext.cleanupBridgePidFile(fakeBridge, 42424);
    },
  };

  try {
    const ok = ext.registerBridgePidFile(fakeBridge, { PI_REMOTE_PID_FILE: pidFile }, {
      pid: 42424,
      ppid: 1000,
      cwd: pidDir,
      pollMs: 60_000,
      exit: (c) => { exitCode = c; },
      exitDelayMs: 10,
    });
    assert.equal(ok, true);
    const written = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    assert.equal(written.pid, 42424);
    assert.equal(written.ppid, 1000);

    // Mismatched PID in .stop must be ignored
    fs.writeFileSync(stopFile, JSON.stringify({ pid: 99999 }) + "\n");
    assert.equal(ext.checkBridgeStopSignal(fakeBridge, { pid: 42424, exit: (c) => { exitCode = c; }, exitDelayMs: 10 }), false);
    assert.equal(stopped, false);

    for (const pending of ["", "{", "{}", '{"pid":"42424"}', '{"pid":42424,"birth":"stale"}', '{"pid":42424,"sessionId":"other-room"}', '{"pid":42424,"instance":"other"}']) {
      fs.writeFileSync(stopFile, pending);
      assert.equal(ext.checkBridgeStopSignal(fakeBridge, { pid: 42424, exit: () => {} }), false);
      assert.equal(stopped, false);
    }

    // Matching PID triggers clean stop, shutdown, cleanup, and exit(0)
    fs.writeFileSync(stopFile, JSON.stringify({ pid: 42424 }) + "\n");
    assert.equal(ext.checkBridgeStopSignal(fakeBridge, { pid: 42424, exit: (c) => { exitCode = c; }, exitDelayMs: 10 }), true);
    assert.equal(stopped, true);
    assert.equal(shutdownCalled, true);
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(fs.existsSync(stopFile), false);
    await waitFor(() => exitCode === 0, 1000, "exit(0) callback");
  } finally {
    ext.cleanupBridgePidFile(fakeBridge, 42424);
  }
});

test("Windows PTY shell hides console window and tears down entire process tree via taskkill /T /F", () => {
  const ptySrc = fs.readFileSync(path.join(REPO, "extension", "src", "pty-shell.ts"), "utf8");
  assert.match(ptySrc, /spawn\(shell,\s*\["-NoLogo"\],\s*\{[^}]*windowsHide:\s*true/);
  assert.match(ptySrc, /spawnSync\("taskkill",\s*\["\/PID",\s*String\(s\.proc\.pid\),\s*"\/T",\s*"\/F"\],\s*\{[^}]*windowsHide:\s*true/);
  const launchSrc = fs.readFileSync(path.join(REPO, "deploy", "lib", "attach-launch.cjs"), "utf8");
  assert.match(launchSrc, /timeout:\s*10000,\s*env:\s*environ,\s*windowsHide:\s*true/);
});
