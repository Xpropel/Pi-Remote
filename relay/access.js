"use strict";
const os = require("node:os");
const net = require("node:net");
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { isTailscaleIpv4 } = require("./tailscale");

const ACCESS_FILE = Symbol("personalAccessFile");

function privateAddress(address) {
  return typeof address === "string" && net.isIPv4(address) &&
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address);
}

/** Normalize socket remoteAddress: strip IPv4-mapped IPv6 prefix (::ffff:) and scope zone ID (%en0). */
function normalizeRemoteIp(raw) {
  if (typeof raw !== "string") return "";
  let addr = raw.trim();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);
  if (/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.test(addr)) {
    const v4 = addr.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return addr;
}

function isLoopbackIp(raw) {
  const addr = normalizeRemoteIp(raw);
  return addr === "::1" || (net.isIPv4(addr) && addr.startsWith("127."));
}

function expandIpv6Groups(raw) {
  const addr = normalizeRemoteIp(raw).toLowerCase();
  if (net.isIPv6(addr) === false) return null;
  const [headPart, tailPart] = addr.split("::");
  const head = headPart ? headPart.split(":") : [];
  const tail = tailPart ? tailPart.split(":") : [];
  const widthOf = (groups) => groups.reduce((n, g) => n + (g.includes(".") ? 2 : 1), 0);
  const expand = (groups) => {
    const out = [];
    for (const g of groups) {
      if (g.includes(".")) {
        const octets = g.split(".").map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
        out.push(((octets[0] << 8) | octets[1]).toString(16));
        out.push(((octets[2] << 8) | octets[3]).toString(16));
      } else {
        out.push(parseInt(g || "0", 16).toString(16));
      }
    }
    return out;
  };
  const missing = 8 - widthOf(head) - widthOf(tail);
  if (tailPart === undefined) {
    const full = expand(head);
    return full && full.length === 8 ? full : null;
  }
  if (missing < 0) return null;
  const full = expand([...head, ...Array(missing).fill("0"), ...tail]);
  return full && full.length === 8 ? full : null;
}

function ipv6Prefix64(raw) {
  const groups = expandIpv6Groups(raw);
  if (!groups) return "";
  return `${groups.slice(0, 4).join(":")}::/64`;
}

function isLinkLocalIpv6(raw) {
  const groups = expandIpv6Groups(raw);
  if (!groups) return false;
  const first = parseInt(groups[0], 16);
  return (first & 0xffc0) === 0xfe80;
}

function isUlaIpv6(raw) {
  const groups = expandIpv6Groups(raw);
  if (!groups) return false;
  const first = parseInt(groups[0], 16);
  return (first & 0xfe00) === 0xfc00;
}

function isTailscaleIpv6(raw) {
  const groups = expandIpv6Groups(raw);
  if (!groups) return false;
  return groups[0] === "fd7a" && groups[1] === "115c" && groups[2] === "a1e0";
}

/** Return non-internal, non-link-local, non-Tailscale IPv6 candidates with their /64 prefix. */
function lanIpv6Candidates(getInterfaces = os.networkInterfaces) {
  const seen = new Set();
  const out = [];
  let interfaces = {};
  try { interfaces = getInterfaces() || {}; } catch { return out; }
  for (const [name, records] of Object.entries(interfaces)) {
    const virtual = /^(?:lo\d*$|docker|br-|bridge|veth|virbr|vmnet|vbox|utun|tun|tap|wg|tailscale|wsl|vethernet|awdl|llw)|hyper-v|virtual|vpn/i.test(name);
    for (const record of records || []) {
      if (!record || record.internal || ![6, "IPv6"].includes(record.family)) continue;
      const addr = normalizeRemoteIp(record.address);
      if (!addr || !net.isIPv6(addr) || addr === "::1" || isLinkLocalIpv6(addr) || isTailscaleIpv6(addr)) continue;
      if (seen.has(addr)) continue;
      seen.add(addr);
      const prefix64 = ipv6Prefix64(addr);
      if (!prefix64) continue;
      const ula = isUlaIpv6(addr);
      const score = (virtual ? 0 : 40) + (ula ? 20 : 10) + (record.temporary === false ? 5 : 0);
      out.push({ address: addr, prefix64, iface: name, ula, score });
    }
  }
  out.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address));
  return out;
}

function localIpv6Prefixes64(getInterfaces = os.networkInterfaces) {
  const prefixes = new Set();
  for (const item of lanIpv6Candidates(getInterfaces)) {
    if (item.prefix64) prefixes.add(item.prefix64);
  }
  return prefixes;
}

/**
 * Source-IP policy guard for `lanPolicy: "private-subnet"` and `allowLanLocal: true`.
 * Always permits loopback; permits RFC1918 IPv4, optional Tailscale (100.64.0.0/10 &
 * fd7a:115c:a1e0::/48), and optional IPv6 (link-local, ULA, or current local /64 prefix).
 */
