"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { TeamStore } = require("../team/jobs");
const { TeamLive } = require("../team/live");
const { limits } = require("../team/protocol/models.mjs");

const path = thread => "threads/" + thread.id + "/tasks";
const source = task => ({ taskId: task.id, taskRevision: task.revision });
const request = (task, message = "Revised") => ({ operationId: randomUUID(), projectRevision: 1, message, retryOf: source(task) });
const state = (member, job, status) => member.call("tasks/" + job.id, undefined, status);
const history = (member, project) => member.call("projects/" + project.id + "/tasks/history");
async function post(f, author, thread, body) {
  const response = await fetch(f.api + path(thread), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + author.session },
    body: JSON.stringify(body),
  });
  const payload = await response.json();
  assert.equal(response.headers.get("x-request-id"), payload.requestId);
  return { ...payload, status: response.status };
}
async function claim(worker, task) {
  assert.equal((await worker.wait("offer")).taskId, task.id);
  worker.send({ type: "claim", taskId: task.id });
  return worker.wait("run");
}
async function finish(worker, task, result) {
  worker.send({ type: "result", taskId: task.id, ...result });
  return worker.wait("settled");
}
async function approval(t, profile) {
  const f = await service(t, profile);
  const p = await f.project("Review", true);
  const thread = await f.owner.start(p.id, { title: "Shared" });
  const peer = await f.member("Reviewer");
  await f.owner.edit(peer.member.id, { [p.id]: 35 });
  const reviewer = await f.login(peer.key);
  const reject = async (message = "First", options = {}) => {
    const job = await f.owner.submit(thread.id, { message, ...options });
    const prompt = await reviewer.call("tasks/" + job.id + "/prompt?revision=1");
    const result = await reviewer.decide(job.id, {
      action: "reject", rejectionReason: "Private rejection feedback", reviewId: prompt.reviewId ?? undefined,
    });
    return { job: result, prompt };
  };
  return { f, p, thread, reviewer, reject };
}

for (const failure of ["reply", "notification"]) {
  test("a failed " + failure + " after commit keeps the receipt and unrelated worker turn", async t => {
    const f = await service(t);
    const busy = await f.project("Busy");
    const running = await f.owner.start(busy.id, { title: "Active" });
    const worker = await f.connect(busy.key, true);
    const active = await f.owner.submit(running.id, { message: "Already dispatched" });
    await claim(worker, active);

    const other = await f.project("Other");
    const thread = await f.owner.start(other.id, { title: "New" });
    const viewer = await f.connect(f.owner.session);
    await viewer.watch(other.id, thread.id);
    const original = TeamStore.prototype.submit;
    const changes = t.mock.method(TeamLive.prototype, "change");
    if (failure === "reply") {
      t.mock.method(TeamStore.prototype, "submit", function (...args) {
        const saved = original.apply(this, args);
        return { ...saved, state: "unexpected" };
      }, { times: 1 });
    } else {
      changes.mock.mockImplementationOnce(() => { throw new Error("synthetic fanout error"); });
    }
    const body = { message: "Submit once", projectRevision: 1, operationId: randomUUID() };
    const first = await post(f, f.owner, thread, body);
    assert.equal(first.status, failure === "reply" ? 503 : 200);
    if (failure === "reply") {
      assert.equal(first.error.code, "unavailable");
      assert.equal(first.error.retryable, true);
      assert.equal(changes.mock.callCount(), 0);
    }
    await viewer.closed;
    const again = await post(f, f.owner, thread, body);
    assert.equal(again.status, 200);
    assert.equal(again.receipt.replayed, true);
    assert.equal(again.receipt.operationId, body.operationId);
    const queued = await f.owner.call("projects/" + other.id + "/tasks/active");
    assert.deepEqual(queued.items.map(item => item.id), [again.data.id]);
    assert.equal((await state(f.owner, active)).state, "running");
    assert.equal((await finish(worker, active, { state: "done", text: "Unaffected" })).disposition, "committed");
    assert.equal((await f.owner.history(running.id)).items.at(-1).body, "Unaffected");
  });
}

