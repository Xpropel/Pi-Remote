"use strict";
/**
 * Out-of-page notification orchestrator (R2-2 / P2-4b): independent relay egress complementing
 * in-page notices (pushNotice / Toast / sound) -- delivers completion, error, and awaiting-input
 * events via webhook (ntfy-compatible) when the page is closed, evicted, or the phone is locked.
 *
 * Pipeline: event normalization -> deduplication -> preference check -> channel dispatch.
 *  - Normalization: turns settle on agent_settled (the relay's authoritative settlement signal);
 *    outcome comes from the last terminal assistant message before settlement (stopReason === "error"
 *    or errorMessage means turn_error, matching UI finishTurn); dialogs fire on dialog_open.
 *  - Deduplication: one notification per settled turn (cleared when new turn activity starts);
 *    one per dialogId (released on dialog_close so replays never duplicate).
 *  - Preference fields (fixed; P4-1 preferences UI must bind to these exact fields):
 *      notifyWebhookUrl  webhook target URL (env PI_REMOTE_NOTIFY_WEBHOOK_URL overrides);
 *                        empty disables the channel with zero behavior change. The URL itself is a
 *                        credential (contains the ntfy topic): store only in server config/env, never in the repo.
 *      notifyEvents      { turn_done, turn_error, dialog_waiting } individual switches,
 *                        all false by default; must be explicitly true to send.
 *  - Delivery failures log one line (without the URL), do not retry, and never block the event stream.
 */

const EVENT_KINDS = ["turn_done", "turn_error", "dialog_waiting"];

/** Sanitize preference matrix: accepts only the three event keys and boolean true. Returns a new object. */
function sanitizeNotifyEvents(value) {
  const out = { turn_done: false, turn_error: false, dialog_waiting: false };
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const kind of EVENT_KINDS) out[kind] = value[kind] === true;
  return out;
}

/* ---------------- Presentation (title / message / priority / tags) ---------------- */

const KIND_PRESENTATION = {
  turn_done: { title: "Pi-Remote · Turn Complete", priority: 3, tags: ["white_check_mark"] },
  turn_error: { title: "Pi-Remote · Turn Error", priority: 4, tags: ["x"] },
  dialog_waiting: { title: "Pi-Remote · Action Required", priority: 5, tags: ["hourglass_flowing_sand"] },
};

const DIALOG_KIND_LABELS = { select: "selection", confirm: "confirmation", input: "input", editor: "editor" };

function roomDisplayName(room) {
  const label = room && typeof room.label === "string" ? room.label.trim() : "";
  if (label) return label.slice(0, 80);
  const id = room && typeof room.id === "string" ? room.id : "";
  return id ? id.slice(0, 80) : "Unknown session";
}

function buildEvent(kind, room, dialogInfo = {}, now = Date.now()) {
  const presentation = KIND_PRESENTATION[kind];
  const roomName = roomDisplayName(room);
  let message;
  if (kind === "turn_done") message = `Session "${roomName}" finished its turn.`;
  else if (kind === "turn_error") message = `Session "${roomName}" stopped with an error.`;
  else {
    const kindLabel = DIALOG_KIND_LABELS[dialogInfo.dialogKind] || "dialog";
    // Copy split (R2-1 follow-up): observation-only dialogs require returning to the host,
    // while answerable=true switches to the direct-answer wording once R2-1 engages.
    message = dialogInfo.answerable
      ? `Session "${roomName}" has a ${kindLabel} prompt waiting. Open Pi-Remote to respond.`
      : `Session "${roomName}" opened a ${kindLabel} prompt waiting for your attention.`;
  }
  return {
    kind,
    roomId: room && typeof room.id === "string" ? room.id : "",
    title: presentation.title,
    message,
    priority: presentation.priority,
    tags: [...presentation.tags],
    at: now,
  };
}

/* ---------------- webhook channel ----------------
 * Sending mode (C-1, ntfy official JSON publish semantics): JSON publishing must POST to the
 * server root URL with `topic` in the JSON body; POSTing JSON directly to the topic URL causes
 * ntfy to treat the body as plain text and drop title/priority/tags. Config keeps the same
 * https://ntfy.sh/<topic> or <base>/<prefix>/<topic> URL shape; parseNotifyTarget splits the
 * last path segment into `topic` and uses the base URL as the endpoint, adding kind/room/at for
 * generic webhook consumers (ignored by ntfy). (The alternative "topic URL + plain-text body +
 * Title/Priority headers" was skipped because Node fetch validates header values as ByteString
 * and rejects non-ASCII titles.) URLs without a topic segment are treated as unconfigured and
 * logged once without printing the URL. send never throws and never logs the URL (it is a credential). */
