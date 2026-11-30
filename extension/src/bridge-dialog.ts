import { PROTOCOL, RemoteError } from "./constants";
import { log, recordDiagError } from "./diag";
import { APPROVAL_CHOICE_DENY, APPROVAL_CHOICE_ONCE, APPROVAL_CHOICE_SESSION, APPROVAL_GATE_TIERS, APPROVAL_READONLY_TOOLS, APPROVAL_SCOPES, APPROVAL_WORKSPACE_WRITE_TOOLS, ASK_USER_TOOL_NAME, DIALOG_KINDS, TAP_TAG, approvalBlockReason, approvalCommandMatchesAllowlist, approvalGateDecision, approvalPathWithinRoot, approvalSummary, askResultError, askResultMultiOk, askResultOk, askResultUnanswered, askSelectComponentFactory, askTimeoutMs, buildDialogOpen, isAskLocalFreeText, makeDialogMethod, makeObserveMethod, multiSelectRange, prepareAskOptions, tapSink, validateAskOptions, validateMultiValues } from "./dialog-approval";
import type { ApprovalPolicyScope } from "./dialog-approval";
import { decryptTextCt, encryptAckText, encryptTextCt } from "./crypto";

/* ---------------- 对话框观察 tap（O1）：安装 / 捕获 / 自检 / 还原 ---------------- */

/** 在 session_start（bindSession 尾部）与自检自愈路径调用：把当前 ctx.ui 上的
 *  dialog 四方法与 fire-and-forget 全族 wrap 一层。已带 TAP_TAG 的方法直接接管
 *  （wrap 只做一次，闭包经 tapSink 找当前 Bridge）。本机无 UI（hasUI=false）不装。
 *  装不上（赋值不生效等）→ tapState=failed，UI 侧自动回退 ui_prompt 信号模式。 */
export function bridgeInstallDialogTap(bridge: any) {
  try {
    const ctx: any = bridge.ctx;
    if (!ctx) return;
    try { if (ctx.hasUI === false) return; } catch { return; }
    let ui: any;
    try { ui = ctx.ui; } catch { return; }
    if (!ui || typeof ui !== "object") return;
    tapSink.bridge = bridge;
    const dialogMethods = ["select", "confirm", "input", "editor"];
    const observeMethods = ["notify", "setStatus", "setWidget", "setTitle", "setWorkingMessage", "setWorkingVisible", "setWorkingIndicator", "setHiddenThinkingLabel"];
    for (const name of dialogMethods) {
      const cur = ui[name];
      if (typeof cur !== "function" || (cur as any)[TAP_TAG]) continue;
      const wrapped = makeDialogMethod(ui, cur, name);
      try { ui[name] = wrapped; } catch { continue; }
      if (ui[name] === wrapped && !bridge.tapOriginals.has(name)) bridge.tapOriginals.set(name, cur);
    }
    for (const name of observeMethods) {
      const cur = ui[name];
      if (typeof cur !== "function" || (cur as any)[TAP_TAG]) continue;
      const wrapped = makeObserveMethod(ui, cur, name);
      try { ui[name] = wrapped; } catch { continue; }
      if (ui[name] === wrapped && !bridge.tapOriginals.has(name)) bridge.tapOriginals.set(name, cur);
    }
    bridge.tapUi = ui;
    const ready = dialogMethods.every((name) => typeof ui[name] === "function" && !!(ui[name] as any)[TAP_TAG]);
    if (ready) {
      if (bridge.tapState !== "ok") {
        bridge.tapState = "ok";
        bridge.tapMissed = 0;
        log("dialog tap 已安装（观察模式：弹窗内容可见）");
        bridge.emitExtStatus();
      }
    } else if (bridge.tapState === "ok") {
      bridge.tapState = "failed";
      log("dialog tap 安装不完整，已回退信号模式");
      bridge.emitExtStatus();
    }
  } catch (e: any) {
    log("dialog tap 安装失败（已忽略，本机不受影响）:", e?.message);
  }
}

/** 会话关闭时还原被 wrap 的方法（仍是 tapSink 属主才做，避免拆掉新 Bridge 接管的 wrap）。 */
export function bridgeUninstallDialogTap(bridge: any) {
  // 接管持留的 dialog 先按取消落定：会话正在拆，不调原方法、不留挂起 promise（与属主无关，先于还原）
  try { bridge.releaseAllHeldDialogs("cancel"); } catch {}
  try { if (bridge.reclaimableLocalDialogs) bridge.reclaimableLocalDialogs.clear(); } catch {}
  bridge.localOpenDialogs.clear(); // 已交回本机的登记随会话关闭一并作废（发现 A-5）
  try {
    if (tapSink.bridge !== bridge) return;
    tapSink.bridge = null;
    const ui: any = bridge.tapUi;
    if (ui) {
      for (const [name, orig] of bridge.tapOriginals) {
        try { if ((ui[name] as any) && (ui[name] as any)[TAP_TAG]) ui[name] = orig; } catch {}
      }
    }
    bridge.tapOriginals.clear();
    bridge.tapOpenDialogs.clear();
    bridge.tapState = "off";
  } catch {}
}

/** dialog 方法被调用（wrap 内同步执行）：组 dialog_open 帧并登记在开表。返回 dialogId。 */
export function bridgeNoteDialogCapture(bridge: any, kind: string, args: any[]): string | null {
  try {
    const id = `dlg-${++bridge.tapSeq}`;
    const startedAt = Date.now();
    bridge.tapOpenDialogs.set(id, startedAt);
    bridge.tapCaptures += 1;
    bridge.tapMissed = 0;
    bridge.tapLastCaptureAt = startedAt;
    if (bridge.tapState === "failed") bridge.tapState = "ok"; // 捕获恢复 = 自愈
    bridge.emitEvent(buildDialogOpen(kind, args, id, startedAt));
    return id;
  } catch {
    return null;
  }
}

/** dialog 的 promise 落定（wrap 内挂的 then 回调）：发 dialog_close 并销账。 */
export function bridgeNoteDialogClosed(bridge: any, dialogId: string, outcome: string) {
  try {
    bridge.localOpenDialogs.delete(dialogId); // 交回本机的登记同步销账（发现 A-5）
    if (!bridge.tapOpenDialogs.delete(dialogId)) return;
    bridge.emitEvent({ type: "dialog_close", dialogId, outcome, at: Date.now() });
  } catch {}
}

/* ---------------- 对话框应答接管（O2）：持留 / 裁决 / 落回 ----------------
 * 语义定版（定版说明第一部分 §2）：接管不是竞速——门控（开关 AND viewer 在线）全真时
 * 不调原方法、桥持 promise 等远程裁决；任一不成立走 O1 透传，与今天逐字一致。
 * fail-open 红线：tap 自检失效整体退回透传；连接断开把持留 dialog 交回本机弹窗；
 * 任何路径都不许让调用方的 promise 永久挂起或无声消失。 */

/** 按 pi 原语义的"取消"返回值：confirm 回 false，其余回 undefined。 */
export function bridgeDialogCancelValue(bridge: any, kind: string): any {
  return kind === "confirm" ? false : undefined;
}

/** 直连远程应答门控（ask_user / 审批门）：不依赖本机 ctx.ui tap 包装，只要开关开、有 viewer 在线且已注册房间即可接管。 */
export function bridgeCanRemoteAnswerDirect(bridge: any): boolean {
  return !!(bridge.dialogAnswerEnabled && bridge.dialogGateHasViewers && bridge.roomId);
}

/** 门控翻真（viewer 回到房间、刷新重连，或在只读卡上点“开启网页回答”）时，把正在本机终端等待的可回收 ask_user 弹窗无缝升级为远程可答卡。 */
export function bridgeReclaimLocalDialogs(bridge: any) {
  if (!bridge.canRemoteAnswerDirect()) return;
  if (!bridge.reclaimableLocalDialogs || !bridge.reclaimableLocalDialogs.size) return;
  for (const promote of [...bridge.reclaimableLocalDialogs]) {
    try { promote(); } catch {}
  }
}

/** dialog 调用入口（wrap 内同步执行）：门控全真返回桥持的 promise，否则返回 null 落回透传。
 *  接管的 dialog 按调用顺序排队，同一时刻只一个处于可应答态（与本机单焦点对齐）。
 *  onSettle（可选）在该 dialog 唯一落定时恰好回调一次、带落定原因
 *  （answered / denied / timeout / aborted / local）：resolve 值本身装不下原因，
 *  需要按原因区分后续文案的生产者（如审批门）靠它分辨「用户拒绝」与「无人应答」。 */
