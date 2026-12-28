"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { fixture, read, write, secret, save, clear, rejected } = require("./helpers/attach-models.cjs");
const { DATA_LIMITS } = require("../deploy/lib/contract.generated.mjs");

const service = { baseUrl: "http://127.0.0.1:31000/v1", api: "openai-completions" };
const model = (id, edit, originalId = id) => ({ kind: "model.save", originalId, model: { id, ...edit } });
const remove = { kind: "provider.remove" };
const set = (ctx, config) => write(ctx.models, { providers: { local: { ...service, ...config } } });
const one = async (ctx, change) => ctx.update("local", (await ctx.providers()).revision, change);

test("inspecting an empty profile requires no Pi, files, commands or active room", async t => {
  const c = fixture(t);
  const page = await c.providers();
  assert.deepEqual(page, {
    deviceId: c.deviceId, total: 0, nextCursor: null, revision: page.revision,
    availableCount: 0, providers: [], catalog: "configured",
  });
  assert.deepEqual((await c.list()).models, []);
  assert.deepEqual(fs.readdirSync(c.agentDir), []);
  rejected(await c.request("models.list", { provider: "local" }), "not_found");
  for (const op of ["get_models_config", "upsert_model_provider", "get_available_models", "get_provider_auth",
    "upsert_provider_models", "delete_provider_model", "fetch_provider_models"]) {
    c.ctl.handleMessage({ type: "command", command: op, id: op });
    assert.equal(c.frames.at(-1).code, "unknown_command");
  }
});

test("untrusted frames cannot write files or cross a device, cancellation or socket boundary", async t => {
  const c = fixture(t);
  const saved = c.frame("models.update", { provider: "local", change: save(service), ifRevision: (await c.providers()).revision });
  const before = c.frames.length;
  c.ctl.authed = false;
  await c.ctl.handleMessage(saved);
  c.ctl.authed = true;
  await c.ctl.handleMessage({ ...saved, deviceId: "another" });
  const read = c.frame("models.list");
  const pending = c.ctl.handleMessage(read);
  c.ctl.handleMessage({ type: "models_cancel", requestId: read.requestId, deviceId: c.deviceId });
  await pending;
  const write = c.ctl.handleMessage(saved);
  c.ctl.onSocketClose();
  await write;
  assert.equal(c.ctl.modelRequests.size, 0);
  assert.equal(c.frames.length, before);
  assert.equal(fs.existsSync(c.models), false);
});

test("sealed credential creation binds the entire destination patch, not its field order", async t => {
  const c = fixture(t, { sealed: true });
  const key = secret();
  const { revision } = await c.providers();
  const patch = { ...service, authHeader: true, name: "Example" };
  const replace = (changes, seal) => c.replace("local", revision, patch, key, changes, seal);
  for (const changes of [
    { deviceId: "other" }, { provider: "other" }, { type: "search.query" }, { ifRevision: "a".repeat(32) },
    { binding: "e".repeat(32) }, { patch: undefined }, { patch: null }, { patch: [] },
    { patch: { ...patch, baseUrl: "http://127.0.0.1:31001/v1" } }, { patch: { ...patch, authHeader: false } },
    { patch: { ...patch, name: undefined } }, { patch: { ...patch, hidden: true } }, { unsupported: true },
    { key: "" }, { key: " !operator" }, { key: "!local-command" }, { key: "$SECRET" },
    { key: "literal$VALUE" }, { key: "a\nb" }, { key: "x".repeat(2001) },
  ]) rejected(await c.update("local", revision, replace(changes)), "bad_args");
  rejected(await c.update("local", revision, replace({}, randomBytes(32))), "key_mismatch");
  const forged = replace();
  forged.credential.key.ct = forged.credential.key.ct.replace(/^./, x => x === "A" ? "B" : "A");
  rejected(await c.update("local", revision, forged), "key_mismatch");
  assert.deepEqual(fs.readdirSync(c.agentDir), []);
  const reordered = { name: patch.name, authHeader: true, api: patch.api, baseUrl: patch.baseUrl };
  const reply = await c.update("local", revision, replace({ patch: reordered }));
  assert.equal(reply.ok, true);
  assert.equal(reply.data.changed, true);
  assert.equal(reply.data.restartRequired, false);
  assert.equal(read(c.auth).local.key === key, true);
  assert.deepEqual(read(c.models).providers.local, patch);
  if (process.platform !== "win32") {
    for (const file of [c.auth, c.models]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const page = await c.providers();
  assert.equal(page.revision, reply.data.revision);
  assert.equal(page.providers[0].keySource, "auth");
  assert.equal(JSON.stringify(c.frames).includes(key.slice(-10)), false);
  assert.equal(JSON.stringify(c.frames).includes("apiKeyHint"), false);
});

test("credential input is never accepted as plaintext, or without active key authentication and a content key", async t => {
  const c = fixture(t);
  const { revision } = await c.providers();
  const key = secret();
  const change = c.replace("local", revision, service, key);
  rejected(await c.update("local", revision, change), "crypto_required");
  c.ctl.archiveAckKey = () => randomBytes(32);
  rejected(await c.update("local", revision, change), "crypto_required");
  c.ctl.authMode = "key";
  c.ctl.archiveAckKey = () => null;
  rejected(await c.update("local", revision, change), "crypto_required");
  for (const input of [
    { ...change, credential: { action: "replace", key } },
    { ...save(service), apiKey: key }, { ...save(service), patch: { apiKey: key } },
    { ...save(service), patch: { headers: { authority: key } } },
  ]) {
    const frame = c.frame("models.update", { provider: "local", ifRevision: revision, change: input });
    rejected(await c.send(frame, false), "bad_args");
  }
  assert.deepEqual(fs.readdirSync(c.agentDir), []);
});

test("credential and endpoint form one transaction even when the second atomic rename fails", async t => {
  const c = fixture(t, { sealed: true });
  const key = secret();
  write(c.auth, { retained: { type: "oauth", access: secret() } });
  const before = fs.readFileSync(c.auth);
  const { revision } = await c.providers();
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === c.auth) throw Object.assign(new Error("simulated failure"), { code: "EIO" });
    return rename(src, dst);
  });
  const edit = c.replace("local", revision, service, key);
  rejected(await c.update("local", revision, edit), "internal");
  assert.deepEqual(fs.readdirSync(c.agentDir), ["auth.json"]);
  assert.equal(before.equals(fs.readFileSync(c.auth)), true);
  assert.equal((await c.providers()).revision, revision);
  assert.equal(JSON.stringify(c.frames).includes(key), false);
});

