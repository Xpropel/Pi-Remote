// Explicit provider discovery runs only on the selected computer. Exercise
// real HTTP with disposable loopback providers. No vendor requests or keys.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import helper from "./helpers/attach-models.cjs";
import commands from "../relay/commands.js";
import modelAccess from "../deploy/lib/attach-model-access.cjs";

const { fixture, read, write, secret, rejected } = helper;

async function endpoint(t, serve) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(req.url);
    serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return { origin: "http://127.0.0.1:" + server.address().port, calls };
}

function json(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function configure(c, origin, extra = {}, id = "test") {
  write(c.models, { providers: { [id]: { baseUrl: origin, api: "openai-completions", ...extra } } });
}

test("only explicit discovery calls a configured service and honors stored credential precedence", async t => {
  const saved = secret(), hidden = secret(), header = secret(), unexpected = secret();
  const c = fixture(t, { env: { TEMP_TEST_VALUE: header } });
  let authenticated = 0;
  const server = await endpoint(t, (req, res) => {
    if (req.headers.authorization === "Bearer " + saved && req.headers["x-local"] === header) authenticated++;
    if (req.url === "/models") return json(res, {}, 404);
    return json(res, {
      data: [
        { id: "large", display_name: "Local Large", context_length: 250000, max_output_tokens: 12000,
          capabilities: { reasoning: true, vision: true }, headers: { private: unexpected } },
        "small", "small", "  ", "constructor", "__proto__", 11, { missing: true }, { id: saved }, { id: header },
        { id: "no-echo", name: saved, extra: unexpected },
      ],
      private: unexpected,
    });
  });
  configure(c, server.origin, {
    apiKey: hidden, headers: { "X-Local": "$TEMP_TEST_VALUE" }, models: [{ id: "small" }],
  });
  write(c.auth, { test: { type: "api_key", key: saved } });
  const { revision, providers } = await c.providers();
  assert.equal(providers[0].keySource, "auth");
  assert.equal(providers[0].canDiscover, true);
  await c.list();
  rejected(await c.discover("missing", revision), "not_found");
  rejected(await c.discover("test", "e".repeat(32)), "revision_conflict");
  for (const edit of [{ baseUrl: server.origin }, { apiKey: hidden }, { headers: {} }, { authHeader: false }, { api: "other" }]) {
    const frame = c.frame("models.discover", { provider: "test", ifRevision: revision, ...edit });
    rejected(await c.send(frame, false), "bad_args");
  }
  assert.deepEqual(server.calls, []);
  const result = await c.discover("test", revision);
  assert.equal(result.ok, true);
  assert.equal(result.data.endpoint, server.origin + "/v1/models");
  assert.equal(result.data.protocol, "openai-compatible");
  assert.equal(result.data.totalFound, 3);
  assert.equal(result.data.truncated, false);
  assert.deepEqual(result.data.existingIds, ["small"]);
  assert.deepEqual(result.data.models, [
    { id: "large", name: "Local Large", reasoning: true, input: ["text", "image"], contextWindow: 250000, maxTokens: 12000 },
    { id: "no-echo" }, { id: "small" },
  ]);
  assert.deepEqual(server.calls, ["/models", "/v1/models"]);
  assert.equal(authenticated, 2);
  const wire = JSON.stringify(c.frames);
  for (const value of [saved, hidden, header, unexpected, "TEMP_TEST_VALUE", "X-Local"]) assert.equal(wire.includes(value), false);
});

test("Anthropic and Google use the configured header type and never put credentials in the URL", async t => {
  const c = fixture(t);
  const key = secret();
  const checked = [];
  const server = await endpoint(t, (req, res) => {
    checked.push({
      anthropic: req.headers["x-api-key"] === key && !!req.headers["anthropic-version"],
      google: req.headers["x-goog-api-key"] === key,
      bearer: !!req.headers.authorization,
      inUrl: req.url.includes(key),
    });
    return json(res, { models: [{ name: "models/generative", displayName: "Generative", inputTokenLimit: 4096, outputTokenLimit: 128 }] });
  });
  for (const [api, endpointPath] of [["anthropic-messages", "/v1"], ["google-generative-ai", "/v1beta"]]) {
    configure(c, server.origin + endpointPath, { apiKey: key, api });
    const { data } = await c.discover("test", (await c.providers()).revision);
    assert.equal(data.protocol, api);
    assert.deepEqual(data.models, [{ id: "generative", name: "Generative", contextWindow: 4096, maxTokens: 128 }]);
  }
  assert.deepEqual(server.calls, ["/v1/models", "/v1beta/models"]);
  assert.deepEqual(checked, [
    { anthropic: true, google: false, bearer: false, inUrl: false },
    { anthropic: false, google: true, bearer: false, inUrl: false },
  ]);
});

test("an explicitly configured Ollama provider can enumerate local tags without an API key", async t => {
  const c = fixture(t);
  const server = await endpoint(t, (req, res) => {
    if (req.url !== "/api/tags") return json(res, {}, 404);
    json(res, { models: [{ name: "tiny:latest" }, { model: "tiny:latest" }] });
  });
  configure(c, server.origin, {}, "ollama");
  const { data } = await c.discover("ollama", (await c.providers()).revision);
  assert.equal(data.protocol, "ollama");
  assert.deepEqual(data.models, [{ id: "tiny:latest" }]);
  assert.deepEqual(server.calls, ["/models", "/v1/models", "/api/tags"]);
});

test("cross-origin redirects, malformed and oversized bodies, and provider sign-in errors stay on the computer", async t => {
  const c = fixture(t), credential = secret(), sensitive = secret();
  const alternate = await endpoint(t, (_, res) => json(res, { data: ["wrong"] }));
  let status;
  const server = await endpoint(t, (_, res) => {
    if (status === 307) {
      res.writeHead(307, { Location: alternate.origin + "/models" });
      return res.end();
    }
    if (status === 299) return res.end("{" + sensitive);
    if (status === 298) return res.end("x".repeat(4 * 1024 * 1024 + 1));
    json(res, { error: sensitive }, status);
  });
  configure(c, server.origin + "/v1", { apiKey: credential });
  const { revision } = await c.providers();
  for (const [number, code] of [
    [307, "provider_unavailable"], [299, "provider_unavailable"], [298, "payload_too_large"],
    [200, "provider_unavailable"], [401, "provider_denied"], [403, "provider_denied"],
    [404, "provider_unavailable"], [502, "provider_unavailable"],
  ]) {
    status = number;
    rejected(await c.discover("test", revision), code);
  }
  assert.deepEqual(alternate.calls, []);
  for (const value of [credential, sensitive, alternate.origin]) assert.equal(JSON.stringify(c.frames).includes(value), false);
});

test("closing discovery interrupts a streamed body, releases the socket and sends no result", async t => {
  const c = fixture(t);
  let arrived, closed;
  const accepted = new Promise(resolve => { arrived = resolve; });
  const done = new Promise(resolve => { closed = resolve; });
  const server = await endpoint(t, (_, res) => {
    res.on("close", closed);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.write('{"data":[');
    arrived();
  });
  configure(c, server.origin);
  const { revision } = await c.providers();
  const frame = c.frame("models.discover", { provider: "test", ifRevision: revision });
  const pending = c.ctl.handleMessage(frame);
  await accepted;
  c.ctl.handleMessage({ type: "models_cancel", requestId: frame.requestId, deviceId: "other" });
  assert.equal(c.ctl.modelRequests.size, 1);
  c.ctl.handleMessage({ type: "models_cancel", requestId: frame.requestId, deviceId: c.deviceId });
  await Promise.all([pending, done]);
  assert.equal(c.ctl.modelRequests.size, 0);
  assert.equal(c.frames.some(m => m.requestId === frame.requestId), false);
  assert.equal(server.calls.length, 1);
});

test("a terminal edit during discovery invalidates the result before delivery", async t => {
  const c = fixture(t);
  const server = await endpoint(t, (_, res) => {
    const config = read(c.models);
    config.providers.test.name = "Edited locally";
    write(c.models, config);
    json(res, { data: ["old"] });
  });
  configure(c, server.origin);
  rejected(await c.discover("test", (await c.providers()).revision), "revision_conflict");
  assert.equal(read(c.models).providers.test.name, "Edited locally");
});

test("discovery is bounded and a single conditional batch import preserves existing model fields", async t => {
  const c = fixture(t);
  const server = await endpoint(t, (_, res) => {
    json(res, { data: Array.from({ length: 310 }, (_, i) => ({
      id: "demo-" + String(i).padStart(3, "0"), name: "Candidate " + i, context_window: 9999,
    })) });
  });
  const original = { id: "demo-001", name: "Saved name", maxTokens: 100, compat: { custom: true } };
  configure(c, server.origin, { models: [original] });
  const { revision } = await c.providers();
  const { data } = await c.discover("test", revision);
  assert.equal(data.models.length, 200);
  assert.equal(data.totalFound, 310);
  assert.equal(data.truncated, true);
  assert.deepEqual(data.existingIds, ["demo-001"]);
  const edit = { kind: "models.import", models: data.models };
  rejected(await c.update("test", revision, { ...edit, models: [data.models[0], data.models[0]] }), "bad_args");
  const result = await c.update("test", revision, edit);
  assert.equal(result.ok, true);
  assert.equal(result.data.added, 199);
  assert.equal(result.data.existing, 1);
  assert.equal((await c.list()).total, 200);
  const saved = read(c.models).providers.test.models;
  assert.deepEqual(saved[0], original);
  assert.equal(saved[1].contextWindow, 9999);
  rejected(await c.update("test", revision, edit), "revision_conflict");
  const repeat = await c.update("test", result.data.revision, edit);
  assert.equal(repeat.data.added, 0);
  assert.equal(repeat.data.existing, 200);
  assert.equal(repeat.data.changed, false);
  assert.equal(server.calls.length, 1);
});

test("the command bridge cannot bypass device revision or discovery permission checks", () => {
  for (const name of ["fetch_provider_models", "upsert_provider_models", "upsert_model_provider", "get_models_config"]) {
    assert.equal(commands.DEVICE_COMMANDS.has(name), false);
    assert.equal(commands.ROOM_COMMANDS.has(name), false);
  }
  const data = fs.readFileSync(path.resolve("ui/src/relay/data/computerModels.ts"), "utf8");
  assert.match(data, /client\.query\("models\.discover"/);
  assert.match(data, /client\.mutate\("models\.update"/);
  for (const file of ["pages/ModelPage.tsx", "mobile/pages/ModelPage.tsx"]) {
    const src = fs.readFileSync(path.resolve("ui/src/pi/settings", file), "utf8");
    assert.match(src, /<ModelCatalog\b/);
    assert.doesNotMatch(src, /fetch_provider_models|upsert_provider_models|\bfetch\s*\(/);
  }
  const shared = fs.readFileSync(path.resolve("ui/src/pi/settings/pages/ModelCatalog.tsx"), "utf8");
  assert.match(shared, /source\.client\.discover\(/);
  assert.match(shared, /<ProviderModelsFetchModal\b/);
  assert.match(shared, /kind: "models.import"/);
  assert.doesNotMatch(shared, /fetch_provider_models|upsert_provider_models|\bfetch\s*\(/);
});

test("built-in atlascloud preset resolves default baseUrl and ATLASCLOUD_API_KEY without leaking or forwarding to other origins", async t => {
  const key = secret();
  const granted = modelAccess.access("atlascloud", {}, undefined, { ATLASCLOUD_API_KEY: key });
  assert.equal(granted.configured, true);
  assert.equal(granted.canDiscover, true);
  assert.equal(granted.target, "https://api.atlascloud.ai/v1");
  assert.equal(granted.api, "openai-completions");
  assert.equal(granted.source, "env");
  assert.equal(granted.key, key);

  const foreign = modelAccess.access("atlascloud", { baseUrl: "https://example.invalid/v1" }, undefined, { ATLASCLOUD_API_KEY: key });
  assert.equal(foreign.configured, false);
  assert.equal(foreign.canDiscover, false);

  const c = fixture(t, { env: { ATLASCLOUD_API_KEY: key } });
  write(c.models, { providers: { atlascloud: {} } });
  const fromModels = (await c.providers()).providers.find(p => p.id === "atlascloud");
  assert.ok(fromModels);
  assert.equal(fromModels.configured, true);
  assert.equal(fromModels.keySource, "env");
  assert.equal(fromModels.canDiscover, true);
  assert.equal(JSON.stringify(c.frames).includes(key), false);

  const cAuth = fixture(t);
  write(cAuth.auth, { atlascloud: { type: "api_key", key } });
  const fromAuth = (await cAuth.providers()).providers.find(p => p.id === "atlascloud");
  assert.ok(fromAuth);
  assert.equal(fromAuth.configured, true);
  assert.equal(fromAuth.keySource, "auth");
  assert.equal(fromAuth.canDiscover, true);
  assert.equal(fromAuth.baseUrl, "https://api.atlascloud.ai/v1");
  assert.equal(JSON.stringify(cAuth.frames).includes(key), false);
});
