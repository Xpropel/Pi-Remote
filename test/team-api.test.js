"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { issue } = require("../team/access");
const { TeamStore, PROMPT_BYTES } = require("../team/jobs");

const projectPath = p => "projects/" + p.id;
const start = (owner, p, title) => owner.start(p.id, { title });
const submit = (member, thread, message) => member.submit(thread.id, { message });
const ids = rows => rows.map(item => item.id);
const size = data => Buffer.byteLength(JSON.stringify(data));

test("team JSON responses declare the actual UTF-8 byte length for successful requests and errors", async t => {
  const f = await service(t);
  await f.project("工作站 🙂");
  const headers = { Authorization: "Bearer " + f.owner.session };
  for (const [path, status] of [["projects", 200], ["missing", 404]]) {
    const res = await fetch(f.api + path, { headers });
    const text = await res.text();
    assert.equal(res.status, status);
    assert.equal(Number(res.headers.get("content-length")), Buffer.byteLength(text));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-request-id"), JSON.parse(text).requestId);
    if (status === 200) assert.match(text, /工作站/);
  }
});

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
    const project = store.propose(owner, { proof: setup.first.key, version: version(), name: "Notes", device: "Test desk" });
    const key = issue("host", setup.first.id);
    store.enroll({
      projectId: project.id, code: project.code, approval: true, hostKey: key,
      files: [{ name: "info.md", content: "Local snapshot" }], grantOwner: true,
    });
    const thread = n => n.toString(16).padStart(32, "0");
    db.write(() => {
      const insert = db.db.prepare("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,?,?,?)");
      for (let i = 1; i <= count; i++) insert.run(thread(i), project.id, "Session " + i, 1700000000000, 1700000000000);
    });
    if (busy) {
      const invitation = store.invite(owner, { name: "Reviewer", proof: setup.first.key, operationId: randomUUID() });
      const peer = store.join({ name: invitation.name, code: invitation.code });
      store.login({ key: peer.key });
      const { member } = store.grant(owner, invitation.id, project.id);
      store.edit(owner, invitation.id, {
        memberRevision: member.revision, proof: setup.first.key, impact: member.impact,
        grants: { [project.id]: { projectRevision: 1, ownerId: owner.id, before: 0, bits: 35 } },
      });
      const reviewer = store.session(store.login({ key: peer.key }).session);
      const host = store.host(key);
      const message = "Private prompt ".padEnd(PROMPT_BYTES, "x");
      const create = (member, i) => store.submit(member, thread(1), {
        projectRevision: 1, operationId: "fixed-request-id-" + i, message,
      });
      const decide = (job, action) => store.decide(reviewer, job.id, {
        action, projectRevision: 1, taskRevision: 1, operationId: randomUUID(),
        reviewId: store.taskPrompt(reviewer, job.id, 1).reviewId,
      });
      for (let i = 0; i < 20; i++) {
        const job = create(owner, i);
        decide(job, "approve");
        store.dispatch(host, job.id);
        store.finish(host, job.id, { state: "done", text: "文".repeat(40 * 1024), stopReason: i === 19 ? "length" : undefined });
      }
      for (let i = 20; i < 60; i++) decide(create(owner, i), "reject");
      for (let i = 60; i < 160; i++) create(owner, i);
      for (let i = 0; i < 40; i++) create(reviewer, i);
    }
    return { ...setup, projectId: project.id, thread };
  } finally { db.close(); }
}

test("incomplete directory rows never turn a missing field into a real account or project status", t => {
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    const all = db.all, projected = db.projected;
    for (const [field, read] of [
      ["active", () => store.members(actor)],
      ["activated", () => store.members(actor)],
      ["enrolled", () => store.devices(actor)],
      ["approval", () => store.projects(actor)],
      ["reviews", () => store.projects(actor)],
    ]) {
      const member = field === "active" || field === "activated";
      const broken = t.mock.method(db, member ? "projected" : "all", function (...args) {
        const rows = (member ? projected : all).apply(this, args);
        if (rows[0]) delete rows[0][Array.isArray(rows[0]) ? args[0].indexOf(field) : field];
        return rows;
      });
      assert.throws(read, { code: "unavailable", status: 503 }, field);
      broken.mock.restore();
      assert.equal(read().items.length, 1);
    }
  } finally { db.close(); }
});

test("context previews preserve complete UTF-8 characters at each byte boundary", () => {
  const { fitContextBody } = require("../team/jobs");
  const marker = "\n...[truncated]";
  const text = "中🙂aé".repeat(128);
  for (let limit = 0; limit <= 256; limit++) {
    const suffix = limit <= marker.length ? "" : marker;
    let expected = "";
    for (const character of text) {
      if (Buffer.byteLength(expected + character) > limit - suffix.length) break;
      expected += character;
    }
    assert.equal(fitContextBody(text, limit), expected + suffix, "byte limit " + limit);
  }
});

test("bounded project and transcript reads keep prompts private until requested", async t => {
  const seeded = seed(t, 1200, true);
  const { owner, anonymous } = await service(t, seeded);
  const base = "projects/" + seeded.projectId;
  const path = "threads/" + seeded.thread(1) + "/messages";
  const info = await anonymous("service");
  assert.equal(info.version, 2);
  const details = await owner.call(base);
  const sessions = await owner.call(base + "/threads");
  const tasks = await owner.summary(seeded.projectId);
  assert.deepEqual(Object.keys(details).sort(), ["files", "project"]);
  assert.equal(sessions.items.length, 40);
  assert.equal(sessions.items[0].id, seeded.thread(1));
  assert.equal(details.files[0].name, "info.md");
  assert.equal(tasks.total, 180);
  assert.equal(tasks.pending.length, 100);
  assert.equal(tasks.reviews, 40);
  assert.equal(tasks.history, 40);
  assert(!JSON.stringify([details, sessions, tasks]).includes("Private prompt"));
  assert.deepEqual(Object.keys(tasks.pending[0]).sort(), ["id", "revision", "state", "threadId"]);
  const bytes = size(details) + size(sessions) + size(tasks);
  assert(bytes < 24 * 1024);
  const latest = await owner.call(path + "?since=0");
  assert(latest.page.next);
  assert.deepEqual(await owner.call(path), latest);
  assert.equal(latest.items.at(-1).stopReason, "length");
  const last = latest.items.at(-1).seq;
  const unchanged = await owner.call(path + "?since=" + last);
  assert.deepEqual(unchanged.items, []);
  assert.equal(unchanged.page.next, null);
  const combined = [];
  let page = latest;
  do {
    assert(page.items.length > 0);
    assert(page.items.reduce((n, m) => n + Buffer.byteLength(m.body), 0) <= 512 * 1024);
    combined.unshift(...page.items);
    page = page.page.next ? await owner.call(path + "?before=" + page.page.next) : null;
  } while (page);
  assert.deepEqual(combined.map(m => m.seq), Array.from({ length: 40 }, (_, i) => i + 1));
  assert.deepEqual(combined.map(m => m.role), Array.from({ length: 20 }, () => ["user", "assistant"]).flat());
  const tail = await owner.call(path + "?since=" + combined.at(-3).seq);
  assert.deepEqual(tail.items, combined.slice(-2));
  assert.equal(tail.page.next, null);
  assert(size(unchanged) < 300);
  const forward = await owner.call(path + "?after=1");
  assert.equal(forward.items[0].seq, 2);
  assert(forward.page.previous);
  assert((await owner.call(path + "?since=1")).items[0].seq > 2);
  t.diagnostic("Opening 1,200 threads and 180 pending tasks used " + bytes + " JSON data bytes");
  t.diagnostic("Transcript data bytes for 40 messages, first window and unchanged tail " +
    [size(combined), size(latest), size(unchanged)].join(", "));
});

test("thread cursors survive ties, deleted anchors and arrivals but cannot cross viewers or filters", async t => {
  const seeded = seed(t, 87);
  const f = await service(t, seeded);
  const root = "projects/" + seeded.projectId;
  const list = root + "/threads";
  const first = await f.owner.call(list);
  assert.equal(first.page.previous, null);
  assert(first.page.next);
  assert.deepEqual(ids(first.items), Array.from({ length: 40 }, (_, i) => seeded.thread(87 - i)));
  await f.owner.remove(seeded.thread(48));
  const incoming = await f.owner.start(seeded.projectId, { title: "Fresh" });
  const second = await f.owner.call(list + "?before=" + first.page.next);
  const third = await f.owner.call(list + "?before=" + second.page.next);
  assert.deepEqual([...ids(second.items), ...ids(third.items)], Array.from({ length: 47 }, (_, i) => seeded.thread(47 - i)));
  assert.equal(third.page.next, null);
  assert.deepEqual(await f.owner.call(list + "?after=" + third.page.previous), second);
  const newest = await f.owner.call(list + "?after=" + second.page.previous);
  assert.deepEqual(newest, await f.owner.call(list));
  assert.equal(newest.items[0].id, incoming.id);
  assert.deepEqual(ids((await f.owner.call(list + "?q=frEsH")).items), [incoming.id]);
  for (const query of [
    "?before=0", "?before=2.x", "?before=" + first.page.next + "&after=" + first.page.next,
    "?before=1&before=2", "?compact=1", "?q=Fresh&before=" + first.page.next,
  ]) assert.equal((await f.owner.call(list + query, null, 400)).code, "invalid");
  const read = await f.member("Reader");
  await read.call(list + "?before=" + first.page.next, null, 404);
  await f.owner.edit(read.member.id, { [seeded.projectId]: 1 });
  const viewer = await f.login(read.key);
  await viewer.call(list + "?before=" + first.page.next, null, 400);
  assert.deepEqual((await viewer.call(root)).files, []);
  await viewer.call(root + "/tasks/reviews", null, 403);
  await viewer.call(root + "/tasks/active?after=0", null, 400);
  const messages = "threads/" + seeded.thread(1) + "/messages";
  for (const query of ["?after=4&before=9", "?after=9007199254740992", "?since=0&after=1", "?before=0"]) {
    await viewer.call(messages + query, null, 400);
  }
  await viewer.call("me?after=2", null, 400);
  await f.owner.edit(read.member.id, { [seeded.projectId]: 0 });
  await viewer.call(list, null, 401);
  const revoked = await f.login(read.key);
  for (const route of [list, root + "/tasks/summary", root + "/tasks/active", root + "/tasks/reviews",
    root + "/tasks/history", messages + "?since=0"]) await revoked.call(route, null, 404);
});

test("active, review and history pages have independent stable cursors and current authority", async t => {
  const f = await service(t);
  const project = await f.project("Tasks", true);
  const root = projectPath(project) + "/tasks";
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
    assert.equal(head.page.previous, null);
    const middle = await get(member, section, "?before=" + head.page.next);
    const tail = await get(member, section, "?before=" + middle.page.next);
    assert.equal(tail.page.next, null);
    assert.deepEqual([...ids(head.items), ...ids(middle.items), ...ids(tail.items)], created);
    assert.deepEqual(await get(member, section, "?after=" + tail.page.previous), middle);
    assert.deepEqual(await get(member, section, "?after=" + middle.page.previous), head);
    return head.page;
  };
  await verify(author, "active");
  const head = await verify(f.owner, "reviews");
  assert.equal((await get(f.owner, "active")).total, 0);
  assert.equal((await get(author, "summary")).reviews, 0);
  await author.call(root + "/reviews?before=" + head.next, null, 403);
  for (const id of created) await f.owner.decide(id, { action: "reject" });
  assert.equal((await get(f.owner, "reviews")).total, 0);
  assert.equal((await get(author, "active")).total, 0);
  assert.equal((await get(f.owner, "history")).total, 0);
  assert.equal((await get(f.owner, "summary")).total, 0);
  const historical = await verify(author, "history");
  await author.call(root + "/history?before=" + head.next, null, 400);
  const after = await get(author, "history", "?before=" + historical.next);
  await author.decide(created[39], { action: "dismiss", taskRevision: 2 });
  assert.deepEqual(ids((await get(author, "history", "?before=" + historical.next)).items), ids(after.items));
  const newer = await get(author, "history", "?after=" + after.page.previous);
  assert.deepEqual(ids(newer.items), created.slice(0, 39));
  assert.equal(newer.total, 82);
  await f.owner.edit(author.member.id, { [project.id]: 1 });
  await author.call(root + "/history?before=" + historical.next, null, 401);
  const fresh = await f.login(author.key);
  assert.equal((await get(fresh, "summary")).total, 0);
  assert.equal((await get(fresh, "history")).total, 0);
});

test("decision receipts replay once across restarts and remain bound to task and authority", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Decisions", true);
  const thread = await start(f.owner, p, "One");
  const peer = await f.member("Reviewer");
  await f.owner.edit(peer.member.id, { [p.id]: 35 });
  const reviewer = await f.login(peer.key);
  const first = await submit(f.owner, thread, "One");
  const second = await submit(f.owner, thread, "Two");
  const decide = (client, job, body, status) => client.exchange("tasks/" + job.id + "/decisions", body, status);
  const decision = (action, taskRevision) => ({ action, taskRevision, projectRevision: 1, operationId: randomUUID() });
  const approve = decision("approve", 1), cancel = decision("cancel", 2);
  const reject = decision("reject", 1), dismiss = decision("dismiss", 2);
  await decide(reviewer, first, { ...approve, operationId: "x" }, 400);
  const attempts = await Promise.all([decide(reviewer, first, approve), decide(reviewer, first, approve)]);
  assert.notEqual(attempts[0].requestId, attempts[1].requestId);
  assert.deepEqual(attempts.map(x => x.receipt.replayed).sort(), [false, true]);
  for (const { data, receipt } of attempts) {
    assert.deepEqual(data, { id: first.id, state: "queued", revision: 2 });
    assert.equal(receipt.resourceId, data.id);
    assert.equal(receipt.operationId, approve.operationId);
  }
  await decide(reviewer, first, { ...approve, action: "reject" }, 409);
  await decide(reviewer, first, { ...approve, taskRevision: 2 }, 409);
  await decide(reviewer, second, approve, 409);
  await decide(f.owner, first, cancel);
  await decide(reviewer, second, reject);
  await decide(f.owner, second, dismiss);
  await f.app.close();
  const g = await service(t, setup);
  const same = await g.login(reviewer.key);
  for (const [actor, job, body, state] of [
    [same, first, approve, "queued"], [same, second, reject, "rejected"],
    [g.owner, first, cancel, "cancelled"], [g.owner, second, dismiss, "dismissed"],
  ]) {
    const replay = await decide(actor, job, body);
    assert.equal(replay.data.state, state);
    assert.equal(replay.receipt.replayed, true);
  }
  const audit = (await g.owner.call("admin/audit")).items;
  for (const action of ["approve", "reject", "cancel", "dismiss"]) {
    assert.equal(audit.filter(r => r.action === action).length, 1);
  }
  assert.equal((await g.owner.summary(p.id)).total, 0);
  await g.owner.edit(same.member.id, { [p.id]: 1 });
  await decide(same, first, approve, 401);
  await decide(await g.login(same.key), first, approve, 403);
  await g.owner.edit(same.member.id, { [p.id]: 35 });
  await decide(await g.login(same.key), first, approve, 409);
  await g.owner.remove(thread.id);
  await decide(g.owner, first, cancel, 404);
});