test("team decisions and receipt replays read only metadata after the full prompt check", async t => {
  const { f, thread, reviewer } = await approval(t);
  const job = await f.owner.submit(thread.id, { message: "📝".repeat(limits.promptBytes / 4) });
  const { reviewId } = await reviewer.call("tasks/" + job.id + "/prompt?revision=1");
  const decision = {
    action: "reject", projectRevision: 1, taskRevision: job.revision, operationId: randomUUID(),
    reviewId, rejectionReason: "Private feedback",
  };
  await f.app.close();
  const db = openTeam(f.dir);
  try {
    const store = new TeamStore(db);
    const author = store.session(store.login({ key: f.owner.key }).session);
    const actor = store.session(store.login({ key: reviewer.key }).session);
    const reads = t.mock.method(db, "one");
    const rejected = store.decide(actor, job.id, decision);
    assert.deepEqual(store.decide(actor, job.id, decision), rejected);
    assert.throws(() => store.decide(actor, job.id, { ...decision, rejectionReason: "Different" }), { code: "conflict" });
    store.decide(author, job.id, {
      action: "dismiss", projectRevision: 1, taskRevision: rejected.revision, operationId: randomUUID(),
    });
    assert.deepEqual(store.decide(actor, job.id, decision), rejected);
    let bytes = 0;
    for (const { result } of reads.mock.calls) {
      bytes += Buffer.byteLength(result?.prompt ?? "") + Buffer.byteLength(result?.rejection_reason ?? "");
    }
    assert.equal(bytes, 0);
  } finally { db.close(); }
});

test("a revision requires new approval and replays its own receipt after restart without repeating the original schedule", async t => {
  const profile = fixture(t);
  const { f, p, thread, reviewer, reject } = await approval(t, profile);
  const original = "Plan ".repeat(4300) + "Version one";
  const { job, prompt } = await reject(original, { due: Date.now() + 3600000 });
  const revised = request(job, original + " and two");
  const accepted = await f.owner.exchange(path(thread), revised);
  assert.equal(accepted.data.state, "approval");
  assert.notEqual(accepted.data.id, job.id);
  assert.equal(accepted.receipt.replayed, false);
  assert.equal(accepted.receipt.resourceId, accepted.data.id);
  assert.equal((await state(f.owner, job)).state, "dismissed");
  await f.owner.call("tasks/" + job.id + "/prompt?revision=3", undefined, 404);
  assert.equal((await history(f.owner, p)).total, 0);
  assert.equal((await state(f.owner, accepted.data)).due, null);
  assert.equal((await reviewer.summary(p.id)).reviews, 1);
  await reviewer.decide(accepted.data.id, { action: "approve", reviewId: prompt.reviewId }, 409);
  const fresh = await reviewer.call("tasks/" + accepted.data.id + "/prompt?revision=1");
  assert.equal(fresh.prompt, revised.message);
  assert.equal(fresh.rejectionReason, undefined);
  assert.notEqual(fresh.reviewId, prompt.reviewId);
  await reviewer.decide(accepted.data.id, { action: "approve", reviewId: fresh.reviewId });
  const log = await f.owner.call("admin/audit?q=" + accepted.requestId);
  assert.deepEqual(log.items.map(row => [row.action, row.target]), [["queue", accepted.data.id], ["resubmit", job.id]]);
  assert(!JSON.stringify(log).includes("Private rejection feedback"));
  await f.app.close();
  const g = await service(t, profile);
  const repeated = await g.owner.exchange(path(thread), revised);
  assert.equal(repeated.receipt.replayed, true);
  assert.equal(repeated.data.id, accepted.data.id);
  assert.equal(repeated.data.state, "queued");
  const worker = await g.connect(p.key, true);
  const turn = await claim(worker, accepted.data);
  assert.equal(turn.threadId, thread.id);
  assert.equal(turn.message, revised.message);
  assert.deepEqual(turn.history, []);
  assert(!JSON.stringify(turn).includes("Private rejection feedback"));
  await finish(worker, accepted.data, { state: "done", text: "Accepted" });
  const completed = await g.owner.exchange(path(thread), revised);
  assert.equal(completed.receipt.replayed, true);
  assert.equal(completed.data.state, "done");
  assert.equal((await g.owner.history(thread.id)).items.length, 2);
  assert.equal((await g.owner.call("projects/" + p.id + "/usage")).items[0].replies, 1);
  const duplicateIntent = await g.owner.submit(thread.id, { message: revised.message });
  assert.notEqual(duplicateIntent.id, accepted.data.id);
  assert.equal(duplicateIntent.state, "approval");
});

