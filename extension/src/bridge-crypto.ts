import { deferMigration, prepareMigration } from "./room-migration";
import type { MigrationSource } from "./room-migration";
import { historyAnchor, historyNotice } from "./room-history";
import { fitsHistoryBody, historyExcerpt, historyMessage } from "./message-view";
import * as crypto from "node:crypto";
import { acceptAccountGrant, answerAccountRequest, observeIdentityFile, refreshAccountSlots } from "./account-keys";
import { PROTOCOL, remoteErrorCode, validCid } from "./constants";
import { deviceIdentity, log } from "./diag";
import { msgText } from "./event-projection";
import { contentKeyCandidates, contentKeyFingerprint, encryptTextCt, heldContentKey, remoteEchoMatchesText, remoteHashOf, sealBody, shrinkImagesWithBudget, storeRoomKeyInKeyFile, unwrapRoomKey, wrapRoomKey } from "./crypto";

export function bridgeApplyRelayCaps(bridge: any, msg: any) {
  if (!Array.isArray(msg.caps)) {
    bridge.relayCaps = null;
    bridge.relayAuth = null;
    return;
  }
  bridge.relayCaps = new Set(msg.caps.map((c: any) => String(c)));
  bridge.relayAuth = typeof msg.auth === "string" ? msg.auth : null;

}

/** The content key belongs to the authenticated account. A keyless
 * connection stays available only for custody, never plaintext traffic. */
export function bridgeNoteKeyAuthed(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key || !bridge.authed || bridge.relayAuth !== "key") return;
  const accountId = msg.accountId;
  const ws = bridge.ws;
  bridge.keyState ??= { accountId, stage: "waiting", roomId: null, gen: null };
  if (ws && key.filePath && !bridge.stopKeyWatch) {
    bridge.stopKeyWatch = observeIdentityFile(key.filePath, () => {
      if (bridge.ws !== ws || bridge.deviceKey !== key || !bridge.authed || bridge.relayAuth !== "key") return;
      bridgeRefreshAccount(bridge);
    });
  }
  // Directory watches end with the socket. A sibling Pi or attach may
  // have rotated, removed or restored the key while this session was
  // offline. Confirm the latest disk slot before claiming custody.
  let ack;
  try {
    ack = key.filePath ? refreshAccountSlots(key, accountId) : heldContentKey(key, accountId);
  } catch {
    bridge.authFailed = true;
    log("The current identity could not be confirmed. Check the Pi profile and reconnect.");
    bridge.suspendConnection();
    return;
  }
  if (ack) {
    if (msg.ackFp && msg.ackFp !== contentKeyFingerprint(ack)) bridge.noteKeyMismatch("The current device reports a different key");
    bridge.reportAckFp();
    return;
  }
  if (bridge.ackRequestSent) return;
  bridge.ackRequestSent = true;
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
  log("Waiting for the account content key. Open a trusted key holder or restore a backup before sharing this session.");
}

export function bridgeStopKeyWatch(bridge: any) {
  bridge.stopKeyWatch?.();
  bridge.stopKeyWatch = null;
  clearTimeout(bridge.grantRetry);
  bridge.grantRetry = null;
  bridge.keyState = null;
}

export function bridgeReportAckFp(bridge: any) {
  if (!bridge.deviceKey || !bridge.authed || bridge.relayAuth !== "key") return;
  const ack = bridge.accountAck();
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  if (bridge.ackReportedFp === fp) return;
  if (bridge.send({ type: "ack_report", ackFp: fp }, { essential: true }) === false) return;
  bridge.ackReportedFp = fp;
  bridge.ackRequestSent = false;
  if (bridge.keyState?.stage === "waiting" && bridge.contentReady()) bridge.keyState.stage = "loading";
}

function bridgeRefreshAccount(bridge: any) {
  const key = bridge.deviceKey;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const prior = bridge.ackReportedFp;
  let ack;
  try {
    ack = refreshAccountSlots(key, accountId);
  } catch {
    bridge.authFailed = true;
    log("The device identity is unavailable or changed. Check this profile and restart Pi.");
    bridge.suspendConnection();
    return;
  }
  if (!ack) {
    if (prior) {
      // A live socket cannot continue to represent a removed key.
      if (bridge.keyState) bridge.keyState.stage = "waiting";
      bridge.authed = false;
      try { bridge.ws?.close(4001, "Account content key unavailable"); } catch {}
    }
    return;
  }
  if (contentKeyFingerprint(ack) === prior) return;
  bridge.reportAckFp();
  if (!bridge.contentReady() || !bridge.ackReportedFp) return;
  if (!bridge.authReplayDone && bridge.keyState) {
    bridge.onAuthSuccess();
    return;
  }
  if (bridge.keyState?.stage === "stale") {
    bridge.keyState.stage = "probe";
    bridge.requestSync("restored content key", true);
    return;
  }
  bridge.maybeContentBecameReady();
  bridge.sessionChanged();
}

