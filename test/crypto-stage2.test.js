"use strict";
const { viewerList, viewerChange, revokeViewer, reviewed } = require("./helpers/viewer-admin.cjs");
const { reviewLink, approveLink, issuePairing } = require("./helpers/device-admin.cjs");
/**
 * Crypto Phase 2 - viewer identity (design A sections 3.2-3.5 / 7), relay side, e2e:
 *   viewer key registration + tokenless challenge-response login, forged signature and
 *   revoked viewer rejection, the adminSig dual track for management frames, content
 *   key grant routing between devices and viewers with roster stamping, and ackFp
 *   divergence raising key_mismatch.
 * Signature payloads are assembled by hand in this file from the cross-end contract
 * (never via relay helpers), so a drift between the two implementations fails here.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const WebSocket = require("ws");
const { normalizePairCode, newPairCode, pairCheckDigits } = require("../relay/pairing.js");
const { keyFingerprint } = require("../relay/util.js");
const {
  ADMIN_TOKEN, tmpDir, boot, client, sleep, genViewerKeys, genDeviceKeys, signP256, authedViewer, registerViewer,
  viewerKeyAuth, pairDeviceWithKeys, deviceKeyAuth, keyBarrier, reportKey, control, enrollReader,
} = require("./helpers/key-room.cjs");

/* Independent re-implementation of the pinned adminSig canonicalization:
 * payload = utf8("pi-remote-admin-v1") || utf8(frame.type) || utf8(canonical JSON of
 * the frame without adminSig/adminToken/type/id; object keys sorted recursively).
 * The id is excluded: it is a transport correlation handle the web transports
 * stamp onto the frame after signing, not management intent. */
function canonJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonJson(v[k])).join(",") + "}";
}
function adminSign(frame, keys) {
  const rest = {};
  for (const k of Object.keys(frame)) {
    if (k === "adminSig" || k === "adminToken" || k === "type" || k === "id") continue;
    rest[k] = frame[k];
  }
  const payload = Buffer.concat([
    Buffer.from("pi-remote-admin-v1", "utf8"),
    Buffer.from(String(frame.type), "utf8"),
    Buffer.from(canonJson(rest), "utf8"),
  ]);
  return signP256(keys, payload);
}

test("viewer registration + tokenless key login; roster row persisted", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  const keys = genViewerKeys();
  const ack = await registerViewer(admin, { viewerId: "viewer-web-1", keys, id: "reg-1" });
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.viewerId, "viewer-web-1");
  assert.equal(ack.data.keyFp, keyFingerprint(keys.signPub));
  assert.equal(ack.data.admin, false);

  // The roster row is on disk under the account dir (public keys only).
  const stack = [relay.__dir];
  let found = null;
  while (stack.length && !found) {
    const dir = stack.pop();
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === "viewers.jsonl") found = p;
    }
  }
  assert.ok(found, "viewers.jsonl must exist");
  const row = JSON.parse(fs.readFileSync(found, "utf8").trim().split("\n").pop());
  assert.equal(row.viewerId, "viewer-web-1");
  assert.equal(row.signPub, keys.signPub);
  assert.equal(row.boxPub, keys.boxPub);

  // viewers.list shows the row with the contract fields.
  admin.send(viewerList(admin, "lv-1", ADMIN_TOKEN));
  const list = await admin.type("result", (f) => f.id === "lv-1");
  const entry = list.data.viewers.find((v) => v.viewerId === "viewer-web-1");
  assert.ok(entry);
  assert.equal(entry.keyFp, keyFingerprint(keys.signPub));
  assert.equal(entry.admin, false);
  assert.ok(entry.createdAt > 0);
  assert.equal(entry.revokedAt, null);

  // Tokenless key login: no token field is ever sent on this connection.
  const { conn, result } = await viewerKeyAuth(relay, "viewer-web-1", keys);
  t.after(() => conn.close());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.auth, "key");
  assert.equal(result.viewerId, "viewer-web-1");
  assert.ok("ackFp" in result);
  assert.equal(result.ackFp, null);
});

test("registration validation: Ed25519 viewer sign key rejected; active re-key rejected", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  // A device-style key set (Ed25519 sign) is not a valid viewer key set.
  const devKeys = genDeviceKeys();
  const bad = await registerViewer(admin, { viewerId: "viewer-bad", keys: devKeys, id: "reg-bad" });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "bad_args");

  const keys = genViewerKeys();
  const ok = await registerViewer(admin, { viewerId: "viewer-web-2", keys, id: "reg-2" });
  assert.equal(ok.ok, true, JSON.stringify(ok));

  // Same viewerId with different keys while active: rejected, must revoke first.
  const other = genViewerKeys();
  const rekey = await registerViewer(admin, { viewerId: "viewer-web-2", keys: other, id: "reg-3" });
  assert.equal(rekey.ok, false);
  assert.equal(rekey.error.code, "device_mismatch");

  // Registration without any admin proof is refused.
  admin.send(viewerChange(admin, "viewers.register", "reg-4", undefined, { viewerId: "viewer-x", signPub: other.signPub, boxPub: other.boxPub }));
  const denied = await admin.type("result", (f) => f.id === "reg-4");
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "admin_required");
});

test("forged viewer signature rejected (auth_failed); unknown fingerprint rejected pre-challenge", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  const keys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-web-3", keys, id: "reg-1" });

  const attacker = genViewerKeys();
  const forged = await viewerKeyAuth(relay, "viewer-web-3", keys, { signWith: attacker });
  assert.equal(forged.result.ok, false);
  assert.equal(forged.result.code, "auth_failed");
  forged.conn.close();

  const ghost = await viewerKeyAuth(relay, "viewer-web-3", attacker);
  assert.equal(ghost.result.ok, false);
  assert.equal(ghost.result.code, "device_mismatch");
  ghost.conn.close();
});

test("revoked viewer: live connection dropped, key login refused with device_revoked, ack carries ACK-rotation hint", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  const keys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-web-4", keys, id: "reg-1" });
  const { conn } = await viewerKeyAuth(relay, "viewer-web-4", keys);
  t.after(() => conn.close());

  admin.send(revokeViewer(admin, "rev-1", ADMIN_TOKEN, "viewer-web-4"));
  const ack = await admin.type("result", (f) => f.id === "rev-1");
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.equal(ack.data.ackRotationRequired, true);
  assert.equal(ack.data.registration, reviewed(admin, "viewer-web-4"));
  assert.ok(ack.data.closed >= 1, "the live keyed connection must be dropped");

  const dropped = await conn.type("error", (f) => f.code === "device_revoked");
  assert.ok(dropped);

  const again = await viewerKeyAuth(relay, "viewer-web-4", keys);
  assert.equal(again.result.ok, false);
  assert.equal(again.result.code, "device_revoked");
  again.conn.close();

  admin.send(viewerList(admin, "lv-9", ADMIN_TOKEN));
  const list = await admin.type("result", (f) => f.id === "lv-9");
  const entry = list.data.viewers.find((v) => v.viewerId === "viewer-web-4");
  assert.ok(entry.revokedAt > 0);
});

