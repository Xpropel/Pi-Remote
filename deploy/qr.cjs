#!/usr/bin/env node
"use strict";
/**
 * deploy/qr.cjs -- mobile QR code join generator (zero extra dependencies).
 *
 * Use cases:
 *   1) Running relay / Docker / attach locally without typing a random domain or 43-char token on your phone:
 *        node deploy/qr.cjs                           # Auto-detect local config and LAN IP, print QR code in terminal
 *        node deploy/qr.cjs --web                     # Also open local 127.0.0.1 high-res QR page (toggle app link / copy URL)
 *   2) Running relay locally (including Docker Compose) and needing a temporary public domain + QR join:
 *        node deploy/qr.cjs --tunnel                  # Start Cloudflare Quick Tunnel and show QR once URL is ready
 *        node deploy/qr.cjs --tunnel --env deploy/docker/.env
 *   3) Using any third-party temporary random domain (ngrok / cpolar / frp / Tailscale Funnel, etc.):
 *        node deploy/qr.cjs https://abc-123.ngrok-free.app
 *        node deploy/qr.cjs --app https://abc-123.cpolar.top
 *
 * Security principles:
 *   - QR codes embed the viewer token by default (#t= fragment, not sent in HTTP/proxy logs); plaintext tokens are never printed to the terminal.
 *   - Pass --url-only to generate a URL-only QR code without the token.
 *   - --tunnel strictly forwards only the viewer port (127.0.0.1:<viewerPort>); the local channel is never exposed through the tunnel.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const localQr = require("./lib/local-qr.cjs");
const { probeTailscaleStatus } = require("../relay/tailscale");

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
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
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

/** Detect the temporary random domain from an active local `attach --tunnel` process (if present and alive). */
function detectActiveLocalTunnelUrl(env = process.env, viewerPort) {
  let state;
  try { state = readJsonQuiet(require("../relay/access").keeperFile(env)); } catch { return ""; }
  if (state?.viewerPort && viewerPort && Number(state.viewerPort) !== viewerPort) return "";
  if (!state || !state.tunnelUrl) return "";
  if (state.tunnelPid && !pidAlive(state.tunnelPid)) return "";
  return localQr.normalizeViewerOrigin(state.tunnelUrl);
}

/**
 * Read relay viewer config (viewerPort / localPort / viewerToken / serverName / publicUrl) from local/Docker/env sources.
 * An explicit --env selects a complete profile. The Docker file is an
 * automatic fallback only when there is no personal or environment profile.
 */