export function bridgeBeginDialog(
  bridge: any,
  kind: string,
  args: any[],
  release: () => any,
  onSettle?: (reason: string) => void,
  beginOpts?: { directRemote?: boolean; allowFreeText?: boolean },
): Promise<any> | null {
  if (!bridge.dialogAnswerEnabled || !bridge.dialogGateHasViewers) return null;
  if (!beginOpts?.directRemote && bridge.tapState !== "ok") return null; // 自检失效 → O2 tap 透传整体退回本机；直连生产者不依赖 tap
  if (!bridge.roomId) return null;
  const opts = kind !== "editor" && args[2] && typeof args[2] === "object" ? args[2] : null;
  const signal = opts ? opts.signal : null;
  if (signal && signal.aborted) return null; // 已中止的调用落回原方法，按 pi 原语义处理
  const id = `dlg-${++bridge.tapSeq}`;
  let resolveFn: (value: any) => void = () => {};
  let rejectFn: (err: any) => void = () => {};
  const promise = new Promise<any>((res, rej) => { resolveFn = res; rejectFn = rej; });
  const entry: any = {
    id, kind, args, release,
    resolve: resolveFn, reject: rejectFn,
    settled: false, active: false, startedAt: 0, timer: null,
    signal: signal && typeof signal.addEventListener === "function" ? signal : null,
    onAbort: null,
    onSettle: typeof onSettle === "function" ? onSettle : null,
    allowFreeText: beginOpts?.allowFreeText === true,
  };
  if (entry.signal) {
    entry.onAbort = () => {
      try {
        if (entry.active) bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "aborted");
        else bridge.dropQueuedDialog(entry);
      } catch {}
    };
    try { entry.signal.addEventListener("abort", entry.onAbort, { once: true }); } catch { entry.onAbort = null; }
  }
  bridge.dialogHeld.set(id, entry);
  if (bridge.dialogActiveId) bridge.dialogHeldQueue.push(id);
  else bridge.activateHeldDialog(entry);
  return promise;
}

/** 排队首个 dialog 点亮为可应答态：登记进 tap 在开表（与 O1 捕获同一本账，
 *  自检新鲜度与 Host 诊断 open 数都认它），发带 answerable 的 dialog_open，起裁决计时。 */
export function bridgeActivateHeldDialog(bridge: any, entry: any) {
  entry.active = true;
  bridge.dialogActiveId = entry.id;
  entry.startedAt = Date.now();
  bridge.tapOpenDialogs.set(entry.id, entry.startedAt);
  bridge.tapCaptures += 1;
  bridge.tapMissed = 0;
  bridge.tapLastCaptureAt = entry.startedAt;
  const open = buildDialogOpen(entry.kind, entry.args, entry.id, entry.startedAt);
  open.answerable = true;
  // 超时由桥裁决：opts.timeout 优先（已在 open 帧里），没有就用协议登记的桥侧上限；
  // 兜底值写回帧里——观看端倒计时与重连补发后的剩余时限（startedAt+timeout 重算）同源
  const limit = (PROTOCOL.limits as any).dialogAnswerTimeoutMs;
  const ms = typeof open.timeout === "number" && open.timeout > 0
    ? open.timeout
    : (typeof limit === "number" && limit > 0 ? limit : 120000);
  if (typeof open.timeout !== "number") open.timeout = ms;
  bridge.emitEvent(open);
  entry.timer = setTimeout(() => {
    try { bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "timeout"); } catch {}
  }, ms);
  // 不 unref：这个定时器一响就要 resolve 掉宿主那个 promise，是正确性依赖而不是保洁定时器。
  // unref 之后事件循环一空进程就退，持留 dialog 永远不落定（与 attach.cjs 前台窗口定时器同一条教训）。
}

export function bridgeActivateNextHeldDialog(bridge: any) {
  if (bridge.dialogActiveId) return;
  while (bridge.dialogHeldQueue.length) {
    const id = bridge.dialogHeldQueue.shift() as string;
    const next = bridge.dialogHeld.get(id);
    if (!next || next.settled) continue;
    bridge.activateHeldDialog(next);
    return;
  }
}

/** Fire an entry's optional settle-reason hook exactly once (the entry's
 *  settled flag already guarantees a single settle path runs). Hook
 *  errors never disturb the settle itself. */
export function bridgeFireDialogSettle(bridge: any, entry: any, reason: string) {
  const hook = entry.onSettle;
  entry.onSettle = null;
  if (typeof hook === "function") {
    try { hook(reason); } catch {}
  }
}

/** 持留 dialog 的唯一落定出口：resolve + （点亮过的）发 dialog_close{reason,note?} + 点亮下一个。
 *  note 只进 close 帧供广播呈现，绝不进 resolve 值（pi 值域装不下，定版明文）。 */
export function bridgeSettleHeldDialog(bridge: any, entry: any, value: any, reason: string, note?: string, noteEnc?: string) {
  if (entry.settled) return;
  entry.settled = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  const wasActive = bridge.dialogActiveId === entry.id;
  if (wasActive) bridge.dialogActiveId = null;
  if (entry.active) {
    bridge.tapOpenDialogs.delete(entry.id);
    const close: any = { type: "dialog_close", dialogId: entry.id, outcome: "resolved", reason, at: Date.now() };
    // (b+) a sealed answer's deny reason rides as noteEnc: the bare ct
    // string the answering viewer sent, passed through unopened (the
    // bridge never reads the note) instead of any plaintext note.
    if (typeof noteEnc === "string" && noteEnc) close.noteEnc = noteEnc;
    else if (typeof note === "string" && note) close.note = note.slice(0, (PROTOCOL.limits as any).dialogNoteMax || 500);
    bridge.emitEvent(close);
  }
  bridge.fireDialogSettle(entry, reason);
  entry.resolve(value);
  if (wasActive) bridge.activateNextHeldDialog();
}

/** 排队中的 dialog 被 abort：从未点亮过，不发任何帧，静默按取消 resolve。 */
export function bridgeDropQueuedDialog(bridge: any, entry: any) {
  if (entry.settled) return;
  entry.settled = true;
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  bridge.fireDialogSettle(entry, "aborted");
  entry.resolve(bridge.dialogCancelValue(entry.kind));
}

/** 远程答案 → resolve 值（与 pi 原语义逐字对齐）。形状不合法回 { ok:false }。 */
export function bridgeDialogAnswerValue(bridge: any, entry: any, msg: any): { ok: boolean; value?: any } {
  const action = typeof msg.action === "string" ? msg.action : "";
  if (action === "deny") return { ok: true, value: bridge.dialogCancelValue(entry.kind) };
  if (entry.kind === "confirm") {
    return action === "allow" ? { ok: true, value: true } : { ok: false };
  }
  if (entry.kind === "multiselect") {
    // 多选（G3）：应答带 values 数组（与 value 互斥）；按选项表过滤伪造值、去重并按
    // min/maxSelect 裁决，不满足回 bad_args 不落定——resolve 值域为 string[]
    if (action !== "submit") return { ok: false };
    const options = Array.isArray(entry.args[1]) ? entry.args[1].map((v: any) => String(v ?? "")) : [];
    const mopts = entry.args[2] && typeof entry.args[2] === "object" ? entry.args[2] : {};
    const range = multiSelectRange(options.length, mopts.minSelect, mopts.maxSelect);
    const verdict = validateMultiValues(options, msg.values, range.min, range.max);
    return verdict.ok ? { ok: true, value: verdict.values } : { ok: false };
  }
  if (action !== "submit") return { ok: false };
  const value = msg.value;
  if (typeof value !== "string") return { ok: false };
  if (entry.kind === "select") {
    const options = Array.isArray(entry.args[1]) ? entry.args[1].map((v: any) => String(v ?? "")) : [];
    if (options.includes(value)) return { ok: true, value };
    // 允许自由输入的 ask_user 单选：支持网页端在保留选项列表的同时直接提交自定义回答（一步完成，无需销毁选项切二段弹窗）
    if (entry.allowFreeText && value.trim()) {
      return { ok: true, value: { __askLocalFreeText: value.trim() } };
    }
    return { ok: false };
  }
  return { ok: true, value };
}

/** (b+) interaction-text seal context (crypto.dialog): non-null only
 *  when this room is the confirmed encrypted room AND the relay declared
 *  crypto.dialog in auth_result. encEntry already gates on content
 *  readiness (key auth + relay crypto.content + held ACK); anything less
 *  and interaction frames go out byte-identical to before (b+). */
