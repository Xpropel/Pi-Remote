"use strict";

const { validBinding, validCiphertext } = require("./protectedPayload");
const { limits, errors } = require("./protocol.json");

const shellId = id => typeof id === "string" && /^sh_[a-f0-9]{12}$/.test(id);
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const size = value => Number.isSafeInteger(value) && value >= 0 && value <= 10000;
const safe = code => {
  if (typeof code !== "string" || !Object.hasOwn(errors, code)) code = "invalid_response";
  return { ok: false, code, error: errors[code].message };
};

function checkShellOutput(event) {
  return shellId(event.shellId) && sequence(event.seq) && event.seq > 0 && event.enc === 1 &&
    Object.keys(event).length === 5 && validCiphertext(event.ct, limits.shellPacketCtMax);
}

// Each open, including a reattachment to a running PTY, creates a new
// input stream owned by this viewer connection. Buffer data and key
// material are never part of the stream record.
function terminalRequest(viewer, room, command, args, encrypted) {
  if (!room.online || !room.local || viewer._room !== room || !room.viewers.has(viewer)) return { code: "room_offline" };
  const epoch = room.epoch;
  const owner = room.hostRevision;
  if (command === "shell_open") {
    if ((encrypted && args?.enc !== 1) || (!encrypted && args?.enc !== undefined)) return { code: "crypto_required" };
    if (!args || Object.keys(args).some(k => !["enc", "cols", "rows", "reset"].includes(k)) ||
        (args.cols !== undefined && !size(args.cols)) || (args.rows !== undefined && !size(args.rows)) ||
        (args.reset !== undefined && typeof args.reset !== "boolean")) return { code: "bad_args" };
    const opening = {};
    viewer._terminal = opening;
    return { terminal: true, viewer, opening, epoch, owner, encrypted };
  }
  const ticket = viewer._terminal;
  if (!ticket?.inputId || ticket.room !== room.id || ticket.owner !== owner || ticket.epoch !== epoch ||
      ticket.inputId !== args?.inputId || ticket.shellId !== args?.shellId || args.seq !== ticket.next) {
    return { code: "session_switched" };
  }
  if (encrypted) {
    if (args.enc !== 1 || Object.keys(args).length !== 5 || !validCiphertext(args.ct, limits.shellPacketCtMax)) {
      return { code: "crypto_required" };
    }
  } else if (Object.keys(args).length !== 4 || typeof args.data !== "string" || !args.data || args.data.length > limits.shellInputChars) {
    return { code: "bad_args" };
  }
  return { terminal: true, viewer, ticket, epoch, owner, encrypted, seq: ticket.next };
}

function terminalReply(entry, frame, store) {
  const { viewer, opening, ticket, owner, epoch, encrypted, seq } = entry.protection;
  const room = entry.room;
  if (room.local !== entry.local || room.hostRevision !== owner || room.epoch !== epoch || room.sealing ||
      room.id !== frame.room || viewer._room !== room || !room.viewers.has(viewer) ||
      viewer._terminal !== (opening || ticket) || !!store.encInfo(room.id) !== encrypted) return safe("session_switched");
  if (frame.ok !== true) return safe(frame.ok === false ? frame.code : null);
  const data = frame.data;
  if (!shellId(data?.shellId) || !validBinding(data?.inputId) || !sequence(data.seq)) return safe();
  if (ticket) {
    if (data.ok !== true || data.inputId !== ticket.inputId || data.shellId !== ticket.shellId ||
        data.seq !== seq || seq !== ticket.next) return safe();
    ticket.next++;
    return { ok: true, data: { ok: true, shellId: ticket.shellId, inputId: ticket.inputId, seq } };
  }
  const { inputId, pty, shell, cwd, cols, rows, reused, buffer, bufferEnc } = data;
  if (typeof pty !== "boolean" || typeof shell !== "string" || !shell || shell.length > 4096 ||
      typeof cwd !== "string" || cwd.length > 4096 || !size(cols) || !size(rows) || typeof reused !== "boolean") return safe();
  if (encrypted) {
    if (data.enc !== 1 || buffer !== "" || !validCiphertext(bufferEnc, limits.shellPacketCtMax)) return safe();
  } else if (data.enc !== undefined || bufferEnc !== undefined || typeof buffer !== "string" ||
      buffer.length > limits.shellInputChars) return safe();
  viewer._terminal = { room: room.id, inputId, shellId: data.shellId, next: 1, epoch, owner };
  return { ok: true, data: {
    shellId: data.shellId, inputId, seq: data.seq, pty, shell, cwd, cols, rows, reused, buffer,
    ...(encrypted && { enc: 1, bufferEnc }),
  } };
}

module.exports = { terminalRequest, terminalReply, checkShellOutput };
