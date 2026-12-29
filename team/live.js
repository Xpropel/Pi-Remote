"use strict";

const { WebSocket, WebSocketServer } = require("ws");
const { closeAll, closeChannel } = require("./lifecycle");
const { check, TeamError, permits } = require("./access");
const { ServiceMonitor } = require("./maintenance");
const { send, event, previewBatch } = require("./delivery");
const { retire, preview, append, FIRST_PREVIEW_MS, PREVIEW_MS } = require("./preview");
const { integer, label, optionalLabel } = require("./rows");
const { objectValue } = require("./protocol/schema.mjs");
const { hasTeamCredential, limits, required, VERSION } = require("./protocol/models.mjs");
const {
  viewerHello, workerHello, viewerAuth, workerAuth, viewerReady, workerReady, subscribe,
  workerEvent, claim, result,
} = require("./protocol/events.mjs");

/**
 * @import { Viewer, Worker, Turn, Interrupted, Recipient, Audience, AdminResource,
 *   ChangeResource, Settlement, AbortReason } from "./peers.mjs"
 * @import { JobChange } from "./request.mjs"
 */

const HANDSHAKE_MS = 15_000;

// A sole author cannot review their own requests. With several authors,
// every reviewer may decide at least one other person's request.
/** @param {string | null | undefined} previous @param {string} member */
function soleAuthor(previous, member) {
  return previous === undefined || previous === member ? member : null;
}

// Start with the selected logins, then look up their members and grants.
// Statistics from a one-person team can otherwise make SQLite scan every
// login for every member on each preview. The selectivity hints also
// keep SQLite from recompiling the statement when the project or login
// is bound again. Only batches need the login hashes back for matching.
const recipientFields = "m.id,m.role,CASE WHEN p.id IS NULL THEN 0 ELSE g.bits END AS bits ";
const recipientAccess = "CROSS JOIN members m ON unlikely(m.id=l.member) " +
  "LEFT JOIN grants g ON g.member=m.id AND unlikely(g.project=?) " +
  "LEFT JOIN projects p ON p.id=g.project AND p.active=1 AND p.host_hash IS NOT NULL " +
  "WHERE m.active=1 AND m.revision=l.revision AND m.key_hash IS NOT NULL";
const singleRecipient = "SELECT " + recipientFields + "FROM logins l " + recipientAccess + " AND unlikely(l.hash=?)";
const multipleRecipients = "SELECT l.hash," + recipientFields +
  "FROM json_each(?) keys CROSS JOIN logins l ON unlikely(l.hash=keys.value) " + recipientAccess;

/** @param {import("./rows").Row} row @returns {Recipient} */
function recipient(row) {
  return { id: label(row.id), role: label(row.role), bits: integer(row.bits) };
}

