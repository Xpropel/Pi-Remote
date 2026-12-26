"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { TeamStore, PROMPT_BYTES } = require("../team/jobs");

const projectPath = p => "projects/" + p.id;
const start = (owner, p, title) => owner.call(projectPath(p) + "/sessions", { title });
const submit = (member, thread, message) => member.call("sessions/" + thread.id + "/messages", { message, request: randomUUID() });
const ids = rows => rows.map(item => item.id);
const size = data => Buffer.byteLength(JSON.stringify(data));

// Seed with a fixed clock for ties, without changing the process clock or
// opening a second writer against a live service. The HTTP tests below then
// use normal authentication, transactions and grant checks on that database.
function seed(t, count, busy = false) {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const version = () => db.team().version;
    const project = store.propose(owner, { version: version(), name: "Notes", device: "Test desk" });
    const { key } = store.enroll({
      project: project.id, code: project.code, approval: true,
      files: [{ name: "info.md", content: "Local snapshot" }], grant: { name: "Owner", bits: 127 },
    });
    const thread = n => n.toString(16).padStart(32, "0");
    db.write(() => {
      const insert = db.db.prepare("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,?,?,?)");
      for (let i = 1; i <= count; i++) insert.run(thread(i), project.id, "Session " + i, 1700000000000, 1700000000000);
    });
    if (busy) {
      const invitation = store.invite(owner, { name: "Reviewer", version: version() });
      const peer = store.join({ name: invitation.name, code: invitation.code });
      store.edit(owner, invitation.id, { version: version(), role: "member", active: true, grants: { [project.id]: 35 } });
      const reviewer = store.session(store.login({ key: peer.key }).session);
      const host = store.host(key);
      const message = "Private prompt ".padEnd(PROMPT_BYTES, "x");
      const create = (member, i) => store.submit(member, thread(1), { request: "fixed-request-id-" + i, message });
      for (let i = 0; i < 20; i++) {
        const job = create(owner, i);
        store.decide(reviewer, job.id, { action: "approve" });
        store.dispatch(host, job.id);
        store.finish(host, job.id, "done", "文".repeat(40 * 1024), i === 19 ? "length" : undefined);
      }
      for (let i = 20; i < 60; i++) store.decide(reviewer, create(owner, i).id, { action: "reject" });
      for (let i = 60; i < 160; i++) create(owner, i);
      for (let i = 0; i < 40; i++) create(reviewer, i);
    }
    return { ...setup, projectId: project.id, thread };
  } finally { db.close(); }
}