test("replacement invalidates every old write even after restoring access to the same ID", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const root = projectPath(p);
  const session = await start(f.owner, p, "Preserve this thread");
  const viewer = await f.connect(f.owner.session);
  const claim = await f.owner.call("admin/" + root + "/replacements", {
    ...await f.owner.guard(), projectRevision: p.revision,
  });
  const loss = await viewer.wait("access");
  assert.equal(loss.revoked, true);
  assert.equal(loss.projectId, p.id);
  await f.enroll({ code: claim.code, projectId: p.id, approval: false, grantOwner: true });
  assert.equal((await viewer.wait("access")).revoked, false);
  const stale = { projectRevision: p.revision };
  const blocked = await Promise.all([
    f.owner.submit(session.id, { ...stale, message: "Private draft" }, 409),
    f.owner.start(p.id, { ...stale, title: "Old dialog" }, 409),
    f.owner.remove(session.id, stale, 409),
  ]);
  assert(blocked.every(row => row.code === "conflict" && !row.retryable));
  assert.deepEqual(ids((await f.owner.call(root + "/threads")).items), [session.id]);
  assert.equal((await f.owner.summary(p.id)).total, 0);
  const current = (await f.owner.call(root)).project;
  assert(current.revision > p.revision);
  await f.owner.submit(session.id, { projectRevision: current.revision, message: "Fresh" });
  assert.equal((await f.owner.summary(p.id)).total, 1);
});

test("structured errors bind request IDs and expose only the remaining quiet period", async t => {
  const f = await service(t, fixture(t), { rateLimitMax: 1, rateLimitWindowMs: 120000 });
  const denied = await f.anonymous("auth/sessions", { key: "invalid" }, 401);
  assert.deepEqual(denied, { code: "bad_key", retryable: false });
  const limited = await fetch(f.api + "auth/sessions", { method: "POST", body: "{}",
    headers: { Origin: f.base, "Content-Type": "application/json" } });
  assert.equal(limited.status, 429);
  const body = await limited.json();
  assert.equal(body.requestId, limited.headers.get("X-Request-Id"));
  assert.equal(body.ok, false);
  assert.equal(body.error.code, "slow_down");
  assert.equal(body.error.retryable, true);
  assert(body.error.retryAfterMs > 0 && body.error.retryAfterMs <= 120000);
  assert.equal(Number(limited.headers.get("Retry-After")), Math.ceil(body.error.retryAfterMs / 1000));
  assert.equal(limited.headers.get("Access-Control-Expose-Headers"), "Retry-After, X-Request-Id");
  assert.equal(limited.headers.get("Cache-Control"), "no-store");
  assert.equal((await f.owner.call("me")).member.role, "admin");
});

test("administrative confirmation tracks replacement work even when the counts are identical", async t => {
  const f = await service(t);
  const project = await f.project("Impact");
  const th = await f.owner.start(project.id, { title: "Workload" });
  const writer = await f.member("Writer");
  await f.owner.edit(writer.member.id, { [project.id]: 3 });
  const account = await f.login(writer.key);
  const first = await account.submit(th.id, { message: "Original" });
  const stale = await f.owner.guard(account.member.id);
  await account.decide(first.id, { action: "cancel" });
  const second = await account.submit(th.id, { message: "Replacement" });
  const current = await f.owner.guard(account.member.id);
  assert.equal(stale.version, current.version);
  assert.equal(stale.impact.running, current.impact.running);
  assert.equal(stale.impact.queued, current.impact.queued);
  assert.equal(current.impact.revision, stale.impact.revision + 2);
  const path = "admin/members/" + account.member.id;
  const disable = ({ proof, version, impact }) => ({
    memberRevision: account.member.revision, proof, impact, account: { version, role: "member", active: false },
  });
  await f.owner.call(path, disable(stale), 409, "PATCH");
  await f.owner.call(path + "/invitations", stale, 409);
  assert.equal((await account.call("tasks/" + second.id)).state, "queued");
  await f.owner.call(path, disable(current), 200, "PATCH");
  await account.call("tasks/" + second.id, null, 401);
});

test("member, grant and project directories remain navigable and sparse edits preserve unseen access", async t => {
  const f = await service(t);
  const projects = [];
  for (let i = 0; i < 83; i++) projects.push(await f.project("Device " + String(i).padStart(3, "0")));
  const contributor = await f.member("程序员");
  const target = "admin/members/" + contributor.member.id + "/grants";
  for (let i = 0; i < 44; i++) await f.member("Contributor " + i);
  const members = await f.owner.call("admin/members");
  assert.equal(members.items.length, 40);
  assert(members.items.every(row => !("grants" in row)));
  const rest = await f.owner.call("admin/members?before=" + members.page.next);
  assert.equal(rest.items.length, 6);
  assert.deepEqual(await f.owner.call("admin/members?after=" + rest.page.previous), members);
  const lookup = await f.owner.call("admin/members?q=" + encodeURIComponent("程序"));
  assert.deepEqual(ids(lookup.items), [contributor.member.id]);
  assert.equal(lookup.items[0].grantCount, 0);
  for (const path of [target, "projects", "admin/projects"]) {
    const head = await f.owner.call(path);
    const middle = await f.owner.call(path + "?before=" + head.page.next);
    const tail = await f.owner.call(path + "?before=" + middle.page.next);
    assert.deepEqual([...ids(head.items), ...ids(middle.items), ...ids(tail.items)], ids(projects));
    assert.equal(tail.page.next, null);
    assert.deepEqual(await f.owner.call(path + "?after=" + tail.page.previous), middle);
    assert.deepEqual(ids((await f.owner.call(path + "?q=device+082")).items), [projects[82].id]);
    await f.owner.call(path + "?q=device&before=" + head.page.next, null, 400);
  }
  const [first, middle, last] = [projects[0], projects[51], projects[82]];
  await f.owner.edit(contributor.member.id, { [first.id]: 1, [middle.id]: 7 });
  await f.owner.edit(contributor.member.id, { [first.id]: 0, [last.id]: 3 });
  const reader = await f.login(contributor.key);
  const mine = await reader.call("projects");
  assert.equal(mine.total, 2);
  assert.deepEqual(mine.items.map(row => [row.id, row.bits]), [[middle.id, 7], [last.id, 3]]);
  assert.equal((await f.owner.call(target)).member.grantCount, 2);
  const assigned = await f.owner.call(target + "?access=granted");
  assert.deepEqual(assigned.items, mine.items);
  assert.deepEqual(ids((await f.owner.call(target + "?access=granted&q=Device+082")).items), [last.id]);
  assert.deepEqual((await f.owner.call(target + "?access=granted&q=Device+000")).items, []);
  const unfiltered = await f.owner.call(target);
  await f.owner.call(target + "?access=granted&before=" + unfiltered.page.next, null, 400);
  await f.owner.call(target + "?access=any", null, 400);
  await f.owner.call("admin/members?access=granted", null, 400);
  const audit = await f.owner.call("admin/audit");
  assert.equal(audit.items.length, 40);
  assert.equal(audit.items[1].targetName, contributor.member.name);
  const older = await f.owner.call("admin/audit?before=" + audit.page.next);
  assert.deepEqual(await f.owner.call("admin/audit?after=" + older.page.previous), audit);
  assert(older.items[0].seq < audit.items.at(-1).seq);
});

test("thread and task writes return durable receipts with fresh authority checks on every replay", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const p = await f.project("Receipts");
  const create = { projectRevision: 1, operationId: randomUUID(), title: "Receipt" };
  const path = "projects/" + p.id + "/threads";
  const started = await f.owner.exchange(path, create);
  assert.equal(started.receipt.replayed, false);
  assert.equal((await f.owner.exchange(path, create)).receipt.replayed, true);
  const thread = "threads/" + started.data.id;
  const submit = { projectRevision: 1, operationId: randomUUID(), message: "One task" };
  const startedTask = await f.owner.exchange(thread + "/tasks", submit);
  assert.equal(startedTask.receipt.replayed, false);
  await f.owner.decide(startedTask.data.id, { action: "cancel" });
  const replayedTask = await f.owner.exchange(thread + "/tasks", submit);
  assert.equal(replayedTask.data.state, "cancelled");
  assert.equal(replayedTask.receipt.replayed, true);
  assert.equal(replayedTask.receipt.resourceId, startedTask.data.id);
  const deletion = { operationId: randomUUID(), projectRevision: 1, proof: f.owner.key };
  const first = await f.owner.exchange(thread, deletion, 200, "DELETE");
  assert.equal(first.receipt.replayed, false);
  await f.app.close();
  const g = await service(t, setup);
  const replay = await g.owner.exchange(thread, deletion, 200, "DELETE");
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.receipt.resourceId, first.receipt.resourceId);
  await g.owner.call(thread, { ...deletion, proof: "not-a-key" }, 403, "DELETE");
  await g.owner.call(thread, { ...deletion, operationId: randomUUID() }, 404, "DELETE");
  await g.owner.call(thread + "/tasks", submit, 404);
  await g.owner.call(path, create, 409);
  const audit = (await g.owner.call("admin/audit")).items;
  for (const action of ["create_session", "queue", "delete_session"]) {
    assert.equal(audit.filter(item => item.action === action).length, 1);
  }
});

test("large task previews are bounded, preserve Unicode and require the authorized complete prompt for review", async t => {
  const f = await service(t);
  const p = await f.project("Prompt review", true);
  const th = await f.owner.start(p.id, { title: "Sensitive review" });
  const account = await f.member("Author");
  const outsider = await f.member("Read only");
  await f.owner.edit(account.member.id, { [p.id]: 3 });
  await f.owner.edit(outsider.member.id, { [p.id]: 1 });
  const author = await f.login(account.key), reader = await f.login(outsider.key);
  const body = "A".repeat(511) + "💬" + "x".repeat(PROMPT_BYTES - 515 - 8) + " + final";
  assert.equal(Buffer.byteLength(body), PROMPT_BYTES);
  for (let i = 0; i < 40; i++) await author.submit(th.id, { message: body });
  const root = projectPath(p) + "/tasks";
  const review = await f.owner.call(root + "/reviews");
  const active = await author.call(root + "/active");
  for (const list of [review, active]) {
    assert.equal(list.items.length, 40);
    assert(size(list) < 40 * 1024);
    assert(!JSON.stringify(list).includes(" + final"));
    for (const item of list.items) {
      assert.equal(item.prompt, undefined);
      assert.equal(item.reviewId, undefined);
      assert.equal(item.preview, "A".repeat(511));
      assert.equal(item.promptBytes, PROMPT_BYTES);
    }
  }
  const [first, second] = review.items;
  const path = "tasks/" + first.id + "/prompt";
  await reader.call(path + "?revision=1", null, 404);
  await f.owner.call(path, null, 400);
  await f.owner.call(path + "?revision=0", null, 400);
  await f.owner.call(path + "?revision=2", null, 409);
  const own = await author.call(path + "?revision=1");
  assert.equal(own.prompt, body);
  assert.equal(own.reviewId, null);
  const full = await f.owner.call(path + "?revision=1");
  assert.equal(full.prompt, body);
  assert.equal(full.taskId, first.id);
  assert.equal(full.revision, first.revision);
  assert(full.reviewId);
  for (const action of ["approve", "reject"]) {
    const missing = await f.owner.decide(first.id, { action }, 409);
    assert.equal(missing.code, "review_required");
    const wrong = await f.owner.decide(second.id, { action, reviewId: full.reviewId }, 409);
    assert.equal(wrong.code, "review_required");
  }
  const approve = { action: "approve", reviewId: full.reviewId, operationId: randomUUID() };
  assert.equal((await f.owner.decide(first.id, approve)).state, "queued");
  assert.equal((await f.owner.decide(first.id, approve)).state, "queued");
  await f.owner.call(path + "?revision=1", null, 404);
  await author.call(path + "?revision=1", null, 409);
  assert.equal((await author.call(path + "?revision=2")).prompt, body);
  const small = await author.submit(th.id, { message: "x".repeat(512) });
  assert.equal((await f.owner.decide(small.id, { action: "reject" })).state, "rejected");
  assert(!JSON.stringify(await f.owner.call("admin/audit")).includes(full.reviewId));
  t.diagnostic("Forty 32 KiB review prompts, 1,310,720 body bytes, used " + size(review) + " list bytes");
});

test("project ownership follows explicit grants and never adds authority, even for administrators", async t => {
  const f = await service(t);
  const p = await f.project("Ownership");
  const th = await f.owner.start(p.id, { title: "Existing" });
  const target = await f.member("Contact");
  const bystander = await f.member("Unassigned");
  const path = "admin/projects/" + p.id;
  const members = path + "/members";
  const initial = await f.owner.call(members);
  assert.equal(initial.owner.id, f.owner.member.id);
  assert.deepEqual(ids(initial.items), [f.owner.member.id]);
  const body = async ownerId => ({ ...await f.owner.guard(), projectRevision: p.revision, ownerId });
  const assign = async (ownerId, status) => f.owner.exchange(path, await body(ownerId), status, "PATCH");
  const refused = await assign(target.member.id, 409);
  assert.equal(refused.error.code, "invalid_owner");
  const stale = await body(target.member.id);
  await f.owner.edit(target.member.id, { [p.id]: 1 });
  const reader = await f.login(target.key);
  await f.owner.call(path, stale, 409, "PATCH");
  await reader.call(members, null, 403);
  await reader.call(path, { ...await body(reader.member.id), proof: reader.key }, 403, "PATCH");
  const monitor = await f.connect(reader.session);
  await monitor.watch(p.id);
  const update = await assign(target.member.id);
  assert.equal(update.data.owner.id, target.member.id);
  assert.equal((await monitor.wait("change")).resource, "project");
  const current = (await reader.call(projectPath(p))).project;
  assert.equal(current.owner.name, target.member.name);
  assert.equal(current.bits, 1);
  assert.equal(current.revision, p.revision);
  await reader.submit(th.id, { message: "Do not queue" }, 403);
  await reader.call("admin/audit", null, 403);
  await bystander.call(projectPath(p), null, 404);
  assert.deepEqual(ids((await f.owner.call(members + "?q=contact")).items), [target.member.id]);
  const traced = await f.owner.call("admin/audit?q=" + update.requestId);
  assert.equal(traced.items.length, 1);
  assert.equal(traced.items[0].requestId, update.requestId);
  assert.equal(traced.items[0].action, "assign_owner");
  assert.equal(traced.items[0].targetName, p.name);
  assert.equal(traced.items[0].relatedMember, target.member.name);
  assert.equal((await f.owner.call("admin/audit?q=" + refused.requestId)).items[0].action, "deny_invalid_owner");
  assert((await f.owner.call("admin/audit?q=Contact")).items.some(entry => entry.action === "assign_owner"));
  await f.owner.edit(target.member.id, { [p.id]: 0 });
  assert.equal(await monitor.closed, 4001);
  assert.equal((await f.owner.call(members)).owner, null);
  await f.owner.edit(target.member.id, { [p.id]: 1 });
  assert.equal((await f.owner.call(members)).owner, null);
  await assign(target.member.id);
  await f.owner.call("admin/members/" + target.member.id + "/invitations", await f.owner.guard(target.member.id));
  const afterReset = await f.owner.call(members);
  assert.equal(afterReset.owner, null);
  assert(!ids(afterReset.items).includes(target.member.id));
  const other = await f.project("No grant", false, false);
  const empty = await f.owner.call("admin/projects/" + other.id + "/members");
  assert.equal(empty.owner, null);
  assert.deepEqual(empty.items, []);
  await f.owner.call("admin/projects/" + other.id, {
    ...await f.owner.guard(), projectRevision: other.revision, ownerId: f.owner.member.id,
  }, 409, "PATCH");
  await f.owner.call(projectPath(other), null, 404);
});

