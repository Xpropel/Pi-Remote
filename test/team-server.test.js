"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { service } = require("./helpers/team");
const { authLimit, clientAddress, appendVary, local, makeWebCspBuilder } = require("../team/server");
const { RESPONSE_BYTES } = require("../team/jobs");

const chat = (f, project) => f.owner.call("projects/" + project.id + "/sessions", { title: "Same title" });
const post = (account, t, data = {}, status) => account.call("sessions/" + t.id + "/messages",
  { request: randomUUID(), message: "approved text", ...data }, status);

test("a key resolves a unique identity. A code is scoped to its recipient, purpose and team", async t => {
  const f = await service(t);
  const second = await service(t);
  const { owner, anonymous } = f;
  const info = await anonymous("info");
  assert.equal(info.mode, "team");
  assert.equal(info.id, f.first.id);
  const invite = await owner.call("invites", { ...await owner.guard(), name: "妮妮" });
  await anonymous("join", { code: invite.code, name: "Owner" }, 401);
  await second.anonymous("join", { name: invite.name, code: invite.code }, 401);
  await anonymous("login", { key: invite.code }, 401);
  const input = { code: invite.code, name: invite.name };
  const member = await anonymous("join", input);
  await anonymous("join", input, 401);
  await anonymous("login", { key: member.key, role: "admin" }, 400);
  await anonymous("login", { key: member.key, member: owner.member.id }, 400);
  await anonymous("login", { key: owner.session }, 401);
  await second.anonymous("login", { key: member.key }, 401);
  const user = await f.login(member.key);
  assert.equal(user.member.name, invite.name);
  assert.equal(user.member.role, "member");
  assert.deepEqual((await user.call("self")).projects, []);
  await user.call("members", null, 403);
  await user.call("audit", null, 403);
  await user.call("invites", { ...await owner.guard(), name: "Other" }, 403);
  await owner.call("invites", { ...await owner.guard(), name: "ＯＷＮＥＲ" }, 409);
  const audit = JSON.stringify(await owner.call("audit"));
  for (const text of [invite.code, member.key, owner.key, owner.session]) assert(!audit.includes(text));
  await user.call("logout", {});
  await user.call("self", null, 401);
});

test("disable and reset invalidate keys, all open sessions and prior unclaimed codes", async t => {
  const f = await service(t);
  const { owner, anonymous } = f;
  const member = await f.member("Editor");
  const other = await f.login(member.key);
  const viewer = await f.connect(other.session);
  const path = "members/" + member.member.id + "/reset";
  await owner.call(path, { ...await owner.guard(), proof: other.key }, 403);
  const reset = await owner.call(path, await owner.guard());
  assert.equal(await viewer.closed, 4001);
  await other.call("self", null, 401);
  await member.call("self", null, 401);
  await anonymous("login", { key: member.key }, 401);
  const replacement = await owner.call(path, await owner.guard());
  await anonymous("join", { name: reset.name, code: reset.code }, 401);
  const result = await anonymous("join", { name: reset.name, code: replacement.code });
  assert.notEqual(member.key, result.key);
  const renewed = await f.login(result.key);
  assert.equal(renewed.member.id, member.member.id);
  await owner.edit(member.member.id, {}, { active: false });
  await renewed.call("self", null, 401);
  const newCode = await owner.edit(member.member.id, {});
  await anonymous("login", { key: result.key }, 401);
  assert.ok(newCode.code);
});

test("role changes retain the member key and apply atomically with last-admin and version checks", async t => {
  const f = await service(t);
  const { owner } = f;
  const member = await f.member("Editor");
  await owner.edit(owner.member.id, undefined, { role: "member" }, 409);
  await owner.edit(owner.member.id, undefined, { active: false, role: "admin" }, 409);
  await owner.edit(owner.member.id, {}, { role: "admin" }, 403);
  await owner.edit(member.member.id, {}, { role: "admin" });
  await member.call("self", null, 401);
  const admin = await f.login(member.key);
  assert.equal(admin.member.role, "admin");
  const stale = await admin.guard();
  await owner.edit(owner.member.id, undefined);
  await admin.call("members/" + admin.member.id, { ...stale, active: false, role: "admin" }, 409, "PATCH");
  await admin.edit(admin.member.id, undefined, { active: false, role: "admin" }, 409);
  assert.equal((await f.login(owner.key)).member.role, "member");
  assert.equal((await admin.call("members")).members.filter(m => m.role === "admin").length, 1);
});

