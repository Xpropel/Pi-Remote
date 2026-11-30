import { RemoteError, remoteErrorCode, validCid } from "./constants";
import { log } from "./diag";
import { DELIVERY_MAX_WAIT_MS, DELIVERY_TIMEOUT_MS, IMAGE_QUEUE_BODY, REMOTE_QUEUE_FULL_TEXT_MAX_BYTES, REMOTE_QUEUE_PENDING_MAX, REMOTE_QUEUE_SOURCE, REMOTE_QUEUE_TERMINAL_MAX, clipQueueBody, contentHasImage, deliveryKey, deliveryMatches, msgText, newRemoteQueueId, normalizeImages, projectRemoteQueueItem, queueBody, remoteQueueTextHash, toModel } from "./event-projection";
import type { RemoteQueueItem, RemoteQueueSegment } from "./event-projection";
import { encryptTextCt, remoteEchoMatchesText, remoteHashOf } from "./crypto";
import { formatBytes } from "./session-files";
import { settingsFilePath, settingsReadFile } from "./config-bridge";

/* ---------- 远程消息注入 ---------- */
/** pi 会同步拒绝不了、只能事后发现的情况先拦下（压缩中 prompt 必抛；没模型必抛） */
export function bridgeCannotPrompt(bridge: any): RemoteError | null {
  if (!bridge.pi) return new RemoteError("not_ready", "扩展未就绪");
  if (bridge.compacting) return new RemoteError("compacting", "pi 正在压缩上下文，消息未注入（压缩结束后重发）");
  try {
    if (bridge.ctx && "model" in bridge.ctx && !bridge.ctx.model) return new RemoteError("no_model", "pi 未选择模型，消息未注入");
  } catch {}
  return null;
}

