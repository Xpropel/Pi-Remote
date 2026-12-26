"use strict";
const { errors } = require("./protocol.json");

const BINDING = /^[0-9a-f]{32}$/;
const MAX_SEALED_CHARS = 10 * 1024 * 1024;

function protectedFile(device, room, encrypted) {
  return !!(encrypted || room?.contentKeyHost || room?.local?._state?.auth === "key" ||
    device?.requiresSealedContent === true || device?.conn?._state?.auth === "key");
}

// The connection doing the reading needs its own matching account key.
// An encryption marker on the room describes a stored transcript, not
// the current key of either participant.
function fileGrant(socket, remote, device, room, encrypted, args) {
  const sealed = protectedFile(device, room, encrypted);
  if (!sealed) return args?.binding === undefined ? { sealed } : { code: "crypto_required" };
  const viewer = socket._state;
  const host = remote?._state;
  if (host?.auth !== "key" || viewer.auth !== "key" || !host.ackFp || !viewer.ackFp ||
      typeof args?.binding !== "string" || !BINDING.test(args.binding)) return { code: "crypto_required" };
  if (host.ackFp !== viewer.ackFp) return { code: "key_mismatch" };
  if (typeof args.cwd !== "string" || !args.cwd) return { code: "bad_args" };
  return { sealed, ackFp: host.ackFp };
}

function refused(code) {
  const safe = Object.hasOwn(errors, code) ? code : "invalid_response";
  return { ok: false, code: safe, error: errors[safe].message };
}

function validBody(data) {
  if (data?.enc !== 1 || Object.keys(data).length !== 2 || typeof data.ct !== "string") return false;
  const value = data.ct;
  if (value.length < 40 || value.length > MAX_SEALED_CHARS || value.length % 4 !== 0) return false;
  const end = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  return !/[^A-Za-z0-9+/]/.test(value.slice(0, end));
}

// Verify again on delivery. No plaintext can fill an old request after
// the project switched to protected content. Never forward a host error
// message or a sibling field alongside a sealed payload.
function fileReply(entry, frame, viewer, { devices, store, config }) {
  const grant = entry.fileGrant;
  const room = entry.room?.id ? entry.room : null;
  const device = devices.get(entry.deviceId || room?.deviceId);
  if (room && (room.local !== entry.local || entry.local?._room !== room)) return refused("session_switched");
  if (!room && device?.conn !== entry.local) return refused("device_offline");
  if (grant.sealed) {
    if (entry.local._state?.ackFp !== grant.ackFp || viewer?._state?.ackFp !== grant.ackFp) return refused("key_mismatch");
  } else if (protectedFile(device, room, room && store.encInfo(room.id))) return refused("crypto_required");
  if (frame.ok !== true) return refused(frame.ok === false ? frame.code : "invalid_response");
  const data = frame.data;
  if (grant.sealed) {
    if (!validBody(data)) return refused("invalid_response");
    if (data.ct.length + 512 > config.viewerMaxBufferBytes) return refused("payload_too_large");
  } else if (!data || typeof data !== "object" || Array.isArray(data) || "enc" in data || "ct" in data) {
    return refused("invalid_response");
  }
  return { ok: true, data };
}

module.exports = { protectedFile, fileGrant, fileReply };
