import type { DeliveryWatch } from "./message-delivery";
import { validPromptArgs } from "./prompt-args";
import { clearMessageDelivery, discardRejectedInput, duringDeferredBatch, observeUserInput, queuedInputWatches, releaseUserInput, submitUserInput, unknownDelivery } from "./message-delivery";
import { RemoteError, remoteErrorCode, validCid } from "./constants";
import { deviceIdentity, log } from "./diag";
import { DELIVERY_MAX_WAIT_MS, DELIVERY_TIMEOUT_MS, IMAGE_QUEUE_BODY, REMOTE_QUEUE_FULL_TEXT_MAX_BYTES, REMOTE_QUEUE_PENDING_MAX, REMOTE_QUEUE_SOURCE, REMOTE_QUEUE_TERMINAL_MAX, clipQueueBody, contentHasImage, msgText, newRemoteQueueId, projectRemoteQueueItem, queueBody, remoteQueueTextHash, toModel } from "./event-projection";
import type { RemoteQueueItem, RemoteQueueSegment } from "./event-projection";
import { encryptTextCt, remoteEchoMatchesText, remoteHashOf } from "./crypto";
import { roomRequiresSealing } from "./room-commands";
import { checkSessionBinding, formatBytes } from "./session-files";
import { settingsFilePath, settingsReadFile } from "./config-bridge";

/* ---------- Remote message injection ---------- */
const INTERRUPT_WAIT_MS = 10_000;
const STOP_IN_PROGRESS = "A stop request is in progress. Wait for the host before sending another message.";
const ACCEPTED_CID_TTL_MS = 10 * 60 * 1000;
const ACCEPTED_CID_LIMIT = 256;

function rememberAcceptedCid(bridge: any, cid?: string | null) {
  if (!cid || !bridge.roomId) return;
  const seen: Map<string, number> = bridge.acceptedMessageCids;
  const key = bridge.roomId + "\0" + cid;
  seen.delete(key);
  seen.set(key, performance.now());
  if (seen.size > ACCEPTED_CID_LIMIT) seen.delete(seen.keys().next().value!);
}

const MESSAGE_FINAL_TYPES = new Set(["remote_message_delivered", "remote_message_failed", "remote_message_canceled", "remote_message_unknown"]);
const MESSAGE_FINAL_LIMIT = 200;

function receiptScope(bridge: any) {
  const { accountId, deviceId } = deviceIdentity();
  return JSON.stringify([accountId, deviceId, bridge.roomId, bridge.gen]);
}

/** Only terminal metadata is recoverable. In particular, never cache a failure's
 * free-form error, body text, attachment data or the original event object.
 * Return false to suppress a duplicate or conflicting live event too. */
export function rememberMessageReceipt(bridge: any, event: any): string | false | undefined {
  if (!MESSAGE_FINAL_TYPES.has(event?.type)) return;
  const cid = validCid(event.cid);
  if (!cid) return;
  const pending = bridge.pendingMessageReceipts;
  const scope = receiptScope(bridge);
  const observed = performance.now();
  const prior = pending.get(cid);
  if (prior?.scope === scope && observed - prior.observed < ACCEPTED_CID_TTL_MS &&
      (prior.type !== "remote_message_unknown" || prior.type === event.type)) return false;
  // A long turn can outlive the original acceptance. Protect the
  // result even if the acknowledgement immediately clears replay.
  rememberAcceptedCid(bridge, cid);
  pending.delete(cid);
  // Elapsed time in this process is independent of wall-clock corrections.
  // Keep the calendar timestamp only for the outgoing event.
  pending.set(cid, { type: event.type, scope, at: Date.now(), observed });
  if (pending.size > MESSAGE_FINAL_LIMIT) pending.delete(pending.keys().next().value);
  return cid;
}

export function replayMessageReceipts(bridge: any) {
  const pending = bridge.pendingMessageReceipts;
  if (!bridge.authed || !pending.size) return;
  const scope = receiptScope(bridge);
  const now = performance.now();
  for (const [cid, receipt] of pending) {
    if (receipt.scope !== scope || now - receipt.observed >= ACCEPTED_CID_TTL_MS) {
      pending.delete(cid);
      continue;
    }
    const event = { type: receipt.type, cid, at: receipt.at };
    const sent = bridge.send({ type: "event", room: bridge.roomId, receiptReplay: true, event }, { essential: true });
    if (!sent) break;
  }
}

function alreadyAcceptedCid(bridge: any, cid?: string) {
  if (!cid || !bridge.roomId) return false;
  // Both lists belong to the current session. A long turn can outlive the recent-ID window.
  if (bridge.remoteQueue.some((item) => item.cid === cid && item.status === "pending")) return true;
  if (bridge.pendingDeliveries.some((entry) => entry.room === bridge.roomId && entry.cid === cid)) return true;
  const at = bridge.acceptedMessageCids.get(bridge.roomId + "\0" + cid);
  return at !== undefined && performance.now() - at < ACCEPTED_CID_TTL_MS;
}

/** Catch cases pi cannot reject synchronously and only surfaces later (compacting and missing model always throw) */
export function bridgeCannotPrompt(bridge: any): RemoteError | null {
  if (bridge.pendingStop) return new RemoteError("busy", STOP_IN_PROGRESS);
  if (!bridge.pi) return new RemoteError("not_ready", "Extension is not ready");
  if (bridge.compacting) return new RemoteError("compacting", "pi is compacting context; message was not injected (resend after compaction finishes)");
  try {
    if (bridge.ctx && "model" in bridge.ctx && !bridge.ctx.model) return new RemoteError("no_model", "No model selected in pi; message was not injected");
  } catch {}
  return null;
}

