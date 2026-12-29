"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { WebSocket } = require("ws");
const { once } = require("node:events");
const { service, fixture, cleanup } = require("./helpers/team");
const { TeamLive } = require("../team/live");
const { openTeam } = require("../team/database");
const { TeamStore } = require("../team/jobs");
const { issue, opaqueId } = require("../team/access");

async function participant(f, project, name, bits, role = "member") {
  const account = await f.member(name);
  await f.owner.edit(account.member.id, bits ? { [project.id]: bits } : {}, { role });
  return f.login(account.key);
}

async function claim(worker, expected) {
  const offer = await worker.wait("offer");
  assert.deepEqual(Object.keys(offer).sort(), ["projectRevision", "taskId", "type"]);
  assert.equal(offer.taskId, expected);
  worker.send({ type: "claim", taskId: expected });
  return worker.wait("run");
}
function finish(worker, taskId, text) {
  worker.send({ type: "result", taskId, state: "done", text });
  return worker.wait("settled", event => event.taskId === taskId);
}

async function watchChanges(f, account, projectId) {
  const peer = await f.connect(account.session);
  await peer.watch(projectId);
  return async () => {
    await peer.watch(projectId);
    if (!projectId) {
      for (const frame of peer.frames) assert.deepEqual(Object.keys(frame).sort(), ["resource", "seq", "type"]);
    }
    return peer.frames.map(frame => frame.resource);
  };
}

function countHomeChecks(t) {
  let checks = 0;
  const deliver = TeamLive.prototype.deliver;
  t.mock.method(TeamLive.prototype, "deliver", function (project, interested, publish) {
    return deliver.call(this, project, peer => {
      const selected = interested(peer);
      if (selected && project && !peer.project) checks++;
      return selected;
    }, publish);
  });
  return () => checks;
}

test("project subscriptions separate public messages, private tasks and administration", async t => {
  const f = await service(t);
  const p = await f.project("Shared", true);
  const other = await f.project("Unrelated");
  const thread = await f.owner.start(p.id, { title: "Stream" });
  const writer = await participant(f, p, "Writer", 3);
  const reviewer = await participant(f, p, "Reviewer", 35);
  const reader = await participant(f, p, "Reader", 1);
  const admin = await participant(f, p, "Operator", 0, "admin");
  const watch = async (account, projectId, threadId, extra) => {
    const viewer = await f.connect(account.session);
    assert.equal((await viewer.watch(projectId, threadId, extra)).available, true);
    return viewer;
  };
  const author = await watch(writer, p.id);
  const reviews = await watch(reviewer, p.id);
  const observer = await watch(reader, p.id, thread.id);
  const directory = await watch(admin, null, null, { administration: true });
  const unrelated = await watch(f.owner, other.id);
  const worker = await f.connect(p.key, true);
  const participants = [observer, reviews, author];
  for (const viewer of participants) assert.equal((await viewer.wait("change")).resource, "project");
  const creation = { title: "Second", operationId: opaqueId() };
  const sibling = await f.owner.start(p.id, creation);
  for (const viewer of participants) assert.equal((await viewer.wait("change")).resource, "threads");
  assert.deepEqual(await f.owner.start(p.id, creation), sibling);
  const pending = { message: "For review only", operationId: opaqueId() };
  const task = await writer.submit(thread.id, pending);
  for (const viewer of [reviews, author]) {
    const { seq, ...change } = await viewer.wait("change");
    assert(seq > 0);
    assert.deepEqual(change, { type: "change", resource: "tasks", projectId: p.id, addedOnly: true });
  }
  assert.deepEqual(await writer.submit(thread.id, pending), task);
  assert.equal((await reader.summary(p.id)).total, 0);
  await reader.call("tasks/" + task.id, null, 404);
  assert.equal((await reviewer.call("tasks/" + task.id)).state, "approval");
  const approval = { action: "approve", operationId: opaqueId() };
  await reviewer.decide(task.id, approval);
  await reviewer.call("tasks/" + task.id, null, 404);
  for (const viewer of [reviews, author]) {
    const { seq, ...change } = await viewer.wait("change");
    assert(seq > 0);
    assert.deepEqual(change, { type: "change", resource: "tasks", projectId: p.id });
  }
  const run = await claim(worker, task.id);
  assert.equal(run.message, pending.message);
  for (const viewer of participants) {
    const { seq, ...change } = await viewer.wait("change");
    assert(seq > 0);
    assert.deepEqual(change, {
      type: "change", resource: "messages", threadId: thread.id, projectId: p.id, tasks: viewer === author,
    });
  }
  assert.equal((await reviewer.decide(task.id, approval)).state, "queued");
  const chunk = "答复 💬";
  worker.send({ type: "progress", taskId: task.id, offset: 0, text: chunk });
  assert.equal((await observer.wait("progress")).offset, 0);
  worker.send({ type: "progress", taskId: task.id, offset: Buffer.byteLength(chunk), text: "second" });
  assert.equal((await observer.wait("progress")).offset, Buffer.byteLength(chunk));
  assert.equal((await finish(worker, task.id, "Final")).disposition, "committed");
  for (const viewer of participants) assert.equal((await viewer.wait("change")).resource, "messages");
  assert(!reviews.frames.some(row => row.type === "progress"));
  const delta = await reader.call("threads/" + thread.id + "/messages?since=1");
  assert.deepEqual(delta.items.map(row => row.body), ["Final"]);
  await unrelated.watch(other.id);
  assert.deepEqual(unrelated.frames, []);
  await f.owner.remove(thread.id);
  assert.equal((await observer.wait("change")).resource, "removed");
  assert.equal((await observer.watch(p.id, thread.id)).available, false);
  await directory.watch(null, null, { administration: true });
  assert(directory.frames.length > 0);
  for (const entry of directory.frames) {
    assert.equal(entry.type, "change");
    assert(["directory", "workload", "audit", "workers"].includes(entry.resource));
    assert.deepEqual(Object.keys(entry).sort(), ["resource", "seq", "type"]);
  }
});

test("subscription snapshots fill only the missing UTF-8 interval and disappear on completion", async t => {
  const f = await service(t);
  const p = await f.project("Preview");
  const thread = await f.owner.start(p.id, { title: "Progress" });
  const sibling = await f.owner.start(p.id, { title: "Sibling" });
  const denied = await f.member("No grant");
  const worker = await f.connect(p.key, true);
  const first = await f.connect(f.owner.session);
  const checkpoint = await f.connect(f.owner.session);
  const unauthorized = await f.connect(denied.session);
  for (const viewer of [checkpoint, first]) await viewer.watch(p.id, thread.id);
  const { id: taskId } = await f.owner.submit(thread.id, { message: "Small question" });
  await claim(worker, taskId);
  const prefix = "答复 💬", middle = " unknown ", tail = "end";
  worker.send({ type: "progress", taskId, offset: 0, text: prefix });
  assert.equal((await first.wait("progress")).text, prefix);
  await checkpoint.wait("progress");
  first.ws.terminate();
  await first.closed;
  const offset = Buffer.byteLength(prefix);
  worker.send({ type: "progress", taskId, offset, text: middle });
  assert.equal((await checkpoint.wait("progress")).text, middle);
  const replacement = await f.connect(f.owner.session);
  const acknowledged = await replacement.watch(p.id, thread.id, { resume: { taskId, offset } });
  assert.deepEqual(acknowledged.preview, { taskId, offset, text: middle });
  for (const resume of [{ taskId, offset: 1 }, { taskId, offset: 1000 }, { taskId: opaqueId(), offset }]) {
    const fresh = await replacement.watch(p.id, thread.id, { resume });
    assert.deepEqual(fresh.preview, { taskId, offset: 0, text: prefix + middle });
  }
  const refused = await unauthorized.watch(p.id, thread.id, { resume: { taskId, offset } });
  assert.equal(refused.available, false);
  assert.equal(refused.preview, null);
  assert.equal((await replacement.watch(p.id, sibling.id)).preview, null);
  const nextOffset = Buffer.byteLength(prefix + middle);
  worker.send({ type: "progress", taskId, offset: nextOffset, text: tail });
  await checkpoint.wait("progress");
  assert(!replacement.frames.some(frame => frame.type === "progress"));
  const current = await replacement.watch(p.id, thread.id, { resume: { taskId, offset: nextOffset } });
  assert.equal(current.preview.text, tail);
  const during = await f.owner.history(thread.id);
  assert.equal(during.running, taskId);
  assert.deepEqual(during.items.map(row => row.body), ["Small question"]);
  await finish(worker, taskId, "Canonical answer");
  assert.equal((await replacement.watch(p.id, thread.id)).preview, null);
  assert.equal((await f.owner.history(thread.id)).items.at(-1).body, "Canonical answer");
});