test("bounded project and transcript reads keep prompts private until requested", async t => {
  const seeded = seed(t, 1200, true);
  const { owner, anonymous } = await service(t, seeded);
  const base = "projects/" + seeded.projectId;
  const path = "sessions/" + seeded.thread(1);
  const info = await anonymous("info");
  assert.equal(info.version, 1);
  assert.equal(info.capabilities.pagedProjects, true);
  assert.equal(info.capabilities.incrementalHistory, true);
  assert.equal(info.capabilities.decisionRequests, true);
  const legacy = await owner.call(base);
  const sessions = await owner.call(base + "/sessions");
  const tasks = await owner.call(base + "/tasks");
  assert.equal(legacy.threads.length, 1200);
  assert.equal(legacy.pending.length, 180);
  assert.equal(sessions.threads.length, 40);
  assert.equal(sessions.threads[0].id, seeded.thread(1));
  assert.equal(sessions.files[0].name, "info.md");
  assert.equal(tasks.pendingTotal, 180);
  assert.equal(tasks.pending.length, 100);
  assert.equal(tasks.reviews.total, 40);
  assert.equal(tasks.history.total, 40);
  assert(!JSON.stringify([sessions, tasks]).includes("Private prompt"));
  assert.deepEqual(Object.keys(tasks.pending[0]).sort(), ["id", "state", "thread"]);
  const oldBytes = size(legacy);
  const newBytes = size(sessions) + size(tasks);
  assert(newBytes < 24 * 1024 && newBytes * 200 < oldBytes);
  const full = await owner.call(path);
  assert.equal(full.messages.length, 40);
  const last = full.messages.at(-1).seq;
  const unchanged = await owner.call(path + "?after=" + last);
  assert.deepEqual(unchanged.messages, []);
  assert.equal(unchanged.more, false);
  const latest = await owner.call(path + "?after=0");
  assert.equal(latest.more, true);
  assert.equal(latest.messages.at(-1).stopReason, "length");
  assert.equal(latest.messages.at(-1).seq, last);
  let page = latest;
  const combined = [];
  do {
    assert(page.messages.length > 0);
    assert(page.messages.reduce((n, m) => n + Buffer.byteLength(m.body), 0) <= 512 * 1024);
    combined.unshift(...page.messages);
    page = page.more ? await owner.call(path + "?before=" + page.messages[0].seq + "&compact=1") : null;
  } while (page);
  assert.deepEqual(combined, full.messages);
  const tail = await owner.call(path + "?after=" + full.messages.at(-3).seq);
  assert.deepEqual(tail.messages, full.messages.slice(-2));
  assert.equal(tail.more, false);
  assert(size(unchanged) < 256);
  t.diagnostic(`Project opening, 1200 sessions + 180 prompts: ${oldBytes} B legacy, ${newBytes} B paged`);
  t.diagnostic(`40 messages: ${size(full)} B legacy, ${size(latest)} B first window, ${size(unchanged)} B unchanged`);
});

test("session cursors survive equal timestamps, deleted anchors and arrivals in both directions", async t => {
  const seeded = seed(t, 87);
  const f = await service(t, seeded);
  const root = "projects/" + seeded.projectId;
  const list = root + "/sessions";
  const first = await f.owner.call(list);
  assert.equal(first.previous, null);
  assert.equal(first.next, "1700000000000." + seeded.thread(48));
  assert.deepEqual(ids(first.threads), Array.from({ length: 40 }, (_, i) => seeded.thread(87 - i)));
  await f.owner.call("sessions/" + seeded.thread(48), {}, 200, "DELETE");
  const incoming = await f.owner.call(list, { title: "Fresh" });
  const second = await f.owner.call(list + "?before=" + first.next);
  const third = await f.owner.call(list + "?before=" + second.next);
  assert.deepEqual([...ids(second.threads), ...ids(third.threads)], Array.from({ length: 47 }, (_, i) => seeded.thread(47 - i)));
  assert.equal(third.next, null);
  assert.deepEqual(await f.owner.call(list + "?after=" + third.previous), second);
  const newest = await f.owner.call(list + "?after=" + second.previous);
  assert.deepEqual(newest, await f.owner.call(list));
  assert.equal(newest.threads[0].id, incoming.id);
  for (const query of ["?before=0", "?before=2.x", "?before=" + first.next + "&after=" + first.next, "?before=1&before=2", "?compact=1"]) {
    assert.equal((await f.owner.call(list + query, null, 400)).error, "invalid");
  }
  const read = await f.member("Reader");
  await read.call(list + "?before=" + first.next, null, 404);
  await f.owner.edit(read.member.id, { [seeded.projectId]: 1 });
  const viewer = await f.login(read.key);
  assert.deepEqual((await viewer.call(list + "?before=" + first.next)).files, []);
  await viewer.call(root + "/reviews", null, 403);
  await viewer.call(root + "/active?after=0", null, 400);
  await viewer.call("sessions/" + seeded.thread(1) + "?after=4&before=9", null, 400);
  await viewer.call("sessions/" + seeded.thread(1) + "?after=9007199254740992", null, 400);
  await viewer.call("self?after=2", null, 400);
  await f.owner.edit(read.member.id, {});
  await viewer.call(list + "?before=" + first.next, null, 401);
  const revoked = await f.login(read.key);
  for (const route of [list, root + "/tasks", root + "/active", root + "/reviews", root + "/history", "sessions/" + seeded.thread(1) + "?after=0"]) {
    await revoked.call(route, null, 404);
  }
});

