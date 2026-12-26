"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { opaqueId } = require("../team/access");
const { limits } = require("../team/protocol/models.mjs");

const choice = (project, bits) => ({ projectRevision: project.revision, ownerId: project.owner?.id ?? null, bits });
const grants = (...pairs) => Object.fromEntries(pairs.map(([project, bits]) => [project.id, choice(project, bits)]));
const request = (account, name, initialGrants) => ({ proof: account.key, operationId: opaqueId(), name, initialGrants });
const invite = (f, name, initialGrants) => f.owner.invite(name, initialGrants);
const claim = (f, ticket, status) => f.anonymous("auth/claims", { name: ticket.name, code: ticket.code }, status);
const renewal = async (f, id) => f.owner.call("admin/members/" + id + "/invitations", await f.owner.guard(id));
const current = (f, id) => f.owner.call("admin/members/" + id + "/grants");

async function post(f, path, payload, token) {
  const result = await fetch(f.api + path, {
    method: "POST", body: JSON.stringify(payload),
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
  });
  const data = await result.json();
  assert.equal(result.headers.get("x-request-id"), data.requestId);
  return { status: result.status, ...data };
}

test("an invitation activates exactly the selected access on one first sign-in, including another reviewer", async t => {
  const f = await service(t);
  const board = await f.project("Board", true);
  const desk = await f.project("Desk");
  const hidden = await f.project("Other");
  const thread = await f.owner.start(board.id, { title: "Needs approval" });
  const waiting = await f.owner.submit(thread.id, { message: "For the future reviewer" });
  const owner = await f.connect(f.owner.session);
  await owner.watch(board.id);
  const settings = await f.owner.guard();
  const issued = await f.owner.exchange("admin/invitations", request(f.owner, "Nia", grants([board, 35], [desk, 7])));
  const ticket = issued.data;
  assert.equal(ticket.grantCount, 2);
  const access = await current(f, ticket.id);
  assert.equal(access.version, settings.version + 1);
  assert.equal(access.member.role, "member");
  assert.equal(access.member.activated, false);
  assert.equal(access.member.grantCount, 2);
  assert.deepEqual(access.items.map(row => row.bits), [35, 7, 0]);
  assert(!(await f.owner.call("admin/projects/" + board.id + "/members")).items.some(row => row.id === ticket.id));
  const tentative = await claim(f, ticket);
  assert.equal((await f.owner.call("projects/" + board.id)).project.reviewerAvailable, false);
  await owner.watch(board.id);
  assert.deepEqual(owner.frames, []);
  const participant = await f.login(tentative.key);
  assert.equal((await owner.wait("change")).resource, "project");
  assert.equal((await f.owner.call("projects/" + board.id)).project.reviewerAvailable, true);
  const available = await participant.call("projects");
  assert.deepEqual(available.items.map(row => [row.id, row.bits]), [[board.id, 35], [desk.id, 7]]);
  assert.equal(available.reviews, 1);
  await participant.call("admin/members", undefined, 403);
  await participant.call("projects/" + hidden.id, undefined, 404);
  await participant.start(board.id, { title: "Denied" }, 403);
  await participant.decide(waiting.id, { action: "approve" });
  await participant.start(desk.id, { title: "Allowed" });
  await claim(f, ticket, 401);
  const events = await f.owner.call("admin/audit?q=" + issued.requestId);
  assert.equal(events.items.filter(item => item.action === "invite").length, 1);
  const additions = events.items.filter(item => item.action === "invite_grant");
  assert.equal(additions.length, 2);
  assert(additions.every(item => item.relatedMember === "Nia"));
  assert(!JSON.stringify(events).includes(ticket.code));
});