function parseNotifyTarget(rawUrl) {
  const target = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!target) return null;
  let parsedUrl;
  try { parsedUrl = new URL(target); } catch { return null; }
  const segments = parsedUrl.pathname.split("/").filter(Boolean);
  if (!segments.length) return null;
  const topic = segments[segments.length - 1];
  parsedUrl.pathname = "/" + segments.slice(0, -1).join("/");
  parsedUrl.search = "";
  parsedUrl.hash = "";
  return { endpoint: parsedUrl.toString(), topic };
}

function createWebhookChannel({ url, fetchImpl, timeoutMs = 5000, log } = {}) {
  const target = parseNotifyTarget(url);
  const fetchImplementation = fetchImpl || (typeof fetch === "function" ? fetch : null);
  if (typeof url === "string" && url.trim() && !target && log) {
    log("out-of-page notifications: webhook URL is missing a topic segment (expected <base>/<topic>); channel disabled");
  }
  return {
    name: "webhook",
    configured: !!target && !!fetchImplementation,
    async send(event) {
      if (!target || !fetchImplementation) return false;
      const body = JSON.stringify({
        topic: target.topic,
        title: event.title,
        message: event.message,
        priority: event.priority,
        tags: event.tags,
        kind: event.kind,
        room: event.roomId,
        at: event.at,
      });
      try {
        const response = await fetchImplementation(target.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response && response.ok === false) {
          if (log) log(`out-of-page notification failed: webhook ${event.kind} HTTP ${response.status}`);
          return false;
        }
        return true;
      } catch (sendError) {
        const reason = (sendError && sendError.cause && sendError.cause.code) || (sendError && sendError.name) || "network error";
        if (log) log(`out-of-page notification failed: webhook ${event.kind} ${reason}`);
        return false;
      }
    },
  };
}

/* ---------------- Orchestrator ---------------- */

const DIALOG_DEDUPE_TTL_MS = 30 * 60 * 1000;
const MAX_DIALOG_KEYS_PER_ROOM = 64;
const MAX_ROOM_STATES = 1000;
// Assistant terminal-state rule shared with the UI: stopReason present and not intermediate (toolUse / pending / deferred).
// A matching copy lives in observeRoomTurnEvent in relay/rooms.js (summary channel); equivalence is enforced by
// test/notify.test.js, so update both places together (round 3 review A-3).
const NON_TERMINAL_STOP_REASONS = new Set(["toolUse", "pending", "deferred"]);
// These events start a new turn of activity, clearing the prior notified flag and outcome.
const TURN_ACTIVITY_TYPES = new Set(["agent_start", "turn_start", "message_start", "before_agent_start"]);
// Stop flags (turn_stopped / stopped:true / assistant aborted) clear only on a new run so trailing turns after stop do not re-trigger.
const RUN_START_TYPES = new Set(["agent_start", "before_agent_start"]);

