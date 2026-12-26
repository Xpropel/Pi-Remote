"use strict";
/** Device pairing and tokens (device.token): pairing codes, per-source rate limiting, token verification */
const crypto = require("node:crypto");
const net = require("node:net");
const PROTOCOL = require("./protocol.json");
const { safeEqual } = require("./util");
const { boundAccount } = require("./devices");

/* ---------------- Device pairing and tokens (device.token) ---------------- */
// With 32^8 codes and a 10-minute TTL, codes are unguessable; failure tracking only throttles abuse
// per source (10 failures in 1 min pauses that source for 1 min while others proceed -- a global cap
// would let anyone spamming 7001 lock out every user).
const PAIR_FAIL_WINDOW_MS = 60 * 1000;
const PAIR_FAIL_MAX = 10;
const PAIR_FAIL_SOURCES_MAX = 1000; // In-memory cap on tracked sources; evicts least-recently-failed first
const PAIR_CODES_MAX = 20; // In-memory cap on concurrently active pairing codes

function sha256hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function newPairCode(taken) {
  const { pairCodeAlphabet, pairCodeLength } = PROTOCOL.limits;
  for (;;) {
    let code = "";
    for (let position = 0; position < pairCodeLength; position++) code += pairCodeAlphabet[crypto.randomInt(pairCodeAlphabet.length)];
    if (!taken.has(code)) return code;
  }
}

/** Display form XXXX-XXXX */
function formatPairCode(code) {
  const half = Math.ceil(code.length / 2);
  return code.slice(0, half) + "-" + code.slice(half);
}

/**
 * Check digits (anti-misapproval): domain-separated sha256 over the bare code, taking the first
 * two bytes modulo 100 (zero-padded to 2 digits). Computed only by the relay and returned in both
 * pair_request_result and pair_lookup so terminal and mobile approval screens show the same pair
 * for human verification; display clients must never compute it themselves.
 */
function pairCheckDigits(code) {
  const digest = crypto.createHash("sha256").update("pair-check:" + String(code)).digest();
  return String((digest[0] * 256 + digest[1]) % 100).padStart(2, "0");
}

/**
 * Check digits v2 (SAS, encryption design section 3.2): pairings declaring crypto.auth bind check digits
 * to the handshake transcript via sha256("pair-check-v2:" + bareCode + ":" + signPub + ":" + boxPub) mod 100.
 * A MITM swapping public keys makes the digits diverge; relay remains the sole computer.
 * Legacy pairings without keys continue using pairCheckDigits (v1) unchanged.
 */
function pairCheckDigitsV2(code, signPub, boxPub) {
  const digest = crypto.createHash("sha256").update("pair-check-v2:" + String(code) + ":" + String(signPub) + ":" + String(boxPub)).digest();
  return String((digest[0] * 256 + digest[1]) % 100).padStart(2, "0");
}

/* ---------------- Device public keys (crypto foundation phase 1, design section 3) ----------------
 * Signature payload byte layouts are fixed here (cross-end contract; extension/attach must match):
 * - pop (proof of possession): Ed25519 signature over UTF-8 bytes of the bare uppercase pairing code (no hyphens).
 * - auth: Buffer.concat(utf8("pi-remote-auth-v1"), utf8(deviceId), raw relayNonce, raw clientNonce).
 * - key_update: Buffer.concat(utf8("pi-remote-keyupdate-v1"), utf8(deviceId), utf8(newSignPub), utf8(newBoxPub)),
 *   signing the base64 public key strings as carried on the wire (avoids DER re-encoding ambiguity). */