test("independent administrators can invite at once even when another account activates during review", async t => {
  const f = await service(t);
  const board = await f.project("Shared");
  const admins = [f.owner];
  for (let i = 1; i < 4; i++) {
    const next = await f.member("Manager " + i);
    await f.owner.edit(next.member.id, {}, { role: "admin" });
    admins.push(await f.login(next.key));
  }
  const waiting = await f.owner.invite("Pending");
  const selected = grants([board, 7]);
  const requests = admins.map((admin, i) => request(admin, "Invitee " + i, selected));
  const op = opaqueId();
  // IDs are local to an issuing account. Another account cannot claim
  // someone else's receipt by using the same client-generated ID.
  requests.forEach(body => { body.operationId = op; });
  const snapshots = await Promise.all(admins.map(admin =>
    admin.call("admin/invitations/check", { initialGrants: selected })));
  const activated = await f.login((await claim(f, waiting)).key);
  const results = await Promise.all(admins.map((admin, i) => admin.exchange("admin/invitations", requests[i])));
  assert.equal(new Set(results.map(r => r.data.id)).size, admins.length);
  assert.equal(new Set(results.map(r => r.data.version)).size, admins.length);
  for (const [i, result] of results.entries()) {
    assert.deepEqual(result.receipt, { operationId: op, resourceId: result.data.id, replayed: false });
    assert(result.data.version > snapshots[i].version);
    assert.equal(result.data.memberRevision, 1);
    assert.equal(result.data.grantCount, 1);
  }
  const memberId = results[0].data.id;
  await activated.call("admin/members/" + memberId, undefined, 403);
  await activated.call("admin/invitations/check", { initialGrants: selected }, 403);
  await admins[1].call("admin/invitations", { ...requests[0], proof: admins[1].key }, 409);
  await f.owner.call("admin/invitations", { ...requests[0], proof: admins[1].key }, 403);
  await f.owner.edit(admins[1].member.id, {}, { role: "member" });
  await admins[1].call("admin/invitations", requests[1], 401);
  await admins[1].call("admin/invitations/check", { initialGrants: selected }, 401);
  await admins[1].call("admin/members/" + memberId, undefined, 401);
  const account = await f.login(admins[1].key);
  await account.call("admin/invitations", requests[1], 403);
});

test("a lost creation receipt can be recovered after restart without storing, returning or rotating its code", async t => {
  let f = await service(t);
  const board = await f.project("Destination");
  const alternative = await f.project("Alternative");
  const body = request(f.owner, "New account", grants([board, 7]));
  const responses = await Promise.all(Array.from({ length: 4 }, () => f.owner.exchange("admin/invitations", body)));
  const first = responses.find(r => !r.receipt.replayed);
  assert.equal(responses.filter(r => !r.receipt.replayed).length, 1);
  const ticket = first.data;
  const expected = { ...ticket, code: null, expires: null };
  assert(ticket.code);
  assert.equal(new Set(responses.map(r => r.requestId)).size, 4);
  for (const response of responses.filter(r => r.receipt.replayed)) assert.deepEqual(response.data, expected);
  const read = () => f.owner.call("admin/members/" + ticket.id);
  const pending = await read();
  assert.equal(pending.member.revision, ticket.memberRevision);
  assert.equal(pending.member.expires, ticket.expires);
  assert.equal(pending.member.activated, false);
  assert.equal(pending.member.grantCount, 1);
  assert(!JSON.stringify(pending).includes(ticket.code));
  const candidate = await claim(f, ticket);
  await f.app.close();
  const saved = openTeam(f.dir);
  try {
    const row = saved.one("SELECT * FROM invitations WHERE subject=?", ticket.id);
    assert(row);
    assert(!JSON.stringify(row).includes(ticket.code));
  } finally { saved.close(); }
  f = await service(t, f);
  const retry = async () => {
    const result = await f.owner.exchange("admin/invitations", body);
    assert.deepEqual(result.data, expected);
    assert.deepEqual(result.receipt, { operationId: body.operationId, resourceId: ticket.id, replayed: true });
  };
  await retry();
  for (const changes of [
    { name: "Different" }, { initialGrants: grants([board, 35]) }, { initialGrants: grants([alternative, 7]) },
    { initialGrants: grants([{ ...board, owner: null }, 7]) }, { initialGrants: undefined }, { operationId: opaqueId() },
  ]) await f.owner.call("admin/invitations", { ...body, ...changes }, 409);
  assert.equal((await read()).version, pending.version);
  await f.owner.call("admin/invitations", { ...body, proof: undefined }, 403);
  await f.login(candidate.key);
  await retry();
  const accepted = await read();
  assert.equal(accepted.member.activated, true);
  assert.equal(accepted.member.expires, null);
  assert.equal(accepted.member.revision, pending.member.revision + 1);
  const audit = await f.owner.call("admin/audit?q=" + ticket.id);
  assert.equal(audit.items.filter(row => row.action === "invite").length, 1);
  await renewal(f, ticket.id);
  await f.owner.call("admin/invitations", body, 409);
  await f.anonymous("auth/sessions", { key: candidate.key }, 401);
});