/** get_commands 清单（pi 扩展 API）；读不到返回 null，调用方不得据此拒绝命令。 */
export function bridgeCommandCatalog(bridge: any): any[] | null {
  try {
    if (!bridge.pi || typeof bridge.pi.getCommands !== "function") return null;
    const list = bridge.pi.getCommands();
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/** 展开注入时判断是不是已注册的扩展命令：扩展命令在 pi 里先于压缩/模型检查执行。 */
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
 * 注入一条 user 消息。pi 的契约（agent-session prompt()）：
 * - deliverAs 只在 pi 正忙时生效，空闲时被忽略、直接开新回合 → **恒传 steer**，
 *   不再"按 busy 预判 → 状态恰好翻转 → already processing"
 * - 扩展面的 pi.sendUserMessage 是 fire-and-forget：异步错误只进 pi 自己的错误通道，扩展收不到。
 *   所以送达只能观察：watchDelivery 等这条 user 消息真正出现（message_start/before_agent_start）
 * - expandPromptTemplates=true 只用于“明确选中 get_commands 里的资源命令”：pi 会展开模板/技能
 *   并直接派发扩展命令。此时最终出现的 user 消息是展开后的文本（扩展命令甚至不产生 user 消息），
 *   不能拿原文回显/等送达，否则会留下幽灵气泡或误报超时；结果看事件流和命令回包。
 */
export function bridgeDeliverText(bridge: any, text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) {
  const expand = options?.expandPromptTemplates === true;
  const queueId = options?.queueId;
  const blocked = bridge.cannotPrompt();
  // 扩展命令不经过模型；模板/技能仍需要模型，压缩中也应拒绝。
  if (blocked && !(expand && bridge.isExtensionCommand(text))) throw blocked;
  // 先在 TUI 通知区展示（不占用用户输入框、不随打字消失），再注入会话
  bridge.notifyRemote(text || "（附图）");
  // 回显先于注入发出：relay 存储里 remote 记录必然排在 pi 的 user message_end 之前，后者才能取代它
  if (!expand) bridge.echoRemote(text, cid);
  // 纯附图不塞空 text 块：content 只带 image 块（与 pi 原生纯附图消息同形）。
  const content = images && images.length ? (text ? [{ type: "text", text }, ...images] : [...images]) : text;
  // 送达观察必须先注册：sendUserMessage 可能同步触发 message_start，注册晚了这条就永远等不到确认。
  // 纯附图没有文本指纹可对（deliveryMatches 对空键恒为 false），注册 watch 只会在超时后误报失败，
  // 故不注册：送达由事件流本身呈现，队列项状态已由 injectRemoteQueueItem 先行标 injected。
  const watch = expand || !text ? null : bridge.watchDelivery(text, cid, queueId);
  // 队列段位是 snake_case（follow_up）；prompt 路径可能是 camelCase（followUp）。
  const deliverAs = behavior === "followUp" || behavior === "follow_up" ? "followUp" : "steer";
  const sendOptions: any = { deliverAs };
  if (expand) sendOptions.expandPromptTemplates = true;
  try {
    const r = bridge.pi.sendUserMessage(content, sendOptions);
    if (r && typeof r.catch === "function") {
      r.catch((e: any) => {
        bridge.markRemoteQueueFailed(queueId, String(e?.message || e), remoteErrorCode(e));
        if (watch && bridge.dropDeliveryEntry(watch)) bridge.failRemote(text, String(e?.message || e), null, cid, remoteErrorCode(e));
        // 展开注入没有待确认气泡，失败只能进日志；同步错误仍会从下面的 throw 变成 command_result。
        else if (expand) log("展开命令注入失败:", String(e?.message || e));
      });
    }
  } catch (e: any) {
    if (watch) bridge.dropDeliveryEntry(watch);
    const m = String(e?.message || e);
    const err = /stale/i.test(m) ? new RemoteError("session_switched", "pi 引用已失效（会话切换/reload），消息未送达") : new RemoteError(remoteErrorCode(e), m);
    // 回显已经发出去了：这里就把它标失败，调用方别再报一次。
    // 展开注入没有回显气泡，让 command_result 直接把错误带回网页。
    bridge.markRemoteQueueFailed(queueId, err.message, err.code);
    if (!expand) bridge.failRemote(text, err.message, null, cid, err.code);
    err.reported = true;
    throw err;
  }
}

/** 按 watchDelivery 返回的那一条精确移除（同文本多条在飞时不误删别的） */
export function bridgeDropDeliveryEntry(bridge: any, entry: any): boolean {
  const i = entry ? bridge.pendingDeliveries.indexOf(entry) : -1;
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export function bridgeDropDelivery(bridge: any, text: string): boolean {
  const k = deliveryKey(text);
  const i = bridge.pendingDeliveries.findIndex((p) => p.key === k);
  if (i < 0) return false;
  clearTimeout(bridge.pendingDeliveries[i].timer);
  bridge.pendingDeliveries.splice(i, 1);
  return true;
}

export async function bridgeInject(bridge: any, text: string, cid?: string) {
  if (!text) return;
  try {
    // 旧式 message 帧没有投递方式：忙时按 steer 进远程缓冲，等回合边界再注入。
    if (!bridge.isIdleNow() || bridge.remoteQueue.some((item) => item.status === "pending")) {
      const blocked = bridge.cannotPrompt();
      if (blocked) throw blocked;
      bridge.enqueueRemoteMessage("steer", text, [], cid);
      if (bridge.isIdleNow()) bridge.flushRemoteQueue("idle");
      return;
    }
    bridge.deliverText(text, "steer", undefined, cid);
  } catch (e: any) {
    if (!e?.reported) bridge.failRemote(text, String(e?.message || e), null, cid, remoteErrorCode(e));
  }
}

export function bridgeWatchDelivery(bridge: any, text: string, cid?: string, queueId?: string): any {
  const entry: any = { text, key: deliveryKey(text), at: Date.now(), timer: null, room: bridge.roomId, cid: cid || null, queueId: queueId || null };
  const check = () => {
    if (!bridge.pendingDeliveries.includes(entry)) return;
    // 还在忙：排队消息要等当前工具/回合结束才被消费，**无条件继续等**。
    // 旧实现用 10 分钟墙钟兜底，pi 跑长回合时会把还没被消费的消息误判失败，
    // 之后消息真被消费也不翻案，网页很容易据此重发一遍。
    if (!bridge.isIdleNow()) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      return;
    }
    // 已空闲：给排队消费留一轮窗口；超过总等待上限仍未出现这条 user 消息才判失败。
    if (Date.now() - entry.at < DELIVERY_MAX_WAIT_MS) {
      entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
      return;
    }
    bridge.pendingDeliveries.splice(bridge.pendingDeliveries.indexOf(entry), 1);
    bridge.markRemoteQueueFailed(entry.queueId, "pi 没有接收这条消息（可能正在压缩、模型/认证不可用，或被其他扩展拦截）", "timeout");
    bridge.failRemote(text, "pi 没有接收这条消息（可能正在压缩、模型/认证不可用，或被其他扩展拦截）", entry.room, entry.cid, "timeout");
  };
  entry.timer = setTimeout(check, DELIVERY_TIMEOUT_MS);
  bridge.pendingDeliveries.push(entry);
  if (bridge.pendingDeliveries.length > 50) {
    const old = bridge.pendingDeliveries.shift();
    if (old) {
      clearTimeout(old.timer);
      bridge.markRemoteQueueFailed(old.queueId, "等待送达确认的消息过多，这条未确认", "busy");
      bridge.failRemote(old.text, "等待送达确认的消息过多，这条未确认", old.room, old.cid, "busy");
    }
  }
  return entry;
}

/** 换会话时，旧会话里还没确认送达的远程消息一律记失败（否则新会话的同文本会把它误结案） */
export function bridgeAbandonDeliveries(bridge: any, error: string) {
  const pending = bridge.pendingDeliveries.splice(0);
  for (const p of pending) {
    clearTimeout(p.timer);
    bridge.markRemoteQueueFailed(p.queueId, error, "session_switched");
    bridge.failRemote(p.text, error, p.room, p.cid, "session_switched");
  }
}

/** 观察到这条 user 消息进入 pi（开回合 / 消费排队）即确认送达。
 *  pi 的 user 消息不带 cid，只能按文本认；同文本有多条在等时先进先出，确认哪条就回哪条的 cid */
export function bridgeTrackDelivery(bridge: any, event: any) {
  if (!bridge.pendingDeliveries.length) return;
  const t = event.type;
  let seen: string | null = null;
  if ((t === "message_start" || t === "message_end") && event.message && event.message.role === "user") seen = msgText(event.message);
  else if (t === "before_agent_start" && typeof event.prompt === "string") seen = event.prompt;
  if (seen === null) return;
  const k = deliveryKey(seen);
  const i = bridge.pendingDeliveries.findIndex((p) => (p.room == null || p.room === bridge.roomId) && deliveryMatches(p.key, k));
  if (i < 0) return;
  const hit = bridge.pendingDeliveries[i];
  clearTimeout(hit.timer);
  bridge.pendingDeliveries.splice(i, 1);
  if (hit.cid && bridge.roomId) {
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_delivered", cid: hit.cid, at: Date.now() }, true);
  }
}

/**
 * 忙时 input：streamingBehavior 为 steer / followUp 才入队。空闲 prompt 不带这个字段，不记。
 * 不改 event.text。调用方必须 return undefined，避免把用户输入当成已处理。
 */
export function bridgeNoteQueuedInput(bridge: any, event: any) {
  if (!event || typeof event !== "object") return;
  const behavior = event.streamingBehavior;
  if (behavior !== "steer" && behavior !== "followUp") return;
  const body = queueBody(event.text, event.images);
  if (body == null) return;
  (behavior === "steer" ? bridge.steeringQueue : bridge.followUpQueue).push(body);
  bridge.publishQueue();
}

/** user 的 message_start 对上就移出（先 steering 后 followUp）。message_end 不移。
 *  这次 message_start 之后，以及 agent_settled：pi 说没有待发就把两侧清掉（对歪的也清）。
 *  纯附图不能靠这一步：pi 1.0.2 正文为空时不从待发数组删除，hasPendingMessages() 一直为真。 */
export function bridgeSyncOutboundQueue(bridge: any, event: any) {
  const t = event && event.type;
  if (t !== "message_start" && t !== "agent_settled") return;
  if (t === "message_start" && event.message && event.message.role === "user") {
    bridge.consumeQueuedUser(event.message);
  }
  bridge.clearQueueIfIdle();
  bridge.publishQueue();
}

/** 纯附图（正文为空且 content 含 image）移出队首占位。有正文的仍只对队首用 deliveryKey/deliveryMatches。
 *  队首是「（附图）」时，跳过连续占位，后面的文字项逐条对上再移出。 */
export function bridgeConsumeQueuedUser(bridge: any, message: any) {
  const seen = msgText(message);
  if (!seen && contentHasImage(message)) {
    if (bridge.shiftPlaceholderHead(bridge.steeringQueue)) return;
    bridge.shiftPlaceholderHead(bridge.followUpQueue);
    return;
  }
  const seenKey = deliveryKey(seen);
  if (bridge.shiftDeliveredText(bridge.steeringQueue, seenKey)) return;
  bridge.shiftDeliveredText(bridge.followUpQueue, seenKey);
}

/** 队首是「（附图）」就移出一格。有正文的队首留给文字匹配。 */
export function bridgeShiftPlaceholderHead(bridge: any, queue: string[]): boolean {
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  queue.shift();
  return true;
}

/** 有正文的项只认队首。队首是「（附图）」且对不上时，跳过连续占位，对上下一条文字就移出那一条。 */
export function bridgeShiftDeliveredText(bridge: any, queue: string[], seenKey: string): boolean {
  if (!seenKey || !queue.length) return false;
  if (deliveryMatches(deliveryKey(queue[0]), seenKey)) {
    queue.shift();
    return true;
  }
  if (queue[0] !== IMAGE_QUEUE_BODY) return false;
  let i = 1;
  while (i < queue.length && queue[i] === IMAGE_QUEUE_BODY) i++;
  if (i >= queue.length) return false;
  if (!deliveryMatches(deliveryKey(queue[i]), seenKey)) return false;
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

/** 两侧都带上，每项 {role, content}。内容没变不发；从有到无发空数组。
 *  镜像里是全文；这一帧每条 content 只留前 8000 字。 */
export function bridgePublishQueue(bridge: any) {
  if (!bridge.roomId) return;
  const sig = JSON.stringify(bridge.steeringQueue) + "\n" + JSON.stringify(bridge.followUpQueue);
  if (sig === bridge.queueSig) return;
  bridge.queueSig = sig;
  const steering = bridge.steeringQueue.map((content) => ({ role: "user", content: clipQueueBody(content) }));
  const followUp = bridge.followUpQueue.map((content) => ({ role: "user", content: clipQueueBody(content) }));
  bridge.forward({ type: "queue_update", steering, followUp }, false);
}

/* ---------- 远程自管待发缓冲 ---------- */

/** queue_get / remote_queue_state 共用的快照形状。 */
export function bridgeRemoteQueueSnapshot(bridge: any): { rev: number; items: any[] } {
  return { rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) };
}

/** 广播整份状态（不增量）。relay 按房间缓存，新 viewer 订阅时补发。 */
export function bridgePublishRemoteQueue(bridge: any) {
  if (!bridge.roomId) return;
  try {
    bridge.forward({ type: "remote_queue_state", rev: bridge.remoteQueueRev, items: bridge.remoteQueue.map(projectRemoteQueueItem) }, false);
  } catch (e: any) {
    log("远程待发状态广播失败:", e?.message);
  }
}

/** 终态只留最近若干条：pending 永远保留，已注入/失败从最旧开始修剪。 */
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

/** 入队后版本 +1 并广播。所有状态变化都走这里，网页只需整帧替换。 */
export function bridgeTouchRemoteQueue(bridge: any) {
  bridge.trimRemoteQueue();
  bridge.remoteQueueRev += 1;
  bridge.publishRemoteQueue();
}

/** 忙时远程消息进入扩展缓冲；返回完整条目供命令回包带 queueId。 */
export function bridgeEnqueueRemoteMessage(bridge: any, segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null): RemoteQueueItem {
  const pending = bridge.remoteQueue.reduce((n, item) => n + (item.status === "pending" ? 1 : 0), 0);
  if (pending >= REMOTE_QUEUE_PENDING_MAX) {
    throw new RemoteError("busy", `远程待发消息已有 ${pending} 条，等前面的消息注入后再试`);
  }
  const item: RemoteQueueItem = {
    id: newRemoteQueueId(),
    segment,
    source: REMOTE_QUEUE_SOURCE,
    text,
    images: Array.isArray(images) ? images.slice() : [],
    status: "pending",
    cid: cid || null,
    at: Date.now(),
  };
  bridge.remoteQueue.push(item);
  bridge.touchRemoteQueue();
  return item;
}

export function bridgeFindRemoteQueueItem(bridge: any, id: string): RemoteQueueItem | undefined {
  return bridge.remoteQueue.find((item) => item.id === id);
}

/** 注入失败/取消/切会话：只改 pending/injected 为 failed（终态），已 failed 不重复写。 */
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

/** 当前房间的待发消息整批失败（停止/切会话）。有 cid 的补一条失败帧，网页乐观气泡能落成失败。 */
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

/** 队列状态（命令 queue_get）：无 id → 整份快照（投影形，正文可能带 truncated 标记）；
 *  带 id → 单条投影；带 id 且 full=true → 单条带全文（R3-3 第 1 项：编辑截断条目时
 *  按需拉取，只走命令回包一次性通道，不进状态帧/relay 补发缓存）。全文超过
 *  REMOTE_QUEUE_FULL_TEXT_MAX_BYTES 时明确报 payload_too_large，不截断冒充全文。 */
export function bridgeCmdQueueGet(bridge: any, args?: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) return bridge.remoteQueueSnapshot();
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "待发消息不存在或已被移除：" + id);
  const projected = projectRemoteQueueItem(item);
  if (args?.full !== true) return { ok: true, rev: bridge.remoteQueueRev, item: projected };
  const bytes = Buffer.byteLength(item.text, "utf8");
  if (bytes > REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "这条待发消息全文约 " + formatBytes(bytes) + "，超过单条全文拉取上限 " + formatBytes(REMOTE_QUEUE_FULL_TEXT_MAX_BYTES) + "；请在本机查看全文");
  }
  return { ok: true, rev: bridge.remoteQueueRev, item: { ...projected, text: item.text, truncated: false, textLen: item.text.length } };
}

