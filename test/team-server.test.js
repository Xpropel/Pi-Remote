"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const http = require("node:http");
const { once } = require("node:events");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { limits } = require("../team/protocol/models.mjs");
const { authLimit, clientAddress, appendVary, local, makeWebCspBuilder } = require("../team/server");
const { RESPONSE_BYTES } = require("../team/jobs");

const chat = (f, project) => f.owner.start(project.id, { title: "Same title" });
const post = (account, t, data = {}, status) => account.submit(t.id, { operationId: randomUUID(), message: "approved text", ...data }, status);

test("a key resolves a unique identity. A code is scoped to its recipient, purpose and team", async t => {
  const f = await service(t);
  const second = await service(t);
  const { owner, anonymous } = f;
  const info = await anonymous("service");
  assert.equal(info.mode, "team");
  assert.equal(info.team.id, f.first.id);
  const invite = await owner.invite("妮妮");
  await anonymous("auth/claims", { code: invite.code, name: "Owner" }, 401);
  await second.anonymous("auth/claims", { name: invite.name, code: invite.code }, 401);
  await anonymous("auth/sessions", { key: invite.code }, 401);
  const input = { code: invite.code, name: invite.name };
  const member = await anonymous("auth/claims", input);
  await anonymous("auth/sessions", { key: member.key, role: "admin" }, 400);
  await anonymous("auth/sessions", { key: member.key, member: owner.member.id }, 400);
  await anonymous("auth/sessions", { key: owner.session }, 401);
  await second.anonymous("auth/sessions", { key: member.key }, 401);
  const user = await f.login(member.key);
  await anonymous("auth/claims", input, 401);
  assert.equal(user.member.name, invite.name);
  assert.equal(user.member.role, "member");
  assert.deepEqual((await user.call("projects")).items, []);
  await user.call("admin/members", null, 403);
  await user.call("admin/audit", null, 403);
  await user.call("admin/invitations", { operationId: randomUUID(), proof: owner.key, name: "Other" }, 403);
  await owner.invite("ＯＷＮＥＲ", undefined, 409);
  const audit = JSON.stringify(await owner.call("admin/audit"));
  for (const text of [invite.code, member.key, owner.key, owner.session]) assert(!audit.includes(text));
  await user.call("auth/session", {}, 200, "DELETE");
  await user.call("me", null, 401);
});

test("disable and reset invalidate keys, all open sessions and prior unclaimed codes", async t => {
  const f = await service(t);
  const { owner, anonymous } = f;
  const member = await f.member("Editor");
  const other = await f.login(member.key);
  const viewer = await f.connect(other.session);
  const path = "admin/members/" + member.member.id + "/invitations";
  await owner.call(path, { ...await owner.guard(member.member.id), proof: other.key }, 403);
  const reset = await owner.call(path, await owner.guard(member.member.id));
  assert.equal(await viewer.closed, 4001);
  await other.call("me", null, 401);
  await member.call("me", null, 401);
  await anonymous("auth/sessions", { key: member.key }, 401);
  const replacement = await owner.call(path, await owner.guard(member.member.id));
  await anonymous("auth/claims", { name: reset.name, code: reset.code }, 401);
  const result = await anonymous("auth/claims", { name: reset.name, code: replacement.code });
  assert.notEqual(member.key, result.key);
  const renewed = await f.login(result.key);
  assert.equal(renewed.member.id, member.member.id);
  await owner.edit(member.member.id, {}, { active: false });
  await renewed.call("me", null, 401);
  const newCode = await owner.edit(member.member.id, {});
  await anonymous("auth/sessions", { key: result.key }, 401);
  assert.ok(newCode.invitation.code);
});

