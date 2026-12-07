import { BUSY_ON, FORWARD_EVENTS, hasDeviceTokenOf, relayUrlOf, tokenOf } from "./constants";
import { log } from "./diag";
import { hydrateAutoEnv } from "./auto-online";
import { ASK_USER_PARAMETERS, ASK_USER_TOOL_NAME } from "./dialog-approval";
import { loadDeviceKey } from "./crypto";
import { Bridge } from "./bridge";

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
    // 未配置时扩展完全不干活，pi 行为零影响
    return;
  }

  // 远端会话操作已改为直接执行（与终端等价），不再需要本机确认快捷键。
  try {
    pi.registerCommand("pi-remote", {
    description: `远程状态与会话操作；手动：/pi-remote [status|online|offline|new|switch <路径>|fork [entryId]|goto <entryId>]`,
    handler: async (args: string, ctx: any) => { await bridge.runManualOp(args, ctx); },
    });
  } catch (e: any) {
    log("注册 pi-remote 命令失败:", e?.message);
  }

  // G1: the ask_user tool (design-ask-cards.md §3), model-only exposure.
  // Registered with defaultActive:false on purpose: membership in the active
  // set is driven by syncAskUserActivation, which adds the tool at session
  // bind whenever the gate is on (the default) and no foreign same-name tool
  // is registered (§3.1/§3.4).
  try {
    pi.registerTool({
      name: ASK_USER_TOOL_NAME,
      label: "向用户提问",
      description: "向用户提出一个需要拍板的问题并等待回答。仅在确实需要用户决定时使用，不要用它闲聊，也不要问能自行查明的事。支持单选（options，末尾可带「其他（自己输入）…」）、多选（options + multi:true，可用 minSelect/maxSelect 约束选择数；多选没有自由输入项）、自由文本、二元确认（kind:\"confirm\"）。用户取消或超时会返回「未作答」结果，此时请自行做出合理假设继续，并在回复中声明该假设。",
      promptSnippet: "Ask the user a structured question with clickable options or free-text input (ask_user) whenever a decision or choice from the user is needed",
      exposure: "model-only",
      defaultActive: false,
      parameters: ASK_USER_PARAMETERS,
      execute: async (_toolCallId: string, params: any, signal: any, _onUpdate: any, ctx: any) => bridge.executeAskUser(params, ctx, signal),
    });
  } catch (e: any) {
    bridge.askUserRegisterFailed = true;
    log("注册 ask_user 工具失败:", e?.message);
  }

  // G2：工具审批门（§4）。默认关；开启后按 annotations hints 策略在工具执行前弹窗确认，
  // 拒绝/超时/无 UI 一律 fail-closed block。handler 不吞异常（pi 对 handler 抛错按 fail-safe block）。
  try {
    pi.on("tool_call", async (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      return await bridge.checkToolCallApproval(event, ctx);
    });
  } catch (e: any) {
    log("注册 tool_call 审批门失败:", e?.message);
  }

  for (const name of FORWARD_EVENTS) {
    if (name === "context") continue; // 下方单独注册 context 钩子，统一做脏上下文纠偏后再透传摘要
    try {
      pi.on(name, (event: any, ctx: any) => {
        if (ctx) bridge.ctx = ctx;
        if (BUSY_ON.has(name)) bridge.setBusy(true);
        bridge.forward(event);
        // 观察型钩子必须返回 undefined：session_before_compact 返回对象会取消或替换压缩
        return undefined;
      });
    } catch (e: any) {
      log("注册事件失败:", name, e?.message);
    }
  }

  // input 单独注册：不进 FORWARD_EVENTS，原始正文和图片不上线。返回 undefined = 不拦截、不改写。
  try {
    pi.on("input", (event: any, ctx: any) => {
      if (ctx) bridge.ctx = ctx;
      try { bridge.noteQueuedInput(event); } catch (e: any) { log("input 入队失败:", e?.message); }
      return undefined;
    });
  } catch (e: any) {
    log("注册 input 失败:", e?.message);
  }

  // 回合末纠偏：busy 只由 agent_settled 置假。若某路径只来了 message_start（非 assistant
  // 消息也会发）而没来 agent_settled，busy 会永久卡真 → compact/regenerate 永远"会话正忙"、
  // 远程消息全被静默 steer 入队。turn_end / agent_end 时用 pi 的权威空闲状态纠一次。
  try {
    pi.on("agent_settled", () => {
      bridge.setBusy(false);
      bridge.pushUsage();
      // 回合结束时 pi 冲刷挂起的 bashExecution / 自定义消息（不发 message_end）：对一次镜像
      bridge.scheduleProbe(400);
      try { bridge.noteManifestActivity(); } catch {}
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
      if (ev && ev.willRetry) return; // 自动重试中：仍然忙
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
            log("context 同步失败（已忽略）:", e?.message);
          }
        }
      }
      bridge.forward(transformed && event && typeof event === "object" ? { ...event, messages: transformed.messages } : event);
      return transformed;
    });
  } catch (e: any) {
    log("注册 context 失败:", e?.message);
  }

  try {
    pi.on("session_start", (_e: any, ctx: any) => {
      // 连接在这里才建立（不在工厂里）：`pi --list-models` 等不进会话的调用也会执行工厂
      // bindSession 内部已全兜底；这里再包一层，双保险防异常逃逸进 pi 事件分发
      try {
        bridge.clearSessionContextDirty();
        bridge.start();
        bridge.bindSession(ctx);
      } catch (e: any) { log("session_start 处理失败（已忽略）:", e?.message); }
    });
  } catch (e: any) {
    log("注册 session_start 失败:", e?.message);
  }

  try {
    pi.on("session_shutdown", () => {
      // 会话关闭：先声明房间离线，再主动断线、清掉所有定时器。只发 room_closed 不断线会留下
      // 半死 socket；定时器不清，旧 runtime 还会往外发东西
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