export function bridgeAcceptContentKeyGrant(bridge: any, msg: any, attempt = 0) {
  const key = bridge.deviceKey;
  if (!key || !bridge.authed || bridge.relayAuth !== "key" || bridge.closing) return;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const result = acceptAccountGrant(key, accountId, msg);
  if (!result) return;
  if (!result.saved) {
    if ((result.code === "busy" || result.code === "revision_conflict") && attempt < 3 && !bridge.grantRetry) {
      const socket = bridge.ws;
      bridge.grantRetry = setTimeout(() => {
        bridge.grantRetry = null;
        if (bridge.ws === socket && bridge.deviceKey === key) bridgeAcceptContentKeyGrant(bridge, msg, attempt + 1);
      }, 35 * (attempt + 1));
      bridge.grantRetry.unref?.();
      return;
    }
    if (result.action === "conflict") bridge.noteKeyMismatch("Delivery conflicted with the stored key. Both local slots were kept.");
    else log("The account content key could not be saved. Check this device identity and file permissions, then reconnect.");
    return;
  }
  bridgeRefreshAccount(bridge);
}

/** The relay coalesces a waiting request for the life of the requesting
 * socket. A new connection can legitimately ask our existing session. */
export function bridgeAnswerContentKeyRequest(bridge: any, msg: any) {
  if (!bridge.deviceKey || !bridge.authed || bridge.relayAuth !== "key" || bridge.closing) return;
  const accountId = bridge.keyState?.accountId || deviceIdentity().accountId;
  const grant = answerAccountRequest(bridge.deviceKey, accountId, msg, bridge.ackReportedFp);
  if (grant) bridge.send({ type: "content_key_grant", ...grant }, { essential: true });
}

/** React to a key_mismatch warning (design section 3.5): the relay found this
 *  account's content-key fingerprints diverging across its ends. Surface it
 *  as a loud log warning and stop there -- this phase never rotates, replaces,
 *  or deletes keys on its own; recovery is a fresh grant delivery from a
 *  trusted end or a deliberate ACK rotation by the user. */
export function bridgeNoteKeyMismatch(bridge: any, detail: string) {
  log(
    "Warning key_mismatch: relay reports content key fingerprints differ across clients on this account" +
      (detail ? " (" + detail + ")" : "") +
      "; no keys were modified automatically. Re-deliver the ACK from a trusted client or perform a manual ACK rotation.",
  );
}

/* ---------------- Phase 3: room content keys + migration (design sections 4.1 / 5) ---------------- */

/** The ACK this bridge currently holds for its account (32 bytes) or null. */
export function bridgeAccountAck(bridge: any): Buffer | null {
  if (!bridge.deviceKey) return null;
  const accountId = bridge.keyState?.accountId || deviceIdentity(process.env, bridge.platform).accountId;
  return heldContentKey(bridge.deviceKey, accountId);
}

/** Dual-key candidates for opening wraps (Phase 4 slice R-1): the
 *  account's held ACKs ordered for a room whose meta/keyInfo names
 *  ackFpHint (exact fingerprint first, then the current slot, then the
 *  previous slot). Empty when this bridge holds no usable ACK. */
export function bridgeAccountAckCandidates(bridge: any, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  if (!bridge.deviceKey) return [];
  const accountId = bridge.keyState?.accountId || deviceIdentity(process.env, bridge.platform).accountId;
  return contentKeyCandidates(bridge.deviceKey, accountId, ackFpHint);
}

/** Content encryption may only activate when all three legs stand:
 *  key-mode auth on this connection, the relay declared crypto.content
 *  back in auth_result, and an ACK is actually held. Anything less and
 *  every byte on the wire stays exactly as before Phase 3 (old relay,
 *  token mode, or no ACK delivered yet). */
export function bridgeContentReady(bridge: any): boolean {
  return (
    !!bridge.deviceKey &&
    bridge.relayAuth === "key" &&
    !!bridge.relayCaps &&
    bridge.relayCaps.has("crypto.content") &&
    !!bridge.accountAck()
  );
}

