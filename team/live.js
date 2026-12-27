"use strict";

const { WebSocket, WebSocketServer } = require("ws");
const { closeAll, closeChannel } = require("./lifecycle");
const { check, TeamError, permits } = require("./access");
const { hasTeamCredential, limits, required, VERSION } = require("./protocol/models.mjs");
const {
  viewerHello, workerHello, viewerAuth, workerAuth, viewerReady, workerReady, subscribe,
  viewerEvent, workerEvent, workerProgress, progressData, progressRecipient, claim, result,
} = require("./protocol/events.mjs");

// Accommodate a full JSON-escaped reply. Backpressure applies to the bytes
// about to be queued as well as the existing backlog, independently per peer.
const BACKLOG = 1536 * 1024;
const FIRST_PREVIEW_MS = 8;
const PREVIEW_MS = 25;
const SHARE_PREVIEW_BYTES = 2048;
const PREVIEW_SIZES = [4 * 1024, 16 * 1024, 64 * 1024, limits.responseBytes];
const HANDSHAKE_MS = 15_000;
const WARNING_AFTER = 3;

// Report a prolonged maintenance failure once for the whole service.
// Only static messages reach the log, never the error or affected IDs.
function delayReporter(warning, resolved) {
  let failures = 0;
  return delayed => {
    if (delayed) {
      if (++failures === WARNING_AFTER) console.warn(warning);
    } else {
      if (failures >= WARNING_AFTER) console.warn(resolved);
      failures = 0;
    }
  };
}

// A sole author cannot review their own requests. With several authors,
// every reviewer may decide at least one other person's request.
function soleAuthor(previous, member) {
  return previous === undefined || previous === member ? member : null;
}

// Both fanout paths resolve the same current authority. A single recipient
// can use the login index directly without preparing a JSON collection.
const recipientFields = "SELECT l.hash,m.id,m.role,CASE WHEN p.id IS NULL THEN 0 ELSE g.bits END AS bits ";
const recipientAccess = "JOIN members m ON m.id=l.member " +
  "LEFT JOIN grants g ON g.member=m.id AND g.project=? " +
  "LEFT JOIN projects p ON p.id=g.project AND p.active=1 AND p.host_hash IS NOT NULL " +
  "WHERE m.active=1 AND m.revision=l.revision AND m.key_hash IS NOT NULL";
const singleRecipient = recipientFields + "FROM logins l " + recipientAccess + " AND l.hash=?";
const multipleRecipients = recipientFields + "FROM json_each(?) keys JOIN logins l ON l.hash=keys.value " + recipientAccess;

function send(socket, schema, frame) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (!schema.is(frame)) { socket.close(1011); return false; }
  const text = JSON.stringify(frame);
  return canQueue(socket, Buffer.byteLength(text)) && sendText(socket, text);
}

function canQueue(socket, bytes) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount + bytes <= BACKLOG) return true;
  socket.terminate();
  return false;
}

function sendText(socket, data) {
  try { socket.send(data, { binary: false }); return true; }
  catch { socket.terminate(); return false; }
}

// A prefix belongs to one preview at one offset in one flush. Keep just
// the last immutable packet. Even equal recipients have their own backlog
// check before allocating or queueing the payload.
function sendPreview(socket, shared, recipient) {
  const tail = JSON.stringify(recipient).slice(1);
  if (!canQueue(socket, shared.prefix.length + Buffer.byteLength(tail))) return false;
  if (shared.tail !== tail) {
    shared.packet = Buffer.concat([shared.prefix, Buffer.from(tail)]);
    shared.tail = tail;
  }
  return sendText(socket, shared.packet);
}

function byPreview(a, b) {
  return (a.cursor?.offset ?? 0) - (b.cursor?.offset ?? 0) || a.watchId - b.watchId || a.seq - b.seq;
}

function event(viewer, frame) {
  return send(viewer.socket, viewerEvent, { ...frame, seq: ++viewer.seq });
}