test("server-side policy applies even when clients omit proof or replay an old invitation", async t => {
  for (const requireAdminProof of [true, false]) {
    const f = await service(t, fixture(t), { requireAdminProof });
    const { owner } = f;
    assert.equal((await owner.call("me")).policy.requireAdminProof, requireAdminProof);
    const p = await f.project("Strictness");
    const th = await owner.start(p.id, { title: "Sensitive" });
    const member = await f.member("Read only");
    await owner.edit(member.member.id, { [p.id]: 1 });
    const reader = await f.login(member.key);
    await reader.call("admin/invitations", { name: "Escalation", operationId: randomUUID() }, 403);
    await reader.remove(th.id, { proof: reader.key }, 403);
    await owner.remove(th.id, { proof: reader.key }, 403);
    const { version } = await owner.guard();
    await owner.call("admin/projects/" + p.id + "/replacements", { version, projectRevision: 1 }, 403);
    const access = { version, projectRevision: 1, ownerId: member.member.id };
    await owner.call("admin/projects/" + p.id, { ...access, proof: "" }, 403, "PATCH");
    await owner.call("admin/projects/" + p.id, access, requireAdminProof ? 403 : 200, "PATCH");
    await owner.remove(th.id, { proof: undefined }, requireAdminProof ? 403 : 200);
    if (requireAdminProof) await owner.remove(th.id);
    await owner.history(th.id, 404);
  }
});

test("review confirmations are bound to the reviewing member and their current authority revision", async t => {
  const f = await service(t);
  const p = await f.project("Independent reviews", true);
  const th = await f.owner.start(p.id, { title: "Sign-off" });
  const author = await f.member("Submitter");
  const reviewer = await f.member("Second reviewer");
  await f.owner.edit(author.member.id, { [p.id]: 3 });
  await f.owner.edit(reviewer.member.id, { [p.id]: 35 });
  const writer = await f.login(author.key);
  const second = await f.login(reviewer.key);
  const task = await writer.submit(th.id, { message: "Review all lines. ".repeat(600) });
  const path = "tasks/" + task.id + "/prompt?revision=1";
  const known = await f.owner.call(path);
  const own = await second.call(path);
  assert(known.reviewId !== own.reviewId, "two different members got the same marker");
  const mismatch = await second.decide(task.id, { action: "approve", reviewId: known.reviewId }, 409);
  assert.equal(mismatch.code, "review_required");
  await f.owner.edit(second.member.id, { [p.id]: 39 });
  const renewed = await f.login(second.key);
  assert.equal((await renewed.decide(task.id, { action: "reject", reviewId: own.reviewId }, 409)).code, "review_required");
  const current = await renewed.call(path);
  const approve = { action: "approve", reviewId: current.reviewId, operationId: randomUUID() };
  assert.equal((await renewed.decide(task.id, approve)).state, "queued");
  const anotherLogin = await f.login(second.key);
  assert.equal((await anotherLogin.decide(task.id, approve)).state, "queued");
  assert.equal((await f.owner.decide(task.id, { action: "reject" }, 409)).code, "conflict");
});

test("the home review count covers every eligible project and stays independent of search and pagination", async t => {
  const f = await service(t);
  const projects = [], threads = [];
  for (let i = 0; i < 43; i++) {
    const project = await f.project("Desk " + String(i).padStart(2, "0"), true);
    projects.push(project);
    threads.push(await start(f.owner, project, "Private topic " + i));
  }
  const account = await f.member("Reviewer");
  await f.owner.edit(account.member.id, Object.fromEntries(projects.map((p, i) => [p.id, i < 41 ? 35 : 1])));
  const reviewer = await f.login(account.key);
  const waiting = [];
  for (const thread of threads) waiting.push(await submit(f.owner, thread, "Confidential instruction"));
  const own = await submit(reviewer, threads[0], "Do not review this");
  const extra = await submit(f.owner, threads[0], "Another request");

  const list = "projects?reviews=pending";
  const all = await reviewer.call("projects");
  assert.equal(all.total, 43);
  assert.equal(all.reviews, 42);
  assert.equal(all.items[0].reviews, 2);
  assert.equal(all.items.length, 40);
  const head = await reviewer.call(list);
  assert.equal(head.total, 41);
  assert.equal(head.reviews, 42);
  assert.equal(head.items[0].reviews, 2);
  assert(!JSON.stringify(head).includes("Confidential"));
  assert(!JSON.stringify(head).includes("Private topic"));
  assert(!JSON.stringify(head).includes(waiting[0].id));
  const last = await reviewer.call(list + "&before=" + head.page.next);
  assert.deepEqual(ids(last.items), [projects[40].id]);
  assert.equal(last.items[0].reviews, 1);
  assert.equal(last.reviews, 42);
  assert.deepEqual(ids((await reviewer.call(list + "&after=" + last.page.previous)).items), ids(head.items));
  const search = await reviewer.call(list + "&q=Desk+42");
  assert.equal(search.reviews, 42);
  assert.equal(search.total, 0);
  assert.deepEqual(search.items, []);
  assert.equal((await reviewer.call(list + "&q=Desk+40")).items.length, 1);
  await reviewer.call(list + "&before=" + all.page.next, undefined, 400);
  await reviewer.call("projects?before=" + head.page.next, undefined, 400);
  await f.owner.call(list + "&before=" + head.page.next, undefined, 400);
  await reviewer.call("projects?reviews=all", undefined, 400);
  await reviewer.call("projects?reviews=pending&reviews=pending", undefined, 400);
  await f.owner.call("admin/projects?reviews=pending", undefined, 400);

  assert.equal((await f.owner.call("projects")).reviews, 1);
  assert.equal((await f.owner.call(list)).items[0].reviews, 1);
  await f.owner.decide(own.id, { action: "reject" });
  await reviewer.decide(extra.id, { action: "approve" });
  await f.owner.remove(threads[40].id);
  assert.equal((await reviewer.call(list)).reviews, 40);
  assert.equal((await f.owner.call("projects")).reviews, 0);
  await f.owner.edit(account.member.id, { [projects[0].id]: 1, [projects[1].id]: 0 });
  await reviewer.call(list, undefined, 401);
  const fresh = await f.login(account.key);
  const available = await fresh.call(list);
  assert.equal(available.reviews, 38);
  assert.equal(available.total, 38);
  assert(!available.items.some(p => [projects[0].id, projects[1].id, projects[41].id].includes(p.id)));
  const adminGrants = await f.owner.call("admin/members/" + account.member.id + "/grants");
  assert(adminGrants.items.every(p => !Object.hasOwn(p, "reviews")));
});

test("a paginated home list counts matching projects and all review requests in one pass", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const initialGrants = {};
    for (let i = 0; i < 52; i++) {
      const project = store.propose(owner, {
        proof: setup.first.key, version: db.team().version, device: i < 45 ? "Équipe" : "Bureau", name: "Project " + i,
      });
      store.enroll({ code: project.code, projectId: project.id, hostKey: issue("host", setup.first.id),
        grantOwner: true, approval: true, files: [] });
      initialGrants[project.id] = { ownerId: owner.id, projectRevision: 1, bits: i < 50 ? 35 : 1 };
      const thread = store.start(owner, project.id, { projectRevision: 1, title: "Review", operationId: randomUUID() });
      const submit = () => store.submit(owner, thread.id, { projectRevision: 1, operationId: randomUUID(), message: "Private" });
      submit();
      if (!i) {
        submit();
        // Statistics from a one-person installation survive directory growth.
        db.db.exec("ANALYZE");
      }
    }
    const ticket = store.invite(owner, { proof: setup.first.key, operationId: randomUUID(), name: "Reviewer", initialGrants });
    const { key } = store.join({ name: ticket.name, code: ticket.code });
    const reviewer = store.session(store.login({ key }).session);
    const pages = t.mock.method(db, "all");
    const counts = t.mock.method(db, "one");
    const plan = reader => {
      const [sql, ...args] = reader.mock.calls.at(-1).arguments;
      return db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail).join("\n");
    };
    const byMember = reader => {
      const steps = plan(reader);
      assert.match(steps, /SEARCH g .*member=\?/);
      assert.match(steps, /SEARCH p .*\(id=\?\)/);
    };
    const filter = { q: "ÉQUIPE", reviews: "pending" };
    const page = store.projects(reviewer, filter);
    assert.equal(page.total, 45);
    assert.equal(page.reviews, 51);
    byMember(pages);
    byMember(counts);
    const more = store.projects(reviewer, { ...filter, before: page.page.next });
    assert.equal(more.items.length, 5);
    assert.equal(more.reviews, 51);
    assert.deepEqual(store.projects(reviewer, { ...filter, after: more.page.previous }).items, page.items);
    assert.equal(store.project(reviewer, page.items[0].id).bits, 35);
    byMember(counts);
    assert.equal(store.reviewerProjects(reviewer.id).size, 50);
    byMember(pages);
    // A pending invitation can have a sparse assignment. It contributes
    // no reviewer until activation, even when its grant includes approval.
    const projectId = page.items[0].id;
    const pending = store.invite(owner, { proof: setup.first.key, operationId: randomUUID(), name: "Pending",
      initialGrants: { [projectId]: initialGrants[projectId] } });
    assert.equal(store.reviewerProjects(pending.id).size, 0);
    const granted = store.grants(owner, pending.id, { access: "granted" });
    assert.deepEqual(ids(granted.items), [projectId]);
    byMember(pages);
    const all = store.grants(owner, pending.id);
    assert.equal(all.items.length, 40);
    assert.deepEqual(all.items.filter(p => p.bits), granted.items);
    assert.match(plan(pages), /SEARCH g .*project=\?.*member=\?/);
    assert.equal(store.projectMembers(owner, projectId).items.length, 2);
    assert.match(plan(pages), /SEARCH g .*project=\?/);
    assert(store.devices(owner).items.every(p => p.reviewers === (initialGrants[p.id].bits === 35 ? 2 : 1)));
    assert.match(plan(pages), /SEARCH g .*project=\?/);
    assert.match(plan(pages), /SEARCH m .*\(id=\?\)/);

    db.db.exec("ANALYZE");
    for (const [query, total] of [
      [{}, 52], [{ reviews: "pending" }, 50], [{ q: "ÉQUIPE" }, 45], [{ q: "ÉQUIPE", reviews: "pending" }, 45],
      [{ q: "Bureau", reviews: "pending" }, 5], [{ q: "absent" }, 0],
    ]) {
      counts.mock.resetCalls();
      const list = store.projects(reviewer, query);
      assert.equal(list.total, total);
      assert.equal(list.reviews, 51);
      assert.equal(list.items.length, Math.min(total, 40));
      assert.equal(counts.mock.callCount(), 1);
    }
  } finally { db.close(); }
});

test("only activated reviewers count, a sole reviewer cannot cover themselves and read-only accounts see no coverage", async t => {
  const f = await service(t);
  const project = await f.project("Approval", true);
  const other = await f.project("Open");
  const path = projectPath(project);
  const coverage = async actor => (await actor.call(path)).project.reviewerAvailable;
  const directory = async () => (await f.owner.call("admin/projects")).items;
  const reviewers = async () => (await directory()).find(p => p.id === project.id).reviewers;
  assert.equal(await coverage(f.owner), false);
  assert.equal(await reviewers(), 1);
  assert.equal((await directory()).find(p => p.id === other.id).reviewers, null);
  assert.equal((await f.owner.call(projectPath(other))).project.reviewerAvailable, null);
  const name = "Future reviewer";
  const invitation = await f.owner.invite(name);
  await f.owner.edit(invitation.id, { [project.id]: 35 });
  assert.equal(await reviewers(), 1);
  assert.equal(await coverage(f.owner), false);
  const { key } = await f.anonymous("auth/claims", { code: invitation.code, name });
  assert.equal(await coverage(f.owner), false);
  const reviewer = await f.login(key);
  assert.equal(await reviewers(), 2);
  assert.equal(await coverage(f.owner), true);
  assert.equal(await coverage(reviewer), true);
  await f.owner.edit(invitation.id, { [project.id]: 1 });
  assert.equal(await coverage(f.owner), false);
  assert.equal(await coverage(await f.login(key)), null);
  await f.owner.edit(invitation.id, { [project.id]: 35 });
  assert.equal(await reviewers(), 2);
  const reset = await f.owner.call("admin/members/" + invitation.id + "/invitations", await f.owner.guard(invitation.id));
  assert.equal(await reviewers(), 1);
  assert.equal(await coverage(f.owner), false);
  const replacement = await f.anonymous("auth/claims", { code: reset.code, name });
  await f.login(replacement.key);
  assert.equal(await coverage(f.owner), true);
  await f.owner.edit(invitation.id, {}, { active: false });
  assert.equal(await coverage(f.owner), false);
});

