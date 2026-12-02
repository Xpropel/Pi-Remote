import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { EXT_VERSION, IMAGE_RETURN_MAX_CHARS, IMMEDIATE_COMMANDS, RPC_ALIAS, RPC_UNSUPPORTED, RemoteError, platformId, remoteErrorCode } from "./constants";
import { attachDiagState, caseInsensitivePaths, currentPiVersion, deleteLikePi, diagRecentErrors, log, readFileInRoot, readLogTail, realDir, recordDiagError, samePath } from "./diag";
import { BASH_COMMAND_MAX_CHARS, BASH_CONTEXT_MAX_CHARS, BASH_RESULT_MAX_CHARS, addressEntryImages, addressMessageImages, availableThinkingLevels, entryAddressableBlocks, extractMessages, mirrorMessages, redactDeep, shrinkDeep, shrinkEntryDeep, toModel } from "./event-projection";
import { manifestProjectDirs, sessionIdFromFile } from "./session-files";
import { deleteMcpServerConfig, deleteModelProviderConfig, deleteProviderModelConfig, fetchProviderModelsConfig, mcpReadConfigList, modelsReadConfig, settingsFilePath, settingsPatchFromArgs, settingsReadFile, settingsWritePatch, toggleMcpServerConfig, upsertMcpServerConfig, upsertModelProviderConfig, upsertProviderModelConfig, upsertProviderModelsConfig } from "./config-bridge";

/* ---------- 远程命令：只读命令立即执行，其余串行；超时以 relay 下发的 timeoutMs 为准 ---------- */
export function bridgeRunCommand(bridge: any, msg: any) {
  const id = msg.id;
  const room = msg.room ? String(msg.room) : bridge.roomId;
  const command = String(msg.command || "");
  const args = msg.args && typeof msg.args === "object" ? msg.args : {};
  // 会话切换窗口内发往旧房间的命令：在新会话上执行会改错对象
  if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
    bridge.sendResult(room, id, false, null, "目标会话已切换（当前会话 " + bridge.roomId + "），命令未执行", "session_switched");
    return;
  }
  // 比 relay 的 waiter 早 1.5s 收尾：本机先报"超时"，viewer 拿到的是明确原因而不是 relay 的笼统超时
  const budget = Number(msg.timeoutMs) > 0 ? Math.max(1000, Number(msg.timeoutMs) - 1500) : 60000;
  const deadline = Date.now() + budget;
  // 返回两个 Promise：reply 是「回包时机」（带超时竞速，viewer 按它拿结果）；
  // settled 是「底层命令真正结束」（executeCommand 本体 settle，超时不算结束）。
  // 两者必须分开：远程 bash 自身硬顶 120s、通道预算只有约 58.5s，超时回包时命令本体还在跑，
  // 串行队列若按 reply 放行，后续写命令会和它交错执行（副作用层面的串行被击穿）。
  const run = (queued: boolean): { reply: Promise<any>; settled: Promise<any> } => {
    const left = deadline - Date.now();
    // 未执行就出局的分支：reply 照常拒绝（回包口径不变），settled 吞掉拒绝——
    // 它只供队列判放行，绝不能把上一条的错误传染给下一条命令
    const rejectBoth = (e: RemoteError) => {
      const r = Promise.reject(e);
      return { reply: r, settled: r.then(() => undefined, () => undefined) };
    };
    if (left <= 0) {
      return rejectBoth(new RemoteError("queue_timeout", "排队超时：前面的命令占用太久，" + command + " 未执行"));
    }
    // 入队时还在原会话，轮到它执行时可能已经切走：在新会话上执行会改错对象，结果还回给旧房间的观众
    if (msg.room && bridge.roomId && String(msg.room) !== bridge.roomId) {
      return rejectBoth(new RemoteError("session_switched", "目标会话已切换（当前会话 " + bridge.roomId + "），命令未执行"));
    }
    const exec = Promise.resolve().then(() => bridge.executeCommand(command, args));
    const reply = bridge.withTimeout(exec, left, command);
    if (queued) {
      reply.catch((e: any) => {
        if (remoteErrorCode(e) === "timeout") {
          log("命令", command, "回包已超时，但本体仍在后台执行；串行队列等它真正结束才放行下一条");
        }
      });
    }
    // 队列只借它判「能不能放行下一条」，结果本身已由 reply 处理：两个方向都吞掉，防未处理拒绝
    const settled = exec.then(() => undefined, () => undefined);
    return { reply, settled };
  };
  let p: Promise<any>;
  if (IMMEDIATE_COMMANDS.has(RPC_ALIAS[command] || command)) p = run(false).reply;
  else {
    const chained = bridge.cmdQueue.then(() => run(true));
    p = chained.then((x) => x.reply);
    // 队列推进看 settled（本体结束），不看 reply（回包时机）；run 本身抛错时队列照常往下走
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
    : { type: "command_result", room, id, ok: false, error: error || "执行失败", code: code || "internal" };
  // 诊断环接入命令失败点：带协议码，get_host_diag 能直接看到最近失败原因
  if (!ok) recordDiagError(frame.error, frame.code);
  // 失败回包同样是关键帧：背压时丢掉它，viewer 只能干等超时
  bridge.send(frame, { essential: true });
}