function retire(turn) {
  if (!turn) return;
  clearTimeout(turn.timer);
  turn.buffer = null;
}

function preview(turn, requested) {
  let offset = requested?.taskId === turn.taskId ? requested.offset : 0;
  // A client may have lost the local prefix or supplied a byte inside a
  // multi-byte character. A fresh prefix is preferable to corrupt text.
  if (offset > turn.bytes || (offset < turn.bytes && (turn.buffer[offset] & 0xc0) === 0x80)) offset = 0;
  return { taskId: turn.taskId, offset, text: turn.buffer?.toString("utf8", offset, turn.bytes) ?? "" };
}

function progressHasCredential(turn, text) {
  // Every marker ends in a dot. A new one can start up to 37 ASCII
  // bytes earlier (kind, dot, 32-digit team ID), even across many
  // fragments. Check just that overlap before exposing more preview.
  if (!text.includes(".")) return false;
  const prefix = turn.buffer?.toString("utf8", Math.max(0, turn.bytes - 37), turn.bytes) ?? "";
  return hasTeamCredential(prefix + text);
}

class TeamLive {
  constructor(store, limiter) {
    this.store = store;
    this.limiter = limiter;
    /** @type {WeakSet<WebSocket>} */
    this.awaitingPong = new WeakSet();
    this.hosts = new Map();
    this.viewers = new Set();
    this.interruptions = new Map();
    const options = { noServer: true, perMessageDeflate: false };
    this.events = new WebSocketServer({ ...options, maxPayload: 2048 });
    this.workers = new WebSocketServer({ ...options, maxPayload: limits.responseBytes * 6 + 1024 });
    this.heartbeat = setInterval(() => this.ping(), 25_000);
    const reportExpiry = delayReporter(
      "[team] Task and invitation expiry is delayed. Check disk space and database write access. Retrying.",
      "[team] Task and invitation expiry has resumed.");
    const reportDisconnects = delayReporter(
      "[team] Worker disconnect recovery is delayed. Check disk space and database write access. Retrying.",
      "[team] Pending worker disconnects have been resolved.");
    this.tick = setInterval(() => {
      let expired;
      try {
        // Directory subscribers need only the workload count.
        const collectAffected = this.viewers.values().some(peer => peer.watchId && !peer.administration);
        expired = store.expire({ collectAffected });
      } catch (error) {
        // Retry a rolled-back SQLite sweep next tick. Credentials and
        // dispatch check deadlines independently of this maintenance.
        if (error?.code !== "ERR_SQLITE_ERROR" || store.db.db.isTransaction) return this.disconnectAll();
      }
      try {
        reportExpiry(!expired);
        if (expired) {
          if (expired.invitations) this.admin("directory");
          else if (expired.missed) this.admin("workload");
          this.affected(expired.affected);
        }
        for (const project of this.interruptions.keys()) this.recoverTurn(project);
        reportDisconnects(this.interruptions.size > 0);
        this.pump();
      } catch { this.disconnectAll(); }
    }, 1000);
  }

  online(id) { return !this.interruptions.has(id) && this.hosts.get(id)?.socket.readyState === WebSocket.OPEN; }

