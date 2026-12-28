"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AttachController } = require("../deploy/attach.cjs");
const { readProfileDocument } = require("../deploy/lib/config-io.cjs");
const { AttachCommandError } = require("../deploy/lib/config-bridge.cjs");
const contract = require("../deploy/lib/contract.generated.mjs");
const { connectCatalog, profileClient } = require("./helpers/attach-v5.cjs");

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-profile-")));
  const agentDir = path.join(root, "profile");
  const first = path.join(root, "app-a");
  const second = path.join(root, "app-b");
  const unlisted = path.join(root, "unlisted");
  for (const cwd of [first, second, unlisted]) fs.mkdirSync(cwd);
  const ctl = new AttachController({
    env: { HOME: root, PI_CODING_AGENT_DIR: agentDir }, agentDir, deviceId: "computer", accountId: "admin",
    projects: [first, second], browseRoots: [root], exitHome: root, attachFile: path.join(root, "window.json"),
    writeOut() {}, exit() {}, status: false, launcher: "hidden",
  });
  const frames = [];
  connectCatalog(ctl, frames);
  const api = profileClient(ctl, frames);
  const read = workspace => {
    const reply = api.read(workspace);
    assert.equal(reply.ok, true, reply.code);
    assert.equal(contract.isProfileData(reply.data), true);
    return reply.data;
  };
  const save = (version, patch, workspace) => {
    const reply = api.update(version, patch, workspace);
    assert.equal(reply.ok, true, reply.code);
    assert.equal(contract.isProfileUpdate(reply.data), true);
    const { applied, restartRequired, ...saved } = reply.data;
    assert.deepEqual(saved, read(workspace), "the receipt must describe the committed version");
    return reply.data;
  };
  t.after(() => {
    ctl.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    agentDir, ctl, frames, first, second, unlisted, api, read, save,
    file: path.join(agentDir, "settings.json"),
    project: path.join(first, ".pi", "settings.json"),
  };
}