/** get_commands catalog (pi extension API); returns null if unavailable (callers must not reject commands based on null). */
export function bridgeCommandCatalog(bridge: any): any[] | null {
  try {
    if (!bridge.pi || typeof bridge.pi.getCommands !== "function") return null;
    const list = bridge.pi.getCommands();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** When expanding on injection, check whether it's a registered extension command: extension commands run before compaction/model checks in pi. */
export function bridgeIsExtensionCommand(bridge: any, text: string): boolean {
  try {
    const name = String(text || "").replace(/^\//, "").split(/\s+/, 1)[0];
    const list = bridge.commandCatalog();
    if (!name || !list) return false;
    const hit = list.find((c: any) => c && String(c.name) === name);
    return !!hit && String(hit.source || "") === "extension";
  } catch {
    return false;
  }
}

/**
 * Inject a user message. pi's contract (agent-session prompt()):
 * - deliverAs only takes effect when pi is busy and is ignored when idle (starts a new turn) -> **always pass steer**,
 *   avoiding "check busy -> state flips -> already processing" races.
 * - pi.sendUserMessage is fire-and-forget: async errors only go to pi's own error channel, not back to the extension.
 *   So delivery must be observed: watchDelivery waits for the user message to actually appear (user message_start or an end-only fallback).
 * - expandPromptTemplates=true is only for commands explicitly picked from get_commands: pi expands templates/skills
 *   and dispatches extension commands directly. An expanded template has a real user entry to confirm. A standalone
 *   extension command may emit none, so acknowledge dispatch only. Neither path should echo the original command text.
 */
export function bridgeDeliverText(bridge: any, text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) {
  const expand = options?.expandPromptTemplates === true;
  const queueId = options?.queueId;
  const dispatch = expand && bridge.isExtensionCommand(text);
  const blocked = bridge.cannotPrompt();
  // Extension commands bypass the model; templates/skills still require a model and must be rejected during compaction.
  if (blocked && !dispatch) throw blocked;
  // Show in the TUI notification area first (doesn't occupy the input box or disappear on typing), then inject into session
  bridge.notifyRemote(text || " (image attached)");
  // Emit echo before injecting: ensures the relay stores the remote record before pi's user message_end so the latter supersedes it
  if (!expand) bridge.echoRemote(text, cid);
  // Image-only messages don't add an empty text block: content contains only image blocks (matching pi's native shape).
  const content = images && images.length ? (text ? [{ type: "text", text }, ...images] : [...images]) : text;
  // Register delivery watch before sending: sendUserMessage may trigger message_start synchronously.
  const watch = dispatch ? null : bridge.watchDelivery(expand ? "" : text, cid, queueId);
  // Queue segments use snake_case (follow_up); prompt paths may use camelCase (followUp).
  const deliverAs = behavior === "followUp" || behavior === "follow_up" ? "followUp" : "steer";
  const sendOptions: any = { deliverAs };
  if (expand) sendOptions.expandPromptTemplates = true;
  try {
    const r = submitUserInput(bridge, watch, text, images, expand, () => bridge.pi.sendUserMessage(content, sendOptions));
    rememberAcceptedCid(bridge, cid);
    if (r && typeof r.catch === "function") {
      r.catch((e: any) => {
        if (watch && !rejectDelivery(bridge, watch)) return;
        bridge.markRemoteQueueFailed(queueId, String(e?.message || e), remoteErrorCode(e));
        if (watch) bridge.failRemote(watch.text, String(e?.message || e), null, cid, remoteErrorCode(e));
        // Expanded injections have no pending echo bubble, so failures can only be logged; sync errors still become command_result via the throw below.
        else if (expand) log("Expanded command injection failed:", remoteErrorCode(e));
        if (queueId) resumeInterruptedQueue(bridge, queueId);
      });
    }
    return dispatch;
  } catch (e: any) {
    // Pi can emit the matching user message synchronously and then
    // throw while starting the model turn. The input was already sent.
    if (watch?.delivered) return dispatch;
    if (watch) rejectDelivery(bridge, watch);
    const m = String(e?.message || e);
    const err = /stale/i.test(m) ? new RemoteError("session_switched", "pi reference is stale (session switched or reloaded); message was not delivered") : new RemoteError(remoteErrorCode(e), m);
    // Echo was already emitted: mark it failed here so callers don't report it twice.
    // Expanded injections have no echo bubble, so command_result carries the error back to the web client.
    bridge.markRemoteQueueFailed(queueId, err.message, err.code);
    if (!expand) bridge.failRemote(text, err.message, null, cid, err.code);
    throw err;
  }
}

function rejectDelivery(bridge: any, watch: DeliveryWatch) {
  const changed = discardRejectedInput(bridge, watch);
  const removed = bridge.dropDeliveryEntry(watch);
  if (changed) bridge.publishQueue();
  return removed;
}

/** Remove the exact entry returned by watchDelivery (avoids removing another in-flight message with identical text). */
export function bridgeDropDeliveryEntry(bridge: any, entry: any): boolean {
  const i = entry ? bridge.pendingDeliveries.indexOf(entry) : -1;
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  releaseUserInput(bridge.pendingDeliveries[i]);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeDropDelivery(bridge: any, text: string): boolean {
  const i = bridge.pendingDeliveries.findIndex((p) => p.text === text);
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  releaseUserInput(bridge.pendingDeliveries[i]);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeWatchDelivery(bridge: any, text: string, cid?: string, queueId?: string): DeliveryWatch {
  const entry: DeliveryWatch = { text, room: bridge.roomId, cid: cid || null, queueId: queueId || null };
  const check = () => {
    if (!bridge.pendingDeliveries.includes(entry)) return;
    // The initial timer already waited the full grace period. Do not
    // extend it after a clock correction. A busy turn has no time limit.
    if (!bridge.isIdleNow()) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      entry.timer.unref?.();
      return;
    }
    bridge.pendingDeliveries.splice(bridge.pendingDeliveries.indexOf(entry), 1);
    unknownDelivery(bridge, entry);
  };
  // No periodic work during the initial grace window. A long busy turn
  // gets the same opportunity to consume its pending prompts as before.
  entry.timer = setTimeout(check, DELIVERY_MAX_WAIT_MS);
  entry.timer.unref?.();
  bridge.pendingDeliveries.push(entry);
  if (bridge.pendingDeliveries.length > 50) {
    const old = bridge.pendingDeliveries.shift();
    if (old) {
      clearTimeout(old.timer);
      unknownDelivery(bridge, old);
    }
  }
  return entry;
}

/** On session switch, fail all unconfirmed remote messages from the old session (so identical text in the new session cannot falsely confirm them). */
export function bridgeAbandonDeliveries(bridge: any, error: string) {
  clearMessageDelivery(bridge);
  const pending = bridge.pendingDeliveries.splice(0);
  for (const p of pending) {
    clearTimeout(p.timer);
    bridge.markRemoteQueueFailed(p.queueId, error, "session_switched");
    bridge.failRemote(p.text, error, p.room, p.cid, "session_switched");
  }
}

/** Use the full body, including significant internal whitespace. The relay
 * uses the same exact-match / appended-image rule when retiring an echo. */
function matchesDeliveryText(expected: string, seen: string) {
  return !!expected && !!seen && remoteEchoMatchesText(expected.trim(), seen.trim());
}

/**
 * Busy input: record only when streamingBehavior is steer / followUp. Idle prompts omit this field.
 * Do not mutate event.text. Callers must return undefined so user input isn't treated as handled.
 */
export function bridgeNoteQueuedInput(bridge: any, event: any) {
  if (!event || typeof event !== "object") return;
  if (observeUserInput(bridge, event)) return;
  const behavior = event.streamingBehavior;
  if (behavior !== "steer" && behavior !== "followUp") return;
  const body = queueBody(event.text, event.images);
  if (body == null) return;
  (behavior === "steer" ? bridge.steeringQueue : bridge.followUpQueue).push(body);
  bridge.publishQueue();
}

/** Remove on matching user message_start (steering first, then followUp); not on message_end.
 *  After message_start and on agent_settled: if pi reports no pending messages, clear both queues (even mismatched entries).
 *  Image-only items can't rely on that: pi 1.0.2 leaves empty-body items in the pending array so hasPendingMessages() stays true. */
export function bridgeSyncOutboundQueue(bridge: any, event: any) {
  const t = event && event.type;
  if (t !== "message_start" && t !== "agent_settled") return;
  if (t === "message_start" && event.message && event.message.role === "user") {
    bridge.consumeQueuedUser(event.message);
  }
  bridge.clearQueueIfIdle();
  bridge.publishQueue();
}

/** For image-only messages (empty text, content has image), pop the placeholder head. Text messages compare against the full head.
 *  If the head is IMAGE_QUEUE_BODY, skip consecutive placeholders and remove the next matching text item. */
export function bridgeConsumeQueuedUser(bridge: any, message: any) {
  const seen = msgText(message);
  if (!seen && contentHasImage(message)) {
    if (bridge.shiftPlaceholderHead(bridge.steeringQueue)) return;
    bridge.shiftPlaceholderHead(bridge.followUpQueue);
    return;
  }
  if (bridge.shiftDeliveredText(bridge.steeringQueue, seen)) return;
  bridge.shiftDeliveredText(bridge.followUpQueue, seen);
}

/** Pop one IMAGE_QUEUE_BODY placeholder from the head; leave text heads for text matching. */
export function bridgeShiftPlaceholderHead(bridge: any, queue: string[]): boolean {
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  queue.shift();
  return true;
}

/** Text items normally match only the head. If the head is IMAGE_QUEUE_BODY and doesn't match, skip consecutive placeholders and remove the next matching text item. */
export function bridgeShiftDeliveredText(bridge: any, queue: string[], seenKey: string): boolean {
  if (!seenKey || !queue.length) return false;
  if (matchesDeliveryText(queue[0], seenKey)) {
    queue.shift();
    return true;
  }
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  let i = 1;
  while (i < queue.length && queue[i] === IMAGE_QUEUE_BODY) i++;
  if (i >= queue.length) return false;
  if (!matchesDeliveryText(queue[i], seenKey)) return false;
  queue.splice(i, 1);
  return true;
}

export function bridgeClearQueueIfIdle(bridge: any) {
  let pending = true;
  try {
    const fn = bridge.ctx && bridge.ctx.hasPendingMessages;
    if (typeof fn !== "function") return;
    pending = !!fn.call(bridge.ctx);
  } catch {
    return;
  }
  if (pending) return;
  bridge.steeringQueue.length = 0;
  bridge.followUpQueue.length = 0;
}

/** Send both sides as {role, content} arrays. Skip when unchanged; send empty arrays when drained.
 *  Mirror holds full text; this frame clips each content item to the first 8000 chars. */
export function bridgePublishQueue(bridge: any) {
  if (!bridge.roomId) return;
  // Compare only the previews. Large drafts must not be copied into the
  // signature on each turn boundary or kept there after the input changes.
  const steeringText: string[] = bridge.steeringQueue.map(clipQueueBody);
  const followUpText: string[] = bridge.followUpQueue.map(clipQueueBody);
  const sig = JSON.stringify(steeringText) + "\n" + JSON.stringify(followUpText);
  if (sig === bridge.queueSig) return;
  bridge.queueSig = sig;
  const steering = steeringText.map(content => ({ role: "user", content }));
  const followUp = followUpText.map(content => ({ role: "user", content }));
  bridge.forward({ type: "queue_update", steering, followUp }, false);
}

/* ---------- Self-managed remote pending queue ---------- */

/** Shared snapshot shape for queue_get / remote_queue_state. */
export function bridgeRemoteQueueSnapshot(bridge: any): { rev: number; items: any[] } {
  return { rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) };
}

/** Broadcast full state (not incremental). Relay caches per room and replays to newly subscribed viewers. */
export function bridgePublishRemoteQueue(bridge: any) {
  if (!bridge.roomId) return;
  try {
    bridge.forward({ type: "remote_queue_state", rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) }, false);
  } catch (e: any) {
    log("Failed to broadcast remote queue state:", remoteErrorCode(e));
  }
}

/** Keep only the latest terminal entries: pending items are always kept; oldest injected/failed items are trimmed first. */
export function bridgeTrimRemoteQueue(bridge: any) {
  const terminal = bridge.remoteQueue.reduce((n, item) => n + (item.status === "pending" ? 0 : 1), 0);
  let excess = terminal - REMOTE_QUEUE_TERMINAL_MAX;
  if (excess <= 0) return;
  bridge.remoteQueue = bridge.remoteQueue.filter((item) => {
    if (excess > 0 && item.status !== "pending") {
      excess -= 1;
      return false;
    }
    return true;
  });
}

/** Bump revision and broadcast after changes. All state transitions go through here so web clients simply replace the snapshot. */
export function bridgeTouchRemoteQueue(bridge: any) {
  bridge.trimRemoteQueue();
  bridge.remoteQueueRev += 1;
  bridge.publishRemoteQueue();
}

const ASK_ONLY_TOOLS = new Set(["read", "grep", "ls", "find", "tool_search"]);

/** The host is the final decision point, including for a message that
 * another client edited or that waited while a different model was selected. */
function promptSelectionError(bridge: any, expected: any, images: any[]): RemoteError | null {
  const model = bridge.ctx?.model;
  if (expected != null) {
    if (typeof expected !== "object" || Array.isArray(expected)) return new RemoteError("bad_args");
    const requested = expected.model;
    if (requested && (!requested.provider || !requested.modelId || model?.provider !== requested.provider ||
        (model.modelId || model.id) !== requested.modelId)) {
      return new RemoteError("not_ready", "Pi did not confirm the selected model.");
    }
    if (expected.thinkingLevel && expected.thinkingLevel !== bridge.pi?.getThinkingLevel?.()) {
      return new RemoteError("not_ready", "Pi did not confirm the selected reasoning level.");
    }
    if (expected.askOnly) {
      const tools = bridge.pi?.getActiveTools?.();
      if (!Array.isArray(tools) || !tools.every((name: string) => ASK_ONLY_TOOLS.has(name))) {
        return new RemoteError("not_ready", "Pi could not confirm Ask only mode. Review the tools before sending.");
      }
    }
  }
  if (images?.length) {
    if (Array.isArray(model?.input) && !model.input.includes("image")) {
      return new RemoteError("unsupported", "The current model does not accept images. Choose a different model or remove the images.");
    }
    try {
      if (settingsReadFile(settingsFilePath()).settings?.images?.blockImages === true) {
        return new RemoteError("bad_args", "\"Disallow image sending\" is enabled in settings");
      }
    } catch {
      return new RemoteError("not_ready", "Could not verify image settings. Check settings.json before sending images.");
    }
  }
  return null;
}

/** Buffer a remote message while busy; returns the full item so command_result can include queueId. */
export function bridgeEnqueueRemoteMessage(bridge: any, segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null, expectedSelection?: unknown): RemoteQueueItem {
  const pending = bridge.remoteQueue.reduce((n, item) => n + (item.status === "pending" ? 1 : 0), 0);
  if (pending >= REMOTE_QUEUE_PENDING_MAX) {
    throw new RemoteError("busy", `There are already ${pending} remote pending messages; wait for earlier ones to be injected before retrying`);
  }
  const item: RemoteQueueItem = {
    id: newRemoteQueueId(),
    sessionRevision: bridge.sessionRevision,
    segment,
    source: REMOTE_QUEUE_SOURCE,
    text,
    textHash: remoteQueueTextHash(text),
    images: Array.isArray(images) ? images.slice() : [],
    status: "pending",
    ...(expectedSelection ? { expectedSelection } : {}),
    cid: cid || null,
    at: Date.now(),
  };
  bridge.remoteQueue.push(item);
  rememberAcceptedCid(bridge, cid);
  bridge.touchRemoteQueue();
  return item;
}

export function bridgeFindRemoteQueueItem(bridge: any, id: string): RemoteQueueItem | undefined {
  return bridge.remoteQueue.find((item) => item.id === id);
}

/** Injection failure / cancel / session switch: transition pending/injected to failed (terminal); ignore already failed items. */
export function bridgeMarkRemoteQueueFailed(bridge: any, queueId: string | null | undefined, error: string, code?: string) {
  if (!queueId) return;
  const item = bridge.findRemoteQueueItem(queueId);
  if (!item || item.status === "failed") return;
  item.status = "failed";
  item.error = error;
  item.code = code || "internal";
  item.updatedAt = Date.now();
  bridge.touchRemoteQueue();
}

/** Fail all pending messages in the current room (stop/session switch). Emit failure frames for items with cid so optimistic bubbles update. */
export function bridgeFailAllPendingRemoteQueue(bridge: any, error: string, code: string, room?: string | null) {
  const pending = bridge.remoteQueue.filter((item) => item.status === "pending");
  if (!pending.length) return;
  const at = Date.now();
  for (const item of pending) {
    item.status = "failed";
    item.error = error;
    item.code = code;
    item.updatedAt = at;
  }
  bridge.touchRemoteQueue();
  for (const item of pending) {
    if (item.cid) bridge.failRemote(item.text, error, room || bridge.roomId, item.cid, code);
  }
}

/** Queue status (queue_get): no id -> full projected snapshot (text may carry truncated);
 *  with id -> single projected item; with id and full=true -> single item with full text (fetched on demand when editing
 *  truncated entries; sent only on the one-shot command_result, never in state frames or relay cache).
 *  Rejects with payload_too_large if full text exceeds REMOTE_QUEUE_FULL_TEXT_MAX_BYTES instead of truncating silently. */
export function bridgeCmdQueueGet(bridge: any, args?: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) return bridge.remoteQueueSnapshot();
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  const projected = projectRemoteQueueItem(item);
  if (args?.full !== true) return { ok: true, rev: bridge.remoteQueueRev, item: projected };
  const bytes = Buffer.byteLength(item.text, "utf8");
  if (bytes > REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "This pending message is about " + formatBytes(bytes) + ", exceeding the per-message fetch limit of " + formatBytes(REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) + ". View the full text on the host.");
  }
  return { ok: true, rev: bridge.remoteQueueRev, item: { ...projected, text: item.text, truncated: false, textLen: item.text.length } };
}

