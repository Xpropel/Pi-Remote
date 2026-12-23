import * as fs from "node:fs";
import * as path from "node:path";
import { EXT_VERSION, IMAGE_RETURN_MAX_CHARS, IMMEDIATE_COMMANDS, RPC_ALIAS, RPC_UNSUPPORTED, RemoteError, platformId, remoteErrorCode } from "./constants";
import { attachDiagState, caseInsensitivePaths, currentPiVersion, deleteLikePi, diagRecentErrors, log, readFileInRoot, readLogTail, realDir, redactDiagText, recordDiagError, samePath } from "./diag";
import { BASH_COMMAND_MAX_CHARS, BASH_CONTEXT_MAX_CHARS, BASH_RESULT_MAX_CHARS, addressEntryImages, addressMessageImages, availableThinkingLevels, entryAddressableBlocks, extractMessages, mirrorMessages, redactDeep, shrinkDeep, shrinkEntryDeep, toModel } from "./event-projection";
import { manifestProjectDirs, readSessionHeaderLine } from "./session-files";
import { safeReadJsonObjectFile, deleteMcpServerConfig, deleteModelProviderConfig, deleteProviderModelConfig, fetchProviderModelsConfig, mcpReadConfigList, modelsReadConfig, settingsAgentDir, settingsFilePath, settingsPatchFromArgs, settingsReadFile, settingsWritePatch, toggleMcpServerConfig, upsertMcpServerConfig, upsertModelProviderConfig, upsertProviderModelConfig, upsertProviderModelsConfig } from "./config-bridge";
import { bridgeApplyIdleTimeout, effectivePiRemoteSettings, isIdleKillManaged } from "./bridge-sync";

/* ---------- Remote commands: read-only run immediately, others serialize; timeout follows relay timeoutMs ---------- */
export function bridgeRunCommand(bridge: any, msg: any) {
  const id = msg.id;
  const room = msg.room ? String(msg.room) : bridge.roomId;
  const command = String(msg.command || "");
  const args = msg.args && typeof msg.args === "object" ? msg.args : {};
  // Command sent to an old room during a session switch window: running it on the new session would mutate the wrong target
  if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
    bridge.sendResult(room, id, false, null, "Target session changed (current session: " + bridge.roomId + "); command was not executed", "session_switched");
    return;
  }
  // Finish 1.5s before relay's waiter so the host reports a clear timeout reason instead of a generic relay timeout
  const budget = Number(msg.timeoutMs) > 0 ? Math.max(1000, Number(msg.timeoutMs) - 1500) : 60000;
  const deadline = Date.now() + budget;
  // Return two promises: reply races with timeout (for viewer result);
  // settled resolves when the underlying executeCommand truly finishes (timeout does not end execution).
  // They must stay separate: remote bash caps at 120s while the channel budget is ~58.5s, so advancing the serial queue
  // on reply would interleave subsequent write commands with a still-running command.
  const run = (queued: boolean): { reply: Promise<any>; settled: Promise<any> } => {
    const left = deadline - Date.now();
    // Never-executed branch: reply rejects normally; settled swallows rejection so one error never poisons the next queued command
    const rejectBoth = (e: RemoteError) => {
      const r = Promise.reject(e);
      return { reply: r, settled: r.then(() => undefined, () => undefined) };
    };
    if (left <= 0) {
      return rejectBoth(new RemoteError("queue_timeout", "Queue timed out: earlier commands took too long, so " + command + " was not executed"));
    }
    // Session may have switched while waiting in queue: running on the new session mutates the wrong target and replies to the old room
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      return rejectBoth(new RemoteError("session_switched", "Target session changed (current session: " + bridge.roomId + "); command was not executed"));
    }
    const exec = Promise.resolve().then(() => bridge.executeCommand(command, args));
    const reply = bridge.withTimeout(exec, left, command);
    if (queued) {
      reply.catch((e: any) => {
        if (remoteErrorCode(e) === "timeout") {
          log("Command", command, "timed out on reply, but is still running; serial queue waits for completion before running the next command");
        }
      });
    }
    // Used solely by the queue to decide when to advance; reply handles the outcome, so swallow both directions
    const settled = exec.then(() => undefined, () => undefined);
    return { reply, settled };
  };
  let p: Promise<any>;
  if (IMMEDIATE_COMMANDS.has(RPC_ALIAS[command] || command)) p = run(false).reply;
  else {
    const chained = bridge.cmdQueue.then(() => run(true));
    p = chained.then((x) => x.reply);
    // Advance queue on settled (actual completion), not reply (timeout); advance even if run itself throws
    bridge.cmdQueue = chained.then((x) => x.settled, () => undefined);
  }
  p.then(
    (data) => bridge.sendResult(room, id, true, data),
    (e) => bridge.sendResult(room, id, false, null, String((e && e.message) || e), remoteErrorCode(e)),
  );
}

export function bridgeSendResult(bridge: any, room: any, id: any, ok: boolean, data: any, error?: string, code?: string) {
  const frame = ok
    ? { type: "command_result", room, id, ok: true, data: data === undefined ? null : data }
    : { type: "command_result", room, id, ok: false, error: error || "Execution failed", code: code || "internal" };
  // Record command failures in the diagnostics ring with protocol code for get_host_diag
  if (!ok) recordDiagError(frame.error, frame.code);
  // Failure replies are essential too: dropping them under backpressure leaves the viewer waiting until timeout
  bridge.send(frame, { essential: true });
}

