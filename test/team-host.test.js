"use strict";

const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { fixture, service, cleanup } = require("./helpers/team");
const { startHost, enrollHost, resumeEnrollment, collect, samePath } = require("../team/host");
const { piOptions, findPiPackage, resolveBinEntry } = require("../team/pi");
const { RESPONSE_BYTES } = require("../team/jobs");

test("loading the device worker does not initialize the team server or its database modules", () => {
  const result = require("node:child_process").spawnSync(process.execPath, [
    "-e", [
      "const worker = require(process.argv[1]);",
      "if (typeof worker.startHost !== 'function' || typeof worker.enrollHost !== 'function') process.exit(1);",
      "if (require.cache[process.argv[2]] || require.cache[process.argv[3]]) process.exit(2);",
      "require(process.argv[2]); require(process.argv[3]);",
      "const unnecessary = process.argv.slice(4).filter(name => require.cache[name]);",
      "console.log(JSON.stringify(unnecessary.map(name => require('node:path').basename(name))));",
    ].join("\n"), require.resolve("../team/host"), require.resolve("../team/worker"), require.resolve("../team/pi"),
    ...["../team/server", "../team/database", "../team/jobs", "../team/protocol/openapi.cjs", "../relay/web"].map(name => require.resolve(name)),
  ], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test("the bundled team prompt replaces Pi's working directory without exposing tools", () => {
  const { default: configure, ready } = require("../team/private-prompt.mjs");
  const handlers = new Map();
  configure({ on: (event, handler) => handlers.set(event, handler) });
  const notes = [];
  handlers.get("session_start")({}, { ui: { notify: (...args) => notes.push(args) } });
  assert.deepEqual(notes, [[ready, "info"]]);
  const { systemPrompt } = handlers.get("before_agent_start")({
    systemPrompt: "User profile <cwd>/private/project/empty</cwd>",
  });
  assert.match(systemPrompt, /text-only assistant/);
  assert.doesNotMatch(systemPrompt, /<cwd>|profile|project|empty/);
  assert.equal(handlers.size, 2);
});

async function until(fn) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(25);
  }
  throw new Error("expected condition did not become true");
}

test("only individually selected regular UTF-8 snapshots can be shared", t => {
  const { root } = fixture(t);
  const forShare = path.join(root, "workspace");
  fs.mkdirSync(forShare);
  for (const name of ["readme.txt",".env","auth.json","id_rsa","host.json","secret.pem"]) {
    fs.writeFileSync(path.join(forShare, name), "a note");
  }
  fs.writeFileSync(path.join(forShare, "large.md"), Buffer.alloc(100000, 97));
  fs.writeFileSync(path.join(forShare, "binary"), Buffer.from([0xff, 0xf0, 0]));
  fs.writeFileSync(path.join(forShare, "private.md"), "-----BEGIN PRIVATE KEY-----");
  if (process.platform !== "win32") {
    fs.symlinkSync("readme.txt", path.join(forShare, "linked.txt"));
    assert.throws(() => collect(forShare, ["linked.txt"]));
  }
  for (const name of ["../readme.txt", ".env","auth.json","host.json","id_rsa","secret.pem","large.md","binary","private.md"]) {
    assert.throws(() => collect(forShare, [name]));
  }
  assert.throws(() => collect(forShare, ["readme.txt","readme.txt"]));
  assert.deepEqual(collect(forShare, ["readme.txt"]), [{ name: "readme.txt", content: "a note" }]);
  const run = piOptions(root);
  assert.equal(run.env.PI_CODING_AGENT_DIR, fs.realpathSync(path.join(root, "pi")));
  assert.notEqual(run.env.HOME, process.env.HOME);
  assert.equal(run.env.PI_REMOTE_VIEWER_TOKEN, undefined);
  assert.equal(run.env.OPENAI_API_KEY, undefined);
  assert.notEqual(run.cwd, forShare);
});

test("host setup stops at an inconsistent service receipt before opening the project or creating local state", async t => {
  const f = await service(t);
  const { createServer } = require("node:http");
  const ticket = await f.owner.call("admin/projects", {
    ...await f.owner.guard(), device: "Workstation", name: "Example",
  });
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push(req.method);
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json", "X-Request-Id": "1".repeat(32) });
    res.end(JSON.stringify({
      ok: true, requestId: "2".repeat(32), data: { mode: "team", version: 2, team: { id: f.first.id, name: "Lab" } },
    }));
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  cleanup(t, () => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections(); }));
  const server = "http://127.0.0.1:" + proxy.address().port;
  const dir = path.join(f.root, "setup");
  await assert.rejects(enrollHost({ server, code: ticket.code, dir, confirm: () => true }), { code: "wrong_team" });
  assert.deepEqual(seen, ["GET"]);
  assert.equal(fs.existsSync(dir), false);
});

test("enrollment rechecks the selected snapshot after confirmation without consuming a changed selection", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "worker");
  const source = path.join(f.root, "Notes.md");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Desk", name: "Review" });
  const settings = { dir, server: f.base, code: ticket.code, root: f.root, share: ["Notes.md"], grantOwner: true };
  fs.writeFileSync(source, "Draft A");
  for (const change of [() => fs.writeFileSync(source, "Draft B"), () => fs.unlinkSync(source)]) {
    await assert.rejects(enrollHost({ ...settings, confirm({ files }) {
      assert.deepEqual(files, ["Notes.md"]);
      change();
      return true;
    } }), { code: "file_changed" });
    assert(!fs.existsSync(dir));
    const current = await f.owner.call("admin/projects/" + ticket.id);
    assert.equal(current.project.enrolled, false);
    assert.equal(current.version, ticket.version);
  }
  fs.writeFileSync(source, "Reviewed version");
  const result = await enrollHost({ ...settings, confirm: () => true });
  assert.equal(result.project, ticket.id);
  const base = "projects/" + ticket.id;
  const { files } = await f.owner.call(base);
  assert.deepEqual(files.map(file => file.name), ["Notes.md"]);
  assert.equal((await f.owner.call(base + "/files/" + files[0].id)).content, "Reviewed version");
});

