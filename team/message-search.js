"use strict";

const { createHmac, randomBytes } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { check, matches, TeamError } = require("./access");
const { hasTeamCredential, limits, messageLiteral, messageSearch } = require("./protocol/models.mjs");

// Only a position and its authenticator leave the server. Neither a search
// term nor a reusable index of private messages is written to disk. Restarting
// a service invalidates continuations, without invalidating the conversation.
/**
 * @typedef {import("./request.mjs").Actor} Actor
 * @typedef {Pick<import("./request.mjs").Host, "id" | "revision">} Project
 * @typedef {Pick<ReturnType<typeof import("./database").openTeam>, "iterate" | "one">} Reader
 * @typedef {{id: string, db: Reader, thread: (actor: Actor, id: string) => {project: Project}}} Store
 * @typedef {import("./protocol/models.mjs").MessageMatches} Matches
 * @typedef {(upper: number, before: number) => string} Sign
 */

/** @type {WeakMap<Store, Buffer>} */
const signingKeys = new WeakMap();

/**
 * @param {Store} store
 * @param {Actor} actor
 * @param {Project} project
 * @param {string} threadId
 * @param {string} term
 * @returns {Sign}
 */
function authenticator(store, actor, project, threadId, term) {
  let secret = signingKeys.get(store);
  if (!secret) {
    secret = randomBytes(32);
    signingKeys.set(store, secret);
  }
  const scope = [store.id, actor.id, actor.revision, actor.hash, project.id, project.revision, threadId, term];
  return (upper, before) => createHmac("sha256", secret)
    .update(JSON.stringify([...scope, upper, before])).digest("hex");
}