export function bridgeDialogSealContext(bridge: any): { entry: any; ack: Buffer } | null {
  if (!bridge.relayCaps || !bridge.relayCaps.has("crypto.dialog")) return null;
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !entry.rck) return null;
  const ack = bridge.accountAck();
  if (!ack) return null;
  return { entry, ack };
}

/** True while the loaded key file carries a content key that failed
 *  the load-time 32-byte validation (parseDeviceKeyData). Such a fault
 *  can only heal by fixing the file and reloading, never at runtime. */
export function bridgeSealKeyFileInvalid(bridge: any): boolean {
  return !!(bridge.deviceKey && Array.isArray(bridge.deviceKey.invalidContentKeys) && bridge.deviceKey.invalidContentKeys.length);
}

/** D-5: surface a malformed content key found at load time. One loud
 *  error-level log line plus a diagnostics-ring entry; the fault also
 *  stays readable in get_host_diag (seal block) for as long as the
 *  loaded key carries the bad entries. */
export function bridgeNoteSealKeyFileFault(bridge: any) {
  if (!bridge.sealKeyFileInvalid()) return;
  const bad = bridge.deviceKey.invalidContentKeys as { account: string; slot: string; bytes: number }[];
  const parts = bad.map((b) => "账号 " + b.account + " 的" + (b.slot === "prev" ? "上一把" : "当前") + "内容钥" + (b.bytes < 0 ? "无法 base64 解码" : "解码后 " + b.bytes + " 字节（应为 32 字节）"));
  bridge.sealKeyFault = "设备钥文件的内容钥无效：" + parts.join("；");
  bridge.sealFaultAnnounced = true;
  log("错误：" + bridge.sealKeyFault + "。受影响账号的对话文本无法密封：加密房间的对话框只显示结构、没有正文（fail-closed，不会发明文）。请重新配对或重生成设备钥文件后重启扩展；诊断见 get_host_diag 的 seal 段。");
  try { recordDiagError(bridge.sealKeyFault); } catch {}
}

/** D-5: record a runtime seal/open failure. The first failure of an
 *  episode is announced loudly (error-level log + diagnostics ring);
 *  repeats only bump the counter -- before D-5 every failed message
 *  wrote its own log line (438 lines over three days on one rig) and
 *  the fault still went unnoticed. The frame fallback itself is
 *  unchanged: textless, fail-closed. */
export function bridgeNoteSealFailure(bridge: any, what: string, err?: any) {
  bridge.sealFailures += 1;
  const detail = err instanceof Error ? err.message : err ? String(err) : "";
  if (detail) bridge.sealLastError = detail;
  if (!bridge.sealKeyFault) {
    bridge.sealKeyFault = "对话文本密封失败（" + what + "）" + (detail ? "：" + detail : "");
  }
  if (!bridge.sealFaultAnnounced) {
    bridge.sealFaultAnnounced = true;
    log("错误：对话文本密封失败（" + what + "）：" + (detail || "未知错误") + "。加密房间的对话框将只显示结构、没有正文（fail-closed，不会发明文）；请检查设备钥文件的内容钥，或重新配对/重生成设备钥后重启扩展。后续失败只计数不再逐条刷日志，诊断见 get_host_diag 的 seal 段。");
    try { recordDiagError(bridge.sealKeyFault); } catch {}
  }
}

/** D-5: a successful seal/open ends a runtime fault episode. A fault
 *  sourced from the key file itself stands until reload (see
 *  sealKeyFileInvalid), so only runtime faults clear here. */
export function bridgeNoteSealSuccess(bridge: any) {
  if (bridge.sealFaultAnnounced && !bridge.sealKeyFileInvalid()) {
    log("对话文本密封已恢复正常");
    bridge.sealKeyFault = null;
  }
  if (!bridge.sealKeyFileInvalid()) bridge.sealFaultAnnounced = false;
}

/** (b+) seal one outgoing interaction frame (crypto.dialog, design
 *  section 3.1). The single out-gate in emitEventNow covers every
 *  producer -- tap capture, held-dialog activation, ask_user, the
 *  approval gate, local-fallback republication -- because all of them
 *  emit through emitEvent. Only a copy is sealed: held entries and
 *  local dialogs keep their plaintext args untouched. Seal failure
 *  never falls back to plaintext: once the seal conditions hold, a
 *  frame whose seal throws goes out textless -- structure fields
 *  kept, every text field dropped, no sealed field attached -- and
 *  the failure is recorded through noteSealFailure (D-5: first
 *  failure of an episode is announced loudly, repeats only count).
 *  Plaintext only ever leaves when the seal conditions
 *  themselves do not hold (see dialogSealContext). */
export function bridgeSealInteractionEvent(bridge: any, ev: any): any {
  if (!ev || typeof ev !== "object") return ev;
  const type = ev.type;
  if (type !== "dialog_open" && type !== "ui_prompt_start" && type !== "ui_prompt_end" && type !== "ext_notify") return ev;
  const ctx = bridge.dialogSealContext();
  if (!ctx) return ev;
  try {
    if (type === "dialog_open") {
      // Pack order follows buildDialogOpen's own field order.
      const pack: any = {};
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) {
        if (ev[f] !== undefined) pack[f] = ev[f];
      }
      if (!Object.keys(pack).length) return ev;
      const out: any = { ...ev };
      out.textEnc = { enc: 1, ct: encryptTextCt(ctx.entry.rck, JSON.stringify(pack)) };
      if (typeof ev.title === "string" && ev.title) out.titleEnc = encryptAckText(ctx.ack, ev.title);
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) delete out[f];
      bridge.noteSealSuccess();
      return out;
    }
    if (type === "ext_notify") {
      if (typeof ev.message !== "string" || !ev.message) return ev;
      const out: any = { ...ev, messageEnc: { enc: 1, ct: encryptTextCt(ctx.entry.rck, ev.message) } };
      delete out.message;
      bridge.noteSealSuccess();
      return out;
    }
    // ui_prompt_start / ui_prompt_end: both frames carry the title
    // (INVENTORY 7.5), so both are sealed the same way.
    if (typeof ev.title !== "string" || !ev.title) return ev;
    const out: any = { ...ev, titleEnc: encryptAckText(ctx.ack, ev.title) };
    delete out.title;
    bridge.noteSealSuccess();
    return out;
  } catch (err) {
    // Seal conditions held but sealing threw: the encryption promise
    // must not be silently broken by one runtime error, so the frame
    // goes out textless (structure only, no text, no *Enc fields).
    bridge.noteSealFailure(type, err);
    const out: any = { ...ev };
    if (type === "dialog_open") {
      for (const f of ["title", "options", "message", "placeholder", "prefill"]) delete out[f];
    } else if (type === "ext_notify") {
      delete out.message;
    } else {
      delete out.title;
    }
    delete out.textEnc;
    delete out.titleEnc;
    delete out.messageEnc;
    return out;
  }
}

/** (b+) open a sealed answer frame (crypto.dialog, design section
 *  3.4): valueEnc/valuesEnc are opened with this room's RCK and
 *  rewritten to the plaintext shape dialogAnswerValue already
 *  adjudicates. Both wire spellings carry the same AES-256-GCM
 *  ciphertext and are accepted -- the {enc:1, ct} envelope and the
 *  bare ct string. noteEnc is deliberately NOT opened here: it passes
 *  through to dialog_close verbatim (design section 2.3). A frame
 *  whose sealed fields fail to open, or that mixes plaintext answer
 *  fields with sealed ones, is rejected whole: the caller replies
 *  bad_args and ciphertext never reaches pi as a value. */
export function bridgeOpenSealedAnswer(bridge: any, msg: any): { ok: boolean; msg?: any } {
  if (msg.valueEnc === undefined && msg.valuesEnc === undefined && msg.noteEnc === undefined) return { ok: true, msg };
  if (msg.value !== undefined || msg.values !== undefined || msg.note !== undefined) return { ok: false };
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !entry.rck) return { ok: false };
  const openField = (field: any): string | null => {
    const ct = typeof field === "string"
      ? field
      : field && typeof field === "object" && field.enc === 1 && typeof field.ct === "string" ? field.ct : null;
    return ct ? decryptTextCt(entry.rck, ct) : null;
  };
  const out: any = { ...msg };
  let openedAny = false;
  if (msg.valueEnc !== undefined) {
    const value = openField(msg.valueEnc);
    // D-5: a present sealed field that will not open is a key-side
    // fault (wrong/stale room key), distinct from a malformed frame;
    // count it on the seal-health surface. The rejection itself is
    // unchanged (bad_args, dialog stays answerable).
    if (value === null) { bridge.noteSealFailure("dialog_answer", "sealed answer field failed to open"); return { ok: false }; }
    out.value = value;
    delete out.valueEnc;
    openedAny = true;
  }
  if (msg.valuesEnc !== undefined) {
    const raw = openField(msg.valuesEnc);
    if (raw === null) { bridge.noteSealFailure("dialog_answer", "sealed answer field failed to open"); return { ok: false }; }
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch { return { ok: false }; }
    if (!Array.isArray(parsed)) return { ok: false };
    out.values = parsed.map((v: any) => String(v ?? ""));
    delete out.valuesEnc;
    openedAny = true;
  }
  if (openedAny) bridge.noteSealSuccess();
  return { ok: true, msg: out };
}