/** queue_edit：只改 pending 的正文，id、段位、来源、图片、数组位置都不动。
 *  乐观并发（C-8）：args.baseHash 是编辑方开始编辑时拿到的全文指纹，带了就必须
 *  与现值一致——他端在此期间改过即明确报 queue_conflict，让 UI 提示重拉，
 *  不许旧稿无声覆盖。不带 baseHash 的老客户端不校验（兼容口径，与 A-6 同路）。 */
export function bridgeCmdQueueEdit(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_edit 需要 id");
  const text = typeof args?.text === "string" ? args.text : "";
  if (!text.trim()) throw new RemoteError("bad_args", "queue_edit 需要非空 text");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "待发消息不存在或已被移除：" + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "这条消息已注入 pi，不能修改或取消");
  const baseHash = typeof args?.baseHash === "string" ? args.baseHash : "";
  if (baseHash && baseHash !== remoteQueueTextHash(item.text)) {
    throw new RemoteError("queue_conflict", "这条待发消息已被其他端修改，请重新加载全文后再编辑");
  }
  item.text = text;
  item.updatedAt = Date.now();
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** queue_cancel：只删除 pending；已注入/失败明确拒绝，不伪装成功。
 *  删除前先把对象置为取消终态：cmdQueueSend 在打断 pi 的等待窗口里持有同一条引用，
 *  取消后它必须能看到「已取消」，不能再按 pending 注入。 */