  accept(req, socket, head, worker) {
    const addr = this.limiter.address(req);
    if (this.workers.clients.size + this.events.clients.size >= 256 || this.limiter.blocked("ws", addr)) {
      return socket.destroy();
    }
    (worker ? this.workers : this.events).handleUpgrade(req, socket, head, ws => {
      let peer;
      ws.on("pong", () => this.awaitingPong.delete(ws));
      ws.on("error", () => ws.terminate());
      const timer = setTimeout(() => ws.close(4001), 8000);
      ws.on("close", () => {
        clearTimeout(timer);
        if (!peer) return;
        if (worker) this.detach(peer);
        else {
          this.viewers.delete(peer);
          try { this.presenceChanged(peer); } catch { this.disconnectAll(); }
        }
      });
      ws.on("message", (raw, binary) => {
        if (ws.readyState !== WebSocket.OPEN || this.closed) return;
        try {
          check(!binary && (peer || raw.length <= 1024));
          const frame = JSON.parse(raw.toString());
          if (!peer) {
            check(!this.limiter.blocked("ws", addr));
            peer = worker ? this.attachWorker(ws, frame) : this.attachViewer(ws, frame);
            clearTimeout(timer);
            if (peer && "host" in peer) {
              // Register the authenticated peer with the close handler
              // before a presence or queue read can fail.
              this.workerPresence(peer.host.id);
              this.pump(peer.host.id);
            } else if (peer) this.presenceChanged(peer);
          } else if (worker) this.receive(peer, frame);
          else this.watch(peer, frame);
        } catch (err) {
          if (!peer) this.limiter.fail("ws", addr);
          const protocol = err instanceof TeamError || err instanceof SyntaxError;
          ws.close(protocol ? (peer ? 4002 : 4001) : 1011);
        }
      });
      send(ws, worker ? workerHello : viewerHello, {
        type: "hello", channel: worker ? "worker" : "viewer", mode: "team", version: VERSION, teamId: this.store.id,
      });
    });
  }

  attachWorker(socket, frame) {
    check(workerAuth.is(frame));
    const host = this.store.host(frame.token);
    const old = this.hosts.get(host.id);
    if (old) {
      if (old.instanceId !== frame.instanceId || old.host.revision !== host.revision) {
        socket.close(4009);
        return;
      }
      this.detach(old);
      old.socket.terminate();
    }
    const peer = { socket, host, instanceId: frame.instanceId, offer: null, turn: null };
    this.hosts.set(host.id, peer);
    send(socket, workerReady, { type: "ready", projectId: host.id, projectRevision: host.revision });
    return peer;
  }

  attachViewer(socket, frame) {
    check(viewerAuth.is(frame));
    const actor = this.store.session(frame.token);
    check(actor);
    const peer = {
      socket, hash: actor.hash, member: actor.id, project: null, thread: null, administration: false,
      cursor: null, watchId: 0, seq: 0,
    };
    this.viewers.add(peer);
    send(socket, viewerReady, { type: "ready", seq: 0 });
    return peer;
  }

  watch(peer, frame) {
    check(subscribe.is(frame) && frame.watchId > peer.watchId);
    const { watchId, projectId, threadId, administration, devices = false, resume } = frame;
    const actor = this.store.lookup(peer.hash);
    if (!actor) return peer.socket.close(4001);
    check((!administration || (!projectId && actor.role === "admin")) && (!threadId || projectId) && (!resume || threadId));
    Object.assign(peer, { watchId, administration, devices, project: null, thread: null, cursor: null });
    let available = true, current = null;
    try {
      if (projectId) {
        this.store.project(actor, projectId);
        peer.project = projectId;
      }
      if (threadId) {
        const { project } = this.store.thread(actor, threadId);
        check(project.id === projectId, "missing", 404);
        peer.thread = threadId;
        const host = this.hosts.get(projectId);
        const turn = host?.turn;
        if (turn && this.online(projectId) && turn.thread === threadId && turn.stopping === undefined && this.store.running(host.host, turn.taskId)) {
          current = preview(turn, resume);
          peer.cursor = { taskId: turn.taskId, offset: turn.bytes };
        }
      }
    } catch (err) {
      if (err.code !== "missing") throw err;
      available = false;
    }
    event(peer, { type: "subscribed", watchId, projectId, threadId, available, preview: current });
  }

