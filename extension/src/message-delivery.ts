import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { validCid } from "./constants";
import { DELIVERY_TIMEOUT_MS, IMAGE_QUEUE_BODY, msgText } from "./event-projection";
import { remoteEchoMatchesText } from "./crypto";

/** Pi's sendUserMessage has no result. For a direct submission the
 * async context follows its input hook. During a turn, however, Pi
 * drains queued messages under the preceding run's context. Never use
 * that context alone to decide who submitted a user message. */
type InputLane = "direct" | "steer" | "followUp";
type MessageShape = { text: string; images: string; count: number };
export type DeliveryWatch = {
  text: string; timer?: ReturnType<typeof setTimeout>; delivered?: boolean;
  room: string | null; cid: string | null; queueId: string | null;
};
type Attempt = { token: symbol; state: DeliveryState; shape: MessageShape; expanded: boolean; deferred: boolean; observed: boolean };
type Origin = {
  token?: symbol; lane: InputLane; at: number; shape: MessageShape;
  expanded: boolean; deferred: boolean; prepared?: MessageShape; stamp?: number;
};
type StartMark = { stamp: number | null; shape: MessageShape; cid?: string; at: number; ended: boolean };
type DeliveryState = {
  room: string; generation: number; access: number;
  sources: Origin[]; starts: StartMark[]; overflow: boolean;
  context?: AsyncLocalStorage<symbol>; active: number;
};
const MAX_USER_MARKS = 50;
const attempts = new WeakMap<object, Attempt>();
const deliveryStates = new WeakMap<object, DeliveryState>();
const deferredBatches = new WeakSet<object>();

function deliveryState(bridge: any): DeliveryState {
  let state = deliveryStates.get(bridge);
  if (!state || state.room !== bridge.roomId || state.generation !== bridge.gen || state.access !== bridge.shareGeneration) {
    state?.context?.disable();
    state = { room: bridge.roomId, generation: bridge.gen, access: bridge.shareGeneration,
      sources: [], starts: [], overflow: false, active: 0 };
    deliveryStates.set(bridge, state);
  }
  return state;
}

function deliveryShape(text: string, images?: any[]): MessageShape {
  const digest = crypto.createHash("sha256").update(text.trim()).digest("hex");
  if (!Array.isArray(images) || !images.length) return { text: digest, images: "", count: 0 };
  // Keep neither image bytes nor the original input in the origin ledger.
  const hash = crypto.createHash("sha256");
  for (const image of images) {
    const data = typeof image?.data === "string" ? image.data : "";
    const mime = typeof image?.mimeType === "string" ? image.mimeType : "";
    hash.update(JSON.stringify([mime, data.length])).update(data);
  }
  return { text: digest, images: hash.digest("hex"), count: images.length };
}

function sameShape(a: MessageShape, b: MessageShape) {
  return a.text === b.text && a.count === b.count && a.images === b.images;
}

export function clearMessageDelivery(bridge: any) {
  deliveryStates.get(bridge)?.context?.disable();
  deliveryStates.delete(bridge);
  deferredBatches.delete(bridge);
}

export function duringDeferredBatch(bridge: any, active: boolean) {
  if (active) deferredBatches.add(bridge);
  else deferredBatches.delete(bridge);
}

export function submitUserInput(bridge: any, watch: any, text: string, images: any[] | undefined,
    expanded: boolean, submit: () => any) {
  if (!watch) return submit();
  const token = Symbol();
  const state = deliveryState(bridge);
  attempts.set(watch, { token, state, shape: deliveryShape(text, images), expanded, deferred: deferredBatches.has(bridge), observed: false });
  state.active++;
  const context = state.context ??= new AsyncLocalStorage<symbol>();
  return context.run(token, submit);
}

// Only non-expanded, queued input hooks have a visible row in Pi's
// queue mirror. Direct submissions can have identical text but do not
// belong to either lane. Build these lists only for aborts and failures.
function mirroredOrigins(state: DeliveryState, lane: "steer" | "followUp") {
  return state.sources.filter(item => item.lane === lane && !item.expanded);
}