test("a single project grant is an administrator-only snapshot guarded by the same work impact as the member directory", async t => {
  const f = await service(t);
  const first = await f.project("A");
  const second = await f.project("B", true);
  const pending = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "C", name: "Unenrolled" });
  const person = await f.member("Operator");
  const id = person.member.id;
  const grant = "admin/members/" + id + "/grants/" + second.id;
  const change = "admin/members/" + id;
  const read = () => f.owner.call(grant);
  await person.call(grant, undefined, 403);
  await f.owner.call(grant + "?q=ignored", undefined, 400);
  await f.owner.call(change + "/grants/" + pending.id, undefined, 404);
  await f.owner.call("admin/members/" + first.id + "/grants/" + second.id, undefined, 404);
  const initial = await read();
  assert.equal(initial.project.id, second.id);
  assert.equal(initial.project.bits, 0);
  assert.equal(initial.member.id, id);
  assert(!JSON.stringify(initial).includes(first.id));
  await f.owner.edit(id, { [first.id]: 7, [second.id]: 35 }, { role: "admin" });
  const active = await f.login(person.key);
  const before = await read();
  assert.equal(before.member.role, "admin");
  assert.equal(before.project.bits, 35);
  const th = await start(active, first, "Unrelated project");
  const job = await submit(active, th, "A pending job in a different project");
  const edit = (project, bits) => ({ projectRevision: project.revision, ownerId: project.owner?.id ?? null, before: project.bits, bits });
  const body = {
    memberRevision: before.member.revision, proof: f.owner.key, impact: before.member.impact,
    grants: { [second.id]: edit(before.project, 1) },
  };
  assert.equal((await f.owner.call(change, body, 409, "PATCH")).code, "conflict");
  const current = await read();
  assert.equal(current.member.impact.queued, 1);
  assert.equal(current.project.bits, 35);
  assert.equal((await active.call("tasks/" + job.id)).state, "queued");
  await f.owner.call(change, { ...body, impact: current.member.impact }, 200, "PATCH");
  await active.call("me", undefined, 401);
  const fresh = await f.login(person.key);
  assert.equal(fresh.member.role, "admin");
  assert.equal((await fresh.call(projectPath(first))).project.bits, 7);
  assert.equal((await fresh.call(projectPath(second))).project.bits, 1);
  assert.equal((await fresh.summary(first.id)).total, 0);
  const self = await fresh.call(grant);
  await fresh.call(change, { ...body, proof: person.key, memberRevision: self.member.revision, impact: self.member.impact,
    grants: { [second.id]: edit(self.project, 127) } }, 403, "PATCH");
  assert.equal((await read()).project.bits, 1);
  await f.owner.edit(id, {}, { active: false });
  const disabled = await read();
  assert.equal(disabled.project.bits, 0);
  assert.equal(disabled.member.active, false);
});

test("rejection feedback is private to the requester, survives restart and disappears on dismissal without breaking replay", async t => {
  const setup = fixture(t);
  const f = await service(t, setup);
  const project = await f.project("Review", true);
  const th = await start(f.owner, project, "Approval");
  const target = await f.member("Writer");
  const observer = await f.member("Other reviewer");
  await f.owner.edit(target.member.id, { [project.id]: 3 });
  await f.owner.edit(observer.member.id, { [project.id]: 35 });
  const writer = await f.login(target.key);
  const other = await f.login(observer.key);
  const task = await submit(writer, th, "A request ".repeat(900));
  const path = "tasks/" + task.id;
  const decisions = path + "/decisions";
  const note = "请审核新版的时间安排 · Check page 7";
  const before = await f.owner.call(path + "/prompt?revision=1");
  const rejection = { operationId: randomUUID(), action: "reject", taskRevision: 1,
    projectRevision: 1, rejectionReason: note, reviewId: before.reviewId };
  assert(before.reviewId);
  for (const rejectionReason of ["", "  ", "x".repeat(281), "a\nb", 5, issue("member", f.first.id)]) {
    await f.owner.call(decisions, { ...rejection, rejectionReason }, 400);
  }
  for (const action of ["approve", "cancel", "dismiss"]) {
    await f.owner.call(decisions, { ...rejection, action }, 400);
  }
  await other.call(decisions, rejection, 409);
  const receipt = await f.owner.exchange(decisions, rejection);
  assert.equal(receipt.data.state, "rejected");
  assert(!JSON.stringify(receipt).includes(note));
  assert.equal((await f.owner.exchange(decisions, rejection)).receipt.replayed, true);
  await f.owner.call(decisions, { ...rejection, rejectionReason: "Different" }, 409);
  const omitted = { ...rejection };
  delete omitted.rejectionReason;
  await f.owner.call(decisions, omitted, 409);
  const history = projectPath(project) + "/tasks/history";
  const item = (await writer.call(history)).items[0];
  assert.equal(item.rejectionReason, note);
  assert.equal((await writer.call(path + "/prompt?revision=2")).rejectionReason, note);
  assert(!JSON.stringify(await writer.call(path)).includes(note));
  assert(!JSON.stringify(await writer.summary(project.id)).includes(note));
  assert(!JSON.stringify(await writer.history(th.id)).includes(note));
  assert(!JSON.stringify(await f.owner.call("admin/audit")).includes(note));
  for (const account of [f.owner, other]) {
    await account.call(path + "/prompt?revision=2", undefined, 404);
    assert.equal((await account.call(history)).total, 0);
  }
  await f.app.close();
  const g = await service(t, setup);
  const author = await g.login(target.key);
  assert.equal((await author.call(history)).items[0].rejectionReason, note);
  await author.decide(task.id, { action: "dismiss", taskRevision: 2 });
  assert.equal((await author.call(history)).total, 0);
  await author.call(path + "/prompt?revision=3", undefined, 404);
  assert.equal((await g.owner.exchange(decisions, rejection)).receipt.replayed, true);
  await g.owner.call(decisions, omitted, 409);
  await g.app.close();
  const db = openTeam(setup.dir);
  try {
    const stored = db.one("SELECT prompt,rejection_reason FROM jobs WHERE id=?", task.id);
    assert.equal(stored.rejection_reason, null);
    assert.equal(stored.prompt, "");
    assert(!JSON.stringify(db.all("SELECT * FROM decision_requests")).includes(note));
    assert.equal(db.one("SELECT COUNT(*) AS n FROM audit WHERE action='reject'").n, 1);
  } finally { db.close(); }
});

test("a requester losing access, a removed thread or a replaced worker clears pending feedback", async t => {
  const f = await service(t);
  const ids = [];
  for (const situation of ["grant", "thread", "replacement"]) {
    const project = await f.project("Desk " + situation, true);
    const thread = await start(f.owner, project, situation);
    const member = await f.member("Writer " + situation);
    await f.owner.edit(member.member.id, { [project.id]: 7 });
    const writer = await f.login(member.key);
    const task = await submit(writer, thread, "Request");
    ids.push(task.id);
    await f.owner.decide(task.id, { action: "reject", rejectionReason: "Confidential feedback" });
    const history = projectPath(project) + "/tasks/history";
    assert.equal((await writer.call(history)).items[0].rejectionReason, "Confidential feedback");
    if (situation === "grant") {
      await f.owner.edit(member.member.id, { [project.id]: 1 });
      assert.equal((await (await f.login(member.key)).call(history)).total, 0);
    } else if (situation === "thread") {
      await f.owner.remove(thread.id);
      assert.equal((await writer.call(history)).total, 0);
    } else {
      await f.owner.call("admin/projects/" + project.id + "/replacements", {
        ...await f.owner.guard(), projectRevision: 1,
      });
      await writer.call(history, undefined, 404);
    }
  }
  await f.app.close();
  const db = openTeam(f.dir);
  try {
    for (const id of ids) assert.equal(db.one("SELECT rejection_reason FROM jobs WHERE id=?", id).rejection_reason, null);
  } finally { db.close(); }
});

test("team keys and truncated key prefixes cannot enter new shared labels, prompts or snapshots", async t => {
  const f = await service(t);
  const p = await f.project("Clean");
  const thread = await f.owner.start(p.id, { title: "Discussion" });
  const registration = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Docs", device: "Demo" });
  const guard = await f.owner.guard();
  for (const kind of ["ptm1", "pts1", "pth1", "pte1", "pti1"]) {
    const marker = kind + "." + "0".repeat(32) + ".";
    const sample = marker + "x".repeat(43);
    const shortened = marker + "x".repeat(21);
    for (const outcome of [
      await f.owner.start(p.id, { title: "Draft " + sample }, 400),
      await f.owner.submit(thread.id, { message: "Before\n" + sample + "\nAfter" }, 400),
      await f.owner.submit(thread.id, { message: "A".repeat(2000) + shortened.toUpperCase() }, 400),
      await f.owner.call("admin/projects", { ...guard, name: shortened, device: "Sample" }, 400),
      await f.owner.call("admin/projects", { ...guard, name: "Sample", device: shortened }, 400),
      await f.owner.invite(shortened, undefined, 400),
    ]) assert.equal(outcome.code, "private_content");
    for (const file of [{ name: sample + ".md", content: "Notes" }, { name: "readme.md", content: "Note " + sample }]) {
      const result = await f.anonymous("hosts/enrollments", {
        code: registration.code, projectId: registration.id, hostKey: issue("host", f.first.id),
        files: [file], approval: false, grantOwner: true,
      }, 400);
      assert.equal(result.code, "private_content");
    }
  }
  assert.equal((await f.owner.guard()).version, guard.version);
  assert.equal((await f.owner.summary(p.id)).total, 0);
  assert.equal((await f.owner.call("projects/" + p.id + "/threads")).items.length, 1);
  const audit = await f.owner.call("admin/audit");
  assert.equal(audit.items.some(row => JSON.stringify(row).includes("0".repeat(32))), false);
  await f.enroll({ code: registration.code, projectId: registration.id, approval: false, grantOwner: true });
  await f.owner.submit(thread.id, { message: "Describe the ptm1 credential format without examples" });
  assert.equal((await f.owner.summary(p.id)).total, 1);
});

test("directory, grant, thread and activity search use the normalized names members actually see", async t => {
  const f = await service(t);
  const p = await f.project("BÜRO Fab");
  const other = await f.project("Public");
  const invited = await f.member("Éléonore");
  await f.owner.edit(invited.member.id, { [p.id]: 7 });
  const member = await f.login(invited.key);
  const thread = await start(member, p, "Проект Café №2");
  await start(f.owner, other, "Проект Café №2");
  const find = async (client, path, q) => (await client.call(path + "?q=" + encodeURIComponent(q))).items;
  for (const path of ["admin/members", "admin/projects/" + p.id + "/members"]) {
    for (const q of ["e\u0301le\u0301", "ÉLÉ", "éLÉONORE"]) {
      assert.deepEqual(ids(await find(f.owner, path, q)), [member.member.id]);
    }
    assert.deepEqual(await find(f.owner, path, "eleonore"), []);
  }
  for (const path of ["admin/projects", "admin/members/" + member.member.id + "/grants", "projects"]) {
    assert.deepEqual(ids(await find(f.owner, path, "bu\u0308ro")), [p.id]);
  }
  assert.deepEqual(ids(await find(member, "projects", "büro")), [p.id]);
  assert.deepEqual(await find(member, "projects", "pub"), []);
  for (const q of ["проЕКт", "cafe\u0301", "CAFÉ", "№2"]) {
    assert.deepEqual(ids(await find(member, projectPath(p) + "/threads", q)), [thread.id]);
  }
  assert.deepEqual(await find(member, projectPath(p) + "/threads", "%"), []);
  const activity = await find(f.owner, "admin/audit", "E\u0301LE\u0301");
  assert(activity.some(row => row.action === "create_session" && row.actor === member.member.name));
  assert(activity.some(row => row.action === "invite" && row.targetName === member.member.name));
  await member.call("admin/audit?q=" + encodeURIComponent("Élé"), null, 403);
});

test("activity combines literal names and localized labels once, with strict scope and exclusive ID lookup", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const name = "Session created";
  const invited = await f.member(name);
  await f.owner.edit(invited.member.id, { [p.id]: 7 });
  const member = await f.login(invited.key);
  const path = "admin/audit";
  for (let i = 1; i <= 44; i++) await start(member, p, "Topic " + i);
  await start(f.owner, p, "Another topic");
  await member.call(path + "?labels=login,create_session", null, 403);
  const walk = async params => {
    const first = await f.owner.call(path + params);
    const rows = [...first.items];
    let next = first.page.next;
    while (next) {
      const page = await f.owner.call(path + params + (params ? "&" : "?") + "before=" + next);
      assert(page.items.length && page.items[0].seq < rows.at(-1).seq);
      if (next === first.page.next) {
        assert.deepEqual(await f.owner.call(path + params + (params ? "&" : "?") + "after=" + page.page.previous), first);
      }
      rows.push(...page.items);
      next = page.page.next;
    }
    assert.equal(new Set(rows.map(row => row.seq)).size, rows.length);
    return { rows, next: first.page.next };
  };
  const all = (await walk("")).rows;
  const params = "?q=Session+created&labels=create_session,login";
  const union = await walk(params);
  assert(union.next);
  const matches = row => row.actor === name || row.targetName === name || row.relatedMember === name;
  assert.deepEqual(union.rows, all.filter(row => matches(row) || ["create_session", "login"].includes(row.action)));
  assert.deepEqual((await walk("?q=Session+created")).rows, all.filter(matches));
  assert.deepEqual((await walk("?labels=create_session")).rows, all.filter(row => row.action === "create_session"));
  assert.deepEqual((await walk("?labels=denied,system")).rows, all.filter(row => !row.actor || row.action.startsWith("deny_")));
  assert(all.some(row => row.action.startsWith("deny_")));
  const needle = all.find(row => row.requestId).requestId;
  assert.deepEqual((await walk("?q=" + needle.toUpperCase())).rows, all.filter(row => row.requestId === needle));
  for (const changed of ["", "q=Session+created", "q=Other&labels=create_session,login", "labels=create_session",
    "q=Session+created&labels=login,create_session"]) {
    await f.owner.call(path + "?" + (changed && changed + "&") + "before=" + union.next, null, 400);
  }
  for (const invalid of ["", "login,", "login,,logout", "login,login", "login&labels=logout", "LOGIN", "unknown", "login+",
    "login&q=" + needle, "system&q=" + p.id, "login,".repeat(120) + "logout"]) {
    await f.owner.call(path + "?labels=" + invalid, null, 400);
  }
  await f.owner.call("admin/members?labels=login", null, 400);
  assert.deepEqual((await walk("")).rows, all);
});

