"use strict";

const http = require("node:http");
const https = require("node:https");
const { once } = require("node:events");
const path = require("node:path");
const { makeServeWeb } = require("../relay/web");
const { serviceLifetime } = require("./lifecycle");
const { authLimit, clientAddress, LIMIT_MAX, LIMIT_WINDOW_MS } = require("./rate-limit");
const { check, opaqueId, TeamError } = require("./access");
const { openTeam, privateDir } = require("./database");
const { TeamStore } = require("./jobs");
const { objectValue } = require("./protocol/schema.mjs");
const { BASE, failure } = require("./protocol/models.mjs");
const { local, serverOrigin } = require("./origin");
const { originPolicy, appendVary, makeWebCspBuilder } = require("./http-policy");
const { sockets } = require("./protocol/events.mjs");
const { openapi } = require("./protocol/openapi.cjs");
const { resolve, execute } = require("./routes");
const { TeamLive } = require("./live");

const apiDescription = JSON.stringify(openapi);
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
/** @param {Record<string, unknown> | null} body */
const hasProof = body => typeof body?.proof === "string" && body.proof.trim().length > 0;

/** @param {http.IncomingMessage} req @param {number} limit @returns {Promise<Record<string, unknown>>} */
async function readBody(req, limit) {
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || ""), "json_required", 415);
  check(!req.headers["content-length"] || Number(req.headers["content-length"]) <= limit, "too_large", 413);
  /** @type {Buffer[]} */
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    check(length <= limit, "too_large", 413);
    chunks.push(chunk);
  }
  try {
    /** @type {unknown} */
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
    check(objectValue(parsed));
    return parsed;
  } catch { throw new TeamError("invalid"); }
}

/** @param {http.ServerResponse} res @param {number} status @param {unknown} data */
function reply(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": body.length,
  });
  res.end(body);
}

/**
 * @typedef {{dir: string, host?: string, port?: number, tls?: {cert: Buffer | string, key: Buffer | string},
 *   publicOrigin?: string, allowedOrigins?: readonly string[], trustProxy?: boolean, securityHeaders?: boolean,
 *   requireAdminProof?: boolean, rateLimitMax?: number, rateLimitWindowMs?: number}} ServerOptions
 * @param {ServerOptions} options
 */