  // Subscriptions are only a prefilter. Resolve every current login and
  // project grant in one indexed query immediately before a synchronous fanout.
  deliver(project, interested, publish, order) {
    const viewers = [];
    for (const peer of this.viewers) {
      if (peer.socket.readyState === WebSocket.OPEN && interested(peer)) viewers.push(peer);
    }
    if (!viewers.length) return;
    if (viewers.length === 1) {
      const viewer = viewers[0];
      const actor = this.store.db.one(singleRecipient, project, viewer.hash);
      if (!actor) viewer.socket.close(4001);
      else publish(viewer, actor);
      return;
    }
    if (order) viewers.sort(order);
    const hashes = JSON.stringify([...new Set(viewers.map(peer => peer.hash))]);
    const access = new Map(this.store.db.all(multipleRecipients, hashes, project).map(row => [row.hash, row]));
    for (const viewer of viewers) {
      const actor = access.get(viewer.hash);
      if (!actor) viewer.socket.close(4001);
      else publish(viewer, actor);
    }
  }

  admin(resource) {
    this.deliver(null, peer => peer.administration, (peer, actor) => {
      if (actor.role === "admin") event(peer, { type: "change", resource });
    });
  }

  connectedLogins(member) {
    const hashes = new Set();
    for (const viewer of this.viewers) {
      if (viewer.member === member && viewer.socket.readyState === WebSocket.OPEN) hashes.add(viewer.hash);
    }
    return hashes;
  }

  presenceChanged(peer) {
    if (this.closed) return;
    let interested = false;
    for (const viewer of this.viewers) {
      if (viewer === peer || viewer.member !== peer.member) continue;
      // A single login can have several tabs. Only its first arrival or
      // last departure changes what the other signed-in devices see.
      if (viewer.hash === peer.hash) return;
      if (viewer.devices) interested = true;
    }
    // Explicit sign-outs and resets already notified the other sessions.
    if (!interested || !this.store.lookup(peer.hash)) return;
    this.deliver(null, item => item.member === peer.member && item.hash !== peer.hash && item.devices,
      item => event(item, { type: "change", resource: "logins" }));
  }

  sessionsChanged(member, activated = false) {
    this.deliver(null, peer => peer.member === member, peer => event(peer, { type: "change", resource: "logins" }));
    this.admin(activated ? "directory" : "audit");
  }

  coverageChanged(member, projects) {
    if (!projects?.size) return;
    const watched = new Set();
    for (const peer of this.viewers) if (projects.has(peer.project)) watched.add(peer.project);
    for (const projectId of watched) {
      // With two other reviewers, every author still has someone available.
      // With just one, only that person cannot approve their own work.
      const others = this.store.otherReviewers(projectId, member);
      if (others.length >= 2) continue;
      this.deliver(projectId, peer => peer.project === projectId && peer.member !== member &&
        (!others.length || others[0].member === peer.member), (peer, actor) => {
        if (permits(actor.bits, "prompt")) event(peer, { type: "change", resource: "project", projectId });
      });
    }
  }

  // Expiry and member changes can withdraw approvals or contacts across
  // many projects. For each home screen pick one potentially relevant grant.
  // The normal delivery path still rechecks the login and exact grant.
  // Mark all examined homes handled, even those without a matching grant.
  changedHomes(owners, affected) {
    const homes = new Set();
    if (!this.viewers.size || owners.size + affected.length < 2) return homes;
    const changed = new Map();
    // A contact change is visible to every reader, including a sole author.
    for (const project of owners) changed.set(project, null);
    for (const job of affected) {
      if (job.state === "approval") changed.set(job.project, soleAuthor(changed.get(job.project), job.member));
    }
    if (changed.size < 2) return homes;
    const members = new Set();
    for (const peer of this.viewers) {
      if (!peer.watchId || peer.project || peer.administration || peer.socket.readyState !== WebSocket.OPEN) continue;
      homes.add(peer);
      members.add(peer.member);
    }
    if (!homes.size) return homes;
    // Start with the changed projects even when a viewer has many unrelated
    // grants. Skip their own requests before selecting a single target.
    const rows = this.store.db.all(`WITH changed AS MATERIALIZED (
        SELECT key AS project,value AS author FROM json_each(?)
      ) SELECT ids.value AS member, (
        SELECT c.project FROM changed c CROSS JOIN grants g ON c.project=g.project AND g.member=ids.value
        WHERE ((g.bits&${required.approve})=${required.approve} AND c.author IS NOT ids.value)
          OR c.project IN (SELECT value FROM json_each(?)) LIMIT 1
      ) AS project FROM json_each(?) ids`,
    JSON.stringify(Object.fromEntries(changed)), JSON.stringify([...owners]), JSON.stringify([...members]));
    const targets = new Map(rows.map(row => [row.member, row.project]));
    for (const project of new Set(targets.values())) {
      if (!project) continue;
      const right = owners.has(project) ? "view" : "approve";
      this.deliver(project, peer => homes.has(peer) && targets.get(peer.member) === project, (peer, actor) => {
        if (actor.id !== changed.get(project) && permits(actor.bits, right)) event(peer, { type: "change", resource: "projects" });
      });
    }
    return homes;
  }

