"use strict";
// Internal, loopback-only readiness checks for a co-located installation.
// An ordinary health response cannot establish which data and credentials
// are active, or whether the device and viewer listeners belong together.
const crypto = require("node:crypto");
const path = require("node:path");
const http = require("node:http");
const CHECK = "/.well-known/pi-remote/ready";
const PRODUCT = "pi-remote";
const ROOT = path.resolve(__dirname, "..");
const PROTO = require("./protocol.json").proto;

const fresh = () => crypto.randomBytes(20).toString("hex");
const loopback = addr => typeof addr === "string" && (addr === "::1" || /^(?:::ffff:)?127\./.test(addr));

function proof(cfg, info, nonce, root) {
  const data = path.resolve(root, cfg.dataDir || "data/rooms");
  const accounts = path.resolve(root, cfg.accountsDir || (path.basename(data) === "rooms" ?
    path.join(path.dirname(data), "accounts") : path.join(data, "accounts")));
  const fields = [
    "pi-remote/ready/v1", nonce, info.instance, info.channel, info.proto, info.localPort, info.viewerPort,
    info.lanReady, data, accounts, path.resolve(root, cfg.webRoot || "web"), cfg.accountId || "admin",
    cfg.localHost || "127.0.0.1", cfg.viewerHost || "127.0.0.1", String(cfg.viewerToken || "").trim(),
    String(cfg.adminToken || "").trim(),
  ];
  if (info.credentialsPending === true) fields.push("credentials_pending");
  return crypto.createHmac("sha256", String(cfg.localToken || "").trim()).update(JSON.stringify(fields)).digest("hex");
}

// Recheck the actual socket on every reconnect. A different process can
// bind a port between the HTTP probes and the next WebSocket handshake.
// The random challenge is public. No credential is placed in a URL.
function socketProof(channel, token, nonce) {
  return crypto.createHmac("sha256", String(token || "").trim())
    .update("pi-remote/ws/v1/" + channel + "/" + nonce).digest("hex");
}

function socketGreeting(request, channel, config) {
  const match = /[?&]pi_check=([a-f0-9]{40})(?:&|$)/.exec(request.url);
  if (!match || !loopback(request.socket.localAddress) || !loopback(request.socket.remoteAddress)) return null;
  const token = config[channel + "Token"];
  if (!token) return null;
  return { type: "local_ready", proof: socketProof(channel, token, match[1]) };
}

function socketCheck(url, token) {
  const target = new URL(url);
  const nonce = fresh();
  target.searchParams.set("pi_check", nonce);
  const expected = Buffer.from(socketProof("local", token, nonce));
  return {
    url: target.href,
    accepts(frame) {
      return frame?.type === "local_ready" && typeof frame.proof === "string" && /^[a-f0-9]{64}$/.test(frame.proof) &&
        crypto.timingSafeEqual(expected, Buffer.from(frame.proof));
    },
  };
}

function serveReadiness(request, response, channel, config, context) {
  if (request.url !== CHECK) return false;
  const nonce = request.headers["x-pi-remote-check"];
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };
  if (request.method !== "GET" || !loopback(request.socket.remoteAddress) || !loopback(request.socket.localAddress) ||
      request.headers.origin || request.headers["x-forwarded-for"] || request.headers.forwarded ||
      request.headers.host !== "127.0.0.1:" + request.socket.localPort ||
      typeof nonce !== "string" || !/^[a-f0-9]{40}$/.test(nonce)) {
    response.writeHead(404, headers);
    response.end("{}");
    return true;
  }
  if (!context.localPort || !context.viewerPort || !context.ready || !config.localToken || !config.viewerToken) {
    response.writeHead(503, headers);
    response.end("{}");
    return true;
  }
  const info = { product: PRODUCT, proto: PROTO, instance: context.instance, channel,
    localPort: context.localPort, viewerPort: context.viewerPort, lanReady: !!context.lanAddress,
    ...(context.deviceListUnavailable?.() ? { deviceListUnavailable: true } : {}) };
  // Optional diagnostic, independent of instance and access checks.
  const pressure = context.viewerPressure?.();
  if (pressure?.stalled) info.viewerStall = true;
  if (pressure?.limited) info.viewerLimited = true;
  if (context.metadataPending?.()) info.metadataPending = true;
  if (context.credentialsPending?.()) info.credentialsPending = true;
  if (context.cachePressure?.()) info.cachePressure = true;
  response.writeHead(200, headers);
  response.end(JSON.stringify({ ...info, proof: proof(config, info, nonce, ROOT) }));
  return true;
}