export function bridgeCmdQueueCancel(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_cancel 需要 id");
  const index = bridge.remoteQueue.findIndex((item) => item.id === id);
  if (index < 0) throw new RemoteError("not_found", "待发消息不存在或已被移除：" + id);
  const item = bridge.remoteQueue[index];
  if (item.status !== "pending") throw new RemoteError("queue_locked", "这条消息已注入 pi，不能修改或取消");
  item.status = "failed";
  item.canceled = true;
  item.error = "这条待发消息已被取消";
  item.code = "aborted";
  item.updatedAt = Date.now();
  bridge.remoteQueue.splice(index, 1);
  bridge.touchRemoteQueue();
  return { ok: true, rev: bridge.remoteQueueRev, id };
}

/** 把一条 pending 交给 pi；先落 injected 再注入，成功后不可再编辑。
 *  注入失败由 deliverText 的同步/异步路径按 queueId 标 failed。 */
export function bridgeInjectRemoteQueueItem(bridge: any, item: RemoteQueueItem, forceSteer = false) {
  // 注入前复查：条目必须仍在队列且仍是 pending。打断等待期间被取消/被清空的条目，
  // 即使调用方还握着旧引用，也绝不注入（取消了的消息发出去是最伤信任的竞态）。
  if (item.status !== "pending" || item.canceled || !bridge.remoteQueue.includes(item)) return;
  const blocked = bridge.cannotPrompt();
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
    // deliverText 同步失败时已经发过 remote_message_failed；这里只补队列状态。
    bridge.markRemoteQueueFailed(item.id, String(e?.message || e), remoteErrorCode(e));
  }
}

