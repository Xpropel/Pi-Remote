"use strict";
/**
 * Timed/heartbeat scheduling (Wave 1, design D section 3): time-triggered remote messages --
 * one-time (once) and periodic heartbeat (every). Timers belong to the relay: schedules are persisted
 * (per-account schedules.json, tmp+fsync+rename, mode 0600, matching InboxStore/PrefsStore) so they survive
 * restarts. Extensions need zero changes: when due, the relay dispatches a normal prompt command (cid encodes
 * the schedule id and fire number for idempotency via existing cid matching).
 *
 * Semantic rules (sections 3.1/3.4/3.5):
 *  - Enqueue only, never interrupt: delivery always passes streamingBehavior (steer / followUp).
 *  - Delivery failures (command failure / remote_message_failed / queue busy) stop both once and every
 *    (state=failed) and record an inbox error entry (subkind=schedule) so dead sessions do not spam retries.
 *  - Offline: once gets a 15-minute grace period from its original `at`, then expires (missed); every skips
 *    missed ticks without backlog and restarts nextAt at recovery + intervalMs.
 *  - every advances nextAt on schedule (max(now, prevNextAt) + intervalMs), firing only once when behind.
 *  - An explicit earlier expiry is silent. A missed once window records a reminder even after a longer outage.
 *  - Plain text only for now: requests containing images are rejected on creation.
 */
const { cleanCid } = require("./store/codec");
const { UNREGISTERED_DEVICE } = require("./devices");
const { log, fileErrorCode } = require("./util");
const { isRecord } = require("./metadata");
const { ScheduleStore } = require("./scheduleStore");
const {
  SCHEDULE_TICK_MS, SCHEDULE_MIN_INTERVAL_MS, SCHEDULE_DEFAULT_EXPIRE_MS, SCHEDULE_ONCE_GRACE_MS,
  SCHEDULE_RETAIN_MS, SCHEDULE_ROOM_ARMED_MAX, SCHEDULE_ACCOUNT_ARMED_MAX, SCHEDULE_CONFIRM_MS,
  SCHEDULE_TEXT_MAX_BYTES, SCHEDULE_TEXT_PREVIEW_CHARS, SAVE_ERROR, CANCEL_ERROR, DISMISS_ERROR, UNCONFIRMED,
  validateScheduleInput, cleanEntry, wireOf, scheduleCid, parseScheduleCid,
  sameRequest, matchesTarget, awaitingReceipt, markFailed,
  followingRun,
} = require("./scheduleRecord");

/** Fixed inbox error titles: report status only, never message body (matches push-content minimization). */
const INBOX_TITLES = {
  unconfirmed: "Delivery unconfirmed. Check the session before retrying.",
  delivery_failed: "Failed to deliver scheduled message",
  missed: "Scheduled message expired (missed delivery window)",
  ended_delivered: "The timer stopped when the session ended. Pi received the last message.",
  ended_pending: "The session ended. Check the last scheduled message in Pi.",
  session_ended: "Scheduled message canceled (session ended)",
};

/**
 * @import { Entry, Fields, Target, Retirement, InvalidInput } from "./scheduleRecord"
 * @typedef {{entry: Entry} | InvalidInput} CreationResult
 * @import { Alert, InboxStore } from "./inbox"
 * @typedef {Target & {online?: boolean}} Room
 * @typedef {{ok: true, confirmed?: boolean, pending?: boolean, canceled?: boolean} |
 *   {ok: false, unknown?: boolean, error?: string, confirmed?: never, canceled?: never}} Delivery
 * @typedef {(outcome: Delivery, writes?: Set<string> | null) => void} Done
 * @typedef {{entry: Entry, room: Room, fireNo: number}} Due
 * @typedef {keyof typeof INBOX_TITLES} AlertReason
 * @typedef {[Entry, AlertReason]} Notice
 * @typedef {{writes: Set<string>, alerts: Notice[]}} Maintenance
 * @typedef {{cleanup: boolean, items: {entry: Entry, row: Alert}[]}} Recovery
 * @typedef {{paused?: () => boolean, peekRoom?: (id: string) => Room | null | undefined,
 *   restoreRoom?: (entry: Entry) => Room | null | undefined,
 *   replayPending?: (entry: Entry, cid: string) => boolean,
 *   lookupReceipt?: (entry: Entry, cid: string) => import("./receipts").Outcome | null | undefined,
 *   deliver: (room: Room, entry: Entry, fireNo: number, done: (outcome: Delivery) => void) => void,
 *   flushInbox?: () => void, onDirty?: () => void}} Host
 * @typedef {{store: ScheduleStore, inbox?: InboxStore | null, now?: () => number,
 *   tickMs?: number, graceMs?: number, startGraceMs?: number}} Options
 */

/**
 * The engine owns timer state. The host provides room lookup and delivery.
 * A run accepts a single settlement and ignores late callbacks.
 */
