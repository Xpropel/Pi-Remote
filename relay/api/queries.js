"use strict";

const { isQueryFrame, isCancelFrame, isQueryOp, isMutationFrame, isMutationOp, isInboxMutation, isDeviceAdminMutation } = require("./contract.mjs");
const { send, hasCap } = require("../wire");
const { validReference, refuse, respond, failure, ReadFailure } = require("./replies");
const { sessionList, lookupSession } = require("../sessionPages");
const { scheduleRequest } = require("./schedules");
const { modelRequest } = require("./models");
const { mcpRequest } = require("./mcp");
const { profileRequest, updateProfile } = require("./profile");
const { searchContent } = require("./content");
const { editSession, exportSession } = require("./sessionFiles");
const { devicesViewFor } = require("../rooms");
const { requestPreview, stopPreview } = require("../sessionArchive");
const { sessionCheck } = require("./lifecycle");
const { log } = require("../util");

function markInbox(socket, rooms, accountId, { op, params }) {
  if (!rooms.inbox || !hasCap(socket, "room.inbox")) throw new ReadFailure("unsupported");
  const { ifAccountId, roomId, deviceId, key, expectedAt: at, ifReceiptId: receiptId } = params;
  if (ifAccountId !== accountId) throw new ReadFailure("session_switched");
  const seen = op === "inbox.read";
  if (seen) {
    const room = socket._room;
    if (!room || room.id !== roomId || (room.deviceId || null) !== deviceId ||
        room.accountId !== accountId || key !== `turn:${roomId}:${at}`) throw new ReadFailure("bad_args");
  }
  const result = rooms.dismissInbox(accountId, params, seen);
  if (result.code) throw new ReadFailure(result.code);
  return { accountId, roomId, deviceId, key, at, receiptId, changed: !!result.entry };
}

function needsGrant(op) {
  return op.startsWith("sessions.") || op.startsWith("mcp.") || op === "usage.get";
}

// One instance per authenticated connection. Never trust a caller-supplied
// account. Only asynchronous reads hold an entry after dispatch returns.
class ViewerQueries {
  constructor(socket, services) {
    this.socket = socket;
    this.scope = { ...services, accountId: socket._state.accountId, keyAuth: socket._state.auth === "key" };
    this.pending = new Map();
  }

  cancel(frame) {
    const current = this.pending.get(frame.id);
    if (current?.op !== frame.op) return;
    this.pending.delete(frame.id);
    current.cancel();
  }

  withdraw(deviceId) {
    for (const item of this.pending.values()) {
      if (item.deviceId !== deviceId || !needsGrant(item.op)) continue;
      const watching = item.op === "sessions.preview" && this.socket._preview?.started;
      this.cancel(item);
      if (watching) send(this.socket, { ...failure(item, "access_changed"), type: "update" }, this.scope.config);
      else refuse(this.socket, item, this.scope.config, isMutationOp(item.op) ? "result_unknown" : "access_changed");
    }
  }

  dispose() {
    for (const request of this.pending.values()) this.cancel(request);
  }

  _reader(frame) {
    const { socket, scope, pending } = this;
    const { op, id } = frame;
    const ref = { op, id };
    if (pending.size >= 32) throw new ReadFailure("busy", 250);
    const reader = {
      op, id, deviceId: frame.params.deviceId, cancel() {},
      reply(data) {
        if (pending.get(id) !== reader) return;
        pending.delete(id);
        respond(socket, ref, scope.config, data);
      },
      fail(code) {
        if (pending.get(id) !== reader) return;
        pending.delete(id);
        refuse(socket, ref, scope.config, code);
      },
    };
    pending.set(id, reader);
    return reader;
  }