/** queue_send：用户明确点“立即发送”，先打断当前 run，再把这条消息作为新 prompt 送达。
 *  pi 的 steer 只是在当前 assistant turn 的工具结束后插入，不会中断正在跑的工具；
 *  真正的“立即”必须先 abort，等会话空闲后再发送。 */
export async function bridgeCmdQueueSend(bridge: any, args: any) {
  const id = typeof args?.id === "string" ? args.id : "";
  if (!id) throw new RemoteError("bad_args", "queue_send 需要 id");
  const item = bridge.findRemoteQueueItem(id);
  if (!item) throw new RemoteError("not_found", "待发消息不存在或已被移除：" + id);
  if (item.status !== "pending") throw new RemoteError("queue_locked", "这条消息已注入 pi，不能修改或取消");
  const interrupt = args?.interrupt !== false;
  if (interrupt && !bridge.isIdleNow()) {
    if (!bridge.ctx || typeof bridge.ctx.abort !== "function") {
      throw new RemoteError("unsupported", "当前上下文不支持中断，无法立即发送");
    }
    bridge.remoteQueueInterrupting = true;
    try {
      bridge.noteTurnStopped("remote");
      const r = bridge.ctx.abort();
      if (r && typeof r.then === "function") await r;
      const t0 = Date.now();
      let idle = false;
      while (Date.now() - t0 < 10000) {
        try { idle = typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : true; } catch { idle = true; }
        if (idle) break;
        await new Promise((res) => setTimeout(res, 150));
      }
      if (!idle) throw new RemoteError("busy", "中断当前操作超时，消息仍在待发中；请稍后重试");
    } finally {
      bridge.remoteQueueInterrupting = false;
    }
  }
  // abort 等待期间条目可能被取消（queue_cancel 是插队命令）或被停止/切会话标失败：
  // 先复查再注入，绝不把用户已取消的消息发出去。
  if (item.canceled || (item.status === "pending" && !bridge.remoteQueue.includes(item))) {
    // 取消是用户意图，不是发送失败：按取消成功收尾，别给网页弹一条误导性的错误。
    return { ok: true, canceled: true, rev: bridge.remoteQueueRev, id: item.id };
  }
  // 并发的另一条 queue_send 已经把它发出去：保持旧行为，按已注入成功返回。
  if (item.status === "injected") return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
  if (item.status !== "pending") throw new RemoteError(item.code || "internal", item.error || "注入失败");
  // 复查通过：abort 完成后标记 injected 并发送，失败会落 failed。
  bridge.injectRemoteQueueItem(item, true);
  if (item.status === "failed") throw new RemoteError(item.code || "internal", item.error || "注入失败");
  return { ok: true, rev: bridge.remoteQueueRev, item: projectRemoteQueueItem(item) };
}