function write(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function refused(reply, code) {
  assert.deepEqual(reply, {
    type: "profile_result", requestId: reply.requestId, deviceId: "computer", ok: false, code,
  });
}

test("device defaults need no Pi room and do not create files during a read", t => {
  const { agentDir, file, project, read, save } = fixture(t);
  const before = read();
  assert.equal(before.workspace, null);
  assert.equal(before.projectOverride, null);
  assert.deepEqual(before.settings, { piRemote: { launcher: "hidden", idleTimeoutMinutes: 0 } });
  assert.equal(fs.existsSync(agentDir), false);
  const patch = { defaultProvider: "local", defaultModel: "one", images: { autoResize: false } };
  const after = save(before.revision, patch);
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.restartRequired, false);
  assert.deepEqual(after.applied, { defaultProvider: "local", defaultModel: "one", "images.autoResize": false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), patch, "display defaults must not be written");
  assert.equal(fs.existsSync(project), false);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(agentDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test("concurrent reads and local Pi writes are checked against the supplied profile version", t => {
  const { ctl, file, read, save, api } = fixture(t);
  write(file, { defaultProvider: "local", defaultModel: "initial", secretValue: "never-send" });
  const left = read();
  const right = read();
  assert.equal(left.revision, right.revision);
  assert.equal(JSON.stringify(left).includes("never-send"), false);
  ctl.onlineRooms = [{ id: "one", cwd: ctl.projects[0] }];
  const chosen = { defaultProvider: "local", defaultModel: "chosen" };
  const committed = save(left.revision, chosen);
  assert.equal(committed.restartRequired, true);
  refused(api.update(right.revision, { steeringMode: "all" }), "revision_conflict");
  assert.equal(read().settings.defaultModel, "chosen");
  const unchanged = save(committed.revision, chosen);
  assert.equal(unchanged.revision, committed.revision);
  assert.equal(unchanged.restartRequired, false);
  write(file, { ...chosen, secretValue: "locally-edited" });
  fs.utimesSync(file, new Date(1000), new Date(1000));
  refused(api.update(committed.revision, { followUpMode: "all" }), "revision_conflict");
  assert.equal(JSON.parse(fs.readFileSync(file)).secretValue, "locally-edited");
});

test("project updates cannot overwrite device defaults, another project, or the wrong revision", t => {
  const { file, project, ctl, first, second, read, save, api } = fixture(t);
  write(file, { defaultProvider: "device", defaultModel: "saved", compaction: { keepRecentTokens: 1024 } });
  const global = read();
  const appA = read(first);
  const appB = read(second);
  assert.deepEqual(appA.projectOverride, {});
  assert.deepEqual(appA.settings, global.settings);
  assert.notEqual(appA.revision, appB.revision);
  refused(api.update(global.revision, { steeringMode: "all" }, first), "revision_conflict");
  refused(api.update(appB.revision, { steeringMode: "all" }, first), "revision_conflict");
  assert.equal(fs.existsSync(path.dirname(project)), false);
  ctl.onlineRooms = [{ id: "other", cwd: second }];
  const patch = { defaultProvider: "project", defaultModel: "one", images: { blockImages: true } };
  const saved = save(appA.revision, patch, first);
  assert.equal(saved.restartRequired, false);
  assert.deepEqual(saved.settings, global.settings);
  assert.deepEqual(saved.projectOverride, patch);
  assert.deepEqual(read(), global);
  assert.deepEqual(read(second), appB);
  ctl.onlineRooms.push({ id: "own", cwd: first });
  const edited = save(saved.revision, { hideThinkingBlock: true }, first);
  assert.equal(edited.restartRequired, true);
  save(global.revision, { compaction: { keepRecentTokens: 4096 } });
  refused(api.update(edited.revision, { followUpMode: "all" }, first), "revision_conflict");
  const fresh = read(first);
  assert.equal(fresh.settings.compaction.keepRecentTokens, 4096);
  assert.deepEqual(fresh.projectOverride, { ...patch, hideThinkingBlock: true });
  assert.equal(fs.readFileSync(project, "utf8").includes("keepRecentTokens"), false);
});

test("workspace scope rejects unsupported controls, nested paths and links before creating anything", t => {
  const { ctl, first, second, project, unlisted, read, api } = fixture(t);
  const current = read(first);
  const restricted = {
    defaultProjectTrust: "always", enableInstallTelemetry: true, enableSkillCommands: true,
    packages: ["npm:pkg"], skills: ["skill"], prompts: ["prompt"], extensions: ["extension"],
    defaultTools: ["write"], piRemote: { launcher: "hidden" },
  };
  for (const [key, value] of Object.entries(restricted)) {
    const patch = { steeringMode: "all", [key]: value };
    assert.equal(contract.isProfilePatch(patch), true);
    assert.equal(contract.isProjectPatch(patch), false);
    refused(api.update(current.revision, patch, first), "bad_args");
  }
  assert.equal(fs.existsSync(path.dirname(project)), false);
  for (const input of [null, "", 1, {}, "../app-a", first + "\n"]) refused(api.read(input), "bad_args");
  for (const cwd of [unlisted, path.join(first, "src"), first + path.sep + ".." + path.sep + "app-a"]) {
    refused(api.read(cwd), "cwd_not_allowed");
  }
  fs.symlinkSync(unlisted, path.dirname(project), "junction");
  refused(api.read(first), "cwd_not_allowed");
  refused(api.update(current.revision, { steeringMode: "all" }, first), "cwd_not_allowed");
  assert.deepEqual(fs.readdirSync(unlisted), []);
  fs.rmdirSync(second);
  fs.symlinkSync(unlisted, second, "junction");
  refused(api.read(second), "cwd_not_allowed");
  ctl.projects = [unlisted];
  refused(api.read(first), "cwd_not_allowed");
});

test("the profile projection preserves local-only data and rejects hidden resource replacement", t => {
  const { file, read, save, api, frames } = fixture(t);
  const privateUrl = "https://operator:do-not-send@example.invalid/repo";
  const local = {
    apiKey: "do-not-send", theme: "local-choice", defaultModel: "partial", extensions: ["safe", privateUrl],
    packages: [{ source: "npm:visible", authorization: "do-not-send" }],
    compaction: { keepRecentTokens: 400, modelOverrides: { "do-not-send": {} } },
    piRemote: { launcher: "hidden", idleTimeoutMinutes: 10, launcherLocked: true, unrelated: "do-not-send" },
  };
  write(file, local);
  const before = read();
  assert.deepEqual(before.settings, {
    defaultModel: "partial", compaction: { keepRecentTokens: 400 },
    piRemote: { launcher: "hidden", idleTimeoutMinutes: 10 },
  });
  refused(api.update(before.revision, { extensions: ["safe"] }), "bad_args");
  refused(api.update(before.revision, { packages: null }), "bad_args");
  refused(api.update(before.revision, { skills: [privateUrl] }), "bad_args");
  const after = save(before.revision, { compaction: { enabled: true }, piRemote: { idleTimeoutMinutes: 8 } });
  assert.equal(after.settings.compaction.keepRecentTokens, 400);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    ...local, compaction: { ...local.compaction, enabled: true }, piRemote: { ...local.piRemote, idleTimeoutMinutes: 8 },
  });
  assert.equal(JSON.stringify(frames).includes("do-not-send"), false);
});

test("all profile leaves and resets obey the shared contract", t => {
  const { read, save, file } = fixture(t);
  const resettable = {
    enabledModels: ["local/one"], modelThinkingLevels: { "local/one": "medium" }, defaultThinkingLevel: "max",
    defaultTools: ["read", "+grep", "-grep"], skills: ["./skill"], prompts: ["./prompt"], extensions: ["./safe"],
    packages: ["npm:example", { source: "npm:test", extensions: [], skills: ["test"], prompts: [], themes: [] }],
  };
  const fixed = {
    steeringMode: "all", followUpMode: "one-at-a-time", hideThinkingBlock: false,
    compaction: { enabled: true, keepRecentTokens: 4321, reserveTokens: 0 }, images: { autoResize: true, blockImages: false },
    defaultProvider: "local", defaultModel: "one", defaultProjectTrust: "ask",
    enableSkillCommands: true, enableInstallTelemetry: false, piRemote: { launcher: "hidden", idleTimeoutMinutes: 1440 },
  };
  const full = { ...resettable, ...fixed };
  const saved = save(read().revision, full);
  assert.deepEqual(saved.settings, full);
  assert.equal(Object.keys(saved.applied).length, 23);
  const clear = Object.fromEntries(Object.keys(resettable).map(k => [k, null]));
  const cleared = save(saved.revision, clear);
  assert.deepEqual(cleared.applied, clear);
  assert.deepEqual(cleared.settings, fixed);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), fixed);
});