const WITHDRAWN_INTENT = Object.freeze({ code: "session_switched", error: "Target session changed; operation was not executed" });
const CREATION_UNKNOWN = "Creation unconfirmed. Check the schedule list before creating another task.";

/** @param {Entry} entry */
function receiptTarget(entry) {
  return { id: entry.roomId, deviceId: entry.deviceId, accountId: entry.accountId };
}

// The relay timestamps receipts before persistence and replay batching.
// Use that clock for the cutoff, and processing time for the next interval.
/** @param {Entry} entry */
function confirmationDeadline(entry) {
  return (entry.lastFiredAt ?? entry.stateAt) + SCHEDULE_CONFIRM_MS;
}

// The timer can stop independently of the last queued message. A failed
// stop has no durable result to restore. If both automatic deadlines passed
// while the relay slept, the first one wins, with expiry winning a tie.
/** @param {Entry} entry @param {number} now */
function previousStop(entry, now) {
  if (entry._cancelPending) return;
  const reason = entry.retireReason;
  if (reason === "canceled" || reason === "session_ended" || reason === "expired" || reason === "max_fires") return reason;
  if (entry.deliveryPending && now >= entry.expireAt && entry.expireAt <= confirmationDeadline(entry)) return "expired";
}

/** @param {Entry} entry @param {number} fireNo @param {number} observedAt */
function lateVerdict(entry, fireNo, observedAt) {
  return entry._unconfirmedFire === fireNo || (entry.state === "armed" && entry.deliveryPending &&
    entry.firedCount === fireNo && observedAt >= confirmationDeadline(entry));
}

// A whole batch has durable markers before the first call to the
// host. Only a run with installed callbacks can have a live receipt.
/** @param {Entry} entry */
function sentRun(entry) {
  const firing = entry._firing;
  return firing?.confirm ? firing : undefined;
}

class ScheduleEngine {
  /** @param {Options} options */
  constructor(options) {
    if (!options?.store) throw new Error("ScheduleEngine requires a ScheduleStore");
    const { store, inbox = null, now, tickMs, graceMs, startGraceMs } = options;
    this.store = store;
    this.inbox = inbox;
    this._now = typeof now === "function" ? now : Date.now;
    this.tickMs = typeof tickMs === "number" && Number.isFinite(tickMs) && tickMs > 0 ? tickMs : SCHEDULE_TICK_MS;
    this.graceMs = typeof graceMs === "number" && Number.isFinite(graceMs) && graceMs >= 0 ? graceMs : SCHEDULE_ONCE_GRACE_MS;
    // Startup grace period: after a relay restart, extensions need time to reconnect and register.
    // Within this window, missing rooms are treated as offline rather than ended.
    this.startGraceMs = typeof startGraceMs === "number" && Number.isFinite(startGraceMs) && startGraceMs >= 0 ? startGraceMs : 60 * 1000;
    /** @type {Host | null} */
    this.host = null;
    /** @type {NodeJS.Timeout | null} */
    this._timer = null;
    /** @type {{done: Done, outcome: Delivery}[]} */
    this._outcomes = [];
    /** @type {NodeJS.Immediate | null} */
    this._flushHandle = null;
    this._startedAt = 0;
  }

  /** @param {Host | null} host */
  bindHost(host) {
    this.host = host || null;
  }

  /** Notify the wiring layer when schedules change (rooms drains dirty rooms and broadcasts schedules update). */
  _changed() {
    if (this.host && typeof this.host.onDirty === "function") {
      try { this.host.onDirty(); } catch {}
    }
  }

  start() {
    if (this._timer) return;
    this._startedAt = this._now();
    // Run an initial reconciliation pass (section 3.4: evaluate persisted nextAt vs now) before starting the interval.
    try { this.tick(); } catch (startupError) { log("schedule startup tick failed:", fileErrorCode(startupError) ?? "unavailable"); }
    this._timer = setInterval(() => {
      try { this.tick(); } catch (tickError) { log("schedule tick failed:", fileErrorCode(tickError) ?? "unavailable"); }
    }, this.tickMs);
    if (typeof this._timer.unref === "function") this._timer.unref();
  }