export function queuedInputWatches(bridge: any): DeliveryWatch[] | null {
  const state = deliveryState(bridge);
  if (!state.active || state.overflow) return null;
  const steer = mirroredOrigins(state, "steer");
  const follow = mirroredOrigins(state, "followUp");
  if (steer.length !== bridge.steeringQueue.length || follow.length !== bridge.followUpQueue.length) return null;
  const watches = new Map<symbol, DeliveryWatch>();
  for (const watch of bridge.pendingDeliveries) {
    const attempt = attempts.get(watch);
    if (watch.room === bridge.roomId && attempt?.state === state) watches.set(attempt.token, watch);
  }
  const hits: DeliveryWatch[] = [];
  for (const item of [...steer, ...follow]) {
    const watch = item.token && watches.get(item.token);
    if (!watch) return null;
    hits.push(watch);
  }
  return hits;
}

// A definite rejection can follow the input hook. Retire only its own
// place, even if the adjacent prompt has exactly the same body. Unknown
// outcomes keep their place until the host finishes processing the queue.
export function discardRejectedInput(bridge: any, watch: DeliveryWatch) {
  const attempt = attempts.get(watch);
  if (!attempt || !attempt.observed || attempt.state !== deliveryState(bridge)) return false;
  const { state, token } = attempt;
  const index = state.sources.findIndex(item => item.token === token);
  if (index < 0) return false;
  const source = state.sources[index];
  let changed = false;
  if (source.lane !== "direct" && !source.expanded) {
    const queue = source.lane === "steer" ? bridge.steeringQueue : bridge.followUpQueue;
    const lane = mirroredOrigins(state, source.lane);
    const position = lane.indexOf(source);
    if (lane.length === queue.length && queue[position] === (watch.text || IMAGE_QUEUE_BODY)) {
      queue.splice(position, 1);
      changed = true;
    }
  }
  state.sources.splice(index, 1);
  return changed;
}

/** Disable Node's async tracking once there is nothing to correlate.
 * Other Pi work should not pay for a previously connected viewer. */
export function releaseUserInput(watch: any) {
  const source = attempts.get(watch);
  if (!source) return;
  attempts.delete(watch);
  const state = source.state;
  if (--state.active === 0) {
    state.context?.disable();
    state.context = undefined;
  }
}

export function unknownDelivery(bridge: any, watch: any) {
  releaseUserInput(watch);
  const cid = validCid(watch?.cid);
  if (!cid || !bridge.roomId || watch.room !== bridge.roomId) return;
  bridge.flushPending();
  bridge.sendEvent({ type: "remote_message_unknown", cid, at: Date.now() }, true);
}

/** Every input, including terminal and local RPC submissions, reserves
 * its own place. This prevents a same-text local send from consuming a
 * later remote receipt. No additional body copies survive this hook. */
export function observeUserInput(bridge: any, event: any) {
  if (!bridge.roomId || typeof event?.text !== "string") return;
  if (!bridge.authed && !event.streamingBehavior && !bridge.pendingDeliveries.length) return;
  const state = deliveryState(bridge);
  if (state.overflow) return;
  if (state.sources.length >= 256) {
    state.sources.length = 0;
    state.overflow = true;
    return;
  }
  const shape = deliveryShape(event.text, event.images);
  const lane = event.streamingBehavior === "steer" || event.streamingBehavior === "followUp" ? event.streamingBehavior : "direct";
  let owner: Attempt | undefined;
  if (event.source === "extension") {
    const slot = state.context?.getStore();
    for (const watch of bridge.pendingDeliveries) {
      const source = attempts.get(watch);
      if (!source || source.state !== state || source.observed || watch.room !== bridge.roomId || !sameShape(source.shape, shape)) continue;
      if (source.token === slot) { owner = source; break; }
      // Pi defers submissions made by an agent_settled handler to its
      // own idle loop. Only those explicit submissions can lose their
      // original async context before the input hook runs.
      if (!owner && source.deferred && lane === "direct") owner = source;
    }
  }
  if (owner) owner.observed = true;
  state.sources.push({ token: owner?.token, expanded: !!owner?.expanded, deferred: !!owner?.deferred, lane, shape, at: Date.now() });
  return !!owner?.expanded;
}

