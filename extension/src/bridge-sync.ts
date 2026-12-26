import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FRAME_MAX_BYTES, INTERNAL_EVENTS, PROTOCOL, RECONNECT_MIN, validCid } from "./constants";
import { canonicalCwd, currentPiVersion, deviceIdentity, log } from "./diag";
import { replayMessageReceipts } from "./bridge-queue";
import { bridgePrefetchMessageFiles, bridgeInvalidateFileCacheForTool } from "./file-prefetch";
import { NOTIFY_PROJECTED, OVERSIZE_STRING_KEEP, hashOf, mirrorMessages, projectEvent, projectNotifyEvent, shrinkDeep, stoppedMarkable, truncateStringsDeep } from "./event-projection";
import { contentHashOf, decryptTextCt, remoteHashOf, sealBody, shrinkImagesWithBudget, signAuthChallenge } from "./crypto";
import { piSessionSources } from "./session-files";
import { usageEmptySnapshot, usageScanSnapshot } from "./usage-scanner";
import { profileRuntimeOverrides } from "./config-io";
import { settingsAgentDir, settingsFilePath, settingsReadFile } from "./config-bridge";

export function bridgeRoomPayload(bridge: any) {
  const idn = deviceIdentity(process.env, bridge.platform);
  const room: any = {
    id: bridge.roomId,
    label: bridge.sessionName || (bridge.cwd ? bridge.cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() : null) || bridge.roomId,
    // When unnamed, label falls back to folder name; pass sessionName separately (null = unnamed) so relay sets room.name properly
    sessionName: bridge.sessionName || null,
    cwd: bridge.cwd ? canonicalCwd(bridge.cwd, bridge.platform) : bridge.cwd,
    epoch: bridge.gen,
    instance: bridge.instance,
    generation: bridge.generation,
    accountId: idn.accountId,
    deviceName: idn.deviceName,
    platform: idn.platform,
  };
  if (bridge.launchId && bridge.roomId) {
    bridge.launchRoomId ??= bridge.roomId;
    if (bridge.launchRoomId === bridge.roomId) room.launchId = bridge.launchId;
    else bridge.launchId = "";
  }
  if (idn.deviceId) room.deviceId = idn.deviceId;
  const piVersion = currentPiVersion();
  if (piVersion) room.piVersion = piVersion;
  // Phase 3 (tier b): room content meta rides the registration frame --
  // room.enc / room.ackFp / room.rckWrap, mirroring the store meta
  // record's fields (design section 5). Keep a migration's proposed
  // metadata out of registration, including retries after a lost reply.
  if (bridge.contentReady() && bridge.roomId && !bridge.plainHistoryRooms.has(bridge.roomId)) {
    const entry = bridge.ensureRoomKey(bridge.roomId);
    if (entry) {
      room.enc = 1;
      room.ackFp = entry.ackFp;
      room.rckWrap = entry.rckWrap;
    }
  }
  return room;
}

/** Branch epoch bump: increment epoch and re-register (relay resets store -> replies 0 items -> full seed).
 *  Must bump before syncing; pushing a snapshot first would merge old and new branches. */
export function bridgeBumpEpoch(bridge: any, reason: string) {
  bridge.gen += 1;
  log("Session epoch ->", bridge.gen, "(", reason, ")");
  bridge.requestSync(reason, true);
}

export function bridgeClearSessionContextDirty(bridge: any) {
  bridge.sessionContextDirty = false;
  bridge.preSwitchMessages = [];
  bridge.sessionSwitchAt = 0;
}

export function bridgeSnapshotPreSwitchContext(bridge: any, sm: any) {
  if (!bridge.sessionContextDirty) {
    const built = bridge.safeRead(() => (sm && typeof sm.buildSessionContext === "function" ? sm.buildSessionContext() : null), null);
    bridge.preSwitchMessages = Array.isArray(built?.messages)
      ? built.messages.filter((m: any) => m && m.role !== "system")
      : [];
  }
  bridge.sessionSwitchAt = Date.now();
}

export function bridgeMarkSessionContextDirty(bridge: any, commandCtx?: any) {
  bridge.sessionContextDirty = true;
  const roots = [commandCtx, bridge.ctx, bridge.pi];
  const targets = new Set<any>();
  for (const r of roots) {
    if (!r || typeof r !== "object") continue;
    targets.add(r);
    if (r.session && typeof r.session === "object") targets.add(r.session);
    if (r.agentSession && typeof r.agentSession === "object") targets.add(r.agentSession);
    if (r.owner && typeof r.owner === "object") {
      if (r.owner.session && typeof r.owner.session === "object") targets.add(r.owner.session);
      if (r.owner.agentSession && typeof r.owner.agentSession === "object") targets.add(r.owner.agentSession);
    }
  }
  for (const t of targets) {
    try { if (typeof t.clearQueue === "function") t.clearQueue(); } catch {}
    try { if (typeof t.refreshContext === "function") t.refreshContext(); } catch {}
  }
}

export function bridgeContextMsgKey(bridge: any, m: any): string {
  if (!m || typeof m !== "object") return "";
  try {
    return JSON.stringify([
      m.role || "",
      typeof m.timestamp === "number" ? m.timestamp : null,
      m.toolCallId ?? null,
      m.toolName ?? null,
      m.content ?? null,
    ]);
  } catch {
    return String(m.role || "") + ":" + String(m.timestamp ?? "");
  }
}

