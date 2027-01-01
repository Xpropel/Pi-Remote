"use strict";

const { parseArgs } = require("node:util");
const { TeamError } = require("./access");

const value = /** @type {const} */ ({ type: "string" });
const flag = /** @type {const} */ ({ type: "boolean" });
const list = /** @type {const} */ ({ type: "string", multiple: true });

const fields = {
  data: value, name: value, admin: value, out: value, from: value, compare: value,
  config: value, listen: value, port: value, cert: value, key: value,
  "public-origin": value, "allow-origin": list, "trust-proxy": flag,
  state: list, before: value, check: flag, confirm: value,
  server: value, "code-file": value, root: value, "host-dir": value,
  share: list, "require-approval": flag, "grant-owner": flag, resume: flag,
  model: value, clear: flag,
};

/** @satisfies {Record<string, (keyof typeof fields)[]>} */
const allowed = {
  init: ["data", "name", "admin", "out"],
  serve: ["data", "config", "listen", "port", "cert", "key", "public-origin", "allow-origin", "trust-proxy"],
  recover: ["data", "admin", "out"],
  backup: ["data", "out"],
  inspect: ["from", "compare"],
  upgrade: ["data", "out"],
  restore: ["data", "admin", "out", "from"],
  cleanup: ["data", "state", "before", "check", "confirm"],
  enroll: ["server", "code-file", "root", "host-dir", "share", "require-approval", "grant-owner", "confirm", "resume"],
  host: ["host-dir", "model", "check"],
  snapshots: ["host-dir", "root", "share", "clear", "check", "confirm"],
};

/** @param {string} command @returns {command is keyof typeof allowed} */
function known(command) {
  return Object.hasOwn(allowed, command);
}

/**
 * Validate before resolving files or starting a host. parseArgs otherwise
 * keeps only the last value for an accidentally repeated destination.
 * @param {string} command
 * @param {string[]} args
 */
function teamOptions(command, args) {
  if (!known(command)) throw new TeamError("usage");
  const permitted = new Set(allowed[command]);
  const seen = new Set();
  try {
    const { values, tokens } = parseArgs({ args, allowNegative: true, options: fields, tokens: true });
    for (const token of tokens) {
      if (token.kind !== "option") continue;
      const { name } = token;
      if (!permitted.has(name) || token.value?.trim() === "") throw new TeamError("usage");
      if (!("multiple" in fields[name]) && seen.has(name)) throw new TeamError("duplicate_option");
      seen.add(name);
    }
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535)) {
      throw new TeamError("usage");
    }
    return values;
  } catch (error) {
    // Node's parser errors can include raw command values. Keep those local.
    if (error instanceof TeamError) throw error;
    throw new TeamError("usage");
  }
}

module.exports = { teamOptions };
