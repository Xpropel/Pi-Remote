"use strict";

const { WebSocket, WebSocketServer } = require("ws");
const { check, exact, TeamError, permits } = require("./access");
const { RESPONSE_BYTES } = require("./jobs");

function send(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > 1024 * 1024) {
    socket.terminate();
    return false;
  }
  socket.send(JSON.stringify(payload));
  return true;
}

function projectIds(store, actor) {
  return new Set(store.self(actor).projects.map(p => p.id));
}

// Recheck a single grant on every delivery. A cached project list is only
// a prefilter, and never sufficient authority to send a private event.
function grant(store, actor, project) {
  return store.db.one(`SELECT g.bits FROM grants g JOIN projects p ON p.id=g.project
    WHERE g.member=? AND g.project=? AND p.active=1 AND p.host_hash IS NOT NULL`, actor.id, project)?.bits;
}

// Credentials are accepted only in the first frame. Never put them in a URL
// or a subprotocol. Keep the credential digest for subsequent checks.
class TeamLive {
  constructor(store, limiter) {
    this.store = store;
    this.limiter = limiter;
    this.hosts = new Map();
    this.viewers = new Set();
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: RESPONSE_BYTES * 6 + 1024 });
    this.heartbeat = setInterval(() => this.ping(), 25_000);
    this.tick = setInterval(() => {
      try {
        const expired = new Map();
        for (const { project, member } of this.store.expire()) {
          if (!expired.has(project)) expired.set(project, new Set());
          expired.get(project).add(member);
        }
        for (const [id, members] of expired) this.refresh(id, "tasks", undefined, { members, review: true });
        this.pump();
      } catch { this.disconnectAll(); }
    }, 1000);
  }

  online(id) { return this.hosts.get(id)?.socket.readyState === WebSocket.OPEN; }

  accept(req, socket, head, worker) {
    const addr = this.limiter.address ? this.limiter.address(req) : req.socket.remoteAddress;
    if (this.wss.clients.size >= 256 || this.limiter.blocked("ws", addr)) return socket.destroy();
    this.wss.handleUpgrade(req, socket, head, ws => {
      let peer;
      ws.isAlive = true;
      ws.on("pong", () => { ws.isAlive = true; });
      ws.on("error", () => ws.terminate());
      const timer = setTimeout(() => ws.close(4001), 8000);
      ws.on("close", () => {
        clearTimeout(timer);
        if (!peer) return;
        if (worker) this.detach(peer);
        else this.viewers.delete(peer);
      });
      ws.on("message", (raw, binary) => {
        if (ws.readyState !== WebSocket.OPEN || this.closed) return;
        try {
          check(!binary && (worker && peer || raw.length < 1024));
          const frame = JSON.parse(raw.toString());
          if (!peer) {
            check(!this.limiter.blocked("ws", addr));
            exact(frame, worker ? ["type", "token", "instance"] : ["type", "token"]);
            check(frame.type === "auth");
            if (worker) {
              const host = this.store.host(frame.token);
              const instance = frame.instance;
              check(instance === undefined || (typeof instance === "string" && /^[a-f0-9]{32}$/.test(instance)));
              const old = this.hosts.get(host.id);
              if (old) {
                if (!instance || old.instance !== instance || old.host.revision !== host.revision) return ws.close(4009);
                // The worker waits for its previous turn to stop before redialing.
                // Retire the half-open peer before giving its replacement work.
                this.detach(old);
                old.socket.terminate();
              }
              peer = { socket: ws, host, instance, offer: null, job: null };
              this.hosts.set(host.id, peer);
              send(ws, { type: "ready", project: host.id, revision: host.revision, stopReason: true });
              this.refresh(host.id, "presence");
            } else {
              const actor = this.store.session(frame.token);
              check(actor);
              peer = { socket: ws, hash: actor.hash, admin: actor.role === "admin", projects: projectIds(this.store, actor) };
              this.viewers.add(peer);
              send(ws, { type: "ready" });
            }
            clearTimeout(timer);
          } else if (worker) {
            this.receive(peer, frame);
          } else {
            exact(frame, ["type", "thread"]);
            check(frame.type === "watch");
            const actor = this.actor(peer);
            if (!actor) return;
            if (frame.thread !== null) {
              check(typeof frame.thread === "string");
              try { this.store.thread(actor, frame.thread); }
              catch (error) {
                if (error.code !== "missing") throw error;
                // A phone can reconnect after another member deleted its
                // open thread. Clear the stale subscription without looping.
                peer.thread = null;
                send(ws, { type: "refresh" });
                return;
              }
            }
            peer.thread = frame.thread;
          }
        } catch {
          if (!peer) this.limiter.fail("ws", addr);
          ws.close(peer ? 4002 : 4001);
        }
      });
      send(ws, { type: "hello", mode: "team", id: this.store.id, ...(worker ? { hostResume: true } : {}) });
    });
  }

  actor(viewer) {
    const actor = this.store.lookup(viewer.hash);
    if (!actor) viewer.socket.close(4001);
    return actor;
  }

  // Authorities can change while a phone is connected. Recompute before
  // delivery, including when the most recent change removed the last grant.
  policy(affected = []) {
    for (const peer of this.viewers) {
      const actor = this.actor(peer);
      if (!actor) continue;
      const projects = projectIds(this.store, actor);
      const changed = projects.size !== peer.projects.size || [...projects].some(id => !peer.projects.has(id));
      const revoked = changed ? [...peer.projects].filter(id => !projects.has(id)) : [];
      peer.projects = projects;
      if (changed) send(peer.socket, { type: "policy", revoked });
      else {
        if (actor.role === "admin") send(peer.socket, { type: "policy", scope: "admin" });
        for (const project of affected) {
          if (projects.has(project)) send(peer.socket, { type: "refresh", project, scope: "project" });
        }
      }
    }
    this.pump();
  }

  refresh(project, scope, thread, audience) {
    for (const peer of this.viewers) {
      if (!peer.projects.has(project) && !peer.admin) continue;
      const actor = this.actor(peer);
      if (!actor) continue;
      const bits = grant(this.store, actor, project);
      const tasks = !audience || audience.member === actor.id || audience.members?.has(actor.id) ||
        Boolean(audience.review && permits(bits, "approve"));
      if (permits(bits, "view") && (scope !== "tasks" || tasks)) {
        send(peer.socket, { type: "refresh", project, scope, thread, tasks: scope === "messages" ? tasks : undefined });
      } else if (actor.role === "admin") {
        // Roster counters may change without giving administrators access
        // to any project, thread or prompt.
        send(peer.socket, { type: "refresh", scope: "admin" });
      }
    }
  }

  delta(job, text, offset) {
    for (const peer of this.viewers) {
      if (peer.thread !== job.thread || !peer.projects.has(job.project)) continue;
      const actor = this.actor(peer);
      if (actor && permits(grant(this.store, actor, job.project), "view")) {
        send(peer.socket, { type: "delta", thread: job.thread, id: job.id, offset, text });
      }
    }
  }

  receive(peer, frame) {
    const { host, socket } = peer;
    let thread = peer.thread;
    let member = peer.member;
    if (this.hosts.get(host.id) !== peer) return;
    check(this.store.validHost(host));
    if (frame.type === "claim") {
      exact(frame, ["type","id"]);
      check(peer.offer && frame.id === peer.offer);
      peer.offer = null;
      // No await between final transactional authorization and delivery.
      const payload = this.store.dispatch(host, frame.id);
      if (payload) {
        thread = peer.thread = payload.thread;
        member = peer.member = this.store.db.one("SELECT member FROM jobs WHERE id=?", frame.id).member;
        peer.job = frame.id;
        peer.bytes = 0;
        peer.stopping = null;
        peer.failedTurn = null;
        send(socket, { type: "run", ...payload });
      } else {
        send(socket, { type: "skip", id: frame.id });
      }
    } else {
      check(peer.job && frame.id === peer.job);
      if (frame.type === "delta") {
        exact(frame, ["type","id","text"]);
        check(typeof frame.text === "string" && frame.text);
        if (peer.failedTurn) return;
        const offset = peer.bytes;
        const nextBytes = offset + Buffer.byteLength(frame.text);
        if (nextBytes > RESPONSE_BYTES) {
          peer.failedTurn = "response_too_large";
          peer.stopping = Date.now();
          try { this.store.finish(host, peer.job, "failed"); } catch { /* already closed out */ }
          send(socket, { type: "abort", id: peer.job, reason: "response_too_large" });
          this.refresh(host.id, "messages", thread, { member });
          return;
        }
        peer.bytes = nextBytes;
        const job = this.store.running(host, peer.job);
        if (job) this.delta(job, frame.text, offset);
        return;
      }
      exact(frame, ["type","id","state","text","stopReason"]);
      check(frame.type === "result");
      if (!peer.failedTurn) {
        try {
          this.store.finish(host, peer.job, frame.state, frame.text, frame.stopReason);
        } catch (err) {
          if (!(err instanceof TeamError)) throw err;
          try { this.store.finish(host, peer.job, "failed"); } catch { /* already closed out */ }
          send(socket, { type: "turn_error", id: peer.job, error: err.code });
        }
      }
      peer.job = null;
      peer.thread = null;
      peer.member = null;
      peer.bytes = 0;
      peer.stopping = null;
      peer.failedTurn = null;
    }
    this.refresh(host.id, thread ? "messages" : "tasks", thread, member ? { member } : undefined);
    this.pump();
  }

  pump() {
    for (const peer of this.hosts.values()) {
      const { socket, host, job } = peer;
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (!this.store.validHost(host)) { socket.close(4001); continue; }
      if (job) {
        if (!peer.stopping && !this.store.running(host, job)) {
          peer.stopping = Date.now();
          send(socket, { type: "abort", id: job });
        }
      } else if (!peer.offer) {
        const item = this.store.candidate(host);
        if (item) {
          peer.offer = item.id;
          peer.sent = Date.now();
          send(socket, { type: "offer", id: item.id, revision: host.revision });
        }
      }
      // Only the handshakes are bounded. Long Pi runs have no deadline.
      if ((peer.offer && Date.now() - peer.sent > 15_000) || (peer.stopping && Date.now() - peer.stopping > 15_000)) socket.terminate();
    }
  }

  detach(peer) {
    if (this.closed || this.hosts.get(peer.host.id) !== peer) return;
    this.hosts.delete(peer.host.id);
    try {
      if (peer.job && this.store.finish(peer.host, peer.job, "interrupted")) {
        this.refresh(peer.host.id, "messages", peer.thread, { member: peer.member });
      }
      this.refresh(peer.host.id, "presence");
    } catch { this.disconnectAll(); }
  }

  ping() {
    try {
      for (const peer of this.viewers) {
        if (this.actor(peer)) send(peer.socket, { type: "pulse" });
      }
    } catch { this.disconnectAll(); return; }
    for (const ws of this.wss.clients) {
      if (!ws.isAlive) ws.terminate();
      else if (ws.readyState === WebSocket.OPEN) {
        ws.isAlive = false;
        ws.ping();
      }
    }
  }

  disconnectAll() {
    for (const socket of this.wss.clients) socket.terminate();
  }

  close() {
    this.closed = true;
    clearInterval(this.tick);
    clearInterval(this.heartbeat);
    this.disconnectAll();
    this.wss.close();
  }
}

module.exports = { TeamLive };
