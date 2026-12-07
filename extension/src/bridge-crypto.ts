import * as crypto from "node:crypto";
import { hasDeviceTokenOf } from "./constants";
import { deviceIdentity, log } from "./diag";
import { msgText } from "./event-projection";
import { canonicalJsonOf, contentKeyCandidates, contentKeyFingerprint, encryptTextBlocksDeep, encryptTextCt, heldContentKey, installContentKeyInKeyFile, remoteEchoMatchesText, remoteHashOf, sealBody, shrinkImagesWithBudget, storeRoomKeyInKeyFile, unwrapAckGrant, unwrapRoomKey, wrapAckGrant, wrapRoomKey } from "./crypto";

export function bridgeApplyRelayCaps(bridge: any, msg: any) {
  if (!Array.isArray(msg.caps)) {
    bridge.relayCaps = null;
    bridge.relayAuth = null;
    return;
  }
  bridge.relayCaps = new Set(msg.caps.map((c: any) => String(c)));
  bridge.relayAuth = typeof msg.auth === "string" ? msg.auth : null;
  // 能力明说了就不用再猜：sync.v3 → 直接走轻量 sync；没有 room.label 就一直用整包 room_register 改名
  if (bridge.relayCaps.has("sync.v3")) bridge.relayV3 = true;
  bridge.noRoomLabel = !bridge.relayCaps.has("room.label");
  if (bridge.relayAuth === "legacy" && hasDeviceTokenOf(process.env)) log("relay 没接受设备令牌，按共享令牌登录了（检查 PI_REMOTE_DEVICE_ID / PI_REMOTE_DEVICE_TOKEN）");
}

/** 钥鉴权成功后的 ACK 自持对账（加密阶段 1，§3.2）：已持有 → 记 ackFp 并与
 *  auth_result.ackFp 对账（不一致只告警，key_mismatch 的正式警告帧归 relay）；
 *  未持有 → 每条连接至多发一次 content_key_request，等在线持钥端经 grant 交付。
 *  本阶段 ACK 只自持不用（正文加密在阶段 3），但持有状态必须日志可查。 */
export function bridgeNoteKeyAuthed(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (ack) {
    const fp = contentKeyFingerprint(ack);
    log("钥鉴权成功，本账号 ACK 已持有（ackFp " + fp + "）");
    if (typeof msg.ackFp === "string" && msg.ackFp && msg.ackFp !== fp) {
      log("警告：relay 侧 ackFp（" + msg.ackFp + "）与本机 ACK 指纹（" + fp + "）不一致，各端内容钥可能已分叉，需重新交付或轮换");
    }
    bridge.reportAckFp();
    return;
  }
  if (bridge.ackRequestSent) return;
  bridge.ackRequestSent = true;
  log("钥鉴权成功，本账号尚无 ACK，已发 content_key_request 等待在线持钥端交付");
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
}

/** Report the held ACK's fingerprint to the relay (ack_report frame, design
 *  section 3.5): the relay reconciles fingerprints across the account's keyed
 *  ends and warns every reporting end with key_mismatch on divergence, but
 *  never sees the ACK itself -- only the 16-hex fingerprint is sent.
 *  Emission rules: key-authed connections only (the relay drops reports from
 *  token connections), only while an ACK is actually held, and at most once
 *  per fingerprint per connection -- a mid-connection ACK change (a grant
 *  replacing the held key) reports the new fingerprint again. */
export function bridgeReportAckFp(bridge: any) {
  const key = bridge.deviceKey;
  if (!key || bridge.relayAuth !== "key") return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  if (bridge.ackReportedFp === fp) return;
  bridge.ackReportedFp = fp;
  bridge.send({ type: "ack_report", ackFp: fp }, { essential: true });
  log("已向 relay 上报本账号 ACK 指纹（ackFp " + fp + "），供各端内容钥对账");
}

/** 收到 ACK 交付（content_key_grant）：只收指名给本机指纹的；交付方指纹与 box 公钥
 *  随帧带来（from / fromBoxPub，relay 转发时盖戳），缺一即无法解包、丢弃并记日志。
 *  解出后按 R-1 双钥安装规则存回钥文件（installContentKeyInKeyFile）：旧式交付覆盖
 *  现钥槽但被覆盖的钥降入旧钥槽；purpose:"rotation" 的交付只在 supersedes 命中
 *  本机现钥时才切换，未命中只暂存旧槽并上报分歧。写失败时钥只留内存并告警。 */