  /** @param {string} member @param {import("./request.mjs").Effects} changes */
  memberChanged(member, { affected, clearedOwners, reviewCoverage }) {
    check(affected && clearedOwners && reviewCoverage, "unavailable", 503);
    this.deliver(null, peer => peer.member === member, () => {});
    this.admin("directory");
    const owners = new Set(clearedOwners);
    const refreshedHomes = this.changedHomes(owners, affected);
    for (const project of owners) this.metadata(project, { admin: false, refreshedHomes });
    // Project metadata already includes the current reviewer availability.
    this.coverageChanged(member, owners.size ? reviewCoverage.difference(owners) : reviewCoverage);
    this.affected(affected, refreshedHomes);
    for (const project of new Set(affected.map(job => job.project))) this.pump(project);
  }

  affected(jobs, refreshedHomes) {
    if (!jobs.length || !this.viewers.size) return;
    refreshedHomes ??= this.changedHomes(new Set(), jobs);
    const byProject = new Map();
    for (const row of jobs) {
      let group = byProject.get(row.project);
      if (!group) {
        group = { members: new Set(), review: false, refreshedHomes };
        byProject.set(row.project, group);
      }
      group.members.add(row.member);
      if (row.state === "approval") {
        group.member = soleAuthor(group.member, row.member);
        group.review = true;
      }
      if (row.state === "running") group.thread = row.thread;
    }
    for (const [project, audience] of byProject) {
      this.change(project, audience.thread ? "messages" : "tasks", audience, false);
    }
  }

  /** @param {string} projectId @param {import("./request.mjs").Effects} changes */
  projectChanged(projectId, { revoked, granted }) {
    if (revoked) {
      // Unbinding committed first, including interruption of any dispatch.
      // Release the old slot now. A sleeping worker may acknowledge close
      // only after the replacement is already serving this same project.
      this.interruptions.delete(projectId);
      const previous = this.hosts.get(projectId);
      if (previous) {
        this.hosts.delete(projectId);
        retire(previous.turn);
        previous.turn = previous.offer = null;
        previous.socket.close(4001);
      }
    } else this.pump(projectId);
    this.deliver(projectId, peer => revoked?.has(peer.member) || granted === peer.member, (peer, actor) => {
      const lost = !!revoked?.has(actor.id);
      if (!lost && !permits(actor.bits, "view")) return;
      if (lost && peer.project === projectId) {
        peer.project = peer.thread = peer.cursor = null;
      }
      event(peer, { type: "access", projectId, revoked: lost });
    });
    this.admin("directory");
  }

  // An authenticated worker's connection changes its online indicator.
  // It neither rotates a credential nor changes the directory revision.
  workerPresence(projectId) {
    this.metadata(projectId, { admin: false });
    this.admin("workers");
  }

  metadata(projectId, { admin = true, refreshedHomes } = {}) {
    this.deliver(projectId, peer => !peer.administration && !refreshedHomes?.has(peer) &&
      (!peer.project || peer.project === projectId), (peer, actor) => {
      if (!permits(actor.bits, "view")) return;
      if (!peer.project) refreshedHomes?.add(peer);
      event(peer, peer.project ? { type: "change", resource: "project", projectId } : { type: "change", resource: "projects" });
    });
    if (admin) this.admin("directory");
  }

