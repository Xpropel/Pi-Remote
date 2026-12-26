"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { service, fixture } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { reportedUsage } = require("../team/usage");
const { result } = require("../team/protocol/events.mjs");
const { workerUsage, limits } = require("../team/protocol/models.mjs");

const DAY = 86400000;
const measured = { input: 118, output: 17, cacheRead: 5, cacheWrite: 0, estimatedUsdMicros: 309 };
const unpriced = { ...measured, estimatedUsdMicros: null };
const report = (member, p, query = "", status = 200) => member.call("projects/" + p.id + "/usage" + query, undefined, status);
const projectReport = (member, p, status) => report(member, p, "?scope=project", status);

async function claim(account, thread, worker, operationId = randomUUID()) {
  const job = await account.submit(thread.id, { operationId, message: "Sensitive request" });
  assert.equal((await worker.wait("offer")).taskId, job.id);
  worker.send({ type: "claim", taskId: job.id });
  assert.equal((await worker.wait("run")).taskId, job.id);
  return job;
}

async function finish(worker, taskId, usage, extra = {}) {
  worker.send({ type: "result", taskId, state: "done", text: "Private answer", usage, ...extra });
  const receipt = await worker.wait("settled");
  assert.equal(receipt.taskId, taskId);
  return receipt;
}

test("Pi metering takes only consistent counters and represents missing or unreliable prices explicitly", () => {
  const raw = { input: 118, output: 17, cacheRead: 5, cacheWrite: 0, totalTokens: 140,
    provider: "Private", model: "Model", cost: { total: 0.00030900000000000003 } };
  assert.deepEqual(reportedUsage(raw), measured);
  assert.deepEqual(reportedUsage({ ...raw, cost: undefined }), unpriced);
  for (const total of [0, "0.02", -1.2, Infinity, NaN, 0.00000001, limits.usdMicrosPerReply / 1e6 + 1]) {
    assert.deepEqual(reportedUsage({ ...raw, cost: { total } }), unpriced);
  }
  for (const data of [undefined, null, {}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    { ...raw, totalTokens: 123 }, { ...raw, output: -1 }, { ...raw, input: 1.5 }, { ...raw, cacheWrite: "2" },
    { ...raw, cacheRead: undefined }, { ...raw, cacheWrite: limits.tokensPerComponent + 1 }]) {
    assert.equal(reportedUsage(data), undefined);
  }
  const done = { type: "result", taskId: "a".repeat(32), state: "done", text: "OK" };
  for (const usage of [null, {}, { ...unpriced, input: 0, output: 0, cacheRead: 0 },
    { ...measured, cacheRead: 0.1 }, { ...measured, estimatedUsdMicros: 0 }, { ...measured, provider: "Private" }]) {
    assert(!workerUsage.is(usage));
    assert(!result.is({ ...done, usage }));
  }
  assert(result.is(done) && result.is({ ...done, usage: measured }) && result.is({ ...done, usage: unpriced }));
  assert(!result.is({ type: "result", taskId: done.taskId, state: "interrupted", usage: measured }));
});

