"use strict";
// Only commands addressed to a room can cross its pending send. Ordering
// is per room. Heartbeats, device diagnostics and other rooms stay independent.
const { send, ackFrame } = require("./wire");
const { commandTimeoutMs, MESSAGE_COMMANDS } = require("./commands");
const { log } = require("./util");
const { errors } = require("./protocol.json");

// The web channel waits 10s for its initial acceptance. Keep one second
// for the reply. Command execution time starts separately after dispatch.
const MAX_STORAGE_WAIT_MS = 9000;

class MessageDispatch {
  constructor(rooms, config, store) {
    this.store = store;
    this.rooms = rooms;
    this.config = config;
    this.active = new Map();
    this.count = 0;
    this.bytes = 0;
    const maxPayload = Number(config && config.maxPayloadBytes);
    this.maxBytes = Math.max(8 * 1024 * 1024, Number.isFinite(maxPayload) && maxPayload > 0 ? maxPayload : 0);
  }

  handle(socket, frame, bytes, route) {
    const command = frame.type === "command" && !String(frame.deviceId ?? "").trim();
    if (!socket._state.authed || !frame.room || !command) {
      return route(frame);
    }
    const id = String(frame.room);
    const previous = this.active.get(id);
    const writes = MESSAGE_COMMANDS.has(String(frame.command)) && frame.args?.cid;
    if (!previous && !writes) return route(frame);
    const room = this.rooms.peek(id);
    if (!room) return route(frame);
    if (this.count >= 512 || previous?.jobs.length >= 128 || this.bytes + bytes > this.maxBytes) {
      this.reject(socket, frame, "busy", "The relay is waiting for storage. Try again later.");
      return;
    }
    const wait = Math.min(MAX_STORAGE_WAIT_MS, commandTimeoutMs(frame.command, frame.args));
    const item = {
      socket, frame, bytes, route, room, local: room.local, instance: room.instance, hostRevision: room.hostRevision,
      account: room.accountId, device: room.deviceId, epoch: room.epoch, generation: room.generation,
      policy: this.config.cryptoPlaintextRooms, sharing: this.store.encInfo(room.id),
      deadline: performance.now() + wait, expired: false,
    };
    item.timer = setTimeout(() => this.expire(item), wait);
    item.timer.unref();
    this.count++;
    this.bytes += bytes;
    if (previous) {
      previous.jobs.push(item);
      return;
    }
    const lane = { jobs: [item] };
    this.active.set(id, lane);
    lane.done = this.run(id, lane);
  }

  reject(socket, frame, code, error) {
    send(socket, ackFrame(frame.id, false, { room: frame.room, code, error }), this.config);
  }

  release(item) {
    clearTimeout(item.timer);
    this.bytes -= item.bytes;
    this.count--;
  }

  expire(item) {
    if (item.expired) return;
    item.expired = true;
    const { socket, frame } = item;
    const jobs = this.active.get(String(frame.room))?.jobs;
    const index = jobs?.indexOf(item);
    // An ongoing flush must still settle (including during shutdown).
    // Unstarted jobs can release their socket and payload immediately.
    if (index > 0) {
      jobs.splice(index, 1);
      this.release(item);
    }
    if (socket.readyState !== 1 || this.rooms.shuttingDown) return;
    if (frame.lookupOnly === true) {
      this.reject(socket, frame, "result_unknown", "The previous result is unavailable. Check the session before retrying.");
    } else this.reject(socket, frame, "queue_timeout", errors.queue_timeout.message);
  }

  disconnect(socket) {
    for (const { jobs } of this.active.values()) {
      for (let i = jobs.length - 1; i > 0; i--) {
        if (jobs[i].socket === socket) this.release(jobs.splice(i, 1)[0]);
      }
    }
  }

  current(item) {
    const { socket, frame, room } = item;
    if (item.expired || this.rooms.shuttingDown || socket.readyState !== 1 || !socket._state.authed) return false;
    const sharing = this.store.encInfo(room.id);
    // The same socket can leave this room and reclaim it before the
    // journal finishes, even with identical instance and epoch fields.
    if (this.rooms.peek(room.id) !== room || room.local !== item.local || room.instance !== item.instance ||
        room.hostRevision !== item.hostRevision ||
        room.deviceId !== item.device || room.accountId !== item.account || room.epoch !== item.epoch ||
        room.generation !== item.generation || item.policy !== this.config.cryptoPlaintextRooms ||
        sharing?.enc !== item.sharing?.enc || sharing?.ackFp !== item.sharing?.ackFp ||
        sharing?.rckWrap !== item.sharing?.rckWrap || this.rooms.cleanup?.holdsRoom(room.id)) {
      this.reject(socket, frame, "session_switched", "Target session changed; operation was not executed");
      return false;
    }
    if (performance.now() >= item.deadline) {
      this.expire(item);
      return false;
    }
    return true;
  }

  async run(id, lane) {
    while (lane.jobs.length) {
      const job = lane.jobs[0];
      const { frame, socket } = job;
      try {
        if (!this.current(job)) continue;
        // Validation, deduplication and fast commands remain synchronous.
        const plan = job.route(frame);
        if (!plan?.handoff) continue;
        const { handoff, dispatch } = plan;
        if (!await handoff.ready) {
          if (!job.expired) this.reject(socket, frame, "busy", "The relay could not save a delivery record. Check the relay storage before retrying.");
          continue;
        }
        if (!this.current(job)) {
          handoff.onResult({ ok: false, code: "offline" });
          // Only this branch knows the reservation finished and dispatch()
          // was never called. A missing result after dispatch proves nothing.
          if (plan.viewerLeft && socket.readyState !== 1 && !job.expired && !this.rooms.shuttingDown &&
              performance.now() < job.deadline && handoff.current()) {
            plan.viewerLeft(job);
          }
          continue;
        }
        if (!handoff.current()) {
          this.reject(socket, frame, "result_unknown", "Could not verify previous deliveries. Check the session before retrying.");
          continue;
        }
        dispatch();
      } catch (error) {
        log("message dispatch failed:", error.code || "internal");
        if (!job.expired) this.reject(socket, frame, "server_error", "Server error while processing message");
      } finally {
        this.release(job);
        lane.jobs.shift();
      }
    }
    this.active.delete(id);
  }

  drain() {
    return Promise.all(Array.from(this.active.values(), lane => lane.done));
  }
}

module.exports = { MessageDispatch };