test("device approval, enrollment identity, scoped worker and cancellation all travel over live connections", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "host");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Laptop", name: "A" });
  const settings = { dir, server: f.base, code: ticket.code, root: f.root, grantOwner: true };
  await assert.rejects(enrollHost({ ...settings, confirm: () => false }), { code: "not_confirmed" });
  assert(!fs.existsSync(dir));
  const accepted = await enrollHost({ ...settings, confirm: details =>
    details.project.id === ticket.id && details.project.operator === "Owner" && details.files.length === 0 });
  assert.equal(accepted.project, ticket.id);
  assert(!fs.readFileSync(path.join(dir, "host.json"), "utf8").includes(ticket.code));
  const turns = [];
  const aborted = [];
  const online = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  const host = startHost({
    dir, log: state => { if (state === "online") online.resolve(); },
    onStop: rejected.resolve,
    execute: (job, delta, signal) => {
      turns.push(job);
      if (job.message === "stop here") {
        return new Promise(resolve => signal.addEventListener("abort", () => {
          aborted.push(job.taskId);
          resolve({ state: "interrupted" });
        }));
      }
      delta("hello");
      return { state: "done", text: "hello" };
    },
  });
  cleanup(t, () => host.close());
  await online.promise;
  const p = (await f.owner.call("projects")).items[0];
  assert.equal(p.online, true);
  assert.equal(p.bits, 127);
  const conversation = await f.owner.start(p.id, { title: "Test" });
  const target = conversation.id;
  const send = message => f.owner.submit(target, { message, operationId: randomUUID() });
  await send("hello?");
  await until(async () => (await f.owner.history(target)).items.length === 2);
  const second = await send("stop here");
  await until(() => turns.length === 2);
  assert.deepEqual(turns[1].history.map(row => row.body), ["hello?", "hello"]);
  await f.owner.decide(second.id, { action: "cancel", taskRevision: 2 });
  await until(() => aborted.length);
  await send("next");
  await until(async () => (await f.owner.history(target)).items.length === 5);
  assert.equal(turns.length, 3);
  await f.owner.call("admin/projects/" + p.id, { ...await f.owner.guard(), projectRevision: p.revision }, 200, "DELETE");
  assert.equal(await rejected.promise, "host_rejected");
});

test("separate approval is mandatory, delayed work is rechecked and an offer has no message", async t => {
  const f = await service(t);
  const p = await f.project("Host", true);
  const thread = await f.owner.start(p.id, { title: "Test" });
  const member = await f.member("Reviewer");
  const grants = { [p.id]: 35 };
  await f.owner.edit(member.member.id, grants);
  const reviewer = await f.login(member.key);
  const host = await f.connect(p.key, true);
  const send = (due = null) => f.owner.submit(thread.id, { message: "approval", operationId: randomUUID(), due });
  const rejected = await send();
  assert.equal(rejected.state, "approval");
  await f.owner.decide(rejected.id, { action: "approve" }, 403);
  await reviewer.decide(rejected.id, { action: "reject" });
  const job = await send();
  await reviewer.decide(job.id, { action: "approve" });
  const offer = await host.wait("offer");
  assert.equal(offer.taskId, job.id);
  assert.equal(offer.message, undefined);
  await f.owner.edit(member.member.id, { [p.id]: 0 });
  host.send({ type: "claim", taskId: offer.taskId });
  assert.equal((await host.wait("skip")).taskId, offer.taskId);
  assert.equal((await f.owner.history(thread.id)).items.length, 0);
  await f.owner.edit(member.member.id, grants);
  const another = await f.login(member.key);
  const due = Date.now() + 500;
  const scheduled = await send(due);
  await another.decide(scheduled.id, { action: "approve" });
  const delayed = await host.wait("offer");
  assert.equal(delayed.taskId, scheduled.id);
  assert(Date.now() >= due);
  host.send({ type: "claim", taskId: scheduled.id });
  await host.wait("run");
  await f.owner.remove(thread.id);
  assert.equal((await host.wait("abort")).taskId, scheduled.id);
  await f.owner.history(thread.id, 404);
});

test("a relay restart cannot replay a dispatched request, and stale sessions stop working", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Laptop");
  const thread = await f.owner.start(p.id, { title: "Test" });
  const host = await f.connect(p.key, true);
  const payload = { message: "once", operationId: randomUUID() };
  const path = thread.id;
  const job = await f.owner.submit(path, payload);
  await host.wait("offer");
  host.send({ type: "claim", taskId: job.id });
  await host.wait("run");
  await f.app.close();
  const fresh = await service(t, setup);
  assert.equal((await fetch(fresh.api + "me", { headers: { Authorization: "Bearer " + f.owner.session } })).status, 401);
  const retry = await fresh.owner.submit(path, payload);
  assert.equal(retry.id, job.id);
  assert.equal(retry.state, "interrupted");
  assert.equal((await fresh.owner.call("tasks/" + job.id)).issue, "server_restart");
  const next = await fresh.owner.submit(path, { message: "next", operationId: randomUUID() });
  const restored = await fresh.connect(p.key, true);
  assert.equal((await restored.wait("offer")).taskId, next.id);
});