test("only committed replies update daily usage, exactly once across retries, a restart and a deleted thread", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Meter");
  const thread = await f.owner.start(p.id, { title: "Private subject" });
  const worker = await f.connect(p.key, true);
  const operationId = randomUUID();
  const first = await claim(f.owner, thread, worker, operationId);
  for (let i = 0; i < 100; i++) worker.send({ type: "progress", taskId: first.id, offset: i, text: "a" });
  assert.deepEqual((await report(f.owner, p)).items, []);
  assert.equal((await finish(worker, first.id, measured)).disposition, "committed");
  const repeated = await f.owner.submit(thread.id, { operationId, message: "Sensitive request" });
  assert.equal(repeated.id, first.id);
  assert.equal(repeated.state, "done");
  const second = await claim(f.owner, thread, worker);
  await finish(worker, second.id, unpriced, { stopReason: "length" });
  const third = await claim(f.owner, thread, worker);
  await finish(worker, third.id);
  const bad = await claim(f.owner, thread, worker);
  assert.equal((await finish(worker, bad.id, { ...measured, input: -1 })).disposition, "failed");
  const cancelled = await claim(f.owner, thread, worker);
  await f.owner.decide(cancelled.id, { action: "cancel", taskRevision: 2 });
  await worker.wait("abort");
  assert.equal((await finish(worker, cancelled.id, measured)).disposition, "discarded");
  const personal = await report(f.owner, p);
  assert.deepEqual(Object.keys(personal).sort(), ["asOf", "days", "from", "items", "projectId", "projectRevision", "scope"]);
  assert.equal(personal.projectId, p.id);
  assert.equal(personal.projectRevision, 1);
  assert.equal(personal.scope, "mine");
  assert.equal(personal.days, 7);
  assert.equal(personal.from, personal.asOf - personal.asOf % DAY - DAY * 6);
  const sums = personal.items.reduce((a, v) => {
    for (const key of ["replies", "reported", "priced", "input", "output", "cacheRead", "cacheWrite", "estimatedUsdMicros"]) {
      a[key] = (a[key] ?? 0) + (v[key] ?? 0);
    }
    return a;
  }, {});
  assert.deepEqual(sums, { replies: 3, reported: 2, priced: 1, input: 236, output: 34,
    cacheRead: 10, cacheWrite: 0, estimatedUsdMicros: 309 });
  const mine = (await report(f.owner, p, "?scope=mine&days=30")).items;
  assert.deepEqual(mine, personal.items);
  assert.deepEqual((await projectReport(f.owner, p)).items, mine);
  const json = JSON.stringify(personal);
  for (const value of [first.id, thread.id, f.owner.member.id, thread.title, "Owner", "Sensitive request", "Private answer"]) {
    assert(!json.includes(value));
  }
  assert(!(await f.owner.history(thread.id)).items.some(row => Object.hasOwn(row, "usage")));
  await f.app.close();
  const g = await service(t, setup);
  assert.equal((await g.owner.submit(thread.id, { operationId, message: "Sensitive request" })).state, "done");
  await g.owner.remove(thread.id);
  assert.deepEqual((await report(g.owner, p)).items, mine);
  await g.app.close();
  const db = openTeam(setup.dir);
  try {
    assert.equal(db.one("SELECT count(*) AS n FROM usage_days").n, mine.length);
    assert.equal(db.one("SELECT sum(replies) AS n FROM usage_days").n, 3);
  } finally { db.close(); }
});

test("project usage requires both project visibility and administrator status while personal totals follow grant revisions", async t => {
  const f = await service(t);
  const p = await f.project("Host");
  const thread = await f.owner.start(p.id, { title: "Work" });
  const employee = await f.member("Private author");
  const ops = await f.member("Private administrator");
  await f.owner.edit(employee.member.id, { [p.id]: 127 });
  await f.owner.edit(ops.member.id, {}, { role: "admin" });
  const admin = await f.login(ops.key);
  const author = await f.login(employee.key);
  const worker = await f.connect(p.key, true);
  await f.owner.call("admin/projects/" + p.id, {
    ...await f.owner.guard(), projectRevision: 1, ownerId: author.member.id,
  }, 200, "PATCH");
  const mine = await claim(author, thread, worker);
  await finish(worker, mine.id, measured);
  const second = await claim(f.owner, thread, worker);
  await finish(worker, second.id, unpriced);
  const count = result => result.items.reduce((n, row) => n + row.replies, 0);
  assert.equal(count(await report(author, p)), 1);
  assert.equal(count(await report(f.owner, p)), 1);
  assert.equal(count(await projectReport(f.owner, p)), 2);
  await projectReport(author, p, 403);
  await projectReport(admin, p, 404);
  await f.owner.edit(admin.member.id, { [p.id]: 1 }, { role: "admin" });
  const permitted = await f.login(ops.key);
  await report(permitted, p, "", 403);
  const group = await projectReport(permitted, p);
  assert.equal(count(group), 2);
  const visible = JSON.stringify(group);
  for (const value of [author.member.id, "Private author", f.owner.member.id, "Sensitive request", mine.id, thread.id]) {
    assert(!visible.includes(value));
  }
  await f.owner.edit(author.member.id, { [p.id]: 0 });
  await report(author, p, "", 401);
  await report(await f.login(employee.key), p, "", 404);
  await f.owner.edit(author.member.id, { [p.id]: 7 });
  assert.equal(count(await report(await f.login(employee.key), p)), 0);
  assert.equal(count(await projectReport(permitted, p)), 2);
  await f.owner.edit(admin.member.id, { [p.id]: 1 }, { role: "member" });
  await projectReport(permitted, p, 401);
  await projectReport(await f.login(ops.key), p, 403);
  const ticket = await f.owner.call("admin/projects/" + p.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  });
  await report(f.owner, p, "", 404);
  await f.enroll({ projectId: p.id, code: ticket.code, grantOwner: true, approval: false });
  const fresh = await projectReport(f.owner, p);
  assert.equal(fresh.projectRevision, 2);
  assert.equal(count(fresh), 0);
});

