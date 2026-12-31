/**
 * Cross-domain parity tests for the configuration bridge shared conceptually
 * between `deploy/lib/config-bridge.cjs` (headless attach host) and
 * `extension/src/config-bridge.ts` (in-process pi extension host).
 *
 * Ensures settings.json, models.json, auth.json, and mcp.json validation,
 * persistence, and secret redaction stay locked in lockstep so future edits
 * cannot silently drift between the two hosts.
 */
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

test("settings.json patch writes and rejections stay identical across attach and extension", (t) => {
  const { dirA, dirB, envB } = mkPairDirs(t);

  const patch1 = {
    settings: {
      steeringMode: "all",
      hideThinkingBlock: true,
      defaultThinkingLevel: "high",
      defaultProvider: "openai",
      defaultModel: "gpt-5",
      compaction: { enabled: true, reserveTokens: 8192 },
      images: { blockImages: false, autoResize: true },
      piRemote: { idleTimeoutMinutes: 15, launcher: "hidden" },
      enabledModels: ["openai/gpt-5", "openai/gpt-5", "anthropic/claude-sonnet-4-5"],
      packages: ["npm:pi-demo", { source: "npm:pi-extra", skills: ["a", "a", "b"] }],
    },
  };

  const settingsPathB = extBridge.settingsFilePath(envB, dirB);
  deployBridge.attachWriteSettingsPatch(dirA, patch1);
  extBridge.settingsWritePatch(settingsPathB, extBridge.settingsPatchFromArgs(patch1));

  assert.deepEqual(
    readJson(path.join(dirA, "settings.json")),
    readJson(path.join(dirB, "settings.json")),
    "persisted settings.json must match identically",
  );

  // Nullable field deletion parity
  const clearPatch = { settings: { enabledModels: null, defaultThinkingLevel: null } };
  deployBridge.attachWriteSettingsPatch(dirA, clearPatch);
  extBridge.settingsWritePatch(settingsPathB, extBridge.settingsPatchFromArgs(clearPatch));
  assert.deepEqual(
    readJson(path.join(dirA, "settings.json")),
    readJson(path.join(dirB, "settings.json")),
    "nullable settings deletion must match identically",
  );

  // Invalid inputs must throw bad_args on both sides
  const invalidCases = [
    { settings: { unknownField: true } },
    { settings: { defaultModel: "gpt-5" } }, // missing paired defaultProvider
    { settings: { defaultThinkingLevel: "ultra" } },
    { settings: { compaction: { reserveTokens: -1 } } },
    { settings: { piRemote: { idleTimeoutMinutes: -1 } } },
    { settings: { piRemote: { idleTimeoutMinutes: 1441 } } },
    { settings: { piRemote: { idleTimeoutMinutes: 1.5 } } },
    { settings: { piRemote: { launcher: "bogus" } } },
    { settings: JSON.parse('{"__proto__": {"polluted": true}}') },
    { settings: { steeringMode: "all" }, patch: { steeringMode: "all" } },
  ];
  for (const bad of invalidCases) {
    assert.throws(
      () => deployBridge.attachWriteSettingsPatch(dirA, bad),
      (e) => e?.code === "bad_args",
      `attach must reject ${JSON.stringify(bad)} with bad_args`,
    );
    assert.throws(
      () => extBridge.settingsWritePatch(settingsPathB, extBridge.settingsPatchFromArgs(bad)),
      (e) => e?.code === "bad_args",
      `extension must reject ${JSON.stringify(bad)} with bad_args`,
    );
  }
});