test("a reviewer change previews all affected work and rejects a stale confirmation", async t => {
  const f = await service(t);
  const p = await f.project("Review", true);
  const thread = await f.owner.start(p.id, { title: "Task" });
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(reviewer.member.id, { [p.id]: 35 });
  const current = await f.login(reviewer.key);
  const decision = await f.owner.submit(thread.id, { message: "review", operationId: randomUUID() });
  const body = await f.owner.planEdit(reviewer.member.id, undefined, { active: false });
  await current.decide(decision.id, { action: "approve" });
  const status = (await f.owner.call("admin/members")).items.find(m => m.id === reviewer.member.id);
  assert.equal(status.impact.queued, 1);
  await f.owner.call("admin/members/" + status.id, body, 409, "PATCH");
  assert.equal((await current.call("me")).member.name, "Reviewer");
  body.impact = status.impact;
  await f.owner.call("admin/members/" + status.id, body, 200, "PATCH");
  const items = (await f.owner.call("projects/" + p.id + "/tasks/history")).items;
  assert.equal(items[0].state, "interrupted");
  assert.equal(items[0].issue, "permissions_changed");
  await f.owner.decide(decision.id, { action: "dismiss", taskRevision: 3 });
  assert.equal((await f.owner.summary(p.id)).total, 0);
});