/** Get (or create) the content key entry for a room. Creation generates a
 *  fresh random RCK, wraps it under the held ACK, and persists the wrap
 *  in the device key file, so a restart recovers the same RCK. Recovery
 *  order: memory -> key file wrap -> (relay wrap, via adoptRoomWrap).
 *  Phase 4 gate A (ACK-rotation design section 1.2): the mint fallback is
 *  reserved for rooms with no wrap anywhere. When a wrap source exists
 *  (a key-file roomKeys entry, or a relay meta enc record for the room)
 *  but the held ACK opens none of them, minting is forbidden -- the room
 *  enters key_stale instead (see noteRoomKeyStale). */
export function bridgeEnsureRoomKey(bridge: any, roomId: string): any {
  if (!roomId) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Dual-key recovery (Phase 4 slice R-1): a wrap sealed under the
  // previous ACK still opens during a rotation window -- try the
  // current slot first, then the previous slot. Minting below stays
  // reserved for the current slot: a superseded key never seals new
  // room keys.
  const candidates = bridge.accountAckCandidates();
  if (!candidates.length) return null;
  const key = bridge.deviceKey;
  let rck: Buffer | null = null;
  let rckWrap: string | null = "";
  let rckFp = "";
  const stored = key && key.roomKeys ? key.roomKeys[roomId] : "";
  if (stored) {
    for (const cand of candidates) {
      rck = unwrapRoomKey(cand.ack, stored);
      if (rck) {
        rckWrap = stored;
        rckFp = cand.fp;
        break;
      }
    }
    if (!rck && !bridge.keyStaleRooms.has(roomId)) {
      log("Room", roomId, "local rckWrap could not be opened with current ACK (ACK may have rotated or been overwritten)");
    }
  }
  if (!rck) {
    if (stored || bridge.relayEncRooms.has(roomId)) {
      bridge.noteRoomKeyStale(roomId);
      return null;
    }
    const cur = candidates.find((c) => !c.prev);
    if (!cur) return null;
    rck = crypto.randomBytes(32);
    rckWrap = wrapRoomKey(cur.ack, rck);
    rckFp = cur.fp;
    if (key && key.filePath && !storeRoomKeyInKeyFile(key, roomId, rckWrap)) {
      log("Warning: failed to persist rckWrap for room", roomId, "to key file; RCK is held in memory only and must be recovered from relay room meta after restart");
    }
  }
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  bridge.clearRoomKeyStale(roomId);
  return entry;
}

/** An old wrap is evidence that the room already has a key. Neither
 * an ordinary delivery nor creation of a new room key may replace it. */
export function bridgeNoteRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.has(roomId)) {
    bridge.keyStaleRooms.add(roomId);
    log("Room", roomId, "is in key_stale state. Check your account content key backup before reopening the session.");
  }
  if (bridge.activeShell && bridge.activeShell.roomId === roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
}

/** A room leaves key_stale once real key material for it is in hand
 *  (key-file wrap recovered, or the relay wrap adopted). */
export function bridgeClearRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.delete(roomId)) return;
  log("Room", roomId, "acquired a usable room key and exited key_stale state");
}

/** Adopt a relay-carried rckWrap for a room we hold no key for (room meta
 *  carries the wrap precisely so RCKs survive, design section 5). The
 *  adopted wrap is also persisted into the device key file. During a
 *  rotation window the wrap may still be sealed under the previous ACK:
 *  candidates are tried in fingerprint order (the meta/keyInfo ackFp
 *  first when the caller passes it, then current, then previous --
 *  Phase 4 slice R-1). */
export function bridgeAdoptRoomWrap(bridge: any, roomId: string, rckWrap: any, ackFpHint?: string | null): any {
  if (!roomId || typeof rckWrap !== "string" || !rckWrap) return null;
  const existing = bridge.roomKeyCache.get(roomId);
  if (existing) return existing;
  let rck: Buffer | null = null;
  let rckFp = "";
  for (const cand of bridge.accountAckCandidates(ackFpHint)) {
    rck = unwrapRoomKey(cand.ack, rckWrap);
    if (rck) {
      rckFp = cand.fp;
      break;
    }
  }
  if (!rck) return null;
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  // Adopting the relay wrap is the key_stale self-heal landing point
  // (Phase 4 gate A): the room has real key material again.
  bridge.clearRoomKeyStale(roomId);
  const key = bridge.deviceKey;
  if (key && key.filePath && (!key.roomKeys || key.roomKeys[roomId] !== rckWrap)) {
    storeRoomKeyInKeyFile(key, roomId, rckWrap);
  }
  return entry;
}

/** The room's live content key entry when bodies must be sealed for it:
 *  content ready, the room is the confirmed live room, and key material
 *  exists. A key-authenticated connection waits for confirmation. */