async function startTeamServer({ dir, host = "127.0.0.1", port = 8443, tls, publicOrigin, allowedOrigins = [], trustProxy = false, securityHeaders = true, requireAdminProof = true, rateLimitMax = LIMIT_MAX, rateLimitWindowMs = LIMIT_WINDOW_MS }) {
  check(local(host) || tls?.cert && tls?.key, "tls_required");
  check(typeof trustProxy === "boolean" && typeof requireAdminProof === "boolean");
  const canonical = publicOrigin && serverOrigin(publicOrigin);
  const allowed = originPolicy(tls, canonical, allowedOrigins);
  const webRoot = path.resolve(__dirname, "../web");
  const serve = makeServeWeb(webRoot, {
    securityHeaders: false,
    contentSecurityPolicy: securityHeaders ? makeWebCspBuilder(webRoot, canonical, allowedOrigins, tls) : undefined,
  });
  const limiter = authLimit({ trustProxy, max: rateLimitMax, windowMs: rateLimitWindowMs });
  const lifetime = serviceLifetime(privateDir(dir, { create: false }));
  const { close, resources } = lifetime;
  try {
    const db = resources.db = openTeam(dir, { migrate: false });
    const store = new TeamStore(db, { requireAdminProof });
    // Reserve the listener before making persistent changes. No HTTP or
    // WebSocket handler runs until the synchronous startup transaction commits.
    const server = resources.server = tls ? https.createServer({ minVersion: "TLSv1.2", ...tls }) : http.createServer();
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.listen(port, host);
    await once(server, "listening");
    const address = server.address();
    check(address && typeof address !== "string", "unavailable", 503);
    const live = resources.live = new TeamLive(store, limiter);
    db.prepareWriter(() => store.reconcile());

    /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
    const handler = async (req, res) => {
      if (securityHeaders !== false) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Frame-Options", "DENY");
      }
      const requestId = opaqueId();
      /** @type {import("./request.mjs").RequestContext | undefined} */
      let active;
      let durable = false;
      const address = limiter.address(req);
      try {
        check(req.url && req.url.startsWith("/") && !req.url.startsWith("//"));
        const url = new URL(req.url, "http://localhost");
        if (!url.pathname.startsWith("/team/")) {
          if (url.pathname === "/healthz") {
            if (securityHeaders !== false) res.setHeader("Content-Security-Policy", API_CSP);
            return reply(res, 200, { ok: true, mode: "team" });
          }
          if (url.pathname === "/" && !url.search) {
            if (securityHeaders !== false) res.setHeader("Content-Security-Policy", API_CSP);
            res.writeHead(302, { Location: "/?team=1", "Cache-Control": "no-store" });
            return res.end();
          }
          return serve(req, res);
        }
        if (securityHeaders !== false) res.setHeader("Content-Security-Policy", API_CSP);
        res.setHeader("X-Request-Id", requestId);
        check(url.pathname.startsWith(BASE) && url.pathname === req.url.split("?")[0], "missing", 404);
        check(allowed(req), "origin_denied", 403);
        appendVary(res, "Origin");
        if (req.headers.origin) {
          res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
          res.setHeader("Access-Control-Expose-Headers", "Retry-After, X-Request-Id");
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Max-Age": "300",
          });
          return res.end();
        }
        check(req.method && ["GET","POST","PUT","PATCH","DELETE"].includes(req.method), "method", 405);
        if (req.method === "GET" && url.pathname === BASE + "openapi.json") {
          check(!url.searchParams.size);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          return res.end(apiDescription);
        }
        const route = resolve(req.method, url);
        durable = route.spec.durable;
        if (["auth", "operator", "host"].includes(route.spec.surface)) {
          check(!limiter.blocked("login", address), "slow_down", 429);
        }
        const limit = ["enrollHost", "publishSnapshots"].includes(route.operation) ? 2400 * 1024 : 200 * 1024;
        const body = req.method === "GET" ? null : await readBody(req, limit);
        check(!lifetime.closing, "unavailable", 503);
        const context = active = { ...route, store, live, requestId, outcome: {}, body };
        reply(res, 200, db.withinRequest(requestId, () => execute(context, req, limiter)));
      } catch (err) {
        const actor = active?.actor;
        const error = err instanceof TeamError ? err : new TeamError("unavailable", 503);
        if (["bad_key","bad_invite"].includes(error.code)) limiter.fail("login", address);
        else if (error.code === "verify_key" && actor && hasProof(active?.body ?? null)) limiter.fail("admin", actor.id);
        if (actor && [403,404,409].includes(error.status)) {
          try {
            db.withinRequest(requestId, () => db.audit(actor.id, "deny_" + error.code));
            live.admin("audit");
          } catch { /* still denied */ }
        }
        if (!res.headersSent && !res.destroyed) {
          const limited = error.status === 429;
          const retryable = limited || (error.status === 503 && (req.method === "GET" || req.method === "PUT" || durable));
          /** @type {{code: string, retryable: boolean, retryAfterMs?: number}} */
          const problem = { code: error.code, retryable };
          if (limited) {
            problem.retryAfterMs = actor ? limiter.remaining("admin", actor.id) : limiter.remaining("login", address);
            res.setHeader("Retry-After", String(Math.max(1, Math.ceil(problem.retryAfterMs / 1000))));
          }
          const response = { ok: false, requestId, error: problem };
          if (failure.is(response)) reply(res, error.status, response);
          else reply(res, 503, { ...response, error: { code: "unavailable", retryable: false } });
        }
      }
    };
    server.on("request", handler);
    server.on("upgrade", (req, socket, head) => {
      const worker = req.url === sockets.worker;
      if (lifetime.closing || (!worker && req.url !== sockets.viewer) || !allowed(req) ||
          (worker && req.headers.origin !== undefined) || req.headers["sec-websocket-protocol"]) return socket.destroy();
      live.accept(req, socket, head, worker);
    });
    return { port: address.port, close };
  } catch (error) {
    try { await close(); }
    catch (failure) {
      throw new AggregateError([error, failure], "Team startup and shutdown failed", { cause: error });
    }
    throw error;
  }
}

module.exports = { startTeamServer, serverOrigin, authLimit, clientAddress, appendVary, local, makeWebCspBuilder };
