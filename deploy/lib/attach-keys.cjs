/**
 * Device identity keys, challenge-response auth, pairing, and auth posture
 * helpers for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {
  readIdentityDocument, storeAckInKeyFile, acceptAccountGrant, answerAccountRequest, observeIdentityFile,
} = require("./account-keys.cjs");

const {
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  CLIENT_CAPS,
  PAIR_TIMEOUT_MS,
  DEVICE_KEY_FILE_NAME,
  DEVICE_KEY_PATH_VAR,
  deviceKeyFilePath,
  platformId,
  defaultDeviceName,
  normalizePairCode,
} = require("./attach-env.cjs");

/* ---------- Device identity keys (Crypto Phase 1, attach side, Design A §3.1/§3.2/§7) ----------
 * Key file lives beside .env (pi-remote-device.key.json, mode 0600), format:
 *   {v:1, deviceId, createdAt, sign:{alg:"ed25519",pub,priv}, box:{alg:"p256",pub,priv}, contentKeys?}
 * pub/priv are DER base64 (pub=spki, priv=pkcs8). Private keys and ACK belong only in this file:
 * .env stores only the path line PI_REMOTE_DEVICE_KEY_FILE; key material never enters .env or logs.
 * The extension reads the same file for signing and ACK access — all read/write helpers live here and are exported. */