test("unwatched turns keep resumable previews without scheduling delivery or reading the queue", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const viewers = t.mock.method(TeamLive.prototype, "attachViewer");
  const f = await service(t);
  const a = await f.project("First"), b = await f.project("Second");
  const topic = await f.owner.start(a.id, { title: "Live" });
  const other = await f.owner.start(b.id, { title: "Elsewhere" });
  const worker = await f.connect(a.key, true);
  const first = await f.connect(f.owner.session), second = await f.connect(f.owner.session);
  const [{ this: live, result: left }, { result: right }] = viewers.mock.calls;
  const host = live.hosts.get(a.id);
  // Drive both handlers synchronously so changes of subscription are
  // guaranteed to precede the pending timer. Receive on the real sockets.
  const watch = (client, peer, projectId = null, threadId = null, resume) => {
    const watchId = peer.watchId + 1;
    live.watch(peer, { type: "subscribe", watchId, projectId, threadId, administration: false, ...(resume && { resume }) });
    return client.wait("subscribed", frame => frame.watchId === watchId);
  };
  const progress = text => live.receive(host, { type: "progress", taskId: host.turn.taskId, offset: host.turn.bytes, text });
  const submit = async message => {
    const task = await f.owner.submit(topic.id, { message });
    await claim(worker, task.id);
    return task.id;
  };
  const id = await submit("First task");
  const mismatch = await watch(first, left, b.id, topic.id);
  assert.equal(mismatch.available, false);
  assert.equal(mismatch.preview, null);
  await watch(first, left, b.id, other.id);
  await watch(second, right, a.id);
  const prefix = "开始🙂";
  const running = t.mock.method(live.store, "running");
  progress(prefix);
  assert(!host.turn.timer);
  assert.equal(running.mock.callCount(), 0);
  const start = await watch(first, left, a.id, topic.id);
  assert.deepEqual(start.preview, { taskId: id, offset: 0, text: prefix });
  await watch(second, right, a.id, topic.id);
  progress(" shared");
  const switched = watch(first, left, b.id, other.id);
  assert(host.turn.timer);
  live.flush(host, host.turn);
  await switched;
  const delta = await second.wait("progress");
  assert.equal(delta.text, " shared");
  assert.equal(delta.offset, Buffer.byteLength(prefix));
  assert(!first.frames.some(frame => frame.type === "progress"));

  progress(" pending");
  assert(host.turn.timer);
  await watch(second, right);
  assert(!host.turn.timer);
  running.mock.resetCalls();
  for (let i = 0; i < 100; i++) progress("答");
  assert(!host.turn.timer);
  assert.equal(running.mock.callCount(), 0);
  const resume = { taskId: id, offset: Buffer.byteLength(prefix + " shared") };
  const returned = await watch(first, left, a.id, topic.id, resume);
  assert.deepEqual(returned.preview, { ...resume, text: " pending" + "答".repeat(100) });
  assert.equal(running.mock.callCount(), 1);

  const departed = once(left.socket, "close", { signal: AbortSignal.timeout(5000) });
  first.ws.close();
  await departed;
  progress(" complete");
  assert(!host.turn.timer);
  assert.equal((await finish(worker, id, "Committed")).disposition, "committed");
  assert.equal((await f.owner.history(topic.id)).items.at(-1).body, "Committed");
  const next = await submit("Cancelled task");
  progress("Unwatched");
  assert(!host.turn.timer);
  await f.owner.decide(next, { action: "cancel", taskRevision: 2 });
  assert.equal((await worker.wait("abort")).taskId, next);
  assert.equal((await finish(worker, next, "Late")).disposition, "discarded");
  assert.equal((await f.owner.call("tasks/" + next)).issue, "cancelled");

  const invalid = await submit("Check offsets");
  worker.send({ type: "progress", taskId: invalid, offset: 1, text: "Wrong offset" });
  assert.equal((await worker.wait("abort")).reason, "invalid_progress");
  assert.equal((await finish(worker, invalid, "Ignored")).disposition, "failed");
  assert.equal(live.previewReaders.size, 0);
  await watch(second, right, a.id, topic.id);
  await f.owner.remove(topic.id);
  await second.wait("change", item => item.resource === "removed");
  assert.equal(live.previewReaders.size, 0);
  await watch(second, right, b.id, other.id);
  await f.owner.call("admin/projects/" + b.id + "/replacements", { ...await f.owner.guard(), projectRevision: 1 });
  await second.wait("access", item => item.projectId === b.id && item.revoked);
  assert.equal(live.previewReaders.size, 0);
});

test("a stale task decision cannot cancel an already dispatched turn and late work cannot overwrite cancellation", async t => {
  const f = await service(t);
  const p = await f.project("Atomic");
  const th = await f.owner.start(p.id, { title: "States" });
  const worker = await f.connect(p.key, true);
  const task = await f.owner.submit(th.id, { message: "Queued" });
  await claim(worker, task.id);
  const path = "tasks/" + task.id;
  await f.owner.decide(task.id, { action: "cancel", taskRevision: task.revision }, 409);
  const running = await f.owner.call(path);
  assert.equal(running.state, "running");
  assert.equal(running.revision, 2);
  assert.equal(running.prompt, undefined);
  const cancel = { taskRevision: running.revision, action: "cancel", operationId: opaqueId() };
  const cancelled = await f.owner.decide(task.id, cancel);
  assert.equal(cancelled.state, "interrupted");
  assert.equal(cancelled.revision, 3);
  assert.equal((await worker.wait("abort")).taskId, task.id);
  worker.send({ type: "progress", taskId: task.id, offset: 0, text: "Late preview" });
  assert.equal((await finish(worker, task.id, "Late answer")).disposition, "discarded");
  assert.deepEqual(await f.owner.decide(task.id, cancel), cancelled);
  assert.equal((await f.owner.call(path)).state, "interrupted");
  assert.equal((await f.owner.call(path)).issue, "cancelled");
  assert.equal((await f.owner.history(th.id)).items.length, 1);
  assert.equal((await f.owner.summary(p.id)).history, 1);
  await f.owner.decide(task.id, { taskRevision: 3, action: "dismiss" });
  assert.equal((await f.owner.call(path)).revision, 4);
  assert.equal((await f.owner.summary(p.id)).total, 0);
});

test("bad worker offsets fail one turn, erase its preview and leave the worker ready for a new offer", async t => {
  const f = await service(t);
  const p = await f.project("Offsets");
  const th = await f.owner.start(p.id, { title: "Turn" });
  const viewer = await f.connect(f.owner.session);
  await viewer.watch(p.id, th.id);
  const worker = await f.connect(p.key, true);
  const { id: taskId } = await f.owner.submit(th.id, { message: "Unicode" });
  await claim(worker, taskId);
  worker.send({ type: "progress", taskId, offset: 0, text: "中" });
  worker.send({ type: "progress", taskId, offset: 1, text: "corrupt" });
  assert.equal((await worker.wait("abort")).reason, "invalid_progress");
  assert.equal((await viewer.watch(p.id, th.id)).preview, null);
  assert.equal((await finish(worker, taskId, "Should be discarded")).disposition, "failed");
  assert.equal((await f.owner.call("tasks/" + taskId)).state, "failed");
  assert.equal((await f.owner.call("tasks/" + taskId)).issue, "invalid_result");
  const next = await f.owner.submit(th.id, { message: "Continue" });
  await claim(worker, next.id);
  assert.equal((await finish(worker, next.id, "Good answer")).disposition, "committed");
  assert.equal((await f.owner.history(th.id)).items.at(-1).body, "Good answer");
});

test("team credential markers in worker replies stay out of previews, history and metering", async t => {
  const f = await service(t);
  const p = await f.project("Replies");
  const th = await f.owner.start(p.id, { title: "Shared" });
  const reader = await participant(f, p, "Observer", 1);
  const viewer = await f.connect(reader.session);
  await viewer.watch(p.id, th.id);
  const worker = await f.connect(p.key, true);
  const run = async () => {
    const task = await f.owner.submit(th.id, { message: "Question" });
    assert.deepEqual((await claim(worker, task.id)).history, []);
    return task.id;
  };
  const marker = "PtH1." + "a".repeat(32) + ".";
  const first = await run();
  assert.equal((await finish(worker, first, "Result: " + marker)).disposition, "failed");

  for (const split of [0, 1, marker.length - 1]) {
    const taskId = await run();
    const prefix = "答复 ".repeat(600) + marker.slice(0, split);
    worker.send({ type: "progress", taskId, offset: 0, text: prefix });
    assert.equal((await viewer.wait("progress")).text, prefix);
    worker.send({ type: "progress", taskId, offset: Buffer.byteLength(prefix), text: marker.slice(split) + "private" });
    assert.equal((await finish(worker, taskId, "Late result")).disposition, "failed");
    assert.equal((await worker.wait("abort")).reason, "invalid_progress");
    assert.equal((await viewer.watch(p.id, th.id)).preview, null);
    assert(!viewer.frames.some(frame => frame.type === "progress"));
  }

  const saved = await reader.history(th.id);
  assert.equal(saved.running, null);
  assert.deepEqual(saved.items.map(row => row.role), Array(4).fill("user"));
  const history = await f.owner.call("projects/" + p.id + "/tasks/history");
  assert.equal(history.total, 4);
  assert(history.items.every(row => row.state === "failed" && row.issue === "invalid_result"));
  assert.deepEqual((await f.owner.call("projects/" + p.id + "/usage")).items, []);
  const valid = await run();
  const answer = "The pth1. prefix denotes a team worker.";
  assert.equal((await finish(worker, valid, answer)).disposition, "committed");
  assert.equal((await reader.history(th.id)).items.at(-1).body, answer);
});

test("an approval withdrawn before dispatch refreshes the writer without leaking a task event to readers", async t => {
  const f = await service(t);
  const p = await f.project("Scope", true);
  const th = await f.owner.start(p.id, { title: "Plan" });
  const author = await participant(f, p, "Writer", 3);
  const reviewer = await participant(f, p, "Reviewer", 35);
  const reader = await participant(f, p, "Observer", 1);
  const writer = await f.connect(author.session), observer = await f.connect(reader.session);
  await writer.watch(p.id);
  await observer.watch(p.id, th.id);
  const job = await author.submit(th.id, { message: "Private" });
  await reviewer.decide(job.id, { action: "approve" });
  await f.owner.edit(reviewer.member.id, { [p.id]: 0 });
  await writer.watch(p.id);
  await observer.watch(p.id, th.id);
  assert.deepEqual(writer.frames.map(row => row.resource), ["tasks", "tasks", "tasks"]);
  assert.deepEqual(observer.frames, []);
  assert.equal((await author.call("tasks/" + job.id)).state, "interrupted");
});

test("viewer credentials and subscriptions are constrained to their v2 channel", async t => {
  const f = await service(t);
  const p = await f.project("Authorization");
  const account = await participant(f, p, "Member", 1);
  const viewer = await f.connect(account.session);
  viewer.send({ type: "subscribe", projectId: null, threadId: null, watchId: 1, administration: true });
  assert.equal(await viewer.closed, 4002);
  const duplicate = await f.connect(account.session);
  await duplicate.watch(p.id);
  duplicate.send({ type: "subscribe", watchId: 1, projectId: p.id, threadId: null, administration: false });
  assert.equal(await duplicate.closed, 4002);
  const socket = new WebSocket(f.api.replace("http:", "ws:") + "worker");
  cleanup(t, () => socket.terminate());
  const closed = once(socket, "close");
  await once(socket, "message");
  socket.send(JSON.stringify({ type: "authenticate", token: account.session, instanceId: opaqueId() }));
  assert.equal((await closed)[0], 4001);
});

