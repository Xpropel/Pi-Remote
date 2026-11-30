import * as crypto from "node:crypto";
import { FRAME_MAX_BYTES, INTERNAL_EVENTS, MANIFEST_COALESCE_MS, MANIFEST_THROTTLE_MS, PROTOCOL, RECONNECT_MIN, validCid } from "./constants";
import { canonicalCwd, currentPiVersion, deviceIdentity, log } from "./diag";
import { bridgePrefetchMessageFiles, bridgeInvalidateFileCacheForTool } from "./file-prefetch";
import { NOTIFY_PROJECTED, OVERSIZE_STRING_KEEP, extractMessages, hashOf, mirrorMessages, projectEvent, projectNotifyEvent, shrinkDeep, stoppedMarkable, truncateStringsDeep } from "./event-projection";
import { contentHashOf, decryptTextCt, encryptAckText, remoteHashOf, sealBody, shrinkImagesWithBudget, signAuthChallenge } from "./crypto";
import { buildSessionManifest, defaultSessionLister, manifestProjectDirs, normalizeSessionEntry } from "./session-files";
import { usageEmptySnapshot, usageScanSnapshot } from "./usage-scanner";

export function bridgeRoomPayload(bridge: any) {
  const idn = deviceIdentity(process.env, bridge.platform);
  const room: any = {
    id: bridge.roomId,
    label: bridge.sessionName || (bridge.cwd ? bridge.cwd.replace(/\\/g, "/").split("/").filter(Boolean).pop() : null) || bridge.roomId,
    // label 在未命名时是目录名，接收方分不出它是不是会话名：会话名单列（null = 未命名），relay 据此下发 room.name
    sessionName: bridge.sessionName || null,
    cwd: bridge.cwd ? canonicalCwd(bridge.cwd, bridge.platform) : bridge.cwd,
    epoch: bridge.gen,
    instance: bridge.instance,
    generation: bridge.generation,
    accountId: idn.accountId,
    deviceName: idn.deviceName,
    platform: idn.platform,
  };
  if (idn.deviceId) room.deviceId = idn.deviceId;
  const piVersion = currentPiVersion();
  if (piVersion) room.piVersion = piVersion;
  // Phase 3 (tier b): room content meta rides the registration frame --
  // room.enc / room.ackFp / room.rckWrap, mirroring the store meta
  // record's fields (design section 5). Key material is created lazily
  // for rooms with no known plaintext history; a room already known to
  // hold plaintext history only gains meta through migration (its key
  // entry is created by maybeMigrateRoom and picked up here from the
  // cache). Without content readiness nothing is added at all.
  if (bridge.contentReady() && bridge.roomId) {
    let entry = bridge.roomKeyCache.get(bridge.roomId);
    if (!entry && !bridge.plainHistoryRooms.has(bridge.roomId)) entry = bridge.ensureRoomKey(bridge.roomId);
    if (entry) {
      room.enc = 1;
      room.ackFp = entry.ackFp;
      room.rckWrap = entry.rckWrap;
    }
  }
  return room;
}

/** 分支换代：epoch +1 并重新注册（relay reset 存储 → room_registered 回 0 条 → 推全量 seed）。
 *  必须先 bump 再同步：先推快照会被当成"重连补洞"，得到新旧分支并集。 */
