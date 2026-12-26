"use strict";
const { randomBytes } = require("node:crypto");
const { ReadFailure } = require("./replies");
const { send } = require("../wire");
const { errors } = require("../protocol.json");
const { usageReply } = require("./contract.mjs");

const MAX_REQUESTS = 512;
const PER_HOST = 32;

// No initiating socket ID or admin credential crosses the device channel.
// Retain only the reply handler and binding, never the outbound request.
class HostRequests {
  constructor({ config, devices, index }) {
    this.config = config;
    this.devices = devices;
    this.index = index;
    this.pending = new Map();
    this.byHost = new Map();
  }

  select(account, id) {
    const record = this.devices.get(id);
    if (!record || record.accountId !== account) {
      if (!this.index.getDeviceRow(account, id)) throw new ReadFailure("no_device");
      throw new ReadFailure("device_offline");
    }
    const ws = record.conn;
    if (!record.online || ws?.readyState !== 1 || ws._deviceId !== id ||
        (ws._state.accountId && ws._state.accountId !== account)) throw new ReadFailure("device_offline");
    return record;
  }

  request({ device, type, result, cancel, params, timeout = 10000, write = false, check }, reader, accept) {
    const socket = device.conn;
    const deviceId = device.id;
    const requestId = randomBytes(16).toString("hex");
    const payload = { ...params, type, deviceId, requestId };
    if (check && !check(payload)) throw new ReadFailure("bad_args");
    const group = this.byHost.get(socket) || new Set();
    if (this.pending.size >= MAX_REQUESTS || group.size >= PER_HOST) throw new ReadFailure("busy", 500);
    const item = { group, socket, result, deviceId, requestId, reader, accept, write, cancel };
    this.pending.set(requestId, item);
    group.add(item);
    this.byHost.set(socket, group);
    if (!send(socket, payload, this.config)) {
      this.remove(item);
      throw new ReadFailure("busy", 500);
    }
    item.timer = setTimeout(() => this.timeout(item), timeout);
    item.timer.unref?.();
    if (!write) reader.cancel = this.abort.bind(this, item);
  }

  remove(item) {
    if (!this.pending.delete(item.requestId)) return false;
    clearTimeout(item.timer);
    item.group.delete(item);
    if (!item.group.size) this.byHost.delete(item.socket);
    return true;
  }

  abort(item) {
    if (!this.remove(item) || !item.cancel) return;
    const { deviceId, requestId, socket } = item;
    if (this.devices.get(deviceId)?.conn === socket) {
      send(socket, { type: item.cancel, deviceId, requestId }, this.config);
    }
  }

  timeout(item) {
    if (!this.pending.has(item.requestId)) return;
    this.abort(item);
    item.reader.fail(item.write ? "result_unknown" : "timeout");
  }

  receive(socket, frame) {
    const item = this.pending.get(frame.requestId);
    if (!item || socket !== item.socket || frame.type !== item.result || frame.deviceId !== item.deviceId ||
        socket._deviceId !== item.deviceId || this.devices.get(item.deviceId)?.conn !== socket) return;
    this.remove(item);
    const { reader } = item;
    const invalid = () => reader.fail(item.write ? "result_unknown" : "invalid_response");
    // Never relay a host-provided message, stack trace or configuration
    // document. Every result has a closed envelope and a typed payload.
    if (item.result === "usage_snapshot" ? !usageReply.is(frame) : Object.keys(frame).length !== 5) return invalid();
    if (frame.ok === false) {
      if (typeof frame.code !== "string" || !Object.hasOwn(errors, frame.code)) return invalid();
      return reader.fail(frame.code);
    }
    const field = item.result === "usage_snapshot" ? "snapshot" : "data";
    if (frame.ok !== true || !Object.hasOwn(frame, field)) return invalid();
    let data;
    try { data = item.accept(frame[field]); }
    catch (error) {
      if (error instanceof ReadFailure && !item.write) return reader.fail(error.code);
      return invalid();
    }
    if (data == null) return invalid();
    reader.reply(data);
  }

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