test("live delivery looks up only the selected logins and their current grants after a team grows", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  const store = new TeamStore(db);
  const live = new TeamLive(store, {});
  cleanup(t, () => { live.close(); db.close(); });
  const session = store.login({ key: setup.first.key }).session;
  const owner = store.session(session);
  const guard = () => ({ proof: setup.first.key, version: db.team().version });
  const enroll = name => {
    const project = store.propose(owner, { ...guard(), name, device: "Desk" });
    store.enroll({ projectId: project.id, code: project.code, hostKey: issue("host", setup.first.id),
      grantOwner: true, approval: false, files: [] });
    return project.id;
  };
  const first = enroll("First");
  db.db.exec("ANALYZE");
  const second = enroll("Second");
  const join = (name, project, bits) => {
    const ticket = store.invite(owner, { proof: setup.first.key, name, operationId: opaqueId(),
      initialGrants: { [project]: { ownerId: owner.id, projectRevision: 1, bits } } });
    return store.join({ name, code: ticket.code }).key;
  };
  const login = key => store.login({ key }).session;
  const writer = join("Writer", first, 3);
  const shared = login(writer), independent = login(writer), reader = login(join("Reader", second, 1));
  const connect = token => live.attachViewer({
    readyState: WebSocket.OPEN, bufferedAmount: 0, send() {},
    close(code) { this.code = code; this.readyState = WebSocket.CLOSED; },
  }, { type: "authenticate", token });
  // Two tabs share a login. The same writer also has a separate device.
  const peers = [session, shared, shared, independent, reader].map(connect);
  const one = t.mock.method(db, "one"), many = t.mock.method(db, "all");
  const read = (project, only) => {
    one.mock.resetCalls();
    many.mock.resetCalls();
    const bits = [];
    live.deliver(project, peer => !only || peer === only, (peer, actor) => {
      assert.equal(peer.member, actor.id);
      bits.push(actor.bits);
    });
    const calls = [...one.mock.calls, ...many.mock.calls];
    assert.equal(calls.length, 1);
    const [sql, ...args] = calls[0].arguments;
    const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail).join("\n");
    assert.match(plan, /SEARCH l .*\(hash=\?\)/);
    assert.match(plan, /SEARCH m .*\(id=\?\)/);
    assert.match(plan, /SEARCH g .*\((?:project=\? AND member=\?|member=\? AND project=\?)\)/);
    return bits;
  };
  assert.deepEqual(read(first), [127, 3, 3, 3, 0]);
  assert.deepEqual(read(second, peers[4]), [1]);
  assert.deepEqual(read(second), [127, 0, 0, 0, 1]);
  assert.deepEqual(read(null), [0, 0, 0, 0, 0]);
  db.db.exec("ANALYZE");
  store.logout(store.session(shared));
  assert.deepEqual(read(first), [127, 3, 0]);
  assert.deepEqual(peers.slice(1, 3).map(peer => peer.socket.code), [4001, 4001]);
  store.resetHost(owner, first, { ...guard(), projectRevision: 1 });
  assert.deepEqual(read(first), [0, 0, 0]);
  assert.deepEqual(read(second), [127, 0, 1]);
});

// A real SQLite store and real fanout with controlled transport pressure.
// Kernel socket buffer sizes vary by platform, so force the slow peer to
// approach the limit without making CI transfer megabytes of padding.
test("burst delivery rechecks authorization once per batch and isolates a backlogged viewer", t => {
  const f = fixture(t);
  const db = openTeam(f.dir);
  const store = new TeamStore(db);
  const live = new TeamLive(store, {});
  cleanup(t, () => { live.close(); db.close(); });
  const session = () => store.login({ key: f.first.key }).session;
  const actor = store.session(session());
  const p = store.propose(actor, { proof: f.first.key, name: "Burst", device: "Worker", version: 1 });
  const hostKey = issue("host", f.first.id);
  store.enroll({ projectId: p.id, hostKey, code: p.code, approval: false, files: [], grantOwner: true });
  const write = () => ({ projectRevision: 1, operationId: opaqueId() });
  const th = store.start(actor, p.id, { ...write(), title: "Stream" });
  const socket = () => ({
    readyState: WebSocket.OPEN, bufferedAmount: 0, frames: [],
    send(raw, { binary, fin = true }) {
      assert.equal(binary, false);
      if (!fin) {
        assert(!this.prefix && Buffer.isBuffer(raw));
        this.prefix = raw;
        return;
      }
      const frame = JSON.parse(this.prefix ? this.prefix.toString() + raw : raw);
      this.frames.push(frame);
      if (frame.type === "progress") this.progressPacket = this.prefix ?? raw;
      this.prefix = null;
    },
    terminate() { this.terminated = true; this.readyState = WebSocket.CLOSED; },
    close(code) { this.code = code; this.readyState = WebSocket.CLOSED; },
  });
  const peers = Array.from({ length: 12 }, () => {
    const viewer = live.attachViewer(socket(), { type: "authenticate", token: session() });
    live.watch(viewer, { type: "subscribe", watchId: 1, projectId: p.id, threadId: th.id, administration: false });
    return viewer;
  });
  // Alternate watch numbers so equal recipients are not adjacent.
  for (const [index, peer] of peers.entries()) {
    if (index % 2) live.watch(peer, { type: "subscribe", watchId: 2, projectId: p.id, threadId: th.id, administration: false });
  }
  const host = live.attachWorker(socket(), { type: "authenticate", token: hostKey, instanceId: opaqueId() });
  const { id: taskId } = store.submit(actor, th.id, { ...write(), message: "Question" });
  live.pump(p.id);
  live.receive(host, { type: "claim", taskId });
  const slow = peers[0], stale = peers[1];
  slow.socket.bufferedAmount = 1536 * 1024 - 10;
  let reads = 0;
  const original = db.one.bind(db);
  db.one = (...args) => { reads++; return original(...args); };
  const part = "答💬";
  for (let i = 0; i < 5000; i++) {
    live.receive(host, { type: "progress", taskId, offset: Buffer.byteLength(part) * i, text: part });
    if (i === 0) assert(host.turn.buffer.length <= 4096);
  }
  assert(host.turn.buffer.length >= host.turn.bytes && host.turn.buffer.length < host.turn.bytes * 2);
  assert.equal(reads, 0);
  const late = live.attachViewer(socket(), { type: "authenticate", token: session() });
  live.watch(late, { type: "subscribe", watchId: 9, projectId: p.id, threadId: th.id, administration: false });
  assert.equal(late.socket.frames.at(-1).preview.text, part.repeat(5000));
  const suffix = "💬{}\\\"".repeat(800);
  const offset = Buffer.byteLength(part) * 5000;
  live.receive(host, { type: "progress", taskId, offset, text: suffix });
  reads = 0;
  const positions = peers.map(peer => ({ seq: peer.seq, watchId: peer.watchId }));
  db.run("DELETE FROM logins WHERE hash=?", stale.hash);
  live.flush(host, host.turn);
  assert(reads > 0 && reads < 10);
  assert.equal(slow.socket.terminated, true);
  assert.equal(stale.socket.code, 4001);
  assert(![slow, stale].some(peer => peer.socket.frames.some(frame => frame.type === "progress")));
  for (const peer of peers.slice(2)) {
    const progress = peer.socket.frames.filter(frame => frame.type === "progress");
    assert.equal(progress.length, 1);
    assert.equal(progress[0].text, part.repeat(5000) + suffix);
    const prior = positions[peers.indexOf(peer)];
    assert.equal(progress[0].seq, prior.seq + 1);
    assert.equal(progress[0].watchId, prior.watchId);
  }
  const packets = new Set(peers.slice(2).map(peer => peer.socket.progressPacket));
  assert.equal(packets.size, 2, "one small packet per distinct watch and sequence");
  assert.ok(!packets.has(late.socket.progressPacket), "a shorter suffix requires its own packet");
  assert.deepEqual(late.socket.frames.at(-1), {
    type: "progress", watchId: 9, seq: 2, projectId: p.id, threadId: th.id, taskId, offset, text: suffix,
  });
  // A CJK suffix can exceed the shared byte threshold with fewer than
  // 2,048 UTF-16 units. Keep the previous buffers immutable for slow writes.
  const previous = peers[2].socket.progressPacket;
  const immutable = Buffer.from(previous);
  const unicode = "答💬".repeat(512);
  const at = host.turn.bytes;
  live.receive(host, { type: "progress", taskId, offset: at, text: unicode });
  live.flush(host, host.turn);
  const updated = new Set(peers.slice(2).map(peer => peer.socket.progressPacket));
  assert.equal(updated.size, 2);
  assert.ok([...updated].every(packet => Buffer.isBuffer(packet)), "large Unicode traffic shares encoded bytes too");
  assert.ok(!updated.has(previous));
  assert.deepEqual(previous, immutable);
  for (const peer of [...peers.slice(2), late]) {
    const frame = peer.socket.frames.at(-1);
    assert.equal(frame.offset, at);
    assert.equal(frame.text, unicode);
    assert.equal(frame.watchId, peer.watchId);
    assert.equal(frame.seq, peer.socket.frames.at(-2).seq + 1);
  }
  const running = host.turn;
  live.receive(host, { type: "result", taskId, state: "done", text: "Canonical" });
  assert.equal(running.buffer, null);
  assert.equal(host.turn, null);
  assert.equal(store.history(actor, th.id).items.at(-1).body, "Canonical");
});

test("a failed initial queue read releases the worker slot for a fresh process", async t => {
  const f = await service(t);
  const project = await f.project("Restart");
  const other = await f.project("Unrelated");
  const worker = await f.connect(other.key, true);
  const thread = await f.owner.start(other.id, { title: "Active" });
  const running = await f.owner.submit(thread.id, { message: "Unrelated turn" });
  await claim(worker, running.id);

  const candidate = TeamStore.prototype.candidate;
  const fault = t.mock.method(TeamStore.prototype, "candidate", function (host) {
    if (host.id === project.id) throw new Error("temporary queue read failure");
    return candidate.call(this, host);
  });
  const failed = await f.connect(project.key, true);
  assert.equal(await failed.closed, 1011);
  fault.mock.restore();
  assert.equal((await f.owner.call("projects/" + project.id)).project.online, false);
  assert.equal((await finish(worker, running.id, "Complete")).disposition, "committed");

  // A fresh process has a new instance ID. A leftover slot would make
  // the server reject this connection as an already-running worker.
  const retry = new WebSocket(f.api.replace("http:", "ws:") + "worker");
  cleanup(t, () => retry.terminate());
  const closed = once(retry, "close").then(([code]) => code);
  await once(retry, "message");
  const ready = once(retry, "message").then(([raw]) => JSON.parse(raw).type);
  retry.send(JSON.stringify({ type: "authenticate", token: project.key, instanceId: opaqueId() }));
  assert.equal(await Promise.race([ready, closed]), "ready");
  const offered = once(retry, "message");
  const fresh = await f.owner.start(project.id, { title: "Retry" });
  const task = await f.owner.submit(fresh.id, { message: "Next turn" });
  assert.equal(JSON.parse((await offered)[0]).taskId, task.id);
});

