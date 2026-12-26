"use strict";
/**
 * deploy/lib/local-qr.cjs -- shared mobile QR-code join helpers for local / temporary-domain deployments.
 *
 * Shared by:
 *   - relay/server.js (`npm run relay:qr` / `npm run relay:tunnel` / `--public-url`)
 *   - deploy/attach.cjs & deploy/lib/attach-local-mode.cjs (`--tunnel` / `--qr` / `--share`)
 *   - deploy/qr.cjs (standalone CLI for local / Docker / custom temporary domains)
 *
 * Three QR payload modes:
 *   1) One-tap join URL: `<origin>/#t=<viewerToken>`
 *      - Mobile browser camera scan: extracts `#t=` on boot and immediately strips it via `history.replaceState`
 *        so the fragment is never sent over HTTP to Cloudflare or reverse proxy logs.
 *      - Android / iOS App "Scan to fill": parses server URL and token and connects directly.
 *   2) Native App deep link: `pi-remote://connect?url=<origin>&token=<viewerToken>&name=<serverName>`
 *      - Opens the installed Android / iOS Pi-Remote App directly when scanned with the system camera.
 *   3) URL only (no token): `<origin>/`
 *      - Safe for screen sharing or displaying the address publicly.
 *
 * Security principles:
 *   - Plain terminal lines print only clean URLs and never echo `viewerToken`.
 *   - The QR window binds only to `127.0.0.1`, and `GET /state` never returns `viewerToken`;
 *     "Copy join link" fetches it on demand via `POST /copy-link` guarded by a same-origin random nonce.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const dgram = require("node:dgram");

const ROOT = path.resolve(__dirname, "..", "..");

function loadQrLib() {
  const qrPath = path.join(__dirname, "..", "qrcode.js");
  if (!fs.existsSync(qrPath)) return null;
  try {
    return require(qrPath);
  } catch {
    return null;
  }
}

function loadCloudflaredLib() {
  const cfPath = path.join(__dirname, "..", "cloudflared.cjs");
  if (!fs.existsSync(cfPath)) return null;
  try {
    return require(cfPath);
  } catch {
    return null;
  }
}

/** Normalize a public/LAN viewer origin: allow only http/https, ensure trailing slash, strip query/hash. */
function normalizeViewerOrigin(raw) {
  const trimmed = String(raw == null ? "" : raw).trim();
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

/**
 * Universal one-tap mobile join URL (browser + App):
 *   with viewerToken -> `<origin>#t=<token>` (passed via URL fragment, never sent in HTTP logs)
 *   without viewerToken -> `<origin>`
 */
function buildMobileJoinUrl(origin, viewerToken) {
  const clean = normalizeViewerOrigin(origin);
  if (!clean) return "";
  const tok = String(viewerToken == null ? "" : viewerToken).trim();
  if (!tok) return clean;
  return `${clean}#t=${encodeURIComponent(tok)}`;
}

/**
 * Native mobile App (Android / iOS) deep link:
 *   `pi-remote://connect?url=<origin>[&token=<viewerToken>][&name=<serverName>]`
 * Scanning with the system camera launches the installed Pi-Remote App directly.
 */
function buildAppDeepLink(origin, options = {}) {
  const clean = normalizeViewerOrigin(origin);
  if (!clean) return "";
  const baseNoTrailing = clean.endsWith("/") && new URL(clean).pathname === "/" ? clean.slice(0, -1) : clean;
  const params = new URLSearchParams();
  params.set("url", baseNoTrailing);
  const tok = String(options.viewerToken == null ? "" : options.viewerToken).trim();
  if (tok) params.set("token", tok);
  const name = String(options.serverName == null ? "" : options.serverName)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 64)
    .replace(/[\uD800-\uDBFF]$/, "");
  if (name) params.set("name", name);
  return `pi-remote://connect?${params.toString()}`;
}

/** Choose ECC level adaptively by payload size: M for short URLs, L for longer tokenized URLs to keep QR compact. */
function pickEccLevel(text, explicitEcc) {
  if (explicitEcc) return explicitEcc;
  const bytes = Buffer.byteLength(String(text || ""), "utf8");
  return bytes > 64 ? "L" : "M";
}

/** Generate an inline SVG QR code; returns "" if oversized or qrcode.js is missing. */
function qrSvgForText(text, opts = {}) {
  if (!text) return "";
  const qr = loadQrLib();
  if (!qr) return "";
  try {
    const ecc = pickEccLevel(text, opts.ecc);
    const matrix = qr.createQrMatrix(String(text), ecc);
    return qr.matrixToSvg(matrix.modules, {
      quiet: opts.quiet == null ? 4 : opts.quiet,
      dark: opts.dark,
      light: opts.light,
    });
  } catch {
    return "";
  }
}

/**
 * Print a Unicode half-block QR code in the terminal.
 * Adapts quiet zone to terminal width: prefers 4 modules, tightening to 2 or 1 so ~100-byte
 * tunnel URL + token payloads still fit inside an 80-column terminal.
 */
function printTerminalQr(text, { out, terminalWidth = 80, ecc, maxVersion = 16 } = {}) {
  const qr = loadQrLib();
  if (!qr || !text || typeof out !== "function") return { printed: false, width: 0, version: 0 };
  const widthLimit = Math.max(20, Number(terminalWidth) || 80);
  try {
    const level = pickEccLevel(text, ecc);
    const m = qr.createQrMatrix(String(text), level);
    if (m.version > maxVersion) return { printed: false, width: 0, version: m.version };
    for (const quiet of [4, 2, 1]) {
      const lines = qr.matrixToTerminalLines(m.modules, { quiet });
      if (lines.length && lines[0].length <= widthLimit) {
        for (const line of lines) out(line);
        return { printed: true, width: lines[0].length, version: m.version };
      }
    }
    return { printed: false, width: m.size + 2, version: m.version };
  } catch {
    return { printed: false, width: 0, version: 0 };
  }
}

