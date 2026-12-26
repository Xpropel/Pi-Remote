"use strict";
// A controller describes one authenticated viewer connection. Present
// the display metadata for this account and reachable deployment origins
// only while a device list is open. Never publish room ids or credentials.
const fs = require("node:fs");
const os = require("node:os");
const { keeperFile, viewerAddress, viewerIpv6Candidates, usesPinnedViewer, lanIpv6Candidates } = require("./access");
const { isTailscaleIpv4, tailscaleInterfaces } = require("./tailscale");
const crypto = require("node:crypto");
const { hasCap, send } = require("./wire");
const { ReadFailure } = require("./api/replies");
const { controllerUpdate, controllerAccess, viewerEndpoints } = require("./api/contract.mjs");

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
  const id = "ctrl_" + crypto.randomBytes(6).toString("hex");
  const connectedAt = Number(options.now) || Date.now();

  return { id, category, appKind, platform, browser, label, version, connectedAt };
}

function controllersFor(viewers, accountId) {
  const items = [];
  for (const ws of viewers) {
    const state = ws?._state;
    if (ws?.readyState !== 1 || !state?.authed || state.accountId !== accountId || !state.controller) continue;
    const { id, category, appKind, platform, browser, label, version, connectedAt } = state.controller;
    items.push({ id, category, appKind, platform, browser, label, version, connectedAt });
  }
  return items.sort((left, right) => right.connectedAt - left.connectedAt);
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
  // LAN, Tailscale and IPv6 must refer to the same interface snapshot.
  // Avoid several synchronous OS lookups in a single directory change.
  const interfaces = deps.networkInterfaces || os.networkInterfaces;
  let snapshot;
  deps = { ...deps, networkInterfaces() {
    if (!snapshot) {
      try { snapshot = interfaces() || {}; } catch { snapshot = {}; }
    }
    return snapshot;
  } };
  const viewerPort = Number(deps.viewerPort || (relayContext && relayContext.viewerPort) || (config && config.viewerPort)) || 7002;
  const livePublic = normalizeAccessOrigin(relayContext && relayContext.publicUrl);
  const cfgPublic = normalizeAccessOrigin(config && config.publicUrl);
  const keeperTunnel = !livePublic && !cfgPublic ? readActiveLocalTunnelUrl(viewerPort, deps) : "";
  const publicUrl = livePublic || cfgPublic || keeperTunnel || "";
  const selected = viewerAddress(config, deps.networkInterfaces);
  // Personal LAN access is advertised only after the additional listener is live (private-subnet shares the main listener).
  const usesPinnedLan = usesPinnedViewer(config);
  const bound = !usesPinnedLan || relayContext?.lanAddress === selected;
  const lanUrls = selected === null ? detectLanUrls(viewerPort, deps) :
    selected && bound ? [`http://${selected}:${viewerPort}/`] : [];
  let publicIsTs = false;
  try {
    if (publicUrl && /\.ts\.net$/i.test(new URL(publicUrl).hostname)) publicIsTs = true;
  } catch {}
  const liveTsServe = normalizeAccessOrigin(relayContext && relayContext.tailscaleServeUrl);
  const tailscaleUrl = liveTsServe || (publicIsTs ? publicUrl : "");
  const host = String(config?.viewerHost || "127.0.0.1").trim();
  const strictLocalOnly = config?.personalAccess === "local" && config?.deploymentMode !== "tailscale" && config?.lanPolicy !== "private-subnet";
  // Raw Tailscale IP URLs (http://100.x:port/) require the listener to actually accept on that interface.
  // HTTPS `tailscaleUrl` (via `tailscale serve`) proxies to 127.0.0.1 and works cleanly alongside personalAccess.
  const allowTsUrls = !strictLocalOnly && config?.lanPolicy !== "off" &&
    (host === "0.0.0.0" || host === "::" || isTailscaleIpv4(host));
  const tailscaleUrls = allowTsUrls
    ? (isTailscaleIpv4(host) ? [`http://${host}:${viewerPort}/`] : detectTailscaleUrls(viewerPort, deps))
    : [];
  const ipv6Urls = viewerIpv6Candidates(config, deps.networkInterfaces)
    .slice(0, 3).map(item => `http://[${item.address}]:${viewerPort}/`);
  const serverName = cleanShortText((config && config.serverName) || "", 64);
  return {
    publicUrl,
    lanUrls: lanUrls.slice(0, 32),
    viewerPort,
    serverName,
    ...(tailscaleUrl ? { tailscaleUrl } : {}),
    ...(tailscaleUrls.length ? { tailscaleUrls: tailscaleUrls.slice(0, 32) } : {}),
    ...(ipv6Urls.length ? { ipv6Urls } : {}),
  };
}

