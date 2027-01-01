"use strict";
const { randomBytes } = require("node:crypto");
const { ReadFailure } = require("./replies");
const { send } = require("../wire");
const { errors } = require("../protocol.json");
const { usageReply } = require("./contract.mjs");

const MAX_REQUESTS = 512;
const PER_HOST = 32;

/**
 * @import { Outbound, WireLimits } from "../wire"
 * @typedef {Outbound & {_deviceId?: string, _state: {
 *   accountId?: string, connId: string, auth?: string, ackFp?: string | null
 * }}} HostSocket
 * @typedef {{id: string, accountId: string, online: boolean, conn?: HostSocket | null,
 *   platform: string, projects: readonly string[], sessionPolicy?: import("../catalogStore").Policy | null,
 *   requiresSealedContent?: boolean, accessFailed?: boolean, startTarget?: string | null, trash?: boolean,
 *   fileWrites?: Set<string>}} Computer
 * @typedef {Computer & {conn: HostSocket}} Connected
 * @typedef {ReadonlyMap<string, Computer>} Devices
 * @typedef {{type: "mcp_request", result: "mcp_result", cancel?: never} |
 *   {type: "profile_read" | "profile_update", result: "profile_result", cancel?: never} |
 *   {type: "models_request", result: "models_result", cancel?: "models_cancel"} |
 *   {type: "session_file", result: "session_file_result", cancel?: "session_file_cancel"} |
 *   {type: "content_search", result: "content_result", cancel: "content_cancel"} |
 *   {type: "usage_refresh", result: "usage_snapshot", cancel: "usage_cancel"}} Route
 * @typedef {Route & {device: Connected, params: object, timeout?: number, write?: boolean,
 *   check?: (frame: unknown) => boolean}} Request
 * @typedef {{group: Set<Pending>, socket: HostSocket, result: Route["result"], deviceId: string,
 *   requestId: string, write: boolean, cancel?: Route["cancel"], timer?: NodeJS.Timeout,
 *   reader: Sink<unknown>}} Pending
 */

/**
 * @template T
 * @typedef {{reply: (value: T) => void, fail: (code: string) => void, cancel?: () => void}} Sink
 */

/** @param {Computer} device @returns {device is Connected} */
function connected(device) {
  const ws = device.conn;
  return device.online && ws?.readyState === 1 && ws._deviceId === device.id &&
    (!ws._state.accountId || ws._state.accountId === device.accountId);
}

/**
 * Keep the operation-specific validator paired with the exact result
 * type its reader consumes, even though the pending map holds all routes.
 * @template T
 * @param {Sink<T>} reader @param {(value: unknown) => T | null} accept @param {boolean} write
 * @returns {Sink<unknown>}
 */
function checkedReader(reader, accept, write) {
  return {
    fail: code => reader.fail(code),
    reply(value) {
      let data;
      try { data = accept(value); }
      catch (error) {
        if (error instanceof ReadFailure && !write) return reader.fail(error.code);
      }
      if (data == null) return reader.fail(write ? "result_unknown" : "invalid_response");
      reader.reply(data);
    },
  };
}

// No initiating socket ID or admin credential crosses the device channel.
// Retain only the reply handler and binding, never the outbound request.
class HostRequests {
  /** @param {{config: WireLimits, devices: Devices, index: import("../index").AccountIndex}} services */
  constructor({ config, devices, index }) {
    this.config = config;
    this.devices = devices;
    this.index = index;
    /** @type {Map<string, Pending>} */
    this.pending = new Map();
    /** @type {Map<HostSocket, Set<Pending>>} */
    this.byHost = new Map();
  }

  /** @param {string} account @param {string} id */
  select(account, id) {
    const record = this.devices.get(id);
    if (!record || record.accountId !== account) {
      if (!this.index.getDeviceRow(account, id)) throw new ReadFailure("no_device");
      throw new ReadFailure("device_offline");
    }
    if (record.id !== id || !connected(record)) throw new ReadFailure("device_offline");
    return record;
  }