export function bridgeReconcileDirtyContext(bridge: any, canonical: any[], rawIncoming: any[]): any[] {
  const incoming = Array.isArray(rawIncoming) ? rawIncoming.filter((m: any) => m && m.role !== "system") : [];
  if (!incoming.length) return canonical;
  const canKeys = canonical.map((m) => bridge.contextMsgKey(m));
  const incKeys = incoming.map((m) => bridge.contextMsgKey(m));
  const preKeys = bridge.preSwitchMessages.map((m) => bridge.contextMsgKey(m));
  const startsWithKeys = (arr: string[], prefix: string[]) =>
    prefix.length > 0 && arr.length >= prefix.length && prefix.every((k, i) => arr[i] === k);

  let postSwitch: any[] = [];
  if (startsWithKeys(incKeys, preKeys) && !startsWithKeys(canKeys, preKeys)) {
    postSwitch = incoming.slice(preKeys.length);
  } else if (startsWithKeys(incKeys, canKeys)) {
    postSwitch = incoming.slice(canKeys.length);
  } else {
    const staleCounts = new Map<string, number>();
    for (const k of preKeys) staleCounts.set(k, (staleCounts.get(k) || 0) + 1);
    for (const k of canKeys) {
      const c = staleCounts.get(k) || 0;
      if (c > 0) staleCounts.set(k, c - 1);
    }
    let skippingPrefix = true;
    for (let i = 0; i < incoming.length; i++) {
      const m = incoming[i];
      if (bridge.sessionSwitchAt > 0 && typeof m.timestamp === "number") {
        if (m.timestamp < bridge.sessionSwitchAt) continue;
        postSwitch.push(m);
        continue;
      }
      if (skippingPrefix && preKeys.length > 0) {
        const k = incKeys[i];
        const sc = staleCounts.get(k) || 0;
        if (sc > 0 && (preKeys.length === 1 ? incoming.length > 1 : true)) {
          staleCounts.set(k, sc - 1);
          continue;
        }
        skippingPrefix = false;
      }
      postSwitch.push(m);
    }
  }

  const postKeys = postSwitch.map((m) => bridge.contextMsgKey(m));
  let overlap = 0;
  const maxOverlap = Math.min(canKeys.length, postKeys.length);
  for (let len = maxOverlap; len > 0; len--) {
    let match = true;
    for (let j = 0; j < len; j++) {
      if (canKeys[canKeys.length - len + j] !== postKeys[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      overlap = len;
      break;
    }
  }
  return overlap > 0 ? [...canonical, ...postSwitch.slice(overlap)] : [...canonical, ...postSwitch];
}

/** Called on session_start / after session switch: bind current session and align mirror. Swallow all exceptions —
 *  throwing here escapes into pi's event dispatch and breaks the extension runtime. */
export function bridgeBindSession(bridge: any, ctx: any, opts?: { preserveContextDirty?: boolean }) {
  try {
    bridge.ctx = ctx;
    const sm = ctx?.sessionManager;
    const id = sm?.sessionId || sm?.sessionFile || null;
    if (!id) {
      log("Could not obtain sessionId; skipping bind");
      return;
    }
    const previousId = bridge.roomId;
    const changed = id !== bridge.roomId;
    if (!opts?.preserveContextDirty && changed) {
      bridge.clearSessionContextDirty();
    }
    if (changed) {
      // Release omitted images and their queued events under the old
      // room ID. The incoming context will publish its own usage below.
      if (bridge.pendingImageAddress) {
        bridge.pendingImageAddress.afterUsage = false;
        bridge.finishImageAddress(null);
      }
      bridge.flushPending();
      // Pending deliveries belong to the old session; fail them so a longer prefix match in the new session can't falsely confirm them
      if (bridge.roomId) bridge.abandonDeliveries("Target session changed; message was not injected");
      // Remote pending queue does not cross sessions: fail old pending items and start empty
      if (bridge.roomId) bridge.resetRemoteQueueForSession("Target session changed; pending message was not injected", "session_switched", bridge.roomId);
      bridge.closeActiveShell("session_switched");
      bridge._lastUsagePayload = "";
      // "Allow for this session" approval entries live only within this session (section 4.3)
      bridge.approvalSessionAllow.clear();
      // Phase 3: remote echoes belong to the old room (its relay-side
      // pending records retire with that room), and a pending migration
      // only ever refers to the room it was started for.
      bridge.startedUserMessages.length = 0;
      bridge.pendingMessageReceipts.clear();
      bridge.pendingRemoteEchoes = [];
      if (bridge.migrationPending && bridge.migrationPending.roomId !== String(id)) bridge.migrationPending = null;
    }
    bridge.roomId = String(id);
    if (changed) {
      bridgeResetRetryState(bridge);
      bridge.lastReplyAt = 0;
      bridgeCancelIdleKill(bridge);
    }
    bridge.cwd = sm?.cwd || ctx?.cwd || null;
    const name = (sm && typeof sm.getSessionName === "function" ? sm.getSessionName() : null) || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null;
    bridge.sessionName = name ? String(name) : null;
    bridge.nameDirty = true;
    log("Bound session:", bridge.roomId, bridge.sessionName ? `(${bridge.sessionName})` : "");
    bridge.requestSync(changed ? "session_switch" : "bind", true);
    bridge.pushUsage("bind");
    try { bridge.noteSessionBound(changed, previousId); } catch (err: any) { log("Manifest report scheduling failed:", err?.message); }
    // Install dialog tap after session_start (host has called setUIContext): observe layer, transparent locally
    try { bridge.installDialogTap(); } catch (err: any) { log("dialog tap install scheduling failed:", err?.message); }
    // ask_user active set is session-scoped: replay switch intent and conflict check on each session
    try { bridge.syncAskUserActivation(); } catch {}
  } catch (e: any) {
    // sessionManager getter throws directly when runtime is stale (assertActive)
    log("Failed to bind session (runtime may be stale; ignored):", e?.message);
  }
}

/** Mirror messages = current branch path (mirrorMessages); getter throws when runtime is stale */
export function bridgeMirror(bridge: any): any[] | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return null;
  return mirrorMessages(sm.getBranch() || []);
}

/** Request sync: register=true sends room_register (bind/epoch/reconnect), else lightweight sync.
 *  After relay replies room_registered {msgCount, firstHash, lastHash}, syncSnapshot decides what to send.
 *  Older relays that don't reply fall back to a full snapshot after timeout. */
export function bridgeRequestSync(bridge: any, reason: string, register = false) {
  // Pre-auth calls must not emit room_register/sync either: until
  // auth_result ok the relay has not accepted this connection (the
  // post-auth catch-up in onAuthSuccess re-registers the current room,
  // so nothing is lost by waiting).
  if (!bridge.roomId || !bridge.connected || !bridge.authed) return;
  bridge.flushPending();
  if (register || !bridge.relayV3) bridge.send({ type: "room_register", room: bridge.roomPayload() }, { essential: true });
  else bridge.send({ type: "sync", room: bridge.roomId }, { essential: true });
  if (bridge.syncTimer) clearTimeout(bridge.syncTimer);
  bridge.syncTimer = setTimeout(() => {
    bridge.syncTimer = null;
    log("relay did not reply room_registered; pushing full snapshot (", reason, ")");
    bridge.pushSnapshot(reason);
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
  }, bridge.relayV3 ? 5000 : 2500);
}

/** Debounced sync probe: terminal `!cmd` (bashExecution) and flushed pending messages skip message_end, so verify by hash afterward. */
export function bridgeScheduleProbe(bridge: any, ms: number) {
  if (!bridge.relayV3 || !bridge.roomId) return;
  if (bridge.probeTimer) clearTimeout(bridge.probeTimer);
  bridge.probeTimer = setTimeout(() => {
    bridge.probeTimer = null;
    bridge.requestSync("probe");
  }, ms);
}

/** Check whether relay's stored slice matches a contiguous range [j-n+1, j] of local mirror L.
 *  Both head and tail hashes must match, plus every hash in tailHashes when provided (prevents duplicate appends on repeated content).
 *  Usually j = n-1; truncated snapshots start further into L. */
export function bridgeAlignTail(bridge: any, L: any[], info: any, hashFn: (m: any) => string = hashOf): number {
  const n = Number(info.msgCount) || 0;
  if (n <= 0 || L.length < n || !info.lastHash || !info.firstHash) return -1;
  const tail = Array.isArray(info.tailHashes) ? info.tailHashes.filter((h: any) => typeof h === "string" && h) : [];
  const hashes: string[] = new Array(L.length);
  const hAt = (i: number) => (hashes[i] !== undefined ? hashes[i] : (hashes[i] = hashFn(L[i])));
  const fits = (j: number) => {
    if (j - n + 1 < 0 || hAt(j) !== info.lastHash || hAt(j - n + 1) !== info.firstHash) return false;
    if (tail.length && j - tail.length + 1 < 0) return false;
    for (let t = 0; t < tail.length; t++) if (hAt(j - tail.length + 1 + t) !== tail[t]) return false;
    return true;
  };
  if (fits(n - 1)) return n - 1;
  for (let j = L.length - 1; j > n - 1; j--) if (fits(j)) return j;
  return -1;
}

export function bridgeSyncSnapshot(bridge: any, info: any) {
  try {
    if (!bridge.roomId) return;
    const L = bridge.mirror();
    if (!L) return;
    // Phase 3: for an enc room the relay anchors on envelope h values,
    // not hashOf. Accept both field spellings (lastHash/firstHash with
    // hashOf values in plaintext mode; lastH/firstH/tailHs with h values
    // in enc mode) and align with the matching hash function.
    const enc = bridge.encEntry(bridge.roomId);
    const norm = {
      ...info,
      msgCount: Number(info.msgCount) || 0,
      lastHash: info.lastH ?? info.lastHash,
      firstHash: info.firstH ?? info.firstHash,
      tailHashes: info.tailHs ?? info.tailHashes,
    };
    const n = norm.msgCount;
    // Even matching end anchors cannot verify a damaged middle record.
    // A full replay restores the live view without replacing suspect files.
    if (n === 0 || info.historyIncomplete === true) {
      if (L.length) bridge.pushSnapshot("seed", L);
      return;
    }
    const j = bridge.alignTail(L, norm, enc ? (m: any) => contentHashOf(enc.rck, shrinkImagesWithBudget(m)) : undefined);
    if (j >= 0) {
      const tail = L.slice(j + 1);
      if (!tail.length) return;
      const payload = enc
        ? bridge.serializeSnapshot(
            tail.map((m) => sealBody(enc.rck, shrinkImagesWithBudget(m))),
            { mode: "append", base: { count: n, hash: norm.lastHash }, enc: 1 },
            false,
            undefined,
            true,
          )
        : bridge.serializeSnapshot(tail.map((m) => shrinkDeep(m)), { mode: "append", base: { count: n, hash: norm.lastHash } });
      if (payload) {
        bridge.sendRaw(payload.json, { essential: true }, "snapshot");
        log("Appended mirror tail:", tail.length, "items");
        return;
      }
    }
    log("Mirror not contiguous with relay (relay", n, "items, local", L.length, "items); pushing full snapshot");
    bridge.pushSnapshot("realign", L);
  } catch (e: any) {
    log("Mirror sync failed:", e?.message);
  } finally {
    // When sync is already aligned or only appends tail, no snapshot frame is sent; re-push task list and remote queue in case relay restarted.
    try { bridge.pushTaskList(); } catch {}
    try { bridge.publishRemoteQueue(); } catch {}
  }
}

/** Serialize messages once and pack from the tail up to the frame budget (O(n)).
 *  Strings in any single message exceeding 1/4 budget are truncated (keeping head so hash stays unchanged).
 *  When allowDrop=false (append), return null if it doesn't fit so caller falls back to full snapshot. */
export function bridgeSerializeSnapshot(bridge: any, msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null {
  const budget = FRAME_MAX_BYTES - 64 * 1024;
  const parts: string[] = new Array(msgs.length);
  const sizes: number[] = new Array(msgs.length);
  for (let i = 0; i < msgs.length; i++) {
    let s: string;
    try {
      s = JSON.stringify(msgs[i]);
    } catch {
      s = JSON.stringify({ role: msgs[i] && msgs[i].role, timestamp: msgs[i] && msgs[i].timestamp, content: [{ type: "text", text: "[message cannot be serialized]" }] });
    }
    // Pre-enveloped items (Phase 3) skip the oversize string truncation:
    // truncating a ciphertext string would corrupt the envelope. Size
    // budgeting below still applies at whole-envelope granularity.
    if (!preEnveloped && s.length * 3 > budget / 4 && Buffer.byteLength(s, "utf8") > budget / 4) {
      s = JSON.stringify({ ...truncateStringsDeep(msgs[i], OVERSIZE_STRING_KEEP), truncated: true });
    }
    parts[i] = s;
    sizes[i] = Buffer.byteLength(s, "utf8") + 1;
  }
  let start = msgs.length;
  let total = 0;
  while (start > 0 && total + sizes[start - 1] <= budget) total += sizes[--start];
  const dropped = start;
  if (dropped && !allowDrop) return null;
  const head: any = { type: "snapshot", room: roomId || bridge.roomId, busy: bridge.busy, ...extra };
  if (dropped) {
    head.truncated = true;
    head.dropped = dropped;
  }
  const h = JSON.stringify(head);
  const json = h.slice(0, -1) + `,"messages":[` + parts.slice(start).join(",") + `]}`;
  return { json, dropped };
}

/** Full snapshot: relay uses seedOrMerge to decide resume vs generation replace. Drops oldest messages when over budget.
 *  Defaults to current room; resend_snapshot passes the room from the frame. */
export function bridgePushSnapshot(bridge: any, reason: string, pre?: any[], roomId?: string) {
  try {
    const room = roomId || bridge.roomId;
    if (!room) return;
    // Snapshots are business frames too: they wait for auth_result ok.
    // Every caller is reachable post-auth (post room_registered, relay
    // snapshot requests, the -- auth-gated -- requestSync fallback).
    if (!bridge.authed) return;
    // Phase 4 gate A: a key_stale room has no key to seal a snapshot
    // with, and a plaintext snapshot must never be seeded into its
    // encrypted relay generation. Withhold it loudly -- the same stop
    // as the crypto_required snapshot refusal below.
    if (bridge.keyStaleRooms.has(room)) {
      log("Error: room", room, "is in key_stale (current ACK cannot open existing wrap); snapshot withheld (will not fall back to plaintext)");
      return;
    }
    const L = pre || bridge.mirror();
    if (!L) return;
    // Phase 3: for the live enc room the snapshot carries envelopes, not
    // bodies (seed/sync path, design sections 4.1/7). A pending migration
    // adds its verification trailer (msgCount + lastHash of the sealed
    // generation) so the relay can verify before deleting plaintext.
    const enc = room === bridge.roomId ? bridge.encEntry(room) : null;
    const migrating = bridge.migrationPending?.roomId === room;
    if (migrating && (!enc || bridge.migrationTrailerSent || !L.length)) return;
    if (enc) {
      if (bridge.encWriteRejected) {
        log("Error: relay rejected encrypted write for this room with crypto_required; snapshot withheld (will not fall back to plaintext)");
        return;
      }
      const envs = L.map((m) => sealBody(enc.rck, shrinkImagesWithBudget(m)));
      const extra: any = { enc: 1 };
      if (migrating) {
        extra.ackFp = enc.ackFp;
        extra.rckWrap = enc.rckWrap;
        extra.migration = { msgCount: envs.length, lastHash: envs[envs.length - 1].h };
        bridge.migrationPending = { roomId: room, ...extra.migration };
      }
      // Only ordinary snapshots may drop older items. Never submit an
      // incomplete generation as a verified replacement.
      const out = bridge.serializeSnapshot(envs, extra, !migrating, room, true);
      if (!out) {
        if (migrating) log("Migration exceeds snapshot budget; keeping previous history:", room);
        return;
      }
      if (out.dropped) log("Encrypted snapshot exceeded budget; dropped", out.dropped, "oldest items");
      const sent = bridge.sendRaw(out.json, { essential: true }, "snapshot");
      if (migrating) bridge.migrationTrailerSent = sent;
      if (!sent) return;
      log("Pushed full encrypted snapshot (", reason, "):", envs.length - out.dropped, "items");
      return;
    }
    const out = bridge.serializeSnapshot(L.map((m) => shrinkDeep(m)), {}, true, room);
    if (!out) return;
    if (out.dropped) log("Snapshot exceeded budget; dropped", out.dropped, "oldest items,", L.length - out.dropped, "remaining");
    bridge.sendRaw(out.json, { essential: true }, "snapshot");
    log("Pushed full snapshot (", reason, "):", L.length - out.dropped, "items");
  } catch (e: any) {
    // sessionManager getter throws directly when runtime is stale (assertActive)
    log("Snapshot failed:", e?.message);
  }
}

/**
 * Translate pi 1.0.2 extension hooks into compaction_start / compaction_end frames expected by web clients.
 * Returns true if handled. Raw session_before_compact carries branchEntries / signal / preparation and is never sent.
 * session_compact omits compactionEntry, so completion still syncs via requestSync("compaction") in forward.
 */
export function bridgeTranslateCompactionHook(bridge: any, event: any): boolean {
  const t = event.type;
  if (t === "session_before_compact") {
    bridge.forward({
      type: "compaction_start",
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  if (t === "session_compact") {
    bridge.forward({
      type: "compaction_end",
      aborted: false,
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  if (t === "session_compact_failed") {
    bridge.forward(event, false);
    bridge.forward({
      type: "compaction_end",
      aborted: !!event.aborted,
      errorMessage: event.errorMessage ?? null,
      reason: event.reason ?? null,
      willRetry: !!event.willRetry,
    }, false);
    return true;
  }
  return false;
}

// Mirrors pi-ai's retry classification so extension-only hosts still surface auto_retry_* progress.
const NON_RETRYABLE_ERROR_RE = /GoUsageLimitError|FreeUsageLimitError|Monthly usage limit reached|available balance|insufficient_quota|out of budget|quota exceeded|billing|subscription_sharing_usage_limit_exceeded|subscription_sharing_workplace_individual_usage_limit_exceeded|"code"\s*:\s*"?1308(?![0-9])|reached (?:your monthly|today's) .*?(?:allowance|limit)|Monthly Google AI Ultra allowance reached|is not available on the Google AI Ultra plan|context.?length|prompt is too long|too many tokens|maximum context/i;
const RETRYABLE_ERROR_RE = /overloaded|server_busy|servers are currently busy|currently experiencing high demand|model is at capacity|admission ceiling|rate.?limit|too many requests|^throttling error:|rate increased too quickly|(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])|service.?(?:is.?)?(?:temporarily.?)?unavailable|provider.?(?:is.?)?temporarily.?unavailable|server.?error|internal.?error|provider.?returned.?(?:an.?)?error|"type"\s*:\s*"api_error"|exceeded request buffer limit while retrying upstream|unable to forward upstream|upstream.?request.?failed|upstream_stream_read_error|stream was interrupted|http\/?2 stream failed|upstream.?sse.?stream.?failed|network.?error|connection.?error|connection.?refused|connection.?lost|connection.?closed|other side closed|fetch failed|request to \S+ failed, reason:|getaddrinfo|(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])|connection reset by peer|ENOTFOUND|EAI_AGAIN|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|websocket.?connection.?limit.?reached|stream ended (?:without|before)/i;

function isRetryableErrorMessage(msg: string): boolean {
  const s = msg.trim();
  if (!s || NON_RETRYABLE_ERROR_RE.test(s)) return false;
  return RETRYABLE_ERROR_RE.test(s);
}

function readPiRetrySettings(cwd: string | null): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number } {
  const defaults = { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 };
  const agentDir = settingsAgentDir();
  const files = [path.join(agentDir, "settings.json")];
  if (cwd) files.push(path.join(cwd, ".pi", "settings.json"));
  let out = { ...defaults };
  for (const file of files) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const r = parsed && typeof parsed === "object" ? parsed.retry : null;
      if (!r || typeof r !== "object") continue;
      if (typeof r.enabled === "boolean") out.enabled = r.enabled;
      if (typeof r.maxRetries === "number" && Number.isFinite(r.maxRetries) && r.maxRetries >= 0) out.maxRetries = Math.floor(r.maxRetries);
      if (typeof r.baseDelayMs === "number" && Number.isFinite(r.baseDelayMs) && r.baseDelayMs > 0) out.baseDelayMs = r.baseDelayMs;
      if (typeof r.maxAgentDelayMs === "number" && Number.isFinite(r.maxAgentDelayMs) && r.maxAgentDelayMs > 0) out.maxAgentDelayMs = r.maxAgentDelayMs;
    } catch {}
  }
  return out;
}

export const DEFAULT_IDLE_TIMEOUT_MINUTES = 0;
export const IDLE_TIMEOUT_MAX_MINUTES = 1440;

/** Effective pi-remote host settings from env override > global settings.json > defaults. */
export function effectivePiRemoteSettings(env: any = process.env, home: string = os.homedir()): { idleTimeoutMinutes: number; launcher: string; idleTimeoutLocked?: boolean; launcherLocked?: boolean } {
  let saved: any = {};
  try {
    const file = settingsFilePath(env, home);
    const data = settingsReadFile(file).settings;
    if (data && data.piRemote && typeof data.piRemote === "object" && !Array.isArray(data.piRemote)) saved = data.piRemote;
  } catch {}
  const override = profileRuntimeOverrides(env);
  const idleTimeoutMinutes = override.idleTimeoutMinutes ??
    (Number.isSafeInteger(saved.idleTimeoutMinutes) && saved.idleTimeoutMinutes >= 0 && saved.idleTimeoutMinutes <= IDLE_TIMEOUT_MAX_MINUTES
      ? saved.idleTimeoutMinutes : DEFAULT_IDLE_TIMEOUT_MINUTES);
  const savedLauncher = typeof saved.launcher === "string" ? saved.launcher.trim().toLowerCase() : "";
  const launcher = override.launcher ??
    (["hidden", "tmux", "terminal", "console"].includes(savedLauncher) ? savedLauncher : "hidden");
  return {
    idleTimeoutMinutes, launcher,
    ...(override.idleTimeoutMinutes !== undefined ? { idleTimeoutLocked: true } : {}),
    ...(override.launcher ? { launcherLocked: true } : {}),
  };
}

/** Auto-kill applies only to background/remote-launched sessions (or explicit PI_REMOTE_IDLE_AUTO_KILL=1 opt-in). */
export function isIdleKillManaged(bridge: any, env: any = process.env): boolean {
  if (!bridge) return false;
  if (env && (env.PI_REMOTE_HIDDEN_SESSION === "1" || env.PI_REMOTE_IDLE_AUTO_KILL === "1")) return true;
  return typeof bridge.pidFilePath === "string" && bridge.pidFilePath.trim().length > 0;
}

export function bridgeCancelIdleKill(bridge: any) {
  if (!bridge) return;
  if (bridge.idleKillTimer) {
    clearTimeout(bridge.idleKillTimer);
    bridge.idleKillTimer = null;
  }
  bridge.idleKillAt = null;
}

function bridgeHasIdleBlocker(bridge: any): boolean {
  if (!bridge || bridge.closing || bridge.busy || bridge.compacting) return true;
  if (bridge.syntheticRetryActive || bridge.pendingRetryError) return true;
  if (bridge.dialogHeld && bridge.dialogHeld.size > 0) return true;
  if (bridge.tapOpenDialogs && bridge.tapOpenDialogs.size > 0) return true;
  if (bridge.activeShell && !bridge.activeShell.closed) return true;
  return false;
}

function executeIdleKill(bridge: any, mins: number, opts: { exit?: (code: number) => void; exitDelayMs?: number } = {}) {
  if (!bridge || bridge.closing || bridge.pidStopping) return;
  bridgeCancelIdleKill(bridge);
  bridge.pidStopping = true;
  log(`Idle timeout reached (${mins}m after last reply); shutting down background session`);
  try { bridge.stop(); } catch {}
  try {
    if (bridge.ctx && typeof bridge.ctx.shutdown === "function") bridge.ctx.shutdown();
  } catch {}
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code: number) => process.exit(code);
  const delayMs = Number.isFinite(opts.exitDelayMs) && (opts.exitDelayMs as number) >= 0 ? (opts.exitDelayMs as number) : 250;
  const t = setTimeout(() => { try { exitFn(0); } catch {} }, delayMs);
  if (t && typeof t.unref === "function") t.unref();
}

export function bridgeScheduleIdleKill(
  bridge: any,
  opts: { env?: any; home?: string; now?: number; exit?: (code: number) => void; exitDelayMs?: number; minDelayMs?: number } = {},
): number | null {
  bridgeCancelIdleKill(bridge);
  const env = opts.env || process.env;
  if (!isIdleKillManaged(bridge, env)) return null;
  if (!(bridge.lastReplyAt > 0) || bridgeHasIdleBlocker(bridge)) return null;
  const mins = effectivePiRemoteSettings(env, opts.home).idleTimeoutMinutes;
  if (!(mins > 0)) return null;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const targetAt = bridge.lastReplyAt + mins * 60_000;
  const minDelay = typeof opts.minDelayMs === "number" && opts.minDelayMs >= 0 ? opts.minDelayMs : 50;
  const waitMs = Math.max(minDelay, targetAt - now);
  bridge.idleKillAt = targetAt;
  bridge.idleKillTimer = setTimeout(() => {
    bridge.idleKillTimer = null;
    if (bridgeHasIdleBlocker(bridge) || !isIdleKillManaged(bridge, env)) {
      bridge.idleKillAt = null;
      return;
    }
    // Re-read settings.json right before killing in case the timeout was raised or disabled externally.
    const latestMins = effectivePiRemoteSettings(env, opts.home).idleTimeoutMinutes;
    if (!(latestMins > 0)) {
      bridge.idleKillAt = null;
      return;
    }
    const latestTarget = bridge.lastReplyAt + latestMins * 60_000;
    if (Date.now() < latestTarget) {
      bridgeScheduleIdleKill(bridge, opts);
      return;
    }
    executeIdleKill(bridge, latestMins, opts);
  }, waitMs);
  if (bridge.idleKillTimer && typeof bridge.idleKillTimer.unref === "function") bridge.idleKillTimer.unref();
  return targetAt;
}

export function bridgeApplyIdleTimeout(bridge: any, env: any = process.env, opts: { home?: string; exit?: (code: number) => void; exitDelayMs?: number } = {}) {
  return bridgeScheduleIdleKill(bridge, { env, ...opts, minDelayMs: 500 });
}

export function bridgeResetRetryState(bridge: any) {
  bridge.pendingRetryError = null;
  bridge.syntheticRetryAttempt = 0;
  bridge.syntheticRetryActive = false;
  bridge.lastRetryError = null;
}

function bridgeTrackSyntheticRetry(bridge: any, event: any) {
  const t = event.type;
  if (t === "auto_retry_start" || t === "auto_retry_end") {
    bridge.nativeRetrySeen = true;
    bridgeResetRetryState(bridge);
    return;
  }
  if (bridge.nativeRetrySeen) return;

  if (t === "message_end" && event.message && event.message.role === "assistant") {
    const stopReason = event.message.stopReason;
    const errText = typeof event.message.errorMessage === "string" ? event.message.errorMessage : "";
    if (stopReason === "error" && isRetryableErrorMessage(errText)) {
      bridge.pendingRetryError = errText || "Unknown error";
      bridge.lastRetryError = bridge.pendingRetryError;
    } else if (stopReason === "aborted") {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" }, false);
      }
    } else if (stopReason !== "error") {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: true, attempt }, false);
      }
    } else {
      bridge.pendingRetryError = null;
      if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
        const attempt = bridge.syntheticRetryAttempt;
        bridgeResetRetryState(bridge);
        bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: errText || "Unknown error" }, false);
      }
    }
    return;
  }

  if (t === "agent_end") {
    if (event.willRetry || !bridge.pendingRetryError) return;
    const settings = readPiRetrySettings(bridge.cwd);
    const errText = bridge.pendingRetryError;
    bridge.pendingRetryError = null;
    if (settings.enabled && bridge.syntheticRetryAttempt < settings.maxRetries) {
      bridge.syntheticRetryAttempt += 1;
      bridge.syntheticRetryActive = true;
      bridge.lastRetryError = errText;
      const delayMs = Math.min(settings.baseDelayMs * Math.pow(2, bridge.syntheticRetryAttempt - 1), settings.maxAgentDelayMs);
      bridge.setBusy(true);
      bridge.forward({
        type: "auto_retry_start",
        attempt: bridge.syntheticRetryAttempt,
        maxAttempts: settings.maxRetries,
        delayMs,
        errorMessage: errText,
      }, false);
    } else if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
      const attempt = bridge.syntheticRetryAttempt;
      bridgeResetRetryState(bridge);
      bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError: errText }, false);
    }
    return;
  }

  if (t === "agent_settled") {
    if (bridge.syntheticRetryActive || bridge.syntheticRetryAttempt > 0) {
      const attempt = bridge.syntheticRetryAttempt;
      const finalError = bridge.lastRetryError || "Retry cancelled";
      bridgeResetRetryState(bridge);
      bridge.forward({ type: "auto_retry_end", success: false, attempt, finalError }, false);
    } else {
      bridgeResetRetryState(bridge);
    }
  }
}