test("UTC reporting windows include today and isolate the 7 and 30 day edges independent of the local time zone", async t => {
  const f = await service(t);
  const p = await f.project("Clock");
  const th = await f.owner.start(p.id, { title: "Calendar" });
  const worker = await f.connect(p.key, true);
  const midnight = Date.UTC(2026, 10, 2);
  let now = midnight - DAY * 31;
  t.mock.method(Date, "now", () => now);
  for (const shift of [-29 * DAY - 1, -29 * DAY, -6 * DAY - 1, -6 * DAY, -1, 0, DAY - 1]) {
    now = midnight + shift;
    const job = await claim(f.owner, th, worker);
    await finish(worker, job.id, measured);
  }
  const week = await report(f.owner, p);
  assert.equal(week.from, midnight - DAY * 6);
  assert.equal(week.asOf, midnight + DAY - 1);
  assert.deepEqual(week.items.map(r => [r.day, r.replies]), [[midnight, 2], [midnight - DAY, 1], [midnight - DAY * 6, 1]]);
  const month = await report(f.owner, p, "?days=30");
  assert.equal(month.from, midnight - DAY * 29);
  assert.deepEqual(month.items.slice(3).map(r => r.day), [midnight - DAY * 7, midnight - DAY * 29]);
  for (const invalid of ["days=1", "days=07", "days=7&days=30", "scope=all", "scope=member", "memberId=" + f.owner.member.id, "from=1"]) {
    await report(f.owner, p, "?" + invalid, 400);
  }
});

test("a failed usage write rolls back the assistant reply and cannot count a disconnected worker twice", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  db.db.exec("CREATE TRIGGER fail_usage BEFORE INSERT ON usage_days BEGIN SELECT RAISE(ABORT, 'full'); END");
  db.close();
  const f = await service(t, setup);
  const p = await f.project("Failure");
  const thread = await f.owner.start(p.id, { title: "Atomicity" });
  const worker = await f.connect(p.key, true);
  const job = await claim(f.owner, thread, worker);
  worker.send({ type: "result", state: "done", taskId: job.id, text: "Uncommitted answer", usage: measured });
  assert.equal(await worker.closed, 1011);
  await f.app.close();
  const old = openTeam(setup.dir);
  old.db.exec("DROP TRIGGER fail_usage");
  old.close();
  const fresh = await service(t, setup);
  assert.deepEqual((await fresh.owner.history(thread.id)).items.map(row => row.role), ["user"]);
  assert.equal((await fresh.owner.call("tasks/" + job.id)).state, "interrupted");
  assert.deepEqual((await report(fresh.owner, p)).items, []);
  const next = await fresh.connect(p.key, true);
  const again = await claim(fresh.owner, thread, next);
  await finish(next, again.id, measured);
  assert.equal((await report(fresh.owner, p)).items[0].replies, 1);
});