test("same project and session names on different devices never imply the same grants", async t => {
  const f = await service(t);
  const { owner } = f;
  const a = await f.project("Laptop"), b = await f.project("Desktop"), c = await f.project("Server", false, false);
  const ta = await chat(f, a), tb = await chat(f, b);
  await owner.call("projects/" + c.id, null, 404);
  const member = await f.member("Author");
  await owner.edit(member.member.id, { [a.id]: 4 }, {}, 400);
  await owner.edit(member.member.id, { [a.id]: 1, [b.id]: 11 });
  const user = await f.login(member.key);
  const projects = (await user.call("self")).projects;
  assert.equal(projects.length, 2);
  assert.deepEqual((await user.call("projects/" + a.id)).files, []);
  const file = (await user.call("projects/" + b.id)).files[0];
  assert.equal((await user.call("projects/" + b.id + "/files/" + file.id)).content, "Shared on Desktop");
  await user.call("projects/" + a.id + "/files/" + file.id, null, 403);
  await user.call("projects/" + c.id, null, 404);
  await user.call("sessions/" + ta.id);
  await post(user, ta, {}, 403);
  await user.call("projects/" + b.id + "/sessions", { title: "new" }, 403);
  await post(user, tb, { due: Date.now() + 20_000 }, 403);
  await post(user, tb);
  assert.deepEqual((await owner.call("projects/" + b.id)).pending, []);
  await owner.edit(member.member.id, { [a.id]: 1 });
  await user.call("self", null, 401);
  const fresh = await f.login(member.key);
  await fresh.call("sessions/" + tb.id, null, 404);
  assert.equal((await fresh.call("self")).projects.length, 1);
});

test("revocation stops active streaming, rejects late output and cannot revive earlier work", async t => {
  const f = await service(t);
  const { owner } = f;
  const p = await f.project("Host");
  const thread = await chat(f, p);
  const member = await f.member("Editor");
  const grants = { [p.id]: 127 };
  await owner.edit(member.member.id, grants);
  const user = await f.login(member.key);
  const ws = await f.connect(user.session);
  ws.send({ type: "watch", thread: thread.id });
  const host = await f.connect(p.key, true);
  const request = randomUUID();
  const job = await post(user, thread, { request });
  assert.equal((await post(user, thread, { request })).id, job.id);
  await post(user, thread, { request, message: "different input" }, 409);
  const offer = await host.wait("offer");
  assert.equal(offer.id, job.id);
  assert.equal(offer.message, undefined);
  host.send({ type: "claim", id: offer.id });
  const run = await host.wait("run");
  assert.equal(run.message, "approved text");
  host.send({ type: "delta", id: run.id, text: "first" });
  assert.equal((await ws.wait("delta")).text, "first");
  await post(user, thread);
  await post(user, thread, { due: Date.now() + 60_000 });
  await owner.edit(user.member.id, {});
  assert.equal((await host.wait("abort")).id, run.id);
  assert.equal(await ws.closed, 4001);
  host.send({ type: "result", id: run.id, state: "done", text: "late" });
  await owner.edit(user.member.id, grants);
  const fresh = await f.login(member.key);
  assert.deepEqual((await fresh.call("projects/" + p.id)).pending, []);
  assert.deepEqual((await fresh.call("sessions/" + thread.id)).messages.map(m => m.body), ["approved text"]);
  await post(fresh, thread, { request }, 409);
  const next = await post(fresh, thread);
  assert.equal((await host.wait("offer")).id, next.id);
  await owner.call("projects/" + p.id, await owner.guard(), 200, "DELETE");
  assert.equal(await host.closed, 4001);
  await fresh.call("sessions/" + thread.id, null, 404);
  assert.notEqual((await f.project("Host")).id, p.id);
});

