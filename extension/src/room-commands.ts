import { PROTOCOL, RemoteError, validCid } from "./constants";
import { decryptTextCt, encryptTextCt } from "./crypto";
import { deviceIdentity } from "./diag";

const SEALED_ROOM_COMMANDS = new Set<string>(PROTOCOL.sealedRoomCommands);
const ROOM_MESSAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);
const ROOM_COMMAND_BINDING = /^[a-f0-9]{32}$/;
const ROOM_COMMAND_KEYS = new Set([
  "type", "room", "command", "binding", "dedupeKey", "expectedDeviceId",
  "expectedAccountId", "expectedClearedAt", "expectedAccessRevision", "args",
]);

function roomCommandObject(v: any) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Keep only the original key and the public response coordinates. A
 * successful fork can move the live bridge to a different room before
 * it replies. The new room must never be used to seal the old reply. */
export type RoomCommandContext = {
  room: string;
  command: string;
  rck: Buffer;
  binding: string | null;
};

export function roomRequiresSealing(bridge: any, room: string): boolean {
  return !!(bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms.has(room) ||
    bridge.keyStaleRooms.has(room) || bridge.roomKeyCache.has(room));
}

function roomCommandRck(bridge: any, room: string): Buffer {
  // Do not mint a new key while receiving a request. Only a verified
  // registration can authorize access to an existing conversation.
  const state = bridge.keyState;
  const key = bridge.roomKeyCache.get(room);
  if (!bridge.authed || bridge.relayAuth !== "key" || !bridge.contentReady() ||
      (state && (state.stage !== "ready" || state.gen !== bridge.gen || state.roomId !== room)) ||
      bridge.confirmedRoom !== room || bridge.keyStaleRooms.has(room) || bridge.encWriteRejected ||
      !bridge.relayEncRooms.has(room) || !key?.rck) throw new RemoteError("crypto_required");
  return key.rck;
}

function checkCommandCiphertext(ct: unknown): asserts ct is string {
  if (typeof ct !== "string" || ct.length < 40 || ct.length % 4) throw new RemoteError("crypto_required");
  if (ct.length > PROTOCOL.limits.roomCommandCtMax) throw new RemoteError("payload_too_large");
  const pad = ct.endsWith("==") ? 2 : ct.endsWith("=") ? 1 : 0;
  if (ct.length / 4 * 3 - pad > PROTOCOL.limits.roomCommandBytes + 28) throw new RemoteError("payload_too_large");
  // Buffer.from(base64) tolerates extra characters and non-canonical
  // padding. Check both before allocating a decoded buffer.
  if (/[^A-Za-z0-9+/]/.test(ct.slice(0, ct.length - pad)) ||
      (pad === 2 && !/[AQgw]==$/.test(ct)) || (pad === 1 && !/[AEIMQUYcgkosw048]=$/.test(ct))) {
    throw new RemoteError("crypto_required");
  }
}

export function roomCommandContext(bridge: any, msg: any, room: string, command: string): RoomCommandContext | null {
  if (!SEALED_ROOM_COMMANDS.has(command) && command !== "queue_cancel") return null;
  const outer = msg.args;
  if (!roomRequiresSealing(bridge, room)) {
    if (outer?.enc !== undefined || outer?.ct !== undefined || outer?.binding !== undefined) {
      throw new RemoteError("crypto_required");
    }
    return null;
  }
  const rck = roomCommandRck(bridge, room);
  if (!room || msg.room !== room || msg.command !== command) throw new RemoteError("session_switched");
  if (command === "queue_cancel") {
    if (!roomCommandObject(outer) || Object.keys(outer).length !== 1 ||
        typeof outer.id !== "string" || !/^rq_[a-f0-9]{12}$/.test(outer.id)) throw new RemoteError("bad_args");
    return { room, command, rck, binding: null };
  }
  if (!roomCommandObject(outer) || outer.enc !== 1 ||
      typeof outer.binding !== "string" || !ROOM_COMMAND_BINDING.test(outer.binding) ||
      Object.keys(outer).some(k => k !== "enc" && k !== "ct" && k !== "binding" && k !== "cid") ||
      (Object.hasOwn(outer, "cid") && (!ROOM_MESSAGE_COMMANDS.has(command) || !validCid(outer.cid)))) {
    throw new RemoteError("crypto_required");
  }
  checkCommandCiphertext(outer.ct);
  return { room, command, rck, binding: outer.binding };
}

/** Decrypt only once the serialized operation actually starts. Recheck
 * the active key, device and account after waiting behind a model call. */
export function openRoomCommand(bridge: any, msg: any, context: RoomCommandContext): any {
  const { room, command, rck, binding } = context;
  if (roomCommandRck(bridge, room) !== rck) throw new RemoteError("session_switched");
  if (binding === null) return { id: msg.args.id };
  const identity = deviceIdentity(process.env, bridge.platform);
  const device = bridge.deviceKey?.deviceId;
  if (!device || msg.expectedDeviceId !== device || (identity.deviceId && identity.deviceId !== device) ||
      msg.expectedAccountId !== identity.accountId ||
      (bridge.keyState && bridge.keyState.accountId !== msg.expectedAccountId) ||
      !Number.isSafeInteger(msg.expectedClearedAt) || msg.expectedClearedAt < 0 ||
      (msg.expectedAccessRevision !== undefined && (typeof msg.expectedAccessRevision !== "string" ||
        !ROOM_COMMAND_BINDING.test(msg.expectedAccessRevision))) ||
      typeof msg.dedupeKey !== "string" || !msg.dedupeKey || msg.dedupeKey.length > 128) {
    throw new RemoteError("session_switched");
  }
  const text = decryptTextCt(rck, msg.args.ct);
  if (!text) throw new RemoteError("crypto_required");
  if (Buffer.byteLength(text) > PROTOCOL.limits.roomCommandBytes) throw new RemoteError("payload_too_large");
  let value: any;
  try { value = JSON.parse(text); } catch { throw new RemoteError("crypto_required"); }
  if (!roomCommandObject(value) || !roomCommandObject(value.args) ||
      Object.keys(value).some(k => !ROOM_COMMAND_KEYS.has(k)) || value.type !== "room.command" ||
      value.room !== room || value.command !== command || value.binding !== binding ||
      value.dedupeKey !== msg.dedupeKey || value.expectedDeviceId !== device ||
      value.expectedAccountId !== msg.expectedAccountId || value.expectedClearedAt !== msg.expectedClearedAt ||
      value.expectedAccessRevision !== msg.expectedAccessRevision ||
      (ROOM_MESSAGE_COMMANDS.has(command) && value.args.cid !== msg.args.cid)) {
    throw new RemoteError("crypto_required");
  }
  return value.args;
}

export function sealRoomResult(context: RoomCommandContext, data: any): any {
  const { room, command, rck, binding } = context;
  if (binding === null) return { ok: true, id: data.id };
  const text = JSON.stringify({ type: "room.result", room, command, binding, data: data ?? null });
  if (Buffer.byteLength(text) > PROTOCOL.limits.roomCommandBytes) throw new RemoteError("payload_too_large");
  const ct = encryptTextCt(rck, text);
  if (ct.length > PROTOCOL.limits.roomCommandCtMax) throw new RemoteError("payload_too_large");
  return { enc: 1, binding, ct };
}
