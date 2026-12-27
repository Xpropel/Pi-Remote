"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { once } = require("node:events");
const { DatabaseSync } = require("node:sqlite");
const { WebSocketServer } = require("ws");
const { startTeamServer } = require("../team/server");
const { TeamStore } = require("../team/jobs");
const { TeamLive } = require("../team/live");
const { fixture, cleanup, service } = require("./helpers/team");

function instance(t) {
  const { dir } = fixture(t);
  const lock = path.join(dir, ".relay.lock");
  const servers = [];
  const original = http.createServer;
  t.mock.method(http, "createServer", function (...args) {
    const server = original(...args);
    servers.push(server);
    return server;
  });
  cleanup(t, () => {
    for (const server of servers) {
      if (server.listening) server.close();
      server.closeAllConnections();
    }
  });
  const start = (port = 0) => startTeamServer({ dir, port });
  async function restart(port) {
    assert(!fs.existsSync(lock));
    const next = await start(port);
    try {
      const response = await fetch("http://127.0.0.1:" + next.port + "/healthz");
      assert.deepEqual(await response.json(), { ok: true, mode: "team" });
    } finally { await next.close(); }
    assert(!fs.existsSync(lock));
  }
  return { start, restart, servers, lock };
}

test("a busy listen port unwinds the database and permits an immediate team restart", async t => {
  const { start, restart } = instance(t);
  const busy = http.createServer().listen(0, "127.0.0.1");
  await once(busy, "listening");
  const port = busy.address().port;
  await assert.rejects(start(port), { code: "EADDRINUSE" });
  await new Promise(resolve => busy.close(resolve));
  await restart(port);
});

test("one failed channel shutdown still closes the other channel, HTTP and SQLite", async t => {
  const { start, restart, servers } = instance(t);
  const app = await start();
  const fault = new Error("synthetic channel shutdown failure");
  const original = WebSocketServer.prototype.close;
  const channels = t.mock.method(WebSocketServer.prototype, "close", function (...args) {
    original.call(this, ...args);
    if (channels.mock.callCount() === 0) throw fault;
  });
  const database = t.mock.method(DatabaseSync.prototype, "close");
  await assert.rejects(app.close(), error => error === fault);
  assert.equal(channels.mock.callCount(), 2);
  assert.equal(servers[0].listening, false);
  assert.equal(database.mock.callCount(), 1);
  await assert.rejects(app.close(), error => error === fault);
  assert.equal(database.mock.callCount(), 1);
  channels.mock.restore();
  await restart(app.port);
});

test("simultaneous and reentrant stops share one drain until the last database close", async t => {
  const { start, restart, lock } = instance(t);
  const app = await start();
  const original = TeamLive.prototype.close;
  let reentrant, entered = false;
  const live = t.mock.method(TeamLive.prototype, "close", function () {
    if (!entered) {
      entered = true;
      reentrant = app.close();
    }
    return original.call(this);
  });
  const closeDatabase = DatabaseSync.prototype.close;
  const database = t.mock.method(DatabaseSync.prototype, "close", function () {
    assert(fs.existsSync(lock));
    return closeDatabase.call(this);
  });
  const first = app.close();
  const second = app.close();
  const result = await Promise.allSettled([first, second]);
  assert.equal(first, second);
  assert.equal(first, reentrant);
  assert.deepEqual(result.map(outcome => outcome.status), ["fulfilled", "fulfilled"]);
  assert.equal(live.mock.callCount(), 1);
  assert.equal(database.mock.callCount(), 1);
  live.mock.restore();
  database.mock.restore();
  await restart(app.port);
});

test("startup and shutdown failures retain the original cause and release the directory", async t => {
  const { start, restart, servers } = instance(t);
  const primary = new Error("synthetic reconciliation failure");
  const secondary = new Error("synthetic shutdown failure");
  const failure = t.mock.method(TeamStore.prototype, "reconcile", () => { throw primary; });
  const close = TeamLive.prototype.close;
  const fault = t.mock.method(TeamLive.prototype, "close", function () {
    close.call(this);
    throw secondary;
  });
  await assert.rejects(start(), error => error instanceof AggregateError && error.cause === primary &&
    error.errors.includes(primary) && error.errors.includes(secondary));
  assert.equal(servers[0].listening, false);
  failure.mock.restore();
  fault.mock.restore();
  await restart();
});

test("shutdown drains a viewer and worker alongside an incomplete HTTP write before reopening the store", async t => {
  const reading = Promise.withResolvers();
  const original = http.createServer;
  t.mock.method(http, "createServer", function (...args) {
    const server = original(...args);
    server.on("request", req => {
      if (req.headers["x-test-incomplete"]) reading.resolve();
    });
    return server;
  });
  const f = await service(t);
  const project = await f.project("Station");
  const viewer = await f.connect(f.owner.session);
  await viewer.watch(project.id);
  const worker = await f.connect(project.key, true);
  const request = http.request(f.api + "auth/claims", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Test-Incomplete": "true" },
  });
  cleanup(t, () => request.destroy());
  const finished = new Promise(resolve => request.on("close", resolve));
  request.on("error", () => {});
  request.write("{");
  await reading.promise;

  let channels;
  const close = TeamLive.prototype.close;
  t.mock.method(TeamLive.prototype, "close", function () {
    channels = [this.events, this.workers];
    assert.deepEqual(channels.map(server => server.clients.size), [1, 1]);
    return close.call(this);
  }, { times: 1 });
  const database = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, "close", function () {
    assert.deepEqual(channels.map(server => server.clients.size), [0, 0]);
    return database.call(this);
  }, { times: 1 });
  await f.app.close();
  await Promise.all([viewer.closed, worker.closed, finished]);
  const next = await service(t, f, { port: f.app.port });
  assert.equal((await next.owner.call("projects")).items[0].online, false);
});
