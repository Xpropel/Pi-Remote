"use strict";
const { FILE_READ_MS, isSessionFileData, isSessionFileFrame, isRoomSwitch } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { contentGrant } = require("./settings");
const { validCiphertext } = require("../protectedPayload");
const { normPath } = require("../devices");
const { inspectFile, checkPlaintext, selectionKey } = require("./filePrivacy");

// Require the exact visible file version that was selected. Neither a
// path supplied by the viewer nor a similarly named live room can select
// another file. The computer repeats the check against its own open file.
function selected(scope, target) {
  const { rooms, index, accountId } = scope;
  const { deviceId, sessionId, fileRevision, clearedAt } = target;
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const row = index.getSession(accountId, deviceId, sessionId);
  if ((row || !index.sessionPolicy(accountId, deviceId)?.fenced) && rooms.cleanup?.has(accountId, deviceId, sessionId)) {
    throw new ReadFailure("cleanup_pending");
  }
  if (!row || row.deleted) throw new ReadFailure("session_not_found");
  if (row.fileRevision !== fileRevision || (row.clearedAt || 0) !== clearedAt) throw new ReadFailure("revision_conflict");
  return row;
}

// Changing a live Pi session must use a verified catalog entry, just
// like an offline file action. The viewer never gets to choose which
// local path the extension opens, even with a known session id.
function roomSwitch({ rooms, index, devices }, room, input) {
  const { deviceId, accountId } = room;
  if (!isRoomSwitch(input)) return { code: "bad_args" };
  if (!deviceId || !index.sessionPolicy(accountId, deviceId)) return { code: "no_device" };
  const device = devices.get(deviceId);
  if (device?.fileWrites?.has(input.sessionId) || rooms.catalogImports?.committing.has(deviceId)) {
    return { code: "busy" };
  }
  const current = rooms.peek(input.sessionId);
  if ((current?.online || current?.sealing) && current !== room) return { code: "session_switched" };
  try {
    const row = selected({ rooms, index, accountId }, { ...input, deviceId });
    return { args: { sessionId: row.id, sessionPath: row.path, fileRevision: row.fileRevision } };
  } catch (error) {
    return { code: error instanceof ReadFailure ? error.code : "server_error" };
  }
}

function sameReply(op, params, data) {
  return isSessionFileData(op, data) && params.deviceId === data.deviceId && params.sessionId === data.sessionId;
}

function exportSession(scope, socket, { op, params }, reader) {
  const { accountId, host } = scope;
  const device = host.select(accountId, params.deviceId);
  const owner = device.conn;
  const row = selected(scope, params);
  const original = selectionKey(row);
  const { deviceId, clearedAt, accessRevision, ...fields } = params;
  const sealed = !!params.binding;
  const verify = sealed ? contentGrant(socket, device) : null;
  const args = { ...fields, op, format: fields.format || "text" };

  function authorize(checks) {
    if (host.select(accountId, deviceId) !== device || device.conn !== owner) throw new ReadFailure("device_offline");
    if (device.accessFailed || scope.index.sessionPolicy(accountId, deviceId)?.revision !== accessRevision) {
      throw new ReadFailure("access_changed");
    }
    const latest = selected(scope, params);
    if (selectionKey(latest) !== original) throw new ReadFailure("revision_conflict");
    if (sealed) return verify();
    if (device.requiresSealedContent !== false || latest.firstMessageEnc || scope.config.cryptoPlaintextRooms === "deny") {
      throw new ReadFailure("crypto_required");
    }
    checkPlaintext(scope, checks, latest);
  }

  function submit(checks) {
    authorize(checks);
    host.request({
      device, params: args, type: "session_file", result: "session_file_result",
      cancel: "session_file_cancel", timeout: FILE_READ_MS.export, check: isSessionFileFrame,
    }, reader, data => {
      if (!sameReply(op, params, data) || data.fileRevision !== params.fileRevision || data.format !== args.format) return null;
      authorize(checks);
      if (typeof data.text === "string") {
        if (sealed) throw new ReadFailure("crypto_required");
        if (data.chars !== data.text.length || data.bytes !== Buffer.byteLength(data.text)) return null;
      } else if (!sealed || !validCiphertext(data.text.ct, 2 * 1024 * 1024)) return null;
      return data;
    });
  }
  if (sealed) return submit(null);
  if (device.requiresSealedContent !== false || row.firstMessageEnc || scope.config.cryptoPlaintextRooms === "deny") {
    throw new ReadFailure("crypto_required");
  }
  inspectFile(scope, device, reader, row, submit);
}

