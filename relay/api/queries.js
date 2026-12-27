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

/**
 * @import { QueryFrame, MutationFrame } from "./contract.mjs"
 * @import { Reference, ReplyBatch } from "./replies"
 * @typedef {QueryFrame | MutationFrame} Request
 * @typedef {MutationFrame<"inbox.read" | "inbox.dismiss">} InboxRequest
 * @typedef {import("../wire").Outbound & {
 *   _state: {accountId: string, auth: string, tokens: number, caps?: ReadonlySet<string>},
 *   _room?: {id: string, deviceId?: string, accountId: string} | null,
 *   _preview?: {requestId: string, started?: boolean, code?: string} | null
 * }} Viewer
 * @typedef {import("../rooms").Rooms & {
 *   catalogImports?: import("../catalogImports").CatalogImports, cleanup?: import("../sessionCleanup").MultiAccountCleanup
 * }} RoomRegistry
 * @typedef {{
 *   rooms: RoomRegistry, config: typeof import("../config").DEFAULT_CONFIG,
 *   devices: ReadonlyMap<string, {accountId: string, accessFailed?: boolean}>,
 *   index: import("../index").AccountIndex, store: import("../store").RoomStore,
 *   adminProblem: (socket: Viewer, frame: Request) => string | null,
 *   controllers: import("../controllers").ControllerDirectory, deviceAdmin: import("./deviceAdmin").DeviceAdmin,
 *   usage?: import("../usage").UsageBroker, host: import("./host").HostRequests,
 *   operations: import("./operations").Operations, source: string
 * }} Services
 * @typedef {Reference & {deviceId?: string | null, cancel: () => void, deferred?: true}} Pending
 * @typedef {Pending & {reply: (data: unknown, batch?: ReplyBatch) => void, fail: (code: string) => void}} Reader
 */

/** @param {Request} frame @returns {frame is InboxRequest} */
function isInboxRequest(frame) {
  return frame.type === "mutation" && isInboxMutation(frame.op);
}

/** @param {Viewer} socket @param {RoomRegistry} rooms @param {string} accountId @param {InboxRequest} request */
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

/** @param {Reference["op"]} op */
function needsGrant(op) {
  return op.startsWith("sessions.") || op.startsWith("mcp.") || op === "usage.get";
}

// One instance per authenticated connection. Never trust a caller-supplied
// account. Only asynchronous reads hold an entry after dispatch returns.
class ViewerQueries {
  /** @param {Viewer} socket @param {Services} services */
  constructor(socket, services) {
    this.socket = socket;
    this.scope = { ...services, accountId: socket._state.accountId, keyAuth: socket._state.auth === "key" };
    /** @type {Map<string, Pending>} */
    this.pending = new Map();
    /** @type {Pending | null} */
    this.preview = null;
    /** @type {Reader | null} */
    this.directory = null;
  }

  /** @param {Reference} frame */
  cancel(frame) {
    const current = this.pending.get(frame.id);
    if (!current || current.op !== frame.op) return;
    if (this.preview === current) this.preview = null;
    this.pending.delete(frame.id);
    current.cancel();
  }

  /** @param {string} deviceId */
  withdraw(deviceId) {
    for (const item of this.pending.values()) {
      if (item.deviceId !== deviceId || (!item.deferred && !needsGrant(item.op))) continue;
      const watching = item.op === "sessions.preview" && this.socket._preview?.started;
      this.cancel(item);
      if (watching) send(this.socket, { ...failure(item, "access_changed"), type: "update" }, this.scope.config);
      else refuse(this.socket, item, this.scope.config, !item.deferred && isMutationOp(item.op) ? "result_unknown" : "access_changed");
    }
  }

  dispose() {
    for (const request of this.pending.values()) this.cancel(request);
  }

  // The selection is ordered at admission, not when the worker responds.
  // Superseded waits still need a correlated outcome for their initial query.
  _replacePreview() {
    const earlier = this.preview;
    if (!earlier) return;
    this.cancel(earlier);
    if (earlier.deferred) refuse(this.socket, earlier, this.scope.config, "session_switched");
  }

  /** @param {Request["params"]} params */
  _checkGrant(params) {
    if (!("accessRevision" in params) || !params.accessRevision) throw new ReadFailure("access_changed");
    const { deviceId, accessRevision } = params;
    const { devices, accountId, index } = this.scope;
    const device = devices.get(deviceId);
    if (device && device.accountId !== accountId) throw new ReadFailure("no_device");
    const policy = index.sessionPolicy(accountId, deviceId);
    if (!policy) throw new ReadFailure("no_device");
    if (device?.accessFailed || policy.revision !== accessRevision) throw new ReadFailure("access_changed");
  }

  /** @param {Request} frame @param {string} deviceId @param {Set<() => void>} barrier */
  _defer(frame, deviceId, barrier) {
    const { id, op } = frame;
    if (frame.op === "sessions.preview") {
      this._checkGrant(frame.params);
      this._replacePreview();
    }
    if (this.pending.size >= 32) throw new ReadFailure("busy", 50);
    const resume = () => {
      if (this.pending.get(id) !== gate) return;
      this.cancel(gate);
      if (this.socket.readyState === 1) this.handle(frame);
    };
    /** @type {Pending} */
    const gate = { id, op, deviceId, deferred: true, cancel: () => barrier.delete(resume) };
    this.pending.set(id, gate);
    if (op === "sessions.preview") this.preview = gate;
    barrier.add(resume);
  }

  /** @param {Request} frame @returns {Reader} */
  _reader(frame) {
    const { socket, scope, pending } = this;
    const { op, id } = frame;
    const ref = { op, id };
    if (pending.size >= 32) throw new ReadFailure("busy", 250);
    /** @type {Reader} */
    const reader = {
      op, id, deviceId: "deviceId" in frame.params ? frame.params.deviceId : undefined, cancel() {},
      reply(data, batch) {
        if (pending.get(id) !== reader) return;
        pending.delete(id);
        respond(socket, ref, scope.config, data, "result", batch);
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

  /** @param {{type?: unknown, op?: unknown, id?: unknown}} frame */
  handle(frame) {
    const { socket, scope } = this;
    const { config } = scope;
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
    if (!isQueryFrame(frame) && !isMutationFrame(frame)) return refuse(socket, frame, config, "bad_args");
    return this._dispatch(frame);
  }

  /** @param {Request} frame */
  _dispatch(frame) {
    const { socket, scope } = this;
    const { rooms, config, accountId, devices, usage } = scope;
    const write = frame.type === "mutation";
    try {
      // Fence the final durable commit so a read cannot mix two revisions.
      const { params, op } = frame;
      if ((op.startsWith("sessions.") || op.startsWith("schedules.")) &&
          "deviceId" in params && params.deviceId) {
        const barrier = rooms.catalogImports?.committing.get(params.deviceId);
        if (barrier) return this._defer(frame, params.deviceId, barrier);
      }
      // Marking a reminder read is a viewer action. The schema rejects
      // administrator credentials and this path never reaches the host.
      if (isInboxRequest(frame)) {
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
      if (needsGrant(frame.op)) this._checkGrant(frame.params);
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
          this._replacePreview();
          const reader = this._reader(frame);
          this.preview = reader;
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
      const reason = error && typeof error === "object" && "code" in error ? error.code : null;
      log("Data operation failed", frame.op, typeof reason === "string" ? reason : "server_error");
      return refuse(socket, frame, config, "server_error");
    }
  }
}

module.exports = { ViewerQueries, sessionCheck };
