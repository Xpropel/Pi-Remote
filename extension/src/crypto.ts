import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { IMAGE_MAX_CHARS, PROTOCOL } from "./constants";

/* ---------------- 设备钥与挑战-签名鉴权（加密阶段 1，设计 A §3.1/§3.2/§3.3） ----------------
 * 钥模式是叠加分支：PI_REMOTE_DEVICE_KEY_FILE 指向的钥文件（attach 生成，只经 .env 里的
 * 路径引用，钥料不进 .env）存在且校验通过才启用；缺失/损坏一律回退既有令牌鉴权并在
 * 日志里明示（红线：不许静默回退）。钥文件形状（§3.1）：
 *   {v:1, deviceId, createdAt, sign:{alg:"ed25519", pub, priv}, box:{alg:"p256", pub, priv},
 *    contentKeys?: {<accountId>: <ACK base64>},
 *    contentKeysPrev?: {<accountId>: <ACK base64>}}
 *  contentKeysPrev is the dual-key transition slot (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): the single previous ACK per account,
 *  kept so wraps sealed under it still open during a rotation window. It
 *  is a sibling field on purpose -- parseDeviceKeyData validates
 *  contentKeys values as plain strings, so the current slot's shape must
 *  not change.
 * 公私钥均 pkcs8/spki 的 der base64。本节全部函数只在钥模式下被调用，旧路径零改动。
 * 签名输入钉死（§3.3）：utf8("pi-remote-auth-v1") ‖ utf8(deviceId) ‖ relayNonce(原字节)
 * ‖ clientNonce(原字节)，域分隔串不许挪作他用。
 * ACK 包裹口径（§3.2，与交付方同源、测试对拍）：ECDH(box 私钥, 交付方 box 公钥) →
 * HKDF-SHA256(ikm=协商秘密, salt=utf8(accountId + ":" + 交付方指纹 + ":" + 本机指纹),
 * info=utf8("pi-remote-ack-wrap-v1"), 32B) → AES-256-GCM(nonce 12B, ct = 密文‖tag 16B)。 */

export const DEVICE_KEY_FILE_ENV = "PI_REMOTE_DEVICE_KEY_FILE";

export const AUTH_SIGN_DOMAIN = "pi-remote-auth-v1";

export const ACK_WRAP_INFO = "pi-remote-ack-wrap-v1";

/** auth 帧 clientNonce 长度（§3.3：16B；relay 侧 nonce 长度走协议 limits authNonceBytes=32） */
export const CLIENT_NONCE_BYTES = 16;

/** 公钥指纹：与 relay/util.js 的 keyFingerprint 同源同算法（公钥字节 SHA-256 前 8 字节 hex，
 *  位数走协议 limits contentKeyFpChars）。两处实现靠测试对拍——指纹对不上即钥不对。 */
