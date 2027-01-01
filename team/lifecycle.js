"use strict";

const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");

/** @typedef {import("node:http").Server | import("node:https").Server} Listener */
/**
 * @typedef {{server?: Listener, live?: import("./live").TeamLive, db?: ReturnType<typeof import("./database").openTeam>}} Resources
 */

/** @param {unknown[]} errors */
function report(errors) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Multiple team shutdown failures", { cause: errors[0] });
}

/** @param {(() => void | Promise<void>)[]} stops */
async function closeAll(...stops) {
  const results = await Promise.allSettled(stops.map(async stop => stop()));
  report(results.flatMap(result => result.status === "rejected" ? [result.reason] : []));
}

/** @param {import("ws").WebSocketServer} channel @returns {Promise<void>} */
function closeChannel(channel) {
  return new Promise((resolve, reject) => channel.close(error => error ? reject(error) : resolve()));
}

/** @param {Listener | undefined} server @returns {Promise<void>} */
async function closeHttp(server) {
  if (!server?.listening) return;
  await new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve(undefined));
    server.closeAllConnections();
  });
}

/**
 * Hand off the data directory only after both transports and SQLite have
 * finished. All callers, including callbacks fired during teardown, see
 * the same result. Drop references to the closed store and live peers.
 * @param {string} dir
 */
function serviceLifetime(dir) {
  const locks = acquireDataDirLock(dir);
  /** @type {Resources} */
  const resources = {};
  /** @type {Promise<void> | undefined} */
  let closing;

  async function shutdown() {
    const errors = [];
    try { await closeAll(() => resources.live?.close(), () => closeHttp(resources.server)); }
    catch (error) { errors.push(error); }
    try { resources.db?.close(); }
    catch (error) { errors.push(error); }
    delete resources.server;
    delete resources.live;
    delete resources.db;
    try { releaseDataDirLock(locks); }
    catch (error) { errors.push(error); }
    report(errors);
  }
  return {
    resources,
    get closing() { return !!closing; },
    close: () => closing ??= Promise.resolve().then(shutdown),
  };
}

module.exports = { closeAll, closeChannel, serviceLifetime };