function verifyCommitted(scope, device, op, params, data) {
  if (!sameReply(op, params, data)) return false;
  const { index, rooms, accountId } = scope;
  const { deviceId, sessionId, fileRevision } = params;
  const current = index.getSession(accountId, deviceId, sessionId);
  if (op === "sessions.delete") {
    return current?.deleted && data.fileRevision === fileRevision &&
      (!params.requireTrash || data.method === "trash");
  }
  if (op === "sessions.rename") {
    return current && !current.deleted && (current.clearedAt || 0) === params.clearedAt &&
      data.name === params.name && current.name === params.name && current.fileRevision === data.fileRevision;
  }
  const created = data.session;
  if (op !== "sessions.fork" || data.fileRevision !== fileRevision || created.id === sessionId ||
      rooms.cleanup?.has(accountId, deviceId, created.id)) return false;
  const row = index.getSession(accountId, deviceId, created.id);
  return row && !row.deleted && !row.clearedAt && row.fileRevision === created.fileRevision &&
    row.path === created.path && normPath(row.cwd, device.platform) === normPath(created.cwd, device.platform) &&
    row.name === (created.name || "") && row.parentSession === created.parentSession &&
    row.messageCount === created.messageCount && row.sizeBytes === created.sizeBytes && row.updatedAt === created.updatedAt;
}

// Writes are serialized per source file. The host publishes its verified
// observation before acknowledging success. A command reply alone cannot
// rename a row, purge a transcript or materialize a new branch.
function editSession(scope, socket, frame, reader) {
  const { op, params } = frame;
  const { accountId, operations, host, rooms } = scope;
  const { deviceId, sessionId, clearedAt, accessRevision, ...fields } = params;
  operations.run(socket, frame, reader, result => {
    const device = host.select(accountId, deviceId);
    selected(scope, params);
    const current = rooms.peek(sessionId);
    if (op !== "sessions.fork" && (current?.online || current?.sealing || device.startTarget === sessionId)) throw new ReadFailure("session_running");
    if (op === "sessions.delete" && current &&
        (current.accountId !== accountId || (current.deviceId && current.deviceId !== deviceId))) {
      throw new ReadFailure("session_switched");
    }
    const writes = device.fileWrites ??= new Set();
    if (writes.has(sessionId)) throw new ReadFailure("busy", 250);
    const args = { ...fields, sessionId, op };
    if (op === "sessions.delete" && device.trash) args.requireTrash = true;
    const response = {
      reply(data) {
        writes.delete(sessionId);
        if (op === "sessions.delete" && rooms.cleanup?.has(accountId, deviceId, sessionId)) {
          return result.fail("cleanup_pending");
        }
        result.reply(data);
      },
      fail(code) {
        writes.delete(sessionId);
        result.fail(code);
      },
    };
    writes.add(sessionId);
    try {
      host.request({
        device, params: args, type: "session_file", result: "session_file_result",
        write: true, timeout: 30000, check: isSessionFileFrame,
      }, response, data => verifyCommitted(scope, device, op, { ...args, deviceId, clearedAt }, data) ? data : null);
    } catch (error) {
      writes.delete(sessionId);
      throw error;
    }
  });
}

module.exports = { exportSession, editSession, roomSwitch };