export function bridgeBumpEpoch(bridge: any, reason: string) {
  bridge.gen += 1;
  log("会话换代 epoch →", bridge.gen, "(", reason, ")");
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

/** session_start / 换会话后调用：绑定当前会话并对齐镜像。任何异常只能吞掉——
 *  这里抛异常会逃逸进 pi 的事件分发，连累整个扩展 runtime */
export function bridgeBindSession(bridge: any, ctx: any, opts?: { preserveContextDirty?: boolean }) {
  try {
    bridge.ctx = ctx;
    const sm = ctx?.sessionManager;
    const id = sm?.sessionId || sm?.sessionFile || null;
    if (!id) {
      log("拿不到 sessionId，跳过绑定");
      return;
    }
    const previousId = bridge.roomId;
    const changed = id !== bridge.roomId;
    if (!opts?.preserveContextDirty && changed) {
      bridge.clearSessionContextDirty();
    }
    if (changed) {
      bridge.flushPending();
      // 还在等送达确认的消息属于旧会话：不在这里结案的话，新会话里一条更长的同前缀消息会把它误判成已送达
      if (bridge.roomId) bridge.abandonDeliveries("目标会话已切换，消息未注入");
      // 远程待发缓冲不跨会话：旧房间的 pending 记失败并广播，新会话从空队列开始。
      if (bridge.roomId) bridge.resetRemoteQueueForSession("目标会话已切换，待发消息未注入", "session_switched", bridge.roomId);
      bridge.closeActiveShell("session_switched");
      bridge._lastUsagePayload = "";
      // 审批门的「本会话都允许」只活在本会话内，换会话即清（§4.3）
      bridge.approvalSessionAllow.clear();
      // Phase 3: remote echoes belong to the old room (its relay-side
      // pending records retire with that room), and a pending migration
      // only ever refers to the room it was started for.
      bridge.pendingRemoteEchoes = [];
      if (bridge.migrationPending && bridge.migrationPending.roomId !== String(id)) bridge.migrationPending = null;
    }
    bridge.roomId = String(id);
    bridge.cwd = sm?.cwd || ctx?.cwd || null;
    const name = (sm && typeof sm.getSessionName === "function" ? sm.getSessionName() : null) || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null;
    bridge.sessionName = name ? String(name) : null;
    bridge.nameDirty = true;
    log("绑定会话:", bridge.roomId, bridge.sessionName ? `(${bridge.sessionName})` : "");
    bridge.requestSync(changed ? "session_switch" : "bind", true);
    bridge.pushUsage("bind");
    try { bridge.noteSessionBound(changed, previousId); } catch (err: any) { log("清单上报调度失败:", err?.message); }
    // dialog tap 在 session_start 后装（宿主此时已 setUIContext）：观察层，本机零感知
    try { bridge.installDialogTap(); } catch (err: any) { log("dialog tap 安装调度失败:", err?.message); }
    // ask_user 的 active set 是会话级的：新会话按桥内存里的开关意图重放一次（含同名冲突复查）
    try { bridge.syncAskUserActivation(); } catch {}
  } catch (e: any) {
    // sessionManager getter 在 runtime 失效时直接抛（assertActive）
    log("绑定会话失败（runtime 可能已失效，已忽略）:", e?.message);
  }
}

/** 连上后的第一次绑定发全量；之后 session_start / 换会话发增量（旧活动置假）。 */
export function bridgeNoteSessionBound(bridge: any, changed: boolean, previousId: any) {
  if (!deviceIdentity().deviceId) return;
  if (!bridge.connected || !bridge.roomId) return;
  if (!bridge.manifestArmed) {
    bridge.manifestArmed = true;
    bridge.enqueueManifest({ full: true });
    return;
  }
  if (changed) bridge.enqueueManifest({ ids: [previousId, bridge.roomId].filter(Boolean) });
  else bridge.enqueueManifest({ ids: [bridge.roomId] });
}

/** agent_settled：当前活动会话的 updatedAt/messageCount，至少间隔 60s。 */
export function bridgeNoteManifestActivity(bridge: any) {
  if (!deviceIdentity().deviceId || !bridge.connected || !bridge.roomId) return;
  const now = Date.now();
  if (bridge.lastActivityManifestAt && now - bridge.lastActivityManifestAt < MANIFEST_THROTTLE_MS) return;
  bridge.lastActivityManifestAt = now;
  bridge.enqueueManifest({ activity: true, ids: [bridge.roomId] });
}

export function bridgeEnqueueManifest(bridge: any, partial: any) {
  if (!deviceIdentity().deviceId) return;
  // The manifest is a business frame: enqueued before auth_result ok it
  // would flush (~40ms later) into a still-unauthenticated connection.
  // onAuthSuccess enqueues a full manifest, which supersedes any
  // partial accumulated here, so dropping the partial loses nothing.
  if (!bridge.connected || !bridge.authed || bridge.closing) return;
  const cur = bridge.pendingManifest || { full: false, ids: new Set<string>(), removed: new Set<string>(), activity: false, rows: [] as any[] };
  if (partial && partial.full) cur.full = true;
  if (partial && partial.activity) cur.activity = true;
  for (const id of (partial && partial.ids) || []) if (id) cur.ids.add(String(id));
  for (const id of (partial && partial.removed) || []) if (id) cur.removed.add(String(id));
  // 文件级操作（改名/冷 fork）不依赖 SessionManager.list 能扫到目标目录：把刚写的行直接带进增量帧。
  for (const row of (partial && partial.rows) || []) if (row && row.id) cur.rows.push(row);
  bridge.pendingManifest = cur;
  if (bridge.manifestTimer) return;
  bridge.manifestTimer = setTimeout(() => {
    bridge.manifestTimer = null;
    void bridge.flushManifest();
  }, MANIFEST_COALESCE_MS);
  if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
}

export async function bridgeCollectSessions(bridge: any) {
  const dirs = manifestProjectDirs(bridge.cwd, process.env, bridge.platform);
  if (!dirs.length) return null;
  const lister = bridge.sessionLister || defaultSessionLister;
  const merged = new Map<string, any>();
  let ok = false;
  for (const cwd of dirs) {
    try {
      const list = (await lister(cwd)) || [];
      ok = true;
      for (const raw of list) {
        if (!raw || raw.deleted) continue;
        const row = normalizeSessionEntry(raw, cwd, bridge.platform);
        if (!row || !row.id) continue;
        const prev = merged.get(row.id);
        if (!prev || (row.updatedAt || 0) >= (prev.updatedAt || 0)) merged.set(row.id, row);
      }
    } catch (e: any) {
      log("SessionManager.list 失败:", cwd, e?.message);
    }
  }
  if (!ok) return null;
  return [...merged.values()];
}

export function bridgeLiveMessageCount(bridge: any) {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getBranch === "function") return extractMessages(sm.getBranch() || []).length;
  } catch {}
  return null;
}

export function bridgeSyntheticSession(bridge: any, id: any) {
  const sid = String(id || "");
  if (!sid) return null;
  const cached = bridge.indexCache.get(sid);
  if (cached && sid !== String(bridge.roomId)) return cached;
  // 非活动会话查不到（目录被移出 projects / 文件被删）就**不上报**：
  // 以前的 messageCount:0 假行会靠 updatedAt=now 覆盖 relay 里准确的那一行
  if (sid !== String(bridge.roomId)) return cached || null;
  let file = "";
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getSessionFile === "function") file = String(sm.getSessionFile() || "");
  } catch {}
  return normalizeSessionEntry({
    id: sid,
    path: file,
    name: bridge.sessionName,
    cwd: bridge.cwd,
    messageCount: bridge.liveMessageCount() || 0,
    updatedAt: Date.now(),
  }, bridge.cwd || "", bridge.platform);
}