/** Promise timeout guard so a single stuck command cannot stall the command channel (timer cleared on settle). */
export function bridgeWithTimeout<T>(bridge: any, p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: any = null;
  return Promise.race([
    p,
    new Promise<T>((_r, rej) => {
      timer = setTimeout(() => rej(new RemoteError("timeout", what + " timed out (" + Math.round(ms / 1000) + "s)")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Show remote messages in the TUI notification area (ctx.ui.notify). pi's TUI briefly shows steered messages
 * in the input area where typing overwrites them — the notification area is persistent and unaffected.
 * Automatically skipped in headless modes (RPC/print).
 */
/** ================= Remote command executor (pi capability interface) ================= */
/** Aligns with official pi RPC (docs/rpc-commands.md, 33 commands total):
 *  - Legacy aliases resolve via RPC_ALIAS to official names (get_models -> get_available_models, etc.)
 *  - Commands with in-process pi APIs call directly; unsupported ones (RPC_UNSUPPORTED) fail explicitly
 *  - Plus 8 extension-owned commands (absent from pi RPC, backed by real extension APIs):
 *    get_settings / settings_set / get_active_tools / set_active_tools / get_context_usage /
 *    regenerate / list_sessions / navigate_tree
 *    (settings_set is an allowlisted file write with no hot-reload; see DOC/76-settings-write-bridge.md) */
export async function bridgeExecuteCommand(bridge: any, command: string, args: any): Promise<any> {
  const name = RPC_ALIAS[command] || command;
  if (RPC_UNSUPPORTED[name]) throw new RemoteError("unsupported", name + " is not supported in this mode: " + RPC_UNSUPPORTED[name]);
  switch (name) {
    case "get_state": return bridge.cmdGetState();
    case "get_messages": return bridge.cmdGetMessages(args);
    case "get_entries": return bridge.cmdGetEntries(args);
    case "get_all_tools": return bridge.cmdGetAllTools();
    case "get_available_models": return bridge.cmdGetModels(args);
    case "set_model":
      if (!args.provider || !args.modelId) throw new RemoteError("bad_args", "set_model requires provider and modelId");
      return await bridge.cmdSetModel(args);
    case "get_available_thinking_levels":
      return { levels: availableThinkingLevels(bridge.ctx ? bridge.ctx.model : null) };
    case "get_provider_auth": return bridge.cmdGetProviderAuth();
    case "get_models_config": return modelsReadConfig();
    case "upsert_model_provider": return await bridge.cmdUpsertModelProvider(args);
    case "delete_model_provider": return await bridge.cmdDeleteModelProvider(args);
    case "upsert_provider_model": return await bridge.cmdUpsertProviderModel(args);
    case "upsert_provider_models": return await bridge.cmdUpsertProviderModels(args);
    case "delete_provider_model": return await bridge.cmdDeleteProviderModel(args);
    case "fetch_provider_models": return await bridge.cmdFetchProviderModels(args);
    case "set_thinking_level": {
      if (!args.level) throw new RemoteError("bad_args", "set_thinking_level requires level");
      if (!availableThinkingLevels(bridge.ctx?.model).includes(args.level)) {
        throw new RemoteError("bad_args", "This model does not support the selected reasoning level.");
      }
      await bridge.pi.setThinkingLevel(args.level);
      const level = bridge.pi.getThinkingLevel?.();
      if (level !== args.level) throw new RemoteError("not_ready", "Pi did not confirm the selected reasoning level.");
      return { ok: true, level };
    }
    case "set_session_name":
      if (args.name === undefined || args.name === null || args.name === "") throw new RemoteError("bad_args", "set_session_name requires name");
      await bridge.pi.setSessionName(String(args.name));
      // label derives from sessionName and relay only updates it on room_register; re-send so room_list updates
      bridge.sessionName = String(args.name);
      bridge.nameDirty = true;
      if (bridge.roomId) bridge.send({ type: "room_register", room: bridge.roomPayload() });
      if (bridge.roomId) bridge.enqueueManifest({ ids: [bridge.roomId] });
      return { ok: true };
    case "get_settings": return bridge.cmdGetSettings();
    case "settings_set": return bridge.cmdSettingsSet(args);
    case "get_approval_policy": return bridge.getApprovalPolicy();
    case "set_approval_policy": return bridge.setApprovalPolicy(args);
    case "get_active_tools":
      return { tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "set_active_tools":
      if (!Array.isArray(args.tools)) throw new RemoteError("bad_args", "set_active_tools requires a tools array");
      await bridge.pi.setActiveTools(args.tools);
      return { ok: true, tools: bridge.pi.getActiveTools ? bridge.pi.getActiveTools() : [] };
    case "get_mcp_servers": return bridge.cmdGetMcpServers();
    case "upsert_mcp_server": return bridge.cmdUpsertMcpServer(args);
    case "toggle_mcp_server": return bridge.cmdToggleMcpServer(args);
    case "delete_mcp_server": return bridge.cmdDeleteMcpServer(args);
    case "get_system_prompt": return bridge.cmdGetSystemPrompt();
    case "get_entry": return bridge.cmdGetEntry(args);
    case "get_labels": return bridge.cmdGetLabels();
    case "get_children": return bridge.cmdGetChildren(args);
    case "get_routing": return bridge.cmdGetRouting();
    case "get_flags": return bridge.cmdGetFlags(args);
    case "export_session": return await bridge.cmdExportSession(args);
    case "get_scoped_models": return bridge.cmdGetScopedModels();
    case "get_last_assistant_text": return bridge.cmdGetLastAssistantText();
    case "get_context_usage":
      return bridge.ctx && typeof bridge.ctx.getContextUsage === "function" ? bridge.ctx.getContextUsage() : null;
    case "prompt": return bridge.cmdSendLike("prompt", args);
    case "steer": return bridge.cmdSendLike("steer", args);
    case "follow_up": return bridge.cmdSendLike("follow_up", args);
    case "queue_get": return bridge.cmdQueueGet(args);
    case "queue_edit": return bridge.cmdQueueEdit(args);
    case "queue_cancel": return bridge.cmdQueueCancel(args);
    case "queue_send": return bridge.cmdQueueSend(args);
    case "abort": return bridge.cmdAbort();
    case "abort_bash": return bridge.cmdAbortBash();
    case "compact": return bridge.cmdCompact(args);
    case "regenerate":
      // Reject while busy to prevent double-clicking from appending a steer and spending another model call
      if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is busy (model is still running). Wait for the current turn to finish before regenerating.");
      return bridge.cmdRegenerate(args);
    case "bash": return bridge.cmdBash(args);
    case "delete_session": return bridge.cmdDeleteSession(args);
    // File-level operations on unloaded sessions: target specified by sessionPath, no active room required
    case "rename_session_file": return bridge.cmdRenameSessionFile(args);
    case "export_session_file": return await bridge.cmdExportSessionFile(args);
    case "fork_session_file": return await bridge.cmdForkSessionFile(args);
    case "list_sessions": return bridge.cmdListSessions(args);
    case "search_session_bodies": return bridge.cmdSearchSessionBodies(args);
    case "get_commands":
      return {
        commands: (bridge.pi && typeof bridge.pi.getCommands === "function" ? bridge.pi.getCommands() : []).map((c: any) => ({
          name: c.name,
          description: c.description || null,
          source: c.source,
          sourceInfo: c.sourceInfo ?? null,
        })),
      };
    case "get_fork_messages": return bridge.cmdGetForkMessages();
    case "get_tree": return bridge.cmdGetTree(args);
    case "get_git_branch": return bridge.cmdGetGitBranch();
    case "get_projection": return bridge.cmdGetProjection();
    case "get_session_stats": return bridge.cmdGetSessionStats();
    case "get_file": return bridge.cmdGetFile(args);
    case "get_image": return bridge.cmdGetImage(args);
    case "get_host_diag": return bridge.cmdGetHostDiag();
    case "new_session": return bridge.runSessionOp("new_session", {});
    case "switch_session": return bridge.runSessionOp("switch_session", args);
    case "fork": return bridge.runSessionOp("fork", args);
    case "clone": return bridge.runSessionOp("clone", {});
    case "navigate_tree": return bridge.runSessionOp("navigate_tree", args);
    case "shell_open": return bridge.cmdShellOpen(args);
    case "shell_input": return bridge.cmdShellInput(args);
    case "shell_resize": return bridge.cmdShellResize(args);
    case "shell_close": return bridge.cmdShellClose(args);
    default:
      throw new RemoteError("unknown_command", "Unknown command: " + name + " (see readyUI/data-interface.md for available commands)");
  }
}

export function bridgeCmdGetState(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const model = bridge.ctx ? bridge.ctx.model : null;
  const thinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
  const idle = bridge.ctx && typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : !bridge.busy;
  // messageCount / pendingMessageCount: official get_state fields (rpc-commands.md §get_state)
  let messageCount: number | null = null;
  try {
    if (sm && typeof sm.getBranch === "function") messageCount = extractMessages(sm.getBranch() || []).length;
  } catch {}
  let pendingMessageCount: number | null = null;
  try {
    if (bridge.ctx && typeof bridge.ctx.hasPendingMessages === "function") pendingMessageCount = bridge.ctx.hasPendingMessages() ? 1 : 0;
  } catch {}
  return {
    sessionId: sm && typeof sm.getSessionId === "function" ? sm.getSessionId() : null,
    sessionName: bridge.sessionName || (bridge.pi && typeof bridge.pi.getSessionName === "function" ? bridge.pi.getSessionName() : null) || null,
    entryCount: sm && typeof sm.getEntryCount === "function" ? sm.getEntryCount() : null,
    sessionFile: sm && typeof sm.getSessionFile === "function" ? sm.getSessionFile() : null,
    cwd: sm && typeof sm.getCwd === "function" ? sm.getCwd() : bridge.cwd,
    // Official Model object (+ modelId alias); extension adds busy/online/isIdle
    model: toModel(model),
    thinkingLevel: thinking,
    // -- Official get_state fields (rpc-commands.md §get_state): runtime mode + queue/compaction toggles --
    mode: bridge.ctx && bridge.ctx.mode ? bridge.ctx.mode : null,
    hasUI: !!(bridge.ctx && bridge.ctx.hasUI),
    projectTrusted: bridge.ctx && typeof bridge.ctx.isProjectTrusted === "function" ? !!bridge.ctx.isProjectTrusted() : null,
    steeringMode: bridge._settingOr("steeringMode", "one-at-a-time"),
    followUpMode: bridge._settingOr("followUpMode", "one-at-a-time"),
    autoCompactionEnabled: bridge._settingOr("compaction.enabled", true),
    isStreaming: !idle,
    isCompacting: !!bridge.compacting,
    messageCount,
    pendingMessageCount,
    isIdle: idle,
    busy: bridge.busy,
    online: true,
  };
}

/** Read a dotted setting path; fall back to documented defaults when pi.getSettings() hasn't materialized the key
 *  (rpc-commands.md: steering/followUp default to one-at-a-time; settings.md: auto-compaction defaults to enabled). */
export function bridge_SettingOr(bridge: any, path: string, dflt: any): any {
  try {
    const s: any = bridge.pi && typeof bridge.pi.getSettings === "function" ? bridge.pi.getSettings() || {} : {};
    const v = path.split(".").reduce((o: any, k) => (o && typeof o === "object" ? o[k] : undefined), s);
    return v === undefined || v === null ? dflt : v;
  } catch {
    return dflt;
  }
}

/** Manual compaction. ctx.compact is fire-and-forget (returns void) and reports via onComplete/onError callbacks;
 *  official parameter name is customInstructions (legacy instructions alias kept).
 *  Compaction only appends a compaction entry at the branch tail; syncing adds a compactionSummary (compaction_end also triggers sync). */
export async function bridgeCmdCompact(bridge: any, args: any) {
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is busy (model is still running); compaction may fail. Wait until it is idle and try again.");
  if (!bridge.ctx || typeof bridge.ctx.compact !== "function") throw new RemoteError("unsupported", "compact is not supported in the current context");
  const ci = args.customInstructions ?? args.instructions;
  const res: any = await new Promise((resolve, reject) => {
    try {
      const r: any = bridge.ctx.compact({
        customInstructions: ci ? String(ci) : undefined,
        onComplete: (result: any) => resolve(result),
        onError: (err: any) => reject(err instanceof Error ? err : new Error(String(err))),
      });
      if (r && typeof r.then === "function") r.then(resolve, reject);
    } catch (e) {
      reject(e);
    }
  });
  bridge.requestSync("compact");
  // Official compact result: {summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter?, details?}
  return res && typeof res === "object" ? { ok: true, ...res } : { ok: true };
}

export function bridgeCmdGetMessages(bridge: any, args?: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return { messages: [] };
  const all = mirrorMessages(sm.getBranch() || []);
  const limit = Number(args && args.limit) > 0 ? Math.floor(Number(args.limit)) : 0;
  const list = limit && all.length > limit ? all.slice(-limit) : all;
  return { messages: list.map((m: any) => shrinkDeep(m)), total: all.length, truncated: list.length < all.length, busy: bridge.busy };
}

/** Raw entry stream. Supports since (official cursor) and limit (tail N items); images are degraded as usual
 *  because a single raw base64 image can blow the frame limit. */
export function bridgeCmdGetEntries(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getEntries !== "function") return { entries: [], leafId };
  const all = sm.getEntries() || [];
  let list = all;
  // Official cursor semantics (rpc-commands.md §get_entries): return entries after since; error if not found
  if (args && args.since) {
    const i = all.findIndex((e: any) => e && e.id === String(args.since));
    if (i < 0) throw new RemoteError("bad_args", "since is not a valid entry id (run a full get_entries first or use a node id from get_tree)");
    list = all.slice(i + 1);
  }
  const limit = Number(args && args.limit) > 0 ? Math.floor(Number(args.limit)) : 0;
  const sliced = limit && list.length > limit ? list.slice(-limit) : list;
  return { entries: sliced.map((e: any) => shrinkEntryDeep(e)), leafId, total: all.length, truncated: sliced.length < list.length };
}

export function bridgeCmdGetLastAssistantText(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") return { text: "" };
  const branch = extractMessages(sm.getBranch() || []);
  for (let i = branch.length - 1; i >= 0; i--) {
    const m = branch[i];
    if (m && m.role === "assistant" && Array.isArray(m.content)) {
      const text = m.content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("");
      if (text.trim()) return { text };
    }
  }
  return { text: "" };
}

/** Device default model for the model picker's Auto row, read from the same
 *  settings source cmdGetSettings() uses (the running process's
 *  pi.getSettings()). defaultProvider/defaultModel only count as a pair —
 *  the settings write bridge enforces the same pairing on writes. Returns
 *  null when either half is missing or not a non-empty string, so callers
 *  omit the field instead of guessing; never substitutes the session's
 *  current model. */
export function bridge_DefaultModelSetting(bridge: any): any {
  if (bridge._writtenDefaultModel) return { ...bridge._writtenDefaultModel };
  // If settings.json was updated on disk AFTER this pi process started (for example by
  // another running pi room or attach.cjs), honor the fresh disk default immediately.
  try {
    const fp = settingsFilePath();
    if (fp && fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
      if (st.mtimeMs > startedAt) {
        const disk = settingsReadFile(fp).settings || {};
        const dp = typeof disk.defaultProvider === "string" ? disk.defaultProvider.trim() : "";
        const dm = typeof disk.defaultModel === "string" ? disk.defaultModel.trim() : "";
        if (dp && dm) return { provider: dp, id: dm };
      }
    }
  } catch {}
  const provider = bridge._settingOr("defaultProvider", null);
  const modelId = bridge._settingOr("defaultModel", null);
  if (typeof provider !== "string" || typeof modelId !== "string") return null;
  const trimmedProvider = provider.trim();
  const trimmedModelId = modelId.trim();
  if (!trimmedProvider || !trimmedModelId) return null;
  return { provider: trimmedProvider, id: trimmedModelId };
}

/** Read defaultThinkingLevel and per-model modelThinkingLevels from settings (disk if newer, else running settings). */
function readThinkingSettings(bridge: any): { defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string> } {
  let rawDefault: unknown = bridge._settingOr("defaultThinkingLevel", null);
  let rawMap: unknown = bridge._settingOr("modelThinkingLevels", null);
  try {
    const fp = settingsFilePath();
    if (fp && fs.existsSync(fp)) {
      const st = fs.statSync(fp);
      const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
      if (st.mtimeMs > startedAt || (rawDefault == null && rawMap == null)) {
        const disk = settingsReadFile(fp).settings || {};
        if (typeof disk.defaultThinkingLevel === "string" && disk.defaultThinkingLevel.trim()) rawDefault = disk.defaultThinkingLevel;
        if (disk.modelThinkingLevels && typeof disk.modelThinkingLevels === "object" && !Array.isArray(disk.modelThinkingLevels)) {
          rawMap = disk.modelThinkingLevels;
        }
      }
    }
  } catch {}
  const out: { defaultThinkingLevel?: string; modelThinkingLevels?: Record<string, string> } = {};
  if (typeof rawDefault === "string" && rawDefault.trim()) out.defaultThinkingLevel = rawDefault.trim();
  if (rawMap && typeof rawMap === "object" && !Array.isArray(rawMap)) {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawMap as Record<string, unknown>)) {
      if (typeof k === "string" && k.trim() && typeof v === "string" && v.trim()) {
        clean[k.trim()] = v.trim();
      }
    }
    if (Object.keys(clean).length) out.modelThinkingLevels = clean;
  }
  return out;
}

export function bridgeCmdGetModels(bridge: any, args: any = {}) {
  // Official entry point: ctx.modelRegistry (extensions.md: model runtime is owned by host).
  // Verified via probe7: modelRegistry exposes getAll/getAvailable rather than getAvailableModels.
  // Match RPC get_available_models semantics: try getAll first, then getAvailable; fall back to reading models.json.
  const defaultModel = bridge._defaultModelSetting();
  const thinkingPrefs = readThinkingSettings(bridge);
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  // Most browser requests only need selectable models. Avoid projecting
  // thousands of unrelated built-ins for each tab, room and menu opening.
  const compact = args?.availableOnly === true;
  const base = { ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  let available: any[] | undefined;
  for (const name of ["getAvailable", "getAvailableModels"]) {
    if (typeof mr?.[name] !== "function") continue;
    try {
      const list = mr[name]();
      if (Array.isArray(list)) {
        available = list.filter(Boolean).map(raw => ({ ...toModel(raw), thinkingLevels: availableThinkingLevels(raw) }));
        break;
      }
    } catch {}
  }
  if (compact && available) return { ...base, models: [], available };
  if (typeof mr?.getAll === "function") {
    try {
      const list = mr.getAll();
      if (Array.isArray(list) && list.length) return { ...base, models: list.map(toModel), available: available ?? [] };
    } catch {}
  }
  if (available?.length) return { ...base, models: available, available };
  try {
    const agentDir = settingsAgentDir();
    const modelsPath = path.join(agentDir, "models.json");
    if (!fs.existsSync(modelsPath)) return { models: [], ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
    const raw = safeReadJsonObjectFile(modelsPath, "models.json").data;
    const out = [];
    const providers = (raw && raw.providers) || {};
    for (const [provider, cfg] of Object.entries(providers)) {
      const models = (cfg && cfg.models) || [];
      for (const m of models) out.push(toModel({ provider, ...m }));
    }
    return { models: out, ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  } catch (e) {
    return { models: [], error: "Cannot read models.json. Check its format and permissions.", ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  }
}

/** Official pi tool registry (pi.getAllTools). probe10 verified each item has:
 *  {name, description, parameters(JSON Schema), promptGuidelines[], exposure, sourceInfo}.
 *  Exposed read-only verbatim (parameters passed through for UI form rendering) without internal fields. */
export function bridgeCmdGetAllTools(bridge: any) {
  if (!bridge.pi || typeof bridge.pi.getAllTools !== "function") return { tools: [] };
  try {
    const list = bridge.pi.getAllTools() || [];
    return {
      tools: list.map((t: any) => ({
        name: t.name,
        description: t.description || null,
        parameters: t.parameters ?? null,
        promptGuidelines: Array.isArray(t.promptGuidelines) ? t.promptGuidelines : [],
        exposure: t.exposure ?? null,
        sourceInfo: t.sourceInfo ?? null,
      })),
    };
  } catch (e: any) {
    return { tools: [], error: e.message };
  }
}

/** Provider authentication status (official modelRegistry API, verified in probe10).
 *  **Red line**: status only — never touch secrets via getApiKeyAndHeaders / getApiKeyForProvider. */
/** Branch half of terminal footer `cwd (branch)` (same algorithm as footer's Gh.resolveGitBranchSync):
 *  read .git/HEAD: `ref: refs/heads/X` -> X; short SHA/detached -> detached:true; no repo -> branch:null.
 *  Does not spawn git (works without git installed); walks upward if cwd itself has no .git (extension enhancement). */
export function bridgeCmdGetGitBranch(bridge: any) {
  const out: any = { branch: null, repoRoot: null, detached: false };
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const cwd = String((sm && typeof sm.getCwd === "function" ? sm.getCwd() : null) || bridge.cwd || (bridge.ctx && bridge.ctx.cwd) || process.cwd());
    let dir = cwd;
    for (let depth = 0; depth < 40; depth++) {
      const head = path.join(dir, ".git", "HEAD");
      let txt: string;
      try { txt = fs.readFileSync(head, "utf8"); } catch { const parent = path.dirname(dir); if (parent === dir) break; dir = parent; continue; }
      out.repoRoot = dir.replace(/\\/g, "/");
      const m = /^ref:\s*refs\/heads\/(.+)\s*$/m.exec(txt);
      if (m) { out.branch = m[1].trim(); out.detached = false; }
      else { out.branch = txt.trim().slice(0, 64) || null; out.detached = true; }
      return out;
    }
    return out;
  } catch (e: any) {
    return { branch: null, repoRoot: null, detached: false, error: e?.message ?? String(e) };
  }
}

/** What the model actually sees (ctx.sessionManager.buildSessionProjection): messages + entry<->message map
 *  respecting compaction boundaries, context_edit operations, and active branch.
 *  get_entries is the raw log; this command is the authoritative view of current model context.
 *  Large-session guard: keep the tail 2000 entries/messages + truncated flag. */
export function bridgeCmdGetProjection(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.buildSessionProjection !== "function") {
    return { supported: false, entries: [], messages: [], error: "Local pi SessionManager does not have buildSessionProjection" };
  }
  try {
    const proj: any = sm.buildSessionProjection() || {};
    const entries = Array.isArray(proj.entries) ? proj.entries : [];
    const messages = Array.isArray(proj.messages) ? proj.messages : [];
    // Projected messages may be rewritten/synthesized by context_edit: blockIndex matches get_image only when
    // content is the exact same reference as sourceEntry's raw content. Otherwise annotate sourceEntry only.
    const annotated = entries.map((pe: any) => {
      const sourceEntry = pe && pe.sourceEntry;
      const sourceMessages = Array.isArray(pe && pe.messages) ? pe.messages : [];
      const raw = entryAddressableBlocks(sourceEntry);
      const entryId = sourceEntry && typeof sourceEntry.id === "string" ? sourceEntry.id : "";
      const addressedMessages = raw && entryId
        ? sourceMessages.map((m: any) => (m && m.content === raw ? addressMessageImages(m, entryId) : m))
        : sourceMessages;
      const source = sourceEntry ? addressEntryImages(sourceEntry) : sourceEntry;
      if (source === sourceEntry && addressedMessages.every((m: any, i: number) => m === sourceMessages[i])) return pe;
      return { ...pe, sourceEntry: source, messages: addressedMessages };
    });
    // proj.messages is the flatMap of entries; propagate addressed objects by original reference to preserve pi's order.
    const byMessage = new WeakMap<object, any>();
    for (let i = 0; i < annotated.length; i++) {
      const before = Array.isArray(entries[i] && entries[i].messages) ? entries[i].messages : [];
      const after = Array.isArray(annotated[i] && annotated[i].messages) ? annotated[i].messages : [];
      for (let j = 0; j < before.length; j++) {
        if (before[j] && after[j] && before[j] !== after[j] && typeof before[j] === "object") byMessage.set(before[j], after[j]);
      }
    }
    const flatOriginal = messages.length ? messages : entries.flatMap((e: any) => (Array.isArray(e && e.messages) ? e.messages : []));
    const flat = flatOriginal.map((m: any) => (m && typeof m === "object" && byMessage.has(m) ? byMessage.get(m) : m));
    const MAX = 2000;
    const out: any = { supported: true, counts: { entries: entries.length, messages: flat.length }, entries: [], messages: [] };
    out.entries = annotated.length > MAX ? annotated.slice(-MAX) : annotated;
    out.messages = flat.length > MAX ? flat.slice(-MAX) : flat;
    if (annotated.length > MAX || flat.length > MAX) { out.truncated = true; out.kept = "tail"; }
    out.entries = out.entries.map((e: any) => shrinkDeep(e));
    out.messages = out.messages.map((m: any) => shrinkDeep(m));
    try { out.leafId = typeof sm.getLeafId === "function" ? sm.getLeafId() : null; } catch {}
    return out;
  } catch (e: any) {
    return { supported: false, entries: [], messages: [], error: e?.message ?? String(e) };
  }
}

export function bridgeCmdGetProviderAuth(bridge: any) {
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return { providers: [] };
  const ids = new Set<string>();
  const registered = new Set<string>();
  const regIds = typeof mr.getRegisteredProviderIds === "function" ? mr.getRegisteredProviderIds() || [] : [];
  for (const id of regIds) { const k = String(id); ids.add(k); registered.add(k); }
  let all: any[] = [];
  try { all = mr.getAll() || []; } catch {}
  for (const m of all) if (m && m.provider) ids.add(String(m.provider));
  const providers = [...ids].sort().map((id) => {
    const row: any = { id, registered: registered.has(id), models: 0 };
    for (const m of all) if (m && String(m.provider) === id) row.models++;
    try { if (typeof mr.getProviderDisplayName === "function") row.displayName = mr.getProviderDisplayName(id); } catch {}
    // probe12: getProviderAuthStatus(provider) is authoritative ({configured, source});
    // hasConfiguredAuth(providerId) is unreliable (returned false for authenticated stepfun), so do not use it.
    try { if (typeof mr.getProviderAuthStatus === "function") { const st = mr.getProviderAuthStatus(id); if (st && typeof st === "object") { row.status = st; row.configured = !!st.configured; row.authSource = st.source ?? null; } } } catch {}
    try { if (typeof mr.isUsingOAuth === "function") row.usingOAuth = !!mr.isUsingOAuth(id); } catch {}
    try { if (typeof mr.isUsingSubscription === "function") row.usingSubscription = !!mr.isUsingSubscription(id); } catch {}
    return row;
  });
  return { providers };
}

export async function bridge_RefreshModelRegistry(bridge: any): Promise<{ refreshed: boolean; restartRequired: boolean; refreshError?: string }> {
  const mr: any = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return { refreshed: false, restartRequired: true };
  try { mr.runtime?.authStorage?.reload?.(); } catch {}
  try {
    const piPkg = require("@earendil-works/pi-coding-agent");
    if (piPkg && typeof piPkg.clearApiKeyCache === "function") piPkg.clearApiKeyCache();
  } catch {}
  if (typeof mr.refresh === "function") {
    try {
      // Editing a local profile does not authorize refreshing remote catalogs.
      const res = await mr.refresh({ allowNetwork: false });
      if (res?.error || res?.aborted || res?.errors?.size || mr.getError?.()) {
        return { refreshed: false, restartRequired: true, refreshError: "Model configuration needs review on the computer." };
      }
      return { refreshed: true, restartRequired: false };
    } catch {
      // Pi may include paths or configured values in a validation error.
      return { refreshed: false, restartRequired: true, refreshError: "Model configuration needs review on the computer." };
    }
  }
  return { refreshed: false, restartRequired: true };
}

export async function bridgeCmdUpsertModelProvider(bridge: any, args: any) {
  const res = upsertModelProviderConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_model_provider:", res.id, live.refreshed ? "(refreshed)" : "(restartRequired)");
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdDeleteModelProvider(bridge: any, args: any) {
  const res = deleteModelProviderConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("delete_model_provider:", res.id, "deleted=", res.deleted);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdUpsertProviderModel(bridge: any, args: any) {
  const res = upsertProviderModelConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_provider_model:", res.provider + "/" + res.modelId);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdUpsertProviderModels(bridge: any, args: any) {
  const res = upsertProviderModelsConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("upsert_provider_models:", res.provider, "added=" + res.added, "existing=" + res.existing);
  return { ...res, ...live, config: modelsReadConfig() };
}

export async function bridgeCmdFetchProviderModels(_bridge: any, args: any) {
  const res = await fetchProviderModelsConfig(args);
  log("fetch_provider_models:", res.provider, "found=" + res.totalFound, "protocol=" + res.protocol);
  return res;
}

export async function bridgeCmdDeleteProviderModel(bridge: any, args: any) {
  const res = deleteProviderModelConfig(args);
  const live = await bridge._refreshModelRegistry();
  log("delete_provider_model:", res.provider + "/" + res.modelId, "deleted=", res.deleted);
  return { ...res, ...live, config: modelsReadConfig() };
}

/** MCP server list (safe merge of runtime pi.getMcpServers + mcp.json).
 *  **Allowlist projection**: never returns env values, header values, or sensitive URL query/credentials. */
export function bridgeCmdGetMcpServers(bridge: any) {
  let configList: any[] = [];
  try { configList = mcpReadConfigList(); } catch {}
  const configByName = new Map<string, any>();
  for (const c of configList) configByName.set(String(c.name), c);

  const merged: any[] = [];
  const seen = new Set<string>();
  if (bridge.pi && typeof bridge.pi.getMcpServers === "function") {
    try {
      const list = bridge.pi.getMcpServers() || [];
      for (const s of list) {
        const o: any = { keys: s && typeof s === "object" ? Object.keys(s) : [] };
        for (const k of ["name", "id", "transport", "exposure", "enabled", "connected", "status", "toolCount", "error"]) {
          if (s && typeof s === "object" && k in s) {
            const v = s[k];
            o[k] = typeof v === "object" ? JSON.stringify(v).slice(0, 300) : v;
          }
        }
        const keyName = String(o.name || o.id || "");
        const cfg = keyName ? configByName.get(keyName) : undefined;
        if (cfg) {
          seen.add(keyName);
          merged.push({ ...cfg, ...o, editable: true, source: "config" });
        } else {
          merged.push({ ...o, editable: false, source: "runtime" });
        }
      }
    } catch (e: any) {
      if (!configList.length) return { servers: [], error: e.message };
    }
  }
  for (const cfg of configList) {
    if (!seen.has(String(cfg.name))) {
      merged.push({
        ...cfg,
        connected: false,
        status: cfg.enabled === false ? "disabled" : "configured",
      });
    }
  }
  return { servers: merged };
}

export function bridgeCmdUpsertMcpServer(bridge: any, args: any) {
  const res = upsertMcpServerConfig(args);
  log("upsert_mcp_server:", res.name);
  return { ...res, restartRequired: true, reloadHint: "Connection takes effect in a new session or after reloading pi" };
}

export function bridgeCmdToggleMcpServer(bridge: any, args: any) {
  const res = toggleMcpServerConfig(args);
  log("toggle_mcp_server:", res.name, "enabled=", res.enabled);
  return { ...res, restartRequired: true, reloadHint: "Connection status updates in a new session or after reloading pi" };
}

export function bridgeCmdDeleteMcpServer(bridge: any, args: any) {
  const res = deleteMcpServerConfig(args);
  log("delete_mcp_server:", res.name, "deleted=", res.deleted);
  return { ...res, restartRequired: true, reloadHint: "Disconnect and removal take effect in a new session or after reloading pi" };
}

/** Active system prompt (ctx.getSystemPrompt, available on event ctx per probe10).
 *  Truncated at 32 KB + truncated flag; getSystemPromptOptions exists only on some ctx instances. */
export function bridgeCmdGetSystemPrompt(bridge: any) {
  if (!bridge.ctx || typeof bridge.ctx.getSystemPrompt !== "function") return { prompt: null, supported: false };
  try {
    const p = String(bridge.ctx.getSystemPrompt() || "");
    const MAX = 32 * 1024;
    const out: any = { prompt: p.length > MAX ? p.slice(0, MAX) : p, chars: p.length, truncated: p.length > MAX, supported: true };
    try {
      if (typeof (bridge.ctx as any).getSystemPromptOptions === "function") out.options = (bridge.ctx as any).getSystemPromptOptions();
    } catch {}
    return out;
  } catch (e: any) {
    return { prompt: null, supported: false, error: e.message };
  }
}

/** Full fields for a single entry (sm.getEntry / byId) — lets frontend backfill entries truncated by the 12 MB snapshot budget. */
/** Read CLI flags registered by extensions (pi.getFlag(name)). probe11: only flags registered via registerFlag
 *  return values; unregistered names (including built-in pi flags) return undefined, so callers must pass known names. */
export function bridgeCmdGetFlags(bridge: any, args: any) {
  const names: string[] = Array.isArray(args.names) ? args.names.map((x: any) => String(x)) : [];
  const flags: Record<string, any> = {};
  if (bridge.pi && typeof bridge.pi.getFlag === "function") {
    for (const nm of names.slice(0, 50)) flags[nm] = bridge.pi.getFlag(nm) ?? null;
  }
  return { flags };
}

/** Export session as plain text using official serializeConversation(convertToLlm(messages))
 *  (probe11 output: "[User]: ...\n\n[Assistant]: ..."). Replaces unavailable export_html:
 *  returns text directly without touching disk. maxChars defaults to 100 KB, hard-capped at 500 KB. */
export async function bridgeCmdExportSession(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "Unable to read session");
  const messages = extractMessages(sm.getBranch() || []);
  const maxChars = Math.max(1000, Math.min(500000, Number(args.maxChars) || 100000));
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (!pkg || typeof pkg.serializeConversation !== "function" || typeof pkg.convertToLlm !== "function") {
      throw new RemoteError("unsupported", "Export function is unavailable");
    }
    const text = String(pkg.serializeConversation(pkg.convertToLlm(messages)) || "");
    return { format: "text", chars: text.length, truncated: text.length > maxChars, text: text.length > maxChars ? text.slice(0, maxChars) : text };
  } catch (e: any) {
    throw new RemoteError("internal", "Export failed: " + e.message);
  }
}

export function bridgeCmdGetEntry(bridge: any, args: any) {
  const id = String(args.entryId || "");
  if (!id) throw new RemoteError("bad_args", "get_entry requires entryId");
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) return { entry: null };
  let e: any = null;
  try { e = typeof sm.getEntry === "function" ? sm.getEntry(id) : null; } catch {}
  if (!e && sm.byId && typeof sm.byId.get === "function") { try { e = sm.byId.get(id); } catch {} }
  if (!e) throw new RemoteError("not_found", "Entry not found: " + id);
  return { entry: shrinkEntryDeep(e) };
}

/** LabelEntry list (sm.labelsById / labelTimestampsById). */
/** Model routing state (virtual-models.md): selected = latest model_change entry;
 *  lastDispatched = physical model actually used by the latest assistant message. Derived from session entries. */
export function bridgeCmdGetRouting(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  let selected: any = null;
  for (const e of entries) {
    if (e && e.type === "model_change") {
      selected = { provider: e.provider ?? null, modelId: e.modelId ?? null, at: e.timestamp ?? null };
    }
  }
  let lastDispatched: any = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e: any = entries[i];
    if (e && e.type === "message" && e.message && e.message.role === "assistant") {
      lastDispatched = { provider: e.message.provider ?? null, model: e.message.model ?? null, responseModel: e.message.responseModel ?? null, at: e.message.timestamp ?? null };
      break;
    }
  }
  const cur: any = bridge.ctx ? bridge.ctx.model : null;
  return { selected, lastDispatched, current: cur ? { provider: cur.provider ?? null, modelId: cur.modelId || cur.id || null } : null };
}

export function bridgeCmdGetLabels(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) return { labels: [] };
  const out: any[] = [];
  try {
    // probe11: labelsById / labelTimestampsById are Maps (not plain objects)
    const map: any = sm.labelsById instanceof Map ? sm.labelsById : new Map(Object.entries(sm.labelsById || {}));
    const ts: any = sm.labelTimestampsById instanceof Map ? sm.labelTimestampsById : new Map(Object.entries(sm.labelTimestampsById || {}));
    for (const [id, label] of map) {
      out.push({ targetId: id, label: label == null ? null : String(label), at: ts.get(id) ?? null });
    }
  } catch {}
  return { labels: out };
}

/** Session tree child exploration (sm.getChildren). Omitting parentId queries the root layer (probe confirmed array return). */
export function bridgeCmdGetChildren(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getChildren !== "function") return { children: [], leafId, parentId: null };
  const parentId = args.parentId ? String(args.parentId) : null;
  const children = bridge.safeRead(() => sm.getChildren(parentId || undefined) || [], []);
  return { children, leafId, parentId };
}

/** Scoped models (ctx.scopedModels from --models / /scoped-models).
 *  Array on event ctx; empty array means no scope restriction (all models available). */
export function bridgeCmdGetScopedModels(bridge: any) {
  const sc: any = bridge.ctx ? (bridge.ctx as any).scopedModels : null;
  if (!Array.isArray(sc)) return { scoped: false, models: [] };
  return { scoped: sc.length > 0, models: sc.map((m: any) => toModel(m)) };
}

/** Delete a session file (no built-in pi command; session-format.md §Deleting Sessions deletes .jsonl).
 *  Security: path jail + **forbid deleting the active session**. Moves to trash when available like pi, returning method for UI messaging. */
export function bridgeCmdDeleteSession(bridge: any, args: any) {
  const p = bridge.jailSessionPath(String(args.sessionPath || ""));
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const cur = bridge.safeRead(() => (sm && sm.getSessionFile ? String(sm.getSessionFile()).replace(/\\/g, "/") : null), null);
  if (samePath(p, cur, bridge.platform)) throw new RemoteError("bad_args", "Cannot delete the current session (switch away first)");
  const removedId = readSessionHeaderLine(p, "Delete").id;
  const active = bridge.safeRead(() => sm?.getSessionId?.(), null);
  if (removedId === active) throw new RemoteError("session_running", "Session is running and can’t be deleted");
  if (args.sessionId && args.sessionId !== removedId) throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  const res = deleteLikePi(p, bridge.platform, process.env, args.requireTrash === true);
  if (!res.ok) throw new RemoteError("internal", res.error || "Delete failed");
  log("Deleted session file:", p, "method:", res.method);
  if (removedId) bridge.enqueueManifest({ removed: [removedId] });
  return { ok: true, deleted: p.replace(/\\/g, "/"), sessionId: removedId, method: res.method };
}

export function bridgeCmdGetSettings(bridge: any) {
  const piRemoteCfg = effectivePiRemoteSettings();
  const piRemote = {
    ...piRemoteCfg,
    idleKillAt: bridge && typeof bridge.idleKillAt === "number" ? bridge.idleKillAt : null,
    managed: isIdleKillManaged(bridge),
  };
  if (!bridge.pi || typeof bridge.pi.getSettings !== "function") return { settings: { piRemote } };
  try {
    const settings = bridge.pi.getSettings() || {};
    const redact = redactDeep(settings);
    return { settings: { ...redact, piRemote } };
  } catch (e: any) {
    return { settings: { piRemote }, error: e.message };
  }
}

/** settings_set (additive): writes allowlisted fields to global agentDir settings.json only.
 *  pi-native fields are not hot-reloaded (restartRequired:true); piRemote.* fields apply live without restart. */
export function bridgeCmdSettingsSet(bridge: any, args: any) {
  const patch = settingsPatchFromArgs(args);
  const filePath = settingsFilePath();
  const result = settingsWritePatch(filePath, patch);
  const appliedKeys = Object.keys(result.applied);
  const onlyPiRemote = appliedKeys.length > 0 && appliedKeys.every((k) => k.startsWith("piRemote."));
  if (appliedKeys.some((k) => k.startsWith("piRemote.idleTimeoutMinutes"))) {
    bridgeApplyIdleTimeout(bridge);
  }
  if (typeof result.applied.defaultProvider === "string" && typeof result.applied.defaultModel === "string") {
    const p = result.applied.defaultProvider.trim();
    const m = result.applied.defaultModel.trim();
    if (p && m) bridge._writtenDefaultModel = { provider: p, id: m };
  }
  // Log field names only, never values
  log("settings_set wrote allowlisted settings:", appliedKeys.join(",") || "(none)");
  return {
    ok: true,
    applied: result.applied,
    restartRequired: !onlyPiRemote,
    restartReason: onlyPiRemote
      ? "pi-remote settings applied immediately; idle timeout rescheduled and launcher applies to newly opened sessions"
      : "Running pi reads settings from memory (SettingsManager cache); writing settings.json does not hot-reload",
    reloadHint: onlyPiRemote
      ? "No restart required."
      : "Takes effect after restarting pi. Running /reload in the local TUI reloads settings and extensions, but startup settings (theme, TUI mode, etc.) still require a restart.",
  };
}

/** Remote bash cwd must reside inside the session directory or a registered project (trailing slashes ignored; case-insensitive on Windows/macOS; subdirectories allowed).
 *  On POSIX compare realpaths so symlinks inside a project cannot escape. */
export function bridgeBashCwdAllowed(bridge: any, want: any): boolean {
  const platform = bridge.platform;
  const norm = (p: any) => {
    let s = String(p == null ? "" : p).replace(/\\/g, "/").replace(/\/+$/, "");
    if (!s) return "";
    try {
      s = realDir(s, platform).replace(/\\/g, "/").replace(/\/+$/, "");
    } catch {}
    return caseInsensitivePaths(platform) ? s.toLowerCase() : s;
  };
  const target = norm(want);
  if (!target) return false;
  for (const dir of manifestProjectDirs(bridge.cwd, process.env, platform)) {
    const base = norm(dir);
    if (target === base || target.startsWith(base + "/")) return true;
  }
  return false;
}

export async function bridgeCmdBash(bridge: any, args: any) {
  // Remote bash is off by default (secure default): the host must explicitly set
  // PI_REMOTE_ALLOW_BASH=1/true/on/yes; PI_REMOTE_DISABLE_SHELL=1 always disables it.
  const allowBashRaw = String(process.env.PI_REMOTE_ALLOW_BASH || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || !/^(1|true|on|yes)$/i.test(allowBashRaw)) {
    throw new RemoteError("unsupported", "Remote bash is off by default (to enable it, set PI_REMOTE_ALLOW_BASH=1 on this host and restart pi; PI_REMOTE_DISABLE_SHELL=1 disables it entirely)");
  }
  if (!args.command) throw new RemoteError("bad_args", "bash requires command");
  if (!bridge.pi || typeof bridge.pi.exec !== "function") throw new RemoteError("unsupported", "Current pi does not support exec");
  // Official signature pi.exec(file, args[], options) (examples/extensions/inline-bash.ts).
  // Windows usually lacks bash on PATH (verified in probe8), so use ComSpec.
  // Reject oversized commands outright rather than executing a truncated command.
  const cmd = String(args.command);
  if (cmd.length > BASH_COMMAND_MAX_CHARS) throw new RemoteError("bad_args", `Command is too long (${cmd.length} chars, limit ${BASH_COMMAND_MAX_CHARS}); not executed`);
  const isWin = process.platform === "win32";
  const file = isWin ? process.env.ComSpec || "cmd.exe" : "bash";
  const argv = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];
  // Timeout: default 30s, overridable via args.timeout (hard cap 120s) so stuck commands can't hold the channel forever
  const timeout = Math.max(1, Math.min(120, Number(args.timeout) || 30)) * 1000;
  // Abort: register AbortController in runningBash for cancellation via abort_bash
  const ac = new AbortController();
  const runId = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  bridge.runningBash.set(runId, ac);
  let r: any;
  try {
    const opts: any = { signal: ac.signal, timeout };
    if (args.cwd) {
      const want = String(args.cwd);
      if (!bridge.bashCwdAllowed(want)) {
        throw new RemoteError("cwd_not_allowed", `bash cwd is out of bounds (must be inside the session directory or a registered project): ${want}`);
      }
      opts.cwd = want;
    }
    r = await bridge.pi.exec(file, argv, opts);
  } finally {
    bridge.runningBash.delete(runId);
  }
  const stdout = r && r.stdout != null ? String(r.stdout) : "";
  const stderr = r && r.stderr != null ? String(r.stderr) : "";
  const output = stdout + stderr;
  const exitCode = r && r.code != null ? r.code : null;
  const cancelled = !!(r && r.killed) || ac.signal.aborted;
  // Official side effect (rpc-commands.md §bash "How bash results reach the LLM"): append output as
  // "Ran `<cmd>`\n```\n<output>\n```" via pi.sendMessage() so the model sees it on the next prompt
  // (skipped when excludeFromContext=true). Keep only the tail to protect context size and frame limits.
  const tail = (s: string, max: number) => (s.length > max ? `...[first ${s.length - max} chars omitted]\n` + s.slice(-max) : s);
  if (args.excludeFromContext !== true) {
    try {
      const body = "Ran `" + cmd + "`\n```\n" + (tail(output, BASH_CONTEXT_MAX_CHARS) || "(no output)") + "\n```";
      const sr: any = bridge.pi.sendMessage({ customType: "remote-bash", content: body, display: true, details: { command: cmd.slice(0, 2000), exitCode, cancelled } });
      if (sr && typeof sr.then === "function") sr.catch((e: any) => log("Failed to persist bash output:", e?.message));
      // When idle, pi writes custom_message directly without emitting message_end to extensions: schedule a sync probe
      bridge.scheduleProbe(200);
    } catch (e: any) {
      log("Failed to persist bash output:", e?.message);
    }
  }
  // Official response shape (rpc-commands.md §bash): truncated=true when output exceeded 1 MB and was tailed
  return {
    result: {
      output: tail(output, BASH_RESULT_MAX_CHARS),
      exitCode,
      cancelled,
      truncated: output.length > BASH_RESULT_MAX_CHARS,
    },
  };
}

/** Official pi RPC abort_bash: cancel running remote bash commands.
 *  Returns {ok:true, aborted:n}. */
export function bridgeCmdAbortBash(bridge: any) {
  let aborted = 0;
  for (const [, ac] of bridge.runningBash) {
    try { ac.abort(); aborted++; } catch {}
  }
  return { ok: true, aborted };
}

/** Safe getter wrapper: returns fallback when a stale runtime throws. */
export function bridgeSafeRead<T>(bridge: any, fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** Cumulative usage/cost/context — matches official pi accounting (session-format.md UsageEntry/
 *  CompactionEntry/BranchSummaryEntry + rpc-commands.md §get_session_stats):
 *   1) any message with usage (assistant + toolResult for nested tool calls)
 *   2) usage entries (cache_warm and other non-message usage, split by kind)
 *   3) compaction / branch_summary entry usage (summary generation cost)
 *   4) contextUsage from official ctx.getContextUsage() (same estimate as compaction threshold and footer) */