/* ---------------- Lightweight LAN IP probe (standalone to avoid circular deps with attach-local-mode) ---------------- */

const VIRTUAL_IFACE_TOKENS = ["utun", "tun", "tap", "wg", "tailscale", "docker", "br-", "veth", "virbr", "vmnet", "vbox", "vethernet", "hyper-v", "wsl", "bridge", "awdl", "llw", "lo"];

function rankLanCandidates(interfaces, defaultAddress = "") {
  const seen = new Set();
  const list = [];
  for (const [name, addrs] of Object.entries(interfaces || {})) {
    const lower = String(name || "").toLowerCase();
    const isVirtual = VIRTUAL_IFACE_TOKENS.some((tok) => lower.includes(tok));
    for (const info of addrs || []) {
      const fam = info && (info.family === "IPv4" || info.family === 4);
      if (!fam || info.internal) continue;
      const addr = String(info.address || "").trim();
      if (!addr || addr.startsWith("169.254.") || addr.startsWith("127.")) continue;
      // 198.18.0.0/15 (RFC 2544) is commonly used by proxy TUN modes (Clash/Surge/sing-box) as fake IPs unreachable on LAN.
      if (addr.startsWith("198.18.") || addr.startsWith("198.19.")) continue;
      // Exclude Tailscale CGNAT (100.64.0.0/10) from plain LAN candidates; Tailscale URLs are offered separately.
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr)) continue;
      if (seen.has(addr)) continue;
      seen.add(addr);
      let score = 0;
      if (defaultAddress && addr === defaultAddress) score += isVirtual ? 15 : 100;
      if (!isVirtual) score += 40;
      if (addr.startsWith("192.168.")) score += 10;
      else if (addr.startsWith("10.")) score += 8;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) score += 6;
      list.push({ address: addr, iface: name, score });
    }
  }
  list.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return list;
}

function probeDefaultRouteAddress(timeoutMs = 250) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (addr) => {
      if (settled) return;
      settled = true;
      resolve(addr || "");
    };
    let sock;
    try {
      sock = dgram.createSocket("udp4");
    } catch {
      return done("");
    }
    const timer = setTimeout(() => {
      try { sock.close(); } catch {}
      done("");
    }, timeoutMs);
    if (timer.unref) timer.unref();
    sock.once("error", () => {
      clearTimeout(timer);
      try { sock.close(); } catch {}
      done("");
    });
    try {
      sock.connect(80, "1.1.1.1", () => {
        let addr = "";
        try { addr = sock.address().address || ""; } catch {}
        clearTimeout(timer);
        try { sock.close(); } catch {}
        done(addr);
      });
    } catch {
      clearTimeout(timer);
      try { sock.close(); } catch {}
      done("");
    }
  });
}

async function detectLanOrigin(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  const defaultAddr = deps.defaultRouteAddress !== undefined
    ? String(deps.defaultRouteAddress || "")
    : await probeDefaultRouteAddress();
  const ifaces = typeof deps.networkInterfaces === "function" ? deps.networkInterfaces() : os.networkInterfaces();
  const candidates = rankLanCandidates(ifaces, defaultAddr);
  const toUrl = (addr) => `http://${addr}:${port}/`;
  const primary = candidates[0] ? candidates[0].address : "";
  return {
    address: primary,
    origin: primary ? toUrl(primary) : "",
    candidates: candidates.map((c) => ({ address: c.address, iface: c.iface, url: toUrl(c.address) })),
    alternatives: candidates.slice(1).map((c) => toUrl(c.address)),
  };
}

async function lanRunning(_port, cfg) {
  const inspected = await require("../../relay/readiness").inspectRelay(cfg.localConfig || cfg);
  return inspected.state === "ready" && inspected.webReady && inspected.lanReady;
}

// A container can see a private bridge address that the phone cannot use.
// Keep the published mapping separate from the internal listener and tunnel.
function publishedViewer(env = {}) {
  const address = String(env.PI_REMOTE_VIEWER_BIND || "").trim();
  if (!address) return null;
  return { address, port: Number(env.PI_REMOTE_PUBLISHED_VIEWER_PORT || env.PI_REMOTE_VIEWER_PORT || 7002) };
}

async function lanForViewer(cfg, deps = {}, legacy = detectLanOrigin) {
  const port = Number(cfg.viewerPort) || 7002;
  const unavailable = hint => ({ address: "", origin: "", candidates: [], alternatives: [], hint });
  const access = require("../../relay/access");
  if (cfg.lanPolicy === "off") return unavailable("LAN access is disabled by the relay policy.");
  if (!cfg.personalAccess && cfg.publishedViewer) {
    const { address, port: publishedPort } = cfg.publishedViewer;
    if (!access.privateAddress(address) || !Number.isSafeInteger(publishedPort) || publishedPort < 1 || publishedPort > 65535) {
      return unavailable("No private phone address configured. Set PI_REMOTE_VIEWER_BIND to the Docker host's private IPv4 address and restart Compose, or supply a viewer URL.");
    }
    const origin = 'http://' + address + ':' + publishedPort + '/';
    return { address, origin, alternatives: [], candidates: [{ address, url: origin, origin }] };
  }
  const selected = access.viewerAddress(cfg, deps.networkInterfaces);
  if (selected === null) return legacy(port, deps);
  if (!selected) {
    return unavailable(cfg.personalAccess && cfg.personalAccess !== "local"
      ? "The selected LAN address is unavailable. Stop the relay and run npm run personal -- --lan to choose a new address."
      : "This viewer is local only. To connect a phone, stop the relay and run npm run personal -- --lan on a trusted network.");
  }
  if (access.usesPinnedViewer(cfg) && !await (deps.lanRunning || lanRunning)(port, cfg)) {
    return unavailable("LAN access is not active. Start Pi and check the relay before generating a phone link.");
  }
  const origin = `http://${selected}:${port}/`;
  return { address: selected, origin, alternatives: [], candidates: [{ address: selected, url: origin, origin }] };
}

