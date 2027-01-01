// Generated from extension/src/account-keys.ts. Run npm run build:extension.
"use strict";
/** Device custody is shared by the extension and attach. Keep this module
 * valid JavaScript for the standalone generated computer package. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const PROTOCOL = require("../../protocol/v5.json");
const { editProfileFiles, readProfileDocument } = require("./config-io.cjs");

const ACK_WRAP_INFO = "pi-remote-ack-wrap-v1";

/** ACK fingerprint: same digest over raw ACK bytes (used for auth_result.ackFp reconciliation and status display, 16 hex chars). */
function contentKeyFingerprint(ack) {
  return crypto.createHash("sha256").update(ack).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

function b64ToBuffer(v) {
  if (typeof v !== "string" || !v) return null;
  try {
    const b = Buffer.from(v, "base64");
    return b.length ? b : null;
  } catch {
    return null;
  }
}

/** Current ACK held locally for an account (only counts when contentKeys decodes to exactly 32 bytes). */
function heldContentKey(key, accountId) {
  if (!key || !key.contentKeys) return null;
  const buf = b64ToBuffer(key.contentKeys[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** The previous-slot ACK for an account (Phase 4 slice R-1 dual-key
 *  transition storage): the key the current slot displaced most recently.
 *  Same validity bar as heldContentKey -- only exactly 32 bytes counts. */
function heldPrevContentKey(key, accountId) {
  if (!key || !key.contentKeysPrev) return null;
  const buf = b64ToBuffer(key.contentKeysPrev[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** Only a confirmed rotation can replace a different current key. A
 * conflict leaves both slots intact, including any historical room key. */
function grantPurpose(options) {
  if (options?.purpose === undefined && options?.supersedes === undefined) return "initial";
  return options?.purpose === "rotation" && typeof options.supersedes === "string" &&
    /^[a-f0-9]{16}$/.test(options.supersedes) ? "rotation" : "invalid";
}

function planContentKeyInstall(currentFp, newFp, options = Object.create(null)) {
  const purpose = grantPurpose(options);
  if (!newFp || purpose === "invalid") return "conflict";
  if (currentFp === newFp) return "noop";
  const allowed = purpose === "rotation" ? currentFp === options.supersedes : !currentFp;
  return allowed ? "current" : "conflict";
}

function rotationData(value) {
  return Buffer.from("pi-remote-ack-rotation-v1:" + value, "utf8");
}

/** Unwrap an ACK grant (§3.2 wrapping format): blob = {nonce, ct}, ct = AES-256-GCM ciphertext || tag.
 *  Returns null if context mismatches (account/fingerprints/peer box pub) or ciphertext is tampered. */
function unwrapAckGrant(key, accountId, grant, granterFp, granterBoxPubB64) {
  const purpose = grantPurpose(grant);
  if (purpose === "invalid" || !accountId || !/^[a-f0-9]{16}$/.test(granterFp)) return null;
  const nonce = b64ToBuffer(grant && grant.nonce);
  const ct = b64ToBuffer(grant && grant.ct);
  if (!nonce || nonce.length !== 12 || !ct || ct.length !== 48 ||
      nonce.toString("base64") !== grant.nonce || ct.toString("base64") !== grant.ct) return null;
  const granterBoxPubDer = b64ToBuffer(granterBoxPubB64);
  if (!granterBoxPubDer) return null;
  let shared;
  try {
    const pub = crypto.createPublicKey({ key: granterBoxPubDer, format: "der", type: "spki" });
    if (pub.asymmetricKeyType !== "ec" || pub.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(granterFp || "") + ":" + String(key.keyFp), "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, nonce);
    if (purpose === "rotation") decipher.setAAD(rotationData(grant.supersedes));
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const ack = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return ack.length === 32 ? ack : null;
  } catch {
    return null;
  }
}

/** Wrap the account ACK for a requester (Phase 2: this bridge as grant deliverer).
 *  Exact mirror of unwrapAckGrant: ECDH(own box private key, requester box public
 *  key) -> HKDF-SHA256(ikm = shared secret, salt = utf8(accountId + ":" + own
 *  fingerprint + ":" + requester fingerprint), info = "pi-remote-ack-wrap-v1",
 *  32B) -> AES-256-GCM with a fresh 12B nonce, blob ct = ciphertext || tag (16B).
 *  Returns the {to, nonce, ct} grant fields (base64) or null on any bad input:
 *  the requester fingerprint must be the 16-hex roster shape and the requester
 *  box public key must import as P-256 (a viewer's VBK and a device's DBK are
 *  both P-256 SPKI, byte-identical in shape). */
function wrapAckGrant(key, accountId, ack, recipientFp, recipientBoxPubB64, options = Object.create(null)) {
  const purpose = grantPurpose(options);
  if (purpose === "invalid" || !accountId || !Buffer.isBuffer(ack) || ack.length !== 32) return null;
  if (typeof recipientFp !== "string" || !/^[0-9a-f]{16}$/.test(recipientFp)) return null;
  const recipientBoxPubDer = b64ToBuffer(recipientBoxPubB64);
  if (!recipientBoxPubDer) return null;
  let shared;
  try {
    const pub = crypto.createPublicKey({ key: recipientBoxPubDer, format: "der", type: "spki" });
    const details = pub.asymmetricKeyDetails || {};
    if (pub.asymmetricKeyType !== "ec" || details.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(key.keyFp) + ":" + recipientFp, "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce);
    if (purpose === "rotation") cipher.setAAD(rotationData(options.supersedes));
    const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()]);
    return { to: recipientFp, nonce: nonce.toString("base64"), ct: ct.toString("base64"),
      ...(purpose === "rotation" && { purpose, supersedes: options.supersedes }) };
  } catch {
    return null;
  }
}

// Pi identities also contain wrapped per-room keys. A large library can
// exceed the ordinary 1 MiB settings limit. Bound reads, use a shared
// interprocess lock and persist only a rechecked, merged document.
const IDENTITY_LIMIT = 16 * 1024 * 1024;
class IdentityError extends Error {
  constructor(code, message) {
    super(message);
    Object.assign(this, { code });
  }
}

function readIdentityDocument(file, io = fs) {
  const result = readProfileDocument(file, "device identity", io, IdentityError, IDENTITY_LIMIT);
  return result.existed ? result.data : null;
}

function checkIdentity(key, doc) {
  if (!doc || doc.v !== 1 || !key.deviceId || doc.deviceId !== key.deviceId ||
      !key.signPubB64 || doc.sign?.pub !== key.signPubB64 || !key.boxPubB64 || doc.box?.pub !== key.boxPubB64 ||
      [doc.contentKeys, doc.contentKeysPrev, doc.roomKeys].some(v =>
        v !== undefined && (!v || typeof v !== "object" || Array.isArray(v)))) {
    throw new IdentityError("device_mismatch", "The active device identity changed.");
  }
}

function updateIdentity(key, io, apply) {
  const file = key.filePath;
  if (!file) throw new IdentityError("device_mismatch", "The active device identity is unavailable.");
  return editProfileFiles([file], io, IdentityError, tx => {
    const current = tx.read(file, "device identity").data;
    checkIdentity(key, current);
    const next = apply(current);
    if (next !== current) tx.write(file, next);
    return next;
  }, undefined, IDENTITY_LIMIT);
}

function validAccountSlot(data, accountId) {
  const current = heldContentKey(data, accountId);
  if (data.contentKeys && Object.hasOwn(data.contentKeys, accountId) &&
      (!current || current.toString("base64") !== data.contentKeys[accountId])) {
    throw new IdentityError("key_mismatch", "The stored account key is invalid.");
  }
  return current;
}

function syncAccountSlots(key, data, accountId) {
  for (const field of ["contentKeys", "contentKeysPrev"]) {
    const values = { ...key[field] };
    if (data[field] && Object.hasOwn(data[field], accountId)) {
      Object.defineProperty(values, accountId, { value: data[field][accountId], enumerable: true, configurable: true, writable: true });
    } else delete values[accountId];
    key[field] = values;
  }
}

/** An authenticated sibling can receive the grant at the same time or
 * update the shared file first. Re-read the disk slots under the lock.
 * No uncommitted value becomes an authorization report. */
function installContentKeyInKeyFile(key, accountId, ack, options = Object.create(null), io = fs) {
  if (!accountId || !Buffer.isBuffer(ack) || ack.length !== 32) return { action: "error", saved: false, code: "bad_args" };
  const fp = contentKeyFingerprint(ack);
  let action = "conflict";
  let demotedFp = "";
  try {
    const saved = updateIdentity(key, io, data => {
      const previous = validAccountSlot(data, accountId);
      const currentFp = previous ? contentKeyFingerprint(previous) : null;
      action = planContentKeyInstall(currentFp, fp, options);
      if (action !== "current") return data;
      const next = { ...data, contentKeys: { ...data.contentKeys, [accountId]: ack.toString("base64") } };
      if (previous) {
        demotedFp = currentFp || "";
        next.contentKeysPrev = { ...data.contentKeysPrev, [accountId]: previous.toString("base64") };
      }
      return next;
    });
    syncAccountSlots(key, saved, accountId);
    return { action, saved: action !== "conflict", fp, demotedFp: demotedFp || null };
  } catch (error) {
    return { action: "error", saved: false, code: error?.code || "internal" };
  }
}

/** An explicit local update still requires the expected prior slot. */
function storeAckInKeyFile(key, accountId, ack, io = fs) {
  const held = heldContentKey(key, accountId);
  const expected = held ? { purpose: "rotation", supersedes: contentKeyFingerprint(held) } : {};
  return installContentKeyInKeyFile(key, accountId, ack, expected, io).saved;
}

function storeRoomKeyInKeyFile(key, roomId, rckWrap, io = fs) {
  try {
    const saved = updateIdentity(key, io, data => {
      const latest = data.roomKeys?.[roomId];
      if (latest === rckWrap) return data;
      if (latest !== key.roomKeys?.[roomId]) throw new IdentityError("revision_conflict", "The room key changed.");
      return { ...data, roomKeys: { ...data.roomKeys, [roomId]: rckWrap } };
    });
    key.roomKeys = { ...key.roomKeys, [roomId]: saved.roomKeys[roomId] };
    return true;
  } catch { return false; }
}

function refreshAccountSlots(key, accountId, io = fs) {
  const doc = readIdentityDocument(key.filePath, io);
  checkIdentity(key, doc);
  const current = validAccountSlot(doc, accountId);
  syncAccountSlots(key, doc, accountId);
  return current;
}

/** The relay stamps the sender's active keys and account. Never infer
 * those fields from optional untrusted alternatives in a grant. */
function accountPeer(key, accountId, message) {
  return !!key && !!accountId && message?.accountId === accountId &&
    typeof message.from === "string" && /^[a-f0-9]{16}$/.test(message.from) && message.from !== key.keyFp &&
    typeof message.fromBoxPub === "string" && !!message.fromBoxPub && message.fromBoxPub.length <= 512;
}

function acceptAccountGrant(key, accountId, message, io = fs) {
  if (!accountPeer(key, accountId, message) || message.to !== key.keyFp ||
      typeof message.nonce !== "string" || message.nonce.length !== 16 ||
      typeof message.ct !== "string" || message.ct.length !== 64) return null;
  const ack = unwrapAckGrant(key, accountId, message, message.from, message.fromBoxPub);
  return ack ? installContentKeyInKeyFile(key, accountId, ack, message, io) : null;
}

function answerAccountRequest(key, accountId, message, reported, io = fs) {
  if (!reported || !accountPeer(key, accountId, message)) return null;
  let ack;
  try { ack = refreshAccountSlots(key, accountId, io); } catch { return null; }
  if (!ack || contentKeyFingerprint(ack) !== reported) return null;
  return wrapAckGrant(key, accountId, ack, message.from, message.fromBoxPub);
}

/** Watch the directory because an atomic replacement changes the inode.
 * No per-key polling loop. A callback from an ended connection is dropped. */
function observeIdentityFile(file, changed) {
  if (!file) return null;
  const name = path.basename(file);
  let timer;
  let watch;
  const close = () => {
    clearTimeout(timer);
    try { watch?.close(); } catch {}
    watch = null;
  };
  try {
    watch = fs.watch(path.dirname(file), { persistent: false }, (_event, candidate) => {
      if (!watch || (candidate && candidate !== name)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { if (watch) changed(); }, 25);
      timer.unref();
    });
    watch.on("error", close);
    return close;
  } catch {
    close();
    return null;
  }
}

module.exports = { readIdentityDocument, contentKeyFingerprint, heldContentKey, heldPrevContentKey, planContentKeyInstall, installContentKeyInKeyFile, wrapAckGrant, unwrapAckGrant, storeAckInKeyFile, storeRoomKeyInKeyFile, acceptAccountGrant, answerAccountRequest, observeIdentityFile };
