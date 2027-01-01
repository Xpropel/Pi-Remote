"use strict";
/**
 * relay/tailscale.js -- Zero-dependency, read-only Tailscale detection helpers.
 *
 * Self-contained under `relay/` so both standalone relay deployments and
 * `deploy/` CLI tools (qr.cjs, personal-diagnostics.cjs) can share it without
 * bundling `tailscaled` or modifying any system network settings.
 */
const os = require("node:os");
const net = require("node:net");
const { execFile, execFileSync } = require("node:child_process");

/** RFC 6598 CGNAT range (100.64.0.0/10) used by Tailscale for IPv4 tailnet addresses. */
function isTailscaleIpv4(address) {
  if (typeof address !== "string" || !net.isIPv4(address)) return false;
  const parts = address.split(".").map(Number);
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

/** Return detected Tailscale IPv4 addresses on local interfaces (never mixed into LAN candidates). */
function tailscaleInterfaces(getInterfaces = os.networkInterfaces) {
  const seen = new Set();
  const out = [];
  let interfaces = {};
  try {
    interfaces = getInterfaces() || {};
  } catch {
    return out;
  }
  for (const [name, records] of Object.entries(interfaces)) {
    const lower = String(name || "").toLowerCase();
    const score = lower.includes("tailscale") ? 20 : /^(?:utun|tun|wg)/.test(lower) ? 10 : 0;
    for (const info of records || []) {
      const isV4 = info && (info.family === "IPv4" || info.family === 4);
      if (!isV4 || info.internal) continue;
      const addr = String(info.address || "").trim();
      if (!isTailscaleIpv4(addr) || seen.has(addr)) continue;
      seen.add(addr);
      out.push({ address: addr, iface: name, score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out.map(({ address, iface }) => ({ address, iface }));
}

function pickTailscaleIp(getInterfaces = os.networkInterfaces) {
  return tailscaleInterfaces(getInterfaces)[0]?.address || "";
}

function normalizeTailnetUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (!parsed.host) return "";
    const p = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") + "/" : "/";
    return `${parsed.protocol}//${parsed.host}${p}`;
  } catch {
    return "";
  }
}

function proxyTargetsPort(target, port) {
  const raw = typeof target === "string" ? target.trim() : "";
  if (!raw || !port) return false;
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`);
    const host = url.hostname.toLowerCase();
    const targetPort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") && targetPort === Number(port);
  } catch {
    return false;
  }
}

/** Parse `tailscale serve status --json` output without throwing. */
function parseTailscaleServeStatus(rawJson, port = 7002) {
  let serveUrl = "";
  let funnelEnabled = false;
  if (!rawJson || typeof rawJson !== "object") return { serveUrl, funnelEnabled };
  const web = rawJson.Web && typeof rawJson.Web === "object" ? rawJson.Web : {};
  const allowFunnel = rawJson.AllowFunnel && typeof rawJson.AllowFunnel === "object" ? rawJson.AllowFunnel : {};
  for (const [hostPort, cfg] of Object.entries(web)) {
    const handlers = cfg && typeof cfg.Handlers === "object" ? cfg.Handlers : {};
    for (const [mount, h] of Object.entries(handlers)) {
      if (!h || !proxyTargetsPort(h.Proxy, port)) continue;
      let origin = "";
      try {
        const parsedHost = new URL(`https://${hostPort}`);
        origin = parsedHost.origin;
      } catch {
        continue;
      }
      const normMount = mount && mount !== "/" ? (mount.startsWith("/") ? mount : `/${mount}`).replace(/\/+$/, "") + "/" : "/";
      serveUrl = normalizeTailnetUrl(`${origin}${normMount}`);
      if (allowFunnel[hostPort] === true) funnelEnabled = true;
      break;
    }
    if (serveUrl) break;
  }
  return { serveUrl, funnelEnabled };
}