/** queue_edit: edit only a pending item's text; id, segment, source, images, and queue position remain unchanged.
 *  Optimistic concurrency (C-8): args.baseHash is the full-text hash observed when editing started; if provided and
 *  stale, fail with queue_conflict so the UI prompts to reload instead of silently overwriting. Older clients omitting baseHash skip this check. */
export function bridgeCmdQueueEdit(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_edit requires id");
  const text = typeof args?.text === "string" ? args.text : "";
  if (!text.trim()) throw new RemoteError("bad_args", "queue_edit requires non-empty text");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  const baseHash = typeof args?.baseHash === "string" ? args.baseHash : "";
  if (baseHash && baseHash !== item.textHash) {
    throw new RemoteError("queue_conflict", "This pending message has been modified by another client. Reload the full text before editing.");
  }
  item.text = text;
  item.textHash = remoteQueueTextHash(text);
  item.updatedAt = Date.now();
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** queue_cancel: remove only pending items; reject injected/failed instead of pretending success.
 *  Mark the object canceled before splicing: cmdQueueSend may hold the same reference while waiting for abort,
 *  and must observe cancellation instead of injecting it. */
export function bridgeCmdQueueCancel(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_cancel requires id");
  const index = bridge.remoteQueue.findIndex((item) => item.id === id);
  if (index < 0) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  const item = bridge.remoteQueue[index];
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  item.status = "failed";
  item.canceled = true;
  item.error = "This pending message has been canceled";
  item.code = "aborted";
  item.updatedAt = Date.now();
  // Consuming the queue entry is terminal for the outbox and the
  // corresponding scheduled run. A queue snapshot alone cannot say why
  // an item disappeared, especially to a viewer that is not subscribed.
  if (item.cid) bridge.sendEvent({ type: "remote_message_canceled", cid: item.cid, at: item.updatedAt }, true);
  bridge.remoteQueue.splice(index, 1);
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, id };
}

