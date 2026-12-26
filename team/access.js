"use strict";

const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");

// Scope comes from the authenticated session, never from the request body.
const rights = Object.freeze({
  view: 1, prompt: 2, launch: 4, files: 8, schedule: 16, approve: 32, delete: 64,
});
const required = Object.freeze({
  view: 1, prompt: 3, launch: 7, files: 9, schedule: 19, approve: 35, delete: 65,
});
function permits(mask, action) {
  return Object.hasOwn(required, action) && (mask & required[action]) === required[action];
}

class TeamError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
function check(condition, code = "invalid", status = 400) {
  if (!condition) throw new TeamError(code, status);
}
function exact(obj, allowed) {
  check(obj && Object.getPrototypeOf(obj) === Object.prototype && Object.keys(obj).every(k => allowed.includes(k)));
}
function requestId(value) {
  check(typeof value === "string" && /^[a-zA-Z0-9_-]{16,90}$/.test(value));
  return value;
}
function text(value, max = 64) {
  check(typeof value === "string");
  const clean = value.trim().normalize("NFC");
  check(clean.length > 0 && clean.length <= max && !/[\p{Cc}\p{Cf}]/u.test(clean));
  return clean;
}
function identity(value) {
  return text(value).normalize("NFKC").toLowerCase();
}
function checkedMask(value) {
  check(Number.isInteger(value) && value >= 0 && value <= 127);
  for (const [action, flag] of Object.entries(rights)) {
    if (value & flag) check(permits(value, action), "prerequisite");
  }
  return value;
}

const opaqueId = () => randomBytes(16).toString("hex");
const digest = value => createHash("sha256").update(value).digest("hex");
const prefix = { member: "ptm1", invite: "pti1", host: "pth1", enrollment: "pte1", session: "pts1" };
function issue(kind, team) {
  return prefix[kind] + "." + team + "." + randomBytes(32).toString("base64url");
}
// All secrets are generated here from 256 random bits. These are not passwords.
function secretHash(kind, team, secret) {
  const start = prefix[kind] + "." + team + ".";
  if (typeof secret !== "string" || !secret.startsWith(start) || !/^[A-Za-z0-9_-]{43}$/.test(secret.slice(start.length))) return null;
  return digest(secret);
}
function matches(hash, expected) {
  return !!hash && !!expected && timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(expected, "hex"));
}

module.exports = { TeamError, check, exact, requestId, text, identity, rights, checkedMask, permits, opaqueId, digest, issue, secretHash, matches };