function defaultExec(cmd, args, timeoutMs) {
  return execFileSync(cmd, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
}

function defaultExecAsync(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

/**
 * Read-only probe of local Tailscale state. Safe to call when Tailscale is not
 * installed (returns `{ installed: false, ... }` silently). Never modifies any
 * system setting.
 */
function probeTailscaleStatus({ port = 7002, execImpl = defaultExec, getInterfaces = os.networkInterfaces, timeoutMs = 800 } = {}) {
  const ifaceIps = tailscaleInterfaces(getInterfaces).map((item) => item.address);
  let statusJson = null;
  let installed = false;
  try {
    const out = execImpl("tailscale", ["status", "--json"], timeoutMs);
    installed = true;
    statusJson = JSON.parse(String(out || "{}"));
  } catch (err) {
    if (err && err.code !== "ENOENT") installed = true;
    return { installed, running: false, dnsName: "", ips: ifaceIps, serveUrl: "", funnelEnabled: false };
  }
  const running = statusJson?.BackendState === "Running";
  const dnsName = typeof statusJson?.Self?.DNSName === "string"
    ? statusJson.Self.DNSName.replace(/\.+$/, "").trim()
    : "";
  const statusIps = Array.isArray(statusJson?.Self?.TailscaleIPs)
    ? statusJson.Self.TailscaleIPs.filter(isTailscaleIpv4)
    : [];
  const ips = [...new Set([...statusIps, ...ifaceIps])];
  let serveUrl = "";
  let funnelEnabled = false;
  if (running) {
    try {
      const serveOut = execImpl("tailscale", ["serve", "status", "--json"], timeoutMs);
      const parsed = parseTailscaleServeStatus(JSON.parse(String(serveOut || "{}")), port);
      serveUrl = parsed.serveUrl;
      funnelEnabled = parsed.funnelEnabled;
    } catch {
      // Older Tailscale versions or unconfigured serve return non-zero / empty output.
    }
  }
  return { installed, running, dnsName, ips, serveUrl, funnelEnabled };
}

/**
 * Async variant of probeTailscaleStatus for async diagnostic flows so Windows
 * Node 22 does not spawn nested SyncProcessRunner loops alongside active I/O.
 */
async function probeTailscaleStatusAsync({ port = 7002, execAsyncImpl = defaultExecAsync, getInterfaces = os.networkInterfaces, timeoutMs = 800 } = {}) {
  const ifaceIps = tailscaleInterfaces(getInterfaces).map((item) => item.address);
  let statusJson = null;
  let installed = false;
  try {
    const out = await execAsyncImpl("tailscale", ["status", "--json"], timeoutMs);
    installed = true;
    statusJson = JSON.parse(String(out || "{}"));
  } catch (err) {
    if (err && err.code !== "ENOENT") installed = true;
    return { installed, running: false, dnsName: "", ips: ifaceIps, serveUrl: "", funnelEnabled: false };
  }
  const running = statusJson?.BackendState === "Running";
  const dnsName = typeof statusJson?.Self?.DNSName === "string"
    ? statusJson.Self.DNSName.replace(/\.+$/, "").trim()
    : "";
  const statusIps = Array.isArray(statusJson?.Self?.TailscaleIPs)
    ? statusJson.Self.TailscaleIPs.filter(isTailscaleIpv4)
    : [];
  const ips = [...new Set([...statusIps, ...ifaceIps])];
  let serveUrl = "";
  let funnelEnabled = false;
  if (running) {
    try {
      const serveOut = await execAsyncImpl("tailscale", ["serve", "status", "--json"], timeoutMs);
      const parsed = parseTailscaleServeStatus(JSON.parse(String(serveOut || "{}")), port);
      serveUrl = parsed.serveUrl;
      funnelEnabled = parsed.funnelEnabled;
    } catch {
      // Older Tailscale versions or unconfigured serve return non-zero / empty output.
    }
  }
  return { installed, running, dnsName, ips, serveUrl, funnelEnabled };
}

module.exports = {
  isTailscaleIpv4,
  tailscaleInterfaces,
  pickTailscaleIp,
  parseTailscaleServeStatus,
  probeTailscaleStatus,
  probeTailscaleStatusAsync,
};