export function bridgeEncEntry(bridge: any, roomId: string | null): any {
  if (!roomId || bridge.confirmedRoom !== roomId || !bridge.contentReady()) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Create on demand: every caller of encEntry is a post-registration
  // send path, and a room with no known plaintext history must never
  // emit a plaintext body just because registration's roomPayload ran
  // before the ACK arrived. Rooms WITH known plaintext history are
  // excluded -- their key material is created by migration, not here.
  if (bridge.plainHistoryRooms.has(roomId)) return null;
  return bridge.ensureRoomKey(roomId);
}

/** Resolve an already stored room wrap before declaring anything.
 * Missing local room metadata is common after restoring an installation.
 * Creating a fresh key on the first registration would orphan history. */
export function bridgeConfirmKeyRoom(bridge: any, msg: any): boolean {
  const state = bridge.keyState;
  if (!state) return true;
  if (state.stage === "waiting" || state.roomId !== bridge.roomId || state.gen !== bridge.gen ||
      !bridge.contentReady() || !bridge.ackReportedFp) return false;
  const room = bridge.roomId;
  if (msg.enc === 1) {
    bridge.relayEncRooms.add(room);
    const wrap = msg.keyInfo?.rckWrap;
    if (bridge.roomKeyCache.get(room)?.rckWrap !== wrap) bridge.roomKeyCache.delete(room);
    const entry = wrap && bridge.adoptRoomWrap(room, wrap, msg.keyInfo?.ackFp);
    if (!entry || entry.ackFp !== msg.keyInfo?.ackFp || entry.rckWrap !== wrap ||
        (msg.keyPending === true && state.stage === "declare")) {
      state.stage = "stale";
      bridge.noteRoomKeyStale(room);
      return false;
    }
    if (msg.keyPending === true) {
      state.stage = "declare";
      bridge.plainHistoryRooms.delete(room);
      bridge.requestSync("confirm existing encryption", true);
      return false;
    }
    state.stage = "ready";
    state.active = { socket: bridge.ws, ack: bridge.ackReportedFp, key: new WeakRef(entry), access: bridge.shareGeneration || 0 };
    return true;
  }
  if (msg.historyIncomplete || !Number.isSafeInteger(msg.msgCount) || msg.msgCount < 0 || state.stage === "declare") {
    state.stage = "stale";
    log("Could not verify the room's encryption metadata. Keep this session local until it can be checked.");
    return false;
  }
  if (msg.msgCount || bridge.migrationPending?.roomId === room) {
    state.stage = "migrate";
    bridge.noteRoomCrypto(msg);
    return false;
  }
  // A second registration can declare a room key only for an empty
  // generation. Wait for its confirmation before sending any bodies.
  if (!bridge.ensureRoomKey(room)) {
    state.stage = "stale";
    return false;
  }
  state.stage = "declare";
  bridge.requestSync("initialize encryption", true);
  return false;
}

/** A pending migration owns snapshot delivery until the relay verifies it.
 *  Returning true prevents regular seed/append from replacing the old history. */
export function bridgeNoteRoomCrypto(bridge: any, msg: any): boolean {
  const room = bridge.roomId;
  if (!room) return false;
  // Recover a relay-carried wrap first (room meta / snapshot keyInfo shapes).
  const wrap =
    typeof msg.rckWrap === "string"
      ? msg.rckWrap
      : msg.meta && typeof msg.meta.rckWrap === "string"
        ? msg.meta.rckWrap
        : msg.keyInfo && typeof msg.keyInfo.rckWrap === "string"
          ? msg.keyInfo.rckWrap
          : "";
  if (wrap && !bridge.roomKeyCache.has(room)) {
    // The ackFp the meta/keyInfo names orders the dual-key candidates
    // (Phase 4 slice R-1): the wrap's own key is tried first.
    const ackFpHint =
      msg.keyInfo && typeof msg.keyInfo.ackFp === "string"
        ? msg.keyInfo.ackFp
        : msg.meta && typeof msg.meta.ackFp === "string"
          ? msg.meta.ackFp
          : typeof msg.ackFp === "string"
            ? msg.ackFp
            : null;
    if (bridge.adoptRoomWrap(room, wrap, ackFpHint)) log("Recovered room RCK from relay room meta (ackFp", bridge.roomKeyCache.get(room).ackFp + ")");
  }
  const relayEnc =
    msg.enc === 1 || msg.enc === true || (msg.meta && (msg.meta.enc === 1 || msg.meta.enc === true)) || !!wrap;
  // Gate A bookkeeping: an enc record at the relay is one of the two
  // wrap sources that forbid minting a fresh RCK for this room.
  if (relayEnc) {
    bridge.relayEncRooms.add(room);
    if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
      bridge.closeActiveShell("room_encrypted");
    }
  }
  const pending = bridge.migrationPending?.roomId === room;
  if (relayEnc) {
    // If the reply was lost, reconnect can see the committed generation.
    // Reconcile its real anchors normally instead of migrating it again.
    bridge.plainHistoryRooms.delete(room);
    if (pending) {
      bridge.migrationPending = null;
      bridge.migrationTrailerSent = false;
    }
    return false;
  }
  if (!bridge.contentReady()) return pending;
  if (Number(msg.msgCount) > 0 || pending) {
    if (!pending) bridge.roomKeyCache.delete(room);
    bridge.plainHistoryRooms.add(room);
    return bridge.maybeMigrateRoom(room, msg) || pending;
  }
  return false;
}