export function bridgeAcceptContentKeyGrant(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  if (typeof msg.to === "string" && msg.to && msg.to !== key.keyFp) {
    log("收到指名给其他设备（to " + msg.to + "）的 content_key_grant，已忽略");
    return;
  }
  const granterFp = typeof msg.from === "string" ? msg.from : "";
  const granterBoxPub = typeof msg.fromBoxPub === "string"
    ? msg.fromBoxPub
    : typeof msg.boxPub === "string"
      ? msg.boxPub
      : msg.from && typeof msg.from === "object" && typeof msg.from.boxPub === "string"
        ? msg.from.boxPub
        : "";
  if (!granterFp || !granterBoxPub) {
    log("content_key_grant 缺交付方指纹或 box 公钥，无法解包，已丢弃");
    return;
  }
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = unwrapAckGrant(key, accountId, msg, granterFp, granterBoxPub);
  if (!ack) {
    log("content_key_grant 解包失败（账号/指纹上下文对不上或密文被篡改），已丢弃");
    return;
  }
  const heldBefore = heldContentKey(key, accountId);
  const heldBeforeFp = heldBefore ? contentKeyFingerprint(heldBefore) : null;
  const install = installContentKeyInKeyFile(key, accountId, ack, {
    purpose: typeof msg.purpose === "string" ? msg.purpose : null,
    supersedes: typeof msg.supersedes === "string" ? msg.supersedes : null,
  });
  if (install.action === "stash") {
    // A rotation grant that does not supersede the locally held key:
    // the current slot stays untouched, the incoming key is parked in
    // the previous slot, and the divergence goes through the existing
    // key_mismatch presentation for manual resolution (design 1.3).
    bridge.noteKeyMismatch(
      "收到轮换交付（ackFp " + install.fp + "，supersedes " + (typeof msg.supersedes === "string" && msg.supersedes ? msg.supersedes : "（缺失）") +
        "）与本机现钥（ackFp " + String(heldBeforeFp) + "）对不上：未切换现钥，新钥仅暂存入旧钥槽" +
        (install.saved ? "" : "；且钥文件写回失败，暂存只在本进程内存中"),
    );
  } else if (install.action === "noop") {
    log("收到本账号 ACK 交付（ackFp " + install.fp + "），与本机现钥相同，无需变更");
  } else {
    log(
      "已收到本账号 ACK（ackFp " + install.fp + "）" +
        (install.demotedFp ? "，被覆盖的旧钥（ackFp " + install.demotedFp + "）已降入旧钥槽" : "") +
        (install.saved ? "并存入钥文件" : "；警告：钥文件写回失败，ACK 只在本进程内存中持有，重启后需重新交付"),
    );
  }
  // A grant is the one mid-connection event that can create or replace the
  // held ACK: (re)report its fingerprint so relay-side reconciliation tracks
  // this end's current copy. reportAckFp itself no-ops unless this
  // connection is key-authed, and dedupes an unchanged fingerprint.
  bridge.reportAckFp();
  // Phase 3: a freshly arrived ACK may be the last missing leg for
  // content encryption (re-wrap cached room keys under it, offer room
  // meta for an empty room, or kick off a deferred migration).
  try { bridge.maybeContentBecameReady(); } catch {}
}

/** Answer a content_key_request (Phase 2, design sections 3.2/7): when this
 *  device holds the account ACK, wrap it for the requester and return it as a
 *  content_key_grant via the relay. The relay stamps from/fromBoxPub from the
 *  roster when it forwards a request, so the frame already carries the
 *  requester's fingerprint and box public key (the requester may be another
 *  device or a viewer -- the handling is identical). Requests for a different
 *  account, malformed frames, self-requests, and requests we cannot serve
 *  because no ACK is held stay unanswered: silence on the wire, never a
 *  partial or wrong grant. */