test("models.json & auth.json upsert/read/delete and redaction match across attach and extension", (t) => {
  const { dirA, dirB, envB } = mkPairDirs(t);

  // 1. Custom provider with API key & baseUrl -> models.json
  const providerArgs = {
    id: "custom-openai",
    name: "Custom OpenAI",
    baseUrl: "https://api.example.com/v1",
    api: "openai-completions",
    apiKey: "sk-live-supersecret-9876",
    authHeader: true,
  };
  deployBridge.attachUpsertModelProvider(dirA, providerArgs);
  extBridge.upsertModelProviderConfig(providerArgs, envB, dirB);

  // 2. Auth-only provider -> auth.json
  const authOnlyArgs = { id: "anthropic", apiKey: "sk-ant-secret-4321" };
  deployBridge.attachUpsertModelProvider(dirA, authOnlyArgs);
  extBridge.upsertModelProviderConfig(authOnlyArgs, envB, dirB);

  // 3. Model under provider
  const modelArgs = {
    provider: "custom-openai",
    model: {
      id: "demo-reasoner",
      name: "Demo Reasoner",
      reasoning: true,
      contextWindow: 128000,
      maxTokens: 16384,
      input: ["text", "image", "text"],
    },
  };
  deployBridge.attachUpsertProviderModel(dirA, modelArgs);
  extBridge.upsertProviderModelConfig(modelArgs, envB, dirB);

  assert.deepEqual(
    readJson(path.join(dirA, "models.json")),
    readJson(path.join(dirB, "models.json")),
    "persisted models.json must match identically",
  );
  assert.deepEqual(
    readJson(path.join(dirA, "auth.json")),
    readJson(path.join(dirB, "auth.json")),
    "persisted auth.json must match identically",
  );

  // Read views must mask API keys identically and never leak raw secrets
  const readA = deployBridge.attachModelsReadConfig(dirA);
  const readB = extBridge.modelsReadConfig(envB, dirB);
  assert.deepEqual(readA, readB, "modelsReadConfig projected views must match");
  const serialized = JSON.stringify(readA);
  assert.ok(!serialized.includes("supersecret"), "raw models.json apiKey must not leak");
  assert.ok(!serialized.includes("sk-ant-secret"), "raw auth.json key must not leak");

  // Delete model & provider
  const delModel = { provider: "custom-openai", modelId: "demo-reasoner" };
  assert.deepEqual(
    deployBridge.attachDeleteProviderModel(dirA, delModel),
    extBridge.deleteProviderModelConfig(delModel, envB, dirB),
  );
  const delProv = { id: "custom-openai" };
  assert.deepEqual(
    deployBridge.attachDeleteModelProvider(dirA, delProv),
    extBridge.deleteModelProviderConfig(delProv, envB, dirB),
  );
  assert.deepEqual(
    readJson(path.join(dirA, "models.json")),
    readJson(path.join(dirB, "models.json")),
  );
});

test("mcp.json upsert/read/toggle/delete and URL/secret redaction match across attach and extension", (t) => {
  const { dirA, dirB, envB } = mkPairDirs(t);

  const stdioServer = {
    name: "local-fs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@example/mcp-fs"],
    env: { SECRET_TOKEN: "top-secret-value" },
    exposure: "direct",
    timeout: 15000,
    description: "Local filesystem tool",
  };
  const httpServer = {
    name: "remote-search",
    transport: "http",
    url: "https://user:pass@mcp.example.com/sse?api_key=leakme",
    headers: { Authorization: "Bearer secret-jwt" },
    enabled: true,
  };

  for (const srv of [stdioServer, httpServer]) {
    deployBridge.attachUpsertMcpServer(dirA, srv);
    extBridge.upsertMcpServerConfig(srv, envB, dirB);
  }

  assert.deepEqual(
    readJson(path.join(dirA, "mcp.json")),
    readJson(path.join(dirB, "mcp.json")),
    "persisted mcp.json must match identically",
  );

  // Strip attach-only headless runtime status defaults when comparing projected config fields
  const stripHeadlessFields = (rows) =>
    rows.map(({ connected: _c, status: _s, ...rest }) => rest);
  const listA = stripHeadlessFields(deployBridge.attachMcpReadConfigList(dirA));
  const listB = extBridge.mcpReadConfigList(envB, dirB);
  assert.deepEqual(listA, listB, "MCP projected config list must match");

  const dumped = JSON.stringify(listA);
  assert.ok(!dumped.includes("top-secret-value"), "MCP env values must never leak");
  assert.ok(!dumped.includes("secret-jwt"), "MCP header values must never leak");
  assert.ok(!dumped.includes("leakme"), "MCP URL query params must be stripped");
  assert.ok(!dumped.includes("user:pass"), "MCP URL credentials must be stripped");

  // Toggle + delete parity
  const toggleArgs = { name: "local-fs", enabled: false };
  assert.deepEqual(
    deployBridge.attachToggleMcpServer(dirA, toggleArgs),
    extBridge.toggleMcpServerConfig(toggleArgs, envB, dirB),
  );
  const delArgs = { name: "remote-search" };
  assert.deepEqual(
    deployBridge.attachDeleteMcpServer(dirA, delArgs),
    extBridge.deleteMcpServerConfig(delArgs, envB, dirB),
  );
  assert.deepEqual(
    readJson(path.join(dirA, "mcp.json")),
    readJson(path.join(dirB, "mcp.json")),
  );
});

