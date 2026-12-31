/**
 * Host-side per-provider live model discovery (`fetch_provider_models`),
 * batch import (`upsert_provider_models`), relay command whitelisting, and
 * Settings → ModelPage layout / modal verification.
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
const relayCommands = require(path.join(ROOT, "relay", "commands.js"));
const { createJiti } = require("jiti");
const jiti = createJiti(path.join(ROOT, "package.json"), { interopDefault: true });
const extBridge = jiti(path.join(ROOT, "extension", "src", "config-bridge.ts"));
const extConstants = jiti(path.join(ROOT, "extension", "src", "constants.ts"));

function mkPairDirs(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-fetch-models-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dirA = path.join(base, "attach");
  const dirB = path.join(base, "ext");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  return { dirA, dirB };
}

function makeJsonResponse(body, status = 200, headers = { "content-type": "application/json" }) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headers[String(k).toLowerCase()] ?? null,
    },
    async text() {
      return text;
    },
  };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

test("fetch_provider_models parity: OpenAI-compatible /models -> /v1/models fallback & $ENV_VAR resolution", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const providerArgs = {
    id: "relay-39api",
    baseUrl: "https://39api.example.com",
    api: "openai-completions",
    apiKey: "$MY_CUSTOM_API_KEY",
  };
  const existingModel = {
    provider: "relay-39api",
    model: { id: "gpt-4o", name: "My GPT-4o" },
  };
  const env = { PI_CODING_AGENT_DIR: dirB, MY_CUSTOM_API_KEY: "sk-live-secret-openai-999" };

  deployBridge.attachUpsertModelProvider(dirA, providerArgs);
  deployBridge.attachUpsertProviderModel(dirA, existingModel);
  extBridge.upsertModelProviderConfig(providerArgs, env, dirB);
  extBridge.upsertProviderModelConfig(existingModel, env, dirB);

  const callsA = [];
  const callsB = [];
  const makeMockFetch = (calls) => async (url, init) => {
    calls.push({ url, headers: { ...(init?.headers || {}) } });
    if (url === "https://39api.example.com/models") {
      return makeJsonResponse({ error: { message: "not found" } }, 404);
    }
    if (url === "https://39api.example.com/v1/models") {
      assert.equal(init.headers.Authorization, "Bearer sk-live-secret-openai-999");
      return makeJsonResponse({
        object: "list",
        data: [
          { id: "gpt-5", context_length: 200000, max_output_tokens: 32768, reasoning: true },
          { id: "gpt-4o", display_name: "GPT-4o", architecture: { input_modalities: ["text", "image"] } },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const resA = await deployBridge.attachFetchProviderModels(dirA, { provider: "relay-39api" }, { fetch: makeMockFetch(callsA), env });
  const resB = await extBridge.fetchProviderModelsConfig({ provider: "relay-39api" }, env, dirB, fs, { fetch: makeMockFetch(callsB) });

  assert.deepEqual(resA, resB);
  assert.deepEqual(callsA.map((c) => c.url), [
    "https://39api.example.com/models",
    "https://39api.example.com/v1/models",
  ]);
  assert.deepEqual(callsB.map((c) => c.url), callsA.map((c) => c.url));
  assert.equal(resA.endpoint, "https://39api.example.com/v1/models");
  assert.equal(resA.protocol, "openai-compatible");
  assert.deepEqual(resA.existingIds, ["gpt-4o"]);
  assert.equal(resA.totalFound, 2);
  assert.equal(resA.truncated, false);
  assert.deepEqual(resA.models, [
    { id: "gpt-4o", name: "GPT-4o", input: ["text", "image"] },
    { id: "gpt-5", contextWindow: 200000, maxTokens: 32768, reasoning: true },
  ]);
  assert.ok(!JSON.stringify(resA).includes("sk-live-secret-openai-999"), "raw API key must never appear in response");
});

test("fetch_provider_models parity: Anthropic x-api-key then Bearer fallback for relay compatibility", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB };
  const providerArgs = {
    id: "claude-relay",
    baseUrl: "https://claude-proxy.example.com",
    api: "anthropic-messages",
    apiKey: "sk-ant-proxy-secret-777",
  };
  deployBridge.attachUpsertModelProvider(dirA, providerArgs);
  extBridge.upsertModelProviderConfig(providerArgs, env, dirB);

  const makeMockFetch = () => async (url, init) => {
    assert.equal(url, "https://claude-proxy.example.com/v1/models");
    assert.equal(init.headers["anthropic-version"], "2023-06-01");
    if (init.headers["x-api-key"]) {
      return makeJsonResponse({ error: { message: "use bearer" } }, 401);
    }
    assert.equal(init.headers.Authorization, "Bearer sk-ant-proxy-secret-777");
    return makeJsonResponse({
      data: [
        {
          id: "claude-sonnet-4-5",
          display_name: "Claude Sonnet 4.5",
          context_window: 200000,
          max_output_tokens: 16384,
          capabilities: { reasoning: true, vision: true },
        },
      ],
    });
  };

  const resA = await deployBridge.attachFetchProviderModels(dirA, { provider: "claude-relay" }, { fetch: makeMockFetch(), env });
  const resB = await extBridge.fetchProviderModelsConfig({ provider: "claude-relay" }, env, dirB, fs, { fetch: makeMockFetch() });

  assert.deepEqual(resA, resB);
  assert.equal(resA.protocol, "anthropic-messages");
  assert.deepEqual(resA.models, [
    {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      contextWindow: 200000,
      maxTokens: 16384,
      reasoning: true,
      input: ["text", "image"],
    },
  ]);
});

test("fetch_provider_models parity: Google Gemini uses x-goog-api-key header (never query param) and strips models/ prefix", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB, GEMINI_API_KEY: "AIza-secret-gemini-123" };
  // Built-in google provider with key from host env
  const seenUrls = [];
  const makeMockFetch = () => async (url, init) => {
    seenUrls.push(url);
    assert.equal(url, "https://generativelanguage.googleapis.com/v1beta/models");
    assert.ok(!url.includes("AIza-secret-gemini-123"), "API key must not be placed in URL query string");
    assert.equal(init.headers["x-goog-api-key"], "AIza-secret-gemini-123");
    return makeJsonResponse({
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          inputTokenLimit: 1048576,
          outputTokenLimit: 65536,
        },
      ],
    });
  };

  const resA = await deployBridge.attachFetchProviderModels(dirA, { provider: "google" }, { fetch: makeMockFetch(), env });
  const resB = await extBridge.fetchProviderModelsConfig({ provider: "google" }, env, dirB, fs, { fetch: makeMockFetch() });

  assert.deepEqual(resA, resB);
  assert.equal(resA.protocol, "google-generative-ai");
  assert.deepEqual(resA.models, [
    {
      id: "gemini-2.5-pro",
      name: "Gemini 2.5 Pro",
      contextWindow: 1048576,
      maxTokens: 65536,
    },
  ]);
});

test("fetch_provider_models parity: local Ollama supports loopback URL and /api/tags fallback", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB };
  const makeMockFetch = () => async (url) => {
    if (url.endsWith("/models")) return makeJsonResponse({ error: "nope" }, 404);
    if (url === "http://127.0.0.1:11434/api/tags") {
      return makeJsonResponse({
        models: [
          { name: "qwen2.5-coder:14b", model: "qwen2.5-coder:14b" },
          { name: "deepseek-r1:32b", model: "deepseek-r1:32b" },
        ],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const resA = await deployBridge.attachFetchProviderModels(dirA, { provider: "ollama" }, { fetch: makeMockFetch(), env });
  const resB = await extBridge.fetchProviderModelsConfig({ provider: "ollama" }, env, dirB, fs, { fetch: makeMockFetch() });

  assert.deepEqual(resA, resB);
  assert.equal(resA.endpoint, "http://127.0.0.1:11434/api/tags");
  assert.deepEqual(resA.models.map((m) => m.id), ["deepseek-r1:32b", "qwen2.5-coder:14b"]);
});

test("fetch_provider_models parity: error classification and zero API key leakage", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB };

  // 1. Unknown provider without baseUrl -> bad_args
  await assert.rejects(
    () => deployBridge.attachFetchProviderModels(dirA, { provider: "unknown-no-url" }, { env, fetch: async () => makeJsonResponse({}) }),
    (e) => e?.code === "bad_args",
  );
  await assert.rejects(
    () => extBridge.fetchProviderModelsConfig({ provider: "unknown-no-url" }, env, dirB, fs, { fetch: async () => makeJsonResponse({}) }),
    (e) => e?.code === "bad_args",
  );

  // Configure custom provider for HTTP failure checks
  const secret = "sk-do-not-leak-in-error-555";
  const cfg = { id: "err-prov", baseUrl: "https://err.example.com/v1", api: "openai-completions", apiKey: secret };
  deployBridge.attachUpsertModelProvider(dirA, cfg);
  extBridge.upsertModelProviderConfig(cfg, env, dirB);

  // 2. HTTP 401 -> auth_failed without leaking key
  const fetch401 = async () => makeJsonResponse({ error: { message: "invalid api key" } }, 401);
  await assert.rejects(
    () => deployBridge.attachFetchProviderModels(dirA, { provider: "err-prov" }, { env, fetch: fetch401 }),
    (e) => e?.code === "auth_failed" && !String(e.message).includes(secret),
  );
  await assert.rejects(
    () => extBridge.fetchProviderModelsConfig({ provider: "err-prov" }, env, dirB, fs, { fetch: fetch401 }),
    (e) => e?.code === "auth_failed" && !String(e.message).includes(secret),
  );

  // 3. HTTP 404 across all candidates -> unsupported
  const fetch404 = async () => makeJsonResponse({ error: "not found" }, 404);
  await assert.rejects(
    () => deployBridge.attachFetchProviderModels(dirA, { provider: "err-prov" }, { env, fetch: fetch404 }),
    (e) => e?.code === "unsupported",
  );
  await assert.rejects(
    () => extBridge.fetchProviderModelsConfig({ provider: "err-prov" }, env, dirB, fs, { fetch: fetch404 }),
    (e) => e?.code === "unsupported",
  );

  // 4. Non-JSON HTML page -> bad_args
  const fetchHtml = async () => makeJsonResponse("<html><body>Welcome</body></html>", 200, { "content-type": "text/html" });
  await assert.rejects(
    () => deployBridge.attachFetchProviderModels(dirA, { provider: "err-prov" }, { env, fetch: fetchHtml }),
    (e) => e?.code === "bad_args",
  );
  await assert.rejects(
    () => extBridge.fetchProviderModelsConfig({ provider: "err-prov" }, env, dirB, fs, { fetch: fetchHtml }),
    (e) => e?.code === "bad_args",
  );

  // 5. Oversized (> 4 MB) response -> internal
  const hugePayload = "x".repeat(4 * 1024 * 1024 + 64);
  const fetchHuge = async () => makeJsonResponse(hugePayload, 200);
  await assert.rejects(
    () => deployBridge.attachFetchProviderModels(dirA, { provider: "err-prov" }, { env, fetch: fetchHuge }),
    (e) => e?.code === "internal",
  );
  await assert.rejects(
    () => extBridge.fetchProviderModelsConfig({ provider: "err-prov" }, env, dirB, fs, { fetch: fetchHuge }),
    (e) => e?.code === "internal",
  );
});

test("upsert_provider_models parity: batch merge appends new models and preserves existing custom fields", (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB };

  const providerArgs = { id: "my-relay", baseUrl: "https://relay.example.com/v1", api: "openai-completions", apiKey: "sk-123" };
  const initialModel = {
    provider: "my-relay",
    model: { id: "gpt-4o", name: "Custom Display Name", contextWindow: 64000, reasoning: false },
  };
  deployBridge.attachUpsertModelProvider(dirA, providerArgs);
  deployBridge.attachUpsertProviderModel(dirA, initialModel);
  extBridge.upsertModelProviderConfig(providerArgs, env, dirB);
  extBridge.upsertProviderModelConfig(initialModel, env, dirB);

  const batchArgs = {
    provider: "my-relay",
    models: [
      // Existing model: custom name/contextWindow/reasoning MUST be preserved, missing maxTokens/input backfilled
      { id: "gpt-4o", name: "Upstream Name", contextWindow: 128000, maxTokens: 16384, reasoning: true, input: ["text", "image"] },
      // New models (with a duplicate id that should be skipped)
      { id: "gpt-5", name: "GPT-5", contextWindow: 200000, maxTokens: 32768, reasoning: true },
      { id: "gpt-5", name: "GPT-5 Duplicate" },
      { id: "o3-mini", reasoning: true },
    ],
  };

  const outA = deployBridge.attachUpsertProviderModels(dirA, batchArgs);
  const outB = extBridge.upsertProviderModelsConfig(batchArgs, env, dirB);

  assert.deepEqual(outA, outB);
  assert.deepEqual(outA, { ok: true, provider: "my-relay", added: 2, existing: 1, total: 3 });

  const jsonA = readJson(path.join(dirA, "models.json"));
  const jsonB = readJson(path.join(dirB, "models.json"));
  assert.deepEqual(jsonA, jsonB, "persisted models.json must match identically across attach and extension");

  const gpt4o = jsonA.providers["my-relay"].models.find((m) => m.id === "gpt-4o");
  assert.equal(gpt4o.name, "Custom Display Name", "existing custom name must be preserved");
  assert.equal(gpt4o.contextWindow, 64000, "existing custom contextWindow must be preserved");
  assert.equal(gpt4o.reasoning, false, "existing custom reasoning flag must be preserved");
  assert.equal(gpt4o.maxTokens, 16384, "missing maxTokens should be backfilled");
  assert.deepEqual(gpt4o.input, ["text", "image"], "missing input modalities should be backfilled");

  // Reject empty or >200 batch on both sides
  for (const bad of [
    { provider: "my-relay", models: [] },
    { provider: "my-relay", models: Array.from({ length: 201 }, (_, i) => ({ id: `m-${i}` })) },
  ]) {
    assert.throws(() => deployBridge.attachUpsertProviderModels(dirA, bad), (e) => e?.code === "bad_args");
    assert.throws(() => extBridge.upsertProviderModelsConfig(bad, env, dirB), (e) => e?.code === "bad_args");
  }
});

test("relay command whitelist & extension immediate commands include fetch_provider_models and upsert_provider_models", () => {
  assert.equal(relayCommands.commandTimeoutMs("fetch_provider_models"), 30000, "fetch_provider_models needs extended 30s timeout");
  assert.ok(relayCommands.DEVICE_COMMANDS.has("fetch_provider_models"));
  assert.ok(relayCommands.FALLBACK_DEVICE_COMMANDS.has("fetch_provider_models"));
  assert.ok(relayCommands.DEVICE_COMMANDS.has("upsert_provider_models"));
  assert.ok(relayCommands.FALLBACK_DEVICE_COMMANDS.has("upsert_provider_models"));
  assert.ok(extConstants.IMMEDIATE_COMMANDS.has("fetch_provider_models"), "extension must allow fetching models while Pi is busy");
});

test("Desktop & Mobile ModelPage place provider toolbar on headerActions and dispatch per-provider host fetch", () => {
  const desktopSrc = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "settings", "pages", "ModelPage.tsx"), "utf8");
  const mobileSrc = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "settings", "mobile", "pages", "ModelPage.tsx"), "utf8");
  const modalsSrc = fs.readFileSync(path.join(ROOT, "ui", "src", "pi", "settings", "ConfigModals.tsx"), "utf8");

  for (const [label, src] of [["desktop ModelPage", desktopSrc], ["mobile ModelPage", mobileSrc]]) {
    assert.ok(src.includes('label={t("Provider")}') && src.includes("headerActions={"), `${label} must place global provider actions in "Provider" headerActions`);
    assert.ok(src.includes('"fetch_provider_models"'), `${label} must invoke host-side fetch_provider_models RPC`);
    assert.ok(src.includes('"upsert_provider_models"'), `${label} must invoke batch upsert_provider_models RPC`);
    assert.ok(src.includes("ProviderModelsFetchModal"), `${label} must render ProviderModelsFetchModal`);
    assert.ok(src.includes("Fetch models"), `${label} must render per-provider Fetch models button`);
    const fetchIdx = src.indexOf('title={t("Fetch models")}');
    const addIdx = src.indexOf('title={t("Add model")}');
    const cfgIdx = src.indexOf('title={t("Configure")}', addIdx);
    assert.ok(fetchIdx > 0 && addIdx > fetchIdx && cfgIdx > addIdx, `${label} must place Fetch models and Add model to the left of Configure in the provider header row`);
    assert.ok(!/\bfetch\s*\(/.test(src), `${label} must NOT call browser fetch() directly for provider discovery`);
  }

  assert.ok(modalsSrc.includes("export function ProviderModelsFetchModal"), "ConfigModals must export ProviderModelsFetchModal");
  assert.ok(!/\bfetch\s*\(/.test(modalsSrc), "ConfigModals must NOT perform browser-side provider HTTP requests");
});

test("model lists use the stored Pi key first and never forward it to another origin", async t => {
  const { dirA, dirB } = mkPairDirs(t);
  for (const dir of [dirA, dirB]) {
    const provider = "example";
    const baseUrl = "https://example.test/v1";
    const auth = path.join(dir,"auth.json");
    const env = { PI_CODING_AGENT_DIR: dir, TEST_VALUE: "synthetic-header" };
    fs.writeFileSync(path.join(dir,"models.json"), JSON.stringify({ providers: { example: {
      baseUrl, apiKey: "placeholder", headers: { "X-Client": "value-$TEST_VALUE" },
    } } }));
    fs.writeFileSync(auth, JSON.stringify({ example: { type: "api_key", key: "$" + "{TEST_VALUE}" } }));
    const requests = [];
    const discover = (fetch, args = {}) => dir === dirA
      ? deployBridge.attachFetchProviderModels(dir,{ provider, ...args },{ fetch, env })
      : extBridge.fetchProviderModelsConfig({ provider, ...args },env,dir,fs,{ fetch });
    const response = await discover(async (url, init) => {
      requests.push(url);
      assert.equal(init.headers.Authorization,"Bearer " + env.TEST_VALUE);
      assert.equal(init.headers["X-Client"],"value-" + env.TEST_VALUE);
      assert.equal(init.redirect,"manual");
      if (requests.length === 1) return new Response(null,{ status: 307, headers: { location: "/v1/chat-models" } });
      return makeJsonResponse({ data: [{ id: "offline" }] });
    });
    assert.deepEqual(requests,[baseUrl + "/models", baseUrl + "/chat-models"]);
    assert.equal(response.models[0].id,"offline");
    assert.ok(!JSON.stringify(response).includes(env.TEST_VALUE));
    const moved = "https://another.test/v1";
    let reached = 0;
    const reject = async url => {
      if (!url.startsWith(baseUrl + "/")) reached++;
      return new Response(null,{ status: 307, headers: { location: moved } });
    };
    await assert.rejects(discover(reject), /redirected/);
    await assert.rejects(discover(reject,{ baseUrl: moved }),/address changed/);
    assert.equal(reached,0);
    delete env.TEST_VALUE;
    let calls = 0;
    await assert.rejects(discover(async () => { calls++; }), /could not be resolved/);
    assert.equal(calls,0);
  }
});

test("fetch_provider_models parity: builtin atlascloud defaults resolve base URL and ATLASCLOUD_API_KEY", async (t) => {
  const { dirA, dirB } = mkPairDirs(t);
  const env = { PI_CODING_AGENT_DIR: dirB, ATLASCLOUD_API_KEY: "sk-atlas-secret-123" };

  assert.deepEqual(deployBridge.ATTACH_BUILTIN_PROVIDER_DEFAULTS.atlascloud, {
    baseUrl: "https://api.atlascloud.ai/v1",
    api: "openai-completions",
    envVars: ["ATLASCLOUD_API_KEY"],
  });
  assert.deepEqual(extBridge.BUILTIN_PROVIDER_DEFAULTS.atlascloud, deployBridge.ATTACH_BUILTIN_PROVIDER_DEFAULTS.atlascloud);

  const callsA = [];
  const callsB = [];
  const makeMockFetch = (calls) => async (url, init) => {
    calls.push(url);
    assert.equal(url, "https://api.atlascloud.ai/v1/models");
    assert.equal(init.headers.Authorization, "Bearer sk-atlas-secret-123");
    return makeJsonResponse({ object: "list", data: [{ id: "deepseek-ai/deepseek-v4.1-flash" }] });
  };

  const resA = await deployBridge.attachFetchProviderModels(dirA, { provider: "atlascloud" }, { fetch: makeMockFetch(callsA), env });
  const resB = await extBridge.fetchProviderModelsConfig({ provider: "atlascloud" }, env, dirB, fs, { fetch: makeMockFetch(callsB) });

  assert.deepEqual(resA, resB);
  assert.deepEqual(callsA, ["https://api.atlascloud.ai/v1/models"]);
  assert.equal(resA.protocol, "openai-compatible");
  assert.deepEqual(resA.models, [{ id: "deepseek-ai/deepseek-v4.1-flash" }]);
  assert.ok(!JSON.stringify(resA).includes("sk-atlas-secret-123"), "raw API key must never appear in response");
});
