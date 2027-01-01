"use strict";

const { readInlineScriptHashes } = require("../relay/webIndex");
const { serverOrigin, originOK } = require("./origin");

/**
 * @typedef {Pick<import("node:http").IncomingMessage, "headers">} Request
 * @typedef {import("./server").ServerOptions["tls"]} Tls
 */

// http://localhost is Capacitor's Android WebView origin (capacitor://localhost is iOS).
// Trusting it carries no CSRF risk because auth uses explicit bearer tokens, never cookies.
const apps = ["http://localhost", "capacitor://localhost"];

/**
 * @param {Tls} tls
 * @param {string | undefined} canonical
 * @param {readonly string[]} allowedOrigins
 * @returns {(req: Request) => boolean}
 */
function originPolicy(tls, canonical, allowedOrigins) {
  const trusted = new Set([...apps, ...allowedOrigins.map(serverOrigin)]);
  return req => {
    try {
      const origin = req.headers.origin;
      const direct = new URL((tls ? "https://" : "http://") + req.headers.host);
      // Explicit reverse proxy configuration supersedes the upstream Host.
      const own = canonical || (originOK(direct) && direct.origin);
      return !!own && (origin === undefined || origin === own || trusted.has(origin));
    } catch { return false; }
  };
}

/** @param {Pick<import("node:http").ServerResponse, "getHeader" | "setHeader">} res @param {string} token */
function appendVary(res, token) {
  const existing = res.getHeader("Vary");
  const values = (Array.isArray(existing) ? existing.join(",") : String(existing || ""))
    .split(",")
    .map(v => v.trim())
    .filter(Boolean);
  if (!values.some(v => v === "*" || v.toLowerCase() === token.toLowerCase())) {
    values.push(token);
    res.setHeader("Vary", values.join(", "));
  }
}

/**
 * @param {string} webRoot
 * @param {string | undefined} canonical
 * @param {readonly string[]} allowedOrigins
 * @param {Tls} tls
 * @returns {(req: Request, hashes?: string[]) => string}
 */
function makeWebCspBuilder(webRoot, canonical, allowedOrigins, tls) {
  const trustedOrigins = allowedOrigins.map(serverOrigin);
  // Bound the cache to one origin. A shared entry page can be served
  // through multiple private host names or change after a deployment.
  /** @type {{origin?: string, hashes: string[], policy: string} | undefined} */
  let previous;
  return (req, hashes = readInlineScriptHashes(webRoot)) => {
    const origin = canonical || req.headers.host;
    if (previous && previous.origin === origin && previous.hashes === hashes) return previous.policy;
    const scripts = ["'self'", ...hashes].join(" ");
    const connect = new Set(["'self'"]);
    if (canonical) {
      connect.add(canonical.replace(/^http/, "ws"));
    } else if (typeof req?.headers?.host === "string") {
      try {
        const direct = new URL((tls ? "https://" : "http://") + req.headers.host);
        if (originOK(direct)) connect.add(direct.origin.replace(/^http/, "ws"));
      } catch { /* ignore invalid Host */ }
    }
    for (const origin of trustedOrigins) {
      connect.add(origin);
      connect.add(origin.replace(/^http/, "ws"));
    }
    // The hosted web shell lets users enter any valid separate team origin (https/wss, or loopback http/ws
    // matching teamOrigin()). Each target team server still enforces its own Origin allowlist and bearer auth;
    // API responses keep strict API_CSP and remote cleartext http:/ws: remain blocked.
    for (const source of [
      "https:",
      "wss:",
      "http://localhost:*",
      "http://127.0.0.1:*",
      "http://[::1]:*",
      "ws://localhost:*",
      "ws://127.0.0.1:*",
      "ws://[::1]:*",
    ]) {
      connect.add(source);
    }
    const policy = [
      "default-src 'self'",
      `script-src ${scripts}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "media-src 'self' blob:",
      "manifest-src 'self'",
      "worker-src 'self' blob:",
      `connect-src ${[...connect].join(" ")}`,
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join("; ");
    previous = { origin, hashes, policy };
    return policy;
  };
}

module.exports = { originPolicy, appendVary, makeWebCspBuilder };