test("environment precedence is explicit and locked settings cannot be written", t => {
  const { ctl, file, read, api } = fixture(t);
  write(file, { piRemote: { idleTimeoutMinutes: 30 } });
  const before = read();
  ctl.childEnv.PI_REMOTE_IDLE_TIMEOUT_MINUTES = "0";
  ctl.childEnv.PI_REMOTE_LAUNCHER = "hidden";
  const current = read();
  assert.notEqual(current.revision, before.revision);
  assert.deepEqual(current.settings.piRemote, {
    launcher: "hidden", idleTimeoutMinutes: 0, idleTimeoutLocked: true, launcherLocked: true,
  });
  refused(api.update(current.revision, { piRemote: { launcher: "hidden" } }), "bad_args");
  refused(api.update(current.revision, { piRemote: { idleTimeoutMinutes: 5 } }), "bad_args");
  refused(api.update(before.revision, { hideThinkingBlock: true }), "revision_conflict");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { piRemote: { idleTimeoutMinutes: 30 } });
});

test("the controller rejects unauthenticated, unbound, malformed and retired calls", t => {
  const { ctl, api, frames, file, read } = fixture(t);
  const frame = { type: "profile_update", deviceId: ctl.deviceId, requestId: "old", patch: { steeringMode: "all" } };
  ctl.authed = false;
  ctl.handleMessage(frame);
  ctl.authed = true;
  ctl.handleMessage({ ...frame, deviceId: "unknown" });
  ctl.handleMessage({ ...frame, requestId: "../bad" });
  assert.equal(frames.length, 0);
  for (const command of ["get_settings", "settings_set", "profile.update"]) {
    ctl.handleMessage({ type: "command", command, id: "test", args: frame });
    assert.equal(frames.at(-1).code, "unknown_command");
  }
  refused(api.read(undefined, { unsupported: true }), "bad_args");
  const valid = read().revision;
  for (const bad of [undefined, null, "", "x".repeat(32), "0".repeat(31)]) {
    refused(api.update(bad, frame.patch), "bad_args");
  }
  for (const patch of [
    { ...frame.patch, unknown: true }, { images: {} }, { compaction: {} }, { piRemote: {} },
    { defaultProvider: "one" }, { defaultModel: null, defaultProvider: null },
    { "compaction.enabled": true }, { "piRemote.launcher": "hidden" }, { enabledModels: ["x\n"] },
    { piRemote: { launcherLocked: true } }, { modelThinkingLevels: { prototype: "high" } },
    JSON.parse('{"__proto__":{"polluted":true}}'), JSON.parse('{"images":{"constructor":true}}'),
    { packages: [{ source: "npm:test", extra: 1 }] },
  ]) {
    assert.equal(contract.isProfilePatch(patch), false);
    refused(api.update(valid, patch), "bad_args");
  }
  assert.equal({}.polluted, undefined);
  assert.equal(fs.existsSync(file), false);
});