test("search reads committed messages under a live grant, including for administrators, with literal source offsets", async t => {
  const f = await service(t);
  const project = await f.project("Reviews");
  const thread = await start(f.owner, project, "Notes");
  const other = await start(f.owner, project, "Other");
  const host = await f.connect(project.key, true);
  const invited = await f.member("Read only");
  const manager = await f.member("No grant");
  await f.owner.edit(invited.member.id, { [project.id]: 1 });
  await f.owner.edit(manager.member.id, {}, { role: "admin" });
  const viewer = await f.login(invited.key);
  const admin = await f.login(manager.key);
  const path = "threads/" + thread.id + "/messages/search";
  const term = "café [x].*";
  const body = { projectRevision: 1, term };
  const work = await submit(f.owner, thread, "Check the contract");
  await host.wait("offer");
  host.send({ type: "claim", taskId: work.id });
  await host.wait("run");
  host.send({ type: "progress", taskId: work.id, offset: 0, text: "Uncommitted " + term });
  const partial = await viewer.call(path, body);
  assert.equal(partial.scan.count, 1);
  assert.deepEqual(partial.items, []);
  const question = await viewer.call(path, { ...body, term: "the CONTRACT" });
  assert.equal(question.items[0].role, "user");
  const target = "CAFÉ [x].*";
  const source = "🟨" + "x".repeat(95) + target + "y".repeat(95) + "🟦 plus " + target;
  host.send({ type: "result", taskId: work.id, state: "done", text: source });
  await host.wait("settled");
  const second = await submit(f.owner, other, "Unrelated " + term);
  await host.wait("offer");
  host.send({ type: "claim", taskId: second.id });
  await host.wait("run");
  host.send({ type: "result", taskId: second.id, state: "done", text: "Other " + term });
  await host.wait("settled");
  const before = await f.owner.call("admin/audit");
  const result = await viewer.exchange(path, body);
  assert.equal(result.receipt, undefined);
  const { data } = result;
  assert.equal(data.items.length, 1);
  assert.equal(data.projectId, project.id);
  assert.equal(data.threadId, thread.id);
  const [hit] = data.items;
  assert.equal(hit.role, "assistant");
  assert.equal(hit.taskId, work.id);
  assert.equal(hit.prefix, "x".repeat(95));
  assert.equal(hit.suffix, "y".repeat(95));
  assert.equal(hit.match, target);
  assert.equal(hit.offset, source.indexOf(target));
  assert.equal(hit.units, source.length);
  assert.equal(JSON.stringify(data).includes("Other"), false);
  const page = await viewer.call("threads/" + thread.id + "/messages?before=" + (hit.seq + 1));
  assert.equal(page.items.at(-1).body.slice(hit.offset, hit.offset + hit.match.length), target);
  assert.deepEqual(await f.owner.call("admin/audit"), before);
  assert.deepEqual((await f.owner.call(path, body)).items, data.items);
  await admin.call(path, body, 404);
  await f.anonymous(path, body, 401);
  await viewer.call(path, null, 405);
  await viewer.call(path + "?term=not-allowed", body, 400);
  for (const bad of ["", "  ", "x".repeat(121), "x\0y", "\ud800", "pts1." + "1".repeat(32) + "."]) {
    await viewer.call(path, { ...body, term: bad }, 400);
  }
  await viewer.call(path, { ...body, cursor: "unrelated" }, 400);
  await viewer.call(path, { ...body, projectRevision: 2 }, 409);
  await f.owner.edit(invited.member.id, { [project.id]: 0 });
  await viewer.call(path, body, 401);
  await (await f.login(invited.key)).call(path, body, 404);
  await f.owner.edit(manager.member.id, { [project.id]: 1 }, { role: "admin" });
  assert.deepEqual((await (await f.login(manager.key)).call(path, body)).items, [hit]);
  await f.owner.remove(thread.id);
  await f.owner.call(path, body, 404);
});

test("search walks bounded intervals, preserves the original upper bound and binds continuation to the same authorized search", async t => {
  const f = await service(t);
  const project = await f.project("Search desk");
  const session = await start(f.owner, project, "Launch");
  const other = await start(f.owner, project, "Separate");
  const invited = await f.member("Reader");
  await f.owner.edit(invited.member.id, { [project.id]: 1 });
  const viewer = await f.login(invited.key);
  const host = await f.connect(project.key, true);
  const term = "needle in the first review";
  const path = "threads/" + session.id + "/messages/search";
  const body = { projectRevision: 1, term };
  const fill = "中".repeat(60000);
  async function add(i, text) {
    const job = await submit(f.owner, session, "Question " + i);
    await host.wait("offer");
    host.send({ type: "claim", taskId: job.id });
    await host.wait("run");
    host.send({ type: "result", taskId: job.id, state: "done", text: "Report " + i + "\n" + text });
    await host.wait("settled");
  }
  for (let i = 1; i <= 15; i++) await add(i, i === 1 ? term : fill);
  const first = await viewer.call(path, body);
  assert(first.page.next && first.scan.count > 0);
  assert.deepEqual(first.items, []);
  assert.equal(first.upper, first.scan.first);
  assert.equal(Buffer.from(first.page.next, "base64url").toString().includes(term), false);
  const continuation = { ...body, cursor: first.page.next };
  await viewer.call(path, { ...continuation, term: "different" }, 400);
  await viewer.call("threads/" + other.id + "/messages/search", continuation, 400);
  await f.owner.call(path, continuation, 400);
  await (await f.login(invited.key)).call(path, continuation, 400);
  await add(16, term);
  let page = first, count = 0, matches = [];
  while (true) {
    assert(page.scan.count > 0 && page.scan.count <= 256);
    assert(page.scan.bytes > 0 && page.scan.bytes <= 1024 * 1024);
    assert(page.items.length <= 12 && page.scan.first >= page.scan.last);
    assert.equal(page.upper, first.upper);
    count += page.scan.count;
    matches = matches.concat(page.items);
    if (!page.page.next) break;
    const prior = page;
    page = await viewer.call(path, { ...body, cursor: page.page.next });
    assert(page.scan.first < prior.scan.last);
    assert.notEqual(page.page.next, prior.page.next);
  }
  assert.equal(count, 30);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].match, term);
  const fresh = await viewer.call(path, body);
  assert(fresh.upper > first.upper && fresh.items[0].seq === fresh.upper);
  await f.owner.edit(invited.member.id, { [project.id]: 0 });
  await viewer.call(path, continuation, 401);
  await f.owner.edit(invited.member.id, { [project.id]: 1 });
  await (await f.login(invited.key)).call(path, continuation, 400);
  const own = await f.owner.call(path, body);
  const replacement = await f.owner.call("admin/projects/" + project.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  });
  await f.enroll({ code: replacement.code, projectId: project.id, approval: false, grantOwner: true });
  await f.owner.call(path, body, 409);
  await f.owner.call(path, { ...body, projectRevision: 2, cursor: own.page.next }, 400);
  const restored = await f.owner.call(path, { ...body, projectRevision: 2 });
  assert.equal(restored.items[0].match, term);
});

test("search makes bounded forward progress across empty pages and never promotes credential-like historic text into snippets", async t => {
  const setup = seed(t, 1);
  const threadId = setup.thread(1);
  const db = openTeam(setup.dir);
  const n = 301;
  try {
    const { id } = db.one("SELECT id FROM members WHERE role='admin'");
    db.write(() => {
      const job = db.db.prepare("INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state) " +
        "VALUES(?,?,?,?,1,?,1,?,'',?,'interrupted')");
      const row = db.db.prepare("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'user','Owner',?,?)");
      for (let i = 1; i <= n; i++) {
        const taskId = setup.thread(500 + i), when = 1700000000000 + i;
        job.run(taskId, "request-" + taskId, taskId, id, setup.projectId, threadId, when);
        row.run(threadId, taskId, "Field note " + i + (i === 17 ? " pts1." + "7".repeat(32) + "." : ""), when);
      }
    });
  } finally { db.close(); }
  const f = await service(t, setup);
  const walk = async term => {
    let cursor, checked = 0, requests = 0;
    const matches = [];
    do {
      const result = await f.owner.call("threads/" + threadId + "/messages/search", { term, cursor, projectRevision: 1 });
      assert(++requests <= n);
      assert(result.scan.count > 0 && result.scan.count <= 256);
      assert(result.items.length <= 12);
      assert.equal(result.upper, n);
      assert.equal(result.scan.first, n - checked);
      checked += result.scan.count;
      assert.equal(result.scan.last, n - checked + 1);
      assert(!JSON.stringify(result).includes("pts1."));
      matches.push(...result.items.map(hit => hit.seq));
      cursor = result.page.next;
    } while (cursor);
    assert.equal(checked, n);
    assert(requests >= 2);
    return matches;
  };
  assert.deepEqual(await walk("No matching record"), []);
  assert.deepEqual(await walk("field NOTE"), Array.from({ length: n }, (_, i) => n - i).filter(seq => seq !== 17));
  const path = "threads/" + threadId + "/messages/search";
  const request = { term: "field note", projectRevision: 1 };
  const saved = (await f.owner.call(path, request)).page.next;
  assert(saved);
  await f.app.close();
  const rebooted = await service(t, setup);
  const originalLogin = body => fetch(rebooted.api + path, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + f.owner.session },
    body: JSON.stringify(body),
  });
  const stale = await originalLogin({ ...request, cursor: saved });
  assert.equal(stale.status, 401);
  assert.equal((await stale.json()).error.code, "unauthorized");
  await rebooted.owner.call(path, { ...request, cursor: saved }, 400);
  const fresh = await rebooted.owner.call(path, request);
  assert.notEqual(fresh.page.next, saved);
  assert.equal(fresh.upper, n);
});

test("administrators can grant unrelated members concurrently, but cannot overwrite a colleague or demote a target by accident", async t => {
  const f = await service(t);
  const project = await f.project("Design");
  const managers = [f.owner];
  for (let i = 1; i < 4; i++) {
    const next = await f.member("Manager " + i);
    await f.owner.edit(next.member.id, {}, { role: "admin" });
    managers.push(await f.login(next.key));
  }
  const authors = [];
  for (let i = 0; i < 16; i++) authors.push(await f.member("Author " + i));
  const plans = await Promise.all(authors.map(async ({ member }, index) => {
    const manager = managers[index % managers.length];
    const body = await manager.planEdit(member.id, { [project.id]: 7 });
    assert(!body.account && !body.version);
    const submit = (expected = 200) => manager.call("admin/members/" + member.id, body, expected, "PATCH");
    return { submit, member, body };
  }));
  const prior = (await f.owner.guard()).version;
  const results = await Promise.all(plans.map(plan => plan.submit()));
  assert.deepEqual(results.map(item => item.version).sort((a, b) => a - b), plans.map((_, i) => prior + i + 1));
  for (const [i, result] of results.entries()) {
    assert.equal(result.id, plans[i].member.id);
    assert.equal(result.memberRevision, plans[i].body.memberRevision + 1);
    assert(result.changed && !result.invitation);
    await authors[i].call("me", undefined, 401);
  }
  assert.equal((await plans[0].submit(409)).code, "conflict");
  const first = plans[0].member.id;
  const path = "admin/members/" + first;
  const left = await managers[1].planEdit(first, { [project.id]: 9 });
  const right = await managers[2].planEdit(first, { [project.id]: 35 });
  await managers[1].call(path, left, 200, "PATCH");
  assert.equal((await managers[2].call(path, right, 409, "PATCH")).code, "conflict");
  assert.equal((await f.owner.call(path + "/grants/" + project.id)).project.bits, 9);
  const admin = managers[3];
  const update = await f.owner.edit(admin.member.id, { [project.id]: 1 });
  assert(update.changed);
  await admin.call("me", undefined, 401);
  const retained = await f.login(admin.key);
  assert.equal(retained.member.role, "admin");
  await retained.edit(retained.member.id, { [project.id]: 7 }, {}, 403);
  const another = await f.owner.edit(admin.member.id, { [project.id]: 1 });
  assert.deepEqual(another, { ...update, changed: false });
  assert.equal((await retained.call("me")).member.revision, update.memberRevision);
});

test("a grant batch binds the old masks, contact, enrolled worker, member and exact workload, including a changed job elsewhere", async t => {
  const f = await service(t);
  const [a, b, c] = [await f.project("A"), await f.project("B"), await f.project("C")];
  const target = await f.member("Analyst");
  const id = target.member.id, path = "admin/members/" + id;
  await f.owner.edit(id, { [a.id]: 3, [b.id]: 7 });
  const author = await f.login(target.key);
  const session = await author.start(b.id, { title: "Keep" });
  const pending = await author.submit(session.id, { message: "In progress" });
  const plan = await f.owner.planEdit(id, { [a.id]: 7, [b.id]: 0, [c.id]: 1 });
  const attempt = (body, expected = 409) => f.owner.call(path, body, expected, "PATCH");
  const revise = patch => ({ ...plan, grants: { ...plan.grants, [b.id]: { ...plan.grants[b.id], ...patch } } });
  assert.equal((await attempt(revise({ before: 0 }))).code, "conflict");
  assert.equal((await attempt(revise({ ownerId: null }))).code, "conflict");
  assert.equal((await attempt(revise({ projectRevision: 2 }))).code, "conflict");
  assert.equal((await attempt(revise({ bits: 4 }), 400)).code, "prerequisite");
  await attempt({ ...plan, memberRevision: plan.memberRevision + 1 });
  await attempt({ ...plan, impact: { ...plan.impact, queued: 0 } });
  const assign = async ownerId => f.owner.call("admin/projects/" + b.id, {
    ...await f.owner.guard(), projectRevision: 1, ownerId,
  }, 200, "PATCH");
  await assign(id);
  assert.equal((await attempt(plan)).code, "conflict");
  await assign(f.owner.member.id);
  const replacement = await f.owner.call("admin/projects/" + c.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: c.revision,
  });
  await f.enroll({ projectId: c.id, code: replacement.code, grantOwner: true, approval: false });
  const latest = await f.owner.planEdit(id, { [a.id]: 7, [b.id]: 0, [c.id]: 1 });
  assert.equal(latest.memberRevision, plan.memberRevision);
  assert.deepEqual(latest.impact, plan.impact);
  assert.deepEqual(latest.grants, { ...plan.grants, [c.id]: { ...plan.grants[c.id], projectRevision: 2 } });
  assert.equal((await attempt(plan)).code, "conflict");
  assert.deepEqual((await author.call("projects")).items.map(row => row.bits), [3, 7]);
  assert.equal((await author.call("tasks/" + pending.id)).state, "queued");
  await author.decide(pending.id, { action: "cancel" });
  const another = await author.submit(session.id, { message: "Still in progress" });
  assert.equal((await attempt(latest)).code, "conflict");
  assert.equal((await author.call("tasks/" + another.id)).state, "queued");
  assert.equal((await f.owner.call(path + "/grants")).member.revision, plan.memberRevision);
  assert.equal((await attempt(await f.owner.planEdit(id, { [a.id]: 7, [b.id]: 0, [c.id]: 1 }), 200)).changed, true);
  await author.call("me", undefined, 401);
  const fresh = await f.login(target.key);
  assert.deepEqual((await fresh.call("projects")).items.map(row => row.bits), [7, 1]);
  await fresh.call("tasks/" + another.id, undefined, 404);
});