export function keyFingerprintHex(pub: any): string {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

/** ACK 指纹：ACK 原字节同法摘要（auth_result.ackFp 对账与状态展示用，16 位 hex） */
export function contentKeyFingerprint(ack: Buffer): string {
  return crypto.createHash("sha256").update(ack).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

function b64ToBuffer(v: any): Buffer | null {
  if (typeof v !== "string" || !v) return null;
  try {
    const b = Buffer.from(v, "base64");
    return b.length ? b : null;
  } catch {
    return null;
  }
}

/** 钥文件内容 → 钥状态。任何一处不合口径都回 {error}（调用方回退令牌并明示），绝不带病启用。
 *  除形状/算法/长度外还验公私钥配对：由私钥导出的公钥必须与文件登记的公钥逐字节一致。 */
export function parseDeviceKeyData(data: any, filePath: string): { key: any } | { error: string } {
  const fail = (error: string) => ({ error });
  if (!data || typeof data !== "object") return fail("钥文件不是 JSON 对象");
  if (data.v !== 1) return fail("钥文件版本不支持（v=" + String(data.v) + "）");
  const deviceId = typeof data.deviceId === "string" ? data.deviceId.trim() : "";
  if (!deviceId) return fail("钥文件缺 deviceId");
  const sign = data.sign;
  const box = data.box;
  if (!sign || sign.alg !== "ed25519") return fail("sign 段缺失或算法不是 ed25519");
  if (!box || box.alg !== "p256") return fail("box 段缺失或算法不是 p256");
  const signPubDer = b64ToBuffer(sign.pub);
  const signPrivDer = b64ToBuffer(sign.priv);
  const boxPubDer = b64ToBuffer(box.pub);
  const boxPrivDer = b64ToBuffer(box.priv);
  if (!signPubDer || !signPrivDer || !boxPubDer || !boxPrivDer) return fail("公私钥字段缺失或不是 base64");
  if (signPubDer.length > PROTOCOL.limits.signPubKeyBytes) return fail("签名公钥长度超协议上限");
  if (boxPubDer.length > PROTOCOL.limits.boxPubKeyBytes) return fail("box 公钥长度超协议上限");
  let signPriv: any, signPub: any, boxPriv: any, boxPub: any;
  try {
    signPriv = crypto.createPrivateKey({ key: signPrivDer, format: "der", type: "pkcs8" });
    signPub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    boxPriv = crypto.createPrivateKey({ key: boxPrivDer, format: "der", type: "pkcs8" });
    boxPub = crypto.createPublicKey({ key: boxPubDer, format: "der", type: "spki" });
  } catch (e: any) {
    return fail("密钥材料无法导入：" + (e?.message || String(e)));
  }
  if (signPriv.asymmetricKeyType !== "ed25519" || signPub.asymmetricKeyType !== "ed25519") return fail("签名钥不是 Ed25519");
  const curveOf = (k: any) => (k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve) || "";
  if (boxPriv.asymmetricKeyType !== "ec" || boxPub.asymmetricKeyType !== "ec" || curveOf(boxPriv) !== "prime256v1" || curveOf(boxPub) !== "prime256v1") {
    return fail("box 钥不是 P-256");
  }
  try {
    const derivedSign = crypto.createPublicKey(signPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedSign.equals(signPubDer)) return fail("签名公私钥不配对（钥文件损坏）");
    const derivedBox = crypto.createPublicKey(boxPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedBox.equals(boxPubDer)) return fail("box 公私钥不配对（钥文件损坏）");
  } catch (e: any) {
    return fail("公私钥配对校验失败：" + (e?.message || String(e)));
  }
  const contentKeys: Record<string, string> = {};
  if (data.contentKeys && typeof data.contentKeys === "object") {
    for (const acc of Object.keys(data.contentKeys)) {
      const v = data.contentKeys[acc];
      if (typeof v === "string" && v) contentKeys[acc] = v;
    }
  }
  // Previous-ACK slot (Phase 4 slice R-1): same string-value discipline
  // as contentKeys; unknown or malformed entries are dropped, never fatal.
  const contentKeysPrev: Record<string, string> = {};
  if (data.contentKeysPrev && typeof data.contentKeysPrev === "object") {
    for (const acc of Object.keys(data.contentKeysPrev)) {
      const v = data.contentKeysPrev[acc];
      if (typeof v === "string" && v) contentKeysPrev[acc] = v;
    }
  }
  // Phase 3: per-room key wraps (roomId -> rckWrap base64). Only the
  // ACK-wrapped RCK is ever stored; the RCK itself never touches disk.
  const roomKeys: Record<string, string> = {};
  if (data.roomKeys && typeof data.roomKeys === "object") {
    for (const rid of Object.keys(data.roomKeys)) {
      const v = data.roomKeys[rid];
      if (typeof v === "string" && v) roomKeys[rid] = v;
    }
  }
  // D-5: validate content-key entries at load time. An entry that does
  // not decode to exactly 32 bytes can never seal or open anything (the
  // use sites already treat it as "no key held"); before D-5 that state
  // was invisible and only ever showed up as per-message seal failures
  // in a log nobody watches. Record metadata only -- account, slot and
  // decoded byte length, never the value -- so start() can raise one
  // loud, persistent diagnostic. Malformed entries stay non-fatal: the
  // sign/box identity above is what authentication depends on.
  const invalidContentKeys: { account: string; slot: string; bytes: number }[] = [];
  const auditContentKeys = (map: Record<string, string>, slot: string) => {
    for (const account of Object.keys(map)) {
      const buf = b64ToBuffer(map[account]);
      if (!buf || buf.length !== 32) {
        invalidContentKeys.push({ account, slot, bytes: buf ? buf.length : -1 });
      }
    }
  };
  auditContentKeys(contentKeys, "current");
  auditContentKeys(contentKeysPrev, "prev");
  return {
    key: {
      filePath,
      deviceId,
      invalidContentKeys,
      keyFp: keyFingerprintHex(signPubDer),
      signPriv,
      signPub,
      signPubB64: String(sign.pub),
      boxPriv,
      boxPub,
      boxPubB64: String(box.pub),
      contentKeys,
      contentKeysPrev,
      roomKeys,
    },
  };
}

/** 桥启动时加载设备钥。回 {status:"none"}（环境变量未设——普通无钥环境，不算异常）、
 *  {status:"ok", key} 或 {status:"fallback", warning}（已配置钥却缺失/损坏/与 .env 的
 *  deviceId 不一致：回退令牌鉴权，warning 必须进日志明示，不许静默）。 */
export function loadDeviceKey(env: any = process.env, fsImpl: any = fs): { status: string; key?: any; warning?: string } {
  const file = String((env && env[DEVICE_KEY_FILE_ENV]) || "").trim();
  if (!file) return { status: "none" };
  let raw: string;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (e: any) {
    return { status: "fallback", warning: "设备钥文件读取失败（" + file + "：" + (e?.message || String(e)) + "），已回退令牌鉴权；如非本意请检查 " + DEVICE_KEY_FILE_ENV };
  }
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: "fallback", warning: "设备钥文件不是合法 JSON（" + file + "），已回退令牌鉴权" };
  }
  const parsed: any = parseDeviceKeyData(data, file);
  if (parsed.error) {
    return { status: "fallback", warning: "设备钥文件不可用（" + file + "：" + parsed.error + "），已回退令牌鉴权" };
  }
  const envId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (envId && envId !== parsed.key.deviceId) {
    return { status: "fallback", warning: "设备钥文件的 deviceId（" + parsed.key.deviceId + "）与 .env 的 PI_REMOTE_DEVICE_ID（" + envId + "）不一致，已回退令牌鉴权" };
  }
  return { status: "ok", key: parsed.key };
}