test("role changes retain the member key and apply atomically with last-admin and version checks", async t => {
  const f = await service(t);
  const { owner } = f;
  const member = await f.member("Editor");
  await owner.edit(owner.member.id, undefined, { role: "member" }, 409);
  await owner.edit(owner.member.id, undefined, { active: false, role: "admin" }, 409);
  const project = await f.project("Private");
  await owner.edit(owner.member.id, { [project.id]: 1 }, { role: "admin" }, 403);
  await owner.edit(member.member.id, {}, { role: "admin" });
  await member.call("me", null, 401);
  const admin = await f.login(member.key);
  assert.equal(admin.member.role, "admin");
  const stale = await admin.planEdit(admin.member.id, undefined, { active: false, role: "admin" });
  await owner.edit(owner.member.id, undefined);
  await admin.call("admin/members/" + admin.member.id, stale, 409, "PATCH");
  await admin.edit(admin.member.id, undefined, { active: false, role: "admin" }, 409);
  assert.equal((await f.login(owner.key)).member.role, "member");
  assert.equal((await admin.call("admin/members")).items.filter(m => m.role === "admin").length, 1);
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
  const projects = (await user.call("projects")).items;
  assert.equal(projects.length, 2);
  assert.deepEqual((await user.call("projects/" + a.id)).files, []);
  const file = (await user.call("projects/" + b.id)).files[0];
  assert.equal((await user.call("projects/" + b.id + "/files/" + file.id)).content, "Shared on Desktop");
  await user.call("projects/" + a.id + "/files/" + file.id, null, 403);
  await user.call("projects/" + c.id, null, 404);
  await user.history(ta.id);
  await post(user, ta, {}, 403);
  await user.start(b.id, { title: "new" }, 403);
  await post(user, tb, { due: Date.now() + 20_000 }, 403);
  await post(user, tb);
  assert.equal((await owner.summary(b.id)).total, 0);
  await owner.edit(member.member.id, { [b.id]: 0 });
  await user.call("me", null, 401);
  const fresh = await f.login(member.key);
  await fresh.history(tb.id, 404);
  assert.equal((await fresh.call("projects")).items.length, 1);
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
  await ws.watch(p.id, thread.id);
  const host = await f.connect(p.key, true);
  const operationId = randomUUID();
  const job = await post(user, thread, { operationId });
  assert.equal((await post(user, thread, { operationId })).id, job.id);
  await post(user, thread, { operationId, message: "different input" }, 409);
  const offer = await host.wait("offer");
  assert.equal(offer.taskId, job.id);
  assert.equal(offer.message, undefined);
  host.send({ type: "claim", taskId: offer.taskId });
  const run = await host.wait("run");
  assert.equal(run.message, "approved text");
  host.send({ type: "progress", offset: 0, taskId: run.taskId, text: "first" });
  assert.equal((await ws.wait("progress")).text, "first");
  await post(user, thread);
  await post(user, thread, { due: Date.now() + 60_000 });
  await owner.edit(user.member.id, { [p.id]: 0 });
  assert.equal((await host.wait("abort")).taskId, run.taskId);
  assert.equal(await ws.closed, 4001);
  host.send({ type: "result", taskId: run.taskId, state: "done", text: "late" });
  await owner.edit(user.member.id, grants);
  const fresh = await f.login(member.key);
  assert.equal((await fresh.summary(p.id)).total, 0);
  assert.deepEqual((await fresh.history(thread.id)).items.map(m => m.body), ["approved text"]);
  await post(fresh, thread, { operationId }, 409);
  const next = await post(fresh, thread);
  assert.equal((await host.wait("offer")).taskId, next.id);
  await owner.call("admin/projects/" + p.id, { ...await owner.guard(), projectRevision: p.revision }, 200, "DELETE");
  assert.equal(await host.closed, 4001);
  await fresh.history(thread.id, 404);
  assert.notEqual((await f.project("Host")).id, p.id);
});

