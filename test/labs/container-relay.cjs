// Run through docker exec while the image's own CMD is serving.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { once } = require("node:events");
const WebSocket = require("ws");

const sockets = [];
async function peer(port, role, token) {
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
      if (reply.type === "error") reject(new Error(reply.code));
      else resolve(reply);
    };
    socket.on("message", receive);
    socket.send(JSON.stringify(frame));
  });
  const auth = await request({ type: "auth", role, token, proto: 5 }, "auth_result");
  assert.ok(auth.ok && auth.proto === 5);
  return request;
}

async function smoke() {
  assert.ok(process.getuid() !== 0);
  for (const file of ["team", ".env", "deploy/team.cjs", "ui", "relay/config.json", "node_modules/jiti"]) {
    assert.equal(fs.existsSync(file), false, file);
  }
  const mode = process.argv[2];
  assert.ok(mode === "first" || mode === "restart");
  const base = "http://127.0.0.1:7002";
  const health = await (await fetch(base + "/healthz")).json();
  assert.ok(health.ok && health.proto === 5);
  const entry = await fetch(base + "/", { headers: { "Accept-Encoding": "br" } });
  assert.equal(entry.headers.get("content-encoding"), "br");
  assert.match(await entry.text(), /Pi-Remote/);
  const room = "docker-smoke";
  const host = await peer(7001, "local", process.env.PI_REMOTE_LOCAL_TOKEN);
  const app = await peer(7002, "viewer", process.env.PI_REMOTE_VIEWER_TOKEN);
  const anchor = await host({
    type: "room_register", room: { id: room, epoch: 1, instance: mode === "first" ? "a".repeat(12) : "b".repeat(12) },
  }, "room_registered");
  const message = { timestamp: 1, content: "survives a clean restart", role: "user" };
  if (mode === "first") {
    assert.equal(anchor.msgCount, 0);
    sockets[0].send(JSON.stringify({ type: "snapshot", room, messages: [message] }));
    assert.equal((await host({ type: "sync", room }, "room_registered")).msgCount, 1);
  } else assert.equal(anchor.msgCount, 1);
  const snap = await app({ type: "subscribe", room }, "snapshot");
  assert.deepEqual(snap.messages, [message]);
  console.log("Personal relay " + mode + " verified");
}

smoke().catch(error => {
  console.error("Personal container smoke failed", error.code || error.name, error.stack?.split("\n").find(line => line.includes("[stdin]")));
  process.exitCode = 1;
}).finally(() => { for (const socket of sockets) socket.terminate(); });