test("adminSig dual track: admin viewer signs management frames; bad sig and non-admin sig rejected", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  const adminKeys = genViewerKeys();
  const regA = await registerViewer(admin, { viewerId: "viewer-admin", keys: adminKeys, admin: true, id: "reg-a" });
  assert.equal(regA.data.admin, true);
  const plainKeys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-plain", keys: plainKeys, id: "reg-p" });

  const { conn: va } = await viewerKeyAuth(relay, "viewer-admin", adminKeys);
  t.after(() => va.close());

  const proof = (adminBy = "viewer-admin") => ({ adminBy, adminTs: Date.now(), adminNonce: crypto.randomUUID() });
  const frame = { ...issuePairing(relay, "pc-sig-1", undefined, { name: "via sig" }), ...proof() };
  va.send({ ...frame, adminSig: adminSign(frame, adminKeys) });
  const ack = await va.type("result", (f) => f.id === "pc-sig-1");
  assert.equal(ack.ok, true, JSON.stringify(ack));
  assert.ok(ack.data.code, "a pair code must be issued");

  // Regression (live breakage): the web identity core signs the frame BEFORE
  // any id exists; the client transports can stamp the
  // request id on afterwards. The relay must still verify the signature --
  // the id is a transport correlation handle, not signed intent.
  const preId = { ...issuePairing(relay, undefined, undefined, { name: "signed before transport id" }), ...proof() };
  va.send({ ...preId, id: "pc-sig-1b", adminSig: adminSign(preId, adminKeys) });
  const ackT = await va.type("result", (f) => f.id === "pc-sig-1b");
  assert.equal(ackT.ok, true, JSON.stringify(ackT));
  assert.ok(ackT.data.code, "a pair code must be issued");

  // The exact flow that broke live: viewers.list signed without an id, the
  // transport-stamped id echoed back on the query result.
  const lvShape = { ...viewerList(va), ...proof() };
  va.send({ ...lvShape, id: "lv-sig-1", adminSig: adminSign(lvShape, adminKeys) });
  const lv = await va.type("result", (f) => f.id === "lv-sig-1");
  assert.ok(lv.data.viewers.some((v) => v.viewerId === "viewer-admin"));

  // Only the id sits outside the signature: a signature made over different
  // signed content (another name) is still rejected.
  const tampered = { ...issuePairing(relay, "pc-sig-2", undefined, { name: "real" }), ...proof() };
  const sigForOther = adminSign({ ...tampered, params: { ...tampered.params, name: "other" } }, adminKeys);
  va.send({ ...tampered, adminSig: sigForOther });
  const bad = await va.type("result", (f) => f.id === "pc-sig-2");
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, "admin_required");

  // A non-admin viewer's perfectly valid signature is still not an admin proof.
  const { conn: vp } = await viewerKeyAuth(relay, "viewer-plain", plainKeys);
  t.after(() => vp.close());
  const frame2 = { ...issuePairing(relay, "pc-sig-3", undefined), ...proof("viewer-plain") };
  vp.send({ ...frame2, adminSig: adminSign(frame2, plainKeys) });
  const denied = await vp.type("result", (f) => f.id === "pc-sig-3");
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, "admin_required");

  // viewers.revoke via adminSig also works (revoking the plain viewer). The signer is
  // named by adminBy: on this frame viewerId is the revocation target, not the signer.
  const rev = { ...revokeViewer(va, "rev-sig-1", undefined, "viewer-plain", lv.data.viewers.find(v => v.viewerId === "viewer-plain").registration), ...proof() };
  va.send({ ...rev, adminSig: adminSign(rev, adminKeys) });
  const revAck = await va.type("result", (f) => f.id === "rev-sig-1");
  assert.equal(revAck.ok, true, JSON.stringify(revAck));
  assert.equal(revAck.data.ackRotationRequired, true);
});

test("content key request/grant routed device<->viewer with roster stamps intact", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  const devKeys = genDeviceKeys();
  await pairDeviceWithKeys(relay, admin, "dev-p2", devKeys);
  const { conn: dev } = await deviceKeyAuth(relay, "dev-p2", devKeys);
  t.after(() => dev.close());

  const viewKeys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-p2", keys: viewKeys, id: "reg-1" });
  const { conn: view } = await viewerKeyAuth(relay, "viewer-p2", viewKeys);
  t.after(() => view.close());

  const devFp = keyFingerprint(devKeys.signPub);
  const viewFp = keyFingerprint(viewKeys.signPub);

  // The requester arrives first. No polling is needed when the
  // authenticated holder reports its key on the other connection.
  dev.send({ type: "content_key_request", id: "need" });
  assert.equal((await dev.type("error", f => f.id === "need")).code, "offline");
  view.send({ type: "ack_report", ackFp: "a".repeat(16) });
  const reqAtViewer = await view.type("content_key_request");
  assert.equal(reqAtViewer.accountId, "admin");
  assert.equal(reqAtViewer.from, devFp);
  assert.equal(reqAtViewer.fromBoxPub, devKeys.boxPub);

  const nonce = crypto.randomBytes(12).toString("base64");
  const ct = crypto.randomBytes(64).toString("base64");

  // Viewer grants to the device; a bogus sender-supplied fromBoxPub must be overridden
  // by the roster stamp.
  view.send({ type: "content_key_grant", to: devFp, nonce, ct, fromBoxPub: devKeys.boxPub });
  const grantAtDevice = await dev.type("content_key_grant");
  assert.equal(grantAtDevice.to, devFp);
  assert.equal(grantAtDevice.nonce, nonce);
  assert.equal(grantAtDevice.ct, ct);
  assert.equal(grantAtDevice.from, viewFp);
  assert.equal(grantAtDevice.fromBoxPub, viewKeys.boxPub);

  assert.equal(grantAtDevice.accountId, "admin");
  // A fresh browser connection for this identity has no local key.
  dev.send({ type: "ack_report", ackFp: "a".repeat(16) });
  const { conn: newView } = await viewerKeyAuth(relay, "viewer-p2", viewKeys);
  t.after(() => newView.close());
  newView.send({ type: "content_key_request", id: "asking" });
  const reqAtDevice = await dev.type("content_key_request");
  assert.equal(reqAtDevice.from, viewFp);
  assert.equal(reqAtDevice.fromBoxPub, viewKeys.boxPub);
  dev.send({ type: "content_key_grant", to: viewFp, nonce, ct });
  assert.equal((await newView.type("content_key_grant")).accountId, "admin");
  const grantAtViewer = await view.type("content_key_grant");
  assert.equal(grantAtViewer.to, viewFp);
  assert.equal(grantAtViewer.from, devFp);
  assert.equal(grantAtViewer.fromBoxPub, devKeys.boxPub);

  // A token-only viewer connection is not a keyed endpoint: grant attempts are refused.
  const { conn: tok } = await authedViewer(relay);
  t.after(() => tok.close());
  tok.send({ type: "content_key_grant", to: devFp, nonce, ct });
  const refused = await tok.type("error", (f) => f.code === "device_mismatch");
  assert.ok(refused);
});

test("regression: grant built by the real contentKeyGrantFrame passes the relay cleaner and reaches the device", async (t) => {
  // Wave 3 follow-up #7, defect A: the UI builder used to emit a nested
  // { accountId, blob: { nonce, ct } } shape that the relay's shared cleaner
  // (top-level to/nonce/ct only) always rejected with bad_args, so a viewer's
  // ACK answer never left the relay. This test sends the frame exactly as the
  // web UI builds it -- the real builder imported from protocol.ts.
  const { contentKeyGrantFrame } = require("../ui/src/relay/protocol.ts");
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  const devKeys = genDeviceKeys();
  await pairDeviceWithKeys(relay, admin, "dev-flat", devKeys);
  const { conn: dev } = await deviceKeyAuth(relay, "dev-flat", devKeys);
  t.after(() => dev.close());

  const viewKeys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-flat", keys: viewKeys, id: "reg-1" });
  const { conn: view } = await viewerKeyAuth(relay, "viewer-flat", viewKeys);
  t.after(() => view.close());

  const devFp = keyFingerprint(devKeys.signPub);
  const viewFp = keyFingerprint(viewKeys.signPub);
  const nonce = crypto.randomBytes(12).toString("base64");
  const ct = crypto.randomBytes(64).toString("base64");

  view.send({ type: "ack_report", ackFp: "1".repeat(16) });
  const frame = contentKeyGrantFrame({ to: devFp, blob: { nonce, ct } });
  assert.deepEqual(Object.keys(frame).sort(), ["ct", "nonce", "to", "type"], "grant frame must be the flat canonical shape");
  view.send(frame);

  const grantAtDevice = await dev.type("content_key_grant");
  assert.equal(grantAtDevice.to, devFp);
  assert.equal(grantAtDevice.nonce, nonce);
  assert.equal(grantAtDevice.ct, ct);
  assert.equal(grantAtDevice.from, viewFp);
  assert.equal(grantAtDevice.fromBoxPub, viewKeys.boxPub);

  // The sender must not be answered with bad_args (the old cleaner's verdict)
  // or offline (routing succeeded above, so neither error may appear).
  await sleep(150);
  assert.equal(
    view.frames.some((f) => f.type === "error" && (f.code === "bad_args" || f.code === "offline")),
    false,
    "the relay must not reject or strand a canonically shaped viewer grant",
  );
});

test("regression: grant reaches every same-fingerprint local connection, not just the first", async (t) => {
  // Wave 3 follow-up #7, defect B: one device normally holds two local
  // connections with the same keyFp -- an attach window connection that does
  // not process grant frames and the extension bridge connection that does.
  // First-match routing silently dropped the grant whenever the window
  // connected first. Both connections below key-auth as the same device; the
  // first stands in for the non-consuming window, the second for the bridge.
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  const devKeys = genDeviceKeys();
  await pairDeviceWithKeys(relay, admin, "dev-dual", devKeys);
  const { conn: windowConn } = await deviceKeyAuth(relay, "dev-dual", devKeys);
  t.after(() => windowConn.close());
  const { conn: bridgeConn } = await deviceKeyAuth(relay, "dev-dual", devKeys);
  t.after(() => bridgeConn.close());

  const viewKeys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-dual", keys: viewKeys, id: "reg-1" });
  const { conn: view } = await viewerKeyAuth(relay, "viewer-dual", viewKeys);
  t.after(() => view.close());

  const devFp = keyFingerprint(devKeys.signPub);
  const nonce = crypto.randomBytes(12).toString("base64");
  const ct = crypto.randomBytes(64).toString("base64");
  view.send({ type: "ack_report", ackFp: "2".repeat(16) });
  view.send({ type: "content_key_grant", to: devFp, nonce, ct });

  // The grant must arrive at BOTH connections: delivery is to every matching
  // endpoint, so the bridge copy lands even though the window connected first.
  const atWindow = await windowConn.type("content_key_grant");
  assert.equal(atWindow.to, devFp);
  assert.equal(atWindow.nonce, nonce);
  const atBridge = await bridgeConn.type("content_key_grant");
  assert.equal(atBridge.to, devFp);
  assert.equal(atBridge.nonce, nonce);
  assert.equal(atBridge.ct, ct);

  await sleep(150);
  assert.equal(
    view.frames.some((f) => f.type === "error" && f.code === "offline"),
    false,
    "a delivered grant must not be answered with the offline error",
  );
});