test("an idle worker's queue failure leaves other projects streaming and queued receipts valid", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await service(t);
  const idle = await f.project("Idle"), active = await f.project("Active");
  const pending = await f.owner.start(idle.id, { title: "Queue" });
  const thread = await f.owner.start(active.id, { title: "Stream" });
  const first = await f.connect(idle.key, true);
  const worker = await f.connect(active.key, true);
  const viewer = await f.connect(f.owner.session);
  await viewer.watch(active.id, thread.id);
  const { id: taskId } = await f.owner.submit(thread.id, { message: "Live" });
  await claim(worker, taskId);
  const candidate = TeamStore.prototype.candidate;
  let unavailable = true;
  t.mock.method(TeamStore.prototype, "candidate", function (host) {
    if (unavailable && host.id === idle.id) throw new Error("queue unavailable");
    return candidate.call(this, host);
  });

  t.mock.timers.tick(1000);
  const idleCode = await first.closed;
  worker.send({ type: "progress", taskId, offset: 0, text: "答" });
  assert.equal(await Promise.race([viewer.closed, viewer.wait("progress").then(row => row.text)]), "答");
  assert.equal(idleCode, 1011);

  unavailable = false;
  const second = await f.connect(idle.key, true);
  unavailable = true;
  const body = { message: "Once", operationId: opaqueId() };
  const queued = await f.owner.submit(pending.id, body);
  assert.equal(await second.closed, 1011);
  assert.equal((await finish(worker, taskId, "Answer")).disposition, "committed");
  assert.deepEqual(await f.owner.submit(pending.id, body), queued);
  unavailable = false;
  const replacement = await f.connect(idle.key, true);
  assert.equal((await claim(replacement, queued.id)).message, "Once");
  await finish(replacement, queued.id, "Done");
  assert.deepEqual((await f.owner.history(pending.id)).items.map(row => row.body), ["Once", "Done"]);
  assert.equal(viewer.ws.readyState, WebSocket.OPEN);
});

test("a failed expiry audit retries without interrupting an unrelated worker", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    db.db.exec("CREATE TRIGGER expiry_fault BEFORE INSERT ON audit " +
      "WHEN new.action='missed' AND NOT EXISTS (SELECT 1 FROM members WHERE name='Recovered') " +
      "BEGIN SELECT RAISE(ABORT,'temporary fault'); END");
  } finally { db.close(); }
  const f = await service(t, setup);
  const delayed = await f.project("Waiting"), active = await f.project("Active");
  const ticket = await f.owner.invite("Pending");
  const pending = await f.owner.start(delayed.id, { title: "Schedule" });
  const scheduled = await f.owner.submit(pending.id, { message: "Timed", due: ticket.expires - 16 * 60000 });
  const available = await f.connect(delayed.key, true);
  const thread = await f.owner.start(active.id, { title: "Unrelated" });
  const worker = await f.connect(active.key, true);
  const running = await f.owner.submit(thread.id, { message: "Keep running" });
  await claim(worker, running.id);
  const admin = await f.connect(f.owner.session);
  const watch = () => admin.watch(null, null, { administration: true });
  await watch();

  const notices = [];
  t.mock.method(console, "warn", (...args) => notices.push(args));
  now = ticket.expires;
  t.mock.timers.tick(1000);
  assert.deepEqual(notices, []);
  const outcome = await Promise.race([worker.closed, finish(worker, running.id, "Completed").then(row => row.disposition)]);
  assert.equal(outcome, "committed");
  assert.equal((await f.owner.call("tasks/" + scheduled.id)).state, "queued");
  await f.anonymous("auth/claims", { name: ticket.name, code: ticket.code }, 401);
  await f.owner.decide(scheduled.id, { action: "cancel" }, 409);
  const next = await f.owner.submit(pending.id, { message: "Immediate" });
  await claim(available, next.id);
  assert.equal((await finish(available, next.id, "On time")).disposition, "committed");

  for (let i = 0; i < 5; i++) t.mock.timers.tick(1000);
  assert.equal(notices.length, 1);
  assert.match(notices[0][0], /expiry.*delayed/);
  const during = await f.owner.call("admin/status");
  assert.equal(during.expiry.state, "delayed");
  assert.equal(during.expiry.failures, 6);
  assert.equal(during.expiry.lastSuccessAgoMs, null);
  assert.equal(during.recovery.state, "ready");
  await f.owner.invite("Recovered");
  await watch();
  admin.frames.length = 0;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  await watch();
  assert.equal(notices.length, 2);
  assert.match(notices[1][0], /expiry.*resumed/);
  const after = await f.owner.call("admin/status");
  assert.equal(after.expiry.state, "ready");
  assert(Number.isInteger(after.expiry.recoveredAgoMs));
  for (const args of notices) {
    assert.equal(args.length, 1);
    for (const value of ["temporary fault", scheduled.id, ticket.name, ticket.code, setup.dir]) assert(!args[0].includes(value));
  }
  assert.deepEqual(admin.frames.map(frame => frame.resource), ["directory"]);
  assert.equal((await f.owner.call("tasks/" + scheduled.id)).state, "missed");
  const events = await f.owner.call("admin/audit?q=" + scheduled.id);
  assert.equal(events.items.filter(row => row.action === "missed").length, 1);
  assert.deepEqual((await f.owner.history(thread.id)).items.map(row => row.body), ["Keep running", "Completed"]);
});

test("a failed result and failed disconnect transaction recover without a repeated dispatch or another project's outage", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    // Release each project's failed writes through an ordinary administrator
    // operation. No second writer or production fault switch is needed.
    db.db.exec("CREATE TRIGGER transient BEFORE INSERT ON audit " +
      "WHEN new.action IN ('done','interrupted') AND EXISTS (SELECT 1 FROM jobs j JOIN projects p ON p.id=j.project " +
      "WHERE j.id=new.target AND p.device!='Other' AND NOT EXISTS (SELECT 1 FROM members WHERE name='Resume '||p.device)) " +
      "BEGIN SELECT RAISE(ABORT,'temporary storage failure'); END");
  } finally { db.close(); }
  const f = await service(t, setup);
  const notices = [];
  t.mock.method(console, "warn", (...args) => notices.push(args));
  const p = await f.project("Recovery"), stalled = await f.project("Stalled"), isolated = await f.project("Other");
  const viewer = await f.connect(f.owner.session);
  await viewer.watch(p.id);
  const independent = await f.connect(isolated.key, true);
  const thread = await f.owner.start(p.id, { title: "In flight" });
  const worker = await f.connect(p.key, true);
  const first = await f.owner.submit(thread.id, { message: "Cannot repeat" });
  await claim(worker, first.id);
  const next = await f.owner.submit(thread.id, { message: "After recovery" });
  worker.send({ type: "result", taskId: first.id, state: "done", text: "Uncommitted" });
  assert.equal(await worker.closed, 1011);
  const replacement = await f.connect(p.key, true);
  assert.equal((await f.owner.call("tasks/" + first.id)).state, "running");
  assert.equal((await f.owner.call("projects/" + p.id)).project.online, false);
  const second = await f.connect(stalled.key, true);
  const another = await f.owner.start(stalled.id, { title: "Interrupted" });
  const interrupted = await f.owner.submit(another.id, { message: "No replay" });
  await claim(second, interrupted.id);
  second.ws.close();
  await second.closed;
  const returned = await f.connect(stalled.key, true);
  const tick = () => t.mock.timers.tick(1000);
  tick();
  tick();
  assert.deepEqual(notices, []);
  for (let i = 0; i < 5; i++) tick();
  assert.equal(notices.length, 1);
  assert.match(notices[0][0], /worker disconnect.*delayed/i);
  const waiting = await f.owner.call("admin/status");
  assert.equal(waiting.pendingInterruptions, 2);
  assert.equal(waiting.workers, 1);
  assert.equal(waiting.recovery.state, "delayed");
  assert.equal(waiting.recovery.failures, 7);
  assert.equal(waiting.expiry.state, "ready");
  const healthy = await f.owner.start(isolated.id, { title: "Independent" });
  const task = await f.owner.submit(healthy.id, { message: "Keep working" });
  await claim(independent, task.id);
  assert.equal((await finish(independent, task.id, "Done")).disposition, "committed");

  await f.owner.invite("Resume Recovery");
  tick();
  await claim(replacement, next.id);
  const stopped = await f.owner.call("tasks/" + first.id);
  assert.equal(stopped.state, "interrupted");
  assert.equal(stopped.issue, "worker_disconnected");
  assert.equal((await finish(replacement, next.id, "Stored")).disposition, "committed");
  assert.equal((await f.owner.call("projects/" + p.id)).project.online, true);
  assert.deepEqual((await f.owner.history(thread.id)).items.map(row => row.body), ["Cannot repeat", "After recovery", "Stored"]);
  assert.equal(viewer.ws.readyState, WebSocket.OPEN);
  assert.equal(independent.ws.readyState, WebSocket.OPEN);
  const audit = (await f.owner.call("admin/audit?q=" + first.id)).items;
  assert.equal(audit.filter(entry => entry.action === "dispatch").length, 1);
  assert.equal(audit.filter(entry => entry.action === "interrupted").length, 1);
  for (let i = 0; i < 4; i++) tick();
  assert.equal(notices.length, 1);
  assert.equal((await f.owner.call("projects/" + stalled.id)).project.online, false);
  await f.owner.invite("Resume Stalled");
  tick();
  tick();
  assert.equal((await f.owner.call("tasks/" + interrupted.id)).issue, "worker_disconnected");
  assert.equal((await f.owner.call("projects/" + stalled.id)).project.online, true);
  assert(!returned.frames.some(frame => frame.type === "offer"));
  assert.equal(notices.length, 2);
  assert.match(notices[1][0], /worker disconnect.*resolved/i);
  const recovered = await f.owner.call("admin/status");
  assert.equal(recovered.pendingInterruptions, 0);
  assert.equal(recovered.workers, 3);
  assert.equal(recovered.recovery.state, "ready");
  assert(Number.isInteger(recovered.recovery.recoveredAgoMs));
  for (const args of notices) {
    assert.equal(args.length, 1);
    for (const value of ["temporary storage failure", "Cannot repeat", p.device, p.id, p.key, first.id,
      stalled.device, stalled.id, stalled.key, interrupted.id, f.owner.key, f.owner.session, setup.dir]) {
      assert(!args[0].includes(value));
    }
  }
});