function createNotifier(config, dependencies = {}) {
  const log = typeof dependencies.log === "function" ? dependencies.log : () => {};
  const now = typeof dependencies.now === "function" ? dependencies.now : Date.now;
  const eventPreferences = sanitizeNotifyEvents(config && config.notifyEvents);
  const channel = createWebhookChannel({
    url: config && config.notifyWebhookUrl,
    fetchImpl: dependencies.fetchImpl,
    timeoutMs: dependencies.timeoutMs,
    log,
  });
  const enabled = channel.configured;
  if (enabled) {
    const enabledKinds = EVENT_KINDS.filter((kind) => eventPreferences[kind]);
    log(enabledKinds.length
      ? `out-of-page notifications enabled: webhook channel, events ${enabledKinds.join(" / ")}`
      : "out-of-page notifications: webhook configured, but all event switches are off; nothing will be sent");
  }

  // roomId -> { lastOutcome: "ok" | "error" | null, settledNotified: bool,
  //             sawMessage: bool (whether any message_end was observed this turn), stopped: bool (stopped by user),
  //             dialogs: Map<key, expiresAt> }
  const roomStates = new Map();

  function stateFor(roomId) {
    let roomState = roomStates.get(roomId);
    if (!roomState) {
      roomState = { lastOutcome: null, settledNotified: false, sawMessage: false, stopped: false, dialogs: new Map() };
      roomStates.set(roomId, roomState);
      if (roomStates.size > MAX_ROOM_STATES) {
        // Room state is short-lived dedupe/outcome memory; evict the oldest entry when full.
        roomStates.delete(roomStates.keys().next().value);
      }
    }
    return roomState;
  }

  function dispatch(kind, room, dialogInfo) {
    if (!enabled || !eventPreferences[kind]) return false;
    const event = buildEvent(kind, room, dialogInfo, now());
    // Fire-and-forget: send already catches and logs; guard again against future channel changes.
    Promise.resolve(channel.send(event)).catch(() => {});
    return true;
  }

  /**
   * Observe host events (side-car call at local.js event exit). Synchronous and fast;
   * never throws (C-4: wrapped here and again by the caller).
   */
  function observe(room, event) {
    try {
      observeEvent(room, event);
    } catch {
      // Notifications are side-channel: swallow any error (including throwing getters) so the event path never breaks.
    }
  }

  function observeEvent(room, event) {
    if (!enabled || !room || !event || typeof event !== "object") return;
    const type = typeof event.type === "string" ? event.type : "";
    const roomId = typeof room.id === "string" ? room.id : "";
    if (!roomId) return;
    const roomState = stateFor(roomId);

    if (type === "turn_stopped" || event.stopped === true) roomState.stopped = true;
    else if (RUN_START_TYPES.has(type)) roomState.stopped = false;
    if (TURN_ACTIVITY_TYPES.has(type)) {
      roomState.settledNotified = false;
      roomState.lastOutcome = null;
      roomState.sawMessage = false;
      return;
    }
    if (type === "message_end") {
      roomState.sawMessage = true;
      const assistantMessage = event.message;
      if (assistantMessage && typeof assistantMessage === "object" && assistantMessage.role === "assistant") {
        const stopReason = typeof assistantMessage.stopReason === "string" ? assistantMessage.stopReason : "";
        if (stopReason && !NON_TERMINAL_STOP_REASONS.has(stopReason)) {
          // Track aborted separately (C-2): a user interrupt is neither done nor error, so suppress
          // notification instead of alerting "turn complete" right after stopping.
          roomState.lastOutcome = stopReason === "aborted" ? "aborted" : (stopReason === "error" || !!assistantMessage.errorMessage ? "error" : "ok");
          if (stopReason === "aborted") roomState.stopped = true;
        }
      }
      return;
    }
    if (type === "agent_settled") {
      if (roomState.settledNotified) return;
      roomState.settledNotified = true;
      const outcome = roomState.lastOutcome;
      roomState.lastOutcome = null;
      if (outcome === "aborted" || roomState.stopped) return; // C-2: suppress notifications for interrupted/stopped turns
      // low-24: if no message_end arrived before settlement (e.g., extension failed before model output
      // or stream dropped), do not report a false turn_done. Keeps existing behavior for intermediate/missing
      // stopReason (matching the rooms summary equivalence test) while blocking zero-message false positives.
      if (!outcome && !roomState.sawMessage) return;
      dispatch(outcome === "error" ? "turn_error" : "turn_done", room);
      return;
    }
    if (type === "dialog_open") {
      const dialogId = typeof event.dialogId === "string" ? event.dialogId : "";
      if (!dialogId) return;
      const nowMs = now();
      for (const [key, expiresAt] of roomState.dialogs) if (expiresAt <= nowMs) roomState.dialogs.delete(key);
      if (roomState.dialogs.has(dialogId)) return; // Notify once per dialog: ignore reconnect/replay duplicates
      roomState.dialogs.set(dialogId, nowMs + DIALOG_DEDUPE_TTL_MS);
      if (roomState.dialogs.size > MAX_DIALOG_KEYS_PER_ROOM) {
        roomState.dialogs.delete(roomState.dialogs.keys().next().value);
      }
      dispatch("dialog_waiting", room, {
        dialogKind: typeof event.kind === "string" ? event.kind.slice(0, 32) : "",
        answerable: event.answerable === true,
      });
      return;
    }
    if (type === "dialog_close") {
      const dialogId = typeof event.dialogId === "string" ? event.dialogId : "";
      if (dialogId) roomState.dialogs.delete(dialogId);
    }
  }

  return { enabled, prefs: eventPreferences, channel, observe, buildEvent };
}

module.exports = {
  EVENT_KINDS,
  sanitizeNotifyEvents,
  buildEvent,
  createWebhookChannel,
  createNotifier,
};