export function bridgeBuildUsage(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  const u: any = {
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    usageByKind: {} as Record<string, any>,
    costByModel: {} as Record<string, number>,
  };
  const add = (x: any) => {
    if (!x || typeof x !== "object") return;
    u.tokens.input += Number(x.input) || 0;
    u.tokens.output += Number(x.output) || 0;
    u.tokens.cacheRead += Number(x.cacheRead) || 0;
    u.tokens.cacheWrite += Number(x.cacheWrite) || 0;
    u.tokens.total += Number(x.totalTokens) || 0;
    u.cost += Number((x.cost && x.cost.total) || 0) || 0;
  };
  const byKind = (kind: any, x: any) => {
    const k = String(kind || "unknown");
    const slot = u.usageByKind[k] || (u.usageByKind[k] = { count: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 });
    slot.count += 1;
    slot.tokens.input += Number(x.input) || 0;
    slot.tokens.output += Number(x.output) || 0;
    slot.tokens.cacheRead += Number(x.cacheRead) || 0;
    slot.tokens.cacheWrite += Number(x.cacheWrite) || 0;
    slot.tokens.total += Number(x.totalTokens) || 0;
    slot.cost += Number((x.cost && x.cost.total) || 0) || 0;
  };
  const byModel = (provider: any, model: any, x: any) => {
    const key = String(provider || "?") + "/" + String(model || "?");
    u.costByModel[key] = (u.costByModel[key] || 0) + (Number((x && x.cost && x.cost.total) || 0) || 0);
  };
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message) {
      const m = e.message;
      if (m.usage) { add(m.usage); byModel(m.provider || e.provider, m.model, m.usage); }
    } else if (e.type === "usage" && e.usage) {
      add(e.usage); byKind(e.kind, e.usage); byModel(e.provider, e.model, e.usage);
    } else if ((e.type === "compaction" || e.type === "branch_summary") && e.usage) {
      add(e.usage); byKind(e.type, e.usage);
    }
  }
  if (bridge.ctx && typeof bridge.ctx.getContextUsage === "function") {
    try { const cu = bridge.ctx.getContextUsage(); if (cu) u.contextUsage = cu; } catch {}
  }
  return u;
}