/** Offer the full local mirror as one verified replacement. No branch change
 *  occurs: a new epoch would reset the relay before the snapshot arrived.
 *  Defer during live writes and retry a failed offer on the next idle probe. */
export function bridgeMaybeMigrateRoom(bridge: any, room: string, info: any): boolean {
  if (room !== bridge.roomId) {
    // The relay binds one room per local socket, so a non-live room
    // cannot be seeded from this connection. It migrates when its own
    // session's pi next connects (design section 5 keeps it plaintext
    // and labelled until then).
    log("Room", room, "has plaintext history pending migration; it will migrate when that session's pi next connects");
    return false;
  }
  if (bridge.migrationPending?.roomId === room && bridge.migrationTrailerSent) return true;
  if (!bridge.contentReady()) {
    log("Room", room, "has plaintext history, but no ACK is held or relay did not declare crypto.content; skipping migration this round");
    return false;
  }
  if (bridge.busy || bridge.pendingDelta || bridge.pendingTools.size || bridge.pendingDeliveries.length) {
    if (bridge.busy) deferMigration(bridge);
    log("Room", room, "has plaintext history pending migration, but live writes are in flight; skipping this round (idle registration/probe will retry)");
    return false;
  }
  if (info?.migrationBlocked || !info?.migrationSource) {
    historyNotice(bridge, "source");
    return true;
  }
  const source: MigrationSource = { ids: [] };
  const L = bridge.mirror(source);
  if (!L?.length) {
    log("Room", room, "migration deferred: no local history available");
    return true; // Never replace a nonempty generation with an empty mirror.
  }
  // Prove the source is represented in the active branch before
  // proposing any replacement. Matching counts alone are insufficient.
  if (!info || info.room !== room || info.historyIncomplete || info.enc ||
      typeof info.rev !== "string" || !/^[0-9a-f]{12}$/.test(info.rev) ||
      !Number.isSafeInteger(info.msgCount) || info.msgCount < 1 || info.msgCount > L.length ||
      typeof info.lastHash !== "string" || typeof info.firstHash !== "string" ||
      !Array.isArray(info.tailHashes) || !info.tailHashes.length ||
      info.tailHashes.length > Math.min(8, info.msgCount) || info.tailHashes.at(-1) !== info.lastHash ||
      info.tailHashes.some((h: unknown) => typeof h !== "string" || !h)) {
    historyNotice(bridge, "conflict");
    return true;
  }
  const anchor = bridge.alignTail(L, info, (m: any) => historyAnchor(m));
  if (anchor < 0) {
    historyNotice(bridge, "conflict");
    return true;
  }
  const entry = bridge.ensureRoomKey(room);
  if (!entry) {
    log("Room", room, "migration skipped: no ACK available to create room key");
    return false;
  }
  if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  prepareMigration(bridge, entry, L, source, info, anchor + 1 - info.msgCount);
  return true;
}

/** An ACK arrived (or changed) mid-connection: refresh cached room key
 *  wraps under the current ACK for rooms not yet registered as encrypted
 *  on the relay (relay Gate B forbids changing an existing enc room's
 *  ackFp via a plain room_register), then give a still-plain live room its
 *  chance to turn enc (empty room: re-register with meta; room with
 *  relay-side plaintext history: try migration, idle-gated inside). */