test("competing edits have one winner while an identical resend has one committed task and one replay", async t => {
  const { f, p, thread, reject } = await approval(t);
  const another = await f.login(f.owner.key);
  const { job } = await reject();
  const attempts = [request(job, "First revision"), request(job, "Second revision")];
  const responses = await Promise.all(attempts.map((body, i) => post(f, i ? another : f.owner, thread, body)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const index = responses.findIndex(r => r.ok);
  const chosen = attempts[index];
  assert.equal((await f.owner.summary(p.id)).total, 1);
  const active = await f.owner.call("projects/" + p.id + "/tasks/active");
  assert.equal(active.items[0].preview, chosen.message);
  const plain = { ...chosen };
  delete plain.retryOf;
  const second = await reject("Another prompt");
  for (const body of [plain, { ...chosen, message: "Different" }, { ...chosen, due: Date.now() + 1_000_000 },
    { ...chosen, retryOf: source(second.job) }, { ...chosen, retryOf: { ...chosen.retryOf, taskRevision: 1 } }]) {
    await f.owner.call(path(thread), body, 409);
  }
  const identical = request(second.job);
  const same = await Promise.all([f.owner.exchange(path(thread), identical), another.exchange(path(thread), identical)]);
  assert.equal(same[0].data.id, same[1].data.id);
  assert.deepEqual(same.map(row => row.receipt.replayed).sort(), [false, true]);
  const status = await f.owner.summary(p.id);
  assert.equal(status.pending.length, 2);
  assert.equal(status.history, 0);
});

test("the server binds the source to the author, original session, permission revision and current worker", async t => {
  const { f, p, thread, reviewer, reject } = await approval(t);
  const { job } = await reject();
  const sameTitle = await f.owner.start(p.id, { title: thread.title });
  const elsewhere = await f.project("Other", true);
  const second = await f.owner.start(elsewhere.id, { title: thread.title });
  const body = request(job);
  for (const source of [null, {}, { ...body.retryOf, taskRevision: 0 }, { ...body.retryOf, extra: true },
    { ...body.retryOf, taskId: "invalid" }]) {
    await f.owner.call(path(thread), { ...body, retryOf: source }, 400);
  }
  await reviewer.call(path(thread), body, 404);
  await f.owner.call(path(sameTitle), body, 404);
  await f.owner.call(path(second), body, 404);
  await f.owner.call(path(thread), { ...body, projectRevision: 2 }, 409);
  await f.owner.call(path(thread), { ...body, retryOf: { ...body.retryOf, taskRevision: 1 } }, 409);
  await f.owner.call(path(thread), { ...body, due: Date.now() - 1 }, 400);
  const pending = await f.owner.submit(thread.id, { message: "Pending" });
  await f.owner.call(path(thread), request(pending), 409);
  const cancelled = await f.owner.decide(pending.id, { action: "cancel" });
  await f.owner.call(path(thread), request(cancelled), 409);
  assert.equal((await history(f.owner, p)).items[0].rejectionReason, "Private rejection feedback");
  const own = await reviewer.submit(thread.id, { message: "Needs review" });
  const original = await f.owner.decide(own.id, { action: "reject" });
  await f.owner.edit(reviewer.member.id, { [p.id]: 1 });
  await reviewer.call(path(thread), request(original), 401);
  await (await f.login(reviewer.key)).call(path(thread), request(original), 403);
  await f.owner.edit(reviewer.member.id, { [p.id]: 35 });
  await (await f.login(reviewer.key)).call(path(thread), request(original), 404);
  const ticket = await f.owner.call("admin/projects/" + p.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  });
  await f.owner.call(path(thread), body, 404);
  await f.enroll({ projectId: p.id, code: ticket.code, grantOwner: true, approval: true });
  await f.owner.call(path(thread), body, 409);
  await f.owner.call(path(thread), { ...body, projectRevision: 2 }, 404);
  assert.equal((await f.owner.summary(p.id)).total, 0);
});

test("a full queue or storage fault leaves the previous task and its feedback actionable", async t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  db.db.exec("CREATE TRIGGER no_revision BEFORE INSERT ON audit WHEN new.action='resubmit' " +
    "BEGIN SELECT RAISE(ABORT,'storage unavailable'); END");
  db.close();
  const { f, p, thread, reject } = await approval(t, profile);
  const { job } = await reject();
  const replacement = request(job);
  await f.owner.call(path(thread), replacement, 503);
  assert.equal((await f.owner.summary(p.id)).pending.length, 0);
  assert.equal((await history(f.owner, p)).items[0].rejectionReason, "Private rejection feedback");
  await f.app.close();
  const saved = openTeam(profile.dir);
  saved.db.exec("DROP TRIGGER no_revision");
  saved.close();
  const g = await service(t, profile);
  let first;
  for (let i = 0; i < limits.active; i++) {
    const queued = await g.owner.submit(thread.id, { message: "Job " + i });
    first ??= queued;
  }
  const problem = await g.owner.call(path(thread), replacement, 409);
  assert.equal(problem.code, "queue_full");
  const retained = (await history(g.owner, p)).items[0];
  assert.equal(retained.preview, "First");
  assert.equal(retained.revision, job.revision);
  await g.owner.decide(first.id, { action: "cancel" });
  const accepted = await g.owner.exchange(path(thread), replacement);
  assert.equal(accepted.receipt.replayed, false);
  assert.equal((await history(g.owner, p)).total, 0);
  assert.equal((await g.owner.summary(p.id)).pending.length, limits.active);
});