test("a previously approved sealed change cannot be replayed after the literal key was removed", async t => {
  const c = fixture(t, { sealed: true });
  set(c, { models: [{ id: "local-model" }] });
  const { revision } = await c.providers();
  const edit = c.replace("local", revision, {}, secret());
  const updated = await c.update("local", revision, edit);
  assert.equal(updated.ok, true);
  const cleared = await c.update("local", updated.data.revision, save({}, clear));
  assert.equal(cleared.ok, true);
  assert.notEqual(cleared.data.revision, revision);
  rejected(await c.update("local", revision, edit), "revision_conflict");
  assert.deepEqual(read(c.auth), {});
  assert.equal((await c.providers()).providers[0].configured, false);
});

test("provider and per-model destination changes cannot forward saved keys, credentials or inherited private headers", async t => {
  const c = fixture(t, { sealed: true, env: { OPENAI_API_KEY: secret(), TEST_ENV: secret() } });
  const key = secret();
  const moved = "http://127.0.0.1:32000/v1";
  for (const [id, cfg, stored] of [
    ["openai", {}, undefined], ["local", { apiKey: key }, undefined],
    ["local", { apiKey: "$TEST_ENV" }, undefined], ["local", { apiKey: "!operator" }, undefined],
    ["local", {}, { type: "api_key", key }], ["local", {}, { type: "oauth", access: key }],
    ["local", { headers: { Authorization: key } }, undefined],
    ["local", { models: [{ id: "one", headers: { "x-key": key } }] }, undefined],
    ["local", { modelOverrides: { one: { headers: { "x-key": key } } } }, undefined],
  ]) {
    write(c.models, { providers: { [id]: { ...service, models: [{ id: "one" }], ...cfg } } });
    write(c.auth, stored ? { [id]: stored } : {});
    const { revision } = await c.providers();
    const original = fs.readFileSync(c.models);
    for (const change of [
      save({ baseUrl: moved }), save({ baseUrl: service.baseUrl + "/different" }), save({ baseUrl: null }),
      save({ api: "another-api" }), model("one", { baseUrl: moved }),
      { kind: "model.save", model: { id: "new", baseUrl: moved } }, remove,
    ]) rejected(await c.update(id, revision, change), "credential_locked");
    assert.equal(original.equals(fs.readFileSync(c.models)), true);
  }
  assert.equal(JSON.stringify(c.frames).includes(key), false);
});