function isAllowedPrivateSource(rawRemoteAddr, { allowIpv6Lan = false, allowTailscale = true, getInterfaces = os.networkInterfaces } = {}) {
  const addr = normalizeRemoteIp(rawRemoteAddr);
  if (!addr) return false;
  if (isLoopbackIp(addr)) return true;
  if (privateAddress(addr)) return true;
  if (allowTailscale && (isTailscaleIpv4(addr) || isTailscaleIpv6(addr))) return true;
  if (allowIpv6Lan && net.isIPv6(addr)) {
    if (isLinkLocalIpv6(addr) || isUlaIpv6(addr)) return true;
    const prefix = ipv6Prefix64(addr);
    if (prefix && localIpv6Prefixes64(getInterfaces).has(prefix)) return true;
  }
  return false;
}

function privateInterfaces(getInterfaces = os.networkInterfaces) {
  const result = new Map();
  let interfaces;
  try { interfaces = getInterfaces(); } catch { return []; }
  for (const [name, records] of Object.entries(interfaces || {})) {
    const virtual = /^(?:lo\d*$|docker|br-|bridge|veth|virbr|vmnet|vbox|utun|tun|tap|wg|tailscale|wsl|vethernet|awdl|llw)|hyper-v|virtual|vpn/i.test(name);
    for (const record of records || []) {
      if (record?.internal || !privateAddress(record?.address) || ![4, "IPv4"].includes(record.family)) continue;
      const { address } = record;
      if (!result.has(address) || !virtual) result.set(address, { address, virtual });
    }
  }
  return [...result.values()];
}

function validateAccess(config) {
  if (!Object.hasOwn(config, "personalAccess")) return;
  if (config.lanPolicy === "private-subnet") {
    if (config.personalAccess !== "local" && !privateAddress(config.personalAccess)) {
      throw new Error("Invalid personalAccess. Run npm run personal -- --local-only or select a private LAN address.");
    }
    return;
  }
  if (config.localHost !== "127.0.0.1" || config.viewerHost !== "127.0.0.1") {
    throw new Error("Personal mode requires localHost and viewerHost to stay on 127.0.0.1. Check relay/config.json and host overrides.");
  }
  if (config.personalAccess !== "local" && !privateAddress(config.personalAccess)) {
    throw new Error("Invalid personalAccess. Run npm run personal -- --local-only or select a private LAN address.");
  }
}

function usesPinnedViewer(config) {
  return Object.hasOwn(config || {}, "personalAccess") && !["off", "private-subnet"].includes(config.lanPolicy);
}

function viewerIpv6Candidates(config, getInterfaces) {
  if (config?.allowIpv6Lan !== true || config.lanPolicy === "off" || usesPinnedViewer(config)) return [];
  const host = normalizeRemoteIp(config.viewerHost);
  if (!net.isIPv6(host) || isLoopbackIp(host)) return [];
  const candidates = lanIpv6Candidates(getInterfaces);
  if (host === "::") return candidates;
  const wanted = expandIpv6Groups(host)?.join(":");
  return candidates.filter(item => expandIpv6Groups(item.address)?.join(":") === wanted);
}

// null means the listener accepts connections on all interfaces.
// An empty string means there is no eligible LAN address for a phone.
function viewerAddress(config, getInterfaces = os.networkInterfaces) {
  if (config?.lanPolicy === "off") return "";
  // private-subnet filters sources. An explicit bind still limits the listener.
  if (usesPinnedViewer(config)) {
    const addr = config.personalAccess;
    if (!privateAddress(addr)) return "";
    return privateInterfaces(getInterfaces).some(item => item.address === addr) ? addr : "";
  }
  const host = String(config?.viewerHost || "127.0.0.1").trim();
  if (host === "0.0.0.0" || host === "::") return null;
  return privateAddress(host) && privateInterfaces(getInterfaces).some(item => item.address === host) ? host : "";
}

// The standalone QR helper and relay also ship without the attach launcher.
function keeperFile(env = process.env) {
  const file = String(env.PI_REMOTE_ATTACH_FILE || "").trim();
  const raw = String(env.PI_CODING_AGENT_DIR || "").trim();
  const home = os.homedir();
  const dir = file ? path.dirname(path.resolve(file)) : !raw ? path.join(home, ".pi", "agent") :
    raw === "~" ? home : /^~[\\/]/.test(raw) ? path.join(home, raw.slice(2)) :
      /^file:\/\//i.test(raw) ? fileURLToPath(raw) : path.resolve(raw);
  return path.join(dir, "pi-remote-local.json");
}

module.exports = {
  ACCESS_FILE,
  privateAddress,
  privateInterfaces,
  normalizeRemoteIp,
  isLoopbackIp,
  ipv6Prefix64,
  isLinkLocalIpv6,
  isUlaIpv6,
  isTailscaleIpv6,
  lanIpv6Candidates,
  localIpv6Prefixes64,
  isAllowedPrivateSource,
  validateAccess,
  viewerAddress,
  viewerIpv6Candidates,
  usesPinnedViewer,
  keeperFile,
};