  handle(frame) {
    const { socket, scope } = this;
    const { rooms, config, accountId, devices, usage } = scope;
    if (frame.type === "cancel") {
      if (!isCancelFrame(frame)) return refuse(socket, null, config, "bad_args");
      this.cancel(frame);
      return;
    }
    const write = frame.type === "mutation";
    const known = write ? isMutationOp(frame.op) : isQueryOp(frame.op);
    if (!known || !validReference(frame)) return refuse(socket, frame, config, known ? "bad_args" : "unknown_operation");
    const prior = this.pending.get(frame.id);
    if (prior) {
      this.cancel(prior);
      return refuse(socket, prior, config, "duplicate_request");
    }
    if (!(write ? isMutationFrame(frame) : isQueryFrame(frame))) return refuse(socket, frame, config, "bad_args");
    const publishing = (frame.op.startsWith("sessions.") || frame.op.startsWith("schedules.")) && rooms.catalogImports?.committing.get(frame.params.deviceId);
    if (publishing) {
      if (this.pending.size >= 32) return refuse(socket, frame, config, "busy", 50);
      // The writer only fences reads during the final durable COMMIT.
      // Do not mix a prior public cursor with rows from the new revision.
      const gate = { id: frame.id, op: frame.op, deviceId: frame.params.deviceId, cancel() {} };
      this.pending.set(frame.id, gate);
      publishing.then(() => {
        if (this.pending.get(frame.id) !== gate || socket.readyState !== 1) return;
        this.pending.delete(frame.id);
        this.handle(frame);
      });
      return;
    }
    try {
      // Marking a reminder read is a viewer action. The schema rejects
      // administrator credentials and this path never reaches the host.
      if (write && isInboxMutation(frame.op)) {
        return respond(socket, frame, config, markInbox(socket, rooms, accountId, frame));
      }
      // A signed-in viewer with the code can inspect one waiting
      // computer. Approval is a separate, administrator-only mutation.
      if (frame.op === "pairings.lookup") {
        return respond(socket, frame, config, scope.deviceAdmin.links.lookup(scope, frame.params));
      }
      // Registration always needs an administrator. No token or signed
      // proof is retained in the receipt or sent to a device.
      if ((write && isDeviceAdminMutation(frame.op)) || frame.op === "viewers.list") {
        const code = scope.adminProblem(socket, frame);
        if (code) return refuse(socket, frame, config, code);
        const data = write ? scope.deviceAdmin.apply(scope, socket, frame) : scope.deviceAdmin.viewers.page(scope, frame.params);
        return respond(socket, frame, config, data);
      }
      if (write && config.requireAdminForCommands) {
        const code = scope.adminProblem(socket, frame);
        if (code) return refuse(socket, frame, config, code);
      }
      if (needsGrant(frame.op)) {
        const { deviceId, accessRevision } = frame.params;
        const device = devices.get(deviceId);
        if (device && device.accountId !== accountId) throw new ReadFailure("no_device");
        const policy = scope.index.sessionPolicy(accountId, deviceId);
        if (!policy) throw new ReadFailure("no_device");
        if (device?.accessFailed || policy.revision !== accessRevision) throw new ReadFailure("access_changed");
      }
      switch (frame.op) {
        case "controllers.watch": {
          if (this.directory) this.cancel(this.directory);
          const watch = this._reader(frame);
          this.directory = watch;
          watch.cancel = () => {
            scope.controllers.unwatch(socket);
            this.directory = null;
          };
          try {
            const data = scope.controllers.watch(socket, frame.params.ifAccountId);
            if (!respond(socket, frame, config, data)) this.cancel(watch);
          } catch (error) {
            this.cancel(watch);
            throw error;
          }
          return;
        }
        case "schedules.create":
        case "schedules.cancel":
        case "schedules.list":
        case "schedules.text":
          return respond(socket, frame, config, scheduleRequest(scope, socket, frame));
        case "sessions.export":
          return exportSession(scope, socket, frame, this._reader(frame));
        case "sessions.rename":
        case "sessions.fork":
        case "sessions.delete":
          return editSession(scope, socket, frame, this._reader(frame));
        case "sessions.searchContent":
          return searchContent(scope, socket, frame.params, this._reader(frame));
        case "mcp.servers":
        case "mcp.update":
          return mcpRequest(scope, socket, frame, this._reader(frame));
        case "models.providers":
        case "models.list":
        case "models.discover":
        case "models.update":
          return modelRequest(scope, socket, frame, this._reader(frame));
        case "profile.read":
          return profileRequest(scope, frame.params, this._reader(frame));
        case "profile.update":
          return updateProfile(scope, socket, frame, this._reader(frame));
        case "sessions.list":
        case "sessions.search":
          return respond(socket, frame, config, sessionList(frame, { ...scope, tokens: socket._state.tokens }));
        case "sessions.get":
          return respond(socket, frame, config, lookupSession(frame.params, scope));
        case "sessions.check":
          return respond(socket, frame, config, sessionCheck(frame.params, scope));
        case "roster.get": {
          const projection = {
            devices: devicesViewFor(socket, rooms.deviceSnapshot(accountId)), rooms: rooms.listFor(socket),
            inbox: rooms.inboxSnapshotFor(socket), cleanupPending: !!rooms.cleanup?.pending.size,
          };
          return rooms.rosters.publish([socket], projection, frame);
        }
        case "sessions.preview": {
          const last = socket._preview?.requestId;
          if (last) this.cancel({ op: frame.op, id: last });
          const reader = this._reader(frame);
          reader.cancel = () => stopPreview(socket, rooms, devices);
          requestPreview(socket, frame, scope);
          // A missing or hidden target is not a subscription. Otherwise
          // a later cleanup could reveal its existence to this viewer.
          if (socket._preview?.code === "not_found") this.cancel(reader);
          return;
        }
        case "usage.get": {
          if (!usage) throw new ReadFailure("unsupported");
          const reader = this._reader(frame);
          return usage.read(accountId, frame.params, reader);
        }
        default:
          return refuse(socket, frame, config, "unknown_operation");
      }
    } catch (error) {
      this.cancel(frame);
      if (error instanceof ReadFailure) return refuse(socket, frame, config, error.code, error.retryAfterMs);
      log("Data operation failed", frame.op, error?.code || "server_error");
      return refuse(socket, frame, config, "server_error");
    }
  }
}

module.exports = { ViewerQueries, sessionCheck };