function queuedSessionError(bridge: any, item: RemoteQueueItem): RemoteError | null {
  return item.sessionRevision !== bridge.sessionRevision || !checkSessionBinding(bridge)
    ? new RemoteError("session_switched", "Target session changed before the message could run.") : null;
}

/** Hand a pending item to pi; mark injected before injecting so it can no longer be edited.
 *  Injection failures mark it failed via deliverText's sync/async paths by queueId. */
export function bridgeInjectRemoteQueueItem(bridge: any, item: RemoteQueueItem, forceSteer = false) {
  // Recheck before injecting: item must still be in queue and pending. An item canceled or cleared during abort wait
  // must never be injected even if the caller holds an old reference.
  if (item.status !== "pending" || item.canceled || !bridge.remoteQueue.includes(item)) return;
  const blocked = queuedSessionError(bridge, item) || bridge.cannotPrompt() ||
    promptSelectionError(bridge, item.expectedSelection, item.images);
  if (blocked) {
    bridge.markRemoteQueueFailed(item.id, blocked.message, blocked.code);
    // B-3: also emit the cid failure frame (same discipline as
    // failAllPendingRemoteQueue). Queue state alone leaves the sender's
    // outbox entry waiting for a delivery confirmation that will never
    // come, indistinguishable from a lost message.
    if (item.cid) bridge.failRemote(item.text, blocked.message, null, item.cid, blocked.code);
    return;
  }
  item.status = "injected";
  item.injectedAt = Date.now();
  item.updatedAt = item.injectedAt;
  bridge.touchRemoteQueue();
  try {
    bridge.deliverText(item.text, forceSteer ? "steer" : item.segment, item.images, item.cid || undefined, { queueId: item.id });
  } catch (e: any) {
    // Synchronous deliverText failure already emitted remote_message_failed; only update queue state here.
    bridge.markRemoteQueueFailed(item.id, String(e?.message || e), remoteErrorCode(e));
  }
}