test("active, review and history pages share stable cursors and current authority", async t => {
  const f = await service(t);
  const project = await f.project("Tasks", true);
  const root = projectPath(project);
  const thread = await start(f.owner, project, "Review");
  const contributor = await f.member("Writer");
  await f.owner.edit(contributor.member.id, { [project.id]: 3 });
  const author = await f.login(contributor.key);
  const created = [];
  for (let i = 1; i <= 83; i++) created.unshift((await submit(author, thread, "Review " + i)).id);
  const get = (member, section, query = "") => member.call(root + "/" + section + query);
  const verify = async (member, section) => {
    const head = await get(member, section);
    assert.equal(head.total, 83);
    assert.equal(head.previous, null);
    const middle = await get(member, section, "?before=" + head.next);
    const tail = await get(member, section, "?before=" + middle.next);
    assert.equal(tail.next, null);
    assert.deepEqual([...ids(head.items), ...ids(middle.items), ...ids(tail.items)], created);
    assert.deepEqual(await get(member, section, "?after=" + tail.previous), middle);
    assert.deepEqual(await get(member, section, "?after=" + middle.previous), head);
    return head;
  };
  await verify(author, "active");
  const head = await verify(f.owner, "reviews");
  assert.equal((await get(f.owner, "active")).total, 0);
  assert.equal((await get(author, "tasks")).reviews.total, 0);
  await author.call(root + "/reviews?before=" + head.next, null, 403);
  for (const id of created) await f.owner.call("jobs/" + id, { action: "reject", request: randomUUID() });
  assert.equal((await get(f.owner, "reviews")).total, 0);
  assert.equal((await get(author, "active")).total, 0);
  assert.equal((await get(f.owner, "history")).total, 0);
  assert.equal((await get(f.owner, "tasks")).pendingTotal, 0);
  await verify(author, "history");
  const after = await get(author, "history", "?before=" + head.next);
  await author.call("jobs/" + created[39], { action: "dismiss" });
  assert.deepEqual(ids((await get(author, "history", "?before=" + head.next)).items), ids(after.items));
  const newer = await get(author, "history", "?after=" + after.previous);
  assert.deepEqual(ids(newer.items), created.slice(0, 39));
  assert.equal(newer.total, 82);
  await f.owner.edit(author.member.id, { [project.id]: 1 });
  await author.call(root + "/history?before=" + head.next, null, 401);
  const fresh = await f.login(author.key);
  assert.equal((await get(fresh, "tasks")).pendingTotal, 0);
  assert.equal((await get(fresh, "history")).total, 0);
});

