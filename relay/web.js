"use strict";
/** HTTP on the viewer port: static assets and GET /healthz */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { makeWebEncoding } = require("./webEncoding");
const PROTOCOL = require("./protocol.json");
const { log } = require("./util");
const { RELAY_VERSION } = require("./wire");
const { UNREGISTERED_DEVICE } = require("./devices");

const WEB_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

function cleanCspTokens(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (token && !/[\s;,'"<>]/.test(token) && !out.includes(token)) out.push(token);
  }
  return out;
}

function readInlineScriptHashes(webRoot) {
  if (!webRoot) return [];
  try {
    const html = fs.readFileSync(path.join(webRoot, "index.html"), "utf8");
    const hashes = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let match;
    while ((match = re.exec(html))) {
      if (/\bsrc\s*=/i.test(match[1])) continue;
      const normalized = match[2].replace(/\r\n?/g, "\n");
      const hash = crypto.createHash("sha256").update(normalized, "utf8").digest("base64");
      hashes.push(`'sha256-${hash}'`);
    }
    return hashes;
  } catch {
    return [];
  }
}

function buildSecurityHeaders({ securityHeaders = true, cspExtraConnectSrc = [], cspConnectSrc = null, scriptHashes = null } = {}) {
  if (securityHeaders === false) return {};
  // Use exact SHA-256 hashes for index.html inline bootstrap scripts whenever available;
  // fall back to 'unsafe-inline' only when hashes cannot be computed (e.g. missing index.html).
  const scriptSrc = Array.isArray(scriptHashes) && scriptHashes.length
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

function missingSecurityHeaders(response, defaults) {
  if (!defaults || !response || typeof response.getHeader !== "function") return defaults || {};
  const out = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (response.getHeader(k) === undefined) out[k] = v;
  }
  return out;
}

const SECURITY_HEADERS = Object.freeze(buildSecurityHeaders());

function makeServeWeb(webRoot, options = {}) {
  const serveEncoded = makeWebEncoding();
  const indexFile = webRoot ? path.join(webRoot, "index.html") : "";
  let cachedCsp = { key: "", headers: buildSecurityHeaders(options) };
  const currentSecurityHeaders = () => {
    if (options.securityHeaders === false) return {};
    if (!indexFile) return cachedCsp.headers;
    try {
      const stat = fs.statSync(indexFile);
      const key = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (cachedCsp.key !== key) {
        const scriptHashes = readInlineScriptHashes(webRoot);
        cachedCsp = { key, headers: buildSecurityHeaders({ ...options, scriptHashes }) };
      }
      return cachedCsp.headers;
    } catch {
      return cachedCsp.headers;
    }
  };
  const sendStatus = (response, statusCode) => {
    if (response.headersSent) { try { response.end(); } catch {} return; }
    response.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8", ...missingSecurityHeaders(response, currentSecurityHeaders()) });
    response.end(statusCode === 404 ? "not found" : String(statusCode));
  };

  // Only ENOENT/ENOTDIR mean "not found"; permission, symlink-loop, and I/O errors must be logged and return 500
  // instead of being masked as 404 (otherwise broken static assets look like missing pages).
  const isNotFound = (readError) => !!readError && (readError.code === "ENOENT" || readError.code === "ENOTDIR");
  const logReadError = (request, pathname, readError) => {
    log("static asset read failed:", request.method, JSON.stringify(pathname), (readError && readError.code) || "-", (readError && readError.message) || String(readError));
  };

  const isOutsideRoot = (root, target) => {
    const rel = path.relative(root, target);
    return rel.startsWith("..") || path.isAbsolute(rel);
  };

  let cachedRealRoot = null;
  const resolveRealRoot = (cb) => {
    if (cachedRealRoot) return cb(null, cachedRealRoot);
    fs.realpath(webRoot, (rootErr, realRoot) => {
      if (rootErr) return cb(rootErr, null);
      cachedRealRoot = realRoot;
      cb(null, realRoot);
    });
  };

  /**
   * Serve a single file via realpath + stat + createReadStream to avoid buffering the whole asset in memory
   * and block symlinks inside webRoot from escaping to external files (M-2).
   * isIndexFallback=true marks the SPA fallback index.html: if it is missing, return 404 instead of recursing.
   */
  function sendFile(request, response, file, pathname, isIndexFallback, retried = false) {
    fs.realpath(file, (realErr, realFile) => {
      if (realErr) {
        if (isNotFound(realErr)) {
          if (!isIndexFallback && !path.extname(pathname)) sendIndex(request, response);
          else sendStatus(response, 404);
          return;
        }
        logReadError(request, pathname, realErr);
        sendStatus(response, 500);
        return;
      }
      resolveRealRoot((rootErr, realWebRoot) => {
        if (rootErr) {
          if (isNotFound(rootErr)) {
            sendStatus(response, 404);
            return;
          }
          logReadError(request, pathname, rootErr);
          sendStatus(response, 500);
          return;
        }
        if (isOutsideRoot(realWebRoot, realFile)) {
          log("static asset out of bounds (symlink escape):", request.method, JSON.stringify(pathname));
          sendStatus(response, 403);
          return;
        }
        fs.stat(realFile, (statError, fileStat) => {
          if (statError) {
            if (isNotFound(statError)) {
              if (!isIndexFallback && !path.extname(pathname)) sendIndex(request, response);
              else sendStatus(response, 404);
              return;
            }
            logReadError(request, pathname, statError);
            sendStatus(response, 500);
            return;
          }
          if (!fileStat.isFile()) {
            // readFile raises EISDIR on directories: keep the existing rule -- 404 with an extension, SPA fallback without one.
            // Treat it as a client path shape issue rather than upgrading to 500 or trying to stream a directory.
            if (!isIndexFallback && !path.extname(pathname)) sendIndex(request, response);
            else sendStatus(response, 404);
            return;
          }
          // Content-hashed build assets are long-cacheable; entry HTML must be no-cache so mobile clients pick up new deploys immediately
          const cacheable = !isIndexFallback && /^\/assets\//.test(pathname) && /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/.test(pathname);
          const headers = {
            "Content-Type": WEB_TYPES[path.extname(file)] || "application/octet-stream",
            "Cache-Control": cacheable ? "public, max-age=31536000, immutable" : "no-cache",
            ...missingSecurityHeaders(response, currentSecurityHeaders()),
          };
          // Deploying or unlinking an older hard-linked build can change
          // the descriptor during compression. Resolve the original asset
          // once more, including root checks and a fresh validator.
          const recheck = cacheable && !retried
            ? () => sendFile(request, response, file, pathname, isIndexFallback, true)
            : undefined;
          if (serveEncoded(request, response, realFile, fileStat, headers, sendStatus, recheck)) return;
          if (request.method === "HEAD") {
            response.writeHead(200, { ...headers, "Content-Length": fileStat.size });
            response.end();
            return;
          }
          const stream = fs.createReadStream(realFile);
          let opened = false;
          stream.once("open", () => {
            opened = true;
            if (response.headersSent || response.writableEnded) { stream.destroy(); return; }
            response.writeHead(200, headers);
            stream.pipe(response);
          });
          stream.once("error", (streamError) => {
            if (!opened && !response.headersSent) {
              logReadError(request, pathname, streamError);
              if (isNotFound(streamError)) {
                if (!isIndexFallback && !path.extname(pathname)) sendIndex(request, response);
                else sendStatus(response, 404);
              } else {
                sendStatus(response, 500);
              }
              return;
            }
            log("static asset stream interrupted:", request.method, JSON.stringify(pathname), (streamError && streamError.code) || "-", (streamError && streamError.message) || String(streamError));
            if (!response.headersSent) sendStatus(response, 500);
            else { try { response.destroy(); } catch {} }
          });
          // Stop reading from disk when the client disconnects early so handles/memory are not held for a closed response.
          response.once("close", () => {
            if (!response.writableEnded) stream.destroy();
          });
        });
      });
    });
  }

  function sendIndex(request, response) {
    sendFile(request, response, path.join(webRoot, "index.html"), "/index.html", true);
  }

  return function serveWeb(request, response) {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405, { Allow: "GET, HEAD" });
        response.end();
        return;
      }
      let pathname = "/";
      try {
        pathname = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
      } catch {
        sendStatus(response, 400);
        return;
      }
      // NUL bytes make fs throw ERR_INVALID_ARG_VALUE synchronously (outside callbacks), hanging the request and escaping to process level
      if (pathname.includes("\0")) {
        sendStatus(response, 400);
        return;
      }
      if (pathname === "/") pathname = "/index.html";
      const file = path.join(webRoot, pathname);
      if (isOutsideRoot(webRoot, file)) {
        sendStatus(response, 403);
        return;
      }
      sendFile(request, response, file, pathname, false);
    } catch (requestError) {
      log("static asset request error:", requestError.message);
      sendStatus(response, 500);
    }
  };
}

/** GET /healthz body: counts, version, and non-secret relayId only, never room names, paths, or device names */
function healthBody(rooms, startedAt, serverName, relayId) {
  const roomList = rooms.list();
  let devices = [];
  try {
    devices = rooms.deviceSnapshot().filter((device) => device.id !== UNREGISTERED_DEVICE);
  } catch (rosterError) {
    log("healthz failed to read device roster:", rosterError.message);
  }
  return {
    ok: true,
    proto: PROTOCOL.proto,
    version: RELAY_VERSION,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    ...(serverName ? { serverName } : null),
    ...(relayId ? { relayId } : null),
    rooms: { online: roomList.filter((room) => room.online).length, total: roomList.length },
    devices: { online: devices.filter((device) => device.online).length, total: devices.length },
    viewers: rooms.viewers.size,
  };
}

module.exports = { makeServeWeb, healthBody, SECURITY_HEADERS, buildSecurityHeaders, readInlineScriptHashes };