class TeamLive {
  /** @param {import("./jobs").TeamStore} store @param {import("./rate-limit").Limiter} limiter */
  constructor(store, limiter) {
    this.store = store;
    this.limiter = limiter;
    /** @type {WeakSet<WebSocket>} */
    this.awaitingPong = new WeakSet();
    /** @type {Map<string, Worker>} */
    this.hosts = new Map();
    /** @type {Set<Viewer>} */
    this.viewers = new Set();
    // Thread IDs are unique. Counts only decide whether to schedule a
    // flush. Publication still checks the running job, login and grant.
    /** @type {Map<string, number>} */
    this.previewReaders = new Map();
    /** @type {Map<string, Interrupted>} */
    this.interruptions = new Map();
    this.closed = false;
    /** @type {Promise<void> | undefined} */
    this.closing = undefined;
    const options = { noServer: true, perMessageDeflate: false };
    this.events = new WebSocketServer({ ...options, maxPayload: 2048 });
    this.workers = new WebSocketServer({ ...options, maxPayload: limits.responseBytes * 6 + 1024 });
    this.heartbeat = setInterval(() => this.ping(), 25_000);
    this.monitor = new ServiceMonitor();
    this.tick = setInterval(() => {
      let expired;
      try {
        // Directory subscribers need only the workload count.
        const collectAffected = this.viewers.values().some(peer => peer.watchId && !peer.administration);
        expired = store.expire({ collectAffected });
      } catch (error) {
        // Retry a rolled-back SQLite sweep next tick. Credentials and
        // dispatch check deadlines independently of this maintenance.
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_SQLITE_ERROR" ||
            store.db.db.isTransaction) {
          this.monitor.expiry.observe(false);
          return this.disconnectAll();
        }
      }
      try {
        this.monitor.expiry.observe(!!expired);
        if (expired && (expired.invitations || expired.missed)) {
          this.notifyViewers(() => {
            if (expired.invitations) this.admin("directory");
            else this.admin("workload");
            this.affected(expired.affected);
          });
        }
        for (const project of this.interruptions.keys()) this.recoverTurn(project);
        this.monitor.recovery.observe(this.interruptions.size === 0);
        this.pump();
      } catch { this.disconnectAll(); }
    }, 1000);
  }

  status() { return this.monitor.snapshot(this); }

  /** @param {string} id */
  online(id) { return !this.interruptions.has(id) && this.hosts.get(id)?.socket.readyState === WebSocket.OPEN; }

  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:stream").Duplex} socket
   * @param {Buffer} head
   * @param {boolean} worker
   */
  accept(req, socket, head, worker) {
    const addr = this.limiter.address(req);
    if (this.workers.clients.size + this.events.clients.size >= limits.connections || this.limiter.blocked("ws", addr)) {
      return socket.destroy();
    }
    (worker ? this.workers : this.events).handleUpgrade(req, socket, head, ws => {
      /** @type {Worker | Viewer | undefined} */
      let peer;
      ws.on("pong", () => this.awaitingPong.delete(ws));
      ws.on("error", () => ws.terminate());
      const timer = setTimeout(() => ws.close(4001), 8000);
      ws.on("close", () => {
        clearTimeout(timer);
        if (!peer) return;
        if ("host" in peer) this.detach(peer);
        else {
          this.viewers.delete(peer);
          this.leaveThread(peer);
          const departed = peer;
          this.notifyViewers(() => this.presenceChanged(departed));
        }
      });
      ws.on("message", (raw, binary) => {
        if (ws.readyState !== WebSocket.OPEN || this.closed) return;
        try {
          check(!binary && Buffer.isBuffer(raw) && (peer || raw.length <= 1024));
          /** @type {unknown} */
          const frame = JSON.parse(raw.toString());
          if (!peer) {
            check(!this.limiter.blocked("ws", addr));
            peer = worker ? this.attachWorker(ws, frame) : this.attachViewer(ws, frame);
            clearTimeout(timer);
            const joined = peer;
            if (joined && "host" in joined) {
              // Register the authenticated peer with the close handler
              // before a presence or queue read can fail.
              this.notifyViewers(() => this.workerPresence(joined.host.id));
              this.pump(joined.host.id);
            } else if (joined) this.notifyViewers(() => this.presenceChanged(joined));
          } else if ("host" in peer) this.receive(peer, frame);
          else this.watch(peer, frame);
        } catch (err) {
          if (!peer) this.limiter.fail("ws", addr);
          const protocol = err instanceof TeamError || err instanceof SyntaxError;
          ws.close(protocol ? (peer ? 4002 : 4001) : 1011);
        }
      });
      const hello = /** @type {const} */ ({ type: "hello", mode: "team", version: VERSION, teamId: this.store.id });
      if (worker) send(ws, workerHello, { ...hello, channel: "worker" });
      else send(ws, viewerHello, { ...hello, channel: "viewer" });
    });
  }

  /** @param {WebSocket} socket @param {unknown} frame */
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
    /** @type {Worker} */
    const peer = { socket, host, instanceId: frame.instanceId, offer: null, turn: null };
    this.hosts.set(host.id, peer);
    send(socket, workerReady, { type: "ready", projectId: host.id, projectRevision: host.revision });
    return peer;
  }

  /** @param {WebSocket} socket @param {unknown} frame */
  attachViewer(socket, frame) {
    check(viewerAuth.is(frame));
    const actor = this.store.session(frame.token);
    check(actor);
    /** @type {Viewer} */
    const peer = {
      socket, hash: actor.hash, member: actor.id, project: null, thread: null, administration: false,
      cursor: null, watchId: 0, seq: 0,
    };
    this.viewers.add(peer);
    send(socket, viewerReady, { type: "ready", seq: 0 });
    return peer;
  }

  /** @param {Viewer} peer */
  leaveThread(peer) {
    const { project, thread } = peer;
    peer.thread = peer.cursor = null;
    if (!thread) return;
    const count = this.previewReaders.get(thread);
    if (count && count > 1) {
      this.previewReaders.set(thread, count - 1);
      return;
    }
    this.previewReaders.delete(thread);
    // Keep the accumulated UTF-8 prefix for a later subscription.
    // That subscription will check the job and grant again.
    const turn = project && this.hosts.get(project)?.turn;
    if (turn && turn.thread === thread && turn.timer) {
      clearTimeout(turn.timer);
      turn.timer = null;
    }
  }

  /** @param {Viewer} peer @param {unknown} frame */
  watch(peer, frame) {
    check(subscribe.is(frame) && frame.watchId > peer.watchId);
    const { watchId, projectId, threadId, administration, devices = false, resume } = frame;
    const actor = this.store.lookup(peer.hash);
    if (!actor) return peer.socket.close(4001);
    check((!administration || (!projectId && actor.role === "admin")) && (!threadId || projectId) && (!resume || threadId));
    this.leaveThread(peer);
    Object.assign(peer, { watchId, administration, devices, project: null });
    let available = true, current = null;
    try {
      if (projectId) {
        this.store.project(actor, projectId);
        peer.project = projectId;
      }
      if (threadId && projectId) {
        const { project } = this.store.thread(actor, threadId);
        check(project.id === projectId, "missing", 404);
        peer.thread = threadId;
        this.previewReaders.set(threadId, (this.previewReaders.get(threadId) ?? 0) + 1);
        const host = this.hosts.get(projectId);
        const turn = host?.turn;
        if (turn && this.online(projectId) && turn.thread === threadId && turn.stopping === undefined && this.store.running(host.host, turn.taskId)) {
          current = preview(turn, resume);
          peer.cursor = { taskId: turn.taskId, offset: turn.bytes };
        }
      }
    } catch (err) {
      if (!(err instanceof TeamError) || err.code !== "missing") throw err;
      available = false;
    }
    event(peer, { type: "subscribed", watchId, projectId, threadId, available, preview: current });
  }

  // Subscriptions are only a prefilter. Resolve every current login and
  // project grant in one indexed query immediately before a synchronous fanout.
  /**
   * @param {string | null} project
   * @param {(peer: Viewer) => boolean} interested
   * @param {(peer: Viewer, actor: Recipient) => void} publish
   * @param {((a: Viewer, b: Viewer) => number) | null} [order]
   */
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
      else publish(viewer, recipient(actor));
      return;
    }
    if (order) viewers.sort(order);
    const hashes = JSON.stringify([...new Set(viewers.map(peer => peer.hash))]);
    const access = new Map(this.store.db.all(multipleRecipients, hashes, project).map(row => [row.hash, row]));
    for (const viewer of viewers) {
      const actor = access.get(viewer.hash);
      if (!actor) viewer.socket.close(4001);
      else publish(viewer, recipient(actor));
    }
  }

  /** @param {AdminResource} resource */
  admin(resource) {
    this.deliver(null, peer => peer.administration, (peer, actor) => {
      if (actor.role === "admin") event(peer, { type: "change", resource });
    });
  }

  /** @param {string} member */
  connectedLogins(member) {
    /** @type {Set<string>} */
    const hashes = new Set();
    for (const viewer of this.viewers) {
      if (viewer.member === member && viewer.socket.readyState === WebSocket.OPEN) hashes.add(viewer.hash);
    }
    return hashes;
  }

  /** @param {Viewer} peer */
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
    this.deliver(null, item => item.member === peer.member && item.hash !== peer.hash && !!item.devices,
      item => event(item, { type: "change", resource: "logins" }));
  }

  /** @param {string} member @param {boolean} [activated] */
  sessionsChanged(member, activated = false) {
    this.deliver(null, peer => peer.member === member, peer => event(peer, { type: "change", resource: "logins" }));
    this.admin(activated ? "directory" : "audit");
  }

  /** @param {string} member @param {Set<string>} [projects] */
  coverageChanged(member, projects) {
    if (!projects?.size) return;
    /** @type {Set<string>} */
    const watched = new Set();
    for (const peer of this.viewers) if (peer.project && projects.has(peer.project)) watched.add(peer.project);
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
  /** @param {Set<string>} owners @param {JobChange[]} affected */
  changedHomes(owners, affected) {
    /** @type {Set<Viewer>} */
    const homes = new Set();
    if (!this.viewers.size || owners.size + affected.length < 2) return homes;
    /** @type {Map<string, string | null>} */
    const changed = new Map();
    // A contact change is visible to every reader, including a sole author.
    for (const project of owners) changed.set(project, null);
    for (const job of affected) {
      if (job.state === "approval") changed.set(job.project, soleAuthor(changed.get(job.project), job.member));
    }
    if (changed.size < 2) return homes;
    /** @type {Set<string>} */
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
    const targets = new Map(rows.map(row => [label(row.member), optionalLabel(row.project)]));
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

  /** @param {JobChange[]} jobs @param {Set<Viewer>} [refreshedHomes] */
  affected(jobs, refreshedHomes) {
    if (!jobs.length || !this.viewers.size) return;
    refreshedHomes ??= this.changedHomes(new Set(), jobs);
    /** @type {Map<string, Audience & {members: Set<string>}>} */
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
    this.deliver(projectId, peer => !!revoked?.has(peer.member) || granted === peer.member, (peer, actor) => {
      const lost = !!revoked?.has(actor.id);
      if (!lost && !permits(actor.bits, "view")) return;
      if (lost && peer.project === projectId) {
        this.leaveThread(peer);
        peer.project = null;
      }
      event(peer, { type: "access", projectId, revoked: lost });
    });
    this.admin("directory");
  }

  // An authenticated worker's connection changes its online indicator.
  // It neither rotates a credential nor changes the directory revision.
  /** @param {string} projectId */
  workerPresence(projectId) {
    this.metadata(projectId, { admin: false });
    this.admin("workers");
  }

  /** @param {string} projectId @param {{admin?: boolean, refreshedHomes?: Set<Viewer>}} [options] */
  metadata(projectId, { admin = true, refreshedHomes } = {}) {
    this.deliver(projectId, peer => !peer.administration && !refreshedHomes?.has(peer) &&
      (!peer.project || peer.project === projectId), (peer, actor) => {
      if (!permits(actor.bits, "view")) return;
      if (!peer.project) refreshedHomes?.add(peer);
      event(peer, peer.project ? { type: "change", resource: "project", projectId } : { type: "change", resource: "projects" });
    });
    if (admin) this.admin("directory");
  }

  /**
   * @param {string} projectId
   * @param {ChangeResource} resource
   * @param {Audience} [audience]
   * @param {boolean} [admin]
   */
  change(projectId, resource, audience = {}, admin = true) {
    /** @param {Viewer} peer */
    const home = peer => !!audience.review && !!peer.watchId && !peer.project && !peer.administration &&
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
      if (resource === "messages" || resource === "removed") {
        const threadId = audience.thread;
        check(threadId, "unavailable", 503);
        if (resource === "removed" && peer.thread === threadId) this.leaveThread(peer);
        event(peer, { type: "change", resource, projectId, threadId, tasks });
      } else if (resource === "tasks" && audience.addedOnly) {
        event(peer, { type: "change", resource, projectId, addedOnly: true });
      } else event(peer, { type: "change", resource, projectId });
    });
    if (admin) this.admin(resource === "threads" || resource === "files" ? "audit" : "workload");
  }

  // Keep at most one UTF-8 preview per running worker, never per viewer.
  // A final reply is the only generated text persisted to SQLite.
  /** @param {Worker} peer @param {Record<string, unknown>} frame */
  progress(peer, frame) {
    const { turn } = peer;
    check(turn);
    if (turn.stopping !== undefined) return;
    const first = turn.bytes === 0;
    const error = append(turn, frame);
    if (error) {
      const failed = this.store.finish(peer.host, turn.taskId, {
        state: "failed", issue: error === "invalid_progress" ? "invalid_result" : error,
      });
      this.abort(peer, error);
      if (failed) this.notifyViewers(() => this.change(peer.host.id, "messages", turn));
      return;
    }
    if (turn.timer || !this.previewReaders.has(turn.thread)) return;
    turn.timer = setTimeout(() => {
      try { this.flush(peer, turn); }
      catch { peer.socket.close(1011); }
    }, first ? FIRST_PREVIEW_MS : PREVIEW_MS);
  }

  /** @param {Worker} peer @param {Turn} turn */
  flush(peer, turn) {
    if (turn.timer) clearTimeout(turn.timer);
    turn.timer = null;
    if (this.closed || peer.turn !== turn || turn.stopping !== undefined ||
      peer.socket.readyState !== WebSocket.OPEN || this.hosts.get(peer.host.id) !== peer ||
      !this.previewReaders.has(turn.thread)) return;
    if (!this.store.running(peer.host, turn.taskId)) return this.abort(peer, "stopped");
    this.notifyViewers(() => this.publishPreview(peer, turn));
  }

  /** @param {Worker} peer @param {Turn} turn */
  publishPreview(peer, turn) {
    const project = peer.host.id;
    const { publish, order } = previewBatch(project, turn, this.viewers.size === 1);
    this.deliver(project, viewer => viewer.project === project && viewer.thread === turn.thread, (viewer, actor) => {
      if (permits(actor.bits, "view")) publish(viewer);
    }, order);
  }

  /** @param {Worker} peer @param {unknown} frame */
  receive(peer, frame) {
    const { host, socket, turn } = peer;
    if (this.hosts.get(host.id) !== peer) return;
    check(objectValue(frame));
    if (frame.type === "claim") {
      check(claim.is(frame) && peer.offer && frame.taskId === peer.offer);
      peer.offer = null;
      /** @type {import("./jobs").Dispatch} */
      const outcome = {};
      // No await between the final transactional authorization and delivery.
      const payload = this.store.dispatch(host, frame.taskId, outcome);
      if (payload) {
        check(outcome.member, "unavailable", 503);
        const started = { taskId: frame.taskId, thread: payload.threadId, member: outcome.member, bytes: 0 };
        peer.turn = started;
        send(socket, workerEvent, { type: "run", ...payload });
        this.notifyViewers(() => this.change(host.id, "messages", started));
        // This synchronous dispatch has already authorized the current turn.
        // The worker cannot accept another offer until its result settles.
        return;
      }
      send(socket, workerEvent, { type: "skip", taskId: frame.taskId });
      const { changedJob } = outcome;
      if (changedJob) this.notifyViewers(() => this.change(host.id, "tasks", changedJob));
      return this.pump(host.id);
    }
    check(turn && frame.taskId === turn.taskId);
    if (frame.type === "progress") return this.progress(peer, frame);
    check(frame.type === "result");
    /** @type {Settlement["disposition"]} */
    let disposition = "discarded";
    let error = turn.error;
    if (turn.stopping === undefined) {
      const valid = result.is(frame);
      const pending = !!turn.timer;
      if (turn.timer) clearTimeout(turn.timer);
      turn.timer = null;
      if (!valid) error = "invalid_result";
      else if (frame.state === "done" && (!frame.text.trim() || hasTeamCredential(frame.text))) error = "bad_message";
      const changed = this.store.finish(host, turn.taskId,
        valid && !error ? frame : { state: "failed", issue: "invalid_result" });
      if (changed) {
        // An accepted result has just passed the full transactional check.
        // Do not publish the last buffered fragment if that commit failed.
        disposition = error ? "failed" : "committed";
        this.notifyViewers(() => {
          if (pending && !error && frame.state === "done") this.publishPreview(peer, turn);
          this.change(host.id, "messages", turn);
        });
      }
    } else if (error) disposition = "failed";
    retire(turn);
    peer.turn = null;
    send(socket, workerEvent, { type: "settled", taskId: turn.taskId, disposition, error });
    this.pump(host.id);
  }

  /** @param {Worker} peer @param {AbortReason} reason */
  abort(peer, reason) {
    const { turn } = peer;
    check(turn);
    if (turn.stopping !== undefined) return;
    turn.stopping = performance.now();
    if (reason !== "stopped") turn.error = reason;
    retire(turn);
    send(peer.socket, workerEvent, { type: "abort", taskId: turn.taskId, reason });
  }

  /** @param {string} [project] */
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

  /** @param {Worker} peer */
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

  /** @param {Worker} peer */
  detach(peer) {
    retire(peer.turn);
    if (this.closed || this.hosts.get(peer.host.id) !== peer) return;
    this.hosts.delete(peer.host.id);
    if (peer.turn) {
      const { taskId, thread, member } = peer.turn;
      this.interruptions.set(peer.host.id, { host: peer.host, taskId, thread, member });
      this.recoverTurn(peer.host.id);
    }
    this.notifyViewers(() => this.workerPresence(peer.host.id));
  }

  // A temporary SQLite or audit failure can roll back both the worker's
  // result and the disconnect transition. Keep only the IDs needed to retry
  // marking it interrupted. Never re-run the prompt or offer the next one
  // while an unresolved dispatch still occupies the project.
  /** @param {string} project */
  recoverTurn(project) {
    const item = this.interruptions.get(project);
    if (!item) return;
    let changed;
    try {
      changed = this.store.finish(item.host, item.taskId, { state: "interrupted", issue: "worker_disconnected" });
    } catch { return; }
    this.interruptions.delete(project);
    this.notifyViewers(() => {
      if (changed) this.change(project, "messages", item);
      if (this.online(project)) this.workerPresence(project);
    });
  }

  *connections() {
    yield* this.events.clients;
    yield* this.workers.clients;
  }

  ping() {
    // A failed login lookup invalidates the viewer snapshot only. Worker
    // dispatch and results independently recheck their current authority.
    this.notifyViewers(() => this.deliver(null, () => true, peer => event(peer, { type: "pulse" })));

    for (const socket of this.connections()) {
      if (this.awaitingPong.has(socket)) socket.terminate();
      else if (socket.readyState === WebSocket.OPEN) {
        this.awaitingPong.add(socket);
        try { socket.ping(); }
        catch { socket.terminate(); }
      }
    }
  }

  /**
   * Use only for read-only fanout. Failure requires fresh subscriptions,
   * never a retry of the work itself. Keep authorization, writes, worker
   * replies and queue decisions outside this boundary.
   * @param {() => void} notify
   */
  notifyViewers(notify) {
    try { notify(); }
    catch { this.disconnectViewers(); }
  }

  disconnectViewers() {
    this.monitor.resetViewers();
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
    this.previewReaders.clear();
    this.interruptions.clear();
    this.closing = closeAll(() => closeChannel(this.events), () => closeChannel(this.workers));
    return this.closing;
  }
}

module.exports = { TeamLive };