test("grant-only changes require the acting administrator at commit time even when fresh proof is optional", async t => {
  const f = await service(t, undefined, { requireAdminProof: false });
  const p = await f.project("Edit");
  const peer = await f.member("Backup"), target = await f.member("Member");
  await f.owner.edit(peer.member.id, {}, { role: "admin" });
  const manager = await f.login(peer.key);
  const path = "admin/members/" + target.member.id;
  const plan = await manager.planEdit(target.member.id, { [p.id]: 127 });
  await manager.call(path, { ...plan, proof: f.owner.key }, 403, "PATCH");
  delete plan.proof;
  await target.call(path, plan, 403, "PATCH");
  // The request headers and part of its body precede demotion. Its final
  // byte arrives later, so neither the prior role nor login can authorize it.
  const { request } = require("node:http");
  const { once } = require("node:events");
  const data = JSON.stringify(plan);
  const upload = request(f.api + path, { method: "PATCH", headers: {
    Authorization: "Bearer " + manager.session, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data),
  } });
  const response = once(upload, "response");
  try {
    await new Promise((resolve, reject) => upload.write(data.slice(0, -1), err => err ? reject(err) : resolve()));
    await f.owner.edit(peer.member.id, {}, { role: "member" });
    upload.end(data.slice(-1));
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, 401);
  } finally { upload.destroy(); }
  await (await f.login(peer.key)).call(path, plan, 403, "PATCH");
  assert.equal((await target.call("projects")).total, 0);
  await f.owner.call(path, plan, 200, "PATCH");
  assert.equal((await (await f.login(target.key)).call("projects")).items[0].bits, 127);
});

test("a storage failure rolls back the entire account and grant edit, including login revocation", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  db.db.exec("CREATE TRIGGER deny_permission_audit BEFORE INSERT ON audit WHEN new.action='permissions' " +
    "BEGIN SELECT RAISE(ABORT,'storage unavailable'); END");
  db.close();
  const f = await service(t, setup);
  const a = await f.project("One"), b = await f.project("Two");
  const account = await f.member("Analyst");
  const target = account.member.id;
  const draft = await f.owner.planEdit(target, { [a.id]: 7, [b.id]: 35 }, { role: "admin" });
  await f.owner.call("admin/members/" + target, draft, 503, "PATCH");
  assert.deepEqual((await account.call("me")).member, account.member);
  assert.equal((await account.call("projects")).total, 0);
  const after = await f.owner.planEdit(target, { [a.id]: 7, [b.id]: 35 }, { role: "admin" });
  assert.deepEqual(after.account, draft.account);
  assert.deepEqual(after.impact, draft.impact);
  assert.deepEqual(after.grants, draft.grants);
});

test("one administrator registration tracks renewals, enrollment, replacement and revocation without returning secrets or bypassing grants", async t => {
  const f = await service(t);
  const teammate = await f.member("Member");
  const manager = await f.member("Operator");
  await f.owner.edit(manager.member.id, {}, { role: "admin" });
  const admin = await f.login(manager.key);
  const body = { ...await f.owner.guard(), name: "Test project", device: "Machine" };
  const first = await f.owner.call("admin/projects", body);
  const path = "admin/projects/" + first.id;
  const status = (who = f.owner) => who.call(path);
  await f.anonymous(path, undefined, 401);
  await teammate.call(path, undefined, 403);
  await admin.call(path + "?includeCode=true", undefined, 400);
  const fresh = await status();
  assert.equal(fresh.version, body.version + 1);
  assert.equal(fresh.enrollmentVersion, first.version);
  assert.equal(fresh.project.revision, first.projectRevision);
  assert.equal(fresh.project.enrolled, false);
  assert.equal(fresh.project.expires, first.expires);
  assert(Number.isSafeInteger(fresh.asOf) && fresh.asOf > 0 && fresh.asOf < first.expires);
  assert.equal(fresh.memberId, f.owner.member.id);
  assert.equal(fresh.bits, 0);
  assert.equal((await f.owner.call("admin/projects", body, 409)).code, "conflict");
  const checkedAgain = await status();
  assert(checkedAgain.asOf >= fresh.asOf);
  assert.deepEqual(checkedAgain, { ...fresh, asOf: checkedAgain.asOf });
  await f.member("Unrelated");
  const newer = await status(admin);
  assert(newer.version > first.version);
  assert.equal(newer.enrollmentVersion, first.version);
  assert.equal(newer.memberId, admin.member.id);
  assert.equal(newer.bits, 0);
  const second = await admin.call(path + "/enrollments", { ...await admin.guard(), projectRevision: first.projectRevision });
  assert(second.version > first.version);
  assert.equal(second.projectRevision, first.projectRevision);
  assert.equal((await status()).enrollmentVersion, second.version);
  await f.anonymous("hosts/inspections", { code: first.code }, 401);
  const host = await f.enroll({ projectId: first.id, code: second.code, grantOwner: true, approval: true,
    files: [{ name: "Private.txt", content: "Sensitive contents" }] });
  const joined = await status(admin), owner = await status();
  assert.equal(joined.enrollmentVersion, second.version);
  assert.equal(joined.project.enrolled, true);
  assert.equal(joined.project.expires, null);
  assert.equal(joined.project.owner.id, admin.member.id);
  assert.equal(joined.project.reviewers, 1);
  assert.equal(joined.bits, 127);
  assert.equal(owner.bits, 0);
  assert.equal(owner.memberId, f.owner.member.id);
  await f.owner.call("projects/" + first.id, undefined, 404);
  await f.owner.edit(teammate.member.id, { [first.id]: 127 });
  const authorized = await f.login(teammate.key);
  await authorized.call("projects/" + first.id);
  await authorized.call(path, undefined, 403);
  const replacement = await f.owner.call(path + "/replacements", {
    ...await f.owner.guard(), projectRevision: second.projectRevision,
  });
  const renewed = await status(admin);
  assert.equal(renewed.enrollmentVersion, replacement.version);
  assert.equal(renewed.project.revision, replacement.projectRevision);
  assert.equal(renewed.project.revision, first.projectRevision + 1);
  assert.equal(renewed.project.enrolled, false);
  assert.equal(renewed.project.online, false);
  assert.equal(renewed.project.owner, null);
  assert.equal(renewed.bits, 0);
  for (const snapshot of [fresh, newer, joined, owner, renewed]) {
    const text = JSON.stringify(snapshot);
    assert(Buffer.byteLength(text) < 1024);
    for (const privateValue of [first.code, second.code, replacement.code, host.key, "Private.txt", "Sensitive contents"]) {
      assert(!text.includes(privateValue));
    }
  }
  await f.owner.edit(admin.member.id, {}, { role: "member" });
  await admin.call(path, undefined, 401);
  await (await f.login(manager.key)).call(path, undefined, 403);
  await f.owner.call(path, { ...await f.owner.guard(), projectRevision: replacement.projectRevision }, 200, "DELETE");
  await f.owner.call(path, undefined, 404);
});

test("directory pages and details look up each expiry by kind and subject after early statistics", t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const invite = name => store.invite(actor, { name, operationId: randomUUID(), proof: setup.first.key });
    const register = name => store.propose(actor, { device: "Desk", name, version: db.team().version, proof: setup.first.key });
    const first = invite("First");
    db.db.exec("ANALYZE");
    const expired = register("A");
    now += 1000;
    const second = invite("Second");
    const live = register("B");
    now = first.expires;

    const members = t.mock.method(db, "projected");
    const projects = t.mock.method(db, "all");
    const details = t.mock.method(db, "one");
    const people = store.members(actor).items;
    assert.equal(people.find(row => row.id === actor.id).expires, null);
    assert.equal(people.find(row => row.id === first.id).expires, null);
    assert.equal(people.find(row => row.id === second.id).expires, second.expires);
    assert.deepEqual(store.devices(actor).items.map(row => [row.id, row.expires]),
      [[expired.id, null], [live.id, live.expires]]);
    assert.equal(store.memberStatus(actor, second.id).member.expires, second.expires);
    assert.equal(store.device(actor, live.id).project.expires, live.expires);

    const reads = [members.mock.calls[0].arguments.slice(1), projects.mock.calls[0].arguments,
      ...details.mock.calls.map(call => call.arguments).filter(([sql]) => sql.includes("invitations"))];
    assert.equal(reads.length, 4);
    for (const [sql, ...args] of reads) {
      const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
      assert(plan.some(row => /SEARCH .*kind=\? AND subject=\?/.test(row.detail)));
    }
  } finally { db.close(); }
});

test("current registration status remains readable after server restart but an expired code never becomes current", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  let original;
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    original = store.propose(actor, { version: db.team().version, proof: setup.first.key, device: "Desk", name: "Docs" });
    const invited = store.invite(actor, { name: "Pending", proof: setup.first.key, operationId: randomUUID() });
    db.run("UPDATE invitations SET expires=1 WHERE subject IN (?,?)", original.id, invited.id);
    // Even with the maintenance tick stopped, no directory or detail
    // read can present a past deadline as a pending credential.
    assert.equal(store.devices(actor).items.find(row => row.id === original.id).expires, null);
    assert.equal(store.members(actor).items.find(row => row.id === invited.id).expires, null);
    assert.equal(store.memberStatus(actor, invited.id).member.expires, null);
  } finally { db.close(); }
  const f = await service(t, setup);
  const path = "admin/projects/" + original.id;
  const expired = await f.owner.call(path);
  assert.equal(expired.enrollmentVersion, original.version);
  assert(Number.isSafeInteger(expired.asOf) && expired.asOf > 1);
  assert.equal(expired.project.expires, null);
  assert.equal(expired.project.enrolled, false);
  await f.anonymous("hosts/inspections", { code: original.code }, 401);
  const issued = await f.owner.call(path + "/enrollments", { ...await f.owner.guard(), projectRevision: 1 });
  const status = await f.owner.call(path);
  assert(status.enrollmentVersion > expired.enrollmentVersion);
  assert.equal(status.project.expires, issued.expires);
});

test("repeated filtered activity reads include new matching rows, page normally and recheck the current administrator", async t => {
  const f = await service(t);
  const p = await f.project("Activity");
  const member = await f.member("Observer");
  await f.owner.edit(member.member.id, {}, { role: "admin" });
  const reader = await f.login(member.key);
  const path = "admin/audit?q=V%C3%A9ra&labels=create_session";
  const first = await reader.call(path);
  assert.deepEqual(first.items, []);
  await f.owner.start(p.id, { title: "First" });
  const next = await reader.call(path);
  assert.deepEqual(next.items.map(row => row.action), ["create_session"]);
  const unrelated = await f.login(f.owner.key);
  assert.deepEqual(await reader.call(path), next);
  const newcomer = await f.member("Véra");
  const added = await reader.call(path);
  assert(added.items.some(row => row.target === newcomer.member.id && row.targetName === "Véra"));
  assert.deepEqual(added.items.at(-1), next.items[0]);
  assert.deepEqual(await unrelated.call(path), added);
  assert.deepEqual(await reader.call("admin/audit?q=V%C3%A9ra"), {
    ...added, items: added.items.filter(row => row.action !== "create_session"),
  });
  assert.deepEqual(await reader.call(path), added);

  for (let i = 0; i < 42; i++) await f.owner.start(p.id, { title: "New " + i });
  const latest = await reader.call(path);
  assert.equal(latest.items.length, 40);
  assert(latest.page.next);
  const earlier = await reader.call(path + "&before=" + latest.page.next);
  assert.deepEqual(earlier.items.slice(2), added.items);
  assert.deepEqual(await reader.call(path + "&after=" + earlier.page.previous), latest);
  await f.owner.edit(member.member.id, {}, { role: "member" });
  await reader.call(path, null, 401);
  await (await f.login(member.key)).call(path, null, 403);
});

test("message search reads short rows together and never loads a body beyond the exact UTF-8 page boundary", t => {
  const { searchMessages } = require("../team/message-search");
  const { limits } = require("../team/protocol/models.mjs");
  const { performance } = require("node:perf_hooks");
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    const thread = setup.thread(1);
    const add = (i, body) => {
      const key = setup.thread(i + 500);
      db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
        VALUES(?,?,?,?,1,?,1,?,'',?,'done')`, key, key, key, actor.id, setup.projectId, thread, Date.now());
      db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'assistant','Pi',?,?)",
        thread, key, body, Date.now());
    };
    db.write(() => {
      for (let i = 0; i < limits.searchRows; i++) add(i, "计划 " + i);
    });
    // Exercise the row and byte boundaries independently of machine speed.
    t.mock.method(performance, "now", () => 0);
    const foldsAscii = db.one("SELECT 'a' LIKE 'A' AS folds").folds;
    const read = t.mock.method(db, "statement");
    // Count actual text crossing into JS, including the separate read for
    // a body larger than the remaining inline allowance.
    let copied = 0;
    const record = row => {
      if (row?.body) copied += Buffer.byteLength(row.body);
      return row;
    };
    const iterate = db.iterate.bind(db), one = db.one.bind(db);
    t.mock.method(db, "iterate", function* (...args) {
      for (const row of iterate(...args)) yield record(row);
    });
    t.mock.method(db, "one", (...args) => record(one(...args)));
    const request = { projectRevision: 1, term: "Boundary" };
    const scan = cursor => searchMessages(store, actor, thread, { ...request, cursor });
    const compact = scan();
    assert.equal(compact.scan.count, limits.searchRows);
    assert.equal(compact.page.next, null);
    assert.equal(copied, foldsAscii ? 0 : compact.scan.bytes);
    assert(read.mock.calls.filter(call => call.arguments[0].includes("FROM messages")).length <= 3);
    const full = Math.floor(limits.searchBytes / limits.responseBytes);
    const tail = limits.searchBytes % limits.responseBytes;
    const marker = "边界 Boundary";
    db.write(() => {
      add(300, "Boundary outside");
      add(301, marker + "a".repeat(tail - Buffer.byteLength(marker)));
      for (let i = 0; i < full; i++) add(302 + i, "b".repeat(limits.responseBytes));
    });
    copied = 0;
    const large = scan();
    assert.equal(copied, foldsAscii ? tail : large.scan.bytes);
    assert.equal(large.scan.bytes, limits.searchBytes);
    assert.equal(large.scan.count, full + 1);
    assert.equal(large.items.length, 1);
    assert.equal(large.items[0].prefix, "边界 ");
    assert.equal(large.items[0].newer, large.scan.last + 1);
    assert(large.page.next);
    for (const term of ["边界", "找不到"]) {
      copied = 0;
      const result = searchMessages(store, actor, thread, { ...request, term });
      assert.deepEqual(result.scan, large.scan);
      assert.equal(copied, term === "边界" ? tail : 0);
      assert.deepEqual(result.items.map(hit => hit.match), term === "边界" ? [term] : []);
    }
    const earlier = scan(large.page.next);
    assert.equal(earlier.scan.first, large.scan.last - 1);
    assert.equal(earlier.items[0].suffix, " outside");
    assert.equal(earlier.items[0].newer, large.scan.last);

    // A few long reports leave room for hundreds of short replies. The
    // tail should be read in batches, even below the maximum reply size.
    const short = "Earlier reply 计划";
    const tiny = limits.searchRows - full;
    db.write(() => {
      for (let i = 0; i < tiny; i++) add(600 + i, short);
      for (let i = 0; i < full; i++) add(1000 + i, "c".repeat(limits.responseBytes));
    });
    read.mock.resetCalls();
    const mixed = scan();
    assert.equal(mixed.scan.count, limits.searchRows);
    assert.equal(mixed.scan.bytes, full * limits.responseBytes + tiny * Buffer.byteLength(short));
    const queries = read.mock.calls.filter(call => call.arguments[0].includes("FROM messages")).length;
    assert(queries <= 3, `mixed search used ${queries} message queries`);
    assert.equal(scan(mixed.page.next).scan.first, large.scan.first);
  } finally { db.close(); }
});

test("message search preserves Unicode case folding and literal punctuation at the original offsets", t => {
  const { searchMessages } = require("../team/message-search");
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    const thread = setup.thread(1), job = setup.thread(501);
    const text = "🧭 draftXXfinal • KELVIN ſTATION • ſK • draft%_FINAL • CAFÉ • 记录📝";
    db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
      VALUES(?,?,?,?,1,?,1,?,'',?,'done')`, job, job, job, actor.id, setup.projectId, thread, Date.now());
    db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'assistant','Pi',?,?)",
      thread, job, text, Date.now());
    const search = term => searchMessages(store, actor, thread, { projectRevision: 1, term }).items;
    for (const [term, expected] of [
      ["kelvin station", "KELVIN ſTATION"], ["sk", "ſK"], ["draft%_final", "draft%_FINAL"],
      ["café", "CAFÉ"], ["记录📝", "记录📝"], ["%_", "%_"],
    ]) {
      const hits = search(term);
      assert.equal(hits.length, 1, term);
      assert.equal(hits[0].match, expected);
      assert.equal(hits[0].offset, text.indexOf(expected));
      assert.equal(hits[0].units, text.length);
    }
    assert.deepEqual(search("draft_Final"), []);
    db.db.exec("PRAGMA case_sensitive_like=ON");
    assert.equal(search("kelvin station")[0].match, "KELVIN ſTATION");
  } finally { db.close(); }
});