test("malformed files and unsafe targets stay intact, BOM and empty files are accepted", t => {
  const { first, project, api, read, save, file, unlisted } = fixture(t);
  for (const raw of ["{", "[]", "true", "null", "invalid"]) {
    write(file, raw);
    refused(api.read(), "internal");
    refused(api.update("0".repeat(32), { followUpMode: "all" }), "internal");
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  write(file, { images: "wrong type" });
  refused(api.update(read().revision, { images: { blockImages: true } }), "internal");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { images: "wrong type" });
  for (const raw of ["", " \n", "\ufeff", "\ufeff{}"]) {
    write(file, raw);
    assert.equal(save(read().revision, { enableSkillCommands: false }).settings.enableSkillCommands, false);
  }
  fs.mkdirSync(path.dirname(project));
  const outside = path.join(unlisted, "settings.json");
  write(outside, { followUpMode: "all" });
  fs.linkSync(outside, project);
  refused(api.read(first), "cwd_not_allowed");
  fs.unlinkSync(project);
  if (process.platform !== "win32") {
    fs.symlinkSync(outside, project);
    refused(api.read(first), "cwd_not_allowed");
    fs.unlinkSync(file);
    fs.symlinkSync(outside, file);
    refused(api.read(), "internal");
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(outside)), { followUpMode: "all" });
});

test("busy Pi locks and files replaced during a read yield distinct typed errors", t => {
  const { file, api, read } = fixture(t);
  write(file, { steeringMode: "all" });
  const revision = read().revision;
  fs.mkdirSync(file + ".lock");
  refused(api.update(revision, { steeringMode: "one-at-a-time" }), "busy");
  assert.equal(fs.statSync(file + ".lock").isDirectory(), true);
  const io = Object.create(fs);
  io.openSync = (name, flags) => {
    fs.renameSync(name, name + ".previous");
    write(name, { steeringMode: "one-at-a-time" });
    return fs.openSync(name, flags);
  };
  assert.throws(() => readProfileDocument(file, "settings.json", io, AttachCommandError), { code: "revision_conflict" });
});

test("device registration declares when plaintext content is unavailable", t => {
  const { ctl } = fixture(t);
  assert.equal(ctl.registerFrame().device.requiresSealedContent, false);
  ctl.authMode = "key";
  assert.equal(ctl.registerFrame().device.requiresSealedContent, true);
  ctl.authMode = null;
  ctl.archiveAckKey = () => Buffer.alloc(32);
  assert.equal(ctl.registerFrame().device.requiresSealedContent, true);
});

test("a burst of settings reads shares the visible snapshot and each viewer receives a separate copy", t => {
  const { read, file, project, first, second, ctl } = fixture(t);
  write(file, { defaultProvider: "example", defaultModel: "first", enabledModels: ["example/first"] });
  write(project, { hideThinkingBlock: true });
  const open = fs.openSync;
  let reads = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === file || name === project) reads++;
    return open(name, ...args);
  });
  const initial = read();
  for (let i = 0; i < 12; i++) assert.deepEqual(read(), initial);
  assert.equal(reads, 1);
  const local = read(first);
  assert.equal(reads, 3);
  assert.equal(local.projectOverride.hideThinkingBlock, true);
  local.settings.enabledModels.push("unsaved");
  local.projectOverride.hideThinkingBlock = false;
  assert.deepEqual(read(first).settings, initial.settings);
  assert.equal(read(first).projectOverride.hideThinkingBlock, true);
  assert.equal(reads, 3);
  assert.deepEqual(read(second).projectOverride, {});
  assert.equal(reads, 4);
  assert.deepEqual(read(), initial);
  t.mock.timers.tick(2000);
  assert.deepEqual(read(), initial);
  assert.equal(reads, 5, "the temporary projection is released after the burst");
  ctl.childEnv.PI_REMOTE_IDLE_TIMEOUT_MINUTES = "27";
  const changed = read();
  assert.notEqual(changed.revision, initial.revision);
  assert.equal(changed.settings.piRemote.idleTimeoutMinutes, 27);
  assert.equal(changed.settings.piRemote.idleTimeoutLocked, true);
});