test("stored OAuth, command and environment references stay local and never fall through to a second key", async t => {
  const c = fixture(t, { sealed: true, env: { GOOD: secret() } });
  const cmd = "!command-only-on-computer";
  const cmdMarker = path.join(c.root, "command-ran");
  const providers = {
    missing: { ...service, apiKey: "$UNDEFINED", models: [{ id: "one" }] },
    env: { ...service, apiKey: "$GOOD" },
    command: { ...service, apiKey: cmd + " " + cmdMarker },
    oauth: { ...service, apiKey: secret() },
    stored: { ...service, apiKey: secret() },
    expired: { ...service },
  };
  const auth = {
    oauth: { type: "oauth", access: secret(), expires: Date.now() + 3600000 },
    stored: { type: "api_key", key: "$UNDEFINED" },
    expired: { type: "oauth", access: secret(), expires: Date.now() - 10000 },
  };
  write(c.models, { providers });
  write(c.auth, auth);
  const page = await c.providers();
  const entries = Object.fromEntries(page.providers.map(x => [x.id, [x.keySource, x.configured]]));
  assert.deepEqual(entries, {
    missing: ["env", false], env: ["env", true], command: ["command", false],
    oauth: ["oauth", true], stored: ["env", false], expired: ["oauth", false],
  });
  for (const id of Object.keys(providers)) {
    rejected(await c.update(id, page.revision, save({}, clear)), "credential_locked");
    rejected(await c.update(id, page.revision, c.replace(id, page.revision, {}, secret())), "credential_locked");
  }
  for (const id of ["command", "oauth", "missing", "stored"]) {
    rejected(await c.discover(id, page.revision), "credential_locked");
  }
  assert.equal(fs.existsSync(cmdMarker), false);
  assert.equal((await c.list({ availableOnly: true })).total, 0);
  const wire = JSON.stringify(c.frames);
  for (const value of [auth.oauth.access, cmd, "$GOOD", "UNDEFINED", cmdMarker]) assert.equal(wire.includes(value), false);
});

test("deleting a provider definition leaves separate OAuth untouched, and clearing a stored key preserves other logins", async t => {
  const c = fixture(t);
  const oauth = { type: "oauth", refresh: secret(), access: secret() };
  write(c.models, { providers: { oauth: { name: "Named login" }, local: { ...service } } });
  write(c.auth, { oauth, local: { type: "api_key", key: secret() } });
  const first = await c.update("oauth", (await c.providers()).revision, remove);
  assert.equal(first.ok, true);
  const second = await c.update("local", first.data.revision, save({}, clear));
  assert.equal(second.ok, true);
  assert.equal(read(c.auth).oauth.access === oauth.access, true);
  assert.deepEqual(Object.keys(read(c.auth)), ["oauth"]);
  assert.deepEqual(read(c.models), { providers: { local: service } });
  rejected(await c.update("oauth", second.data.revision, remove), "not_found");
});

test("registered project and global defaults must be changed separately before deleting or renaming", async t => {
  const c = fixture(t);
  set(c, { models: [{ id: "alpha" }, { id: "alternate" }] });
  write(c.settings, { defaultProvider: "local", defaultModel: "alpha" });
  fs.mkdirSync(path.dirname(c.projectSettings));
  write(c.projectSettings, { defaultProvider: "local", defaultModel: "alternate" });
  const { revision } = await c.providers();
  for (const id of ["alpha", "alternate"]) {
    rejected(await c.update("local", revision, { kind: "model.remove", modelId: id }), "model_in_use");
    rejected(await c.update("local", revision, model("other", {}, id)), "model_in_use");
  }
  rejected(await c.update("local", revision, remove), "model_in_use");
  write(c.settings, {}); write(c.projectSettings, {});
  const result = await c.update("local", revision, remove);
  assert.equal(result.ok, true);
  assert.equal((await c.providers()).total, 0);
  assert.deepEqual(read(c.projectSettings), {});
});

test("the same saved revision admits one concurrent edit and never clobbers external changes", async t => {
  const c = fixture(t);
  set(c, { models: [{ id: "first" }], apiKey: secret() });
  c.ctl.onlineRooms = [{ id: "active", online: true, cwd: c.project }];
  const { revision } = await c.providers();
  const edits = await Promise.all(["One", "Two"].map(name => c.update("local", revision, save({ name }))));
  const accepted = edits.find(x => x.ok).data;
  assert.equal(accepted.restartRequired, true);
  assert.equal(accepted.changed, true);
  rejected(edits.find(x => !x.ok), "revision_conflict");
  const saved = read(c.models);
  const unchanged = await c.update("local", accepted.revision, save({ name: saved.providers.local.name }));
  assert.equal(unchanged.data.revision, accepted.revision);
  assert.equal(unchanged.data.changed, false);
  assert.equal(unchanged.data.restartRequired, false);
  write(c.auth, { elsewhere: { type: "oauth", access: secret() } });
  rejected(await c.update("local", accepted.revision, save({ name: "stale" })), "revision_conflict");
  assert.equal(read(c.models).providers.local.name, saved.providers.local.name);
  const lock = c.models + ".lock";
  fs.mkdirSync(lock);
  rejected(await one(c, save({ name: "locked" })), "busy");
  assert.equal(fs.existsSync(lock), true);
});