export function bridgeAnswerContentKeyRequest(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  if (typeof msg.accountId !== "string" || msg.accountId !== accountId) {
    log("收到 content_key_request 但 accountId 对不上（帧：" + String(msg.accountId || "") + "，本机：" + accountId + "），已忽略");
    return;
  }
  const requesterFp = typeof msg.from === "string" ? msg.from : "";
  const requesterBoxPub = typeof msg.fromBoxPub === "string" ? msg.fromBoxPub : "";
  if (!/^[0-9a-f]{16}$/.test(requesterFp) || !requesterBoxPub || requesterFp === key.keyFp) {
    log("content_key_request 缺合法的请求方指纹/box 公钥（或指名本机自己），已忽略");
    return;
  }
  const ack = heldContentKey(key, accountId);
  if (!ack) {
    log("收到 " + requesterFp + " 的 content_key_request，但本机未持有本账号 ACK，无法交付（不作答）");
    return;
  }
  const ackFp = contentKeyFingerprint(ack);
  if (bridge.ackGrantsAnswered.get(requesterFp) === ackFp) return;
  const grant = wrapAckGrant(key, accountId, ack, requesterFp, requesterBoxPub);
  if (!grant) {
    log("为 " + requesterFp + " 包裹 ACK 失败（请求方 box 公钥不可用），未交付");
    return;
  }
  bridge.send({ type: "content_key_grant", to: grant.to, nonce: grant.nonce, ct: grant.ct }, { essential: true });
  bridge.ackGrantsAnswered.set(requesterFp, ackFp);
  log("已应答 " + requesterFp + " 的 content_key_request，ACK 已包裹交付（ackFp " + ackFp + "）");
}

/** React to a key_mismatch warning (design section 3.5): the relay found this
 *  account's content-key fingerprints diverging across its ends. Surface it
 *  as a loud log warning and stop there -- this phase never rotates, replaces,
 *  or deletes keys on its own; recovery is a fresh grant delivery from a
 *  trusted end or a deliberate ACK rotation by the user. */
export function bridgeNoteKeyMismatch(bridge: any, detail: string) {
  log(
    "警告 key_mismatch：relay 报告本账号各端内容钥指纹不一致" +
      (detail ? "（" + detail + "）" : "") +
      "；本机未自动改动任何钥，请从可信端重新交付 ACK，或由用户执行 ACK 轮换",
  );
}

/* ---------------- Phase 3: room content keys + migration (design sections 4.1 / 5) ---------------- */

/** The ACK this bridge currently holds for its account (32 bytes) or null. */
export function bridgeAccountAck(bridge: any): Buffer | null {
  if (!bridge.deviceKey) return null;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  return heldContentKey(bridge.deviceKey, accountId);
}

/** Dual-key candidates for opening wraps (Phase 4 slice R-1): the
 *  account's held ACKs ordered for a room whose meta/keyInfo names
 *  ackFpHint (exact fingerprint first, then the current slot, then the
 *  previous slot). Empty when this bridge holds no usable ACK. */
export function bridgeAccountAckCandidates(bridge: any, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  if (!bridge.deviceKey) return [];
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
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
  let rckWrap = "";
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
      log("房间", roomId, "本地保存的 rckWrap 无法用当前 ACK 解开（ACK 可能已轮换或被覆盖）");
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
      log("警告：房间", roomId, "的 rckWrap 写回钥文件失败，RCK 只在本进程内存中持有，重启后需靠 relay 房间 meta 恢复");
    }
  }
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  bridge.clearRoomKeyStale(roomId);
  return entry;
}

/** Phase 4 gate A: put a room into key_stale state. The transition is
 *  logged loudly exactly once per episode; while stale, body sends for
 *  the room stop (sendEvent / pushSnapshot enforce it). The current
 *  content key is requested through the existing content_key_request
 *  path -- one request per room per connection -- because the self-heal
 *  for a stale room is a holder answering with the consensus ACK, after
 *  which the room's relay wrap opens again (adoptRoomWrap) and the room
 *  leaves this state via clearRoomKeyStale. */
export function bridgeNoteRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.has(roomId)) {
    bridge.keyStaleRooms.add(roomId);
    log("错误：房间", roomId, "已有内容钥包裹（本机钥文件或 relay 房间 meta），但当前 ACK 解不开——已进入 key_stale 状态：停止发送正文，且禁止重新生成房间钥（造钥并改声明会让该房全部加密历史永久不可解）；将向在线持钥端索取当前内容钥");
  }
  if (bridge.activeShell && bridge.activeShell.roomId === roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.deviceKey || !bridge.authed || bridge.staleKeyRequestsSent.has(roomId)) return;
  bridge.staleKeyRequestsSent.add(roomId);
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
  log("房间", roomId, "处于 key_stale，已发 content_key_request 向在线持钥端索取当前内容钥");
}