test("piOptions allowlists safe proxy, CA, and Windows system vars while isolating credentials", t => {
  const { root } = fixture(t);
  const fakeEnv = {
    PATH: "/usr/bin",
    HOME: "/personal/home",
    USERPROFILE: "/personal/home",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/corp.pem",
    HTTP_PROXY: "http://proxy.local:8080",
    HTTPS_PROXY: "http://proxy.local:8443",
    NO_PROXY: "localhost,127.0.0.1",
    http_proxy: "http://proxy.local:8080",
    https_proxy: "http://proxy.local:8443",
    no_proxy: "localhost",
    OPENAI_API_KEY: "sk-secret",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    PI_API_KEY: "pi-secret",
    PI_REMOTE_VIEWER_TOKEN: "viewer-secret",
    ALL_PROXY: "socks5://should-not-leak",
  };
  const posix = piOptions(root, fakeEnv, "linux");
  assert.equal(posix.env.NODE_EXTRA_CA_CERTS, "/etc/ssl/corp.pem");
  assert.equal(posix.env.HTTP_PROXY, "http://proxy.local:8080");
  assert.equal(posix.env.HTTPS_PROXY, "http://proxy.local:8443");
  assert.equal(posix.env.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(posix.env.http_proxy, "http://proxy.local:8080");
  assert.equal(posix.env.https_proxy, "http://proxy.local:8443");
  assert.equal(posix.env.no_proxy, "localhost");
  assert.equal(posix.env.OPENAI_API_KEY, undefined);
  assert.equal(posix.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(posix.env.PI_API_KEY, undefined);
  assert.equal(posix.env.PI_REMOTE_VIEWER_TOKEN, undefined);
  assert.equal(posix.env.ALL_PROXY, undefined);
  assert.notEqual(posix.env.HOME, fakeEnv.HOME);
  assert.notEqual(posix.env.USERPROFILE, fakeEnv.USERPROFILE);

  const win = piOptions(root, {
    ...fakeEnv,
    Path: "C:\\Windows\\System32",
    comspec: "C:\\Windows\\System32\\cmd.exe",
    pathext: ".COM;.EXE;.CMD",
    windir: "C:\\Windows",
    systemroot: "C:\\Windows",
  }, "win32");
  assert.equal(win.env.ComSpec, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(win.env.PATHEXT, ".COM;.EXE;.CMD");
  assert.equal(win.env.WINDIR, "C:\\Windows");
  assert.equal(win.env.SystemRoot, "C:\\Windows");
  assert.equal(win.env.APPDATA, win.env.HOME);
  assert.equal(win.env.LOCALAPPDATA, win.env.HOME);
  assert.equal(win.env.OPENAI_API_KEY, undefined);
  assert.equal(win.env.PI_API_KEY, undefined);
});

test("a dedicated worker key is scoped to the selected custom provider and its current private profile", t => {
  const { root } = fixture(t);
  const field = "PI_REMOTE_TEAM_MODEL_API_KEY";
  const env = { [field]: "dedicated-test-value", OTHER_API_KEY: "personal-test-value" };
  const options = (provider, vars = env) => piOptions(root, vars, "linux", provider).env;
  const file = path.join(options("private").PI_CODING_AGENT_DIR, "models.json");
  assert.equal(options("private")[field], undefined);
  const configure = apiKey => fs.writeFileSync(file, JSON.stringify({ providers: { private: { apiKey } } }));
  configure("$" + field);
  assert.equal(options("private")[field], env[field]);
  assert.equal(options("private").OTHER_API_KEY, undefined);
  assert.equal(options("personal")[field], undefined);
  assert.equal(options()[field], undefined);
  for (const vars of [{}, { [field]: "" }, { [field]: "  " }]) {
    assert.throws(() => options("private", vars), { code: "model_key_required" });
  }
  const windows = piOptions(root, { [field.toLowerCase()]: env[field] }, "win32", "private");
  assert.equal(windows.env[field], env[field]);
  configure("$OTHER_API_KEY");
  assert.equal(options("private")[field], undefined);
  assert.equal(options("private").OTHER_API_KEY, undefined);
  fs.writeFileSync(file, "{");
  assert.equal(options("private")[field], undefined);
});

test("resolveBinEntry and findPiPackage handle string bin, object bin, Volta, pnpm, nvm, and samePath", t => {
  const { root } = fixture(t);
  const makePkg = pkgDir => {
    fs.mkdirSync(path.join(pkgDir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "dist", "cli.js"), "// cli\n");
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({
      name: "@earendil-works/pi-coding-agent",
      version: "1.10.0",
      bin: "./dist/cli.js",
    }));
  };

  // String bin + object bin + escape rejection
  const strPkg = path.join(root, "str-pkg");
  makePkg(strPkg);
  assert.equal(resolveBinEntry(strPkg, "./dist/cli.js"), fs.realpathSync(path.join(strPkg, "dist", "cli.js")));
  assert.equal(resolveBinEntry(strPkg, { pi: "./dist/cli.js" }), fs.realpathSync(path.join(strPkg, "dist", "cli.js")));
  fs.writeFileSync(path.join(root, "outside.js"), "");
  assert.throws(() => resolveBinEntry(strPkg, "../outside.js"), { code: "pi_required" });
  assert.throws(() => resolveBinEntry(strPkg, undefined), { code: "pi_required" });

  // Volta layout
  const voltaHome = path.join(root, "volta");
  const voltaPkg = path.join(voltaHome, "tools", "image", "packages", "@earendil-works", "pi-coding-agent", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  makePkg(voltaPkg);
  fs.mkdirSync(path.join(voltaHome, "bin"), { recursive: true });
  const voltaBin = path.join(voltaHome, "bin", "pi");
  fs.writeFileSync(voltaBin, "#!/bin/sh\n");
  assert.equal(findPiPackage(voltaBin, { platform: "linux", env: { VOLTA_HOME: voltaHome }, home: root }).packageDir, fs.realpathSync(voltaPkg));

  // pnpm global/5 layout
  const pnpmHome = path.join(root, "pnpm");
  const pnpmPkg = path.join(pnpmHome, "global", "5", "node_modules", "@earendil-works", "pi-coding-agent");
  makePkg(pnpmPkg);
  const pnpmBin = path.join(pnpmHome, "pi");
  fs.writeFileSync(pnpmBin, "#!/bin/sh\n");
  assert.equal(findPiPackage(pnpmBin, { platform: "linux", env: { PNPM_HOME: pnpmHome }, home: root }).packageDir, fs.realpathSync(pnpmPkg));

  // pnpm shim reference
  const shimDir = path.join(root, "shim");
  const shimPkg = path.join(shimDir, "node_modules", ".pnpm", "@earendil-works+pi-coding-agent@1.10.0", "node_modules", "@earendil-works", "pi-coding-agent");
  makePkg(shimPkg);
  const shimBin = path.join(shimDir, "pi.cmd");
  fs.writeFileSync(shimBin, `"%~dp0\\node_modules\\.pnpm\\@earendil-works+pi-coding-agent@1.10.0\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js" %*\n`);
  assert.equal(findPiPackage(shimBin, { platform: "linux", env: {}, home: path.join(root, "empty-home") }).packageDir, fs.realpathSync(shimPkg));

  // nvm layout
  const nvmDir = path.join(root, "nvm");
  const nvmPkg = path.join(nvmDir, "versions", "node", "v22.20.0", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  makePkg(nvmPkg);
  fs.mkdirSync(path.join(nvmDir, "versions", "node", "v22.20.0", "bin"), { recursive: true });
  assert.equal(findPiPackage("", { platform: "linux", env: { NVM_DIR: nvmDir }, home: path.join(root, "empty-home") }).packageDir, fs.realpathSync(nvmPkg));

  // Windows case-insensitive realpathSync comparison
  assert.equal(samePath("C:\\Users\\Alice\\file.txt", "c:\\users\\alice\\file.txt", "win32"), true);
  assert.equal(samePath("/Users/Alice/file.txt", "/users/alice/file.txt", "linux"), false);
});

test("startHost keeps running when a turn exceeds 192 KiB or returns invalid output", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "host-robust");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Box", name: "Robust" });
  await enrollHost({ dir, server: f.base, code: ticket.code, root: f.root, grantOwner: true, confirm: () => true });
  const logs = [];
  const online = Promise.withResolvers();
  let stopped = false;
  const host = startHost({
    dir,
    log: state => { logs.push(state); if (state === "online") online.resolve(); },
    onStop: () => { stopped = true; },
    execute: (job, delta) => {
      if (job.message === "big-delta") {
        delta("x".repeat(RESPONSE_BYTES + 1));
        return { state: "done", text: "ignored" };
      }
      if (job.message === "big-result") return { state: "done", text: "y".repeat(RESPONSE_BYTES + 1) };
      return { state: "done", text: "recovered" };
    },
  });
  cleanup(t, () => host.close());
  await online.promise;
  const p = (await f.owner.call("projects")).items[0];
  const conv = await f.owner.start(p.id, { title: "Robust" });
  const send = message => f.owner.submit(conv.id, { message, operationId: randomUUID() });
  await send("big-delta");
  await send("big-result");
  await send("ok");
  await until(async () => (await f.owner.history(conv.id)).items.at(-1)?.body === "recovered");
  assert.equal(stopped, false);
  assert(logs.some(line => line.includes("turn_failed: response_too_large")));
  assert(logs.some(line => line.includes("turn_failed: bad_message")));
});

async function lifecycleHost(t, options = {}) {
  const f = await service(t);
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Project", device: "Laptop" });
  const dir = path.join(f.root, "worker");
  await enrollHost({ dir, server: f.base, code: ticket.code, confirm: () => true, grantOwner: true });
  const ready = Promise.withResolvers();
  const host = startHost({
    dir, execute: options.execute ?? (() => ({ state: "failed" })),
    log(state) {
      if (state === "online") ready.resolve();
      options.log?.(state, host);
    },
  });
  cleanup(t, () => host.close());
  return { f, host, online: ready.promise, project: ticket.id };
}

test("stopping a worker during startup leaves no partial connection or retry", async t => {
  const notifications = [];
  const { host } = await lifecycleHost(t, { log: state => notifications.push(state) });
  const first = host.close();
  const second = host.close();
  await Promise.all([first, second]);
  assert.deepEqual(notifications, []);
});

test("close drains the actual client socket and is safe to call twice", async t => {
  const { WebSocket } = require("ws");
  const { host, online } = await lifecycleHost(t);
  await online;
  const original = WebSocket.prototype.terminate;
  const sockets = [];
  t.mock.method(WebSocket.prototype, "terminate", function () {
    if (this.url) sockets.push(this);
    return original.call(this);
  });
  const closing = host.close();
  await closing;
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].readyState, WebSocket.CLOSED);
  await host.close();
  assert.equal(sockets.length, 1);
});