/** Public key fingerprint: matches keyFingerprint in relay/util.js (first 8 bytes of SHA-256 = 16 hex chars). */
function keyFingerprint(pub) {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

/** Human-readable fingerprint: matches formatFingerprint in relay/util.js (space-separated groups of 4 hex chars). */
function formatFingerprint(fp) {
  const hex = String(fp).replace(/[^0-9a-f]/gi, "").toLowerCase();
  return hex.replace(/(.{4})(?=.)/g, "$1 ");
}

/** Persist key file atomically: temp file + 0600 + rename (same discipline as writeEnvVars); fail loudly if chmod fails. */
function writeDeviceKeyFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.tmp`;
  try {
    fs.rmSync(tempPath, { force: true });
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, file);
  } catch (e) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw e;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch (e) {
    throw new Error(`Unable to restrict permissions of ${file} to 0600 (contains private key): ${e && e.message ? e.message : e}`);
  }
}

/** Convert DER base64 keys into KeyObjects and verify the public keys match the private keys. */
function deviceKeyObjects(keys) {
  const signPriv = crypto.createPrivateKey({ key: Buffer.from(keys.sign.priv, "base64"), format: "der", type: "pkcs8" });
  const boxPriv = crypto.createPrivateKey({ key: Buffer.from(keys.box.priv, "base64"), format: "der", type: "pkcs8" });
  const signPub = crypto.createPublicKey(signPriv).export({ format: "der", type: "spki" }).toString("base64");
  const boxPub = crypto.createPublicKey(boxPriv).export({ format: "der", type: "spki" }).toString("base64");
  if (signPub !== keys.sign.pub || boxPub !== keys.box.pub) throw new Error("Public key does not match private key");
  return { signPriv, boxPriv };
}

const DEVICE_KEY_CORRUPT_HINT = "Keep a private backup of the file. Restore the matching device identity or move the damaged file to a secure backup, revoke the old device and re-pair.";

/**
 * Load and fully validate the key file (shape + usable private keys + matching key pairs).
 * Returns null if missing; throws with recovery instructions if corrupt (never silently fall back to "no key").
 */
function loadDeviceKeys(file) {
  let data;
  try {
    data = readIdentityDocument(file);
    if (!data) return null;
  } catch {
    throw new Error(`Device key file is corrupted (${file}). Check JSON syntax and read permissions. ${DEVICE_KEY_CORRUPT_HINT}`);
  }
  const bad = (why) => new Error(`Invalid device key file format (${file}): ${why}. ${DEVICE_KEY_CORRUPT_HINT}`);
  if (!data || typeof data !== "object" || Array.isArray(data) || data.v !== 1) throw bad("missing v:1");
  if (typeof data.deviceId !== "string" || (data.deviceId && !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(data.deviceId))) throw bad("invalid device ID");
  if (!data.deviceId && [data.contentKeys, data.contentKeysPrev, data.roomKeys].some(raw => raw && Object.keys(raw).length)) {
    throw bad("unbound identity contains account data");
  }
  if (!data.sign || data.sign.alg !== "ed25519" || typeof data.sign.pub !== "string" || !data.sign.pub || typeof data.sign.priv !== "string" || !data.sign.priv) throw bad("missing sign section or algorithm is not ed25519");
  if (!data.box || data.box.alg !== "p256" || typeof data.box.pub !== "string" || !data.box.pub || typeof data.box.priv !== "string" || !data.box.priv) throw bad("missing box section or algorithm is not p256");
  if (data.contentKeys != null && (typeof data.contentKeys !== "object" || Array.isArray(data.contentKeys))) throw bad("contentKeys is not an object");
  try {
    deviceKeyObjects(data);
  } catch {
    throw bad("private key is unusable or does not match public key");
  }
  return data;
}

/**
 * Startup-gate helper: whether this install holds a usable identity key file
 * for the given deviceId. Key-paired devices are issued no token, so a valid
 * key file counts as a credential for the main() startup gate. A missing
 * file, a corrupt file, or a key file issued for a different deviceId does
 * NOT count — the gate must still refuse those installs.
 */
function hasUsableDeviceKey(envPath, deviceId) {
  if (!deviceId) return false;
  let keys = null;
  try {
    keys = loadDeviceKeys(deviceKeyFilePath(envPath));
  } catch {
    return false;
  }
  return !!(keys && keys.deviceId === deviceId);
}

/**
 * The local identity-key state of one install, as a single verdict shared by
 * the doctor posture report and the token-to-key upgrade (Phase 4, K-1/K-2):
 * the two must never disagree about whether this install already runs in key
 * mode, so neither re-derives it privately.
 *  - "ok":           the key file loads and is bound to this deviceId; the
 *                    install authenticates by challenge-response.
 *  - "unregistered": the key file loads and is this install's own key, but it
 *                    carries no deviceId yet (generated before pairing), so
 *                    nothing is registered with the relay under it so far.
 *  - "mismatch":     the key file is bound to a DIFFERENT deviceId; it must
 *                    never be presented for this device.
 *  - "corrupt":      the file exists but fails validation (see error).
 *  - "missing":      no key file at all.
 */
function deviceKeyState(envPath, options = {}) {
  const file = deviceKeyFilePath(envPath, options);
  let keys = null;
  try {
    keys = loadDeviceKeys(file);
  } catch (e) {
    return { state: "corrupt", file, keys: null, error: e };
  }
  if (!keys) return { state: "missing", file, keys: null, error: null };
  const want = typeof options.deviceId === "string" ? options.deviceId : "";
  if (keys.deviceId && keys.deviceId !== want) return { state: "mismatch", file, keys, error: null };
  if (!keys.deviceId) return { state: "unregistered", file, keys, error: null };
  return { state: "ok", file, keys, error: null };
}

/** Generate a new identity key object (DIK=Ed25519 signing, DBK=P-256 key agreement, design §2.1/§3.1). */
function generateDeviceKeys(deviceId = "") {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const enc = (key, type) => key.export({ format: "der", type }).toString("base64");
  return {
    v: 1,
    deviceId: typeof deviceId === "string" ? deviceId : "",
    createdAt: Date.now(),
    sign: { alg: "ed25519", pub: enc(sign.publicKey, "spki"), priv: enc(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: enc(box.publicKey, "spki"), priv: enc(box.privateKey, "pkcs8") },
  };
}

/**
 * Ensure this host has an identity key: load if present (throw on corruption, never overwrite),
 * or generate and write with mode 0600. Returns { file, keys, created }.
 * deviceId may be empty before pairing and filled in later by persistPairResult.
 */
function ensureDeviceKeys(envPath, options = {}) {
  const file = deviceKeyFilePath(envPath, options);
  const existing = loadDeviceKeys(file);
  if (existing) return { file, keys: existing, created: false };
  const keys = generateDeviceKeys(typeof options.deviceId === "string" ? options.deviceId : "");
  writeDeviceKeyFile(file, keys);
  return { file, keys, created: true };
}

/**
 * Proof of possession (PoP, design §3.2/§7): sign the bare pairing code (uppercase, no dashes,
 * matching relay/pairing.js popPayload — UTF-8 bytes of the normalized bare code, no domain prefix).
 * Relay verifies the signature with signPub in the same frame before registering the public key.
 */
function signPairPop(keys, bareCode) {
  const { signPriv } = deviceKeyObjects(keys);
  return crypto.sign(null, Buffer.from(String(bareCode), "utf8"), signPriv).toString("base64");
}

/** Generate a pairing code locally (used by key-bearing pair_request), matching relay newPairCode. */
function newDevicePairCode() {
  const { pairCodeLength, pairCodeAlphabet } = PROTOCOL.limits;
  let out = "";
  for (let i = 0; i < pairCodeLength; i++) out += pairCodeAlphabet[crypto.randomInt(pairCodeAlphabet.length)];
  return out;
}

/** Read an account's ACK (base64); returns "" if absent. Never print or store ACK in .env. */
function accountAckOf(keys, accountId) {
  const all = keys && keys.contentKeys && typeof keys.contentKeys === "object" ? keys.contentKeys : {};
  const v = all[accountId];
  return typeof v === "string" && v ? v : "";
}

/** Use the same account-key operations as a running Pi extension. */
function accountIdentity(keys, filePath) {
  return {
    filePath, deviceId: keys.deviceId, keyFp: keyFingerprint(keys.sign.pub),
    signPubB64: keys.sign.pub, boxPubB64: keys.box.pub,
    boxPriv: deviceKeyObjects(keys).boxPriv,
    contentKeys: keys.contentKeys, contentKeysPrev: keys.contentKeysPrev,
  };
}

function storeAccountAck(file, accountId, ackB64) {
  const keys = loadDeviceKeys(file);
  if (!keys) throw new Error("Device identity is unavailable. Check this profile before saving.");
  if (!storeAckInKeyFile(accountIdentity(keys, file), accountId, Buffer.from(ackB64, "base64"))) {
    throw new Error("The account key could not be confirmed on disk. Check the identity and its permissions.");
  }
  return loadDeviceKeys(file);
}

/**
 * Ensure this host holds an ACK for an account: return existing, or generate 32 random bytes and save.
 * Only call from finalizePairKeys when this is the first key-enabled device for the account.
 */
function ensureAccountAck(file, keys, accountId) {
  const have = accountAckOf(keys, accountId);
  if (have) return { ack: have, created: false, keys };
  const ack = crypto.randomBytes(32).toString("base64");
  const next = storeAccountAck(file, accountId, ack);
  return { ack, created: true, keys: next };
}

/** Write the relay-assigned deviceId back to the key file after pairing (re-reads first; no-op if identical). */
function syncDeviceKeyId(file, keys, deviceId) {
  if (!deviceId) return keys;
  const fresh = loadDeviceKeys(file) || keys;
  if (fresh.deviceId === deviceId) return fresh;
  fresh.deviceId = deviceId;
  writeDeviceKeyFile(file, fresh);
  return fresh;
}

/** Only the first confirmed account installation may create the initial
 * content key. A QR approval can include a same-account sealed delivery.
 * Failure to verify it is not permission to generate a new account key. */
function finalizePairKeys(keyCtx, result) {
  const accountId = result.accountId || "admin";
  if (accountAckOf(keyCtx.keys, accountId)) return;
  if (result.contentKeyGrant) {
    if (!result.contentKeyGrant.purpose && keyCtx.keys.deviceId) {
      const identity = accountIdentity(keyCtx.keys, keyCtx.file);
      const install = acceptAccountGrant(identity, accountId, result.contentKeyGrant);
      if (install?.saved) keyCtx.keys = loadDeviceKeys(keyCtx.file);
    }
    return;
  }
  if (result.hasKeyHolder !== false || result.ackFp) return;
  keyCtx.keys = ensureAccountAck(keyCtx.file, keyCtx.keys, accountId).keys;
}

function stopAccountCustody(ctl) {
  ctl.stopKeyWatch?.();
  ctl.stopKeyWatch = null;
  clearTimeout(ctl.grantRetry);
  ctl.grantRetry = null;
  ctl.requestedAccountKey = false;
  ctl.custody = null;
  ctl.reportedAckFp = "";
}

function startAccountCustody(ctl) {
  stopAccountCustody(ctl);
  if (!ctl.authed || ctl.authMode !== "key" || !ctl.deviceKeys || !ctl.keyFilePath) return;
  ctl.custody = accountIdentity(ctl.deviceKeys, ctl.keyFilePath);
  const socket = ctl.ws;
  ctl.stopKeyWatch = observeIdentityFile(ctl.keyFilePath, () => {
    if (ctl.ws === socket && !ctl.closing && ctl.authed) ctl.refreshKeyReport();
  });
}

// The relay remembers requests only until the socket closes. No idle
// resend timer, and no permanent suppression of a reconnecting requester.
function handleContentKey(ctl, frame, attempt = 0) {
  if (!ctl.authed || ctl.authMode !== "key" || !ctl.custody || ctl.closing ||
      !ctl.refreshKeyReport()) return;
  const identity = ctl.custody;
  if (frame.type === "content_key_request") {
    const grant = answerAccountRequest(identity, ctl.accountId, frame, ctl.reportedAckFp);
    if (grant) ctl.send({ type: "content_key_grant", ...grant });
    return;
  }
  if (frame.type !== "content_key_grant") return;
  const result = acceptAccountGrant(identity, ctl.accountId, frame);
  if (!result) return;
  if (!result.saved) {
    // A sibling Pi can be committing the same delivery or a room wrap.
    // Retry only the actual contended file write on this same connection.
    if (["busy", "revision_conflict"].includes(result.code) && attempt < 3 && !ctl.grantRetry) {
      const socket = ctl.ws;
      ctl.grantRetry = setTimeout(() => {
        ctl.grantRetry = null;
        if (ctl.ws === socket && ctl.custody === identity) handleContentKey(ctl, frame, attempt + 1);
      }, 35 * (attempt + 1));
      ctl.grantRetry.unref?.();
      return;
    }
    ctl.writeOut(result.action === "conflict" ?
      "The account content keys disagree. Both local slots were kept. Check your trusted devices or restore a backup." :
      "The content key could not be saved. Check the identity file and permissions, then reconnect this device.");
  }
  const waiting = ctl.requestedAccountKey;
  if (ctl.refreshKeyReport() && waiting && ctl.reportedAckFp) {
    ctl.writeOut("The account content key is ready on this computer.");
  }
}

/** Use the paired device token when available. Only unpaired devices send the shared credential. */
function attachAuthFrame({ token, deviceId, deviceToken, platform = HOST_PLATFORM }) {
  const frame = {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: CLIENT_CAPS.slice(),
    client: { kind: "attach", version: ATTACH_VERSION, platform: platformId(platform) },
  };
  if (deviceId && deviceToken) {
    frame.deviceId = deviceId;
    frame.deviceToken = deviceToken;
  }
  if (!frame.deviceToken && token) frame.token = token;
  return frame;
}

/** Challenge-response clientNonce: 16 random bytes, base64-encoded (relay accepts 16-64 bytes; fresh per connection). */
function newClientNonce() {
  return crypto.randomBytes(16).toString("base64");
}

/**
 * Key-mode auth frame (design §3.3): sending keyFp enters challenge-response and omits deviceToken
 * (sending deviceToken would be rejected as a downgrade); adds crypto.auth to caps.
 */
function attachKeyAuthFrame({ deviceId, keys, platform = HOST_PLATFORM, clientNonce }) {
  return {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: [...CLIENT_CAPS, "crypto.auth"],
    client: { kind: "attach", version: ATTACH_VERSION, platform: platformId(platform) },
    deviceId,
    keyFp: keyFingerprint(keys.sign.pub),
    clientNonce: clientNonce || newClientNonce(),
  };
}

/**
 * Challenge-response signature (design §3.3, must match relay/pairing.js authPayload):
 * Ed25519 sign("pi-remote-auth-v1" || deviceId || relayNonce || clientNonce), with raw nonce bytes.
 */
function signAuthResponse(keys, deviceId, relayNonceB64, clientNonceB64) {
  const { signPriv } = deviceKeyObjects(keys);
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(String(deviceId), "utf8"),
    Buffer.from(String(relayNonceB64), "base64"),
    Buffer.from(String(clientNonceB64), "base64"),
  ]);
  return crypto.sign(null, payload, signPriv).toString("base64");
}

// A key-registration request must succeed as that precise operation.
// Never install credentials from an older or ambiguous response.
function pairResultFromMsg(frame, expectKey = false, expectedId = "") {
  if (!frame || frame.type !== "pair_result") return null;
  if (frame.ok !== true) return {
    ok: false, code: frame.code || "pair_invalid", error: frame.error || PROTOCOL.errors.pair_invalid.message,
  };
  const validId = id => typeof id === "string" && id.length <= 256 && !!id.trim() &&
    id === id.trim() && !/[\x00-\x1f\x7f]/.test(id);
  if (frame.proto !== PROTOCOL.proto || !validId(frame.accountId) || !validId(frame.deviceId)) {
    return { ok: false, code: "unsupported", error: "A valid protocol v5 pairing response is required." };
  }
  const { accountId, deviceId } = frame;
  if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(deviceId) || (expectedId && deviceId !== expectedId)) {
    return { ok: false, code: "device_mismatch", error: "The relay returned a different device identity. Check the selected profile." };
  }
  if (expectKey) {
    if (frame.keyRegistered !== true || frame.deviceToken !== undefined) {
      return { ok: false, code: "unsupported", error: "The relay did not confirm registration of this device key." };
    }
    const out = { ok: true, accountId, deviceId, deviceToken: "", keyRegistered: true };
    if (frame.contentKeyGrant && typeof frame.contentKeyGrant === "object") out.contentKeyGrant = frame.contentKeyGrant;
    if (typeof frame.ackFp === "string" && frame.ackFp) out.ackFp = frame.ackFp;
    if (typeof frame.hasKeyHolder === "boolean") out.hasKeyHolder = frame.hasKeyHolder;
    return out;
  }
  if (frame.keyRegistered !== true && typeof frame.deviceToken === "string" && frame.deviceToken) {
    return { ok: true, accountId, deviceId, deviceToken: frame.deviceToken };
  }
  return { ok: false, code: "pair_invalid", error: PROTOCOL.errors.pair_invalid.message };
}

/**
 * Pairing: connect to relay port 7001, send pair{code, device}, await pair_result.
 * Does not write files; callers handle persistence.
 * When deviceKeys is provided, includes keys{signPub, boxPub, pop} (design §7);
 * a key registration must be acknowledged explicitly.
 */
function requestPairing({ relay, code, deviceId, deviceName, deviceToken, deviceKeys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, code: "internal", error: "Unable to load ws: " + (e && e.message ? e.message : e) });
        return;
      }
    }
    let done = false;
    let ws;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, code: "timeout", error: "Relay did not respond to pairing request" }), timeoutMs);
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, code: "offline", error: "Cannot connect to relay: " + (e && e.message ? e.message : e) });
      return;
    }
    const device = { name: deviceName || defaultDeviceName(platform), platform: platformId(platform) };
    if (deviceId) device.id = deviceId;
    // Normalize the code locally first (direct callers may pass formatted XXXX-XXXX):
    // relay looks up and verifies pop against the normalized bare code. Invalid input passes through for pair_invalid.
    let frameCode = String(code == null ? "" : code);
    try {
      frameCode = normalizePairCode(frameCode);
    } catch {}
    const onOpen = () => {
      try {
        const frame = { type: "pair", proto: PROTOCOL.proto, code: frameCode, device };
        // Re-pairing an existing device requires presenting the previous device token.
        if (deviceToken) frame.deviceToken = String(deviceToken);
        // Key registration (design §7): pop signs the normalized bare code.
        if (deviceKeys) frame.keys = { signPub: deviceKeys.sign.pub, boxPub: deviceKeys.box.pub, pop: signPairPop(deviceKeys, frameCode) };
        ws.send(JSON.stringify(frame));
      } catch (e) {
        finish({ ok: false, code: "offline", error: "Failed to send pairing request: " + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === "pair_result") {
        finish(pairResultFromMsg(frame, !!deviceKeys, deviceId));
        return;
      }
      if (frame.type === "error" && frame.code === "unknown_type") {
        finish({ ok: false, code: "unsupported", error: "Relay version is too old and does not support pairing (upgrade the relay on the server first)" });
      }
    };
    const onClose = () => finish({ ok: false, code: "offline", error: "Relay closed the connection without returning a pairing result" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/**
 * One-shot key-auth probe (Phase 4 K-2 post-upgrade verification): connect to
 * the relay, answer its challenge with the device key, and report how the
 * relay classified this device (auth_result.auth). It deliberately never
 * sends device_register: auth alone does not claim the device's connection
 * slot on the relay (that happens at register time), so probing cannot
 * displace a running attach window. Resolves { ok, auth, code, error } and
 * never rejects.
 */
function probeKeyAuth({ relay, deviceId, keys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, auth: null, code: "internal", error: "Unable to load ws: " + (e && e.message ? e.message : e) });
        return;
      }
    }
    let done = false;
    let ws;
    const clientNonce = newClientNonce();
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, auth: null, code: "timeout", error: "Relay did not respond to auth probe" }), timeoutMs);
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, auth: null, code: "offline", error: "Cannot connect to relay: " + (e && e.message ? e.message : e) });
      return;
    }
    const onOpen = () => {
      try {
        ws.send(JSON.stringify(attachKeyAuthFrame({ deviceId, keys, platform, clientNonce })));
      } catch (e) {
        finish({ ok: false, auth: null, code: "offline", error: "Failed to send auth frame: " + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === "auth_challenge") {
        try {
          ws.send(JSON.stringify({ type: "auth_response", sig: signAuthResponse(keys, deviceId, frame.nonce, clientNonce) }));
        } catch (e) {
          finish({ ok: false, auth: null, code: "internal", error: "Challenge response failed (local key unusable): " + (e && e.message ? e.message : e) });
        }
        return;
      }
      if (frame.type === "auth_result") {
        if (frame.ok === true && (frame.proto !== PROTOCOL.proto || frame.auth !== "key" ||
            frame.deviceId !== deviceId || !frame.accountId || typeof frame.boot !== "string" || !/^[a-f0-9]{12}$/.test(frame.boot))) {
          finish({ ok: false, auth: null, code: "unsupported", error: "The relay did not confirm v5 key authentication." });
          return;
        }
        finish(
          frame.ok === true
            ? { ok: true, auth: frame.auth, code: "", error: "" }
            : { ok: false, auth: null, code: frame.code || "auth_failed", error: frame.error || "Relay authentication failed" },
        );
        return;
      }
      if (frame.type === "error" && frame.code === "unknown_type") {
        finish({ ok: false, auth: null, code: "unsupported", error: "Relay version is too old and does not support key authentication (upgrade the relay on the server first)" });
      }
    };
    const onClose = () => finish({ ok: false, auth: null, code: "offline", error: "Relay closed the connection without returning an auth result" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/**
 * Authentication posture verdict (Phase 4, K-1): folds the local credential
 * facts into the three things the user needs to know — which auth mode the
 * relay will see for this install, whether a now-useless device token is
 * still lying in .env, and whether the one-command token-to-key upgrade
 * applies. Pure function over local state plus the relay's standing rules
 * (key auth wins when a usable key exists; the relay refuses token auth for
 * devices with registered keys). It never opens a connection: the live
 * "the relay really classified us as key" check belongs to --upgrade-to-key's
 * post-verification, not to a read-only report.
 * keyState is deviceKeyState()'s state string.
 */
function authPostureOf({ deviceId = "", deviceToken = "", sharedToken = "", keyState = "missing" } = {}) {
  const hasToken = !!deviceToken;
  const available = hasToken && deviceId ? "token" : sharedToken ? "shared" : "none";
  if (keyState === "ok") {
    // leftoverToken: the token line is still on disk even though key auth
    // has superseded it (the relay revoked the token row at registration).
    return { mode: "key", upgrade: "not-needed", leftoverToken: hasToken };
  }
  if (keyState === "mismatch") return { mode: "none", upgrade: "blocked-mismatch", leftoverToken: false };
  if (keyState === "corrupt") return { mode: "none", upgrade: "blocked-corrupt", leftoverToken: false };
  // "missing" / "unregistered": an upgrade needs deviceId + the old token to
  // present for the relay's anti-takeover check.
  const upgrade = deviceId && hasToken ? "eligible" : "needs-pair";
  return { mode: available, upgrade, leftoverToken: false };
}

module.exports = {
  startAccountCustody, stopAccountCustody, handleContentKey,
  DEVICE_KEY_FILE_NAME,
  DEVICE_KEY_PATH_VAR,
  DEVICE_KEY_CORRUPT_HINT,
  keyFingerprint,
  formatFingerprint,
  deviceKeyFilePath,
  writeDeviceKeyFile,
  deviceKeyObjects,
  loadDeviceKeys,
  hasUsableDeviceKey,
  deviceKeyState,
  generateDeviceKeys,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  storeAccountAck,
  ensureAccountAck,
  syncDeviceKeyId,
  finalizePairKeys,
  attachAuthFrame,
  newClientNonce,
  attachKeyAuthFrame,
  signAuthResponse,
  pairResultFromMsg,
  requestPairing,
  probeKeyAuth,
  authPostureOf,
};