/** Push live usage frame (server version of terminal footer: cumulative tokens/cost/cache/context).
 *  Dedupe: skip sending when payload matches the previous emit (e.g. agent_settled right after message_end). */
export function bridgePushUsage(bridge: any, _reason?: string) {
  if (!bridge.roomId) return;
  // Usage frames are business traffic: nothing leaves before
  // auth_result ok (onAuthSuccess re-pushes with a cleared dedupe
  // payload, so the current totals still go out right after auth).
  if (!bridge.authed) return;
  // A message_end is waiting for its image address: defer usage until after that frame flushes to preserve order.
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.afterUsage = true;
    return;
  }
  try {
    const usage = bridge.buildUsage();
    const payload = JSON.stringify(usage);
    if (payload === bridge._lastUsagePayload) return;
    // Do not record payload if send failed (offline/backpressure), otherwise the change would be lost forever
    if (bridge.send({ type: "usage", room: bridge.roomId, usage })) bridge._lastUsagePayload = payload;
  } catch (e: any) {
    log("Usage push failed:", e?.message);
  }
}

export function bridgeCmdGetSessionStats(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getEntries === "function" ? sm.getEntries() || [] : [];
  const st: any = {
    sessionFile: sm && sm.sessionFile ? sm.sessionFile : null,
    sessionId: sm && sm.sessionId ? sm.sessionId : null,
    userMessages: 0, assistantMessages: 0, toolCalls: 0, toolResults: 0, totalMessages: 0,
  };
  for (const e of entries) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message) {
      const m = e.message;
      st.totalMessages++;
      if (m.role === "user") st.userMessages++;
      else if (m.role === "assistant") {
        st.assistantMessages++;
        if (Array.isArray(m.content)) for (const b of m.content) if (b && b.type === "toolCall") st.toolCalls++;
      } else if (m.role === "toolResult") st.toolResults++;
    }
  }
  // Usage/cost/context/breakdowns match the live usage_state frame (buildUsage)
  Object.assign(st, bridge.buildUsage());
  return st;
}

