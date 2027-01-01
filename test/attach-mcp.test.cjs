"use strict";

// No Pi launch, subprocess, shell, remote provider, or user profile.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomBytes, randomUUID } = require("node:crypto");
const { AttachController, piChildEnv, sealAckText } = require("../deploy/attach.cjs");
const { DATA_LIMITS, isMcpData } = require("../deploy/lib/contract.generated.mjs");

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-api-")));
  const workspace = path.join(root, "work 例");
  const profile = path.join(root, "profile");
  const global = path.join(profile, "mcp.json");
  const project = path.join(workspace, ".pi", "mcp.json");
  fs.mkdirSync(workspace);
  fs.mkdirSync(profile);
  const write = (file, doc) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(doc) + "\n");
  };
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const deviceId = "mcp-fixture";
  const marker = randomUUID();
  const ack = randomBytes(32);
  const env = { HOME: root, PI_CODING_AGENT_DIR: profile };
  const ctl = new AttachController({
    agentDir: profile, projects: [workspace], browseRoots: [root], sessionAccess: "projects", deviceId,
    env, attachFile: path.join(profile, "window.json"), exitHome: root, status: false,
    spawnImpl: () => assert.fail("A configuration read or write must not start a program"), writeOut() {}, exit() {},
  });
  const replies = [];
  ctl.authed = true;
  ctl.authMode = "key";
  ctl.archiveAckKey = () => ack;
  ctl.send = message => { replies.push(message); return true; };
  t.after(() => { ctl.shutdown(); fs.rmSync(root, { recursive: true, force: true }); });
  const ask = (op, params = {}) => {
    const requestId = "req-" + replies.length;
    const start = replies.length;
    ctl.handleMessage({ type: "mcp_request", op, requestId, deviceId, ...params });
    assert.equal(replies.length, start + 1);
    const reply = replies.at(-1);
    assert.equal(reply.type, "mcp_result");
    assert.equal(reply.deviceId, deviceId);
    assert.equal(reply.requestId, requestId);
    assert.equal(JSON.stringify(reply).includes(marker), false);
    assert.equal(JSON.stringify(reply).includes(profile), false);
    if (reply.ok) {
      assert.equal(isMcpData(op, reply.data), true);
      assert.ok(Buffer.byteLength(JSON.stringify(reply.data)) <= DATA_LIMITS.mcpBytes);
    } else {
      assert.deepEqual(Object.keys(reply).sort(), ["code", "deviceId", "ok", "requestId", "type"]);
    }
    return reply;
  };
  const query = params => ask("mcp.servers", params);
  const list = params => success(query(params));
  const update = (name, revision, change, args) =>
    ask("mcp.update", { name, ifRevision: revision, change, allowProcess: true, ...args });
  const settings = (name, revision, patch, args) => update(name, revision, { kind: "settings", patch }, args);
  const sealed = (name, ifRevision, edit, workspace = null, extra = {}, key = ack) => {
    const binding = randomBytes(16).toString("hex");
    const body = { type: "mcp.edit", deviceId, name, workspace, ifRevision, binding, edit, ...extra };
    return { kind: "sealed", binding, body: { enc: 1, ct: sealAckText(key, JSON.stringify(body)) } };
  };
  const change = (name, revision, edit, args = {}) =>
    update(name, revision, sealed(name, revision, edit, args.workspace), args);
  return { root, profile, global, project, workspace, ctl, env, marker, deviceId, replies,
    read, write, list, query, sealed, update, settings, change };
}
function success(reply) { assert.equal(reply.ok, true, reply.code); return reply.data; }
function reject(reply, code) { assert.equal(reply.ok, false); assert.equal(reply.code, code); }