// No redirects, cookies, token headers or network-selected hosts. Limit
// wall time and bytes, including a peer which never finishes the response.
function requestLocal(port, resource, { nonce, timeout, head = false, max = 4096 }) {
  return new Promise(resolve => {
    let req, timer, done = false;
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(value);
    }
    try {
      req = http.request({ host: "127.0.0.1", port, path: resource, agent: false, method: head ? "HEAD" : "GET",
        headers: nonce ? { "x-pi-remote-check": nonce } : {} }, response => {
        let total = 0;
        const chunks = [];
        response.on("data", chunk => {
          total += chunk.length;
          if (total > max) return finish({ reason: "oversize" });
          chunks.push(chunk);
        });
        response.on("error", () => finish({ reason: "incomplete" }));
        response.on("aborted", () => finish({ reason: "incomplete" }));
        response.on("end", () => finish({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", error => finish({ reason: error.code === "ECONNREFUSED" ? "absent" : "connection" }));
      req.on("upgrade", (_res, socket) => { socket.destroy(); finish({ reason: "upgrade" }); });
      timer = setTimeout(() => finish({ reason: "timeout" }), timeout);
      req.end();
    } catch { finish({ reason: "invalid" }); }
  });
}

async function channelStatus(cfg, root, channel, timeout) {
  const nonce = fresh();
  const reply = await requestLocal(cfg[channel + "Port"], CHECK, { nonce, timeout });
  if (reply.reason) return { state: reply.reason };
  if (reply.status !== 200 || !/^application\/json\b/i.test(reply.headers["content-type"])) return { state: "unrecognized" };
  let info;
  try { info = JSON.parse(reply.text); } catch { return { state: "unrecognized" }; }
  if (info?.product !== PRODUCT || info.channel !== channel) return { state: "unrecognized" };
  if (info.proto !== PROTO) return { state: "protocol" };
  if (info.localPort !== cfg.localPort || info.viewerPort !== cfg.viewerPort) return { state: "ports" };
  if (typeof info.instance !== "string" || !/^[a-f0-9-]{36}$/.test(info.instance) ||
      typeof info.lanReady !== "boolean" || !cfg.localToken || !cfg.viewerToken ||
      typeof info.proof !== "string" || !/^[a-f0-9]{64}$/.test(info.proof) ||
      !crypto.timingSafeEqual(Buffer.from(info.proof), Buffer.from(proof(cfg, info, nonce, root)))) {
    return { state: "different" };
  }
  return { state: "verified", instance: info.instance, lanReady: info.lanReady,
    deviceListUnavailable: info.deviceListUnavailable === true,
    metadataPending: info.metadataPending === true, credentialsPending: info.credentialsPending === true,
    cachePressure: info.cachePressure === true, viewerStall: info.viewerStall === true, viewerLimited: info.viewerLimited === true };
}

async function checkViewerFiles(port, timeout) {
  const html = await requestLocal(port, "/", { timeout, max: 256 * 1024 });
  if (html.status !== 200 || !/^text\/html\b/i.test(html.headers["content-type"])) return false;
  const scripts = Array.from(html.text.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi), match => match[1]);
  const entry = scripts.find(src => /^(?:\.\/|\/)?assets\/[a-zA-Z0-9._-]+\.js$/.test(src));
  if (!entry) return false;
  const resource = "/" + entry.replace(/^\.?\//, "");
  const script = await requestLocal(port, resource, { timeout, head: true });
  return script.status === 200 && /^(?:application|text)\/javascript\b/i.test(script.headers["content-type"]) &&
    Number(script.headers["content-length"]) > 0;
}

async function inspectRelay(config, { root = ROOT, timeout = 1200, web = true } = {}) {
  const [local, viewer] = await Promise.all(["local", "viewer"].map(channel => channelStatus(config, root, channel, timeout)));
  const states = { local: local.state, viewer: viewer.state };
  if (local.state === "absent" && viewer.state === "absent") return { ...states, state: "offline" };
  if (local.state !== "verified" || viewer.state !== "verified" || local.instance !== viewer.instance) {
    return { ...states, state: "conflict" };
  }
  const webReady = web ? await checkViewerFiles(config.viewerPort, timeout) : undefined;
  return { ...states, state: "ready", webReady, lanReady: viewer.lanReady,
    ...(local.viewerStall && viewer.viewerStall ? { viewerStall: true } : {}),
    ...(local.viewerLimited && viewer.viewerLimited ? { viewerLimited: true } : {}),
    ...(local.deviceListUnavailable && viewer.deviceListUnavailable ? { deviceListUnavailable: true } : {}),
    ...(local.metadataPending && viewer.metadataPending ? { metadataPending: true } : {}),
    ...(local.credentialsPending && viewer.credentialsPending ? { credentialsPending: true } : {}),
    ...(local.cachePressure && viewer.cachePressure ? { cachePressure: true } : {}) };
}

function conflictMessage(config, result) {
  const port = (label, n, state) => label + " " + n + " (" + state + ")";
  return "Cannot verify both ports for this installation. " + port("Device", config.localPort, result.local) +
    " and " + port("viewer", config.viewerPort, result.viewer) + ". Check for an older relay, another installation or a service using a port. " +
    "Stop only the matching service or use npm run personal -- --ports=7101,7102 with two free ports.";
}

module.exports = { serveReadiness, inspectRelay, conflictMessage, socketGreeting, socketCheck };
