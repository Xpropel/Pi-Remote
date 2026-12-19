"use strict";
/** Shared relay helpers: log toggle, id allowlist, constant-time comparison */
const crypto = require("node:crypto");

/** room id allowlist (prevents path traversal / odd filenames); matches store.safeRoomId */
function safeId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== "." && id !== "..";
}

function safeEqual(left, right) {
  const leftBytes = Buffer.from(String(left));
  const rightBytes = Buffer.from(String(right));
  if (leftBytes.length !== rightBytes.length) return false;
  return crypto.timingSafeEqual(leftBytes, rightBytes);
}

/** Public key fingerprint (encryption design section 2.2): first 8 bytes of SHA-256 over key bytes = 16 lowercase hex chars,
 *  matching keyFp/ackFp in frames and roster (length limit in protocol limits.contentKeyFpChars).
 *  Accepts a Buffer (spki der bytes) or a base64 string. Both ends must use the same input and algorithm. */
function keyFingerprint(pub) {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

/** Human-readable fingerprint: groups of 4 hex chars separated by spaces ("3f9a c41d ...") for roster display and manual verification. */
function formatFingerprint(fingerprintHex) {
  const hex = String(fingerprintHex).replace(/[^0-9a-f]/gi, "").toLowerCase();
  return hex.replace(/(.{4})(?=.)/g, "$1 ");
}

let QUIET = false;
function setQuiet(quiet) {
  QUIET = !!quiet;
}
function log(...parts) {
  if (QUIET) return;
  console.log(new Date().toISOString(), "[relay]", ...parts);
}

module.exports = { safeId, safeEqual, keyFingerprint, formatFingerprint, setQuiet, log };