test("failed, cancelled and permission-interrupted instructions are never automatically forwarded to the model again", async t => {
  const f = await service(t);
  const p = await f.project("Worker");
  const thread = await f.owner.start(p.id, { title: "Context" });
  const worker = await f.connect(p.key, true);
  const ask = async (actor, message) => {
    const job = await actor.submit(thread.id, { message });
    return { job, run: await claim(worker, job) };
  };
  const successful = await ask(f.owner, "Question");
  await finish(worker, successful.job, { state: "done", text: "Answer" });
  const member = await f.member("Writer");
  await f.owner.edit(member.member.id, { [p.id]: 3 });
  const withdrawn = await ask(await f.login(member.key), "Withdrawn");
  await f.owner.edit(member.member.id, { [p.id]: 0 });
  await worker.wait("abort");
  await finish(worker, withdrawn.job, { state: "interrupted" });
  const cancelled = await ask(f.owner, "Cancel me");
  await f.owner.decide(cancelled.job.id, { action: "cancel", taskRevision: 2 });
  await worker.wait("abort");
  await finish(worker, cancelled.job, { state: "interrupted" });
  const failed = await ask(f.owner, "Do not replay this");
  await finish(worker, failed.job, { state: "failed", issue: "worker_failed" });
  const intent = request(await state(f.owner, failed.job), "Edited prompt");
  const next = await f.owner.submit(thread.id, intent);
  const run = await claim(worker, next);
  assert.deepEqual(run.history, [{ role: "user", body: "Question" }, { role: "assistant", body: "Answer" }]);
  assert.equal(run.message, "Edited prompt");
  await finish(worker, next, { state: "done", text: "A new answer" });
  const rows = await f.owner.history(thread.id);
  assert.deepEqual(rows.items.map(row => row.body), [
    "Question", "Answer", "Withdrawn", "Cancel me", "Do not replay this", "Edited prompt", "A new answer",
  ]);
  const interrupted = await f.owner.submit(thread.id, request(await state(f.owner, cancelled.job), "Explicit new attempt"));
  const last = await claim(worker, interrupted);
  assert.deepEqual(last.history.map(row => row.body), ["Question", "Answer", "Edited prompt", "A new answer"]);
  await finish(worker, interrupted, { state: "done", text: "Finished" });
});