/** 文件时间是基准。只有名字、条数、路径、活动位变了才把时间拨到现在，避免增量的“现在”把随后的全量文件时间盖掉。 */
export function bridgeStampSession(bridge: any, row: any) {
  const id = String(row.id);
  const fileAt = Number(row.updatedAt) || 0;
  const prev = bridge.sentStamp.get(id);
  // active 由调用方按 this.roomId 判定后传入：原来直接比 row.active，而清单行走到这里时还没有
  // active 字段（buildSessionManifest 之后才打），比较永远不成立——换会话时旧活动行不会被重新盖时间。
  const active = !!row.active || String(id) === String(bridge.roomId);
  const changed = !prev || prev.name !== row.name || prev.messageCount !== row.messageCount || prev.path !== row.path || prev.active !== active || prev.cwd !== row.cwd;
  const updatedAt = changed ? Math.max(fileAt, prev ? prev.at + 1 : fileAt) : Math.max(fileAt, prev ? prev.at : 0);
  bridge.sentStamp.set(id, { at: updatedAt, name: row.name, messageCount: row.messageCount, path: row.path, active, cwd: row.cwd });
  return { ...row, updatedAt };
}

export async function bridgeFlushManifest(bridge: any) {
  // A flush timer armed while authenticated can fire inside the next
  // connection's pre-auth window: hold the pending job (do not consume
  // it) and retry on the coalesce cadence until auth completes. While
  // fully disconnected there is no retry loop -- the job stays pending
  // and the post-auth enqueue in onAuthSuccess re-arms the flush.
  if (!bridge.authed || !bridge.connected) {
    if (bridge.connected && bridge.pendingManifest && !bridge.closing && !bridge.manifestTimer) {
      bridge.manifestTimer = setTimeout(() => {
        bridge.manifestTimer = null;
        void bridge.flushManifest();
      }, MANIFEST_COALESCE_MS);
      if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
    }
    return;
  }
  const job = bridge.pendingManifest;
  bridge.pendingManifest = null;
  if (!job || bridge.closing) return;
  const idn = deviceIdentity();
  if (!idn.deviceId) return;
  try {
    const extra = new Map<string, any>();
    for (const raw of job.rows || []) {
      const row = normalizeSessionEntry(raw, bridge.cwd, bridge.platform);
      if (!row) continue;
      extra.set(row.id, row);
      bridge.indexCache.set(row.id, row);
    }
    const listed = await bridge.collectSessions();
    if (listed == null && job.full && !extra.size) {
      if (!bridge._manifestSkipLogged) {
        bridge._manifestSkipLogged = true;
        log("会话清单读取失败，跳过全量上报");
      }
      return;
    }
    if (listed) {
      for (const row of listed) bridge.indexCache.set(row.id, row);
    }
    let sessions: any[] = [];
    if (job.full) {
      sessions = [...(listed || [])];
      const seen = new Set(sessions.map((s: any) => String(s.id)));
      for (const [id, row] of extra) if (!seen.has(id)) sessions.push(row);
    } else {
      for (const id of job.ids) {
        const fromList = (listed || []).find((s: any) => s.id === id);
        const row = fromList || extra.get(id) || bridge.indexCache.get(id) || bridge.syntheticSession(id);
        if (row) sessions.push({ ...row });
      }
    }
    if (bridge.nameDirty && bridge.roomId) {
      const current = String(bridge.roomId);
      sessions = sessions.map((s) => (String(s.id) === current ? { ...s, name: bridge.sessionName } : s));
      bridge.nameDirty = false;
    }
    if (bridge.roomId) {
      const current = String(bridge.roomId);
      const curModel = bridge.ctx && bridge.ctx.model ? bridge.ctx.model : null;
      const curModelId = curModel ? String(curModel.modelId || curModel.id || "").trim() : "";
      const curProvider = curModel && typeof curModel.provider === "string" ? curModel.provider.trim() : "";
      const curName = curModel && typeof curModel.name === "string" ? curModel.name.trim() : "";
      const curThinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function"
        ? String(bridge.safeRead(() => bridge.pi.getThinkingLevel(), "") || "").trim()
        : "";
      if (curModelId || curThinking) {
        const lastModel = curModelId
          ? { ...(curProvider ? { provider: curProvider } : {}), modelId: curModelId, ...(curName ? { name: curName } : {}) }
          : undefined;
        sessions = sessions.map((s) =>
          String(s.id) === current
            ? { ...s, ...(lastModel ? { lastModel } : {}), ...(curThinking ? { lastThinkingLevel: curThinking } : {}) }
            : s,
        );
      }
    }
    sessions = sessions.map((s) => bridge.stampSession(s));
    const frame = buildSessionManifest({
      accountId: idn.accountId,
      deviceId: idn.deviceId,
      sessions,
      activeId: bridge.roomId,
      full: !!job.full,
      removed: [...job.removed],
      now: Date.now(),
    });
    // Phase 3 (design section 4.1): a session row's firstMessage is a
    // body slice, so once content encryption is ready it travels as an
    // ACK-level envelope (firstMessageEnc) and the plaintext preview is
    // dropped from the frame; the viewer decrypts it for the list.
    // Without full content readiness the manifest keeps its legacy
    // shape byte for byte.
    if (bridge.contentReady()) {
      const ack = bridge.accountAck();
      if (ack) {
        for (const row of frame.sessions) {
          if (row && typeof row.firstMessage === "string" && row.firstMessage) {
            row.firstMessageEnc = encryptAckText(ack, row.firstMessage);
            row.firstMessage = null;
          }
        }
      }
    }
    bridge.send(frame, { essential: true });
  } catch (e: any) {
    log("会话清单上报失败:", e?.message);
  }
}

