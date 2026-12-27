"use strict";

/**
 * @typedef {{securityHeaders?: boolean, cspExtraConnectSrc?: string[], cspConnectSrc?: string[] | null,
 *   scriptHashes?: string[] | null}} HeaderOptions
 * @typedef {Record<string, string>} Headers
 */

/** @param {unknown} list @returns {string[]} */
function cleanCspTokens(list) {
  /** @type {string[]} */
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (token && !/[\s;,'"<>]/.test(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

/** @param {HeaderOptions} [options] @returns {Headers} */
function buildSecurityHeaders({ securityHeaders = true, cspExtraConnectSrc = [], cspConnectSrc = null, scriptHashes = null } = {}) {
  if (securityHeaders === false) return {};
  // An empty list means the page has no inline scripts. Only callers
  // without a page policy use the historical default header.
  const scriptSrc = Array.isArray(scriptHashes)
    ? ["'self'", ...scriptHashes].join(" ")
    : "'self' 'unsafe-inline'";
  // Default connect-src keeps ws/wss and http/https so LAN, self-hosted relays, and separate Team origins work.
  // Operators who want strict connect-src can pass cspConnectSrc explicitly.
  const connect = Array.isArray(cspConnectSrc) && cspConnectSrc.length
    ? cleanCspTokens(cspConnectSrc)
    : ["'self'", "ws:", "wss:", "http:", "https:"];
  if (!connect.includes("'self'")) connect.unshift("'self'");
  for (const token of cleanCspTokens(cspExtraConnectSrc)) {
    if (!connect.includes(token)) connect.push(token);
  }
  return {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src ${scriptSrc}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "media-src 'self' data: blob:",
      "manifest-src 'self'",
      `connect-src ${connect.join(" ")}`,
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
  };
}

/** @param {import("node:http").ServerResponse} response @param {Headers} defaults @returns {Headers} */
function missingSecurityHeaders(response, defaults) {
  if (!defaults || !response || typeof response.getHeader !== "function") return defaults || {};
  /** @type {Headers} */
  const out = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (response.getHeader(k) === undefined) out[k] = v;
  }
  return out;
}

const SECURITY_HEADERS = Object.freeze(buildSecurityHeaders());

module.exports = { SECURITY_HEADERS, buildSecurityHeaders, missingSecurityHeaders };
