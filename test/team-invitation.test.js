"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { fixture, service } = require("./helpers/team");
const { openTeam } = require("../team/database");
const { opaqueId } = require("../team/access");
const { limits } = require("../team/protocol/models.mjs");

const choice = (project, bits) => ({ projectRevision: project.revision, bits });
const grants = (...pairs) => Object.fromEntries(pairs.map(([project, bits]) => [project.id, choice(project, bits)]));
const invite = async (f, name, initialGrants) => f.owner.call("admin/invitations", {
  ...await f.owner.guard(), name, initialGrants,
});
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
  const issued = await f.owner.exchange("admin/invitations", {
    ...settings, name: "Nia", initialGrants: grants([board, 35], [desk, 7]),
  });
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

test("invalid, oversized, mismatched and stale grant sets issue no account, ticket or partial permission", async t => {
  const f = await service(t);
  const a = await f.project("Existing");
  const b = await f.project("Another");
  const unbound = await f.owner.call("admin/projects", { ...await f.owner.guard(), name: "Pending", device: "Server" });
  const person = await f.member("Ordinary");
  const guard = await f.owner.guard();
  const name = "Incomplete";
  const body = { ...guard, name, initialGrants: grants([a, 7]) };
  const malformed = [
    null, [], { broken: choice(a, 3) }, { [a.id]: 7 }, { [a.id]: { bits: 7 } },
    { [a.id]: { ...choice(a, 7), role: "admin" } }, grants([a, 0]), grants([a, 128]),
    grants([a, 7], [b, 32]), grants([a, 7], [b, 4]), grants([a, -1]),
    Object.fromEntries(Array.from({ length: limits.grantChanges + 1 }, () => [opaqueId(), choice(a, 7)])),
  ];
  for (const initialGrants of malformed) {
    await f.owner.call("admin/invitations", { ...body, initialGrants }, 400);
  }
  await f.owner.call("admin/invitations", { ...body, role: "admin" }, 400);
  await f.owner.call("admin/invitations", { ...body, proof: undefined }, 403);
  await person.call("admin/invitations", { ...body, proof: person.key }, 403);
  await f.owner.call("admin/invitations", { ...body, initialGrants: {
    ...body.initialGrants, [unbound.id]: { projectRevision: 1, bits: 7 },
  } }, 404);
  await f.owner.call("admin/invitations", { ...body, initialGrants: {
    ...body.initialGrants, [b.id]: { projectRevision: b.revision + 1, bits: 7 },
  } }, 409);
  assert.equal((await f.owner.guard()).version, guard.version);
  assert.deepEqual((await f.owner.call("admin/members?q=" + name)).items, []);
  assert.deepEqual((await f.owner.call("admin/audit?q=invite_grant")).items, []);
  await f.owner.call("admin/projects/" + a.id, { ...guard, projectRevision: a.revision }, 200, "DELETE");
  await f.owner.call("admin/invitations", body, 409);
  await f.owner.call("admin/invitations", { ...body, ...await f.owner.guard() }, 404);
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
  const shared = { ...await f.owner.guard(), name };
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
    version: (await f.owner.guard()).version, name: "Unclaimed", initialGrants: grants([p, 127]),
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
  await f.owner.call("admin/invitations", {
    ...await f.owner.guard(), name: "Stale workspace", initialGrants: grants([b, 127]),
  }, 409);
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
  await f.owner.call("admin/invitations", { ...guard, name: "Atomic", initialGrants: grants([p, 7]) }, 503);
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
        if (enabled) selected[id] = { bits: n % 2 ? 7 : 1, projectRevision: 1 };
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
  const invitee = await issuer.call("admin/invitations", {
    ...await issuer.guard(), name: "Potential member", initialGrants: grants([p, 127]),
  });
  const candidate = await claim(f, invitee);
  await f.owner.edit(account.member.id, {}, { role: "member" });
  await f.owner.edit(account.member.id, {}, { role: "admin" });
  await f.anonymous("auth/sessions", { key: candidate.key }, 401);
  await claim(f, invitee, 401);
  assert.equal((await current(f, invitee.id)).member.activated, false);
  const members = await f.owner.call("admin/projects/" + p.id + "/members");
  assert(!members.items.some(row => row.id === invitee.id));
});