test("ackFp divergence triggers key_mismatch on both ends; convergence re-arms the warning", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  const devKeys = genDeviceKeys();
  await pairDeviceWithKeys(relay, admin, "dev-ack", devKeys);
  const { conn: dev, result: devAuth } = await deviceKeyAuth(relay, "dev-ack", devKeys);
  t.after(() => dev.close());
  assert.equal(devAuth.ackFp, null, "nothing reported yet");

  const FP_A = "aaaaaaaaaaaaaaaa";
  const FP_B = "bbbbbbbbbbbbbbbb";

  dev.send({ type: "ack_report", ackFp: FP_A });

  const viewKeys = genViewerKeys();
  await registerViewer(admin, { viewerId: "viewer-ack", keys: viewKeys, id: "reg-1" });
  const { conn: view, result: viewAuth } = await viewerKeyAuth(relay, "viewer-ack", viewKeys);
  t.after(() => view.close());
  assert.equal(viewAuth.ackFp, FP_A, "the device consensus is handed to the next key login");

  // Agreeing report: no warning anywhere.
  view.send({ type: "ack_report", ackFp: FP_A });
  await sleep(250);
  assert.equal(view.frames.filter((f) => f.code === "key_mismatch").length, 0);
  assert.equal(dev.frames.filter((f) => f.code === "key_mismatch").length, 0);

  // Diverging report: both reporting ends are warned, with both fingerprints listed.
  view.send({ type: "ack_report", ackFp: FP_B });
  const warnView = await view.type("error", (f) => f.code === "key_mismatch");
  const warnDev = await dev.type("error", (f) => f.code === "key_mismatch");
  assert.deepEqual([...warnView.ackFps].sort(), [FP_A, FP_B]);
  assert.deepEqual([...warnDev.ackFps].sort(), [FP_A, FP_B]);
  assert.equal(warnView.retryable, true);

  // Convergence clears the warned state; a fresh divergence warns again.
  dev.send({ type: "ack_report", ackFp: FP_B });
  await sleep(250);
  view.send({ type: "ack_report", ackFp: FP_A });
  await view.type("error", (f) => f.code === "key_mismatch" && f !== warnView);
  await dev.type("error", (f) => f.code === "key_mismatch" && f !== warnDev);
});

test("pairings.lookup: keyed pending entry carries keyFp + boxPub; unkeyed entry carries neither", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());

  // Keyed link request: the device proposes its own code and proves possession
  // of the signing key (PoP over the bare code), like the Phase 1 QR flow.
  const keys = genDeviceKeys();
  const proposed = newPairCode(new Map());
  const dev = client(relay.localPort);
  t.after(() => dev.close());
  await dev.opened;
  const pop = crypto.sign(null, Buffer.from(proposed, "utf8"), keys.signPriv).toString("base64");
  dev.send({
    type: "pair_request", proto: 5,
    device: { id: "dev-lookup-1", name: "keyed link device", platform: "linux" },
    code: proposed,
    keys: { signPub: keys.signPub, boxPub: keys.boxPub, pop },
  });
  const rr = await dev.type("pair_request_result");
  assert.equal(rr.ok, true, JSON.stringify(rr));

  const look = await reviewLink(relay, admin, "lk-keyed", rr.code);
  assert.equal(look.keyFp, keyFingerprint(keys.signPub));
  // The web end wraps the account content key to exactly this box key when it
  // approves with a contentKeyGrant, so the value must match the entry verbatim.
  assert.equal(look.boxPub, keys.boxPub);
  assert.equal(look.checkDigits, rr.checkDigits);

  // Unkeyed link request: the result keeps its legacy shape, no key fields at all.
  const dev2 = client(relay.localPort);
  t.after(() => dev2.close());
  await dev2.opened;
  dev2.send({ type: "pair_request", proto: 5, device: { name: "legacy link device", platform: "linux" } });
  const rr2 = await dev2.type("pair_request_result");
  assert.equal(rr2.ok, true, JSON.stringify(rr2));

  const look2 = await reviewLink(relay, admin, "lk-plain", rr2.code);
  assert.equal("keyFp" in look2, false);
  assert.equal("boxPub" in look2, false);
  assert.equal(look2.checkDigits, pairCheckDigits(normalizePairCode(rr2.code)), "unkeyed entries keep the v1 check digits");
});

test("a sealed model credential requires matching reports from the exact connected computer and viewer", async t => {
  const { once } = require("node:events");
  const { sealAckText } = require("../deploy/lib/attach-launch.cjs");
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { force: true, recursive: true });
  });
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  const deviceId = "private-desktop", viewerId = "personal-laptop";
  const devKeys = genDeviceKeys(), keys = genViewerKeys();
  await pairDeviceWithKeys(relay, admin, deviceId, devKeys);
  const { conn: dev } = await deviceKeyAuth(relay, deviceId, devKeys);
  t.after(() => dev.close());
  dev.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId, name: "PC", platform: "linux" } });
  const ready = once(dev.ws, "pong");
  dev.ws.ping();
  await ready;
  const approved = await registerViewer(admin, { viewerId, keys, id: "attach-viewer" });
  assert.ok(approved.ok);
  const { conn: view } = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => view.close());
  const key = crypto.randomBytes(32);
  const binding = crypto.randomBytes(16).toString("hex");
  const target = { deviceId, provider: "demo", ifRevision: "b".repeat(32) };
  const secret = crypto.randomUUID();
  const ct = sealAckText(key, JSON.stringify({ type: "models.credential", ...target, patch: {}, binding, key: secret }));
  const request = {
    type: "mutation", op: "models.update", idempotencyKey: crypto.randomUUID(),
    params: { ...target, change: {
      kind: "provider.save", patch: {}, credential: { action: "replace", binding, key: { enc: 1, ct } },
    } },
  };
  const send = id => {
    view.send({ ...request, id });
    return view.type("result", f => f.id === id);
  };
  assert.equal((await send("missing")).error.code, "crypto_required");
  const fp = crypto.hash("sha256", key).slice(0, 16);
  dev.send({ type: "ack_report", ackFp: fp });
  view.send({ type: "ack_report", ackFp: "c".repeat(16) });
  await view.type("error", f => f.code === "key_mismatch");
  assert.equal((await send("different")).error.code, "key_mismatch");
  assert.equal(dev.frames.some(f => f.type === "models_request"), false);
  view.send({ type: "ack_report", ackFp: fp });
  const pending = send("sealed");
  const command = await dev.type("models_request");
  assert.equal(command.change.credential.key.ct, ct);
  assert.equal(command.change.credential.binding, binding);
  assert.equal(JSON.stringify(command).includes(secret), false);
  assert.equal(JSON.stringify(command).includes(request.idempotencyKey), false);
  const data = { deviceId, provider: "demo", revision: "d".repeat(32), changed: true, restartRequired: true };
  dev.send({ type: "models_result", requestId: command.requestId, deviceId, ok: true, data });
  assert.deepEqual((await pending).data, data);
  assert.deepEqual((await send("same")).data, data);
  assert.equal(dev.frames.filter(f => f.type === "models_request").length, 1);
  const update = await admin.type("update", f => f.op === "models");
  assert.deepEqual(update.data, { deviceId, revision: data.revision });
  for (const text of [ct, secret, binding]) {
    assert.ok(!JSON.stringify([...admin.frames, ...view.frames]).includes(text));
    assert.ok(!fs.readFileSync(path.join(relay.cfg.accountsDir, "operations.sqlite")).includes(text));
  }
});