// Only the explicitly selected LAN listener can be withdrawn at runtime.
// Once withdrawn, never advertise it again without a fresh session.
function watchLan(cfg, current, update, deps = {}) {
  if (!cfg.personalAccess || !current.origin) return () => {};
  let busy = false, stopped = false;
  const stop = () => { stopped = true; clearInterval(timer); };
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const next = await lanForViewer(cfg, deps);
      if (!stopped && !next.origin) { stop(); update(next); }
    } catch {
      if (!stopped) { stop(); update({ address: "", origin: "", alternatives: [], candidates: [], hint: "LAN status unavailable." }); }
    } finally { busy = false; }
  }, 2000);
  timer.unref?.();
  return stop;
}

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function cachedQrSvg(state, cacheKey, payload) {
  if (!payload) return "";
  state._svgCache = state._svgCache || {};
  const hit = state._svgCache[cacheKey];
  if (hit && hit.payload === payload) return hit.svg;
  const svg = qrSvgForText(payload);
  state._svgCache[cacheKey] = { payload, svg };
  return svg;
}

/**
 * `/state` payload for the share / local QR window:
 *   - Keeps `lanUrl` / `tunnelUrl` clean (no token) for compatibility with existing callers and tests.
 *   - Never exposes plaintext `viewerToken` in `/state` JSON.
 *   - When `viewerToken` is present, adds `lanJoinQrSvg` / `tunnelJoinQrSvg` (universal browser+App)
 *     and `lanAppQrSvg` / `tunnelAppQrSvg` (`pi-remote://` deep link), plus `hasJoinToken: true`.
 */
function buildQrWindowStateJson(state) {
  const lanUrl = state.lanUrl || "";
  const tunnelUrl = state.tunnel ? state.tunnel.url || "" : "";
  const viewerToken = state.urlOnlyQr ? "" : String(state.viewerToken || "").trim();
  const serverName = String(state.serverName || state.deviceName || "").trim();
  const hasJoinToken = Boolean(viewerToken);

  const lanJoinUrl = hasJoinToken && lanUrl ? buildMobileJoinUrl(lanUrl, viewerToken) : "";
  const lanAppUrl = lanUrl ? buildAppDeepLink(lanUrl, { viewerToken: hasJoinToken ? viewerToken : "", serverName }) : "";
  const tunnelJoinUrl = hasJoinToken && tunnelUrl ? buildMobileJoinUrl(tunnelUrl, viewerToken) : "";
  const tunnelAppUrl = tunnelUrl ? buildAppDeepLink(tunnelUrl, { viewerToken: hasJoinToken ? viewerToken : "", serverName }) : "";

  return {
    deviceName: state.deviceName || "",
    platformLabel: state.platformLabel || "",
    modeLabel: state.modeLabel || "Serverless (local) mode",
    hasJoinToken,
    lanUrl,
    lanCandidates: state.lanCandidates || [],
    lanHint: state.lanHint || "",
    lanQrSvg: cachedQrSvg(state, "lan", lanUrl),
    lanJoinQrSvg: cachedQrSvg(state, "lanJoin", lanJoinUrl),
    lanAppQrSvg: cachedQrSvg(state, "lanApp", lanAppUrl),
    tunnelStatus: state.tunnel ? state.tunnel.status || "off" : "off",
    tunnelUrl,
    tunnelQrSvg: cachedQrSvg(state, "tunnel", tunnelUrl),
    tunnelJoinQrSvg: cachedQrSvg(state, "tunnelJoin", tunnelJoinUrl),
    tunnelAppQrSvg: cachedQrSvg(state, "tunnelApp", tunnelAppUrl),
    tunnelError: state.tunnel && state.tunnel.error ? state.tunnel.error : "",
    tunnelLabel: state.tunnelLabel || "Public URL · Random temporary domain",
    serverNow: Date.now(),
  };
}

/** Build the copied URL on demand for local `127.0.0.1` `POST /copy-link` requests (not exposed cross-origin). */
function resolveCopyLink(state, { source = "tunnel", mode = "join" } = {}) {
  const rawOrigin = source === "lan" ? state.lanUrl || "" : (state.tunnel && state.tunnel.url) || "";
  const clean = normalizeViewerOrigin(rawOrigin);
  if (!clean) return "";
  const viewerToken = state.urlOnlyQr ? "" : String(state.viewerToken || "").trim();
  const serverName = String(state.serverName || state.deviceName || "").trim();
  if (mode === "url") return clean;
  if (mode === "app") return buildAppDeepLink(clean, { viewerToken, serverName });
  return buildMobileJoinUrl(clean, viewerToken);
}