test("a batched preview is advisory and only commits active, unchanged destinations under the observed contact", async t => {
  const f = await service(t);
  const p = await f.project("A");
  const q = await f.project("B");
  const r = await f.project("C");
  const body = request(f.owner, "At risk", grants([p, 7], [q, 35], [r, 1]));
  const check = () => f.owner.call("admin/invitations/check", { initialGrants: body.initialGrants });
  const snapshot = await check();
  assert.deepEqual(snapshot.invalid, []);
  assert.equal(snapshot.memberId, f.owner.member.id);
  const owner = async ownerId => f.owner.call("admin/projects/" + p.id, {
    ...await f.owner.guard(), projectRevision: 1, ownerId,
  }, 200, "PATCH");
  await owner(null);
  await f.owner.call("admin/invitations", body, 409);
  assert.deepEqual((await check()).invalid, [p.id]);
  await f.owner.call("admin/projects/" + q.id, { ...await f.owner.guard(), projectRevision: 1 }, 200, "DELETE");
  assert.deepEqual(new Set((await check()).invalid), new Set([p.id, q.id]));
  assert.deepEqual((await f.owner.call("admin/members?q=At+risk")).items, []);
  await owner(f.owner.member.id);
  body.initialGrants = grants([p, 7], [r, 1]);
  const sent = await f.owner.exchange("admin/invitations", body);
  await owner(null);
  await f.owner.call("admin/invitations", { ...body, initialGrants: grants([{ ...p, owner: null }, 7], [r, 1]) }, 409);
  await f.owner.call("admin/projects/" + p.id, { ...await f.owner.guard(), projectRevision: 1 }, 200, "DELETE");
  await f.owner.call("admin/invitations", { ...body, initialGrants: grants([r, 1]) }, 409);
  assert.equal((await current(f, sent.data.id)).member.grantCount, 1);
});

test("an automatic contact removal within the next edit cannot rebind a receipt to a different owner", async t => {
  const f = await service(t);
  const p = await f.project("Shared");
  const contact = await f.member("Contact");
  await f.owner.edit(contact.member.id, { [p.id]: 1 });
  await f.owner.call("admin/projects/" + p.id, {
    ...await f.owner.guard(), projectRevision: 1, ownerId: contact.member.id,
  }, 200, "PATCH");
  const body = request(f.owner, "Distinct", grants([{ ...p, owner: contact.member }, 1]));
  await f.owner.call("admin/invitations", body);
  await f.owner.edit(contact.member.id, { [p.id]: 0 });
  await f.owner.call("admin/invitations", body, 409);
  body.initialGrants[p.id].ownerId = null;
  await f.owner.call("admin/invitations", body, 409);
});

test("activation and code replacement cannot both consume the same pending identity", async t => {
  const f = await service(t);
  const p = await f.project("Desk");
  for (const first of ["login", "renew", "race"]) {
    const ticket = await f.owner.invite("Join " + first, grants([p, 7]));
    const candidate = await claim(f, ticket);
    const guard = await f.owner.guard(ticket.id);
    const login = () => post(f, "auth/sessions", { key: candidate.key });
    const reset = () => post(f, "admin/members/" + ticket.id + "/invitations", guard, f.owner.session);
    const [activated, renewed] = first === "race" ? await Promise.all([login(), reset()]) :
      first === "login" ? [await login(), await reset()] : [await reset(), await login()].reverse();
    assert.notEqual(activated.ok, renewed.ok);
    const { member } = await f.owner.call("admin/members/" + ticket.id);
    assert.equal(member.revision, ticket.memberRevision + 1);
    assert.equal(member.activated, activated.ok);
    if (activated.ok) {
      assert.equal(renewed.status, 409);
      assert.equal(member.expires, null);
      await f.login(candidate.key);
    } else {
      assert.equal(activated.status, 401);
      assert.equal(member.expires, renewed.data.expires);
      await f.anonymous("auth/sessions", { key: candidate.key }, 401);
      await f.login((await claim(f, renewed.data)).key);
    }
    await claim(f, ticket, 401);
  }
});

