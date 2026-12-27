"use strict";

const { createHmac, randomBytes } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { check, matches, TeamError } = require("./access");
const { hasTeamCredential, limits, messageLiteral, messageSearch } = require("./protocol/models.mjs");

// Only a position and its authenticator leave the server. Neither a search
// term nor a reusable index of private messages is written to disk. Restarting
// a service invalidates continuations, without invalidating the conversation.
const signingKeys = new WeakMap();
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

function resume(cursor, sign) {
  let parts;
  try {
    parts = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch { throw new TeamError("invalid"); }
  check(Array.isArray(parts) && parts.length === 3 &&
    Buffer.from(JSON.stringify(parts)).toString("base64url") === cursor);
  const [upper, before, tag] = parts;
  check(Number.isSafeInteger(upper) && upper > 0 && Number.isSafeInteger(before) && before > 0 && before <= upper);
  check(typeof tag === "string" && /^[0-9a-f]{64}$/.test(tag) && matches(sign(upper, before), tag));
  return { upper, before };
}

function excerpt(entry, found) {
  const { body, seq, role, author, created, taskId } = entry;
  const offset = found.index, match = found[0], end = offset + match.length;
  let left = Math.max(0, offset - limits.searchContext);
  let right = Math.min(body.length, end + limits.searchContext);
  if (/[\uDC00-\uDFFF]/.test(body[left])) left++;
  if (/[\uD800-\uDBFF]/.test(body[right - 1])) right--;
  return {
    seq, role, author, created, taskId, offset, units: body.length, match, prefix: body.slice(left, offset), suffix: body.slice(end, right),
  };
}

// Read short replies together with their sizes. Keep the inline threshold
// within the remaining budget, restarting below the last row when it no
// longer fits. Halving the tail still batches short rows and permits at
// most one larger, separately fetched body per pass.
function* candidates(db, threadId, before) {
  let remaining = limits.searchBytes, rows = limits.searchRows;
  while (rows && remaining) {
    const inline = Math.min(limits.responseBytes, Math.ceil(remaining / 2));
    for (const entry of db.iterate(`SELECT seq,role,author,created,job AS taskId,octet_length(body) AS bytes,
      CASE WHEN octet_length(body)<=? THEN body END AS body
      FROM messages WHERE thread=? AND seq<? ORDER BY seq DESC LIMIT ?`, inline, threadId, before, rows)) {
      check(entry.bytes > 0 && entry.bytes <= limits.responseBytes, "unavailable", 503);
      if (entry.bytes > remaining) return;
      yield entry;
      before = entry.seq;
      remaining -= entry.bytes;
      rows--;
      if (remaining < inline) break;
    }
    if (remaining >= inline) return;
  }
}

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
  const scan = { first: null, last: null, count: 0, bytes: 0 };
  const items = [];
  const deadline = performance.now() + limits.searchMs;
  for (const entry of candidates(store.db, threadId, before)) {
    if (entry.body === null) {
      entry.body = store.db.one("SELECT body FROM messages WHERE thread=? AND seq=?", threadId, entry.seq).body;
    }
    scan.first ??= entry.seq;
    scan.last = entry.seq;
    scan.count++;
    scan.bytes += entry.bytes;
    const found = pattern.exec(entry.body);
    if (found && !hasTeamCredential(entry.body)) items.push({ ...excerpt(entry, found), newer });
    newer = entry.seq;
    if (items.length === limits.searchMatches || performance.now() >= deadline) break;
  }
  check(!previous || (scan.last && scan.first < before), "conflict", 409);
  const upper = previous?.upper ?? scan.first;
  const more = scan.last && store.db.one("SELECT 1 FROM messages WHERE thread=? AND seq<? LIMIT 1", threadId, scan.last);
  const next = more ? Buffer.from(JSON.stringify([upper, scan.last, sign(upper, scan.last)])).toString("base64url") : null;
  return {
    projectId: project.id, projectRevision: project.revision, threadId, upper, scan, items, page: { previous: null, next },
  };
}

module.exports = { searchMessages };