/** A busy template expands after the input hook. Use Pi's actual queue
 * preview at the next turn boundary. A different extension may have
 * intercepted a prompt, so queue order alone is never a proof of an
 * expansion. A timestamp excludes later inputs. If more than one input
 * can own the prepared message, keep the association unresolved. */
function observePreparedQueue(state: DeliveryState, messages: any[]) {
  if (!state.sources.some(s => s.token && s.lane !== "direct" && s.expanded)) return;
  const lane = state.sources.some(s => s.lane === "steer") ? "steer" : "followUp";
  const native = state.sources.filter(s => s.lane === lane);
  let index = 0;
  for (const message of messages) {
    if (message?.role !== "user") continue;
    const item = native[index++];
    if (!item) break;
    if (!item.token || !item.expanded || item.prepared || !Number.isSafeInteger(message.timestamp) ||
        message.timestamp < item.at || contentImages(message).length) continue;
    if (native[index] && message.timestamp >= native[index].at) continue;
    const prepared = msgText(message);
    if (!prepared) continue;
    item.prepared = deliveryShape(prepared);
    item.stamp = message.timestamp;
  }
}

function contentImages(message: any) {
  return Array.isArray(message?.content) ? message.content.filter((item: any) => item?.type === "image") : [];
}

function consumeUserOrigin(bridge: any, state: DeliveryState, shape: MessageShape, seen: string, stamp: number | null) {
  if (state.overflow || !state.sources.length) return;
  const slot = state.context?.getStore();
  const direct = slot && state.sources.find(item => item.lane === "direct" && item.token === slot);
  const matches = (item: Origin) => {
    if (item.stamp !== undefined && item.stamp !== stamp) return false;
    if (item.lane !== "direct" && stamp !== null && stamp < item.at) return false;
    if (item.lane === "direct" && item.token && item !== direct && !item.prepared && !item.deferred) return false;
    if (item.prepared && sameShape(item.prepared, shape)) return true;
    if (item.expanded) return false;
    if (sameShape(item.shape, shape)) return true;
    if (!item.token) return false;
    const watch = bridge.pendingDeliveries.find((entry: any) => attempts.get(entry)?.token === item.token);
    if (!watch || item.shape.count !== shape.count) return false;
    // Pi may append image-size hints and resize an image at delivery.
    return !!watch.text && remoteEchoMatchesText(watch.text.trim(), seen.trim()) &&
      (item.shape.images === shape.images || item === direct);
  };
  let owner: Origin | undefined;
  if (direct) {
    if (!matches(direct)) return;
    owner = direct;
  } else {
    const queued = state.sources.find(item => item.lane === "steer") ?? state.sources.find(item => item.lane === "followUp");
    if (queued) {
      if (!matches(queued)) return;
      owner = queued;
    } else {
      // Prefer evidence of a terminal submission over an old unobserved
      // remote entry. A new local prompt must not close a delayed watch.
      owner = state.sources.find(source => !source.token && matches(source)) ?? state.sources.find(matches);
    }
  }
  if (!owner) return;
  state.sources.splice(state.sources.indexOf(owner), 1);
  if (!owner.token) return;
  const watch = bridge.pendingDeliveries.find((entry: any) => attempts.get(entry)?.token === owner.token);
  if (!watch || watch.room !== bridge.roomId || !bridge.dropDeliveryEntry(watch)) return;
  // An acknowledgement may clear the replay record before the send
  // call returns. Keep the acceptance on this exact attempt as well.
  watch.delivered = true;
  const cid = validCid(watch.cid);
  if (cid) {
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_delivered", cid, at: Date.now() }, true);
  }
  return cid;
}