test("rate limits ignore forwarded headers by default, honor them only with trustProxy, and isolate surfaces", async t => {
  const untrusted = await service(t);
  for (let i = 0; i < 20; i++) {
    const res = await fetch(untrusted.api + "login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113." + (i + 1) },
      body: JSON.stringify({ key: "bad-attempt-" + i }),
    });
    assert.equal(res.status, 401);
  }
  const blocked = await fetch(untrusted.api + "login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.99" },
    body: JSON.stringify({ key: untrusted.first.key }),
  });
  assert.equal(blocked.status, 429);

  // Separate buckets: login lockout must not block authenticated WS or admin proof verification.
  const ws = await untrusted.connect(untrusted.owner.session);
  ws.ws.close();
  await untrusted.owner.call("invites", { ...await untrusted.owner.guard(), name: "Allowed" });

  // Empty proof must not penalize admin, login, or WS buckets.
  for (let i = 0; i < 25; i++) {
    const version = (await untrusted.owner.call("members")).version;
    await untrusted.owner.call("invites", { version, proof: "", name: "Empty" + i }, 403);
    await untrusted.owner.call("invites", { version, proof: "   ", name: "Space" + i }, 403);
  }
  await untrusted.owner.call("invites", { ...await untrusted.owner.guard(), name: "StillWorks" });
  const ws2 = await untrusted.connect(untrusted.owner.session);
  ws2.ws.close();

  // Explicit trustProxy honors the validated right-most X-Forwarded-For hop only.
  const proxied = await service(t, undefined, { trustProxy: true });
  for (let i = 0; i < 20; i++) {
    const res = await fetch(proxied.api + "login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.2, 198.51.100.1" },
      body: JSON.stringify({ key: "bad-proxy-" + i }),
    });
    assert.equal(res.status, 401);
  }
  const sameClient = await fetch(proxied.api + "login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.7, 198.51.100.1" },
    body: JSON.stringify({ key: proxied.first.key }),
  });
  assert.equal(sameClient.status, 429);
  const otherClient = await fetch(proxied.api + "login", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.2" },
    body: JSON.stringify({ key: proxied.first.key }),
  });
  assert.equal(otherClient.status, 200);
});

test("clientAddress parsing and authLimit eviction preserve active blocks", () => {
  const req = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });
  assert.equal(clientAddress(req("::ffff:127.0.0.1", { "x-forwarded-for": "198.51.100.5" }), false), "127.0.0.1");
  assert.equal(clientAddress(req("127.0.0.1", { "x-forwarded-for": "198.51.100.9, 198.51.100.5:443" }), true), "198.51.100.5");
  assert.equal(clientAddress(req("127.0.0.1", { "x-forwarded-for": "198.51.100.9, invalid", "x-real-ip": "198.51.100.8" }), true), "127.0.0.1");
  assert.equal(clientAddress(req("127.0.0.1", { "x-real-ip": "[2001:db8:1:2::99]:8080" }), true), "2001:db8:1:2::/64");
  assert.equal(clientAddress(req("127.0.0.1", { "x-forwarded-for": "::ffff:203.0.113.42" }), true), "203.0.113.42");

  let now = 1_000_000;
  const limiter = authLimit({ now: () => now });
  // blocked() must not allocate entries.
  for (let i = 0; i < 5000; i++) assert.equal(limiter.blocked("ws", "clean-" + i), false);
  assert.equal(limiter.size("ws"), 0);

  // Fill with expiring noise, advance clock past expiry, keep one active attacker.
  for (let i = 0; i < 4095; i++) limiter.fail("login", "old-" + i);
  now += 50_000;
  for (let i = 0; i < 20; i++) limiter.fail("login", "attacker");
  assert.equal(limiter.blocked("login", "attacker"), true);
  now += 20_000; // old-* expired, attacker still active for 40s more.
  limiter.fail("login", "new-user");
  assert.equal(limiter.blocked("login", "attacker"), true);
  assert.equal(limiter.size("login"), 2);

  // When full with no expired entries, evict non-blocked entries before blocked attackers.
  for (let i = 0; i < 4094; i++) limiter.fail("admin", "single-" + i);
  for (let i = 0; i < 20; i++) limiter.fail("admin", "admin-attacker");
  limiter.fail("admin", "extra");
  assert.equal(limiter.blocked("admin", "admin-attacker"), true);
});