test("decision receipts replay exactly once across restart, never under a replacement grant", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Decisions", true);
  const thread = await start(f.owner, p, "One");
  const peer = await f.member("Reviewer");
  await f.owner.edit(peer.member.id, { [p.id]: 35 });
  const reviewer = await f.login(peer.key);
  const first = await submit(f.owner, thread, "One");
  const second = await submit(f.owner, thread, "Two");
  const decide = (client, job, body, status) => client.call("jobs/" + job.id, body, status);
  const approve = { action: "approve", request: randomUUID() };
  const cancel = { action: "cancel", request: randomUUID() };
  const reject = { action: "reject", request: randomUUID() };
  const dismiss = { action: "dismiss", request: randomUUID() };
  await decide(reviewer, first, { action: "approve", request: "x" }, 400);
  const attempts = await Promise.all([decide(reviewer, first, approve), decide(reviewer, first, approve)]);
  assert.deepEqual(attempts, [{ state: "queued" }, { state: "queued" }]);
  await decide(reviewer, first, { ...approve, action: "reject" }, 409);
  await decide(reviewer, second, approve, 409);
  await decide(f.owner, first, cancel);
  await decide(reviewer, second, reject);
  await decide(f.owner, second, dismiss);
  await f.app.close();
  const g = await service(t, setup);
  const same = await g.login(reviewer.key);
  assert.equal((await decide(same, first, approve)).state, "queued");
  assert.equal((await decide(same, second, reject)).state, "rejected");
  assert.equal((await decide(g.owner, first, cancel)).state, "cancelled");
  assert.equal((await decide(g.owner, second, dismiss)).state, "dismissed");
  const audit = (await g.owner.call("audit")).entries;
  for (const action of ["approve", "reject", "cancel", "dismiss"]) {
    assert.equal(audit.filter(r => r.action === action).length, 1);
  }
  assert.equal((await g.owner.call(projectPath(p) + "/tasks")).pendingTotal, 0);
  await g.owner.edit(same.member.id, { [p.id]: 1 });
  await decide(same, first, approve, 401);
  await decide(await g.login(same.key), first, approve, 403);
  await g.owner.edit(same.member.id, { [p.id]: 35 });
  await decide(await g.login(same.key), first, approve, 409);
  await g.owner.call("sessions/" + thread.id, {}, 200, "DELETE");
  await decide(g.owner, first, cancel, 404);
});

test("scoped events distinguish public messages from private tasks and report missing UTF-8 stream bytes", async t => {
  const f = await service(t);
  const p = await f.project("Shared", true);
  const thread = await start(f.owner, p, "Stream");
  const member = await f.member("Reader");
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(member.member.id, { [p.id]: 1 });
  await f.owner.edit(reviewer.member.id, { [p.id]: 35 });
  const approver = await f.login(reviewer.key);
  const account = await f.login(member.key);
  const reader = await f.connect(account.session);
  const reviews = await f.connect(approver.session);
  const author = await f.connect(f.owner.session);
  reader.send({ type: "watch", thread: thread.id });
  const host = await f.connect(p.key, true);
  const nextEvent = client => client.wait("refresh");
  for (const observer of [reader, reviews, author]) {
    assert.deepEqual(await nextEvent(observer), { type: "refresh", scope: "presence", project: p.id });
  }
  const create = { title: "Second", request: randomUUID() };
  const sessions = projectPath(p) + "/sessions";
  const sibling = await f.owner.call(sessions, create);
  for (const observer of [reader, reviews, author]) assert.equal((await nextEvent(observer)).scope, "sessions");
  assert.deepEqual(await f.owner.call(sessions, create), sibling);
  const pending = { message: "For review only", request: randomUUID() };
  const post = "sessions/" + thread.id + "/messages";
  const job = await f.owner.call(post, pending);
  for (const observer of [reviews, author]) {
    assert.deepEqual(await nextEvent(observer), { type: "refresh", scope: "tasks", project: p.id });
  }
  assert.deepEqual(await f.owner.call(post, pending), job);
  assert.equal((await account.call(projectPath(p) + "/tasks")).pendingTotal, 0);
  const approve = { action: "approve", request: randomUUID() };
  await approver.call("jobs/" + job.id, approve);
  for (const observer of [reviews, author]) assert.equal((await nextEvent(observer)).scope, "tasks");
  await host.wait("offer");
  host.send({ type: "claim", id: job.id });
  await host.wait("run");
  // A reader sees dispatch without seeing the original private queue.
  for (const observer of [reader, reviews, author]) {
    assert.deepEqual(await nextEvent(observer), {
      type: "refresh", scope: "messages", thread: thread.id, project: p.id, tasks: observer === author,
    });
  }
  // Replaying a decision after dispatch must never emit a new task event.
  assert.equal((await approver.call("jobs/" + job.id, approve)).state, "queued");
  const chunk = "答复 💬";
  host.send({ type: "delta", id: job.id, text: chunk });
  host.send({ type: "delta", id: job.id, text: "second" });
  assert.equal((await reader.wait("delta")).offset, 0);
  assert.equal((await reader.wait("delta")).offset, Buffer.byteLength(chunk));
  host.send({ type: "result", id: job.id, state: "done", text: "Final" });
  assert.equal((await nextEvent(reader)).scope, "messages");
  assert.equal((await nextEvent(reviews)).scope, "messages");
  assert.equal((await nextEvent(author)).scope, "messages");
  assert(!reviews.frames.some(row => row.type === "delta"));
  const delta = await account.call("sessions/" + thread.id + "?after=1");
  assert.deepEqual(delta.messages.map(row => row.body), ["Final"]);
  await f.owner.call("sessions/" + thread.id, {}, 200, "DELETE");
  assert.deepEqual(await nextEvent(reader), { type: "refresh", project: p.id, scope: "removed", thread: thread.id });
  await account.call("sessions/" + thread.id + "?after=1", null, 404);
  const restricted = await f.project("Another desk", false, false);
  await f.connect(restricted.key, true);
  assert.equal((await nextEvent(author)).scope, "removed");
  assert.deepEqual(await nextEvent(author), { type: "refresh", scope: "admin" });
});

