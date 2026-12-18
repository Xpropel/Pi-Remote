"use strict";
/** 设备名册：平台与路径规则、白名单清洗、账号绑定、room_list 的设备项 */
const { DEFAULT_ACCOUNT } = require("./index");
const { log, keyFingerprint } = require("./util");
const { normalizeAccount } = require("./config");

const UNREGISTERED_DEVICE = "未登记设备";

/** 设备平台统一成 windows / macos / linux：旧扩展在 macOS 上报的是 Node 的 "darwin"。不认识的照原样小写、截短。 */
const PLATFORM_ALIASES = {
  windows: "windows", win32: "windows", win: "windows",
  macos: "macos", darwin: "macos", mac: "macos", osx: "macos",
  linux: "linux",
};
const POSIX_PLATFORMS = new Set(["macos", "linux", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android"]);
const MAX_DEVICE_NAME = 64;
const MAX_DEVICE_PROJECTS = 64;
const MAX_PROJECT_PATH = 1024;

function normalizePlatform(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return "";
  return PLATFORM_ALIASES[raw] || raw.replace(/[^a-z0-9_-]/g, "").slice(0, 32);
}

/**
 * 按设备平台比较路径（与本机 attach 同一套规则）：Windows 反斜杠当分隔符、不分大小写；
 * macOS（APFS 默认）不分大小写；Linux 等区分大小写。平台未知（老设备）沿用最宽松的旧规则。
 */
function normPath(rawPath, platform = "") {
  const plat = normalizePlatform(platform);
  const posix = POSIX_PLATFORMS.has(plat);
  let normalized = String(rawPath || "");
  if (!normalized) return "";
  if (!posix) normalized = normalized.replace(/\\/g, "/");
  // 归一 . 与 .. 段，防 `cwd: "/allowed/../../etc"` 绕过前缀边界校验（M-3）；
  // 同时保持 Windows 盘根 ("D:\" -> "d:")、UNC ("\\server\share\x\" -> "//server/share/x")
  // 与 POSIX 根 ("/" -> "/") 的既有比较键完全一致。
  const resolveSegments = (parts, clampRoot) => {
    const stack = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
        else if (!clampRoot) stack.push("..");
      } else {
        stack.push(part);
      }
    }
    return stack;
  };
  let out;
  if (!posix && /^\/\/[^/]/.test(normalized)) {
    const parts = normalized.slice(2).split("/");
    const host = parts[0] || "";
    const share = parts.length > 1 && parts[1] ? parts[1] : "";
    if (share) {
      const rest = resolveSegments(parts.slice(2), true);
      out = "//" + host + "/" + share + (rest.length ? "/" + rest.join("/") : "");
    } else {
      out = "//" + host;
    }
  } else if (!posix && /^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = resolveSegments(normalized.slice(2).split("/"), true);
    out = rest.length ? drive + "/" + rest.join("/") : drive;
  } else if (normalized.startsWith("/")) {
    const rest = resolveSegments(normalized.split("/"), true);
    out = "/" + rest.join("/");
  } else {
    const rest = resolveSegments(normalized.split("/"), false);
    out = rest.length ? rest.join("/") : ".";
  }
  return !posix || plat === "macos" ? out.toLowerCase() : out;
}

/**
 * 会话 cwd 的统一写法（房间注册、清单入库、会话列表下发时用；比较仍走 normPath）。
 * Windows 路径（盘符或 UNC 开头，设备平台不是 POSIX）：统一反斜杠、盘符大写、去尾部分隔符，盘根留 "D:\"；
 * 其余（macOS / Linux）只去尾部 "/"，根目录留 "/"，反斜杠不动。只改写法、不解析目录；非字符串原样返回。
 */
function canonicalCwd(rawPath, platform = "") {
  if (typeof rawPath !== "string" || !rawPath) return rawPath;
  const posix = POSIX_PLATFORMS.has(normalizePlatform(platform));
  if (!posix && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(rawPath)) {
    const windows = rawPath.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return rawPath.replace(/\/+$/, "") || "/";
}

/** cwd 必须与某个 project 精确相等（末尾斜杠不计，大小写按平台）。子目录不算，避免和本机 attach、网页各用一套规则。 */
function cwdAllowed(projects, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd) return false;
  return (Array.isArray(projects) ? projects : []).some((project) => normPath(project, platform) === normalizedCwd);
}

/** 浏览根目录判断（P9 C）：与 cwdAllowed 同口径（normPath），要求完全相等，
 *  或者前缀后面紧跟分隔符——`/Users/user/x` 不算在 `/Users/user` 下，`/Users/user/x` 算。 */
function underRoots(roots, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd || !Array.isArray(roots)) return false;
  for (const root of roots) {
    const normalizedRoot = normPath(root, platform);
    if (!normalizedRoot) continue;
    if (normalizedRoot === normalizedCwd) return true;
    const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
    if (normalizedCwd.startsWith(prefix)) return true;
  }
  return false;
}