test("saved MCP configuration is independent of rooms, hides every launch detail and preserves unknown and unsupported entries", t => {
  const f = fixture(t);
  const marker = f.marker;
  const http = { type: "streamable-http", url: "https://example.invalid/" + marker, headers: { [marker]: marker },
    oauth: { clientSecret: marker }, exposure: "codemode-deferred", enabled: false, timeout: 17 };
  const local = { command: marker, args: [marker], cwd: marker, env: { PRIVATE: marker, SECOND: marker },
    description: marker, toolExposure: { [marker]: "direct" }, vendor: { nested: marker } };
  const servers = {
    local, http, badSSE: { type: "sse", url: "https://example.invalid" }, broken: null,
    ["__proto__"]: { command: marker }, ["invalid/" + marker]: { command: marker },
  };
  f.write(f.global, { autoEnableCodemode: true, extras: [marker], mcpServers: servers });
  const first = f.list();
  assert.equal(first.workspace, null);
  assert.equal(first.total, 4);
  assert.equal(first.invalidCount, 4);
  assert.deepEqual(first.servers.map(row => row.name), ["badSSE", "broken", "http", "local"]);
  assert.ok(first.servers.slice(0, 2).every(row => !row.editable && row.transport === "unknown"));
  assert.deepEqual(first.servers[2], {
    name: "http", source: "global", transport: "http", editable: true, shadowsGlobal: false,
    enabled: false, exposure: "codemode", timeout: 17, hasCommand: false, hasArgs: false, hasUrl: true,
    hasCwd: false, hasDescription: false, envCount: 0, headerCount: 1, toolExposureCount: 0, hasManagedAuth: true,
  });
  assert.equal(first.servers[3].envCount, 2);
  assert.equal(first.servers[3].hasCommand && first.servers[3].hasCwd && first.servers[3].hasArgs, true);
  assert.equal(first.servers[3].toolExposureCount, 1);
  reject(f.settings("broken", first.revision, { enabled: false }), "unsupported");
  reject(f.settings("badSSE", first.revision, { enabled: true }), "unsupported");
  const edit = success(f.settings("local", first.revision, { exposure: "direct", timeout: 5, enabled: false }));
  assert.equal(edit.changed, true);
  assert.equal(edit.restartRequired, false);
  const saved = f.read(f.global);
  assert.equal(saved.autoEnableCodemode, true);
  assert.equal(JSON.stringify(saved.extras) === JSON.stringify([marker]), true);
  assert.equal(require("node:util").isDeepStrictEqual(saved.mcpServers.local, { ...local, exposure: "direct", timeout: 5, enabled: false }), true);
  assert.equal(JSON.stringify(saved.mcpServers.http) === JSON.stringify(http), true);
  assert.equal(saved.mcpServers.broken, null);
  assert.equal(Object.hasOwn(saved.mcpServers, "__proto__"), true);
  assert.equal(f.list().revision, edit.revision);
  if (process.platform !== "win32") assert.equal(fs.statSync(f.global).mode & 0o777, 0o600);
});

test("project overrides inherit the remaining user fields, preserve toolExposure and can be cleared individually", t => {
  const f = fixture(t);
  const scoped = { workspace: f.workspace };
  f.write(f.global, { mcpServers: {
    shared: { command: f.marker, enabled: true, timeout: 40, exposure: "direct", env: { KEY: f.marker } },
    hidden: { url: "https://example.invalid", enabled: false, auth: { provider: "provider" } },
  } });
  const base = fs.readFileSync(f.global);
  const page = f.list(scoped);
  assert.ok(page.servers.every(s => s.source === "inherited" && !s.shadowsGlobal));
  reject(f.settings("shared", page.revision, { timeout: 10 }, scoped), "unsupported");
  reject(f.update("shared", page.revision, { kind: "remove" }, scoped), "not_found");
  reject(f.change("shared", page.revision, { kind: "edit", transport: "stdio", command: "another" }, scoped), "unsupported");
  assert.equal(fs.existsSync(path.dirname(f.project)), false);
  assert.equal(success(f.settings("shared", page.revision, { enabled: null }, scoped)).changed, false);
  assert.equal(fs.existsSync(path.dirname(f.project)), false);
  f.ctl.onlineRooms = [{ id: "other", cwd: f.root }];
  const set = success(f.settings("shared", page.revision, { enabled: false, exposure: "hidden" }, scoped));
  assert.equal(set.restartRequired, false);
  assert.equal(set.server.source, "override");
  assert.equal(set.server.shadowsGlobal, true);
  assert.equal(set.server.timeout, 40);
  assert.equal(set.server.envCount, 1);
  assert.deepEqual(f.read(f.project), { mcpServers: { shared: { enabled: false, exposure: "hidden" } } });
  f.ctl.onlineRooms.push({ id: "owned", cwd: f.workspace });
  const partial = success(f.settings("shared", set.revision, { enabled: null }, scoped));
  assert.equal(partial.restartRequired, true);
  assert.equal(partial.server.enabled, true);
  assert.equal(partial.server.exposure, "hidden");
  assert.deepEqual(f.read(f.project).mcpServers.shared, { exposure: "hidden" });
  const clear = success(f.settings("shared", partial.revision, { exposure: null }, scoped));
  assert.equal(clear.removed, "shared");
  assert.equal(f.list(scoped).servers.find(row => row.name === "shared").source, "inherited");
  assert.deepEqual(f.read(f.project).mcpServers, {});
  f.write(f.project, { mcpServers: { shared: { enabled: false, toolExposure: { one: "hidden" } } } });
  const current = success(f.settings("shared", f.list(scoped).revision, { enabled: null }, scoped));
  assert.equal(current.server.toolExposureCount, 1);
  assert.deepEqual(f.read(f.project).mcpServers.shared, { toolExposure: { one: "hidden" } });
  assert.equal(fs.readFileSync(f.global).equals(base), true);
});