/** 本机当前持有的某账号 ACK（钥文件 contentKeys 里解出来恰好 32B 才算数，其余视同没有） */
export function heldContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeys) return null;
  const buf = b64ToBuffer(key.contentKeys[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** The previous-slot ACK for an account (Phase 4 slice R-1 dual-key
 *  transition storage): the key the current slot displaced most recently.
 *  Same validity bar as heldContentKey -- only exactly 32 bytes counts. */
export function heldPrevContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeysPrev) return null;
  const buf = b64ToBuffer(key.contentKeysPrev[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** Ordered ACK candidates for opening a wrap (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): selection is by fingerprint -- the
 *  candidate whose fp equals ackFpHint (the fp a room's meta/keyInfo
 *  names) goes first; with no matching hint the current slot leads and
 *  the previous slot follows. Each slot contributes at most one
 *  candidate, and both slots holding the same key collapse to one. */
export function contentKeyCandidates(key: any, accountId: string, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  const out: { ack: Buffer; fp: string; prev: boolean }[] = [];
  const cur = heldContentKey(key, accountId);
  if (cur) out.push({ ack: cur, fp: contentKeyFingerprint(cur), prev: false });
  const prev = heldPrevContentKey(key, accountId);
  if (prev) {
    const fp = contentKeyFingerprint(prev);
    if (!out.some((c) => c.fp === fp)) out.push({ ack: prev, fp, prev: true });
  }
  if (ackFpHint) {
    const i = out.findIndex((c) => c.fp === ackFpHint);
    if (i > 0) out.unshift(out.splice(i, 1)[0]);
  }
  return out;
}

/** Deterministic install plan for an incoming ACK (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3). Outcomes:
 *    "current" -- the new key takes the current slot; a displaced current
 *                 key with a different fingerprint is demoted into the
 *                 previous slot instead of vanishing.
 *    "noop"    -- the incoming key IS the held key (same fingerprint):
 *                 nothing changes, for legacy and rotation grants alike.
 *    "stash"   -- a rotation grant whose supersedes does not name the
 *                 locally held key (or names nothing usable): the
 *                 current slot is NOT switched; the new key is only
 *                 parked in the previous slot and the divergence is
 *                 surfaced for manual resolution.
 *  Legacy grants (no purpose) always take "current", subject to "noop".
 *  A rotation grant arriving while NO key is held also takes "current":
 *  there is no local key whose claim needs protecting. */
export function planContentKeyInstall(currentFp: string | null, newFp: string, opts?: { purpose?: string | null; supersedes?: string | null }): "current" | "noop" | "stash" {
  if (currentFp && currentFp === newFp) return "noop";
  if (opts && opts.purpose === "rotation" && currentFp) {
    const supersedes = typeof opts.supersedes === "string" ? opts.supersedes : "";
    if (supersedes !== currentFp) return "stash";
  }
  return "current";
}

/** 挑战签名（§3.3）：Ed25519 签 utf8(域分隔串)‖utf8(deviceId)‖relayNonce‖clientNonce。
 *  nonce 长度不合口径回 null（调用方不作答、不降级，本次连接等鉴权截止关闭）。 */
export function signAuthChallenge(key: any, relayNonceB64: any, clientNonceB64: any): string | null {
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  if (!relayNonce || relayNonce.length !== PROTOCOL.limits.authNonceBytes) return null;
  if (!clientNonce || clientNonce.length !== CLIENT_NONCE_BYTES) return null;
  const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(key.deviceId), "utf8"), relayNonce, clientNonce]);
  try {
    return crypto.sign(null, data, key.signPriv).toString("base64");
  } catch {
    return null;
  }
}