/** Event forwarding: preserves every event in order; payloads go through projectEvent and deltas coalesce via emitEvent.
 *  Never throws into pi's event loop. translate=false avoids recursion from session_compact_failed. */
export function bridgeForward(bridge: any, event: any, translate = true) {
  if (!event || !bridge.roomId) return;
  // Emit queue changes before this frame (matching pi's ordering). Skip queue_update to prevent recursion.
  if (event.type !== "queue_update") {
    try { bridge.syncOutboundQueue(event); } catch (e: any) { log("Outbound queue update failed:", event.type, e?.message); }
  }
  if (translate && bridge.translateCompactionHook(event)) return;
  const t = event.type;
  if (t === "agent_settled" && event.aborted === true) bridge.noteTurnStopped("local");
  if (t === "before_agent_start" || t === "agent_start") bridge.turnStopped = false;
  // dialog tap self-check/self-heal inspects raw event kind before projection
  if (t === "ui_prompt_start") { try { bridge.noteUiPromptSignal(event); } catch {} }
  // Official isCompacting flag for get_state (rpc-commands.md §get_state)
  if (t === "compaction_start") bridge.compacting = true;
  else if (t === "compaction_end") bridge.compacting = false;
  // Internal lifecycle events stay local and do not occupy wire traffic
  if (INTERNAL_EVENTS.has(t)) return;
  bridge.trackDelivery(event);
  let ev: any;
  try {
    // Notify hooks use allowlist projection to prevent leaking sensitive or non-serializable fields
    ev = NOTIFY_PROJECTED.has(t) ? projectNotifyEvent(event) : projectEvent(event);
  } catch (e: any) {
    log("Event projection failed (skipped):", t, e?.message);
    return;
  }
  if (ev && bridge.turnStopped && stoppedMarkable(ev)) ev = { ...ev, stopped: true };
  // Live message_end with omitted image lacks entryId until appendMessage finishes; pause frame and queue followers.
  const waitingAddress = !!ev && t === "message_end" && bridge.beginImageAddressWait(event, ev);
  if (ev && !waitingAddress) bridge.emitEvent(ev);
  // Local abort (e.g. terminal Esc): an aborted assistant message marks the turn stopped for trailing events.
  if (t === "message_end" && event.message && event.message.role === "assistant" && event.message.stopReason === "aborted") {
    bridge.noteTurnStopped("local");
  }
  // entry_appended carries the persisted entry: attach image address and release if matching.
  if (t === "entry_appended") bridge.tryResolveImageAddress(event.entry);
  // Task list is derived extension state: emit on tool completion and plan entry append
  if (t === "tool_execution_end") {
    bridge.pushTaskListFromTool(event);
    try { bridgeInvalidateFileCacheForTool(bridge, event); } catch {}
  }
  else if (t === "entry_appended") bridge.pushTaskListFromEntry(event.entry);
  else if (t === "turn_start") {
    // Pi 1.10 sends entry_appended to RPC listeners but not to extension
    // hooks. A plan appended in agent_start is already the leaf here.
    // Read only that leaf, never a whole history on each tool round.
    try {
      const sm = bridge.ctx?.sessionManager;
      if (typeof sm?.getLeafEntry === "function") bridge.pushTaskListFromEntry(sm.getLeafEntry());
    } catch { /* a switching session can invalidate the previous context */ }
  }
  // Asynchronously prefetch small files referenced in assistant replies to the relay's 5-min temporary cache
  if (t === "message_end" && event.message && event.message.role === "assistant") {
    try { bridgePrefetchMessageFiles(bridge, event.message); } catch {}
  }
  // Compaction only appends a compaction entry: sync tail without epoch bump
  if (t === "compaction_end" && !event.aborted) bridge.requestSync("compaction");
  // Terminal /tree switched the active branch: bump epoch to replace full contents
  else if (t === "session_tree") bridge.bumpEpoch("session_tree");
  // Terminal `!cmd` bashExecution skips message_end and persists on completion
  else if (t === "user_bash") bridge.scheduleProbe(2000);
  else if (t === "bash_execution_update") bridge.scheduleProbe(1500);
  // Update live usage totals after assistant message or compaction
  if (t === "compaction_end" || (t === "message_end" && event.message && event.message.role === "assistant")) bridge.pushUsage();
  if (t === "session_info_changed") {
    bridge.sessionName = event.name ? String(event.name) : null;
    bridge.nameDirty = true;
    // Rename only needs lightweight room_label rather than full room_register
    // Pre-auth the label send waits: the name rides the next room_register
    // payload anyway (onAuthSuccess re-registers with the current name).
    if (bridge.roomId && bridge.authed) {
      if (bridge.noRoomLabel) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      else bridge.send({ type: "room_label", room: bridge.roomId, label: bridge.roomPayload().label, sessionName: bridge.sessionName || null });
    }
    if (bridge.roomId) bridge.enqueueManifest({ ids: [bridge.roomId] });
  }
  if (translate) {
    try { bridgeTrackSyntheticRetry(bridge, event); } catch (e: any) { log("Retry status tracking failed:", e?.message); }
  }
  // Idle auto-kill tracking: cancel on any activity or open wait; re-arm once idle after a reply.
  if (
    t === "before_agent_start" || t === "agent_start" || t === "turn_start" ||
    t === "compaction_start" || t === "auto_retry_start" || t === "ui_prompt_start" || t === "dialog_open" ||
    (t === "message_start" && event.message && event.message.role === "user")
  ) {
    bridgeCancelIdleKill(bridge);
  } else if (t === "message_end" && event.message && event.message.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "aborted") {
    bridge.lastReplyAt = Date.now();
  } else if (t === "agent_settled") {
    if (!bridge.syntheticRetryActive && !bridge.pendingRetryError) {
      bridge.lastReplyAt = Date.now();
      bridgeScheduleIdleKill(bridge);
    }
  } else if (t === "compaction_end" || t === "auto_retry_end" || t === "dialog_close" || t === "ui_prompt_end") {
    bridgeScheduleIdleKill(bridge);
  }
  // Remote queue turn boundaries: turn_end flushes steer; agent_settled also flushes follow_up.
  // Inject after emitting the boundary event so synchronous events from sendUserMessage stay ordered after it.
  if (t === "turn_end" || t === "agent_settled") {
    try {
      bridge.flushRemoteQueue(t === "turn_end" ? "turn_end" : "settled");
    } catch (e: any) {
      log("Remote queue injection failed:", e?.message);
    }
  }
}

