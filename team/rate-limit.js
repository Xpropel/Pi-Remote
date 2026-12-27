"use strict";

const net = require("node:net");

/**
 * @typedef {Pick<import("node:http").IncomingMessage, "headers" | "socket">} Source
 * @typedef {"login" | "admin" | "ws"} Surface
 * @typedef {{count: number, end: number}} Window
 * @typedef {{address: (req: Source) => string, blocked: (surface: Surface, key: string) => boolean,
 *   remaining: (surface: Surface, key: string) => number, fail: (surface: Surface, key: string) => void,
 *   size: (surface: Surface) => number}} Limiter
 * @typedef {{blocked: (key: string) => boolean, remaining: (key: string) => number,
 *   fail: (key: string) => void, size: () => number}} Bucket
 */

const LIMIT_MAX = 20;
const LIMIT_WINDOW_MS = 60_000;
const LIMIT_MAP_MAX = 4096;

/** @param {string} ip */
function ipv6Prefix64(ip) {
  const lower = ip.toLowerCase();
  /** @param {string[]} groups */
  const groupWidth = groups => groups.reduce((total, g) => total + (g.includes(".") ? 2 : 1), 0);
  const [head, tail] = lower.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array.from({ length: 8 - groupWidth(headGroups) - groupWidth(tailGroups) }, () => "0"), ...tailGroups];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/** @param {unknown} raw */
function parseIpCandidate(raw) {
  if (typeof raw !== "string") return "";
  let value = raw.trim();
  if (!value) return "";
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return "";
    const after = value.slice(end + 1);
    if (after && !/^:\d{1,5}$/.test(after)) return "";
    value = value.slice(1, end);
  } else if (net.isIP(value) === 0) {
    const v4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(value);
    if (!v4Port || Number(v4Port[2]) > 65535) return "";
    value = v4Port[1];
  }
  const family = net.isIP(value);
  if (family === 0) return "";
  if (family === 6) {
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
    if (mapped && net.isIPv4(mapped[1])) return mapped[1];
    return value === "::1" ? "::1" : ipv6Prefix64(value);
  }
  return value;
}

/** @param {Source} req @param {boolean} [trustProxy] */
function clientAddress(req, trustProxy = false) {
  const peer = parseIpCandidate(req?.socket?.remoteAddress) || "unknown";
  if (!trustProxy) return peer;
  const xff = req?.headers?.["x-forwarded-for"];
  const rawXff = Array.isArray(xff) ? xff.join(",") : (typeof xff === "string" ? xff : "");
  if (rawXff.trim()) {
    const hops = rawXff.split(",").map(h => h.trim()).filter(Boolean);
    const rightmost = hops.length ? parseIpCandidate(hops[hops.length - 1]) : "";
    return rightmost || peer;
  }
  const xri = req?.headers?.["x-real-ip"];
  const rawXri = Array.isArray(xri) ? xri[0] : xri;
  if (typeof rawXri === "string" && rawXri.trim()) {
    return parseIpCandidate(rawXri) || peer;
  }
  return peer;
}

/**
 * @param {() => number} nowFn
 * @param {number} maxAttempts
 * @param {number} windowMs
 * @returns {Bucket}
 */
function makeBucketStore(nowFn, maxAttempts, windowMs) {
  /** @type {Map<string, Window>} */
  const attempts = new Map();
  /** @param {string} key @param {number} now */
  function find(key, now) {
    const current = attempts.get(key);
    if (current && current.end <= now) {
      attempts.delete(key);
      return;
    }
    return current;
  }
  /** @param {number} now */
  function makeRoom(now) {
    // Fixed-length windows in a monotonic clock are ordered by expiry.
    for (const [key, entry] of attempts) {
      if (entry.end > now) break;
      attempts.delete(key);
    }
    if (attempts.size < LIMIT_MAP_MAX) return;
    for (const [key, entry] of attempts) {
      if (entry.count < maxAttempts) {
        attempts.delete(key);
        return;
      }
    }
    const first = attempts.keys().next();
    if (!first.done) attempts.delete(first.value);
  }
  return {
    blocked: key => (find(key, nowFn())?.count || 0) >= maxAttempts,
    remaining(key) {
      const now = nowFn();
      return Math.max(0, (find(key, now)?.end ?? now) - now);
    },
    fail(key) {
      const now = nowFn();
      const current = find(key, now);
      if (current) current.count++;
      else {
        if (attempts.size >= LIMIT_MAP_MAX) makeRoom(now);
        attempts.set(key, { count: 1, end: now + windowMs });
      }
    },
    size: () => attempts.size,
  };
}

const elapsed = () => Math.floor(performance.now());

/**
 * @param {{trustProxy?: boolean, now?: () => number, max?: number, windowMs?: number}} [options]
 * @returns {Limiter}
 */
function authLimit({ trustProxy = false, now = elapsed, max = LIMIT_MAX, windowMs = LIMIT_WINDOW_MS } = {}) {
  const surfaces = {
    login: makeBucketStore(now, max, windowMs),
    admin: makeBucketStore(now, max, windowMs),
    ws: makeBucketStore(now, max, windowMs),
  };
  return {
    address: req => clientAddress(req, trustProxy),
    blocked: (surface, key) => surfaces[surface].blocked(key),
    remaining: (surface, key) => surfaces[surface].remaining(key),
    fail: (surface, key) => { surfaces[surface].fail(key); },
    size: surface => surfaces[surface].size(),
  };
}

module.exports = { authLimit, clientAddress, LIMIT_MAX, LIMIT_WINDOW_MS };
