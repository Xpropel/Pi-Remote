"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { WebSocket } = require("ws");
const { createTeam } = require("../../team/database");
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
  const api = base + "/team/v1/";
  function client(session) {
    return async (path, data, status = 200, method = data ? "POST" : "GET") => {
      const headers = { "Content-Type": "application/json" };
      if (session) headers.Authorization = "Bearer " + session;
      const res = await fetch(api + path, { method, headers, body: data ? JSON.stringify(data) : undefined });
      assert.equal(res.headers.get("cache-control"), "no-store");
      const payload = await res.json();
      assert.equal(res.status, status, method + " " + path + " " + (payload.error || res.status));
      return payload;
    };
  }
  const anonymous = client();
  const login = async key => {
    const { member, session } = await anonymous("login", { key });
    const call = client(session);
    const guard = async () => ({ version: (await call("members")).version, proof: key });
    const edit = async (id, grants, more = {}, status) => call("members/" + id, {
      ...await guard(), grants, role: "member", active: true, ...more,
    }, status, "PATCH");
    return { call, guard, edit, key, member, session };
  };
  const owner = await login(setup.first.key);
  const member = async (name, admin = owner) => {
    const { code } = await admin.call("invites", { ...await admin.guard(), name });
    const { key } = await anonymous("join", { code, name });
    return login(key);
  };
  const project = async (device, approval = false, grant = true) => {
    const p = await owner.call("projects", { ...await owner.guard(), name: "Workspace", device });
    const details = await anonymous("host/inspect", { code: p.code });
    assert.equal(details.operator, "Owner");
    const h = await anonymous("host/enroll", {
      project: details.id, code: p.code, approval,
      grant: grant ? { name: "Owner", bits: 127 } : undefined,
      files: [{ name: "info.md", content: "Shared on " + device }],
    });
    return { ...h.project, key: h.key };
  };
  async function connect(token, host = false) {
    const ws = new WebSocket(api.replace("http:", "ws:") + (host ? "host" : "events"));
    cleanup(t, () => ws.terminate());
    const closed = once(ws, "close").then(([code]) => code);
    const frames = [];
    ws.on("message", data => {
      frames.push(JSON.parse(data));
      ws.emit("frame");
    });
    const send = frame => ws.send(JSON.stringify(frame));
    const wait = async type => {
      const signal = AbortSignal.timeout(5000);
      while (!frames.some(f => f.type === type)) await once(ws, "frame", { signal });
      return frames.splice(frames.findIndex(f => f.type === type), 1)[0];
    };
    const hello = await wait("hello");
    assert.equal(hello.id, setup.first.id);
    send({ type: "auth", token });
    const ready = await wait("ready");
    return { ws, ready, closed, send, wait, frames };
  }
  return { ...setup, base, api, owner, app, anonymous, login, member, project, connect };
}

module.exports = { service, fixture, cleanup };
