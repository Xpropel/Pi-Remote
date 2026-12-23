"use strict";

const http = require("node:http");
const https = require("node:https");
const { once } = require("node:events");
const path = require("node:path");
const { makeServeWeb } = require("../relay/web");
const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
const { check, exact, TeamError } = require("./access");
const { openTeam, privateDir } = require("./database");
const { TeamStore } = require("./jobs");
const { requireAdmin } = require("./members");
const { TeamLive } = require("./live");

const api = "/team/v1/";
const local = host => ["localhost","127.0.0.1","[::1]","::1"].includes(host);
const originOK = url => url.protocol === "https:" || (url.protocol === "http:" && local(url.hostname));
const apps = ["http://localhost", "capacitor://localhost"];

function serverOrigin(value) {
  try {
    const clean = value.trim().replace(/\/?\?team=1$/, "");
    const url = new URL(clean);
    check(originOK(url) && /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(clean), "invalid_origin");
    return url.origin;
  } catch { throw new TeamError("invalid_origin"); }
}

function originPolicy(tls, publicOrigin, allowedOrigins) {
  const canonical = publicOrigin && serverOrigin(publicOrigin);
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

function authLimit() {
  // Do not trust X-Forwarded-For. A private proxy shares one failure budget.
  const attempts = new Map();
  function bucket(addr) {
    const current = attempts.get(addr);
    if (current && current.end > Date.now()) return current;
    if (attempts.size >= 4096) attempts.delete(attempts.keys().next().value);
    const entry = { count: 0, end: Date.now() + 60_000 };
    attempts.set(addr, entry);
    return entry;
  }
  return {
    blocked: addr => bucket(addr).count >= 20,
    fail: addr => { bucket(addr).count++; },
  };
}

async function readBody(req, limit) {
  check(/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] || ""), "json_required", 415);
  check(!req.headers["content-length"] || Number(req.headers["content-length"]) <= limit, "too_large", 413);
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    check(length <= limit, "too_large", 413);
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    check(parsed && Object.getPrototypeOf(parsed) === Object.prototype);
    return parsed;
  } catch { throw new TeamError("invalid"); }
}

function cursor(url) {
  const before = url.searchParams.get("before");
  if (before === null) return Number.MAX_SAFE_INTEGER;
  check(/^\d+$/.test(before) && Number.isSafeInteger(Number(before)) && Number(before) > 0);
  return Number(before);
}

function online(data, live) {
  return { ...data, projects: data.projects.map(p => ({ ...p, online: live.online(p.id) })) };
}