/** 验签（relay 侧将采用的同一验法，供测试自证与将来复用）：公钥 spki base64 + 同一签名输入。 */
export function verifyAuthSignature(signPubB64: any, deviceId: string, relayNonceB64: any, clientNonceB64: any, sigB64: any): boolean {
  const signPubDer = b64ToBuffer(signPubB64);
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  const sig = b64ToBuffer(sigB64);
  if (!signPubDer || !relayNonce || !clientNonce || !sig) return false;
  if (sig.length > PROTOCOL.limits.signatureMaxBytes) return false;
  try {
    const pub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(deviceId), "utf8"), relayNonce, clientNonce]);
    return crypto.verify(null, data, pub, sig);
  } catch {
    return false;
  }
}

/** 解开一份 ACK 交付（§3.2 包裹口径）：blob = {nonce, ct}，ct = AES-256-GCM 密文‖tag。
 *  上下文对不上（账号/任一指纹/对端 box 公钥）或密文被篡改一律回 null，不留半份钥。 */
export function unwrapAckGrant(key: any, accountId: string, grant: any, granterFp: string, granterBoxPubB64: any): Buffer | null {
  const nonce = b64ToBuffer(grant && grant.nonce);
  const ct = b64ToBuffer(grant && grant.ct);
  if (!nonce || nonce.length !== 12 || !ct || ct.length <= 16) return null;
  const granterBoxPubDer = b64ToBuffer(granterBoxPubB64);
  if (!granterBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: granterBoxPubDer, format: "der", type: "spki" });
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(granterFp || "") + ":" + String(key.keyFp), "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, nonce);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const ack = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return ack.length === 32 ? ack : null;
  } catch {
    return null;
  }
}

