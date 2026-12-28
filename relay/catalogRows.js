"use strict";
const { safeId } = require("./util");

/**
 * @import { CatalogPage } from "./api/contract.mjs"
 * @typedef {CatalogPage["sessions"][number]} Observation
 * @typedef {Readonly<NonNullable<Observation["firstMessageEnc"]>>} Envelope
 * @typedef {Readonly<NonNullable<Observation["lastModel"]>>} Model
 * @typedef {Readonly<Omit<Observation, "name" | "firstMessage" | "firstMessageEnc" | "lastModel" | "fileRevision" | "projectFile"> & {
 *   kind: "session", deleted: false, name: string, firstMessage: string, firstMessageEnc?: Envelope,
 *   lastModel?: Model, fileRevision?: string, clearedAt?: number
 * }>} LiveSession
 * @typedef {Readonly<{kind: "session", id: string, deleted: true, updatedAt: number}>} Tombstone
 * @typedef {LiveSession | Tombstone} CatalogRow
 * @typedef {Tombstone | {deleted?: false, clearedAt?: unknown}} Prior
 * @typedef {Readonly<{id: string} & Partial<Record<keyof Observation, unknown>>>} SessionInput
 * @typedef {Readonly<{root: string, platform: string, coverage: CatalogPage["coverage"]}>} Scope
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is Envelope} */
function validEnvelope(value) {
  return object(value) && value.enc === 1 && typeof value.ct === "string" && value.ct.length > 0 && value.ct.length <= 8192;
}

/** @param {unknown} value @returns {value is string} */
function validRevision(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

/** @param {Observation} row */
function validObservation(row) {
  // Never acknowledge a live observation if normalization would drop
  // the sealed marker that governs later previews and file reads.
  if (row.firstMessageEnc && (row.firstMessage !== null || !validEnvelope(row.firstMessageEnc))) return false;
  return !!row.path.trim() && !row.path.includes("\0") && !row.cwd.includes("\0");
}

/** @param {unknown} value @param {number} [fallback] */
function count(value, fallback = 0) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER));
}

/** @param {unknown} raw @returns {Model | undefined} */
function cleanModel(raw) {
  if (!object(raw) || typeof raw.modelId !== "string") return;
  const modelId = raw.modelId.trim().slice(0, 200);
  if (!modelId) return;
  const provider = typeof raw.provider === "string" && raw.provider.trim().slice(0, 100);
  const name = typeof raw.name === "string" && raw.name.trim().slice(0, 200);
  return { ...(provider && { provider }), modelId, ...(name && { name }) };
}

/** @param {unknown} value @returns {Envelope | undefined} */
function cleanEnvelope(value) {
  if (!validEnvelope(value)) return;
  return { enc: 1, ct: value.ct };
}

/** @param {string} id @param {number} at @param {Prior | null} [previous] @returns {Tombstone} */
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
/**
 * @param {SessionInput} input @param {Prior | null} previous
 * @param {number} now @param {unknown} [fallbackAt] @returns {LiveSession}
 */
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
    ...(validRevision(input.fileRevision) && { fileRevision: input.fileRevision }),
  };
}

/** @param {unknown} value @returns {value is number} */
function validCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} model @returns {model is Model} */
function validModel(model) {
  return object(model) && typeof model.modelId === "string" && !!model.modelId &&
    (model.provider === undefined || typeof model.provider === "string") &&
    (model.name === undefined || typeof model.name === "string");
}

// Older JSONL rows pass through normalizeSession first. SQLite stores
// complete live rows, even when a host never supplied a file revision.
/** @param {unknown} row @returns {row is LiveSession} */
function isLiveSession(row) {
  if (!object(row) || row.kind !== "session" || row.deleted !== false ||
      !safeId(row.id) || typeof row.name !== "string" || typeof row.path !== "string" ||
      typeof row.cwd !== "string" || typeof row.firstMessage !== "string" || typeof row.active !== "boolean" ||
      !(row.parentSession === null || typeof row.parentSession === "string") ||
      !validCount(row.messageCount) || !validCount(row.sizeBytes) || !validCount(row.createdAt) ||
      !validCount(row.updatedAt)) return false;
  const { firstMessageEnc, lastModel, lastThinkingLevel, fileRevision, clearedAt } = row;
  return (firstMessageEnc === undefined || (validEnvelope(firstMessageEnc) && row.firstMessage === "")) &&
    (lastModel === undefined || validModel(lastModel)) &&
    (lastThinkingLevel === undefined || typeof lastThinkingLevel === "string") &&
    (fileRevision === undefined || validRevision(fileRevision)) &&
    (clearedAt === undefined || (validCount(clearedAt) && clearedAt > 0));
}

// A viewer refreshes its saved page on libraryRev. An edit can move a
// file or invalidate its actions while leaving its title and excerpt alone.
/** @param {CatalogRow | null} a @param {CatalogRow} b */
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
/** @param {Scope | null | undefined} scope @param {string} candidate */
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

/**
 * @param {Pick<Scope, "root" | "platform">} scope @param {readonly string[]} projects
 * @param {Partial<Pick<Observation, "cwd" | "path" | "projectFile">>} row
 */
function withinScope(scope, projects, row) {
  const { underRoots, normPath } = require("./devicePaths");
  const { root, platform } = scope;
  const { path, cwd } = row;
  return typeof path === "string" && path.endsWith(".jsonl") && (underRoots([root], path, platform) ||
    (row.projectFile === true && typeof cwd === "string" &&
      projects.some(project => normPath(project, platform) === normPath(cwd, platform)) && underRoots([cwd], path, platform)));
}

module.exports = {
  validObservation, withinScope, count, tombstone, normalizeSession, sameLibrary, observedPath,
  isLiveSession, validCount,
};