test("an unchanged project contact leaves open directories and project views alone", async t => {
  const f = await service(t);
  const project = await f.project("Contacts");
  const path = "admin/projects/" + project.id;
  const home = await f.connect(f.owner.session);
  const detail = await f.connect(f.owner.session);
  const admin = await f.connect(f.owner.session);
  const watch = () => Promise.all([
    home.watch(), detail.watch(project.id), admin.watch(null, null, { administration: true }),
  ]);
  await watch();
  const owner = f.owner.member.id;
  for (const [ownerId, changed] of [[owner, false], [null, true], [null, false], [owner, true]]) {
    const guard = await f.owner.guard();
    const update = await f.owner.exchange(path, { ...guard, ownerId, projectRevision: 1 }, 200, "PATCH");
    assert.equal(update.data.owner?.id ?? null, ownerId);
    await watch();
    const resources = [home, detail, admin].map(peer => peer.frames.splice(0).map(row => row.resource));
    assert.deepEqual(resources, changed ? [["projects"], ["project"], ["directory"]] : [[], [], []]);
    assert.equal((await f.owner.guard()).version, guard.version + Number(changed));
    assert.equal((await f.owner.call("admin/audit?q=" + update.requestId)).items.length, Number(changed));
  }
  await f.owner.call(path, { ...await f.owner.guard(), proof: "invalid", ownerId: owner, projectRevision: 1 }, 403, "PATCH");
});

test("resubmitting unchanged permissions preserves logins, active work, directory revision and audit", async t => {
  const f = await service(t);
  const p = await f.project("Workstation");
  const other = await f.project("Unused");
  const writer = await participant(f, p, "Writer", 3);
  const th = await f.owner.start(p.id, { title: "Do not interrupt" });
  const viewer = await f.connect(writer.session);
  await viewer.watch(p.id, th.id);
  const worker = await f.connect(p.key, true);
  const task = await writer.submit(th.id, { message: "Continue" });
  await claim(worker, task.id);
  const before = await f.owner.guard(writer.member.id);
  assert.equal(before.impact.running, 1);
  const audit = await f.owner.call("admin/audit");
  await f.owner.edit(writer.member.id, { [p.id]: 3, [other.id]: 0 });
  await f.owner.edit(writer.member.id, {});
  const current = await f.owner.guard(writer.member.id);
  assert.deepEqual(current, before);
  assert.deepEqual(await f.owner.call("admin/audit"), audit);
  assert.equal((await writer.call("me")).member.revision, writer.member.revision);
  worker.send({ type: "progress", taskId: task.id, offset: 0, text: "Continuing" });
  assert.equal((await viewer.wait("progress")).text, "Continuing");
  worker.send({ type: "result", taskId: task.id, state: "done", text: "Complete" });
  assert.equal((await worker.wait("settled")).disposition, "committed");
  assert.equal((await writer.history(th.id)).items.at(-1).body, "Complete");
});

test("a large broadcast stays a single JSON text frame for every watch and cannot carry model text into metadata", async t => {
  const f = await service(t);
  const p = await f.project("Unicode");
  const th = await f.owner.start(p.id, { title: "Live" });
  const sibling = await f.owner.start(p.id, { title: "Other" });
  const reader = await participant(f, p, "Reader", 1);
  const viewers = [];
  for (let i = 0; i < 8; i++) {
    const peer = await f.connect(i % 2 ? reader.session : f.owner.session);
    for (let j = 0; j <= i; j++) await peer.watch(p.id, th.id);
    viewers.push(peer);
  }
  const worker = await f.connect(p.key, true);
  const task = await f.owner.submit(th.id, { message: "Test" });
  await claim(worker, task.id);
  const text = '💬\n\t\u0001"},{\\"watchId\\":100,"seq":0,"text":"中文'.repeat(2300);
  assert(Buffer.byteLength(text) < 192 * 1024);
  worker.send({ type: "progress", taskId: task.id, offset: 0, text });
  for (const [index, peer] of viewers.entries()) {
    const item = await peer.wait("progress");
    assert.equal(item.watchId, index + 1);
    assert.equal(item.threadId, th.id);
    assert.equal(item.taskId, task.id);
    assert.equal(item.offset, 0);
    assert(item.text === text);
  }
  await viewers[0].watch(p.id, sibling.id);
  await f.owner.edit(reader.member.id, { [p.id]: 0 });
  for (const [index, peer] of viewers.entries()) if (index % 2) assert.equal(await peer.closed, 4001);
  const suffix = "后续💬".repeat(1100);
  const offset = Buffer.byteLength(text);
  worker.send({ type: "progress", taskId: task.id, offset, text: suffix });
  for (let i = 2; i < viewers.length; i += 2) {
    const part = await viewers[i].wait("progress");
    assert.equal(part.offset, offset);
    assert.equal(part.watchId, i + 1);
    assert(part.text === suffix);
  }
  const replacement = await viewers[0].watch(p.id, th.id, { resume: { taskId: task.id, offset } });
  assert.equal(replacement.preview.offset, offset);
  assert(replacement.preview.text === suffix);
  assert(!viewers[0].frames.some(frame => frame.type === "progress"));
  worker.send({ type: "result", state: "done", text: "Complete", taskId: task.id });
  assert.equal((await worker.wait("settled")).disposition, "committed");
});

test("only an independent submission can leave a pinned status current", async t => {
  const f = await service(t);
  const p = await f.project("Actions", true);
  const th = await f.owner.start(p.id, { title: "Queued" });
  const writer = await participant(f, p, "Author", 3);
  const reviewer = await participant(f, p, "Reviewer", 35);
  const peer = await f.connect(reviewer.session);
  await peer.watch(p.id);
  const changed = async addedOnly => {
    const { seq, ...frame } = await peer.wait("change");
    assert(seq > 0);
    assert.deepEqual(frame, { type: "change", resource: "tasks", projectId: p.id, ...(addedOnly ? { addedOnly } : {}) });
  };
  const draft = await writer.submit(th.id, { message: "First" });
  await changed(true);
  const revised = await writer.submit(th.id, {
    message: "New approval", replacePending: { taskId: draft.id, taskRevision: draft.revision },
  });
  await changed(false);
  const rejected = await reviewer.decide(revised.id, { action: "reject" });
  await changed(false);
  await writer.submit(th.id, {
    message: "Retry", retryOf: { taskId: revised.id, taskRevision: rejected.revision },
  });
  await changed(false);
});

test("a new review refreshes the eligible home page without disclosing a project, task, thread or author", async t => {
  const f = await service(t);
  const p = await f.project("Ready", true);
  const th = await f.owner.start(p.id, { title: "Technical details" });
  const author = await participant(f, p, "Writer", 35);
  const reviewer = await participant(f, p, "Reviewer", 35);
  const viewer = await participant(f, p, "Reader", 1);
  const other = await participant(f, p, "Admin without access", 0, "admin");
  const home = async account => {
    const peer = await f.connect(account.session);
    await peer.watch();
    return peer;
  };
  const own = await home(author), reviews = await home(reviewer), reader = await home(viewer), admin = await home(other);
  const pending = await author.submit(th.id, { message: "Only the reviewer can read this prompt" });
  const update = await reviews.wait("change");
  assert.equal(update.resource, "projects");
  assert.deepEqual(Object.keys(update).sort(), ["resource", "seq", "type"]);
  for (const peer of [own, reader, admin]) {
    await peer.watch();
    assert.deepEqual(peer.frames, []);
  }
  assert.equal((await reviewer.call("projects?reviews=pending")).reviews, 1);
  await f.owner.decide(pending.id, { action: "reject" });
  assert.equal((await reviews.wait("change")).resource, "projects");
  assert.equal((await reviewer.call("projects?reviews=pending")).reviews, 0);
  const next = await author.submit(th.id, { message: "Next" });
  assert.equal((await reviews.wait("change")).resource, "projects");
  await f.owner.edit(author.member.id, { [p.id]: 1 });
  assert.equal((await reviews.wait("change")).resource, "projects");
  assert.equal((await reviewer.call("projects?reviews=pending")).reviews, 0);
  await reviewer.call("tasks/" + next.id, undefined, 404);
  await f.owner.edit(reviewer.member.id, { [p.id]: 1 });
  assert.equal(await reviews.closed, 4001);
  for (const peer of [reader, admin]) {
    await peer.watch();
    assert.deepEqual(peer.frames, []);
  }
});