test("local profile and project edits appear immediately even with several readers open", t => {
  const { file, read, project, first, save } = fixture(t);
  const empty = read();
  write(file, { defaultProvider: "example", defaultModel: "model-a" });
  const a = read(first);
  assert.notEqual(read().revision, empty.revision);
  assert.equal(a.settings.defaultModel, "model-a");
  write(project, { defaultThinkingLevel: "low" });
  const b = read(first);
  assert.notEqual(b.revision, a.revision);
  assert.equal(b.projectOverride.defaultThinkingLevel, "low");
  write(file, { defaultProvider: "example", defaultModel: "model-b" });
  const c = read(first);
  assert.equal(c.settings.defaultModel, "model-b");
  assert.notEqual(c.revision, b.revision);
  const saved = save(c.revision, { defaultThinkingLevel: "high" }, first);
  assert.equal(read(first).revision, saved.revision);
  assert.equal(read(first).projectOverride.defaultThinkingLevel, "high");
  assert.equal(read().settings.defaultModel, "model-b");
});

test("large resource collections stay complete even when they exceed the short-lived projection budget", t => {
  const { file, read } = fixture(t);
  const packages = Array.from({ length: 160 }, (_, i) => ({
    source: "sample-package-" + i,
    skills: Array.from({ length: 24 }, (_, j) => "./packages/" + i + "/feature-" + j + "/" + "a".repeat(64)),
  }));
  write(file, { packages });
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === file) reads++;
    return open(name, ...args);
  });
  const first = read();
  assert.deepEqual(first.settings.packages, packages);
  assert.deepEqual(read(), first);
  assert.equal(reads, 2);
});

test("large model selections round-trip on the device and in a workspace without changing import or resource limits", t => {
  const { read, save, file, first, project, api } = fixture(t);
  const key = "p".repeat(120) + "/" + "m".repeat(160);
  const enabledModels = Array.from({ length: 4096 }, (_, i) => i ? "p/m" + i : key);
  const modelThinkingLevels = Object.fromEntries(enabledModels.map(model => [model, "high"]));
  const patch = { enabledModels, modelThinkingLevels };
  for (const [target, location] of [[undefined, file], [first, project]]) {
    const reply = save(read(target).revision, patch, target);
    assert.deepEqual(reply.applied, patch);
    assert.deepEqual(JSON.parse(fs.readFileSync(location)), patch);
    const before = fs.readFileSync(location);
    for (const change of [
      { enabledModels: [...enabledModels, "another"] },
      { enabledModels: [key + "a"] },
      { modelThinkingLevels: { ...modelThinkingLevels, another: "high" } },
      { modelThinkingLevels: { [key + "a"]: "high" } },
    ]) refused(api.update(reply.revision, change, target), "bad_args");
    assert.deepEqual(fs.readFileSync(location), before);
  }
  assert.equal(contract.isProfilePatch({ defaultModel: key, defaultProvider: "local" }), false);
  assert.equal(contract.isProfilePatch({ skills: Array(201).fill("skill") }), false);
  assert.equal(contract.DATA_LIMITS.modelImport, 200);
});

test("a model selection the editor cannot show survives unrelated changes and cannot be cleared blindly", t => {
  const { read, save, file, api } = fixture(t);
  for (const [field, value] of [
    ["enabledModels", Array.from({ length: 4097 }, (_, i) => "local/m" + i)],
    ["modelThinkingLevels", { "local/a": "future" }],
    ["enabledModels", "managed"],
    ["modelThinkingLevels", true],
  ]) {
    write(file, { [field]: value });
    const state = read();
    assert.equal(Object.hasOwn(state.settings, field), false);
    refused(api.update(state.revision, { [field]: null }), "bad_args");
    save(state.revision, { hideThinkingBlock: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { [field]: value, hideThinkingBlock: true });
  }
});