test("a sealed MCP edit is bound to one authenticated computer, project, entry and configuration revision", async t => {
  const { sealAckText, openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { force: true, recursive: true });
  });
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  const deviceId = "mcp-pc", viewerId = "mcp-client", workspace = "/workspace/fixture";
  const devKeys = genDeviceKeys(), keys = genViewerKeys();
  await pairDeviceWithKeys(relay, admin, deviceId, devKeys);
  const { conn: pc } = await deviceKeyAuth(relay, deviceId, devKeys);
  t.after(() => pc.close());
  pc.send({ type: "device_register", device: {
    sessionAccess: "projects", id: deviceId, name: "PC", platform: "linux", projects: [workspace],
  } });
  await pc.type("room_list", f => f.devices.some(entry => entry.id === deviceId && entry.accessRevision));
  assert.ok((await registerViewer(admin, { viewerId, keys, id: "mcp-viewer" })).ok);
  const { conn: reader, result: auth } = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => reader.close());
  const accessRevision = auth.devices.find(d => d.id === deviceId).accessRevision;
  const key = crypto.randomBytes(32), fp = crypto.hash("sha256", key).slice(0, 16);
  const binding = crypto.randomBytes(16).toString("hex");
  const target = { deviceId, workspace, name: "example", ifRevision: "a".repeat(32) };
  const edit = { kind: "edit", transport: "http", headers: { Authorization: crypto.randomUUID() } };
  const inner = { type: "mcp.edit", ...target, binding, edit };
  const ct = sealAckText(key, JSON.stringify(inner));
  const req = {
    type: "mutation", op: "mcp.update", idempotencyKey: crypto.randomUUID(),
    params: { ...target, accessRevision, change: { kind: "sealed", binding, body: { enc: 1, ct } } },
  };
  function update(id) {
    reader.send({ id, ...req });
    return reader.type("result", f => f.id === id);
  }
  reader.send({ type: "ack_report", ackFp: fp });
  assert.equal((await update("unreported")).error.code, "crypto_required");
  pc.send({ type: "ack_report", ackFp: "c".repeat(16) });
  await reader.type("error", f => f.code === "key_mismatch");
  assert.equal((await update("diverged")).error.code, "key_mismatch");
  assert.equal(pc.frames.some(f => f.type === "mcp_request"), false);
  pc.send({ type: "ack_report", ackFp: fp });
  const ready = require("node:events").once(pc.ws, "pong");
  pc.ws.ping();
  await ready;
  const pending = update("edit");
  const forwarded = await pc.type("mcp_request");
  assert.deepEqual(openAckJson(key, forwarded.change.body.ct), inner);
  for (const field of ["deviceId", "workspace", "name", "ifRevision"]) assert.equal(forwarded[field], inner[field]);
  assert.equal(forwarded.change.binding, binding);
  assert.equal("accessRevision" in forwarded, false);
  const data = {
    deviceId, workspace, revision: "d".repeat(32), changed: true, restartRequired: true,
    server: {
      name: target.name, enabled: true, transport: "http", exposure: "direct", source: "project",
      hasCommand: false, hasArgs: false, hasUrl: true, hasCwd: false, hasDescription: false,
      shadowsGlobal: false, envCount: 0, headerCount: 1, toolExposureCount: 0, editable: true, hasManagedAuth: false,
    },
  };
  pc.send({ type: "mcp_result", deviceId, requestId: forwarded.requestId, ok: true, data });
  assert.deepEqual((await pending).data, data);
  assert.deepEqual((await update("same")).data, data);
  const hint = await admin.type("update", f => f.op === "mcp");
  assert.deepEqual(hint.data, { deviceId, workspace, revision: data.revision });
  for (const text of [ct, edit.headers.Authorization, binding, req.idempotencyKey]) {
    assert.ok(!JSON.stringify([...admin.frames, ...reader.frames]).includes(text));
    assert.ok(!fs.readFileSync(path.join(relay.cfg.accountsDir, "operations.sqlite")).includes(text));
  }
});

test("sealed previews use the reading socket's key and cannot fall back to a plaintext cache or late result", async t => {
  const { previewReply } = require("../deploy/lib/read-file.cjs");
  const { sealAckText, openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { force: true, recursive: true });
  });
  const { conn: admin } = await authedViewer(relay);
  const deviceId = "keyhost", room = "image-source", viewerId = "file-reader", cwd = "/fixture";
  const devKeys = genDeviceKeys(), viewKeys = genViewerKeys();
  await pairDeviceWithKeys(relay, admin, deviceId, devKeys);
  const { conn: window } = await deviceKeyAuth(relay, deviceId, devKeys);
  const { conn: bridge } = await deviceKeyAuth(relay, deviceId, devKeys);
  window.send({ type: "device_register", device: {
    sessionAccess: "all", id: deviceId, name: "PC", platform: "linux", projects: [cwd], requiresSealedContent: false,
  } });
  await window.type("room_list", f => f.devices.some(entry => entry.id === deviceId && entry.accessRevision));
  const key = crypto.randomBytes(32);
  const fp = crypto.hash("sha256", key).slice(0, 16);
  const register = { type: "room_register", room: { id: room, cwd, deviceId, platform: "linux",
    enc: 1, ackFp: fp, rckWrap: crypto.randomBytes(60).toString("base64") } };
  window.send({ type: "ack_report", ackFp: fp });
  bridge.send(register);
  assert.equal((await bridge.type("error", f => f.room === room)).code, "crypto_required",
    "a sibling host's matching report is insufficient to register");
  assert.equal(!!relay.rooms.peek(room), false);
  bridge.send({ type: "ack_report", ackFp: fp });
  bridge.send(register);
  await bridge.type("room_registered");
  assert.ok((await registerViewer(admin, { viewerId, keys: viewKeys, id: "add-viewer" })).ok);
  const { conn: reader, result: auth } = await viewerKeyAuth(relay, viewerId, viewKeys);
  t.after(() => { for (const peer of [reader, bridge, window, admin]) peer.close(); });
  assert.equal(auth.rooms.find(r => r.id === room).requiresSealedContent, true);
  const data = { name: "report.txt", encoding: "utf8", data: crypto.randomUUID() };
  async function fence(peer) {
    const pong = require("node:events").once(peer.ws, "pong");
    peer.ws.ping();
    await pong;
  }
  const path = data.name;
  const args = { path, cwd, sessionId: room, binding: crypto.randomBytes(16).toString("hex") };
  function read(id, side = { room }, fields = args, command = "get_file") {
    reader.send({ type: "command", ...side, id, command, args: fields, dedupeKey: "never-cache-this-command" });
    return reader.type("ack", f => f.id === id);
  }
  const report = async (socket, ackFp) => { socket.send({ type: "ack_report", ackFp }); await fence(socket); };
  await report(window, fp);
  assert.equal((await read("missing")).code, "crypto_required", "reader has not yet reported a key");
  await report(reader, fp);
  await report(bridge, "a".repeat(16));
  assert.equal((await read("different")).code, "key_mismatch");
  await report(bridge, fp);
  bridge.send({ type: "file_cache_put", room, path, file: data });
  await fence(bridge);
  assert.equal(relay.fileCache.stats().count, 0);
  assert.equal((await read("no-binding", { room }, { path, cwd })).code, "crypto_required");
  const answer = (id, value) => bridge.send({ type: "command_result", room, id, ok: true, data: value });
  const message = () => bridge.type("command", f => f.command === "get_file" && !answered.has(f.id)).then(frame => {
    answered.add(frame.id);
    return frame;
  });
  const answered = new Set();
  const sealed = previewReply("get_file", args, deviceId, true, key, sealAckText)(data);
  for (const bad of [data, { ...sealed, extra: data.data }, { enc: 1, ct: "not an envelope" }]) {
    const attempt = read("invalid");
    answer((await message()).id, bad);
    const ack = await attempt;
    assert.equal(ack.code, "invalid_response");
    assert.ok(!JSON.stringify(ack).includes(data.data));
  }
  const stale = read("rotated");
  const inflight = await message();
  await report(reader, "b".repeat(16));
  answer(inflight.id, sealed);
  assert.equal((await stale).code, "key_mismatch");
  await report(reader, fp);
  const direct = read("valid", { deviceId });
  answer((await message()).id, sealed);
  const delivered = await direct;
  assert.equal(delivered.ok, true);
  assert.deepEqual(openAckJson(key, delivered.data.ct), { type: "file.preview", command: "get_file", deviceId, ...args, data });
  const imageArgs = { cwd, sessionId: room, entryId: "a", blockIndex: 2, binding: crypto.randomBytes(16).toString("hex") };
  const image = read("image", { room }, imageArgs, "get_image");
  const imageRequest = await bridge.type("command", f => f.command === "get_image");
  const original = { entryId: "a", blockIndex: 2, data: crypto.randomBytes(196608).toString("base64") };
  answer(imageRequest.id, previewReply("get_image", imageArgs, deviceId, true, key, sealAckText)(original));
  assert.deepEqual(openAckJson(key, (await image).data.ct).data, original);
  const failure = read("private-error");
  bridge.send({ type: "command_result", room, id: (await message()).id, ok: false, code: "fs_denied", error: data.data });
  assert.equal((await failure).code, "fs_denied");
  assert.ok(!JSON.stringify([...reader.frames, ...admin.frames]).includes(data.data));
  assert.equal(relay.fileCache.stats().count, 0);
  assert.equal([...relay.rooms.dedupe.values()].some(entry => JSON.stringify(entry.result ?? null).includes(sealed.ct)), false);
});

