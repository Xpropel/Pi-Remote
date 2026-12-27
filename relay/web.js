"use strict";
/** HTTP on the viewer port: static assets and GET /healthz */
const fs = require("node:fs");
const path = require("node:path");
const { makeWebIndex, readInlineScriptHashes } = require("./webIndex");
const { SECURITY_HEADERS, buildSecurityHeaders, missingSecurityHeaders } = require("./webHeaders");
const { makeWebEncoding } = require("./webEncoding");
const PROTOCOL = require("./protocol.json");
const { log } = require("./util");
const { RELAY_VERSION } = require("./wire");

/**
 * @typedef {import("node:http").IncomingMessage} Request
 * @typedef {import("node:http").ServerResponse} Response
 * @typedef {import("./webHeaders").HeaderOptions & {
 *   contentSecurityPolicy?: (request: Request, hashes: string[]) => string
 * }} WebOptions
 */

/** @type {Record<string, string>} */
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

/** @param {string} root @param {string} file */
function outside(root, file) {
  const rel = path.relative(root, file);
  return rel.startsWith("..") || path.isAbsolute(rel);
}

/** @param {unknown} error */
function isMissing(error) {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** @param {string} webRoot @param {WebOptions} [options] */
function makeServeWeb(webRoot, options = {}) {
  const serveEncoded = makeWebEncoding();
  const entry = makeWebIndex();
  const indexFile = path.join(webRoot, "index.html");
  let realRoot = "";
  let cached = { hashes: entry.hashes, headers: buildSecurityHeaders({ ...options, scriptHashes: entry.hashes }) };

  /** @param {Response} response @param {string[]} [hashes] */
  function security(response, hashes = entry.hashes) {
    if (options.contentSecurityPolicy) {
      return missingSecurityHeaders(response, {
        "Content-Security-Policy": options.contentSecurityPolicy(response.req, hashes),
      });
    }
    if (options.securityHeaders === false) return {};
    if (cached.hashes !== hashes) cached = { hashes, headers: buildSecurityHeaders({ ...options, scriptHashes: hashes }) };
    return missingSecurityHeaders(response, cached.headers);
  }

  /** @param {Response} response @param {number} status */
  function sendStatus(response, status) {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...security(response) });
    response.end(status === 404 ? "not found" : String(status));
  }

  /**
   * @param {Request} request
   * @param {Response} response
   * @param {string} pathname
   * @param {unknown} error
   */
  function readError(request, response, pathname, error) {
    if (isMissing(error)) {
      if (!path.extname(pathname)) return sendFile(request, response, "/index.html");
      return sendStatus(response, 404);
    }
    const code = error instanceof Error && "code" in error ? error.code : "-";
    log("static asset read failed:", request.method, JSON.stringify(pathname), code, String(error));
    sendStatus(response, 500);
  }

  /**
   * Resolve the file before reading it, including the SPA fallback. Only
   * hashed build assets are immutable. A changed entry page or asset can
   * be resolved a second time when a deployment overlaps compression.
   * @param {Request} request
   * @param {Response} response
   * @param {string} pathname
   * @param {boolean} [retried]
   * @returns {Promise<void>}
   */
  async function sendFile(request, response, pathname, retried = false) {
    try {
      const file = path.join(webRoot, pathname);
      if (outside(webRoot, file)) return sendStatus(response, 403);
      const realFile = await fs.promises.realpath(file);
      // A deployment may have atomically replaced the web root itself.
      if (!realRoot || outside(realRoot, realFile)) realRoot = await fs.promises.realpath(webRoot);
      if (outside(realRoot, realFile)) {
        log("static asset out of bounds (symlink escape):", request.method, JSON.stringify(pathname));
        return sendStatus(response, 403);
      }
      const stat = await fs.promises.stat(realFile);
      if (!stat.isFile()) {
        if (!path.extname(pathname)) return sendFile(request, response, "/index.html");
        return sendStatus(response, 404);
      }
      if (response.destroyed || response.writableEnded) return;
      const index = file === indexFile;
      const cacheable = !index && /^\/assets\//.test(pathname) && /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/.test(pathname);
      const recheck = (index || cacheable) && !retried
        ? () => sendFile(request, response, pathname, true)
        : undefined;
      let page;
      if (index && (options.securityHeaders !== false || options.contentSecurityPolicy)) {
        page = await entry.read(realFile, stat);
        if (!page) return recheck ? recheck() : sendStatus(response, 503);
      }
      const headers = {
        "Content-Type": WEB_TYPES[path.extname(file)] || "application/octet-stream",
        "Cache-Control": cacheable ? "public, max-age=31536000, immutable" : "no-cache",
        ...security(response, page?.hashes),
      };
      if (serveEncoded(request, response, realFile, stat, headers, sendStatus, recheck, page?.bytes)) return;
      if (request.method === "HEAD" || page?.bytes) {
        response.writeHead(200, { ...headers, "Content-Length": stat.size });
        response.end(request.method === "HEAD" ? undefined : page?.bytes);
        return;
      }

      const stream = fs.createReadStream(realFile);
      stream.once("open", () => {
        if (response.destroyed || response.headersSent || response.writableEnded) { stream.destroy(); return; }
        response.writeHead(200, headers);
        stream.pipe(response);
      });
      stream.once("error", error => {
        if (!response.headersSent) return readError(request, response, pathname, error);
        log("static asset stream interrupted:", request.method, JSON.stringify(pathname), "code" in error ? error.code : "-");
        response.destroy();
      });
      response.once("close", () => { if (!response.writableEnded) stream.destroy(); });
    } catch (error) {
      return readError(request, response, pathname, error);
    }
  }

  /** @param {Request} request @param {Response} response */
  return function serveWeb(request, response) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD", ...security(response) });
      response.end();
      return;
    }
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url || "/", "http://127.0.0.1").pathname); }
    catch { return sendStatus(response, 400); }
    if (pathname.includes("\0")) return sendStatus(response, 400);
    return sendFile(request, response, pathname === "/" ? "/index.html" : pathname);
  };
}

/**
 * Public counts and listener information. Never include roster entries or local diagnostic flags.
 * @param {Pick<import("./rooms").Rooms, "listedCounts" | "deviceCounts" | "viewers">} rooms
 * @param {number} startedAt
 * @param {string} [serverName]
 * @param {string} [relayId]
 * @param {boolean} [lanReady]
 */
function healthBody(rooms, startedAt, serverName, relayId, lanReady) {
  const roomCounts = rooms.listedCounts();
  const { online, total } = rooms.deviceCounts();
  return {
    ok: true,
    proto: PROTOCOL.proto,
    version: RELAY_VERSION,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    ...(serverName ? { serverName } : null),
    ...(relayId ? { relayId } : null),
    rooms: roomCounts,
    devices: { online, total },
    viewers: rooms.viewers.size,
    ...(lanReady === undefined ? null : { lanReady }),
  };
}

module.exports = { makeServeWeb, healthBody, SECURITY_HEADERS, buildSecurityHeaders, readInlineScriptHashes };