  change(projectId, resource, audience = {}, admin = true) {
    const home = peer => audience.review && peer.watchId && !peer.project && !peer.administration &&
      !audience.refreshedHomes?.has(peer);
    this.deliver(projectId, peer => peer.project === projectId || resource === "removed" || home(peer), (peer, actor) => {
      if (!permits(actor.bits, "view")) return;
      if (home(peer) && resource !== "removed") {
        // A reviewer on the home screen needs only a fresh count. A pending
        // request never notifies its own author as a review candidate.
        if (actor.id !== audience.member && permits(actor.bits, "approve")) {
          audience.refreshedHomes?.add(peer);
          event(peer, { type: "change", resource: "projects" });
        }
        return;
      }
      const tasks = audience.member === actor.id || !!audience.members?.has(actor.id) ||
        Boolean(audience.review && permits(actor.bits, "approve"));
      if (resource === "tasks" && !tasks) return;
      if (resource === "files" && !permits(actor.bits, "files")) return;
      const frame = { type: "change", resource, projectId };
      if (resource === "tasks" && audience.addedOnly) frame.addedOnly = true;
      if (resource === "messages" || resource === "removed") {
        frame.threadId = audience.thread;
        frame.tasks = tasks;
      }
      if (resource === "removed" && peer.thread === audience.thread) peer.thread = peer.cursor = null;
      event(peer, frame);
    });
    if (admin) this.admin(resource === "threads" || resource === "files" ? "audit" : "workload");
  }

  // Keep at most one UTF-8 preview per running worker, never per viewer.
  // A final reply is the only generated text persisted to SQLite.
  progress(peer, frame) {
    const { turn } = peer;
    if (turn.stopping !== undefined) return;
    const bytes = typeof frame.text === "string" ? Buffer.byteLength(frame.text) : 0;
    let error;
    if (turn.bytes + bytes > limits.responseBytes) error = "response_too_large";
    else if (!workerProgress.is(frame) || frame.offset !== turn.bytes || progressHasCredential(turn, frame.text)) {
      error = "invalid_progress";
    }
    if (error) {
      const failed = this.store.finish(peer.host, turn.taskId, {
        state: "failed", issue: error === "invalid_progress" ? "invalid_result" : error,
      });
      this.abort(peer, error);
      if (failed) this.change(peer.host.id, "messages", turn);
      return;
    }
    // Most replies are small. Grow geometrically instead of reserving the
    // full 192 KiB on every first fragment, still with one buffer per turn.
    const end = turn.bytes + bytes;
    if (!turn.buffer || turn.buffer.length < end) {
      const next = Buffer.alloc(PREVIEW_SIZES.find(capacity => capacity >= end));
      turn.buffer?.copy(next, 0, 0, turn.bytes);
      turn.buffer = next;
    }
    turn.buffer.write(frame.text, turn.bytes);
    turn.bytes = end;
    turn.timer ??= setTimeout(() => {
      try { this.flush(peer, turn); }
      catch { peer.socket.close(1011); }
    }, turn.bytes === bytes ? FIRST_PREVIEW_MS : PREVIEW_MS);
  }

  flush(peer, turn) {
    clearTimeout(turn.timer);
    turn.timer = null;
    if (this.closed || peer.turn !== turn || turn.stopping !== undefined ||
      peer.socket.readyState !== WebSocket.OPEN || this.hosts.get(peer.host.id) !== peer) return;
    if (!this.store.running(peer.host, turn.taskId)) return this.abort(peer, "stopped");
    this.publishPreview(peer, turn);
  }