test("a paired AttachController commits a sealed MCP field, checks concurrent edits and returns a bound file without opening Pi", async t => {
  const attach = require("../deploy/attach.cjs");
  const { sealAckText, openAckJson } = require("../deploy/lib/attach-launch.cjs");
  const { once } = require("node:events");
  const dir = fs.realpathSync.native(tmpDir());
  const profile = path.join(dir, "profile");
  const workspace = path.join(dir, "project");
  const envPath = path.join(dir, ".env");
  const keyFilePath = path.join(dir, "pi-remote-device.key.json");
  const configs = path.join(workspace, ".pi");
  const file = path.join(configs, "mcp.json");
  fs.mkdirSync(profile);
  fs.mkdirSync(configs, { recursive: true });
  const secrets = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const original = { type: "http", url: "https://example.invalid/api/" + secrets[0], timeout: 45,
    headers: { Authorization: "Bearer " + secrets[1], "X-Private": secrets[2] } };
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { sample: original } }), { mode: 0o600 });
  const data = crypto.randomUUID();
  fs.writeFileSync(path.join(workspace, "notes.md"), data, { mode: 0o600 });
  const relay = await boot({ localHost: "127.0.0.1", viewerHost: "127.0.0.1", accountsDir: path.join(dir, "accounts") });
  let ctl;
  t.after(async () => {
    ctl?.shutdown();
    await relay.close();
    for (const root of [dir, relay.__dir]) fs.rmSync(root, { force: true, recursive: true });
  });
  const { conn: admin } = await authedViewer(relay);
  t.after(() => admin.close());
  admin.send(issuePairing(relay, "pair-workstation", ADMIN_TOKEN));
  const code = (await admin.type("result", f => f.id === "pair-workstation")).data.code;
  const env = { HOME: dir, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1" };
  const relayUrl = "ws://127.0.0.1:" + relay.localPort;
  const status = await attach.pairMain({ pair: code, relay: relayUrl }, envPath, {
    env, WebSocketImpl: WebSocket, writeOut() {}, writeErr() {}, timeoutMs: 3500,
  });
  assert.equal(status, 0);
  const { deviceId, accountId } = attach.loadConfig(envPath, env);
  const deviceKeys = attach.loadDeviceKeys(keyFilePath);
  ctl = new attach.AttachController({
    env, accountId, deviceId, relay: relayUrl, projects: [workspace], sessionAccess: "projects",
    keyFilePath, deviceKeys, agentDir: profile, attachFile: path.join(profile, "window.json"),
    exitHome: dir, status: false, writeOut() {}, exit() {}, WebSocketImpl: WebSocket,
  });
  const sent = [];
  const originalSend = ctl.send.bind(ctl);
  ctl.send = frame => {
    if (["mcp_result", "command_result"].includes(frame.type)) sent.push(frame);
    return originalSend(frame);
  };
  ctl.connect();
  const timeout = Date.now() + 5000;
  while (!relay.devices.get(deviceId)?.conn?._state.ackFp) {
    if (Date.now() > timeout) assert.fail("The paired computer did not report its key after registration");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const key = ctl.archiveAckKey();
  const viewerId = "registered-browser", viewKeys = genViewerKeys();
  assert.ok((await registerViewer(admin, { viewerId, keys: viewKeys, id: "register" })).ok);
  const { conn: viewer, result: hello } = await viewerKeyAuth(relay, viewerId, viewKeys);
  t.after(() => viewer.close());
  const accessRevision = hello.devices.find(d => d.id === deviceId).accessRevision;
  viewer.send({ type: "ack_report", ackFp: crypto.hash("sha256", key).slice(0, 16) });
  const confirmed = once(viewer.ws, "pong");
  viewer.ws.ping();
  await confirmed;
  const target = { deviceId, workspace, accessRevision };
  const read = async id => {
    viewer.send({ type: "query", id, op: "mcp.servers", params: target });
    const result = await viewer.type("result", f => f.id === id);
    assert.equal(result.ok, true, result.error?.code);
    return result.data;
  };
  const initial = await read("initial");
  assert.equal(initial.servers[0].source, "project");
  assert.equal(initial.servers[0].headerCount, 2);
  const name = "sample", ifRevision = initial.revision;
  const binding = crypto.randomBytes(16).toString("hex");
  const replacement = crypto.randomUUID();
  const edit = { kind: "edit", transport: "http", headers: { authorization: "Bearer " + replacement } };
  const ct = sealAckText(key, JSON.stringify({ type: "mcp.edit", deviceId, workspace, name, ifRevision, binding, edit }));
  const mutation = {
    type: "mutation", op: "mcp.update", idempotencyKey: crypto.randomUUID(),
    params: { ...target, name, ifRevision, change: { kind: "sealed", binding, body: { enc: 1, ct } } },
  };
  async function write(id, frame) {
    viewer.send({ id, ...frame });
    return viewer.type("result", f => f.id === id);
  }
  const result = await write("commit", mutation);
  assert.equal(result.ok, true, result.error?.code);
  assert.equal(result.data.changed, true);
  assert.equal(result.data.server.headerCount, 2);
  assert.equal(result.data.restartRequired, false);
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(disk.mcpServers.sample, { ...original, headers: { ...original.headers, Authorization: "Bearer " + replacement } });
  assert.equal((await read("reload")).revision, result.data.revision);
  const before = sent.length;
  assert.deepEqual((await write("repeat", mutation)).data, result.data);
  assert.equal(sent.length, before);
  disk.mcpServers.sample.timeout = 77;
  fs.writeFileSync(file, JSON.stringify(disk));
  const change = { kind: "settings", patch: { enabled: false } };
  const stale = await write("stale", { ...mutation, idempotencyKey: crypto.randomUUID(), params: {
    ...target, name, ifRevision: result.data.revision, change,
  } });
  assert.equal(stale.error.code, "revision_conflict");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), disk);
  const fileBinding = crypto.randomBytes(16).toString("hex");
  viewer.send({ type: "command", id: "file", command: "get_file", deviceId, expectedAccessRevision: accessRevision,
    args: { path: "notes.md", cwd: workspace, binding: fileBinding } });
  const reply = await viewer.type("ack", f => f.id === "file");
  assert.ok(reply.ok, reply.code);
  const fileBody = openAckJson(key, reply.data.ct);
  assert.equal(fileBody.binding, fileBinding);
  assert.equal(fileBody.data.data, data);
  assert.equal(fileBody.sessionId, null);
  assert.equal(fileBody.cwd, workspace);
  assert.equal(relay.fileCache.stats().count, 0);
  const outbound = JSON.stringify([...sent, ...viewer.frames, ...admin.frames]);
  for (const value of [...secrets, replacement, data, ct]) {
    assert.equal(outbound.includes(value), false);
    assert.equal(fs.readFileSync(path.join(relay.cfg.accountsDir, "operations.sqlite")).includes(value), false);
  }
  assert.equal(relay.rooms.map.size, 0);
});

function envelope(to) {
  return { to, nonce: crypto.randomBytes(12).toString("base64"), ct: crypto.randomBytes(48).toString("base64") };
}

test("a viewer with an account key prevents competing initialization even across restart, without persisting its fingerprint", async t => {
  const accountsDir = tmpDir();
  t.after(() => fs.rmSync(accountsDir, { recursive: true, force: true }));
  const first = await boot({ accountsDir });
  t.after(() => fs.rmSync(first.__dir, { recursive: true, force: true }));
  try {
    const admin = await control(t, first);
    const registered = await enrollReader(t, first, admin, "first-browser");
    assert.equal(first.index.hasContentKey("admin"), false, "a new browser alone cannot initialize the account");
    const fp = crypto.randomBytes(8).toString("hex");
    await reportKey(registered, fp);
    first.index.touchAccount("admin");
    assert.ok(first.index.hasContentKey("admin"));
    assert.equal(fs.readFileSync(path.join(accountsDir, "index.jsonl")).includes(fp), false);
  } finally { await first.close(); }
  const second = await boot({ accountsDir });
  t.after(async () => {
    await second.close();
    fs.rmSync(second.__dir, { recursive: true, force: true });
  });
  const admin = await control(t, second);
  const keys = genDeviceKeys();
  const pairing = await pairDeviceWithKeys(second, admin, "first-computer", keys);
  assert.equal(pairing.hasKeyHolder, true);
  const { conn, result } = await deviceKeyAuth(second, "first-computer", keys);
  t.after(() => conn.close());
  assert.equal(result.ackFp, null, "a historical holder is not evidence of an active key");
  conn.send({ type: "content_key_request", id: "get-key" });
  assert.equal((await conn.type("error", f => f.id === "get-key")).code, "offline");
});