/** 镜像消息 = 当前分支路径（mirrorMessages）；runtime 失效时 getter 会抛 */
export function bridgeMirror(bridge: any): any[] | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return null;
  return mirrorMessages(sm.getBranch() || []);
}

/** 发起对齐：register=true 走 room_register（绑定/换代/重连），否则走轻量 sync。
 *  relay 回 room_registered {msgCount, firstHash, lastHash} 后由 syncSnapshot 决定发什么。
 *  旧版 relay 不回：超时兜底推全量。 */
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
    log("relay 未回 room_registered，推全量快照（", reason, "）");
    bridge.pushSnapshot(reason);
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
  }, bridge.relayV3 ? 5000 : 2500);
}

/** 去抖的对齐探测：终端 `!cmd`（bashExecution）、回合结束时冲刷的挂起消息都不走 message_end，
 *  只能事后按 hash 对一次 */
export function bridgeScheduleProbe(bridge: any, ms: number) {
  if (!bridge.relayV3 || !bridge.roomId) return;
  if (bridge.probeTimer) clearTimeout(bridge.probeTimer);
  bridge.probeTimer = setTimeout(() => {
    bridge.probeTimer = null;
    bridge.requestSync("probe");
  }, ms);
}

/** relay 的存储是否是本机镜像 L 的一段连续区间 [j-n+1, j]。
 *  首尾 hash 都要对上；relay 带了 tailHashes（最近若干条）时整段逐条对上。
 *  只看首尾时，同内容的 custom/摘要会把另一段误认成已同步，补尾部会把中间消息再追加一遍。
 *  常见情况 j = n-1（relay 存的就是前 n 条）；relay 用截断快照 seed 过时区间从中间开始。 */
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
    if (n === 0) {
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
        log("镜像补尾部:", tail.length, "条");
        return;
      }
    }
    log("镜像与 relay 不连续（relay", n, "条，本机", L.length, "条），推全量");
    bridge.pushSnapshot("realign", L);
  } catch (e: any) {
    log("镜像对齐失败:", e?.message);
  } finally {
    // 对齐结果是“完全一致/只补尾部”时没有快照帧，但 relay 可能刚重启、内存缓存为空：
    // 任务清单与远程待发缓冲仍要补一次，否则新观众看不到当前状态。
    try { bridge.pushTaskList(); } catch {}
    try { bridge.publishRemoteQueue(); } catch {}
  }
}

/** 逐条序列化一次，从尾部往前装到预算为止（O(n)；旧实现每丢一条就整包重新 stringify，O(n²)）。
 *  单条超过 1/4 预算的消息先截断长字符串（头部保留 ⇒ hash 不变）。
 *  allowDrop=false（append）时装不下直接返回 null，由调用方退回全量。 */