/** @param {string} cursor @param {Sign} sign */
function resume(cursor, sign) {
  /** @type {unknown} */
  let parts;
  try {
    parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch { throw new TeamError("invalid"); }
  check(Array.isArray(parts) && parts.length === 3 &&
    Buffer.from(JSON.stringify(parts)).toString("base64url") === cursor);
  /** @type {unknown[]} */
  const [upper, before, tag] = parts;
  check(typeof upper === "number" && Number.isSafeInteger(upper) && upper > 0 &&
    typeof before === "number" && Number.isSafeInteger(before) && before > 0 && before <= upper);
  check(typeof tag === "string" && /^[0-9a-f]{64}$/.test(tag) && matches(sign(upper, before), tag));
  return { upper, before };
}

/**
 * @param {string} body
 * @param {RegExpExecArray} found
 */
function excerpt(body, found) {
  const offset = found.index, match = found[0], end = offset + match.length;
  let left = Math.max(0, offset - limits.searchContext);
  let right = Math.min(body.length, end + limits.searchContext);
  if (/[\uDC00-\uDFFF]/.test(body[left])) left++;
  if (/[\uD800-\uDBFF]/.test(body[right - 1])) right--;
  return {
    offset, units: body.length, match, prefix: body.slice(left, offset), suffix: body.slice(end, right),
  };
}

// A definite miss still counts toward both budgets and the next cursor.
// Keep its text in SQLite. The original Unicode /iu pattern remains the
// authority for matches, offsets and excerpts.
/** @param {string} term */
function bodyProjection(term) {
  if (!/\p{Cased}/u.test(term)) {
    return { sql: "CASE WHEN instr(body,?) THEN body ELSE '' END", args: [term] };
  }
  // SQLite LIKE folds ASCII. Never rely on it for non-ASCII characters
  // or K/S, which also match the Kelvin sign and long s in Unicode. Use
  // a literal fragment without LIKE wildcards, or skip the prefilter.
  let anchor = "";
  for (const part of term.split(/[KkSs%_\u0080-\uffff]/)) {
    if (part.length > anchor.length) anchor = part;
  }
  if (anchor.length < 2) return { sql: "body", args: [] };
  // A case-sensitive build of SQLite must fall back to the full text.
  return { sql: "CASE WHEN 'a' LIKE 'A' AND body NOT LIKE ? THEN '' ELSE body END", args: ["%" + anchor + "%"] };
}

// Read short replies together with their sizes. Keep the inline threshold
// within the remaining budget, restarting below the last row when it no
// longer fits. Halving the tail still batches short rows and permits at
// most one larger, separately fetched body per pass.
/** @param {Reader} db @param {string} threadId @param {number} before @param {string} term */
function* candidates(db, threadId, before, term) {
  const { sql, args } = bodyProjection(term);
  // The row budget must also hold on an empty or sparse thread. After
  // ANALYZE a rowid scan can cross every other thread before yielding.
  const query = `SELECT seq,role,author,created,job AS taskId,octet_length(body) AS bytes,
    CASE WHEN octet_length(body)<=? THEN ${sql} END AS body
    FROM messages INDEXED BY thread_messages WHERE thread=? AND seq<? ORDER BY seq DESC LIMIT ?`;
  let remaining = limits.searchBytes, rows = limits.searchRows;
  while (rows && remaining) {
    const inline = Math.min(limits.responseBytes, Math.ceil(remaining / 2));
    for (const entry of db.iterate(query, inline, ...args, threadId, before, rows)) {
      const { bytes, seq } = entry;
      check(typeof bytes === "number" && bytes > 0 && bytes <= limits.responseBytes &&
        typeof seq === "number" && seq < before, "unavailable", 503);
      if (bytes > remaining) return;
      const text = entry.body ?? db.one(`SELECT ${sql} AS body FROM messages WHERE thread=? AND seq=?`,
        ...args, threadId, seq)?.body;
      check(typeof text === "string", "unavailable", 503);
      yield { entry, seq, bytes, text };
      before = seq;
      remaining -= bytes;
      rows--;
      if (remaining < inline) break;
    }
    if (remaining >= inline) return;
  }
}

/**
 * @param {Store} store
 * @param {Actor} actor
 * @param {string} threadId
 * @param {unknown} body
 * @returns {Matches}
 */
function searchMessages(store, actor, threadId, body) {
  const { project } = store.thread(actor, threadId);
  check(messageSearch.is(body));
  check(body.projectRevision === project.revision, "conflict", 409);
  check(!hasTeamCredential(body.term), "private_content");
  const sign = authenticator(store, actor, project, threadId, body.term);
  const previous = body.cursor ? resume(body.cursor, sign) : null;
  const before = previous?.before ?? Number.MAX_SAFE_INTEGER;
  let newer = previous?.before ?? null;
  const pattern = messageLiteral(body.term);
  /** @type {Matches["scan"]} */
  const scan = { first: null, last: null, count: 0, bytes: 0 };
  /** @type {Matches["items"]} */
  const items = [];
  const deadline = performance.now() + limits.searchMs;
  for (const { entry, seq, bytes, text } of candidates(store.db, threadId, before, body.term)) {
    scan.first ??= seq;
    scan.last = seq;
    scan.count++;
    scan.bytes += bytes;
    const found = text && pattern.exec(text);
    if (found && !hasTeamCredential(text)) {
      const { role, author, created, taskId } = entry;
      check((role === "user" || role === "assistant") && typeof author === "string" &&
        typeof created === "number" && typeof taskId === "string", "unavailable", 503);
      items.push({ seq, role, author, created, taskId, ...excerpt(text, found), newer });
    }
    newer = seq;
    if (items.length === limits.searchMatches || performance.now() >= deadline) break;
  }
  check(!previous || (scan.first && scan.last && scan.first < before), "conflict", 409);
  const upper = previous?.upper ?? scan.first;
  const more = scan.last && store.db.one("SELECT 1 FROM messages WHERE thread=? AND seq<? LIMIT 1", threadId, scan.last);
  const next = more && upper && scan.last ? Buffer.from(JSON.stringify([upper, scan.last, sign(upper, scan.last)])).toString("base64url") : null;
  return {
    projectId: project.id, projectRevision: project.revision, threadId, upper, scan, items, page: { previous: null, next },
  };
}

module.exports = { searchMessages };