/** relay 转来的 dialog_answer（先答广播）：只有当前可应答的那一个能被 resolve；
 *  迟到 / 排队中 / 未知 id 一律回 dialog_gone；形状不合法回 bad_args（dialog 仍可答）。
 *  回执统一走 dialog_answer_result 帧（aid 对号）。 */
export function bridgeNoteDialogAnswer(bridge: any, msg: any) {
  const aid = typeof msg.aid === "string" ? msg.aid : "";
  const dialogId = typeof msg.dialogId === "string" ? msg.dialogId : "";
  const reply = (ok: boolean, code?: string) => {
    if (!aid) return;
    const frame: any = { type: "dialog_answer_result", aid, dialogId, ok };
    if (!ok && code) frame.code = code;
    try { bridge.send(frame); } catch {}
  };
  try {
    const entry = dialogId ? bridge.dialogHeld.get(dialogId) : null;
    if (!entry || entry.settled || !entry.active || bridge.dialogActiveId !== dialogId) {
      reply(false, "dialog_gone");
      return;
    }
    // (b+) a sealed answer is opened with the room RCK before
    // adjudication; a failed open rejects as bad_args and the dialog
    // stays answerable (same posture as an out-of-range value).
    const opened = bridge.openSealedAnswer(msg);
    if (!opened.ok) {
      log("sealed dialog answer failed to open; rejected as bad_args:", dialogId);
      reply(false, "bad_args");
      return;
    }
    const answer = opened.msg;
    const verdict = bridge.dialogAnswerValue(entry, answer);
    if (!verdict.ok) {
      reply(false, "bad_args");
      return;
    }
    const isDeny = answer.action === "deny";
    // (b+) the deny reason follows the question's form: a sealed
    // answer's noteEnc is normalized to the bare ct string and passed
    // through to dialog_close unopened; a plaintext note keeps the
    // existing clamp-and-carry path, and only when no noteEnc exists.
    const rawNoteEnc = isDeny ? answer.noteEnc : undefined;
    const noteEnc = typeof rawNoteEnc === "string" && rawNoteEnc
      ? rawNoteEnc
      : rawNoteEnc && typeof rawNoteEnc === "object" && rawNoteEnc.enc === 1 && typeof rawNoteEnc.ct === "string" && rawNoteEnc.ct
        ? rawNoteEnc.ct
        : undefined;
    const note = !noteEnc && isDeny && typeof answer.note === "string" && answer.note
      ? answer.note.slice(0, (PROTOCOL.limits as any).dialogNoteMax || 500)
      : undefined;
    bridge.settleHeldDialog(entry, verdict.value, isDeny ? "denied" : "answered", note, noteEnc);
    reply(true);
  } catch {
    reply(false, "dialog_gone");
  }
}

/* ---------------- G1 ask_user：开关 / 激活 / 执行 ---------------- */

/** 是否有「别家」同名 ask_user 工具已注册（pi-ask 等）：有则按二选一口径 ours 保持未激活（§3.4）。
 *  只能凭 sourceInfo.path 判定：路径缺失时无法证明是别家，按自家处理（不误伤）。 */
export function bridgeForeignAskUserPresent(bridge: any): boolean {
  try {
    const all = bridge.pi && typeof bridge.pi.getAllTools === "function" ? bridge.pi.getAllTools() : [];
    if (!Array.isArray(all)) return false;
    return all.some((t: any) => {
      if (!t || t.name !== ASK_USER_TOOL_NAME) return false;
      const p = t.sourceInfo && typeof t.sourceInfo.path === "string" ? t.sourceInfo.path : "";
      return p !== "" && !p.includes("pi-remote-sync");
    });
  } catch { return false; }
}

/** 按当前意图（开关 AND 无冲突 AND 注册成功）把 ask_user 同步进/出 active set。幂等，处处兜底。 */
export function bridgeSyncAskUserActivation(bridge: any) {
  const pi = bridge.pi;
  if (!pi || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  let active: string[] = [];
  try { active = pi.getActiveTools() || []; } catch { return; }
  if (!Array.isArray(active)) return;
  const has = active.includes(ASK_USER_TOOL_NAME);
  const remove = () => { try { pi.setActiveTools(active.filter((t: string) => t !== ASK_USER_TOOL_NAME)); } catch {} };
  if (!bridge.askUserEnabled || bridge.askUserRegisterFailed) {
    if (has) remove();
    return;
  }
  if (bridge.foreignAskUserPresent()) {
    if (!bridge._askConflictLogged) {
      bridge._askConflictLogged = true;
      log("检测到其他扩展已注册同名 ask_user 工具：按二选一口径，本扩展的 ask_user 保持未激活（如需改用本扩展的，请先停用对方）");
    }
    if (has) remove();
    return;
  }
  if (!has) {
    try { pi.setActiveTools([...active, ASK_USER_TOOL_NAME]); } catch (e: any) { log("激活 ask_user 失败:", e?.message); }
  }
}

/** ask_user 开关下达（ask_user_switch 帧）：仅内存，重启回默认（env 初始值）。 */
export function bridgeSetAskUserEnabled(bridge: any, enabled: boolean) {
  const on = enabled === true;
  if (on !== bridge.askUserEnabled) {
    bridge.askUserEnabled = on;
    log("ask_user 工具:", on ? "开" : "关");
    // The device truth changed: re-emit the snapshot so viewers align
    // their switch display with the device (same rule as setApprovalGate).
    try { bridge.emitExtStatus(); } catch {}
  }
  bridge.syncAskUserActivation();
}

const ASK_RECLAIM = Symbol("ask_reclaim");
const MAX_ASK_RECLAIMS = 20;

function remainingAskOpts(opts: any, deadline: number, reclaimCount: number): any | null {
  if (reclaimCount === 0) return opts;
  const next: any = opts && typeof opts === "object" ? { ...opts } : {};
  if (deadline > 0) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    next.timeout = left;
  }
  return next;
}

/** 运行一次可回收的本机 dialog：挂上子 AbortController 并向 bridge.reclaimableLocalDialogs 登记；
 *  若等待期间 viewer 回到房间或开启网页回答，bridgeReclaimLocalDialogs 会中止本机选择器，
 *  本函数仅在「确认是回收中止且未收到真实回答」时返回 ASK_RECLAIM，由外层无缝切回远程持留。 */
async function runReclaimableLocal(
  bridge: any,
  curOpts: any,
  runLocal: (localOpts: any) => Promise<any>,
): Promise<any> {
  const callerSignal = curOpts && typeof curOpts === "object" ? curOpts.signal : null;
  if (callerSignal && callerSignal.aborted) return undefined;
  const promoteAc = typeof AbortController === "function" ? new AbortController() : null;
  let onCallerAbort: (() => void) | null = null;
  if (promoteAc && callerSignal && typeof callerSignal.addEventListener === "function") {
    onCallerAbort = () => { try { promoteAc.abort(); } catch {} };
    try { callerSignal.addEventListener("abort", onCallerAbort, { once: true }); } catch { onCallerAbort = null; }
  }
  let promoted = false;
  let settled = false;
  const promote = () => {
    if (settled || promoted || !promoteAc) return;
    if (!bridge.canRemoteAnswerDirect()) return;
    if (callerSignal && callerSignal.aborted) return;
    promoted = true;
    try { promoteAc.abort(); } catch {}
  };
  if (promoteAc && bridge.reclaimableLocalDialogs) {
    bridge.reclaimableLocalDialogs.add(promote);
  }
  const localOpts = promoteAc
    ? { ...(curOpts && typeof curOpts === "object" ? curOpts : {}), signal: promoteAc.signal }
    : curOpts;
  try {
    const result = await runLocal(localOpts);
    if (promoted && !(callerSignal && callerSignal.aborted) && result === undefined) {
      return ASK_RECLAIM;
    }
    return result;
  } finally {
    settled = true;
    if (bridge.reclaimableLocalDialogs) bridge.reclaimableLocalDialogs.delete(promote);
    if (callerSignal && onCallerAbort) {
      try { callerSignal.removeEventListener("abort", onCallerAbort); } catch {}
    }
  }
}

