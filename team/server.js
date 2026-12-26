"use strict";

const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const crypto = require("node:crypto");
const fs = require("node:fs");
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
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const LIMIT_MAX = 20;
const LIMIT_WINDOW_MS = 60_000;
const LIMIT_MAP_MAX = 4096;
const local = host => typeof host === "string" && ["localhost","127.0.0.1","[::1]","::1"].includes(host.toLowerCase());
const originOK = url => url.protocol === "https:" || (url.protocol === "http:" && local(url.hostname));
// http://localhost is Capacitor's Android WebView origin (capacitor://localhost is iOS).
// Trusting it carries no CSRF risk because auth uses explicit bearer tokens, never cookies.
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
  // apps includes http://localhost (Capacitor Android WebView origin); safe with bearer-token auth.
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

function ipv6Prefix64(ip) {
  const lower = ip.toLowerCase();
  const groupWidth = groups => groups.reduce((total, g) => total + (g.includes(".") ? 2 : 1), 0);
  const [head, tail] = lower.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail ? tail.split(":") : [];
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array(8 - groupWidth(headGroups) - groupWidth(tailGroups)).fill("0"), ...tailGroups];
  return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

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

function makeBucketStore(nowFn, maxAttempts = LIMIT_MAX, windowMs = LIMIT_WINDOW_MS) {
  const attempts = new Map();
  function evictExpired(now) {
    for (const [key, entry] of attempts) {
      if (entry.end <= now) attempts.delete(key);
    }
  }
  function get(key, create) {
    const now = nowFn();
    const current = attempts.get(key);
    if (current && current.end > now) return current;
    if (current) attempts.delete(key);
    if (!create) return null;
    if (attempts.size >= LIMIT_MAP_MAX) evictExpired(now);
    if (attempts.size >= LIMIT_MAP_MAX) {
      let victim;
      for (const [candidate, entry] of attempts) {
        if (entry.count < maxAttempts) { victim = candidate; break; }
      }
      attempts.delete(victim ?? attempts.keys().next().value);
    }
    const entry = { count: 0, end: now + windowMs };
    attempts.set(key, entry);
    return entry;
  }
  return {
    blocked: key => (get(key, false)?.count || 0) >= maxAttempts,
    remaining: key => Math.max(0, (get(key, false)?.end || 0) - nowFn()),
    fail: key => { get(key, true).count++; },
    size: () => attempts.size,
  };
}

function authLimit({ trustProxy = false, now = Date.now, max = LIMIT_MAX, windowMs = LIMIT_WINDOW_MS } = {}) {
  const surfaces = {
    login: makeBucketStore(now, max, windowMs),
    admin: makeBucketStore(now, max, windowMs),
    ws: makeBucketStore(now, max, windowMs),
  };
  const bucket = surface => surfaces[surface] || surfaces.login;
  return {
    address: req => clientAddress(req, trustProxy),
    blocked: (surface, key) => bucket(surface).blocked(key),
    remaining: (surface, key) => bucket(surface).remaining(key),
    fail: (surface, key) => { bucket(surface).fail(key); },
    size: surface => bucket(surface).size(),
  };
}

const hasProof = body => typeof body?.proof === "string" && body.proof.trim().length > 0;

function appendVary(res, token) {
  const existing = res.getHeader("Vary");
  const values = (Array.isArray(existing) ? existing.join(",") : String(existing || ""))
    .split(",")
    .map(v => v.trim())
    .filter(Boolean);
  if (!values.some(v => v.toLowerCase() === token.toLowerCase())) {
    values.push(token);
    res.setHeader("Vary", values.join(", "));
  }
}

