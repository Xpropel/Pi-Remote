"use strict";
// Test the exact bytes emitted by the computer and recovered on the
// other side of a real session selection. The relay admits whole bodies,
// keeps bounded serialized copies and never decrypts sealed content.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AccountIndex } = require("../relay/index.js");
const { sanitizeArchive, ArchiveCache, ARCHIVE_MAX_BYTES } = require("../relay/sessionArchive.js");
const { publisher } = require("./helpers/catalog.cjs");
const attach = require("../deploy/attach.cjs");

const ACK = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
const FIRST = "FIRST-MARKER the sealed archive preview";
const BODY = "BODY-MARKER the sealed archive body text";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "pi-crypto3a-"));

/** Independent open of the pinned ACK envelope layout (nonce12 || ct || tag16). */
function openAckText(ack, ctB64) {
  const raw = Buffer.from(ctB64, "base64");
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", ack, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function sampleArchive() {
  return {
    id: "sess-arch-1",
    path: "/sess/t_sess-arch-1.jsonl",
    cwd: "/work/app",
    name: "arch chat",
    firstMessage: FIRST,
    messageCount: 2,
    modified: "2024-01-01T00:00:00.000Z",
    sizeBytes: 1234,
    createdAt: 1700000000000,
    updatedAt: 1700000000001,
    parentSession: "p1",
    truncated: false,
    omitted: 0,
    messages: [
      { id: "m1", role: "user", text: FIRST, timestamp: 1700000000001 },
      { id: "m2", role: "assistant", text: BODY, timestamp: 1700000000002 },
    ],
  };
}

const sealedSample = () => attach.archiveWireBody(sampleArchive(), ACK);

/* ------------------------------------------------------------------ */
/* sanitizeArchive: sealed and plaintext archives       */
/* ------------------------------------------------------------------ */

test("stage3-archive sanitize: a sealed archive passes through untouched", () => {
  const sealed = sealedSample();
  const out = sanitizeArchive(sealed);
  assert.ok(out, "sealed archive is accepted");
  assert.equal(JSON.stringify(out), JSON.stringify(sealed), "byte-identical, key order included");
  assert.equal(out.enc, 1);
  assert.equal(typeof out.ct, "string");
  assert.deepEqual(out.messages, []);
  assert.equal(typeof out.firstMessage, "object", "the envelope is not String()-coerced");
  assert.equal(out.firstMessage.enc, 1);
  assert.equal(openAckText(ACK, out.firstMessage.ct), FIRST);
  // Admission of the cached bytes is idempotent.
  assert.equal(JSON.stringify(sanitizeArchive(out)), JSON.stringify(sealed));
});

test("stage3-archive sanitize: sealed validation -- bad id, missing messages, oversize", () => {
  const sealed = sealedSample();
  assert.equal(sanitizeArchive({ ...sealed, id: "" }), null);
  assert.equal(sanitizeArchive({ ...sealed, id: "x".repeat(201) }), null);
  assert.equal(sanitizeArchive({ ...sealed, messages: undefined }), null, "a sealed body without its messages array is rejected, not mangled");
  const big = { ...sealed, ct: Buffer.alloc(ARCHIVE_MAX_BYTES, 7).toString("base64") };
  assert.ok(Buffer.byteLength(JSON.stringify(big), "utf8") > ARCHIVE_MAX_BYTES);
  assert.equal(sanitizeArchive(big), null, "oversize sealed archive is rejected whole, never truncated");
});

test("stage3-archive store: oversize sealed re-push evicts the stale cached copy", () => {
  const dev = { id: "d1" };
  const sealed = sealedSample();
  const cache = new ArchiveCache();
  assert.ok(cache.put(dev, sealed, "v1", true));
  assert.deepEqual(cache.get(dev, sealed.id, "v1", true), sealed);
  const big = { ...sealed, ct: Buffer.alloc(ARCHIVE_MAX_BYTES, 3).toString("base64") };
  assert.equal(cache.put(dev, big, "v2", true), false);
  assert.equal(dev.archives.has(sealed.id), false, "the stale sealed copy is evicted, same as plaintext oversize");
});

test("plaintext preview admission preserves valid bytes and rejects ambiguous private fields", () => {
  const wire = attach.archiveWireBody(sampleArchive(), null);
  assert.equal(wire.path, undefined);
  assert.equal(wire.enc, undefined);
  assert.deepEqual(sanitizeArchive(wire), wire);
  for (const extra of [
    { path: "/private" }, { secret: "not for display" }, { ct: "cipher" },
    { messages: [{ id: "a", role: "system", text: "internal" }] },
  ]) assert.equal(sanitizeArchive({ ...wire, ...extra }), null);
});

/* ------------------------------------------------------------------ */
/* AccountIndex: firstMessageEnc passthrough and pair semantics        */
/* ------------------------------------------------------------------ */

