"use strict";
const { randomBytes } = require("node:crypto");
const { hasCap, send } = require("./wire");

// An attach scan remembers a successfully transmitted row. A rejected
// write at the relay would otherwise stay missing until that file changes.
// Ask the authenticated producer to observe its current library again.
// Keep one request per socket, never old names, paths, previews or deletes.
function manifestRecovery(socket, config) {
  let pending;
  let timer;
  function cancel() {
    clearTimeout(timer);
    pending = timer = undefined;
  }
  function schedule() {
    if (timer || !pending) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!pending || socket.readyState !== 1) return cancel();
      const job = pending;
      job.resyncId ||= randomBytes(16).toString("hex");
      job.wait = Math.min(60000, job.wait * 2);
      send(socket, { type: "session_resync", deviceId: job.deviceId, resyncId: job.resyncId }, config);
      schedule();
    }, pending.wait);
    timer.unref();
  }
  return {
    failed(deviceId) {
      if (!hasCap(socket, "session.resync") || socket.readyState !== 1) return;
      if (pending?.deviceId !== deviceId) {
        cancel();
        pending = { deviceId, wait: 2000 };
      }
      // A failed earlier page invalidates the entire scan. Success on its
      // last page cannot acknowledge this newly requested refresh.
      pending.resyncId = undefined;
      schedule();
    },
    published(frame) {
      if (pending?.resyncId && frame.full === true && frame.deviceId === pending.deviceId &&
          frame.resyncId === pending.resyncId) cancel();
    },
    cancel,
  };
}

module.exports = { manifestRecovery };