test("refreshing a full page of older activity checks its continuation without rescanning newer noise", t => {
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const actor = store.session(store.login({ key: setup.first.key }).session);
    const query = { q: "Notes" };
    const read = (options = {}) => store.auditPage(actor, { ...query, ...options });
    const publish = () => db.audit(null, "publish_files", setup.projectId);
    const other = count => {
      for (let n = 0; n < count; n++) db.audit(actor.id, "dispatch", setup.thread(n + 1));
    };
    db.write(() => {
      for (let n = 0; n < 42; n++) publish();
      other(1000);
    });
    const first = read();
    assert.equal(first.items.length, 40);
    assert(first.page.next);
    const reads = t.mock.method(db, "projected");
    assert.deepEqual(read(), first);
    const [, sql, ...args] = reads.mock.calls.at(-1).arguments;
    const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
    assert(plan.some(row => row.detail.includes("SEARCH a USING INTEGER PRIMARY KEY")));
    assert(!JSON.stringify([...store.auditWindows]).includes(query.q));

    // The old boundary must survive a refresh, then move by one when a
    // matching event arrives. Paging still reads the full filtered set.
    db.write(() => { other(3); publish(); });
    const latest = read();
    assert.deepEqual(latest.items.slice(1), first.items.slice(0, -1));
    assert.deepEqual(read(), latest);
    const earlier = read({ before: latest.page.next });
    assert.deepEqual(earlier.items[0], first.items.at(-1));
    assert.deepEqual(read({ after: earlier.page.previous }), latest);
    db.write(() => other(550));
    assert.deepEqual(read(), latest);
  } finally { db.close(); }
});

test("sparse activity filters belong to a live administrator and the current directory, never the database file", t => {
  const { cleanupTeam } = require("../team/cleanup");
  const { readFileSync } = require("node:fs");
  const { databaseFile } = require("../team/database");
  const setup = seed(t, 1);
  const file = databaseFile(setup.dir);
  const db = openTeam(setup.dir);
  const query = { q: "Véra" };
  const cleanup = { labels: ["clear_private_tasks"] };
  let expected;
  try {
    const store = new TeamStore(db);
    const login = () => store.session(store.login({ key: setup.first.key }).session);
    const owner = login();
    const activity = () => store.auditPage(owner, query);
    const ticket = store.invite(owner, { name: "Author", proof: setup.first.key, operationId: randomUUID() });
    const member = store.join({ name: ticket.name, code: ticket.code });
    store.login({ key: member.key });
    db.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const bytes = readFileSync(file);
    const changes = () => db.one("SELECT total_changes() AS n").n;
    const before = changes();
    assert.deepEqual(activity().items, []);
    assert.deepEqual(activity().items, []);
    assert.equal(changes(), before);
    assert.deepEqual(readFileSync(file), bytes);
    assert(!JSON.stringify([...store.auditWindows]).includes(query.q));

    // The administration UI has no rename operation. Simulate a directory
    // update under the same revision guard used by membership and projects.
    db.write(() => {
      db.run("UPDATE members SET name=? WHERE id=?", query.q, ticket.id);
      store.bump();
    });
    const named = activity();
    assert(named.items.some(row => row.target === ticket.id));
    db.write(() => {
      db.run("UPDATE members SET name=? WHERE id=?", ticket.name, ticket.id);
      db.run("UPDATE projects SET name=? WHERE id=?", query.q, setup.projectId);
      store.bump();
    });
    const project = activity();
    assert(project.items.some(row => row.target === setup.projectId));
    assert(!project.items.some(row => row.target === ticket.id));
    assert.throws(() => db.write(() => {
      db.audit(null, "publish_files", setup.projectId);
      assert.equal(activity().items.length, project.items.length + 1);
      throw new Error("rollback");
    }), /rollback/);
    assert.deepEqual(activity(), project);

    db.write(() => {
      for (let i = 0; i < 550; i++) {
        const id = setup.thread(500 + i);
        db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
          VALUES(?,?,?,?,1,?,1,?,'Old prompt',?,'failed')`, id, id, id, ticket.id, setup.projectId, setup.thread(1), Date.now());
        db.audit(null, "failed", id);
      }
      db.audit(null, "publish_files", setup.projectId);
    });
    expected = activity();
    assert.equal(expected.items.length, project.items.length + 1);
    assert.deepEqual(expected, new TeamStore(db).auditPage(owner, query));
    assert.deepEqual(store.auditPage(owner, cleanup).items, []);

    const setRole = role => {
      const status = store.memberStatus(owner, ticket.id);
      store.edit(owner, ticket.id, {
        proof: setup.first.key, memberRevision: status.member.revision, impact: status.member.impact,
        account: { active: true, role, version: status.version },
      });
    };
    setRole("admin");
    const former = store.session(store.login({ key: member.key }).session);
    assert.deepEqual(store.auditPage(former, query), expected);
    setRole("member");
    const ordinary = store.session(store.login({ key: member.key }).session);
    const reader = login();
    assert.deepEqual(store.auditPage(reader, query), expected);
    store.logout(reader);
    const probes = t.mock.method(store.auditWindows, "get");
    assert.throws(() => store.auditPage(reader, query), { code: "unauthorized" });
    assert.throws(() => store.auditPage(former, query), { code: "unauthorized" });
    assert.throws(() => store.auditPage(ordinary, query), { code: "forbidden" });
    assert.equal(probes.mock.callCount(), 0);
  } finally { db.close(); }
  const preview = cleanupTeam(setup.dir);
  assert.equal(preview.tasks, 550);
  cleanupTeam(setup.dir, { confirm: preview.confirmation });
  const reopened = openTeam(setup.dir);
  try {
    const store = new TeamStore(reopened);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    assert.equal(store.auditWindows.size, 0);
    assert.deepEqual(store.auditPage(owner, query), expected);
    assert.equal(store.auditPage(owner, cleanup).items.length, 1);
    assert.equal(store.auditPage(owner, cleanup).items.length, 1);
  } finally { reopened.close(); }
});

test("transcript pages materialize only visible messages in either direction, including an exact UTF-8 fit", t => {
  const setup = seed(t, 2);
  const { limits } = require("../team/protocol/models.mjs");
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const thread = setup.thread(1);
    const full = "界".repeat(limits.responseBytes / 3);
    const boundary = "📝".repeat((limits.historyBytes - 2 * limits.responseBytes) / 4);
    const messages = [full, boundary, full, ...Array(40).fill("Short"), full];
    db.write(() => {
      for (const [index, body] of messages.entries()) {
        const id = setup.thread(500 + index);
        db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
          VALUES(?,?,?,?,1,?,1,?,'',?,'done')`, id, id, id, owner.id, setup.projectId, thread, Date.now());
        db.run(`INSERT INTO messages(seq,thread,job,role,author,body,created,stop_reason)
          VALUES(?,?,?,'assistant','Pi',?,?,?)`, 101 + index, thread, id, body, Date.now(), index === 1 ? "length" : null);
      }
    });
    const loaded = [];
    const record = row => { if (row.body) loaded.push(row.seq); };
    const iterate = db.iterate.bind(db), all = db.all.bind(db);
    t.mock.method(db, "iterate", function* (...args) {
      for (const row of iterate(...args)) { record(row); yield row; }
    });
    t.mock.method(db, "all", (...args) => {
      const rows = all(...args);
      rows.forEach(record);
      return rows;
    });
    const read = (query, start, end) => {
      loaded.length = 0;
      const page = store.history(owner, thread, query);
      assert.equal(page.items.length, end - start + 1);
      assert(page.items.every((row, i) => row.body === messages[start - 1 + i]));
      assert.deepEqual(loaded.sort((a, b) => a - b), page.items.map(row => row.seq));
      return page;
    };
    const front = read({ after: "100" }, 1, 3);
    assert.deepEqual(front.page, { previous: "103", next: null });
    assert.equal(front.items[1].stopReason, "length");
    assert(!("stopReason" in front.items[0]));
    const middle = read({ after: front.page.previous }, 4, 43);
    assert.deepEqual(middle.page, { previous: "143", next: "104" });
    assert.deepEqual(read({ before: "144" }, 4, 43), middle);
    assert.deepEqual(read({ before: middle.page.next }, 1, 3), front);
    assert.deepEqual(read({ since: "143" }, 44, 44).page, { previous: null, next: null });
    assert.deepEqual(read({ since: "144" }, 45, 44).items, []);
    assert.deepEqual(read({}, 5, 44).page, { previous: null, next: "105" });
    assert.deepEqual(store.history(owner, setup.thread(2)).items, []);
  } finally { db.close(); }
});

test("transcript pages, message searches and running task checks stay scoped to one thread after ANALYZE", t => {
  const setup = seed(t, 2);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const thread = setup.thread(1);
    const add = (id, state) => {
      db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
        VALUES(?,?,?,?,1,?,1,?,'',1,?)`, id, id, id, owner.id, setup.projectId, thread, state);
      db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'user','Owner','Question',1)", thread, id);
      if (state === "done") {
        db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'assistant','Pi','Answer',1)", thread, id);
      }
    };
    db.write(() => {
      for (let i = 0; i < 128; i++) add(setup.thread(100 + i), "done");
    });
    db.db.exec("ANALYZE");
    const reads = t.mock.method(db, "one");
    const pages = t.mock.method(db, "all");
    const scans = t.mock.method(db, "iterate");
    const latest = store.history(owner, thread);
    assert.equal(latest.running, null);
    assert.deepEqual(store.history(owner, setup.thread(2)).items, []);
    const older = store.history(owner, thread, { before: latest.page.next });
    assert.deepEqual(store.history(owner, thread, { after: older.page.previous }), latest);
    const active = setup.thread(300);
    db.write(() => add(active, "running"));
    const arriving = store.history(owner, thread, { since: String(latest.items.at(-1).seq) });
    assert.deepEqual(arriving.items.map(row => row.taskId), [active]);
    const since = String(arriving.items[0].seq);
    const waiting = store.history(owner, thread, { since });
    assert.deepEqual(waiting.items, []);
    assert.equal(waiting.running, active);
    db.run("UPDATE jobs SET state='interrupted' WHERE id=?", active);
    assert.deepEqual(store.history(owner, thread, { since }), { ...waiting, running: null });
    const plan = ([sql, ...args]) => db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
    const probe = reads.mock.calls.find(call => call.arguments[0].includes("state='running'"));
    assert(probe && plan(probe.arguments).some(row => row.detail.includes("SEARCH jobs USING INDEX thread_queue")));
    // After ANALYZE the rowid range can look cheapest for a hot thread,
    // but then one search of a blank thread walks all other conversations.
    const { searchMessages } = require("../team/message-search");
    const request = { projectRevision: 1, term: "answer" };
    const empty = searchMessages(store, owner, setup.thread(2), request);
    assert.equal(empty.scan.count, 0);
    assert.equal(empty.page.next, null);
    const found = searchMessages(store, owner, thread, request);
    assert.ok(found.page.next);
    const next = searchMessages(store, owner, thread, { ...request, cursor: found.page.next });
    assert.ok(next.scan.first < found.scan.last);
    const ranges = pages.mock.calls.filter(call => call.arguments[0].includes("FROM messages"));
    const searches = scans.mock.calls.filter(call => call.arguments[0].includes("FROM messages"));
    assert(ranges.length > 0);
    assert(searches.length >= 3);
    for (const call of [...ranges, ...searches]) {
      assert(plan(call.arguments).some(row => row.detail.includes("SEARCH messages USING INDEX thread_messages")));
    }
  } finally { db.close(); }
});

test("restart reconciliation scans active work and interrupts only dispatched requests", t => {
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const login = store.login({ key: setup.first.key });
    const owner = store.session(login.session);
    const states = ["running", "approval", "queued", "done", "failed", "interrupted", "cancelled"];
    db.write(() => {
      for (const [index, state] of states.entries()) {
        const id = setup.thread(100 + index);
        db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state,dispatched)
          VALUES(?,?,?,?,1,?,1,?,?,?,?,?)`, id, id, id, owner.id, setup.projectId, setup.thread(1),
          "Message " + index, Date.now(), state, state === "running" ? Date.now() : null);
      }
    });
    const requests = t.mock.method(db, "run");
    store.reconcile();
    assert(!store.session(login.session));
    const sql = requests.mock.calls.find(call => call.arguments[0].includes("server_restart")).arguments[0];
    assert(db.all("EXPLAIN QUERY PLAN " + sql).some(row => row.detail.includes("active_page")));
    const rows = () => db.all("SELECT revision,state,issue FROM jobs ORDER BY seq");
    const result = rows();
    assert.deepEqual(result.map(row => row.state), ["interrupted", ...states.slice(1)]);
    assert.equal(result[0].issue, "server_restart");
    assert.deepEqual(result.map(row => row.revision), [2, 1, 1, 1, 1, 1, 1]);
    store.reconcile();
    assert.deepEqual(rows(), result);
  } finally { db.close(); }
});

