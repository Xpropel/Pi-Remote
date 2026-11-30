"use strict";
/**
 * deploy/lib/local-qr.cjs —— 本地/临时随机域名部署的手机扫码加入公共模块。
 *
 * 供以下入口共用：
 *   - relay/server.js（`npm run relay:qr` / `npm run relay:tunnel` / `--public-url`）
 *   - deploy/attach.cjs & deploy/lib/attach-local-mode.cjs（`--tunnel` / `--qr` / `--share`）
 *   - deploy/qr.cjs（独立命令：随时为本机/Docker/自定义临时域名生成终端与网页二维码）
 *
 * 三种扫码负载形态：
 *   1) 一键加入通用链接：`<origin>/#t=<viewerToken>`
 *      - 手机浏览器扫码打开：页面启动时自动提取 `#t=` 并立即用 `history.replaceState` 清掉 hash，
 *        fragment 永不经 HTTP 发往 Cloudflare / 反代日志，免手输 43 位随机令牌。
 *      - Android / iOS App「扫码填入」：自动解析服务器地址与令牌并直接连接。
 *   2) App 直连深链：`pi-remote://connect?url=<origin>&token=<viewerToken>&name=<serverName>`
 *      - 手机系统相机扫描可直接唤起已安装的 Android / iOS Pi-Remote App 一键连入。
 *   3) 仅网址（无令牌）：`<origin>/`
 *      - 适合公开投屏或只需分享地址的场景。
 *
 * 安全原则：
 *   - 终端文本行永远只打印干净网址，不回显 viewerToken 明文。
 *   - 二维码窗口页只绑定 `127.0.0.1`，且 `GET /state` 不返回明文 viewerToken；
 *     「复制一键加入链接」通过同源随机 nonce 校验的 `POST /copy-link` 按需返回。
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

/** 规范化公开/局域网访问基址：只允许 http/https，补齐末尾斜杠并剔除 query/hash。 */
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
 * 手机一键扫码加入通用网址（浏览器 + App 通用）：
 *   有 viewerToken → `<origin>#t=<token>`（走 URL fragment，不经 HTTP 发往隧道/反代日志）
 *   无 viewerToken → `<origin>`
 */
function buildMobileJoinUrl(origin, viewerToken) {
  const clean = normalizeViewerOrigin(origin);
  if (!clean) return "";
  const tok = String(viewerToken == null ? "" : viewerToken).trim();
  if (!tok) return clean;
  return `${clean}#t=${encodeURIComponent(tok)}`;
}

/**
 * 原生手机 App（Android / iOS）深链：
 *   `pi-remote://connect?url=<origin>[&token=<viewerToken>][&name=<serverName>]`
 * 系统相机扫码可直接拉起已安装的 Pi-Remote App 并一键连接。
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
    .slice(0, 64);
  if (name) params.set("name", name);
  return `pi-remote://connect?${params.toString()}`;
}

/** 按负载字节数自适应选择纠错等级：短网址用 M，含 token 的长网址用 L（大幅缩小二维码尺寸，方便终端与手机扫码）。 */
function pickEccLevel(text, explicitEcc) {
  if (explicitEcc) return explicitEcc;
  const bytes = Buffer.byteLength(String(text || ""), "utf8");
  return bytes > 64 ? "L" : "M";
}

/** 生成内联 SVG 二维码；超限或缺少 qrcode.js 时返回空串。 */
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
 * 在终端打印字符二维码（Unicode 半块字符）。
 * 自动适配终端宽度：优先 4 模块静区，80 列窄终端面对较长链接自动收紧到 2 模块静区，
 * 确保 100 字节左右的随机隧道域名 + 令牌二维码也能在普通 80 列终端里清晰画出。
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

