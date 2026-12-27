"use strict";
const { safeId } = require("./util");

function validEnvelope(value) {
  return value?.enc === 1 && typeof value.ct === "string" && value.ct.length > 0 && value.ct.length <= 8192;
}

function validObservation(row) {
  // Never acknowledge a live observation if normalization would drop
  // the sealed marker that governs later previews and file reads.
  if (row.firstMessageEnc && (row.firstMessage !== null || !validEnvelope(row.firstMessageEnc))) return false;
  return !!row.path.trim() && !row.path.includes("\0") && !row.cwd.includes("\0");
}

function count(value, fallback = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER));
}

function cleanModel(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.modelId !== "string") return;
  const modelId = raw.modelId.trim().slice(0, 200);
  if (!modelId) return;
  const provider = typeof raw.provider === "string" && raw.provider.trim().slice(0, 100);
  const name = typeof raw.name === "string" && raw.name.trim().slice(0, 200);
  return { ...(provider && { provider }), modelId, ...(name && { name }) };
}

function cleanEnvelope(value) {
  if (!validEnvelope(value)) return;
  return { enc: 1, ct: value.ct };
}

function tombstone(id, at, previous) {
  // Server-owned deletion generations never regress, even after restoring
  // a much older file or correcting the computer's wall clock.
  const prior = previous?.deleted ? previous.updatedAt : previous?.clearedAt;
  const min = count(prior) + (previous?.deleted ? 0 : 1);
  return { kind: "session", id, deleted: true, updatedAt: Math.max(count(at), min, 1) };
}

// A verified host observation replaces all mutable metadata. In
// particular an absent preview after locking an account retracts any
// previously readable excerpt. The relay alone writes clearedAt.
function normalizeSession(input, previous, now, fallbackAt) {
  if (!safeId(input?.id)) throw new TypeError("Invalid session identity");
  const sealed = cleanEnvelope(input.firstMessageEnc) || cleanEnvelope(input.firstMessage);
  const model = cleanModel(input.lastModel);
  const thinking = typeof input.lastThinkingLevel === "string" && input.lastThinkingLevel.trim().slice(0, 32);
  const clearedAt = count(previous?.deleted ? previous.updatedAt : previous?.clearedAt);
  return {
    kind: "session", id: input.id,
    path: typeof input.path === "string" ? input.path : "",
    name: typeof input.name === "string" ? input.name : "",
    cwd: typeof input.cwd === "string" ? input.cwd : "",
    firstMessage: !sealed && typeof input.firstMessage === "string" ? input.firstMessage : "",
    parentSession: typeof input.parentSession === "string" && input.parentSession || null,
    messageCount: count(input.messageCount), sizeBytes: count(input.sizeBytes), createdAt: count(input.createdAt),
    updatedAt: Math.min(count(input.updatedAt, count(fallbackAt)), now),
    active: input.active === true, deleted: false,
    ...(clearedAt && { clearedAt }),
    ...(model && { lastModel: model }),
    ...(thinking && { lastThinkingLevel: thinking }),
    ...(sealed && { firstMessageEnc: sealed }),
    ...(typeof input.fileRevision === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(input.fileRevision) &&
      { fileRevision: input.fileRevision }),
  };
}

// A viewer refreshes its saved page on libraryRev. An edit can move a
// file or invalidate its actions while leaving its title and excerpt alone.
function sameLibrary(a, b) {
  return !!a && !a.deleted && !b.deleted && a.fileRevision === b.fileRevision && a.updatedAt === b.updatedAt &&
    a.active === b.active && a.messageCount === b.messageCount && a.sizeBytes === b.sizeBytes &&
    a.name === b.name && a.path === b.path && a.cwd === b.cwd &&
    a.parentSession === b.parentSession && a.firstMessage === b.firstMessage &&
    a.firstMessageEnc?.ct === b.firstMessageEnc?.ct && a.lastThinkingLevel === b.lastThinkingLevel &&
    JSON.stringify(a.lastModel) === JSON.stringify(b.lastModel);
}

// Coverage is the set of directory levels the scanner actually visited.
// An exact path prefix is insufficient to infer a deletion.
function observedPath(scope, candidate) {
  if (!scope?.root || !candidate || scope.coverage === "listed") return false;
  const { normPath } = require("./devicePaths");
  const root = normPath(scope.root, scope.platform);
  const file = normPath(candidate, scope.platform);
  const prefix = root.endsWith("/") ? root : root + "/";
  if (!root || !file.startsWith(prefix) || !file.endsWith(".jsonl")) return false;
  const levels = file.slice(prefix.length).split("/").length;
  return (levels === 1 && ["flat", "both"].includes(scope.coverage)) ||
    (levels === 2 && ["tree", "both"].includes(scope.coverage));
}

function withinScope(scope, projects, row) {
  const { underRoots, normPath } = require("./devicePaths");
  const { root, platform } = scope;
  return row.path.endsWith(".jsonl") && (underRoots([root], row.path, platform) ||
    (row.projectFile === true && projects.some(cwd => normPath(cwd, platform) === normPath(row.cwd, platform)) &&
      underRoots([row.cwd], row.path, platform)));
}

module.exports = { validObservation, withinScope, count, tombstone, normalizeSession, sameLibrary, observedPath };