test("an authenticated QR approver can supply a grant only to the pending computer, with a server-bound identity", async t => {
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { recursive: true, force: true });
  });
  const admin = await control(t, relay);
  const viewer = await enrollReader(t, relay, admin, "approver");
  const device = client(relay.localPort);
  t.after(() => device.close());
  await device.opened;
  const key = genDeviceKeys();
  const code = newPairCode(new Map());
  device.send({ type: "pair_request", proto: 5, device: { id: "link", name: "Workstation", platform: "linux" }, code, keys: {
    signPub: key.signPub, boxPub: key.boxPub, pop: crypto.sign(null, Buffer.from(code), key.signPriv).toString("base64"),
  } });
  const link = await device.type("pair_request_result");
  assert.equal(link.ok, true);
  const grant = envelope(keyFingerprint(key.signPub));
  const review = await reviewLink(relay, viewer, "review", code);
  const approve = async (id, contentKeyGrant) => {
    viewer.send(approveLink(relay, id, ADMIN_TOKEN, review, contentKeyGrant));
    return viewer.type("result", f => f.id === id);
  };
  assert.equal((await approve("empty", grant)).error.code, "crypto_required");
  await reportKey(viewer, "c".repeat(16));
  assert.equal((await approve("wrong", { ...grant, to: viewer.fp })).error.code, "bad_args");
  assert.equal((await approve("rotation", { ...grant, purpose: "rotation", supersedes: "a".repeat(16) })).error.code, "bad_args");
  assert.equal(relay.index.getDeviceRow("admin", "link"), null);
  assert.equal((await approve("extra", { ...grant, from: "other", accountId: "other", fromBoxPub: key.boxPub })).error.code, "bad_args");
  const ok = await approve("right", grant);
  assert.equal(ok.ok, true, ok.code);
  const paired = await device.type("pair_result");
  assert.equal(paired.hasKeyHolder, true);
  assert.deepEqual(paired.contentKeyGrant, { ...grant, from: viewer.fp, accountId: "admin", fromBoxPub: viewer.keys.boxPub });
  assert.ok(!JSON.stringify(relay.index.getDeviceRow("admin", "link")).includes(grant.ct));
});

for (const resolution of ["disconnect", "revoke"]) {
  test("a waiting computer resumes once after conflicting reports resolve by " + resolution, async t => {
    const relay = await boot();
    t.after(async () => {
      await relay.close();
      fs.rmSync(relay.__dir, { recursive: true, force: true });
    });
    const admin = await control(t, relay);
    const a = await enrollReader(t, relay, admin, "holder-a");
    const b = await enrollReader(t, relay, admin, "holder-b");
    const keys = genDeviceKeys();
    await pairDeviceWithKeys(relay, admin, "waiting", keys);
    const { conn: requester } = await deviceKeyAuth(relay, "waiting", keys);
    t.after(() => requester.close());
    const fp = "f".repeat(16);
    await reportKey(a, fp);
    await reportKey(b, "e".repeat(16));
    requester.send({ type: "content_key_request", id: "waiting" });
    assert.equal((await requester.type("error", f => f.id === "waiting")).code, "key_mismatch");
    assert.equal(a.frames.some(f => f.type === "content_key_request"), false);
    assert.equal(b.frames.some(f => f.type === "content_key_request"), false);
    if (resolution === "disconnect") b.close();
    else {
      admin.send(revokeViewer(admin, "revoke", ADMIN_TOKEN, b.viewerId));
      assert.ok((await admin.type("result", f => f.id === "revoke")).ok);
    }
    const request = await a.type("content_key_request");
    assert.equal(request.from, keyFingerprint(keys.signPub));
    await reportKey(a, fp);
    requester.send({ type: "content_key_request", id: "duplicate" });
    await keyBarrier(requester);
    await keyBarrier(a);
    assert.equal(a.frames.filter(f => f.type === "content_key_request").length, 1);
    const grant = envelope(request.from);
    a.send({ type: "content_key_grant", ...grant });
    assert.equal((await requester.type("content_key_grant")).ct, grant.ct);
    await reportKey(requester, fp);
    const c = await enrollReader(t, relay, admin, "holder-c");
    await reportKey(c, fp);
    assert.equal(c.frames.some(f => f.type === "content_key_request"), false);
  });
}

test("an explicit key rotation keeps its previous-key binding and never overwrites an unrelated or empty slot", async t => {
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { recursive: true, force: true });
  });
  const admin = await control(t, relay);
  const holder = await enrollReader(t, relay, admin, "rotation");
  const recipient = await enrollReader(t, relay, admin, "recipient");
  const supersedes = "a".repeat(16);
  const newFp = "b".repeat(16);
  const grant = envelope(recipient.fp);
  async function refuse(id, fields, code) {
    holder.send({ type: "content_key_grant", id, ...grant, ...fields });
    assert.equal((await holder.type("error", f => f.id === id)).code, code);
  }
  const rotation = { purpose: "rotation", supersedes };
  await refuse("unreported", {}, "crypto_required");
  await reportKey(holder, newFp);
  await refuse("empty", rotation, "key_mismatch");
  await reportKey(recipient, supersedes);
  await refuse("conflict", {}, "key_mismatch");
  await refuse("wrong", { ...rotation, supersedes: "c".repeat(16) }, "key_mismatch");
  for (const fields of [{ supersedes }, { purpose: "rotation" }, { purpose: "other" }, { nonce: "invalid" }, { ct: "short" }]) {
    await refuse(crypto.randomUUID(), fields, "bad_args");
  }
  assert.equal(recipient.frames.some(f => f.type === "content_key_grant"), false);
  holder.send({ type: "content_key_grant", ...grant, ...rotation, from: recipient.fp, accountId: "untrusted" });
  const received = await recipient.type("content_key_grant");
  assert.equal(received.purpose, "rotation");
  assert.equal(received.supersedes, supersedes);
  assert.equal(received.from, holder.fp);
  assert.equal(received.fromBoxPub, holder.keys.boxPub);
  assert.equal(received.accountId, "admin");
  await reportKey(recipient, newFp);
});

test("one answer per identity when Pi and attach share a key, with immediate failover to a live sibling", async t => {
  const relay = await boot();
  t.after(async () => {
    await relay.close();
    fs.rmSync(relay.__dir, { force: true, recursive: true });
  });
  const admin = await control(t, relay);
  const keys = genDeviceKeys();
  const deviceId = "same-holder";
  await pairDeviceWithKeys(relay, admin, deviceId, keys);
  async function computer() {
    const { conn } = await deviceKeyAuth(relay, deviceId, keys);
    t.after(() => conn.close());
    return conn;
  }
  const window = await computer();
  const pi = await computer();
  const reader = await enrollReader(t, relay, admin, "new-reader");
  const again = (await viewerKeyAuth(relay, reader.viewerId, reader.keys)).conn;
  t.after(() => again.close());
  const fp = "b".repeat(16);
  await reportKey(window, fp);
  await reportKey(pi, fp);
  reader.send({ type: "content_key_request" });
  await keyBarrier(reader);
  again.send({ type: "content_key_request" });
  await keyBarrier(again);
  const first = await window.type("content_key_request");
  assert.equal(first.from, reader.fp);
  await keyBarrier(pi);
  const count = target => target.frames.filter(f => f.type === "content_key_request").length;
  assert.equal(count(window), 1);
  assert.equal(count(pi), 0);
  const late = await computer();
  await reportKey(late, fp);
  assert.equal(count(late), 0);
  window.close();
  const replacement = await pi.type("content_key_request");
  assert.equal(replacement.from, reader.fp);
  assert.equal(count(pi), 1);
  const grant = envelope(reader.fp);
  pi.send({ type: "content_key_grant", ...grant });
  for (const target of [reader, again]) {
    assert.equal((await target.type("content_key_grant")).ct, grant.ct);
    await reportKey(target, fp);
  }
  pi.close();
  await keyBarrier(late);
  assert.equal(count(late), 0);
});

