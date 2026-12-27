"use strict";

const { check, TeamError } = require("./access");
const { BASE, id } = require("./protocol/models.mjs");
const { operations, parseQuery } = require("./protocol/contract.mjs");

/** @typedef {import("./protocol/contract.mjs").Operation} Operation */

/**
 * Compile the shared path templates once. Resolve the literal segments
 * first and check dynamic segments as opaque IDs. Only the method lookup
 * distinguishes an unknown route from an unsupported method.
 */
class Branch {
  /** @type {Map<string, Branch>} */
  literals = new Map();
  /** @type {{name: string, next: Branch} | undefined} */
  parameter;
  /** @type {Map<string, Operation>} */
  methods = new Map();
}

const root = new Branch();
const names = /** @type {Operation[]} */ (Object.keys(operations));
for (const operation of names) {
  const { method, path } = operations[operation];
  let branch = root;
  for (const segment of path.split("/")) {
    if (segment.startsWith("{")) {
      const name = segment.slice(1, -1);
      branch.parameter ??= { name, next: new Branch() };
      if (branch.parameter.name !== name) throw new Error("Conflicting route parameters in " + path);
      branch = branch.parameter.next;
    } else {
      let next = branch.literals.get(segment);
      if (!next) {
        next = new Branch();
        branch.literals.set(segment, next);
      }
      branch = next;
    }
  }
  if (branch.methods.has(method)) throw new Error("Duplicate route " + method + " " + path);
  branch.methods.set(method, operation);
}

/** @param {string} method @param {URL} url */
function resolve(method, url) {
  check(url.pathname.startsWith(BASE), "missing", 404);
  /** @type {Record<string, string>} */
  const params = {};
  let branch = root;
  for (const segment of url.pathname.slice(BASE.length).split("/")) {
    const next = branch.literals.get(segment);
    if (next) branch = next;
    else {
      if (!branch.parameter || !id.is(segment)) throw new TeamError("missing", 404);
      params[branch.parameter.name] = segment;
      branch = branch.parameter.next;
    }
  }
  check(branch.methods.size, "missing", 404);
  const operation = branch.methods.get(method);
  check(operation, "method", 405);
  const query = parseQuery(operation, url.searchParams);
  check(query);
  return { operation, spec: operations[operation], params, query };
}

module.exports = { resolve };