export function bridgeSetBusy(bridge: any, b: boolean) {
  if (bridge.busy === b) return;
  bridge.busy = b;
  if (bridge.roomId) {
    bridge.flushPending();
    // The busy flag itself is kept current; only the wire send waits
    // for auth (onAuthSuccess re-sends the current value).
    if (bridge.authed) bridge.send({ type: "state", room: bridge.roomId, busy: b }, { essential: true });
  }
}

export function bridgeIsIdleNow(bridge: any): boolean {
  try {
    if (bridge.ctx && typeof bridge.ctx.isIdle === "function") return !!bridge.ctx.isIdle();
  } catch {}
  return !bridge.busy;
}

/** User stopped this turn: emit turn_stopped immediately before pi's trailing events, which forward marks stopped:true.
 *  Remote stop while idle is ignored (nothing running); local abort is already evidence of a stop. */
export function bridgeNoteTurnStopped(bridge: any, source: "remote" | "local") {
  if (bridge.turnStopped) return;
  if (source === "remote" && bridge.isIdleNow()) return;
  bridge.turnStopped = true;
  if (bridge.roomId) bridge.emitEvent({ type: "turn_stopped", source, at: Date.now() });
}

/** Retryable auth failure: close this socket and reconnect using current backoff.
 *  Only retry when explicitly marked retryable by relay/protocol table; revocation or bad tokens still halt permanently. */
