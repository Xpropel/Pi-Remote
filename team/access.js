"use strict";

const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const { rights, has: permits, hasTeamCredential, operationId, credentialKinds: prefix } = require("./protocol/models.mjs");

const actions = /** @type {import("./protocol/models.mjs").Right[]} */ (Object.keys(rights));

// Scope comes from the authenticated session, never from the request body.
class TeamError extends Error {
  /** @param {string} code @param {number} [status] */
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
/**
 * @param {unknown} condition
 * @param {string} [code]
 * @param {number} [status]
 * @returns {asserts condition}
 */
function check(condition, code = "invalid", status = 400) {
  if (!condition) throw new TeamError(code, status);
}
/** @param {unknown} obj @param {readonly string[]} allowed */
function exact(obj, allowed) {
  check(typeof obj === "object" && obj !== null && Object.getPrototypeOf(obj) === Object.prototype && Object.keys(obj).every(k => allowed.includes(k)));
}
/** @param {unknown} value */
function requestId(value) {
  check(operationId.is(value));
  return value;
}
/** @param {unknown} value @param {number} [max] */
function normalized(value, max = 64) {
  check(typeof value === "string");
  const clean = value.trim().normalize("NFC");
  check(clean.length > 0 && clean.length <= max && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(clean));
  return clean;
}
/** @param {unknown} value @param {number} [max] */
function text(value, max) {
  const clean = normalized(value, max);
  check(!hasTeamCredential(clean), "private_content");
  return clean;
}
/** @param {unknown} value */
function identity(value) {
  // Existing member lookups, including offline recovery, never create a
  // new public label. Keep their normalization stable across upgrades.
  return normalized(value).normalize("NFKC").toLowerCase();
}
/** @param {unknown} value */
function checkedMask(value) {
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 127);
  for (const action of actions) {
    if (value & rights[action]) check(permits(value, action), "prerequisite");
  }
  return value;
}

const opaqueId = () => randomBytes(16).toString("hex");
/** @param {string | Uint8Array} value */
const digest = value => createHash("sha256").update(value).digest("hex");
/** @param {keyof typeof prefix} kind @param {string} team */
function issue(kind, team) {
  return prefix[kind] + "." + team + "." + randomBytes(32).toString("base64url");
}
// All secrets are generated here from 256 random bits. These are not passwords.
/** @param {keyof typeof prefix} kind @param {string} team @param {unknown} secret */
function secretHash(kind, team, secret) {
  const start = prefix[kind] + "." + team + ".";
  if (typeof secret !== "string" || !secret.startsWith(start) || !/^[A-Za-z0-9_-]{43}$/.test(secret.slice(start.length))) return null;
  return digest(secret);
}
/** @param {string | null | undefined} hash @param {string | null | undefined} expected */
function matches(hash, expected) {
  return !!hash && !!expected && timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(expected, "hex"));
}

module.exports = { TeamError, check, exact, requestId, text, identity, rights, checkedMask, permits, opaqueId, digest, issue, secretHash, matches };