test("viewer login and live permissions follow the saved role on every connection of that identity", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const { conn: admin, authResult } = await authedViewer(relay);
  t.after(() => admin.close());
  assert.ok(!Object.hasOwn(authResult, "viewerAdmin"));
  assert.ok(!Object.hasOwn(authResult, "viewerId"));
  const viewerId = "same-viewer";
  const keys = genViewerKeys();
  const setRole = (value, id) => submitViewerFrame(admin, viewerChange(admin, "viewers.update", id, ADMIN_TOKEN, {
    viewerId, ifRegistration: reviewed(admin, viewerId), admin: value, name: "test viewer",
  }));
  assert.ok((await registerViewer(admin, { viewerId, keys, id: "register" })).ok);
  const other = await enrollReader(t, relay, admin, "bystander");
  const owned = [];
  for (let i = 0; i < 2; i++) {
    const { conn, result } = await viewerKeyAuth(relay, viewerId, keys);
    t.after(() => conn.close());
    assert.equal(result.viewerId, viewerId);
    assert.equal(result.viewerAdmin, false);
    owned.push(conn);
  }
  const role = frame => frame.op === "viewer.access";
  async function expectRole(value) {
    for (const connection of owned) {
      const frame = await connection.type("update", role);
      assert.deepEqual(frame.data, { viewerId, accountId: authResult.accountId, viewerAdmin: value });
      assert.ok(require("../relay/api/contract.mjs").isUpdateFrame(frame));
    }
    await Promise.all([keyBarrier(other), keyBarrier(admin)]);
    for (const connection of [other, admin]) assert.ok(!connection.frames.some(role));
  }
  assert.equal((await setRole("true", "invalid")).error.code, "bad_args");
  assert.ok((await setRole(true, "promote")).ok);
  await expectRole(true);
  const promoted = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => promoted.conn.close());
  assert.equal(promoted.result.viewerAdmin, true);
  owned.push(promoted.conn);
  assert.ok((await setRole(true, "unchanged")).ok);
  const list = (conn, id) => {
    const data = { ...viewerList(conn, id), adminBy: viewerId, adminTs: Date.now(), adminNonce: crypto.randomUUID() };
    conn.send({ ...data, adminSig: adminSign(data, keys) });
  };
  list(owned[0], "before-change");
  await owned[0].type("result", frame => frame.id === "before-change");
  assert.ok((await setRole(false, "demote")).ok);
  list(owned[0], "after-change");
  const denied = await owned[0].type("result", f => f.id === "after-change");
  assert.equal(denied.error.code, "admin_required");
  await expectRole(false);
  for (const conn of owned) assert.equal(conn.frames.filter(role).length, conn === promoted.conn ? 1 : 2);
});

test("re-registration following revocation starts without the prior admin role or label", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const admin = await control(t, relay);
  const viewerId = "replaceable";
  assert.ok((await registerViewer(admin, { viewerId, keys: genViewerKeys(), admin: true, id: "first" })).ok);
  admin.send(revokeViewer(admin, "revoke", ADMIN_TOKEN, viewerId));
  assert.ok((await admin.type("result", f => f.id === "revoke")).ok);
  const keys = genViewerKeys();
  admin.send(viewerChange(admin, "viewers.register", "fresh", ADMIN_TOKEN, { viewerId,
    signPub: keys.signPub, boxPub: keys.boxPub }));
  const saved = await admin.type("result", f => f.id === "fresh");
  assert.ok(saved.ok);
  assert.equal(saved.data.admin, false);
  const auth = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => auth.conn.close());
  assert.equal(auth.result.viewerAdmin, false);
  assert.equal(relay.index.getViewerRow(auth.result.accountId, viewerId).name, undefined);
});

test("a temporarily unreadable viewer roster requests retry, preserves identity and never announces an empty roster", async t => {
  const relay = await boot({ viewerAuthFailMax: 1 });
  t.after(() => relay.close());
  const admin = await control(t, relay);
  const viewerId = "existing";
  const keys = genViewerKeys();
  assert.ok((await registerViewer(admin, { viewerId, keys, id: "initial" })).ok);
  const file = relay.index._viewersFile("admin");
  const valid = fs.readFileSync(file);
  fs.appendFileSync(file, '{"kind":"viewer","id":"incomplete"}\n');
  const damaged = fs.readFileSync(file);
  for (const frame of [viewerList(admin, "read", ADMIN_TOKEN), revokeViewer(admin, "write", ADMIN_TOKEN, viewerId)]) {
    admin.send(frame);
    const result = await admin.type("result", f => f.id === frame.id);
    assert.equal(result.error.code, "server_error");
    assert.ok(!admin.frames.some(f => f.op === "viewers.list" && f.ok));
  }
  assert.equal((await registerViewer(admin, { viewerId: "other", keys: genViewerKeys(), id: "blocked" })).error.code, "server_error");
  for (let i = 0; i < 2; i++) {
    const { conn, result } = await viewerKeyAuth(relay, viewerId, keys);
    t.after(() => conn.close());
    assert.equal(result.code, "server_error");
    assert.equal(result.retryable, true);
    assert.ok(!Object.hasOwn(result, "viewerId"));
  }
  assert.deepEqual(fs.readFileSync(file), damaged);
  fs.writeFileSync(file, valid);
  const resumed = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => resumed.conn.close());
  assert.equal(resumed.result.ok, true, "storage faults cannot lock out the correct viewer");
});

for (const action of ["demote", "revoke"]) {
  test("pending device codes follow an administrator's saved role on " + action, async t => {
    const relay = await boot();
    t.after(() => relay.close());
    const { conn: admin } = await authedViewer(relay);
    t.after(() => admin.close());
    const viewerId = "delegated-device-admin", keys = genViewerKeys();
    assert.ok((await registerViewer(admin, { viewerId, keys, admin: true, id: "enroll" })).ok);
    const { conn } = await viewerKeyAuth(relay, viewerId, keys);
    t.after(() => conn.close());
    const frame = { ...issuePairing(relay, "new"), adminBy: viewerId, adminTs: Date.now(), adminNonce: crypto.randomUUID() };
    conn.send({ ...frame, adminSig: adminSign(frame, keys) });
    const own = await conn.type("result", f => f.id === "new");
    assert.ok(own.ok);
    admin.send(issuePairing(relay, "independent", ADMIN_TOKEN));
    const other = await admin.type("result", f => f.id === "independent");
    if (action === "demote") {
      assert.ok((await submitViewerFrame(admin, viewerChange(admin, "viewers.update", action, ADMIN_TOKEN, {
        viewerId, ifRegistration: reviewed(admin, viewerId), admin: false, name: "test viewer",
      }))).ok);
      await conn.type("update", f => f.op === "viewer.access" && !f.data.viewerAdmin);
    } else {
      admin.send(revokeViewer(admin, action, ADMIN_TOKEN, viewerId));
      assert.ok((await admin.type("result", f => f.id === action)).ok);
    }
    const use = async offer => {
      const pc = client(relay.localPort);
      t.after(() => pc.close());
      await pc.opened;
      pc.send({ type: "pair", proto: 5, code: offer.data.code, device: { name: "Test", platform: "linux" } });
      return pc.type("pair_result");
    };
    assert.equal((await use(own)).code, "pair_invalid");
    assert.equal((await use(other)).ok, true);
  });
}

function submitViewerFrame(peer, frame) {
  peer.send(frame);
  return peer.type("result", f => f.id === frame.id);
}

test("a delayed revocation cannot apply to a fresh viewer registration, including after a lost reply", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.__dir, { recursive: true, force: true }); });
  const admin = await control(t, relay);
  const other = await control(t, relay);
  const viewerId = "desk";
  const first = genViewerKeys();
  const request = viewerChange(admin, "viewers.register", "start", ADMIN_TOKEN, {
    viewerId, signPub: first.signPub, boxPub: first.boxPub, name: "Old", admin: true,
  });
  const saved = await submitViewerFrame(admin, request);
  assert.ok(saved.ok);
  const file = relay.index._viewersFile("admin");
  const original = fs.statSync(file, { bigint: true });
  const retry = await submitViewerFrame(other, { ...request, id: "retry" });
  assert.deepEqual(retry.data, saved.data);
  assert.equal((await submitViewerFrame(other, { ...request, id: "changed",
    params: { ...request.params, admin: false } })).error.code, "idempotency_conflict");
  assert.equal((await submitViewerFrame(other, { ...request, id: "no-credential", adminToken: undefined })).error.code, "admin_required");
  const same = await submitViewerFrame(admin, { ...request, id: "same", idempotencyKey: crypto.randomUUID() });
  assert.deepEqual(same.data, saved.data);
  const before = fs.statSync(file, { bigint: true });
  assert.equal(before.ino, original.ino);
  assert.equal(before.mtimeNs, original.mtimeNs);
  const retired = revokeViewer(admin, "retire", ADMIN_TOKEN, viewerId);
  const delayed = revokeViewer(admin, "delayed", ADMIN_TOKEN, viewerId);
  const done = await submitViewerFrame(other, retired);
  assert.ok(done.ok);
  assert.equal(done.data.ackRotationRequired, true);
  const next = genViewerKeys();
  const fresh = await submitViewerFrame(other, viewerChange(other, "viewers.register", "again", ADMIN_TOKEN,
    { viewerId, signPub: next.signPub, boxPub: next.boxPub }));
  assert.notEqual(fresh.data.registration, saved.data.registration);
  assert.equal(fresh.data.admin, false);
  const login = await viewerKeyAuth(relay, viewerId, next);
  t.after(() => login.conn.close());
  assert.ok(login.result.ok);
  assert.equal((await submitViewerFrame(admin, delayed)).error.code, "access_changed");
  assert.deepEqual((await submitViewerFrame(admin, { ...retired, id: "lost" })).data, done.data);
  assert.equal((await submitViewerFrame(admin, { ...request, id: "old-register" })).error.code, "access_changed");
  await keyBarrier(login.conn);
  assert.equal(login.conn.ws.readyState, WebSocket.OPEN);
  const active = relay.index.getViewerRow("admin", viewerId);
  assert.equal(active.signPub, next.signPub);
  assert.equal(active.revokedAt, null);
  assert.equal(fs.readFileSync(file, "utf8").includes(fresh.data.registration), false);
});

