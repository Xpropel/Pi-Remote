import { PROTOCOL, RemoteError } from "./constants";
import { roomRequiresSealing } from "./room-commands";
import { log, recordDiagError } from "./diag";
import { APPROVAL_CHOICE_DENY, APPROVAL_CHOICE_ONCE, APPROVAL_CHOICE_SESSION, APPROVAL_GATE_TIERS, APPROVAL_READONLY_TOOLS, APPROVAL_SCOPES, APPROVAL_WORKSPACE_WRITE_TOOLS, ASK_USER_TOOL_NAME, DIALOG_KINDS, TAP_TAG, approvalBlockReason, approvalCommandMatchesAllowlist, approvalGateDecision, approvalPathWithinRoot, approvalSummary, askResultError, askResultMultiOk, askResultOk, askResultUnanswered, askSelectComponentFactory, askTimeoutMs, buildDialogOpen, isAskLocalFreeText, makeDialogMethod, makeObserveMethod, multiSelectRange, prepareAskOptions, tapSink, validateAskOptions, validateMultiValues } from "./dialog-approval";
import type { ApprovalPolicyScope } from "./dialog-approval";
import { decryptTextCt, encryptAckText, encryptTextCt } from "./crypto";

/* ---------------- Dialog observation tap (O1): install / capture / self-check / restore ---------------- */

/** Called on session_start (end of bindSession) and self-heal paths: wraps the 4 dialog methods and the
 *  fire-and-forget observe family on ctx.ui. Methods already carrying TAP_TAG are taken over directly
 *  (wrapped once; closures locate the active Bridge via tapSink). Skipped when hasUI=false.
 *  If wrapping fails (e.g. non-writable property), tapState=failed and UI falls back to ui_prompt signal mode. */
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
    // Compat mode (PI_REMOTE_ASK_USER=0): a host extension such as pi-ask-user
    // owns the ask_user tool. Its option prompts use ctx.ui.custom(), which the
    // dialog tap cannot observe; while a remote viewer can answer, return
    // undefined so the host takes its own dialog fallback (select/input/confirm)
    // that this tap can hold for the relay. Without a viewer the original custom
    // component runs unchanged.
    if (bridge.askUserRegistrationSkipped && typeof ui.custom === "function" && !(ui.custom as any)[TAP_TAG]) {
      const origCustom = ui.custom;
      const wrappedCustom: any = function (...args: any[]) {
        const b = tapSink.bridge;
        if (b && b.askUserRegistrationSkipped) {
          try {
            if (typeof b.canRemoteAnswerDirect === "function" && b.canRemoteAnswerDirect()) return Promise.resolve(undefined);
          } catch {}
        }
        return origCustom.apply(ui, args);
      };
      wrappedCustom[TAP_TAG] = "customFallback";
      try {
        ui.custom = wrappedCustom;
        if (ui.custom === wrappedCustom && !bridge.tapOriginals.has("custom")) bridge.tapOriginals.set("custom", origCustom);
      } catch {}
    }
    const ready = dialogMethods.every((name) => typeof ui[name] === "function" && !!(ui[name] as any)[TAP_TAG]);
    if (ready) {
      if (bridge.tapState !== "ok") {
        bridge.tapState = "ok";
        bridge.tapMissed = 0;
        log("dialog tap installed (observe mode: dialog contents visible)");
        bridge.emitExtStatus();
      }
    } else if (bridge.tapState === "ok") {
      bridge.tapState = "failed";
      log("dialog tap installation incomplete; fell back to signal mode");
      bridge.emitExtStatus();
    }
  } catch (e: any) {
    log("dialog tap installation failed (ignored; local UI unaffected):", e?.message);
  }
}