test("paged filters bind operation, revision, provider and availability including changes made at the terminal", async t => {
  const c = fixture(t, { installed: { stock: [{ id: "s" }] } });
  const models = Array.from({ length: 121 }, (_, i) => ({ id: "M-" + i, name: "提供方 " + i, reasoning: false }));
  set(c, { apiKey: secret(), models });
  const first = await c.list({ availableOnly: true });
  assert.equal(first.catalog, "installed");
  assert.equal(first.total, 121);
  assert.equal(first.models.length, 50);
  assert(first.nextCursor);
  const second = await c.list({ availableOnly: true, limit: 100, cursor: first.nextCursor });
  assert.equal(second.total, 121);
  assert.equal(second.nextCursor, null);
  const all = [...first.models, ...second.models];
  assert.equal(new Set(all.map(x => x.id)).size, 121);
  assert.equal((await c.list({ query: "m-1" })).total, 32);
  assert.equal((await c.list({ query: "提供方" })).total, 121);
  assert.equal((await c.list({ provider: "stock" })).models[0].editable, false);
  assert.equal((await c.providers({ limit: 1 })).providers[0].id, "local");
  for (const params of [{}, { availableOnly: true, provider: "local" }, { query: "M-1", availableOnly: true }]) {
    rejected(await c.request("models.list", { cursor: first.nextCursor, ...params }), "stale_cursor");
  }
  rejected(await c.request("models.providers", { cursor: first.nextCursor }), "stale_cursor");
  set(c, { apiKey: secret(), models });
  rejected(await c.request("models.list", { cursor: first.nextCursor, availableOnly: true }), "stale_cursor");
});

test("model edits preserve omitted and private fields, distinguish null, reject collisions and cannot break a custom endpoint", async t => {
  const c = fixture(t);
  set(c, { models: [{ id: "one", baseUrl: "http://127.0.0.1:32000/v1", name: "Title",
    input: ["text", "image"], compat: { extra: 7 }, maxTokens: 1024 }, { id: "two" }] });
  assert.equal((await one(c, model("one", { reasoning: false }))).ok, true);
  const saved = read(c.models).providers.local.models[0];
  assert.deepEqual(saved.input, ["text", "image"]);
  assert.equal(saved.baseUrl, "http://127.0.0.1:32000/v1");
  assert.equal(saved.compat.extra, 7);
  assert.equal((await one(c, model("one", { name: null, baseUrl: null, input: ["text"] }))).ok, true);
  const changed = (await c.list()).models.find(x => x.id === "one");
  assert.deepEqual(changed.input, ["text"]);
  assert.equal("baseUrl" in changed, false);
  assert.equal("api" in changed, false);
  assert.equal("name" in changed, false);
  rejected(await one(c, model("two", {}, "one")), "revision_conflict");
  rejected(await one(c, model("new", {}, "missing")), "not_found");
  rejected(await one(c, save({ baseUrl: null })), "bad_args");
  rejected(await one(c, save({ api: null })), "bad_args");
  assert.equal((await one(c, model("three", {}, "one"))).ok, true);
  assert.equal((await one(c, { kind: "model.remove", modelId: "two" })).ok, true);
  assert.deepEqual((await c.list()).models.map(x => x.id), ["three"]);
});

test("private URLs, credentials, header names and hidden model fields do not appear in either catalog page", async t => {
  const c = fixture(t);
  const sample = secret();
  for (const raw of [
    "https://example.invalid/v1?token=" + sample, "https://" + sample + "@example.invalid/v1",
    "https://example.invalid/" + sample + "/v1", "https://example.invalid/" + sample + "/../v1",
    "https://example.invalid/" + sample + "#hidden",
  ]) {
    const hidden = { baseUrl: raw, headers: { [sample]: sample }, apiKey: sample };
    set(c, { ...hidden, models: [{ id: "one", ...hidden }] });
    const saved = (await c.providers()).providers[0];
    const detail = (await c.list()).models[0];
    for (const row of [saved, detail]) {
      assert.equal(row.baseUrlHidden, true);
      assert.equal("baseUrl" in row, false);
      assert.equal("headerKeys" in row, false);
    }
    assert.equal(saved.canDiscover, false);
    assert.equal((await one(c, model("one", { name: "Rename only" }))).ok, true);
    assert.equal(read(c.models).providers.local.models[0].baseUrl === raw, true);
  }
  assert.equal(JSON.stringify(c.frames).includes(sample), false);
});