/* ---------------- 轻量局域网 IP 探测（独立复用，不依赖 attach-local-mode 避免循环引用） ---------------- */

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
      // 198.18.0.0/15（RFC 2544）常被 Clash / Surge / sing-box 等代理 TUN 用作假 IP，局域网手机无法直连
      if (addr.startsWith("198.18.") || addr.startsWith("198.19.")) continue;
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
 * 分享 / 本地扫码窗口的 `/state` 数据面：
 *   - 永远保持 `lanUrl` / `tunnelUrl` 为干净地址（不含令牌），兼容既有调用与单测。
 *   - 永远不把 `viewerToken` 明文写进 `/state` JSON。
 *   - 当本机持有 `viewerToken` 时，额外生成 `lanJoinQrSvg` / `tunnelJoinQrSvg`（浏览器+App 通用一键扫码）
 *     与 `lanAppQrSvg` / `tunnelAppQrSvg`（`pi-remote://` 原生 App 直连码），并标记 `hasJoinToken: true`。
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
    modeLabel: state.modeLabel || "免服务器（本地）模式",
    hasJoinToken,
    lanUrl,
    lanCandidates: state.lanCandidates || [],
    lanQrSvg: cachedQrSvg(state, "lan", lanUrl),
    lanJoinQrSvg: cachedQrSvg(state, "lanJoin", lanJoinUrl),
    lanAppQrSvg: cachedQrSvg(state, "lanApp", lanAppUrl),
    tunnelStatus: state.tunnel ? state.tunnel.status || "off" : "off",
    tunnelUrl,
    tunnelQrSvg: cachedQrSvg(state, "tunnel", tunnelUrl),
    tunnelJoinQrSvg: cachedQrSvg(state, "tunnelJoin", tunnelJoinUrl),
    tunnelAppQrSvg: cachedQrSvg(state, "tunnelApp", tunnelAppUrl),
    tunnelError: state.tunnel && state.tunnel.error ? state.tunnel.error : "",
    tunnelLabel: state.tunnelLabel || "公网地址 · 随机临时域名",
    serverNow: Date.now(),
  };
}

/** 供本机 `127.0.0.1` 页面的 `POST /copy-link` 按需构造复制内容（不暴露给跨站脚本）。 */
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