test("worker context skips unanswered bodies at the database boundary without extending the 24-row window", async t => {
  const profile = fixture(t);
  const f = await service(t, profile);
  const p = await f.project("Desk");
  const thread = await f.owner.start(p.id, { title: "Recovery" });
  const worker = await f.connect(p.key, true);
  const turn = async (message, result) => {
    const job = await f.owner.submit(thread.id, { message });
    await claim(worker, job);
    await finish(worker, job, result);
  };
  await turn("Outside the window", { state: "done", text: "Older reply" });
  await turn("Question", { state: "done", text: "Answer" });
  const long = "📝".repeat(limits.promptBytes / 4);
  for (let i = 0; i < 22; i++) await turn(long, { state: i % 2 ? "interrupted" : "failed" });
  assert.equal((await f.owner.history(thread.id)).items.at(-1).body === long, true);
  await f.app.close();
  const db = openTeam(profile.dir);
  try {
    const store = new TeamStore(db);
    store.reconcile();
    const owner = store.session(store.login({ key: f.owner.key }).session);
    const job = store.submit(owner, thread.id, { projectRevision: 1, operationId: randomUUID(), message: "New request" });
    const iterate = db.iterate.bind(db);
    let bytes = 0;
    t.mock.method(db, "iterate", function* (sql, ...args) {
      for (const row of iterate(sql, ...args)) {
        bytes += Buffer.byteLength(row.body ?? "");
        yield row;
      }
    });
    const run = store.dispatch(store.host(p.key), job.id);
    assert.deepEqual(run.history, [{ role: "user", body: "Question" }, { role: "assistant", body: "Answer" }]);
    assert.equal(bytes, Buffer.byteLength("QuestionAnswer"));
  } finally { db.close(); }
});

test("a missed schedule takes an explicit new instant and rechecks schedule rights", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await service(t);
  const p = await f.project("Schedule");
  const thread = await f.owner.start(p.id, { title: "Time" });
  const missed = await f.owner.submit(thread.id, { message: "Missed", due: now + 1000 });
  const recipient = await f.connect(f.owner.session);
  await recipient.watch(p.id);
  now += 16 * 60000;
  await recipient.wait("change", row => row.resource === "tasks");
  const old = await state(f.owner, missed);
  assert.equal(old.state, "missed");
  const due = now + 15 * 60000;
  const next = await f.owner.submit(thread.id, { ...request(old, "Later"), due });
  assert.equal((await state(f.owner, next)).due, due);
  assert.equal((await state(f.owner, old)).state, "dismissed");
  assert.equal((await f.owner.summary(p.id)).history, 0);
});

test("a late decision cannot replace a missed schedule between expiry checks", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { f, p, thread, reviewer } = await approval(t);
  const due = now + 1000;
  const schedule = message => f.owner.submit(thread.id, { message, due });
  const dispatched = await schedule("Running");
  const queued = await schedule("Approved");
  const pending = await schedule("Pending");

  now = due + 15 * 60000;
  await reviewer.decide(dispatched.id, { action: "approve" });
  const worker = await f.connect(p.key, true);
  await claim(worker, dispatched);
  const approve = { action: "approve", operationId: randomUUID() };
  const accepted = await reviewer.decide(queued.id, approve);
  assert.equal(accepted.state, "queued");

  // The scheduled dispatch window closes one millisecond later. Leave
  // the timer paused so the decisions run before the next sweep.
  now++;
  await reviewer.decide(pending.id, { action: "reject", rejectionReason: "Late" }, 409);
  await reviewer.decide(pending.id, { action: "approve" }, 409);
  await f.owner.decide(pending.id, { action: "cancel" }, 409);
  await f.owner.decide(queued.id, { action: "cancel", taskRevision: accepted.revision }, 409);
  assert.deepEqual(await reviewer.decide(queued.id, approve), accepted);
  const running = await state(f.owner, dispatched);
  assert.equal((await f.owner.decide(running.id, { action: "cancel", taskRevision: running.revision })).state, "interrupted");
  await worker.wait("abort");
  await finish(worker, dispatched, { state: "interrupted" });
  t.mock.timers.tick(1000);
  for (const task of [pending, queued]) {
    assert.equal((await state(f.owner, task)).state, "missed");
    const log = await f.owner.call("admin/audit?q=" + task.id);
    assert.equal(log.items.filter(row => row.action === "missed").length, 1);
  }
  assert.deepEqual(await reviewer.decide(queued.id, approve), accepted);
  assert.equal((await reviewer.summary(p.id)).reviews, 0);
  assert.equal((await f.owner.summary(p.id)).history, 3);
});