test("oversized delta and invalid finish fail only that turn without closing the worker socket", async t => {
  const f = await service(t);
  const p = await f.project("RobustHost");
  const thread = await chat(f, p);
  const host = await f.connect(p.key, true);

  // 1) Streaming delta exceeding 192 KiB.
  const job1 = await post(f.owner, thread, { message: "huge stream" });
  await host.wait("offer");
  host.send({ type: "claim", id: job1.id });
  await host.wait("run");
  host.send({ type: "delta", id: job1.id, text: "a".repeat(RESPONSE_BYTES + 10) });
  const abort = await host.wait("abort");
  assert.equal(abort.id, job1.id);
  assert.equal(abort.reason, "response_too_large");
  // Simulate trailing in-flight delta and result arriving after server aborted.
  host.send({ type: "delta", id: job1.id, text: "late-chunk" });
  host.send({ type: "result", id: job1.id, state: "done", text: "ignored" });

  // 2) finish() validation failure (oversized final result, empty text, invalid state).
  for (const bad of [
    { state: "done", text: "b".repeat(RESPONSE_BYTES + 1) },
    { state: "done", text: "   " },
    { state: "bogus", text: "nope" },
  ]) {
    const job = await post(f.owner, thread, { message: "bad finish" });
    const offer = await host.wait("offer");
    assert.equal(offer.id, job.id);
    host.send({ type: "claim", id: job.id });
    await host.wait("run");
    host.send({ type: "result", id: job.id, ...bad });
    const errFrame = await host.wait("turn_error");
    assert.equal(errFrame.id, job.id);
  }

  // 3) Same WS connection still processes a valid turn afterward.
  const good = await post(f.owner, thread, { message: "still alive" });
  const offerGood = await host.wait("offer");
  assert.equal(offerGood.id, good.id);
  host.send({ type: "claim", id: good.id });
  await host.wait("run");
  host.send({ type: "result", id: good.id, state: "done", text: "ok" });
  let history;
  for (let i = 0; i < 40; i++) {
    history = (await f.owner.call("sessions/" + thread.id)).messages;
    if (history.at(-1)?.body === "ok") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(history.at(-1).body, "ok");
  const pending = (await f.owner.call("projects/" + p.id)).pending;
  assert.equal(pending.length, 4);
  assert(pending.every(item => item.state === "failed"));
  assert.equal(host.ws.readyState, 1);
});

test("CSP, case-insensitive local host check, and Vary: Origin merging work cleanly", async t => {
  assert.equal(local("LOCALHOST"), true);
  assert.equal(local("LocalHost"), true);
  assert.equal(local("localhost.evil"), false);

  const headers = new Map([["vary", "Accept-Encoding"]]);
  const mockRes = {
    getHeader: k => headers.get(k.toLowerCase()),
    setHeader: (k, v) => headers.set(k.toLowerCase(), v),
  };
  appendVary(mockRes, "Origin");
  appendVary(mockRes, "origin");
  assert.equal(headers.get("vary"), "Accept-Encoding, Origin");

  const f = await service(t, undefined, { allowedOrigins: ["https://viewer.example"] });
  const apiRes = await fetch(f.api + "info", { headers: { Origin: "https://viewer.example" } });
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  assert.match(apiRes.headers.get("vary") || "", /\bOrigin\b/);
  const noOriginRes = await fetch(f.api + "info");
  assert.match(noOriginRes.headers.get("vary") || "", /\bOrigin\b/);

  const pageRes = await fetch(f.base + "/?team=1");
  const csp = pageRes.headers.get("content-security-policy") || "";
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /font-src 'self' data:/);
  assert.match(csp, /img-src 'self' data: blob:/);
  assert.match(csp, /style-src 'self' 'unsafe-inline'/);
  assert.match(csp, new RegExp(`connect-src 'self' ws://127\\.0\\.0\\.1:${f.app.port} https://viewer\\.example wss://viewer\\.example https: wss: http://localhost:\\* http://127\\.0\\.0\\.1:\\* http://\\[::1\\]:\\* ws://localhost:\\* ws://127\\.0\\.0\\.1:\\* ws://\\[::1\\]:\\*`));
  assert.doesNotMatch(csp, /connect-src[^;]*\s(?:http:|ws:|\*)(?:\s|;|$)/);
  assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-eval/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-csp-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, "index.html"), "<html><head><script>\r\nconsole.log(1);\r\n</script><script src=\"/app.js\"></script></head></html>");
  const builder = makeWebCspBuilder(tmp, "https://group.example", ["https://viewer.example"], undefined);
  const built = builder({ headers: { host: "127.0.0.1:8443" } });
  assert.match(built, /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
  assert.match(built, /connect-src 'self' wss:\/\/group\.example https:\/\/viewer\.example wss:\/\/viewer\.example https: wss: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\* http:\/\/\[::1\]:\* ws:\/\/localhost:\* ws:\/\/127\.0\.0\.1:\* ws:\/\/\[::1\]:\*/);
  assert.doesNotMatch(built, /connect-src[^;]*\s(?:http:|ws:|\*)(?:\s|;|$)/);
});