/** base64 string -> Buffer; returns null on invalid/empty input. Standard base64 only (+/ and = padding). */
function b64buf(value) {
  if (typeof value !== "string" || !value || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  try {
    const decoded = Buffer.from(value, "base64");
    return decoded.length ? decoded : null;
  } catch {
    return null;
  }
}

/** Signing public key (spki der base64) -> KeyObject; returns null if not Ed25519 */
function ed25519PubKey(signPub) {
  const derBytes = b64buf(signPub);
  if (!derBytes || derBytes.length > PROTOCOL.limits.signPubKeyBytes) return null;
  try {
    const key = crypto.createPublicKey({ key: derBytes, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

/** box public key (spki der base64) -> KeyObject; returns null if not P-256 */
function p256PubKey(boxPub) {
  const derBytes = b64buf(boxPub);
  if (!derBytes || derBytes.length > PROTOCOL.limits.boxPubKeyBytes) return null;
  try {
    const key = crypto.createPublicKey({ key: derBytes, format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails && key.asymmetricKeyDetails.namedCurve === "prime256v1" ? key : null;
  } catch {
    return null;
  }
}

/** Ed25519 signature verification: returns false on any malformed input, never throws */
function verifyEd25519(signPub, payload, sigB64) {
  const key = ed25519PubKey(signPub);
  const signature = b64buf(sigB64);
  if (!key || !signature || signature.length > PROTOCOL.limits.signatureMaxBytes) return false;
  try {
    return crypto.verify(null, payload, key, signature);
  } catch {
    return false;
  }
}

/**
 * Pairing frame `keys` whitelist validation (roster persists to disk, enforce protocol limits upfront):
 * {signPub, boxPub} must parse as Ed25519 / P-256 spki public keys. pop shape is checked here
 * (callers verify pop against the bare code). Returns null if anything is invalid.
 */
function cleanPubKeys(raw) {
  if (!raw || typeof raw !== "object") return null;
  const signPub = typeof raw.signPub === "string" ? raw.signPub : "";
  const boxPub = typeof raw.boxPub === "string" ? raw.boxPub : "";
  if (!ed25519PubKey(signPub) || !p256PubKey(boxPub)) return null;
  return { signPub, boxPub };
}

function cleanPairKeys(raw) {
  const pubs = cleanPubKeys(raw);
  if (!pubs) return null;
  const pop = raw && typeof raw.pop === "string" ? raw.pop : "";
  const signature = b64buf(pop);
  if (!signature || signature.length > PROTOCOL.limits.signatureMaxBytes) return null;
  return { ...pubs, pop };
}

/** pop signature payload: UTF-8 bytes of the bare pairing code */
function popPayload(code) {
  return Buffer.from(String(code), "utf8");
}

/** auth signature payload (section 3.3 domain separation): domain || deviceId || relayNonce || clientNonce (raw nonce bytes) */
function authPayload(deviceId, relayNonce, clientNonce) {
  return Buffer.concat([Buffer.from("pi-remote-auth-v1", "utf8"), Buffer.from(String(deviceId), "utf8"), relayNonce, clientNonce]);
}

/** key_update signature payload (section 3.5 domain separation): domain || deviceId || new signPub || new boxPub (wire base64 strings) */
function keyUpdatePayload(deviceId, newSignPub, newBoxPub) {
  return Buffer.concat([Buffer.from("pi-remote-keyupdate-v1", "utf8"), Buffer.from(String(deviceId), "utf8"), Buffer.from(String(newSignPub), "utf8"), Buffer.from(String(newBoxPub), "utf8")]);
}

/* ---------------- Viewer identity keys (crypto Phase 2, design §3.2/§3.3/§7) ----------------
 * A viewer's signing key (VIK) and box key (VBK) are BOTH P-256, unlike devices whose
 * signing key is Ed25519. WebCrypto signs with ECDSA P-256 / SHA-256 and emits the
 * signature in IEEE P1363 form (r || s), so verification must use dsaEncoding
 * "ieee-p1363". The auth payload reuses authPayload() with the viewerId in place of
 * the deviceId — the domain string stays "pi-remote-auth-v1". */

/** P-256 signature verification (viewer VIK): any malformed input returns false, never throws. */
function verifyP256(signPub, payload, sigB64) {
  const key = p256PubKey(signPub);
  const signature = b64buf(sigB64);
  if (!key || !signature || signature.length > PROTOCOL.limits.signatureMaxBytes) return false;
  try {
    return crypto.verify("sha256", payload, { key, dsaEncoding: "ieee-p1363" }, signature);
  } catch {
    return false;
  }
}

/**
 * Viewer registration key whitelist: {signPub, boxPub} must both parse as P-256 spki
 * public keys. Both are bounded by boxPubKeyBytes (128) — the signPubKeyBytes limit (44)
 * is the Ed25519 spki length and does NOT apply to viewer keys.
 */
function cleanViewerPubKeys(raw) {
  if (!raw || typeof raw !== "object") return null;
  const signPub = typeof raw.signPub === "string" ? raw.signPub : "";
  const boxPub = typeof raw.boxPub === "string" ? raw.boxPub : "";
  if (!p256PubKey(signPub) || !p256PubKey(boxPub)) return null;
  return { signPub, boxPub };
}

/** Canonical JSON for admin signatures: object keys sorted recursively, array order
 *  preserved, no whitespace. Deterministic for any JSON-parsed frame, so the relay and
 *  the web end derive byte-identical payloads from the same logical frame. */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const parts = [];
  for (const key of Object.keys(value).sort()) parts.push(JSON.stringify(key) + ":" + canonicalJson(value[key]));
  return "{" + parts.join(",") + "}";
}

/**
 * adminSig payload (design §7; the canonicalization is fixed here and documented in
 * protocol/v5.json under crypto.auth): utf8("pi-remote-admin-v1") || utf8(frame.type) ||
 * utf8(canonicalJson(frame without the adminSig / adminToken / type / id fields)).
 * The id field is excluded because it is a transport correlation handle, not
 * management intent: the web transports stamp the request id onto the frame AFTER
 * the identity core has signed it, so an id inside the canonical form would make
 * every signed frame unverifiable at the relay.
 * The signature itself is ECDSA P-256 / SHA-256, IEEE P1363, base64 — see verifyP256.
 */
function adminPayload(frame) {
  const source = frame && typeof frame === "object" ? frame : {};
  const rest = {};
  for (const key of Object.keys(source)) {
    if (key === "adminSig" || key === "adminToken" || key === "type" || key === "id") continue;
    rest[key] = source[key];
  }
  return Buffer.concat([
    Buffer.from("pi-remote-admin-v1", "utf8"),
    Buffer.from(String(source.type || ""), "utf8"),
    Buffer.from(canonicalJson(rest), "utf8"),
  ]);
}

/** User-entered pairing code: case-insensitive, strips spaces and hyphens; returns "" on bad length or alphabet */
function normalizePairCode(value) {
  if (typeof value !== "string") return "";
  const bare = value.toUpperCase().replace(/[\s-]/g, "");
  const { pairCodeAlphabet, pairCodeLength } = PROTOCOL.limits;
  return bare.length === pairCodeLength && [...bare].every((character) => pairCodeAlphabet.includes(character)) ? bare : "";
}

/** Normalize to a bare IP string: strip IPv6 zone IDs and IPv4-mapped prefixes (::ffff:1.2.3.4); "" if invalid */
function plainIp(value) {
  let address = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (address.includes("%")) address = address.slice(0, address.indexOf("%"));
  if (address.startsWith("::ffff:") && net.isIPv4(address.slice(7))) address = address.slice(7);
  return net.isIP(address) ? address : "";
}

/** First 64 bits of an IPv6 address, formatted as 2001:db8:1:2::/64 (trailing dotted IPv4 spans two groups) */
function ipv6Prefix64(ip) {
  const groupWidth = (groups) => groups.reduce((total, group) => total + (group.includes(".") ? 2 : 1), 0);
  const [head, tail] = ip.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array(8 - groupWidth(headGroups) - groupWidth(tailGroups)).fill("0"), ...tailGroups];
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":") + "::/64";
}

/**
 * Source key for pairing rate limiting: peer IP. Only when peer is loopback and X-Forwarded-For is
 * present (local reverse proxy such as Caddy forwarding wss to 127.0.0.1:7001), use the last hop
 * (written by the proxy; earlier hops can be spoofed). Non-loopback peers ignore the header.
 * IPv6 addresses are grouped by /64 since users typically control a whole prefix.
 */
function requestSource(req) {
  const peer = plainIp(req && req.socket && req.socket.remoteAddress);
  let ip = peer;
  if (peer === "::1" || peer.startsWith("127.")) {
    const hops = String((req.headers && req.headers["x-forwarded-for"]) || "").split(",");
    ip = plainIp(hops[hops.length - 1]) || peer;
  }
  if (!ip) return "unknown";
  return net.isIPv6(ip) && ip !== "::1" ? ipv6Prefix64(ip) : ip;
}

/**
 * Pairing failure ledger (ctx.pairFailures: source -> recent failure timestamps), shared by pair / pair_request / pair_lookup.
 * pairSourceBlocked only checks without recording (returns true at limit so blocked retries don't extend the lock).
 * notePairFailure prunes old timestamps, moves the source to the Map tail (LRU order), and evicts the oldest source when full.
 */
function pairSourceBlocked(failures, source, now) {
  const recent = (failures.get(source) || []).filter((failedAt) => failedAt > now - PAIR_FAIL_WINDOW_MS);
  return recent.length >= PAIR_FAIL_MAX;
}

function notePairFailure(failures, source, now) {
  const recent = (failures.get(source) || []).filter((failedAt) => failedAt > now - PAIR_FAIL_WINDOW_MS);
  failures.delete(source);
  failures.set(source, [...recent, now]);
  if (failures.size > PAIR_FAIL_SOURCES_MAX) failures.delete(failures.keys().next().value);
}

/**
 * v4 device auth: constant-time compare token sha256 against every row under the account.
 * Wrong device -> device_mismatch; revoked -> device_revoked; no match -> auth_failed.
 */
function checkDeviceToken(index, devices, config, deviceId, token) {
  const accountId = boundAccount(index, devices, deviceId, config.accountId);
  const hash = sha256hex(token);
  let hit = null;
  for (const row of index.deviceTokens(accountId)) {
    if (safeEqual(row.hash, hash)) { hit = row; break; }
  }
  if (!hit) return { ok: false, code: "auth_failed" };
  if (hit.deviceId !== deviceId) return { ok: false, code: "device_mismatch" };
  if (hit.revokedAt) return { ok: false, code: "device_revoked" };
  return { ok: true, accountId };
}

module.exports = { canonicalJson, PAIR_FAIL_WINDOW_MS, PAIR_FAIL_MAX, PAIR_FAIL_SOURCES_MAX, PAIR_CODES_MAX, sha256hex, newPairCode, formatPairCode, normalizePairCode, pairCheckDigits, pairCheckDigitsV2, b64buf, ed25519PubKey, p256PubKey, verifyEd25519, verifyP256, cleanPubKeys, cleanPairKeys, cleanViewerPubKeys, popPayload, authPayload, keyUpdatePayload, adminPayload, pairSourceBlocked, notePairFailure, requestSource, checkDeviceToken };