test("creating and removing an explicit project replacement never redirects or overwrites user credentials", t => {
  const f = fixture(t);
  const scoped = { workspace: f.workspace };
  f.write(f.global, { mcpServers: { docs: { url: "https://example.invalid", auth: { provider: f.marker } } } });
  const base = fs.readFileSync(f.global);
  const created = success(f.change("docs", f.list(scoped).revision, {
    kind: "create", transport: "stdio", enabled: false, command: "fixture",
  }, scoped));
  assert.equal(created.server.source, "project");
  assert.equal(created.server.shadowsGlobal, true);
  assert.equal(created.server.hasManagedAuth, false);
  assert.equal(created.server.transport, "stdio");
  assert.deepEqual(f.read(f.project), { mcpServers: { docs: { type: "stdio", command: "fixture", enabled: false } } });
  const removed = success(f.update("docs", created.revision, { kind: "remove" }, scoped));
  assert.equal(removed.removed, "docs");
  assert.equal(f.list(scoped).servers[0].hasManagedAuth, true);
  assert.equal(fs.readFileSync(f.global).equals(base), true);
  f.write(f.project, { mcpServers: {
    docs: { url: "https://else.invalid", auth: { provider: f.marker } },
    alone: { enabled: true },
  } });
  assert.equal(f.list(scoped).invalidCount, 2);
});

test("paging is stable on unchanged files, with cursors bound to query, offset, scope and current revision", t => {
  const f = fixture(t);
  const entries = Object.fromEntries(Array.from({ length: 235 }, (_, i) => [
    "tool-" + String(i).padStart(3, "0"), { command: f.marker, args: [f.marker], env: { SECRET: f.marker } },
  ]));
  f.write(f.global, { mcpServers: entries });
  const first = f.list();
  assert.equal(first.total, 235);
  assert.equal(first.servers.length, 50);
  const next = f.list({ cursor: first.nextCursor, limit: 100 });
  assert.equal(next.servers[0].name, "tool-050");
  assert.equal(next.servers.length, 100);
  const last = f.list({ cursor: next.nextCursor, limit: 100 });
  assert.equal(last.servers.length, 85);
  assert.equal(last.nextCursor, null);
  assert.equal(last.revision, first.revision);
  assert.equal(f.list({ query: "TOOL-1" }).total, 100);
  assert.equal(f.list({ query: f.marker }).total, 0);
  for (const args of [{ query: "tool" }, { workspace: f.workspace }, { cursor: first.nextCursor.slice(0, 17) + "49" }]) {
    reject(f.query({ cursor: first.nextCursor, ...args }), "stale_cursor");
  }
  reject(f.query({ limit: 101 }), "bad_args");
  reject(f.query({ cursor: "invalid" }), "bad_args");
  f.write(f.global, { mcpServers: { ...entries, changed: { command: f.marker } } });
  reject(f.query({ cursor: first.nextCursor }), "stale_cursor");
  f.write(f.global, { mcpServers: entries });
  assert.notEqual(f.list().revision, first.revision);
  reject(f.settings("tool-000", first.revision, { enabled: false }), "revision_conflict");
});