test("closing a worker drains its interrupted model before returning to the installer", async t => {
  const running = Promise.withResolvers(), finish = Promise.withResolvers();
  const { f, host, online, project } = await lifecycleHost(t, {
    execute(job, progress, signal) {
      running.resolve(signal);
      return finish.promise;
    },
  });
  cleanup(t, () => finish.resolve({ state: "interrupted" }));
  await online;
  const thread = await f.owner.start(project, { title: "Stop" });
  const task = await f.owner.submit(thread.id, { message: "In progress" });
  const signal = await running.promise;
  let closed = false;
  const first = host.close().then(() => { closed = true; });
  const second = host.close();
  assert.equal(signal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  finish.resolve({ state: "done", text: "Late answer" });
  await Promise.all([first, second]);
  await until(async () => (await f.owner.call("projects/" + project + "/tasks/history")).items
    .some(item => item.id === task.id && item.state === "interrupted"));
  assert.deepEqual((await f.owner.history(thread.id)).items.map(row => row.body), ["In progress"]);
});

test("a stop requested by a reconnect notification cannot schedule another connection", async t => {
  const closing = Promise.withResolvers();
  let scheduled = 0;
  const { f, online } = await lifecycleHost(t, {
    log(state, host) {
      if (state !== "reconnecting") return;
      closing.resolve(host.close());
      // Observe only the synchronous remainder of this notification. Avoid
      // racing the randomized retry interval or changing the service clock.
      const original = setTimeout;
      const probe = t.mock.method(globalThis, "setTimeout", (...args) => {
        scheduled++;
        const timer = original(...args);
        clearTimeout(timer);
        return timer;
      });
      queueMicrotask(() => probe.mock.restore());
    },
  });
  await online;
  await f.app.close();
  await closing.promise;
  assert.equal(scheduled, 0);
});

test("one-sided TCP loss lets the same process resume but never admits a second worker", async t => {
  const { once } = require("node:events");
  const net = require("node:net");
  const f = await service(t);
  const project = await f.project("Desk");
  const thread = await f.owner.start(project.id, { title: "Recovery" });
  const pairs = [];
  const proxy = net.createServer(client => {
    const upstream = net.connect(f.app.port, "127.0.0.1");
    pairs.push({ client, upstream });
    for (const s of [client, upstream]) s.on("error", () => s.destroy());
    client.pipe(upstream, { end: false });
    upstream.pipe(client, { end: false });
    upstream.on("close", () => client.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanup(t, () => {
    for (const pair of pairs) { pair.upstream.destroy(); pair.client.destroy(); }
    return new Promise(resolve => proxy.close(resolve));
  });
  const dir = path.join(f.root, "agent");
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify({
    server: "http://127.0.0.1:" + proxy.address().port, team: f.first.id, project: project.id, key: project.key,
  }), { mode: 0o600 });
  const turns = [];
  const events = [];
  const host = startHost({
    dir, log: e => events.push(e),
    execute: (job, _, signal) => {
      turns.push(job.taskId);
      if (turns.length === 1) return new Promise(resolve =>
        signal.addEventListener("abort", () => resolve({state:"interrupted"}), { once:true }));
      return { state:"done", text:"recovered" };
    },
  });
  cleanup(t, () => host.close());
  await until(() => events.includes("online"));
  const duplicate = Promise.withResolvers();
  const second = startHost({ dir, onStop: duplicate.resolve, execute: async () => ({ state:"failed" }) });
  cleanup(t, () => second.close());
  await until(() => pairs.length === 2);
  assert.equal(await duplicate.promise, "host_in_use");
  const send = message => f.owner.submit(thread.id, {message, operationId: randomUUID()});
  const first = await send("in flight");
  await until(() => turns.length === 1);
  const {client,upstream} = pairs[0];
  client.unpipe(upstream);
  upstream.unpipe(client);
  client.destroy();
  const next = await send("after split");
  await until(() => events.filter(e => e === "online").length === 2);
  await until(async () => (await f.owner.history(thread.id)).items.length === 3);
  assert.deepEqual(turns, [first.id,next.id]);
  const pending = (await f.owner.call("projects/" + project.id + "/tasks/history")).items;
  assert.equal(pending.find(job => job.id === first.id).state, "interrupted");
  assert.equal(pending.find(job => job.id === first.id).issue, "worker_disconnected");
});

test("enrollment survives a lost commit reply and a failed confirmation without consuming a second ticket", async t => {
  const { once } = require("node:events");
  const http = require("node:http");
  const f = await service(t);
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name:"Docs", device:"Desk" });
  const dir = path.join(f.root,"recovery");
  let commits = 0, checks = 0;
  const proxy = http.createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const r = await fetch(f.base + req.url, { method:req.method, headers:{"Content-Type":"application/json"},
      body:bytes.length ? Buffer.concat(bytes) : undefined });
    const data = await r.text();
    if (req.url.endsWith("/hosts/enrollments") && r.ok) { commits++; return res.destroy(); }
    if (req.url.endsWith("/hosts/confirmations") && ++checks === 1) return res.destroy();
    res.writeHead(r.status, {"Content-Type":"application/json"});
    res.end(data);
  });
  proxy.listen(0,"127.0.0.1");
  await once(proxy,"listening");
  cleanup(t, () => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const settings = {dir, server:"http://127.0.0.1:" + proxy.address().port, code:ticket.code, root:f.root, grantOwner:true, confirm:()=>true};
  await assert.rejects(enrollHost(settings), {code:"enrollment_pending"});
  assert.equal(commits,1);
  const stage = path.join(dir,"host.pending.json");
  assert(!fs.readFileSync(stage,"utf8").includes(ticket.code));
  assert(!fs.existsSync(path.join(dir,"host.json")));
  await assert.rejects(enrollHost({...settings,server:f.base}), {code:"host_dir_in_use"});
  const result = await enrollHost(settings);
  assert.equal(result.project,ticket.id);
  assert.equal(commits,1);
  assert(!fs.existsSync(stage));
  const {key} = JSON.parse(fs.readFileSync(path.join(dir,"host.json")));
  const live = await f.connect(key,true);
  assert.equal(live.ready.projectId,ticket.id);
});

