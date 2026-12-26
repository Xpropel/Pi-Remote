"use strict";

// The final receipt is durable before the append batch is due. Stop the
// process inside this interval to exercise the two files independently.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const WebSocket = require("ws");
const { startRelay } = require("../../relay/server.js");

async function produce(dataDir, room) {
  const relay = await startRelay({
    dataDir, quiet: true, localPort: 0, viewerPort: 0, persistTranscripts: true,
    localHost: "127.0.0.1", viewerHost: "127.0.0.1", localToken: "lt", viewerToken: "vt",
    adminToken: "registry-admin-token-0123456789", perMessageDeflate: false,
  });
  const ws = new WebSocket(`ws://127.0.0.1:${relay.localPort}/`);
  await once(ws, "open");
  const exchange = (frame, type) => new Promise((resolve, reject) => {
    function receive(data) {
      const message = JSON.parse(data.toString());
      if (message.type === "error") reject(new Error(message.code));
      if (message.type !== type) return;
      ws.off("message", receive);
      resolve(message);
    }
    ws.on("message", receive);
    ws.send(JSON.stringify(frame));
  });
  const auth = await exchange({ type: "auth", proto: 5, role: "local", token: "lt", caps: ["msg.receipts"] }, "auth_result");
  assert.equal(auth.ok, true);
  await exchange({ type: "room_register", room }, "room_registered");
  for (const cid of ["failed", "delivered", "canceled", "unknown", "waiting"]) {
    ws.send(JSON.stringify({ type: "event", room: room.id, event: { type: "remote_message", cid, text: "same" } }));
  }
  const anchor = await exchange({ type: "sync", room: room.id }, "room_registered");
  assert.equal(anchor.seq, 5);
  relay.store.flushAll();
  assert.equal(relay.store.hasPendingWrites(room.id), false);
  // Prevent a slow or heavily loaded CI runner from crossing the batch
  // boundary before the last acknowledgement reaches the computer.
  relay.store._scheduleFlush = () => {};
  for (const cid of ["failed", "delivered", "canceled", "unknown"]) {
    const event = { type: "remote_message_" + cid, cid };
    const ack = await exchange({ type: "event", room: room.id, event }, "message_receipt");
    assert.equal(ack.cid, cid);
    assert.equal(ack.eventType, event.type);
  }
  assert.equal(relay.store.hasPendingWrites(room.id), true);
  process.exit(76);
}

produce(process.argv[2], JSON.parse(process.argv[3])).catch(error => {
  console.error(error);
  process.exit(1);
});