test("own active jobs survive history pagination, review pages check current grants and never expose history", async t => {
  const f = await service(t);
  const p = await f.project("Pager", true);
  const path = "projects/" + p.id;
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(reviewer.member.id,{[p.id]:35});
  const approver = await f.login(reviewer.key);
  const writer = await f.member("Writer");
  await f.owner.edit(writer.member.id,{[p.id]:3});
  const guest = await f.login(writer.key);
  const thread = await chat(f,p);
  const scheduled = await post(f.owner,thread,{message:"later",due:Date.now()+600000});
  await approver.call("jobs/"+scheduled.id,{action:"approve"});
  const rejected = new Set();
  for (let n=0;n<201;n++) {
    const job = await post(f.owner,thread,{message:"past "+n});
    await approver.call("jobs/"+job.id,{action:"reject"});
    rejected.add(job.id);
  }
  const first = await f.owner.call(path);
  assert.equal(first.pendingTotal,202);
  assert.equal(first.history.total,201);
  assert.equal(first.pending[0].id,scheduled.id);
  assert.equal(first.pending[0].state,"queued");
  const seen = new Set();
  let page = {items:first.pending.slice(1),next:first.history.next};
  for (;;) {
    assert(page.items.length<=40);
    for (const item of page.items) {
      assert.equal(item.state,"rejected");
      assert(!seen.has(item.id));
      seen.add(item.id);
    }
    if (!page.next) break;
    page = await f.owner.call(path+"/history?before="+page.next);
  }
  assert.deepEqual(seen,rejected);
  assert.equal((await approver.call(path+"/history")).total,0);
  await guest.call(path+"/reviews",null,403);
  await approver.call(path+"/reviews?before=bad",null,400);
  assert.equal((await approver.call(path+"/reviews")).total,0);
  await f.owner.call("jobs/"+scheduled.id,{action:"cancel"});
  assert.equal((await f.owner.call(path)).pendingTotal,201);
});

test("removing a reviewer's permissions notifies the submitting member without a page reload", async t => {
  const f = await service(t);
  const p = await f.project("Notifications", true);
  const thread = await chat(f,p);
  const member = await f.member("Author");
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(member.member.id,{[p.id]:3});
  await f.owner.edit(reviewer.member.id,{[p.id]:35});
  const author = await f.login(member.key);
  const approver = await f.login(reviewer.key);
  const viewer = await f.connect(author.session);
  const job = await post(author, thread);
  await viewer.wait("refresh");
  await approver.call("jobs/"+job.id,{action:"approve"});
  await viewer.wait("refresh");
  const state = async () => (await author.call("projects/"+p.id)).pending[0].state;
  assert.equal(await state(),"queued");
  await f.owner.edit(reviewer.member.id,{}, {impact:{running:0,queued:1}});
  await viewer.wait("refresh");
  assert.equal(await state(),"interrupted");
});