export function bridgeMaybeContentBecameReady(bridge: any) {
  const ack = bridge.accountAck();
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  const key = bridge.deviceKey;
  for (const [roomId, entry] of bridge.roomKeyCache) {
    if (entry.ackFp !== fp) {
      if (bridge.relayEncRooms.has(roomId)) {
        log("Room", roomId, "is already registered as encrypted on relay (ackFp", entry.ackFp + "); keeping existing rckWrap without rewriting registration meta for new ACK");
        continue;
      }
      const wrapped = wrapRoomKey(ack, entry.rck);
      if (!wrapped) {
        log("Warning: failed to re-wrap rckWrap for room", roomId, "under new ACK; keeping existing wrap");
        continue;
      }
      entry.rckWrap = wrapped;
      entry.ackFp = fp;
      if (key && key.filePath) storeRoomKeyInKeyFile(key, roomId, wrapped);
      log("Re-wrapped rckWrap for room", roomId, "under new ACK (ackFp", fp + ")");
    }
  }
  if (bridge.roomId && bridge.isRoomEncrypted(bridge.roomId) && bridge.activeShell && bridge.activeShell.roomId === bridge.roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.roomId || bridge.confirmedRoom !== bridge.roomId || !bridge.contentReady()) return;
  if (bridge.plainHistoryRooms.has(bridge.roomId)) {
    bridge.requestSync("recheck original history");
    return;
  }
  if (!bridge.roomKeyCache.has(bridge.roomId)) bridge.requestSync("content-ready", true);
}

/** Never let a coincidentally identical terminal input retire another
 * viewer's echo. Only uncorrelated echoes allow a text fallback. */
export function bridgeConsumeRemoteEcho(bridge: any, userMessage: any, cid?: string): string | null {
  if (!bridge.pendingRemoteEchoes.length) return null;
  const userText = cid ? "" : msgText(userMessage);
  const i = bridge.pendingRemoteEchoes.findIndex((p) => cid ? p.cid === cid : !p.cid && remoteEchoMatchesText(p.text, userText));
  if (i < 0) return null;
  const hit = bridge.pendingRemoteEchoes.splice(i, 1)[0];
  return hit && typeof hit.h === "string" ? hit.h : null;
}

// A 12-byte nonce and 16-byte authentication tag are included in the
// base64 ceiling. Measure serialized UTF-8, including JSON escaping.
const SEALED_STATE_BYTES = Math.floor(PROTOCOL.limits.sealedQueueCtMax / 4) * 3 - 28;

function encryptedQueueFrame(rck: Buffer, room: string, event: any) {
  const { type, rev } = event;
  if (!Number.isSafeInteger(rev) || rev < 0 || !Array.isArray(event.items)) return null;
  // A long item stays editable by id and version. Never drop a later
  // entry to make a previous preview fit. The full-text command still
  // reads the original object in memory.
  let items = event.items.map((item: any) => ({
    ...item,
    images: Array.isArray(item.images) ? item.images.slice(0, 16).map((img: any) => ({
      mimeType: String(img.mimeType || "").slice(0, 100), bytes: img.bytes,
    })) : [],
    ...(item.error && { error: "Message was not injected", code: remoteErrorCode(item) }),
  }));
  let length = 4000;
  for (;;) {
    const text = JSON.stringify({ type, room, rev, items });
    if (Buffer.byteLength(text) <= SEALED_STATE_BYTES) return { type, enc: 1, rev, ct: encryptTextCt(rck, text) };
    if (!length) return null;
    length = Math.floor(length / 2);
    items = items.map((item: any) => {
      if (typeof item.text !== "string" || item.text.length <= length) return item;
      return {
        ...item, text: item.text.slice(0, length).replace(/[\uD800-\uDBFF]$/, ""),
        truncated: true, textLen: item.textLen ?? item.text.length,
      };
    });
  }
}

function encryptedStatusFrame(rck: Buffer, room: string, event: any) {
  const { type, at, tap, switches, statuses, widgets, title, working } = event;
  let text = JSON.stringify({ type, room, statuses: statuses || {}, widgets: widgets || [], title: title ?? null, working: working ?? null });
  if (Buffer.byteLength(text) > SEALED_STATE_BYTES) {
    text = JSON.stringify({ type, room, statuses: {}, widgets: [], title: null, working: null, truncated: true });
  }
  return { type, at, tap, switches, statuses: {}, widgets: [], textEnc: { enc: 1, ct: encryptTextCt(rck, text) } };
}

function eventCounters(event: any, fields: string[]) {
  const out: any = {};
  for (const k of fields) {
    if (Number.isFinite(event[k]) || typeof event[k] === "boolean") out[k] = event[k];
  }
  return out;
}

/** Private tool data frequently lives outside {type:"text"} blocks, in
 * images, provider-specific fields or error details. Seal each whole
 * payload. Only routing and compact terminal metadata remain visible. */