/** Current session cwd: prefer sessionManager (getCwd / cwd), then bindSession's recorded value.
 *  **Never fall back to process.cwd()**: that may be pi's launch directory rather than the session directory. */
export function bridgeSessionCwd(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getCwd === "function") {
      const cwd = sm.getCwd();
      if (cwd) return String(cwd);
    }
  } catch {}
  if (bridge.cwd) return String(bridge.cwd);
  try {
    if (bridge.ctx && bridge.ctx.cwd) return String(bridge.ctx.cwd);
  } catch {}
  return null;
}

/** get_file: read only regular files within the current session cwd; report protocol codes for escapes, binaries, and oversized images. */
export function bridgeCmdGetFile(bridge: any, args: any) {
  return readFileInRoot(bridge.sessionCwd(), args && args.path, bridge.platform);
}

/** Content blocks for an entry in the current session (live entries addressable via getEntry/byId only). */
export function bridgeEntryContentBlocks(bridge: any, entryId: string): { entry: any; blocks: any[] } {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "Unable to read session entry");
  let entry: any = null;
  try { entry = typeof sm.getEntry === "function" ? sm.getEntry(entryId) : null; } catch {}
  if (!entry && sm.byId && typeof sm.byId.get === "function") {
    try { entry = sm.byId.get(entryId); } catch {}
  }
  if (!entry) throw new RemoteError("not_found", "Entry not found: " + entryId);
  // Session entry images live in message.content; some paths attach entry.content directly.
  // Refuse to guess if there is no array.
  const blocks = entry.type === "message" && entry.message && Array.isArray(entry.message.content)
    ? entry.message.content
    : Array.isArray(entry.content) ? entry.content : null;
  if (!blocks) throw new RemoteError("not_found", "Entry has no content blocks addressable by blockIndex: " + entryId);
  return { entry, blocks };
}