// All calls after body parsing execute synchronously. Resolve the principal
// here, never before waiting for the body or via an ID supplied by the UI.
function route(store, live, req, url, body, context) {
  const path = url.pathname.slice(api.length);
  const action = req.method + " " + path;
  const { id, name } = store.db.team();
  const policy = result => { live.policy(); return result; };
  if (action === "GET info") return { mode: "team", version: 1, id, name };
  if (action === "POST login") {
    const result = store.login(body);
    live.policy();
    return result;
  }
  if (action === "POST join") return policy(store.join(body));
  if (action === "POST host/inspect" || action === "POST host/enroll") {
    check(req.headers.origin === undefined, "forbidden", 403);
    if (path === "host/enroll") return policy(store.enroll(body));
    exact(body, ["code"]);
    return store.findRegistration(body.code);
  }

  const actor = store.session(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
  check(actor, "unauthorized", 401);
  context.actor = actor.id;
  if (action === "GET self") return online(store.self(actor), live);
  if (action === "POST logout") {
    exact(body, []);
    store.logout(actor);
    return policy({});
  }
  if (action === "GET members") return online(store.roster(actor), live);
  if (action === "GET audit") {
    requireAdmin(actor);
    return { entries: store.db.auditPage(cursor(url)) };
  }
  if (action === "POST invites") return policy(store.invite(actor, body));
  if (action === "POST projects") return policy(store.propose(actor, body));

  const [resource, target, operation, child, ...rest] = path.split("/");
  check(!rest.length && /^[a-f0-9]{32}$/.test(target), "missing", 404);
  const method = req.method;
  const update = (project, result) => {
    live.refresh(project);
    live.pump();
    return result;
  };
  if (resource === "members" && child === undefined) {
    if (method === "PATCH" && operation === undefined) return policy(store.edit(actor, target, body));
    if (method === "POST" && operation === "reset") return policy(store.reset(actor, target, body));
  }
  if (resource === "projects") {
    if (operation === undefined) {
      if (method === "GET") return { ...store.overview(actor, target), pending: store.pending(actor, target) };
      if (method === "DELETE") return policy(store.removeProject(actor, target, body));
    }
    if (method === "POST" && operation === "renew" && child === undefined) return policy(store.renewProject(actor, target, body));
    if (method === "GET" && operation === "files" && /^[a-f0-9]{32}$/.test(child)) return store.file(actor, target, child);
    if (method === "POST" && operation === "sessions" && child === undefined) return update(target, store.start(actor, target, body));
  }
  if (resource === "sessions" && child === undefined) {
    if (operation === undefined && method === "GET") return store.history(actor, target, cursor(url));
    const { project } = store.thread(actor, target);
    if (operation === undefined && method === "DELETE") return update(project.id, store.removeThread(actor, target, body));
    if (operation === "messages" && method === "POST") return update(project.id, store.submit(actor, target, body));
  }
  if (resource === "jobs" && operation === undefined && method === "POST") {
    const result = store.decide(actor, target, body);
    return update(store.db.one("SELECT project FROM jobs WHERE id=?", target).project, result);
  }
  throw new TeamError("missing", 404);
}

function reply(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function startTeamServer({ dir, host = "127.0.0.1", port = 8443, tls, publicOrigin, allowedOrigins = [] }) {
  check(local(host) || tls?.cert && tls?.key, "tls_required");
  const allowed = originPolicy(tls, publicOrigin, allowedOrigins);
  const locks = acquireDataDirLock(privateDir(dir));
  const serve = makeServeWeb(path.resolve(__dirname, "../web"));
  const limiter = authLimit();
  let db, live, server, closing;
  const close = () => closing ||= (async () => {
    live?.close();
    if (server?.listening) {
      const drained = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await drained;
    }
    try { db?.close(); } finally { releaseDataDirLock(locks); }
  })();
  try {
    db = openTeam(dir);
    const store = new TeamStore(db);
    live = new TeamLive(store, limiter);
    const handler = async (req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Frame-Options", "DENY");
      const context = {};
      const address = req.socket.remoteAddress;
      try {
        check(req.url.startsWith("/") && !req.url.startsWith("//"));
        const url = new URL(req.url, "http://localhost");
        if (!url.pathname.startsWith("/team/")) {
          if (url.pathname === "/healthz") return reply(res, 200, { ok: true, mode: "team" });
          if (url.pathname === "/" && !url.search) {
            res.writeHead(302, { Location: "/?team=1", "Cache-Control": "no-store" });
            return res.end();
          }
          return serve(req, res);
        }
        check(url.pathname.startsWith(api), "missing", 404);
        check(allowed(req), "origin_denied", 403);
        if (req.headers.origin) {
          res.setHeader("Vary", "Origin");
          res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
        }
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE",
            "Access-Control-Allow-Headers": "Authorization, Content-Type",
            "Access-Control-Max-Age": "300",
          });
          return res.end();
        }
        check(["GET","POST","PATCH","DELETE"].includes(req.method), "method", 405);
        check([...url.searchParams.keys()].every(key => key === "before" && req.method === "GET"));
        const limit = url.pathname === api + "host/enroll" ? 2400 * 1024 : 200 * 1024;
        const body = req.method === "GET" ? null : await readBody(req, limit);
        check(!closing, "unavailable", 503);
        if (["login","join","host/inspect","host/enroll"].includes(url.pathname.slice(api.length)) || body?.proof) {
          check(!limiter.blocked(address), "slow_down", 429);
        }
        reply(res, 200, route(store, live, req, url, body, context));
      } catch (err) {
        const error = err instanceof TeamError ? err : new TeamError("unavailable", 503);
        if (["bad_key","bad_invite","verify_key"].includes(error.code)) limiter.fail(address);
        if (context.actor && [403,404,409].includes(error.status)) {
          try { db.audit(context.actor, "deny_" + error.code); } catch { /* still denied */ }
        }
        if (!res.headersSent && !res.destroyed) reply(res, error.status, { error: error.code });
      }
    };
    server = tls ? https.createServer({ minVersion: "TLSv1.2", ...tls }, handler) : http.createServer(handler);
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.on("upgrade", (req, socket, head) => {
      const worker = req.url === api + "host";
      if (closing || (!worker && req.url !== api + "events") || !allowed(req) ||
          (worker && req.headers.origin !== undefined) || req.headers["sec-websocket-protocol"]) return socket.destroy();
      live.accept(req, socket, head, worker);
    });
    server.listen(port, host);
    await once(server, "listening");
    store.reconcile();
    return { port: server.address().port, close };
  } catch (error) {
    await close();
    throw error;
  }
}

module.exports = { startTeamServer, serverOrigin };