test("a paged viewer list shares one verified revision while live presence changes independently", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.__dir, { recursive: true, force: true }); });
  const admin = await control(t, relay);
  const key = genViewerKeys();
  for (let i = 1; i <= 5; i++) {
    const { signPub, boxPub } = i === 5 ? key : genViewerKeys();
    relay.index.upsertViewer("admin", { viewerId: "view-" + i, signPub, boxPub }, i);
  }
  const list = (id, params) => submitViewerFrame(admin, viewerList(admin, id, ADMIN_TOKEN, { limit: 2, ...params }));
  const first = (await list("first")).data;
  const cursor = first.nextCursor;
  assert.equal(first.total, 5);
  assert.equal(first.offset, 0);
  assert.equal(cursor, first.revision + ".2");
  assert.deepEqual(first.viewers.map(v => v.viewerId), ["view-5", "view-4"]);
  assert.equal(first.viewers[0].online, false);
  assert.deepEqual(Object.keys(first.viewers[0]).sort(),
    ["admin", "createdAt", "keyFp", "name", "online", "registration", "revokedAt", "viewerId"]);
  assert.ok(!JSON.stringify(first).includes(key.boxPub));
  const { conn } = await viewerKeyAuth(relay, "view-5", key);
  t.after(() => conn.close());
  const again = (await list("again")).data;
  assert.equal(again.viewers[0].online, true);
  assert.equal(again.viewers[0].registration, first.viewers[0].registration);
  assert.equal(again.nextCursor, cursor);
  const second = (await list("second", { cursor })).data;
  assert.equal(second.offset, 2);
  assert.deepEqual(second.viewers.map(v => v.viewerId), ["view-3", "view-2"]);
  const end = (await list("end", { cursor: second.nextCursor })).data;
  assert.equal(end.nextCursor, null);
  assert.equal(end.viewers[0].viewerId, "view-1");
  assert.equal((await list("offset", { cursor: first.revision + ".5" })).error.code, "stale_cursor");
  assert.equal((await list("malformed", { cursor: first.revision + ".01" })).error.code, "bad_args");
  assert.equal((await list("over", { limit: 65 })).error.code, "bad_args");
  assert.equal((await list("old", { ifBoot: "previous" })).error.code, "stale_generation");
  assert.equal((await list("other", { ifAccountId: "wrong" })).error.code, "session_switched");
  const change = { viewerId: "view-5", name: "Desk", admin: true };
  const amend = (id, data) => submitViewerFrame(admin, viewerChange(admin, "viewers.update", id, ADMIN_TOKEN, data));
  assert.equal((await amend("without-review", change)).error.code, "bad_args");
  const enrollment = viewerChange(admin, "viewers.register", "not-an-edit", ADMIN_TOKEN, {
    ...change, signPub: key.signPub, boxPub: key.boxPub,
  });
  assert.equal((await submitViewerFrame(admin, enrollment)).error.code, "access_changed");
  const ifRegistration = first.viewers[0].registration;
  const promoted = (await amend("promote", { ...change, ifRegistration })).data;
  assert.notEqual(promoted.registration, ifRegistration);
  assert.equal((await amend("stale-edit", { ...change, ifRegistration, name: "Stale" })).error.code, "access_changed");
  assert.equal((await list("stale", { cursor })).error.code, "stale_cursor");
  const updated = (await list("updated")).data;
  assert.equal(updated.viewers[0].admin, true);
  assert.equal(updated.viewers[1].registration, first.viewers[1].registration);
  assert.notEqual(updated.revision, first.revision);
});

test("personal viewers use one management query and two mutations, even with unrestricted room commands", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.__dir, { recursive: true, force: true }); });
  const admin = await control(t, relay);
  const viewerId = "reading";
  const keys = genViewerKeys();
  const saved = await registerViewer(admin, { viewerId, keys, id: "test" });
  assert.ok(saved.ok);
  for (const frame of [viewerList(admin, "denied"), revokeViewer(admin, "denied-write", undefined, viewerId)]) {
    assert.equal((await submitViewerFrame(admin, frame)).error.code, "admin_required");
  }
  for (const type of ["viewer_register", "viewer_revoke", "list_viewers"]) {
    admin.send({ type, viewerId, adminToken: ADMIN_TOKEN, id: type });
    const result = await admin.type("error", f => f.id === type);
    assert.equal(result.code, "unknown_type");
  }
  const page = await submitViewerFrame(admin, viewerList(admin, "check", ADMIN_TOKEN));
  assert.equal(page.data.viewers[0].registration, saved.data.registration);
  assert.equal(page.data.viewers[0].revokedAt, null);
});

test("viewer edits are scoped, idempotent and leave the original identity intact", async t => {
  const relay = await boot({ requireAdminForCommands: false });
  t.after(async () => { await relay.close(); fs.rmSync(relay.__dir, { recursive: true, force: true }); });
  const admin = await control(t, relay);
  const viewerId = "tablet";
  const keys = genViewerKeys();
  const old = await registerViewer(admin, { viewerId, keys, admin: false, id: "enroll" });
  const edit = viewerChange(admin, "viewers.update", "rename", ADMIN_TOKEN, {
    viewerId, name: "Tablet 平板 📱", admin: true, ifRegistration: old.data.registration,
  });
  const send = frame => submitViewerFrame(admin, frame);
  for (const [expected, params] of [
    ["stale_generation", { ifBoot: "earlier" }], ["session_switched", { ifAccountId: "other" }],
    ["bad_args", { name: "\ud83d" }], ["bad_args", { name: "x".repeat(65) }], ["bad_args", { name: "a\nb" }], ["bad_args", { name: "a\u202eb" }],
    ["bad_args", { admin: "yes" }], ["bad_args", { signPub: keys.signPub }], ["bad_args", { boxPub: keys.boxPub }],
  ]) {
    const result = await send({ ...edit, id: crypto.randomUUID(), params: { ...edit.params, ...params } });
    assert.equal(result.error.code, expected);
  }
  assert.equal((await send({ ...edit, adminToken: undefined })).error.code, "admin_required");
  const receipt = (await send(edit)).data;
  assert.equal(receipt.admin, true);
  assert.equal(receipt.name, edit.params.name);
  assert.notEqual(receipt.registration, old.data.registration);
  const again = (await send({ ...edit, id: "retry" })).data;
  assert.deepEqual(again, receipt);
  const fresh = (id, changes) => send({ ...edit, id, idempotencyKey: crypto.randomUUID(), params: { ...edit.params, ...changes } });
  assert.equal((await fresh("stale", { admin: false })).error.code, "access_changed");
  assert.deepEqual((await fresh("same", { ifRegistration: receipt.registration })).data, receipt);
  assert.ok((await fresh("remove-name", { ifRegistration: receipt.registration, name: "" })).ok);
  assert.equal((await send({ ...edit, id: "superseded" })).error.code, "access_changed");
  const saved = relay.index.getViewerRow("admin", viewerId);
  assert.equal(saved.signPub, keys.signPub);
  assert.equal(saved.boxPub, keys.boxPub);
  assert.equal(saved.name, "");
  assert.equal(saved.admin, true);
  const { conn, result } = await viewerKeyAuth(relay, viewerId, keys);
  t.after(() => conn.close());
  assert.equal(result.viewerAdmin, true);
});

test("presence for a verified viewer page does not reopen the registry for every connected peer", async t => {
  const relay = await boot();
  t.after(async () => { await relay.close(); fs.rmSync(relay.__dir, { recursive: true, force: true }); });
  const admin = await control(t, relay);
  const keys = genViewerKeys();
  const viewerId = "active";
  await registerViewer(admin, { viewerId, keys, id: "active" });
  for (let i = 0; i < 6; i++) {
    const { conn } = await viewerKeyAuth(relay, viewerId, keys);
    t.after(() => conn.close());
  }
  const counted = t.mock.method(relay.index, "getViewerRow");
  const directory = t.mock.method(relay.index, "viewerRecords");
  const page = await submitViewerFrame(admin, viewerList(admin, "read-page", ADMIN_TOKEN));
  assert.equal(page.data.viewers[0].online, true);
  assert.equal(counted.mock.callCount(), 0);
  assert.equal(directory.mock.callCount(), 1);
  fs.appendFileSync(relay.index._viewersFile("admin"), "unreadable\n");
  assert.equal((await submitViewerFrame(admin, viewerList(admin, "changed-file", ADMIN_TOKEN))).error.code, "server_error");
});
