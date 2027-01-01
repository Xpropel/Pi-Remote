"use strict";
/**
 * Modularity & unit tests for the decomposed RoomStore architecture
 * (`relay/store.js` facade + `relay/store/{codec,layout,indexing,writes}.js`).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const STORE_ROOT = path.resolve(__dirname, "..", "relay");
const STORE_DIR = path.join(STORE_ROOT, "store");

const store = require("../relay/store.js");
const codec = require("../relay/store/codec.js");
const layout = require("../relay/store/layout.js");
const indexing = require("../relay/store/indexing.js");
const writes = require("../relay/store/writes.js");

test("relay/store.js is a thin facade (<400 lines) backed by relay/store/*.js modules", () => {
  const facadePath = path.join(STORE_ROOT, "store.js");
  const lines = fs.readFileSync(facadePath, "utf8").split("\n").length;
  assert.ok(lines < 400, `expected relay/store.js < 400 lines, got ${lines}`);

  const expectedModules = ["codec.js", "layout.js", "indexing.js", "writes.js"];
  for (const name of expectedModules) {
    const file = path.join(STORE_DIR, name);
    assert.equal(fs.existsSync(file), true, `missing module ${file}`);
    const loaded = require(file);
    assert.equal(typeof loaded, "object");
    assert.ok(Object.keys(loaded).length > 0, `module ${name} should export symbols`);
  }
});

test("relay/store.js preserves exact public exports and prototype method bindings", () => {
  const expectedExports = [
    "RoomStore",
    "SEGMENT_MAX_BYTES",
    "UNCLASSIFIED_SEG",
    "cleanCid",
    "contentText",
    "deviceSegment",
    "encodeCwdSegment",
    "hashOf",
    "remoteEchoMatches",
  ];
  assert.deepEqual(Object.keys(store).sort(), expectedExports);

  assert.equal(typeof store.RoomStore, "function");
  assert.equal(store.hashOf, codec.hashOf);
  assert.equal(store.contentText, codec.contentText);
  assert.equal(store.remoteEchoMatches, codec.remoteEchoMatches);
  assert.equal(store.cleanCid, codec.cleanCid);
  assert.equal(store.encodeCwdSegment, codec.encodeCwdSegment);
  assert.equal(store.deviceSegment, codec.deviceSegment);
  assert.equal(store.SEGMENT_MAX_BYTES, codec.SEGMENT_MAX_BYTES);
  assert.equal(store.UNCLASSIFIED_SEG, codec.UNCLASSIFIED_SEG);

  // Every method from layout/indexing/writes is disjoint and installed on RoomStore.prototype
  const seen = new Set();
  for (const [label, methods] of [["layout", layout], ["indexing", indexing], ["writes", writes]]) {
    for (const [name, fn] of Object.entries(methods)) {
      assert.equal(typeof fn, "function", `${label}.${name} must be a function`);
      assert.equal(seen.has(name), false, `duplicate method name across submodules: ${name}`);
      seen.add(name);
      const desc = Object.getOwnPropertyDescriptor(store.RoomStore.prototype, name);
      assert.ok(desc, `missing RoomStore.prototype.${name}`);
      assert.equal(desc.value, fn);
      assert.equal(desc.writable, true);
      assert.equal(desc.enumerable, false);
      assert.equal(desc.configurable, true);
    }
  }
});

test("codec: packSeqs / packedSeqsValid / unpackSeqs roundtrip and bounds", () => {
  const packed = codec.packSeqs(new Set([5, 1, 2, 3, 10, 11, 0, -4, 3.5]));
  assert.deepEqual(packed, [[1, 3], [5, 5], [10, 11]]);
  assert.equal(codec.packedSeqsValid(packed, 11), true);
  assert.equal(codec.packedSeqsValid(packed, 10), false);
  assert.deepEqual([...codec.unpackSeqs(packed, 11)].sort((a, b) => a - b), [1, 2, 3, 5, 10, 11]);

  // Reject malformed / inverted / oversized ranges
  assert.equal(codec.packedSeqsValid("not-array"), false);
  assert.equal(codec.packedSeqsValid([[5, 3]]), false);
  assert.equal(codec.packedSeqsValid([[0, 2]]), false);
  const imprecise = Number.MAX_SAFE_INTEGER + 1;
  assert.equal(codec.packedSeqsValid([[imprecise, imprecise]]), false);
  assert.equal(codec.packedSeqsValid([[1, codec.SEQ_RANGE_MAX + 1]]), false);
  assert.equal(codec.unpackSeqs([[1, codec.SEQ_RANGE_MAX + 1]]), null);
  assert.equal(codec.unpackSeqs([[1, 4], [8, 10]], 10, 6), null);
  assert.deepEqual([...codec.unpackSeqs([[1, 4], [8, 10]], 10, 7)], [1, 2, 3, 4, 8, 9, 10]);
});

test("codec: cleanCid, safeRoomId, encodeCwdSegment, deviceSegment, escapeRegExp", () => {
  assert.equal(codec.cleanCid("abc_123-XYZ"), "abc_123-XYZ");
  assert.equal(codec.cleanCid("a".repeat(64)), "a".repeat(64));
  assert.equal(codec.cleanCid("a".repeat(65)), null);
  assert.equal(codec.cleanCid("bad space"), null);
  assert.equal(codec.cleanCid(123), null);

  assert.equal(codec.safeRoomId("room_1.a-b"), true);
  assert.equal(codec.safeRoomId("."), false);
  assert.equal(codec.safeRoomId(".."), false);
  assert.equal(codec.safeRoomId("../escape"), false);
  assert.equal(codec.safeRoomId(""), false);

  assert.equal(codec.encodeCwdSegment("/Users/a/project/"), "--Users-a-project--");
  assert.equal(codec.encodeCwdSegment("C:\\Users\\dev\\repo"), "--C--Users-dev-repo--");
  assert.equal(codec.encodeCwdSegment("   "), null);
  const longCwd = "/work/" + "segment-".repeat(40);
  const encodedLong = codec.encodeCwdSegment(longCwd);
  assert.ok(encodedLong.startsWith("--") && encodedLong.endsWith("--"));
  assert.ok(encodedLong.length <= 200);

  assert.equal(codec.deviceSegment("dev-01_a.b"), "dev-01_a.b");
  assert.notEqual(codec.deviceSegment("../bad"), "../bad");
  assert.notEqual(codec.deviceSegment(".."), "..");

  const escaped = codec.escapeRegExp("a.b+c*(d)?[e]^$\\|");
  assert.equal(new RegExp(`^${escaped}$`).test("a.b+c*(d)?[e]^$\\|"), true);
});

test("codec: cleanToolMeta & toolMetaSame whitelist and equality", () => {
  assert.equal(codec.cleanToolMeta(null), null);
  assert.equal(codec.cleanToolMeta({ toolCallId: "" }), null);
  assert.equal(codec.cleanToolMeta({ toolCallId: "x".repeat(codec.TOOLMETA_ID_MAX + 1) }), null);

  const cleaned = codec.cleanToolMeta({
    toolCallId: "tc-1",
    isError: true,
    exit_code: 124,
    wall_time_seconds: 3.5,
    termStatus: "timeout",
    endedAt: 1700000000000,
    extraIgnored: "nope",
  });
  assert.deepEqual(cleaned, {
    toolCallId: "tc-1",
    isError: true,
    exit_code: 124,
    wall_time_seconds: 3.5,
    termStatus: "timeout",
    endedAt: 1700000000000,
  });
  assert.equal(codec.toolMetaSame(cleaned, { ...cleaned }), true);
  assert.equal(codec.toolMetaSame(cleaned, { ...cleaned, exit_code: 0 }), false);

  const filtered = codec.cleanToolMeta({
    toolCallId: "tc-2",
    isError: "yes",
    exit_code: NaN,
    termStatus: "unknown",
    endedAt: -1,
  });
  assert.deepEqual(filtered, { toolCallId: "tc-2" });
});

test("codec: contentText, hashOf, hashPinsTimestamp, remoteEchoMatches, remoteJson", () => {
  assert.equal(codec.contentText({ content: "plain" }), "plain");
  assert.equal(
    codec.contentText({
      content: [
        { type: "text", text: "hi " },
        { type: "toolCall", name: "bash" },
        { type: "image" },
      ],
    }),
    "hi [tool:bash]",
  );
  assert.equal(codec.contentText({ summary: "sum" }), "sum");
  assert.equal(codec.contentText({ command: "ls", output: "a.txt" }), "ls\na.txt");

  const m1 = { role: "user", timestamp: 100, content: "hello" };
  const m2 = { role: "user", timestamp: 200, content: "hello" };
  assert.notEqual(codec.hashOf(m1), codec.hashOf(m2));
  assert.equal(codec.hashOf(m1).length, 12);
  assert.equal(codec.hashPinsTimestamp(m1), true);

  const custom1 = { role: "custom", timestamp: 100, summary: "same" };
  const custom2 = { role: "custom", timestamp: 200, summary: "same" };
  assert.equal(codec.hashOf(custom1), codec.hashOf(custom2));
  assert.equal(codec.hashPinsTimestamp(custom1), false);

  // Prefix-only hashing (first 2048 chars)
  const bigHead = "x".repeat(2048);
  assert.equal(
    codec.hashOf({ role: "assistant", timestamp: 1, content: bigHead + "AAA" }),
    codec.hashOf({ role: "assistant", timestamp: 1, content: bigHead + "BBB" }),
  );

  assert.equal(codec.remoteEchoMatches("ok", "ok"), true);
  assert.equal(codec.remoteEchoMatches("ok", "ok\n\n[Image #1 resized]"), true);
  assert.equal(codec.remoteEchoMatches("ok", "ok, sure"), false);
  assert.equal(codec.remoteEchoMatches("ok", "ok\n\nnot an image"), false);

  const rJson = JSON.parse(codec.remoteJson("ping", 42, "cid-1"));
  assert.deepEqual(rJson, {
    role: "user",
    remote: true,
    content: [{ type: "text", text: "ping" }],
    timestamp: 42,
    cid: "cid-1",
  });
});

test("codec: envelope, hex regexes, echoH, encMeta, anchorOf, newRev, sha1", () => {
  const validH = "a".repeat(64);
  const validFp = "0123456789abcdef";

  assert.equal(codec.HMAC_HEX_RE.test(validH), true);
  assert.equal(codec.HMAC_HEX_RE.test("g".repeat(64)), false);
  assert.equal(codec.HMAC_HEX_RE.test("A".repeat(64)), false);
  assert.equal(codec.ACK_FP_RE.test(validFp), true);
  assert.equal(codec.ACK_FP_RE.test("0123456789abcdeF"), false);
  assert.equal(codec.CKPT_TMP_RE.test("r1.ckpt.json.123.deadbeef.tmp"), true);
  assert.equal(codec.CKPT_TMP_RE.test("r1.index.json.45.0123abcd.tmp"), true);
  assert.equal(codec.CKPT_TMP_RE.test("r1.ckpt.json.123.zzzzzzzz.tmp"), false);

  const env = { enc: 1, role: "user", h: validH, ct: "ciphertext" };
  assert.equal(codec.isEnvelope(env), true);
  assert.equal(codec.isEnvelope({ ...env, h: "z".repeat(64) }), false);
  assert.equal(codec.isEnvelope({ ...env, ct: "" }), false);
  assert.equal(codec.anchorOf(env), validH);
  assert.equal(codec.cleanEchoH(validH), validH);
  assert.equal(codec.cleanEchoH("short"), null);

  assert.deepEqual(JSON.parse(codec.envelopeFrameJson({ ...env, echoH: validH })), env);
  assert.deepEqual(
    JSON.parse(codec.remoteEnvelopeJson({ at: 99, h: validH, ct: "ct1", cid: "c1" })),
    { enc: 1, role: "user", remote: true, timestamp: 99, h: validH, ct: "ct1", cid: "c1" },
  );
  assert.deepEqual(codec.remoteEnvelopeOf({ enc: 1, h: validH, ct: "ct1" }), { h: validH, ct: "ct1" });
  assert.equal(codec.remoteEnvelopeOf({ enc: 0, h: validH, ct: "ct1" }), null);

  const encMeta = codec.cleanEncMeta({ ackFp: validFp, rckWrap: "wrappedKey" });
  assert.deepEqual(encMeta, { enc: 1, ackFp: validFp, rckWrap: "wrappedKey" });
  assert.equal(codec.cleanEncMeta({ ackFp: "bad", rckWrap: "wrappedKey" }), null);
  assert.deepEqual(codec.encMetaOf({ enc: 1, ackFp: validFp, rckWrap: "wrappedKey" }), encMeta);
  assert.deepEqual(codec.encMetaOf({ enc: 1, ackFp: "BAD", rckWrap: "wrappedKey" }), { enc: 1, rckWrap: "wrappedKey" });
  assert.equal(codec.encMetaOf({ enc: 0 }), null);

  assert.match(codec.newRev(), /^[0-9a-f]{12}$/);
  assert.equal(codec.sha1(Buffer.from("abc", "utf8")), "a9993e364706816aba3e25717850c26c9cd0d89d");
});
