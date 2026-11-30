#!/usr/bin/env node
"use strict";
/**
 * deploy/qr.cjs —— 手机扫码加入二维码生成器（零额外依赖）。
 *
 * 适用场景：
 *   1) 本地运行 relay / Docker / attach，不想在手机上手输随机域名或 43 位令牌：
 *        node deploy/qr.cjs                           # 自动读取本机配置与局域网 IP，终端输出一键扫码二维码
 *        node deploy/qr.cjs --web                     # 同时打开本机 127.0.0.1 高清扫码页（可切 App 直连码 / 复制链接）
 *   2) 本地已跑起 relay（含 Docker Compose），需要临时随机公网域名 + 扫码加入：
 *        node deploy/qr.cjs --tunnel                  # 自动拉起 Cloudflare Quick Tunnel，拿到随机域名即出二维码
 *        node deploy/qr.cjs --tunnel --env deploy/docker/.env
 *   3) 使用任意第三方临时随机域名（ngrok / cpolar / frp / Tailscale Funnel 等）：
 *        node deploy/qr.cjs https://abc-123.ngrok-free.app
 *        node deploy/qr.cjs --app https://abc-123.cpolar.top
 *
 * 安全原则：
 *   - 二维码默认内嵌查看端令牌（#t= fragment，不经过 HTTP/代理日志），终端文本绝不回显明文令牌；
 *   - 加 --url-only 可生成不含令牌的纯网址二维码；
 *   - --tunnel 严格只转发 viewer 端口（127.0.0.1:<viewerPort>），local 通道永不进隧道。
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const localQr = require("./lib/local-qr.cjs");

const ROOT = path.resolve(__dirname, "..");

function parseEnvFileText(text) {
  const out = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    let val = s.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"') && val.length >= 2) || (val.startsWith("'") && val.endsWith("'") && val.length >= 2)) {
      val = val.slice(1, -1).trim();
    }
    out[s.slice(0, eq).trim()] = val;
  }
  return out;
}

function readJsonQuiet(file) {
  try {
    if (!file || !fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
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

/** 探测本机 attach --tunnel 正在运行的临时随机域名（如存在且隧道进程存活）。 */
function detectActiveLocalTunnelUrl(env = process.env) {
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  const state = readJsonQuiet(path.join(agentDir, "pi-remote-local.json"));
  if (!state || !state.tunnelUrl) return "";
  if (state.tunnelPid && !pidAlive(state.tunnelPid)) return "";
  return localQr.normalizeViewerOrigin(state.tunnelUrl);
}

/**
 * 读取本地/Docker/环境变量中的 relay viewer 配置（viewerPort / localPort / viewerToken / serverName / publicUrl）。
 * 优先级：显式参数 > 显式 --env 文件 > 进程环境变量 > relay/config.json > deploy/docker/.env。
 */
function resolveQrConfig(cli = {}, options = {}) {
  const root = options.root || ROOT;
  const env = options.env || process.env;
  let explicitEnvVars = {};
  if (cli.envFile) {
    const resolved = path.resolve(cli.envFile);
    if (!fs.existsSync(resolved)) {
      throw new Error("找不到 --env 指定的文件：" + resolved);
    }
    explicitEnvVars = parseEnvFileText(fs.readFileSync(resolved, "utf8"));
  }
  const relayCfg = readJsonQuiet(path.join(root, "relay", "config.json")) || {};
  const dockerEnvPath = path.join(root, "deploy", "docker", ".env");
  const dockerEnvVars = !cli.envFile && fs.existsSync(dockerEnvPath)
    ? parseEnvFileText(fs.readFileSync(dockerEnvPath, "utf8"))
    : {};

  const pick = (...vals) => {
    for (const v of vals) {
      if (v !== undefined && v !== null && String(v).trim() !== "") return String(v).trim();
    }
    return "";
  };

  const viewerPortRaw = pick(
    cli.viewerPort > 0 ? String(cli.viewerPort) : "",
    explicitEnvVars.PI_REMOTE_VIEWER_PORT,
    env.PI_REMOTE_VIEWER_PORT,
    relayCfg.viewerPort != null ? String(relayCfg.viewerPort) : "",
    dockerEnvVars.PI_REMOTE_VIEWER_PORT,
    "7002",
  );
  const localPortRaw = pick(
    explicitEnvVars.PI_REMOTE_LOCAL_PORT,
    env.PI_REMOTE_LOCAL_PORT,
    relayCfg.localPort != null ? String(relayCfg.localPort) : "",
    dockerEnvVars.PI_REMOTE_LOCAL_PORT,
    "7001",
  );
  const viewerPort = Number(viewerPortRaw) || 7002;
  const localPort = Number(localPortRaw) || 7001;
  const viewerToken = pick(
    explicitEnvVars.PI_REMOTE_VIEWER_TOKEN,
    env.PI_REMOTE_VIEWER_TOKEN,
    relayCfg.viewerToken,
    dockerEnvVars.PI_REMOTE_VIEWER_TOKEN,
  );
  const serverName = pick(
    cli.serverName,
    explicitEnvVars.PI_REMOTE_SERVER_NAME,
    env.PI_REMOTE_SERVER_NAME,
    relayCfg.serverName,
    dockerEnvVars.PI_REMOTE_SERVER_NAME,
    os.hostname(),
  );
  const envPublicUrl = localQr.normalizeViewerOrigin(
    pick(explicitEnvVars.PI_REMOTE_PUBLIC_URL, env.PI_REMOTE_PUBLIC_URL, dockerEnvVars.PI_REMOTE_PUBLIC_URL),
  );
  const activeTunnelUrl = !cli.url && !envPublicUrl && !cli.tunnel ? detectActiveLocalTunnelUrl(env) : "";
  const publicUrl = cli.url || envPublicUrl || activeTunnelUrl;

  return { viewerPort, localPort, viewerToken, serverName, publicUrl };
}