test("malformed, oversized or unsafe model patches, symlinks and hard links cannot replace the profile", async t => {
  const c = fixture(t);
  set(c, {});
  const { revision } = await c.providers();
  for (const item of [
    save({ headers: {} }), save({}), save({ baseUrl: "" }), model("__proto__", {}),
    model("one", { input: [] }), model("one", { input: ["audio"] }), model("one", { contextWindow: 10000001 }),
    model("one", { maxTokens: 2000001 }), { kind: "models.import", models: Array(DATA_LIMITS.modelImport + 1).fill({ id: "a" }) },
  ]) {
    const input = c.frame("models.update", { provider: "local", ifRevision: revision, change: item });
    rejected(await c.send(input, false), "bad_args");
  }
  const source = path.join(c.root, "profile-backup");
  fs.renameSync(c.models, source);
  for (const link of [fs.linkSync, ...(process.platform === "win32" ? [] : [fs.symlinkSync])]) {
    link(source, c.models);
    rejected(await c.update("local", revision, save({ name: "change" })), "internal");
    assert.equal(read(source).providers.local.name, undefined);
    fs.unlinkSync(c.models);
  }
  for (const invalid of [[], { local: { models: {} } }, { local: { models: [{ id: "a" }, { id: "a" }] } }]) {
    write(c.models, { providers: invalid });
    rejected(await c.request("models.providers"), "internal");
    rejected(await c.update("local", revision, save({ name: "changed" })), "internal");
    assert.deepEqual(read(c.models).providers, invalid);
  }
});

test("public model pages reuse the selected catalog, including across simultaneous settings tabs", async t => {
  const c = fixture(t, { installed: { bundled: [{ id: "starter", name: "Local builtin" }] } });
  const rows = Array.from({ length: 342 }, (_, i) => ({ id: "M-" + String(i).padStart(3, "0"), name: "Example " + i }));
  set(c, { name: "Examples", models: rows });
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === c.models) reads++;
    return open(file, ...args);
  });
  const summaries = await Promise.all(Array.from({ length: 8 }, () => c.providers()));
  assert.equal(new Set(summaries.map(item => item.revision)).size, 1);
  assert.equal(summaries[0].total, 2);
  assert.equal(reads, 1, "the provider list is read once");
  const all = [];
  let cursor;
  do {
    const page = await c.list({ provider: "local", limit: 55, ...(cursor ? { cursor } : {}) });
    assert.equal(page.total, rows.length);
    assert.equal(page.revision, summaries[0].revision);
    all.push(...page.models);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(all.map(row => row.id), rows.map(row => row.id));
  assert.ok(all.every(row => row.editable && row.provider === "local"));
  assert.equal(reads, 2, "only the requested provider is expanded");
  const search = await c.list({ provider: "local", query: "EXAMPLE 30" });
  assert.equal(search.total, 11);
  assert.equal(reads, 2);
  const first = await c.list({ limit: 80 });
  assert.equal(first.total, rows.length + 1);
  assert.equal(first.models[0].editable, false);
  assert.deepEqual(await c.list({ limit: 80 }), first);
  assert.equal(reads, 3);
  const second = await c.list({ limit: 80, cursor: first.nextCursor });
  assert.equal(reads, 4);
  const third = await c.list({ limit: 80, cursor: second.nextCursor });
  assert.equal(reads, 4);
  assert.equal(new Set([...first.models, ...second.models, ...third.models].map(row => row.id)).size, 240);
  assert.equal((await c.list({ provider: "bundled" })).models[0].id, "starter");
  assert.equal(reads, 4);
});