function manifestWith(idx, sessions, nowAt = 5000) {
  return idx.applyManifest("admin", "dev-1", { full: false, updatedAt: nowAt, sessions }, nowAt);
}

test("stage3-archive index: a sealed manifest row is stored as an envelope-only pair and persists", () => {
  const dir = tmpDir();
  const idx = new AccountIndex(dir);
  const env = { enc: 1, ct: "RU5W" };
  const res = manifestWith(idx, [{
    id: "s1", path: "/s/s1.jsonl", cwd: "/w", name: "S", firstMessage: null, firstMessageEnc: env,
    messageCount: 3, sizeBytes: 10, createdAt: 1, updatedAt: 1000,
  }], 2000);
  assert.equal(res.ok, true);
  const row = idx.getSession("admin", "dev-1", "s1");
  assert.equal(row.firstMessage, "", "no plaintext preview is stored next to the envelope");
  assert.deepEqual(row.firstMessageEnc, env);
  const file = idx._sessionsFile("admin", "dev-1");
  idx.release();
  assert.ok(fs.readFileSync(file).includes('"firstMessageEnc"'));
  const restored = new AccountIndex(dir);
  assert.deepEqual(restored.getSession("admin", "dev-1", "s1").firstMessageEnc, env);
  restored.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("stage3-archive index: plaintext and sealed previews replace each other, never coexist", t => {
  const idx = new AccountIndex(tmpDir());
  t.after(() => { idx.release(); fs.rmSync(idx.dir, { recursive: true, force: true }); });
  const base = { id: "s2", path: "/s/s2.jsonl", cwd: "/w", name: "", messageCount: 1, sizeBytes: 1, createdAt: 1 };
  manifestWith(idx, [{ ...base, firstMessage: "plain preview", updatedAt: 1000 }], 2000);
  let row = idx.getSession("admin", "dev-1", "s2");
  assert.equal(row.firstMessage, "plain preview");
  assert.equal(row.firstMessageEnc, undefined, "plaintext rows keep the legacy shape (no envelope field)");

  manifestWith(idx, [{ ...base, firstMessage: null, firstMessageEnc: { enc: 1, ct: "RU5W" }, updatedAt: 2000 }], 3000);
  row = idx.getSession("admin", "dev-1", "s2");
  assert.equal(row.firstMessage, "", "sealing clears the stored plaintext preview");
  assert.deepEqual(row.firstMessageEnc, { enc: 1, ct: "RU5W" });

  // No plaintext should remain in a row, a search term or a free page.
  assert.equal(fs.readFileSync(idx._sessionsFile("admin", "dev-1")).includes("plain preview"), false);
  // Every observation is authoritative. Locking a computer can withdraw
  // the preview even when its file revision did not change.
  manifestWith(idx, [{ id: "s2", messageCount: 9, updatedAt: 3000 }], 4000);
  row = idx.getSession("admin", "dev-1", "s2");
  assert.equal(row.messageCount, 9);
  assert.equal(row.firstMessageEnc, undefined);
  assert.equal(row.firstMessage, "");

  manifestWith(idx, [{ ...base, firstMessage: "back to plain", updatedAt: 4000 }], 5000);
  row = idx.getSession("admin", "dev-1", "s2");
  assert.equal(row.firstMessage, "back to plain");
  assert.equal(row.firstMessageEnc, undefined, "a fresh plaintext preview clears the stale envelope");
});

test("stage3-archive index: disk import distinguishes malformed and sealed preview values", t => {
  const idx = new AccountIndex(tmpDir());
  t.after(() => { idx.release(); fs.rmSync(idx.dir, { recursive: true, force: true }); });
  const base = { id: "s3", path: "/s/s3.jsonl", cwd: "/w", name: "", messageCount: 1, sizeBytes: 1, createdAt: 1 };
  for (const bad of [{ enc: 2, ct: "RU5W" }, { enc: 1, ct: 42 }, { enc: 1, ct: "" }, { enc: 1, ct: "x".repeat(9000) }, "sealed?", [1, 2]]) {
    manifestWith(idx, [{ ...base, firstMessage: "keep me", firstMessageEnc: bad, updatedAt: 1000 }], 2000);
    const row = idx.getSession("admin", "dev-1", "s3");
    assert.equal(row.firstMessage, "keep me", `malformed envelope ${JSON.stringify(bad)} does not disturb the plaintext preview`);
    assert.equal(row.firstMessageEnc, undefined);
  }
  manifestWith(idx, [{ ...base, firstMessage: { enc: 1, ct: "RElBTEVDVA==" }, updatedAt: 2000 }], 3000);
  const row = idx.getSession("admin", "dev-1", "s3");
  assert.equal(row.firstMessage, "");
  assert.deepEqual(row.firstMessageEnc, { enc: 1, ct: "RElBTEVDVA==" });
});

/* ------------------------------------------------------------------ */
/* End-to-end catalog and selection tests                            */
/* ------------------------------------------------------------------ */

async function live(t, sealed) {
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const { relay, connect, close } = await openDataRelay();
  t.after(close);
  const deviceId = "dev-archive";
  const computer = await connect([], "local");
  computer.send({ type: "device_register", device: {
    sessionAccess: "all",
    id: deviceId, name: "Linux", platform: "linux", requiresSealedContent: sealed,
  } });
  const row = { ...attach.manifestWireRow(sampleArchive(), sealed ? ACK : null), fileRevision: "exact-revision" };
  await publisher(computer, deviceId).publish([row], { full: true, root: "/sess" });
  const params = { deviceId, sessionId: row.id };
  const select = viewer => viewer.call("sessions.preview", params, "read");
  async function receive(viewer, session) {
    const read = await computer.next(f => f.type === "session_preview");
    assert.equal(read.sessionId, row.id);
    assert.equal(read.fileRevision, row.fileRevision);
    computer.send({ type: "session_archive", deviceId, previewId: read.previewId, fileRevision: read.fileRevision, session });
    return (await viewer.next(f => f.type === "update" && f.op === "sessions.preview" && f.id === "read")).data;
  }
  return { relay, row, deviceId, select, receive, connect, computer };
}

/**
 * A faithful Node port of the web consumer's whole-blob branch
 * (useRelay.decryptAndStoreArchive): open session.ct for { messages },
 * open the firstMessage envelope, and return the decrypted session.
 */
function consumerDecrypt(session, ack) {
  assert.equal(session.enc, 1);
  const parsed = JSON.parse(openAckText(ack, session.ct));
  const list = Array.isArray(parsed) ? parsed : parsed.messages;
  const messages = list.filter((m) => m && typeof m === "object" && typeof m.text === "string");
  let firstMessage = session.firstMessage ?? null;
  if (firstMessage && typeof firstMessage === "object" && firstMessage.enc === 1) {
    firstMessage = openAckText(ack, firstMessage.ct);
  }
  return { messages, firstMessage };
}

test("sealed previews cross the relay byte-identically only after selection, including cache hits", async t => {
  const { relay, select, receive, connect, deviceId, computer } = await live(t, true);
  const v1 = await connect(["crypto.content"]);
  const sealed = sealedSample();
  const sent = JSON.stringify(sealed);
  assert.equal((await select(v1)).state, "loading");
  const ready = await receive(v1, sealed);
  assert.equal(JSON.stringify(ready.session), sent);
  assert.ok(!JSON.stringify(ready).includes("MARKER"));
  assert.equal(relay.devices.get(deviceId).archives.get(sealed.id).body, sent);
  const opened = consumerDecrypt(ready.session, ACK);
  assert.deepEqual(opened.messages.map(m => m.text), [FIRST, BODY]);
  assert.equal(opened.firstMessage, FIRST);
  const v2 = await connect(["crypto.content"]);
  await v2.call("roster.get");
  assert.ok(!JSON.stringify([v2.auth, v2.messages]).includes(sealed.ct));
  const replay = await select(v2);
  assert.equal(JSON.stringify(replay.session), sent);
  assert.equal(computer.messages.some(f => f.type === "session_preview"), false);
});

test("a computer response containing local-only fields is rejected and can be retried", async t => {
  const { select, receive, connect } = await live(t, false);
  const viewer = await connect();
  assert.equal((await select(viewer)).state, "loading");
  const plain = attach.archiveWireBody(sampleArchive(), null);
  const invalid = await receive(viewer, { ...plain, path: "/secret/local.jsonl" });
  assert.equal(invalid.code, "invalid_response");
  assert.ok(!JSON.stringify(invalid).includes("secret"));
  viewer.send({ type: "cancel", op: "sessions.preview", id: "read" });
  assert.equal((await select(viewer)).state, "loading");
  const ready = await receive(viewer, plain);
  assert.deepEqual(ready.session, plain);
  assert.equal(ready.session.messages.length, 2);
  assert.equal(ready.session.path, undefined);
});

test("a sealed observation reaches sessions.list as an envelope and stays outside literal search", async t => {
  const { relay, row, deviceId, connect } = await live(t, true);
  const stored = relay.index.getSession("admin", deviceId, row.id);
  assert.equal(stored.firstMessage, "");
  assert.deepEqual(stored.firstMessageEnc, row.firstMessageEnc);
  assert.equal(openAckText(ACK, stored.firstMessageEnc.ct), FIRST);
  const viewer = await connect(["crypto.content"]);
  const page = await viewer.call("sessions.list", { deviceId });
  assert.equal(page.sessions.length, 1);
  assert.deepEqual(page.sessions[0].firstMessage, row.firstMessageEnc);
  assert.equal(openAckText(ACK, page.sessions[0].firstMessage.ct), FIRST);
  for (const query of [FIRST, stored.firstMessageEnc.ct.slice(0, 20)]) {
    assert.deepEqual((await viewer.call("sessions.search", { deviceId, query })).sessions, []);
  }
});