test("host replacement invalidates drafts and in-flight writes even when the same member is granted access again", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const root = projectPath(p);
  const session = await start(f.owner, p, "Preserve this thread");
  const path = "sessions/" + session.id;
  const viewer = await f.connect(f.owner.session);
  assert.equal((await f.anonymous("info")).capabilities.projectRevision, true);
  const claim = await f.owner.call(root + "/reset-host", { ...await f.owner.guard(), revision: p.revision });
  assert.deepEqual((await viewer.wait("policy")).revoked, [p.id]);
  await f.anonymous("host/enroll", { code: claim.code, project: p.id, approval: false, grant: { name: "Owner", bits: 127 } });
  assert.deepEqual((await viewer.wait("policy")).revoked, []);
  const stale = { projectRevision: p.revision };
  const blocked = await Promise.all([
    f.owner.call(path + "/messages", { ...stale, message: "Private draft", request: randomUUID() }, 409),
    f.owner.call(root + "/sessions", { ...stale, title: "Old dialog", request: randomUUID() }, 409),
    f.owner.call(path, { ...stale, proof: f.owner.key }, 409, "DELETE"),
  ]);
  assert(blocked.every(row => row.error === "conflict" && !row.retryable));
  assert.deepEqual(ids((await f.owner.call(root + "/sessions")).threads), [session.id]);
  assert.equal((await f.owner.call(root + "/tasks")).pendingTotal, 0);
  const current = (await f.owner.call("self")).projects.find(q => q.id === p.id);
  assert(current.revision > p.revision);
  await f.owner.call(path + "/messages", { projectRevision: current.revision, message: "Fresh", request: randomUUID() });
  assert.equal((await f.owner.call(root + "/tasks")).pendingTotal, 1);
});

test("structured errors retain the original code and expose only the remaining quiet period", async t => {
  const f = await service(t, fixture(t), { rateLimitMax: 1, rateLimitWindowMs: 120000 });
  const denied = await f.anonymous("login", { key: "invalid" }, 401);
  assert.deepEqual(denied, { error: "bad_key", retryable: false });
  const limited = await fetch(f.api + "login", { method: "POST", body: "{}",
    headers: { Origin: f.base, "Content-Type": "application/json" } });
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.error, "slow_down");
  assert.equal(body.retryable, true);
  assert(body.retryAfterMs > 0 && body.retryAfterMs <= 120000);
  assert.equal(Number(limited.headers.get("Retry-After")), Math.ceil(body.retryAfterMs / 1000));
  assert.equal(limited.headers.get("Access-Control-Expose-Headers"), "Retry-After");
  assert.equal(limited.headers.get("Cache-Control"), "no-store");
  assert.equal((await f.owner.call("self")).member.role, "admin");
});