function makeWebCspBuilder(webRoot, canonical, allowedOrigins, tls) {
  const indexFile = path.join(webRoot, "index.html");
  let cached = { key: "", hashes: [] };
  const trustedOrigins = allowedOrigins.map(serverOrigin);
  function inlineScriptHashes() {
    try {
      const stat = fs.statSync(indexFile);
      const key = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      if (cached.key === key) return cached.hashes;
      const html = fs.readFileSync(indexFile, "utf8");
      const hashes = [];
      const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
      let match;
      while ((match = re.exec(html))) {
        if (/\bsrc\s*=/i.test(match[1])) continue;
        const normalized = match[2].replace(/\r\n?/g, "\n");
        const hash = crypto.createHash("sha256").update(normalized, "utf8").digest("base64");
        hashes.push(`'sha256-${hash}'`);
      }
      cached = { key, hashes };
      return hashes;
    } catch {
      cached = { key: "", hashes: [] };
      return [];
    }
  }
  return req => {
    const scripts = ["'self'", ...inlineScriptHashes()].join(" ");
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
    return [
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

function pageQuery(path, method, query) {
  if (!query.size) return {};
  check(method === "GET");
  const project = /^projects\/[a-f0-9]{32}\/(sessions|active|history|reviews)$/.exec(path);
  const messages = /^sessions\/[a-f0-9]{32}$/.test(path);
  const compact = messages && query.get("compact") === "1";
  const after = query.has("after");
  const key = after ? "after" : "before";
  const value = query.get(key);
  // Reject ambiguous cursors, including duplicate query fields.
  check((project || messages || (path === "audit" && !after)) &&
    query.size === Number(compact) + Number(value !== null));
  if (value === null) return { compact };
  if (project?.[1] === "sessions") {
    const match = /^(\d+)\.([a-f0-9]{32})$/.exec(value);
    check(match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) > 0);
    return { [key]: { updated: Number(match[1]), id: match[2] } };
  }
  check(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && (Number(value) > 0 || (messages && after)));
  return { [key]: Number(value), compact };
}

function online(data, live) {
  return { ...data, projects: data.projects.map(p => ({ ...p, online: live.online(p.id) })) };
}

// All calls after body parsing execute synchronously. Resolve the principal
// here, never before waiting for the body or via an ID supplied by the UI.
function route(store, live, limiter, req, url, body, context) {
  const path = url.pathname.slice(api.length);
  const action = req.method + " " + path;
  const { id, name } = store.db.team();
  const policy = result => { live.policy(); return result; };
  if (action === "GET info") return {
    mode: "team", version: 1, id, name,
    capabilities: { pagedProjects: true, incrementalHistory: true, decisionRequests: true, projectRevision: true },
  };
  if (action === "POST login") {
    const result = store.login(body);
    live.policy();
    return result;
  }
  if (action === "POST join") return policy(store.join(body));
  if (action === "POST host/check") {
    check(req.headers.origin === undefined, "forbidden", 403);
    exact(body, ["key", "project"]);
    const host = store.host(body.key);
    check(host.id === body.project, "bad_key", 401);
    return { id: host.id };
  }
  if (action === "POST host/inspect" || action === "POST host/enroll") {
    check(req.headers.origin === undefined, "forbidden", 403);
    if (path === "host/enroll") return policy(store.enroll(body));
    exact(body, ["code"]);
    return store.findRegistration(body.code);
  }

  const actor = store.session(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
  check(actor, "unauthorized", 401);
  context.actor = actor.id;
  if (hasProof(body)) check(!limiter.blocked("admin", actor.id), "slow_down", 429);
  if (action === "GET self") return online(store.self(actor), live);
  if (action === "POST logout") {
    exact(body, []);
    store.logout(actor);
    return policy({});
  }
  if (action === "GET members") return online(store.roster(actor), live);
  if (action === "GET audit") {
    requireAdmin(actor);
    return { entries: store.db.auditPage(context.page.before ?? Number.MAX_SAFE_INTEGER) };
  }
  if (action === "POST invites") return policy(store.invite(actor, body));
  if (action === "POST projects") return policy(store.propose(actor, body));

  const [resource, target, operation, child, ...rest] = path.split("/");
  check(!rest.length && /^[a-f0-9]{32}$/.test(target), "missing", 404);
  const method = req.method;
  const update = (project, result, scope, thread, audience) => {
    if (context.replayed) return result;
    live.refresh(project, scope, thread, audience);
    live.pump();
    return result;
  };
  if (resource === "members" && child === undefined) {
    // An approval invalidated by this change also affects other members
    // whose grants did not change. Capture before invalidate(), notify after commit.
    const change = apply => {
      const affected = store.affectedProjects(actor, target);
      const result = apply();
      live.policy(affected);
      return result;
    };
    if (method === "PATCH" && operation === undefined) return change(() => store.edit(actor, target, body));
    if (method === "POST" && operation === "reset") return change(() => store.reset(actor, target, body));
  }
  if (resource === "projects") {
    if (operation === undefined) {
      if (method === "GET") return { ...store.overview(actor, target), ...store.taskOverview(actor, target) };
      if (method === "DELETE") return policy(store.removeProject(actor, target, body));
    }
    if (method === "POST" && operation === "reset-host" && child === undefined) return policy(store.resetHost(actor, target, body));
    if (method === "POST" && operation === "renew" && child === undefined) return policy(store.renewProject(actor, target, body));
    if (method === "GET" && child === undefined) {
      if (operation === "sessions") return { project: target, ...store.sessions(actor, target, context.page) };
      if (operation === "tasks") return { project: target, ...store.taskSummary(actor, target) };
      if (["active", "reviews", "history"].includes(operation)) {
        return { project: target, ...store.taskPage(actor, target, operation, context.page) };
      }
    }
    if (method === "GET" && operation === "files" && /^[a-f0-9]{32}$/.test(child)) {
      return { project: target, id: child, ...store.file(actor, target, child) };
    }
    if (method === "POST" && operation === "sessions" && child === undefined) {
      return update(target, { project: target, ...store.start(actor, target, body, context) }, "sessions");
    }
  }
  if (resource === "sessions" && child === undefined) {
    if (operation === undefined && method === "GET") return store.history(actor, target, context.page);
    const { project } = store.thread(actor, target);
    if (operation === undefined && method === "DELETE") return update(project.id, store.removeThread(actor, target, body), "removed", target);
    if (operation === "messages" && method === "POST") {
      const result = store.submit(actor, target, body, context);
      return update(project.id, result, "tasks", undefined, { member: actor.id, review: result.state === "approval" });
    }
  }
  if (resource === "jobs" && operation === undefined && method === "POST") {
    const result = store.decide(actor, target, body, context);
    const job = context.changedJob;
    if (!job) return result;
    if (job.state === "running" && body.action === "cancel") return update(job.project, result, "messages", job.thread, { member: job.member });
    return update(job.project, result, "tasks", undefined, { member: job.member, review: job.state === "approval" });
  }
  throw new TeamError("missing", 404);
}

function reply(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function startTeamServer({ dir, host = "127.0.0.1", port = 8443, tls, publicOrigin, allowedOrigins = [], trustProxy = false, securityHeaders = true, requireAdminProof = false, rateLimitMax = LIMIT_MAX, rateLimitWindowMs = LIMIT_WINDOW_MS }) {
  check(local(host) || tls?.cert && tls?.key, "tls_required");
  check(typeof trustProxy === "boolean");
  const canonical = publicOrigin && serverOrigin(publicOrigin);
  const allowed = originPolicy(tls, publicOrigin, allowedOrigins);
  const locks = acquireDataDirLock(privateDir(dir));
  const webRoot = path.resolve(__dirname, "../web");
  const serve = makeServeWeb(webRoot, { securityHeaders: false });
  const webCsp = makeWebCspBuilder(webRoot, canonical, allowedOrigins, tls);
  const limiter = authLimit({ trustProxy, max: rateLimitMax, windowMs: rateLimitWindowMs });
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
    const store = new TeamStore(db, { requireAdminProof: requireAdminProof === true });
    live = new TeamLive(store, limiter);
    const handler = async (req, res) => {
      if (securityHeaders !== false) {
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Frame-Options", "DENY");
      }
      const context = {};
      const address = limiter.address(req);
      try {
        check(req.url.startsWith("/") && !req.url.startsWith("//"));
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
          if (securityHeaders !== false) res.setHeader("Content-Security-Policy", webCsp(req));
          return serve(req, res);
        }
        if (securityHeaders !== false) res.setHeader("Content-Security-Policy", API_CSP);
        check(url.pathname.startsWith(api), "missing", 404);
        check(allowed(req), "origin_denied", 403);
        appendVary(res, "Origin");
        if (req.headers.origin) {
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
        const actionPath = url.pathname.slice(api.length);
        context.page = pageQuery(actionPath, req.method, url.searchParams);
        const isLoginSurface = ["login","join","host/inspect","host/enroll","host/check"].includes(actionPath);
        if (isLoginSurface) check(!limiter.blocked("login", address), "slow_down", 429);
        const limit = actionPath === "host/enroll" ? 2400 * 1024 : 200 * 1024;
        const body = req.method === "GET" ? null : await readBody(req, limit);
        context.body = body;
        check(!closing, "unavailable", 503);
        reply(res, 200, route(store, live, limiter, req, url, body, context));
      } catch (err) {
        const error = err instanceof TeamError ? err : new TeamError("unavailable", 503);
        if (["bad_key","bad_invite"].includes(error.code)) limiter.fail("login", address);
        else if (error.code === "verify_key" && context.actor && hasProof(context.body)) limiter.fail("admin", context.actor);
        if (context.actor && [403,404,409].includes(error.status)) {
          try { db.audit(context.actor, "deny_" + error.code); } catch { /* still denied */ }
        }
        if (!res.headersSent && !res.destroyed) {
          const limited = error.status === 429;
          const retryable = limited || (error.status === 503 && (req.method === "GET" || !!context.body?.request));
          const failure = { error: error.code, retryable };
          if (limited) {
            failure.retryAfterMs = context.actor ? limiter.remaining("admin", context.actor) : limiter.remaining("login", address);
            res.setHeader("Retry-After", String(Math.max(1, Math.ceil(failure.retryAfterMs / 1000))));
            res.setHeader("Access-Control-Expose-Headers", "Retry-After");
          }
          reply(res, error.status, failure);
        }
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

module.exports = { startTeamServer, serverOrigin, authLimit, clientAddress, appendVary, local, makeWebCspBuilder };