test("invalid, oversized, mismatched and stale grant sets issue no account, ticket or partial permission", async t => {
  const f = await service(t);
  const a = await f.project("Existing");
  const b = await f.project("Another");
  const unbound = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Pending", device: "Server" });
  const person = await f.member("Ordinary");
  const guard = await f.owner.guard();
  const name = "Incomplete";
  const body = request(f.owner, name, grants([a, 7]));
  const malformed = [
    null, [], {}, { [a.id]: { projectRevision: 1, bits: 7 } }, { broken: choice(a, 3) }, { [a.id]: 7 }, { [a.id]: { bits: 7 } },
    { [a.id]: { ...choice(a, 7), role: "admin" } }, grants([a, 0]), grants([a, 128]),
    grants([a, 7], [b, 32]), grants([a, 7], [b, 4]), grants([a, -1]),
    Object.fromEntries(Array.from({ length: limits.grantChanges + 1 }, () => [opaqueId(), choice(a, 7)])),
  ];
  for (const initialGrants of malformed) {
    await f.owner.call("admin/invitations", { ...body, initialGrants }, 400);
    await f.owner.call("admin/invitations/check", { initialGrants }, 400);
  }
  await f.owner.call("admin/invitations/check", body, 400);
  await f.owner.call("admin/invitations", { ...body, role: "admin" }, 400);
  await f.owner.call("admin/invitations", { ...body, proof: undefined }, 403);
  await person.call("admin/invitations", { ...body, proof: person.key }, 403);
  await f.owner.call("admin/invitations", { ...body, initialGrants: {
    ...body.initialGrants, [unbound.id]: { projectRevision: 1, ownerId: null, bits: 7 },
  } }, 404);
  await f.owner.call("admin/invitations", { ...body, initialGrants: {
    ...body.initialGrants, [b.id]: { ...choice(b, 7), projectRevision: b.revision + 1 },
  } }, 409);
  assert.equal((await f.owner.guard()).version, guard.version);
  assert.deepEqual((await f.owner.call("admin/members?q=" + name)).items, []);
  assert.deepEqual((await f.owner.call("admin/audit?q=invite_grant")).items, []);
  await f.owner.call("admin/projects/" + a.id, { ...guard, projectRevision: a.revision }, 200, "DELETE");
  await f.owner.call("admin/invitations", body, 404);
  await f.owner.call("admin/invitations", { ...body, ...await f.owner.guard() }, 400);
  assert.deepEqual((await f.owner.call("admin/members?q=" + name)).items, []);
  const empty = await invite(f, name);
  assert.equal(empty.grantCount, 0);
  assert.equal((await current(f, empty.id)).member.grantCount, 0);
});

test("concurrent invitations and candidate claims cannot combine grants or replace the activated identity", async t => {
  const f = await service(t);
  const p = await f.project("One");
  const q = await f.project("Two");
  const name = "One account";
  const shared = request(f.owner, name);
  const submissions = await Promise.all([p, q].map(project => post(f, "admin/invitations",
    { ...shared, initialGrants: grants([project, 3]) }, f.owner.session)));
  assert.deepEqual(submissions.map(r => r.status).sort(), [200, 409]);
  const winner = submissions.findIndex(r => r.ok);
  const ticket = submissions[winner].data;
  const selected = [p, q][winner];
  const candidates = await Promise.all([claim(f, ticket), claim(f, ticket)]);
  const attempts = await Promise.all(candidates.map(({ key }) => post(f, "auth/sessions", { key })));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401]);
  const accepted = attempts.findIndex(value => value.ok);
  const member = await f.login(candidates[accepted].key);
  assert.equal(member.member.id, ticket.id);
  assert.deepEqual((await member.call("projects")).items.map(a => a.id), [selected.id]);
  await claim(f, ticket, 401);
  const fresh = await renewal(f, ticket.id);
  for (const candidate of candidates) await f.anonymous("auth/sessions", { key: candidate.key }, 401);
  await member.call("projects", undefined, 401);
  assert.equal(fresh.grantCount, 1);
  const replacement = await f.login((await claim(f, fresh)).key);
  assert.deepEqual((await replacement.call("projects")).items.map(a => a.id), [selected.id]);
});