test("profile edits respect Pi locks, changed files, encoding, and size limits", t => {
  const { dirA, dirB } = mkPairDirs(t);
  const patch = { steeringMode: "all" };
  for (const dir of [dirA, dirB]) {
    const file = path.join(dir, "settings.json");
    const lock = file + ".lock";
    const write = () => dir === dirA ? deployBridge.attachWriteSettingsPatch(dir, patch) : extBridge.settingsWritePatch(file, patch);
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
    assert.deepEqual(fs.readdirSync(dir), ["settings.json"]);
  }
  const file = path.join(dirB, "settings.json");
  fs.writeFileSync(file, "{}");
  const io = Object.create(fs);
  io.chmodSync = (tmp, mode) => {
    fs.chmodSync(tmp, mode);
    fs.writeFileSync(file, '{"otherEditor":true}');
  };
  assert.throws(() => extBridge.settingsWritePatch(file, patch, { fs: io }), /changed during this edit/);
  assert.deepEqual(readJson(file), { otherEditor: true });
  assert.deepEqual(fs.readdirSync(dirB), ["settings.json"]);
});

test("provider key precedence, partial write recovery, and unrelated login preservation", t => {
  const { dirA, dirB, envB } = mkPairDirs(t);
  for (const dir of [dirA, dirB]) {
    const models = path.join(dir, "models.json"), auth = path.join(dir, "auth.json");
    const save = args => dir === dirA ? deployBridge.attachUpsertModelProvider(dir, args) : extBridge.upsertModelProviderConfig(args, envB);
    const view = () => dir === dirA ? deployBridge.attachModelsReadConfig(dir) : extBridge.modelsReadConfig(envB);
    const prior = JSON.stringify({ providers: { local: { apiKey: "test-model-value", models: [{ id: "one" }] } } });
    const stored = JSON.stringify({ local: { type: "api_key", key: "test-auth-value", extra: true } });
    fs.writeFileSync(models, prior);
    fs.writeFileSync(auth, stored);
    assert.equal(view().providers[0].apiKeySource, "auth.json");
    if (dir === dirB) {
      const io = Object.create(fs);
      io.renameSync = (src, dst) => {
        if (dst === auth) throw Object.assign(new Error("write failed"), { code: "EIO" });
        fs.renameSync(src, dst);
      };
      assert.throws(() => extBridge.upsertModelProviderConfig({ id: "local", clearApiKey: true }, envB, dirB, io), /original file was not modified/);
      assert.equal(fs.readFileSync(models, "utf8"), prior);
      assert.equal(fs.readFileSync(auth, "utf8"), stored);
    }
    save({ id: "local", apiKey: "test-next-value" });
    assert.deepEqual(readJson(auth).local, { type: "api_key", key: "test-next-value", extra: true });
    assert.deepEqual(readJson(models).providers.local, { models: [{ id: "one" }] });
    assert.ok(!JSON.stringify(view()).includes("test-next-value"));
    const login = JSON.stringify({ local: { type: "oauth", expires: 0 } });
    fs.writeFileSync(auth, login);
    for (const fields of [{ clearApiKey: true }, { apiKey: "test-next-value" }]) {
      assert.throws(() => save({ id: "local", ...fields }), /Manage this sign-in/);
    }
    assert.equal(fs.readFileSync(auth, "utf8"), login);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["auth.json", "models.json"]);
  }
});

test("malformed nested lists and name collisions cannot silently replace models or MCP entries", t => {
  const { dirA, dirB, envB } = mkPairDirs(t);
  for (const dir of [dirA, dirB]) {
    const models = path.join(dir, "models.json"), mcp = path.join(dir, "mcp.json");
    const model = () => {
      const args = { provider: "offline", originalId: "one", model: { id: "two" } };
      return dir === dirA ? deployBridge.attachUpsertProviderModel(dir, args) : extBridge.upsertProviderModelConfig(args, envB);
    };
    for (const values of [[], { offline: { models: { old: true } } }, { offline: { models: [{ id: "one" }, { id: "two" }] } }]) {
      const original = JSON.stringify({ providers: values });
      fs.writeFileSync(models, original);
      assert.throws(model, /format|already in use/);
      assert.equal(fs.readFileSync(models, "utf8"), original);
    }
    const args = { name: "b", originalName: "a", transport: "stdio", command: "unused" };
    const original = JSON.stringify({ mcpServers: { a: {}, b: {} } });
    fs.writeFileSync(mcp, original);
    assert.throws(() => dir === dirA ? deployBridge.attachUpsertMcpServer(dir, args) : extBridge.upsertMcpServerConfig(args, envB), /already in use/);
    assert.equal(fs.readFileSync(mcp, "utf8"), original);
  }
});

test("builtin provider defaults stay identical across attach and extension, including atlascloud", () => {
  assert.deepEqual(extBridge.BUILTIN_PROVIDER_DEFAULTS, deployBridge.ATTACH_BUILTIN_PROVIDER_DEFAULTS);
  assert.deepEqual(extBridge.BUILTIN_PROVIDER_DEFAULTS.atlascloud, {
    baseUrl: "https://api.atlascloud.ai/v1",
    api: "openai-completions",
    envVars: ["ATLASCLOUD_API_KEY"],
  });
});
