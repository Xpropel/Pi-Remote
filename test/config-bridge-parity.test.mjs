/** The computer is the sole writer. Pi reads current defaults and
 * reports the running session without exposing saved private settings. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const deployBridge = require(path.join(ROOT, "deploy", "lib", "config-bridge.cjs"));
const { editProfileFiles } = require("../deploy/lib/config-io.cjs");
const { createJiti } = require("jiti");
const jiti = createJiti(path.join(ROOT, "package.json"), { interopDefault: true });
const extBridge = jiti(path.join(ROOT, "extension", "src", "config-bridge.ts"));

function mkPairDirs(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-cfg-parity-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirA = path.join(base, "attach");
  const dirB = path.join(base, "ext");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  return { dirA, dirB, envB: { PI_CODING_AGENT_DIR: dirB } };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

test("settings have one computer writer and both runtimes read the same document", t => {
  assert.equal("settingsWritePatch" in extBridge, false);
  assert.equal("attachWriteSettingsPatch" in deployBridge, false);
  const { dirA } = mkPairDirs(t);
  const file = path.join(dirA, "settings.json");
  const initial = { theme: "local", compaction: { reserveTokens: 8182, modelOverrides: { a: {} } } };
  fs.writeFileSync(file, JSON.stringify(initial));
  const patch = deployBridge.validateProfilePatch({ defaultThinkingLevel: "high", compaction: { enabled: false } });
  editProfileFiles([file], fs, deployBridge.AttachCommandError, tx => {
    const current = tx.read(file, "settings.json").data;
    tx.write(file, deployBridge.applyProfilePatch(current, patch));
  });
  const next = { ...initial, defaultThinkingLevel: "high", compaction: { ...initial.compaction, enabled: false } };
  assert.deepEqual(extBridge.settingsReadFile(file).settings, next);
  assert.deepEqual(deployBridge.attachReadJsonObjectFile(file, "settings.json").data, next);
});

test("model and credential edits have only one entry point in the computer data API", () => {
  for (const method of ["modelsReadConfig", "upsertModelProviderConfig", "deleteModelProviderConfig",
    "upsertProviderModelConfig", "upsertProviderModelsConfig", "deleteProviderModelConfig", "fetchProviderModelsConfig"]) {
    assert.equal(method in extBridge, false);
  }
  assert.equal("attachModelsReadConfig" in deployBridge, false);
  assert.equal("attachUpsertModelProvider" in deployBridge, false);
});

test("saved MCP configuration cannot be read or replaced through room commands", async () => {
  const { Bridge } = jiti(path.join(ROOT, "extension", "src", "bridge.ts"));
  const commands = require("../relay/commands.js");
  const bridge = new Bridge();
  for (const method of ["mcpFilePath", "mcpReadConfigList", "upsertMcpServerConfig",
    "toggleMcpServerConfig", "deleteMcpServerConfig"]) assert.equal(method in extBridge, false);
  for (const method of ["attachMcpReadConfigList", "attachUpsertMcpServer",
    "attachToggleMcpServer", "attachDeleteMcpServer"]) assert.equal(method in deployBridge, false);
  for (const command of ["get_mcp_servers", "upsert_mcp_server", "toggle_mcp_server", "delete_mcp_server"]) {
    assert.equal(commands.ROOM_COMMANDS.has(command), false);
    assert.equal(commands.DEVICE_COMMANDS.has(command), false);
    await assert.rejects(bridge.executeCommand(command, {}), { code: "unknown_command" });
  }
  assert.equal(commands.ROOM_COMMANDS.has("get_mcp_runtime"), true);
  assert.equal(commands.DEVICE_COMMANDS.has("get_mcp_runtime"), false);
});

test("profile edits respect Pi locks, changed files, encoding, and size limits", t => {
  const { dirA, dirB } = mkPairDirs(t);
  const commit = (file, io) => editProfileFiles([file], io, deployBridge.AttachCommandError, tx => {
    const old = tx.read(file, "settings.json").data;
    tx.write(file, { ...old, steeringMode: "all" });
  });
  {
    const file = path.join(dirA, "settings.json");
    const lock = file + ".lock";
    const write = () => commit(file, fs);
    const reject = (prior, reason) => {
      fs.writeFileSync(file, prior);
      assert.throws(write, reason);
      assert.ok(fs.readFileSync(file).equals(Buffer.from(prior)));
    };
    fs.mkdirSync(lock);
    reject('{"mine":true}', /being edited/);
    assert.ok(fs.statSync(lock).isDirectory());
    // An abandoned empty lock can be recovered after Pi's own stale period.
    fs.utimesSync(lock, new Date(0), new Date(0));
    write();
    assert.equal(readJson(file).mine, true);
    assert.equal(fs.existsSync(lock), false);
    reject(Buffer.concat([Buffer.from('{"text":"'), Buffer.from([255]), Buffer.from('"}')]), /valid JSON/);
    reject(JSON.stringify({ filler: "x".repeat(1024*1024-22) }), /1 MiB/);
    assert.deepEqual(fs.readdirSync(dirA), ["settings.json"]);
  }
  const file = path.join(dirB, "settings.json");
  fs.writeFileSync(file, "{}");
  const io = Object.create(fs);
  io.chmodSync = (tmp, mode) => {
    fs.chmodSync(tmp, mode);
    fs.writeFileSync(file, '{"otherEditor":true}');
  };
  assert.throws(() => commit(file, io), /changed during this edit/);
  assert.deepEqual(readJson(file), { otherEditor: true });
  assert.deepEqual(fs.readdirSync(dirB), ["settings.json"]);
});

test("a partial multi-file write restores both prior documents, without overwriting a later editor", t => {
  const { dirA } = mkPairDirs(t);
  const models = path.join(dirA, "models.json"), auth = path.join(dirA, "auth.json");
  const prior = JSON.stringify({ providers: { local: { models: [{ id: "one" }] } } });
  const stored = JSON.stringify({ local: { type: "api_key", key: "test-auth-value", extra: true } });
  for (const external of [false, true]) {
    fs.writeFileSync(models, prior);
    fs.writeFileSync(auth, stored);
    const io = Object.create(fs);
    io.renameSync = (src, dst) => {
      if (dst === auth) {
        if (external) fs.writeFileSync(models, '{"laterEditor":true}');
        throw Object.assign(new Error("write failed"), { code: "EIO" });
      }
      fs.renameSync(src, dst);
    };
    assert.throws(() => editProfileFiles([models, auth], io, deployBridge.AttachCommandError, tx => {
      tx.write(models, { providers: {} });
      tx.write(auth, {});
    }), { code: external ? "result_unknown" : "internal" });
    assert.equal(fs.readFileSync(models, "utf8"), external ? '{"laterEditor":true}' : prior);
    assert.equal(fs.readFileSync(auth, "utf8"), stored);
    assert.deepEqual(fs.readdirSync(dirA).sort(), ["auth.json", "models.json"]);
  }
});