test("model continuations keep custom overrides and reuse ordered public matches", async t => {
  const id = n => "row-" + String(n).padStart(3, "0");
  const name = "Équipe 共通";
  const stock = Array.from({ length: 321 }, (_, i) => ({ id: id(i), name: i % 3 ? name : "Пример" })).reverse();
  const c = fixture(t, { installed: { local: stock } });
  const custom = [{ id: id(1), name: "替换" }, { id: id(2) + "a", name }, { id: id(400), name }];
  write(c.models, { providers: { local: { name: "Gallery", models: custom } } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const expected = stock.filter(row => row.name === name && row.id !== id(1)).map(row => row.id);
  expected.push(id(2) + "a", id(400));
  expected.sort();

  const { installed } = require("../deploy/lib/attach-model-catalog.cjs");
  const stockMap = (await installed(c.ctl)).providers.get("local");
  const keys = t.mock.method(stockMap, "keys"), get = t.mock.method(stockMap, "get");
  const found = [], limit = 37;
  let cursor;
  do {
    keys.mock.resetCalls();
    get.mock.resetCalls();
    const page = await c.list({ provider: "local", query: "ÉQUIPE", limit, ...(cursor ? { cursor } : {}) });
    assert.equal(page.total, expected.length);
    // The first read builds the public projection. The next prepares its
    // order and matches. Later pages visit only the visible models.
    if (found.length >= 2 * limit) {
      assert.equal(keys.mock.callCount(), 0);
      assert(get.mock.callCount() <= page.models.length);
    }
    found.push(...page.models);
    assert(found.length <= expected.length);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(found.map(row => row.id), expected);
  assert.deepEqual(found.filter(row => row.editable).map(row => row.id), [id(2) + "a", id(400)]);
  assert.deepEqual((await c.list({ provider: "local", query: "替换" })).models.map(row => row.id), [id(1)]);
  assert.equal((await c.list({ provider: "local", query: "ПримЕР" })).total, 107);
  assert.equal((await c.list({ provider: "local", query: "GALLERY" })).total, 323);
});

test("installed IDs and a large custom list keep their combined order within the public view", async t => {
  const rows = prefix => Array.from({ length: 2100 }, (_, i) => ({ id: prefix + String(i).padStart(4, "0") }));
  const c = fixture(t, { installed: { local: rows("builtin-") } });
  write(c.models, { providers: { local: { models: rows("custom-") } } });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { installed } = require("../deploy/lib/attach-model-catalog.cjs");
  const keys = t.mock.method((await installed(c.ctl)).providers.get("local"), "keys");
  const query = { provider: "local", limit: 100 };
  const first = await c.list(query);
  const second = await c.list({ ...query, cursor: first.nextCursor });
  keys.mock.resetCalls();
  const third = await c.list({ ...query, cursor: second.nextCursor });
  assert.equal(third.total, 4200);
  assert.equal(third.models[0].id, "builtin-0200");
  assert.equal(keys.mock.callCount(), 0);
});

test("installed model order follows a replaced directory and keeps same-name models separate across providers", t => {
  const { pageFor } = require("../deploy/lib/attach-model-catalog.cjs");
  const rows = ids => new Map(ids.map(id => [id, { id, name: "共通" }]));
  const group = (id, configured, builtins) => ({
    info: { id, configured, modelCount: builtins.size, availableCount: configured ? builtins.size : 0 },
    builtins, custom: new Map(),
  });
  const installed = rows(["z", "a", "m"]);
  const keys = t.mock.method(installed, "keys");
  const directory = builtins => ({
    catalog: "installed", revision: "a".repeat(32),
    entries: new Map([
      ["first", group("first", false, rows(["a"]))],
      ["third", group("third", true, rows(["b"]))],
      ["second", group("second", true, builtins)],
    ]),
  });
  const frame = { op: "models.list", deviceId: "lab", limit: 2 };
  const first = pageFor(frame, directory(installed));
  assert.equal(first.total, 5);
  assert.deepEqual(first.models.map(row => row.id), ["a", "m"]);
  const last = pageFor({ ...frame, limit: 3, cursor: first.nextCursor }, directory(installed));
  assert.deepEqual(last.models.map(row => [row.provider, row.id]), [["second", "z"], ["third", "b"], ["first", "a"]]);
  assert.equal(last.nextCursor, null);
  assert.equal(keys.mock.callCount(), 1);
  const available = pageFor({ ...frame, query: "共通", availableOnly: true }, directory(installed));
  assert.equal(available.total, 4);
  const summary = pageFor({ ...frame, op: "models.providers", limit: 1 }, directory(installed));
  assert.equal(summary.total, 3);
  assert.equal(summary.availableCount, 4);
  assert.equal(summary.providers[0].id, "second");
  const fresh = pageFor(frame, directory(rows(["z", "b", "n"])));
  assert.deepEqual(fresh.models.map(row => row.id), ["b", "n"]);
});

test("local catalog edits, a newly present document and switching Pi profiles invalidate the public view", async t => {
  const c = fixture(t);
  const rows = [{ id: "A" }, { id: "B" }, { id: "C" }];
  set(c, { models: rows });
  const first = await c.list({ provider: "local", limit: 1 });
  const list = async () => (await c.list({ provider: "local", limit: 100 })).models.map(x => x.id);
  assert.deepEqual(await list(), ["A", "B", "C"]);
  set(c, { models: [{ id: "D" }, ...rows] });
  rejected(await c.request("models.list", { provider: "local", limit: 1, cursor: first.nextCursor }), "stale_cursor");
  assert.deepEqual(await list(), ["A", "B", "C", "D"]);
  const before = await c.providers();
  assert.equal(before.total, 1);
  write(c.auth, { additional: {} });
  const next = await c.providers();
  assert.equal(next.total, 2);
  assert.notEqual(before.revision, next.revision);
  fs.unlinkSync(c.auth);
  assert.equal((await c.providers()).total, 1);
  const alternate = path.join(c.root, "second-profile");
  fs.mkdirSync(alternate);
  let profile = c.agentDir;
  t.mock.method(c.ctl, "configAgentDir", () => profile);
  assert.deepEqual(await list(), ["A", "B", "C", "D"]);
  profile = alternate;
  assert.equal((await c.providers()).total, 0);
  write(path.join(alternate, "models.json"), { providers: { local: { ...service, models: [{ id: "Z" }] } } });
  assert.deepEqual(await list(), ["Z"]);
  profile = c.agentDir;
  assert.deepEqual(await list(), ["A", "B", "C", "D"]);
});

test("public catalog rechecks a newly populated optional environment setting and bypasses dynamic reuse", async t => {
  const c = fixture(t);
  const key = "PI_SAMPLE_PROJECT_NAME";
  set(c, { headers: { "X-Project-Label": "$" + key }, models: [{ id: "demo" }] });
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === c.models) reads++;
    return open(file, ...args);
  });
  const initial = await c.providers();
  assert.equal(initial.providers[0].canDiscover, false);
  assert.deepEqual(await c.providers(), initial);
  assert.equal(reads, 1);
  c.ctl.childEnv[key] = "Example workspace";
  const enabled = await c.providers();
  assert.equal(enabled.providers[0].canDiscover, true);
  assert.notEqual(initial.revision, enabled.revision);
  assert.deepEqual(await c.providers(), enabled);
  assert.equal(reads, 3, "a populated environment value is never retained or fingerprinted for reuse");
  c.ctl.childEnv[key] = "Another workspace";
  assert.notEqual((await c.providers()).revision, enabled.revision);
  assert.equal(reads, 4);
  delete c.ctl.childEnv[key];
  assert.deepEqual(await c.providers(), initial);
  assert.deepEqual(await c.providers(), initial);
  assert.equal(reads, 5);
});