  publishPreview(peer, turn) {
    const projectId = peer.host.id;
    // Validate and encode a shared suffix once even if every subscriber has
    // a different sequence. Keep at most one offset within the batch. The
    // authorization check below still runs for every viewer on every flush.
    let part, shared;
    // Group only large bursts. A long conversation with short deltas
    // should not pay for sorting on every update.
    const order = turn.bytes - (turn.publishedBytes || 0) >= SHARE_PREVIEW_BYTES ? byPreview : null;
    turn.publishedBytes = turn.bytes;
    this.deliver(projectId, viewer => viewer.project === projectId && viewer.thread === turn.thread, (viewer, actor) => {
      if (!permits(actor.bits, "view")) return;
      const offset = viewer.cursor?.taskId === turn.taskId ? viewer.cursor.offset : 0;
      if (part?.offset !== offset) {
        part = preview(turn, viewer.cursor);
        shared = undefined;
      }
      if (!part.text) return;
      if (turn.bytes - part.offset < SHARE_PREVIEW_BYTES || this.viewers.size === 1) {
        if (!event(viewer, { type: "progress", watchId: viewer.watchId, projectId, threadId: turn.thread, ...part })) return;
      } else {
        if (!shared) {
          const data = { type: "progress", projectId, threadId: turn.thread, ...part };
          if (!progressData.is(data)) return viewer.socket.close(1011);
          shared = { prefix: Buffer.from(JSON.stringify(data).slice(0, -1) + ",") };
        }
        const recipient = { seq: ++viewer.seq, watchId: viewer.watchId };
        if (!progressRecipient.is(recipient)) return viewer.socket.close(1011);
        // Join two JSON objects at their outer braces. JSON.stringify
        // escapes *all* values, including model-supplied text, before joining.
        if (!sendPreview(viewer.socket, shared, recipient)) return;
      }
      viewer.cursor = { taskId: turn.taskId, offset: turn.bytes };
    }, order);
  }

  receive(peer, frame) {
    const { host, socket, turn } = peer;
    if (this.hosts.get(host.id) !== peer) return;
    if (frame.type === "claim") {
      check(claim.is(frame) && peer.offer && frame.taskId === peer.offer);
      peer.offer = null;
      const outcome = {};
      // No await between the final transactional authorization and delivery.
      const payload = this.store.dispatch(host, frame.taskId, outcome);
      if (payload) {
        peer.turn = { taskId: frame.taskId, thread: payload.threadId, member: outcome.member, bytes: 0 };
        send(socket, workerEvent, { type: "run", ...payload });
        this.change(host.id, "messages", peer.turn);
        // This synchronous dispatch has already authorized the current turn.
        // The worker cannot accept another offer until its result settles.
        return;
      }
      send(socket, workerEvent, { type: "skip", taskId: frame.taskId });
      if (outcome.changedJob) this.change(host.id, "tasks", outcome.changedJob);
      return this.pump(host.id);
    }
    check(turn && frame.taskId === turn.taskId);
    if (frame.type === "progress") return this.progress(peer, frame);
    check(frame.type === "result");
    let disposition = "discarded", error = turn.error;
    if (turn.stopping === undefined) {
      const valid = result.is(frame);
      const pending = !!turn.timer;
      clearTimeout(turn.timer);
      turn.timer = null;
      if (!valid) error = "invalid_result";
      else if (frame.state === "done" && (!frame.text.trim() || hasTeamCredential(frame.text))) error = "bad_message";
      const changed = this.store.finish(host, turn.taskId, error ? { state: "failed", issue: "invalid_result" } : frame);
      if (changed) {
        // An accepted result has just passed the full transactional check.
        // Do not publish the last buffered fragment if that commit failed.
        if (pending && !error && frame.state === "done") this.publishPreview(peer, turn);
        disposition = error ? "failed" : "committed";
        this.change(host.id, "messages", turn);
      }
    } else if (error) disposition = "failed";
    retire(turn);
    peer.turn = null;
    send(socket, workerEvent, { type: "settled", taskId: turn.taskId, disposition, error });
    this.pump(host.id);
  }

