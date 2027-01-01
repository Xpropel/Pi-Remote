import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const LOG_PATH = path.join(os.tmpdir(), `pi-remote-session-model-${process.pid}.log`);
process.env.PI_REMOTE_LOG = LOG_PATH;
process.env.PI_REMOTE_TOKEN = "";
after(() => {
  for (const file of [LOG_PATH, LOG_PATH + ".old"]) fs.rmSync(file, { force: true });
});

const require = createRequire(import.meta.url);
const sessionLibrary = require("../deploy/session-library.cjs");
const { sanitizeArchive } = require("../relay/sessionArchive.js");
const { AccountIndex } = require("../relay/index.js");

const jiti = createJiti(import.meta.url, { interopDefault: false });
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname);
const lazyMod = await import("../ui/src/relay/lazySession.ts");
const devicesMod = await import("../ui/src/relay/devices.ts");
const modelDataMod = await import("../ui/src/pi/settings/pages/modelData.ts");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJsonl(file, lines) {
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

test("readArchive & manifestRow extract last model and thinking level from active branch only", () => {
  const dir = makeTmpDir("pi-session-model-");
  try {
    const file = path.join(dir, "2026-11-30T10-00-00-000Z_s-branch.jsonl");
    writeJsonl(file, [
      { type: "session", version: 3, id: "s-branch", timestamp: "2026-11-30T10:00:00.000Z", cwd: "/tmp/proj" },
      { type: "model_change", id: "e1", parentId: null, timestamp: "2026-11-30T10:00:01.000Z", provider: "39api", modelId: "deepseek-v4.1-flash" },
      { type: "thinking_level_change", id: "e2", parentId: "e1", timestamp: "2026-11-30T10:00:01.100Z", thinkingLevel: "high" },
      {
        type: "message",
        id: "e3",
        parentId: "e2",
        timestamp: "2026-11-30T10:00:02.000Z",
        message: { role: "user", content: [{ type: "text", text: "Hello" }] },
      },
      // Abandoned branch switched to a different model — must NOT win because leafId points to e5
      { type: "model_change", id: "e-dead-m", parentId: "e3", timestamp: "2026-11-30T10:00:03.000Z", provider: "dead", modelId: "abandoned-model" },
      { type: "thinking_level_change", id: "e-dead-t", parentId: "e-dead-m", timestamp: "2026-11-30T10:00:03.100Z", thinkingLevel: "off" },
      // Active branch continues from e3 with xing/glm-5.3 and max thinking
      { type: "model_change", id: "e4", parentId: "e3", timestamp: "2026-11-30T10:00:04.000Z", provider: "xing", modelId: "glm-5.3" },
      {
        type: "message",
        id: "e5",
        parentId: "e4",
        timestamp: "2026-11-30T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "xing",
          model: "glm-5.3",
          thinkingLevel: "max",
          content: [{ type: "text", text: "Hello!" }],
        },
      },
      { type: "leaf", leafId: "e5" },
    ]);

    const archive = sessionLibrary.readArchive(file);
    assert.deepEqual(archive.lastModel, { provider: "xing", modelId: "glm-5.3" });
    assert.equal(archive.lastThinkingLevel, "max");

    const row = sessionLibrary.manifestRow(archive);
    assert.deepEqual(row.lastModel, { provider: "xing", modelId: "glm-5.3" });
    assert.equal(row.lastThinkingLevel, "max");

    // Plain session without model entries omits lastModel & lastThinkingLevel cleanly
    const plainFile = path.join(dir, "2026-11-30T10-01-00-000Z_s-plain.jsonl");
    writeJsonl(plainFile, [
      { type: "session", version: 3, id: "s-plain", timestamp: "2026-11-30T10:01:00.000Z", cwd: "/tmp/proj" },
      { type: "message", id: "p1", parentId: null, message: { role: "user", content: "hello" } },
    ]);
    const plainArchive = sessionLibrary.readArchive(plainFile);
    assert.equal("lastModel" in plainArchive, false);
    assert.equal("lastThinkingLevel" in plainArchive, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("archive admission rejects malformed model data and the catalog replaces model and thinking metadata", () => {
  const sanitized = sanitizeArchive({
    id: "s-1",
    cwd: "/tmp/a",
    lastModel: { provider: "xing", modelId: "qwen4-max", name: "Qwen4 Max" },
    lastThinkingLevel: "xhigh",
    messages: [{ id: "1", role: "user", text: "hi" }],
  });
  assert.deepEqual(sanitized.lastModel, { provider: "xing", modelId: "qwen4-max", name: "Qwen4 Max" });
  assert.equal(sanitized.lastThinkingLevel, "xhigh");

  const badModelSanitized = sanitizeArchive({
    id: "s-2",
    lastModel: { provider: "xing" }, // missing modelId
    messages: [{ id: "1", role: "user", text: "hi" }],
  });
  assert.equal(badModelSanitized, null);

  const dir = makeTmpDir("pi-idx-model-");
  const index = new AccountIndex(dir);
  try {
    const original = {
      id: "s-1", cwd: "/tmp/a", fileRevision: "one",
      lastModel: { provider: "xing", modelId: "glm-5.3" }, lastThinkingLevel: "high",
    };
    const write = session => {
      const result = index.applyManifest("admin", "pc", { full: false, sessions: [session], updatedAt: 1000 });
      assert.ok(result.ok);
      return index.getSession("admin", "pc", session.id);
    };
    const first = write(original);
    assert.deepEqual(first.lastModel, original.lastModel);
    assert.equal(first.lastThinkingLevel, "high");
    const renamed = write({ ...original, name: "Renamed", fileRevision: "two" });
    assert.deepEqual(renamed.lastModel, original.lastModel);
    assert.equal(renamed.lastThinkingLevel, "high");
    // A host observation is the complete metadata for this revision.
    // A file with no model must not inherit another revision's choice.
    const cleared = write({ id: original.id, cwd: original.cwd, fileRevision: "three" });
    assert.equal("lastModel" in cleared, false);
    assert.equal("lastThinkingLevel" in cleared, false);
  } finally {
    index.release();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Extension Bridge applies last model on switch_session, default model on new_session, and reads fresh settings.json across processes", async () => {
  const agentDir = makeTmpDir("pi-ext-model-ops-");
  const prevEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const mDefault = { provider: "39api", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", reasoning: true };
    const mGlm = { provider: "xing", id: "glm-5.3", name: "GLM 5.3", reasoning: true };
    const mQwen = { provider: "xing", id: "qwen4-max", name: "Qwen4 Max", reasoning: true };
    const allModels = [mDefault, mGlm, mQwen];

    let activeModel = mQwen;
    let activeThinking = "low";
    let currentBranch = [];
    let currentFile = path.join(agentDir, "sessions", "cur.jsonl");
    let currentId = "cur-id";
    fs.mkdirSync(path.dirname(currentFile), { recursive: true });
    const targetFile = path.join(agentDir, "sessions", "target.jsonl");
    fs.writeFileSync(currentFile, JSON.stringify({ type: "session", version: 3, id: "cur-id", cwd: agentDir }) + "\n");
    fs.writeFileSync(targetFile, JSON.stringify({ type: "session", version: 3, id: "target-id", cwd: agentDir }) + "\n");

    const bridge = new ext.Bridge();
    bridge.cwd = agentDir;
    bridge.pi = {
      getSettings: () => ({
        defaultProvider: "39api",
        defaultModel: "deepseek-v4.1-flash",
        defaultThinkingLevel: "max",
      }),
      setModel: async (m) => {
        activeModel = m;
        bridge.ctx.model = m;
        return true;
      },
      setThinkingLevel: async (lvl) => {
        activeThinking = lvl;
      },
      getThinkingLevel: () => activeThinking,
    };
    bridge.ctx = {
      model: activeModel,
      isIdle: () => true,
      modelRegistry: {
        find: (p, id) => allModels.find((m) => m.provider === p && m.id === id) || null,
        getAll: () => allModels,
        getAvailable: () => allModels,
      },
      sessionManager: {
        getSessionDir: () => path.dirname(currentFile),
        getSessionFile: () => currentFile,
        getSessionId: () => currentId,
        getCwd: () => agentDir,
        getBranch: () => currentBranch,
        setSessionFile: (p) => {
          currentFile = p;
          currentId = "target-id";
          currentBranch = [
            { type: "model_change", id: "m1", provider: "xing", modelId: "glm-5.3" },
            { type: "thinking_level_change", id: "t1", thinkingLevel: "high" },
          ];
        },
        newSession: () => {
          currentFile = path.join(agentDir, "sessions", "brand-new.jsonl");
          currentId = "brand-new-id";
          currentBranch = [];
          return currentFile;
        },
      },
    };
    bridge.bindSession = () => {};

    // 1) switch_session restores the switched session's last model (xing/glm-5.3) & thinking (high)
    await bridge.executeCommand("switch_session", { sessionPath: targetFile });
    assert.equal(activeModel.provider, "xing");
    assert.equal(activeModel.id, "glm-5.3");
    assert.equal(activeThinking, "high");

    // 2) new_session switches to user's configured default model (39api/deepseek-v4.1-flash) & defaultThinkingLevel (max)
    await bridge.executeCommand("new_session", {});
    assert.equal(activeModel.provider, "39api");
    assert.equal(activeModel.id, "deepseek-v4.1-flash");
    assert.equal(activeThinking, "max");

    // 3) Cross-process settings.json update after bridge._startedAt is picked up immediately by cmdGetModels
    bridge._startedAt = Date.now() - 5000;
    fs.writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({ defaultProvider: "xing", defaultModel: "qwen4-max" }),
    );
    const modelsRes = bridge.cmdGetModels();
    assert.deepEqual(modelsRes.defaultModel, { provider: "xing", id: "qwen4-max" });
  } finally {
    if (prevEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevEnv;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});

test("resolveInitialSessionModel enforces staged > archive/row last model > device default > none and falls back when old provider is gone", () => {
  const catalog = [
    { provider: "39api", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", thinkingLevels: ["low", "high", "max"] },
    { provider: "xing", modelId: "glm-5.3", name: "GLM 5.3", thinkingLevels: ["off", "high"] },
  ];
  const defaultModel = { provider: "39api", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" };

  // Existing session with lastModel restores lastModel + catalog display name + thinking
  const fromArchive = lazyMod.resolveInitialSessionModel({
    sessionId: "s1",
    archiveModel: { provider: "xing", modelId: "glm-5.3" },
    archiveThinking: "high",
    defaultModel,
    catalog,
    available: catalog,
  });
  assert.equal(fromArchive.source, "archive");
  assert.equal(fromArchive.model, "GLM 5.3");
  assert.deepEqual(fromArchive.modelMeta, { provider: "xing", modelId: "glm-5.3", name: "GLM 5.3" });
  assert.equal(fromArchive.thinkingLevel, "high");

  // Existing session with NO recorded model falls back to device default model
  const fallbackDefault = lazyMod.resolveInitialSessionModel({
    sessionId: "s2",
    defaultModel,
    defaultThinking: "max",
    catalog,
    available: catalog,
  });
  assert.equal(fallbackDefault.source, "default");
  assert.equal(fallbackDefault.model, "DeepSeek V4.1 Flash");
  assert.deepEqual(fallbackDefault.modelMeta, { provider: "39api", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" });
  assert.equal(fallbackDefault.thinkingLevel, "max");

  // Existing session whose old provider is no longer available falls back to valid device default
  const staleProvider = lazyMod.resolveInitialSessionModel({
    sessionId: "s3",
    archiveModel: { provider: "stepfun", modelId: "step-5-preview" },
    archiveThinking: "high",
    defaultModel,
    defaultThinking: "max",
    catalog,
    available: catalog,
  });
  assert.equal(staleProvider.source, "default");
  assert.equal(staleProvider.model, "DeepSeek V4.1 Flash");

  // User-staged selection wins over archive & default
  const staged = lazyMod.resolveInitialSessionModel({
    sessionId: "s1",
    staged: { sessionId: "s1", model: { provider: "39api", modelId: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }, thinkingLevel: "low" },
    archiveModel: { provider: "xing", modelId: "glm-5.3" },
    archiveThinking: "high",
    defaultModel,
    catalog,
    available: catalog,
  });
  assert.equal(staged.source, "staged");
  assert.equal(staged.model, "DeepSeek V4.1 Flash");
  assert.equal(staged.thinkingLevel, "low");

  // The login-bound locator cannot substitute for a fresh model lookup.
  const raw = lazyMod.serializeLazySelection({
    id: "s1", accountId: "viewer", accessRevision: "a".repeat(32),
    deviceId: "dev-1",
    title: "Chat",
    cwd: "/tmp/proj",
    online: false,
    busy: false,
    viewers: 0,
    messageCount: 4,
    updatedAt: 1000,
    openable: false,
    lastModel: { provider: "xing", modelId: "glm-5.3" },
    lastThinkingLevel: "high",
  }, "login", "relay");
  const restored = lazyMod.parseLazySelection(raw);
  assert.equal(restored.id, "s1");
  assert.equal(restored.loginId, "login");
  assert.doesNotMatch(raw, /glm-5|high|xing|tmp|Chat/);

  // devices.ts parseSessionList preserves lastModel & lastThinkingLevel
  const parsedList = devicesMod.parseSessionList([
    { id: "s1", cwd: "/tmp/proj", lastModel: { provider: "xing", modelId: "glm-5.3" }, lastThinkingLevel: "high" },
  ]);
  assert.deepEqual(parsedList[0].lastModel, { provider: "xing", modelId: "glm-5.3" });
  assert.equal(parsedList[0].lastThinkingLevel, "high");
});

test("Settings ModelPage: newly added custom models under a configured provider are immediately selectable as defaultModel", () => {
  const providers = modelDataMod.providerRowsOf(
    { providers: [{ id: "xing", displayName: "Xing", configured: true }] },
    { models: [], available: [{ provider: "39api", id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }] },
    {},
    {
      providers: [
        {
          id: "xing",
          name: "Xing",
          baseUrl: "https://xing.example/v1",
          api: "openai-completions",
          inModelsJson: true,
          inAuthJson: false,
          hasApiKey: true,
          models: [{ id: "glm-5.3", name: "GLM 5.3" }],
        },
      ],
    },
    null,
  );
  const xing = providers.find((p) => p.id === "xing");
  assert.ok(xing);
  assert.equal(xing.models[0].enabled, true);
  const choices = modelDataMod.configuredModelChoicesOf(providers, "39api", "deepseek-v4.1-flash");
  assert.ok(choices.some((c) => c.key === "xing/glm-5.3"), "newly added custom model must appear in Default Model choices");
});

test("model and thinking hydration respect the selected copy, explicit choices and the current device default", async () => {
  const ui = createRequire(new URL("../ui/package.json", import.meta.url));
  const { createElement } = ui("react");
  const { renderToStaticMarkup } = ui("react-dom/server");
  const loader = createJiti(import.meta.url, { interopDefault: false, alias: { "@": path.resolve("ui/src") } });
  const { useRelayModelSync } = await loader.import(path.resolve("ui/src/relay/useRelayModelSync.ts"));
  const id = "report", deviceId = "desktop";
  const model = modelId => ({ provider: "local", modelId });
  const old = { id, deviceId, lastModel: model("old-row"), lastThinkingLevel: "high" };
  const latest = { id, deviceId, clearedAt: 200 };
  const archive = { id, messages: [], lastModel: model("old-preview"), lastThinkingLevel: "max" };
  const roomsRef = { current: [latest] };
  const key = deviceId + "\n" + id;
  const archivesRef = { current: new Map([[key, archive]]) };
  const lazyPendingModelRef = { current: null }, lazyCatalogRef = { current: null };
  let controls, listed = old;
  const updates = [];
  const requested = [];
  function Harness() {
    controls = useRelayModelSync({
      roomsRef, archivesRef, lazyPendingModelRef, lazyCatalogRef, thinkingLevelRef: { current: "" },
      devicesRef: { current: [{ id: deviceId, online: true }] }, authedRef: { current: true },
      library: { snapshot: () => ({ sessionsByDevice: { [deviceId]: [listed] } }) },
      profiles: { current: () => ({ defaultModel: "configured", defaultProvider: "local", defaultThinkingLevel: "medium" }) },
      models: { async available(id) { requested.push(id); return { available: [], models: [] }; } },
      setModel() {}, setModelMeta(value) { updates.push(value.modelId); }, setThinkingLevel() {},
    });
    return null;
  }
  renderToStaticMarkup(createElement(Harness));
  function check(hint, expected, thinking, fetchIfMissing = false) {
    const selected = controls.seedSessionModel(id, deviceId, { rowHint: hint, fetchIfMissing });
    assert.equal(selected.modelMeta.modelId, expected);
    assert.equal(selected.thinkingLevel, thinking);
    assert.equal(updates.at(-1), expected);
  }
  check({ ...latest, lastModel: model("new-row"), lastThinkingLevel: "low" }, "new-row", "low");
  check(latest, "configured", "medium");
  check(undefined, "configured", "medium");
  listed = { ...latest, lastModel: model("current"), lastThinkingLevel: "low" };
  check(undefined, "current", "low");
  archivesRef.current.set(key, { ...archive, clearedAt: 200, lastModel: model("current-preview") });
  check(latest, "current-preview", "max");
  roomsRef.current = [{ ...old, deviceId: "another" }];
  check(undefined, "current-preview", "max");
  lazyPendingModelRef.current = { sessionId: id, model: { ...model("manual"), name: "Manual" }, thinkingLevel: "low" };
  check(latest, "manual", "low", true);
  check(latest, "manual", "low", true);
  assert.deepEqual(requested, [deviceId], "reuse an in-flight lookup");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lazyCatalogRef.current.deviceId, deviceId);
  check(latest, "manual", "low", true);
  assert.deepEqual(requested, [deviceId], "a valid empty catalog is a cached answer");
});

test("new conversations and both settings layouts wire the configured default model", () => {
  const newSessionSrc = fs.readFileSync(path.resolve("ui/src/pi/containers/NewSessionContainer.tsx"), "utf8");
  assert.match(newSessionSrc, /const defaultModel = useDeviceDefaultModel\(relay, device\?\.id \?\? null\)/);
  assert.match(newSessionSrc, /defaultModel: state\.model \? null : defaultModel/);
  assert.match(newSessionSrc, /prepareInitialPrompt\(\{[\s\S]*?model: s\.model \?\? s\.defaultModel/);

  for (const p of ["ui/src/pi/settings/pages/ModelPage.tsx", "ui/src/pi/settings/mobile/pages/ModelPage.tsx"]) {
    const src = fs.readFileSync(path.resolve(p), "utf8");
    assert.match(src, /DefaultModelChoice/);
  }
});