/** 回合边界注入：turn_end 只放行 steer；agent_settled/空闲时按数组顺序放行全部。
 *  第一条还没到可注入段位就停住，绝不跳过它去注入后面的消息（保序）。 */
export function bridgeFlushRemoteQueue(bridge: any, kind: "turn_end" | "settled" | "idle" = "idle") {
  if (bridge.remoteQueueFlushing || bridge.remoteQueueInterrupting || !bridge.roomId) return;
  const allowFollowUp = kind !== "turn_end";
  const batch: RemoteQueueItem[] = [];
  for (const item of bridge.remoteQueue) {
    if (item.status !== "pending") continue;
    if (item.segment === "follow_up" && !allowFollowUp) break;
    batch.push(item);
  }
  if (!batch.length) return;
  bridge.remoteQueueFlushing = true;
  try {
    for (const item of batch) {
      if (item.status !== "pending") continue;
      bridge.injectRemoteQueueItem(item);
    }
  } finally {
    bridge.remoteQueueFlushing = false;
  }
}

/** 会话结束/换代：缓冲不跨会话。旧房间的 pending 记失败，有 cid 的补失败帧。 */
export function bridgeResetRemoteQueueForSession(bridge: any, error: string, code: string, room?: string | null) {
  bridge.failAllPendingRemoteQueue(error, code, room);
  if (bridge.remoteQueue.length) {
    bridge.remoteQueue = [];
    bridge.remoteQueueRev += 1;
  }
  bridge.publishRemoteQueue();
}

/** 注入失败回报：UI 把对应气泡标记为失败（否则双方静默分叉）。
 *  目标房间已不是当前房间（会话切换窗口）→ 顶层帧，relay 按 room 路由给原房间的观众 */
