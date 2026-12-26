import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { ComputerModels } from "../ui/src/relay/data/computerModels.ts";
import helper from "./helpers/attach-models.cjs";
import {
  extractLazyCatalog,
  stageLazyModel,
  stageLazyThinking,
} from "../ui/src/relay/lazySession.ts";
import {
  modelDefaultOf,
  modelMenuEntriesOf,
  modelRowsOf,
  modelThinkingOptionsOf,
} from "../ui/src/pi/model/models.ts";

const { fixture, write, read, secret } = helper;
const service = { baseUrl: "http://127.0.0.1:31000/v1", api: "openai-completions" };

function computer(f, key = null) {
  const target = { owner: "test", deviceId: f.deviceId };
  const sent = [];
  const invoke = async (op, params) => {
    sent.push({ op, params });
    const result = await f.request(op, params);
    if (!result.ok) throw Object.assign(new Error(result.code), { code: result.code });
    return result.data;
  };
  const client = new ComputerModels({ query: invoke, mutate: invoke });
  client.connect(target.owner, () => key);
  client.roster([{ id: f.deviceId, online: true, auth: f.ctl.authMode }]);
  return { client, target, sent };
}

/* ---------------- 1. lazySession.ts pure helpers ---------------- */

test("extractLazyCatalog: prefers available (keeping thinkingLevels), merges models without duplicates, ignores invalid items", () => {
  assert.deepEqual(extractLazyCatalog(null), []);
  assert.deepEqual(extractLazyCatalog([]), []);

  const items = extractLazyCatalog({
    available: [
      null,
      "bad",
      { provider: "", id: "missing-provider" },
      { provider: "deepseek", id: "", modelId: "" },
      {
        provider: " deepseek ",
        id: "deepseek-flash",
        modelId: "deepseek-flash",
        name: "DeepSeek V4.1 Flash",
        thinkingLevels: ["off", "low", "low", "", 42, "high", "max"],
      },
      {
        provider: "openai",
        id: "gpt-fallback-id",
        name: "  ",
      },
    ],
    models: [
      {
        provider: "deepseek",
        id: "deepseek-flash",
        name: "Should Not Overwrite Available",
      },
      {
        provider: "anthropic",
        id: "claude-sonnet",
        name: "Claude Sonnet",
      },
    ],
  });

  assert.deepEqual(items, [
    {
      provider: "deepseek",
      modelId: "deepseek-flash",
      name: "DeepSeek V4.1 Flash",
      thinkingLevels: ["off", "low", "high", "max"],
    },
    {
      provider: "openai",
      modelId: "gpt-fallback-id",
      name: "gpt-fallback-id",
    },
    {
      provider: "anthropic",
      modelId: "claude-sonnet",
      name: "Claude Sonnet",
    },
  ]);
});