test("preserve prompt whitespace and bind the receipt and full review to the exact UTF-8 input", async t => {
  const { f, p, thread, reviewer } = await approval(t);
  const message = "\n    if ready:\r\n        print('安排')  \r\n" + " ".repeat(500) + "\n";
  const operationId = randomUUID();
  const body = { message, operationId, projectRevision: p.revision };
  await f.owner.call(path(thread), { ...body, message: " \r\n\t" }, 400);
  await f.owner.call(path(thread), { ...body, message: "a" + " ".repeat(limits.promptBytes) }, 400);
  const accepted = await f.owner.submit(thread.id, body);
  const again = await f.owner.exchange(path(thread), body);
  assert.equal(again.data.id, accepted.id);
  assert.equal(again.receipt.replayed, true);
  for (const changed of [message.trim(), message.trimEnd(), message.replace(/\r\n/g, "\n")]) {
    await f.owner.call(path(thread), { ...body, message: changed }, 409);
  }
  const preview = (await reviewer.call("projects/" + p.id + "/tasks/reviews")).items[0];
  assert.equal(preview.promptBytes, Buffer.byteLength(message));
  assert.equal(Buffer.byteLength(preview.preview), limits.taskPreviewBytes);
  assert(message.startsWith(preview.preview));
  await reviewer.decide(accepted.id, { action: "approve" }, 409);
  const full = await reviewer.call("tasks/" + accepted.id + "/prompt?revision=1");
  assert.equal(full.prompt, message);
  await reviewer.decide(accepted.id, { action: "approve", reviewId: full.reviewId });
  const worker = await f.connect(p.key, true);
  const turn = await claim(worker, accepted);
  assert.equal(turn.message, message);
  await finish(worker, accepted, { state: "done", text: "Reviewed" });
  assert.equal((await f.owner.history(thread.id)).items[0].body, message);
  const next = await f.owner.submit(thread.id, { message: "Next" });
  await reviewer.decide(next.id, { action: "approve" });
  assert.equal((await claim(worker, next)).history[0].body, message);
  await finish(worker, next, { state: "done", text: "Complete" });
});

test("a preexisting queued key is withheld from dispatch while the author can still repair the request", async t => {
  const profile = fixture(t);
  const f = await service(t, profile);
  const p = await f.project("Local");
  const thread = await f.owner.start(p.id, { title: "Notes" });
  const prior = await f.owner.submit(thread.id, { message: "A completed turn" });
  const worker = await f.connect(p.key, true);
  await claim(worker, prior);
  await finish(worker, prior, { state: "done", text: "Old output" });
  worker.ws.close();
  await worker.closed;
  const queued = await f.owner.submit(thread.id, { message: "Unsent" });
  await f.app.close();

  const synthetic = "ptm1." + "0".repeat(32) + "." + "x".repeat(43);
  const db = openTeam(profile.dir);
  try {
    db.write(() => {
      db.run("UPDATE jobs SET prompt=? WHERE id=?", synthetic, queued.id);
      db.run("UPDATE messages SET body=? WHERE job=? AND role='assistant'", synthetic, prior.id);
    });
  } finally { db.close(); }
  const g = await service(t, profile);
  const host = await g.connect(p.key, true);
  assert.equal((await host.wait("offer")).taskId, queued.id);
  host.send({ type: "claim", taskId: queued.id });
  assert.equal((await host.wait("skip")).taskId, queued.id);
  assert.equal(host.frames.some(frame => frame.type === "run"), false);
  const failed = await state(g.owner, queued);
  assert.equal(failed.state, "failed");
  const old = await history(g.owner, p);
  assert.equal(old.items.length, 1);
  assert.equal((await g.owner.history(thread.id)).items.length, 2);
  const replacement = await g.owner.submit(thread.id, request(failed, "Corrected"));
  const run = await claim(host, replacement);
  assert.equal(JSON.stringify(run).includes(synthetic), false);
  assert.equal(run.message, "Corrected");
  assert.deepEqual(run.history, []);
  await finish(host, replacement, { state: "done", text: "Checked" });
  const saved = await g.owner.history(thread.id);
  assert.equal(saved.items.length, 4);
  assert.equal(saved.items[1].body === synthetic, true);
});

const replacement = (task, message = "Updated plan") => ({
  operationId: randomUUID(), projectRevision: 1, message, replacePending: source(task),
});

