"use strict";

const { check, digest, TeamError } = require("./access");
const { limits, searchKey } = require("./protocol/models.mjs");

// A cursor describes a position, never an entitlement. Bind it to the
// principal, collection, filter and target so crossing tabs cannot silently
// skip data. The same authorization predicates run on every page.
const order = {
  members: [["m.created", "created", "integer"], ["m.id", "id", "id"]],
  projects: [["p.device", "device", "text"], ["p.name", "name", "text"]],
  threads: [["t.updated", "updated", "integer"], ["t.id", "id", "id"]],
  audit: [["a.seq", "seq", "integer"]],
  tasks: [["j.seq", "seq", "integer"]],
};

function decode(token, scope, keys) {
  try {
    const raw = Buffer.from(token, "base64url");
    check(raw.toString("base64url") === token);
    const values = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw));
    check(Array.isArray(values) && values.length === keys.length + 1 && values.shift() === scope);
    keys.forEach(([, , type], index) => {
      const value = values[index];
      if (type === "integer") check(Number.isSafeInteger(value) && value > 0);
      else if (type === "id") check(typeof value === "string" && /^[a-f0-9]{32}$/.test(value));
      else check(typeof value === "string" && value.length > 0 && value.length <= 64 && !value.includes("\0"));
    });
    return values;
  } catch { throw new TeamError("invalid"); }
}

// All SQL fragments are defined by the repository. Cursors and search text
// are bound parameters. The boundary row may have moved or been deleted.
function page(db, actor, query, { kind, target, fields, source, args, prefix = "", onExtra }) {
  const { before, after, q } = query;
  const keys = order[kind];
  const scope = digest(JSON.stringify([kind, actor.id, actor.revision, target, q])).slice(0, 24);
  const position = row => keys.map(([, field]) => row[field]);
  const cursor = row => Buffer.from(JSON.stringify([scope, ...position(row)])).toString("base64url");
  const boundary = before ?? after;
  const pivot = boundary ? decode(boundary, scope, keys) : [];
  // Device/name pairs are unique among active projects. Other collections
  // run newest first, with a stable second key when timestamps are tied.
  const ascending = kind === "projects";
  const compare = newer => (ascending !== newer ? ">" : "<");
  const predicate = newer => " AND (" + keys.map(([column]) => column).join(",") + ") " +
    compare(newer) + " (" + keys.map(() => "?").join(",") + ")";
  const direction = ascending !== !!after ? " ASC" : " DESC";
  const sort = keys.map(([column]) => column + direction).join(",");
  const rows = db.all(prefix + "SELECT " + fields + " " + source +
    (boundary ? predicate(!!after) : "") + " ORDER BY " + sort + " LIMIT ?",
    ...args, ...pivot, limits.page + 1);
  const more = rows.length > limits.page;
  if (more) {
    const extra = rows.pop();
    onExtra?.(extra);
  }
  if (after) rows.reverse();
  const first = rows[0], last = rows.at(-1);
  const exists = (row, newer) => row && db.one(prefix + "SELECT 1 " + source + predicate(newer) + " LIMIT 1",
    ...args, ...position(row));
  const previous = after ? more : before && exists(first, true);
  const next = !after ? more : exists(last, false);
  return { items: rows, page: { previous: previous ? cursor(first) : null, next: next ? cursor(last) : null } };
}

function search(query, columns) {
  if (!query.q) return { sql: "", args: [] };
  // Stored labels are NFC. Keep ASCII and uncased terms in SQLite, whose
  // built-in lower() only converts ASCII. Use the same Unicode folding at
  // both ends for names such as Éléonore and Анна.
  const value = searchKey(query.q);
  const convert = value === value.toUpperCase() ? "" : /[\u0080-\uffff]/.test(value) ? "team_lower" : "lower";
  // JavaScript folds U+0130 to two code points, i and a combining dot.
  // An ASCII match can end at the i and a mark-only match can start at
  // the dot. Keep both characters so accent-sensitive matches stay exact.
  const dotted = convert !== "team_lower" && (value.endsWith("i") || value.startsWith("\u0307"));
  const contains = column => {
    const key = `${convert}(${column})`;
    const folded = dotted ? `replace(${key},'\u0130','i\u0307')` : key;
    return `instr(${folded},?)>0`;
  };
  return { sql: " AND (" + columns.map(contains).join(" OR ") + ")", args: columns.map(() => value) };
}

module.exports = { page, search };
