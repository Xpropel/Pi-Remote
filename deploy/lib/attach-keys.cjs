/**
 * Device identity keys, challenge-response auth, pairing, and auth posture
 * helpers for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const {
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  CLIENT_CAPS,
  PAIR_TIMEOUT_MS,
  DEVICE_KEY_FILE_NAME,
  DEVICE_KEY_PATH_VAR,
  deviceKeyFilePath,
  platformId,
  defaultDeviceName,
  normalizePairCode,
} = require("./attach-env.cjs");

/* ---------- 设备身份钥（加密阶段 1 · attach 侧，设计 A §3.1/§3.2/§7） ----------
 * 钥文件与 .env 同目录（pi-remote-device.key.json，0600），格式：
 *   {v:1, deviceId, createdAt, sign:{alg:"ed25519",pub,priv}, box:{alg:"p256",pub,priv}, contentKeys?}
 * pub/priv 均为 der base64（pub=spki、priv=pkcs8）。私钥与 ACK 只许进这个文件：
 * .env 里只写一行路径 PI_REMOTE_DEVICE_KEY_FILE，钥料永不进 .env、永不打印。
 * 扩展侧将来读同一文件完成签名与 ACK 取用——读写函数都收在本段并导出，形状不许另立第二套。 */

/** 公钥指纹：与 relay/util.js 的 keyFingerprint 同源同算法（公钥字节 SHA-256 前 8 字节 = 16 位 hex），两端对拍必须一致 */
function keyFingerprint(pub) {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
}

/** 指纹人读形态：与 relay/util.js 的 formatFingerprint 同口径（每 4 位 hex 一组空格分隔） */
function formatFingerprint(fp) {
  const hex = String(fp).replace(/[^0-9a-f]/gi, "").toLowerCase();
  return hex.replace(/(.{4})(?=.)/g, "$1 ");
}