export function bridgeSerializeSnapshot(bridge: any, msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null {
  const budget = FRAME_MAX_BYTES - 64 * 1024;
  const parts: string[] = new Array(msgs.length);
  const sizes: number[] = new Array(msgs.length);
  for (let i = 0; i < msgs.length; i++) {
    let s: string;
    try {
      s = JSON.stringify(msgs[i]);
    } catch {
      s = JSON.stringify({ role: msgs[i] && msgs[i].role, timestamp: msgs[i] && msgs[i].timestamp, content: [{ type: "text", text: "[消息无法序列化]" }] });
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

/** 全量快照：relay 用 seedOrMerge 判断续传还是换代。超预算从头部丢最旧消息并标记 truncated。
 *  roomId 缺省用当前房间；resend_snapshot 以帧里的 room 为准。 */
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
      log("错误：房间", room, "处于 key_stale（当前 ACK 解不开既有包裹），快照未发送（不会回退明文快照）");
      return;
    }
    const L = pre || bridge.mirror();
    if (!L) return;
    // Phase 3: for the live enc room the snapshot carries envelopes, not
    // bodies (seed/sync path, design sections 4.1/7). A pending migration
    // adds its verification trailer (msgCount + lastHash of the sealed
    // generation) so the relay can verify before deleting plaintext.
    const enc = room === bridge.roomId ? bridge.encEntry(room) : null;
    if (enc) {
      if (bridge.encWriteRejected) {
        log("错误：relay 已以 crypto_required 拒绝本房的加密写入，快照未发送（不会回退明文快照）");
        return;
      }
      const envs = L.map((m) => sealBody(enc.rck, shrinkImagesWithBudget(m)));
      const extra: any = { enc: 1 };
      const migrating = !!(bridge.migrationPending && bridge.migrationPending.roomId === room);
      if (migrating) {
        extra.migration = { msgCount: envs.length, lastHash: envs.length ? envs[envs.length - 1].h : "" };
        bridge.migrationTrailerSent = true;
      }
      const out = bridge.serializeSnapshot(envs, extra, true, room, true);
      if (!out) return;
      if (out.dropped) {
        log("加密快照超预算，已从头部丢弃最旧", out.dropped, "条，剩余", envs.length - out.dropped, "条");
        // A truncated seed cannot carry a truthful full-history trailer:
        // if the relay verified against it and deleted the plaintext
        // generation, the dropped head would be lost. The trailer was
        // already serialized into this frame, so mark the migration as
        // not-verifiable from this seed instead -- the relay sees a
        // trailer whose msgCount exceeds the records in hand and must
        // keep both generations (its verify step compares counts).
        if (migrating) log("警告：迁移种子被截断，校验尾的 msgCount 大于本帧实际条数，relay 应保留双世代、本次迁移不会完成删除明文");
      }
      bridge.sendRaw(out.json, { essential: true }, "snapshot");
      log("推全量加密快照（", reason, "）:", envs.length - out.dropped, "条");
      return;
    }
    const out = bridge.serializeSnapshot(L.map((m) => shrinkDeep(m)), {}, true, room);
    if (!out) return;
    if (out.dropped) log("快照超预算，已从头部丢弃最旧", out.dropped, "条，剩余", L.length - out.dropped, "条");
    bridge.sendRaw(out.json, { essential: true }, "snapshot");
    log("推全量快照（", reason, "）:", L.length - out.dropped, "条");
  } catch (e: any) {
    // sessionManager getter 在 runtime 失效时直接抛（assertActive）
    log("快照失败:", e?.message);
  }
}

/**
 * pi 1.0.2 扩展钩子 → 网页已在听的 compaction_start / compaction_end。
 * 返回 true 表示已处理。不是这三条钩子（还没进入压缩）返回 false，不发这两帧。
 * session_before_compact 的原事件含 branchEntries / signal / preparation，不上线。
 * session_compact 不带 compactionEntry，结束帧仍走 forward 里原来的 requestSync("compaction")。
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

/** 事件转发：事件一个不少、顺序不变；载荷经 projectEvent 投影、流式 delta 经 emitEvent 合并
 *  （见 FORWARD_EVENTS 注释）。任何异常只记录不抛出——抛进 pi 事件循环会让扩展 runtime 失效。
 *  translate=false 时不再把扩展压缩钩子翻成网页帧（避免 session_compact_failed 递归）。 */
export function bridgeForward(bridge: any, event: any, translate = true) {
  if (!event || !bridge.roomId) return;
  // 先于本帧发出队列变化：pi 自己也是先改队列再发 message_start。queue_update 不再进来，避免递归。
  if (event.type !== "queue_update") {
    try { bridge.syncOutboundQueue(event); } catch (e: any) { log("待发队列更新失败:", event.type, e?.message); }
  }
  if (translate && bridge.translateCompactionHook(event)) return;
  const t = event.type;
  if (t === "before_agent_start" || t === "agent_start") bridge.turnStopped = false;
  // dialog tap 自检/自愈：只看原始事件的 kind（投影后字段不够），处理在投影之前
  if (t === "ui_prompt_start") { try { bridge.noteUiPromptSignal(event); } catch {} }
  // isCompacting 官方字段：压缩期间 get_state 要能反映（rpc-commands.md §get_state）
  // pi 1.0.2 扩展面先把 session_before_compact / session_compact 翻译成这两帧，再走这里。
  if (t === "compaction_start") bridge.compacting = true;
  else if (t === "compaction_end") bridge.compacting = false;
  // 本地生命周期事件只服务于扩展自身（绑房/收尾/信任判定），不占远端流量
  if (INTERNAL_EVENTS.has(t)) return;
  bridge.trackDelivery(event);
  let ev: any;
  try {
    // 通知钩子走白名单投影（不透原始对象，防敏感/不可序列化字段外泄）
    ev = NOTIFY_PROJECTED.has(t) ? projectNotifyEvent(event) : projectEvent(event);
  } catch (e: any) {
    log("事件投影失败（已跳过）:", t, e?.message);
    return;
  }
  if (ev && bridge.turnStopped && stoppedMarkable(ev)) ev = { ...ev, stopped: true };
  // 实时 message_end：投影里的 omit 图片此刻还没有 entryId（pi 尚未 appendMessage）。
  // 先挂起这一帧，等持久化后回读 branch/leaf 拿到真实条目；等待期间的后续事件进入队列。
  const waitingAddress = !!ev && t === "message_end" && bridge.beginImageAddressWait(event, ev);
  if (ev && !waitingAddress) bridge.emitEvent(ev);
  // 本机中断（终端 Esc 等）不经扩展：助手消息落成 aborted 就是停止，之后的余波同样按停止处理
  if (t === "message_end" && event.message && event.message.role === "assistant" && event.message.stopReason === "aborted") {
    bridge.noteTurnStopped("local");
  }
  // entry_appended 自带真实条目：如果正好是挂起的那条，立刻补地址并放行。
  if (t === "entry_appended") bridge.tryResolveImageAddress(event.entry);
  // 任务清单是扩展侧派生状态，不在 pi 的 wire 事件里：tool 结束与 plan entry 落盘时各补一帧
  if (t === "tool_execution_end") {
    bridge.pushTaskListFromTool(event);
    try { bridgeInvalidateFileCacheForTool(bridge, event); } catch {}
  }
  else if (t === "entry_appended") bridge.pushTaskListFromEntry(event.entry);
  // 助手回复完成时，异步将回复里引用的小文件预上传到中转 5 分钟临时内存缓存（不阻塞对话流）
  if (t === "message_end" && event.message && event.message.role === "assistant") {
    try { bridgePrefetchMessageFiles(bridge, event.message); } catch {}
  }
  // 压缩（手动/阈值/溢出）只在分支末尾追加一条 compaction 条目：镜像是整条分支，
  // 补上这条 compactionSummary 即可，不需要换代清库
  if (t === "compaction_end" && !event.aborted) bridge.requestSync("compaction");
  // 终端 /tree 换了活动分支：内容整体换掉，必须换代
  else if (t === "session_tree") bridge.bumpEpoch("session_tree");
  // 终端 `!cmd` 的 bashExecution 消息不发 message_end，执行完才落盘
  else if (t === "user_bash") bridge.scheduleProbe(2000);
  else if (t === "bash_execution_update") bridge.scheduleProbe(1500);
  // 终端 footer 的实时用量：一条回复结束/压缩结束都会改变累计值
  if (t === "compaction_end" || (t === "message_end" && event.message && event.message.role === "assistant")) bridge.pushUsage();
  if (t === "session_info_changed") {
    bridge.sessionName = event.name ? String(event.name) : null;
    bridge.nameDirty = true;
    // 改名只需要更新房间标题：发轻量 room_label，不做整包 room_register（少一次重注册+广播）
    // Pre-auth the label send waits: the name rides the next room_register
    // payload anyway (onAuthSuccess re-registers with the current name).
    if (bridge.roomId && bridge.authed) {
      if (bridge.noRoomLabel) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      else bridge.send({ type: "room_label", room: bridge.roomId, label: bridge.roomPayload().label, sessionName: bridge.sessionName || null });
    }
    if (bridge.roomId) bridge.enqueueManifest({ ids: [bridge.roomId] });
  }
  // 远程缓冲的回合边界：turn_end 放行 steer；agent_settled 再放行 follow_up。
  // 放在事件发出之后注入，sendUserMessage 同步触发的新事件不会插到边界事件前面。
  if (t === "turn_end" || t === "agent_settled") {
    try {
      bridge.flushRemoteQueue(t === "turn_end" ? "turn_end" : "settled");
    } catch (e: any) {
      log("远程待发注入失败:", e?.message);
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

/** 用户停止了这一轮：立刻发 turn_stopped（赶在 pi 的收尾余波之前），之后的收尾事件由 forward 打 stopped 标。
 *  远端停止在空闲时不算（没有可停的回合）；本机 aborted 已经是停止的证据，不再看空闲。 */
export function bridgeNoteTurnStopped(bridge: any, source: "remote" | "local") {
  if (bridge.turnStopped) return;
  if (source === "remote" && bridge.isIdleNow()) return;
  bridge.turnStopped = true;
  if (bridge.roomId) bridge.emitEvent({ type: "turn_stopped", source, at: Date.now() });
}

/** 可重试的鉴权失败：关掉这条 socket，按当前退避另起一条。
 *  只有协议码表/relay 明确标了 retryable 才走这里；设备撤销、token 错等仍永久停连。 */
export function bridgeRetryAuthLater(bridge: any, code: string, error: any) {
  const wait = bridge.backoff;
  log("relay 鉴权暂时失败（可重试），按退避重连:", code || "(no code)", error || "", Math.round(wait / 1000) + "s 后");
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(4001, "auth retryable"); } catch {}
  }
  bridge.scheduleReconnect();
}

/** P10：执行一次使用活动刷新（串行合并；扫描失败回空快照；只上聚合计数） */
export function bridgeRefreshUsage(bridge: any, msg: any): Promise<any> {
  const requestId = typeof msg?.requestId === "string" ? msg.requestId : "";
  const deviceId = String((process.env.PI_REMOTE_DEVICE_ID || "").trim());
  bridge.usageQueue = bridge.usageQueue.then(async () => {
    let snapshot: any = null;
    try {
      const result = await usageScanSnapshot({ deviceId: deviceId || undefined });
      snapshot = result && result.snapshot;
    } catch (e: any) {
      log("usage 刷新失败（回空快照）:", e?.message);
    }
    if (!bridge.authed || !bridge.connected) return;
    if (!snapshot) snapshot = usageEmptySnapshot({ deviceId: deviceId || undefined });
    try { bridge.send({ type: "usage_snapshot", deviceId, requestId, snapshot }); } catch (e: any) { log("usage_snapshot 发送失败:", e?.message); }
  }).catch((e: any) => { log("usage 刷新队列异常:", e?.message); });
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
      // relay 显式带 retryable 时以它为准；旧 relay 只带 code 时查协议码表。
      const retryable = typeof msg.retryable === "boolean"
        ? msg.retryable
        : !!(known && (PROTOCOL.errors as any)[code].retryable);
      if (retryable) {
        bridge.retryAuthLater(code, msg.error);
        return;
      }
      bridge.authFailed = true;
      const hint = msg.code === "device_revoked" || msg.code === "device_mismatch"
        ? "（停止重连：在网页上生成配对码，本机运行 attach --pair 重新配对后重启 pi）"
        : "（停止重连：改 .env 的 PI_REMOTE_TOKEN 或重新配对后重启 pi）";
      log("relay 鉴权失败:", msg.code || "", msg.error, hint);
      try { bridge.ws && bridge.ws.close(4001, "auth failed"); } catch {}
      return;
    }
    // 认证成功才重置退避：握手成功本身不代表对端可用（可能马上断开）。
    bridge.authFailed = false;
    bridge.backoff = RECONNECT_MIN;
    bridge.applyRelayCaps(msg);
    // 加密阶段 1：本机持有设备钥且 relay 按钥接受（auth:"key"）才走 ACK 自持逻辑；
    // relay 没走钥鉴权（旧 relay 按令牌登录）只记一行——本次连接就是令牌连接，不补降级动作。
    if (bridge.deviceKey) {
      if (bridge.relayAuth === "key") bridge.noteKeyAuthed(msg);
      else log("本机持有设备钥，但 relay 未走钥鉴权（auth=" + (bridge.relayAuth || "null") + "），按令牌连接运行，ACK 逻辑不启用");
    }
    bridge.onAuthSuccess();
    return;
  }
  if (msg.type === "auth_challenge") {
    // 加密阶段 1（§3.3）：relay 对钥 auth 的挑战。用 DIK 对域分隔输入签名回 auth_response，
    // 仍走既有 15 秒鉴权截止（armAuthDeadline 在 onopen 已挂），不另设预算。
    // 签不出/材料不合口径就不作答——绝不改走令牌重发 auth（relay 拒降级，桥也不自作主张），
    // 本次连接等截止关闭即失败，日志写清。
    if (!bridge.deviceKey || !bridge.pendingClientNonce) {
      log("收到 auth_challenge 但本机不在钥模式，忽略（不作答）");
      return;
    }
    const sig = signAuthChallenge(bridge.deviceKey, msg.nonce, bridge.pendingClientNonce);
    if (!sig) {
      log("auth_challenge 材料不合口径或签名失败，本次连接不作答（等待鉴权截止关闭）");
      return;
    }
    bridge.send({ type: "auth_response", sig }, { essential: true });
    return;
  }
  if (msg.type === "content_key_grant") {
    // 加密阶段 1（§3.2）：在线持钥端经 relay 透传来的 ACK 交付，解包后存回钥文件自持。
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
      if (msg.ok) {
        log("房间", room, "存量迁移完成：relay 校验通过（msgCount/lastHash 一致），明文世代已删除");
        bridge.plainHistoryRooms.delete(room);
        bridge.relayEncRooms.add(room);
        bridge.migrationPending = null;
        if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
          bridge.closeActiveShell("room_encrypted");
        }
      } else {
        log("错误：房间", room, "存量迁移校验未通过（", msg.reason || msg.message || "未说明", "），relay 保留双世代，未删除明文；可重入重试");
      }
    } else {
      log("收到 migration_result（room", room + "，ok=" + !!msg.ok + "），当前无待确认的迁移");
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
      log("错误：relay 以 crypto_required 拒绝加密房间操作（", msg.message || "", "），本连接已停止向该房间发送正文，不会回退明文");
    }
    if (msg.code === "device_mismatch") log("relay 拒绝了与设备令牌不符的帧:", msg.message || "");
    // key_mismatch is a reconciliation warning (design section 3.5), not an
    // auth failure: warn loudly, never touch the held keys automatically.
    if (msg.code === "key_mismatch") bridge.noteKeyMismatch(msg.message || "");
    // 旧 relay 不认 room_label：退回整包 room_register，改名照样能同步
    if (msg.code === "unknown_type" && /room_label/.test(String(msg.message || ""))) {
      bridge.noRoomLabel = true;
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
    }
    if (msg.code === "unknown_type" && /file_cache_(?:put|invalidate)/.test(String(msg.message || ""))) {
      bridge.noFileCache = true;
    }
    if (msg.code === "unknown_type" && !bridge._unknownLogged) {
      bridge._unknownLogged = true;
      log("relay 不支持新帧，清单/窗口功能降级:", msg.message || "");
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
  if (msg.type === "room_registered") {
    if (!bridge.roomId || String(msg.room) !== bridge.roomId) return;
    bridge.relayV3 = true;
    bridge.confirmedRoom = bridge.roomId;
    if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
    // Phase 3: adopt a relay-carried RCK wrap / detect plaintext history
    // and start migration. When migration starts it bumps the epoch and
    // queues a fresh registration, so the normal alignment below must
    // not ALSO run against this (pre-migration) reply.
    if (bridge.noteRoomCrypto(msg)) return;
    bridge.syncSnapshot(msg);
    // sync 完成后再重发交回本机仍在开的 dialog（发现 A-5）：排在快照帧之后发出，
    // 不会被 relay 的清槽/对齐冲掉，等待卡/注意力的断粮到此补齐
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
    log("relay 要求全量快照:", msg.reason || "");
    bridge.pushSnapshot("snapshot_request");
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "resend_snapshot") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("忽略其他房间的 resend_snapshot:", room);
      return;
    }
    log("relay 要求重推快照");
    bridge.pushSnapshot("resend_snapshot", undefined, String(room));
    bridge.pushTaskList();
    bridge.publishRemoteQueue();
    return;
  }
  if (msg.type === "ext_status_request") {
    const room = msg.room != null && msg.room !== "" ? String(msg.room) : bridge.roomId;
    if (!room || (bridge.roomId && String(room) !== String(bridge.roomId))) {
      log("忽略其他房间的 ext_status_request:", room);
      return;
    }
    // The relay's per-room cache of this snapshot is empty (cleared on
    // re-registration, or never warmed) and a viewer is waiting on it:
    // re-send the full snapshot so the relay can cache it and the
    // viewer can adopt the device switch truth.
    try { bridge.emitExtStatus(); } catch {}
    return;
  }
  if (msg.type === "usage_refresh") {
    // P10：viewer 打开设置页 → relay 转发。增量扫描后回 usage_snapshot（relay 校验/缓存/分发给 viewer）
    bridge.refreshUsage(msg);
    return;
  }
  if (msg.type === "dialog_gate") {
    // relay 推送的 viewer 在线门控（订阅数 0↔>0 / 桥重连补发）：接管门控第②条的数据来源
    const hasViewers = msg.hasViewers === true;
    const flippedOff = bridge.dialogGateHasViewers && !hasViewers;
    bridge.dialogGateHasViewers = hasViewers;
    if (flippedOff) {
      // viewer 全离场：接管中的 dialog 无人能答、本机也不弹窗——立即交回本机，
      // 不许干等超时落定（fail-open 红线，发现 A-1；与 socketGone 同路）
      try { bridge.releaseAllHeldDialogs("local"); } catch {}
    } else if (hasViewers) {
      // viewer 进入房间或刷新重连：若有本机等待中的可回收 ask_user 弹窗，立即无缝升级为远程可答卡
      try { bridge.reclaimLocalDialogs(); } catch {}
    }
    return;
  }
  if (msg.type === "dialog_answer_switch") {
    // 开关下达（UI→relay→桥）：仅内存持有，默认开（env 可退回关）
    const enabled = msg.enabled === true;
    if (enabled !== bridge.dialogAnswerEnabled) {
      bridge.dialogAnswerEnabled = enabled;
      log("对话框远程应答接管:", enabled ? "开（仍需 viewer 在线才接管）" : "关");
      try { bridge.emitExtStatus(); } catch {}
      if (!enabled) {
        // 开关关闭：持留 dialog 立即交回本机弹窗，不等超时（fail-open，发现 A-1）
        try { bridge.releaseAllHeldDialogs("local"); } catch {}
      } else {
        // 开关开启（含在只读卡上点“开启网页回答”）：把正在本机等待的可回收 ask_user 弹窗当场升级为远程可答
        try { bridge.reclaimLocalDialogs(); } catch {}
      }
    }
    return;
  }
  if (msg.type === "ask_user_switch") {
    // G1 开关下达（与 dialog_answer_switch 同路同纪律）：仅内存持有，重启回默认
    bridge.setAskUserEnabled(msg.enabled === true);
    return;
  }
  if (msg.type === "approval_gate_switch") {
    // G2 开关下达：enabled 必带；tier（high-risk|all-non-readonly|list）与 tools（名单制）可选
    bridge.setApprovalGate({ enabled: msg.enabled === true, tier: msg.tier, tools: msg.tools });
    return;
  }
  if (msg.type === "dialog_answer") {
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      // 发往别的会话的答案不落本会话：回 gone 让答题端收回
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
    // 会话切换窗口内旧房间仍 online，此时注入会送到已离开的会话：报回原房间（relay 路由给它的观众）
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      log("忽略发往其他会话的注入:", msg.room, "!=", bridge.roomId);
      bridge.failRemote(msg.enc === 1 ? "" : String(msg.text ?? ""), "目标会话已切换，消息未注入", String(msg.room), cid, "session_switched");
      return;
    }
    if (msg.enc === 1) {
      if (typeof msg.ct !== "string" || !msg.ct) {
        bridge.failRemote("", "加密消息缺少密文，消息未注入", null, cid, "bad_args");
        return;
      }
      const enc = bridge.encEntry(bridge.roomId);
      if (!enc) {
        bridge.failRemote("", "当前房间内容钥未就绪，消息未注入", null, cid, "crypto_required");
        return;
      }
      const text = decryptTextCt(enc.rck, msg.ct);
      if (text === null) {
        bridge.failRemote("", "加密消息解密失败，消息未注入", null, cid, "bad_args");
        return;
      }
      if (typeof msg.h === "string" && msg.h) {
        const expectedH = remoteHashOf(enc.rck, text);
        const a = Buffer.from(expectedH, "utf8");
        const b = Buffer.from(msg.h, "utf8");
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          bridge.failRemote("", "加密消息校验失败，消息未注入", null, cid, "bad_args");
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
      log("忽略发往其他会话的中断:", msg.room, "!=", bridge.roomId);
      return;
    }
    try {
      if (typeof bridge.ctx?.abort === "function") {
        bridge.noteTurnStopped("remote");
        const snap = bridge.captureAbortQueue();
        const after = () => {
          bridge.handBackAbortedQueue(snap);
          bridge.failAllPendingRemoteQueue("已停止，待发消息没有送进会话", "aborted");
        };
        const r = bridge.ctx.abort();
        if (r && typeof r.then === "function") r.then(after, (e: any) => log("abort 异常:", e?.message));
        else after();
        log("已执行 abort");
      } else {
        log("当前 ctx 无 abort 能力");
      }
    } catch (e: any) {
      log("abort 失败:", e?.message);
    }
    return;
  }
}
