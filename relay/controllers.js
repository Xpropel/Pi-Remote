"use strict";
/**
 * relay/controllers.js —— 远程控制端（Pi 远程方：Web / 手机 / 平板 / 原生 App）在线名册与部署访问源。
 *
 * 职责（v2.2.2）：
 *   1. 从 auth 握手的 `client` 字段与 HTTP `User-Agent` 归一化每个在线 viewer 连接的控制端画像
 *      （category: web | phone | tablet；appKind: web | android_app | ios_app | pwa；platform / browser / label），
 *      绝不暴露 IP、原始 User-Agent、viewerToken 或 adminToken。
 *   2. 汇总当前在线控制端列表与分类计数 `{ total, web, phone, tablet }`，按接收连接标出 `self: true/false`。
 *   3. 汇总部署端的可达访问地址（`publicUrl`：配置项/实时 Cloudflare 随机隧道/本机存活隧道记录；
 *      `lanUrls`：本机局域网 IPv4 候选，自动过滤 198.18.0.0/15 代理 TUN 假 IP 与回环地址），
 *      供网页/App「设备 › 远程控制设备 › 添加控制设备」生成可跨设备扫码加入的二维码。
 *
 * 本模块完全自包含于 `relay/`，不依赖 `deploy/`，云服务器只部署 `relay/*.js` 亦可直接运行。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { hasCap, send } = require("./wire");

const VIRTUAL_IFACE_TOKENS = [
  "utun", "tun", "tap", "wg", "tailscale", "docker", "br-", "veth",
  "virbr", "vmnet", "vbox", "vethernet", "hyper-v", "wsl", "bridge", "awdl", "llw", "lo",
];

const VALID_CATEGORIES = new Set(["web", "phone", "tablet"]);
const VALID_APP_KINDS = new Set(["web", "android_app", "ios_app", "pwa"]);
const VALID_PLATFORMS = new Set(["macos", "windows", "linux", "ios", "ipados", "android", "unknown"]);

function cleanShortText(raw, maxLen = 48) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, maxLen);
}

/** 规范化公开/局域网访问基址：只允许 http/https，补齐末尾斜杠并剔除 query/hash。 */
function normalizeAccessOrigin(raw) {
  const trimmed = cleanShortText(raw, 256);
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (!parsed.host) return "";
  const cleanPath = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") + "/" : "/";
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

/** 从 HTTP User-Agent 解析控制端分类、系统与浏览器（旧客户端不传扩展 client 字段时的服务端兜底）。 */
function parseControllerFromUa(userAgent) {
  const ua = String(userAgent || "");
  let category = "web";
  let platform = "unknown";
  let browser = "Browser";

  if (/iPad/i.test(ua)) {
    category = "tablet";
    platform = "ipados";
  } else if (/iPhone|iPod/i.test(ua)) {
    category = "phone";
    platform = "ios";
  } else if (/Android/i.test(ua)) {
    platform = "android";
    category = /Mobile/i.test(ua) && !/Tablet/i.test(ua) ? "phone" : "tablet";
  } else if (/Tablet|PlayBook|Silk|Kindle/i.test(ua)) {
    category = "tablet";
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    platform = "macos";
  } else if (/Windows/i.test(ua)) {
    platform = "windows";
  } else if (/Linux|X11|CrOS/i.test(ua)) {
    platform = "linux";
  }

  if (/EdgA?|EdgiOS|Edge\//i.test(ua)) browser = "Edge";
  else if (/Firefox|FxiOS/i.test(ua)) browser = "Firefox";
  else if (/OPR\/|Opera/i.test(ua)) browser = "Opera";
  else if (/Chrome|CriOS/i.test(ua)) browser = "Chrome";
  else if (/Safari/i.test(ua) && (platform === "macos" || platform === "ios" || platform === "ipados")) browser = "Safari";
  else if (/AppleWebKit/i.test(ua) && (platform === "ios" || platform === "ipados")) browser = "WebView";

  return { category, platform, browser, appKind: "web" };
}

function platformDisplayName(platform, category) {
  if (platform === "macos") return "macOS";
  if (platform === "windows") return "Windows";
  if (platform === "linux") return "Linux";
  if (platform === "ipados") return "iPad";
  if (platform === "ios") return category === "tablet" ? "iPad" : "iPhone";
  if (platform === "android") return category === "tablet" ? "Android 平板" : "Android 手机";
  if (category === "phone") return "手机";
  if (category === "tablet") return "平板";
  return "Web";
}

function normalizeDeclaredCategory(raw) {
  const s = cleanShortText(raw, 24).toLowerCase();
  if (s === "phone" || s === "mobile" || s === "ios" || s === "android") return "phone";
  if (s === "tablet" || s === "ipad") return "tablet";
  if (s === "web" || s === "desktop" || s === "browser") return "web";
  return "";
}

function normalizeDeclaredPlatform(raw) {
  const s = cleanShortText(raw, 24).toLowerCase();
  if (s === "darwin" || s === "mac" || s === "macos") return "macos";
  if (s === "win32" || s === "win" || s === "windows") return "windows";
  if (s === "linux") return "linux";
  if (s === "ipados" || s === "ipad") return "ipados";
  if (s === "ios" || s === "iphone") return "ios";
  if (s === "android") return "android";
  return "";
}

function defaultControllerLabel({ category, appKind, platform, browser }) {
  if (appKind === "ios_app") return category === "tablet" ? "iPad · iOS App" : "iPhone · iOS App";
  if (appKind === "android_app") return category === "tablet" ? "Android 平板 · App" : "Android 手机 · App";
  const plat = platformDisplayName(platform, category);
  if (appKind === "pwa") return `${plat} · PWA`;
  if (browser && browser !== "Browser" && browser !== plat) return `${plat} · ${browser}`;
  return plat === "Web" ? "Web 浏览器" : `${plat} · Web`;
}

/**
 * 结合客户端握手 `client` 字段与 HTTP `User-Agent`，生成单条在线控制端元数据。
 * 只保留展示必需的白名单字段，不保存 IP 或完整 UA 字符串。
 */
function createControllerMeta(clientHello, userAgent, options = {}) {
  const fromUa = parseControllerFromUa(userAgent);
  const raw = clientHello && typeof clientHello === "object" ? clientHello : {};
  const declaredApp = cleanShortText(raw.appKind, 24).toLowerCase();
  const appKind = VALID_APP_KINDS.has(declaredApp) ? declaredApp : fromUa.appKind;

  let platform = normalizeDeclaredPlatform(raw.platform) || fromUa.platform;
  if (appKind === "android_app") platform = "android";
  else if (appKind === "ios_app" && platform !== "ipados") platform = "ios";
  if (!VALID_PLATFORMS.has(platform)) platform = "unknown";

  let category = normalizeDeclaredCategory(raw.deviceType) || fromUa.category;
  if ((appKind === "android_app" || appKind === "ios_app") && category === "web") {
    category = platform === "ipados" ? "tablet" : "phone";
  }
  if (!VALID_CATEGORIES.has(category)) category = "web";

  const browser = cleanShortText(raw.browser, 32) || (appKind === "android_app" || appKind === "ios_app" ? "Pi-Remote App" : fromUa.browser);
  const declaredLabel = cleanShortText(raw.label, 48);
  const label = declaredLabel || defaultControllerLabel({ category, appKind, platform, browser });
  const version = cleanShortText(raw.version, 24) || "";
  const instanceId = cleanShortText(raw.instanceId, 64) || "";
  const id = "ctrl_" + crypto.randomBytes(6).toString("hex");
  const connectedAt = Number(options.now) || Date.now();

  return { id, instanceId, category, appKind, platform, browser, label, version, connectedAt };
}

/** 生成当前在线控制端快照与分类汇总；为每条接收连接标出 `self`。 */
function buildControllersSnapshot(viewers, selfSocket) {
  const items = [];
  const counts = { total: 0, web: 0, phone: 0, tablet: 0 };
  for (const ws of viewers || []) {
    if (!ws || ws.readyState !== 1) continue;
    const st = ws._state;
    if (!st || !st.authed) continue;
    const meta = st.controller || createControllerMeta(st.client, ws._userAgent || "", { now: st.connectedAt });
    if (!st.controller) st.controller = meta;
    const category = VALID_CATEGORIES.has(meta.category) ? meta.category : "web";
    counts.total += 1;
    counts[category] += 1;
    items.push({
      id: meta.id,
      category,
      appKind: meta.appKind || "web",
      platform: meta.platform || "unknown",
      browser: meta.browser || "",
      label: meta.label || defaultControllerLabel(meta),
      version: meta.version || "",
      connectedAt: meta.connectedAt || 0,
      currentRoomId: ws._room && ws._room.id ? ws._room.id : null,
      self: ws === selfSocket,
    });
  }
  items.sort((a, b) => {
    if (a.self !== b.self) return a.self ? -1 : 1;
    return (b.connectedAt || 0) - (a.connectedAt || 0);
  });
  return { controllers: items, counts };
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

/** 探测本机免服务器模式 `attach --tunnel` 正在运行的临时随机域名（验证 PID 存活）。 */
function readActiveLocalTunnelUrl(viewerPort, deps = {}) {
  const env = deps.env || process.env;
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  const file = deps.keeperStateFile || path.join(agentDir, "pi-remote-local.json");
  try {
    if (!fs.existsSync(file)) return "";
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || !parsed.tunnelUrl) return "";
    if (parsed.tunnelPid && !(deps.pidAlive || pidAlive)(parsed.tunnelPid)) return "";
    if (parsed.viewerPort && Number(parsed.viewerPort) !== Number(viewerPort)) return "";
    return normalizeAccessOrigin(parsed.tunnelUrl);
  } catch {
    return "";
  }
}

/** 探测本机可用局域网 IPv4 地址，排除回环、link-local 与代理 TUN 假 IP（198.18.0.0/15），物理网卡优先。 */
function detectLanUrls(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  let interfaces = {};
  try {
    interfaces = typeof deps.networkInterfaces === "function" ? deps.networkInterfaces() : os.networkInterfaces();
  } catch {
    return [];
  }
  const seen = new Set();
  const candidates = [];
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    const lower = String(name || "").toLowerCase();
    const isVirtual = VIRTUAL_IFACE_TOKENS.some((tok) => lower.includes(tok));
    for (const info of addrs || []) {
      const isV4 = info && (info.family === "IPv4" || info.family === 4);
      if (!isV4 || info.internal) continue;
      const addr = String(info.address || "").trim();
      if (!addr || addr.startsWith("127.") || addr.startsWith("169.254.")) continue;
      if (addr.startsWith("198.18.") || addr.startsWith("198.19.")) continue;
      if (seen.has(addr)) continue;
      seen.add(addr);
      let score = isVirtual ? 0 : 40;
      if (addr.startsWith("192.168.")) score += 10;
      else if (addr.startsWith("10.")) score += 8;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) score += 6;
      candidates.push({ addr, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.addr.localeCompare(b.addr));
  return candidates.slice(0, 5).map((c) => `http://${c.addr}:${port}/`);
}

/** 汇总部署端当前可达的访问源（公网/临时随机域名 + 局域网地址），供「添加控制设备」生成二维码。 */
function resolveDeploymentAccess(config, relayContext, deps = {}) {
  const viewerPort = Number(deps.viewerPort || (relayContext && relayContext.viewerPort) || (config && config.viewerPort)) || 7002;
  const livePublic = normalizeAccessOrigin(relayContext && relayContext.publicUrl);
  const cfgPublic = normalizeAccessOrigin(config && config.publicUrl);
  const keeperTunnel = !livePublic && !cfgPublic ? readActiveLocalTunnelUrl(viewerPort, deps) : "";
  const publicUrl = livePublic || cfgPublic || keeperTunnel || "";
  const lanUrls = detectLanUrls(viewerPort, deps);
  const serverName = cleanShortText((config && config.serverName) || "", 64);
  return { publicUrl, lanUrls, viewerPort, serverName };
}

/** 合并同 tick 多次连接变更，向声明 `viewer.controllers` 或订阅过名册的控制端广播最新列表。 */
function createControllersBroadcaster(rooms, config, relayContext, deps = {}) {
  let scheduled = false;
  return function broadcastControllers() {
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      const recipients = [];
      for (const ws of rooms.viewers) {
        if (!ws || ws.readyState !== 1) continue;
        if (hasCap(ws, "viewer.controllers") || ws._controllersSubscribed) recipients.push(ws);
      }
      if (!recipients.length) return;
      const access = resolveDeploymentAccess(config, relayContext, deps);
      for (const ws of recipients) {
        const snap = buildControllersSnapshot(rooms.viewers, ws);
        send(ws, { type: "controllers_update", controllers: snap.controllers, counts: snap.counts, access }, config);
      }
    });
  };
}

module.exports = {
  normalizeAccessOrigin,
  parseControllerFromUa,
  createControllerMeta,
  buildControllersSnapshot,
  readActiveLocalTunnelUrl,
  detectLanUrls,
  resolveDeploymentAccess,
  createControllersBroadcaster,
};