export function bridgeRetryAuthLater(bridge: any, code: string, error: any) {
  const wait = bridge.backoff;
  log("Relay auth temporarily failed (retryable); reconnecting with backoff:", code || "(no code)", error || "", "in " + Math.round(wait / 1000) + "s");
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(4001, "auth retryable"); } catch {}
  }
  bridge.scheduleReconnect();
}

/** A cancelled refresh cannot publish a partial usage cache, respond on
 * another connection, or delay the next reader with queued work. */
export function bridgeRefreshUsage(bridge: any, msg: any): Promise<any> {
  const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
  const deviceId = String((process.env.PI_REMOTE_DEVICE_ID || "").trim());
  if (!bridge.authed || !bridge.connected || (msg?.deviceId && msg.deviceId !== deviceId)) return Promise.resolve();
  const socket = bridge.ws;
  const prior = bridge.usageReads.get(requestId);
  if (prior && prior.socket === socket && !prior.controller.signal.aborted) return bridge.usageQueue;
  prior?.controller.abort();
  const controller = new AbortController();
  const read = { deviceId, socket, controller };
  bridge.usageReads.set(requestId, read);
  const current = () => bridge.ws === socket && bridge.authed && bridge.connected &&
    !controller.signal.aborted && bridge.usageReads.get(requestId) === read;
  bridge.usageQueue = bridge.usageQueue.then(async () => {
    if (!current()) return;
    let snapshot: any = null;
    try {
      const result = await usageScanSnapshot({ deviceId: deviceId || undefined, sources: piSessionSources(bridge), signal: controller.signal });
      snapshot = result && result.snapshot;
    } catch (e: any) {
      if (!current()) return;
      log("Usage refresh failed (returning empty snapshot):", e?.message);
    }
    if (!current()) return;
    if (!snapshot) snapshot = usageEmptySnapshot({ deviceId: deviceId || undefined });
    bridge.send({ type: "usage_snapshot", deviceId, requestId, snapshot });
  }).catch((e: any) => { log("Usage refresh queue error:", e?.message); }).finally(() => {
    if (bridge.usageReads.get(requestId) === read) bridge.usageReads.delete(requestId);
  });
  return bridge.usageQueue;
}