// Pi can await other hooks between start and end. Only a match missing
// a timestamp needs a short grace period. Prefer an exact open pair over
// a repeated end, and either over an ambiguous text-only match.
function matchingStart(starts: StartMark[], shape: MessageShape, stamp: number | null, now: number) {
  let recent: StartMark | undefined;
  for (const mark of starts) {
    if (mark.ended) continue;
    if (stamp !== null && mark.stamp !== null) {
      if (stamp === mark.stamp && sameShape(mark.shape, shape)) return mark;
    } else if (!recent && now - mark.at <= DELIVERY_TIMEOUT_MS && sameShape(mark.shape, shape)) {
      recent = mark;
    }
  }
  if (stamp === null) return recent;
  return starts.find(mark => mark.ended && mark.stamp === stamp && sameShape(mark.shape, shape)) ?? recent;
}

/** Correlate a fresh user entry once. Only a completed user message may
 * carry the resulting cid. A start and its matching end are not two
 * deliveries, even for identical prompts submitted within one tick. */
export function bridgeTrackDelivery(bridge: any, event: any): string | undefined {
  const { type, message } = event;
  if (type === "turn_end" || type === "agent_before_settle") {
    const state = deliveryStates.get(bridge);
    if (state?.active && Array.isArray(event.context?.pendingMessages)) observePreparedQueue(state, event.context.pendingMessages);
    return;
  }
  if (type === "agent_settled") {
    const state = deliveryStates.get(bridge);
    if (state) {
      if (state.active && bridge.pendingMessagesNow() === false) {
        for (const item of state.sources) {
          if (!item.token || item.lane === "direct") continue;
          const watch = bridge.pendingDeliveries.find((p: any) => attempts.get(p)?.token === item.token);
          if (!watch) continue;
          // abort() may settle synchronously, before the editor can be
          // compared with the captured queue. Let the stop resolve first.
          if (bridge.pendingStop) bridge.pendingStop.add(watch);
          else if (bridge.dropDeliveryEntry(watch)) unknownDelivery(bridge, watch);
        }
      }
      state.sources.length = 0;
      state.overflow = false;
    }
    return;
  }
  if (type === "before_agent_start") {
    const slot = deliveryStates.get(bridge)?.context?.getStore();
    if (slot && typeof event.prompt === "string") {
      const origin = deliveryState(bridge).sources.find(v => v.token === slot && v.lane === "direct");
      if (origin) origin.prepared = deliveryShape(event.prompt, event.images);
    }
    return;
  }
  if ((type !== "message_start" && type !== "message_end") || message?.role !== "user") return;
  const state = deliveryState(bridge);
  if (!state.starts.length && !state.sources.length) return;
  const text = msgText(message);
  const images = contentImages(message);
  if (!text && !images.length) return;
  const shape = deliveryShape(text, images);
  const now = performance.now();
  const starts = state.starts;
  const stamp = Number.isFinite(message.timestamp) ? message.timestamp : null;
  if (type === "message_end") {
    const started = matchingStart(starts, shape, stamp, now);
    if (started?.ended) return;
    if (started) {
      started.ended = true;
      started.stamp ??= stamp;
      return started.cid;
    }
  }
  const cid = consumeUserOrigin(bridge, state, shape, text, stamp);
  if (type === "message_end" && stamp === null) return cid;
  if (starts.length >= MAX_USER_MARKS) {
    // Bound both active pairs and duplicate suppression in one ledger.
    const index = starts[0].ended ? 0 : starts.findIndex(mark =>
      mark.ended || (mark.stamp === null && now - mark.at > DELIVERY_TIMEOUT_MS));
    if (index > 0) starts.splice(index, 1);
    else starts.shift();
  }
  starts.push({ stamp, shape, cid, at: now, ended: type === "message_end" });
  if (type === "message_end") return cid;
}
