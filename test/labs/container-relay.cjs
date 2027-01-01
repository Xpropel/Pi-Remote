// Run through docker exec while the image's own CMD is serving.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { once } = require("node:events");
const WebSocket = require("ws");

const sockets = [];
async function peer(port, role, token, caps = []) {
  const socket = new WebSocket("ws://127.0.0.1:" + port);
  sockets.push(socket);
  await once(socket, "open");
  const request = (frame, type) => new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("No " + type)), 3000);
    const receive = bytes => {
      const reply = JSON.parse(bytes.toString());
      if (reply.type !== type && reply.type !== "error") return;
      socket.off("message", receive);
      clearTimeout(timeout);
      if (reply.type === "error" && type !== "error") {
        console.error("Request failed", frame.type, /^[a-z_]+$/.test(reply.code) ? reply.code : "unknown");
        reject(new Error(reply.code));
      } else resolve(reply);
    };
    socket.on("message", receive);
    socket.send(JSON.stringify(frame));
  });
  const auth = await request({ type: "auth", role, token, caps, proto: 5 }, "auth_result");
  assert.ok(auth.ok && auth.proto === 5);
  request.auth = auth;
  request.send = frame => socket.send(JSON.stringify(frame));
  return request;
}

// docker exec can start before the server has opened its listener.
// Retry only connection refusal. A response with the wrong protocol,
// missing files or a broken health endpoint must fail immediately.
async function ready(url) {
  const signal = AbortSignal.timeout(10000);
  let delay = 10;
  for (;;) {
    try {
      const reply = await fetch(url, { signal });
      assert.equal(reply.status, 200);
      return reply.json();
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED" || signal.aborted) throw error;
      await require("node:timers/promises").setTimeout(delay, undefined, { signal });
      delay = Math.min(250, delay * 2);
    }
  }
}

async function smoke() {
  assert.ok(process.getuid() !== 0);
  for (const file of ["team", ".env", "deploy/team.cjs", "ui", "relay/config.json", "node_modules/jiti"]) {
    assert.equal(fs.existsSync(file), false, file);
  }
  const mode = process.argv[2];
  assert.ok(mode === "first" || mode === "restart" || mode === "recovered");
  const base = "http://127.0.0.1:7002";
  const health = await ready(base + "/healthz");
  assert.ok(health.ok && health.proto === 5);
  const entry = await fetch(base + "/", { headers: { "Accept-Encoding": "br" } });
  assert.equal(entry.headers.get("content-encoding"), "br");
  assert.match(await entry.text(), /Pi-Remote/);
  const room = "docker-smoke";
  const host = await peer(7001, "local", process.env.PI_REMOTE_LOCAL_TOKEN);
  // Publish once. A fresh relay has to open the original SQLite catalog
  // with the original device grant before the computer comes back.
  const deviceId = "desk";
  if (mode === "first") {
    const device = await peer(7001, "local", process.env.PI_REMOTE_LOCAL_TOKEN, ["session.batch"]);
    device.send({ type: "device_register", device: { id: deviceId, name: "Desktop", platform: "linux",
      sessionAccess: "projects", projects: ["/work"] } });
    const published = await device({
      type: "session_manifest", deviceId, generation: device.auth.manifestBatch.generation, sequence: 1,
      root: "/sessions", scope: "device", coverage: "listed", full: true, truncated: false, updatedAt: Date.now(),
      batch: { id: "f".repeat(32), index: 0, count: 1, total: 1 },
      sessions: [{ id: room, name: "Stored catalog", cwd: "/work", path: "/sessions/demo.jsonl",
        fileRevision: "revision-one", firstMessage: null, parentSession: null, active: false, messageCount: 1,
        sizeBytes: 10, createdAt: 1, updatedAt: 10 }],
    }, "session_manifest_applied");
    assert.ok(published.ok, published.code);
  }
  const app = await peer(7002, "viewer", process.env.PI_REMOTE_VIEWER_TOKEN, ["room.schedule"]);
  const accessRevision = app.auth.devices.find(row => row.id === deviceId)?.accessRevision;
  assert.ok(accessRevision);
  const catalog = await app({ type: "query", id: "check-catalog", op: "sessions.list",
    params: { deviceId, accessRevision } }, "result");
  assert.equal(catalog.data.total, 1);
  assert.equal(catalog.data.sessions[0].name, "Stored catalog");
  const anchor = await host({
    type: "room_register", room: { id: room, deviceId, cwd: "/work", platform: "linux", epoch: 1, instance: mode === "first" ? "a".repeat(12) : "b".repeat(12) },
  }, "room_registered");
  const message = { timestamp: 1, content: "survives a clean restart", role: "user" };
  if (mode === "first") {
    assert.equal(anchor.msgCount, 0);
    sockets[0].send(JSON.stringify({ type: "snapshot", room, messages: [message] }));
    assert.equal((await host({ type: "sync", room }, "room_registered")).msgCount, 1);
  } else assert.equal(anchor.msgCount, 1);
  const denied = await app({ type: "subscribe", id: "missing-permission", room }, "error");
  assert.equal(denied.code, "access_changed");
  const snap = await app({ type: "subscribe", id: "read-private", room, expectedDeviceId: deviceId,
    expectedAccessRevision: accessRevision, expectedAccountId: app.auth.accountId, expectedClearedAt: 0 }, "snapshot");
  assert.deepEqual(snap.messages, [message]);
  const target = { roomId: room, deviceId, ifAccountId: app.auth.accountId, accessRevision, clearedAt: 0 };
  if (mode === "first") {
    const created = await app({ type: "mutation", op: "schedules.create", id: "make-timer",
      idempotencyKey: "container-schedule", params: { ...target, kind: "every", segment: "follow_up",
        text: "Review offline recovery", intervalMs: 3600000 } }, "result");
    assert.ok(created.ok);
  }
  const list = await app({ type: "query", op: "schedules.list", id: "read-timers", params: target }, "result");
  assert.ok(list.ok);
  assert.equal(list.data.schedules.length, 1);
  assert.equal(list.data.schedules[0].state, mode === "recovered" ? "held" : "armed");
  console.log("Personal relay " + mode + " verified");
}

smoke().catch(error => {
  console.error("Personal container smoke failed", error.code || error.name, error.stack?.split("\n").find(line => line.includes("[stdin]")));
  process.exitCode = 1;
}).finally(() => { for (const socket of sockets) socket.terminate(); });