test("sealed map patches preserve invisible fields, case-match headers, and never run commands or overwrite unrelated entries", t => {
  const f = fixture(t);
  const name = "private";
  const marker = f.marker;
  f.write(f.global, { mcpServers: {
    [name]: { type: "streamable-http", url: "https://example.invalid/" + marker, headers: {
      Authorization: "Bearer " + marker, "X-Tenant": marker, "X-Custom": "!from-local-agent",
    }, protocol: "auto", extra: { untouched: true } },
    local: { command: marker, args: [marker], env: { ONE: marker, TWO: "!" + marker }, cwd: marker },
  } });
  const start = f.list();
  const edit = { kind: "edit", transport: "http" };
  const result = success(f.change(name, start.revision, { ...edit, headers: {
    "x-tenant": "other", Trace: marker, authorization: null,
  } }));
  assert.equal(result.server.headerCount, 3);
  const saved = f.read(f.global).mcpServers[name];
  assert.equal(saved.headers["X-Tenant"], "other");
  assert.equal(saved.headers["X-Custom"], "!from-local-agent");
  assert.equal(Object.hasOwn(saved.headers, "Authorization"), false);
  assert.equal(saved.headers.Trace === marker, true);
  assert.equal(saved.type, "streamable-http");
  assert.deepEqual(saved.extra, { untouched: true });
  reject(f.change(name, result.revision, { ...edit, headers: { Test: "a", test: "b" } }), "bad_args");
  const local = success(f.change("local", result.revision, {
    kind: "edit", transport: "stdio", env: { ONE: "changed", THREE: "" }, description: marker,
  }));
  assert.equal(local.server.hasDescription, true);
  assert.equal(local.server.envCount, 3);
  const localCfg = f.read(f.global).mcpServers.local;
  assert.equal(localCfg.env.TWO === "!" + marker && localCfg.args[0] === marker && localCfg.cwd === marker, true);
  reject(f.change("local", local.revision, { kind: "edit", transport: "stdio", command: "new" }), "credential_locked");
  reject(f.change("local", local.revision, { kind: "edit", transport: "stdio", args: ["fresh"] }), "credential_locked");
  const clean = success(f.change("local", local.revision, {
    kind: "edit", transport: "stdio", command: "new", env: null, args: [], description: null,
  }));
  assert.equal(clean.server.hasDescription || clean.server.hasArgs || clean.server.envCount > 0, false);
});

test("managed credentials and old headers cannot silently follow a changed destination", t => {
  const f = fixture(t);
  const url = "https://example.invalid/mcp";
  f.write(f.global, { mcpServers: {
    docs: { url, headers: { "X-Token": f.marker, Other: f.marker } },
    managed: { url, auth: { provider: f.marker } },
    oauth: { url, oauth: { clientSecret: f.marker } },
  } });
  const revision = f.list().revision;
  const form = { kind: "edit", transport: "http" };
  const next = "https://other.invalid/private";
  for (const name of ["managed", "oauth"]) {
    for (const patch of [{ url: next }, { newName: "elsewhere" }, { headers: { "X-Key": f.marker } }]) {
      reject(f.change(name, revision, { ...form, ...patch }), "credential_locked");
    }
  }
  reject(f.change("docs", revision, { ...form, url: next }), "credential_locked");
  reject(f.change("docs", revision, { ...form, url: next, headers: { Other: "another" } }), "credential_locked");
  const changed = success(f.change("docs", revision, { ...form, url: next, headers: { Other: null, "x-token": "fresh" } }));
  assert.equal(changed.server.headerCount, 1);
  assert.deepEqual(f.read(f.global).mcpServers.docs.headers, { "X-Token": "fresh" });
  const disabled = success(f.settings("managed", changed.revision, { enabled: false, timeout: 21 }));
  assert.equal(disabled.server.hasManagedAuth, true);
});

test("secret edits require one exact device, project, name, version, binding, valid inner schema, authenticated key and byte budget", t => {
  const f = fixture(t);
  const revision = f.list().revision;
  const edit = { kind: "create", transport: "stdio", command: f.marker, enabled: false };
  const send = (fields, key) => f.update("name", revision, f.sealed("name", revision, edit, null, fields, key));
  for (const fields of [{ type: "other" }, { workspace: f.workspace }, { deviceId: "another" }, { name: "other" },
    { ifRevision: "a".repeat(32) }, { binding: "b".repeat(32) }, { extra: 1 }, { edit: { ...edit, extra: 1 } }]) {
    reject(send(fields), "bad_args");
  }
  reject(send({}, randomBytes(32)), "key_mismatch");
  reject(f.change("name", revision, { ...edit, args: Array(31).fill("中".repeat(1000)) }), "payload_too_large");
  f.ctl.authMode = "shared";
  reject(send({}), "crypto_required");
  f.ctl.authMode = "key";
  f.ctl.archiveAckKey = () => null;
  reject(send({}), "crypto_required");
  assert.equal(fs.existsSync(f.global), false);
});