/** A room leaves key_stale once real key material for it is in hand
 *  (key-file wrap recovered, or the relay wrap adopted). */
export function bridgeClearRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.delete(roomId)) return;
  bridge.staleKeyRequestsSent.delete(roomId);
  log("房间", roomId, "已取得可用房间钥，退出 key_stale 状态");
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
 *  exists. Any other state sends plaintext exactly as before Phase 3. */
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

/** Room crypto bookkeeping on room_registered. Returns true when it
 *  started a migration (the caller then skips the normal syncSnapshot:
 *  bumpEpoch already queued a fresh registration whose reply drives the
 *  encrypted seed). */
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
    if (bridge.adoptRoomWrap(room, wrap, ackFpHint)) log("已从 relay 房间 meta 恢复本房 RCK（ackFp", bridge.roomKeyCache.get(room).ackFp + "）");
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
  const n = Number(msg.msgCount) || 0;
  if (relayEnc) {
    bridge.plainHistoryRooms.delete(room);
    return false;
  }
  if (!bridge.contentReady()) return false;
  if (n > 0) {
    // The relay holds plaintext history for this room. Any key material
    // created speculatively at register time must NOT seal live traffic
    // into the plaintext generation: drop it (its wrap persists in the
    // key file, and migration re-adopts the very same RCK for the
    // encrypted generation it seeds).
    bridge.roomKeyCache.delete(room);
    bridge.plainHistoryRooms.add(room);
    return bridge.maybeMigrateRoom(room);
  }
  // n === 0 with a pending migration: the relay now holds (part of) the
  // encrypted generation. Once its count reaches the migrated count,
  // re-offer the verification trailer once per connection via a full
  // snapshot (seedOrMerge makes the duplicate content a no-op).
  if (bridge.migrationPending && bridge.migrationPending.roomId === room && !bridge.migrationTrailerSent) {
    if (n === bridge.migrationPending.msgCount) {
      log("迁移校验重提：relay 加密世代条数已与迁移账目一致（", n, "条），重发带校验尾的快照");
      bridge.pushSnapshot("migration-verify");
      return true;
    }
  }
  return false;
}

/** Migrate the live room's plaintext history to an encrypted generation
 *  (design section 5): seal the full local mirror, seed it as a new
 *  generation through the existing epoch/seedOrMerge channel, and attach
 *  the verification trailer (msgCount + lastHash, where lastHash is the
 *  last record's h). The relay deletes the plaintext generation only
 *  after its own verification passes. Refuses to run while the room has
 *  live write traffic -- mixing a generation swap with a live stream
 *  would interleave plaintext and encrypted records. Re-entrant: an
 *  interrupted migration simply re-runs on the next idle registration. */
