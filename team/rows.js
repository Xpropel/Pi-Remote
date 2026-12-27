"use strict";

const { check } = require("./access");

/** @typedef {Record<string, import("node:sqlite").SQLOutputValue>} Row */

// SQLite enforces column types on write. Aliases, joins and aggregates
// still need checking when a query is changed. Never coerce a missing
// column into a valid zero, false or null in a server response.

/** @param {unknown} value */
function integer(value) {
  check(typeof value === "number" && Number.isSafeInteger(value), "unavailable", 503);
  return value;
}

/** @param {unknown} value */
function label(value) {
  check(typeof value === "string", "unavailable", 503);
  return value;
}

/** @param {unknown} value */
function flag(value) {
  check(value === 0 || value === 1 || typeof value === "boolean", "unavailable", 503);
  return !!value;
}

/** @param {unknown} value */
function optionalInteger(value) {
  return value === null ? null : integer(value);
}

/** @param {unknown} value */
function optionalLabel(value) {
  return value === null ? null : label(value);
}

module.exports = { integer, label, flag, optionalInteger, optionalLabel };
