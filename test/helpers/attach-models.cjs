"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { AttachController } = require("../../deploy/attach.cjs");
const { sealAckText } = require("../../deploy/lib/attach-launch.cjs");
const { isModelsFrame, isModelsData } = require("../../deploy/lib/contract.generated.mjs");
const { connectCatalog, profileClient } = require("./attach-v5.cjs");

const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data) + "\n", { mode: 0o600 });
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const secret = () => randomBytes(32).toString("hex");
const keep = { action: "keep" };
const clear = { action: "clear" };
const save = (patch, credential = keep) => ({ kind: "provider.save", patch, credential });

function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-models-")));
  const folder = (...parts) => {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const agentDir = folder("profile");
  const project = folder("workspace");
  const models = path.join(agentDir, "models.json");
  const auth = path.join(agentDir, "auth.json");
  const settings = path.join(agentDir, "settings.json");
  const projectSettings = path.join(project, ".pi", "settings.json");
  const deviceId = "computer";
  const ack = randomBytes(32);
  const env = { HOME: root, PATH: "", PI_CODING_AGENT_DIR: agentDir,
    PI_REMOTE_PI_BIN: path.join(root, "no-runtime"), ...options.env };
  if (options.installed) {
    const pi = folder("node_modules", "@earendil-works", "pi-coding-agent");
    const ai = folder("node_modules", "@earendil-works", "pi-ai");
    const data = folder("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data");
    write(path.join(pi, "package.json"), { name: "@earendil-works/pi-coding-agent", version: "1.10.0" });
    write(path.join(ai, "package.json"), { name: "@earendil-works/pi-ai", version: "1.10.0" });
    for (const [id, list] of Object.entries(options.installed)) {
      const chat = list.map(item => ({ type: "chat", provider: id, ...item }));
      write(path.join(data, id + ".json"), { demo: Object.fromEntries(chat.map(item => [item.id, item])) });
    }
    env.PI_REMOTE_PI_BIN = path.join(pi, "pi.js");
    fs.writeFileSync(env.PI_REMOTE_PI_BIN, 'throw new Error("must never be run")');
  }
  const ctl = new AttachController({
    agentDir, env, deviceId, accountId: "admin", launcher: "hidden", exitHome: root,
    projects: [project], status: false, attachFile: path.join(agentDir, "window.json"),
    writeOut() {}, exit() {}, spawnSyncImpl() { assert.fail("A model read invoked an external command"); },
  });
  const frames = [];
  connectCatalog(ctl, frames);
  if (options.sealed) {
    ctl.authMode = "key";
    ctl.archiveAckKey = () => ack;
  } else ctl.authMode = "shared";
  t.after(() => {
    ctl.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  let serial = 0;
  function frame(op, params = {}) {
    return { type: "models_request", deviceId, requestId: "models_" + ++serial, op, ...params };
  }
  async function send(input, exact = true) {
    if (exact) assert.equal(isModelsFrame(input), true);
    const before = frames.length;
    await ctl.handleMessage(input);
    const reply = frames.slice(before).find(x => x.requestId === input.requestId);
    assert.equal(reply?.type, "models_result");
    assert.equal(reply.deviceId, deviceId);
    assert.equal(Object.keys(reply).length, 5);
    if (reply.ok) assert.equal(isModelsData(input.op, reply.data), true);
    else assert.equal(typeof reply.code, "string");
    return reply;
  }
  const request = (op, params) => send(frame(op, params));
  const query = async (op, params) => {
    const reply = await request(op, params);
    assert.equal(reply.ok, true, reply.code);
    return reply.data;
  };
  const providers = params => query("models.providers", params);
  const list = params => query("models.list", params);
  const discover = (provider, ifRevision) => request("models.discover", { provider, ifRevision });
  const update = (provider, ifRevision, change) => request("models.update", { provider, ifRevision, change });
  const replace = (provider, ifRevision, patch, key, overrides = {}, encryptWith = ack) => {
    const binding = secret().slice(0, 32);
    const text = JSON.stringify({ type: "models.credential", provider, deviceId, ifRevision, binding, patch, key, ...overrides });
    return save(patch, { action: "replace", binding, key: { enc: 1, ct: sealAckText(encryptWith, text) } });
  };
  return { root, agentDir, models, auth, settings, project, projectSettings, ctl, deviceId, frames,
    profile: profileClient(ctl, frames), frame, send, request, providers, list, discover, update, replace };
}

function rejected(reply, code) {
  assert.equal(reply.ok, false);
  assert.equal(reply.code, code);
}

module.exports = { fixture, read, write, secret, save, keep, clear, rejected };