function encryptedToolFrame(rck: Buffer, event: any) {
  const { type, toolCallId, toolName, parentToolCallId } = event;
  const out: any = { type, toolCallId, toolName, parentToolCallId,
    ...eventCounters(event, ["isError", "exit_code", "wall_time_seconds"]) };
  if (event.termStatus === "timeout" || event.termStatus === "aborted") out.termStatus = event.termStatus;
  let budget = Number(PROTOCOL.limits.roomCommandBytes);
  const envelope = (value: any) => {
    let payload = shrinkImagesWithBudget(value);
    if (!fitsHistoryBody(payload, budget)) {
      out.omitted = true;
      payload = value === event.args ? {} : { content: [{ type: "text", text: "…" }], truncated: true };
    }
    const json = JSON.stringify(payload);
    budget -= Buffer.byteLength(json);
    return { enc: 1, ct: encryptTextCt(rck, json) };
  };
  if (event.args && typeof event.args === "object" && !Array.isArray(event.args)) out.args = envelope(event.args);
  if (type === "tool_execution_start") return out;
  const field = type === "tool_execution_update" ? "partialResult" : "result";
  const value = event[field];
  if (typeof value === "string") out[field] = envelope({ content: [{ type: "text", text: value }] });
  else if (value && typeof value === "object") {
    if (Array.isArray(value)) out[field] = envelope({ content: value });
    else {
      // Keep the same projection for tool-private details as before.
      const { details, ...result } = value;
      out[field] = envelope(result);
    }
  }
  return out;
}

/** Seal or strip body-carrying events for the confirmed room. An
 * authoritative message_end supplies all final content. Streaming
 * metadata must never contain the provider's full message or error. */
