"use strict";
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { catalogReceipt } = require("../../relay/api/contract.mjs");

function observation(item) {
  if (typeof item === "string") item = { id: item };
  return {
    name: "Entry " + item.id, cwd: "/work", path: "/sessions/" + item.id + ".jsonl",
    fileRevision: "snapshot-" + (item.updatedAt || 10), firstMessage: null, parentSession: null,
    active: false, messageCount: 1, sizeBytes: 100, createdAt: 1, updatedAt: 10, ...item,
  };
}

function page(generation, sequence, sessions, options = {}) {
  return {
    type: "session_manifest", deviceId: "pc", root: "/sessions", scope: "device", coverage: "flat",
    generation, sequence, full: false, truncated: false, updatedAt: Date.now(),
    batch: { id: randomBytes(16).toString("hex"), index: 0, count: 1, total: sessions.length },
    sessions: sessions.map(observation), ...options,
  };
}

function publisher(client, deviceId = "pc") {
  const { generation } = client.auth.manifestBatch;
  let sequence = 1;
  async function submit(frame) {
    client.send(frame);
    const receipt = await client.next(msg => msg.type === "session_manifest_applied" && msg.batchId === (frame.batch?.id ?? frame.batchId));
    assert.ok(catalogReceipt.is(receipt), "Catalog receipt must match the public v5 schema");
    assert.equal(receipt.deviceId, deviceId);
    assert.equal(receipt.generation, frame.generation);
    assert.equal(receipt.sequence, frame.sequence);
    if (receipt.ok && sequence === frame.sequence) sequence++;
    return receipt;
  }
  function make(sessions, options) {
    return page(generation, sequence, sessions, { deviceId, ...options });
  }
  async function publish(sessions, options) {
    const reply = await submit(make(sessions, options));
    assert.equal(reply.ok, true, reply.code);
    return reply;
  }
  return { make, submit, publish, get sequence() { return sequence; } };
}

// Hold only the completion message from a real SQLite worker. The next
// test action runs after COMMIT but before the relay publishes its revision.
function holdCatalogCommit(t, relay) {
  const imports = relay.rooms.catalogImports;
  const receive = imports.receive;
  const committed = Promise.withResolvers();
  let completion;
  const hold = t.mock.method(imports, "receive", function(message) {
    if (message.type !== "done") return receive.call(this, message);
    completion = message;
    committed.resolve();
  });
  return {
    async ready(publication) {
      await Promise.race([committed.promise, publication]);
      assert.ok(completion?.ok);
    },
    release() {
      hold.mock.restore();
      if (completion && imports.current?.message.id === completion.id) imports.receive(completion);
    },
  };
}

module.exports = { observation, page, publisher, holdCatalogCommit };