test("task filters match permitted titles and review authors across pages and bind the cursor to both filters", async t => {
  const f = await service(t);
  const p = await f.project("Desk", true);
  const path = projectPath(p) + "/tasks/";
  const chosen = await start(f.owner, p, "Été 手册 100%_");
  const other = await start(f.owner, p, "Other");
  const member = await f.member("Élise");
  const second = await f.member("Sam");
  await f.owner.edit(member.member.id, { [p.id]: 3 });
  await f.owner.edit(second.member.id, { [p.id]: 35 });
  const author = await f.login(member.key);
  const reviewer = await f.login(second.key);
  const read = (who, section, params = {}, status = 200) =>
    who.call(path + section + "?" + new URLSearchParams(params), undefined, status);
  const jobs = [];
  for (let i = 0; i < 45; i++) jobs.unshift((await submit(author, chosen, "Private prompt " + i)).id);
  await submit(author, other, "手册");
  const extra = await submit(reviewer, chosen, "Extra");
  await submit(f.owner, chosen, "Owner");

  await read(author, "reviews", { q: "Sam" }, 403);
  for (const [area, state] of [["active", "failed"], ["history", "queued"], ["reviews", "approval"]]) {
    await read(f.owner, area, { state }, 400);
  }
  await read(author, "active", { q: " " }, 400);
  await read(author, "active", { q: "x".repeat(121) }, 400);
  assert.equal((await read(f.owner, "reviews", { q: "private prompt" })).total, 0);
  assert.equal((await read(author, "active", { q: "Élise" })).total, 0);
  const byName = await read(f.owner, "reviews", { q: " e\u0301LISE " });
  assert.equal(byName.total, 46);
  assert(byName.items.every(row => row.memberId === member.member.id));
  const byTitle = await read(f.owner, "reviews", { q: "%_" });
  assert.equal(byTitle.total, 46);
  assert.equal(byTitle.items[0].id, extra.id);
  assert(byTitle.items.every(row => !row.own && row.threadId === chosen.id));
  await read(f.owner, "reviews", { q: "%_", before: byName.page.next }, 400);
  await read(reviewer, "reviews", { q: "%_", before: byTitle.page.next }, 400);

  const active = { q: "e\u0301TE\u0301 手册", state: "approval" };
  const first = await read(author, "active", active);
  assert.equal(first.total, 45);
  const before = first.page.next;
  const tail = await read(author, "active", { ...active, before });
  assert.deepEqual(ids(first.items).concat(ids(tail.items)), jobs);
  assert.deepEqual(await read(author, "active", { ...active, after: tail.page.previous }), first);
  for (const query of [{ q: active.q }, { ...active, state: "queued" }, { state: "approval" }]) {
    await read(author, "active", { ...query, before }, 400);
  }

  await f.owner.decide(jobs[0], { action: "approve" });
  for (const id of jobs.slice(1)) await f.owner.decide(id, { action: "reject", rejectionReason: "Needs changes" });
  assert.equal((await read(author, "active", active)).total, 0);
  assert.equal((await read(author, "active", { ...active, state: "queued" })).total, 1);
  const history = { q: "手册", state: "rejected" };
  const rejected = await read(author, "history", history);
  assert.equal(rejected.total, 44);
  assert.equal((await read(author, "history", { q: "needs changes" })).total, 0);
  assert.equal((await read(reviewer, "history", history)).total, 0);
  await read(author, "history", { ...history, before }, 400);
  await author.decide(rejected.items.at(-1).id, { action: "dismiss", taskRevision: 2 });
  const rest = await read(author, "history", { ...history, before: rejected.page.next });
  assert.equal(rest.total, 43);
  assert.deepEqual(ids(rest.items), jobs.slice(41));
  await f.owner.edit(member.member.id, { [p.id]: 1 });
  await read(author, "history", history, 401);
  const fresh = await f.login(member.key);
  assert.equal((await read(fresh, "history", history)).total, 0);
  await read(fresh, "history", { ...history, before: rejected.page.next }, 400);
});

test("review search checks each eligible name and title once per page, including moved cursors", t => {
  const { searchKey } = require("../team/protocol/models.mjs");
  const setup = seed(t, 1200);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const ticket = store.invite(owner, {
      proof: setup.first.key, name: "Zoë", operationId: randomUUID(),
      initialGrants: { [setup.projectId]: { ownerId: owner.id, projectRevision: 1, bits: 3 } },
    });
    const { key } = store.join({ name: ticket.name, code: ticket.code });
    const author = store.session(store.login({ key }).session);
    db.run("UPDATE threads SET title='Équipe' WHERE id=?", setup.thread(1));
    const submit = (actor, n) => store.submit(actor, setup.thread(n), {
      message: "Private request", operationId: randomUUID(), projectRevision: 1,
    });
    const jobs = Array.from({ length: 63 }, () => submit(author, 1));
    submit(author, 2);
    submit(owner, 3);
    db.db.exec("ANALYZE");
    const checks = [];
    db.db.function("team_lower", { deterministic: true, directOnly: true }, value => {
      checks.push(value);
      return searchKey(value);
    });
    const read = (q, cursor) => {
      checks.length = 0;
      const result = store.taskPage(owner, setup.projectId, "reviews", { q, ...cursor });
      assert.equal(checks.length, new Set(checks).size);
      return result;
    };
    const page = read("ÉQUIPE");
    assert.equal(page.total, 63);
    assert.equal(page.items.length, 40);
    assert.deepEqual(checks.sort(), ["Session 2", "Zoë", "Équipe"].sort());
    const next = read("ÉQUIPE", { before: page.page.next });
    assert.equal(next.total, 63);
    assert.deepEqual(read("ÉQUIPE", { after: next.page.previous }), page);
    assert.deepEqual(ids([...page.items, ...next.items]), ids(jobs).reverse());
    assert.equal(read("zoë").total, 64);
    // A name match must not keep a retired conversation in the total.
    store.removeThread(owner, setup.thread(2), { proof: setup.first.key, projectRevision: 1, operationId: randomUUID() });
    const remaining = read("zoë");
    assert.equal(remaining.total, 63);
    assert.equal(read("zoë", { before: remaining.page.next }).items.length, 23);
    assert.equal(read("Unrelated").total, 0);
    for (const item of next.items) store.decide(owner, item.id, {
      operationId: randomUUID(), action: "reject", taskRevision: 1, projectRevision: 1,
    });
    const emptied = read("ÉQUIPE", { before: page.page.next });
    assert.equal(emptied.total, 40);
    assert.equal(emptied.items.length, 0);
    assert.deepEqual(emptied.page, { previous: null, next: null });
    assert.deepEqual(checks.sort(), ["Zoë", "Équipe"].sort());
    // The previous anchor is gone. All remaining rows fit on one page.
    const only = read("ÉQUIPE", { after: next.page.previous });
    assert.deepEqual(only.items, page.items);
    assert.deepEqual(only.page, { previous: null, next: null });
  } finally { db.close(); }
});

test("task pages look up titles and previews by key after a one-thread team grows", t => {
  const setup = seed(t, 1);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    const addTasks = first => db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
      SELECT id,id,'sample',?,1,project,1,id,'Request',created,'failed' FROM threads
      WHERE rowid BETWEEN ? AND 96 ORDER BY rowid`, owner.id, first);
    addTasks(1);
    db.db.exec("ANALYZE");
    db.write(() => {
      db.run(`WITH RECURSIVE rows(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM rows WHERE i<512)
        INSERT INTO threads(id,project,title,created,updated)
        SELECT printf('%032x',i),?,CASE WHEN i%2=0 THEN 'Équipe' ELSE 'Other' END,i,i FROM rows`, setup.projectId);
      addTasks(2);
      const other = setup.thread(1000);
      db.run("INSERT INTO projects(id,device,name,active,revision) VALUES(?,'Desk','Other',1,1)", other);
      db.run("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,'Équipe',1,1)", other, other);
      db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
        SELECT printf('%032x',1000+rowid),printf('%032x',1000+rowid),'sample',?,1,?,1,?,'Other',created,'failed'
        FROM threads`, owner.id, other, other);
    });
    const pages = t.mock.method(db, "all"), probes = t.mock.method(db, "one");
    for (const query of [{}, { q: "quipe" }, { q: "ÉQUIPE" }]) {
      const read = cursor => store.taskPage(owner, setup.projectId, "history", { ...query, ...cursor });
      const first = read();
      const second = read({ before: first.page.next });
      assert.deepEqual(read({ after: second.page.previous }), first);
      const expected = Array.from({ length: 96 }, (_, i) => 96 - i).filter(n => !query.q || n % 2 === 0);
      assert.equal(first.total, expected.length);
      assert.equal(second.total, expected.length);
      assert.deepEqual([...first.items, ...second.items].map(item => item.seq), expected.slice(0, 80));
    }
    const reads = [...pages.mock.calls, ...probes.mock.calls].filter(call => call.arguments[0].includes("JOIN threads t"));
    assert(reads.length >= 9);
    for (const { arguments: [sql, ...args] } of reads) {
      const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
      assert(plan.some(row => /^SEARCH t .*\(id=\?\)/.test(row.detail)));
      assert(plan.some(row => row.detail.includes("SEARCH j USING INDEX history_page")));
      assert(!plan.some(row => /^SCAN [tj]\b/.test(row.detail)));
    }
  } finally { db.close(); }
});

test("history reads stay within the current revisions and preview only one page after ANALYZE", t => {
  const setup = seed(t, 32);
  const db = openTeam(setup.dir);
  try {
    const store = new TeamStore(db);
    const owner = store.session(store.login({ key: setup.first.key }).session);
    // A replacement retains old history. Only the latest 256 requests belong
    // to the current grant, even if thousands of earlier jobs share its state.
    db.write(() => {
      db.run("UPDATE projects SET revision=2 WHERE id=?", setup.projectId);
      db.run(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<2256)
        INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state,due)
        SELECT printf('%032x',i),printf('%032x',i),'sample',?,1,?,CASE WHEN i>2000 THEN 2 ELSE 1 END,
          printf('%032x',1+i%32),'Request',1700000000000+i,'missed',1700000000000+i FROM rows`,
      owner.id, setup.projectId);
      // Many occasional authors bias SQLite's average rows per member.
      // With a cursor the planner can switch to member_queue and sort
      // the entire remaining history of this unusually busy author.
      db.db.exec(`INSERT INTO members(id,name,login,role,active,revision,key_hash,created)
        SELECT id,title,title,'member',1,1,id,created FROM threads;
        INSERT INTO grants(member,project,bits) SELECT id,project,3 FROM threads;
        INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state)
        SELECT printf('%032x',3000+rowid),id,'sample',id,1,project,2,id,'Other',created,'approval' FROM threads;
        UPDATE threads SET title='Équipe '||title`);
    });
    db.db.exec("ANALYZE");
    // Instrument the SQL projection so a sort that reads every prompt is
    // visible even when the response is limited to the right number of rows.
    let previews = 0;
    db.db.function("substr", { deterministic: true, directOnly: true }, (value, start, size) => {
      previews++;
      return value.slice(start - 1, start - 1 + size);
    });
    const { searchKey } = require("../team/protocol/models.mjs");
    let titles = 0;
    db.db.function("team_lower", { deterministic: true, directOnly: true }, value => {
      titles++;
      return searchKey(value);
    });
    const pages = t.mock.method(db, "all"), counts = t.mock.method(db, "one");
    const statements = new Map();
    for (const query of [{}, { state: "missed" }, { q: "session" }, { q: "ÉQUIPE" }, { state: "missed", q: "ÉQUIPE" }]) {
      const read = (cursor, start) => {
        pages.mock.resetCalls();
        counts.mock.resetCalls();
        previews = titles = 0;
        const result = store.taskPage(owner, setup.projectId, "history", { ...query, ...cursor });
        assert.equal(result.total, 256);
        assert.equal(result.items.length, 40);
        assert(result.items.every((item, i) => item.seq === start - i && item.preview === "Request" && item.author === owner.name));
        // A search already knows both boundaries. Only ordinary pages
        // with more rows in the requested direction need a lookahead.
        const more = cursor.after ? result.page.previous : result.page.next;
        assert.equal(previews, !query.q && more ? 41 : 40);
        assert.equal(titles, query.q === "ÉQUIPE" ? 32 : 0);
        const reads = [...pages.mock.calls, ...counts.mock.calls].filter(call => call.arguments[0].includes("FROM jobs j"));
        assert.equal(reads.length, query.q ? 1 : cursor.before || cursor.after ? 3 : 2);
        for (const { arguments: [sql, ...args] } of reads) statements.set(sql, args);
        return result;
      };
      const first = read({}, 2256);
      const second = read({ before: first.page.next }, 2216);
      const third = read({ before: second.page.next }, 2176);
      assert.deepEqual(read({ after: third.page.previous }, 2216), second);
      assert.deepEqual(read({ after: second.page.previous }, 2256), first);
    }
    for (const [sql, args] of statements) {
      const plan = db.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
      assert(plan.some(row => row.detail.includes("history_page")));
    }
  } finally { db.close(); }
});

test("search keeps the same Unicode matches when a local task list grows into multiple pages", async t => {
  const f = await service(t);
  const project = await f.project("Pİ", true);
  const invite = await f.owner.invite("İpek", {
    [project.id]: { bits: 3, projectRevision: 1, ownerId: f.owner.member.id },
  });
  const writer = await f.login((await f.anonymous("auth/claims", { name: invite.name, code: invite.code })).key);
  const title = "Release Pİ";
  const thread = await start(f.owner, project, title);
  const path = projectPath(project);
  assert.deepEqual(ids((await f.owner.call("admin/members?q=i")).items), [writer.member.id]);
  assert.deepEqual(ids((await writer.call("projects?q=pi")).items), [project.id]);
  assert.deepEqual(ids((await writer.call(path + "/threads?q=PI")).items), [thread.id]);
  assert.deepEqual(ids((await writer.call(path + "/threads?q=" + encodeURIComponent("\u0307"))).items), [thread.id]);
  const all = [];
  for (let i = 0; i < 41; i++) all.unshift((await submit(writer, thread, "Draft " + i)).id);
  for (const [actor, query] of [[writer, "active?q=pi"], [f.owner, "reviews?q=i"]]) {
    const url = path + "/tasks/" + query;
    const first = await actor.call(url);
    assert.equal(first.total, all.length);
    const second = await actor.call(url + "&before=" + first.page.next);
    assert.deepEqual(ids([...first.items, ...second.items]), all);
  }
  // The combining dot is part of the normalized name and stays significant.
  assert.equal((await f.owner.call(path + "/tasks/reviews?q=ipek")).total, 0);
});