/** ask_user 工具本体（§3.2/§3.3）：所有题型统一走直连远程持留 + 本机回退（含无 UI 远程作答与热回收），
 *  取消/超时/异常一律规范化为「未作答」结果，绝不抛错（抛错会让模型误判工具故障而重试）。 */
export async function bridgeExecuteAskUser(bridge: any, params: any, ctx: any, signal?: any): Promise<any> {
  const p = params && typeof params === "object" ? params : {};
  const question = typeof p.question === "string" ? p.question.trim() : "";
  if (!question) return askResultError("ask_user 需要非空的 question 参数。请重新提问。");
  const hasUi = !!(ctx && ctx.hasUI !== false && ctx.ui);
  if (!hasUi && !bridge.canRemoteAnswerDirect()) return askResultUnanswered("no_ui");
  const ui = hasUi ? ctx.ui : null;
  const title = question.slice(0, PROTOCOL.limits.dialogTitleMax);
  const opts: any = {};
  const timeout = askTimeoutMs(p.timeoutSec);
  if (timeout) opts.timeout = timeout;
  if (signal) opts.signal = signal;
  try {
    if (p.kind === "confirm") {
      const ok = await bridge.askConfirmHeldOrLocal(ui, title, typeof p.detail === "string" ? p.detail : "", opts);
      return askResultOk(ok ? "是" : "否", "confirm");
    }
    if (Array.isArray(p.options) && p.options.length) {
      const v = validateAskOptions(p.options);
      if (!v.ok) return askResultError(v.error);
      if (p.multi === true) return await bridge.executeAskMulti(title, v.options, p, ui, opts);
      const { display, recAt, sentinelAt } = prepareAskOptions(v.options, typeof p.recommended === "number" ? p.recommended : -1, p.allowFreeText !== false);
      const picked = await bridge.askSelectHeldOrLocal(ui, ctx, title, display, opts, sentinelAt >= 0);
      if (picked === undefined) return askResultUnanswered();
      if (isAskLocalFreeText(picked)) return askResultOk(picked.__askLocalFreeText, "select+input");
      if (sentinelAt >= 0 && picked === display[sentinelAt]) {
        // 哨兵自由项：紧接二段 input；二段取消/空白 = 整问取消，不再发第三段
        const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
        if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
        return askResultOk(text, "select+input");
      }
      // 推荐项被选中时把答案还原成选项原文（去掉「（推荐）」标记）
      return askResultOk(recAt >= 0 && picked === display[recAt] ? v.options[recAt] : picked, "select");
    }
    const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
    if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
    return askResultOk(text, "input");
  } catch (e: any) {
    log("ask_user dialog 异常（按未作答处理）:", e?.message);
    return askResultUnanswered();
  }
}

/** ask_user 二元确认的应答通道：直连 beginDialog（支持无 UI 远程作答），回落本机原 confirm（避免重复捕获）。 */
export async function bridgeAskConfirmHeldOrLocal(bridge: any, ui: any, title: string, detail: string, opts: any): Promise<boolean> {
  const localConfirm = () => {
    if (!ui) return Promise.resolve(false);
    const orig = bridge.tapOriginals.get("confirm");
    if (typeof orig === "function") return orig.apply(ui, [title, detail, opts]);
    return ui.confirm(title, detail, opts);
  };
  const held = bridge.beginDialog("confirm", [title, detail, opts], localConfirm, undefined, { directRemote: true });
  if (held) return (await held) === true;
  if (!ui) return false;
  const capId = bridge.noteDialogCapture("confirm", [title, detail, opts]);
  let outcome = "resolved";
  try {
    return (await localConfirm()) === true;
  } catch (e) {
    outcome = "error";
    throw e;
  } finally {
    if (capId) bridge.noteDialogClosed(capId, outcome);
  }
}

/** ask_user 自由文本的应答通道（单问及哨兵二段共用）：直连 beginDialog + 可回收本机回退。 */
export async function bridgeAskInputHeldOrLocal(bridge: any, ui: any, title: string, placeholder: string | undefined, opts: any): Promise<any> {
  const deadline = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? Date.now() + opts.timeout : 0;
  for (let reclaims = 0; reclaims <= MAX_ASK_RECLAIMS; reclaims++) {
    const curOpts = remainingAskOpts(opts, deadline, reclaims);
    if (!curOpts) return undefined;
    const localInput = () => {
      if (!ui) return Promise.resolve(undefined);
      return runReclaimableLocal(bridge, curOpts, (localOpts) => {
        const orig = bridge.tapOriginals.get("input");
        if (typeof orig === "function") return Promise.resolve(orig.apply(ui, [title, placeholder, localOpts]));
        return Promise.resolve(ui.input(title, placeholder, localOpts));
      });
    };
    const held = bridge.beginDialog("input", [title, placeholder, curOpts], localInput, undefined, { directRemote: true });
    if (held) {
      const res = await held;
      if (res === ASK_RECLAIM) continue;
      return res;
    }
    if (!ui) return undefined;
    const capId = bridge.noteDialogCapture("input", [title, placeholder, curOpts]);
    let outcome = "resolved";
    try {
      const res = await localInput();
      if (res === ASK_RECLAIM) continue;
      return res;
    } catch (e) {
      outcome = "error";
      throw e;
    } finally {
      if (capId) bridge.noteDialogClosed(capId, outcome);
    }
  }
  return undefined;
}

/** ask_user 单选的应答通道（A-1）：与多选同构——先向 dialog 子系统登记持留
 *  （门控全真时由远程裁决，resolve 值仍是展示选项，远程选哨兵后的二段 input
 *  流程不变）；不接管时本机渲染走 askSelectLocal（带可回收 AbortSignal），
 *  若等待期间 viewer 回到房间或开启网页回答则无缝升级回远程可答卡。 */
