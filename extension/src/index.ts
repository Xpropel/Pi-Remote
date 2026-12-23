import { BUSY_ON, FORWARD_EVENTS, hasDeviceTokenOf, relayUrlOf, tokenOf } from "./constants";
import { log } from "./diag";
import { hydrateAutoEnv } from "./auto-online";
import { ASK_USER_PARAMETERS, ASK_USER_TOOL_NAME } from "./dialog-approval";
import { loadDeviceKey } from "./crypto";
import { Bridge } from "./bridge";
import { bridgeScheduleIdleKill } from "./bridge-sync";

export default function (pi: any) {
  const autoProfile = hydrateAutoEnv(process.env);
  const bridge = new Bridge();
  bridge.pi = pi;
  bridge.autoProfile = autoProfile;

  // Key-paired devices are issued no token at all (Phase 1), so a valid
  // device key file must count as a credential at this gate too — this
  // mirrors the Bridge.start() gate. Without it, key-only installs got a
  // fully inert extension: no handlers registered, no log output.
  const hasDeviceKey = !!loadDeviceKey(process.env).key;
  if (!relayUrlOf(process.env) || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !hasDeviceKey)) {
    // When unconfigured, the extension stays completely inert with zero impact on pi.
    return;
  }

  // Remote session operations execute directly (equivalent to the terminal); no local confirmation shortcut is needed.
  try {
    pi.registerCommand("pi-remote", {
    description: `Remote status and session operations; manual: /pi-remote [status|online|offline|new|switch <path>|fork [entryId]|goto <entryId>]`,
    handler: async (args: string, ctx: any) => { await bridge.runManualOp(args, ctx); },
    });
  } catch (e: any) {
    log("Failed to register pi-remote command:", e?.message);
  }

  // G1: the ask_user tool (design-ask-cards.md §3), model-only exposure.
  // Registered with defaultActive:false on purpose: membership in the active
  // set is driven by syncAskUserActivation, which adds the tool at session
  // bind whenever the gate is on (the default) and no foreign same-name tool
  // is registered (§3.1/§3.4).
  // PI_REMOTE_ASK_USER=0 opts out completely (no registration): the host's
  // own ask_user tool (e.g. pi-ask-user) stays authoritative and is never
  // shadowed or deactivated.
  if (bridge.askUserRegistrationSkipped) {
    log("PI_REMOTE_ASK_USER=0: skipping registration of this extension's ask_user tool (host implementation stays authoritative)");
  } else {
    try {
      pi.registerTool({
        name: ASK_USER_TOOL_NAME,
        label: "Ask User",
        description: "Ask the user a question that requires a decision and wait for their answer. Use only when a user decision is genuinely needed; do not use it for small talk or questions you can answer yourself. Supports single-select (options, optionally ending with \"Other (type your own)...\"), multi-select (options + multi:true, optionally constrained by minSelect/maxSelect; no free-text option in multi-select), free text, and binary confirmation (kind:\"confirm\"). If the user cancels or times out, an unanswered result is returned; make a reasonable assumption to continue and state it in your reply.",
        promptSnippet: "Ask the user a structured question with clickable options or free-text input (ask_user) whenever a decision or choice from the user is needed",
        exposure: "model-only",
        defaultActive: false,
        parameters: ASK_USER_PARAMETERS,
        execute: async (_toolCallId: string, params: any, signal: any, _onUpdate: any, ctx: any) => bridge.executeAskUser(params, ctx, signal),
      });
    } catch (e: any) {
      bridge.askUserRegisterFailed = true;
      log("Failed to register ask_user tool:", e?.message);
    }
  }

  // G2: tool approval gate (§4). Off by default; when enabled, prompts for confirmation before
  // tool execution according to annotation hints. Deny/timeout/no UI always fail closed.
  // Do not swallow handler errors (pi treats thrown handler errors as fail-safe block).
  try {
    pi.on("tool_call", async (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      return await bridge.checkToolCallApproval(event, ctx);
    });
  } catch (e: any) {
    log("Failed to register tool_call approval gate:", e?.message);
  }

  for (const name of FORWARD_EVENTS) {
    if (name === "context") continue; // Register the context hook separately below to reconcile dirty context before forwarding its summary.
    try {
      pi.on(name, (event: any, ctx: any) => {
        if (ctx) bridge.ctx = ctx;
        if (BUSY_ON.has(name)) bridge.setBusy(true);
        bridge.forward(event);
        // Observational hooks must return undefined: returning an object from session_before_compact cancels or replaces compaction.
        return undefined;
      });
    } catch (e: any) {
      log("Failed to register event:", name, e?.message);
    }
  }

  // Register input separately: excluded from FORWARD_EVENTS so raw text and images are never sent on the wire. Returning undefined does not intercept or rewrite input.
  try {
    pi.on("input", (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      bridge.pendingRetryError = null;
      bridge.syntheticRetryAttempt = 0;
      bridge.syntheticRetryActive = false;
      bridge.lastRetryError = null;
      bridge.idleKillAt = null;
      if (bridge.idleKillTimer) { clearTimeout(bridge.idleKillTimer); bridge.idleKillTimer = null; }
      try { bridge.noteQueuedInput(event); } catch (e: any) { log("Failed to queue input:", e?.message); }
      return undefined;
    });
  } catch (e: any) {
    log("Failed to register input:", e?.message);
  }

  // End-of-turn reconciliation: busy is cleared only by agent_settled. If a path emits message_start
  // (also fired for non-assistant messages) without agent_settled, busy stays stuck true -> compact/regenerate
  // always report "Session is busy" and remote messages silently queue as steer. Reconcile using pi's authoritative isIdle() on turn_end / agent_end.
  try {
    pi.on("agent_settled", () => {
      bridge.setBusy(false);
      bridge.pushUsage();
      // At turn end pi flushes pending bashExecution / custom messages (without message_end): reconcile the mirror once.
      bridge.scheduleProbe(400);
      try { bridge.noteManifestActivity(); } catch {}
      if (!bridge.syntheticRetryActive && !bridge.pendingRetryError) {
        bridge.lastReplyAt = Date.now();
        try { bridgeScheduleIdleKill(bridge); } catch {}
      }
    });
  } catch {}
  try {
    pi.on("turn_end", () => {
      try {
        const ctx: any = bridge.ctx;
        if (ctx && typeof ctx.isIdle === "function") bridge.setBusy(!ctx.isIdle());
      } catch {}
    });
  } catch {}
  try {
    pi.on("agent_end", (ev: any) => {
      if ((ev && ev.willRetry) || bridge.syntheticRetryActive || bridge.pendingRetryError) return; // Auto-retrying: still busy.
      try {
        const ctx: any = bridge.ctx;
        if (ctx && typeof ctx.isIdle === "function") bridge.setBusy(!ctx.isIdle());
      } catch {}
    });
  } catch {}

  try {
    pi.on("context", (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      let transformed: { messages: any[] } | undefined;
      if (bridge.sessionContextDirty) {
        const sm = ctx?.sessionManager || bridge.ctx?.sessionManager;
        if (sm && typeof sm.buildSessionContext === "function") {
          try {
            const built = sm.buildSessionContext();
            const canonical = Array.isArray(built?.messages)
              ? built.messages.filter((m: any) => m && m.role !== "system")
              : null;
            if (canonical) {
              const incoming = Array.isArray(event?.messages) ? event.messages : [];
              transformed = { messages: bridge.reconcileDirtyContext(canonical, incoming) };
            }
          } catch (e: any) {
            log("context sync failed (ignored):", e?.message);
          }
        }
      }
      bridge.forward(transformed && event && typeof event === "object" ? { ...event, messages: transformed.messages } : event);
      return transformed;
    });
  } catch (e: any) {
    log("Failed to register context:", e?.message);
  }

  try {
    pi.on("session_start", (_e: any, ctx: any) => {
      // Establish the connection only here (not in the factory): non-session invocations like `pi --list-models` also run the factory.
      // bindSession catches internally; wrap again here as defense-in-depth so nothing escapes into pi event dispatch.
      try {
        bridge.clearSessionContextDirty();
        bridge.start();
        bridge.bindSession(ctx);
      } catch (e: any) { log("session_start handler failed (ignored):", e?.message); }
    });
  } catch (e: any) {
    log("Failed to register session_start:", e?.message);
  }

  try {
    pi.on("session_shutdown", () => {
      // Session shutdown: declare the room offline, close the connection, and clear all timers.
      // Sending room_closed without disconnecting leaves a half-dead socket; leaving timers alive lets the old runtime keep emitting.
      try { bridge.stop(); } catch {}
    });
  } catch {}
}