/** Wrap the account ACK for a requester (Phase 2: this bridge as grant deliverer).
 *  Exact mirror of unwrapAckGrant: ECDH(own box private key, requester box public
 *  key) -> HKDF-SHA256(ikm = shared secret, salt = utf8(accountId + ":" + own
 *  fingerprint + ":" + requester fingerprint), info = "pi-remote-ack-wrap-v1",
 *  32B) -> AES-256-GCM with a fresh 12B nonce, blob ct = ciphertext || tag (16B).
 *  Returns the {to, nonce, ct} grant fields (base64) or null on any bad input:
 *  the requester fingerprint must be the 16-hex roster shape and the requester
 *  box public key must import as P-256 (a viewer's VBK and a device's DBK are
 *  both P-256 SPKI, byte-identical in shape). */
export function wrapAckGrant(key: any, accountId: string, ack: any, recipientFp: any, recipientBoxPubB64: any): { to: string; nonce: string; ct: string } | null {
  if (!Buffer.isBuffer(ack) || ack.length !== 32) return null;
  if (typeof recipientFp !== "string" || !/^[0-9a-f]{16}$/.test(recipientFp)) return null;
  const recipientBoxPubDer = b64ToBuffer(recipientBoxPubB64);
  if (!recipientBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: recipientBoxPubDer, format: "der", type: "spki" });
    const details: any = pub.asymmetricKeyDetails || {};
    if (pub.asymmetricKeyType !== "ec" || details.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(key.keyFp) + ":" + recipientFp, "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce);
    const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()]);
    return { to: recipientFp, nonce: nonce.toString("base64"), ct: ct.toString("base64") };
  } catch {
    return null;
  }
}

/** ACK 存回钥文件：读-改-写防覆盖（先重读磁盘现状，只动 contentKeys 一个字段，其余原样），
 *  落盘纪律与 attach 写 .env 同源（tmp + 0600 + chmod + rename）。成功同步更新内存态；
 *  失败回 false（调用方留内存态并告警）。 */
export function storeAckInKeyFile(key: any, accountId: string, ack: Buffer, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.contentKeys && typeof data.contentKeys === "object" ? data.contentKeys : {};
  data.contentKeys = { ...existing, [accountId]: ack.toString("base64") };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  key.contentKeys[accountId] = ack.toString("base64");
  return true;
}

/** Install an incoming ACK under the R-1 dual-key rules (see
 *  planContentKeyInstall) and persist it. Persistence follows the
 *  storeAckInKeyFile discipline (read-modify-write of the on-disk JSON,
 *  atomic tmp+rename at 0600) and touches only this account's entries in
 *  contentKeys / contentKeysPrev -- every other field and account passes
 *  through verbatim. The slot values themselves are computed from the
 *  in-memory key object, which every writer in this module keeps in sync
 *  with the file. The in-memory object is updated for every non-noop
 *  outcome, including a failed write: a multi-slot update cannot be
 *  half-applied by the caller the way storeAckInKeyFile's single field
 *  could, so a failed write reports saved:false and the caller warns
 *  that the keys live in memory only. Returns the plan outcome, the
 *  write status, the incoming key's fingerprint, and the fingerprint of
 *  a demoted key when one was displaced into the previous slot. */