/** Post-auth catch-up, run exactly once per connection from the
 *  auth_result ok branch: re-register the room and re-push busy state,
 *  usage and the session manifest. This block used to run in onopen,
 *  right behind the auth frame -- safe for token auth (the relay
 *  authenticates synchronously while reading the auth frame) but fatal
 *  for key auth, whose challenge round trip leaves the connection
 *  unauthenticated for a full RTT: the followers arrived pre-auth, the
 *  relay treated them as an auth failure, and this bridge latched
 *  authFailed on the strength of a frame that was never a credential
 *  check. It must go through room_register, not the lightweight sync:
 *  a fresh relay-side connection has no room binding yet (the relay may
 *  have restarted), so a bare sync would be ignored. */
export function bridgeOnAuthSuccess(bridge: any) {
  if (bridge.authReplayDone) return;
  bridge.authReplayDone = true;
  if (!bridge.roomId) return;
  bridge.requestSync("reconnect", true);
  bridge.send({ type: "state", room: bridge.roomId, busy: bridge.busy });
  bridge._lastUsagePayload = "";
  bridge.pushUsage("reconnect");
  bridge.manifestArmed = true;
  bridge.enqueueManifest({ full: true });
}

export function bridgeHandle(bridge: any, msg: any) {
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "auth_result") {
    bridge.clearAuthDeadline();
    bridge.authed = !!msg.ok;
    if (!msg.ok) {
      const code = typeof msg.code === "string" ? msg.code : "";
      const known = !!code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code);
      // Prefer explicit retryable flag from relay; fall back to protocol table for older relays.
      const retryable = typeof msg.retryable === "boolean"
        ? msg.retryable
        : !!(known && (PROTOCOL.errors as any)[code].retryable);
      if (retryable) {
        bridge.retryAuthLater(code, msg.error);
        return;
      }
      bridge.authFailed = true;
      if (msg.code === "profile_mismatch") {
        log("Check the configured personal relay account before restarting Pi.");
        try { bridge.ws?.close(4001, "profile mismatch"); } catch {}
        return;
      }
      const hint = msg.code === "device_revoked" || msg.code === "device_mismatch"
        ? "(stopped reconnecting: generate a pairing code on the web, run attach --pair on this host, then restart pi)"
        : "(stopped reconnecting: fix PI_REMOTE_TOKEN in .env or re-pair, then restart pi)";
      log("Relay auth failed:", msg.code || "", msg.error, hint);
      try { bridge.ws && bridge.ws.close(4001, "auth failed"); } catch {}
      return;
    }
    // Reset backoff only after auth succeeds (handshake alone doesn't prove peer health).
    bridge.authFailed = false;
    bridge.backoff = RECONNECT_MIN;
    bridge.applyRelayCaps(msg);
    // Encryption phase 1: enable ACK custody logic only when we hold a device key and relay accepted key auth (auth:"key").
    if (bridge.deviceKey) {
      if (bridge.relayAuth === "key") bridge.noteKeyAuthed(msg);
      else log("Device key is loaded, but relay did not use key auth (auth=" + (bridge.relayAuth || "null") + "); running as token connection without ACK logic");
    }
    bridge.onAuthSuccess();
    return;
  }
  if (msg.type === "auth_challenge") {
    // Encryption phase 1 (section 3.3): relay challenge for key auth. Sign domain-separated input with DIK within the existing 15s auth deadline.
    // Never fall back to token auth on signing failure; let the auth deadline close the socket.
    if (!bridge.deviceKey || !bridge.pendingClientNonce) {
      log("Received auth_challenge while not in key mode; ignored (no reply)");
      return;
    }
    const sig = signAuthChallenge(bridge.deviceKey, msg.nonce, bridge.pendingClientNonce);
    if (!sig) {
      log("Invalid auth_challenge material or signing failed; not replying (waiting for auth deadline)");
      return;
    }
    bridge.send({ type: "auth_response", sig }, { essential: true });
    return;
  }
  if (msg.type === "content_key_grant") {
    // Encryption phase 1 (section 3.2): ACK grant relayed from an online key holder; unwrap and save to key file.
    bridge.acceptContentKeyGrant(msg);
    return;
  }
  if (msg.type === "content_key_request") {
    // Phase 2 (design sections 3.2/7): a peer end of this account (device or
    // viewer) asks the online key holders for the ACK; answer only when this
    // device actually holds it (see answerContentKeyRequest).
    bridge.answerContentKeyRequest(msg);
    return;
  }
  if (msg.type === "migration_result") {
    // Phase 3 (design section 5): the relay verified the migrated
    // generation (msgCount + lastHash) and -- only on success -- deleted
    // the plaintext generation. On failure both generations stay put and
    // the migration may be re-entered; nothing is silently dropped here.
    const room = typeof msg.room === "string" ? msg.room : "";
    if (bridge.migrationPending && room === bridge.migrationPending.roomId) {
      bridge.migrationTrailerSent = false;
      if (msg.ok) {
        log("Room", room, "migration completed: relay verified msgCount/lastHash and deleted plaintext generation");
        bridge.plainHistoryRooms.delete(room);
        bridge.relayEncRooms.add(room);
        const needsSync = bridge.migrationPending.needsSync;
        bridge.migrationPending = null;
        if (needsSync) bridge.scheduleProbe(0);
        if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
          bridge.closeActiveShell("room_encrypted");
        }
      } else {
        log("Error: room", room, "migration verification failed (", msg.reason || msg.message || "no reason provided", "); relay kept both generations and can retry");
      }
    } else {
      log("Received migration_result (room", room + ", ok=" + !!msg.ok + "), no migration pending");
    }
    return;
  }
  if (msg.type === "error") {
    if (msg.code === "crypto_required") {
      // The relay refused an enc write (or an enc-room interaction from a
      // non-cap end). Never retry as plaintext: stop body sends for the
      // room on this connection and say so loudly (design section 4.1
      // version gate + section 7 error vocabulary).
      bridge.encWriteRejected = true;
      log("Error: relay rejected encrypted room operation with crypto_required (", msg.message || "", "); stopping body sends on this connection (no plaintext fallback)");
    }
    if (msg.code === "profile_mismatch") {
      bridge.authFailed = true;
      log("This device belongs to a different personal profile. Check the configured relay account before restarting Pi.");
      try { bridge.ws?.close(4001, "profile mismatch"); } catch {}
      return;
    }
    if (msg.code === "device_mismatch") log("Relay rejected frame mismatched with device token:", msg.message || "");
    // key_mismatch is a reconciliation warning (design section 3.5), not an
    // auth failure: warn loudly, never touch the held keys automatically.
    if (msg.code === "key_mismatch") bridge.noteKeyMismatch(msg.message || "");
    // Legacy relay doesn't recognize room_label: fall back to full room_register
    if (msg.code === "unknown_type" && /room_label/.test(String(msg.message || ""))) {
      bridge.noRoomLabel = true;
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
    }
    if (msg.code === "unknown_type" && /file_cache_(?:put|invalidate)/.test(String(msg.message || ""))) {
      bridge.noFileCache = true;
    }
    if (msg.code === "unknown_type" && !bridge._unknownLogged) {
      bridge._unknownLogged = true;
      log("Relay does not support new frame; degrading manifest/window features:", msg.message || "");
    }
    return;
  }
  if (msg.type === "key_mismatch") {
    // Defensive: the warning is registered as an error code (handled in the
    // error branch above); if a relay ever sends it as a bare frame type,
    // react the same way instead of dropping it silently.
    bridge.noteKeyMismatch(typeof msg.message === "string" ? msg.message : "");
    return;
  }
  if (msg.type === "session_resync") {
    if (bridge.authed && bridge.relayCaps?.has("session.resync") && msg.deviceId === deviceIdentity().deviceId &&
        typeof msg.resyncId === "string" && /^[a-f0-9]{32}$/.test(msg.resyncId)) {
      bridge.enqueueManifest({ full: true, resyncId: msg.resyncId });
    }
    return;
  }
  if (msg.type === "message_receipt") {
    if (!bridge.authed || !bridge.relayCaps?.has("msg.receipts") || msg.room !== bridge.roomId) return;
    const cid = validCid(msg.cid);
    if (cid && bridge.pendingMessageReceipts.get(cid)?.type === msg.eventType) bridge.pendingMessageReceipts.delete(cid);
    return;
  }
  if (msg.type === "room_registered") {
    if (!bridge.roomId || String(msg.room) !== bridge.roomId) return;
    bridge.relayV3 = true;
    bridge.confirmedRoom = bridge.roomId;
    if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
    // A migration offer replaces regular alignment until the relay verifies it.
    if (!bridge.noteRoomCrypto(msg)) bridge.syncSnapshot(msg);
    replayMessageReceipts(bridge);
    // After sync completes, republish observe-only frames for dialogs handed back to local (finding A-5)
    // so they follow the snapshot frame and aren't wiped by relay alignment.
    bridge.republishLocalDialogs();
    // Re-report the full ext_status snapshot once registration has
    // completed. The relay caches it per room and serves it to late
    // subscribers, but any emit fired before registration completed is
    // dropped by the relay's room-ownership check, and an idle session
    // may never emit again -- without this, a viewer that joins later
    // waits forever for the device switch truth and its settings
    // switches stay stuck in the pending/disabled state.
    try { bridge.emitExtStatus(); } catch {}
    return;
  }
  if (msg.type === "snapshot_request") {
    if (!bridge.roomId || String(msg.room) !== bridge.roomId) return;
    log("Relay requested full snapshot:", msg.reason || "");
    bridge.pushSnapshot("snapshot_request");
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "resend_snapshot") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("Ignoring resend_snapshot for other room:", room);
      return;
    }
    log("Relay requested snapshot resend");
    bridge.pushSnapshot("resend_snapshot", undefined, String(room));
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "ext_status_request") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("Ignoring ext_status_request for other room:", room);
      return;
    }
    // The relay's per-room cache of this snapshot is empty (cleared on
    // re-registration, or never warmed) and a viewer is waiting on it:
    // re-send the full snapshot so the relay can cache it and the
    // viewer can adopt the device switch truth.
    try { bridge.emitExtStatus(); } catch {}
    return;
  }
  if (msg.type === "usage_cancel") {
    const read = bridge.usageReads.get(msg.requestId);
    if (bridge.authed && bridge.relayCaps?.has("usage.cancel") && read && read.socket === bridge.ws &&
        read.deviceId === msg.deviceId) read.controller.abort();
    return;
  }
  if (msg.type === "usage_refresh") {
    // P10: viewer opened settings -> relay forwards; scan incrementally and reply usage_snapshot
    bridge.refreshUsage(msg);
    return;
  }
  if (msg.type === "dialog_gate") {
    // Relay-pushed viewer presence gate (subscriber count 0 <-> >0, or re-sent on reconnect)
    const hasViewers = msg.hasViewers === true;
    const flippedOff = bridge.dialogGateHasViewers && !hasViewers;
    bridge.dialogGateHasViewers = hasViewers;
    if (flippedOff) {
      // All viewers left: release held dialogs back to local immediately instead of waiting for timeout (fail-open invariant)
      try { bridge.releaseAllHeldDialogs("local"); } catch {}
    } else if (hasViewers) {
      // Viewer joined/reconnected: promote any waiting reclaimable local ask_user dialog to a remote answerable card
      try { bridge.reclaimLocalDialogs(); } catch {}
    }
    return;
  }
  if (msg.type === "dialog_answer_switch") {
    // Switch update (UI -> relay -> bridge): in-memory only, defaults to on (env can opt out)
    const enabled = msg.enabled === true;
    if (enabled !== bridge.dialogAnswerEnabled) {
      bridge.dialogAnswerEnabled = enabled;
      log("Remote dialog answer takeover:", enabled ? "on (requires viewers online)" : "off");
      try { bridge.emitExtStatus(); } catch {}
      if (!enabled) {
        // Switch turned off: release held dialogs to local immediately (fail-open)
        try { bridge.releaseAllHeldDialogs("local"); } catch {}
      } else {
        // Switch turned on (including clicking "Enable web answering" on a read-only card): promote waiting local ask_user dialogs
        try { bridge.reclaimLocalDialogs(); } catch {}
      }
    }
    return;
  }
  if (msg.type === "ask_user_switch") {
    // G1 switch update (in-memory only, resets to env default on restart)
    bridge.setAskUserEnabled(msg.enabled === true);
    return;
  }
  if (msg.type === "approval_gate_switch") {
    // G2 switch update: enabled required; tier (high-risk|all-non-readonly|list) and tools optional
    bridge.setApprovalGate({ enabled: msg.enabled === true, tier: msg.tier, tools: msg.tools });
    return;
  }
  if (msg.type === "dialog_answer") {
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      // Answer targeting another session: reply dialog_gone so the caller withdraws it
      if (typeof msg.aid === "string" && msg.aid) {
        try { bridge.send({ type: "dialog_answer_result", aid: msg.aid, dialogId: typeof msg.dialogId === "string" ? msg.dialogId : "", ok: false, code: "dialog_gone" }); } catch {}
      }
      return;
    }
    bridge.noteDialogAnswer(msg);
    return;
  }
  if (msg.type === "message") {
    const cid = validCid(msg.cid);
    // Old room may still be online during session switch: report failure back to original room
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      log("Ignoring message injection for other session:", msg.room, "!=", bridge.roomId);
      bridge.failRemote(msg.enc === 1 ? "" : String(msg.text ?? ""), "Target session changed; message was not injected", String(msg.room), cid, "session_switched");
      return;
    }
    if (msg.enc === 1) {
      if (typeof msg.ct !== "string" || !msg.ct) {
        bridge.failRemote("", "Encrypted message is missing ciphertext; message was not injected", null, cid, "bad_args");
        return;
      }
      const enc = bridge.encEntry(bridge.roomId);
      if (!enc) {
        bridge.failRemote("", "Content key for the current room is not ready; message was not injected", null, cid, "crypto_required");
        return;
      }
      const text = decryptTextCt(enc.rck, msg.ct);
      if (text === null) {
        bridge.failRemote("", "Failed to decrypt encrypted message; message was not injected", null, cid, "bad_args");
        return;
      }
      if (typeof msg.h === "string" && msg.h) {
        const expectedH = remoteHashOf(enc.rck, text);
        const a = Buffer.from(expectedH, "utf8");
        const b = Buffer.from(msg.h, "utf8");
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          bridge.failRemote("", "Failed to verify encrypted message; message was not injected", null, cid, "bad_args");
          return;
        }
      }
      void bridge.inject(text, cid);
      return;
    }
    void bridge.inject(String(msg.text ?? ""), cid);
    return;
  }
  if (msg.type === "command") {
    bridge.runCommand(msg);
    return;
  }
  if (msg.type === "abort") {
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      log("Ignoring abort for other session:", msg.room, "!=", bridge.roomId);
      return;
    }
    // Share the queue barrier and session checks with command-based stops.
    void bridge.cmdAbort().catch((e: any) => log("abort failed:", e?.message));
    return;
  }
}
