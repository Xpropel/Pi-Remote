"use strict";
/**
 * relay/controllers.js -- Online roster and deployment access origins for remote controllers (Web / Phone / Tablet / native App).
 *
 * Responsibilities (v2.2.2):
 *   1. Normalize each online viewer connection's controller profile from the auth handshake `client`
 *      field and HTTP `User-Agent` (category: web | phone | tablet; appKind: web | android_app | ios_app | pwa;
 *      platform / browser / label), never exposing IP, raw User-Agent, viewerToken, or adminToken.
 *   2. Aggregate the current online controller list and category counts `{ total, web, phone, tablet }`,
 *      marking `self: true/false` per recipient socket.
 *   3. Aggregate reachable deployment origins (`publicUrl`: configured / live Cloudflare ephemeral tunnel /
 *      local active tunnel state file; `lanUrls`: local IPv4 candidates excluding 198.18.0.0/15 proxy TUN
 *      fake IPs and loopback) for the Devices > Remote Controllers > Add Controller QR code.
 *
 * Self-contained under `relay/` with no dependency on `deploy/`, so cloud deployments shipping only
 * `relay/*.js` work out of the box.
 */
const fs = require("node:fs");
const os = require("node:os");
const { keeperFile, viewerAddress, lanIpv6Candidates } = require("./access");
const { isTailscaleIpv4, tailscaleInterfaces } = require("./tailscale");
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

/** Normalize public/LAN access origins: http/https only, ensure trailing slash, strip query/hash. */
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

/** Parse controller category, OS, and browser from HTTP User-Agent (server fallback for older clients omitting `client`). */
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
  if (platform === "android") return category === "tablet" ? "Android Tablet" : "Android Phone";
  if (category === "phone") return "Phone";
  if (category === "tablet") return "Tablet";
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
  if (appKind === "android_app") return category === "tablet" ? "Android Tablet · App" : "Android Phone · App";
  const plat = platformDisplayName(platform, category);
  if (appKind === "pwa") return `${plat} · PWA`;
  if (browser && browser !== "Browser" && browser !== plat) return `${plat} · ${browser}`;
  return plat === "Web" ? "Web Browser" : `${plat} · Web`;
}

/**
 * Combine the handshake `client` object and HTTP `User-Agent` to build a single controller entry.
 * Keeps only whitelisted display fields; never stores IPs or raw UA strings.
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

/** Build the current online controllers snapshot and category counts, flagging `self` per recipient socket. */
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

/** Probe the active ephemeral tunnel URL for local serverless `attach --tunnel` mode (verifying PID liveness). */
function readActiveLocalTunnelUrl(viewerPort, deps = {}) {
  const env = deps.env || process.env;
  try {
    const file = deps.keeperStateFile || keeperFile(env);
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

/** Probe usable local LAN IPv4 addresses, excluding loopback, link-local, and proxy TUN fake IPs (198.18.0.0/15); physical interfaces rank first. */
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
      if (isTailscaleIpv4(addr)) continue;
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

/** Probe Tailscale IPv4 URLs (100.64.0.0/10) separately from LAN URLs so non-Tailscale phones never scan them by mistake. */
function detectTailscaleUrls(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  const ifaces = tailscaleInterfaces(typeof deps.networkInterfaces === "function" ? deps.networkInterfaces : undefined);
  return ifaces.slice(0, 3).map((item) => `http://${item.address}:${port}/`);
}

/** Probe opt-in IPv6 LAN URLs (ULA or local /64 prefix; excludes link-local and Tailscale ULA). */
function detectIpv6LanUrls(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  const list = lanIpv6Candidates(typeof deps.networkInterfaces === "function" ? deps.networkInterfaces : undefined);
  return list.slice(0, 3).map((item) => `http://[${item.address}]:${port}/`);
}

/** Aggregate reachable deployment access origins (public/tunnel URL + LAN URLs + Tailscale + opt-in IPv6 LAN) for the Add Controller QR code. */
function resolveDeploymentAccess(config, relayContext, deps = {}) {
  const viewerPort = Number(deps.viewerPort || (relayContext && relayContext.viewerPort) || (config && config.viewerPort)) || 7002;
  const livePublic = normalizeAccessOrigin(relayContext && relayContext.publicUrl);
  const cfgPublic = normalizeAccessOrigin(config && config.publicUrl);
  const keeperTunnel = !livePublic && !cfgPublic ? readActiveLocalTunnelUrl(viewerPort, deps) : "";
  const publicUrl = livePublic || cfgPublic || keeperTunnel || "";
  const selected = viewerAddress(config, deps.networkInterfaces);
  // Personal LAN access is advertised only after the additional listener is live (private-subnet shares the main listener).
  const usesPinnedLan = !!config?.personalAccess && config?.lanPolicy !== "private-subnet" && config?.lanPolicy !== "off";
  const bound = !usesPinnedLan || relayContext?.lanAddress === selected;
  const lanUrls = selected === null ? detectLanUrls(viewerPort, deps) :
    selected && bound ? [`http://${selected}:${viewerPort}/`] : [];
  let publicIsTs = false;
  try {
    if (publicUrl && /\.ts\.net$/i.test(new URL(publicUrl).hostname)) publicIsTs = true;
  } catch {}
  const liveTsServe = normalizeAccessOrigin(relayContext && relayContext.tailscaleServeUrl);
  const tailscaleUrl = liveTsServe || (publicIsTs ? publicUrl : "");
  const host = String(config?.viewerHost || "0.0.0.0").trim();
  const strictLocalOnly = config?.personalAccess === "local" && config?.deploymentMode !== "tailscale" && config?.lanPolicy !== "private-subnet";
  // Raw Tailscale IP URLs (http://100.x:port/) require the listener to actually accept on that interface.
  // HTTPS `tailscaleUrl` (via `tailscale serve`) proxies to 127.0.0.1 and works cleanly alongside personalAccess.
  const allowTsUrls = !strictLocalOnly && config?.lanPolicy !== "off" &&
    (host === "0.0.0.0" || host === "::" || isTailscaleIpv4(host));
  const tailscaleUrls = allowTsUrls
    ? (isTailscaleIpv4(host) ? [`http://${host}:${viewerPort}/`] : detectTailscaleUrls(viewerPort, deps))
    : [];
  const ipv6Urls = config?.allowIpv6Lan === true && (host === "::" || config?.lanPolicy === "private-subnet")
    ? detectIpv6LanUrls(viewerPort, deps)
    : [];
  const serverName = cleanShortText((config && config.serverName) || "", 64);
  return {
    publicUrl,
    lanUrls,
    viewerPort,
    serverName,
    ...(tailscaleUrl ? { tailscaleUrl } : {}),
    ...(tailscaleUrls.length ? { tailscaleUrls } : {}),
    ...(ipv6Urls.length ? { ipv6Urls } : {}),
  };
}

/** Coalesce multiple connection changes in the same tick and broadcast the latest roster to controllers declaring `viewer.controllers` or subscribed. */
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
  detectTailscaleUrls,
  detectIpv6LanUrls,
  resolveDeploymentAccess,
  createControllersBroadcaster,
};
