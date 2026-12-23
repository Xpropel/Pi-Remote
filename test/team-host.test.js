"use strict";

const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { fixture, service, cleanup } = require("./helpers/team");
const { startHost, enrollHost, collect } = require("../team/host");
const { piOptions } = require("../team/pi");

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

test("device approval, enrollment identity, scoped worker and cancellation all travel over live connections", async t => {
  const f = await service(t);
  const dir = path.join(f.root, "host");
  const ticket = await f.owner.call("projects", { ...await f.owner.guard(), device: "Laptop", name: "A" });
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
          aborted.push(job.id);
          resolve({ state: "interrupted" });
        }));
      }
      delta("hello");
      return { state: "done", text: "hello" };
    },
  });
  cleanup(t, () => host.close());
  await online.promise;
  const p = (await f.owner.call("self")).projects[0];
  assert.equal(p.online, true);
  assert.equal(p.bits, 127);
  const conversation = await f.owner.call("projects/" + p.id + "/sessions", { title: "Test" });
  const target = "sessions/" + conversation.id;
  const send = message => f.owner.call(target + "/messages", { message, request: randomUUID() });
  await send("hello?");
  await until(async () => (await f.owner.call(target)).messages.length === 2);
  const second = await send("stop here");
  await until(() => turns.length === 2);
  assert.deepEqual(turns[1].history.map(row => row.body), ["hello?", "hello"]);
  await f.owner.call("jobs/" + second.id, { action: "cancel" });
  await until(() => aborted.length);
  await send("next");
  await until(async () => (await f.owner.call(target)).messages.length === 5);
  assert.equal(turns.length, 3);
  await f.owner.call("projects/" + p.id, await f.owner.guard(), 200, "DELETE");
  assert.equal(await rejected.promise, "host_rejected");
});

test("separate approval is mandatory, delayed work is rechecked and an offer has no message", async t => {
  const f = await service(t);
  const p = await f.project("Host", true);
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Test" });
  const member = await f.member("Reviewer");
  const grants = { [p.id]: 35 };
  await f.owner.edit(member.member.id, grants);
  const reviewer = await f.login(member.key);
  const host = await f.connect(p.key, true);
  const send = (due = null) => f.owner.call("sessions/" + thread.id + "/messages", { message: "approval", request: randomUUID(), due });
  const rejected = await send();
  assert.equal(rejected.state, "approval");
  await f.owner.call("jobs/" + rejected.id, { action: "approve" }, 403);
  await reviewer.call("jobs/" + rejected.id, { action: "reject" });
  const job = await send();
  await reviewer.call("jobs/" + job.id, { action: "approve" });
  const offer = await host.wait("offer");
  assert.equal(offer.id, job.id);
  assert.equal(offer.message, undefined);
  await f.owner.edit(member.member.id, {});
  host.send({ type: "claim", id: offer.id });
  assert.equal((await host.wait("skip")).id, offer.id);
  assert.equal((await f.owner.call("sessions/" + thread.id)).messages.length, 0);
  await f.owner.edit(member.member.id, grants);
  const another = await f.login(member.key);
  const due = Date.now() + 500;
  const scheduled = await send(due);
  await another.call("jobs/" + scheduled.id, { action: "approve" });
  const delayed = await host.wait("offer");
  assert.equal(delayed.id, scheduled.id);
  assert(Date.now() >= due);
  host.send({ type: "claim", id: scheduled.id });
  await host.wait("run");
  await f.owner.call("sessions/" + thread.id, { proof: f.owner.key }, 200, "DELETE");
  assert.equal((await host.wait("abort")).id, scheduled.id);
  await f.owner.call("sessions/" + thread.id, null, 404);
});

test("a relay restart cannot replay a dispatched request, and stale sessions stop working", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Laptop");
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Test" });
  const host = await f.connect(p.key, true);
  const payload = { message: "once", request: randomUUID() };
  const path = "sessions/" + thread.id + "/messages";
  const job = await f.owner.call(path, payload);
  await host.wait("offer");
  host.send({ type: "claim", id: job.id });
  await host.wait("run");
  await f.app.close();
  const fresh = await service(t, setup);
  assert.equal((await fetch(fresh.api + "self", { headers: { Authorization: "Bearer " + f.owner.session } })).status, 401);
  const retry = await fresh.owner.call(path, payload);
  assert.equal(retry.id, job.id);
  assert.equal(retry.state, "interrupted");
  const next = await fresh.owner.call(path, { message: "next", request: randomUUID() });
  const restored = await fresh.connect(p.key, true);
  assert.equal((await restored.wait("offer")).id, next.id);
});

test("a reviewer change previews all affected work and rejects a stale confirmation", async t => {
  const f = await service(t);
  const p = await f.project("Review", true);
  const thread = await f.owner.call("projects/" + p.id + "/sessions", { title: "Task" });
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(reviewer.member.id, { [p.id]: 35 });
  const current = await f.login(reviewer.key);
  const decision = await f.owner.call("sessions/" + thread.id + "/messages", { message: "review", request: randomUUID() });
  const stale = await f.owner.guard();
  await current.call("jobs/" + decision.id, { action: "approve" });
  const status = (await f.owner.call("members")).members.find(m => m.id === reviewer.member.id);
  assert.equal(status.queued, 1);
  const body = { ...stale, active: false, role: "member", impact: { running: 0, queued: 0 } };
  await f.owner.call("members/" + status.id, body, 409, "PATCH");
  assert.equal((await current.call("self")).member.name, "Reviewer");
  body.impact.queued = 1;
  await f.owner.call("members/" + status.id, body, 200, "PATCH");
  const items = (await f.owner.call("projects/" + p.id)).pending;
  assert.equal(items[0].state, "interrupted");
  await f.owner.call("jobs/" + decision.id, { action: "dismiss" });
  assert.deepEqual((await f.owner.call("projects/" + p.id)).pending, []);
});