/** One watch per connection. Group by account before taking a snapshot
 * and serialize once per group. A controller does not have to watch the
 * directory in order to appear in it. */
class ControllerDirectory {
  constructor(rooms, config, context, deps = {}) {
    this.rooms = rooms;
    this.config = config;
    this.context = context;
    this.deps = deps;
    this.watchers = new Map();
    this.revision = 0;
    this.addressChange = false;
    this.dirty = new Set();
    this.scheduled = false;
  }

  // The locations needed for automatic reconnection are independent of
  // a directory subscription. Share one observation across a burst of
  // handshakes, but never keep using it after an address change.
  access() {
    if (this.currentAccess) return this.currentAccess;
    const access = resolveDeploymentAccess(this.config, this.context, this.deps);
    if (!controllerAccess.is(access)) return null;
    this.currentAccess = access;
    setImmediate(() => {
      if (this.currentAccess === access) this.currentAccess = null;
    });
    return access;
  }

  endpoints(accountId) {
    const data = { accountId, relayId: this.context.relayId, access: this.access() };
    return viewerEndpoints.is(data) ? data : null;
  }

  endpointsChanged() {
    this.currentAccess = null;
    this.addressChange = true;
    this.changed();
  }

  snapshot(accountId, access) {
    const controllers = controllersFor(this.rooms.viewers, accountId);
    return { accountId, revision: ++this.revision, controllers, access };
  }

  watch(socket, accountId) {
    const state = socket._state;
    if (!hasCap(socket, "viewer.controllers")) throw new ReadFailure("unsupported");
    if (!accountId || state?.accountId !== accountId || !state.authed || !state.controller ||
        socket.readyState !== 1 || !this.rooms.viewers.has(socket)) throw new ReadFailure("session_switched");
    const data = this.snapshot(accountId, this.access());
    if (!controllerUpdate.is(data)) throw new ReadFailure("server_error");
    this.watchers.set(socket, accountId);
    return { ...data, selfId: state.controller.id };
  }

  unwatch(socket) {
    this.watchers.delete(socket);
  }

  changed(accountId) {
    if (!this.watchers.size && !this.addressChange) return;
    if (accountId) this.dirty.add(accountId);
    else for (const owner of this.watchers.values()) this.dirty.add(owner);
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      const dirty = this.dirty;
      const changed = this.addressChange;
      this.addressChange = false;
      this.dirty = new Set();
      if (this.rooms.disposed || this.rooms.shuttingDown) return;
      const frames = new Map();
      let access;
      if (changed) {
        for (const socket of this.rooms.viewers) {
          const owner = socket._state?.accountId;
          if (!owner || !socket._state.authed || socket.readyState !== 1 || !hasCap(socket, "viewer.endpoints")) continue;
          if (!frames.has(owner)) {
            const data = this.endpoints(owner);
            frames.set(owner, data ? JSON.stringify({ type: "update", op: "viewer.endpoints", data }) : null);
          }
          const frame = frames.get(owner);
          if (frame) send(socket, frame, this.config);
        }
        frames.clear();
      }
      for (const [socket, owner] of this.watchers) {
        const state = socket._state;
        if (!state?.authed || socket.readyState !== 1 || state.accountId !== owner || !this.rooms.viewers.has(socket)) {
          this.watchers.delete(socket);
          continue;
        }
        if (!dirty.has(owner)) continue;
        if (!frames.has(owner)) {
          access ??= this.access();
          const data = this.snapshot(owner, access);
          frames.set(owner, controllerUpdate.is(data) ? JSON.stringify({ type: "update", op: "controllers", data }) : null);
        }
        const frame = frames.get(owner);
        if (frame) send(socket, frame, this.config);
      }
    });
  }
}

module.exports = {
  normalizeAccessOrigin,
  parseControllerFromUa,
  createControllerMeta,
  readActiveLocalTunnelUrl,
  detectLanUrls,
  detectTailscaleUrls,
  detectIpv6LanUrls,
  resolveDeploymentAccess,
  ControllerDirectory,
};