/** get_image: read original image by entryId + blockIndex, bypassing projectEvent/shrinkDeep image degradation.
 *  If over the single-frame image cap, return a placeholder with compressed:true; error with protocol codes for bad index/entry/type. */
export function bridgeCmdGetImage(bridge: any, args: any) {
  const entryId = args && typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (!entryId) throw new RemoteError("bad_args", "get_image requires entryId");
  const rawIndex = args && args.blockIndex;
  const blockIndex = typeof rawIndex === "number"
    ? rawIndex
    : typeof rawIndex === "string" && rawIndex.trim() !== "" ? Number(rawIndex) : NaN;
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    throw new RemoteError("bad_args", "get_image requires a non-negative integer blockIndex");
  }
  const { blocks } = bridge.entryContentBlocks(entryId);
  if (blockIndex >= blocks.length) {
    throw new RemoteError("not_found", "Content block not found: blockIndex=" + blockIndex + " (" + blocks.length + " total)");
  }
  const block = blocks[blockIndex];
  if (!block || typeof block !== "object" || block.type !== "image") {
    throw new RemoteError("bad_args", "Content block " + blockIndex + " is not an image");
  }
  if (typeof block.data !== "string" || !block.data) {
    throw new RemoteError("not_found", "This image block has no readable base64 data");
  }
  const mimeType = typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image/png";
  const bytes = Math.floor((block.data.length * 3) / 4);
  if (block.data.length > IMAGE_RETURN_MAX_CHARS) {
    return {
      entryId,
      blockIndex,
      mimeType,
      bytes,
      data: "",
      omitted: true,
      omittedBytes: bytes,
      compressed: true,
    };
  }
  return { entryId, blockIndex, mimeType, bytes, data: block.data, compressed: false };
}