test("leaving a model picker after the short read window cancels its rebuild before file I/O", async t => {
  const c = fixture(t);
  set(c, { models: [{ id: "A" }, { id: "B" }] });
  const open = fs.openSync;
  let reads = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(fs, "openSync", (name, ...args) => {
    if (name === c.models) reads++;
    return open(name, ...args);
  });
  const first = await c.list({ provider: "local", limit: 1 });
  assert.equal(reads, 1);
  t.mock.timers.tick(2000);
  const next = { provider: "local", limit: 1, cursor: first.nextCursor };
  const frame = c.frame("models.list", next);
  const pending = c.ctl.handleMessage(frame);
  await Promise.resolve();
  c.ctl.handleMessage({ type: "models_cancel", deviceId: c.deviceId, requestId: frame.requestId });
  await pending;
  assert.equal(c.ctl.modelRequests.size, 0);
  assert.ok(!c.frames.some(reply => reply.requestId === frame.requestId));
  assert.equal(reads, 1);
  const second = await c.list(next);
  assert.equal(reads, 2);
  assert.equal(second.revision, first.revision);
  assert.equal(second.models[0].id, "B");
});

test("oversized providers share one continuation while each reader keeps its own limit and cancellation", async t => {
  const c = fixture(t);
  const rows = Array.from({ length: 4100 }, (_, i) => ({ id: "item-" + String(i).padStart(4, "0") }));
  set(c, { models: rows });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = fs.openSync;
  let reads = 0, cancel;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === c.models) {
      reads++;
      if (cancel) { setImmediate(cancel); cancel = undefined; }
    }
    return open(file, ...args);
  });
  const first = await c.list({ provider: "local", limit: 100 });
  const next = { provider: "local", cursor: first.nextCursor };
  const frame = c.frame("models.list", { ...next, limit: 20 });
  cancel = () => c.ctl.handleMessage({ type: "models_cancel", deviceId: c.deviceId, requestId: frame.requestId });
  const sizes = [100, 7, 31, 66, 100, 1, 50];
  const readers = sizes.map(limit => c.list({ ...next, limit }));
  const cancelled = c.ctl.handleMessage(frame);
  const pages = await Promise.all(readers);
  await cancelled;
  assert.equal(cancel, undefined);
  assert.equal(first.total, rows.length);
  for (const [i, page] of pages.entries()) {
    assert.equal(page.revision, first.revision);
    assert.equal(page.total, rows.length);
    assert.deepEqual(page.models.map(row => row.id), rows.slice(100, 100 + sizes[i]).map(row => row.id));
  }
  assert(!c.frames.some(reply => reply.requestId === frame.requestId));
  assert.equal(c.ctl.modelRequests.size, 0);
  assert.equal(reads, 2);
  const following = { provider: "local", cursor: pages[0].nextCursor, limit: 61 };
  t.mock.timers.tick(1499);
  const third = await c.list(following);
  assert.equal(third.models[0].id, rows[200].id);
  assert.equal(reads, 2);
  t.mock.timers.tick(2);
  assert.deepEqual(await c.list(following), third);
  assert.equal(reads, 3);
  set(c, { models: [{ id: "replacement" }] });
  rejected(await c.request("models.list", following), "stale_cursor");
  assert.equal((await c.list({ provider: "local" })).models[0].id, "replacement");
});