test("untrusted private input and unsupported transports are rejected before writing any configuration", t => {
  const f = fixture(t);
  const revision = f.list().revision;
  const local = { kind: "create", transport: "stdio", command: "demo", enabled: true };
  const http = { kind: "create", transport: "http", url: "https://example.invalid", enabled: true };
  const invalid = [
    { ...local, command: "!run" }, { ...local, enabled: null }, { ...local, command: "" },
    { ...local, env: { VAR: "   !run" } }, { ...local, env: { VAR: "$HOME" } }, { ...local, env: { VAR: "x\ny" } },
    { ...local, args: ["abc\0def"] }, { ...local, headers: {} }, { ...local, newName: "other" },
    { ...http, url: "http://example.invalid", headers: { Secret: f.marker } },
    { ...http, url: "https://user:password@example.invalid" }, { ...http, headers: { "bad name": "private" } },
    { ...http, url: "file:///example" }, { ...http, transport: "sse" }, { ...http, args: [] },
    { ...http, headers: { Host: "elsewhere" } },
  ];
  for (const edit of invalid) reject(f.change("test", revision, edit), "bad_args");
  for (const name of ["constructor", "__proto__", "prototype", "bad name", "path/name"]) {
    reject(f.change(name, revision, local), "bad_args");
  }
  reject(f.settings("test", revision, {}), "bad_args");
  reject(f.settings("test", revision, { command: f.marker }), "bad_args");
  reject(f.settings("test", revision, { enabled: true }, { allowProcess: undefined }), "bad_args");
  assert.equal(fs.existsSync(f.global), false);
  const result = success(f.change("test", revision, { ...http,
    url: "http://127.0.0.1:1/mcp", headers: { "X-Test": f.marker } }));
  assert.equal(result.server.headerCount, 1);
});

test("names, including hyphen and underscore aliases, cannot collide, and renames preserve the local entry", t => {
  const f = fixture(t);
  const initial = { command: "tool", args: [f.marker] };
  f.write(f.global, { mcpServers: { "my-cli": initial, other: { command: "other" } } });
  const revision = f.list().revision;
  const add = { kind: "create", transport: "stdio", command: "cli", enabled: true };
  reject(f.change("my_cli", revision, add), "name_conflict");
  reject(f.change("my-cli", revision, add), "name_conflict");
  reject(f.change("other", revision, { kind: "edit", transport: "stdio", newName: "my_cli" }), "name_conflict");
  const next = success(f.change("my-cli", revision, { kind: "edit", transport: "stdio", newName: "docs" }));
  assert.equal(next.server.name, "docs");
  const saved = f.read(f.global).mcpServers;
  assert.equal(Object.hasOwn(saved, "my-cli"), false);
  assert.equal(saved.docs.args[0] === f.marker, true);
  reject(f.change("my-cli", revision, add), "revision_conflict");
  reject(f.change("my-cli", next.revision, { kind: "edit", transport: "stdio", command: "test" }), "not_found");
});

test("relay or computer process restrictions prevent new execution even via reset or restoration of an override", t => {
  const f = fixture(t);
  const disabled = { allowProcess: false };
  f.write(f.global, { mcpServers: { one: { command: "local", enabled: false }, two: { command: "other" } } });
  const revision = f.list().revision;
  const create = { kind: "create", transport: "stdio", command: "local", enabled: false };
  reject(f.change("another", revision, create, disabled), "unsupported");
  reject(f.change("one", revision, { kind: "edit", transport: "stdio", args: ["changed"] }, disabled), "unsupported");
  reject(f.settings("one", revision, { enabled: null }, disabled), "unsupported");
  reject(f.settings("one", revision, { enabled: true }, disabled), "unsupported");
  const file = path.join(f.root, "host.env");
  for (const option of ["PI_REMOTE_DISABLE_SHELL=1", "PI_REMOTE_ALLOW_BASH=off"]) {
    fs.writeFileSync(file, option + "\n");
    f.ctl.childEnv = piChildEnv(file, f.env);
    reject(f.change("another", revision, create), "unsupported");
  }
  const timeout = success(f.settings("one", revision, { timeout: 300 }, disabled));
  assert.equal(timeout.server.timeout, 300);
  const scope = { workspace: f.workspace };
  const override = success(f.settings("two", f.list(scope).revision, { enabled: false }, scope));
  reject(f.update("two", override.revision, { kind: "remove" }, scope), "unsupported");
  f.ctl.childEnv = { PI_REMOTE_ALLOW_SHELL: "0" };
  success(f.update("two", override.revision, { kind: "remove" }, scope));
});