export function installContentKeyInKeyFile(
  key: any,
  accountId: string,
  ack: Buffer,
  opts?: { purpose?: string | null; supersedes?: string | null },
  fsImpl: any = fs,
): { action: "current" | "noop" | "stash"; saved: boolean; fp: string; demotedFp: string | null } {
  const fp = contentKeyFingerprint(ack);
  const current = heldContentKey(key, accountId);
  const currentFp = current ? contentKeyFingerprint(current) : null;
  const action = planContentKeyInstall(currentFp, fp, opts);
  if (action === "noop") return { action, saved: true, fp, demotedFp: null };
  const ackB64 = ack.toString("base64");
  const demotedFp = action === "current" && current && currentFp !== fp ? currentFp : null;

  let saved = false;
  let data: any = null;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    data = null;
  }
  if (data && typeof data === "object") {
    const cur = data.contentKeys && typeof data.contentKeys === "object" ? { ...data.contentKeys } : {};
    const prev = data.contentKeysPrev && typeof data.contentKeysPrev === "object" ? { ...data.contentKeysPrev } : {};
    if (action === "current") {
      if (demotedFp && current) prev[accountId] = current.toString("base64");
      cur[accountId] = ackB64;
      data.contentKeys = cur;
      if (demotedFp) data.contentKeysPrev = prev;
    } else {
      prev[accountId] = ackB64;
      data.contentKeysPrev = prev;
    }
    const tmp = `${key.filePath}.${process.pid}.tmp`;
    try {
      fsImpl.rmSync(tmp, { force: true });
      fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fsImpl.chmodSync(tmp, 0o600);
      fsImpl.renameSync(tmp, key.filePath);
      saved = true;
    } catch {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
      saved = false;
    }
  }

  if (!key.contentKeys || typeof key.contentKeys !== "object") key.contentKeys = {};
  if (!key.contentKeysPrev || typeof key.contentKeysPrev !== "object") key.contentKeysPrev = {};
  if (action === "current") {
    if (demotedFp && current) key.contentKeysPrev[accountId] = current.toString("base64");
    key.contentKeys[accountId] = ackB64;
  } else {
    key.contentKeysPrev[accountId] = ackB64;
  }
  return { action, saved, fp, demotedFp };
}

/** Persist one room key wrap into the device key file (read-modify-write,
 *  atomic tmp+rename at 0600, same discipline as storeAckInKeyFile). Only
 *  the ACK-wrapped RCK (rckWrap) is stored -- never the RCK itself. */
export function storeRoomKeyInKeyFile(key: any, roomId: string, rckWrap: string, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.roomKeys && typeof data.roomKeys === "object" ? data.roomKeys : {};
  data.roomKeys = { ...existing, [roomId]: rckWrap };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  if (!key.roomKeys || typeof key.roomKeys !== "object") key.roomKeys = {};
  key.roomKeys[roomId] = rckWrap;
  return true;
}

/* ---------------- Phase 3: content encryption (design section 4.1, tier b) ----------------
 * Pinned constructions (identical on extension / relay / web; cross-checked
 * by the stage-3 acceptance harness):
 *   envelope = { enc: 1, role, h, ct }
 *   ct       = base64( nonce(12) || AES-256-GCM(RCK, utf8(canonicalJson(m))) || tag(16) )
 *   h        = HMAC-SHA256(RCK, utf8(canonicalJson(m))) as hex -- over the
 *              exact bytes ct encrypts, so resealing a body (fresh nonce)
 *              keeps the same h anchor while ct changes.
 *   rckWrap  = base64( nonce(12) || AES-256-GCM(ACK, RCK) || tag(16) )
 * canonicalJson is the codebase's signed-payload canonical form (object keys
 * sorted recursively, arrays in order, no whitespace; relay/pairing.js
 * canonicalJson semantics). String envelopes (streaming delta text, remote
 * echo text) reuse the same ct construction over the raw string. */

/** Canonical JSON serialization (pairing.js canonicalJson semantics). */
export function canonicalJsonOf(value: any): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonOf).join(",") + "]";
  const parts: string[] = [];
  for (const k of Object.keys(value).sort()) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ":" + canonicalJsonOf(value[k]));
  }
  return "{" + parts.join(",") + "}";
}

/** AES-256-GCM seal: base64( nonce(12) || ciphertext || tag(16) ). */
function gcmSeal(key: Buffer, plain: Buffer): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64");
}

/** Inverse of gcmSeal; null on any failure (wrong key, tampered, malformed). */
function gcmOpen(key: Buffer, b64: any): Buffer | null {
  const buf = b64ToBuffer(b64);
  if (!buf || buf.length < 12 + 16) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
  } catch {
    return null;
  }
}

/** The content hash of a message body under a room key (envelope field h). */
export function contentHashOf(rck: Buffer, m: any): string {
  return crypto.createHmac("sha256", rck).update(canonicalJsonOf(m), "utf8").digest("hex");
}