  /**
   * @template T
   * @param {Request} request @param {Sink<T>} reader @param {(value: unknown) => T | null} accept
   */
  request({ device, type, result, cancel, params, timeout = 10000, write = false, check }, reader, accept) {
    if (!connected(device) || this.devices.get(device.id) !== device) throw new ReadFailure("device_offline");
    const socket = device.conn;
    const deviceId = device.id;
    const requestId = randomBytes(16).toString("hex");
    const payload = { ...params, type, deviceId, requestId };
    if (check && !check(payload)) throw new ReadFailure("bad_args");
    const group = this.byHost.get(socket) || new Set();
    if (this.pending.size >= MAX_REQUESTS || group.size >= PER_HOST) throw new ReadFailure("busy", 500);
    /** @type {Pending} */
    const item = { group, socket, result, deviceId, requestId, reader: checkedReader(reader, accept, write), write, cancel };
    this.pending.set(requestId, item);
    group.add(item);
    this.byHost.set(socket, group);
    const sent = send(socket, payload, this.config);
    // A synchronous transport callback can already have resolved the
    // request or retired the connection. Do not arm a second outcome.
    if (this.pending.get(requestId) !== item) return;
    if (!sent) {
      this.remove(item);
      throw new ReadFailure("busy", 500);
    }
    item.timer = setTimeout(() => this.timeout(item), timeout);
    item.timer.unref?.();
    if (!write) reader.cancel = this.abort.bind(this, item);
  }

  /** @param {Pending} item */
  remove(item) {
    if (this.pending.get(item.requestId) !== item) return false;
    this.pending.delete(item.requestId);
    clearTimeout(item.timer);
    item.group.delete(item);
    if (!item.group.size) this.byHost.delete(item.socket);
    return true;
  }

  /** @param {Pending} item */
  abort(item) {
    if (!this.remove(item) || !item.cancel) return;
    const { deviceId, requestId, socket } = item;
    if (this.devices.get(deviceId)?.conn === socket) {
      send(socket, { type: item.cancel, deviceId, requestId }, this.config);
    }
  }

  /** @param {Pending} item */
  timeout(item) {
    if (this.pending.get(item.requestId) !== item) return;
    this.abort(item);
    item.reader.fail(item.write ? "result_unknown" : "timeout");
  }

  /** @param {HostSocket} socket @param {Record<string, unknown>} frame */
  receive(socket, frame) {
    if (typeof frame.requestId !== "string") return;
    const item = this.pending.get(frame.requestId);
    if (!item || socket !== item.socket || frame.type !== item.result || frame.deviceId !== item.deviceId ||
        socket._deviceId !== item.deviceId || this.devices.get(item.deviceId)?.conn !== socket) return;
    this.remove(item);
    const { reader } = item;
    const invalid = () => reader.fail(item.write ? "result_unknown" : "invalid_response");
    // Never relay a host-provided message, stack trace or configuration
    // document. Every result has a closed envelope and a typed payload.
    if (Object.keys(frame).length !== 5) return invalid();
    if (frame.ok === false) {
      if (typeof frame.code !== "string" || !Object.hasOwn(errors, frame.code) ||
          (item.result === "usage_snapshot" && !usageReply.is(frame))) return invalid();
      return reader.fail(frame.code);
    }
    const field = item.result === "usage_snapshot" ? "snapshot" : "data";
    if (frame.ok !== true || !Object.hasOwn(frame, field)) return invalid();
    reader.reply(frame[field]);
  }

  /** @param {HostSocket} socket */
  disconnect(socket) {
    const group = this.byHost.get(socket);
    if (!group) return;
    for (const item of group) {
      this.remove(item);
      item.reader.fail(item.write ? "result_unknown" : "device_offline");
    }
  }

  close() {
    for (const host of this.byHost.keys()) this.disconnect(host);
  }
}

module.exports = { HostRequests };