  stop() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    this._flushOutcomes();
    this.store.retryWrites();
  }

  /* ---------------- Command surface (viewer -> rooms -> engine) ---------------- */

  /** @param {Entry} entry @param {Fields} fields */
  _resolveCreation(entry, fields) {
    if (!this.store.current(entry.accountId) || (entry._uncertainCreation && !this.store.saveUpdate(entry.accountId))) {
      return { code: "result_unknown", error: CREATION_UNKNOWN };
    }
    return sameRequest(entry, fields);
  }

  /** Reconcile a viewer whose original create ack was
   * lost and whose host has since gone offline. Never create a room or
   * schedule here, even if retention expires during the retry.
   * @param {string} accountId @param {unknown} raw @returns {CreationResult | null} */
  priorCreation(accountId, raw, now = this._now()) {
    if (!isRecord(raw)) return null;
    const key = cleanCid(raw.creationKey);
    if (!key) return null;
    const prior = this.store.findCreation(accountId, key, now);
    if (prior && "withdrawn" in prior) return WITHDRAWN_INTENT;
    if (!prior || prior.roomId !== raw.roomId || !prior.deviceId) return null;
    const validated = validateScheduleInput(raw, prior.createdAt);
    return validated.fields ? this._resolveCreation(prior, { ...validated.fields, deviceId: prior.deviceId }) : validated;
  }

  /** Create a schedule: validate, enforce caps, persist. Returns { entry } or { code, error }.
   * @param {string} accountId @param {unknown} raw @returns {CreationResult} */
  create(accountId, raw, now = this._now()) {
    const key = isRecord(raw) ? cleanCid(raw.creationKey) : null;
    const previous = key ? this.store.findCreation(accountId, key, now) : null;
    if (previous && "withdrawn" in previous) return WITHDRAWN_INTENT;
    if (key && this.store.unavailable(accountId)) return { code: "server_error", error: SAVE_ERROR };
    // Relative times and default expiry belong to the first accepted request.
    // A retry can arrive after the original target fired, expired or was canceled.
    const validated = validateScheduleInput(raw, previous?.createdAt ?? now);
    if (!validated.fields) return validated;
    if (typeof accountId !== "string" || !accountId) {
      return { code: "no_room", error: "Session not found" };
    }
    const room = this.host && typeof this.host.peekRoom === "function" ? this.host.peekRoom(validated.fields.roomId) : null;
    if (room && room.accountId !== accountId) {
      return { code: "no_room", error: "Session not found" };
    }
    const fields = { ...validated.fields, deviceId: room ? (room.deviceId || UNREGISTERED_DEVICE) : null };
    if (previous) return this._resolveCreation(previous, fields);
    if (fields.replaces) {
      const held = this.store.get(accountId, fields.replaces);
      if (!held || held.state !== "held" || held.roomId !== fields.roomId || held.deviceId !== fields.deviceId) {
        return { code: "not_found", error: "This schedule is no longer awaiting review." };
      }
    }
    // A held message occupies one slot until dismissed or replaced.
    const replacing = fields.replaces ? 1 : 0;
    if (this.store.armedCount(accountId, validated.fields.roomId, true) - replacing >= SCHEDULE_ROOM_ARMED_MAX) {
      return { code: "queue_locked", error: `This session has reached the scheduled message limit (${SCHEDULE_ROOM_ARMED_MAX})` };
    }
    if (this.store.armedCount(accountId, null, true) - replacing >= SCHEDULE_ACCOUNT_ARMED_MAX) {
      return { code: "queue_locked", error: `Total scheduled message limit reached (${SCHEDULE_ACCOUNT_ARMED_MAX})` };
    }
    const entry = this.store.create(accountId, { ...fields, creationKey: key }, now);
    if (!entry) return { code: "server_error", error: SAVE_ERROR };
    this._changed();
    if (entry._uncertainCreation) return { code: "result_unknown", error: CREATION_UNKNOWN };
    return { entry };
  }

  /**
   * On-demand full-text fetch (the schedules.text command surface): the list
   * wire shape never carries the body, so this is the one path that hands
   * it out — as a payload for the requesting viewer only, never broadcast.
   * Returns { id, roomId, text } or null when the id is unknown.
   * @param {string} accountId @param {unknown} id */
  textOf(accountId, id) {
    const entry = typeof id === "string" ? this.store.get(accountId, id) : null;
    if (!entry) return null;
    return { id: entry.id, roomId: entry.roomId, text: entry.text };
  }

  /** Cancel or retry an uncommitted cancellation. Never confirm a memory-only change.
   * @param {string} accountId @param {unknown} id */
  cancel(accountId, id, now = this._now(), stopTimer = false) {
    const entry = typeof id === "string" ? this.store.get(accountId, id) : null;
    if (!entry || (entry.state !== "armed" && entry.state !== "held" && !entry._cancelPending)) return null;
    // Once the frame was sent, only the host can cancel its queued copy.
    if (sentRun(entry) && !(stopTimer && entry.kind === "every")) return { code: "queue_locked", error: "This run was sent to the host. If still pending, cancel it in the queue." };
    const prior = entry._cancelPending ?? (entry.state === "held" ? "held" : "armed");
    // Future runs stopped on the first attempt. A host receipt may
    // have settled the previous run while storage was unavailable.
    // Retry only the save, preserving that verdict and its run number.
    const saved = entry._cancelPending ? this.store.saveUpdate(accountId) : this._retire(entry, "canceled", now);
    if (!saved) entry._cancelPending = prior;
    this._changed();
    if (saved) return entry;
    return prior === "held"
      ? { code: "schedule_dismiss_failed", error: DISMISS_ERROR }
      : { code: "server_error", error: CANCEL_ERROR };
  }

  /* ---------------- State transitions ---------------- */

  /** @param {Entry} entry @param {Retirement} reason @param {number} now @param {Set<string> | null} [writes] */
  _retire(entry, reason, now, writes = null) {
    const firing = sentRun(entry);
    if (firing) {
      // Stop future runs now. The host may already be working on this
      // one. Persist the expected receipt with the stopped state so a
      // restart never turns it into a new dispatch or a false cancel.
      entry.firedCount = firing.fireNo;
      entry.lastFiredAt = Math.min(firing.at, now);
      entry.deliveryPending = true;
    }
    entry.state = "retired";
    entry.retireReason = reason;
    delete entry.lastError;
    entry._firing = null;
    return this.store.update(entry, now, writes);
  }

  /** @param {Entry} entry @param {number} now @param {unknown} errorText @param {number} [unconfirmedFire] @param {Maintenance | null} [batch] */
  _fail(entry, now, errorText, unconfirmedFire = 0, batch = null) {
    const stopped = unconfirmedFire && entry.deliveryPending && previousStop(entry, now);
    markFailed(entry, errorText, unconfirmedFire);
    if (stopped) entry.retireReason = stopped;
    this.store.update(entry, now, batch?.writes);
    const reason = unconfirmedFire ? "unconfirmed" : "delivery_failed";
    if (batch) batch.alerts.push([entry, reason]);
    else this._inboxErrors([[entry, reason]], now);
  }

  // Each account's table includes the full message bodies. A reconnect
  // or expiry wave can change every row in one synchronous pass. Commit
  // those transitions together before publishing alerts or sending work.
  /** @param {Maintenance} batch @param {number} now */
  _saveMaintenance(batch, now) {
    for (const accountId of batch.writes) this.store.saveUpdate(accountId);
    this._inboxErrors(batch.alerts, now);
  }

  /** @param {Notice[]} alerts @param {number} now */
  _inboxErrors(alerts, now) {
    if (!alerts.length || !this.inbox?.upsertScheduleError) return;
    const rows = alerts.map(([entry, reason]) => ({
      key: `sched:${entry.id}`,
      accountId: entry.accountId,
      roomId: entry.roomId,
      deviceId: entry.deviceId || null,
      title: INBOX_TITLES[reason] || INBOX_TITLES.delivery_failed,
      at: now,
    }));
    if (rows.length > 1 && this.inbox.upsertScheduleErrors) {
      try {
        this.inbox.upsertScheduleErrors(rows, now);
        this.host?.flushInbox?.();
        return;
      } catch { /* isolate a failed account below */ }
    }
    for (const row of rows) {
      try {
        this.inbox.upsertScheduleError(row, now);
        this.host?.flushInbox?.();
      } catch (error) {
        log("failed to write schedule failure to inbox:", row.key, fileErrorCode(error) ?? "unavailable");
      }
    }
  }

  // The schedule and inbox are independent atomic files. Reconcile a
  // partial save only after the durable receipt has been checked. A
  // failed read keeps the work pending until the inbox is available.
  /** @param {Entry[]} entries @param {number} now */
  _restoreAlerts(entries, now) {
    const inbox = this.inbox;
    if (!inbox?.reconcileSchedule) {
      for (const entry of entries) delete entry._restoreAlert;
      return;
    }
    /** @type {Map<string, Recovery>} */
    const groups = new Map();
    for (const entry of entries) {
      /** @type {AlertReason | undefined} */
      let reason;
      if (entry.state === "failed") reason = entry._unconfirmedFire ? "unconfirmed" : "delivery_failed";
      else if (entry.retireReason === "missed") reason = "missed";
      else if (entry.retireReason === "session_ended") reason = this._endedReason(entry);
      let group = groups.get(entry.accountId);
      if (!group) {
        group = { cleanup: inbox.needsScheduleCleanup?.(entry.accountId) ?? true, items: [] };
        groups.set(entry.accountId, group);
      }
      if (!reason && !group.cleanup) {
        delete entry._restoreAlert;
        continue;
      }
      const row = {
        key: `sched:${entry.id}`, roomId: entry.roomId, accountId: entry.accountId,
        deviceId: entry.deviceId || null, title: reason ? INBOX_TITLES[reason] : undefined, at: entry.stateAt,
      };
      group.items.push({ entry, row });
    }
    let ready = false;
    for (const { items: group } of groups.values()) {
      if (!group.length) continue;
      const complete = inbox.reconcileSchedules
        ? inbox.reconcileSchedules(group.map(item => item.row), now)
        : group.every(item => inbox.reconcileSchedule(item.row, now));
      for (const { entry, row } of group) {
        if (!complete) { entry._restoreAlert = true; continue; }
        delete entry._restoreAlert;
        ready = true;
        if (row.title && entry.deviceId && inbox.hasScheduleAlert(entry.accountId, entry.roomId, entry.deviceId) &&
            !this.host?.peekRoom?.(entry.roomId)) this.host?.restoreRoom?.(entry);
      }
    }
    if (ready) this.host?.flushInbox?.();
  }

  /** @param {Entry} entry @returns {AlertReason} */
  _endedReason(entry) {
    if (entry.deliveryPending) return "ended_pending";
    return entry._confirmedFire === entry.firedCount ? "ended_delivered" : "session_ended";
  }

  // Only a precisely identified late verdict can resolve an uncertain run.
  // Reconcile the count but never silently re-arm a stopped recurring timer.
  /** @param {Entry} entry @param {number} fireNo @param {boolean} canceled @param {number} now @param {number} observedAt */
  _settleLate(entry, fireNo, canceled, now, observedAt) {
    const stopped = previousStop(entry, now);
    delete entry.deliveryPending;
    delete entry._unconfirmedFire;
    // A canceled command recovered without a queue acknowledgement
    // has a verdict but must not increment the accepted run count.
    if (canceled) entry._canceledFire = fireNo;
    else {
      entry.firedCount = fireNo;
      entry._confirmedFire = fireNo;
      if (!stopped) entry.lastFiredAt = observedAt;
    }
    const final = entry.kind === "once" || (entry.maxFires && fireNo >= entry.maxFires);
    const resolved = stopped ?? (final ? "max_fires" : "confirmed_late");
    this._retire(entry, canceled ? "canceled" : resolved, now);
    if (entry.retireReason === "session_ended") this._restoreAlerts([entry], now);
    else if (this.inbox?.remove?.(entry.accountId, `sched:${entry.id}`, "resolved", now)) this.host?.flushInbox?.();
    this._changed();
  }

  /** Session ended/reset: retire armed entries for the departing account and computer.
   * @param {string} roomId @param {number} [now] @param {Target | null} [target] */
  retireRoom(roomId, now = this._now(), target = this.host?.peekRoom?.(roomId)) {
    if (!target || target.id !== roomId) return 0;
    const entries = this.store.armedOfRoom(roomId, target);
    if (!entries.length) return 0;
    /** @type {Maintenance} */
    const batch = { writes: new Set(), alerts: [] };
    for (const entry of entries) {
      this._retire(entry, "session_ended", now, batch.writes);
      batch.alerts.push([entry, this._endedReason(entry)]);
    }
    this._saveMaintenance(batch, now);
    this._changed();
    return entries.length;
  }

  /**
   * Delivery failure reported via remote_message_failed (correlated by cid): the command ack may already have
   * succeeded (queued on the extension), so a later injection failure must still halt the schedule (section 3.4).
   * Fails either the in-flight fire or the latest counted fire; stale/unrelated cids are ignored.
   * @param {unknown} cid @param {string} [errorText] @param {number} [now] @param {Target | null} [sourceRoom] */
  noteRemoteFailed(cid, errorText, now = this._now(), sourceRoom = null) {
    const parsed = parseScheduleCid(cid);
    if (!parsed) return false;
    const entry = this.store.findById(parsed.scheduleId, sourceRoom);
    if (!entry) return false;
    if (entry.state !== "armed" && !entry.deliveryPending && entry._unconfirmedFire !== parsed.fireNo) return false;
    if (entry._unconfirmedFire === parsed.fireNo) {
      this._fail(entry, now, errorText || "Message was not injected");
      this._changed();
      return true;
    }
    if (entry._confirmedFire === parsed.fireNo || entry._canceledFire === parsed.fireNo || (sentRun(entry)?.fireNo ?? entry.firedCount) !== parsed.fireNo) return false;
    this._fail(entry, now, errorText || "Message was not injected");
    this._changed();
    return true;
  }

  // An extension can finish processing its queue without evidence
  // linking a Pi user event to this request. Hold future runs immediately.
  // The only valid correction is a later verdict for the same firing.
  /** @param {unknown} cid @param {number} [now] @param {Target | null} [sourceRoom] */
  noteRemoteUnknown(cid, now = this._now(), sourceRoom = null) {
    const parsed = parseScheduleCid(cid);
    if (!parsed) return false;
    const entry = this.store.findById(parsed.scheduleId, sourceRoom);
    if (!entry) return false;
    const pending = sentRun(entry)?.fireNo ?? (entry.deliveryPending ? entry.firedCount : 0);
    if (!pending || pending !== parsed.fireNo || entry._confirmedFire === pending ||
        entry._canceledFire === pending || entry._unconfirmedFire === pending) return false;
    this._fail(entry, now, UNCONFIRMED, pending);
    this._changed();
    return true;
  }

  /** Canceling an individual queued run is distinct from stopping a timer.
   * An on-time cancellation keeps future intervals armed. Never undo a confirmed run.
   * @param {unknown} cid @param {number} [now] @param {Target | null} [sourceRoom] @param {number} [observedAt] */
  noteRemoteCanceled(cid, now = this._now(), sourceRoom = null, observedAt = now) {
    const parsed = parseScheduleCid(cid);
    if (!parsed) return false;
    const entry = this.store.findById(parsed.scheduleId, sourceRoom);
    if (!entry) return false;
    if (lateVerdict(entry, parsed.fireNo, observedAt)) {
      this._settleLate(entry, parsed.fireNo, true, now, observedAt);
      return true;
    }
    const firing = sentRun(entry);
    if (firing?.fireNo === parsed.fireNo) {
      firing.cancel();
      return true;
    }
    if (!entry.deliveryPending || entry.firedCount !== parsed.fireNo) return false;
    entry._canceledFire = parsed.fireNo;
    if (entry.state === "armed") {
      this._resumeInterval(entry, now);
    } else {
      delete entry.deliveryPending;
      const ended = entry.retireReason === "session_ended";
      this._retire(entry, "canceled", now);
      if (ended) this._restoreAlerts([entry], now);
    }
    this._changed();
    return true;
  }

  /** Skip intervals missed while the previous prompt waited in the host queue.
   * A final or manually stopped timer must stay stopped after a late verdict.
   * @param {Entry} entry @param {number} now */
  _resumeInterval(entry, now) {
    delete entry.deliveryPending;
    if (entry.state === "armed" && now >= entry.expireAt) {
      this._retire(entry, entry._canceledFire === entry.firedCount ? "canceled" : "expired", now);
      return;
    }
    if (entry.state === "armed" && entry.kind === "every" && entry.nextAt <= now) {
      entry.nextAt = followingRun(entry, now);
    }
    this.store.update(entry, now);
    if (entry.retireReason === "session_ended") this._restoreAlerts([entry], now);
  }

  /** The extension may confirm injection before the prompt command returns.
   * @param {unknown} cid @param {number} [now] @param {Target | null} [sourceRoom] @param {number} [observedAt] */
  noteRemoteDelivered(cid, now = this._now(), sourceRoom = null, observedAt = now) {
    const parsed = parseScheduleCid(cid);
    if (!parsed) return;
    const entry = this.store.findById(parsed.scheduleId, sourceRoom);
    if (!entry) return;
    if (lateVerdict(entry, parsed.fireNo, observedAt)) {
      this._settleLate(entry, parsed.fireNo, false, now, observedAt);
      return;
    }
    // A real injection is stronger than a pending command reply. Commit now:
    // a restart between the two frames must not report this run as interrupted.
    const firing = sentRun(entry);
    if (firing?.fireNo === parsed.fireNo) {
      firing.confirm();
      return;
    }
    if ((entry.deliveryPending || entry.state === "armed") &&
        entry.firedCount === parsed.fireNo && entry._confirmedFire !== parsed.fireNo && entry._canceledFire !== parsed.fireNo) {
      entry._confirmedFire = parsed.fireNo;
      this._resumeInterval(entry, now);
      this._changed();
    }
  }

  // The terminal receipt and the schedule update are separate atomic
  // writes. A process exit between them may leave the latter behind.
  // Only reconcile the exact run and binding, never dispatch to find out.
  /** @param {Entry} entry @param {number} now */
  _recoverReceipt(entry, now) {
    const fireNo = entry._unconfirmedFire || (entry.deliveryPending ? entry.firedCount : 0);
    const retryUntil = entry._checkReceiptUntil;
    delete entry._checkReceiptUntil;
    if (!fireNo || !this.host?.lookupReceipt) return;
    const cid = scheduleCid(entry, fireNo);
    const receipt = this.host.lookupReceipt(entry, cid);
    if (receipt === undefined) {
      if (retryUntil && now < retryUntil) entry._checkReceiptUntil = retryUntil;
      return;
    }
    if (!receipt || receipt.at < entry.createdAt) return;
    const target = receiptTarget(entry);
    if (receipt.disposition === "unknown") {
      this.noteRemoteUnknown(cid, now, target);
      return;
    }
    if (receipt.disposition === "delivered") this.noteRemoteDelivered(cid, now, target, receipt.at);
    else if (receipt.disposition === "canceled") this.noteRemoteCanceled(cid, now, target, receipt.at);
    else this.noteRemoteFailed(cid, "Message was not injected", now, target);
  }

  /* ---------------- tick and delivery ---------------- */

  tick(now = this._now()) {
    const host = this.host;
    if (!host) return;
    this._flushOutcomes();
    /** @type {Map<string, Due[]>} */
    const due = new Map();
    if (this.host !== host || host.paused?.()) return;
    this.store.expireRetained(now);
    this.store.retryWrites();
    /** @type {Maintenance} */
    const batch = { writes: new Set(), alerts: [] };
    try {
      this._collectDue(now, due, batch);
    } finally {
      // A later room lookup can fail. Keep earlier changes durable.
      this._saveMaintenance(batch, now);
    }
    for (const group of due.values()) {
      if (this.host !== host) break;
      this.store.dispatchGroup(group, now, run => this._ready(host, run),
        run => this._fire(host, run, group.length > 1));
    }
    this._changed();
  }

  /** @param {number} now @param {Map<string, Due[]>} due @param {Maintenance} batch */
  _collectDue(now, due, batch) {
    if (!this.host) return;
    const work = this.store.armedEntries(true, true);
    /** @type {Entry[] | undefined} */
    let alerts;
    for (const entry of work) {
      if (entry.state === "held") continue;
      if (entry._checkReceiptUntil) this._recoverReceipt(entry, now);
      if (entry._restoreAlert) (alerts ??= []).push(entry);
    }
    if (alerts) this._restoreAlerts(alerts, now);
    for (const entry of work) {
      if (entry.state === "held") {
        if (entry.deviceId && !this.host.peekRoom?.(entry.roomId)) this.host.restoreRoom?.(entry);
        continue;
      }
      if (entry.deviceId && awaitingReceipt(entry) && !this.host.peekRoom?.(entry.roomId)) this.host.restoreRoom?.(entry);
      if (entry.deliveryPending) {
        const deadline = confirmationDeadline(entry);
        if (entry.state === "armed" && now >= entry.expireAt && entry.expireAt <= deadline) {
          this._retire(entry, "expired", now, batch.writes);
        }
        if (now >= deadline) {
          // Never fire while a recovery read or buffered replay is outstanding.
          // An on-time receipt may already exist. Only the bounded startup
          // retry window or a pending batch may defer this timeout.
          if (entry.state === "armed" && (entry._checkReceiptUntil ||
              this.host.replayPending?.(entry, scheduleCid(entry, entry.firedCount)))) continue;
          this._fail(entry, now, UNCONFIRMED, entry.firedCount, batch);
        }
        continue;
      }
      if (entry.state !== "armed" || entry._firing) continue;
      // A sleeping relay can wake after both deadlines. Whichever
      // deadline came first must have the same result as a timely tick.
      // Explicit expiration wins an exact tie (the grace end is inclusive).
      if (entry.kind === "once" && entry.at + this.graceMs < entry.expireAt && now > entry.at + this.graceMs) {
        if (entry.deviceId && !this.host.peekRoom?.(entry.roomId)) this.host.restoreRoom?.(entry);
        this._retire(entry, "missed", now, batch.writes);
        batch.alerts.push([entry, "missed"]);
        continue;
      }
      if (now >= entry.expireAt) {
        this._retire(entry, "expired", now, batch.writes);
        continue;
      }
      let room = typeof this.host.peekRoom === "function" ? this.host.peekRoom(entry.roomId) : null;
      if (!room && entry.deviceId) room = this.host.restoreRoom?.(entry);
      // Lack of a live registration says nothing about whether a bound
      // session still exists. Only old entries with no recorded target
      // need the legacy startup deadline.
      if (!room && !entry.deviceId && now - this._startedAt >= this.startGraceMs) {
        this._retire(entry, "session_ended", now, batch.writes);
        batch.alerts.push([entry, "session_ended"]);
        continue;
      }
      if (!room || !room.online) {
        if (entry.kind === "every" && entry.nextAt <= now) {
          entry._missedOffline = true; // In-memory flag only: restart rhythm on recovery (section 3.5)
        }
        continue;
      }
      if (entry.kind === "every" && entry._missedOffline) {
        // Do not replay missed offline ticks: restart interval from recovery time.
        entry._missedOffline = false;
        entry.nextAt = followingRun(entry, now);
        this.store.update(entry, now, batch.writes);
        continue;
      }
      if (entry.nextAt > now) continue;
      if (!matchesTarget(entry, room)) {
        this._fail(entry, now, "The scheduled session changed devices. Recreate the schedule on the intended device.", 0, batch);
        continue;
      }
      const run = { entry, room, fireNo: entry.firedCount + 1 };
      const group = due.get(entry.accountId);
      if (group) group.push(run);
      else due.set(entry.accountId, [run]);
    }
  }

  /** Host acknowledgements from the same poll cycle can share a save.
   * Final receipt events and user cancellations still apply immediately.
   * Flush synchronously before shutdown and before evaluating another tick. */
  _flushOutcomes() {
    if (this._flushHandle) clearImmediate(this._flushHandle);
    this._flushHandle = null;
    if (!this._outcomes.length) return;
    /** @type {Set<string>} */
    const writes = new Set();
    const pending = this._outcomes;
    this._outcomes = [];
    try {
      for (const { done, outcome } of pending) done(outcome, writes);
    } finally {
      for (const accountId of writes) this.store.saveUpdate(accountId);
    }
  }

  // A synchronous callback can close a room or change its binding
  // between collection and delivery. Leave unspent work to the next
  // normal tick, including the original offline and expiry rules.
  /** @param {Host} host @param {Due} run */
  _ready(host, run) {
    const { entry } = run;
    let current;
    try {
      if (host !== this.host || host.paused?.()) return false;
      current = host.peekRoom ? host.peekRoom(entry.roomId) : run.room;
    } catch (error) {
      // A lookup failure for one target does not invalidate the batch.
      log("schedule target unavailable:", fileErrorCode(error) ?? "lookup failed");
      return false;
    }
    if (!current?.online) {
      if (entry.kind === "every") entry._missedOffline = true;
      return false;
    }
    if (!matchesTarget(entry, current)) return false;
    run.room = current;
    return true;
  }

  /** @param {Host} host @param {Due} run @param {boolean} grouped */
  _fire(host, { entry, room, fireNo }, grouped) {
    if (entry._firing?.fireNo !== fireNo || entry.state !== "armed") return;
    const prevNextAt = entry.nextAt;
    let settled = false;
    /** @type {Done} */
    const done = (outcome, writes = null) => {
      if (settled) return;
      settled = true;
      // Token guard: settle each firing at most once (first of ack/timeout/remote failure wins).
      if (!entry._firing || entry._firing.fireNo !== fireNo) {
        // A user stop or session end can win the race against the host
        // reply. It closes the timer, not the separate delivery record.
        if (entry.state !== "retired" || !entry.deliveryPending || entry.firedCount !== fireNo ||
            this.store.get(entry.accountId, entry.id) !== entry) return;
        const cid = scheduleCid(entry, fireNo);
        const target = receiptTarget(entry);
        if (outcome?.confirmed) this.noteRemoteDelivered(cid, this._now(), target);
        else if (outcome?.canceled) this.noteRemoteCanceled(cid, this._now(), target);
        else if (!outcome?.ok && !outcome?.unknown) this.noteRemoteFailed(cid, outcome?.error, this._now(), target);
        return;
      }
      entry._firing = null;
      const settledAt = this._now();
      if (entry.state !== "armed") return; // Canceled/retired while in flight: ignore late result
      if (outcome?.ok) {
        if (outcome.confirmed) entry._confirmedFire = fireNo;
        if (outcome.canceled) entry._canceledFire = fireNo;
        // A queued or started acknowledgement is not proof of injection.
        // Hold at most one outstanding prompt per timer, including non-final runs.
        if (outcome.pending) entry.deliveryPending = true;
        entry.firedCount = fireNo;
        entry.lastFiredAt = settledAt;
        delete entry.lastError;
        if (entry.kind === "once" || (entry.maxFires && entry.firedCount >= entry.maxFires)) {
          this._retire(entry, outcome.canceled ? "canceled" : "max_fires", settledAt, writes);
        } else {
          // Advance on schedule: max(settledAt, prevNextAt) + intervalMs avoids drift and burst catch-up.
          entry.nextAt = followingRun(entry, Math.max(settledAt, prevNextAt));
          this.store.update(entry, settledAt, writes);
        }
      } else {
        this._fail(entry, settledAt, outcome?.error || "Delivery failed", outcome?.unknown ? fireNo : 0);
      }
      this._changed();
    };
    entry._firing = {
      ...entry._firing,
      cancel: () => done({ ok: true, canceled: true }),
      confirm: () => done({ ok: true, confirmed: true }),
    };
    try {
      host.deliver(room, entry, fireNo, outcome => {
        if (!grouped || !this._timer || !outcome?.ok || settled) return done(outcome);
        this._outcomes.push({ done, outcome });
        if (!this._flushHandle) this._flushHandle = setImmediate(() => this._flushOutcomes());
      });
    } catch (deliverError) {
      done({ ok: false, error: deliverError instanceof Error && deliverError.message ? deliverError.message : "Delivery failed" });
    }
  }
}

module.exports = {
  ScheduleStore,
  ScheduleEngine,
  validateScheduleInput,
  cleanEntry,
  wireOf,
  scheduleCid,
  parseScheduleCid,
  INBOX_TITLES,
  SCHEDULE_TICK_MS,
  SCHEDULE_MIN_INTERVAL_MS,
  SCHEDULE_DEFAULT_EXPIRE_MS,
  SCHEDULE_ONCE_GRACE_MS,
  SCHEDULE_RETAIN_MS,
  SCHEDULE_ROOM_ARMED_MAX,
  SCHEDULE_ACCOUNT_ARMED_MAX,
  SCHEDULE_TEXT_MAX_BYTES,
  SCHEDULE_TEXT_PREVIEW_CHARS,
};