export { RemoteError, remoteErrorCode, validCid, authFrame, CLIENT_CAPS, PROTOCOL, platformId, STREAM_DELTA_MAX_CHARS, IMAGE_RETURN_MAX_CHARS, MAX_MANIFEST_BATCH, MANIFEST_THROTTLE_MS, relayUrlOf, tokenOf, hasDeviceTokenOf } from "./constants";
export { deleteLikePi, hasTrashCommand, deviceIdentity, defaultDeviceName, samePath, canonicalCwd, evaluateAttachWindow, attachStatePath, attachGateHint, insecureRelayWarning, LOG_ROTATE_BYTES, LOG_CHECK_EVERY, LOG_FILE, log, pidAlive, DIAG_ERROR_MAX, LOG_TAIL_LINES, redactDiagText, recordDiagError, readLogTail, attachDiagState, FILE_MAX_BYTES, mimeForFile, resolveFileInRoot, readFileInRoot, readPiVersion } from "./diag";
export { AUTO_PROFILE_FILE_NAME, STANDALONE_ENV_FILE_NAME, AUTO_ATTACH_LOCK_SUFFIX, AUTO_ATTACH_LOCK_STALE_MS, AUTO_ATTACH_COOLDOWN_MS, agentDirOf, autoProfilePath, parseSimpleEnv, readAutoProfileFile, hydrateAutoEnv, refreshDeviceIdFromEnvFile, maybeSpawnAutoAttach, stopAttachWindow } from "./auto-online";
export { ASK_USER_TOOL_NAME, ASK_FREE_TEXT_SENTINEL, ASK_UNANSWERED_TEXT, APPROVAL_CHOICE_ONCE, APPROVAL_CHOICE_SESSION, APPROVAL_CHOICE_DENY, APPROVAL_GATE_TIERS, APPROVAL_SCOPES, ASK_USER_PARAMETERS, askTimeoutMs, validateAskOptions, prepareAskOptions, isAskLocalFreeText, createAskSelectState, normalizeAskSelectKeys, askSelectApplyKey, askSelectComponentFactory, multiSelectRange, validateMultiValues, approvalCommandMatchesAllowlist, approvalPathWithinRoot, approvalGateDecision, approvalSummary, approvalBlockReason, buildDialogOpen, capDialogOptions } from "./dialog-approval";
export type { ApprovalPolicyScope, AskSelectState, AskSelectKey, AskSelectOutcome, AskLocalFreeText } from "./dialog-approval";
export { taskListFromDetails, taskListFromPlanEntry, taskListFromBranch, projectEvent, projectNotifyEvent, shrinkDeep, mirrorMessages, hashOf, redactDeep, mergeableDelta, truncateStringsDeep, oversizeFallback, deliveryKey, deliveryMatches } from "./event-projection";
export { DEVICE_KEY_FILE_ENV, AUTH_SIGN_DOMAIN, ACK_WRAP_INFO, CLIENT_NONCE_BYTES, keyFingerprintHex, contentKeyFingerprint, parseDeviceKeyData, loadDeviceKey, heldContentKey, heldPrevContentKey, contentKeyCandidates, planContentKeyInstall, installContentKeyInKeyFile, signAuthChallenge, verifyAuthSignature, unwrapAckGrant, wrapAckGrant, storeAckInKeyFile, canonicalJsonOf, contentHashOf, remoteHashOf, sealBody, encryptMessageBody, openBody, decryptMessageBody, encryptTextCt, decryptTextCt, wrapRoomKey, unwrapRoomKey, encryptAckText, decryptAckText, remoteEchoMatchesText, shrinkImagesWithBudget, encryptTextBlocksDeep, storeRoomKeyInKeyFile, IMAGE_TOTAL_MAX_CHARS } from "./crypto";
export { buildSessionManifest, manifestProjectDirs, normalizeSessionEntry, sessionIdFromPath, sessionIdFromFile } from "./session-files";
export { settingsAgentDir, settingsFilePath, modelsFilePath, authFilePath, mcpFilePath, safeReadJsonObjectFile, modelsReadConfig, upsertModelProviderConfig, deleteModelProviderConfig, upsertProviderModelConfig, upsertProviderModelsConfig, deleteProviderModelConfig, fetchProviderModelsConfig, BUILTIN_PROVIDER_DEFAULTS, mcpReadConfigList, upsertMcpServerConfig, toggleMcpServerConfig, deleteMcpServerConfig, validateSettingsPatch, settingsPatchFromArgs, settingsReadFile, settingsApplyPatch, settingsAtomicWrite, settingsWritePatch, SETTINGS_THINKING_LEVELS } from "./config-bridge";
export { usageScanSnapshot, usageContributionOfRows, usageContributionOfText, usageSnapshotFromContributions, usageEmptySnapshot, usageTimezone, usageDayKeyOf, usageTodayKey, usageAddDays, usageModelKey, usageSessionsRoot, usageCachePath, USAGE_ACTIVITY_VERSION, USAGE_CACHE_VERSION, USAGE_DAYS_MAX, USAGE_MODELS_MAX } from "./usage-scanner";
export { PY_PTY_SCRIPT, buildShellEnv, resolveInteractiveShell, clampShellSize } from "./pty-shell";
export type { ActiveShellState } from "./pty-shell";
export { Bridge } from "./bridge";
export { registerBridgePidFile, checkBridgeStopSignal, cleanupBridgePidFile } from "./bridge-transport";