test("a member can replace an offered request once before dispatch, but cannot redirect or replace running work", async t => {
  const profile = fixture(t);
  const f = await service(t, profile);
  const p = await f.project("Delivery");
  const thread = await f.owner.start(p.id, { title: "Room" });
  const other = await f.owner.start(p.id, { title: thread.title });
  const author = await f.member("Writer");
  await f.owner.edit(author.member.id, { [p.id]: 3 });
  const writer = await f.login(author.key);
  const original = await writer.submit(thread.id, { message: "Old draft" });
  const worker = await f.connect(p.key, true);
  assert.equal((await worker.wait("offer")).taskId, original.id);
  const body = replacement(original, "  Revised 📝\n");
  await f.owner.call(path(thread), body, 404);
  await writer.call(path(other), body, 404);
  await writer.call(path(thread), { ...body, due: Date.now() + 90000 }, 403);
  await writer.call(path(thread), { ...body, retryOf: source(original) }, 400);
  await writer.call(path(thread), { ...body, replacePending: { taskId: original.id } }, 400);
  await writer.call(path(thread), { ...body, projectRevision: 2 }, 409);
  assert.equal((await state(writer, original)).state, "queued");
  const responses = await Promise.all([writer.exchange(path(thread), body), writer.exchange(path(thread), body)]);
  assert.equal(responses.filter(r => r.receipt.replayed).length, 1);
  const accepted = responses.find(r => !r.receipt.replayed);
  assert.deepEqual(responses[0].data, responses[1].data);
  assert.notEqual(accepted.data.id, original.id);
  assert.equal((await state(writer, original)).state, "cancelled");
  await writer.call("tasks/" + original.id + "/prompt?revision=2", undefined, 404);
  assert.deepEqual((await writer.summary(p.id)).pending.map(row => row.id), [accepted.data.id]);
  const plain = { ...body };
  delete plain.replacePending;
  await writer.call(path(thread), plain, 409);
  await writer.call(path(thread), { ...plain, retryOf: source(original) }, 409);
  await writer.call(path(thread), { ...body, message: "Changed" }, 409);
  assert.deepEqual((await writer.history(thread.id)).items, []);
  worker.send({ type: "claim", taskId: original.id });
  assert.equal((await worker.wait("skip")).taskId, original.id);
  const turn = await claim(worker, accepted.data);
  assert.equal(turn.message, body.message);
  assert.deepEqual(turn.history, []);
  const running = await state(writer, accepted.data);
  assert.equal(running.state, "running");
  for (const old of [accepted.data, running]) await writer.call(path(thread), replacement(old), 409);
  await finish(worker, accepted.data, { state: "done", text: "All done" });
  assert.deepEqual((await writer.history(thread.id)).items.map(m => m.body), [body.message, "All done"]);
  const audit = await f.owner.call("admin/audit?q=" + accepted.requestId);
  assert.deepEqual(audit.items.map(a => [a.action, a.target]), [["queue", accepted.data.id], ["cancel", original.id]]);
  await f.app.close();
  const g = await service(t, profile);
  const replay = await (await g.login(author.key)).exchange(path(thread), body);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.data.id, accepted.data.id);
  assert.equal(replay.data.state, "done");
});