test("one member reset refreshes each eligible home and project subscription once", async t => {
  const f = await service(t);
  const a = await f.project("First", true), b = await f.project("Second", true), c = await f.project("Third", true);
  const user = await f.member("Contact");
  const id = user.member.id;
  await f.owner.edit(id, { [a.id]: 35, [b.id]: 35, [c.id]: 35 });
  const contact = await f.login(user.key);
  const reader = await participant(f, b, "Reader", 1);
  const reviewer = await participant(f, c, "Reviewer", 35);
  const readOnly = await participant(f, c, "Read without reviews", 1);
  const hidden = await f.member("No grants");
  for (const project of [a, b, c]) {
    if (project !== c) await f.owner.call("admin/projects/" + project.id, {
      ...await f.owner.guard(), projectRevision: 1, ownerId: id,
    }, 200, "PATCH");
    const thread = await f.owner.start(project.id, { title: "Review" });
    await contact.submit(thread.id, { message: "Pending" });
  }

  const watch = (account, projectId) => watchChanges(f, account, projectId);
  const home = await watch(f.owner), details = await watch(f.owner, a.id);
  const ownerOnly = await watch(reader), reviewsOnly = await watch(reviewer);
  const noApproval = await watch(readOnly), none = await watch(hidden);
  const revoked = await f.connect(contact.session);
  await revoked.watch();
  const checks = countHomeChecks(t);
  await f.owner.call("admin/members/" + id + "/invitations", await f.owner.guard(id));

  assert.equal(checks(), 3);
  assert.deepEqual(await home(), ["projects"]);
  assert.deepEqual(await details(), ["project", "tasks"]);
  assert.deepEqual(await ownerOnly(), ["projects"]);
  assert.deepEqual(await reviewsOnly(), ["projects"]);
  assert.deepEqual(await noApproval(), []);
  assert.deepEqual(await none(), []);
  assert.equal(await revoked.closed, 4001);
  assert.deepEqual(revoked.frames, []);
  const after = await f.owner.call("projects/" + a.id);
  assert.equal(after.project.owner, null);
  assert.equal(after.project.reviewerAvailable, false);
  assert.equal((await f.owner.call("projects")).reviews, 0);
});

test("expiring scheduled reviews refreshes only home pages with another author's requests", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await service(t);
  const project = await f.project("Reviews", true);
  const thread = await f.owner.start(project.id, { title: "Schedule" });
  const reviewer = await participant(f, project, "Reviewer", 127);
  const own = await f.connect(f.owner.session), other = await f.connect(reviewer.session);
  const changes = t.mock.method(TeamLive.prototype, "affected");
  const expire = async authors => {
    const jobs = [];
    for (const actor of authors) jobs.push(await actor.submit(thread.id, { message: "Timed", due: now + 1000 }));
    for (const peer of [own, other]) {
      await peer.watch();
      peer.frames.length = 0;
    }
    now += 16 * 60000;
    t.mock.timers.tick(1000);
    const [affected] = changes.mock.calls.at(-1).arguments;
    const expected = new Set(authors.map(author => author.member.id));
    assert.equal(affected.length, expected.size);
    assert.deepEqual(new Set(affected.map(row => row.member)), expected);
    assert(affected.every(row => row.project === project.id && row.state === "approval" && !("id" in row)));
    const audit = await f.owner.call("admin/audit");
    for (const job of jobs) assert.equal(audit.items.filter(row => row.target === job.id && row.action === "missed").length, 1);
    for (const peer of [own, other]) await peer.watch();
    return [own, other].map(peer => peer.frames.map(row => row.resource));
  };
  assert.deepEqual(await expire([f.owner, f.owner]), [[], ["projects"]]);
  assert.deepEqual(await expire([reviewer, f.owner]), [["projects"], ["projects"]]);
});

test("a multi-project expiry checks each eligible home once and excludes each project's sole author", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await service(t);
  const a = await f.project("One", true), b = await f.project("Two", true), c = await f.project("Three", true);
  const author = await participant(f, b, "Writer", 127);
  const reviewer = await participant(f, c, "Reviewer", 127);
  const reader = await participant(f, a, "Reader", 1);
  const hidden = await f.member("No grants");
  for (const [project, actor] of [[a, f.owner], [b, author], [c, f.owner]]) {
    const thread = await f.owner.start(project.id, { title: "Scheduled" });
    await actor.submit(thread.id, { message: "Pending", due: now + 1000 });
    if (project === c) await reviewer.submit(thread.id, { message: "Another author", due: now + 1000 });
  }
  const watch = (account, projectId) => watchChanges(f, account, projectId);
  const ownerHome = await watch(f.owner), authorHome = await watch(author), details = await watch(author, b.id);
  const review = await watch(reviewer), tab = await watch(reviewer), read = await watch(reader), none = await watch(hidden);
  const checks = countHomeChecks(t);
  now += 16 * 60000;
  t.mock.timers.tick(1000);
  assert.equal(checks(), 3);
  // The owner must skip the first project. The second project's sole author
  // still needs a task refresh. In the third, each can review the other.
  assert.deepEqual(await ownerHome(), ["projects"]);
  assert.deepEqual(await authorHome(), []);
  assert.deepEqual(await details(), ["tasks"]);
  assert.deepEqual(await review(), ["projects"]);
  assert.deepEqual(await tab(), ["projects"]);
  assert.deepEqual(await read(), []);
  assert.deepEqual(await none(), []);
});

test("review availability invalidates only affected authors and follows a replacement key through activation", async t => {
  const f = await service(t);
  const p = await f.project("Team", true);
  const writer = await participant(f, p, "Author", 7);
  const reader = await participant(f, p, "Reader", 1);
  const peer = await f.connect(f.owner.session);
  const bystander = await f.connect(writer.session);
  const view = await f.connect(reader.session);
  for (const conn of [peer, bystander, view]) await conn.watch(p.id);
  const reviewer = await participant(f, p, "Second reviewer", 35);
  const changed = async () => {
    const event = await peer.wait("change", row => row.resource === "project");
    assert.equal(event.projectId, p.id);
  };
  const available = async () => (await f.owner.call("projects/" + p.id)).project.reviewerAvailable;
  await changed();
  assert.equal(await available(), true);
  const id = reviewer.member.id;
  const invitation = await f.owner.call("admin/members/" + id + "/invitations", await f.owner.guard(id));
  await changed();
  assert.equal(await available(), false);
  const { key } = await f.anonymous("auth/claims", { name: reviewer.member.name, code: invitation.code });
  await peer.watch(p.id);
  assert.deepEqual(peer.frames, []);
  await f.login(key);
  await changed();
  assert.equal(await available(), true);
  await f.owner.edit(id, { [p.id]: 7 });
  await changed();
  assert.equal(await available(), false);
  for (const other of [bystander, view]) {
    await other.watch(p.id);
    assert.deepEqual(other.frames, []);
  }
});

test("device presence follows the first and last viewer of each authenticated login only", async t => {
  const f = await service(t);
  const second = await f.login(f.owner.key);
  const other = await f.member("Another account");
  const observer = await f.connect(f.owner.session);
  const stranger = await f.connect(other.session);
  const devices = () => observer.watch(null, null, { devices: true });
  await devices();
  await stranger.watch(null, null, { devices: true });
  const online = async () => (await f.owner.call("me/sessions")).items.find(row => !row.current).online;
  const updates = async expected => {
    // A socket can finish its local closing handshake before the service
    // publishes its departure on a different connection.
    const events = [];
    for (let i = 0; i < expected.length; i++) events.push((await observer.wait("change")).resource);
    await devices();
    assert.deepEqual(events, expected);
    assert.deepEqual(observer.frames, []);
  };
  assert.equal(await online(), false);
  const one = await f.connect(second.session);
  await one.watch();
  assert.equal(await online(), true);
  await updates(["logins"]);
  const two = await f.connect(second.session);
  await two.watch();
  await updates([]);
  one.ws.close();
  await one.closed;
  await updates([]);
  assert.equal(await online(), true);
  two.ws.close();
  await two.closed;
  await updates(["logins"]);
  assert.equal(await online(), false);
  const three = await f.connect(second.session);
  await updates(["logins"]);
  await second.call("auth/session", {}, 200, "DELETE");
  assert.equal(await three.closed, 4001);
  await updates(["logins"]);
  await stranger.watch();
  assert.deepEqual(stranger.frames, []);
});

test("one-recipient delivery rechecks a revoked login and releases the last preview only after a successful commit", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  const store = new TeamStore(db);
  const live = new TeamLive(store, {});
  cleanup(t, () => { live.close(); db.close(); });
  const login = () => store.login({ key: setup.first.key }).session;
  const owner = store.session(login());
  const ticket = store.propose(owner, { proof: setup.first.key, name: "Board", device: "Desk", version: 1 });
  const hostKey = issue("host", setup.first.id);
  store.enroll({ projectId: ticket.id, hostKey, code: ticket.code, approval: false, grantOwner: true, files: [] });
  const command = () => ({ operationId: opaqueId(), projectRevision: 1 });
  const thread = store.start(owner, ticket.id, { ...command(), title: "Plan" });
  const socket = () => ({
    readyState: WebSocket.OPEN, bufferedAmount: 0, frames: [],
    send(raw) { this.frames.push(JSON.parse(raw)); },
    close(code) { this.code = code; this.readyState = WebSocket.CLOSED; },
    terminate() { this.readyState = WebSocket.CLOSED; },
  });
  const viewer = live.attachViewer(socket(), { type: "authenticate", token: login() });
  live.watch(viewer, { type: "subscribe", projectId: ticket.id, threadId: thread.id, administration: false, watchId: 1 });
  const connect = () => live.attachWorker(socket(), { type: "authenticate", token: hostKey, instanceId: opaqueId() });
  // Keep progress and result in the same JS turn, before the preview timer.
  const ready = host => {
    const { id: taskId } = store.submit(owner, thread.id, { ...command(), message: "Question" });
    live.pump(ticket.id);
    live.receive(host, { type: "claim", taskId });
    viewer.socket.frames.length = 0;
    live.receive(host, { type: "progress", taskId, offset: 0, text: "New fragment" });
    return { type: "result", taskId, state: "done", text: "Committed text" };
  };

  const failed = connect();
  const first = ready(failed);
  db.db.exec("CREATE TRIGGER failed_response BEFORE INSERT ON messages " +
    "WHEN new.role='assistant' BEGIN SELECT RAISE(ABORT,'temporary failure'); END");
  assert.throws(() => live.receive(failed, first), /temporary failure/);
  assert.deepEqual(viewer.socket.frames, []);
  assert.equal(failed.turn.timer, null);
  live.detach(failed);
  db.db.exec("DROP TRIGGER failed_response");
  assert.equal(store.task(owner, first.taskId).state, "interrupted");

  const host = connect();
  const next = ready(host);
  const events = [];
  const send = viewer.socket.send.bind(viewer.socket);
  viewer.socket.send = raw => {
    send(raw);
    events.push([viewer.socket.frames.at(-1).type, store.task(owner, next.taskId).state]);
  };
  live.receive(host, next);
  assert.deepEqual(events, [["progress", "done"], ["change", "done"]]);
  const obsolete = ready(host);
  db.run("DELETE FROM logins WHERE hash=?", viewer.hash);
  live.receive(host, obsolete);
  assert.deepEqual(viewer.socket.frames, []);
  assert.equal(viewer.socket.code, 4001);
  assert.equal(store.task(owner, obsolete.taskId).state, "done");
});

