"use strict";

const { check, digest, TeamError } = require("./access");
const { id, limits, searchKey } = require("./protocol/models.mjs");

/**
 * @typedef {import("./rows").Row} Row
 * @typedef {import("node:sqlite").SQLInputValue} Binding
 * @typedef {Pick<ReturnType<typeof import("./database").openTeam>, "one" | "all">} Reader
 * @typedef {{q?: string, before?: string, after?: string}} Filters
 * @typedef {readonly [column: string, field: string, type: "integer" | "id" | "text"]} SortKey
 * @typedef {{kind: keyof typeof order, target?: readonly (string | number | boolean)[],
 *   fields: string, source: string, args: readonly Binding[], prefix?: string,
 *   onExtra?: (row: Row) => void}} Selection
 */

// A cursor describes a position, never an entitlement. Bind it to the
// principal, collection, filter and target so crossing tabs cannot silently
// skip data. The same authorization predicates run on every page.
const order = /** @type {const} */ ({
  members: [["m.created", "created", "integer"], ["m.id", "id", "id"]],
  projects: [["p.device", "device", "text"], ["p.name", "name", "text"]],
  threads: [["t.updated", "updated", "integer"], ["t.id", "id", "id"]],
  audit: [["a.seq", "seq", "integer"]],
  tasks: [["j.seq", "seq", "integer"]],
});

/**
 * @param {string} token
 * @param {string} scope
 * @param {readonly SortKey[]} keys
 * @returns {(number | string)[]}
 */
function decode(token, scope, keys) {
  try {
    const raw = Buffer.from(token, "base64url");
    check(raw.toString("base64url") === token);
    /** @type {unknown} */
    const values = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw));
    check(Array.isArray(values) && values.length === keys.length + 1 && values[0] === scope);
    return keys.map(([, , type], index) => {
      /** @type {unknown} */
      const value = values[index + 1];
      if (type === "integer") check(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
      else if (type === "id") check(id.is(value));
      else check(typeof value === "string" && value.length > 0 && value.length <= 64 && !value.includes("\0"));
      return value;
    });
  } catch { throw new TeamError("invalid"); }
}

// All SQL fragments are defined by the repository. Cursors and search text
// are bound parameters. The boundary row may have moved or been deleted.
// The caller binds LIMIT last, with a lookahead only if needed.
/**
 * @param {Pick<import("./request.mjs").Actor, "id" | "revision">} actor
 * @param {Filters} query
 * @param {Selection} selection
 */
function pageQuery(actor, query, { kind, target, fields, source, args }) {
  const { before, after, q } = query;
  const keys = order[kind];
  const scope = digest(JSON.stringify([kind, actor.id, actor.revision, target, q])).slice(0, 24);
  /** @param {Row} row */
  const position = row => keys.map(([, field]) => row[field]);
  /** @param {Row} row */
  const cursor = row => Buffer.from(JSON.stringify([scope, ...position(row)])).toString("base64url");
  const boundary = before ?? after;
  const pivot = boundary ? decode(boundary, scope, keys) : [];
  // Device/name pairs are unique among active projects. Other collections
  // run newest first, with a stable second key when timestamps are tied.
  const ascending = kind === "projects";
  /** @param {boolean} newer */
  const compare = newer => (ascending !== newer ? ">" : "<");
  /** @param {boolean} newer */
  const predicate = newer => " AND (" + keys.map(([column]) => column).join(",") + ") " +
    compare(newer) + " (" + keys.map(() => "?").join(",") + ")";
  const direction = ascending !== !!after ? " ASC" : " DESC";
  const sort = keys.map(([column]) => column + direction).join(",");
  // SQLite can recompile activity and directory queries when a bare LIMIT
  // parameter is bound. Unary + preserves the supplied count without replanning.
  const limit = kind === "audit" || kind === "members" || kind === "projects" ? " LIMIT +?" : " LIMIT ?";
  const sql = "SELECT " + fields + " " + source + (boundary ? predicate(!!after) : "") +
    " ORDER BY " + sort + limit;
  return { sql, bindings: [...args, ...pivot], cursor, predicate, position };
}

/**
 * @template {Row} T
 * @param {{one: Reader["one"], all: (sql: string, ...args: Binding[]) => T[]}} db
 * @param {Pick<import("./request.mjs").Actor, "id" | "revision">} actor
 * @param {Filters} query
 * @param {Selection} selection
 */
function page(db, actor, query, selection) {
  const { before, after } = query;
  const { source, args, prefix = "", onExtra } = selection;
  const { sql, bindings, cursor, predicate, position } = pageQuery(actor, query, selection);
  const rows = db.all(prefix + sql, ...bindings, limits.page + 1);
  const more = rows.length > limits.page;
  if (more) {
    const extra = rows.pop();
    if (extra) onExtra?.(extra);
  }
  if (after) rows.reverse();
  const first = rows[0], last = rows.at(-1);
  /** @param {Row | undefined} row @param {boolean} newer */
  const exists = (row, newer) => row && db.one(prefix + "SELECT 1 " + source + predicate(newer) + " LIMIT 1",
    ...args, ...position(row));
  const previous = after ? more : before && exists(first, true);
  const next = !after ? more : exists(last, false);
  return { items: rows, page: { previous: previous ? cursor(first) : null, next: next && last ? cursor(last) : null } };
}

/** @param {Filters} query @param {readonly string[]} columns */
function search(query, columns) {
  if (!query.q) return { sql: "", args: [], usesTeamLower: false };
  // Stored labels are NFC. Keep ASCII and uncased terms in SQLite, whose
  // built-in lower() only converts ASCII. Use the same Unicode folding at
  // both ends for names such as Éléonore and Анна.
  const value = searchKey(query.q);
  const convert = value === value.toUpperCase() ? "" : /[\u0080-\uffff]/.test(value) ? "team_lower" : "lower";
  // JavaScript folds U+0130 to two code points, i and a combining dot.
  // An ASCII match can end at the i and a mark-only match can start at
  // the dot. Keep both characters so accent-sensitive matches stay exact.
  const dotted = convert !== "team_lower" && (value.endsWith("i") || value.startsWith("\u0307"));
  /** @param {string} column */
  const contains = column => {
    const key = `${convert}(${column})`;
    const folded = dotted ? `replace(${key},'\u0130','i\u0307')` : key;
    return `instr(${folded},?)>0`;
  };
  return {
    sql: " AND (" + columns.map(contains).join(" OR ") + ")",
    args: columns.map(() => value), usesTeamLower: convert === "team_lower",
  };
}

module.exports = { page, pageQuery, search };