/** 设备上报的白名单：只收非空字符串，去重，单条和总数都有上限（名册会落盘，不能被一台设备撑大） */
function cleanProjects(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const project of list) {
    if (typeof project !== "string") continue;
    const trimmed = project.trim();
    if (!trimmed || trimmed.length > MAX_PROJECT_PATH || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_DEVICE_PROJECTS) break;
  }
  return out;
}

function blankDevice(accountId, id) {
  return {
    accountId: accountId || DEFAULT_ACCOUNT,
    id,
    name: "",
    platform: "",
    projects: [],
    // 能力位与设备侧事实（P9 B/C）：features 是 attach 声明里 relay 关心的子集，
    // trash 是 PATH 里有没有 trash 命令，browseRoots 是允许浏览的根目录（device_register 时填）
    features: [],
    trash: false,
    browseRoots: [],
    conn: null,
    online: false,
    windowExpiresAt: null,
    lastAttachAt: 0,
    activeRoomId: null,
    startInFlight: false,
  };
}

/** 发给设备窗口的 room_list：只含这台设备自己的设备项和房间 */
function roomListForDevice(deviceId, devices, rooms) {
  const id = String(deviceId || "");
  return {
    type: "room_list",
    devices: (devices || []).filter((device) => device && String(device.id) === id),
    rooms: (rooms || []).filter((room) => room && String(room.deviceId) === id),
  };
}

/**
 * 设备归属的账号由服务端决定：已登记（内存或索引里有）的沿用原账号，否则绑定到本 relay 配置的账号。
 * 客户端上报的 accountId 一律不采信——持有 localToken 不能把设备/会话写进别的账号。
 */
function boundAccount(index, devices, deviceId, configAccount) {
  const id = typeof deviceId === "string" ? deviceId.trim() : "";
  if (id) {
    const deviceRecord = devices.get(id);
    if (deviceRecord && deviceRecord.accountId) return deviceRecord.accountId;
    try {
      const known = index.findDevice(id);
      if (known && known.accountId) return known.accountId;
    } catch {}
  }
  return normalizeAccount(configAccount);
}

/**
 * 首次连接时间：新索引行用持久 firstSeenAt；老行没有该字段时按 pairedAt → lastAttachAt 回退。
 * 都没有就返回 0（未知），不拿当前时间伪造。内存名册（索引写失败/尚未落盘）同理。
 */
function firstSeenOf(indexRow, memoryRecord) {
  const candidates = [
    indexRow && indexRow.firstSeenAt,
    indexRow && indexRow.pairedAt,
    indexRow && indexRow.lastAttachAt,
    memoryRecord && memoryRecord.firstSeenAt,
    memoryRecord && memoryRecord.lastAttachAt,
  ];
  for (const value of candidates) {
    const at = Number(value);
    if (Number.isFinite(at) && at > 0) return at;
  }
  return 0;
}