test("worker arrivals and departures refresh presence without invalidating administrator credentials", async t => {
  const f = await service(t);
  const p = await f.project("Lab");
  const admin = await f.connect(f.owner.session);
  const ungranted = await f.connect((await f.member("Guest")).session);
  await ungranted.watch();
  await admin.watch(null, null, { administration: true });
  admin.frames.length = 0;
  const host = await f.connect(p.key, true);
  const check = async online => {
    const update = await admin.wait("change");
    assert.equal(update.resource, "workers");
    assert.deepEqual(Object.keys(update).sort(), ["resource", "seq", "type"]);
    assert.equal((await f.owner.call("admin/projects/" + p.id)).project.online, online);
    await admin.watch(null, null, { administration: true });
    assert(!admin.frames.some(frame => frame.type === "change"));
  };
  await check(true);
  host.ws.close();
  await host.closed;
  await check(false);
  await ungranted.watch();
  assert(!ungranted.frames.some(frame => frame.type === "change"));
});

test("admin workload events carry no IDs and never ask a device directory to refresh on each turn", async t => {
  const f = await service(t);
  const p = await f.project("Design");
  const session = await f.owner.start(p.id, { title: "Visible to granted members" });
  const peer = await f.member("Observer");
  const other = await f.connect(peer.session);
  await other.watch();
  const worker = await f.connect(p.key, true);
  const admin = await f.connect(f.owner.session);
  const sync = () => admin.watch(null, null, { administration: true });
  await sync();
  admin.frames.length = 0;
  const { id } = await f.owner.submit(session.id, { message: "One task" });
  await worker.wait("offer");
  worker.send({ type: "claim", taskId: id });
  await worker.wait("run");
  worker.send({ type: "progress", taskId: id, offset: 0, text: "Progress" });
  await finish(worker, id, "Result");
  await sync();
  const updates = admin.frames.filter(row => row.type === "change");
  assert.equal(updates.filter(row => row.resource === "workload").length, 3);
  assert(!updates.some(row => row.resource === "directory"));
  for (const row of updates) assert.deepEqual(Object.keys(row).sort(), ["resource", "seq", "type"]);
  await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Another", device: "Studio" });
  await admin.wait("change", frame => frame.resource === "directory");
  await other.watch();
  assert(!other.frames.some(frame => frame.type === "change"));
});

test("large reviewer changes retain exact work counts but only one notification per author and state", async t => {
  const profile = fixture(t);
  const f = await service(t, profile);
  const p = await f.project("Workload", true);
  const other = await f.project("Independent");
  const elsewhere = await f.owner.start(other.id, { title: "Unrelated" });
  const separate = await f.owner.submit(elsewhere.id, { message: "Keep running" });
  const a = await f.owner.start(p.id, { title: "A" }), b = await f.owner.start(p.id, { title: "B" });
  const reviewer = await participant(f, p, "Reviewer", 35);
  const writer = await participant(f, p, "Author", 3);
  const jobs = [];
  for (let i = 0; i < 12; i++) {
    const task = await (i < 10 ? writer : f.owner).submit(i % 2 ? b.id : a.id, { message: "Draft " + i });
    jobs.push(await reviewer.decide(task.id, { action: "approve" }));
  }
  const own = await reviewer.submit(a.id, { message: "My request" });
  await f.app.close();
  const db = openTeam(profile.dir);
  cleanup(t, () => db.close());
  const store = new TeamStore(db);
  const admin = store.session(store.login({ key: f.owner.key }).session);
  const actor = store.session(store.login({ key: writer.key }).session);
  const host = store.host(p.key), independent = store.host(other.key);
  assert.equal(store.dispatch(host, jobs[0].id).threadId, a.id);
  assert.equal(store.dispatch(independent, separate.id).threadId, elsewhere.id);
  // Grow another project's queue after the planner has seen a small
  // database. The edit must still seek directly to this member's work.
  db.db.exec("ANALYZE");
  db.write(() => {
    db.run(`WITH RECURSIVE authors(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM authors WHERE i<16)
      INSERT INTO members(id,name,login,role,active,revision,key_hash,created)
      SELECT printf('%032x',i),'Other '||i,'other'||i,'member',1,1,'test-'||i,1700000000000+i FROM authors`);
    db.run("INSERT INTO grants SELECT id,?,3 FROM members WHERE login GLOB 'other[0-9]*'", other.id);
    db.run(`WITH RECURSIVE work(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM work WHERE i<1024)
      INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
      SELECT printf('%032x',i),printf('%032x',i),'sample',printf('%032x',1+i%16),1,?,1,?,'Other',1700000000000+i,'queued'
      FROM work`, other.id, elsewhere.id);
  });
  const { member } = store.memberStatus(admin, reviewer.member.id);
  assert.equal(member.impact.running, 1);
  assert.equal(member.impact.queued, 12);
  const edit = outcome => store.edit(admin, member.id, {
    memberRevision: member.revision, proof: f.owner.key, impact: member.impact,
    grants: { [p.id]: { projectRevision: 1, ownerId: admin.id, before: 35, bits: 3 } },
  }, outcome);
  const ownTask = () => ({ ...db.one("SELECT state,prompt FROM jobs WHERE id=?", own.id) });
  // The first update scrubbed this reviewer's own request. A failure in
  // the second must restore the prompt, grant and exact work revision.
  db.db.exec(`CREATE TEMP TRIGGER busy_reviewer BEFORE UPDATE OF state ON jobs
    WHEN old.approver IS NOT NULL AND new.issue='permissions_changed'
    BEGIN SELECT RAISE(ABORT,'reviewer write failed'); END`);
  assert.throws(() => edit({}), /reviewer write failed/);
  assert.deepEqual(ownTask(), { state: "approval", prompt: "My request" });
  assert.deepEqual(store.memberStatus(admin, member.id).member.impact, member.impact);
  assert.equal(store.grant(admin, member.id, p.id).project.bits, 35);
  db.db.exec("DROP TRIGGER busy_reviewer");
  const reads = t.mock.method(db, "all"), writes = t.mock.method(db, "run");
  const outcome = {};
  edit(outcome);
  const queries = [
    ...reads.mock.calls.filter(call => call.arguments[0].includes("FROM jobs")),
    ...writes.mock.calls.filter(call => call.arguments[0].includes("permissions_changed")),
  ];
  assert.deepEqual(outcome.affected.map(row => [row.member, row.state, row.thread]).sort(), [
    [writer.member.id, "running", a.id], [writer.member.id, "queued", null],
    [admin.id, "queued", null], [member.id, "approval", null],
  ].sort());
  assert.equal(store.taskSummary(actor, p.id).history, 10);
  assert.deepEqual(ownTask(), { state: "blocked", prompt: "" });
  assert.deepEqual(store.memberStatus(admin, member.id).member.impact, {
    running: 0, queued: 0, revision: member.impact.revision + jobs.length + 1,
  });
  assert.equal(store.taskPrompt(actor, jobs[0].id, 4).prompt, "Draft 0");
  assert.equal(db.one("SELECT count(*) AS n FROM jobs WHERE project=? AND state='queued'", other.id).n, 1024);
  assert.equal(store.finish(host, jobs[0].id, { state: "done", text: "Late result" }), false);
  assert.equal(store.candidate(host), undefined);
  assert.equal(store.finish(independent, separate.id, { state: "done", text: "Finished" }), true);
  assert(queries.length >= 2);
  const plans = queries.flatMap(({ arguments: [sql, ...args] }) =>
    db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail));
  assert(!plans.some(line => line.includes("SCAN jobs")), JSON.stringify(plans));
  for (const index of ["member_queue", "reviewer_queue"]) {
    assert(plans.filter(line => line.includes(index)).length >= 2, JSON.stringify(plans));
  }
});

for (const fault of ["ping", "read"]) {
  test(`a viewer ${fault} failure during heartbeat preserves unrelated work`, async t => {
    const capture = t.mock.method(TeamLive.prototype, "attachViewer");
    const f = await service(t);
    const project = await f.project("Busy");
    const thread = await f.owner.start(project.id, { title: "Current" });
    const worker = await f.connect(project.key, true);
    const task = await f.owner.submit(thread.id, { message: "Complete this turn" });
    await claim(worker, task.id);
    const viewer = await f.connect(f.owner.session);
    await viewer.watch(project.id, thread.id);
    const { this: live, result: { socket } } = capture.mock.calls[0];
    let other;
    if (fault === "ping") {
      other = await f.connect(f.owner.session);
      await other.watch(project.id, thread.id);
      t.mock.method(socket, "ping", () => { throw new Error("broken transport"); }, { times: 1 });
    } else {
      t.mock.method(live.store.db, "one", () => { throw new Error("recipient read"); }, { times: 1 });
    }

    live.ping();
    assert.equal(await viewer.closed, 1006);
    assert.equal(live.online(project.id), true);
    if (other) {
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      await other.wait("pulse");
    }
    assert.equal((await finish(worker, task.id, "Committed once")).disposition, "committed");
    assert.deepEqual((await f.owner.history(thread.id)).items.map(row => row.body),
      ["Complete this turn", "Committed once"]);
  });
}