test("settings edits respect project identity, file locks, malformed data, cross-layer writes and unchanged revisions", t => {
  const f = fixture(t);
  const scoped = { workspace: f.workspace };
  const doc = { mcpServers: { one: { command: "demo", enabled: true } } };
  f.write(f.global, doc);
  const revision = f.list().revision;
  reject(f.query({ workspace: f.root }), "cwd_not_allowed");
  reject(f.query({ workspace: path.join(f.workspace, "child") }), "cwd_not_allowed");
  const same = success(f.settings("one", revision, { enabled: true }));
  assert.equal(same.changed || same.restartRequired, false);
  assert.equal(same.revision, revision);
  fs.mkdirSync(f.global + ".lock");
  reject(f.settings("one", revision, { enabled: false }), "busy");
  fs.rmdirSync(f.global + ".lock");
  const project = f.list(scoped);
  success(f.settings("one", revision, { timeout: 13 }));
  reject(f.settings("one", project.revision, { enabled: false }, scoped), "revision_conflict");
  assert.equal(fs.existsSync(f.project), false);
  fs.writeFileSync(f.global, "{");
  reject(f.query(), "internal");
  reject(f.settings("one", revision, { enabled: false }), "internal");
  assert.equal(fs.readFileSync(f.global, "utf8"), "{");
  f.write(f.global, doc);
  if (process.platform !== "win32") {
    const other = path.join(f.root, "private");
    fs.mkdirSync(other);
    fs.symlinkSync(other, path.dirname(f.project));
    reject(f.query(scoped), "cwd_not_allowed");
    fs.unlinkSync(path.dirname(f.project));
    fs.mkdirSync(path.dirname(f.project));
    fs.linkSync(f.global, f.project);
    reject(f.query(scoped), "cwd_not_allowed");
    reject(f.query(), "fs_denied");
  }
});

test("a concurrent local edit made while staging a project change is preserved, without creating a partial project file", t => {
  const f = fixture(t);
  f.write(f.global, { mcpServers: { one: { command: "local" } } });
  const scope = { workspace: f.workspace };
  const revision = f.list(scope).revision;
  const original = fs.chmodSync;
  const external = { mcpServers: { one: { command: "local", timeout: 25 } } };
  let intervened = false;
  fs.chmodSync = (file, mode) => {
    original(file, mode);
    if (!intervened && String(file).includes(".mcp.json.tmp-")) {
      intervened = true;
      f.write(f.global, external);
    }
  };
  try { reject(f.settings("one", revision, { enabled: false }, scope), "revision_conflict"); }
  finally { fs.chmodSync = original; }
  assert.equal(intervened, true);
  assert.deepEqual(f.read(f.global), external);
  assert.equal(fs.existsSync(f.project), false);
  assert.deepEqual(fs.readdirSync(path.dirname(f.project)), []);
  assert.deepEqual(fs.readdirSync(f.profile), ["mcp.json"]);
});

test("implicit Pi OAuth bindings remain on this computer even when mcp.json has no explicit oauth field", t => {
  const f = fixture(t);
  const loginFile = path.join(f.profile, "mcp-auth.json");
  const url = "https://example.invalid/docs/" + f.marker;
  const http = { kind: "edit", transport: "http" };
  f.write(f.global, { mcpServers: { "cloud-docs": { url }, other: { url } } });
  const first = f.list();
  assert.equal(first.servers.some(row => row.hasManagedAuth), false);
  f.write(loginFile, { ["mcp__cloud_docs|" + url]: { tokens: { access: f.marker } } });
  const prior = fs.readFileSync(loginFile);
  const current = f.list();
  assert.equal(current.servers[0].hasManagedAuth, true);
  assert.equal(current.servers[1].hasManagedAuth, false);
  reject(f.settings("cloud-docs", first.revision, { enabled: false }), "revision_conflict");
  reject(f.change("cloud-docs", current.revision, { ...http, newName: "renamed" }), "credential_locked");
  reject(f.change("cloud-docs", current.revision, { ...http, headers: { Demo: "value" } }), "credential_locked");
  reject(f.change("cloud-docs", current.revision, { ...http, url: "https://other.invalid" }), "credential_locked");
  const removed = success(f.update("cloud-docs", current.revision, { kind: "remove" }));
  reject(f.change("cloud-docs", removed.revision, { kind: "create", transport: "http", url, enabled: true }), "credential_locked");
  assert.equal(fs.readFileSync(loginFile).equals(prior), true);
  f.write(loginFile, { [url]: { tokens: { access: f.marker } } });
  assert.equal(f.list().servers[0].hasManagedAuth, true);
});
