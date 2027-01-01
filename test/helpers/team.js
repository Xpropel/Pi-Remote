"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { createTeam } = require("../../team/database");
const { issue, opaqueId } = require("../../team/access");
const { BASE, failure, id } = require("../../team/protocol/models.mjs");
const { sockets, viewerEvent, workerEvent } = require("../../team/protocol/events.mjs");
const { startTeamServer } = require("../../team/server");

// Node runs after hooks in registration order. Close the SQLite writer and
// sockets before deleting their temporary directory, including on Windows.
const stacks = new WeakMap();
function cleanup(t, operation) {
  if (!stacks.has(t)) {
    const stack = [];
    stacks.set(t, stack);
    t.after(async () => {
      const errors = [];
      while (stack.length) {
        try { await stack.pop()(); } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new AggregateError(errors, "team fixture cleanup failed");
    });
  }
  stacks.get(t).push(operation);
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-team-"));
  cleanup(t, () => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "server");
  const first = createTeam(dir, "Lab", "Owner");
  return { root, dir, first };
}

async function service(t, setup = fixture(t), options = {}) {
  const app = await startTeamServer({ dir: setup.dir, port: 0, ...options });
  cleanup(t, app.close);
  const base = "http://127.0.0.1:" + app.port;
  const api = base + BASE;
  function client(session) {
    const exchange = async (path, data, status = 200, method = data ? "POST" : "GET") => {
      const headers = { "Content-Type": "application/json" };
      if (session) headers.Authorization = "Bearer " + session;
      const res = await fetch(api + path, { method, headers, ...(data ? { body: JSON.stringify(data) } : {}) });
      assert.equal(res.headers.get("cache-control"), "no-store");
      const payload = await res.json();
      assert.equal(res.status, status, method + " " + path + " " + (payload.error?.code || res.status));
      assert.equal(payload.ok, status === 200);
      assert(id.is(payload.requestId) && res.headers.get("x-request-id") === payload.requestId);
      if (!payload.ok) assert(failure.is(payload));
      return payload;
    };
    const call = async (...args) => {
      const response = await exchange(...args);
      return response.ok ? response.data : response.error;
    };
    return { call, exchange };
  }
  const { call: anonymous } = client();
  const login = async key => {
    const { member, session } = await anonymous("auth/sessions", { key });
    const { call, exchange } = client(session);
    const guard = async memberId => {
      if (!memberId) return { version: (await call("admin/members")).version, proof: key };
      const page = await call("admin/members/" + memberId + "/grants");
      return { version: page.version, impact: page.member.impact, proof: key };
    };
    const planEdit = async (id, choices, account = {}) => {
      const selected = new Set(Object.keys(choices || {}));
      const path = "admin/members/" + id + "/grants";
      const first = await call(path);
      const plan = { memberRevision: first.member.revision, impact: first.member.impact, proof: key };
      if (!selected.size || account.active !== undefined || account.role !== undefined) {
        plan.account = { version: first.version, active: true, role: "member", ...account };
      }
      if (selected.size) {
        plan.grants = {};
        let page = first;
        for (;;) {
          assert.equal(page.member.revision, plan.memberRevision);
          for (const p of page.items) if (selected.delete(p.id)) {
            plan.grants[p.id] = { projectRevision: p.revision, ownerId: p.owner?.id ?? null, before: p.bits, bits: choices[p.id] };
          }
          if (!selected.size || !page.page.next) break;
          page = await call(path + "?before=" + encodeURIComponent(page.page.next));
        }
        assert.equal(selected.size, 0, "a grant was not visible in the enrolled projects");
      }
      return plan;
    };
    const edit = async (id, choices, account, status) =>
      call("admin/members/" + id, await planEdit(id, choices, account), status, "PATCH");
    // Fixtures create first-revision projects. Tests that replace a host
    // pass its new revision explicitly, including for negative tests.
    const mutation = data => ({ operationId: opaqueId(), projectRevision: 1, ...data });
    const invite = (name, initialGrants, status) =>
      call("admin/invitations", { proof: key, operationId: opaqueId(), name, initialGrants }, status);
    const start = (projectId, data, status) => call("projects/" + projectId + "/threads", mutation(data), status);
    const submit = (threadId, data, status) => call("threads/" + threadId + "/tasks", mutation(data), status);
    const remove = (threadId, data = {}, status) => call("threads/" + threadId, mutation({ proof: key, ...data }), status, "DELETE");
    const decide = (taskId, data, status) => call("tasks/" + taskId + "/decisions", mutation({ taskRevision: 1, ...data }), status);
    const history = (threadId, status) => call("threads/" + threadId + "/messages", undefined, status);
    const summary = projectId => call("projects/" + projectId + "/tasks/summary");
    return { call, exchange, guard, planEdit, edit, invite, start, submit, remove, decide, history, summary, key, member, session };
  };
  const owner = await login(setup.first.key);
  const member = async (name, admin = owner) => {
    const { code } = await admin.invite(name);
    const { key } = await anonymous("auth/claims", { code, name });
    return login(key);
  };
  const enroll = async data => {
    const hostKey = issue("host", setup.first.id);
    const result = await anonymous("hosts/enrollments", { files: [], ...data, hostKey });
    assert.equal(result.key, undefined);
    return { ...result.project, key: hostKey };
  };
  const project = async (device, approval = false, grant = true) => {
    const p = await owner.call("admin/projects", { ...await owner.guard(), name: "Workspace", device });
    const details = await anonymous("hosts/inspections", { code: p.code });
    assert.equal(details.operator, "Owner");
    const enrolled = await enroll({
      projectId: details.project.id, code: p.code, approval,
      grantOwner: grant,
      files: [{ name: "info.md", content: "Shared on " + device }],
    });
    return { ...enrolled, owner: grant ? { id: owner.member.id, name: owner.member.name } : null };
  };
  async function connect(token, worker = false) {
    const ws = new WebSocket(base.replace("http:", "ws:") + (worker ? sockets.worker : sockets.viewer));
    cleanup(t, () => ws.terminate());
    const closed = once(ws, "close").then(([code]) => code);
    const frames = [];
    let expected = 0, watchId = 0;
    ws.on("message", (data, binary) => {
      assert.equal(binary, false, "team sockets use JSON text frames");
      const frame = JSON.parse(data);
      if (frame.type !== "hello" && frame.type !== "ready") {
        assert((worker ? workerEvent : viewerEvent).is(frame), "invalid event");
        if (!worker) assert.equal(frame.seq, ++expected);
      }
      frames.push(frame);
      ws.emit("frame");
    });
    const send = frame => ws.send(JSON.stringify(frame));
    const wait = async (type, predicate = () => true) => {
      const signal = AbortSignal.timeout(15000);
      const matches = f => f.type === type && predicate(f);
      while (!frames.some(matches)) await once(ws, "frame", { signal });
      return frames.splice(frames.findIndex(matches), 1)[0];
    };
    const watch = (projectId = null, threadId = null, extra = {}) => {
      const next = ++watchId;
      send({ type: "subscribe", watchId: next, projectId, threadId, administration: false, ...extra });
      return wait("subscribed", frame => frame.watchId === next);
    };
    const hello = await wait("hello");
    assert.equal(hello.teamId, setup.first.id);
    assert.equal(hello.version, 2);
    assert.equal(hello.channel, worker ? "worker" : "viewer");
    send({ type: "authenticate", token, ...(worker ? { instanceId: opaqueId() } : {}) });
    const ready = await wait("ready");
    return { ws, ready, closed, send, wait, watch, frames };
  }
  return { ...setup, base, api, owner, app, anonymous, login, member, project, enroll, connect, asHost: client };
}

module.exports = { service, fixture, cleanup };