export function bridgeMaybeMigrateRoom(bridge: any, room: string): boolean {
  if (room !== bridge.roomId) {
    // The relay binds one room per local socket, so a non-live room
    // cannot be seeded from this connection. It migrates when its own
    // session's pi next connects (design section 5 keeps it plaintext
    // and labelled until then).
    log("房间", room, "有明文存量待迁移，将在该会话的 pi 下次连接时迁移");
    return false;
  }
  if (bridge.migrationPending && bridge.migrationPending.roomId === room) return false;
  if (!bridge.contentReady()) {
    log("房间", room, "有明文存量，但当前未持有 ACK 或 relay 未声明 crypto.content，本轮不迁移");
    return false;
  }
  if (bridge.busy || bridge.pendingDelta || bridge.pendingTools.size || bridge.pendingDeliveries.length) {
    log("房间", room, "有明文存量待迁移，但当前有实时写入在飞，本轮跳过（空闲后的注册/探测会重试）");
    return false;
  }
  const L = bridge.mirror();
  if (!L) {
    log("房间", room, "迁移跳过：本机镜像不可用");
    return false;
  }
  const entry = bridge.ensureRoomKey(room);
  if (!entry) {
    log("房间", room, "迁移跳过：无 ACK 可生成房间钥");
    return false;
  }
  const envs = L.map((m) => sealBody(entry.rck, shrinkImagesWithBudget(m)));
  const lastHash = envs.length ? envs[envs.length - 1].h : "";
  bridge.migrationPending = { roomId: room, msgCount: envs.length, lastHash };
  bridge.migrationTrailerSent = false;
  if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  log(
    "开始迁移房间", room, "的明文存量：", envs.length,
    "条将加密为新世代（msgCount " + envs.length + "，lastHash " + lastHash + "），relay 校验通过前保留明文世代",
  );
  bridge.bumpEpoch("crypto-migration");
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
        log("房间", roomId, "已在 relay 登记为加密房间（ackFp", entry.ackFp + "），保留既有 rckWrap，不随新 ACK 改写注册声明");
        continue;
      }
      const wrapped = wrapRoomKey(ack, entry.rck);
      if (!wrapped) {
        log("警告：房间", roomId, "的 rckWrap 按新 ACK 重新包裹失败，保留既有包裹");
        continue;
      }
      entry.rckWrap = wrapped;
      entry.ackFp = fp;
      if (key && key.filePath) storeRoomKeyInKeyFile(key, roomId, wrapped);
      log("房间", roomId, "的 rckWrap 已按新 ACK 重新包裹（ackFp", fp + "）");
    }
  }
  if (bridge.roomId && bridge.isRoomEncrypted(bridge.roomId) && bridge.activeShell && bridge.activeShell.roomId === bridge.roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.roomId || bridge.confirmedRoom !== bridge.roomId || !bridge.contentReady()) return;
  if (bridge.plainHistoryRooms.has(bridge.roomId)) {
    bridge.maybeMigrateRoom(bridge.roomId);
    return;
  }
  if (!bridge.roomKeyCache.has(bridge.roomId)) bridge.requestSync("content-ready", true);
}

/** FIFO-match a superseding user message against echoes sent for this
 *  room and return the echo's h (for the envelope's echoH), consuming the
 *  echo entry. Mirrors the relay's plaintext rule exactly: earliest
 *  unmatched echo whose text remoteEchoMatches the user text. */
export function bridgeConsumeRemoteEcho(bridge: any, userMessage: any): string | null {
  if (!bridge.pendingRemoteEchoes.length) return null;
  const userText = msgText(userMessage);
  const i = bridge.pendingRemoteEchoes.findIndex((p) => remoteEchoMatchesText(p.text, userText));
  if (i < 0) return null;
  const hit = bridge.pendingRemoteEchoes.splice(i, 1)[0];
  return hit && typeof hit.h === "string" ? hit.h : null;
}

/** Seal or strip body-carrying outgoing events for the live enc room.
 *  Returns null to suppress events whose entire payload is plaintext body
 *  that has no enc wire representation. Metadata-only events (agent_start,
 *  agent_end, agent_settled, turn_start, dialog_open/dialog_close,
 *  ext_status, ext_notify, etc.) pass through by design (tier b / b+). */