test("a filtered catalog larger than the byte budget resumes across providers without gaps", async t => {
  const label = "Équipe 共同模型";
  const rows = Array.from({ length: 3200 }, (_, i) => ({
    id: "item-" + String(i).padStart(4, "0"), name: i === 0 ? "Alternate" : label, reasoning: true, input: ["text"],
  }));
  const c = fixture(t, { installed: { beta: [{ id: rows[0].id, name: label }, { id: "stock", name: label }] } });
  const names = ["alpha", "beta", "gamma"];
  const providers = Object.fromEntries(names.toReversed().map(id => [id, { models: rows.toReversed() }]));
  write(c.models, { providers });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === c.models) reads++;
    return open(file, ...args);
  });
  const expected = names.flatMap(name => rows.slice(1).map(row => [name, row.id, true])
    .concat(name === "beta" ? [[name, "stock", false]] : []));
  const actual = [];
  let cursor, revision, pageIndex = 0;
  do {
    const limit = pageIndex++ % 2 ? 100 : 77;
    const page = await c.list({ query: "éQUIPE", limit, ...(cursor ? { cursor } : {}) });
    revision ??= page.revision;
    assert.equal(page.revision, revision);
    assert.equal(page.total, expected.length);
    assert.equal(page.models.length, Math.min(limit, expected.length - actual.length));
    actual.push(...page.models.map(row => [row.provider, row.id, row.editable]));
    assert.equal(!!page.nextCursor, actual.length < expected.length);
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(actual, expected);
  assert.equal(reads, 3, "one initial read and two bounded ranges");
  assert.equal((await c.providers()).total, names.length);
  assert.equal(reads, 3);
});

for (const count of [1300, 4300]) test(`an active model-page rebuild yields to cancellation and local saves (${count} rows)`, async t => {
  const c = fixture(t);
  const rows = Array.from({ length: count }, (_, i) => ({ id: "model-" + String(i).padStart(4, "0") }));
  set(c, { models: rows });
  const first = await c.list({ limit: 1 });
  const next = { limit: 1, cursor: first.nextCursor };
  const open = fs.openSync;
  let callback;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (file === c.models && callback) {
      setImmediate(callback);
      callback = undefined;
    }
    return open(file, ...args);
  });
  const frame = c.frame("models.list", next);
  callback = () => c.ctl.handleMessage({ type: "models_cancel", deviceId: c.deviceId, requestId: frame.requestId });
  await c.ctl.handleMessage(frame);
  assert.equal(callback, undefined);
  assert.equal(c.ctl.modelRequests.size, 0);
  assert.ok(!c.frames.some(reply => reply.requestId === frame.requestId));
  callback = () => set(c, { models: [{ id: "current" }] });
  rejected(await c.request("models.list", next), "stale_cursor");
  assert.equal(callback, undefined);
  const latest = await c.list({ provider: "local" });
  assert.equal(latest.total, 1);
  assert.equal(latest.models[0].id, "current");
  assert.notEqual(first.revision, latest.revision);
});