function resolveQrConfig(cli = {}, options = {}) {
  const root = options.root || ROOT;
  const env = cli.envFile ? {} : options.env || process.env;
  let explicitEnvVars = {};
  if (cli.envFile) {
    const resolved = path.resolve(cli.envFile);
    if (!fs.existsSync(resolved)) {
      throw new Error("File specified by --env not found: " + resolved);
    }
    explicitEnvVars = parseEnvFileText(fs.readFileSync(resolved, "utf8"));
  }
  const configPath = path.join(root, "relay", "config.json");
  const hasRelay = !cli.envFile && fs.existsSync(configPath);
  const relayCfg = hasRelay ? readJsonQuiet(configPath) : {};
  if (!relayCfg || Array.isArray(relayCfg)) throw new Error("Cannot read relay/config.json. Check it before sharing a QR code.");
  const envTarget = env.PI_REMOTE_VIEWER_TOKEN || env.PI_REMOTE_VIEWER_PORT ||
    env.PI_REMOTE_VIEWER_HOST || env.PI_REMOTE_VIEWER_BIND || env.PI_REMOTE_PUBLIC_URL;
  const dockerEnvPath = path.join(root, "deploy", "docker", ".env");
  const fallback = !cli.envFile && !hasRelay && !envTarget && fs.existsSync(dockerEnvPath);
  const dockerEnvVars = fallback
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
  const qrEnv = { ...dockerEnvVars, ...env, ...explicitEnvVars };
  const network = require("../relay/config").resolveNetworkConfig(relayCfg, qrEnv, { getInterfaces: options.getInterfaces });
  const envPublicUrl = localQr.normalizeViewerOrigin(network.publicUrl);
  const publishedViewer = localQr.publishedViewer(qrEnv);
  if (publishedViewer && cli.viewerPort > 0) publishedViewer.port = viewerPort;
  const activeTunnelUrl = !cli.envFile && !fallback && !publishedViewer && !cli.url && !envPublicUrl && !cli.tunnel
    ? detectActiveLocalTunnelUrl(env, viewerPort) : "";
  const publicUrl = cli.url || envPublicUrl || activeTunnelUrl;

  const { viewerHost, lanPolicy, allowIpv6Lan } = network;
  const personalAccess = relayCfg.personalAccess;
  const result = { viewerPort, localPort, viewerToken, serverName, publicUrl,
    ...(lanPolicy ? { lanPolicy } : {}),
    ...(allowIpv6Lan ? { allowIpv6Lan } : {}),
    ...(publishedViewer ? { publishedViewer } : {}),
    ...(localQr.parseRelayCliArgs([], qrEnv).urlOnlyQr ? { urlOnlyQr: true } : {}),
    ...(viewerHost ? { viewerHost } : {}), ...(personalAccess != null ? { personalAccess } : {}) };
  if (personalAccess) Object.defineProperty(result, "localConfig", {
    value: { ...relayCfg, ...network, viewerPort, localPort, viewerToken },
  });
  return result;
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
      if (!norm) throw new Error("--url requires a valid http:// or https:// URL");
      out.url = norm;
    } else if (a === "--env" || a.startsWith("--env=")) {
      const raw = a.startsWith("--env=") ? a.slice("--env=".length) : args[++i];
      if (!String(raw || "").trim()) throw new Error("--env requires a file path");
      out.envFile = String(raw).trim();
    } else if (a === "--port" || a === "--viewer-port" || a.startsWith("--port=") || a.startsWith("--viewer-port=")) {
      const raw = a.includes("=") ? a.slice(a.indexOf("=") + 1) : args[++i];
      const v = Number(raw);
      if (!Number.isSafeInteger(v) || v < 1 || v > 65535) throw new Error("--port requires a port between 1 and 65535");
      out.viewerPort = v;
    } else if (a === "--qr-port" || a.startsWith("--qr-port=")) {
      const raw = a.startsWith("--qr-port=") ? a.slice("--qr-port=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isSafeInteger(v) || v < 0 || v > 65535) throw new Error("--qr-port requires a port between 0 and 65535");
      out.qrPort = v;
    } else if (a === "--name" || a.startsWith("--name=")) {
      const raw = a.startsWith("--name=") ? a.slice("--name=".length) : args[++i];
      out.serverName = String(raw || "").trim();
    } else if (a.startsWith("-")) {
      throw new Error("Unknown argument: " + a);
    } else if (!out.url) {
      const norm = localQr.normalizeViewerOrigin(a);
      if (!norm) throw new Error("Unparseable URL (must be http:// or https://): " + a);
      out.url = norm;
    } else {
      throw new Error("Unexpected positional argument: " + a);
    }
  }
  return out;
}