  abort(peer, reason) {
    const { turn } = peer;
    if (turn.stopping !== undefined) return;
    turn.stopping = performance.now();
    if (reason !== "stopped") turn.error = reason;
    retire(turn);
    send(peer.socket, workerEvent, { type: "abort", taskId: turn.taskId, reason });
  }

  pump(project) {
    const workers = project ? [this.hosts.get(project)] : this.hosts.values();
    for (const peer of workers) {
      if (!peer) continue;
      try { this.advance(peer); }
      catch {
        // Fail closed for this worker. Other projects independently check
        // their current host, task and permissions before sending anything.
        retire(peer.turn);
        peer.socket.close(1011);
      }
    }
  }

  advance(peer) {
    const { socket, host, turn } = peer;
    if (socket.readyState !== WebSocket.OPEN) return;
    if (!this.store.validHost(host)) {
      retire(turn);
      socket.close(4001);
      return;
    }
    if (this.interruptions.has(host.id)) return;
    if (turn) {
      if (turn.stopping === undefined && !this.store.running(host, turn.taskId)) this.abort(peer, "stopped");
    } else if (!peer.offer) {
      const item = this.store.candidate(host);
      if (item) {
        peer.offer = item.id;
        peer.sent = performance.now();
        send(socket, workerEvent, { type: "offer", taskId: item.id, projectRevision: host.revision });
      }
    }
    // Only handshakes are timed. A healthy running model has no deadline.
    const started = peer.offer ? peer.sent : turn?.stopping;
    if (started !== undefined && performance.now() - started > HANDSHAKE_MS) socket.terminate();
  }

  detach(peer) {
    retire(peer.turn);
    if (this.closed || this.hosts.get(peer.host.id) !== peer) return;
    this.hosts.delete(peer.host.id);
    try {
      if (peer.turn) {
        const { taskId, thread, member } = peer.turn;
        this.interruptions.set(peer.host.id, { host: peer.host, taskId, thread, member });
        this.recoverTurn(peer.host.id);
      }
      this.workerPresence(peer.host.id);
    } catch { this.disconnectAll(); }
  }

  // A temporary SQLite or audit failure can roll back both the worker's
  // result and the disconnect transition. Keep only the IDs needed to retry
  // marking it interrupted. Never re-run the prompt or offer the next one
  // while an unresolved dispatch still occupies the project.
  recoverTurn(project) {
    const item = this.interruptions.get(project);
    let changed;
    try {
      changed = this.store.finish(item.host, item.taskId, { state: "interrupted", issue: "worker_disconnected" });
    } catch { return; }
    this.interruptions.delete(project);
    if (changed) this.change(project, "messages", item);
    if (this.online(project)) this.workerPresence(project);
  }

  *connections() {
    yield* this.events.clients;
    yield* this.workers.clients;
  }

  ping() {
    // A failed login lookup invalidates the viewer snapshot only. Worker
    // dispatch and results independently recheck their current authority.
    try { this.deliver(null, () => true, peer => event(peer, { type: "pulse" })); }
    catch { this.disconnectViewers(); }

    for (const socket of this.connections()) {
      if (this.awaitingPong.has(socket)) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        this.awaitingPong.add(socket);
        try { socket.ping(); }
        catch { socket.terminate(); }
      }
    }
  }

  disconnectViewers() {
    for (const socket of this.events.clients) socket.terminate();
  }

  // A committed write with an uncertain notification requires fresh
  // viewer snapshots. Recheck workers against the committed state so
  // current work on unrelated projects survives the refresh.
  refreshAfterCommit() {
    this.disconnectViewers();
    this.pump();
  }

  disconnectAll() {
    for (const socket of this.connections()) socket.terminate();
  }

  close() {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.tick);
    clearInterval(this.heartbeat);
    for (const peer of this.hosts.values()) retire(peer.turn);
    this.disconnectAll();
    this.hosts.clear();
    this.viewers.clear();
    this.interruptions.clear();
    this.closing = closeAll(() => closeChannel(this.events), () => closeChannel(this.workers));
    return this.closing;
  }
}

module.exports = { TeamLive };