/** 渲染本机 127.0.0.1 扫码窗口页（同时服务 attach --share / --tunnel / --qr、relay --qr / --tunnel 与 deploy/qr.cjs）。 */
function renderQrWindowPage(state, options = {}) {
  const initialJson = buildQrWindowStateJson(state);
  const initial = JSON.stringify(initialJson).replace(/</g, "\\u003c");
  const copyNonce = String(options.copyNonce || "");
  const deviceName = escapeHtml(state.deviceName || os.hostname() || "Pi-Remote");
  const subtitleMeta = escapeHtml(
    [state.platformLabel || "", state.modeLabel || "免服务器（本地）模式"].filter(Boolean).join(" · "),
  );
  const titleText = escapeHtml(state.pageTitle || "分享访问地址");
  const subtitleText = escapeHtml(
    state.pageSubtitle ||
      "这台电脑正以免服务器模式运行 Pi-Remote。出门用公网地址，在家用局域网地址，手机扫码即可快速加入。",
  );
  return `<!DOCTYPE html>
<html lang="zh-CN">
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
  <section class="win" aria-label="分享访问地址窗口">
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
      <span class="ondot" title="在线"></span><span class="st">在线</span>
    </div>
    <div class="modes" id="modes" role="tablist" aria-label="二维码模式">
      <button type="button" class="modebtn active" data-mode="join" role="tab" aria-selected="true">一键扫码加入</button>
      <button type="button" class="modebtn" data-mode="app" role="tab" aria-selected="false">App 直连码</button>
      <button type="button" class="modebtn" data-mode="url" role="tab" aria-selected="false">仅网址</button>
    </div>
    <div class="modehint" id="modehint"></div>
    <div class="wbody">
      <div id="tsec">
        <div class="seclab"><span class="lb" id="tlabel">公网地址 · 出门用</span><span class="alt" id="tstatus">隧道启动中…</span></div>
        <div class="qrcard"><div class="qrbox" id="tqr"><div class="empty">隧道就绪后这里会出现二维码</div></div></div>
        <div class="urlbox dim" id="turl">正在申请临时公网网址…</div>
        <div class="actrow" id="tacts">
          <button type="button" class="actbtn primary" id="tcopyjoin" disabled>复制一键加入链接</button>
          <button type="button" class="actbtn" id="tcopyurl" disabled>复制纯网址</button>
        </div>
        <div class="foot">临时公网网址每次重启都会变，手机扫码即可自动切换；关掉本机窗口后隧道立即失效。</div>
        <div class="divider"></div>
      </div>
      <div class="seclab"><span class="lb">局域网地址 · 同一 Wi-Fi</span><span class="alt">在家用这个，不用等隧道</span></div>
      <div class="qrcard"><div class="qrbox" id="lqr"><div class="empty">没有可用的局域网地址</div></div></div>
      <div class="urlbox" id="lurl"></div>
      <div class="actrow" id="lacts">
        <button type="button" class="actbtn primary" id="lcopyjoin" disabled>复制一键加入链接</button>
        <button type="button" class="actbtn" id="lcopyurl" disabled>复制纯网址</button>
      </div>
      <div class="cand" id="lcand"></div>
      <div class="foot">只有 viewer 端口会经隧道对外，本地通道永远只留在这台电脑上。本页仅在本机 127.0.0.1 可见；一键加入码含查看端令牌（通过 #fragment 传递，不经过代理日志），请勿截屏公开转发。</div>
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
      hint.textContent = '推荐：手机浏览器相机或 Pi-Remote App「扫码填入」均可一键加入，自动填入地址与查看端令牌（免手输）。';
    } else if (MODE === 'app'){
      hint.textContent = '原生 App 直连（pi-remote://）：手机系统相机扫描可直接唤起 Android / iOS Pi-Remote App 并自动连接。';
    } else {
      hint.textContent = '仅含访问地址（不含令牌），适合投屏或公开分享；扫码后需在手机上手动输入 viewer 令牌。';
    }
  }
  function copyText(text, btn, origLabel){
    function flash(ok){
      btn.textContent = ok ? '已复制' : '复制失败';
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
      else { btn.textContent = '不可用'; setTimeout(function(){ btn.textContent = orig; }, 1500); }
    }).catch(function(){
      btn.textContent = '复制失败'; setTimeout(function(){ btn.textContent = orig; }, 1500);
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
      ts.textContent = '已就绪'; ts.className = 'alt ready';
      tu.textContent = s.tunnelUrl; tu.className = 'urlbox';
      setQr('tqr', pickSvg(s, 'tunnel'));
    } else if (s.tunnelStatus === 'failed'){
      ts.textContent = '没开起来'; ts.className = 'alt waiting';
      tu.textContent = s.tunnelError || '隧道没能建立，局域网地址照常可用'; tu.className = 'urlbox dim';
      setQr('tqr', '', '隧道未就绪，可使用下方局域网二维码');
    } else if (s.tunnelStatus === 'starting'){
      ts.textContent = '启动中…'; ts.className = 'alt waiting';
      tu.textContent = '正在向 Cloudflare 申请临时随机域名…'; tu.className = 'urlbox dim';
    } else {
      ts.textContent = '未开启'; ts.className = 'alt';
      tu.textContent = '隧道未开启（启动时加 --tunnel 可自动获取临时公网域名）'; tu.className = 'urlbox dim';
      setQr('tqr', '', '未开启公网隧道');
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
        ? '打不开时试试：' + s.lanCandidates.join(' 、 ') : '';
    } else {
      el('lurl').textContent = '没有可用的局域网地址（没连 Wi-Fi/网线？）';
      el('lurl').className = 'urlbox dim';
      setQr('lqr', '', '没有可用的局域网地址');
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

/** 启动仅绑定 `127.0.0.1` 的本地扫码窗口服务（支持 `/state` 轮询与 nonce 保护的 `POST /copy-link`）。 */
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
 * 在终端打印一段带二维码的接入卡片（干净文本地址 + 可选内嵌令牌的一键扫码二维码）。
 * 终端纯文本绝不回显 viewerToken 明文。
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
        ? "  ↑ 上方二维码为 App 直连码（已内嵌查看端令牌），手机相机扫码可直达 Android / iOS App；请勿截屏公开转发"
        : "  ↑ 上方二维码为 App 直连码（不含令牌），扫码后需手动输入查看端令牌");
    } else if (tok) {
      out("  ↑ 上方二维码已内嵌查看端令牌（#t=），手机相机或 App「扫码填入」即可一键加入；文本地址不回显令牌，请勿公开截屏");
    }
  } else if (tok) {
    out("  （当前终端宽度不足以完整绘制二维码，请拉宽终端或打开本机扫码页查看高清二维码）");
  }
  if (alternatives && alternatives.length) {
    out("  手机打不开时试试：" + alternatives.join(" 、 "));
  }
  if (footer) out("  " + footer);
  return { printed: qrRes.printed, qrPayload };
}

/** 解析 `relay/server.js` 的本地扫码 / 隧道 CLI 参数与环境变量。 */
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
      if (!norm) throw new Error("--public-url 需要合法的 http:// 或 https:// 访问地址");
      out.publicUrl = norm;
      out.qr = true;
    } else if (a === "--qr-port" || a.startsWith("--qr-port=")) {
      const raw = a.startsWith("--qr-port=") ? a.slice("--qr-port=".length) : args[++i];
      const port = Number(raw);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error("--qr-port 需要 0-65535 的端口");
      out.qrPort = port;
    } else if (a.startsWith("-")) {
      throw new Error("未知参数：" + a);
    }
  }
  if (out.publicUrl) out.qr = true;
  return out;
}

/**
 * 为已启动的本地 relay 附加手机扫码（可选内置 Cloudflare 随机公网隧道 + 本地 127.0.0.1 二维码网页）。
 * 返回 `{ win, stop(), state }`，供 `relay/server.js` 在收到 SIGINT/SIGTERM 时统一清理。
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
  const lan = await detectLanOrigin(cfg.viewerPort, lanDeps);
  const state = {
    deviceName: cfg.serverName || os.hostname() || "Pi-Remote Relay",
    serverName: cfg.serverName || "",
    platformLabel: platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : "Linux",
    modeLabel: cli.tunnel ? "本地中转 · 随机公网隧道" : cli.publicUrl ? "本地中转 · 自定义公网域名" : "本地中转 · 局域网",
    pageTitle: "手机扫码加入 Pi-Remote",
    pageSubtitle: "打开手机相机或 Pi-Remote App「扫码填入」，扫下方二维码即可自动填入地址与令牌并加入，无需逐字输入。",
    tunnelLabel: cli.publicUrl && !cli.tunnel ? "公网地址 · 自定义临时域名" : "公网地址 · 随机临时域名",
    lanUrl: lan.origin,
    lanCandidates: lan.alternatives,
    viewerToken: cli.urlOnlyQr ? "" : cfg.viewerToken || "",
    urlOnlyQr: !!cli.urlOnlyQr,
    tunnel: cli.publicUrl
      ? { status: "ready", url: cli.publicUrl, error: "" }
      : { status: cli.tunnel ? "starting" : "off", url: "", error: "" },
  };

  const win = await startQrWindowServer(state, { port: cli.qrPort || 0 });
  if (win) {
    out(`[relay] 本机扫码页：${win.url}（仅 127.0.0.1 可访问；支持一键加入码 / App 直连码 / 纯网址切换与复制）`);
    if (!cli.noBrowser) {
      (openBrowserImpl || openBrowserBestEffort)(win.url, platform);
    }
  }

  if (cli.publicUrl) {
    printMobileJoinOffer({
      title: "公网访问二维码（自定义临时域名，手机扫码加入）：",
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
      title: "局域网访问二维码（手机连同一 Wi-Fi，扫码即可加入）：",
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
    out(`[relay] 未探测到可用局域网 IP：本机可打开 http://127.0.0.1:${cfg.viewerPort}/ ，跨网请加 --tunnel 或 --public-url`);
  }

  let tunnelHandle = null;
  let stopped = false;

  if (cli.tunnel) {
    const cf = loadCloudflaredLib();
    if (!cf) {
      state.tunnel = { status: "failed", url: "", error: "缺少 deploy/cloudflared.cjs，无法启动内置公网隧道" };
      err("[relay] " + state.tunnel.error);
    } else {
      try {
        out("[relay] 正在启动 Cloudflare 临时随机域名隧道（仅暴露 viewer 端口，local 通道保持回环隔离）…");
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
                  title: "临时随机域名已就绪（公网可用，手机直接扫码加入）：",
                  url: readyUrl,
                  viewerToken: state.viewerToken,
                  serverName: state.serverName,
                  urlOnlyQr: cli.urlOnlyQr,
                  appLinkQr: cli.appQr,
                  footer: "此随机域名每次重启都会变化，关停 relay 后隧道立即失效。",
                  out,
                  terminalWidth,
                });
              }
            },
            onExit: () => {
              if (stopped) return;
              if (state.tunnel.status === "ready") {
                state.tunnel = { status: "failed", url: "", error: "隧道进程已退出，局域网地址仍可使用" };
                notifyPublicUrl("");
                err("[relay] Cloudflare 临时隧道已退出，局域网地址仍可使用");
              }
            },
          });
          tunnelHandle.ready.then(
            () => {},
            (tunnelErr) => {
              if (stopped) return;
              const msg = tunnelErr && tunnelErr.message ? tunnelErr.message : String(tunnelErr);
              state.tunnel = { status: "failed", url: "", error: msg };
              err("[relay] 公网隧道未能启动：" + msg);
            },
          );
        }
      } catch (resolveErr) {
        const msg = resolveErr && resolveErr.message ? resolveErr.message : String(resolveErr);
        state.tunnel = { status: "failed", url: "", error: msg };
        err("[relay] 公网隧道初始化失败：" + msg);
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