function parseQrCliArgs(argv = []) {
  const out = {
    url: "",
    tunnel: false,
    web: false,
    app: false,
    urlOnly: false,
    noBrowser: false,
    envFile: "",
    viewerPort: 0,
    qrPort: 0,
    serverName: "",
    help: false,
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--tunnel") out.tunnel = true;
    else if (a === "--web" || a === "--browser") out.web = true;
    else if (a === "--app" || a === "--app-qr") out.app = true;
    else if (a === "--url-only" || a === "--url-only-qr") out.urlOnly = true;
    else if (a === "--no-browser") out.noBrowser = true;
    else if (a === "--url" || a.startsWith("--url=")) {
      const raw = a.startsWith("--url=") ? a.slice("--url=".length) : args[++i];
      const norm = localQr.normalizeViewerOrigin(raw);
      if (!norm) throw new Error("--url 需要合法的 http:// 或 https:// 地址");
      out.url = norm;
    } else if (a === "--env" || a.startsWith("--env=")) {
      const raw = a.startsWith("--env=") ? a.slice("--env=".length) : args[++i];
      if (!String(raw || "").trim()) throw new Error("--env 需要文件路径");
      out.envFile = String(raw).trim();
    } else if (a === "--port" || a === "--viewer-port" || a.startsWith("--port=") || a.startsWith("--viewer-port=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
      const v = Number(raw);
      if (!Number.isSafeInteger(v) || v < 1 || v > 65535) throw new Error("--port 需要 1-65535 的端口");
      out.viewerPort = v;
    } else if (a === "--qr-port" || a.startsWith("--qr-port=")) {
      const raw = a.startsWith("--qr-port=") ? a.slice("--qr-port=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isSafeInteger(v) || v < 0 || v > 65535) throw new Error("--qr-port 需要 0-65535 的端口");
      out.qrPort = v;
    } else if (a === "--name" || a.startsWith("--name=")) {
      const raw = a.startsWith("--name=") ? a.slice("--name=".length) : args[++i];
      out.serverName = String(raw || "").trim();
    } else if (a.startsWith("-")) {
      throw new Error("未知参数：" + a);
    } else if (!out.url) {
      const norm = localQr.normalizeViewerOrigin(a);
      if (!norm) throw new Error("无法解析的访问地址（需 http:// 或 https://）：" + a);
      out.url = norm;
    } else {
      throw new Error("多余的位置参数：" + a);
    }
  }
  return out;
}

function printQrHelp(out = console.log) {
  out(`Pi-Remote 手机扫码加入工具（免手输临时随机域名与令牌）

用法：
  node deploy/qr.cjs [https://临时域名] [选项]
  npm run qr -- [https://临时域名] [选项]

常用示例：
  node deploy/qr.cjs                                    # 生成本机局域网（及已开隧道）的终端扫码二维码
  node deploy/qr.cjs --tunnel                           # 为本机 relay / Docker 开启 Cloudflare 临时随机域名并出二维码
  node deploy/qr.cjs --tunnel --env deploy/docker/.env  # 从 Docker .env 读取查看端令牌，开临时域名并出二维码
  node deploy/qr.cjs https://xxx.ngrok-free.app         # 为第三方临时域名（ngrok / cpolar / frp）生成一键加入二维码
  node deploy/qr.cjs --web                              # 在本机 127.0.0.1 打开高清二维码网页（支持切换 App 直连码）

选项：
  --tunnel             自动启动 Cloudflare Quick Tunnel（仅转发 127.0.0.1:<viewerPort>）并常驻到 Ctrl-C
  --web                启动本机 127.0.0.1 高清扫码页（默认自动打开浏览器）并常驻到 Ctrl-C
  --url <url>          指定公网/临时随机域名（也可直接作为位置参数传入）
  --app                终端二维码改用 pi-remote:// App 直连深链格式
  --url-only           二维码仅含网址，不内嵌查看端令牌（适合投屏或公开分享）
  --no-browser         --tunnel / --web 模式下不自动拉起本机浏览器
  --env <file>         指定含 PI_REMOTE_VIEWER_TOKEN 的 env 文件（如 deploy/docker/.env）
  --port <port>        指定 relay 的 viewer 端口（默认读取配置或 7002）
  --qr-port <port>     指定本机 127.0.0.1 扫码页监听端口（默认随机空闲端口）
  --name <name>        指定 App 直连码里显示的服务器名称
  -h, --help           显示本帮助`);
}

async function main(argv, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const err = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || process.platform;
  const terminalWidth = Number(options.terminalWidth) || (process.stdout && process.stdout.columns) || 80;
  let cli;
  try {
    cli = parseQrCliArgs(argv);
  } catch (e) {
    err("[qr] " + (e && e.message ? e.message : String(e)));
    return 2;
  }
  if (cli.help) {
    printQrHelp(out);
    return 0;
  }
  let cfg;
  try {
    cfg = resolveQrConfig(cli, { root: options.root || ROOT, env: options.env || process.env });
  } catch (e) {
    err("[qr] " + (e && e.message ? e.message : String(e)));
    return 1;
  }

  // 常驻模式（--tunnel 或 --web）：复用 startRelayLocalCompanion，按 Ctrl-C 干净收尾
  if (cli.tunnel || cli.web) {
    const companion = await localQr.startRelayLocalCompanion({
      cfg: {
        viewerPort: cfg.viewerPort,
        localPort: cfg.localPort,
        viewerToken: cfg.viewerToken,
        serverName: cfg.serverName,
      },
      cli: {
        qr: true,
        tunnel: cli.tunnel,
        urlOnlyQr: cli.urlOnly,
        appQr: cli.app,
        noBrowser: cli.noBrowser,
        publicUrl: cli.tunnel ? "" : cfg.publicUrl,
        qrPort: cli.qrPort,
      },
      out,
      err,
      platform,
      terminalWidth,
      lanDeps: options.lanDeps,
      resolveCloudflared: options.resolveCloudflared,
      tunnelStartImpl: options.tunnelStartImpl,
      openBrowserImpl: options.openBrowserImpl,
    });
    if (!cfg.viewerToken && !cli.urlOnly) {
      out("[qr] 提示：未检测到 viewerToken，当前二维码仅含网址；可通过 --env deploy/docker/.env 或环境变量 PI_REMOTE_VIEWER_TOKEN 提供，开启一键免手输扫码加入。");
    }
    out("[qr] 按 Ctrl-C 关闭扫码页" + (cli.tunnel ? "与临时公网隧道" : "") + "。");
    const signalSource = options.signalSource || process;
    const bindSignals = options.bindSignals !== false;
    let aborted = false;
    await new Promise((resolve) => {
      const onSig = () => {
        aborted = true;
        resolve();
      };
      if (bindSignals) {
        signalSource.once("SIGINT", onSig);
        signalSource.once("SIGTERM", onSig);
      } else {
        resolve();
      }
    });
    await companion.stop();
    return aborted ? 130 : 0;
  }

  // 单次打印模式：立即在终端输出二维码后退出 0
  const lan = await localQr.detectLanOrigin(cfg.viewerPort, options.lanDeps);
  const tokenForQr = cli.urlOnly ? "" : cfg.viewerToken;
  let shownAny = false;
  if (cfg.publicUrl) {
    localQr.printMobileJoinOffer({
      title: "公网访问二维码（手机扫码加入）：",
      url: cfg.publicUrl,
      viewerToken: tokenForQr,
      serverName: cfg.serverName,
      urlOnlyQr: cli.urlOnly,
      appLinkQr: cli.app,
      out,
      terminalWidth,
    });
    shownAny = true;
  }
  if (lan.origin) {
    localQr.printMobileJoinOffer({
      title: "局域网访问二维码（同一 Wi-Fi 手机扫码加入）：",
      url: lan.origin,
      viewerToken: tokenForQr,
      serverName: cfg.serverName,
      urlOnlyQr: cli.urlOnly,
      appLinkQr: cli.app,
      alternatives: lan.alternatives,
      out,
      terminalWidth,
    });
    shownAny = true;
  }
  if (!shownAny) {
    out(`[qr] 未探测到可用局域网地址且未指定公网地址。可传入临时域名（node deploy/qr.cjs https://...）或加 --tunnel 自动申请 Cloudflare 随机域名。`);
    return 1;
  }
  if (!cfg.viewerToken && !cli.urlOnly) {
    out("");
    out("提示：未找到本机 viewerToken，上方二维码仅含访问地址；若需扫码免手输令牌，可加 --env <含 PI_REMOTE_VIEWER_TOKEN 的文件> 或先运行 node deploy/setup.cjs --local。");
  }
  return 0;
}

module.exports = { main, parseQrCliArgs, resolveQrConfig, parseEnvFileText, detectActiveLocalTunnelUrl };

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exit(code);
    },
    (e) => {
      console.error("[qr] " + (e && e.message ? e.message : String(e)));
      process.exit(1);
    },
  );
}