/** get_host_diag: one-screen diagnostics. Executes no external commands; reads pi version from package.json and log from the extension's own file. */
export function bridgeCmdGetHostDiag(bridge: any) {
  const attach = attachDiagState();
  // Use Bridge's actual window check (tests can replace gateOpen; matches attachDiagState in production)
  try { attach.active = bridge.gateOpen(); } catch {}
  return {
    piVersion: currentPiVersion(),
    nodeVersion: process.version,
    platform: platformId(process.platform),
    arch: process.arch,
    extensionVersion: EXT_VERSION,
    attach,
    // Dialog tap health: self-check fallback to signal mode is visible here (design doc part 1 section 1)
    tap: { state: bridge.tapState, captures: bridge.tapCaptures, missed: bridge.tapMissed, open: bridge.tapOpenDialogs.size },
    // D-5: dialog seal-key health, persistent until the key material
    // is fixed. Metadata only (account / slot / decoded byte length
    // and counters) -- key values never appear here.
    seal: {
      dialogKey: bridge.sealKeyFileInvalid() ? "invalid" : "ok",
      invalid: bridge.sealKeyFileInvalid() ? bridge.deviceKey.invalidContentKeys : [],
      fault: bridge.sealKeyFault ? redactDiagText(bridge.sealKeyFault).slice(0, 500) : null,
      failures: bridge.sealFailures,
      lastError: bridge.sealLastError ? redactDiagText(bridge.sealLastError).slice(0, 500) : null,
    },
    recentErrors: diagRecentErrors.map((e) => (e.code ? { at: e.at, message: e.message, code: e.code } : { at: e.at, message: e.message })),
    logTail: readLogTail(),
  };
}