/** Seal a message body into its wire/store envelope (design section 4.1). */
export function sealBody(rck: Buffer, m: any): any {
  const norm = canonicalJsonOf(m);
  return {
    enc: 1,
    role: m && typeof m.role === "string" ? m.role : "",
    h: crypto.createHmac("sha256", rck).update(norm, "utf8").digest("hex"),
    ct: gcmSeal(rck, Buffer.from(norm, "utf8")),
  };
}

export const encryptMessageBody = sealBody;

/** Inverse of sealBody; null when the envelope is malformed, the key is
 *  wrong, or the ciphertext was tampered with. Also verifies h against the
 *  decrypted body so a swapped envelope cannot pass silently. */
export function openBody(rck: Buffer, env: any): any {
  if (!env || env.enc !== 1 || typeof env.ct !== "string") return null;
  const plain = gcmOpen(rck, env.ct);
  if (!plain) return null;
  let body: any;
  try {
    body = JSON.parse(plain.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof env.h === "string" && env.h && contentHashOf(rck, body) !== env.h) return null;
  return body;
}

export const decryptMessageBody = openBody;

/** The h of a remote echo under a room key: HMAC-SHA256(RCK, utf8(text)).
 *  The superseding user message carries this value as echoH so the relay
 *  can retire the remote record by plain h equality (design section 4.1). */
export function remoteHashOf(rck: Buffer, text: string): string {
  return crypto.createHmac("sha256", rck).update(String(text ?? ""), "utf8").digest("hex");
}

/** Seal a raw string under a key (streaming deltas, remote echo text). */
export function encryptTextCt(key: Buffer, text: string): string {
  return gcmSeal(key, Buffer.from(String(text ?? ""), "utf8"));
}

/** Inverse of encryptTextCt; null on failure. */
export function decryptTextCt(key: Buffer, ct: any): string | null {
  const plain = gcmOpen(key, ct);
  return plain ? plain.toString("utf8") : null;
}

/** Wrap a room key under the account ACK (room meta rckWrap, design 5).
 *  Both keys must be exactly 32 bytes; anything else is refused (null)
 *  rather than wrapped into a grant no peer could ever use. */
export function wrapRoomKey(ack: Buffer, rck: Buffer): string | null {
  try {
    if (!ack || ack.length !== 32 || !rck || rck.length !== 32) return null;
    return gcmSeal(ack, rck);
  } catch { return null; }
}

/** Inverse of wrapRoomKey; only a 32-byte result counts as a room key. */
export function unwrapRoomKey(ack: Buffer, wrap: any): Buffer | null {
  const plain = gcmOpen(ack, wrap);
  return plain && plain.length === 32 ? plain : null;
}

/** ACK-level envelope for short body slices (session firstMessage previews,
 *  design section 4.1): { enc: 1, ct } sealed with the ACK directly. */
export function encryptAckText(ack: Buffer, text: string): any {
  return { enc: 1, ct: encryptTextCt(ack, text) };
}

/** Inverse of encryptAckText; null on failure. */
export function decryptAckText(ack: Buffer, env: any): string | null {
  if (!env || env.enc !== 1) return null;
  return decryptTextCt(ack, env.ct);
}

/** Mirror of relay/store.js remoteEchoMatches (same source, same behavior):
 *  exact equality, or the user text only appends pi's image-hint lines. */
export function remoteEchoMatchesText(remoteText: any, userText: any): boolean {
  if (typeof remoteText !== "string" || typeof userText !== "string") return false;
  if (userText === remoteText) return true;
  if (!remoteText || !userText.startsWith(remoteText)) return false;
  const rest = userText.slice(remoteText.length);
  if (!rest.startsWith("\n\n")) return false;
  const lines = rest.slice(2).split("\n");
  return lines.length > 0 && lines.every((line) => line.startsWith("[Image"));
}

/** One batch's total image budget (base64 chars), mirroring relay/rooms.js
 *  IMAGE_TOTAL_MAX_CHARS. The per-image cap is IMAGE_MAX_CHARS above. */
export const IMAGE_TOTAL_MAX_CHARS = 192 * 1024;

/** Apply the relay's image budget (relay/rooms.js shrinkImagesDeep +
 *  omitImageIfNeeded) with identical decisions: an image is replaced by the
 *  standard placeholder when it exceeds the per-image cap or would push the
 *  batch total over IMAGE_TOTAL_MAX_CHARS; traversal is pre-order in
 *  document order (first come, first served). For plaintext rooms the relay
 *  applies this itself before record(); for enc rooms it only sees
 *  ciphertext, so the extension must apply the SAME budget before sealing
 *  (design section 4.1). Immutable: pi's live objects are never rewritten
 *  in place (see shrinkDeep) -- an unchanged input returns by reference. */
export function shrinkImagesWithBudget(root: any): any {
  if (!root || typeof root !== "object") return root;
  // Pass 1: decide omissions in relay's exact traversal order.
  const omitted = new WeakSet<any>();
  const seen = new WeakSet<any>();
  const state = { total: 0 };
  const stack: any[] = [root];
  let hits = 0;
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const x = v[i];
        if (x && typeof x === "object") stack.push(x);
      }
      continue;
    }
    if (v.type === "image" && typeof v.data === "string") {
      const chars = v.data.length;
      if (chars <= IMAGE_MAX_CHARS && state.total + chars <= IMAGE_TOTAL_MAX_CHARS) {
        state.total += chars;
      } else {
        omitted.add(v);
        hits++;
      }
      continue;
    }
    const keys = Object.keys(v);
    for (let i = keys.length - 1; i >= 0; i--) {
      const x = v[keys[i]];
      if (x && typeof x === "object") stack.push(x);
    }
  }
  if (!hits) return root;
  // Pass 2: rebuild with omitted nodes swapped for the standard placeholder.
  const memo = new WeakMap<any, any>();
  const rebuild = (v: any): any => {
    if (!v || typeof v !== "object") return v;
    if (memo.has(v)) return memo.get(v);
    if (omitted.has(v)) {
      const out = { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
      memo.set(v, out);
      return out;
    }
    if (Array.isArray(v)) {
      const out: any[] = new Array(v.length);
      memo.set(v, out);
      let changed = false;
      for (let i = 0; i < v.length; i++) {
        const y = rebuild(v[i]);
        out[i] = y;
        if (y !== v[i]) changed = true;
      }
      if (!changed) {
        memo.set(v, v);
        return v;
      }
      return out;
    }
    const out: any = {};
    memo.set(v, out);
    let changed = false;
    for (const k of Object.keys(v)) {
      const y = rebuild(v[k]);
      out[k] = y;
      if (y !== v[k]) changed = true;
    }
    if (!changed) {
      memo.set(v, v);
      return v;
    }
    return out;
  };
  return rebuild(root);
}