// A cached busy flag helps render the UI but cannot confirm a stop or
// authorize a new prompt. The Pi context may temporarily be unavailable.
function interruptIdle(bridge: any): boolean | undefined {
  try {
    const idle = bridge.ctx?.isIdle?.();
    if (typeof idle === "boolean") return idle;
  } catch { /* Wait for a positive reading after the interrupt. */ }
  return undefined;
}

// Remember only the boundary held back by this Send now. A delayed
// rejection must never release a newer turn or another session's queue.
const queueInterrupts = new WeakMap<object, { id: string; room: string; session: number; settled: boolean }>();

function resumeInterruptedQueue(bridge: any, id: string) {
  const wait = queueInterrupts.get(bridge);
  if (!wait || wait.id !== id) return;
  queueInterrupts.delete(bridge);
  if (wait.settled && wait.room === bridge.roomId && wait.session === bridge.sessionRevision &&
      !bridge.pendingStop && !bridge.remoteQueueInterrupting && !bridge.closing && !bridge.shareBlocked &&
      checkSessionBinding(bridge) && interruptIdle(bridge)) {
    bridge.flushRemoteQueue("idle");
  }
}

/** queue_send: user explicitly clicked "Send now" — abort the current run first, then send this message as a new prompt.
 *  pi's steer only inserts after the current assistant turn's tools finish and does not interrupt running tools;
 *  truly immediate sending must abort and wait until idle. */