function buildDeviceList(index, devices, rooms, accountId = DEFAULT_ACCOUNT) {
  let rows = [];
  try {
    rows = index.listDevices(accountId);
  } catch (rosterError) {
    log("读取设备名册失败:", rosterError.message);
  }
  const seen = new Set();
  const out = [];
  // device.token：auth = 在线窗口连接的鉴权方式（离线 null），paired = 有没有有效令牌
  const authOf = (deviceRecord) => (deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn._state ? deviceRecord.conn._state.auth || "legacy" : null);
  // 连接窗口到期时间：窗口在线时才可信；离线不编造（重连后 attach 会立刻重新登记）
  const windowOf = (deviceRecord) => (deviceRecord && deviceRecord.online && deviceRecord.windowExpiresAt != null && deviceRecord.windowExpiresAt !== "" && Number.isFinite(Number(deviceRecord.windowExpiresAt)) && Number(deviceRecord.windowExpiresAt) > 0 ? Number(deviceRecord.windowExpiresAt) : null);
  // P9 B/C：设备侧能力与事实只在线时可信（离线时 features/browseRoots 下发空，trash 沿用最后登记值）
  const featuresOf = (deviceRecord) => (deviceRecord && deviceRecord.online && Array.isArray(deviceRecord.features) ? deviceRecord.features : []);
  const trashOf = (deviceRecord) => !!(deviceRecord && deviceRecord.trash);
  const browseRootsOf = (deviceRecord) => (deviceRecord && deviceRecord.online && Array.isArray(deviceRecord.browseRoots) ? deviceRecord.browseRoots : []);
  // 设备↔relay 延迟（keepalive 的 ping/pong RTT，EMA 平滑）：只有在线且已有样本时给整数毫秒。
  // 离线 / 刚连上还没回 pong 时给 null —— 不外推、不拿别的连接/上次连接的值冒充。
  const latencyOf = (deviceRecord) => {
    const raw = deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn._state ? deviceRecord.conn._state.latencyMs : null;
    // 先判 null 再转数字：Number(null) === 0，会把「没有样本」伪装成 0ms 的真延迟
    if (raw == null) return null;
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return Math.round(ms);
  };
  const pairedOf = (deviceId) => {
    try {
      return index.hasDeviceToken(accountId, deviceId);
    } catch {
      return false;
    }
  };
  // Bridge (extension) presence, per device: a room counts only while its
  // local end is a live, post-auth bridge socket (room.local is set solely by
  // the room_register handler after auth, and cleared on close). "online"
  // alone only proves the attach window is connected; a device whose pi
  // processes never brought a bridge up looks online yet cannot mirror or
  // deliver anything (defect A3-F1), so the roster exposes the distinction
  // and the UI renders it as a degraded state.
  const bridgeIds = new Set();
  if (rooms && rooms.map) {
    for (const room of rooms.map.values()) {
      if (room && room.deviceId && room.local) bridgeIds.add(String(room.deviceId));
    }
  }
  // 设备身份钥（加密设计 §3.5）：指纹与登记时间只来自索引行（公钥是公开数据），
  // 无钥设备不带这两个键。是否下发由发送侧按连接的 crypto.auth cap 裁剪
  // （rooms.devicesViewFor）——未声明 cap 的旧端设备条目逐字节不变。
  const keyFpOf = (indexRow) => {
    const signPub = indexRow && indexRow.keys && indexRow.keys.sign && typeof indexRow.keys.sign.pub === "string" ? indexRow.keys.sign.pub : "";
    return signPub ? keyFingerprint(signPub) : null;
  };
  const keyAddedAtOf = (indexRow) => {
    const addedAt = indexRow && indexRow.keys && indexRow.keys.sign ? Number(indexRow.keys.sign.addedAt) : NaN;
    return Number.isFinite(addedAt) && addedAt > 0 ? addedAt : null;
  };
  for (const indexRow of rows) {
    seen.add(indexRow.id);
    const deviceRecord = devices.get(indexRow.id);
    const entry = {
      id: indexRow.id,
      accountId: (deviceRecord && deviceRecord.accountId) || accountId,
      name: (deviceRecord && deviceRecord.name) || indexRow.name || "",
      platform: normalizePlatform((deviceRecord && deviceRecord.platform) || indexRow.platform || ""),
      online: !!(deviceRecord && deviceRecord.online),
      projects: (deviceRecord && deviceRecord.projects) || indexRow.projects || [],
      lastAttachAt: (deviceRecord && deviceRecord.lastAttachAt) || indexRow.lastAttachAt || 0,
      firstSeenAt: firstSeenOf(indexRow, deviceRecord),
      windowExpiresAt: windowOf(deviceRecord),
      auth: authOf(deviceRecord),
      paired: pairedOf(indexRow.id),
      features: featuresOf(deviceRecord),
      trash: trashOf(deviceRecord),
      browseRoots: browseRootsOf(deviceRecord),
      latencyMs: latencyOf(deviceRecord),
      bridgeOnline: bridgeIds.has(String(indexRow.id)),
    };
    const keyFp = keyFpOf(indexRow);
    if (keyFp) {
      entry.keyFp = keyFp;
      entry.keyAddedAt = keyAddedAtOf(indexRow);
    }
    out.push(entry);
  }
  for (const [deviceId, deviceRecord] of devices) {
    if (seen.has(deviceId)) continue;
    if ((deviceRecord.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
    out.push({
      id: deviceId,
      accountId: deviceRecord.accountId || accountId,
      name: deviceRecord.name || "",
      platform: normalizePlatform(deviceRecord.platform || ""),
      online: !!deviceRecord.online,
      projects: deviceRecord.projects || [],
      lastAttachAt: deviceRecord.lastAttachAt || 0,
      firstSeenAt: firstSeenOf(null, deviceRecord),
      windowExpiresAt: windowOf(deviceRecord),
      auth: authOf(deviceRecord),
      paired: pairedOf(deviceId),
      features: featuresOf(deviceRecord),
      trash: trashOf(deviceRecord),
      browseRoots: browseRootsOf(deviceRecord),
      latencyMs: latencyOf(deviceRecord),
      bridgeOnline: bridgeIds.has(String(deviceId)),
    });
  }
  let unregisteredOnline = false;
  for (const room of rooms.map.values()) {
    if (room.online && !room.deviceId) unregisteredOnline = true;
  }
  // 契约 §4.2：未登记设备条目固定为 {id, online:false}。展示名/项目由前端自己补，relay 不多带字段
  // 未登记设备的在线状态由名下房间决定：ALWAYS_ONLINE/老扩展不报 deviceId 时，房间在线而伪设备永远
  // offline，设备模式下这些会话打不开也发不了消息（前端 composerGate 认 device.online）。
  if (unregisteredOnline) out.push({ id: UNREGISTERED_DEVICE, online: unregisteredOnline });
  return out;
}

module.exports = { UNREGISTERED_DEVICE, MAX_DEVICE_NAME, normalizePlatform, normPath, canonicalCwd, cwdAllowed, underRoots, cleanProjects, blankDevice, roomListForDevice, boundAccount, buildDeviceList };