export async function bridgeAskSelectHeldOrLocal(bridge: any, ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> {
  const deadline = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? Date.now() + opts.timeout : 0;
  for (let reclaims = 0; reclaims <= MAX_ASK_RECLAIMS; reclaims++) {
    const curOpts = remainingAskOpts(opts, deadline, reclaims);
    if (!curOpts) return undefined;
    const localSelect = () => {
      if (!ui) return Promise.resolve(undefined);
      return runReclaimableLocal(bridge, curOpts, (localOpts) =>
        bridge.askSelectLocal(ui, ctx, title, display, localOpts, allowFreeText));
    };
    const held = bridge.beginDialog("select", [title, display, curOpts], localSelect, undefined, { directRemote: true, allowFreeText });
    if (held) {
      const res = await held;
      if (res === ASK_RECLAIM) continue;
      return res;
    }
    if (!ui) return undefined;
    // Same bookkeeping the wrap does for a local dialog (its capture call
    // is also the tap self-check's heal path), so this stays unconditional.
    const capId = bridge.noteDialogCapture("select", [title, display, curOpts]);
    let outcome = "resolved";
    try {
      const res = await localSelect();
      if (res === ASK_RECLAIM) continue;
      return res;
    } catch (e) {
      outcome = "error";
      throw e;
    } finally {
      if (capId) bridge.noteDialogClosed(capId, outcome);
    }
  }
  return undefined;
}

/** ask_user 单选的本机（终端）渲染（A-1）：宿主能展示自定义组件时（TUI 模式
 *  且 ui.custom 可用）用安全选择器——打字进缓冲、回车只在缓冲为空时确认高亮项，
 *  不再把用户顺手输入的消息吞掉并误答第一项。其余环境（RPC 模式、旧宿主）
 *  回退宿主原 select（优先 tap 保存的原函数，与 dialog 交回本机时 release 调的
 *  是同一个本体），行为与此前逐字一致。自定义组件若被宿主无声吞掉（promise
 *  落定但组件从未 settle），不伪造成取消——同样回退宿主 select，问题保持可答。 */
export async function bridgeAskSelectLocal(bridge: any, ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> {
  const canCustom = !!ctx && (ctx as any).mode === "tui" && !!ui && typeof ui.custom === "function";
  if (canCustom) {
    let doneCalled = false;
    try {
      const factory = askSelectComponentFactory(title, display, opts, allowFreeText);
      const result = await ui.custom((tui: any, theme: any, kb: any, done: (v: any) => void) =>
        factory(tui, theme, kb, (v: any) => { doneCalled = true; done(v); }));
      if (doneCalled) return result;
      log("ask_user 本机自定义选择器未生效（宿主未展示），回退宿主选择器");
    } catch (e: any) {
      log("ask_user 本机自定义选择器异常，回退宿主选择器:", e?.message);
    }
  }
  const orig = bridge.tapOriginals.get("select");
  if (typeof orig === "function") return orig.apply(ui, [title, display, opts]);
  return ui.select(title, display, opts);
}

/** ask_user 多选形态（§5 路线 B）：pi 没有多选 dialog、custom() 远程不可传输——由桥
 *  直接向 dialog 子系统登记一个 kind=multiselect 的持留 dialog（beginDialog 的持留 /
 *  单活队列 / 超时 / settle 机器全复用，resolve 值域扩为 string[]）。
 *  门控不满足时 beginDialog 回 null、或接管中途门控失效被交回本机时（release），都走
 *  本机兜底 askMultiLocalFallback。应答回来的是「展示选项」（含推荐标记），在此按位还原
 *  成选项原文再交模型，与单选的还原口径一致。取消/超时/产出不满足 minSelect 一律
 *  规范化为未作答，与 G1 同语义、绝不抛错。 */
export async function bridgeExecuteAskMulti(bridge: any, title: string, options: string[], p: any, ui: any, opts: any): Promise<any> {
  const { display, recAt } = prepareAskOptions(options, typeof p.recommended === "number" ? p.recommended : -1, false);
  const range = multiSelectRange(display.length, p.minSelect, p.maxSelect);
  const mopts: any = { minSelect: range.min, maxSelect: range.max };
  if (opts && typeof opts.timeout === "number") mopts.timeout = opts.timeout;
  if (opts && opts.signal) mopts.signal = opts.signal;
  const release = () => bridge.askMultiLocalFallback(ui, title, display, range.max, opts);
  let picked: any;
  try {
    const held = bridge.beginDialog("multiselect", [title, display, mopts], release, undefined, { directRemote: true });
    picked = held ? await held : await release();
  } catch (e: any) {
    log("ask_user 多选 dialog 异常（按未作答处理）:", e?.message);
    return askResultUnanswered();
  }
  if (!Array.isArray(picked)) return askResultUnanswered();
  const verdict = validateMultiValues(display, picked, range.min, range.max);
  if (!verdict.ok) return askResultUnanswered();
  const answers = verdict.values.map((v) => (recAt >= 0 && v === display[recAt] ? options[recAt] : v));
  return askResultMultiOk(answers);
}

/** 多选本机兜底（§5）：逐项 confirm 序列——每项问一次「选择「X」？」，达到 maxSelect
 *  即停（后面的自动不选）。选 confirm 序列而不是 ctx.ui.custom()：custom 的组件契约
 *  依赖 TUI 组件模型、本文件零依赖口径下无可传输实现，且 RPC 形态下 custom 直接回
 *  undefined；confirm 是既有四种 dialog 之一，本机/RPC 都可用，还顺带走 tap 管道。
 *  confirm 的 false 无法区分「不选」与「取消/超时」（pi 语义即如此），从宽按不选处理、
 *  序列继续；最终产出由 executeAskMulti 按 minSelect 复核，不满足按未作答收口。
 *  返回展示选项数组（与远程 resolve 同值域）。 */
export async function bridgeAskMultiLocalFallback(bridge: any, ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> {
  if (!ui || typeof ui.confirm !== "function") return [];
  const picked: string[] = [];
  for (const option of display) {
    if (picked.length >= max) break;
    let yes = false;
    try { yes = (await ui.confirm(title, `选择「${option}」？`, opts)) === true; } catch { yes = false; }
    if (yes) picked.push(option);
  }
  return picked;
}

/* ---------------- G2 工具审批门：开关 / 裁决 ---------------- */

/** 审批门开关下达（approval_gate_switch 帧）：仅内存；tier/tools 只在合法时更新。 */
export function bridgeSetApprovalGate(bridge: any, cfg: any) {
  if (!cfg || typeof cfg !== "object") return;
  let changed = false;
  if (typeof cfg.enabled === "boolean" && cfg.enabled !== bridge.approvalGateEnabled) {
    bridge.approvalGateEnabled = cfg.enabled;
    changed = true;
  }
  if (typeof cfg.tier === "string" && (APPROVAL_GATE_TIERS as readonly string[]).includes(cfg.tier) && cfg.tier !== bridge.approvalGateTier) {
    bridge.approvalGateTier = cfg.tier;
    changed = true;
  }
  if (Array.isArray(cfg.tools)) {
    bridge.approvalGateList = cfg.tools.filter((t: any) => typeof t === "string" && !!t);
    changed = true;
  }
  if (changed) {
    log("工具审批门:", bridge.approvalGateEnabled ? `开（策略 ${bridge.approvalGateTier}）` : "关");
    // 设备侧真值变了：补发 ext_status，观看端的开关显示按设备对齐
    try { bridge.emitExtStatus(); } catch {}
  }
}

/** 读取或更新当前房间的扩展侧审批策略（执行范围 + bash 免审名单）。 */
export function bridgeGetApprovalPolicy(bridge: any) {
  return { scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

export function bridgeSetApprovalPolicy(bridge: any, args: any) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new RemoteError("bad_args", "set_approval_policy 需要对象参数");
  }
  if (args.scope !== undefined) {
    if (typeof args.scope !== "string" || !(APPROVAL_SCOPES as readonly string[]).includes(args.scope)) {
      throw new RemoteError("bad_args", "approval scope 只能是 read-only、workspace 或 full");
    }
    bridge.approvalScope = args.scope as ApprovalPolicyScope;
  }
  if (args.allowlist !== undefined) {
    if (!Array.isArray(args.allowlist)) throw new RemoteError("bad_args", "allowlist 必须是字符串数组");
    if (args.allowlist.length > 64) throw new RemoteError("bad_args", "allowlist 条目过多（上限 64）");
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of args.allowlist) {
      if (typeof rawItem !== "string") throw new RemoteError("bad_args", "allowlist 每项必须是字符串");
      const text = rawItem.trim();
      if (!text || text.length > 160 || /[\u0000-\u001f\u007f]/.test(text)) {
        throw new RemoteError("bad_args", "allowlist 命令不合法（需 1-160 字符且不含控制字符）");
      }
      if (!seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
    bridge.approvalCommandAllowlist = out;
  }
  log("审批策略:", `scope=${bridge.approvalScope}`, `allowlist=${bridge.approvalCommandAllowlist.length}`);
  return { ok: true, scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

/** tool_call 审批裁决（§4）：放行回 undefined，拦截回 { block:true, reason }。
 *  本方法不吞异常——弹窗/宿主异常向上抛，由 pi 按 fail-safe block 处理（审批语义）。
 *  ask_user 自身豁免：它是向用户提问的工具，再套一层审批只会把提问变成审批题。 */
export async function bridgeCheckToolCallApproval(bridge: any, event: any, ctx: any): Promise<any> {
  const toolName = event && typeof event.toolName === "string" ? event.toolName : "";
  if (!toolName || toolName === ASK_USER_TOOL_NAME) return undefined;
  let annotations: any = undefined;
  try {
    const all = bridge.pi && typeof bridge.pi.getAllTools === "function" ? bridge.pi.getAllTools() : [];
    const info = Array.isArray(all) ? all.find((t: any) => t && t.name === toolName) : null;
    annotations = info ? info.annotations : undefined;
  } catch {}
  const isReadOnlyTool = (!!annotations && annotations.readOnlyHint === true) || APPROVAL_READONLY_TOOLS.has(toolName);
  if (bridge.approvalScope === "read-only" && !isReadOnlyTool) {
    return { block: true, reason: "Pi-Remote approval scope is read-only. Tool calls that modify files or execute commands are blocked." };
  }
  const targetPath = typeof event?.input?.path === "string"
    ? event.input.path
    : typeof event?.input?.file_path === "string"
      ? event.input.file_path
      : "";
  const outsideWorkspace =
    bridge.approvalScope === "workspace" &&
    APPROVAL_WORKSPACE_WRITE_TOOLS.has(toolName) &&
    !!ctx?.cwd &&
    !!targetPath &&
    !approvalPathWithinRoot(targetPath, String(ctx.cwd));
  if (!outsideWorkspace) {
    if (!bridge.approvalGateEnabled) return undefined;
    if (bridge.approvalSessionAllow.has(toolName)) return undefined;
    if (!approvalGateDecision(bridge.approvalGateTier, toolName, annotations, bridge.approvalGateList)) return undefined;
    if ((toolName === "bash" || toolName === "run_command") &&
        approvalCommandMatchesAllowlist(String(event?.input?.command ?? ""), bridge.approvalCommandAllowlist)) {
      return undefined;
    }
  }
  if (!ctx || ctx.hasUI === false || !ctx.ui || typeof ctx.ui.select !== "function") {
    // 需要问而无界面可问：fail-closed（§7 审批语义），不许静默放行
    log("Approval gate: no confirmation UI available; blocking tool call:", toolName);
    return {
      block: true,
      reason: outsideWorkspace
        ? "The write target is outside the workspace and no confirmation UI is available. This operation was blocked."
        : "Pi-Remote approval gate is enabled, but no confirmation UI is available. This tool call was blocked.",
    };
  }
  const summary = approvalSummary(toolName, event.input);
  const hint = summary ? summary.split(/\r?\n/)[0] : "";
  const composed = outsideWorkspace
    ? `Allow ${toolName} outside the workspace?${hint ? " " + hint : ""}`
    : `Allow ${toolName}?${hint ? " " + hint : ""}`;
  const titleLine = composed.slice(0, PROTOCOL.limits.dialogTitleMax);
  // When the summary is multi-line or the title line had to cut it, the
  // full summary rides after a newline; buildDialogOpen splits it back
  // into the frame's message field so the approval card can show the
  // complete command (the local prompt shows the same full text).
  const needsDetail = !!summary && (summary.includes("\n") || titleLine.length < composed.length);
  const title = needsDetail ? `${titleLine}\n${summary}` : titleLine;
  const { picked, settleReason } = await bridge.approvalSelectHeldOrLocal(ctx, title);
  if (picked === APPROVAL_CHOICE_ONCE) return undefined;
  if (picked === APPROVAL_CHOICE_SESSION) {
    if (!outsideWorkspace) bridge.approvalSessionAllow.add(toolName);
    return undefined;
  }
  // Not approved: still fail-closed, but the reason names the actual
  // outcome (explicit refusal vs timeout vs cancelled) instead of
  // always claiming the user rejected the call.
  return { block: true, reason: approvalBlockReason(picked, settleReason) };
}

/** 审批确认的应答通道（与 ask_user 单选同构）：先向 dialog 子系统登记
 *  持留——门控全真时由远程裁决（resolve 值仍是三个选项之一、或远程
 *  deny/超时落定的取消值 undefined）；不接管时本机渲染走 askSelectLocal
 *  的安全选择器（A-1 状态机，allowFreeText=false：打字只进缓冲、回车
 *  绝不确认高亮项，杜绝终端顺手打字误批「允许一次」）。此前这里直调
 *  ctx.ui.select：靠 tap 的 wrap 才进得了持留，wrap 不在的 ctx 上则
 *  观察/接管全无；且落回本机时用的是宿主选择器（吞字 + 回车确认）。
 *  返回 settleReason 供 approvalBlockReason 区分拒绝/超时/取消——
 *  本机落定的 reason 为 "local"，细节看 picked 本身。 */
export async function bridgeApprovalSelectHeldOrLocal(bridge: any, ctx: any, title: string): Promise<{ picked: any; settleReason: string }> {
  const ui = ctx.ui;
  const choices = [APPROVAL_CHOICE_ONCE, APPROVAL_CHOICE_SESSION, APPROVAL_CHOICE_DENY];
  const labels = ["Allow once", "Allow for this session", "Deny"];
  const localSelect = async () => {
    const selected = await bridge.askSelectLocal(ui, ctx, title, labels, undefined, false);
    const index = labels.indexOf(selected);
    return index < 0 ? selected : choices[index];
  };
  let settleReason = "";
  const held = bridge.beginDialog("select", [title, choices], localSelect, (reason) => { settleReason = reason; }, { directRemote: true });
  if (held) {
    const picked = await held;
    return { picked, settleReason };
  }
  // Same O1 bookkeeping the tap wrap performs for a local dialog, so
  // viewers still see the terminal-side prompt as a read-only card.
  const capId = bridge.noteDialogCapture("select", [title, choices]);
  let outcome = "resolved";
  try {
    const picked = await localSelect();
    return { picked, settleReason: "local" };
  } catch (e) {
    outcome = "error";
    throw e;
  } finally {
    if (capId) bridge.noteDialogClosed(capId, outcome);
  }
}

/** fail-open 落回本机：把一个持留 dialog 交还原方法在本机弹出。
 *  点亮过的先补发一条观察形态 dialog_open（去掉 answerable，卡面转只读）；排队中的从未
 *  点亮，不发 open——但两者都在此登记进 localOpenDialogs 并补进在开表，落定统一走
 *  noteDialogClosed 发 close 销账（发现 A-5：断线重连后靠登记重发 open，close 与之成对）。
 *  onDone 在本机落定后回调一次（串行链推进用，发现 A-4）；已落定的 entry 立即回调。 */
export function bridgeReleaseHeldDialogToLocal(bridge: any, entry: any, onDone?: () => void) {
  const done = () => { if (onDone) { try { onDone(); } catch {} } };
  if (entry.settled) { done(); return; }
  entry.settled = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (entry.signal && entry.onAbort) {
    try { entry.signal.removeEventListener("abort", entry.onAbort); } catch {}
    entry.onAbort = null;
  }
  bridge.dialogHeld.delete(entry.id);
  const qi = bridge.dialogHeldQueue.indexOf(entry.id);
  if (qi >= 0) bridge.dialogHeldQueue.splice(qi, 1);
  if (bridge.dialogActiveId === entry.id) bridge.dialogActiveId = null;
  const wasActive = entry.active;
  // 登记"已交回本机仍在开"：active 的沿用点亮时的 startedAt（时限不重算）；
  // 排队中的以交回此刻为起点（本机真正弹出在这一刻）。在开表同补——落定发 close、
  // 自检与 Host 诊断的 open 计数都认同一本账，与 O1 捕获的本机 dialog 同口径。
  const localStartedAt = wasActive && entry.startedAt ? entry.startedAt : Date.now();
  bridge.localOpenDialogs.set(entry.id, { kind: entry.kind, args: entry.args, startedAt: localStartedAt });
  if (!bridge.tapOpenDialogs.has(entry.id)) bridge.tapOpenDialogs.set(entry.id, localStartedAt);
  if (wasActive) {
    try { bridge.emitEvent(buildDialogOpen(entry.kind, entry.args, entry.id, entry.startedAt)); } catch {}
  }
  let result: any;
  try {
    result = entry.release();
  } catch (e) {
    bridge.noteDialogClosed(entry.id, "error");
    bridge.fireDialogSettle(entry, "local");
    entry.reject(e);
    done();
    return;
  }
  try {
    if (result && typeof result.then === "function") {
      result.then(
        (v: any) => { bridge.noteDialogClosed(entry.id, "resolved"); bridge.fireDialogSettle(entry, "local"); entry.resolve(v); done(); },
        (e: any) => { bridge.noteDialogClosed(entry.id, "rejected"); bridge.fireDialogSettle(entry, "local"); entry.reject(e); done(); },
      );
    } else {
      bridge.noteDialogClosed(entry.id, "resolved");
      bridge.fireDialogSettle(entry, "local");
      entry.resolve(result);
      done();
    }
  } catch { bridge.fireDialogSettle(entry, "local"); entry.resolve(result); done(); }
}

/** 交回本机的串行泵（发现 A-4）：同一时刻只调起一个原方法，前一个在本机落定后
 *  才放下一个——避免同 tick 多个本机弹窗并发（远程侧的单焦点语义在本机交回侧同样成立）。
 *  多路触发（断线 / 门控翻假 / 开关关）共用同一条链，后到者只入队不另起并发链。 */
export function bridgePumpLocalReleases(bridge: any) {
  if (bridge.dialogLocalReleaseBusy) return;
  const entry = bridge.dialogLocalReleaseQueue.shift();
  if (!entry) return;
  bridge.dialogLocalReleaseBusy = true;
  try {
    bridge.releaseHeldDialogToLocal(entry, () => {
      bridge.dialogLocalReleaseBusy = false;
      bridge.pumpLocalReleases();
    });
  } catch {
    bridge.dialogLocalReleaseBusy = false;
    bridge.pumpLocalReleases();
  }
}

/** 全部持留 dialog 的收尾：mode=local 交回本机弹窗（连接断开时用，接管承诺断了的唯一诚实出路）；
 *  mode=cancel 直接按取消 resolve（会话关闭时用，不调原方法、不留挂起 promise）。 */
export function bridgeReleaseAllHeldDialogs(bridge: any, mode: "local" | "cancel") {
  if (mode === "cancel") {
    bridge.dialogLocalReleaseQueue = [];
    if (!bridge.dialogHeld.size) return;
    const entries = [...bridge.dialogHeld.values()];
    bridge.dialogHeldQueue = [];
    for (const entry of entries) {
      try { bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "aborted"); } catch {}
    }
    return;
  }
  if (!bridge.dialogHeld.size) return;
  const entries = [...bridge.dialogHeld.values()];
  entries.sort((a, b) => (a.active === b.active ? 0 : a.active ? -1 : 1));
  for (const entry of entries) bridge.dialogLocalReleaseQueue.push(entry);
  bridge.pumpLocalReleases();
}

/** 重连 sync 完成后重发"已交回本机仍在开"的 dialog 的观察形态 dialog_open（发现 A-5）：
 *  断线时 relay 已清槽并广播 gone，不重发则等待卡 / 注意力对这些 dialog 断粮；
 *  startedAt 沿用登记原值，剩余时限由消费端按 startedAt + timeout 重算、不重新计时。
 *  调用点在 room_registered 的 sync 之后——排在快照帧后面发，不被 relay 清槽/对齐冲掉。 */
export function bridgeRepublishLocalDialogs(bridge: any) {
  try {
    if (!bridge.localOpenDialogs.size) return;
    for (const [id, info] of [...bridge.localOpenDialogs]) {
      // 在开表里已不在 = 本机其实已落定（close 销账漏网时兜底），不重发幽灵卡
      if (!bridge.tapOpenDialogs.has(id)) { bridge.localOpenDialogs.delete(id); continue; }
      try { bridge.emitEvent(buildDialogOpen(info.kind, info.args, id, info.startedAt)); } catch {}
    }
  } catch {}
}

/** fire-and-forget 方法被调用（wrap 内同步执行）：notify 立帧，状态类先更新自建表再发全量快照。 */
export function bridgeNoteUiObserve(bridge: any, name: string, args: any[]) {
  try {
    if (name === "notify") {
      const raw = typeof args[0] === "string" ? args[0] : "";
      const message = raw.slice(0, PROTOCOL.limits.extNotifyMax);
      if (!message) return;
      // 远程消息注入时 TUI 的“📱 远程消息…”只是本机提示，不再镜像成网页右下角 toast。
      if (raw.startsWith("📱 远程消息")) return;
      const level = typeof args[1] === "string" ? args[1] : null;
      bridge.emitEvent({ type: "ext_notify", message, level, at: Date.now() });
      return;
    }
    if (name === "setStatus") {
      const key = typeof args[0] === "string" ? args[0] : "";
      if (!key) return;
      const text = typeof args[1] === "string" ? args[1].slice(0, PROTOCOL.limits.statusTextMax) : "";
      if (text) bridge.extStatusByKey.set(key, text);
      else bridge.extStatusByKey.delete(key);
    } else if (name === "setWidget") {
      const key = typeof args[0] === "string" ? args[0] : "";
      if (!key) return;
      const content = args[1];
      const placement = args[2] && typeof args[2] === "object" && typeof args[2].placement === "string" ? args[2].placement : undefined;
      if (content === undefined || content === null) {
        bridge.extWidgets.delete(key);
      } else if (Array.isArray(content)) {
        const widget: any = { key, lines: content.slice(0, PROTOCOL.limits.widgetLinesMax).map((line) => String(line ?? "").slice(0, PROTOCOL.limits.widgetLineChars)) };
        if (placement) widget.placement = placement;
        bridge.extWidgets.set(key, widget);
      } else {
        // 工厂形态不可序列化：只记"被调用/被设置"这一事实（定版口径）
        const widget: any = { key, factory: true };
        if (placement) widget.placement = placement;
        bridge.extWidgets.set(key, widget);
      }
    } else if (name === "setTitle") {
      bridge.extTitle = typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.dialogTitleMax) : null;
    } else if (name === "setWorkingMessage") {
      bridge.extWorking = { ...(bridge.extWorking || {}), message: typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.statusTextMax) : null };
    } else if (name === "setWorkingVisible") {
      bridge.extWorking = { ...(bridge.extWorking || {}), visible: !!args[0] };
    } else if (name === "setWorkingIndicator") {
      const frames = args[0] && Array.isArray(args[0].frames) ? args[0].frames.slice(0, 16).map((f: any) => String(f ?? "").slice(0, 32)) : null;
      bridge.extWorking = { ...(bridge.extWorking || {}), indicatorFrames: frames };
    } else if (name === "setHiddenThinkingLabel") {
      bridge.extWorking = { ...(bridge.extWorking || {}), hiddenThinkingLabel: typeof args[0] === "string" ? args[0].slice(0, PROTOCOL.limits.statusTextMax) : null };
    } else {
      return;
    }
    bridge.emitExtStatus();
  } catch {}
}

/** ext_status 全量快照（与 task_list_state 同范式：relay 按房间缓存、晚订阅补发）。
 *  switches 是设备侧开关的当前真值（远程应答 + 审批门）：这两个开关归设备所有，
 *  观看端连上时按它对齐显示、只在用户显式改动时才下达新值（useRelay 的口径），
 *  不再各端拿本地存值互相覆盖。值变化时由各 setter/帧处理处补发一份快照。
 *  askUserEnabled rides in the same block under the same device-ownership rule.
 *  Delivery is re-armed at two lifecycle points, because the relay cache
 *  is the only source a late subscriber ever sees: once when room
 *  registration completes (earlier emits may have raced the relay's
 *  ownership check and been dropped), and whenever the relay answers a
 *  cache miss with an ext_status_request frame. */
export function bridgeEmitExtStatus(bridge: any) {
  if (!bridge.roomId) return;
  const statuses: Record<string, string> = {};
  for (const [key, text] of bridge.extStatusByKey) statuses[key] = text;
  bridge.emitEvent({
    type: "ext_status",
    statuses,
    widgets: [...bridge.extWidgets.values()],
    title: bridge.extTitle,
    working: bridge.extWorking,
    tap: { state: bridge.tapState },
    switches: {
      dialogRemoteAnswer: bridge.dialogAnswerEnabled === true,
      approvalGate: { enabled: bridge.approvalGateEnabled === true, tier: bridge.approvalGateTier },
      askUserEnabled: bridge.askUserEnabled === true,
    },
    at: Date.now(),
  });
}

/** 自检 + 自愈（forward 收到 ui_prompt_start/end 时调用，入参是原始事件）：
 *  - dialog 类 start 到达而最近 3 秒无捕获、无在开 dialog → 记一次未命中；连续 2 次判失效；
 *  - 宿主重设 context（ui 对象变了）或 tap 不在 ok 态 → 节流重装。
 *  custom 类 start 不捕获是设计内（内容不可序列化），不计未命中。 */
export function bridgeNoteUiPromptSignal(bridge: any, event: any) {
  try {
    if (!event || event.type !== "ui_prompt_start") return;
    const kind = typeof event.kind === "string" ? event.kind : "";
    if (DIALOG_KINDS.has(kind) && bridge.tapState === "ok") {
      const fresh = bridge.tapLastCaptureAt > 0 && Date.now() - bridge.tapLastCaptureAt < 3000;
      if (!fresh && bridge.tapOpenDialogs.size === 0) {
        bridge.tapMissed += 1;
        if (bridge.tapMissed >= 2) {
          bridge.tapMissed = 0;
          bridge.tapState = "failed";
          log("dialog tap 自检失败：ui_prompt_start 未被捕获，已回退信号模式");
          try { recordDiagError("dialog tap 自检失败，已回退信号模式（弹窗内容不可见）"); } catch {}
          bridge.emitExtStatus();
        }
      }
    }
    const now = Date.now();
    if (now - bridge.tapLastInstallTryAt > 5000) {
      let ui: any = null;
      try { ui = bridge.ctx && bridge.ctx.ui; } catch {}
      if (ui) {
        // 自愈只处理真失效形态：context 对象被换掉 / 还没装 / 方法上的 wrap 标记被宿主
        // 替换掉了。同一对象上自检判 failed 不靠重装恢复（重装同样的 wrap 没用、还会把
        // failed 状态抖回 ok）——恢复靠下一次真实捕获（noteDialogCapture 会翻回 ok）。
        const untagged = ["select", "confirm", "input", "editor"].some(
          (name) => typeof ui[name] === "function" && !(ui[name] as any)[TAP_TAG],
        );
        if (ui !== bridge.tapUi || bridge.tapState === "off" || untagged) {
          bridge.tapLastInstallTryAt = now;
          bridge.installDialogTap();
        }
      }
    }
  } catch {}
}