test("rate limits ignore forwarded headers by default, honor them only with trustProxy, and isolate surfaces", async t => {
  const untrusted = await service(t);
  for (let i = 0; i < 20; i++) {
    const res = await fetch(untrusted.api + "auth/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113." + (i + 1) },
      body: JSON.stringify({ key: "bad-attempt-" + i }),
    });
    assert.equal(res.status, 401);
  }
  const blocked = await fetch(untrusted.api + "auth/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.99" },
    body: JSON.stringify({ key: untrusted.first.key }),
  });
  assert.equal(blocked.status, 429);

  // Separate buckets: login lockout must not block authenticated WS or admin proof verification.
  const ws = await untrusted.connect(untrusted.owner.session);
  ws.ws.close();
  await untrusted.owner.invite("Allowed");

  // Empty proof must not penalize admin, login, or WS buckets.
  for (let i = 0; i < 25; i++) {
    await untrusted.owner.call("admin/invitations", { operationId: randomUUID(), proof: "", name: "Empty" + i }, 403);
    await untrusted.owner.call("admin/invitations", { operationId: randomUUID(), proof: "   ", name: "Space" + i }, 403);
  }
  await untrusted.owner.invite("StillWorks");
  const ws2 = await untrusted.connect(untrusted.owner.session);
  ws2.ws.close();

  // Explicit trustProxy honors the validated right-most X-Forwarded-For hop only.
  const proxied = await service(t, undefined, { trustProxy: true });
  for (let i = 0; i < 20; i++) {
    const res = await fetch(proxied.api + "auth/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.2, 198.51.100.1" },
      body: JSON.stringify({ key: "bad-proxy-" + i }),
    });
    assert.equal(res.status, 401);
  }
  const sameClient = await fetch(proxied.api + "auth/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-For": "203.0.113.7, 198.51.100.1" },
    body: JSON.stringify({ key: proxied.first.key }),
  });
  assert.equal(sameClient.status, 429);
  const otherClient = await fetch(proxied.api + "auth/sessions", {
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

test("retry windows share one clock sample and disappear exactly at expiry", () => {
  let now = 100, calls = 0;
  const limiter = authLimit({ max: 1, windowMs: 50, now: () => { calls++; return now; } });
  limiter.fail("login", "first");
  now = 120;
  limiter.fail("login", "second");
  const start = calls;
  assert.equal(limiter.remaining("login", "first"), 30);
  assert.equal(calls - start, 1);
  now = 150;
  assert.equal(limiter.blocked("login", "first"), false);
  assert.equal(limiter.size("login"), 1);
  assert.equal(limiter.remaining("login", "second"), 20);
  assert.equal(limiter.remaining("admin", "second"), 0);
  assert.equal(limiter.size("admin"), 0);
  now = 170;
  assert.equal(limiter.remaining("login", "second"), 0);
  assert.equal(limiter.size("login"), 0);
});

test("oversized delta and invalid finish fail only that turn without closing the worker socket", async t => {
  const f = await service(t);
  const p = await f.project("RobustHost");
  const thread = await chat(f, p);
  const host = await f.connect(p.key, true);

  // 1) Streaming delta exceeding 192 KiB.
  const job1 = await post(f.owner, thread, { message: "huge stream" });
  await host.wait("offer");
  host.send({ type: "claim", taskId: job1.id });
  await host.wait("run");
  host.send({ type: "progress", offset: 0, taskId: job1.id, text: "a".repeat(RESPONSE_BYTES + 10) });
  const abort = await host.wait("abort");
  assert.equal(abort.taskId, job1.id);
  assert.equal(abort.reason, "response_too_large");
  // Simulate trailing in-flight delta and result arriving after server aborted.
  host.send({ type: "progress", offset: 0, taskId: job1.id, text: "late-chunk" });
  host.send({ type: "result", taskId: job1.id, state: "done", text: "ignored" });

  // 2) finish() validation failure (oversized final result, empty text, invalid state).
  for (const bad of [
    { state: "done", text: "b".repeat(RESPONSE_BYTES + 1) },
    { state: "done", text: "   " },
    { state: "bogus", text: "nope" },
  ]) {
    const job = await post(f.owner, thread, { message: "bad finish" });
    const offer = await host.wait("offer");
    assert.equal(offer.taskId, job.id);
    host.send({ type: "claim", taskId: job.id });
    await host.wait("run");
    host.send({ type: "result", taskId: job.id, ...bad });
    const errFrame = await host.wait("settled", frame => frame.taskId === job.id);
    assert.equal(errFrame.disposition, "failed");
    assert.equal(errFrame.taskId, job.id);
  }

  // 3) Same WS connection still processes a valid turn afterward.
  const good = await post(f.owner, thread, { message: "still alive" });
  const offerGood = await host.wait("offer");
  assert.equal(offerGood.taskId, good.id);
  host.send({ type: "claim", taskId: good.id });
  await host.wait("run");
  host.send({ type: "result", taskId: good.id, state: "done", text: "ok" });
  let history;
  for (let i = 0; i < 40; i++) {
    history = (await f.owner.history(thread.id)).items;
    if (history.at(-1)?.body === "ok") break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(history.at(-1).body, "ok");
  const pending = (await f.owner.call("projects/" + p.id + "/tasks/history")).items;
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
  headers.set("vary", "*");
  appendVary(mockRes, "Origin");
  assert.equal(headers.get("vary"), "*");

  const f = await service(t, undefined, { allowedOrigins: ["https://viewer.example"] });
  const apiRes = await fetch(f.api + "service", { headers: { Origin: "https://viewer.example" } });
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  assert.match(apiRes.headers.get("vary") || "", /\bOrigin\b/);
  const noOriginRes = await fetch(f.api + "service");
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

test("team assets reuse the entry policy and a same-size page update refreshes the script hashes", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-entry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const index = path.join(dir, "index.html");
  const publish = version => {
    fs.writeFileSync(index, "<script>window.version=" + version + "</script>");
    fs.utimesSync(index, 1_600_000_000, 1_600_000_000);
  };
  publish(1);
  const builder = makeWebCspBuilder(dir, "https://viewer.example", [], undefined);
  const page = { headers: { host: "127.0.0.1:8443" } };
  const previous = builder(page);
  assert.match(previous, /'sha256-/);
  const f = await service(t);
  publish(2);
  const current = builder(page);
  assert.match(current, /'sha256-/);
  assert.notEqual(current, previous);

  const response = await fetch(f.base + "/?team=1");
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const entry = path.resolve(__dirname, "../web/index.html");
  const original = fs.statSync;
  let checks = 0;
  t.mock.method(fs, "statSync", function (file, ...args) {
    if (file === entry) checks++;
    return original.call(this, file, ...args);
  });
  for (const asset of ["favicon.svg", "icon-192.png", "manifest.webmanifest"]) {
    const result = await fetch(f.base + "/" + asset, { method: "HEAD" });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("content-security-policy"), response.headers.get("content-security-policy"));
  }
  assert.equal(checks, 0);

  const separate = makeWebCspBuilder(dir, undefined, [], undefined);
  const hashes = require("../relay/web").readInlineScriptHashes(dir);
  const first = separate({ headers: { host: "127.0.0.1:7001" } }, hashes);
  const second = separate({ headers: { host: "127.0.0.1:7002" } }, hashes);
  assert(first.includes("ws://127.0.0.1:7001"));
  assert(!second.includes("ws://127.0.0.1:7001"));
  assert(second.includes("ws://127.0.0.1:7002"));
});

test("own active jobs survive history pagination, review pages check current grants and never expose history", async t => {
  const f = await service(t);
  const p = await f.project("Pager", true);
  const path = "projects/" + p.id + "/tasks";
  const reviewer = await f.member("Reviewer");
  await f.owner.edit(reviewer.member.id,{[p.id]:35});
  const approver = await f.login(reviewer.key);
  const writer = await f.member("Writer");
  await f.owner.edit(writer.member.id,{[p.id]:3});
  const guest = await f.login(writer.key);
  const thread = await chat(f,p);
  const scheduled = await post(f.owner,thread,{message:"later",due:Date.now()+600000});
  await approver.decide(scheduled.id, {action:"approve"});
  const rejected = new Set();
  for (let n=0;n<201;n++) {
    const job = await post(f.owner,thread,{message:"past "+n});
    await approver.decide(job.id, {action:"reject"});
    rejected.add(job.id);
  }
  const first = await f.owner.summary(p.id);
  assert.equal(first.total,202);
  assert.equal(first.history,201);
  assert.equal(first.pending[0].id,scheduled.id);
  assert.equal(first.pending[0].state,"queued");
  const seen = new Set();
  let page = await f.owner.call(path + "/history");
  for (;;) {
    assert(page.items.length<=40);
    for (const item of page.items) {
      assert.equal(item.state,"rejected");
      assert(!seen.has(item.id));
      seen.add(item.id);
    }
    if (!page.page.next) break;
    page = await f.owner.call(path+"/history?before="+page.page.next);
  }
  assert.deepEqual(seen,rejected);
  assert.equal((await approver.call(path+"/history")).total,0);
  await guest.call(path+"/reviews",null,403);
  await approver.call(path+"/reviews?before=bad",null,400);
  assert.equal((await approver.call(path+"/reviews")).total,0);
  await f.owner.decide(scheduled.id, {action:"cancel",taskRevision:2});
  assert.equal((await f.owner.summary(p.id)).total,201);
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
  await viewer.watch(p.id);
  const job = await post(author, thread);
  await viewer.wait("change");
  await approver.decide(job.id, {action:"approve"});
  await viewer.wait("change");
  const state = async () => (await author.call("tasks/" + job.id)).state;
  assert.equal(await state(),"queued");
  await f.owner.edit(reviewer.member.id, { [p.id]: 0 });
  await viewer.wait("change");
  assert.equal(await state(),"interrupted");
});

test("lost and concurrent claims cannot consume the invitation or overwrite a committed member", async t => {
  const f = await service(t);
  const invitation = await f.owner.invite("Candidate");
  const input = { code: invitation.code, name: invitation.name };
  const lost = await f.anonymous("auth/claims", input);
  assert(lost.expires <= Date.now() + 15 * 60_000 && lost.expires <= invitation.expires);
  const target = "admin/members/" + invitation.id + "/grants";
  assert.equal((await f.owner.call(target)).member.activated, false);
  const attempts = await Promise.all([f.anonymous("auth/claims", input), f.anonymous("auth/claims", input)]);
  await f.anonymous("auth/sessions", { key: lost.key }, 401);
  const statuses = await Promise.all(attempts.map(async ({ key }) => {
    const result = await fetch(f.api + "auth/sessions", {
      method: "POST", body: JSON.stringify({ key }), headers: { "Content-Type": "application/json" },
    });
    await result.arrayBuffer();
    return result.status;
  }));
  assert.deepEqual([...statuses].sort(), [200, 401]);
  const winner = attempts[statuses.indexOf(200)];
  assert.equal((await f.login(winner.key)).member.id, invitation.id);
  assert.equal((await f.owner.call(target)).member.activated, true);
  await f.anonymous("auth/claims", input, 401);
  const log = (await f.owner.call("admin/audit")).items;
  assert.equal(log.filter(row => row.action === "join" && row.target === invitation.id).length, 1);
  assert.equal(log.filter(row => row.action === "prepare_join" && row.target === invitation.id).length, 3);
  for (const secret of [lost.key, ...attempts.map(item => item.key), input.code]) {
    assert(!JSON.stringify(log).includes(secret));
  }
});

test("a reset cancels pending activations and a disable clears grants and administrator status before re-enrollment", async t => {
  const f = await service(t);
  const p = await f.project("Account lifecycle");
  const invited = await f.owner.invite("Rin");
  const prepare = ticket => f.anonymous("auth/claims", { name: ticket.name, code: ticket.code });
  const stale = await prepare(invited);
  const reset = () => f.owner.guard(invited.id).then(guard => f.owner.call("admin/members/" + invited.id + "/invitations", guard));
  const current = await reset();
  await f.anonymous("auth/sessions", { key: stale.key }, 401);
  await f.anonymous("auth/claims", { name: invited.name, code: invited.code }, 401);
  const { key } = await prepare(current);
  await f.login(key);
  await f.owner.edit(invited.id, { [p.id]: 127 }, { role: "admin" });
  const admin = await f.login(key);
  const peer = await f.connect(admin.session);
  await peer.watch(p.id);
  await f.owner.edit(invited.id, undefined, { active: false, role: "admin" });
  assert.equal(await peer.closed, 4001);
  await f.anonymous("auth/sessions", { key }, 401);
  const suspended = (await f.owner.call("admin/members/" + invited.id + "/grants")).member;
  assert.equal(suspended.active, false);
  assert.equal(suspended.grantCount, 0);
  assert.equal(suspended.role, "member");
  const { invitation } = await f.owner.edit(invited.id, undefined);
  const next = await prepare(invitation);
  const replacement = await f.login(next.key);
  assert.equal(replacement.member.id, invited.id);
  assert.equal((await replacement.call("projects")).total, 0);
  await replacement.call("admin/members", null, 403);
  await replacement.call("projects/" + p.id, null, 404);
  const third = await reset();
  const pending = await prepare(third);
  await f.owner.edit(invited.id, undefined, { active: false });
  await f.anonymous("auth/sessions", { key: pending.key }, 401);
});

test("independent workers cannot target arbitrary grants or submit snapshots rejected by the CLI", async t => {
  const f = await service(t);
  const outsider = await f.member("Unrelated");
  const p = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Host", name: "Scope" });
  const { issue } = require("../team/access");
  const body = {
    code: p.code, projectId: p.id, hostKey: issue("host", f.first.id), approval: false, files: [], grantOwner: false,
  };
  await f.anonymous("hosts/enrollments", { ...body, grant: { name: outsider.member.name, bits: 127 } }, 400);
  for (const file of [
    { name: "auth.json", content: "fixture" }, { name: "archive.pem", content: "fixture" },
    { name: "credentials.json", content: "fixture" }, { name: "file.md", content: "-----BEGIN PRIVATE KEY-----" },
    { name: "session.md", content: "ptm1." + "a".repeat(32) + "." },
  ]) {
    const failure = await f.anonymous("hosts/enrollments", { ...body, files: [file] }, 400);
    assert(["file_name", "private_content"].includes(failure.code));
  }
  await f.anonymous("hosts/enrollments", { ...body, grantOwner: true });
  assert.equal((await outsider.call("projects")).total, 0);
  const ok = await f.owner.call("projects/" + p.id);
  assert.equal(ok.project.bits, 127);
  assert.equal(ok.project.owner.id, f.owner.member.id);
});

test("members can end their other logins without exposing bearer tokens, affecting other accounts or changing their key", async t => {
  const f = await service(t, undefined, { requireAdminProof: false });
  const one = await f.member("Devices");
  const two = await f.login(one.key);
  const first = await f.connect(one.session);
  const second = await f.connect(two.session);
  const admin = await f.connect(f.owner.session);
  const list = await one.call("me/sessions");
  const target = list.items.find(item => !item.current);
  const current = list.items.find(item => item.current);
  assert.equal(list.items.length, 2);
  assert.equal(target.online, true);
  assert.equal(current.online, true);
  assert.equal(target.platform, "other");
  assert(!JSON.stringify(list).includes(one.session));
  assert(!JSON.stringify(list).includes(two.session));
  assert(!JSON.stringify(list).includes(one.key));
  assert.deepEqual(Object.keys(target).sort(), ["created", "current", "id", "online", "platform"]);
  const route = id => "me/sessions/" + id;
  await one.call(route(target.id), {}, 403, "DELETE");
  await one.call(route(target.id), { proof: f.owner.key }, 403, "DELETE");
  await f.owner.call(route(target.id), { proof: f.owner.key }, 404, "DELETE");
  await one.call(route(current.id), { proof: one.key }, 404, "DELETE");
  assert.equal((await two.call("me")).member.id, one.member.id);
  await one.call(route(target.id), { proof: one.key }, 200, "DELETE");
  assert.equal(await second.closed, 4001);
  assert.equal((await first.wait("change")).resource, "logins");
  await two.call("me", null, 401);
  assert.equal((await one.call("me/sessions")).items.length, 1);
  assert.equal((await f.login(one.key)).member.id, one.member.id);
  assert.equal(admin.ws.readyState, 1);
  for (let i = 0; i < 31; i++) await f.login(one.key);
  assert.equal(await first.closed, 4001);
  const active = await f.login(one.key);
  assert.equal((await active.call("me/sessions")).items.length, 32);
  await one.call("me", null, 401);
});

const projectPath = p => "projects/" + p.id;
const route = p => "hosts/" + p.id + "/snapshots";
const inspect = (f, p) => f.asHost(p.key).call(route(p));
const file = (name, content) => ({ name, content });
const publication = (prior, files) => ({
  projectRevision: prior.project.revision, snapshotRevision: prior.snapshotRevision, files,
});
const publish = (f, p, body, expected = 200) => f.asHost(p.key).call(route(p), body, expected, "PUT");
const initial = file("info.md", "Shared on Desk");
async function grant(f, p, name, bits) {
  const account = await f.member(name);
  await f.owner.edit(account.member.id, { [p.id]: bits });
  return f.login(account.key);
}

test("publishing snapshots keeps grants, live work and schedules and notifies only current file readers", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const thread = await f.owner.start(p.id, { title: "Delivery" });
  const reader = await grant(f, p, "Reader", 9);
  const writer = await grant(f, p, "Writer", 19);
  const worker = await f.connect(p.key, true);
  const work = await writer.submit(thread.id, { message: "In progress" });
  await worker.wait("offer");
  worker.send({ type: "claim", taskId: work.id });
  await worker.wait("run");
  await writer.submit(thread.id, { message: "Later", due: Date.now() + 600000 });
  const before = await inspect(f, p);
  const rights = await f.owner.guard(writer.member.id);
  const pending = await writer.summary(p.id);
  assert.equal(pending.pending.length, 2);
  assert.equal(before.files[0].content, undefined);
  assert.equal(before.files[0].bytes, Buffer.byteLength(initial.content));
  const observers = await Promise.all([reader, writer, f.owner, reader].map(s => f.connect(s.session)));
  const barrier = async () => Promise.all(observers.map((peer, index) => index < 2 ? peer.watch(p.id, thread.id)
    : peer.watch(null, null, { administration: index === 2 })));
  await barrier();
  observers.forEach(peer => { peer.frames.length = 0; });
  const text = file("Plan.txt", "Delivery on Wednesday");
  const next = await publish(f, p, publication(before, [initial, text]));
  assert.equal(next.changed, true);
  assert.equal(next.project.revision, before.project.revision);
  assert.notEqual(next.snapshotRevision, before.snapshotRevision);
  assert.deepEqual(next.files.find(r => r.name === initial.name), before.files[0]);
  await barrier();
  const events = observers.map(peer => peer.frames.filter(row => row.type === "change"));
  assert.deepEqual(events.map(rows => rows.map(row => row.resource)), [["files"], [], ["audit"], []]);
  assert.deepEqual(Object.keys(events[0][0]).sort(), ["projectId", "resource", "seq", "type"]);
  assert.equal(events[0][0].projectId, p.id);
  const newId = next.files.find(row => row.name === text.name).id;
  assert.equal((await reader.call(projectPath(p) + "/files/" + newId)).content, text.content);
  await writer.call(projectPath(p) + "/files/" + newId, undefined, 403);
  assert.equal((await writer.call(projectPath(p))).files.length, 0);
  assert.deepEqual(await writer.summary(p.id), pending);
  const retained = await f.owner.guard(writer.member.id);
  assert.equal(retained.version, rights.version);
  assert.deepEqual(retained.impact, rights.impact);
  assert.equal(worker.frames.some(row => row.type === "abort"), false);
  worker.send({ type: "result", state: "done", taskId: work.id, text: "Still here" });
  await worker.wait("settled");
  assert.equal((await reader.history(thread.id)).items.at(-1).body, "Still here");
  assert.equal((await writer.summary(p.id)).pending[0].state, "queued");
  assert.equal((await writer.call(projectPath(p) + "/usage")).items[0].replies, 1);
});

test("competing hosts cannot overwrite each other or use stale file IDs, even across restarts and repeated empty sets", async t => {
  const profile = fixture(t);
  const f = await service(t, profile);
  const p = await f.project("Desk");
  const reader = await f.connect(f.owner.session);
  await reader.watch(p.id);
  const before = await inspect(f, p);
  const attempts = ["Tuesday", "Thursday"].map(day => publication(before, [file(initial.name, day)]));
  async function put(body) {
    const response = await fetch(f.api + route(p), {
      method: "PUT", headers: { Authorization: "Bearer " + p.key, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  }
  const results = await Promise.all(attempts.map(put));
  assert.deepEqual(results.map(row => row.status).sort(), [200, 409]);
  const winner = results.findIndex(row => row.ok);
  const current = results[winner].data;
  assert.notEqual(current.files[0].id, before.files[0].id);
  await f.owner.call(projectPath(p) + "/files/" + before.files[0].id, undefined, 404);
  const after = await f.owner.call(projectPath(p) + "/files/" + current.files[0].id);
  assert.equal(after.content, attempts[winner].files[0].content);
  const again = await publish(f, p, attempts[winner]);
  assert.deepEqual(again, { ...current, changed: false });
  await reader.watch(p.id);
  assert.equal(reader.frames.filter(row => row.resource === "files").length, 1);
  const audit = await f.owner.call("admin/audit?q=" + results[winner].requestId);
  assert.equal(audit.items.length, 1);
  assert.equal(audit.items[0].action, "publish_files");
  assert.equal(audit.items[0].target, p.id);
  assert.equal(JSON.stringify(audit).includes(initial.name), false);
  assert.equal(JSON.stringify(audit).includes(after.content), false);
  const empty = await publish(f, p, publication(current, []));
  const add = publication(empty, [initial]);
  const added = await publish(f, p, add);
  const cleared = await publish(f, p, publication(added, []));
  assert.notEqual(cleared.snapshotRevision, empty.snapshotRevision);
  await f.app.close();
  const g = await service(t, profile);
  assert.deepEqual(await inspect(g, p), {
    files: [], project: cleared.project, snapshotRevision: cleared.snapshotRevision,
  });
  await publish(g, p, add, 409);
  await publish(g, p, attempts[winner], 409);
  assert.deepEqual((await g.owner.call(projectPath(p))).files, []);
  const fresh = await publish(g, p, publication(cleared, [initial]));
  assert.notEqual(fresh.files[0].id, before.files[0].id);
});

test("only this project's current non-browser host may read metadata or publish, including when authentication changes mid-body", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const other = await f.project("Guest");
  const before = await inspect(f, p);
  const body = publication(before, []);
  await f.owner.call(route(p), undefined, 401);
  await f.asHost(other.key).call(route(p), undefined, 401);
  await f.asHost(f.owner.key).call(route(p), body, 401, "PUT");
  await f.anonymous(route(p), undefined, 401);
  await f.asHost(p.key).call(projectPath(p), undefined, 401);
  for (const method of ["GET", "PUT"]) {
    const res = await fetch(f.api + route(p), { method, headers: {
      Authorization: "Bearer " + p.key, Origin: f.base, "Content-Type": "application/json",
    }, body: method === "PUT" ? JSON.stringify(body) : undefined });
    assert.equal(res.status, 403);
    await res.arrayBuffer();
  }
  await publish(f, p, { ...body, projectRevision: p.revision + 1 }, 409);
  await publish(f, p, { ...body, snapshotRevision: null }, 400);
  await publish(f, p, { ...body, extra: true }, 400);
  const payload = JSON.stringify(body);
  const delayed = http.request(f.api + route(p), {
    method: "PUT", headers: { Authorization: "Bearer " + p.key, "Content-Type": "application/json", "Content-Length": payload.length },
  });
  const reply = once(delayed, "response");
  delayed.write(payload.slice(0, 1));
  const replacement = await f.owner.call("admin/projects/" + p.id + "/replacements",
    { ...await f.owner.guard(), projectRevision: p.revision });
  const fresh = await f.enroll({ projectId: p.id, code: replacement.code, approval: false, grantOwner: true,
    files: [file("review.md", "Protected")] });
  delayed.end(payload.slice(1));
  const [res] = await reply;
  assert.equal(res.statusCode, 401);
  res.resume();
  await f.asHost(p.key).call(route(p), undefined, 401);
  await publish(f, p, body, 401);
  const visible = await inspect(f, fresh);
  assert.equal(visible.files[0].name, "review.md");
  assert.notEqual(visible.snapshotRevision, before.snapshotRevision);
  await publish(f, fresh, { ...body, projectRevision: fresh.revision }, 409);
});

test("a failed server commit leaves old bytes, revision, file references and observers intact", async t => {
  const profile = fixture(t);
  const database = openTeam(profile.dir);
  database.db.exec("CREATE TRIGGER no_snapshots BEFORE INSERT ON audit WHEN new.action='publish_files' " +
    "BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END");
  database.close();
  const f = await service(t, profile);
  const p = await f.project("Desk");
  const peer = await f.connect(f.owner.session);
  await peer.watch(p.id);
  const before = await inspect(f, p);
  const body = publication(before, [file(initial.name, "Edited"), file("New", "More")]);
  const failure = await publish(f, p, body, 503);
  assert.equal(failure.retryable, true);
  await peer.watch(p.id);
  assert.equal(peer.frames.filter(row => row.resource === "files").length, 0);
  assert.deepEqual(await inspect(f, p), before);
  assert.equal((await f.owner.call(projectPath(p) + "/files/" + before.files[0].id)).content, initial.content);
  await f.app.close();
  const repaired = openTeam(profile.dir);
  repaired.db.exec("DROP TRIGGER no_snapshots");
  repaired.close();
  const g = await service(t, profile);
  const saved = await publish(g, p, body);
  assert.equal(saved.files.length, 2);
});

test("snapshot lists enforce normalized unique names, private fields and byte limits before swapping any file", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  const before = await inspect(f, p);
  const full = "\u0001".repeat(limits.fileBytes);
  const exact = [0, 1, 2, 3].map(i => file(i + ".txt", full));
  const many = Array.from({ length: limits.files }, (_, i) => file(i + ".txt", ""));
  for (const files of [
    [file("a", "b".repeat(limits.fileBytes + 1))], [...many, file("extra", "")], [...exact, file("extra", "a")],
    [file("Café", "a"), file("Cafe\u0301", "b")], [file("../other", "")], [file(".secret", "")],
    [file("auth.json", "hidden")], [file("sample", "ptm1." + "0".repeat(32) + ".")], [file("nul", "a\0b")],
  ]) await publish(f, p, publication(before, files), 400);
  assert.deepEqual(await inspect(f, p), before);
  const maximum = await publish(f, p, publication(before, exact));
  assert.equal(maximum.files.reduce((n, row) => n + row.bytes, 0), limits.snapshotBytes);
  assert.equal((await publish(f, p, publication(maximum, [...exact].reverse()))).changed, false);
  const empty = await publish(f, p, publication(maximum, many));
  assert.equal(empty.files.length, limits.files);
  assert(empty.files.every(row => row.bytes === 0));
});