/** 钥文件落盘：临时文件 + 0600 + rename（沿 writeEnvVars 的原子写纪律）；收紧失败直接报错，不降级成宽权限 */
function writeDeviceKeyFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.tmp`;
  try {
    fs.rmSync(tempPath, { force: true });
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, file);
  } catch (e) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw e;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch (e) {
    throw new Error(`无法把 ${file} 的权限收紧到 0600（里面有私钥）：${e && e.message ? e.message : e}`);
  }
}

/** 把钥文件里的 der base64 还原成 KeyObject，并校验公钥确由私钥导出（不成对即坏钥）；校验失败抛错 */
function deviceKeyObjects(keys) {
  const signPriv = crypto.createPrivateKey({ key: Buffer.from(keys.sign.priv, "base64"), format: "der", type: "pkcs8" });
  const boxPriv = crypto.createPrivateKey({ key: Buffer.from(keys.box.priv, "base64"), format: "der", type: "pkcs8" });
  const signPub = crypto.createPublicKey(signPriv).export({ format: "der", type: "spki" }).toString("base64");
  const boxPub = crypto.createPublicKey(boxPriv).export({ format: "der", type: "spki" }).toString("base64");
  if (signPub !== keys.sign.pub || boxPub !== keys.box.pub) throw new Error("公钥与私钥对不上");
  return { signPriv, boxPriv };
}

const DEVICE_KEY_CORRUPT_HINT = "如确认要弃用这台设备的这套身份钥：先备份该文件，再删除它并重新配对（会生成新钥，旧钥登记随之失效）";

/**
 * 读钥文件并完整校验（形状 + 私钥可用 + 公私钥成对）：不存在返回 null；
 * 存在但损坏直接抛错并给处理办法——绝不静默当作无钥（静默回退等于把损坏伪装成新设备）。
 */
function loadDeviceKeys(file) {
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`设备钥文件损坏（${file}）：${e && e.message ? e.message : e}。${DEVICE_KEY_CORRUPT_HINT}`);
  }
  const bad = (why) => new Error(`设备钥文件形状不对（${file}）：${why}。${DEVICE_KEY_CORRUPT_HINT}`);
  if (!data || typeof data !== "object" || Array.isArray(data) || data.v !== 1) throw bad("缺 v:1");
  if (!data.sign || data.sign.alg !== "ed25519" || typeof data.sign.pub !== "string" || !data.sign.pub || typeof data.sign.priv !== "string" || !data.sign.priv) throw bad("sign 段缺失或算法不是 ed25519");
  if (!data.box || data.box.alg !== "p256" || typeof data.box.pub !== "string" || !data.box.pub || typeof data.box.priv !== "string" || !data.box.priv) throw bad("box 段缺失或算法不是 p256");
  if (data.contentKeys != null && (typeof data.contentKeys !== "object" || Array.isArray(data.contentKeys))) throw bad("contentKeys 不是对象");
  try {
    deviceKeyObjects(data);
  } catch (e) {
    throw bad("私钥不可用或与公钥不成对：" + (e && e.message ? e.message : e));
  }
  return data;
}

/**
 * Startup-gate helper: whether this install holds a usable identity key file
 * for the given deviceId. Key-paired devices are issued no token, so a valid
 * key file counts as a credential for the main() startup gate. A missing
 * file, a corrupt file, or a key file issued for a different deviceId does
 * NOT count — the gate must still refuse those installs.
 */
function hasUsableDeviceKey(envPath, deviceId) {
  if (!deviceId) return false;
  let keys = null;
  try {
    keys = loadDeviceKeys(deviceKeyFilePath(envPath));
  } catch {
    return false;
  }
  return !!(keys && keys.deviceId === deviceId);
}

/**
 * The local identity-key state of one install, as a single verdict shared by
 * the doctor posture report and the token-to-key upgrade (Phase 4, K-1/K-2):
 * the two must never disagree about whether this install already runs in key
 * mode, so neither re-derives it privately.
 *  - "ok":           the key file loads and is bound to this deviceId; the
 *                    install authenticates by challenge-response.
 *  - "unregistered": the key file loads and is this install's own key, but it
 *                    carries no deviceId yet (generated before pairing), so
 *                    nothing is registered with the relay under it so far.
 *  - "mismatch":     the key file is bound to a DIFFERENT deviceId; it must
 *                    never be presented for this device.
 *  - "corrupt":      the file exists but fails validation (see error).
 *  - "missing":      no key file at all.
 */
function deviceKeyState(envPath, options = {}) {
  const file = deviceKeyFilePath(envPath, options);
  let keys = null;
  try {
    keys = loadDeviceKeys(file);
  } catch (e) {
    return { state: "corrupt", file, keys: null, error: e };
  }
  if (!keys) return { state: "missing", file, keys: null, error: null };
  const want = typeof options.deviceId === "string" ? options.deviceId : "";
  if (keys.deviceId && keys.deviceId !== want) return { state: "mismatch", file, keys, error: null };
  if (!keys.deviceId) return { state: "unregistered", file, keys, error: null };
  return { state: "ok", file, keys, error: null };
}

/** 生成一套新身份钥的数据对象（DIK=Ed25519 签名、DBK=P-256 协商，设计 §2.1/§3.1；编码长度与协议 limits 对齐） */
function generateDeviceKeys(deviceId = "") {
  const sign = crypto.generateKeyPairSync("ed25519");
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const enc = (key, type) => key.export({ format: "der", type }).toString("base64");
  return {
    v: 1,
    deviceId: typeof deviceId === "string" ? deviceId : "",
    createdAt: Date.now(),
    sign: { alg: "ed25519", pub: enc(sign.publicKey, "spki"), priv: enc(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: enc(box.publicKey, "spki"), priv: enc(box.privateKey, "pkcs8") },
  };
}

/**
 * 确保本机有身份钥：已有就读（损坏报错、绝不覆盖）；没有就生成并以 0600 落盘。
 * 返回 { file, keys, created }。deviceId 是生成当下已知的设备编号（可空，配对成功后由 persistPairResult 回填）。
 */
function ensureDeviceKeys(envPath, options = {}) {
  const file = deviceKeyFilePath(envPath, options);
  const existing = loadDeviceKeys(file);
  if (existing) return { file, keys: existing, created: false };
  const keys = generateDeviceKeys(typeof options.deviceId === "string" ? options.deviceId : "");
  writeDeviceKeyFile(file, keys);
  return { file, keys, created: true };
}

/**
 * 配对持有证明 PoP（设计 §3.2/§7）：用 DIK 对「裸配对码」签名——裸码指归一后的大写无横线码
 * （normalizePairCode 口径，与 relay/pairing.js 的 popPayload 同口径：签裸码的 UTF-8 字节），
 * 不加域分隔（§7 对 pop 只定到裸码；auth / key_update 的签名才有各自的域分隔串，不许混用）。
 * relay 用帧里同送的 signPub 对归一后的码验签，通过才登记公钥。入参必须是归一后的裸码。
 */
function signPairPop(keys, bareCode) {
  const { signPriv } = deviceKeyObjects(keys);
  return crypto.sign(null, Buffer.from(String(bareCode), "utf8"), signPriv).toString("base64");
}

/** 本机生成一枚配对码（带钥 pair_request 用）：字母表/长度与 relay 的 newPairCode 同源（协议 limits），随机源同为 crypto.randomInt */
function newDevicePairCode() {
  const { pairCodeLength, pairCodeAlphabet } = PROTOCOL.limits;
  let out = "";
  for (let i = 0; i < pairCodeLength; i++) out += pairCodeAlphabet[crypto.randomInt(pairCodeAlphabet.length)];
  return out;
}

/** 读某账号的 ACK（base64）；没有返回 ""。ACK 只从钥文件读，永不打印、永不进 .env */
function accountAckOf(keys, accountId) {
  const all = keys && keys.contentKeys && typeof keys.contentKeys === "object" ? keys.contentKeys : {};
  const v = all[accountId];
  return typeof v === "string" && v ? v : "";
}

/**
 * 写某账号的 ACK：先重新读盘再改再写——钥文件将来还有扩展侧同写，拿着旧快照整份覆写会把
 * 对方刚写进来的 ACK 冲掉；只动 contentKeys[accountId]，其余字段原样保留。返回最新钥对象。
 */
function storeAccountAck(file, accountId, ackB64) {
  const keys = loadDeviceKeys(file);
  if (!keys) throw new Error(`设备钥文件不存在（${file}），无法存账号内容钥`);
  const all = keys.contentKeys && typeof keys.contentKeys === "object" ? { ...keys.contentKeys } : {};
  all[accountId] = ackB64;
  keys.contentKeys = all;
  writeDeviceKeyFile(file, keys);
  return keys;
}

/**
 * 确保本机持有某账号的 ACK：已有直接返回；没有才生成 32B 随机并存入钥文件。
 * 只许由 finalizePairKeys 在「本设备是本账号首台钥设备」时调——ACK 全账号一把，
 * 各端各生成一把就是钥分叉，所以这个函数不许被随手调用；已有 ACK 时永不重生成。
 */
function ensureAccountAck(file, keys, accountId) {
  const have = accountAckOf(keys, accountId);
  if (have) return { ack: have, created: false, keys };
  const ack = crypto.randomBytes(32).toString("base64");
  const next = storeAccountAck(file, accountId, ack);
  return { ack, created: true, keys: next };
}

/** 配对成功后把 relay 签发的 deviceId 回填钥文件（生成钥时可能还没有编号）；先重新读盘再改，已一致不动文件 */
function syncDeviceKeyId(file, keys, deviceId) {
  if (!deviceId) return keys;
  const fresh = loadDeviceKeys(file) || keys;
  if (fresh.deviceId === deviceId) return fresh;
  fresh.deviceId = deviceId;
  writeDeviceKeyFile(file, fresh);
  return fresh;
}

/**
 * 钥形态配对成功后的 ACK 自持判定（设计 §8 阶段 1，persistPairResult 在 result.keyRegistered 时调）：
 * 「账号已有 ACK」的信号任一在场 → 本机不生成，保持无内容钥状态等交付/索取：contentKeyGrant
 * （持钥端正在交付）、ackFp（relay 所知本账号内容钥指纹）、hasKeyHolder（relay 报本次登记前
 * 本账号已有其他已登记公钥的设备——在册持钥端存在的代理信号；上线后桥走 content_key_request
 * 索取）。信号全缺席（旧 relay 也全缺席）→ 本机就是首台钥设备，生成并自持。
 * 本机已有该账号 ACK 时一律不动（ensureAccountAck 内部保证）。
 */
function finalizePairKeys(keyCtx, result) {
  const accountId = result.accountId || "admin";
  if (accountAckOf(keyCtx.keys, accountId)) return;
  if (result.contentKeyGrant || (typeof result.ackFp === "string" && result.ackFp)) return;
  if (result.hasKeyHolder === true) return;
  keyCtx.keys = ensureAccountAck(keyCtx.file, keyCtx.keys, accountId).keys;
}

/** local 通道鉴权帧（attach 窗口）：有设备令牌就按设备鉴权；共享 token 照带，旧 relay 只认它 */
function attachAuthFrame({ token, deviceId, deviceToken, platform = HOST_PLATFORM }) {
  const frame = {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: CLIENT_CAPS.slice(),
    client: { kind: "attach", version: ATTACH_VERSION, platform: platformId(platform) },
  };
  if (deviceId && deviceToken) {
    frame.deviceId = deviceId;
    frame.deviceToken = deviceToken;
  }
  if (token) frame.token = token;
  return frame;
}

/** 挑战-签名的 clientNonce：16 字节随机 base64（relay 口径 16–64 字节，每次连接新生成一份） */
function newClientNonce() {
  return crypto.randomBytes(16).toString("base64");
}

/**
 * 钥模式鉴权帧（设计 §3.3）：带 keyFp 即走挑战路，按协议不带 deviceToken（带了反而会被
 * relay 当降级拒绝）；caps 在窗口既有能力上加 crypto.auth。clientNonce 由调用方生成并
 * 留存（应答签名要用同一份）；没传时本函数生成，调用方从返回帧的 clientNonce 读回。
 */
function attachKeyAuthFrame({ deviceId, keys, platform = HOST_PLATFORM, clientNonce }) {
  return {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: [...CLIENT_CAPS, "crypto.auth"],
    client: { kind: "attach", version: ATTACH_VERSION, platform: platformId(platform) },
    deviceId,
    keyFp: keyFingerprint(keys.sign.pub),
    clientNonce: clientNonce || newClientNonce(),
  };
}

/**
 * 挑战应答签名（设计 §3.3，与 relay/pairing.js 的 authPayload 同口径，两处不许漂移）：
 * Ed25519 签 域分隔串 "pi-remote-auth-v1" ‖ deviceId ‖ relayNonce ‖ clientNonce（nonce 均为原始字节）。
 */
function signAuthResponse(keys, deviceId, relayNonceB64, clientNonceB64) {
  const { signPriv } = deviceKeyObjects(keys);
  const payload = Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(String(deviceId), "utf8"),
    Buffer.from(String(relayNonceB64), "base64"),
    Buffer.from(String(clientNonceB64), "base64"),
  ]);
  return crypto.sign(null, payload, signPriv).toString("base64");
}

/**
 * pair_result 的成功形态判定（pair 与 pair_request 两条路径共用，不许各写一份）：
 *  - 令牌形态：带 deviceToken（旧 relay、或未走钥登记）——原样，与旧行为逐字节一致；
 *  - 钥形态（设计 §3.2/§7）：keyRegistered:true 且无 deviceToken。钥设备不再下发令牌，
 *    「没令牌」不是失败；contentKeyGrant / ackFp / hasKeyHolder 若在场原样带回（ACK 交付判定在落盘处）。
 * 都不满足 → 按失败归一 {ok:false, code, error}。
 */
function pairResultFromMsg(frame) {
  if (!frame || frame.type !== "pair_result") return null;
  if (frame.ok && typeof frame.deviceId === "string" && frame.deviceId) {
    if (typeof frame.deviceToken === "string" && frame.deviceToken) {
      return { ok: true, accountId: frame.accountId || "admin", deviceId: frame.deviceId, deviceToken: frame.deviceToken };
    }
    if (frame.keyRegistered === true) {
      const out = { ok: true, accountId: frame.accountId || "admin", deviceId: frame.deviceId, deviceToken: "", keyRegistered: true };
      if (frame.contentKeyGrant && typeof frame.contentKeyGrant === "object") out.contentKeyGrant = frame.contentKeyGrant;
      if (typeof frame.ackFp === "string" && frame.ackFp) out.ackFp = frame.ackFp;
      if (typeof frame.hasKeyHolder === "boolean") out.hasKeyHolder = frame.hasKeyHolder;
      return out;
    }
  }
  return { ok: false, code: frame.code || "pair_invalid", error: frame.error || PROTOCOL.errors.pair_invalid.message };
}

/**
 * 配对：连 relay 的 7001，第一帧发 pair{code, device}，等 pair_result。
 * 成功返回 {ok, accountId, deviceId, deviceToken}（钥形态另带 keyRegistered:true、deviceToken 为空）；
 * 失败返回 {ok:false, code, error}。不写文件，由调用方落盘。
 * deviceKeys 在场时帧里带 keys{signPub, boxPub, pop}（设计 §7）；旧 relay 不认 keys 字段、
 * 照旧回令牌形态，本函数两种都收——新 attach × 旧 relay 的行为与今天一致。
 */
function requestPairing({ relay, code, deviceId, deviceName, deviceToken, deviceKeys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, code: "internal", error: "无法加载 ws：" + (e && e.message ? e.message : e) });
        return;
      }
    }
    let done = false;
    let ws;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, code: "timeout", error: "relay 没有回应配对请求" }), timeoutMs);
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, code: "offline", error: "连不上 relay：" + (e && e.message ? e.message : e) });
      return;
    }
    const device = { name: deviceName || defaultDeviceName(platform), platform: platformId(platform) };
    if (deviceId) device.id = deviceId;
    // 码在本机先归一（CLI 路径 parseArgs 已归一，直接调本函数的可能带展示形态 XXXX-XXXX）：
    // relay 按归一码查表、按归一码验 pop，两处必须同口径；归一失败的怪码原样发，让 relay 按旧路回 pair_invalid
    let frameCode = String(code == null ? "" : code);
    try {
      frameCode = normalizePairCode(frameCode);
    } catch {}
    const onOpen = () => {
      try {
        const frame = { type: "pair", proto: PROTOCOL.proto, code: frameCode, device };
        // 重新配对已有设备时 relay 要求出示旧设备令牌；首次配对/撤销后重配没有令牌也能过
        if (deviceToken) frame.deviceToken = String(deviceToken);
        // 钥登记（设计 §7）：pop 签归一后的裸码，relay 验签通过才登记公钥
        if (deviceKeys) frame.keys = { signPub: deviceKeys.sign.pub, boxPub: deviceKeys.box.pub, pop: signPairPop(deviceKeys, frameCode) };
        ws.send(JSON.stringify(frame));
      } catch (e) {
        finish({ ok: false, code: "offline", error: "发送配对请求失败：" + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === "pair_result") {
        finish(pairResultFromMsg(frame));
        return;
      }
      if (frame.type === "error" && frame.code === "unknown_type") {
        finish({ ok: false, code: "unsupported", error: "relay 版本太旧，不支持配对（先升级服务器上的 relay）" });
      }
    };
    const onClose = () => finish({ ok: false, code: "offline", error: "relay 关闭了连接，没有给出配对结果" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/**
 * One-shot key-auth probe (Phase 4 K-2 post-upgrade verification): connect to
 * the relay, answer its challenge with the device key, and report how the
 * relay classified this device (auth_result.auth). It deliberately never
 * sends device_register: auth alone does not claim the device's connection
 * slot on the relay (that happens at register time), so probing cannot
 * displace a running attach window. Resolves { ok, auth, code, error } and
 * never rejects.
 */
function probeKeyAuth({ relay, deviceId, keys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, auth: null, code: "internal", error: "无法加载 ws：" + (e && e.message ? e.message : e) });
        return;
      }
    }
    let done = false;
    let ws;
    const clientNonce = newClientNonce();
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, auth: null, code: "timeout", error: "relay 没有回应鉴权探测" }), timeoutMs);
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, auth: null, code: "offline", error: "连不上 relay：" + (e && e.message ? e.message : e) });
      return;
    }
    const onOpen = () => {
      try {
        ws.send(JSON.stringify(attachKeyAuthFrame({ deviceId, keys, platform, clientNonce })));
      } catch (e) {
        finish({ ok: false, auth: null, code: "offline", error: "发送鉴权帧失败：" + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (!frame) return;
      if (frame.type === "auth_challenge") {
        try {
          ws.send(JSON.stringify({ type: "auth_response", sig: signAuthResponse(keys, deviceId, frame.nonce, clientNonce) }));
        } catch (e) {
          finish({ ok: false, auth: null, code: "internal", error: "挑战应答失败（本机钥不可用）：" + (e && e.message ? e.message : e) });
        }
        return;
      }
      if (frame.type === "auth_result") {
        finish(
          frame.ok
            ? { ok: true, auth: typeof frame.auth === "string" ? frame.auth : null, code: "", error: "" }
            : { ok: false, auth: null, code: frame.code || "auth_failed", error: frame.error || "relay 鉴权失败" },
        );
        return;
      }
      if (frame.type === "error" && frame.code === "unknown_type") {
        finish({ ok: false, auth: null, code: "unsupported", error: "relay 版本太旧，不支持钥鉴权（先升级服务器上的 relay）" });
      }
    };
    const onClose = () => finish({ ok: false, auth: null, code: "offline", error: "relay 关闭了连接，没有给出鉴权结果" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/**
 * Authentication posture verdict (Phase 4, K-1): folds the local credential
 * facts into the three things the user needs to know — which auth mode the
 * relay will see for this install, whether a now-useless device token is
 * still lying in .env, and whether the one-command token-to-key upgrade
 * applies. Pure function over local state plus the relay's standing rules
 * (key auth wins when a usable key exists; the relay refuses token auth for
 * devices with registered keys). It never opens a connection: the live
 * "the relay really classified us as key" check belongs to --upgrade-to-key's
 * post-verification, not to a read-only report.
 * keyState is deviceKeyState()'s state string.
 */
function authPostureOf({ deviceId = "", deviceToken = "", sharedToken = "", keyState = "missing" } = {}) {
  const hasToken = !!deviceToken;
  const fallbackMode = hasToken ? "token" : sharedToken ? "legacy" : "none";
  if (keyState === "ok") {
    // leftoverToken: the token line is still on disk even though key auth
    // has superseded it (the relay revoked the token row at registration).
    return { mode: "key", upgrade: "not-needed", leftoverToken: hasToken };
  }
  if (keyState === "mismatch") return { mode: fallbackMode, upgrade: "blocked-mismatch", leftoverToken: false };
  if (keyState === "corrupt") return { mode: fallbackMode, upgrade: "blocked-corrupt", leftoverToken: false };
  // "missing" / "unregistered": an upgrade needs deviceId + the old token to
  // present for the relay's anti-takeover check.
  const upgrade = deviceId && hasToken ? "eligible" : "needs-pair";
  return { mode: fallbackMode, upgrade, leftoverToken: false };
}

module.exports = {
  DEVICE_KEY_FILE_NAME,
  DEVICE_KEY_PATH_VAR,
  DEVICE_KEY_CORRUPT_HINT,
  keyFingerprint,
  formatFingerprint,
  deviceKeyFilePath,
  writeDeviceKeyFile,
  deviceKeyObjects,
  loadDeviceKeys,
  hasUsableDeviceKey,
  deviceKeyState,
  generateDeviceKeys,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  storeAccountAck,
  ensureAccountAck,
  syncDeviceKeyId,
  finalizePairKeys,
  attachAuthFrame,
  newClientNonce,
  attachKeyAuthFrame,
  signAuthResponse,
  pairResultFromMsg,
  requestPairing,
  probeKeyAuth,
  authPostureOf,
};