test("an expired invitation confers no access and renewal preserves only the administrator's current grants", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = await service(t);
  const p = await f.project("Review", true);
  const q = await f.project("Reports");
  const ticket = await invite(f, "Pending", grants([p, 35], [q, 7]));
  const first = await claim(f, ticket);
  now = first.expires;
  await f.anonymous("auth/sessions", { key: first.key }, 401);
  const second = await claim(f, ticket);
  now = ticket.expires;
  assert.equal((await f.owner.call("admin/members/" + ticket.id)).member.expires, null);
  await f.anonymous("auth/sessions", { key: second.key }, 401);
  await claim(f, ticket, 401);
  assert.equal((await f.owner.call("projects/" + p.id)).project.reviewerAvailable, false);
  assert.equal((await current(f, ticket.id)).member.activated, false);
  await f.owner.edit(ticket.id, { [p.id]: 0, [q.id]: 1 });
  const replacement = await renewal(f, ticket.id);
  assert.equal(replacement.grantCount, 1);
  assert(replacement.expires > now);
  await claim(f, ticket, 401);
  const member = await f.login((await claim(f, replacement)).key);
  assert.deepEqual((await member.call("projects")).items.map(project => [project.id, project.bits]), [[q.id, 1]]);
});

test("permission changes invalidate an outstanding candidate and disabling the account retires every invitation grant", async t => {
  const f = await service(t, undefined, { requireAdminProof: false });
  const p = await f.project("Production");
  const ticket = await f.owner.call("admin/invitations", {
    operationId: opaqueId(), name: "Unclaimed", initialGrants: grants([p, 127]),
  });
  const candidate = await claim(f, ticket);
  await f.owner.edit(ticket.id, { [p.id]: 1 });
  await f.anonymous("auth/sessions", { key: candidate.key }, 401);
  const waiting = await claim(f, ticket);
  await f.owner.edit(ticket.id, {}, { active: false });
  await f.anonymous("auth/sessions", { key: waiting.key }, 401);
  await claim(f, ticket, 401);
  const prior = await current(f, ticket.id);
  assert.equal(prior.member.grantCount, 0);
  assert.equal(prior.items[0].bits, 0);
  const enabled = await f.owner.edit(ticket.id, {});
  assert.equal(enabled.invitation.grantCount, 0);
  const member = await f.login((await claim(f, enabled.invitation)).key);
  assert.equal((await member.call("projects")).total, 0);
});

test("project revocation and worker replacement cannot transfer invitation grants to a new workspace", async t => {
  const f = await service(t);
  const a = await f.project("Revoked"), b = await f.project("Replaced"), c = await f.project("Retained");
  const ticket = await invite(f, "New colleague", grants([a, 7], [b, 35], [c, 1]));
  const claimKey = await claim(f, ticket);
  await f.owner.call("admin/projects/" + a.id, { ...await f.owner.guard(), projectRevision: 1 }, 200, "DELETE");
  const replacement = await f.owner.call("admin/projects/" + b.id + "/replacements", {
    ...await f.owner.guard(), projectRevision: 1,
  });
  await f.enroll({ projectId: b.id, code: replacement.code, grantOwner: true, approval: true });
  await f.project("Revoked");
  const active = await f.login(claimKey.key);
  assert.deepEqual((await active.call("projects")).items.map(p => [p.id, p.bits]), [[c.id, 1]]);
  assert.equal((await current(f, ticket.id)).member.grantCount, 1);
  await active.call("projects/" + b.id, undefined, 404);
  await f.owner.invite("Stale workspace", grants([b, 127]), 409);
});

test("a failing invitation audit transaction leaves no partial user or outstanding grant", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  db.db.exec("CREATE TRIGGER deny_new_grant BEFORE INSERT ON audit WHEN new.action='invite_grant' " +
    "BEGIN SELECT RAISE(ABORT,'storage unavailable'); END");
  db.close();
  const f = await service(t, setup);
  const p = await f.project("Critical");
  const guard = await f.owner.guard();
  await f.owner.invite("Atomic", grants([p, 7]), 503);
  assert.equal((await f.owner.guard()).version, guard.version);
  assert.deepEqual((await f.owner.call("admin/members?q=Atomic")).items, []);
  await f.app.close();
  const saved = openTeam(setup.dir);
  try {
    assert.equal(saved.one("SELECT count(*) AS n FROM members").n, 1);
    assert.equal(saved.one("SELECT count(*) AS n FROM grants").n, 1);
    assert.equal(saved.one("SELECT count(*) AS n FROM invitations").n, 0);
  } finally { saved.close(); }
});