test("replacing an enrolled host requires fresh administrator proof and preserves only project history", async t => {
  const f = await service(t);
  const p = await f.project("Office");
  const thread = await f.owner.start(p.id, {title:"Keep"});
  const path = "threads/" + thread.id + "/messages";
  const guest = await f.member("Guest");
  await f.owner.edit(guest.member.id,{[p.id]:3});
  const reader = await f.login(guest.key);
  const host = await f.connect(p.key,true);
  const send = (message, projectRevision = 1) => f.owner.submit(thread.id, {operationId: randomUUID(),message,projectRevision});
  const first = await send("past");
  await host.wait("offer");
  host.send({type: "claim", taskId:first.id});
  await host.wait("run");
  host.send({type: "result", taskId:first.id, state:"done", text:"kept"});
  await until(async () => (await reader.call(path)).items.length === 2);
  await send("queued");
  const reset = "admin/projects/" + p.id + "/replacements";
  const body = {...await f.owner.guard(),projectRevision:p.revision};
  await f.owner.call(reset,{...body,proof:undefined},403);
  await reader.call(reset,{...body,proof:reader.key},403);
  await f.owner.call(reset,{...body,projectRevision:p.revision+1},409);
  const replacement = await f.owner.call(reset,body);
  assert.equal(await host.closed,4001);
  await reader.call(path,null,404);
  const enrolled = await f.enroll({code:replacement.code,projectId:p.id,approval:false,
    grantOwner: true,files:[]});
  assert.equal(enrolled.id,p.id);
  await reader.call(path,null,404);
  const project = await f.owner.call("projects/"+p.id);
  assert.deepEqual(project.files,[]);
  assert.equal((await f.owner.summary(p.id)).total,0);
  assert.deepEqual((await f.owner.call(path)).items.map(m=>m.body),["past","kept"]);
  await f.anonymous("hosts/confirmations",{key:p.key,projectId:p.id},401);
  const newPeer = await f.connect(enrolled.key,true);
  const next = await send("next", enrolled.revision);
  assert.equal((await newPeer.wait("offer")).taskId,next.id);
});