function printQrHelp(out = console.log) {
  out(`Pi-Remote mobile QR join tool (no manual typing for temp domains or tokens)

Usage:
  node deploy/qr.cjs [https://<temp-domain>] [options]
  npm run qr -- [https://<temp-domain>] [options]

Examples:
  node deploy/qr.cjs                                    # Print terminal QR code for LAN (and any active tunnel)
  node deploy/qr.cjs --tunnel                           # Start Cloudflare Quick Tunnel for local relay/Docker and print QR
  node deploy/qr.cjs --tunnel --env deploy/docker/.env  # Read viewer token from Docker .env, start tunnel, and print QR
  node deploy/qr.cjs https://xxx.ngrok-free.app         # Generate one-scan join QR for a third-party domain (ngrok / cpolar / frp)
  node deploy/qr.cjs --web                              # Open local 127.0.0.1 high-res QR page (toggle app deep link)

Options:
  --tunnel             Start Cloudflare Quick Tunnel (forwards 127.0.0.1:<viewerPort> only) until Ctrl-C
  --web                Start local 127.0.0.1 high-res QR page (opens browser by default) until Ctrl-C
  --url <url>          Public or temporary random domain URL (may also be passed positionally)
  --app                Use pi-remote:// app deep-link format for the terminal QR code
  --url-only           Include only the URL without the viewer token (safe for screen sharing / public display)
  --no-browser         Do not auto-open the browser in --tunnel / --web mode
  --env <file>         Use only this profile, including its viewer token and address (e.g., deploy/docker/.env)
  --port <port>        Relay viewer port (defaults to config or 7002)
  --qr-port <port>     Listen port for the local 127.0.0.1 QR page (defaults to a random free port)
  --name <name>        Server display name embedded in the app deep link
  -h, --help           Show this help`);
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
    cfg = resolveQrConfig(cli, { root: options.root || ROOT, env: options.env || process.env, getInterfaces: options.lanDeps?.networkInterfaces });
    if (cfg.urlOnlyQr) cli.urlOnly = true;
  } catch (e) {
    err("[qr] " + (e && e.message ? e.message : String(e)));
    return 1;
  }

  // Resident mode (--tunnel or --web): reuse startRelayLocalCompanion and clean up on Ctrl-C.
  if (cli.tunnel || cli.web) {
    const companion = await localQr.startRelayLocalCompanion({
      cfg,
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
      out("[qr] Hint: viewerToken not detected, so this QR code contains only the URL. Provide it via --env deploy/docker/.env or PI_REMOTE_VIEWER_TOKEN for one-scan join without typing the token.");
    }
    out("[qr] Press Ctrl-C to close the QR page" + (cli.tunnel ? " and temporary public tunnel" : "") + ".");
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

  // One-shot print mode: print QR code(s) to terminal and exit 0.
  const lan = await localQr.lanForViewer(cfg, options.lanDeps);
  const tokenForQr = cli.urlOnly ? "" : cfg.viewerToken;
  let shownAny = false;
  if (cfg.publicUrl) {
    localQr.printMobileJoinOffer({
      title: "Public access QR code (scan on your phone to join):",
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
      title: "LAN access QR code (scan on a phone on the same Wi-Fi to join):",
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
  const tsProbe = typeof options.tailscaleProbe === "function"
    ? options.tailscaleProbe({ port: cfg.viewerPort })
    : probeTailscaleStatus({ port: cfg.viewerPort });
  if (tsProbe && tsProbe.running) {
    if (tsProbe.serveUrl && tsProbe.serveUrl !== cfg.publicUrl) {
      localQr.printMobileJoinOffer({
        title: "Tailscale Serve HTTPS QR code (private tailnet access):",
        url: tsProbe.serveUrl,
        viewerToken: tokenForQr,
        serverName: cfg.serverName,
        urlOnlyQr: cli.urlOnly,
        appLinkQr: cli.app,
        out,
        terminalWidth,
      });
      shownAny = true;
      if (tsProbe.funnelEnabled) {
        out("[qr] Warning: Tailscale Funnel is enabled on this endpoint (publicly reachable). Disable Funnel for tailnet-only privacy.");
      }
    } else if (!tsProbe.serveUrl && Array.isArray(tsProbe.ips) && tsProbe.ips.length) {
      out("");
      out(`[qr] Tailscale detected (${tsProbe.ips[0]}). For private HTTPS access, run: tailscale serve --bg https / http://127.0.0.1:${cfg.viewerPort}`);
      out(`[qr] For cross-machine pi hosts over Tailscale, set localHost: "tailscale" in relay/config.json and PI_REMOTE_RELAY=ws://${tsProbe.ips[0]}:${cfg.localPort} in the host .env.`);
    }
  }
  if (cfg.allowIpv6Lan === true) {
    const { viewerIpv6Candidates } = require("../relay/access");
    const v6 = !cfg.publishedViewer && viewerIpv6Candidates(cfg, options.lanDeps?.networkInterfaces)[0];
    if (v6) {
      out("");
      out(`[qr] Optional IPv6 LAN address (plaintext HTTP/WS; ensure firewall permits port ${cfg.viewerPort}): http://[${v6.address}]:${cfg.viewerPort}/`);
      shownAny = true;
    }
  }
  if (!shownAny) {
    if (lan.hint) { out("[qr] " + lan.hint); return 1; }
    out(`[qr] No usable LAN address detected and no public URL specified. Pass a temporary domain (node deploy/qr.cjs https://...) or add --tunnel to request a Cloudflare random domain.`);
    return 1;
  }
  if (!cfg.viewerToken && !cli.urlOnly) {
    out("");
    out("Hint: local viewerToken not found, so the QR code above contains only the URL. To skip typing the token, pass --env <file containing PI_REMOTE_VIEWER_TOKEN> or run node deploy/setup.cjs --local first.");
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