test("the enrollment filter has a separate cursor and a maximum invitation remains a bounded write", async t => {
  const setup = fixture(t);
  const db = openTeam(setup.dir);
  const selected = {};
  try {
    db.write(() => {
      for (let n = 0; n < limits.grantChanges + 8; n++) {
        const id = opaqueId();
        const enabled = n < limits.grantChanges;
        db.run("INSERT INTO projects(id,device,name,active,revision,host_hash) VALUES(?,?,?,1,1,?)",
          id, "Desk " + String(n).padStart(3, "0"), "Task", enabled ? opaqueId() : null);
        if (enabled) selected[id] = { bits: n % 2 ? 7 : 1, projectRevision: 1, ownerId: null };
      }
    });
  } finally { db.close(); }
  const f = await service(t, setup);
  const path = "admin/projects";
  const all = await f.owner.call(path);
  const head = await f.owner.call(path + "?enrolled=true");
  assert.equal(head.items.length, limits.page);
  assert(head.items.every(row => row.enrolled));
  assert.equal((await f.owner.call(path + "?enrolled=true&q=Desk+519")).items.length, 0);
  assert.equal((await f.owner.call(path + "?q=Desk+519")).items.length, 1);
  await f.owner.call(path + "?enrolled=false", undefined, 400);
  await f.owner.call(path + "?enrolled=true&before=" + all.page.next, undefined, 400);
  await f.owner.call(path + "?before=" + head.page.next, undefined, 400);
  assert(Buffer.byteLength(JSON.stringify({ initialGrants: selected })) < 200 * 1024);
  const audit = async () => (await f.owner.call("admin/audit")).items.map(row => row.seq);
  const before = await audit();
  const checked = await f.owner.call("admin/invitations/check", { initialGrants: selected });
  assert.deepEqual(checked.invalid, []);
  assert.equal(checked.version, head.version);
  assert.deepEqual(await audit(), before);
  const invitee = await invite(f, "Roster", selected);
  assert.equal(invitee.grantCount, limits.grantChanges);
  const account = await f.login((await claim(f, invitee)).key);
  const page = await account.call("projects");
  assert.equal(page.total, limits.grantChanges);
  assert.equal(page.items.length, limits.page);
  assert(page.items.every(item => item.bits === selected[item.id].bits));
  assert(Buffer.byteLength(JSON.stringify(invitee)) < 512);
  const memberPath = "admin/members/" + invitee.id;
  const changes = Object.fromEntries(Object.keys(selected).map((id, n) => [id, n % 2 ? 0 : 9]));
  const update = await f.owner.planEdit(invitee.id, changes);
  assert.equal(Object.keys(update.grants).length, limits.grantChanges);
  assert(Buffer.byteLength(JSON.stringify(update)) < 200 * 1024);
  const oversized = { ...update, grants: { ...update.grants, [opaqueId()]: Object.values(update.grants)[0] } };
  await f.owner.call(memberPath, oversized, 400, "PATCH");
  assert.equal((await account.call("projects")).total, limits.grantChanges);
  const result = await f.owner.call(memberPath, update, 200, "PATCH");
  assert.equal(result.memberRevision, account.member.revision + 1);
  await account.call("me", undefined, 401);
  const visible = await (await f.login(account.key)).call("projects");
  assert.equal(visible.total, limits.grantChanges / 2);
  assert(visible.items.every(item => item.bits === 9));
});

test("a demoted issuer's unclaimed invitations cannot survive demotion and a later promotion", async t => {
  const f = await service(t);
  const p = await f.project("Sensitive");
  const account = await f.member("Issuer");
  await f.owner.edit(account.member.id, {}, { role: "admin" });
  const issuer = await f.login(account.key);
  const invitee = await issuer.invite("Potential member", grants([p, 127]));
  const candidate = await claim(f, invitee);
  await f.owner.edit(account.member.id, {}, { role: "member" });
  await f.owner.edit(account.member.id, {}, { role: "admin" });
  await f.anonymous("auth/sessions", { key: candidate.key }, 401);
  await claim(f, invitee, 401);
  assert.equal((await current(f, invitee.id)).member.activated, false);
  const members = await f.owner.call("admin/projects/" + p.id + "/members");
  assert(!members.items.some(row => row.id === invitee.id));
});