test("lost enrollment verification binds the exact local record, target server, team and project", async t => {
  const http = require("node:http");
  const { once } = require("node:events");
  const f = await service(t);
  const other = await service(t);
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Board", device: "Studio" });
  const dir = path.join(f.root, "pending");
  const stage = path.join(dir, "host.pending.json"), config = path.join(dir, "host.json"), prior = path.join(dir, "prior");
  let mode = "drop", checks = 0, writes = 0;
  const proxy = http.createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    if (req.url.endsWith("/hosts/confirmations")) checks++;
    if (req.url.endsWith("/hosts/enrollments")) writes++;
    const remote = mode === "team" && req.url.endsWith("/service") ? other.base : f.base;
    const response = await fetch(remote + req.url, { method: req.method, headers: { "Content-Type": "application/json" },
      body: bytes.length ? Buffer.concat(bytes) : undefined });
    const text = await response.text();
    if (mode === "drop" && req.method === "POST" && !req.url.endsWith("/hosts/inspections")) return res.destroy();
    if (mode === "moved" && req.url.endsWith("/hosts/confirmations")) {
      fs.renameSync(stage, prior);
      fs.copyFileSync(prior, stage);
    }
    res.writeHead(response.status, { "Content-Type": "application/json", "X-Request-Id": response.headers.get("X-Request-Id") });
    res.end(text);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  cleanup(t, () => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const server = "http://127.0.0.1:" + proxy.address().port;
  await assert.rejects(enrollHost({ server, dir, code: ticket.code, confirm: () => true }), { code: "enrollment_pending" });
  const contents = fs.readFileSync(stage);
  const resume = () => resumeEnrollment({ server, dir });
  assert.equal(checks, 1);
  assert.equal(writes, 1);
  await assert.rejects(resumeEnrollment({ dir, server: f.base }), { code: "host_dir_in_use" });
  mode = "team";
  await assert.rejects(resume(), { code: "wrong_team" });
  assert.equal(checks, 1);
  mode = "ready";
  // Recovery must not promote a partially corrupted staging record.
  const record = JSON.parse(contents);
  for (const field of ["ticket", "fingerprint", "project", "team"]) {
    fs.writeFileSync(stage, JSON.stringify({ ...record, [field]: [record[field]] }));
    await assert.rejects(resume(), { code: "invalid_host" });
    assert(!fs.existsSync(config));
  }
  assert.equal(checks, 1);
  const another = await f.project("Different host");
  fs.writeFileSync(stage, JSON.stringify({ ...JSON.parse(contents), project: another.id }));
  await assert.rejects(resume(), { code: "enrollment_not_accepted" });
  assert(!fs.existsSync(config));
  fs.writeFileSync(stage, contents);
  mode = "moved";
  await assert.rejects(resume(), { code: "enrollment_changed" });
  assert(!fs.existsSync(config));
  assert(contents.equals(fs.readFileSync(prior)));
  fs.unlinkSync(stage);
  fs.renameSync(prior, stage);
  mode = "ready";
  assert.equal((await resume()).project, ticket.id);
  assert(contents.equals(fs.readFileSync(config)));
  assert(!fs.existsSync(stage));
  assert.equal(writes, 1);
  const rows = (await f.owner.call("admin/audit")).items;
  assert.equal(rows.filter(row => row.target === ticket.id && row.action === "enroll").length, 1);
  assert.equal(rows.filter(row => row.target === ticket.id && row.action === "host_grant").length, 0);
});

test("enrollment recovery refuses a second credential, unsafe private files and directory aliases", async t => {
  const f = await service(t);
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Board", device: "Studio" });
  const dir = path.join(f.root, "private");
  const run = target => resumeEnrollment({ dir: target, server: f.base });
  await assert.rejects(run(dir), { code: "unsafe_directory" });
  assert(!fs.existsSync(dir));
  await enrollHost({ dir, server: f.base, code: ticket.code, confirm: () => true });
  const config = path.join(dir, "host.json"), stage = path.join(dir, "host.pending.json");
  const prior = fs.readFileSync(config);
  fs.copyFileSync(config, stage);
  await assert.rejects(run(dir), { code: "host_dir_in_use" });
  assert(prior.equals(fs.readFileSync(config)));
  fs.unlinkSync(config);
  const extra = path.join(f.root, "record");
  fs.linkSync(stage, extra);
  await assert.rejects(run(dir), { code: "private_file_required" });
  fs.unlinkSync(extra);
  if (process.platform !== "win32") {
    const alias = path.join(f.root, "alias");
    fs.symlinkSync(dir, alias);
    await assert.rejects(run(alias), { code: "unsafe_directory" });
    fs.renameSync(stage, extra);
    fs.symlinkSync(extra, stage);
    await assert.rejects(run(dir), { code: "private_file_required" });
    fs.unlinkSync(stage);
    fs.renameSync(extra, stage);
    fs.symlinkSync(extra, config);
    await assert.rejects(run(dir), { code: "host_dir_in_use" });
    assert(fs.lstatSync(config).isSymbolicLink());
    fs.unlinkSync(config);
    const agent = path.join(dir, "pi");
    fs.renameSync(agent, extra);
    fs.symlinkSync(extra, agent);
    await assert.rejects(run(dir), { code: "unsafe_directory" });
    fs.unlinkSync(agent);
    fs.renameSync(extra, agent);
    fs.chmodSync(stage, 0o644);
    await assert.rejects(run(dir), { code: "private_file_required" });
    fs.chmodSync(stage, 0o600);
    fs.chmodSync(dir, 0o755);
    await assert.rejects(run(dir), { code: "private_directory_required" });
    fs.chmodSync(dir, 0o700);
  }
  assert(prior.equals(fs.readFileSync(stage)));
  assert.equal((await run(dir)).project, ticket.id);
});

for (const state of ["idle", "offered", "running"]) {
  test("a replacement starts before the " + state + " old device acknowledges closure", { timeout: 12000 }, async t => {
    const f = await service(t);
    const project = await f.project("Office");
    const thread = await f.owner.start(project.id, { title: "Handover" });
    const member = await f.member("Reader");
    await f.owner.edit(member.member.id, { [project.id]: 1 });
    const reader = await f.login(member.key);
    const viewer = await f.connect(reader.session);
    await viewer.watch(project.id, thread.id);
    const old = await f.connect(project.key, true);
    const prior = await f.owner.submit(thread.id, { message: "Prior request" });
    assert.equal((await old.wait("offer")).taskId, prior.id);
    old.send({ type: "claim", taskId: prior.id });
    await old.wait("run");
    old.send({ type: "result", taskId: prior.id, state: "done", text: "Committed" });
    assert.equal((await old.wait("settled")).disposition, "committed");

    const payload = { message: "Old instruction", operationId: randomUUID() };
    let active;
    if (state !== "idle") {
      active = await f.owner.submit(thread.id, payload);
      assert.equal((await old.wait("offer")).taskId, active.id);
      if (state === "running") {
        old.send({ type: "claim", taskId: active.id });
        await old.wait("run");
        old.send({ type: "progress", taskId: active.id, text: "Preview", offset: 0 });
        await viewer.wait("progress");
      }
      await f.owner.submit(thread.id, { message: "Waiting" });
    }
    const scheduled = { message: "Later", operationId: randomUUID(), due: Date.now() + 600000 };
    await f.owner.submit(thread.id, scheduled);

    // The old machine can keep computing even though it cannot receive the
    // server's close frame. No fresh authority is tied to that handshake.
    old.ws.pause();
    const reset = await f.owner.call("admin/projects/" + project.id + "/replacements", {
      ...await f.owner.guard(), projectRevision: 1,
    });
    await viewer.wait("access", frame => frame.projectId === project.id && frame.revoked);
    const dir = path.join(f.root, "new-device");
    await enrollHost({ dir, server: f.base, root: f.root, code: reset.code, grantOwner: true,
      confirm: info => info.project.id === project.id });
    await reader.history(thread.id, 404);
    assert.equal((await viewer.watch(project.id, thread.id)).available, false);
    assert.equal((await f.owner.summary(project.id)).total, 0);
    for (const body of active ? [payload, scheduled] : [scheduled]) {
      await f.owner.submit(thread.id, body, 409);
      await f.owner.submit(thread.id, { ...body, projectRevision: 2 }, 409);
    }
    const fresh = { message: "New request", projectRevision: 2, operationId: randomUUID() };
    const job = await f.owner.submit(thread.id, fresh);
    const turns = [];
    const ready = Promise.withResolvers(), finish = Promise.withResolvers();
    const host = startHost({
      dir, onStop: ready.resolve, log: value => { if (value === "online") ready.resolve(value); },
      execute: turn => { turns.push(turn); return finish.promise; },
    });
    cleanup(t, () => { finish.resolve({ state: "interrupted" }); return host.close(); });
    assert.equal(await ready.promise, "online");
    await until(() => turns.length);
    assert.equal(turns[0].taskId, job.id);
    assert.deepEqual(turns[0].history, [
      { role: "user", body: "Prior request" }, { role: "assistant", body: "Committed" },
    ]);
    const replay = await f.owner.submit(thread.id, fresh);
    assert.equal(replay.id, job.id);
    assert.equal(replay.state, "running");
    if (state === "running") {
      const duplicate = Promise.withResolvers();
      const second = startHost({ dir, onStop: duplicate.resolve, execute: async () => ({ state: "failed" }) });
      cleanup(t, () => second.close());
      assert.equal(await duplicate.promise, "host_in_use");
    }
    for (let n = 0; n < 2; n++) {
      if (state === "offered") old.send({ type: "claim", taskId: active.id });
      if (state === "running") {
        old.send({ type: "progress", taskId: active.id, text: " late", offset: 7 });
        old.send({ type: "result", taskId: active.id, state: "done", text: "Late result" });
      }
    }
    old.ws.resume();
    assert.equal(await old.closed, 4001);
    assert((await f.owner.call("projects/" + project.id)).project.online);
    assert.equal((await f.owner.history(thread.id)).running, job.id);
    assert(!viewer.frames.some(frame => frame.type === "progress"));
    finish.resolve({ state: "done", text: "New result" });
    await until(async () => (await f.owner.call("tasks/" + job.id)).state === "done");
    assert.equal((await f.owner.submit(thread.id, fresh)).id, job.id);
    assert.deepEqual(turns.map(turn => turn.message), [fresh.message]);
    const history = (await f.owner.history(thread.id)).items;
    assert.deepEqual(history.map(row => row.body), [
      "Prior request", "Committed", ...(state === "running" ? [payload.message] : []), fresh.message, "New result",
    ]);
    await f.owner.edit(member.member.id, { [project.id]: 1 });
    await reader.history(thread.id, 401);
    assert.deepEqual((await (await f.login(member.key)).history(thread.id)).items, history);
  });
}

test("a failed replacement leaves the original worker and its queue attached", async t => {
  const { openTeam } = require("../team/database");
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    db.db.exec("CREATE TRIGGER reject_reset BEFORE INSERT ON audit WHEN new.action='reset_host' " +
      "BEGIN SELECT RAISE(ABORT,'simulated write fault'); END");
  } finally { db.close(); }
  const f = await service(t, setup);
  const p = await f.project("Rollback");
  const thread = await f.owner.start(p.id, { title: "No change" });
  const host = await f.connect(p.key, true);
  const running = await f.owner.submit(thread.id, { message: "Under way" });
  await host.wait("offer");
  host.send({ type: "claim", taskId: running.id });
  await host.wait("run");
  const queued = await f.owner.submit(thread.id, { message: "Next" });
  await f.owner.call("admin/projects/" + p.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  }, 503);
  assert((await f.owner.call("projects/" + p.id)).project.online);
  assert.equal((await f.owner.history(thread.id)).running, running.id);
  host.send({ type: "result", taskId: running.id, state: "done", text: "Confirmed" });
  assert.equal((await host.wait("settled")).disposition, "committed");
  assert.equal((await host.wait("offer")).taskId, queued.id);
  assert.deepEqual((await f.owner.history(thread.id)).items.map(row => row.body), ["Under way", "Confirmed"]);
});