export function bridgeFailRemote(bridge: any, text: string, error: string, room?: string | null, cid?: string | null, code?: string) {
  log("注入失败:", error);
  const target = room || bridge.roomId;
  if (!target) return;
  // Phase 3 (tier b): for an enc room the failure frame must not carry
  // the plaintext either -- the relay retires the pending echo by cid /
  // h, mirroring markRemoteFailed's cid-first discipline. The matched
  // echo entry is consumed so a later identical user message cannot
  // inherit its echoH.
  const encEntry = target === bridge.roomId ? bridge.encEntry(target) : null;
  if (encEntry) {
    let i = -1;
    if (cid) i = bridge.pendingRemoteEchoes.findIndex((p) => p.cid === cid);
    if (i < 0) {
      for (let j = bridge.pendingRemoteEchoes.length - 1; j >= 0; j--) {
        if (remoteEchoMatchesText(bridge.pendingRemoteEchoes[j].text, text)) { i = j; break; }
      }
    }
    const hit = i >= 0 ? bridge.pendingRemoteEchoes.splice(i, 1)[0] : null;
    const extra: any = { code: code || "internal", enc: 1, h: hit ? hit.h : remoteHashOf(encEntry.rck, text) };
    if (cid) extra.cid = cid;
    if (target !== bridge.roomId) {
      // Failure frames are business traffic too: local bookkeeping (the
      // echo consumption above) still happens pre-auth, the wire send
      // waits for auth_result ok.
      if (bridge.authed) bridge.send({ type: "remote_message_failed", room: target, error, ...extra }, { essential: true });
      return;
    }
    bridge.flushPending();
    bridge.sendEvent({ type: "remote_message_failed", error, at: Date.now(), ...extra }, true);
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

/** 远程消息回显：发送方以外的观众立刻看到"谁发了什么"；pi 随后的同文本 user message_end 会取代它 */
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
    bridge.pendingRemoteEchoes.push({ text, h, cid: cid || null });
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

/** set_model：**必须传模型对象**——[探针 probe11] 实测 `pi.setModel(provider, modelId)`
 *  两参形式返回 false 且是 no-op（早期实现因此从未真正切过模型，E2E 也只断言了自定义 ok）。
 *  正确做法：先把 provider+modelId 解析成 modelRegistry 里的模型对象再 setModel(obj)。 */
export async function bridgeCmdSetModel(bridge: any, args: any) {
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  let target: any = null;
  // 官方解析路径：modelRegistry.find(provider, modelId)（preset.ts:134）；
  // find 不可用时回退 getAll() 线性查找。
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
  if (!target) throw new RemoteError("not_found", "找不到模型：" + args.provider + "/" + args.modelId + "（用 get_available_models 拿可用清单）");
  // **必须 await**：pi.setModel 是异步的（preset.ts:136 `await pi.setModel(model)`）——
  // 早期实现没 await，读到的是切换前的 ctx.model，且 model_select 事件还没发出来。
  const ok = await bridge.pi.setModel(target);
  if (ok === false) throw new RemoteError("internal", "模型切换被拒绝（pi.setModel 返回 false）");
  // 官方 set_model 返回完整 Model 对象（rpc-commands.md §set_model）
  return { ok: true, switched: true, model: toModel(bridge.ctx ? bridge.ctx.model : null) };
}

/** pi 官方 RPC 的 prompt / steer / follow_up（rpc-commands.md §Prompting）：
 *  同一注入通道（pi.sendUserMessage），deliverAs 即官方 streamingBehavior。
 *  忙而未指定行为 = 官方错误语义（报错让调用方选 steer/followUp，不擅自默认）。 */
export async function bridgeCmdSendLike(bridge: any, kind: string, args: any) {
  const text = String((args && (args.message ?? args.text)) ?? "").trim();
  // pi.sendUserMessage 的图片走 content 数组（[{type:"text"}, {type:"image",data,mimeType}]），没有 options.images
  const images = normalizeImages(args && args.images);
  // P3-2：纯图片可发送——正文为空但带图片时放行；无图无文仍按旧口径报错。
  if (!text && !images.length) throw new RemoteError("bad_args", kind + " 需要 message");
  let behavior = String((args && args.streamingBehavior) || "").trim();
  if (kind === "steer") behavior = "steer";
  if (kind === "follow_up") behavior = "followUp";
  // 只有 prompt 能派发扩展命令（官方 rpc-commands.md §Prompting）；
  // 且只有网页明确选中 get_commands 里的命令时才打开展开，普通以 / 开头的正文永远不展开。
  const expandPromptTemplates = kind === "prompt" && !!args && args.expandPromptTemplates === true;
  if (expandPromptTemplates) {
    const catalog = bridge.commandCatalog();
    if (catalog) {
      const name = text.replace(/^\//, "").split(/\s+/, 1)[0];
      if (!name || !catalog.some((c: any) => c && String(c.name) === name)) {
        throw new RemoteError("not_found", "本机没有可执行的命令：" + text.split(/\s+/, 1)[0] + "（用 get_commands 刷新清单）");
      }
    }
  }
  const idle = bridge.isIdleNow();
  if (!idle && behavior !== "steer" && behavior !== "followUp") {
    throw new RemoteError("busy", "会话正忙：请指定 streamingBehavior（steer=当前回合后插入 / followUp=等结束后）");
  }
  const cid = validCid(args && args.cid);
  const hasPending = bridge.remoteQueue.some((item) => item.status === "pending");
  // 忙时远程 steer / follow_up 不再交给 pi 原生队列，而是进扩展自管缓冲：可编辑、可取消、可重放。
  // expandPromptTemplates 是命令/模板派发，不进缓冲。
  if (!idle && !expandPromptTemplates && (behavior === "steer" || behavior === "followUp")) {
    const blocked = bridge.cannotPrompt();
    if (blocked) throw blocked;
    const item = bridge.enqueueRemoteMessage(behavior === "followUp" ? "follow_up" : "steer", text, images, cid);
    return { disposition: "queued", queueId: item.id, queue: bridge.remoteQueueSnapshot() };
  }
  // 空闲但仍有未注入的远程待发：先按序放行，避免新 prompt 抢到它们前面。
  if (idle && hasPending) bridge.flushRemoteQueue("idle");
  let imagesBlocked = false;
  if (images && images.length > 0) {
    try {
      imagesBlocked = settingsReadFile(settingsFilePath()).settings?.images?.blockImages === true;
    } catch {
      imagesBlocked = false;
    }
  }
  if (imagesBlocked) {
    throw new RemoteError("bad_args", "已在设置中开启「禁止发送图片」");
  }
  bridge.deliverText(text, behavior || "steer", images, cid, { expandPromptTemplates });
  return expandPromptTemplates ? { disposition: idle ? "started" : "queued", expanded: true } : { disposition: idle ? "started" : "queued" };
}

/** 中断前有没有待发。读不到就当没有，避免误发 queue_update / remote_message_failed。 */
export function bridgePendingMessagesNow(bridge: any): boolean | null {
  try {
    const fn = bridge.ctx && bridge.ctx.hasPendingMessages;
    if (typeof fn !== "function") return null;
    return !!fn.call(bridge.ctx);
  } catch {
    return null;
  }
}

/** 终端输入框。没有 UI，或读不到字符串正文时返回 null，调用方不得 setEditorText。 */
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

/** pi TUI restoreQueuedMessagesToEditor：排队在前、原输入在后，整段 trim 为空则丢掉，中间空一行。 */
export function bridgeTuiJoinedQueue(bridge: any, queued: string[], currentText: string): string {
  const queuedText = queued.join("\n\n");
  return [queuedText, currentText].filter((t) => t.trim()).join("\n\n");
}

/** abort 会改待发和输入框，先留下队列副本和中断前的草稿。 */
export function bridgeCaptureAbortQueue(bridge: any): { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null } {
  const editor = bridge.editorTextApi();
  return {
    pending: bridge.pendingMessagesNow(),
    queued: bridge.steeringQueue.concat(bridge.followUpQueue),
    beforeText: editor ? editor.get() : null,
    editor,
  };
}

/** 队列副本每一条都要独占一条待确认的远程送达。对不上就整批放弃。 */
export function bridgeMatchQueueDeliveries(bridge: any, queued: string[]): any[] | null {
  const used = new Set<any>();
  const hits: any[] = [];
  for (const body of queued) {
    const seenKey = deliveryKey(body);
    const hit = bridge.pendingDeliveries.find((p) => !used.has(p) && (p.room == null || p.room === bridge.roomId) && deliveryMatches(p.key, seenKey));
    if (!hit) return null;
    used.add(hit);
    hits.push(hit);
  }
  return hits;
}

/**
 * 网页停止后，TUI 把 steer/followUp 拼进终端输入框并清掉待发。
 * 仅当中断前有待发、返回后没有，且副本全能对上远程送达、输入框等于这份拼接时：
 * 把输入框恢复成中断前的草稿，这些送达记为已停止，再清空扩展队列镜像。
 * 副本是完整正文：输入框里是全文时不能拿发给网页的前 8000 字去对。
 * 中断后仍有待发、没有 UI、或对不上输入框时不改输入框。没有待发时不发队列或失败帧。
 */
export function bridgeHandBackAbortedQueue(bridge: any, snap: { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null }): void {
  try {
    if (snap.pending !== true) return;
    if (bridge.pendingMessagesNow() !== false) return;
    const editor = snap.editor;
    if (!editor || snap.beforeText === null) return;
    const hits = bridge.matchQueueDeliveries(snap.queued);
    if (!hits) return;
    const afterText = editor.get();
    if (afterText === null || afterText !== bridge.tuiJoinedQueue(snap.queued, snap.beforeText)) return;
    editor.set(snap.beforeText);
    for (const hit of hits) {
      bridge.dropDeliveryEntry(hit);
      bridge.failRemote(hit.text, "已停止，这条排队消息没有送进会话", hit.room, hit.cid, "aborted");
    }
    bridge.steeringQueue.length = 0;
    bridge.followUpQueue.length = 0;
    bridge.publishQueue();
  } catch (e: any) {
    log("交回远程排队失败:", e?.message);
  }
}

/** pi 官方 RPC abort（rpc-commands.md §abort）：abort 并等会话空闲。
 *  abort 不进串行队列（IMMEDIATE_COMMANDS）：排在被中断的命令后面就永远中断不了。
 *  等待有 10s 上限（relay 给 abort 的超时是 20s）。
 *  TUI 的 abort 会把待发拼进输入框；远程排队要在 abort 返回后交回。 */
export async function bridgeCmdAbort(bridge: any) {
  if (!bridge.ctx || typeof bridge.ctx.abort !== "function") throw new RemoteError("unsupported", "当前上下文不支持 abort");
  bridge.noteTurnStopped("remote");
  const snap = bridge.captureAbortQueue();
  const r = bridge.ctx.abort();
  if (r && typeof r.then === "function") await r;
  bridge.handBackAbortedQueue(snap);
  // 用户按了停止：待发缓冲不再自动注入，否则 agent_settled 会立刻把它们又送进去。
  bridge.failAllPendingRemoteQueue("已停止，待发消息没有送进会话", "aborted");
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    let idle = true;
    try { idle = typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : true; } catch { idle = true; }
    if (idle) break;
    await new Promise((res) => setTimeout(res, 150));
  }
  return { ok: true };
}