export function bridgeEncryptEventForRoom(bridge: any, ev: any): any {
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !ev || typeof ev.type !== "string") return ev;
  const rck: Buffer = entry.rck;
  const sealObjEnvelope = (obj: any) => ({
    enc: 1,
    ct: encryptTextCt(rck, canonicalJsonOf(shrinkImagesWithBudget(obj))),
  });
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!ev.message || typeof ev.message !== "object") return ev;
      const shrunk = shrinkImagesWithBudget(ev.message);
      const env = sealBody(rck, shrunk);
      if (ev.type === "message_end" && shrunk && shrunk.role === "user") {
        const echoH = bridge.consumeRemoteEcho(shrunk);
        if (echoH) env.echoH = echoH;
      }
      return { ...ev, message: env };
    }
    case "message_update": {
      const a = ev.assistantMessageEvent;
      let out = ev;
      if (a && typeof a === "object") {
        const nextA: any = { ...a };
        delete nextA.partial;
        if ((a.type === "text_delta" || a.type === "thinking_delta") && typeof a.delta === "string") {
          nextA.delta = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if ((a.type === "text_end" || a.type === "thinking_end") && typeof a.content === "string") {
          delete nextA.content;
          nextA.ct = encryptTextCt(rck, a.content);
          nextA.enc = 1;
        } else if (a.type === "toolcall_delta" && typeof a.delta === "string") {
          delete nextA.delta;
          nextA.ct = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if (a.type === "toolcall_end" && a.toolCall && typeof a.toolCall === "object") {
          delete nextA.toolCall;
          nextA.ct = encryptTextCt(rck, JSON.stringify(a.toolCall));
          nextA.enc = 1;
        } else {
          if (typeof nextA.delta === "string") {
            nextA.ct = encryptTextCt(rck, nextA.delta);
            nextA.enc = 1;
            delete nextA.delta;
          } else if (typeof nextA.content === "string") {
            nextA.ct = encryptTextCt(rck, nextA.content);
            nextA.enc = 1;
            delete nextA.content;
          }
          if (nextA.toolCall !== undefined) delete nextA.toolCall;
        }
        out = { ...out, assistantMessageEvent: nextA };
      }
      if (out.message && typeof out.message === "object") {
        out = { ...out, message: sealBody(rck, shrinkImagesWithBudget(out.message)) };
      }
      return out;
    }
    case "tool_execution_start": {
      const out: any = { ...ev };
      if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
        out.args = sealObjEnvelope(out.args);
      } else {
        delete out.args;
      }
      delete out.input;
      delete out.result;
      delete out.partialResult;
      return out;
    }
    case "tool_execution_update":
    case "tool_execution_end": {
      const field = ev.type === "tool_execution_update" ? "partialResult" : "result";
      let out: any = { ...ev };
      if (typeof out[field] === "string") {
        out[field] = encryptTextCt(rck, out[field]);
        out.enc = 1;
      } else if (out[field] && typeof out[field] === "object") {
        let sealed = encryptTextBlocksDeep(rck, out[field]);
        if ("details" in sealed) {
          sealed = { ...sealed };
          delete sealed.details;
        }
        out[field] = sealed;
      }
      if ("args" in out) {
        if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
          out.args = sealObjEnvelope(out.args);
        } else {
          delete out.args;
        }
      }
      return out;
    }
    case "tool_call": {
      const out: any = { type: "tool_call" };
      if (ev.toolCallId !== undefined) out.toolCallId = ev.toolCallId;
      if (ev.toolName !== undefined) out.toolName = ev.toolName;
      return out;
    }
    case "bash_execution_update": {
      const out: any = { ...ev };
      delete out.command;
      if (typeof out.output === "string" && out.output) {
        out.output = encryptTextCt(rck, out.output);
        out.enc = 1;
      }
      return out;
    }
    case "user_bash":
      return { type: "user_bash", enc: 1 };
    case "before_agent_start": {
      const out: any = { type: "before_agent_start" };
      if (ev.systemPromptChars !== undefined) out.systemPromptChars = ev.systemPromptChars;
      if (ev.systemPromptOptions !== undefined) out.systemPromptOptions = ev.systemPromptOptions;
      return out;
    }
    case "turn_end": {
      const out: any = { ...ev };
      delete out.message;
      delete out.toolResults;
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return out;
    }
    case "entry_appended":
    case "queue_update":
    case "provider_stream_event":
      return null;
    case "shell_output":
      return ev.enc === 1 && typeof ev.ct === "string" && ev.data === undefined ? ev : null;
    case "remote_queue_state": {
      const items = Array.isArray(ev.items)
        ? ev.items.map((it: any) => {
            if (!it || typeof it !== "object") return it;
            const copy: any = { ...it, text: "", images: [] };
            delete copy.preview;
            return copy;
          })
        : [];
      return { type: "remote_queue_state", rev: ev.rev ?? 0, items, enc: 1 };
    }
    case "compaction_end": {
      const out: any = { type: "compaction_end" };
      for (const k of ["aborted", "reason", "willRetry", "errorMessage", "tokensBefore", "estimatedTokensAfter"]) {
        if (ev[k] !== undefined) out[k] = ev[k];
      }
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
      if (ev.reason !== undefined) out.reason = ev.reason;
      return out;
    }
    case "remote_message": {
      if (ev.enc === 1) return ev;
      if (typeof ev.text === "string") {
        const out: any = { ...ev, enc: 1, ct: encryptTextCt(rck, ev.text), h: remoteHashOf(rck, ev.text) };
        delete out.text;
        return out;
      }
      return ev;
    }
    default:
      return ev;
  }
}

export function bridgeIsRoomEncrypted(bridge: any, roomId: string | null): boolean {
  if (!roomId) return false;
  return !!(bridge.encEntry(roomId) || bridge.relayEncRooms.has(roomId) || bridge.keyStaleRooms.has(roomId));
}