export async function bridgeCmdQueueSend(bridge: any, args: any) {
  if (bridge.pendingStop || bridge.remoteQueueInterrupting) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_send requires id");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "Pending message not found or already removed: " + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "This message has already been injected into pi and cannot be edited or canceled");
  // Do not abort a running turn for an item we already know cannot run.
  const mismatch = queuedSessionError(bridge, item) || promptSelectionError(bridge, item.expectedSelection, item.images);
  if (mismatch) throw mismatch;
  const idle = args?.interrupt === false ? true : interruptIdle(bridge);
  if (idle === undefined) throw new RemoteError("busy", "Pi could not confirm its status. The message is still pending.");
  if (!idle) {
    if (!bridge.ctx || typeof bridge.ctx.abort !== "function") {
      throw new RemoteError("unsupported", "Interrupt is not supported in the current context; cannot send immediately");
    }
    // A session switch can retire this wait before Pi resolves abort().
    // The old waiter must never clear a later room's interrupt.
    let retire!: () => void;
    const retired = new Promise<void>(resolve => { retire = resolve; });
    bridge.retireQueueInterrupt = retire;
    queueInterrupts.set(bridge, { id, room: bridge.roomId, session: bridge.sessionRevision, settled: false });
    let rejection: { error: unknown } | undefined;
    // One elapsed-time budget covers both the host's response and the
    // subsequent idle transition. Never inject from a late resolution.
    const deadline = performance.now() + INTERRUPT_WAIT_MS;
    try {
      bridge.noteTurnStopped("remote");
      const r = bridge.ctx.abort();
      if (r && typeof r.then === "function") {
        await bridge.withTimeout(Promise.race([r, retired]), Math.max(1, deadline - performance.now()), "abort");
      }
      while (bridge.retireQueueInterrupt === retire && item.status === "pending" && !item.canceled &&
          bridge.remoteQueue.includes(item) && !queuedSessionError(bridge, item)) {
        const left = deadline - performance.now();
        if (left <= 0) throw new RemoteError("timeout");
        if (interruptIdle(bridge)) break;
        await new Promise((res) => setTimeout(res, Math.min(150, left)));
      }
    } catch (error) {
      if (bridge.retireQueueInterrupt === retire && !bridge.pendingStop && !interruptIdle(bridge)) bridge.turnStopped = false;
      if (item.status === "pending" && !item.canceled) {
        if (remoteErrorCode(error) === "timeout" || performance.now() >= deadline) {
          if (bridge.retireQueueInterrupt === retire) queueInterrupts.delete(bridge);
          throw new RemoteError("busy", "Interrupting the current operation timed out; the message is still pending. Please try again later.");
        }
        rejection = { error };
      }
    } finally {
      if (bridge.retireQueueInterrupt === retire) bridge.retireQueueInterrupt = null;
    }
    // A canceled selection or rejected abort will not start a new
    // turn. If Pi actually settled, restore the normal FIFO boundary.
    if (item.canceled || rejection) {
      resumeInterruptedQueue(bridge, id);
      if (rejection && item.status === "pending") throw rejection.error;
    }
  }
  // During the abort wait, the item may have been canceled (queue_cancel jumps the queue) or failed by stop/session switch:
  // recheck before injecting so a canceled message is never sent.
  if (item.canceled || (item.status === "pending" && !bridge.remoteQueue.includes(item))) {
    // Cancellation is user intent, not send failure: return canceled:true instead of a misleading error.
    return { ok: true, canceled: true, rev: bridge.remoteQueueRev, id: item.id };
  }
  // Another concurrent queue_send already injected it: preserve legacy behavior and return success.
  if (item.status === "injected") return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
  if (item.status !== "pending") throw new RemoteError(item.code || "internal", item.error || "Injection failed");
  // Recheck passed: mark injected and send; failures mark it failed.
  bridge.injectRemoteQueueItem(item, true);
  if (item.status === "failed") {
    resumeInterruptedQueue(bridge, id);
    throw new RemoteError(item.code || "internal", item.error || "Injection failed");
  }
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** Flush at turn boundary: turn_end releases only steer; agent_settled/idle releases all in FIFO order.
 *  Stop at the first item whose segment isn't eligible yet so ordering is strictly preserved. */
export function bridgeFlushRemoteQueue(bridge: any, kind: "turn_end" | "settled" | "idle" = "idle") {
  if (bridge.pendingStop || bridge.remoteQueueFlushing || !bridge.roomId) return;
  if (bridge.remoteQueueInterrupting) {
    const wait = queueInterrupts.get(bridge);
    if (wait && kind !== "idle") wait.settled = kind === "settled";
    return;
  }
  queueInterrupts.delete(bridge);
  const allowFollowUp = kind !== "turn_end";
  const batch: RemoteQueueItem[] = [];
  for (const item of bridge.remoteQueue) {
    if (item.status !== "pending") continue;
    if (item.segment === "follow_up" && !allowFollowUp) break;
    batch.push(item);
  }
  if (!batch.length) return;
  bridge.remoteQueueFlushing = true;
  if (kind === "settled") duringDeferredBatch(bridge, true);
  try {
    for (const item of batch) {
      if (item.status !== "pending") continue;
      bridge.injectRemoteQueueItem(item);
    }
  } finally {
    if (kind === "settled") duringDeferredBatch(bridge, false);
    bridge.remoteQueueFlushing = false;
  }
}

/** Session end/switch: buffers do not cross sessions. Fail old pending items and emit failure frames for those with cid. */
export function bridgeResetRemoteQueueForSession(bridge: any, error: string, code: string, room?: string | null) {
  bridge.pendingStop = null;
  queueInterrupts.delete(bridge);
  bridge.retireQueueInterrupt?.();
  bridge.retireQueueInterrupt = null;
  bridge.failAllPendingRemoteQueue(error, code, room);
  if (bridge.remoteQueue.length) {
    bridge.remoteQueue = [];
    bridge.remoteQueueRev += 1;
  }
  bridge.publishRemoteQueue();
}

/** Report injection failure so UI marks the matching bubble failed (otherwise client and host silently diverge).
 *  If target room is no longer current (session-switch window), send as a top-level frame routed by relay to the original room. */
export function bridgeFailRemote(bridge: any, text: string, error: string, room?: string | null, cid?: string | null, code?: string) {
  log("Injection failed:", remoteErrorCode({ code }));
  const target = room || bridge.roomId;
  if (!target) return;
  // Phase 3 (tier b): for an enc room the failure frame must not carry
  // the plaintext either -- the relay retires the pending echo by cid /
  // h, mirroring markRemoteFailed's cid-first discipline. The matched
  // echo entry is consumed so a later identical user message cannot
  // inherit its echoH.
  if (roomRequiresSealing(bridge, target)) {
    const current = target === bridge.roomId;
    const entry = bridge.roomKeyCache.get(target);
    // Do not consume a matching echo from a different room after a switch.
    let i = -1;
    if (current && cid) i = bridge.pendingRemoteEchoes.findIndex((p) => p.cid === cid);
    if (current && !cid) {
      for (let j = bridge.pendingRemoteEchoes.length - 1; j >= 0; j--) {
        if (remoteEchoMatchesText(bridge.pendingRemoteEchoes[j].text, text)) { i = j; break; }
      }
    }
    const hit = i >= 0 ? bridge.pendingRemoteEchoes.splice(i, 1)[0] : null;
    const extra: any = { code: remoteErrorCode({ code }), enc: 1 };
    if (hit) extra.h = hit.h;
    else if (entry) extra.h = remoteHashOf(entry.rck, text);
    if (validCid(cid)) extra.cid = cid;
    if (!current) {
      if (bridge.authed && (extra.h || extra.cid)) {
        bridge.send({ type: "remote_message_failed", room: target, ...extra }, { essential: true });
      }
      return;
    }
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_failed", at: Date.now(), ...extra }, true);
    return;
  }
  const extra: any = { code: code || "internal" };
  if (cid) extra.cid = cid;
  if (target !== bridge.roomId) {
    // Same pre-auth wire gate as the enc branch above.
    if (bridge.authed) bridge.send({ type: "remote_message_failed", room: target, text, error, ...extra }, { essential: true });
    return;
  }
  bridge.flushPending();
  bridge.sendEvent({ type: "remote_message_failed", text, error, at: Date.now(), ...extra }, true);
}

/** Remote message echo: lets viewers besides the sender see what was sent immediately; superseded by pi's matching user message_end. */
export function bridgeEchoRemote(bridge: any, text: string, cid?: string) {
  if (!bridge.roomId) return;
  bridge.flushPending();
  // Phase 3 (tier b): in an enc room the echo text never crosses the wire
  // -- the frame carries the string envelope + h (design section 7:
  // remote_message text becomes { enc: 1, ct, h, cid }). The plaintext is
  // kept only in this process's FIFO so the superseding user message_end
  // can be matched locally and stamped with echoH.
  const entry = bridge.encEntry(bridge.roomId);
  if (entry) {
    const h = remoteHashOf(entry.rck, text);
    bridge.pendingRemoteEchoes.push({ ...(cid ? {} : { text }), h, cid: cid || null });
    if (bridge.pendingRemoteEchoes.length > 200) bridge.pendingRemoteEchoes.shift();
    const ev: any = { type: "remote_message", enc: 1, ct: encryptTextCt(entry.rck, text), h, at: Date.now() };
    if (cid) ev.cid = cid;
    bridge.sendEvent(ev, true);
    return;
  }
  const ev: any = { type: "remote_message", text, at: Date.now() };
  if (cid) ev.cid = cid;
  bridge.sendEvent(ev, true);
}

/** set_model: **must pass a model object** — verified via probe11 that `pi.setModel(provider, modelId)`
 *  returns false and is a no-op. Resolve provider+modelId to a modelRegistry object before calling setModel(obj). */
export async function bridgeCmdSetModel(bridge: any, args: any) {
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  let target: any = null;
  // Official lookup: modelRegistry.find(provider, modelId) (preset.ts:134);
  // fall back to linear scan over getAll() if find is unavailable.
  try {
    if (mr && typeof mr.find === "function") target = mr.find(String(args.provider), String(args.modelId));
  } catch {}
  if (!target) {
    try {
      for (const m of (mr && typeof mr.getAll === "function" ? mr.getAll() || [] : [])) {
        if (m && String(m.provider) === String(args.provider) && String(m.modelId || m.id) === String(args.modelId)) { target = m; break; }
      }
    } catch {}
  }
  if (!target) throw new RemoteError("not_found", "Model not found: " + args.provider + "/" + args.modelId + " (use get_available_models for available models)");
  // **Must await**: pi.setModel is async (preset.ts:136 `await pi.setModel(model)`) —
  // without await, ctx.model still shows the previous model and model_select has not fired yet.
  const ok = await bridge.pi.setModel(target);
  if (ok === false) throw new RemoteError("internal", "Model switch was rejected (pi.setModel returned false)");
  // Official set_model returns the full Model object (rpc-commands.md §set_model)
  const model = toModel(bridge.ctx?.model);
  if (!model || model.provider !== args.provider || model.modelId !== args.modelId) {
    throw new RemoteError("not_ready", "Pi did not confirm the selected model.");
  }
  return { ok: true, switched: true, model, thinkingLevel: bridge.pi.getThinkingLevel?.() };
}

/** Official pi RPC prompt / steer / follow_up (rpc-commands.md §Prompting):
 *  shared injection channel (pi.sendUserMessage), where deliverAs is streamingBehavior.
 *  Busy without a behavior follows official semantics (error so caller picks steer/followUp instead of guessing). */
export async function bridgeCmdSendLike(bridge: any, kind: string, args: any) {
  if (!validPromptArgs(kind, args)) throw new RemoteError("bad_args", "Invalid message, attachment or delivery options");
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const text = args.message.trim();
  // Validate the entire request before enqueueing or echoing. Invalid
  // images cannot disappear silently while the accompanying text sends.
  const images = (args.images || []).map((image: any) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
  // An outbox retry can carry a different command or dedupeKey after a reconnect.
  // Reuse a still-pending item, but never infer successful delivery from an old cid.
  // The state event already carries all rows. A command receipt must fit
  // independently of how many other messages are waiting.
  const cid = args.cid;
  if (alreadyAcceptedCid(bridge, cid)) {
    const pending = bridge.remoteQueue.find((item) => item.cid === cid && item.status === "pending");
    if (pending) return { disposition: "queued", queueId: pending.id };
    throw new RemoteError("result_unknown");
  }
  const selectionError = promptSelectionError(bridge, args?.expectedSelection, images);
  if (selectionError) throw selectionError;
  let behavior = args.streamingBehavior;
  if (kind === "steer") behavior = "steer";
  if (kind === "follow_up") behavior = "followUp";
  // Only prompt may dispatch extension commands (rpc-commands.md §Prompting);
  // enable expansion only when web explicitly picks a command from get_commands, never for arbitrary text starting with /.
  const expandPromptTemplates = args.expandPromptTemplates === true;
  if (expandPromptTemplates) {
    const catalog = bridge.commandCatalog();
    if (catalog) {
      const name = text.replace(/^\//, "").split(/\s+/, 1)[0];
      if (!name || !catalog.some((c: any) => c && String(c.name) === name)) {
        throw new RemoteError("not_found", "No executable command on this host: " + text.split(/\s+/, 1)[0] + " (use get_commands to refresh the list)");
      }
    }
  }
  // Pi may report idle before abort returns. Keep new sends behind
  // the queue until the selected prompt or the held settlement runs.
  if (bridge.remoteQueueInterrupting && expandPromptTemplates) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const idle = !bridge.remoteQueueInterrupting && bridge.isIdleNow();
  if (!idle && behavior !== "steer" && behavior !== "followUp") {
    throw new RemoteError("busy", "Session is busy: specify streamingBehavior (steer = insert after current turn / followUp = wait until finished)");
  }
  const hasPending = bridge.remoteQueue.some((item) => item.status === "pending");
  // Remote steer / follow_up while busy goes into the extension-managed buffer (editable, cancelable, replayable) instead of pi's native queue.
  // expandPromptTemplates dispatches commands/templates and skips the buffer.
  if (!idle && !expandPromptTemplates && (behavior === "steer" || behavior === "followUp")) {
    const blocked = bridge.cannotPrompt();
    if (blocked) throw blocked;
    const item = bridge.enqueueRemoteMessage(behavior === "followUp" ? "follow_up" : "steer", text, images, cid, args?.expectedSelection);
    return { disposition: "queued", queueId: item.id };
  }
  // Idle with pending items: flush them in order first so the new prompt doesn't cut ahead.
  if (idle && hasPending) bridge.flushRemoteQueue("idle");
  const dispatched = bridge.deliverText(text, behavior || "steer", images, cid, { expandPromptTemplates });
  if (dispatched) return { disposition: "dispatched", expanded: true };
  return expandPromptTemplates ? { disposition: idle ? "started" : "queued", expanded: true } : { disposition: idle ? "started" : "queued" };
}

/** Whether there are pending messages before abort. Return null if unreadable to avoid spurious queue_update / remote_message_failed frames. */
export function bridgePendingMessagesNow(bridge: any): boolean | null {
  try {
    const fn = bridge.ctx && bridge.ctx.hasPendingMessages;
    if (typeof fn !== "function") return null;
    return !!fn.call(bridge.ctx);
  } catch {
    return null;
  }
}

/** Terminal editor text API. Return null when there is no UI or text cannot be read as a string; callers must not call setEditorText. */
export function bridgeEditorTextApi(bridge: any): { get: () => string | null; set: (text: string) => void } | null {
  const ctx = bridge.ctx;
  if (!ctx) return null;
  try {
    if (ctx.hasUI === false) return null;
  } catch {
    return null;
  }
  let ui: any;
  try { ui = ctx.ui; } catch { return null; }
  if (!ui || typeof ui.getEditorText !== "function" || typeof ui.setEditorText !== "function") return null;
  return {
    get: () => {
      try {
        const text = ui.getEditorText();
        return typeof text === "string" ? text : null;
      } catch {
        return null;
      }
    },
    set: (text: string) => { ui.setEditorText(text); },
  };
}

/** Matches pi TUI restoreQueuedMessagesToEditor: queued text first, existing draft after, dropping blank segments, separated by a blank line. */
export function bridgeTuiJoinedQueue(bridge: any, queued: string[], currentText: string): string {
  const queuedText = queued.join("\n\n");
  return [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
}

/** Capture the exact owners before abort can settle a watch or change the queue. */
export function bridgeCaptureAbortQueue(bridge: any) {
  const editor: ReturnType<typeof bridgeEditorTextApi> = bridge.editorTextApi();
  const pending: boolean | null = bridge.pendingMessagesNow();
  const queued: string[] = bridge.steeringQueue.concat(bridge.followUpQueue);
  const hits: DeliveryWatch[] | null = editor && pending && queued.length ? bridge.matchQueueDeliveries(queued) : null;
  return { pending, queued, hits, beforeText: editor ? editor.get() : null, editor };
}

/** A text match alone cannot distinguish a local draft from a remote submission. */
export function bridgeMatchQueueDeliveries(bridge: any, queued: string[]): DeliveryWatch[] | null {
  const hits = queuedInputWatches(bridge);
  if (!hits || hits.length !== queued.length || !hits.every((hit, i) => matchesDeliveryText(hit.text, queued[i]))) return null;
  return hits;
}

/**
 * After remote stop, TUI appends queued steer/followUp items into the terminal input box and clears pending messages.
 * Only when pending transitioned from true to false, every copy matches a remote delivery, and editor text equals the joined output:
 * restore the editor to its pre-abort draft, mark those deliveries stopped, and clear the queue mirror.
 * Copies hold full text (never compare against the 8000-char preview sent to web clients).
 * Leave the editor untouched if messages remain pending, there is no UI, or text doesn't match.
 */
export function bridgeHandBackAbortedQueue(bridge: any, snap: ReturnType<typeof bridgeCaptureAbortQueue>): void {
  try {
    if (snap.pending !== true) return;
    if (bridge.pendingMessagesNow() !== false) return;
    const editor = snap.editor;
    if (!editor || snap.beforeText === null) return;
    const { hits } = snap;
    if (!hits || !hits.every(hit => bridge.pendingDeliveries.includes(hit))) return;
    const afterText = editor.get();
    if (afterText === null || afterText !== bridge.tuiJoinedQueue(snap.queued, snap.beforeText)) return;
    editor.set(snap.beforeText);
    for (const hit of hits) {
      discardRejectedInput(bridge, hit);
      if (!bridge.dropDeliveryEntry(hit)) continue;
      bridge.failRemote(hit.text, "Stopped; this queued message was not delivered to the session", hit.room, hit.cid, "aborted");
    }
    bridge.publishQueue();
  } catch (e: any) {
    log("Failed to hand back aborted remote queue:", remoteErrorCode(e));
  }
}

/** Official pi RPC abort (rpc-commands.md §abort): abort and wait until idle.
 *  Runs outside the serial command queue (IMMEDIATE_COMMANDS) so it can interrupt a blocked command.
 *  Wait is capped at 10s (relay gives abort a 20s timeout).
 *  TUI abort restores queued items into the editor; remote queued items must be handed back after abort returns. */
export async function bridgeCmdAbort(bridge: any) {
  if (!checkSessionBinding(bridge)) throw new RemoteError("session_switched");
  if (!bridge.ctx || typeof bridge.ctx.abort !== "function") throw new RemoteError("unsupported", "abort is not supported in the current context");
  if (bridge.pendingStop) throw new RemoteError("busy", STOP_IN_PROGRESS);
  const room = bridge.roomId;
  const session = bridge.sessionRevision;
  const stop = new Set<DeliveryWatch>();
  const deadline = performance.now() + INTERRUPT_WAIT_MS;
  const current = () => bridge.pendingStop === stop && bridge.roomId === room &&
    session === bridge.sessionRevision && checkSessionBinding(bridge);
  queueInterrupts.delete(bridge);
  bridge.pendingStop = stop;
  try {
    const snap = bridge.captureAbortQueue();
    // abort() can emit turn_end / agent_settled synchronously. Cancel the
    // extension-owned buffer first so neither boundary can start a new turn.
    // Messages from another session must never be touched by a late result.
    bridge.failAllPendingRemoteQueue("Stopped; pending message was not delivered to the session", "aborted");
    bridge.noteTurnStopped("remote");
    const r = bridge.ctx.abort();
    if (r && typeof r.then === "function") await bridge.withTimeout(r, Math.max(1, deadline - performance.now()), "abort");
    if (!current()) throw new RemoteError("session_switched");
    bridge.handBackAbortedQueue(snap);
    while (current()) {
      if (interruptIdle(bridge)) return { ok: true };
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new RemoteError("timeout", "The host did not stop in time. Check the session before trying again.");
      await new Promise((resolve) => setTimeout(resolve, Math.min(150, remaining)));
    }
    throw new RemoteError("session_switched");
  } catch (error) {
    if (current() && !interruptIdle(bridge)) bridge.turnStopped = false;
    throw error;
  } finally {
    if (bridge.pendingStop === stop) {
      const sameSession = current();
      bridge.pendingStop = null;
      // A matched handback removed its own watches. Never turn an
      // unrecognized editor change or a failed stop into a rejection.
      if (sameSession) for (const watch of stop) {
        if (bridge.dropDeliveryEntry(watch)) unknownDelivery(bridge, watch);
      }
    }
  }
}