export function bridgeEncryptEventForRoom(bridge: any, ev: any): any {
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !ev || typeof ev.type !== "string") return ev;
  const rck: Buffer = entry.rck;
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!ev.message || typeof ev.message !== "object") return null;
      const env = sealBody(rck, historyMessage(ev.message));
      if (ev.type === "message_end" && ev.message.role === "user") {
        const cid = validCid(ev.cid);
        const echoH = bridge.consumeRemoteEcho(ev.message, cid);
        if (echoH) env.echoH = echoH;
        if (cid) {
          // Bind the receipt to the exact live ciphertext, separately
          // from the durable Pi body and its stable alignment hash.
          const bodyHash = crypto.createHash("sha256").update(env.ct, "ascii").digest("hex");
          const payload = JSON.stringify({ type: "message.delivery", room: bridge.roomId, cid, bodyHash });
          if (Buffer.byteLength(payload) > PROTOCOL.limits.messageDeliveryBytes) return null;
          const ct = encryptTextCt(rck, payload);
          if (ct.length > PROTOCOL.limits.messageDeliveryCtMax) return null;
          return { type: ev.type, message: env, cid, delivery: { enc: 1, ct } };
        }
      }
      return { type: ev.type, message: env };
    }
    case "message_update": {
      const out: any = { type: ev.type };
      if (ev.stopped === true) out.stopped = true;
      if (ev.usage && typeof ev.usage === "object") {
        out.usage = eventCounters(ev.usage, ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]);
        if (ev.usage.cost) out.usage.cost = eventCounters(ev.usage.cost, ["input", "output", "cacheRead", "cacheWrite", "total"]);
      }
      const a = ev.assistantMessageEvent;
      if (a && typeof a.type === "string") {
        const next: any = { type: a.type };
        if (Number.isSafeInteger(a.contentIndex)) next.contentIndex = a.contentIndex;
        if (typeof a.id === "string") next.id = a.id;
        if (typeof a.toolCallId === "string") next.toolCallId = a.toolCallId;
        if (typeof a.toolName === "string") next.toolName = a.toolName;
        if (["stop", "length", "toolUse", "aborted", "error"].includes(a.reason)) next.reason = a.reason;
        if ((a.type === "text_delta" || a.type === "thinking_delta") && typeof a.delta === "string") {
          next.delta = encryptTextCt(rck, a.delta);
          next.enc = 1;
        } else {
          const text = a.type === "toolcall_end" && a.toolCall && typeof a.toolCall === "object"
            ? JSON.stringify(a.toolCall)
            : typeof a.delta === "string" ? a.delta : a.content;
          if (typeof text === "string") {
            next.ct = encryptTextCt(rck, text);
            next.enc = 1;
          }
        }
        out.assistantMessageEvent = next;
      }
      if (ev.message && typeof ev.message === "object") out.message = sealBody(rck, historyMessage(ev.message));
      return out;
    }
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return encryptedToolFrame(rck, ev);
    case "tool_call": {
      const out: any = { type: "tool_call" };
      if (ev.toolCallId !== undefined) out.toolCallId = ev.toolCallId;
      if (ev.toolName !== undefined) out.toolName = ev.toolName;
      return out;
    }
    case "bash_execution_update": {
      const delta = typeof ev.delta === "string" ? ev.delta : ev.output;
      if (typeof delta !== "string") return null;
      const text = delta.length * 3 > PROTOCOL.limits.roomCommandBytes && Buffer.byteLength(delta) > PROTOCOL.limits.roomCommandBytes ? historyExcerpt(delta) : delta;
      return { type: ev.type, id: ev.id, enc: 1, delta: encryptTextCt(rck, text) };
    }
    case "user_bash":
      return { type: "user_bash", enc: 1 };
    case "before_agent_start":
      return { type: ev.type, ...eventCounters(ev, ["systemPromptChars"]) };
    case "turn_start":
    case "turn_end":
    case "agent_start":
    case "agent_before_settle":
    case "agent_end":
    case "agent_settled":
      return { type: ev.type, ...eventCounters(ev, ["turnIndex", "messageCount", "timestamp", "willRetry", "aborted", "stopped"]) };
    case "session_tree":
      return { type: ev.type, fromExtension: ev.fromExtension === true };
    case "auto_retry_start":
    case "auto_retry_end":
    case "summarization_retry_scheduled":
    case "summarization_retry_attempt_start":
    case "summarization_retry_finished":
      return { type: ev.type, ...eventCounters(ev, ["attempt", "maxAttempts", "delayMs", "success", "aborted"]) };
    case "session_compact_failed":
    case "extension_error":
    case "mcp_servers_change":
    case "cache_warming_decision":
      return { type: ev.type };
    case "agent_state":
      return { type: ev.type, agents: [] };
    case "ext_status":
      return encryptedStatusFrame(rck, bridge.roomId, ev);
    case "entry_appended":
    case "queue_update":
    case "provider_stream_event":
      return null;
    case "shell_output":
      return ev.enc === 1 && typeof ev.ct === "string" && ev.data === undefined ? ev : null;
    case "task_list_state": {
      // Task titles, activeForm and tool-provided IDs may contain private
      // prompt content. Only expose ordinal numbers and coarse state.
      if (!Array.isArray(ev.tasks)) return null;
      const tasks = ev.tasks.map((task: any, index: number) => ({
        id: String(index + 1), content: `Task ${index + 1}`,
        status: task?.status === "completed" || task?.status === "in_progress" ? task.status : "pending",
      }));
      return { type: "task_list_state", tasks, redacted: true };
    }
    case "remote_queue_state":
      return encryptedQueueFrame(rck, bridge.roomId, ev);
    case "session_before_compact":
    case "compaction_start":
    case "compaction_end": {
      const out: any = { type: ev.type, ...eventCounters(ev, ["aborted", "willRetry", "tokensBefore", "estimatedTokensAfter"]) };
      if (["manual", "threshold", "overflow"].includes(ev.reason)) out.reason = ev.reason;
      if (ev.errorMessage) out.errorMessage = "Compaction failed";
      if (ev.result && typeof ev.result === "object") {
        const safeRes: any = {};
        if (typeof ev.result.tokensBefore === "number" && Number.isFinite(ev.result.tokensBefore)) {
          safeRes.tokensBefore = ev.result.tokensBefore;
        }
        if (typeof ev.result.estimatedTokensAfter === "number" && Number.isFinite(ev.result.estimatedTokensAfter)) {
          safeRes.estimatedTokensAfter = ev.result.estimatedTokensAfter;
        }
        if (Object.keys(safeRes).length) out.result = safeRes;
      }
      return out;
    }
    case "session_compact": {
      const out: any = { type: "session_compact" };
      if (ev.fromExtension !== undefined) out.fromExtension = !!ev.fromExtension;
      if (["manual", "threshold", "overflow"].includes(ev.reason)) out.reason = ev.reason;
      return out;
    }
    case "dialog_close": {
      const { note, ...close } = ev;
      return close;
    }
    case "remote_message_failed":
      return {
        type: ev.type, enc: 1, code: remoteErrorCode(ev), cid: validCid(ev.cid), at: ev.at,
        h: typeof ev.h === "string" && /^[a-f0-9]{64}$/.test(ev.h) ? ev.h : undefined,
      };
    case "remote_message": {
      const out: any = { type: ev.type, enc: 1, cid: validCid(ev.cid), at: ev.at };
      if (ev.enc === 1 && typeof ev.ct === "string" && typeof ev.h === "string") return { ...out, ct: ev.ct, h: ev.h };
      if (typeof ev.text !== "string") return null;
      return { ...out, ct: encryptTextCt(rck, ev.text), h: remoteHashOf(rck, ev.text) };
    }
    default:
      return ev;
  }
}

export function bridgeIsRoomEncrypted(bridge: any, roomId: string | null): boolean {
  if (!roomId) return false;
  return !!(bridge.encEntry(roomId) || bridge.relayEncRooms.has(roomId) || bridge.keyStaleRooms.has(roomId));
}