/** Promise 超时兜底：单条命令卡死不能拖死整条命令通道（定时器随结果清掉，不留悬挂句柄） */
export function bridgeWithTimeout<T>(bridge: any, p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: any = null;
  return Promise.race([
    p,
    new Promise<T>((_r, rej) => {
      timer = setTimeout(() => rej(new RemoteError("timeout", what + " 超时（" + Math.round(ms / 1000) + "s）")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * TUI 通知区展示远程消息（ctx.ui.notify）。pi 的 TUI 会把 steer 入队的消息
 * 临时显示在输入框区域、用户一打字就被覆盖——通知区是独立常驻区域，不受影响。
 * 无 UI 的模式（RPC/print）自动跳过。
 */
/** ================= 远程命令执行器（pi 能力接口） ================= */
/** 命令面与 pi 官方 RPC（docs/rpc-commands.md，共 33 个命令）对齐：
 *  - 旧名经 RPC_ALIAS 解析成官方名（get_models→get_available_models 等）
 *  - pi 有进程内接口的逐个直连；没有的（RPC_UNSUPPORTED）明确报错，不自作聪明实现
 *  - 另有 8 个扩展自有命令（pi 的 RPC 面没有、但扩展面有真实接口）：
 *    get_settings / settings_set / get_active_tools / set_active_tools / get_context_usage /
 *    regenerate / list_sessions / navigate_tree
 *    （settings_set 是白名单文件写，运行中进程不热更新：见 DOC/76-settings-write-bridge.md） */
export async function bridgeExecuteCommand(bridge: any, command: string, args: any): Promise<any> {
  const name = RPC_ALIAS[command] || command;
  if (RPC_UNSUPPORTED[name]) throw new RemoteError("unsupported", "本模式不支持 " + name + "：" + RPC_UNSUPPORTED[name]);
  switch (name) {
    case "get_state": return bridge.cmdGetState();
    case "get_messages": return bridge.cmdGetMessages(args);
    case "get_entries": return bridge.cmdGetEntries(args);
    case "get_all_tools": return bridge.cmdGetAllTools();
    case "get_available_models": return bridge.cmdGetModels();
    case "set_model":
      if (!args.provider || !args.modelId) throw new RemoteError("bad_args", "set_model 需要 provider 和 modelId");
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
    case "set_thinking_level":
      if (!args.level) throw new RemoteError("bad_args", "set_thinking_level 需要 level");
      await bridge.pi.setThinkingLevel(args.level);
      return { ok: true, level: bridge.pi.getThinkingLevel ? bridge.pi.getThinkingLevel() : args.level };
    case "set_session_name":
      if (args.name === undefined || args.name === null || args.name === "") throw new RemoteError("bad_args", "set_session_name 需要 name");
      await bridge.pi.setSessionName(String(args.name));
      // label 来自 sessionName，relay 只在 room_register 时更新：不重发 room_list 会一直显示旧名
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
      if (!Array.isArray(args.tools)) throw new RemoteError("bad_args", "set_active_tools 需要 tools 数组");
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
      // 忙时拒绝：否则会以 steer 追加，真实再烧一次模型调用（连点防护）
      if (!bridge.isIdleNow()) throw new RemoteError("busy", "会话正忙（模型还在跑），请等当前回合结束再重新生成");
      return bridge.cmdRegenerate(args);
    case "bash": return bridge.cmdBash(args);
    case "delete_session": return bridge.cmdDeleteSession(args);
    // 未载入会话的文件级操作：目标由 sessionPath 指定，不要求活动房间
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
      throw new RemoteError("unknown_command", "未知命令：" + name + "（可用命令见 readyUI/data-interface.md）");
  }
}

export function bridgeCmdGetState(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const model = bridge.ctx ? bridge.ctx.model : null;
  const thinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
  const idle = bridge.ctx && typeof bridge.ctx.isIdle === "function" ? bridge.ctx.isIdle() : !bridge.busy;
  // messageCount / pendingMessageCount：官方 get_state 字段（rpc-commands.md §get_state）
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
    // 官方 Model 对象（+ modelId 别名）；扩展侧另留 busy/online/isIdle
    model: toModel(model),
    thinkingLevel: thinking,
    // —— 官方 get_state 字段（rpc-commands.md §get_state）：运行形态 + 队列/压缩开关 ——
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

/** 读一个设置项（点号路径）；pi.getSettings() 未物化该键时用文档默认值兜底
 *  （rpc-commands.md：steering/followUp 默认 one-at-a-time；settings.md：自动压缩默认开）。 */
export function bridge_SettingOr(bridge: any, path: string, dflt: any): any {
  try {
    const s: any = bridge.pi && typeof bridge.pi.getSettings === "function" ? bridge.pi.getSettings() || {} : {};
    const v = path.split(".").reduce((o: any, k) => (o && typeof o === "object" ? o[k] : undefined), s);
    return v === undefined || v === null ? dflt : v;
  } catch {
    return dflt;
  }
}

/** 手动压缩。ctx.compact 是 fire-and-forget（返回 void），结果只经 onComplete/onError 回调给出；
 *  官方参数名是 customInstructions（旧名 instructions 兼容）。
 *  压缩只在分支末尾追加 compaction 条目，镜像补一条 compactionSummary 即可（compaction_end 也会触发同步）。 */
export async function bridgeCmdCompact(bridge: any, args: any) {
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "会话正忙（模型还在跑），压缩易失败，请等它闲了再试");
  if (!bridge.ctx || typeof bridge.ctx.compact !== "function") throw new RemoteError("unsupported", "当前上下文不支持 compact");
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
  // 官方 compact 结果：{summary, firstKeptEntryId, tokensBefore, estimatedTokensAfter?, details?}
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

/** 条目原始流水。可带 since（官方游标）与 limit（只取末尾 N 条）；图片照例降级——
 *  一张原图 base64 就能让整包超过单帧上限 */
export function bridgeCmdGetEntries(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getEntries !== "function") return { entries: [], leafId };
  const all = sm.getEntries() || [];
  let list = all;
  // 官方游标语义（rpc-commands.md §get_entries）：since 命中只返回其后条目，未命中报错
  if (args && args.since) {
    const i = all.findIndex((e: any) => e && e.id === String(args.since));
    if (i < 0) throw new RemoteError("bad_args", "since 不是有效的 entry id（先全量 get_entries 或用 get_tree 的节点 id）");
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

export function bridgeCmdGetModels(bridge: any) {
  // 官方入口：ctx.modelRegistry（extensions.md：model runtime 由 host 拥有）。
  // 方法名以实测为准（probe7）：modelRegistry 上没有 getAvailableModels，可用的是 getAll/getAvailable。
  // 顺序对齐 RPC get_available_models 的语义：先 getAll 全量，再 getAvailable；都不可用才回退读 models.json。
  const defaultModel = bridge._defaultModelSetting();
  const thinkingPrefs = readThinkingSettings(bridge);
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  for (const fn of ["getAll", "getAvailable", "getAvailableModels"]) {
    if (mr && typeof mr[fn] === "function") {
      try {
        const list = mr[fn]();
        if (Array.isArray(list) && list.length) {
          return {
            ...(defaultModel ? { defaultModel } : {}),
            ...thinkingPrefs,
            models: list.map(toModel),
          // available = 认证可用（getAvailable）——告诉前端哪些真能切（[探针 probe12]：
          // setModel 对未认证模型返回 false，pi 自己的 /model 也不会列出来）
          available: (() => {
            try {
              if (mr && typeof mr.getAvailable === "function") {
                // Model picker addition: attach per-model thinkingLevels,
                // computed from the RAW registry model. toModel() does not
                // forward thinkingLevelMap/thinkingLevels, so computing
                // after projection would silently degrade every entry to
                // the map-less fallback. The full `models` list above stays
                // untouched (frame size).
                return (mr.getAvailable() || []).map((rawModel: any) => {
                  const projected = toModel(rawModel);
                  if (projected) projected.thinkingLevels = availableThinkingLevels(rawModel);
                  return projected;
                });
              }
            } catch {}
            return [];
          })(),
          };
        }
      } catch {}
    }
  }
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
    const modelsPath = path.join(agentDir, "models.json");
    if (!fs.existsSync(modelsPath)) return { models: [], ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
    const raw = JSON.parse(fs.readFileSync(modelsPath, "utf8"));
    const out = [];
    const providers = (raw && raw.providers) || {};
    for (const [provider, cfg] of Object.entries(providers)) {
      const models = (cfg && cfg.models) || [];
      for (const m of models) out.push(toModel({ provider, ...m }));
    }
    return { models: out, ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  } catch (e) {
    return { models: [], error: e.message, ...(defaultModel ? { defaultModel } : {}), ...thinkingPrefs };
  }
}

/** pi 官方工具注册表（pi.getAllTools）。[探针 probe10] 实测每项字段：
 *  {name, description, parameters(JSON Schema), promptGuidelines[], exposure, sourceInfo}。
 *  只读直出（parameters 原样给，前端可渲染参数表单）；不掺内部字段。 */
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

/** 各 provider 认证状态（modelRegistry 官方方法族，[探针 probe10] 实证存在）。
 *  **红线**：只回状态——绝不经 getApiKeyAndHeaders / getApiKeyForProvider 碰密钥。 */
/** 终端 footer `cwd (branch)` 的 branch 半边（[源码] footer 的 Gh.resolveGitBranchSync 同源算法）：
 *  读 .git/HEAD：`ref: refs/heads/X` → X；短 SHA/detached → detached:true；无 repo → branch:null。
 *  不 spawn git（git 没装也能显示）；cwd 本级读不到时逐级上找（pi 只读本级，上找是扩展增强）。 */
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

/** 模型实际所见（ctx.sessionManager.buildSessionProjection）：compaction 边界、
 *  context_edit 应用后、分支相对口径下的 messages + entry↔message 映射。
 *  get_entries 是原始流水，本命令是"模型此刻看到的上下文"权威视图。
 *  大会话保护：entries/messages 各截尾 2000 条 + truncated 标记。 */
export function bridgeCmdGetProjection(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.buildSessionProjection !== "function") {
    return { supported: false, entries: [], messages: [], error: "本机 pi 的 SessionManager 没有 buildSessionProjection" };
  }
  try {
    const proj: any = sm.buildSessionProjection() || {};
    const entries = Array.isArray(proj.entries) ? proj.entries : [];
    const messages = Array.isArray(proj.messages) ? proj.messages : [];
    // 投影消息可能是 context_edit 改写/合成的：只有 content 与 sourceEntry 原始 content 是同一引用时，
    // 它的 blockIndex 才等于 get_image 的下标。其余情况只给 sourceEntry 补地址，不碰投影消息。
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
    // proj.messages 是 entries 的 flatMap；按原消息引用把地址字段带到扁平列表，保持与 pi 同一顺序。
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
    // [探针 probe12]：getProviderAuthStatus(provider) 才是权威（{configured, source}）；
    // hasConfiguredAuth(providerId) 语义不可靠（stepfun 已认证却返 false），弃用。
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
      const res = await mr.refresh();
      const err = res && typeof res === "object" && (res as any).error ? String((res as any).error) : undefined;
      return { refreshed: true, restartRequired: false, ...(err ? { refreshError: err } : {}) };
    } catch (e: any) {
      return { refreshed: false, restartRequired: true, refreshError: e?.message || String(e) };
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

/** MCP 服务器清单（运行时 pi.getMcpServers + mcp.json 安全合并）。
 *  **白名单投影**：绝不返回 env 值、headers 值或 URL 中的敏感 query/凭据。 */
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
  return { ...res, restartRequired: true, reloadHint: "新会话或重载 pi 后连接生效" };
}

export function bridgeCmdToggleMcpServer(bridge: any, args: any) {
  const res = toggleMcpServerConfig(args);
  log("toggle_mcp_server:", res.name, "enabled=", res.enabled);
  return { ...res, restartRequired: true, reloadHint: "新会话或重载 pi 后连接状态更新" };
}

export function bridgeCmdDeleteMcpServer(bridge: any, args: any) {
  const res = deleteMcpServerConfig(args);
  log("delete_mcp_server:", res.name, "deleted=", res.deleted);
  return { ...res, restartRequired: true, reloadHint: "新会话或重载 pi 后断开移除" };
}

/** 当前生效的系统提示词（ctx.getSystemPrompt，[探针 probe10] 事件 ctx 可用）。
 *  32KB 截断 + truncated 标记；getSystemPromptOptions 仅在部分 ctx 上存在（[探针] 事件 ctx 
 *  上不是函数）——存在才回 options 字段。 */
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

/** 单条目全字段（sm.getEntry / byId）——快照触及 12MB 预算被截断后，前端按 id 补洞用。 */
/** 读扩展注册的 CLI flag（pi.getFlag(name)）。[探针 probe11]：只有 registerFlag
 *  注册的 flag 有值；未注册的名字（含 pi 内置 CLI flag）一律 undefined——因此本命令
 *  只能按前端已知的扩展 flag 名查询，没有"列全部 flag"的接口。 */
export function bridgeCmdGetFlags(bridge: any, args: any) {
  const names: string[] = Array.isArray(args.names) ? args.names.map((x: any) => String(x)) : [];
  const flags: Record<string, any> = {};
  if (bridge.pi && typeof bridge.pi.getFlag === "function") {
    for (const nm of names.slice(0, 50)) flags[nm] = bridge.pi.getFlag(nm) ?? null;
  }
  return { flags };
}

/** 导出会话为纯文本：官方包函数 serializeConversation(convertToLlm(messages))
 *  （[探针 probe11] 输出 "[User]: …\n\n[Assistant]: …" 形态）。弥补 export_html
 *  不可用：直接回传文本、不落盘（无路径监狱问题）。maxChars 默认 100KB、硬顶 500KB。 */
export async function bridgeCmdExportSession(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "无法读取会话");
  const messages = extractMessages(sm.getBranch() || []);
  const maxChars = Math.max(1000, Math.min(500000, Number(args.maxChars) || 100000));
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (!pkg || typeof pkg.serializeConversation !== "function" || typeof pkg.convertToLlm !== "function") {
      throw new RemoteError("unsupported", "导出函数不可用");
    }
    const text = String(pkg.serializeConversation(pkg.convertToLlm(messages)) || "");
    return { format: "text", chars: text.length, truncated: text.length > maxChars, text: text.length > maxChars ? text.slice(0, maxChars) : text };
  } catch (e: any) {
    throw new RemoteError("internal", "导出失败：" + e.message);
  }
}

export function bridgeCmdGetEntry(bridge: any, args: any) {
  const id = String(args.entryId || "");
  if (!id) throw new RemoteError("bad_args", "get_entry 需要 entryId");
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) return { entry: null };
  let e: any = null;
  try { e = typeof sm.getEntry === "function" ? sm.getEntry(id) : null; } catch {}
  if (!e && sm.byId && typeof sm.byId.get === "function") { try { e = sm.byId.get(id); } catch {} }
  if (!e) throw new RemoteError("not_found", "找不到条目：" + id);
  return { entry: shrinkEntryDeep(e) };
}

/** 书签（LabelEntry）清单（sm.labelsById / labelTimestampsById）。 */
/** 模型路由态（virtual-models.md）：selected = 最后一个 model_change 条目的选择；
 *  lastDispatched = 最后一条 assistant 消息实际路由到的物理模型。从会话条目派生，零额外接口。 */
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
    // [探针 probe11] labelsById / labelTimestampsById 是 Map（不是普通对象）
    const map: any = sm.labelsById instanceof Map ? sm.labelsById : new Map(Object.entries(sm.labelsById || {}));
    const ts: any = sm.labelTimestampsById instanceof Map ? sm.labelTimestampsById : new Map(Object.entries(sm.labelTimestampsById || {}));
    for (const [id, label] of map) {
      out.push({ targetId: id, label: label == null ? null : String(label), at: ts.get(id) ?? null });
    }
  } catch {}
  return { labels: out };
}

/** 会话树分页探索（sm.getChildren）。parentId 缺省 = 根层（具体语义以 pi 实现为准，
 *  [探针] getChildren(leafId) 返回数组）。 */
export function bridgeCmdGetChildren(bridge: any, args: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const leafId = sm && typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
  if (!sm || typeof sm.getChildren !== "function") return { children: [], leafId, parentId: null };
  const parentId = args.parentId ? String(args.parentId) : null;
  const children = bridge.safeRead(() => sm.getChildren(parentId || undefined) || [], []);
  return { children, leafId, parentId };
}

/** 模型作用域（ctx.scopedModels，--models / /scoped-models 选中的集合）。
 *  [探针] 事件 ctx 上是数组；空数组 = 未设作用域（全部模型可用）。 */
export function bridgeCmdGetScopedModels(bridge: any) {
  const sc: any = bridge.ctx ? (bridge.ctx as any).scopedModels : null;
  if (!Array.isArray(sc)) return { scoped: false, models: [] };
  return { scoped: sc.length > 0, models: sc.map((m: any) => toModel(m)) };
}

/** 删除一个会话文件（pi 无对应命令；session-format.md §Deleting Sessions：删 .jsonl）。
 *  安全：路径监狱 + **禁删当前会话**。P9 §4.6：动作和 pi 一样（有 trash 先移进废纸篓），
 *  返回里带上 method 让网页写对提示文案。 */
export function bridgeCmdDeleteSession(bridge: any, args: any) {
  const p = bridge.jailSessionPath(String(args.sessionPath || ""));
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const cur = bridge.safeRead(() => (sm && sm.getSessionFile ? String(sm.getSessionFile()).replace(/\\/g, "/") : null), null);
  if (samePath(p, cur, bridge.platform)) throw new RemoteError("bad_args", "不能删除当前会话（先切换走再删）");
  const removedId = sessionIdFromFile(p);
  const res = deleteLikePi(p, bridge.platform);
  if (!res.ok) throw new RemoteError("internal", res.error || "删除失败");
  log("已删除会话文件:", p, "方式:", res.method);
  if (removedId) bridge.enqueueManifest({ removed: [removedId] });
  return { ok: true, deleted: p.replace(/\\/g, "/"), method: res.method };
}

export function bridgeCmdGetSettings(bridge: any) {
  if (!bridge.pi || typeof bridge.pi.getSettings !== "function") return { settings: {} };
  try {
    const settings = bridge.pi.getSettings() || {};
    const redact = redactDeep(settings);
    return { settings: redact };
  } catch (e) {
    return { settings: {}, error: e.message };
  }
}

/** settings_set（additive）：只写全局 agentDir 的 settings.json，白名单字段。
 *  pi 1.3 扩展面没有 setSettings / 事件 ctx reload，运行中的 SettingsManager 不会重读文件，
 *  因此永远返回 restartRequired:true（不假装热更新）。不返回路径、完整设置或任何密钥。 */
export function bridgeCmdSettingsSet(bridge: any, args: any) {
  const patch = settingsPatchFromArgs(args);
  const filePath = settingsFilePath();
  const result = settingsWritePatch(filePath, patch);
  if (typeof result.applied.defaultProvider === "string" && typeof result.applied.defaultModel === "string") {
    const p = result.applied.defaultProvider.trim();
    const m = result.applied.defaultModel.trim();
    if (p && m) bridge._writtenDefaultModel = { provider: p, id: m };
  }
  // 只记字段名，不记值（defaultModel 等虽非密钥，也没必要进日志）
  log("settings_set 已写白名单设置:", Object.keys(result.applied).join(",") || "(none)");
  return {
    ok: true,
    applied: result.applied,
    restartRequired: true,
    restartReason: "运行中的 pi 从内存读取设置（SettingsManager 缓存）；写入 settings.json 不会热更新",
    reloadHint: "重启 pi 后生效。在本机 TUI 执行 /reload 会重载设置与扩展，但启动期设置（主题/TUI 模式等）仍需重启",
  };
}

/** 远程 bash 的 cwd 只允许落在会话目录或已登记项目内（末尾斜杠不计，Windows / macOS 大小写不计；子目录允许，与 attach 的 projects 语义一致），否则拒绝执行。
 *  本机 POSIX 上按真实路径比：项目里指向外面的符号链接不能当跳板 */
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
  // 远程 bash 默认对已登录用户开启；本机可通过 PI_REMOTE_ALLOW_BASH=0/false/off/no 或 PI_REMOTE_DISABLE_SHELL=1 显式禁用
  const allowBashRaw = String(process.env.PI_REMOTE_ALLOW_BASH || "").trim();
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1" || /^(0|false|off|no)$/i.test(allowBashRaw)) {
    throw new RemoteError("unsupported", "bash 接口已在本机禁用（移除 PI_REMOTE_ALLOW_BASH=0 / PI_REMOTE_DISABLE_SHELL=1 后重启 pi）");
  }
  if (!args.command) throw new RemoteError("bad_args", "bash 需要 command");
  if (!bridge.pi || typeof bridge.pi.exec !== "function") throw new RemoteError("unsupported", "当前 pi 不支持 exec");
  // 官方签名 pi.exec(file, args[], options)（官方示例 examples/extensions/inline-bash.ts）。
  // Windows 上 PATH 通常没有 bash（probe8 实测直接失败）：必须走 ComSpec。
  // 超长直接拒绝：截断后的半条命令照样会被执行，后果不可预期
  const cmd = String(args.command);
  if (cmd.length > BASH_COMMAND_MAX_CHARS) throw new RemoteError("bad_args", `命令过长（${cmd.length} 字符，上限 ${BASH_COMMAND_MAX_CHARS}），未执行`);
  const isWin = process.platform === "win32";
  const file = isWin ? process.env.ComSpec || "cmd.exe" : "bash";
  const argv = isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd];
  // 超时：默认 30s，可被 args.timeout 覆盖（硬顶 120s）——挂死的命令不能永远占着命令通道
  const timeout = Math.max(1, Math.min(120, Number(args.timeout) || 30)) * 1000;
  // 中断：AbortController 登记进 runningBash，abort_bash 命令可取消
  const ac = new AbortController();
  const runId = "b" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  bridge.runningBash.set(runId, ac);
  let r: any;
  try {
    const opts: any = { signal: ac.signal, timeout };
    if (args.cwd) {
      const want = String(args.cwd);
      if (!bridge.bashCwdAllowed(want)) {
        throw new RemoteError("cwd_not_allowed", `bash 的 cwd 越界（必须在会话目录或已登记项目内）：${want}`);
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
  // 官方副作用（rpc-commands.md §bash"How bash results reach the LLM"）：输出以
  // "Ran `<cmd>`\n```\n<output>\n```" 形态进会话，下一次 prompt 时模型看得到；
  // excludeFromContext=true 时只执行、不进上下文。pi 的对应接口就是 pi.sendMessage()：
  // 自定义消息 = 入库 + 进模型上下文 + 不触发回合（probe8 实测 branch 落 custom_message）。
  // 输出只保留尾部：进模型上下文的那份更小（整页日志会挤爆上下文），回包那份受单帧上限约束
  const tail = (s: string, max: number) => (s.length > max ? `…[前 ${s.length - max} 字符已省略]\n` + s.slice(-max) : s);
  if (args.excludeFromContext !== true) {
    try {
      const body = "Ran `" + cmd + "`\n```\n" + (tail(output, BASH_CONTEXT_MAX_CHARS) || "(no output)") + "\n```";
      const sr: any = bridge.pi.sendMessage({ customType: "remote-bash", content: body, display: true, details: { command: cmd.slice(0, 2000), exitCode, cancelled } });
      if (sr && typeof sr.then === "function") sr.catch((e: any) => log("bash 输出入库失败:", e?.message));
      // 空闲时 pi 直接落盘这条自定义消息，它的 message_end 只发给 pi 自己的监听者、不经扩展：靠对齐补给远端
      bridge.scheduleProbe(200);
    } catch (e: any) {
      log("bash 输出入库失败:", e?.message);
    }
  }
  // 官方响应形状（rpc-commands.md §bash）：truncated = 输出超过 1MB 只回了尾部
  return {
    result: {
      output: tail(output, BASH_RESULT_MAX_CHARS),
      exitCode,
      cancelled,
      truncated: output.length > BASH_RESULT_MAX_CHARS,
    },
  };
}

/** pi 官方 RPC abort_bash：取消本机正在执行的远程 bash。
 *  返回 {ok:true, aborted:n}（n=取消数；官方只有 success，多带的字段前端可忽略）。 */
export function bridgeCmdAbortBash(bridge: any) {
  let aborted = 0;
  for (const [, ac] of bridge.runningBash) {
    try { ac.abort(); aborted++; } catch {}
  }
  return { ok: true, aborted };
}

/** 安全读取：runtime 失效时 getter 抛异常，包一层返回 fallback */
export function bridgeSafeRead<T>(bridge: any, fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

/** 累计用量/费用/上下文——**与 pi 官方记账口径一致**（session-format.md 的 UsageEntry/
 *  CompactionEntry/BranchSummaryEntry + rpc-commands.md §get_session_stats）：
 *   1）任何带 usage 的消息（assistant + toolResult——工具嵌套调用的用量计入工具结果）
 *   2）usage 条目（cache_warm 等非消息用量，按 kind 拆分，未知 kind 照常计入）
 *   3）compaction / branch_summary 条目的 usage（生成摘要的消耗）
 *  4）contextUsage 取官方 ctx.getContextUsage()（= 压缩阈值与 footer 用的同一份估计） */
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

/** 推送实时用量帧（终端 footer 的服务器版：累计 tokens/费用/缓存/上下文）。
 *  去重：payload 与上次完全相同就不发（agent_settled 紧跟 message_end 时不重复帧）。 */
export function bridgePushUsage(bridge: any, _reason?: string) {
  if (!bridge.roomId) return;
  // Usage frames are business traffic: nothing leaves before
  // auth_result ok (onAuthSuccess re-pushes with a cleared dedupe
  // payload, so the current totals still go out right after auth).
  if (!bridge.authed) return;
  // 有 message_end 在等图片地址：用量帧不能插到它前面，等同一批放行后再发。
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.afterUsage = true;
    return;
  }
  try {
    const usage = bridge.buildUsage();
    const payload = JSON.stringify(usage);
    if (payload === bridge._lastUsagePayload) return;
    // 没发出去（断线/背压）就不记：否则这次变化永远补不上
    if (bridge.send({ type: "usage", room: bridge.roomId, usage })) bridge._lastUsagePayload = payload;
  } catch (e: any) {
    log("用量推送失败:", e?.message);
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
  // 用量/费用/上下文/拆分：与实时 usage_state 帧同一口径（buildUsage）
  Object.assign(st, bridge.buildUsage());
  return st;
}

/** 当前会话 cwd：优先 sessionManager（getCwd / cwd），再退回 bindSession 记下的值。
 *  **不退回 process.cwd()**：那可能是 pi 进程启动目录，不是当前会话目录，拿来限定文件会放宽边界。 */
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

/** get_file：只读当前会话 cwd 内的普通文件；路径/符号链接越界、二进制、超大图片明确报码。 */
export function bridgeCmdGetFile(bridge: any, args: any) {
  return readFileInRoot(bridge.sessionCwd(), args && args.path, bridge.platform);
}

/** 当前会话某条目的内容块（只认 getEntry/byId 能定位到的活条目，不跨会话扫描）。 */
export function bridgeEntryContentBlocks(bridge: any, entryId: string): { entry: any; blocks: any[] } {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "无法读取会话条目");
  let entry: any = null;
  try { entry = typeof sm.getEntry === "function" ? sm.getEntry(entryId) : null; } catch {}
  if (!entry && sm.byId && typeof sm.byId.get === "function") {
    try { entry = sm.byId.get(entryId); } catch {}
  }
  if (!entry) throw new RemoteError("not_found", "找不到条目：" + entryId);
  // 会话条目里的图片在 message.content 里；兼容部分路径直接给 entry.content。
  // 没有数组就不猜位置——blockIndex 不能稳定定位时明确报错，绝不伪造。
  const blocks = entry.type === "message" && entry.message && Array.isArray(entry.message.content)
    ? entry.message.content
    : Array.isArray(entry.content) ? entry.content : null;
  if (!blocks) throw new RemoteError("not_found", "条目没有可按 blockIndex 寻址的内容块：" + entryId);
  return { entry, blocks };
}

/** get_image：按 entryId + blockIndex 从当前会话条目读原图，绕过 projectEvent/shrinkDeep 的图片降级。
 *  超单帧回图上限时返回压缩占位并标 compressed:true；索引/条目/类型不明确一律报协议码。 */
export function bridgeCmdGetImage(bridge: any, args: any) {
  const entryId = args && typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (!entryId) throw new RemoteError("bad_args", "get_image 需要 entryId");
  const rawIndex = args && args.blockIndex;
  const blockIndex = typeof rawIndex === "number"
    ? rawIndex
    : typeof rawIndex === "string" && rawIndex.trim() !== "" ? Number(rawIndex) : NaN;
  if (!Number.isInteger(blockIndex) || blockIndex < 0) {
    throw new RemoteError("bad_args", "get_image 需要非负整数 blockIndex");
  }
  const { blocks } = bridge.entryContentBlocks(entryId);
  if (blockIndex >= blocks.length) {
    throw new RemoteError("not_found", "内容块不存在：blockIndex=" + blockIndex + "（共 " + blocks.length + " 块）");
  }
  const block = blocks[blockIndex];
  if (!block || typeof block !== "object" || block.type !== "image") {
    throw new RemoteError("bad_args", "第 " + blockIndex + " 个内容块不是图片");
  }
  if (typeof block.data !== "string" || !block.data) {
    throw new RemoteError("not_found", "该图片块没有可读的 base64 数据");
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

/** get_host_diag：一屏诊断。不执行外部命令；pi 版本只读 package.json，日志只读扩展自己的文件。 */
export function bridgeCmdGetHostDiag(bridge: any) {
  const attach = attachDiagState();
  // 以 Bridge 实际使用的窗口判定为准（测试可替换 gateOpen；生产与 attachDiagState 同源）
  try { attach.active = bridge.gateOpen(); } catch {}
  return {
    piVersion: currentPiVersion(),
    nodeVersion: process.version,
    platform: platformId(process.platform),
    arch: process.arch,
    extensionVersion: EXT_VERSION,
    attach,
    // dialog tap 健康度：自检判失效（回退信号模式）在这里可见，见定版说明第一部分 §1
    tap: { state: bridge.tapState, captures: bridge.tapCaptures, missed: bridge.tapMissed, open: bridge.tapOpenDialogs.size },
    // D-5: dialog seal-key health, persistent until the key material
    // is fixed. Metadata only (account / slot / decoded byte length
    // and counters) -- key values never appear here.
    seal: {
      dialogKey: bridge.sealKeyFileInvalid() ? "invalid" : "ok",
      invalid: bridge.sealKeyFileInvalid() ? bridge.deviceKey.invalidContentKeys : [],
      fault: bridge.sealKeyFault,
      failures: bridge.sealFailures,
      lastError: bridge.sealLastError,
    },
    recentErrors: diagRecentErrors.map((e) => (e.code ? { at: e.at, message: e.message, code: e.code } : { at: e.at, message: e.message })),
    logTail: readLogTail(),
  };
}
