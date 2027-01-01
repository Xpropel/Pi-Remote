"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { AttachController, loadConfig, piChildEnv } = require("../deploy/attach.cjs");
const { sessionProjectKey } = require("../deploy/lib/config-io.cjs");
const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
const history = require("../deploy/lib/session-folders.cjs");
const { connectCatalog, preview } = require("./helpers/attach-v5.cjs");

function fixture(t, type = "tree", mode = "projects") {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-grants-")));
  const make = (...parts) => {
    const dir = path.join(home, ...parts);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const cwd = make("work-a"), collision = make("work", "a"), child = make("work-a", "child"), other = make("private");
  const agentDir = make("profile");
  const env = { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_REMOTE_SESSION_ACCESS: mode };
  let flat;
  if (type === "flat") env.PI_CODING_AGENT_SESSION_DIR = flat = make("history");
  if (type === "global") {
    flat = make("global");
    fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ sessionDir: flat }));
  }
  if (type === "project") {
    flat = make("work-a", "custom");
    fs.writeFileSync(path.join(make("work-a", ".pi"), "settings.json"), JSON.stringify({ sessionDir: "custom" }));
  }
  const folder = source => flat || make("profile", "sessions", encodeCwdDir(source));
  const ctl = new AttachController({
    agentDir, env, deviceId: "desktop", accountId: "admin", launcher: "hidden", projects: [cwd], browseRoots: [home],
    attachFile: path.join(agentDir, "window.json"), status: false, exitHome: home,
    writeOut() {}, exit() {}, spawnImpl() { assert.fail("unauthorized launch"); },
  });
  const frames = [];
  connectCatalog(ctl, frames);
  t.after(() => { ctl.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });
  const save = (id, project, data = {}, dir = folder(project)) => {
    const now = Date.now();
    const file = path.join(dir, "123_" + id + ".jsonl");
    fs.writeFileSync(file, [
      { type: "session", version: 3, id, cwd: project, timestamp: new Date(now).toISOString(), ...data },
      { type: "message", id: "q", parentId: null, message: { role: "user", content: "body-" + id, timestamp: now } },
      { type: "message", id: "a", parentId: "q", message: { role: "assistant", content: "answer-" + id,
        model: "model-" + id, provider: "demo", timestamp: now, usage: { totalTokens: 5 } } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n");
    return file;
  };
  let serial = 0;
  const send = async (type, args = {}) => {
    const requestId = "r_" + ++serial;
    await ctl.handleMessage({ type, ...args, requestId, deviceId: ctl.deviceId });
    const rows = frames.filter(x => x.requestId === requestId);
    assert.equal(rows.length, 1);
    return rows[0];
  };
  const ids = () => [...ctl.publishedSessions.keys()].sort();
  const usage = async () => {
    const result = await send("usage_refresh");
    assert.equal(result.ok, true);
    return result.snapshot;
  };
  return { home, cwd, collision, child, other, agentDir, ctl, frames, folder, save, send, ids, usage };
}

test("explicit session sharing is independent of browser settings; an empty list never falls through to inherited grants", t => {
  const { home, cwd, other } = fixture(t);
  const file = path.join(home, ".env");
  const inherited = { HOME: home, PI_REMOTE_PROJECTS: other };
  fs.writeFileSync(file, "PI_REMOTE_BROWSE_ROOTS=off\n");
  const browsingOff = loadConfig(file, inherited);
  assert.deepEqual(browsingOff.browseRoots, []);
  assert.equal(browsingOff.sessionAccess, "all");
  fs.writeFileSync(file, "PI_REMOTE_SESSION_ACCESS=projects\nPI_REMOTE_PROJECTS=\n");
  const noFolders = loadConfig(file, inherited);
  assert.equal(noFolders.sessionAccess, "projects");
  assert.deepEqual(noFolders.projects, []);
  assert.equal(!!piChildEnv(file, inherited).PI_REMOTE_PROJECTS, false);
  fs.writeFileSync(file, "PI_REMOTE_SESSION_ACCESS=projects\nPI_REMOTE_PROJECTS=work-a\n");
  const pinned = loadConfig(file, inherited);
  assert.deepEqual(pinned.projects, [cwd]);
  assert.equal(piChildEnv(file, inherited).PI_REMOTE_SESSION_ACCESS, "projects");
  assert.equal(piChildEnv(file, inherited).PI_REMOTE_PROJECTS, cwd);
  for (const invalid of ["", "true", "PROJECT", "project", "auto"]) {
    fs.writeFileSync(file, "PI_REMOTE_SESSION_ACCESS=" + invalid + "\n");
    assert.throws(() => loadConfig(file, inherited), /SESSION_ACCESS/);
  }
});

test("native project identity is exact, with no traversal, path prefix, case or drive-relative aliases", () => {
  assert.equal(sessionProjectKey("c:/Work/A/", "win32"), sessionProjectKey("C:\\WORK\\a", "win32"));
  assert.equal(sessionProjectKey("\\\\Server\\Share\\", "win32"), sessionProjectKey("//server/share", "win32"));
  assert.equal(sessionProjectKey("/tmp/work", "darwin"), sessionProjectKey("/private/tmp/work", "darwin"));
  assert.notEqual(sessionProjectKey("/Work", "linux"), sessionProjectKey("/work", "linux"));
  assert.notEqual(sessionProjectKey("/work-else", "linux"), sessionProjectKey("/work", "linux"));
  for (const value of ["", "relative", "/../dir", "/a/./b", "/a/../b", "/a\0b", "/a;b", "/a "]) {
    assert.equal(sessionProjectKey(value, "linux"), "");
  }
  for (const value of ["C:relative", "/no-drive", "C:/work/../other", "C:/other.", "C:/work/a ", "\\\\?\\C:\\other"]) {
    assert.equal(sessionProjectKey(value, "win32"), "");
  }
});

for (const type of ["tree", "flat", "project", "global"]) {
  test(type + " sessions require matching headers, exact cwd and fresh authorization before every operation", async t => {
    const c = fixture(t, type);
    const { ctl, cwd, collision, other, child, save, frames, ids, send } = c;
    assert.equal(encodeCwdDir(cwd), encodeCwdDir(collision));
    const hidden = save("outside", other);
    const visible = save("shared", cwd, { parentSession: hidden });
    save("child", child);
    save("collide", collision);
    save("relative", cwd, { cwd: "./work-a" });
    save("alternate", cwd, { cwd: cwd + "/../work-a" });
    await ctl.publishLibrary();
    const registration = ctl.registerFrame();
    assert.equal(registration.device.sessionAccess, "projects");
    assert.deepEqual(registration.device.projects, [cwd]);
    assert.deepEqual(ids(), ["shared"]);
    assert.equal(frames[0].coverage, "listed");
    assert.equal(frames[0].sessions[0].parentSession, null);
    assert.equal(JSON.stringify(frames).includes("outside"), false);
    assert.equal(ctl.launchAllowed(cwd), true);
    for (const path of [child, other, collision]) assert.equal(ctl.launchAllowed(path), false);
    assert.equal((await ctl.sessionLookup("shared")).path, visible);
    assert.equal(await ctl.sessionLookup("outside"), null);
    assert.equal(await ctl.sessionLookup("collide"), null);
    assert.equal(await ctl.sessionLookup("child"), null);
    const revision = ctl.publishedSessions.get("shared").row.fileRevision;
    const candidates = [{ id: "shared", fileRevision: revision, clearedAt: 0 }];
    const current = await send("content_search", { files: candidates, query: "body-", limit: 10 });
    assert.deepEqual(current.data.results.map(x => x.id), ["shared"]);
    const counts = await c.usage();
    assert.equal(counts.coverage.files, 1);
    assert.equal(counts.summary.totals.sessions, 1);
    assert.equal(JSON.stringify(counts).includes("outside"), false);
    assert.equal((await c.usage()).coverage.cacheHitFiles, 1);
    await preview(ctl, "shared", "show", revision);
    assert.equal(frames.at(-1).type, "session_archive");

    // The host must stop serving the old snapshot immediately, even
    // before a replacement scan has committed any new baseline.
    ctl.projects = [];
    assert.equal(ctl.launchAllowed(cwd), false);
    await preview(ctl, "shared", "old", revision);
    assert.equal(frames.at(-1).code, "not_found");
    const stale = await send("content_search", { files: candidates, query: "body-", limit: 10 });
    assert.deepEqual(stale.data.results, []);
    const rename = await send("session_file", { sessionId: "shared", fileRevision: revision, op: "sessions.rename", name: "blocked" });
    assert.equal(rename.ok, false);
    assert.equal(fs.readFileSync(visible, "utf8").includes("blocked"), false);
    const noAccess = await c.usage();
    assert.equal(noAccess.coverage.files, 0);
    assert.equal(noAccess.summary.totals.sessions, 0);
    assert.equal(noAccess.coverage.cacheHitFiles, 0);
    await ctl.publishLibrary();
    assert.deepEqual(ids(), []);
    assert.equal(frames.some(x => x.removed?.length), false);
    assert.equal(fs.existsSync(visible), true);
    assert.equal(fs.existsSync(hidden), true);
  });
}

test("A → B → A visibility re-observes the current file and never emits an implicit deletion or returns old usage", async t => {
  const { ctl, cwd, other, save, frames, ids, usage } = fixture(t, "flat");
  const first = save("alpha", cwd);
  const second = save("beta", other);
  const again = async (project, expected) => {
    ctl.projects = [project];
    connectCatalog(ctl, frames);
    await ctl.publishLibrary();
    assert.deepEqual(ids(), [expected]);
    const active = ctl.publishedSessions.get(expected);
    assert.equal(active.generation, ctl.manifestBatch.generation);
    const counts = await usage();
    assert.equal(counts.coverage.files, 1);
    assert.equal(counts.coverage.cacheHitFiles, 0);
    assert.deepEqual(counts.summary.models.map(x => x.model), ["model-" + expected]);
    return active.row.fileRevision;
  };
  const old = await again(cwd, "alpha");
  await again(other, "beta");
  fs.appendFileSync(first, JSON.stringify({ type: "session_info", name: "Changed offline" }) + "\n");
  const updated = await again(cwd, "alpha");
  assert.notEqual(old, updated);
  assert.equal(frames.filter(x => x.type === "session_manifest").every(x => x.coverage === "listed" && !x.removed), true);
  assert.equal(fs.existsSync(second), true);
});

test("a retargeted workspace symlink cannot revive a verified file or contribute cached usage", { skip: process.platform === "win32" }, async t => {
  const { ctl, cwd, other, save, frames, ids, usage } = fixture(t, "flat");
  save("original", cwd);
  await ctl.publishLibrary();
  assert.equal((await usage()).coverage.files, 1);
  const revision = ctl.publishedSessions.get("original").row.fileRevision;
  fs.renameSync(cwd, cwd + ".moved");
  fs.symlinkSync(other, cwd);
  assert.equal(ctl.launchAllowed(cwd), false);
  assert.equal(await ctl.sessionLookup("original"), null);
  await preview(ctl, "original", "blocked", revision);
  assert.equal(frames.at(-1).code, "not_found");
  assert.equal((await usage()).coverage.files, 0);
  await ctl.publishLibrary();
  assert.deepEqual(ids(), []);
  assert.equal(frames.some(x => x.removed?.length), false);
});

test("a room or lookup cannot bypass a restricted host with an already-running session id", async t => {
  const { ctl, other, home, frames } = fixture(t);
  ctl.onlineRooms = [{ id: "unlisted", online: true, cwd: other }];
  ctl.sessionLookup = () => ({ id: "unlisted", cwd: other, path: path.join(home, "unlisted.jsonl") });
  await ctl.onHarness({ id: "launch", args: { sessionId: "unlisted" } });
  assert.equal(frames.at(-1).ok, false);
  await ctl.onGetFile({ id: "get", args: { sessionId: "unlisted", path: "file.txt" } });
  assert.equal(frames.at(-1).code, "session_not_found");
  assert.equal(history.allows(ctl, other), false);
});

test("archived file reads use exactly one declared target and recheck its local owner after lookup", async t => {
  const { ctl, cwd, other, save, frames } = fixture(t, "flat");
  fs.writeFileSync(path.join(cwd, "note.txt"), "visible");
  fs.writeFileSync(path.join(other, "note.txt"), "not shared");
  save("one", cwd);
  save("two", other);
  const read = async args => {
    await ctl.onGetFile({ id: "reader", args: { path: "note.txt", ...args } });
    const frame = frames.at(-1);
    assert.equal(frame.id, "reader");
    assert.equal(JSON.stringify(frame).includes("not shared"), false);
    return frame.ok ? frame.data.data : frame.code;
  };
  assert.equal(await read({ sessionId: "one", cwd }), "visible");
  assert.equal(await read({ sessionId: "one" }), "visible");
  assert.equal(await read({ cwd }), "visible");
  for (const args of [{}, { path: path.join(cwd, "note.txt") }, { cwd, sessionId: null },
    { cwd, sessionId: " " }, { cwd: ".", sessionId: "one" }, { cwd: 1, sessionId: "one" }]) {
    assert.equal(await read(args), "bad_args");
  }
  assert.equal(await read({ cwd: other }), "cwd_not_allowed");
  assert.equal(await read({ cwd, sessionId: "two" }), "session_not_found");
  ctl.sessionLookup = async () => ({ id: "wrong", cwd });
  assert.equal(await read({ sessionId: "one" }), "session_not_found");
  ctl.sessionLookup = async () => { ctl.projects = []; return { id: "one", cwd }; };
  assert.equal(await read({ cwd, sessionId: "one" }), "session_not_found");
});

test("a keyed computer returns only its sealed file envelope, including folder-only and archive selection", async t => {
  const { randomBytes, randomUUID } = require("node:crypto");
  const { openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, cwd, save, frames } = fixture(t, "flat");
  const text = randomUUID();
  fs.writeFileSync(path.join(cwd, "note.txt"), text);
  save("one", cwd);
  const read = async args => {
    await ctl.onGetFile({ id: "sealed", args });
    const frame = frames.at(-1);
    assert.equal(JSON.stringify(frame).includes(text), false);
    return frame;
  };
  const deviceId = ctl.deviceId;
  const ack = randomBytes(32);
  const binding = randomBytes(16).toString("hex");
  const args = { cwd, path: "note.txt", binding };
  assert.equal((await read(args)).code, "crypto_required", "a keyed reader cannot downgrade");
  ctl.authMode = "key";
  assert.equal((await read(args)).code, "crypto_required", "an unkeyed device cannot downgrade");
  ctl.archiveAckKey = () => ack;
  assert.equal((await read({ ...args, binding: "" })).code, "crypto_required");
  assert.equal((await read({ ...args, cwd: undefined, sessionId: "one" })).code, "bad_args");
  for (const sessionId of [undefined, "one"]) {
    const frame = await read({ ...args, sessionId });
    assert.equal(frame.ok, true);
    assert.deepEqual(Object.keys(frame.data).sort(), ["ct", "enc"]);
    const { data, ...target } = openAckJson(ack, frame.data.ct);
    assert.deepEqual(target, { type: "file.preview", command: "get_file", deviceId, sessionId: sessionId ?? null, ...args });
    assert.equal(data.data === text, true);
    assert.throws(() => openAckJson(randomBytes(32), frame.data.ct));
  }
  fs.writeFileSync(path.join(cwd, "note.txt"), "\x01".repeat(1200 * 1024));
  assert.equal((await read(args)).code, "payload_too_large", "escaped UTF-8 JSON bytes must fit the envelope");
});

for (const mode of ["all", "projects"]) for (const layout of ["global", "tree"]) {
  test(mode + " / " + layout + " project storage changes affect one workspace across the host, relay and two viewers", async t => {
    const { openDataRelay } = await import("./helpers/data-relay.mjs");
    const { authenticate } = require("../deploy/lib/attach-library.cjs");
    const { cwd, collision, ctl, save } = fixture(t, layout, mode);
    // The two workspaces have the same encoded folder name. Neither
    // name alone can decide which project may reuse a cached preview.
    ctl.projects = [cwd, collision];
    const original = save("one", cwd);
    save("two", collision);
    const dir = path.join(cwd, ".pi");
    const local = path.join(dir, "settings.json");
    fs.mkdirSync(dir, { recursive: true });
    const app = await openDataRelay({ rateBurst: 300 });
    t.after(app.close);
    const host = await app.connect(["session.batch", "session.preview"], "local");
    const deviceId = ctl.deviceId;
    ctl.ws = host.socket;
    assert.ok(authenticate(ctl, host.auth));
    const served = [];
    const accepted = new Set(["session_manifest_applied", "session_preview", "session_preview_cancel", "usage_refresh", "usage_cancel"]);
    host.socket.on("message", raw => {
      const frame = JSON.parse(raw);
      if (accepted.has(frame.type)) {
        served.push(frame.type);
        void ctl.handleMessage(frame);
      }
    });
    assert.ok(ctl.send(ctl.registerFrame()));
    await host.next(frame => frame.type === "room_list");
    await ctl.publishLibrary();
    const [reader, peer] = await Promise.all([app.connect(), app.connect()]);
    const library = async viewer => {
      await viewer.call("roster.get");
      const page = await viewer.call("sessions.list", { deviceId });
      return page.sessions.map(row => row.id).sort();
    };
    const counts = async () => {
      const result = await peer.call("usage.get", { deviceId });
      assert.equal(result.available, true);
      return result.snapshot.coverage.files;
    };
    const previewOf = async id => {
      const response = await reader.call("sessions.preview", { deviceId, sessionId: "one" }, id);
      if (response.state !== "loading") return response;
      const event = await reader.next(m => m.type === "update" && m.id === id);
      assert.equal(event.ok, true, event.error?.code);
      return event.data;
    };
    assert.deepEqual(await library(reader), ["one", "two"]);
    assert.equal(await counts(), 2);
    assert.ok(JSON.stringify(await previewOf("first")).includes("body-one"));
    assert.ok(app.relay.rooms.archiveCache.bytes > 0);
    const access = reader.grants.get(deviceId);
    const revision = ctl.publishedSessions.get("one").row.fileRevision;
    fs.writeFileSync(local, "{");
    assert.equal((await ctl.sessionLookup("two")).cwd, collision);
    assert.equal(await ctl.sessionLookup("one"), null);
    assert.equal(history.covers(history.forRecord(ctl, ctl.publishedSessions.get("one")), ctl.publishedSessions.get("one")), false);
    await ctl.rescanOnce();
    assert.deepEqual(await library(reader), ["two"]);
    assert.deepEqual(await library(peer), ["two"]);
    assert.notEqual(reader.grants.get(deviceId), access);
    assert.equal(app.relay.rooms.archiveCache.bytes, 0);
    assert.equal((await previewOf("hidden")).code, "not_found");
    assert.equal(served.filter(s => s === "session_preview").length, 1);
    assert.equal(await counts(), 1);
    assert.equal(app.relay.index.sessionCatalog("admin", deviceId).stored("one").gone, 0);
    assert.ok(!ctl.publishedSessions.has("one"));

    const folder = path.join(cwd, "current");
    fs.mkdirSync(folder);
    fs.writeFileSync(local, JSON.stringify({ sessionDir: "current" }));
    await ctl.rescanOnce();
    assert.deepEqual(await library(reader), ["two"]);
    const newFile = save("one", cwd, {}, folder);
    fs.writeFileSync(newFile, fs.readFileSync(newFile, "utf8").replace("body-one", "different conversation"));
    await ctl.rescanOnce();
    assert.deepEqual(await library(reader), ["one", "two"]);
    assert.notEqual(ctl.publishedSessions.get("one").row.fileRevision, revision);
    assert.equal((await ctl.sessionLookup("one")).path, newFile);
    const next = JSON.stringify(await previewOf("new"));
    assert.ok(next.includes("different conversation"));
    assert.ok(!next.includes("body-one"));
    assert.ok(fs.readFileSync(original, "utf8").includes("body-one"));
    fs.unlinkSync(local);
    await ctl.rescanOnce();
    assert.deepEqual(await library(peer), ["one", "two"]);
    assert.deepEqual(await library(reader), ["one", "two"]);
    assert.ok(JSON.stringify(await previewOf("restored")).includes("body-one"));
    assert.equal((await ctl.sessionLookup("one")).path, original);
    assert.equal(app.relay.rooms.cleanup.pending.size, 0);
    assert.equal(host.messages.find(m => m.type === "error")?.code, undefined);
  });
}