test("worker handshakes measure elapsed time independently of changes to the host clock", async t => {
  const epoch = Date.now();
  const clock = t.mock.method(Date, "now", () => epoch);
  const live = new TeamLive({ validHost: () => true, candidate: () => ({ id: opaqueId() }) }, {});
  cleanup(t, () => live.close());
  const socket = {
    readyState: WebSocket.OPEN, bufferedAmount: 0, send() {},
    terminate() { this.readyState = WebSocket.CLOSED; },
  };
  const peer = { host: { id: opaqueId(), revision: 1 }, socket };
  live.advance(peer);
  assert.ok(peer.offer);
  clock.mock.mockImplementation(() => epoch + 60_000);
  live.advance(peer);
  assert.equal(socket.readyState, WebSocket.OPEN);
  clock.mock.mockImplementation(() => epoch - 60_000);
  peer.sent -= 15_001;
  live.advance(peer);
  assert.equal(socket.readyState, WebSocket.CLOSED);

  socket.readyState = WebSocket.OPEN;
  peer.offer = null;
  peer.turn = { taskId: opaqueId() };
  live.abort(peer, "stopped");
  clock.mock.mockImplementation(() => epoch);
  live.advance(peer);
  assert.equal(socket.readyState, WebSocket.OPEN);
  peer.turn.stopping -= 15_001;
  live.advance(peer);
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test("heartbeat drops only the peer that missed its previous pong", async t => {
  const capture = t.mock.method(TeamLive.prototype, "attachViewer");
  const f = await service(t);
  const stale = await f.connect(f.owner.session);
  const responsive = await f.connect(f.owner.session);
  const [{ this: live, result: first }, { result: second }] = capture.mock.calls;
  const ping = t.mock.method(first.socket, "ping", () => {});
  const signal = AbortSignal.timeout(5000);
  for (let round = 0; round < 3; round++) {
    const pong = once(second.socket, "pong", { signal });
    live.ping();
    await pong;
    await responsive.wait("pulse");
  }
  assert.equal(await stale.closed, 1006);
  assert.equal(ping.mock.callCount(), 1);
  assert.equal((await responsive.watch()).available, true);
});

test("large preview fragments share a body but budget and commit the full message for each viewer", () => {
  const { previewBatch } = require("../team/delivery");
  const text = "答💬\"\n".repeat(16000);
  const buffer = Buffer.from(text);
  const projectId = opaqueId(), thread = opaqueId(), taskId = opaqueId();
  const turn = { taskId, thread, buffer, bytes: buffer.length };
  const batch = previewBatch(projectId, turn, false);
  const makePeer = (bufferedAmount, failAt = 0) => ({
    watchId: 123, seq: 9, cursor: null,
    socket: {
      readyState: WebSocket.OPEN, bufferedAmount, parts: [],
      send(data, options) {
        if (this.parts.length + 1 === failAt) throw new Error("closed during write");
        this.parts.push({ data, ...options });
      },
      terminate() { this.readyState = WebSocket.CLOSED; },
    },
  });
  const first = makePeer(0);
  batch.publish(first);
  assert.equal(first.socket.parts.length, 2);
  const [body, tail] = first.socket.parts;
  assert.equal(body.fin, false);
  assert.equal(tail.fin, true);
  assert.equal(body.binary, false);
  assert.equal(tail.binary, false);
  assert.deepEqual(JSON.parse(body.data.toString() + tail.data), {
    type: "progress", seq: 10, watchId: 123, projectId, threadId: thread, taskId, offset: 0, text,
  });
  const room = 1536 * 1024 - body.data.length - Buffer.byteLength(tail.data);
  for (const [backlog, failAt, written] of [[room + 1, 0, 0], [room, 1, 0], [room, 2, 1]]) {
    const failed = makePeer(backlog, failAt);
    batch.publish(failed);
    assert.equal(failed.socket.parts.length, written);
    assert.equal(failed.socket.readyState, WebSocket.CLOSED);
    assert.equal(failed.cursor, null);
  }
  const next = makePeer(room);
  next.watchId = 456;
  batch.publish(next);
  assert.equal(next.socket.parts[0].data, body.data);
  assert.notEqual(next.socket.parts[1].data, tail.data);
  assert.deepEqual(next.cursor, { taskId, offset: buffer.length });
  assert.equal(next.socket.readyState, WebSocket.OPEN);
});

for (const step of ["dispatch", "preview", "commit", "worker departure", "viewer departure", "expiry"]) {
  test(`a failed viewer notification during ${step} preserves the worker and settles the task exactly once`, async t => {
    const capture = t.mock.method(TeamLive.prototype, "attachViewer");
    const clock = Date.now();
    t.mock.timers.enable({ apis: ["setInterval"] });
    const f = await service(t);
    const active = await f.project("Active"), other = await f.project("Separate");
    const worker = await f.connect(active.key, true);
    const viewer = await f.connect(f.owner.session);
    const thread = await f.owner.start(active.id, { title: "Current" });
    await viewer.watch(active.id, thread.id);
    const live = capture.mock.calls[0].this;
    const task = await f.owner.submit(thread.id, { message: "Continue processing" });
    const fault = method => t.mock.method(live, method,
      () => { throw new Error("synthetic notification failure"); }, { times: 1 });
    if (step === "dispatch") fault("change");
    const run = await claim(worker, task.id);
    assert.equal(run.message, "Continue processing");
    if (step === "preview") {
      fault("publishPreview");
      worker.send({ type: "progress", taskId: task.id, offset: 0, text: "Working" });
    }
    if (step === "worker departure" || step === "viewer departure") {
      const device = step === "worker departure";
      const peer = device ? await f.connect(other.key, true) : await f.connect(f.owner.session);
      fault(device ? "workerPresence" : "presenceChanged");
      peer.ws.close();
      await peer.closed;
    }
    if (step === "expiry") {
      const scheduled = await f.owner.start(other.id, { title: "Later" });
      const delayed = await f.owner.submit(scheduled.id, { message: "Pending", due: clock + 120_000 });
      t.mock.method(Date, "now", () => clock + 20 * 60_000);
      fault("affected");
      t.mock.timers.tick(1000);
      assert.equal((await f.owner.call("tasks/" + delayed.id)).state, "missed");
    }
    if (step === "commit") fault("change");
    else {
      await Promise.race([viewer.closed, worker.closed]);
      assert.equal(live.online(active.id), true);
    }
    const done = await Promise.race([worker.closed, finish(worker, task.id, "Finished")]);
    assert.equal(done.disposition, "committed");
    assert.equal(await viewer.closed, 1006);
    assert.equal(live.online(active.id), true);
    const status = await f.owner.call("admin/status");
    assert.equal(status.viewerResets, 1);
    assert(Number.isInteger(status.lastResetAgoMs));
    const original = await f.owner.history(thread.id);
    assert.deepEqual(original.items.map(row => row.body), ["Continue processing", "Finished"]);
    const next = await f.owner.submit(thread.id, { message: "Next" });
    await claim(worker, next.id);
    assert.equal((await finish(worker, next.id, "Done")).disposition, "committed");
  });
}

test("team status is an on-demand, administrator-only snapshot with no inventory or transcript reads", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const capture = t.mock.method(TeamLive.prototype, "attachViewer");
  const f = await service(t);
  const reader = await f.login((await f.member("Reader")).key);
  await f.anonymous("admin/status", null, 401);
  await reader.call("admin/status", null, 403);
  await f.owner.call("admin/status?details=1", null, 400);
  const before = await f.owner.call("admin/status");
  assert.deepEqual(before.expiry, { state: "starting" });
  assert.deepEqual(before.recovery, { state: "starting" });
  assert.equal(before.workers, 0);
  assert.equal(before.viewers, 0);
  assert.equal(before.running, 0);
  const project = await f.project("Private title");
  const thread = await f.owner.start(project.id, { title: "Draft" });
  const worker = await f.connect(project.key, true);
  const viewer = await f.connect(f.owner.session);
  await f.connect(f.owner.session);
  await viewer.watch(project.id, thread.id);
  const task = await f.owner.submit(thread.id, { message: "Private body" });
  await claim(worker, task.id);
  t.mock.timers.tick(1000);
  const live = capture.mock.calls[0].this;
  const db = live.store.db;
  const reads = ["one", "all", "projected", "run"].map(method => t.mock.method(db, method));
  const status = await f.owner.call("admin/status");
  assert.equal(reads[0].mock.callCount(), 1, "only the login lookup");
  assert.equal(reads.slice(1).reduce((count, read) => count + read.mock.callCount(), 0), 0);
  assert.deepEqual(Object.keys(status).sort(), [
    "asOf", "expiry", "lastResetAgoMs", "pendingInterruptions", "recovery", "running",
    "uptimeMs", "viewerResets", "viewers", "workers",
  ]);
  assert.equal(status.viewerResets, 0);
  assert.equal(status.lastResetAgoMs, null);
  assert.equal(status.expiry.state, "ready");
  assert.equal(status.expiry.recoveredAgoMs, null);
  assert.equal(status.recovery.state, "ready");
  assert.equal(status.pendingInterruptions, 0);
  assert.equal(status.workers, 1);
  assert.equal(status.viewers, 2);
  assert.equal(status.running, 1);
  assert(status.uptimeMs >= before.uptimeMs);
  const encoded = JSON.stringify(status);
  for (const value of [project.name, project.id, thread.id, task.id, "Private body", f.dir, f.owner.session]) {
    assert(!encoded.includes(value));
  }
  assert.deepEqual(await (await fetch(f.base + "/healthz")).json(), { ok: true, mode: "team" });
  const settled = await finish(worker, task.id, "Only once");
  assert.equal(settled.disposition, "committed");
  assert.equal((await f.owner.call("admin/status")).running, 0);
});

test("maintenance tracks monotonic ages and a single recovery per delay", t => {
  const { MaintenanceCheck } = require("../team/maintenance");
  const events = [];
  t.mock.method(console, "warn", message => events.push(message));
  const check = new MaintenanceCheck("Delayed", "Recovered");
  assert.deepEqual(check.read(0), { state: "starting" });
  check.observe(true, 0);
  check.observe(false, 1200.4);
  check.observe(false, 1900);
  assert.deepEqual(check.read(2210.6), { state: "delayed", failures: 2, delayMs: 1010, lastSuccessAgoMs: 2210 });
  assert.deepEqual(events, []);
  check.observe(false, 2400);
  check.observe(false, 3500);
  check.observe(true, 4800);
  check.observe(true, 5500);
  assert.deepEqual(events, ["Delayed", "Recovered"]);
  assert.deepEqual(check.read(5700), { state: "ready", lastSuccessAgoMs: 200, recoveredAgoMs: 900 });
  check.observe(false, 6000);
  assert.deepEqual(check.read(6600), { state: "delayed", failures: 1, delayMs: 600, lastSuccessAgoMs: 1100 });
  check.observe(true, 6700);
  assert.deepEqual(check.read(7000), { state: "ready", lastSuccessAgoMs: 300, recoveredAgoMs: 300 });
  assert.deepEqual(events, ["Delayed", "Recovered"]);
});