/** Seal every { type: "text", text } block inside a tool result structure
 *  (tool_execution_update partialResult / tool_execution_end result): each
 *  text becomes a string envelope under the room key and gains enc: 1.
 *  Non-text blocks (images) pass through untouched -- the relay still
 *  applies its image budget to these events since they are not enveloped
 *  whole. Depth-bounded; returns the input by reference when nothing hit. */
export function encryptTextBlocksDeep(rck: Buffer, root: any, depth = 0): any {
  if (!root || typeof root !== "object" || depth > 12) return root;
  if (Array.isArray(root)) {
    let out: any[] | null = null;
    for (let i = 0; i < root.length; i++) {
      const y = encryptTextBlocksDeep(rck, root[i], depth + 1);
      if (y !== root[i]) {
        if (!out) out = root.slice();
        out[i] = y;
      }
    }
    return out || root;
  }
  if (root.type === "text" && typeof root.text === "string") {
    return { ...root, text: encryptTextCt(rck, root.text), enc: 1 };
  }
  let out: any = null;
  for (const k of Object.keys(root)) {
    const x = root[k];
    if (!x || typeof x !== "object") continue;
    const y = encryptTextBlocksDeep(rck, x, depth + 1);
    if (y !== root[k]) {
      if (!out) out = { ...root };
      out[k] = y;
    }
  }
  return out || root;
}