test("stageLazyModel & stageLazyThinking: resolve name, normalize unsupported thinking, isolate across sessionIds", () => {
  const catalog = [
    {
      provider: "deepseek",
      modelId: "deepseek-v4.1-flash-1017",
      name: "DeepSeek V4.1 Flash 1017",
      thinkingLevels: ["off", "minimal", "low", "medium", "high", "max"],
    },
    {
      provider: "openai",
      modelId: "gpt-no-think",
      name: "No Think Model",
      thinkingLevels: ["off"],
    },
    {
      provider: "anthropic",
      modelId: "claude-capped",
      name: "Capped Model",
      thinkingLevels: ["off", "low", "medium"],
    },
  ];

  // Resolves catalog display name and preserves supported thinkingLevel on same session
  const prevSame = stageLazyThinking(null, "sess-1", "high");
  assert.deepEqual(prevSame, { sessionId: "sess-1", thinkingLevel: "high" });

  const s1 = stageLazyModel(prevSame, "sess-1", "deepseek", "deepseek-v4.1-flash-1017", catalog, "high");
  assert.deepEqual(s1, {
    next: {
      sessionId: "sess-1",
      model: { provider: "deepseek", modelId: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
      thinkingLevel: "high",
    },
    name: "DeepSeek V4.1 Flash 1017",
    nextThinking: "high",
  });

  // Switches to a model supporting only ["off"] -> normalizes current unsupported "high" to "off"
  const s2 = stageLazyModel(s1.next, "sess-1", "openai", "gpt-no-think", catalog, "high");
  assert.deepEqual(s2, {
    next: {
      sessionId: "sess-1",
      model: { provider: "openai", modelId: "gpt-no-think", name: "No Think Model" },
      thinkingLevel: "off",
    },
    name: "No Think Model",
    nextThinking: "off",
  });

  // Switches to a model without "high" -> normalizes current "max" to last supported level ("medium")
  const s3 = stageLazyModel(s1.next, "sess-1", "anthropic", "claude-capped", catalog, "max");
  assert.deepEqual(s3, {
    next: {
      sessionId: "sess-1",
      model: { provider: "anthropic", modelId: "claude-capped", name: "Capped Model" },
      thinkingLevel: "medium",
    },
    name: "Capped Model",
    nextThinking: "medium",
  });

  // Staging thinking on same session preserves model; switching sessionId drops stale model & thinking
  const kept = stageLazyThinking(s1.next, "sess-1", "max");
  assert.deepEqual(kept, {
    sessionId: "sess-1",
    model: { provider: "deepseek", modelId: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
    thinkingLevel: "max",
  });

  const switchedSessionModel = stageLazyModel(kept, "sess-2", "unknown-prov", "unknown-id", catalog, "");
  assert.deepEqual(switchedSessionModel, {
    next: {
      sessionId: "sess-2",
      model: { provider: "unknown-prov", modelId: "unknown-id", name: "unknown-id" },
    },
    name: "unknown-id",
    nextThinking: "",
  });

  const switchedSessionThinking = stageLazyThinking(kept, "sess-2", "low");
  assert.deepEqual(switchedSessionThinking, { sessionId: "sess-2", thinkingLevel: "low" });
});

/* ---------------- 2. deploy/attach.cjs + models.ts end-to-end ---------------- */

test("a computer without an installed catalog offers configured models and preferences without starting Pi", async t => {
  const c = fixture(t);
  const auth = secret(), header = secret(), shadow = secret();
  write(c.settings, { defaultProvider: "host", defaultModel: "local" });
  write(c.models, { providers: {
    host: { ...service, apiKey: shadow, headers: { "x-private": header },
      models: [{ id: "local", reasoning: true, thinkingLevelMap: { xhigh: null, max: "max" } }] },
    missing: { ...service, models: [{ id: "offline" }] },
  } });
  write(c.auth, { host: { type: "api_key", key: auth } });
  const { client, target } = computer(c);
  const index = await client.providers(target, {});
  assert.equal(index.catalog, "configured");
  assert.equal(index.providers[0].keySource, "auth");
  assert.deepEqual(index.providers.map(x => x.configured), [true, false]);
  const full = await client.list(target, {});
  const choices = await client.available(c.deviceId);
  assert.equal(full.models.length, 2);
  assert.equal(choices.available.length, 1);
  assert.equal(choices.available[0].id, "local");
  assert.deepEqual(choices.available[0].thinkingLevels, ["off", "minimal", "low", "medium", "high", "max"]);
  assert.equal("defaultModel" in choices, false);
  assert.equal(c.profile.read().data.settings.defaultModel, "local");
  for (const value of [auth, header, shadow, "x-private", "apiKey", "headers"]) {
    assert.equal(JSON.stringify(c.frames).includes(value), false);
  }
});

test("installed and saved models reach the menu and lazy selection without projecting any credentials", async t => {
  const c = fixture(t, { installed: {
    demo: [{ id: "fast", name: "Fast", reasoning: true }, { id: "pro", name: "Pro" }],
    other: [{ id: "unconfigured" }, { type: "image", id: "non-chat" }],
  } });
  const key = secret(), header = secret();
  write(c.models, { providers: { demo: {
    ...service, models: [{ id: "vision", name: "Vision", input: ["text", "image"], reasoning: true,
      headers: { private: header }, thinkingLevelMap: { max: "max" } } ],
  } } });
  write(c.auth, { demo: { type: "api_key", key } });
  write(c.settings, { defaultProvider: "demo", defaultModel: "vision" });
  const { client, target, sent } = computer(c);
  const providers = await client.providers(target, {});
  assert.equal(providers.catalog, "installed");
  assert.deepEqual(providers.providers.map(p => [p.id, p.modelCount, p.configured]), [
    ["demo", 3, true], ["other", 1, false],
  ]);
  const all = await client.list(target, {});
  const choices = await client.available(c.deviceId);
  assert.equal(choices.partial, false);
  assert.equal(sent.at(-1).params.availableOnly, true);
  const { defaultProvider, defaultModel } = c.profile.read().data.settings;
  const projected = { ...choices, models: all.models, defaultModel: { provider: defaultProvider, id: defaultModel } };
  assert.equal(modelDefaultOf(projected).name, "Vision");
  const entries = modelMenuEntriesOf(modelRowsOf(projected, {}));
  assert.equal(entries.length, 4);
  const selectable = entries.filter(x => !x.representative.unconfigured);
  assert.deepEqual(selectable.map(x => x.representative.name), ["Fast", "Pro", "Vision"]);
  assert.equal(modelThinkingOptionsOf(selectable[2].representative.thinkingLevels).some(x => x.value === "high"), true);
  const catalog = extractLazyCatalog(choices);
  assert.equal(catalog.length, 3);
  assert.equal(stageLazyModel(null, "lazy-1", "demo", "fast", catalog, "high").name, "Fast");
  for (const value of [key, header]) assert.equal(JSON.stringify(c.frames).includes(value), false);
});

test("a background label lookup stops at one page; opening the picker reads all matching pages", async t => {
  const c = fixture(t);
  write(c.models, { providers: { demo: { ...service, apiKey: secret(),
    models: Array.from({ length: 208 }, (_, i) => ({ id: "model-" + i })) } } });
  const { client, sent } = computer(c);
  const label = await client.available(c.deviceId, { background: true });
  assert.equal(label.available.length, 100);
  assert.equal(label.partial, true);
  assert.equal(sent.length, 1);
  const full = await client.available(c.deviceId);
  assert.equal(full.partial, false);
  assert.equal(new Set(full.available.map(row => row.id)).size, 208);
  assert.equal(sent.length, 4);
  assert(sent.every(m => m.op === "models.list" && m.params.availableOnly));
});

test("the actual client seals a new API key with its address patch and the computer verifies both", async t => {
  const c = fixture(t, { sealed: true });
  const ack = randomBytes(32);
  c.ctl.archiveAckKey = () => ack;
  const key = await crypto.subtle.importKey("raw", ack, "AES-GCM", false, ["encrypt", "decrypt"]);
  const { client, target, sent } = computer(c, key);
  const page = await client.providers(target, {});
  const value = secret();
  const reply = await client.update({ ...target, provider: "local", ifRevision: page.revision },
    { kind: "provider.save", patch: service, credential: { action: "replace", secret: value } }, () => true);
  assert.equal(reply.changed, true);
  assert.equal(read(c.auth).local.key === value, true);
  assert.equal(JSON.stringify([sent, c.frames]).includes(value), false);
  assert.equal((await client.providers(target, {})).revision, reply.revision);
});

/* ---------------- 3. Source contracts for cShared.ts & useRelay.ts ---------------- */

test("a content key held for another device cannot authorize an unpaired computer to change credentials", async t => {
  const c = fixture(t);
  const key = await crypto.subtle.importKey("raw", randomBytes(32), "AES-GCM", false, ["encrypt"]);
  const { client, target, sent } = computer(c, key);
  const { revision } = await client.providers(target, {});
  await assert.rejects(client.update({ ...target, provider: "local", ifRevision: revision },
    { kind: "provider.save", patch: service, credential: { action: "replace", secret: secret() } }, () => true),
    { code: "crypto_required" });
  assert.equal(sent.some(x => x.op === "models.update"), false);
  assert.equal(fs.existsSync(c.auth), false);
});

test("cShared.ts: useModelData queries the saved catalog for unloaded sessions, derives fallback thinking levels, keeps useDeviceDefaultModel read-only", () => {
  const src = fs.readFileSync(path.resolve("ui/src/pi/containers/cShared.ts"), "utf8");
  assert.match(src, /function sessionDeviceIdOf\(/);
  assert.match(src, /if \(relay\.lazySession && relay\.lazySession\.id === relay\.roomId && relay\.lazySession\.deviceId\)/);

  const modelDataSection = src.slice(src.indexOf("export function useModelData"), src.indexOf("export function useDeviceDefaultModel"));
  assert.match(modelDataSection, /mode = commandsReady\(relay\) \? "room" : canReadComputer\(relay, deviceId\) \? "device" : "off"/);
  assert.match(modelDataSection, /useComputerChoices\(relay, deviceId, open && mode === "device"\)/);
  assert.match(modelDataSection, /open && mode === "room" \? "get_available_models" : null/);
  assert.match(modelDataSection, /modelThinkingOptionsOf\(currentRow\?\.thinkingLevels\)/);
  assert.match(modelDataSection, /open && !isStatic && mode === "off"/);
  assert.match(modelDataSection, /listPhase = "error"/);

  const defaultSection = src.slice(src.indexOf("export function useDeviceDefaultModel"), src.indexOf("export function modelPillOf"));
  assert.equal(defaultSection.includes("set_model"), false);
  assert.equal(defaultSection.includes("set_thinking_level"), false);
});

test("useRelay.ts: supports model/thinking queries & staging on lazySession and flushes staged choices on first send", () => {
  const src = fs.readFileSync(path.resolve("ui/src/relay/useRelay.ts"), "utf8");
  assert.match(src, /lazyPendingModelRef/);
  assert.match(src, /lazyCatalogRef/);

  const devCmdPos = src.indexOf("const runDeviceCommand = useCallback");
  const runCmdPos = src.indexOf("const runCommand = useCallback");
  assert.ok(devCmdPos > 0 && runCmdPos > devCmdPos, "runDeviceCommand must be declared before runCommand");

  const runCmdSection = src.slice(runCmdPos, runCmdPos + 3500);
  assert.match(runCmdSection, /command === "get_available_models"/);
  assert.match(runCmdSection, /command === "get_available_thinking_levels"/);
  assert.match(runCmdSection, /command === "set_model"/);
  assert.match(runCmdSection, /command === "set_thinking_level"/);
  assert.match(runCmdSection, /return availableModels\(lazy\.deviceId\)/);
  assert.match(src, /await models\.available\(deviceId, \{ signal \}\)/);
  assert.match(runCmdSection, /stageLazyModel\(lazyPendingModelRef\.current, lazy\.id/);
  assert.match(runCmdSection, /stageLazyThinking\(lazyPendingModelRef\.current, lazy\.id, level\)/);
  assert.match(runCmdSection, /throw new RelayError\("not_loaded"/);

  const flushSection = src.slice(src.indexOf("const flushLazySend = useCallback"), src.indexOf("const flushLazySend = useCallback") + 2800);
  assert.match(flushSection, /await prepareInitialPrompt\(/);
  // Capture the approved model and thinking level when the user sends.
  // A later model picker interaction must not change this queued intent.
  assert.match(src, /const staged = lazyPendingModelRef\.current\s+const expectedSelection = expectedChoice\(opts\.expected \?\? \(staged\?\.sessionId === selection\.id \? staged : null\)\)/);
  assert.match(src, /text, images, cid: localCid, expectedSelection, mode: opts\.mode/);
  assert.match(flushSection, /const \{ cid, images, expectedSelection \} = send/);
  assert.match(flushSection, /message: send\.text, cid/);
  assert.match(flushSection, /roomId: send\.sessionId, active: isStillActive, \.\.\.expectedSelection/);
  assert.match(flushSection, /args\.expectedSelection = expected/);
  assert.match(flushSection, /if \(!expected \|\| !isStillActive\(\)\) return/);

  const subIdx = src.indexOf('if (type === "subscribed")');
  const getStateIdx = src.indexOf('commandSendRef.current("get_state")', subIdx);
  assert.ok(subIdx > 0 && getStateIdx > subIdx);
  const subBlock = src.slice(subIdx, getStateIdx);
  assert.match(subBlock, /onlineRef\.current\s*=\s*!!msg\.online/);
});

test("model.save preserves omitted endpoint and modalities; only an explicit null clears an override", async t => {
  const c = fixture(t);
  const override = "http://127.0.0.1:32000/v1";
  write(c.models, { providers: { local: { ...service, models: [{ id: "vision", baseUrl: override, input: ["text", "image"] }] } } });
  const { client, target } = computer(c);
  const save = async fields => {
    const { revision } = await client.providers(target, {});
    await client.update({ ...target, provider: "local", ifRevision: revision }, {
      kind: "model.save", originalId: "vision", model: { id: "vision", ...fields },
    }, () => true);
    return read(c.models).providers.local.models[0];
  };
  const retained = await save({ name: "Example" });
  assert.equal(retained.baseUrl, override);
  assert.deepEqual(retained.input, ["text", "image"]);
  const changed = await save({ baseUrl: null, input: ["text"] });
  assert.equal("baseUrl" in changed, false);
  assert.deepEqual(changed.input, ["text"]);
  const modalsSrc = fs.readFileSync(path.resolve("ui/src/pi/settings/ConfigModals.tsx"), "utf8");
  assert.match(modalsSrc, /Endpoint Base URL \(optional override\)/);
  assert.match(modalsSrc, /Supports image input \(Vision\)/);
});
