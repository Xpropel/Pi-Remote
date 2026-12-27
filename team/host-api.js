"use strict";

const { check, TeamError } = require("./access");
const { operations, routePath } = require("./protocol/contract.mjs");
const { readTeamJson } = require("./protocol/http.mjs");
const { failure, limits } = require("./protocol/models.mjs");

/** @typedef {"service" | "inspectHost" | "confirmHost" | "enrollHost" | "hostSnapshots" | "publishSnapshots"} DeviceOperation */
/** @typedef {{project: string, key: string}} Host */

/**
 * Keep the operation and its response paired after runtime validation.
 * @template {DeviceOperation} K
 * @param {K} operation
 * @param {unknown} value
 * @returns {value is {ok: true, requestId: string, data: import("./protocol/contract.mjs").Result<K>}}
 */
function validResponse(operation, value) {
  return operations[operation].success.is(value);
}

/** @param {DeviceOperation} operation @param {Host} [host] */
function devicePath(operation, host) {
  if (operation === "hostSnapshots" || operation === "publishSnapshots") {
    check(host, "invalid_host");
    return routePath(operation, { projectId: host.project });
  }
  check(!host, "invalid_host");
  return routePath(operation, {});
}

/**
 * @template {DeviceOperation} K
 * @param {string} base
 * @param {K} operation
 * @param {import("./protocol/contract.mjs").Body<K>} body
 * @param {Host} [host]
 * @returns {Promise<import("./protocol/contract.mjs").Result<K>>}
 */
async function contact(base, operation, body, host) {
  const spec = operations[operation];
  check((spec.surface === "host") === !!host && spec.body.is(body), "invalid_host");
  const res = await fetch(base + devicePath(operation, host), {
    method: spec.method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: {
      ...(host ? { Authorization: "Bearer " + host.key } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let response;
  try { response = await readTeamJson(res, operation); }
  catch { throw new TeamError(host ? "invalid_host" : "wrong_team"); }
  if (!res.ok && failure.is(response) && (host || ["bad_invite","slow_down","bad_key"].includes(response.error.code))) {
    throw new TeamError(response.error.code, res.status);
  }
  check(res.ok && validResponse(operation, response), host ? "invalid_host" : "registration_failed");
  if (host) {
    check("files" in response.data && "project" in response.data, "invalid_host");
    const { project, files } = response.data;
    check(project.id === host.project && response.requestId === res.headers.get("x-request-id") &&
      new Set(files.map(file => file.name)).size === files.length &&
      new Set(files.map(file => file.id)).size === files.length &&
      files.reduce((sum, file) => sum + file.bytes, 0) <= limits.snapshotBytes, "invalid_host");
  }
  return response.data;
}

module.exports = { contact };