test("replacement of a pending or approved request requires a new review and competing edits cannot both commit", async t => {
  const { f, p, thread, reviewer } = await approval(t);
  const second = await f.login(f.owner.key);
  const original = await f.owner.submit(thread.id, { message: "Previous plan ".repeat(100) });
  const read = task => reviewer.call("tasks/" + task.id + "/prompt?revision=" + task.revision);
  const first = await read(original);
  const viewer = await f.connect(reviewer.session);
  await viewer.watch(p.id);
  const edits = ["First proposal ", "Second proposal "].map(text => replacement(original, text.repeat(80)));
  const attempts = await Promise.all(edits.map((body, i) => post(f, i ? second : f.owner, thread, body)));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 409]);
  const index = attempts.findIndex(row => row.ok);
  const next = attempts[index].data;
  assert.equal(next.state, "approval");
  assert.equal((await reviewer.summary(p.id)).reviews, 1);
  await viewer.wait("change", frame => frame.resource === "tasks");
  assert(!JSON.stringify(viewer.frames).includes("proposal"));
  await reviewer.call("tasks/" + original.id, undefined, 404);
  await reviewer.decide(original.id, { action: "approve", reviewId: first.reviewId }, 409);
  await reviewer.decide(next.id, { action: "approve", reviewId: first.reviewId }, 409);
  const current = await read(next);
  assert.equal(current.prompt, edits[index].message);
  assert.notEqual(current.reviewId, first.reviewId);
  const approved = await reviewer.decide(next.id, { action: "approve", reviewId: current.reviewId });
  await f.owner.call(path(thread), replacement(next), 409);
  const due = Date.now() + 600000;
  const rescheduled = await f.owner.call(path(thread), { ...replacement(approved, "Final plan"), due });
  assert.equal(rescheduled.state, "approval");
  assert.equal((await state(f.owner, rescheduled)).due, due);
  assert.equal((await reviewer.summary(p.id)).reviews, 1);
  assert.equal((await f.owner.summary(p.id)).total, 1);
  assert.equal((await reviewer.call("projects/" + p.id + "/tasks/reviews")).items[0].preview, "Final plan");
  assert.deepEqual((await f.owner.history(thread.id)).items, []);
  await reviewer.decide(rescheduled.id, { action: "reject" });
  await f.owner.call(path(thread), replacement(await state(f.owner, rescheduled)), 409);
});

test("replacement occupies the existing queue slot and rollback restores it even if the final audit fails", async t => {
  const profile = fixture(t);
  const db = openTeam(profile.dir);
  db.db.exec("CREATE TRIGGER no_final_audit BEFORE INSERT ON audit WHEN new.action='schedule' " +
    "BEGIN SELECT RAISE(ABORT,'simulated write fault'); END");
  db.close();
  const f = await service(t, profile);
  const p = await f.project("Full queue");
  const thread = await f.owner.start(p.id, { title: "Room" });
  let old;
  for (let i = 0; i < limits.active; i++) {
    const task = await f.owner.submit(thread.id, { message: "Request " + i });
    old ??= task;
  }
  const body = replacement(old);
  await f.owner.call(path(thread), { ...body, due: Date.now() + 60000 }, 503);
  assert.equal((await state(f.owner, old)).revision, old.revision);
  assert.equal((await f.owner.call("tasks/" + old.id + "/prompt?revision=1")).prompt, "Request 0");
  await f.owner.call(path(thread), { ...body, due: Date.now() - 1000 }, 400);
  const result = await f.owner.call(path(thread), body);
  assert.equal(result.state, "queued");
  const summary = await f.owner.summary(p.id);
  assert.equal(summary.pending.length, limits.active);
  assert(!summary.pending.some(item => item.id === old.id));
  assert.equal((await f.owner.submit(thread.id, { message: "Extra" }, 409)).code, "queue_full");
  await f.owner.call(path(thread), replacement(old), 409);
});

test("replacement never follows a regrant, a removed session or a new worker into another queue", async t => {
  const f = await service(t);
  const p = await f.project("Continuity");
  const th = await f.owner.start(p.id, { title: "Reports" });
  const author = await f.member("Writer");
  const grant = bits => f.owner.edit(author.member.id, { [p.id]: bits });
  await grant(3);
  const oldLogin = await f.login(author.key);
  const pending = await oldLogin.submit(th.id, { message: "Original" });
  await grant(1);
  await grant(3);
  const writer = await f.login(author.key);
  await writer.call(path(th), replacement(pending), 404);
  const next = await writer.submit(th.id, { message: "Second" });
  const accepted = replacement(next);
  await writer.call(path(th), accepted);
  await f.owner.remove(th.id);
  await writer.call(path(th), accepted, 404);
  const sameName = await f.owner.start(p.id, { title: th.title });
  await writer.call(path(sameName), replacement(next), 404);
  const oldWorker = await writer.submit(sameName.id, { message: "Third" });
  const reset = await f.owner.call("admin/projects/" + p.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  });
  await f.enroll({ projectId: p.id, code: reset.code, grantOwner: true, approval: false });
  await grant(3);
  const current = await f.login(author.key);
  await current.call(path(sameName), { ...replacement(oldWorker), projectRevision: 2 }, 404);
  assert.equal((await current.summary(p.id)).total, 0);
});