/** Render the local 127.0.0.1 QR window page (shared by attach --share/--tunnel/--qr, relay --qr/--tunnel, and deploy/qr.cjs). */
function renderQrWindowPage(state, options = {}) {
  const initialJson = buildQrWindowStateJson(state);
  const initial = JSON.stringify(initialJson).replace(/</g, "\\u003c");
  const copyNonce = String(options.copyNonce || "");
  const deviceName = escapeHtml(state.deviceName || os.hostname() || "Pi-Remote");
  const subtitleMeta = escapeHtml(
    [state.platformLabel || "", state.modeLabel || "Serverless (local) mode"].filter(Boolean).join(" · "),
  );
  const titleText = escapeHtml(state.pageTitle || "Share Access URL");
  const subtitleText = escapeHtml(
    state.pageSubtitle ||
      "This computer is running Pi-Remote in serverless mode. Use the public URL when away and the LAN URL on the same Wi-Fi.",
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pi-Remote · ${titleText}</title>
<style>
  :root{
    --page-bg:#0e0e10; --main-bg:rgba(20,20,23,.62);
    --t1:#ededf0; --t2:#c9c9cf; --t3:#a9a9b1; --t4:#7c7c84; --t5:#5f5f66;
    --ink:#ececf1; --line:rgba(255,255,255,.08); --card-line:rgba(255,255,255,.07);
    --accent:#a78bfa; --accent-bg:rgba(167,139,250,.16); --wait:#e0a63f; --ok:#3fb96f;
    --font:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,"Roboto Mono",monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box;}
  body{ font-family:var(--font); color:var(--t1); background:var(--page-bg); -webkit-font-smoothing:antialiased; }
  .stage{
    min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:34px 20px 56px;
    background:
      radial-gradient(880px 520px at 10% -8%, rgba(106,74,224,.16), rgba(106,74,224,0) 60%),
      radial-gradient(760px 520px at 96% 108%, rgba(47,90,160,.12), rgba(47,90,160,0) 62%),
      linear-gradient(160deg,#17181b 0%,#0e0e10 58%,#101013 100%);
  }
  .win{
    width:430px; max-width:94vw; border-radius:16px; overflow:hidden; background:var(--main-bg);
    -webkit-backdrop-filter:blur(28px) saturate(1.2); backdrop-filter:blur(28px) saturate(1.2);
    border:1px solid var(--line); box-shadow:0 24px 64px rgba(0,0,0,.5), 0 4px 16px rgba(0,0,0,.35);
  }
  .whead{ display:flex; align-items:flex-start; padding:20px 22px 0; }
  .whead .tt{ flex:1; min-width:0; }
  .whead h1{ font-size:15.5px; font-weight:600; color:var(--t1); line-height:22px; }
  .whead .sub{ margin-top:4px; font-size:12.5px; line-height:18px; color:var(--t3); }
  .devrow{ margin:16px 22px 0; display:flex; align-items:center; gap:10px; background:rgba(255,255,255,.05); border-radius:10px; padding:9px 12px; }
  .devtile{ width:30px; height:30px; flex:none; border-radius:8px; background:rgba(255,255,255,.09); color:#dcdce0; display:flex; align-items:center; justify-content:center; }
  .devrow .dn{ flex:1; min-width:0; }
  .devrow .dn .n{ font-size:13.5px; font-weight:600; color:var(--t1); line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .devrow .dn .m{ font-size:11.5px; color:var(--t4); line-height:15px; margin-top:1px; }
  .ondot{ width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; }
  .devrow .st{ font-size:11.5px; color:var(--t3); flex:none; }
  .modes{ margin:14px 22px 0; display:flex; gap:6px; background:rgba(255,255,255,.04); border:1px solid var(--card-line); border-radius:10px; padding:4px; }
  .modebtn{
    flex:1; border:0; background:transparent; color:var(--t3); font-family:var(--font); font-size:12px; font-weight:500;
    padding:7px 6px; border-radius:7px; cursor:pointer; transition:all .15s ease;
  }
  .modebtn:hover{ color:var(--t1); }
  .modebtn.active{ background:var(--accent-bg); color:var(--t1); box-shadow:inset 0 0 0 1px rgba(167,139,250,.38); }
  .modehint{ margin:8px 22px 0; font-size:11.5px; line-height:16px; color:var(--t4); }
  .wbody{ padding:18px 22px 22px; }
  .seclab{ display:flex; align-items:baseline; justify-content:space-between; margin-bottom:10px; gap:8px; }
  .seclab .lb{ font-size:11px; letter-spacing:.08em; color:var(--t4); text-transform:uppercase; }
  .seclab .alt{ font-size:11.5px; color:var(--t5); }
  .seclab .alt.ready{ color:var(--ok); }
  .seclab .alt.waiting{ color:var(--wait); }
  .qrcard{ position:relative; width:260px; margin:0 auto; border-radius:12px; background:#f4f4f5; padding:20px; box-shadow:0 2px 10px rgba(0,0,0,.35); }
  .qrbox{ width:220px; height:220px; }
  .qrbox svg{ display:block; width:220px; height:220px; }
  .qrbox .empty{ width:220px; height:220px; display:flex; align-items:center; justify-content:center; color:#55555c; font-size:12.5px; text-align:center; padding:0 18px; line-height:19px; }
  .urlbox{
    margin-top:12px; text-align:center; font-family:var(--mono); font-size:12.5px; color:var(--ink);
    background:rgba(255,255,255,.04); border:1px solid var(--card-line); border-radius:10px; padding:9px 10px;
    word-break:break-all; line-height:18px;
  }
  .urlbox.dim{ color:var(--t5); font-family:var(--font); }
  .actrow{ margin-top:8px; display:flex; gap:8px; justify-content:center; flex-wrap:wrap; }
  .actbtn{
    border:1px solid var(--card-line); background:rgba(255,255,255,.05); color:var(--t2); font-family:var(--font);
    font-size:12px; padding:6px 11px; border-radius:8px; cursor:pointer; transition:background .15s ease, color .15s ease;
  }
  .actbtn:hover{ background:rgba(255,255,255,.1); color:var(--t1); }
  .actbtn:disabled{ opacity:.4; cursor:not-allowed; }
  .actbtn.primary{ border-color:rgba(167,139,250,.35); background:var(--accent-bg); color:var(--t1); }
  .divider{ height:1px; background:var(--card-line); margin:20px 0 18px; }
  .cand{ margin-top:8px; text-align:center; font-size:11.5px; line-height:17px; color:var(--t5); word-break:break-all; }
  .foot{ margin-top:12px; font-size:11.5px; line-height:16px; color:var(--t5); }
  .hidden{ display:none !important; }
</style>
</head>
<body>
<div class="stage">
  <section class="win" aria-label="Share access URL window">
    <div class="whead">
      <div class="tt">
        <h1>${titleText}</h1>
        <div class="sub">${subtitleText}</div>
      </div>
    </div>
    <div class="devrow">
      <div class="devtile">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 14h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      </div>
      <div class="dn">
        <div class="n">${deviceName}</div>
        <div class="m">${subtitleMeta}</div>
      </div>
      <span class="ondot" title="Online"></span><span class="st">Online</span>
    </div>
    <div class="modes" id="modes" role="tablist" aria-label="QR code mode">
      <button type="button" class="modebtn active" data-mode="join" role="tab" aria-selected="true">One-tap join</button>
      <button type="button" class="modebtn" data-mode="app" role="tab" aria-selected="false">App link</button>
      <button type="button" class="modebtn" data-mode="url" role="tab" aria-selected="false">URL only</button>
    </div>
    <div class="modehint" id="modehint"></div>
    <div class="wbody">
      <div id="tsec">
        <div class="seclab"><span class="lb" id="tlabel">Public URL · Remote</span><span class="alt" id="tstatus">Starting tunnel...</span></div>
        <div class="qrcard"><div class="qrbox" id="tqr"><div class="empty">A QR code will appear once the tunnel is ready</div></div></div>
        <div class="urlbox dim" id="turl">Requesting temporary public URL...</div>
        <div class="actrow" id="tacts">
          <button type="button" class="actbtn primary" id="tcopyjoin" disabled>Copy join link</button>
          <button type="button" class="actbtn" id="tcopyurl" disabled>Copy URL only</button>
        </div>
        <div class="foot">Temporary public URLs change on every restart; scan the new code to switch. Closing this window stops the tunnel immediately.</div>
        <div class="divider"></div>
      </div>
      <div class="seclab"><span class="lb">LAN URL · Same Wi-Fi</span><span class="alt">Instant on local network</span></div>
      <div class="qrcard"><div class="qrbox" id="lqr"><div class="empty">No LAN address available</div></div></div>
      <div class="urlbox" id="lurl"></div>
      <div class="actrow" id="lacts">
        <button type="button" class="actbtn primary" id="lcopyjoin" disabled>Copy join link</button>
        <button type="button" class="actbtn" id="lcopyurl" disabled>Copy URL only</button>
      </div>
      <div class="cand" id="lcand"></div>
      <div class="foot">Only the viewer port is exposed through the tunnel; the local channel stays on this computer. This page is reachable only on 127.0.0.1; the one-tap join QR embeds the viewer token via #fragment (not sent in proxy logs) -- do not share screenshots publicly.</div>
    </div>
  </section>
</div>
<script>
  var S = ${initial};
  var NONCE = ${JSON.stringify(copyNonce)};
  var MODE = S.hasJoinToken ? 'join' : 'url';
  function el(id){ return document.getElementById(id); }
  function setQr(id, svg, emptyText){
    var box = el(id);
    if (!box) return;
    if (svg){
      if (box.getAttribute('data-svg') !== svg){ box.innerHTML = svg; box.setAttribute('data-svg', svg); }
    } else if (emptyText){
      box.removeAttribute('data-svg');
      box.innerHTML = '<div class="empty"></div>';
      box.firstChild.textContent = emptyText;
    }
  }
  function pickSvg(s, source){
    if (source === 'tunnel'){
      if (MODE === 'join' && s.tunnelJoinQrSvg) return s.tunnelJoinQrSvg;
      if (MODE === 'app' && s.tunnelAppQrSvg) return s.tunnelAppQrSvg;
      return s.tunnelQrSvg || '';
    }
    if (MODE === 'join' && s.lanJoinQrSvg) return s.lanJoinQrSvg;
    if (MODE === 'app' && s.lanAppQrSvg) return s.lanAppQrSvg;
    return s.lanQrSvg || '';
  }
  function updateModeUi(){
    var hasTok = !!S.hasJoinToken;
    var btns = document.querySelectorAll('.modebtn');
    for (var i = 0; i < btns.length; i++){
      var b = btns[i];
      var m = b.getAttribute('data-mode');
      if (m === 'join') b.classList.toggle('hidden', !hasTok);
      var active = m === MODE;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    var hint = el('modehint');
    if (MODE === 'join'){
      hint.textContent = 'Recommended: scan with your phone camera or Pi-Remote App "Scan to fill" to fill the URL and viewer token automatically.';
    } else if (MODE === 'app'){
      hint.textContent = 'Native App deep link (pi-remote://): scan with your system camera to launch the Android / iOS Pi-Remote App and connect.';
    } else {
      hint.textContent = 'URL only (no token), safe for screen sharing or public display; enter the viewer token manually on your phone.';
    }
  }
  function copyText(text, btn, origLabel){
    function flash(ok){
      btn.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(function(){ btn.textContent = origLabel; }, 1600);
    }
    if (navigator.clipboard && navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(function(){ flash(true); }, function(){ flash(false); });
      return;
    }
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      flash(ok);
    } catch (e){ flash(false); }
  }
  function requestCopy(source, mode, btn){
    var orig = btn.getAttribute('data-orig') || btn.textContent;
    btn.setAttribute('data-orig', orig);
    if (mode === 'url'){
      var raw = source === 'lan' ? S.lanUrl : S.tunnelUrl;
      if (raw) copyText(raw, btn, orig);
      return;
    }
    if (!NONCE){
      var fallback = source === 'lan' ? S.lanUrl : S.tunnelUrl;
      if (fallback) copyText(fallback, btn, orig);
      return;
    }
    fetch('/copy-link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pi-Nonce': NONCE },
      body: JSON.stringify({ source: source, mode: mode })
    }).then(function(r){ return r.ok ? r.json() : null; }).then(function(data){
      if (data && data.link) copyText(data.link, btn, orig);
      else { btn.textContent = 'Unavailable'; setTimeout(function(){ btn.textContent = orig; }, 1500); }
    }).catch(function(){
      btn.textContent = 'Copy failed'; setTimeout(function(){ btn.textContent = orig; }, 1500);
    });
  }
  function applyState(s){
    S = s;
    if (!s.hasJoinToken && MODE === 'join') MODE = 'url';
    updateModeUi();
    if (s.tunnelLabel && el('tlabel')) el('tlabel').textContent = s.tunnelLabel;
    var ts = el('tstatus'), tu = el('turl');
    var tReady = s.tunnelStatus === 'ready' && !!s.tunnelUrl;
    if (tReady){
      ts.textContent = 'Ready'; ts.className = 'alt ready';
      tu.textContent = s.tunnelUrl; tu.className = 'urlbox';
      setQr('tqr', pickSvg(s, 'tunnel'));
    } else if (s.tunnelStatus === 'failed'){
      ts.textContent = 'Failed'; ts.className = 'alt waiting';
      tu.textContent = s.tunnelError || 'Tunnel failed to start'; tu.className = 'urlbox dim';
      setQr('tqr', '', 'Tunnel unavailable');
    } else if (s.tunnelStatus === 'starting'){
      ts.textContent = 'Starting...'; ts.className = 'alt waiting';
      tu.textContent = 'Requesting temporary random domain from Cloudflare...'; tu.className = 'urlbox dim';
    } else {
      ts.textContent = 'Off'; ts.className = 'alt';
      tu.textContent = 'Tunnel is off (start with --tunnel to get a temporary public domain)'; tu.className = 'urlbox dim';
      setQr('tqr', '', 'Public tunnel is off');
    }
    el('tcopyurl').disabled = !tReady;
    el('tcopyjoin').disabled = !tReady || !s.hasJoinToken;
    el('tcopyjoin').classList.toggle('hidden', !s.hasJoinToken);

    var hasLan = !!s.lanUrl;
    if (hasLan){
      el('lurl').textContent = s.lanUrl;
      el('lurl').className = 'urlbox';
      setQr('lqr', pickSvg(s, 'lan'));
      el('lcand').textContent = (s.lanCandidates && s.lanCandidates.length)
        ? 'Alternatives if unreachable: ' + s.lanCandidates.join(', ') : '';
    } else {
      el('lurl').textContent = s.lanHint || 'No LAN address available. Check Wi-Fi or Ethernet.';
      el('lcand').textContent = '';
      el('lurl').className = 'urlbox dim';
      setQr('lqr', '', 'No LAN address available');
    }
    el('lcopyurl').disabled = !hasLan;
    el('lcopyjoin').disabled = !hasLan || !s.hasJoinToken;
    el('lcopyjoin').classList.toggle('hidden', !s.hasJoinToken);
  }
  var modeBtns = document.querySelectorAll('.modebtn');
  for (var i = 0; i < modeBtns.length; i++){
    modeBtns[i].addEventListener('click', function(){
      MODE = this.getAttribute('data-mode');
      applyState(S);
    });
  }
  el('tcopyjoin').addEventListener('click', function(){ requestCopy('tunnel', MODE === 'app' ? 'app' : 'join', this); });
  el('tcopyurl').addEventListener('click', function(){ requestCopy('tunnel', 'url', this); });
  el('lcopyjoin').addEventListener('click', function(){ requestCopy('lan', MODE === 'app' ? 'app' : 'join', this); });
  el('lcopyurl').addEventListener('click', function(){ requestCopy('lan', 'url', this); });
  setInterval(function(){
    fetch('/state').then(function(r){ return r.json(); }).then(applyState).catch(function(){});
  }, 900);
  applyState(S);
</script>
</body>
</html>`;
}

/** Start the local QR window server bound strictly to `127.0.0.1` (serves `/state` and nonce-guarded `POST /copy-link`). */
function startQrWindowServer(state, options = {}) {
  const copyNonce = crypto.randomBytes(16).toString("hex");
  const port = Number(options.port) > 0 ? Number(options.port) : 0;
  const server = http.createServer((request, response) => {
    try {
      const u = new URL(String(request.url || "/"), "http://127.0.0.1");
      if (request.method === "GET" && u.pathname === "/state") {
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify(buildQrWindowStateJson(state)));
        return;
      }
      if (request.method === "POST" && u.pathname === "/copy-link") {
        const hdr = String(request.headers["x-pi-nonce"] || "");
        if (!hdr || hdr !== copyNonce) {
          response.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          response.end(JSON.stringify({ error: "forbidden" }));
          return;
        }
        let body = "";
        request.on("data", (chunk) => {
          body += chunk;
          if (body.length > 4096) request.destroy();
        });
        request.on("end", () => {
          try {
            const parsed = JSON.parse(body || "{}");
            const link = resolveCopyLink(state, {
              source: parsed.source === "lan" ? "lan" : "tunnel",
              mode: parsed.mode === "app" ? "app" : parsed.mode === "url" ? "url" : "join",
            });
            response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            response.end(JSON.stringify({ link }));
          } catch {
            response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
            response.end(JSON.stringify({ error: "bad_request" }));
          }
        });
        return;
      }
      if (request.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end(renderQrWindowPage(state, { copyNonce }));
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("not found");
    } catch {
      try {
        response.writeHead(500);
        response.end();
      } catch {}
    }
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        copyNonce,
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => {
          try {
            if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
            if (typeof server.closeAllConnections === "function") server.closeAllConnections();
            server.close();
          } catch {}
        },
      });
    });
  });
}

function openBrowserBestEffort(url, platform = process.platform, spawnImpl = require("node:child_process").spawn) {
  if (!url) return false;
  try {
    let cmd;
    let args;
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawnImpl(cmd, args, { stdio: "ignore", detached: true, windowsHide: true });
    child.once("error", () => {});
    if (typeof child.unref === "function") child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Print a terminal join card with a clean URL and optional token-bearing QR code.
 * Plain terminal text never echoes `viewerToken`.
 */
function printMobileJoinOffer({
  title,
  url,
  viewerToken = "",
  serverName = "",
  urlOnlyQr = false,
  appLinkQr = false,
  alternatives = [],
  footer = "",
  out = console.log,
  terminalWidth = (process.stdout && process.stdout.columns) || 80,
} = {}) {
  const clean = normalizeViewerOrigin(url);
  if (!clean) return { printed: false, qrPayload: "" };
  const tok = urlOnlyQr ? "" : String(viewerToken || "").trim();
  const qrPayload = appLinkQr
    ? buildAppDeepLink(clean, { viewerToken: tok, serverName })
    : buildMobileJoinUrl(clean, tok);
  out("");
  if (title) out(title);
  const qrRes = printTerminalQr(qrPayload, { out, terminalWidth });
  out("  " + clean);
  if (qrRes.printed) {
    if (appLinkQr) {
      out(tok
        ? "  ^ App deep-link QR code (embeds viewer token); scan with phone camera to open the Android / iOS App. Do not share screenshots publicly."
        : "  ^ App deep-link QR code (no token); enter the viewer token manually after scanning.");
    } else if (tok) {
      out("  ^ QR code embeds the viewer token (#t=); scan with your phone camera or App \"Scan to fill\" to join. Text URL omits the token; do not share screenshots publicly.");
    }
  } else if (tok) {
    out("  (Terminal is too narrow to render the full QR code; widen the window or open the local QR page.)");
  }
  if (alternatives && alternatives.length) {
    out("  Alternatives if unreachable: " + alternatives.join(", "));
  }
  if (footer) out("  " + footer);
  return { printed: qrRes.printed, qrPayload };
}

/** Parse local QR / tunnel CLI flags and env vars for `relay/server.js`. */
function parseRelayCliArgs(argv = [], env = process.env) {
  const envFlag = (name) => /^(1|true|yes|on)$/i.test(String((env && env[name]) || "").trim());
  const envExplicitOff = (name) => /^(0|false|no|off)$/i.test(String((env && env[name]) || "").trim());
  const out = {
    qr: envFlag("PI_REMOTE_QR"),
    tunnel: envFlag("PI_REMOTE_TUNNEL"),
    urlOnlyQr: envExplicitOff("PI_REMOTE_QR_INCLUDE_TOKEN"),
    appQr: envFlag("PI_REMOTE_QR_APP_LINK"),
    noBrowser: envFlag("PI_REMOTE_NO_BROWSER"),
    publicUrl: normalizeViewerOrigin((env && env.PI_REMOTE_PUBLIC_URL) || ""),
    qrPort: Number((env && env.PI_REMOTE_QR_PORT) || 0) || 0,
    help: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--qr") out.qr = true;
    else if (a === "--tunnel") {
      out.tunnel = true;
      out.qr = true;
    } else if (a === "--url-only-qr" || a === "--url-only") out.urlOnlyQr = true;
    else if (a === "--app-qr" || a === "--app") out.appQr = true;
    else if (a === "--no-browser") out.noBrowser = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--public-url" || a.startsWith("--public-url=")) {
      const raw = a.startsWith("--public-url=") ? a.slice("--public-url=".length) : args[++i];
      const norm = normalizeViewerOrigin(raw);
      if (!norm) throw new Error("--public-url requires a valid http:// or https:// URL");
      out.publicUrl = norm;
      out.qr = true;
    } else if (a === "--qr-port" || a.startsWith("--qr-port=")) {
      const raw = a.startsWith("--qr-port=") ? a.slice("--qr-port=".length) : args[++i];
      const port = Number(raw);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("--qr-port requires a port between 0 and 65535");
      out.qrPort = port;
    } else if (a.startsWith("-")) {
      throw new Error("Unknown argument: " + a);
    }
  }
  if (out.publicUrl) out.qr = true;
  return out;
}

/**
 * Attach mobile QR display (optional built-in Cloudflare quick tunnel + local 127.0.0.1 QR web page)
 * to a running local relay. Returns `{ win, stop(), state }` for cleanup on SIGINT/SIGTERM.
 */
async function startRelayLocalCompanion({
  cfg,
  cli,
  out = console.log,
  err = console.error,
  platform = process.platform,
  terminalWidth = (process.stdout && process.stdout.columns) || 80,
  lanDeps,
  resolveCloudflared,
  tunnelStartImpl,
  openBrowserImpl,
  onPublicUrlChange,
} = {}) {
  const notifyPublicUrl = (url) => {
    if (typeof onPublicUrlChange === "function") {
      try { onPublicUrlChange(url || ""); } catch {}
    }
  };
  if (cli.publicUrl) notifyPublicUrl(cli.publicUrl);
  const lan = await lanForViewer(cfg, lanDeps);
  const state = {
    deviceName: cfg.serverName || os.hostname() || "Pi-Remote Relay",
    serverName: cfg.serverName || "",
    platformLabel: platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux",
    modeLabel: cli.tunnel ? "Local relay · Random public tunnel" : cli.publicUrl ? "Local relay · Custom public domain" : lan.origin ? "Local relay · LAN" : "Local relay · This computer only",
    pageTitle: "Scan to Join Pi-Remote",
    pageSubtitle: cli.urlOnlyQr || !cfg.viewerToken
      ? "Scan the address, then enter the viewer token on your phone."
      : "Scan with your phone camera or Pi-Remote App \"Scan to fill\" to fill the server URL and token automatically.",
    tunnelLabel: cli.publicUrl && !cli.tunnel ? "Public URL · Custom temporary domain" : "Public URL · Random temporary domain",
    lanUrl: lan.origin,
    lanHint: lan.hint,
    lanCandidates: lan.alternatives,
    viewerToken: cli.urlOnlyQr ? "" : cfg.viewerToken || "",
    urlOnlyQr: !!cli.urlOnlyQr,
    tunnel: cli.publicUrl
      ? { status: "ready", url: cli.publicUrl, error: "" }
      : { status: cli.tunnel ? "starting" : "off", url: "", error: "" },
  };

  const stopWatching = watchLan(cfg, lan, next => {
    state.lanUrl = "";
    state.lanCandidates = [];
    if (!cli.tunnel && !cli.publicUrl) state.modeLabel = "Local relay · This computer only";
    state.lanHint = next.hint;
    state._svgCache = {};
    out("[relay] " + next.hint);
  }, lanDeps);
  const win = await startQrWindowServer(state, { port: cli.qrPort || 0 });
  if (win) {
    out(`[relay] Local QR page: ${win.url} (127.0.0.1 only; switch between join / App link / URL only and copy)`);
    if (!cli.noBrowser) {
      (openBrowserImpl || openBrowserBestEffort)(win.url, platform);
    }
  }

  if (cli.publicUrl) {
    printMobileJoinOffer({
      title: "Public access QR code (custom temporary domain; scan on mobile to join):",
      url: cli.publicUrl,
      viewerToken: state.viewerToken,
      serverName: state.serverName,
      urlOnlyQr: cli.urlOnlyQr,
      appLinkQr: cli.appQr,
      out,
      terminalWidth,
    });
  }

  if (lan.origin) {
    printMobileJoinOffer({
      title: "LAN access QR code (connect mobile to the same Wi-Fi and scan to join):",
      url: lan.origin,
      viewerToken: state.viewerToken,
      serverName: state.serverName,
      urlOnlyQr: cli.urlOnlyQr,
      appLinkQr: cli.appQr,
      alternatives: lan.alternatives,
      out,
      terminalWidth,
    });
  } else if (!cli.tunnel && !cli.publicUrl) {
    out(lan.hint || `[relay] No LAN IP detected: open http://127.0.0.1:${cfg.viewerPort}/ locally, or pass --tunnel / --public-url for remote access`);
  }

  let tunnelHandle = null;
  let stopped = false;

  if (cli.tunnel) {
    const cf = loadCloudflaredLib();
    if (!cf) {
      state.tunnel = { status: "failed", url: "", error: "Missing deploy/cloudflared.cjs; cannot start built-in public tunnel" };
      err("[relay] " + state.tunnel.error);
    } else {
      try {
        out("[relay] Starting Cloudflare temporary tunnel (exposes viewer port only; local channel stays loopback-only)...");
        const resolved = await (resolveCloudflared || ((o) => cf.resolveCloudflared(o)))({ log: out });
        if (!stopped) {
          let printed = false;
          tunnelHandle = (tunnelStartImpl || ((o) => cf.startTunnel(o)))({
            bin: resolved.bin,
            viewerPort: cfg.viewerPort,
            localPort: cfg.localPort,
            home: path.join(os.homedir(), ".pi-remote", "cloudflared", "tunnel-home"),
            onUrl: (url) => {
              state.tunnel.url = url;
            },
            onReady: (url) => {
              const readyUrl = url || state.tunnel.url;
              state.tunnel = { status: "ready", url: readyUrl, error: "" };
              notifyPublicUrl(readyUrl);
              if (readyUrl && !printed) {
                printed = true;
                printMobileJoinOffer({
                  title: "Temporary public domain ready (scan on mobile to join):",
                  url: readyUrl,
                  viewerToken: state.viewerToken,
                  serverName: state.serverName,
                  urlOnlyQr: cli.urlOnlyQr,
                  appLinkQr: cli.appQr,
                  footer: "This random domain changes on every restart and stops immediately when the relay exits.",
                  out,
                  terminalWidth,
                });
              }
            },
            onExit: () => {
              if (stopped) return;
              if (state.tunnel.status === "ready") {
                state.tunnel = { status: "failed", url: "", error: "Tunnel process exited" };
                notifyPublicUrl("");
                err("[relay] Cloudflare temporary tunnel exited");
              }
            },
          });
          tunnelHandle.ready.then(
            () => {},
            (tunnelErr) => {
              if (stopped) return;
              const msg = tunnelErr && tunnelErr.message ? tunnelErr.message : String(tunnelErr);
              state.tunnel = { status: "failed", url: "", error: msg };
              err("[relay] Public tunnel failed to start: " + msg);
            },
          );
        }
      } catch (resolveErr) {
        const msg = resolveErr && resolveErr.message ? resolveErr.message : String(resolveErr);
        state.tunnel = { status: "failed", url: "", error: msg };
        err("[relay] Public tunnel initialization failed: " + msg);
      }
    }
  }

  return {
    state,
    win,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (tunnelHandle) {
        const handle = tunnelHandle;
        tunnelHandle = null;
        try { await handle.stop(); } catch {}
      }
      stopWatching();
      if (win) win.close();
    },
  };
}

module.exports = {
  ROOT,
  loadQrLib,
  loadCloudflaredLib,
  normalizeViewerOrigin,
  buildMobileJoinUrl,
  buildAppDeepLink,
  pickEccLevel,
  qrSvgForText,
  printTerminalQr,
  rankLanCandidates,
  probeDefaultRouteAddress,
  detectLanOrigin,
  publishedViewer,
  lanForViewer,
  watchLan,
  escapeHtml,
  buildQrWindowStateJson,
  resolveCopyLink,
  renderQrWindowPage,
  startQrWindowServer,
  openBrowserBestEffort,
  printMobileJoinOffer,
  parseRelayCliArgs,
  startRelayLocalCompanion,
};