/** Restore wrapped methods on session close (only if still tapSink owner, to avoid stripping a newer Bridge's wrap). */
export function bridgeUninstallDialogTap(bridge: any) {
  // Cancel held dialogs first: session is tearing down, do not call original methods or leave dangling promises (runs regardless of ownership)
  try { bridge.releaseAllHeldDialogs("cancel"); } catch {}
  try { if (bridge.reclaimableLocalDialogs) bridge.reclaimableLocalDialogs.clear(); } catch {}
  bridge.localOpenDialogs.clear(); // Clear entries handed back to local along with session close (finding A-5)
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

/** Dialog method invoked (runs synchronously in wrap): build dialog_open frame and register in open map. Returns dialogId. */
export function bridgeNoteDialogCapture(bridge: any, kind: string, args: any[]): string | null {
  try {
    const id = `dlg-${++bridge.tapSeq}`;
    const startedAt = Date.now();
    bridge.tapOpenDialogs.set(id, startedAt);
    bridge.tapCaptures += 1;
    bridge.tapMissed = 0;
    bridge.tapLastCaptureAt = startedAt;
    if (bridge.tapState === "failed") bridge.tapState = "ok"; // Capture recovery = self-heal
    bridge.emitEvent(buildDialogOpen(kind, args, id, startedAt));
    return id;
  } catch {
    return null;
  }
}

/** Dialog promise settled (via then hook in wrap): emit dialog_close and clear tracking. */
export function bridgeNoteDialogClosed(bridge: any, dialogId: string, outcome: string) {
  try {
    bridge.localOpenDialogs.delete(dialogId); // Clear local-release tracking as well (finding A-5)
    if (!bridge.tapOpenDialogs.delete(dialogId)) return;
    bridge.emitEvent({ type: "dialog_close", dialogId, outcome, at: Date.now() });
  } catch {}
}

/* ---------------- Remote dialog answer takeover (O2): hold / decide / fall back ----------------
 * Design semantics (part 1 section 2): takeover is not a race — when the gate (switch AND viewer online) holds,
 * skip calling the local method and hold the promise for remote resolution; otherwise pass through like O1.
 * Fail-open invariant: tap self-check failure falls back to passthrough; disconnect hands held dialogs back to local;
 * no path may leave the caller's promise hanging forever or silently dropped. */

/** pi's native cancel return value: false for confirm, undefined for all others. */
export function bridgeDialogCancelValue(bridge: any, kind: string): any {
  return kind === "confirm" ? false : undefined;
}

/** Direct remote-answer gate (ask_user / approval gate): does not depend on ctx.ui tap wrapping; active when switch is on, viewers are online, and a room is registered. */
export function bridgeCanRemoteAnswerDirect(bridge: any): boolean {
  return !!(bridge.dialogAnswerEnabled && bridge.dialogGateHasViewers && bridge.roomId &&
    (!roomRequiresSealing(bridge, bridge.roomId) || bridge.dialogSealContext()));
}

/** When the gate flips true (viewer returns, reconnects, or clicks "Enable web answering" on a read-only card),
 *  seamlessly promote waiting reclaimable local ask_user dialogs into remote answerable cards. */
export function bridgeReclaimLocalDialogs(bridge: any) {
  if (!bridge.canRemoteAnswerDirect()) return;
  if (!bridge.reclaimableLocalDialogs || !bridge.reclaimableLocalDialogs.size) return;
  for (const promote of [...bridge.reclaimableLocalDialogs]) {
    try { promote(); } catch {}
  }
}

/** Dialog entry point (runs synchronously inside wrap): returns a held promise when gated on, else null to fall through.
 *  Held dialogs queue in FIFO order with at most one active (matching single-focus local UI).
 *  Optional onSettle fires exactly once with the settle reason (answered / denied / timeout / aborted / local)
 *  so producers like the approval gate can distinguish explicit refusal from no response. */
export function bridgeBeginDialog(
  bridge: any,
  kind: string,
  args: any[],
  release: () => any,
  onSettle?: (reason: string) => void,
  beginOpts?: { directRemote?: boolean; allowFreeText?: boolean },
): Promise<any> | null {
  if (!bridge.canRemoteAnswerDirect()) return null;
  if (!beginOpts?.directRemote && bridge.tapState !== "ok") return null; // Failed self-check falls back to local for O2 tap; direct producers don't rely on tap
  if (!bridge.roomId) return null;
  const opts = kind !== "editor" && args[2] && typeof args[2] === "object" ? args[2] : null;
  const signal = opts ? opts.signal : null;
  if (signal && signal.aborted) return null; // Already-aborted call falls through to original method per pi semantics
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

/** Activate the head queued dialog as answerable: track it in tapOpenDialogs (same ledger as O1 captures for
 *  self-check freshness and Host diag open count), emit dialog_open with answerable:true, and start the timeout timer. */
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
  // Timeout is enforced by the bridge: opts.timeout wins, otherwise use protocol's bridge cap;
  // write the fallback back onto the frame so viewer countdowns and reconnect remaining-time math share one source.
  const limit = (PROTOCOL.limits as any).dialogAnswerTimeoutMs;
  const ms = typeof open.timeout === "number" && open.timeout > 0
    ? open.timeout
    : (typeof limit === "number" && limit > 0 ? limit : 120000);
  if (typeof open.timeout !== "number") open.timeout = ms;
  bridge.emitEvent(open);
  entry.timer = setTimeout(() => {
    try { bridge.settleHeldDialog(entry, bridge.dialogCancelValue(entry.kind), "timeout"); } catch {}
  }, ms);
  // Do NOT unref: this timer resolves the host's held promise and is required for correctness, not housekeeping.
  // Unref'ing it would let an otherwise idle process exit with a permanently unsettled dialog.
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

/** Single settle exit for held dialogs: resolve + (if activated) emit dialog_close{reason,note?} + activate next.
 *  note rides only in the close frame for broadcast display, never in the resolved value. */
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

/** Queued dialog aborted before activation: emit no frame and silently resolve with cancel value. */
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

/** Map remote answer to resolve value matching pi semantics. Returns { ok:false } for invalid shapes. */
export function bridgeDialogAnswerValue(bridge: any, entry: any, msg: any): { ok: boolean; value?: any } {
  const action = typeof msg.action === "string" ? msg.action : "";
  if (action === "deny") return { ok: true, value: bridge.dialogCancelValue(entry.kind) };
  if (entry.kind === "confirm") {
    return action === "allow" ? { ok: true, value: true } : { ok: false };
  }
  if (entry.kind === "multiselect") {
    // Multiselect (G3): answer carries a values array (mutually exclusive with value); filter forged options, dedupe, and enforce min/maxSelect (bad_args leaves dialog unsettled).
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
    // Free-text-enabled ask_user single select: allow web clients to submit custom answers directly without a second input dialog
    if (entry.allowFreeText && value.trim()) {
      return { ok: true, value: { __askLocalFreeText: value.trim() } };
    }
    return { ok: false };
  }
  return { ok: true, value };
}

/** (b+) interaction-text seal context (crypto.dialog): non-null only
 *  when this room is the confirmed encrypted room AND the relay declared
 *  crypto.dialog in auth_result. Without these, private dialogs are
 *  answered locally and the remote side receives no dialog text. */
export function bridgeDialogSealContext(bridge: any): { entry: any; ack: Buffer } | null {
  if (!bridge.relayCaps?.has("crypto.dialog") || bridge.encWriteRejected ||
      (bridge.keyState && bridge.keyState.stage !== "ready") || bridge.keyStaleRooms.has(bridge.roomId)) return null;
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
  const parts = bad.map((b) => "account " + b.account + " " + (b.slot === "prev" ? "previous" : "current") + " content key " + (b.bytes < 0 ? "cannot be base64-decoded" : "decoded to " + b.bytes + " bytes (expected 32 bytes)"));
  bridge.sealKeyFault = "Invalid content key in device key file: " + parts.join("; ");
  bridge.sealFaultAnnounced = true;
  log("Error: " + bridge.sealKeyFault + ". Dialog text for affected accounts cannot be sealed: dialogs in encrypted rooms will show structure only with no body (fail-closed; never sends plaintext). Re-pair or regenerate the device key file and restart the extension; see the seal section of get_host_diag.");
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
    bridge.sealKeyFault = "Failed to seal dialog text (" + what + ")" + (detail ? ": " + detail : "");
  }
  if (!bridge.sealFaultAnnounced) {
    bridge.sealFaultAnnounced = true;
    log("Error: Failed to seal dialog text (" + what + "): " + (detail || "Unknown error") + ". Dialogs in encrypted rooms will show structure only with no body (fail-closed; never sends plaintext). Check content keys in the device key file, or re-pair/regenerate the device key and restart the extension. Subsequent failures only increment the counter; see the seal section of get_host_diag.");
    try { recordDiagError(bridge.sealKeyFault); } catch {}
  }
}

/** D-5: a successful seal/open ends a runtime fault episode. A fault
 *  sourced from the key file itself stands until reload (see
 *  sealKeyFileInvalid), so only runtime faults clear here. */
export function bridgeNoteSealSuccess(bridge: any) {
  if (bridge.sealFaultAnnounced && !bridge.sealKeyFileInvalid()) {
    log("Dialog text sealing recovered");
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
 *  Only explicitly unencrypted rooms can send plaintext. */
export function bridgeSealInteractionEvent(bridge: any, ev: any): any {
  if (!ev || typeof ev !== "object") return ev;
  const type = ev.type;
  if (type !== "dialog_open" && type !== "ui_prompt_start" && type !== "ui_prompt_end" && type !== "ext_notify") return ev;
  const ctx = bridge.dialogSealContext();
  if (!ctx) return roomRequiresSealing(bridge, bridge.roomId) ? null : ev;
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
  const encrypted = roomRequiresSealing(bridge, bridge.roomId);
  const sealed = msg.valueEnc !== undefined || msg.valuesEnc !== undefined || msg.noteEnc !== undefined;
  if (!encrypted) return sealed ? { ok: false } : { ok: true, msg };
  if (msg.value !== undefined || msg.values !== undefined || msg.note !== undefined) return { ok: false };
  const entry = bridge.dialogSealContext()?.entry;
  if (!entry || !entry.rck) return { ok: false };
  // Confirm/deny use an action only. A textual value or reason must
  // always use the sealed slot, even during a key transition.
  if (!sealed) return { ok: true, msg };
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

/** Handle dialog_answer forwarded by relay (first answer wins): only the currently active dialog can be resolved;
 *  late / queued / unknown ids reply dialog_gone; invalid shapes reply bad_args (dialog remains answerable).
 *  Acknowledgements go out as dialog_answer_result frames matched by aid. */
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

/* ---------------- G1 ask_user: switch / activation / execution ---------------- */

/** Check whether another extension already registered an ask_user tool (e.g. pi-ask): if so, keep ours inactive (section 3.4).
 *  Decided only via sourceInfo.path; if missing, treat as ours to avoid false suppression. */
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

/** Sync ask_user into/out of active tools according to switch, conflict check, and registration status. Idempotent. */
export function bridgeSyncAskUserActivation(bridge: any) {
  const pi = bridge.pi;
  if (!pi || typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  // Our own ask_user is absent from the registry (skipped via env or host rejected
  // registration). The name in the active set belongs to a foreign tool (if any),
  // so never touch its membership.
  if (bridge.askUserRegistrationSkipped || bridge.askUserRegisterFailed) return;
  let active: string[] = [];
  try { active = pi.getActiveTools() || []; } catch { return; }
  if (!Array.isArray(active)) return;
  const has = active.includes(ASK_USER_TOOL_NAME);
  const remove = () => { try { pi.setActiveTools(active.filter((t: string) => t !== ASK_USER_TOOL_NAME)); } catch {} };
  if (!bridge.askUserEnabled) {
    if (has) remove();
    return;
  }
  if (bridge.foreignAskUserPresent()) {
    if (!bridge._askConflictLogged) {
      bridge._askConflictLogged = true;
      log("Detected another extension registering ask_user: keeping this extension's ask_user inactive (disable the other extension to use ours)");
    }
    return;
  }
  if (!has) {
    try { pi.setActiveTools([...active, ASK_USER_TOOL_NAME]); } catch (e: any) { log("Failed to activate ask_user:", e?.message); }
  }
}

/** Apply ask_user switch (ask_user_switch frame): in-memory only, resets to env default on restart. */
export function bridgeSetAskUserEnabled(bridge: any, enabled: boolean) {
  if (bridge.askUserRegistrationSkipped || bridge.askUserRegisterFailed) {
    if (bridge.askUserEnabled) {
      bridge.askUserEnabled = false;
      try { bridge.emitExtStatus(); } catch {}
    }
    return;
  }
  const on = enabled === true;
  if (on !== bridge.askUserEnabled) {
    bridge.askUserEnabled = on;
    log("ask_user tool:", on ? "on" : "off");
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

/** Run a reclaimable local dialog: attach a child AbortController and register with bridge.reclaimableLocalDialogs.
 *  If a viewer returns or enables web answering during the wait, bridgeReclaimLocalDialogs aborts the local picker;
 *  returns ASK_RECLAIM only when canceled for promotion with no real answer so the outer loop seamlessly switches back to remote hold. */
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

/** ask_user tool body (sections 3.2/3.3): routes all question types through direct remote hold + local fallback (including headless remote answering and hot reclaim).
 *  Cancel/timeout/error always normalize to an unanswered result and never throw (throwing makes models misdiagnose a tool failure and retry). */
export async function bridgeExecuteAskUser(bridge: any, params: any, ctx: any, signal?: any): Promise<any> {
  const p = params && typeof params === "object" ? params : {};
  const question = typeof p.question === "string" ? p.question.trim() : "";
  if (!question) return askResultError("ask_user requires a non-empty question parameter. Please ask again.");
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
      return askResultOk(ok ? "Yes" : "No", "confirm");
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
        // Sentinel free-text option: follow with a second-stage input; cancel/blank cancels the whole question
        const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
        if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
        return askResultOk(text, "select+input");
      }
      // Restore raw option text (strip "(Recommended)" marker) when the recommended option is picked
      return askResultOk(recAt >= 0 && picked === display[recAt] ? v.options[recAt] : picked, "select");
    }
    const text = await bridge.askInputHeldOrLocal(ui, title, typeof p.placeholder === "string" ? p.placeholder : undefined, opts);
    if (typeof text !== "string" || !text.trim()) return askResultUnanswered();
    return askResultOk(text, "input");
  } catch (e: any) {
    log("ask_user dialog error (treated as unanswered):", e?.message);
    return askResultUnanswered();
  }
}

/** Confirmation channel for ask_user: direct beginDialog (supports headless remote answering), falling back to original local confirm (avoids double capture). */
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

/** Free-text input channel for ask_user (shared by direct prompts and sentinel second stage): direct beginDialog + reclaimable local fallback. */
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

/** Single-select channel for ask_user (A-1): mirrors multiselect — register held dialog first
 *  (when gated on, resolved remotely and sentinel still triggers second-stage input);
 *  otherwise render locally via askSelectLocal (with reclaimable AbortSignal) so returning viewers promote it seamlessly. */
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

/** Local terminal renderer for ask_user single-select (A-1): uses the safe custom picker when TUI + ui.custom are available —
 *  typing goes into a buffer and Enter confirms only when the buffer is empty, avoiding accidental selection of the first option.
 *  Falls back to the host's original select elsewhere (or if the host silently swallows ui.custom without settling). */
export async function bridgeAskSelectLocal(bridge: any, ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> {
  const canCustom = !!ctx && (ctx as any).mode === "tui" && !!ui && typeof ui.custom === "function";
  if (canCustom) {
    let doneCalled = false;
    try {
      const factory = askSelectComponentFactory(title, display, opts, allowFreeText);
      const result = await ui.custom((tui: any, theme: any, kb: any, done: (v: any) => void) =>
        factory(tui, theme, kb, (v: any) => { doneCalled = true; done(v); }));
      if (doneCalled) return result;
      log("ask_user custom local picker did not render (host skipped it); falling back to host select");
    } catch (e: any) {
      log("ask_user custom local picker threw; falling back to host select:", e?.message);
    }
  }
  const orig = bridge.tapOriginals.get("select");
  if (typeof orig === "function") return orig.apply(ui, [title, display, opts]);
  return ui.select(title, display, opts);
}

/** Multi-select mode for ask_user (section 5 route B): pi has no native multi-select dialog and custom() isn't transportable,
 *  so register a kind=multiselect held dialog (reusing hold/queue/timeout/settle with string[] resolve domain).
 *  Falls back to askMultiLocalFallback when ungated or released back to local; restores raw option labels from display strings.
 *  Cancel/timeout/below-minSelect always normalize to unanswered without throwing. */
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
    log("ask_user multiselect dialog error (treated as unanswered):", e?.message);
    return askResultUnanswered();
  }
  if (!Array.isArray(picked)) return askResultUnanswered();
  const verdict = validateMultiValues(display, picked, range.min, range.max);
  if (!verdict.ok) return askResultUnanswered();
  const answers = verdict.values.map((v) => (recAt >= 0 && v === display[recAt] ? options[recAt] : v));
  return askResultMultiOk(answers);
}

/** Local fallback for multi-select (section 5): sequential confirm prompts asking `Select "<option>"?` until maxSelect is reached.
 *  Uses confirm instead of custom() so it works in both TUI and RPC modes and flows through tap; false cannot distinguish decline
 *  from cancel/timeout, so it treats false as skip and validates minSelect at the end. Returns display option strings. */
export async function bridgeAskMultiLocalFallback(bridge: any, ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> {
  if (!ui || typeof ui.confirm !== "function") return [];
  const picked: string[] = [];
  for (const option of display) {
    if (picked.length >= max) break;
    let yes = false;
    try { yes = (await ui.confirm(title, `Select "${option}"?`, opts)) === true; } catch { yes = false; }
    if (yes) picked.push(option);
  }
  return picked;
}

/* ---------------- G2 Tool approval gate: switch / decision ---------------- */

/** Apply approval gate switch (approval_gate_switch frame): in-memory only; update tier/tools only when valid. */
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
    log("Tool approval gate:", bridge.approvalGateEnabled ? `on (tier ${bridge.approvalGateTier})` : "off");
    // Device-side truth changed: re-emit ext_status so viewers align their toggles with the device
    try { bridge.emitExtStatus(); } catch {}
  }
}

/** Read or update extension-side approval policy for the current room (execution scope + bash allowlist). */
export function bridgeGetApprovalPolicy(bridge: any) {
  return { scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

export function bridgeSetApprovalPolicy(bridge: any, args: any) {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new RemoteError("bad_args", "set_approval_policy requires an object argument");
  }
  // Validate the entire change before publishing either field. A rejected
  // combined update must not relax a previously active restriction.
  let scope = bridge.approvalScope;
  let allowlist = bridge.approvalCommandAllowlist;
  if (args.scope !== undefined) {
    if (typeof args.scope !== "string" || !(APPROVAL_SCOPES as readonly string[]).includes(args.scope)) {
      throw new RemoteError("bad_args", "approval scope must be read-only, workspace, or full");
    }
    scope = args.scope as ApprovalPolicyScope;
  }
  if (args.allowlist !== undefined) {
    if (!Array.isArray(args.allowlist)) throw new RemoteError("bad_args", "allowlist must be an array of strings");
    if (args.allowlist.length > 64) throw new RemoteError("bad_args", "Too many allowlist entries (limit: 64)");
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawItem of args.allowlist) {
      if (typeof rawItem !== "string") throw new RemoteError("bad_args", "Each allowlist entry must be a string");
      const text = rawItem.trim();
      if (!text || text.length > 160 || /[\u0000-\u001f\u007f]/.test(text)) {
        throw new RemoteError("bad_args", "Invalid allowlist command (must be 1-160 characters with no control characters)");
      }
      if (!seen.has(text)) {
        seen.add(text);
        out.push(text);
      }
    }
    allowlist = out;
  }
  bridge.approvalScope = scope;
  bridge.approvalCommandAllowlist = allowlist;
  log("Approval policy:", `scope=${bridge.approvalScope}`, `allowlist=${bridge.approvalCommandAllowlist.length}`);
  return { ok: true, scope: bridge.approvalScope, allowlist: [...bridge.approvalCommandAllowlist] };
}

/** tool_call approval verdict (section 4): return undefined to allow, or { block:true, reason } to block.
 *  Does not swallow exceptions — dialog/host errors bubble up so pi fails safe (block).
 *  ask_user itself is exempt so prompting the user never triggers an approval prompt. */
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
    // Must ask, but no UI available: fail-closed (section 7 approval semantics), never silently allow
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

/** Approval confirmation channel (same shape as ask_user single-select): register held dialog first —
 *  when gated on, resolved remotely (one of the three choices or undefined on deny/timeout);
 *  otherwise render locally using askSelectLocal's safe picker (allowFreeText=false so stray typing never approves "Allow once").
 *  Returns settleReason so approvalBlockReason distinguishes refusal/timeout/cancel ("local" when resolved locally). */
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

/** Fail-open fallback to local: hand a held dialog back to its original local method.
 *  If it was active, emit an observe-only dialog_open (without answerable, turning the card read-only).
 *  Both active and queued entries register in localOpenDialogs and tapOpenDialogs so close pairs cleanly (finding A-5).
 *  onDone fires once the local prompt settles (for serial chaining, finding A-4), or immediately if already settled. */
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
  // Track as handed back and still open locally: active entries retain original startedAt; queued entries start now.
  // Also ensure presence in tapOpenDialogs so close frames, self-checks, and host diagnostics share one ledger.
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

/** Serial pump for releasing dialogs to local (finding A-4): launch one original method at a time,
 *  advancing only after it settles locally (preserving single-focus semantics across disconnect / gate-off / switch-off). */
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

/** Finalize all held dialogs: mode="local" hands them back to local UI (on disconnect);
 *  mode="cancel" immediately resolves with the cancel value (on session close, without calling original methods). */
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

/** After reconnect sync finishes, republish observe-only dialog_open frames for dialogs still open locally (finding A-5).
 *  Preserves original startedAt so remaining timeouts aren't reset; sent after snapshot sync so relay doesn't wipe them. */
export function bridgeRepublishLocalDialogs(bridge: any) {
  try {
    if (!bridge.localOpenDialogs.size) return;
    for (const [id, info] of [...bridge.localOpenDialogs]) {
      // No longer in tapOpenDialogs means it already settled locally (guard against missed close); skip ghost cards
      if (!bridge.tapOpenDialogs.has(id)) { bridge.localOpenDialogs.delete(id); continue; }
      try { bridge.emitEvent(buildDialogOpen(info.kind, info.args, id, info.startedAt)); } catch {}
    }
  } catch {}
}

/** Fire-and-forget method observed (runs synchronously in wrap): notify emits directly; status methods update local map then emit snapshot. */
export function bridgeNoteUiObserve(bridge: any, name: string, args: any[]) {
  try {
    if (name === "notify") {
      const raw = typeof args[0] === "string" ? args[0] : "";
      const message = raw.slice(0, PROTOCOL.limits.extNotifyMax);
      if (!message) return;
      // Local TUI hint for injected remote messages ("📱 Remote message...") should not be mirrored as a web toast.
      if (raw.startsWith("📱 Remote message")) return;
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
        // Factory widgets aren't serializable: record only that one was set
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

/** Full ext_status snapshot (same pattern as task_list_state: cached per room by relay for late subscribers).
 *  switches holds device-owned truth (remote dialog answer + approval gate): viewers align display on connect and
 *  send changes only on explicit user toggle. Re-emitted on setter/frame updates.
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

/** Self-check + self-heal (called by forward on ui_prompt_start/end with the raw event):
 *  - dialog-kind start arriving with no capture in the last 3s and no open dialog counts a miss; 2 consecutive misses mark tap failed.
 *  - host replacing context (new ui object) or tap off triggers a throttled reinstall.
 *  custom-kind starts are unserializable by design and do not count as misses. */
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
          log("dialog tap self-check failed: ui_prompt_start was not captured; fell back to signal mode");
          try { recordDiagError("dialog tap self-check failed; fell back to signal mode (dialog contents hidden)"); } catch {}
          bridge.emitExtStatus();
        }
      }
    }
    const now = Date.now();
    if (now - bridge.tapLastInstallTryAt > 5000) {
      let ui: any = null;
      try { ui = bridge.ctx && bridge.ctx.ui; } catch {}
      if (ui) {
        // Self-heal only real breakages: replaced ui object, not yet installed, or wrap tags stripped by host.
        // Do not reinstall on the same object when self-check failed (would only flap state back to ok); wait for a real capture to recover.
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
