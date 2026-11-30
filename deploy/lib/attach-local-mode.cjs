/**
 * Serverless local-mode keeper, LAN/tunnel discovery, QR/HTML window servers,
 * and CLI subcommand flows (`--doctor`, `--pair`, `--upgrade-to-key`, `--link`,
 * `--share`) for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const dgram = require("node:dgram");
const http = require("node:http");
const { spawn, spawnSync } = require("node:child_process");

const {
  ROOT,
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  PAIR_TIMEOUT_MS,
  LIBRARY_RESCAN_MS,
  LIBRARY_RESCAN_MIN_MS,
  TERMINAL_LAUNCH_WAIT_MS,
  WIN_LAUNCH_WAIT_MS,
  DEVICE_KEY_PATH_VAR,
  platformId,
  defaultDeviceName,
  platformLabel,
  tmuxInstallHint,
  currentLocale,
  localeIsUtf8,
  tmuxLocaleOverride,
  formatPairCode,
  isLocalRelayHost,
  relayHostOf,
  attachRelaySafetyError,
  printRemoteRelayWarning,
  loadConfig,
  defaultAttachFile,
  resolveAttachFile,
  restrictEnvFileMode,
  writeEnvVars,
  removeEnvVars,
  initHint,
  pairHint,
  linkHint,
  doctorHint,
  upgradeHint,
  writeJsonAtomic,
  removeQuiet,
} = require("./attach-env.cjs");

const {
  keyFingerprint,
  formatFingerprint,
  loadDeviceKeys,
  deviceKeyState,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  syncDeviceKeyId,
  finalizePairKeys,
  pairResultFromMsg,
  requestPairing,
  probeKeyAuth,
  authPostureOf,
} = require("./attach-keys.cjs");

const {
  hasTrashCommand,
  resolveLauncher,
  displayPathOf,
  probeTmux,
  formatRemain,
  viewerUrlFromRelay,
  openBrowserDefault,
} = require("./attach-launch.cjs");

const {
  tcpProbe,
  isExecutableFile,
  findOnPath,
  piBinaryProblem,
  findPiInfo,
  md5File,
} = require("./attach-sysops.cjs");

/**
 * 本机自检：把"为什么连不上/为什么启动不了"变成一条条可执行的结论。
 * 只读：不连本地 relay 鉴权、不写 .env、不动状态文件。
 */
async function doctorMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const platform = options.platform || HOST_PLATFORM;
  const spawnSyncImpl = options.spawnSyncImpl || spawnSync;
  const probe = options.probe || tcpProbe;
  const rows = [];
  let fails = 0;
  const add = (level, name, detail = "") => {
    if (level === "fail") fails++;
    rows.push({ level, name, detail });
  };

  add("ok", `pi-remote attach ${ATTACH_VERSION}`, `${platform} · node ${process.versions.node}`);
  const major = Number(String(process.versions.node).split(".")[0]);
  const minor = Number(String(process.versions.node).split(".")[1]);
  if (major < 22 || (major === 22 && minor < 18)) add("fail", "Node 版本太低", "需要 Node ≥ 22.18（前端测试与 pi 都依赖内置类型剥离）");

  const config = loadConfig(envPath, options.env || process.env, platform);
  if (!fs.existsSync(envPath)) add("fail", "找不到 .env", envPath + "；先运行 node deploy/setup.cjs <relay地址>");
  else add("ok", ".env", envPath);
  if (!config.relay) add("fail", "没有 PI_REMOTE_RELAY", "在 .env 里填 ws://<服务器>:7001");
  else add("ok", "relay 地址", config.relay);
  if (!config.deviceId) add("fail", "没有设备编号", "运行 " + initHint(platform) + "、" + pairHint(platform) + " 或 " + linkHint(platform));
  else add("ok", "设备编号", config.deviceId);
  // 设备身份钥（阶段 1）先读一次：钥设备按设计就没有设备令牌，令牌行的判定要参考它（只读，不生成）
  const keyState = deviceKeyState(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  const keyFile = keyState.file;
  const devKeys = keyState.state === "ok" || keyState.state === "unregistered" ? keyState.keys : null;
  const keyErr = keyState.state === "corrupt" ? keyState.error : null;
  if (config.deviceToken) add("ok", "设备令牌", "已配对（不会打印）");
  else if (config.token) add("warn", "只有共享令牌", "建议在网页「添加或管理设备」生成配对码，再运行 " + pairHint(platform) + "；或运行 " + linkHint(platform) + " 在本机出示二维码扫码链接");
  else if (keyState.state === "ok") add("ok", "设备令牌", "无（本机已改用身份钥配对，见下一行）");
  else add("fail", "没有任何令牌", "先配对：" + pairHint(platform) + "，或扫码链接：" + linkHint(platform));

  // 身份钥行：只展示在不在、指纹、ACK 持仓数；私钥与 ACK 永不打印
  if (keyErr) add("fail", "设备身份钥损坏", keyErr && keyErr.message ? keyErr.message : String(keyErr));
  else if (keyState.state === "mismatch") add("warn", "设备身份钥", `钥文件属于另一台设备（编号 ${keyState.keys.deviceId}），本机用不上：${keyFile}`);
  else if (devKeys) {
    add("ok", "设备身份钥", `指纹 ${formatFingerprint(keyFingerprint(devKeys.sign.pub))} · ${keyFile}`);
    const ackCount = devKeys.contentKeys && typeof devKeys.contentKeys === "object" ? Object.keys(devKeys.contentKeys).filter((k) => typeof devKeys.contentKeys[k] === "string" && devKeys.contentKeys[k]).length : 0;
    if (ackCount > 0) add("ok", "账号内容钥", `本机持有 ${ackCount} 个账号的 ACK（只存钥文件，从不打印）`);
    if (keyState.state === "unregistered") add("warn", "设备身份钥", "这把钥尚未登记到 relay（钥文件里还没有设备编号）：下一次配对会登记它");
  } else add("warn", "设备身份钥", "尚未生成（配对 " + pairHint(platform) + " 或 " + linkHint(platform) + " 时自动生成）；当前仍走令牌鉴权");

  // Authentication posture section (Phase 4, K-1): folds the local facts
  // above into one verdict — how the relay will classify this device,
  // whether a revoked token is still lying in .env, and whether the
  // one-command upgrade applies. Read-only inference; no connection is
  // opened here (the live check lives in --upgrade-to-key's verification).
  const posture = authPostureOf({ deviceId: config.deviceId, deviceToken: config.deviceToken, sharedToken: config.token, keyState: keyState.state });
  if (posture.mode === "key") add("ok", "鉴权姿态", "钥鉴权（auth=key）：连接走挑战-签名，relay 对已登记公钥的设备拒绝令牌降级");
  else if (posture.mode === "token") add("warn", "鉴权姿态", "令牌鉴权（auth=token）：设备在 relay 名册里显示为令牌登录（旧）");
  else if (posture.mode === "legacy") add("warn", "鉴权姿态", "只有共享令牌（auth=legacy）：没有本机设备身份，建议配对领取本机凭据");
  else add("fail", "鉴权姿态", "没有任何可用凭据，relay 不会接受本机连接");
  if (posture.leftoverToken) add("warn", ".env 残存令牌", "PI_REMOTE_DEVICE_TOKEN 还在：钥鉴权优先、它已冗余（登记钥时 relay 已作废该设备的令牌行）；删掉这一行即可，" + upgradeHint(platform) + " 也会顺带清理");
  if (posture.upgrade === "eligible") add("info", "升级到钥模式", "可一条命令完成：" + upgradeHint(platform) + "（先在网页「添加或管理设备」生成一枚新配对码）");
  else if (posture.upgrade === "not-needed") add("ok", "升级到钥模式", "已是钥模式，无需升级");
  else if (posture.upgrade === "blocked-mismatch") add("warn", "升级到钥模式", "被钥文件归属挡住：先按上方身份钥一行处理那把别台设备的钥，再运行 " + upgradeHint(platform));
  else if (posture.upgrade === "blocked-corrupt") add("warn", "升级到钥模式", "被损坏的钥文件挡住：先按上方提示处理，再运行 " + upgradeHint(platform));
  else add("info", "升级到钥模式", "先配对一次（" + pairHint(platform) + "）：配对本身就会登记钥、停发令牌");

  if (config.relay) {
    const safety = attachRelaySafetyError(config.relay, { allowRemote: args.allowRemote });
    if (safety) add("warn", "非本地 relay（--doctor 只做 TCP 探测，不鉴权）", "本地真实测试请用 127.0.0.1 + --env；确需远端时加 --allow-remote");
    const r = await probe(config.relay);
    if (r.ok) add("ok", "relay 端口可达", config.relay);
    else add("fail", "relay 连不上", `${config.relay}：${r.error || "未知错误"}；检查地址、安全组、服务是否在跑`);
  }

  const piInfo = findPiInfo(spawnSyncImpl, options.env || process.env, platform);
  if (!piInfo) add("fail", "找不到 pi", "安装 pi 或设置 PI_REMOTE_PI_BIN");
  else {
    // P13 deploy 低-6：用户写死的路径要先验存在 + 可执行（Windows 还按扩展名），不能 spawn 失败还报 ✓
    const problem = piInfo.path === "pi" ? "" : piBinaryProblem(piInfo.path, platform);
    if (problem) add("fail", "pi 路径不可用", `${problem}；改 PI_REMOTE_PI_BIN 或重新安装 pi`);
    else {
      let version = "";
      try {
        const r = spawnSyncImpl(piInfo.path, ["--version"], { encoding: "utf8", timeout: 4000 });
        if (r && r.status === 0) version = String(r.stdout || "").trim().split("\n")[0];
      } catch {}
      if (version) add("ok", "pi", `${piInfo.path} · ${version}`);
      else if (piInfo.from === "PATH") add("fail", "pi 无法运行", `${piInfo.path} --version 没有正常返回；重装 pi 或改 PI_REMOTE_PI_BIN`);
      else add("warn", "pi", `${piInfo.path}（--version 没有正常返回，可能装坏了）`);
    }
  }

  const extDir = path.join(options.env && options.env.PI_CODING_AGENT_DIR ? String(options.env.PI_CODING_AGENT_DIR) : path.join(os.homedir(), ".pi", "agent"), "extensions");
  const extFile = path.join(extDir, "pi-remote-sync.ts");
  const repoExt = path.join(ROOT, "extension", "pi-remote-sync.ts");
  if (!fs.existsSync(extFile)) add("fail", "pi 扩展未安装", "运行 deploy/sync-extension.sh" + (platform === "win32" ? "（Windows：deploy\\sync-extension.ps1）" : ""));
  else {
    const a = md5File(extFile);
    const b = md5File(repoExt);
    if (a && b && a !== b) add("warn", "扩展与仓库版本不同", "重启 pi 前运行 deploy/sync-extension.sh 同步");
    else add("ok", "pi 扩展", extFile);
  }

  // Same resolution as the window itself: an override that lives only in the
  // --env file must not make doctor report "no window" for a running window.
  const stateFile = resolveAttachFile(envPath, options.env || process.env);
  let state = null;
  try {
    state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {}
  if (!state) add("ok", "连接窗口", "当前没开（设备离线）");
  else {
    const pid = Number(state.pid);
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = !!(e && e.code === "EPERM");
    }
    const remain = Number(state.expiresAt) - Date.now();
    if (!alive) add("warn", "连接窗口状态文件是残留", `pid ${pid} 已不在；下次 attach 会自动清掉`);
    else if (remain <= 0) add("warn", "连接窗口已到期", "attach 会自行断开；重新运行 attach");
    else add("ok", "连接窗口", `pid ${pid} · 剩余 ${formatRemain(remain)}`);
  }

  const picked = resolveLauncher(config.launcher, platform);
  if (platform === "darwin" && picked.launcher === "terminal") {
    let terminalOk = fs.existsSync("/System/Applications/Utilities/Terminal.app") || fs.existsSync("/Applications/Utilities/Terminal.app");
    if (!terminalOk) {
      try {
        const r = spawnSyncImpl("open", ["-Ra", "Terminal"], { timeout: 4000 });
        terminalOk = !!(r && !r.error && r.status === 0);
      } catch {}
    }
    add(terminalOk ? "ok" : "fail", "Terminal 拉起方式", terminalOk ? `Terminal 新窗口 · 等会话上线 ${config.launchWaitMs || TERMINAL_LAUNCH_WAIT_MS}ms` : "找不到 Terminal.app；改设 PI_REMOTE_LAUNCHER=tmux");
  } else if (picked.launcher === "tmux") {
    const tmux = probeTmux(spawnSyncImpl);
    // P13 deploy 低-1：提示按平台/发行版给（Linux 上不能让人 brew install tmux）
    const installHint = tmuxInstallHint(platform);
    add(tmux ? "ok" : "fail", "tmux 拉起方式", tmux ? `${tmux.version}${tmux.keepFailed ? "" : "（<3.2，失败现场留不住）"}` : "找不到 tmux；" + installHint);
  } else {
    add(
      "ok",
      "拉起方式",
      platform === "win32"
        ? `新控制台 · 等会话上线 ${config.launchWaitMs || WIN_LAUNCH_WAIT_MS}ms`
        : picked.launcher,
    );
  }
  if (picked.warning) add("warn", "拉起方式配置", picked.warning);

  const doctorEnv = options.env || process.env;
  if (platform !== "win32" && (picked.launcher === "tmux" || platform === "linux")) {
    const locale = currentLocale(doctorEnv);
    const injected = tmuxLocaleOverride(spawnSyncImpl, doctorEnv, platform);
    if (localeIsUtf8(locale)) add("ok", "语言环境", locale);
    else if (injected) add("warn", "语言环境", `${locale || "未设置"}：tmux 调用已注入 ${injected}（tmux 3.4 在非 UTF-8 下会净化制表符）`);
    else add("warn", "语言环境", `${locale || "未设置"}：本机没有可用的 UTF-8 locale，tmux 输出按兼容格式解析（中文可能乱码）；建议 export LANG=C.UTF-8`);
  }

  if (platform === "darwin" && config.keepAwake) {
    const ok = isExecutableFile("/usr/bin/caffeinate");
    add(ok ? "ok" : "warn", "防休眠", ok ? "caffeinate 可用" : "找不到 caffeinate；不影响连接");
  } else if (platform === "linux" && config.keepAwake) {
    // 不只看文件在不在：没有可执行位同样起不来（P13 deploy 低-2 的核对项）
    const ok = ["/usr/bin/systemd-inhibit", "/bin/systemd-inhibit"].some((p) => isExecutableFile(p)) || !!findOnPath(["systemd-inhibit"], "linux", options.env || process.env);
    add(
      ok ? "ok" : "warn",
      "防休眠",
      ok ? "systemd-inhibit 可用（非 idle/sleep 阻断；非登录会话没有 polkit 权限时会自动放弃，不影响连接）" : "找不到 systemd-inhibit；防休眠没开，不影响连接",
    );
  }

  if (config.projects.length) {
    const missing = config.projects.filter((p) => {
      try {
        return !fs.statSync(p).isDirectory();
      } catch {
        return true;
      }
    });
    if (missing.length) add("warn", "项目白名单有目录不存在", missing.map(displayPathOf).join("；"));
    else add("ok", "项目白名单", config.projects.map(displayPathOf).join("；"));
  } else {
    add("warn", "项目白名单为空", "网页上看不到可新建会话的目录；在 .env 填 PI_REMOTE_PROJECTS");
  }

  // P9 C：浏览根目录（网页「打开文件夹…」只用这些根目录；空 = 关闭）
  if (config.browseRoots && config.browseRoots.length) {
    add("ok", "浏览根目录", config.browseRoots.join("；"));
  } else {
    add("info", "浏览根目录", "已关闭（PI_REMOTE_BROWSE_ROOTS 为空时缺省家目录；off/0/false 关闭浏览）");
  }
  // P9 B：删除方式与反向同步
  const trash = hasTrashCommand(platform, options.env || process.env);
  add(trash ? "ok" : "info", "删除方式", trash ? "PATH 里有 trash：网页删除会先移进废纸篓" : "PATH 里没有 trash：网页删除会直接删文件（不可恢复）");
  const rescanMs = Number(config.libraryRescanMs) > 0 ? Math.max(LIBRARY_RESCAN_MIN_MS, Number(config.libraryRescanMs)) : LIBRARY_RESCAN_MS;
  add("info", "清单反扫", `每 ${Math.round(rescanMs / 1000)}s 对一次本机会话目录（PI_REMOTE_LIBRARY_RESCAN_MS，下限 5s）`);

  const viewerPort = Number((options.env && options.env.PI_REMOTE_VIEWER_PORT) || process.env.PI_REMOTE_VIEWER_PORT) || 7002;
  const viewer = viewerUrlFromRelay(config.relay, viewerPort);
  if (config.relay) add("ok", "viewer 地址", viewer);

  // 免服务器（本地）模式：配置一致性、本地 relay 存活、cloudflared 准备情况、
  // 以及对管家记录在案的运行中隧道参数做目标核对（设计 §5.3：只许指向 viewer 端口）
  const modeInfo = localModeInfo(config.relay, options.root || ROOT);
  if (modeInfo.configExists) {
    if (modeInfo.local) add("ok", "免服务器模式", "本地 relay 配置在位（" + modeInfo.configPath + "），attach 开窗时当管家拉起本机 relay");
    else add("warn", "本地 relay 配置对不上", "relay/config.json 在，但 .env 的 PI_REMOTE_RELAY 不是指向它的本机回环地址；attach 不会接管这个 relay");
    const healthy = await (options.healthProbe || ((port) => httpHealthz(port, 1500)))(modeInfo.viewerPort);
    if (healthy) add("ok", "本地 relay", `http://127.0.0.1:${modeInfo.viewerPort}/healthz 正常`);
    else add("info", "本地 relay", "当前没在跑（开 attach 窗口时自动拉起，不用手动管）");
    const cfLib = loadCloudflaredLib();
    let cfDetail = "";
    if (cfLib) {
      try {
        const resolved = await (options.resolveCloudflared || ((o) => cfLib.resolveCloudflared(o)))({ allowDownload: false, env: options.env || process.env });
        cfDetail = `${resolved.bin}（${resolved.source === "path" ? "系统已装" : resolved.source === "cache" ? "已下载缓存" : "已指定"}）`;
      } catch {}
    }
    if (cfDetail) add("ok", "cloudflared", cfDetail);
    else add("info", "cloudflared", "还没准备：第一次开隧道（--tunnel / --share）时自动从官方 Release 下载钉死版本并校验哈希（约 40MB）");
    let keeperRec = null;
    try {
      keeperRec = JSON.parse(fs.readFileSync(keeperStatePath(options.env || process.env), "utf8"));
    } catch {}
    if (keeperRec && Array.isArray(keeperRec.tunnelArgs) && keeperRec.tunnelArgs.length) {
      const verdict = cfLib ? cfLib.verifyTunnelArgsSafe(keeperRec.tunnelArgs, { viewerPort: modeInfo.viewerPort, localPort: modeInfo.localPort }) : "cloudflared 模块缺失，无法核对";
      if (!verdict) add("ok", "隧道目标核对", `记录中的隧道只指向 viewer 端口 ${modeInfo.viewerPort}，本地通道 ${modeInfo.localPort} 未进隧道${keeperRec.tunnelUrl ? "；当前网址 " + keeperRec.tunnelUrl : ""}`);
      else add("fail", "隧道目标异常", verdict);
    }
  }

  const logFile = path.join(os.homedir(), ".pi", "agent", "pi-remote-sync.log");
  try {
    const tail = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).slice(-3);
    if (tail.length) add("info", "扩展日志（末 3 行）", tail.join(" / ").slice(0, 300));
  } catch {}

  const icon = { ok: "✓", warn: "!", fail: "✗", info: "·" };
  out(`pi-remote doctor · ${platformLabel(platform)}`);
  for (const row of rows) out(`${icon[row.level]} ${row.name}${row.detail ? "：" + row.detail : ""}`);
  out(fails ? `${fails} 项需要处理` : "全部通过");
  return fails ? 1 : 0;
}

/**
 * --pair / --link 共用落盘：把签发结果写进 .env（令牌不打印），写完收紧文件权限。
 * keyCtx 在场时一并写钥文件路径（只有路径、没有钥料——扩展凭它找钥文件，设计 §3.1）。
 * 钥形态（result.keyRegistered）：没有令牌可写，把 .env 里的旧设备令牌清空——relay 在
 * 登记钥时已作废该设备的令牌行（设计 §3.4），本机留着残值只会诱使扩展误走令牌路；
 * 随后回填钥文件的 deviceId，并在本机是首台钥设备时生成自持 ACK（finalizePairKeys）。
 */
function persistPairResult(args, envPath, config, result, keyCtx = null) {
  const vars = { PI_REMOTE_DEVICE_ID: result.deviceId, PI_REMOTE_DEVICE_TOKEN: result.deviceToken || "" };
  if (keyCtx) vars[DEVICE_KEY_PATH_VAR] = keyCtx.file;
  if (args.relay && args.relay !== config.relay) vars.PI_REMOTE_RELAY = args.relay;
  if (!config.deviceName || !fs.existsSync(envPath)) vars.PI_REMOTE_DEVICE_NAME = config.deviceName;
  writeEnvVars(envPath, vars);
  // 设备令牌已落盘：再显式收紧一次，避免旧 .env 的宽权限被 writeEnvVars 之外的路径沿用
  restrictEnvFileMode(envPath);
  if (keyCtx) {
    keyCtx.keys = syncDeviceKeyId(keyCtx.file, keyCtx.keys, result.deviceId);
    if (result.keyRegistered) finalizePairKeys(keyCtx, result);
  }
}

/** --pair：换设备令牌并写进 .env；已有的设备编号带上，名册和会话清单保持不变 */
async function pairMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const config = loadConfig(envPath, options.env || process.env, options.platform || HOST_PLATFORM);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("不知道 relay 地址：加上 --relay ws://<服务器>:7001，或先在 .env 里配 PI_REMOTE_RELAY");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }
  // 身份钥（阶段 1）：配对前确保本机有钥（没有就生成）；钥文件损坏直接报错停下，
  // 不许悄悄退回令牌配对——那会把损坏伪装成「新设备」，还可能把已登记的身份顶掉
  let keyCtx = null;
  try {
    keyCtx = ensureDeviceKeys(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  out(`正在向 ${relay} 配对…`);
  const result = await requestPairing({
    relay,
    code: args.pair,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    deviceToken: config.deviceToken,
    deviceKeys: keyCtx.keys,
    platform: options.platform || HOST_PLATFORM,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (!result.ok) {
    error(`配对失败（${result.code}）：${result.error}`);
    return 1;
  }
  persistPairResult(args, envPath, config, result, keyCtx);
  // The plain pair flow recognizes the token-to-key upgrade on its own
  // (Phase 4 design 3.3): this install presented an old device token and the
  // relay registered keys (revoking that token), so the token line comes out
  // of .env entirely instead of being left blanked.
  const pairWasUpgrade = !!(result.keyRegistered && config.deviceToken);
  if (pairWasUpgrade) removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
  if (result.keyRegistered) {
    out(`配对成功：设备 ${result.deviceId}，身份钥已登记（指纹 ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}），本机不再使用设备令牌`);
    if (pairWasUpgrade) out("本机原以令牌配对：已顺带完成令牌→钥升级，.env 里的设备令牌行已删除（旧令牌已在 relay 侧作废）。");
    out(`钥文件：${keyCtx.file}（0600，含私钥，切勿外传）；.env 里只写了它的路径`);
    if (accountAckOf(keyCtx.keys, result.accountId)) out("本机持有本账号的内容钥 ACK（只存钥文件，从不打印）。");
    else if (result.hasKeyHolder === true) out("本账号已有持钥设备，本机尚未持有内容钥（ACK）：上线后会自动向持钥设备索取；若那台设备已不在，请在那台设备上处理，或走重新交付。");
    out("下一步：重启正在运行的 pi（扩展启动时读取钥文件），然后运行 attach 打开连接窗口。");
  } else {
    out(`配对成功：设备 ${result.deviceId}，令牌已写入 ${envPath}（令牌不打印，.env 权限 600）`);
    out("下一步：重启正在运行的 pi（扩展启动时读取令牌），然后运行 attach 打开连接窗口。");
  }
  return 0;
}

/* ---------- --upgrade-to-key: one-command token-to-key upgrade (Phase 4, K-2; design ch. 3.3) ----------
 * The mechanics shipped in Phase 1 (a pairing that presents keys + the old
 * token registers the keys and revokes the token row); this command is the
 * productized flow on top: preconditions, ensure keys, one pairing round,
 * old-relay detection, token-line removal, challenge-auth self-check. No
 * failure path ever deletes the key file — a retry reuses the same key, so
 * the roster never collects orphan fingerprints from aborted attempts. */

/**
 * --upgrade-to-key <code>: move this install from a device token to its
 * identity key. Returns 0 on success (and when already in key mode, with an
 * explanation); 1 when preconditions fail, the relay is too old, or the
 * post-upgrade self-check does not pass.
 */
async function upgradeMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("不知道 relay 地址：加上 --relay ws://<服务器>:7001，或先在 .env 里配 PI_REMOTE_RELAY");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }

  // Preconditions (design 3.3 step 1): the relay's anti-takeover check needs
  // the OLD device token presented alongside the new keys, so both a
  // deviceId and a token must be on disk; a usable key must NOT already be
  // bound to this device (that install is done), and a key file belonging to
  // a different device must never be presented for this one.
  const ks = deviceKeyState(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  if (ks.state === "corrupt") {
    error(ks.error && ks.error.message ? ks.error.message : String(ks.error));
    return 1;
  }
  if (ks.state === "mismatch") {
    error(`钥文件属于另一台设备（编号 ${ks.keys.deviceId}），不能拿来给本机升级：${ks.file}。先备份并移走该钥文件，再重新运行本命令；本机文件未做任何更改。`);
    return 1;
  }
  if (ks.state === "ok") {
    out(`本机已是钥模式（指纹 ${formatFingerprint(keyFingerprint(ks.keys.sign.pub))}），无需升级。`);
    if (config.deviceToken) {
      // Key mode is in effect but a token line is still on disk: dead weight
      // (the relay refuses token auth for key-registered devices) — remove
      // the whole line, like a completed upgrade would have.
      removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
      out("已顺带删除 .env 里残存的 PI_REMOTE_DEVICE_TOKEN 行（钥模式下它已无用）。");
    }
    return 0;
  }
  if (!config.deviceId) {
    error("本机还没有设备编号：先运行 " + initHint(platform) + " 并配对一次，拿到设备编号与令牌后再升级。");
    return 1;
  }
  if (!config.deviceToken) {
    error("本机没有设备令牌可供出示：升级校验需要旧令牌证明这台设备归你。没有令牌就直接 " + pairHint(platform) + " 重新配对——配对本身就会登记钥。");
    return 1;
  }

  // Step 2: ensure this install has identity keys (generated 0600 on first
  // use). An "unregistered" own key is reused as-is; a failed run keeps the
  // file, so a retry presents the SAME key and the roster never collects
  // orphan fingerprints from aborted attempts (design 3.3 step 6).
  let keyCtx = null;
  try {
    keyCtx = ensureDeviceKeys(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  out(keyCtx.created ? `已生成设备身份钥（指纹 ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}），钥文件：${keyCtx.file}（0600，含私钥，切勿外传）` : `使用本机已有的身份钥（指纹 ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}）`);

  // Step 3: one pairing round presenting keys + the old token together.
  out(`正在向 ${relay} 发起升级配对…`);
  const result = await requestPairing({
    relay,
    code: args.upgradeToKey,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    deviceToken: config.deviceToken,
    deviceKeys: keyCtx.keys,
    platform,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (!result.ok) {
    error(`升级配对失败（${result.code}）：${result.error}。钥文件已保留，修好后重跑本命令会复用同一把钥。`);
    return 1;
  }
  if (!result.keyRegistered) {
    // Step 4, old-relay detection: the relay ignored the keys field and
    // issued a fresh token instead of registering the keys. The upgrade did
    // NOT happen — say so loudly, keep the freshly issued token on disk so
    // the device stays online exactly as before, and leave the key file in
    // place for the retry after the relay is upgraded.
    persistPairResult(args, envPath, config, result, keyCtx);
    error("relay 版本太旧：它忽略了本机的钥登记请求，仍按令牌模式签发（升级未完成）。本机未做任何更改，设备仍以设备令牌在线；先升级服务器上的 relay，再重新运行本命令。");
    return 1;
  }

  // Step 5: keys are registered and the relay has revoked the token row.
  // Persist, then remove the token line outright (not blanked), then verify
  // live: a fresh challenge-response auth must come back classified "key".
  persistPairResult(args, envPath, config, result, keyCtx);
  removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
  const freshCfg = loadConfig(envPath, options.env || process.env, platform);
  const freshKeys = loadDeviceKeys(keyCtx.file) || keyCtx.keys;
  const probe = await (options.probeKeyAuth || probeKeyAuth)({
    relay,
    deviceId: result.deviceId,
    keys: freshKeys,
    platform,
    WebSocketImpl: options.WebSocketImpl,
    timeoutMs: options.timeoutMs,
  });
  if (freshCfg.deviceToken) {
    error("自检未过：.env 里仍读得到设备令牌（落盘可能被改回）。升级登记已在 relay 侧完成，请手动删掉 PI_REMOTE_DEVICE_TOKEN 这一行后运行 " + doctorHint(platform) + " 复查。");
    return 1;
  }
  if (!probe.ok || probe.auth !== "key") {
    error(`自检未过：钥已登记、令牌行已删，但向 relay 做的挑战-签名鉴权没有按钥模式通过（${probe.code || "auth=" + String(probe.auth)}${probe.error ? "：" + probe.error : ""}）。请运行 ${doctorHint(platform)} 查看鉴权姿态，或重跑本命令。`);
    return 1;
  }
  out(`升级完成：设备 ${result.deviceId} 已切换为钥模式（指纹 ${formatFingerprint(keyFingerprint(freshKeys.sign.pub))}）。`);
  out("旧设备令牌已在 relay 侧作废，.env 里的令牌行已删除；自检通过：relay 按挑战-签名认这台设备（auth=key）。");
  if (accountAckOf(freshKeys, result.accountId)) out("本机持有本账号的内容钥 ACK（只存钥文件，从不打印）。");
  else if (result.hasKeyHolder === true) out("本账号已有持钥设备，本机尚未持有内容钥（ACK）：上线后会自动向持钥设备索取。");
  out("下一步：重启正在运行的 pi（扩展启动时读取钥文件），然后运行 attach 打开连接窗口。");
  return 0;
}

/* ---------- --link：pi 运行端出示二维码 / 对照码，手机确认后落盘 ----------
 * 流程（findings/qr-pairing-design.md §2/§3/§6）：本机连 relay 本地通道发 pair_request 申请码
 * （码仍由 relay 发行，与手输码同一张表、同一 TTL、一次性），终端 + 本机窗口页出示二维码；
 * 手机扫码在 viewer 落地页批准后，relay 沿这条等待连接回 pair_result，本机复用 persistPairResult 落盘。
 * 二维码只是码的搬运工：码绑定这条连接，连接断开即失效；手输 --pair 长期保留为兜底。
 */

let qrLibCache = null;
/** vendored 二维码编码器（deploy/qrcode.js）；部署包缺文件时返回 null，出示自动降级为只打印链接 + 码 */
function loadQrLib() {
  if (qrLibCache) return qrLibCache;
  try {
    qrLibCache = require("../qrcode.js");
  } catch {
    qrLibCache = null;
  }
  return qrLibCache;
}

function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

/** 终端出示：字符二维码（带 4 模块静区）+ 链接全文 + 格式化码 + 核对字 + 防转发提示。
 *  版本过高或渲染宽度超限时降级为只打印链接 + 码（窗口页里仍有真码大图）。 */
function printLinkOffer(state, { out, terminalWidth }) {
  const qr = loadQrLib();
  let svg = "";
  let lines = null;
  if (qr) {
    try {
      const m = qr.createQrMatrix(state.url);
      svg = qr.matrixToSvg(m.modules);
      if (m.version <= 16) {
        const rendered = qr.matrixToTerminalLines(m.modules, { quiet: 4 });
        if (rendered.length && rendered[0].length <= terminalWidth) lines = rendered;
      }
    } catch {}
  }
  state.qrSvg = svg;
  out("");
  out("用手机扫一扫下面的二维码，在手机上确认后，这台设备就链接好了：");
  if (lines) {
    for (const line of lines) out(line);
  } else {
    out("（终端里没画二维码：窗口太窄、链接太长或编码器不可用。用下面的链接和对照码，或打开图形窗口看大图二维码）");
  }
  out("");
  out("扫不了码时，用手机浏览器打开这个链接，再输入对照码：");
  out("  " + state.url);
  out("设备对照码：" + state.codeFormatted);
  if (state.checkDigits) out("核对字：" + state.checkDigits + "（手机确认页会显示同一个核对字，对上再点确认）");
  out(`链接码只能用一次，到期作废（剩余约 ${formatRemain(state.expiresAt - Date.now())}）；不要拍照转发给别人。`);
}

/** 窗口页轮询 /state 的数据面：只放出示所需字段，令牌永不进这个通道 */
function linkWindowStateJson(state) {
  return {
    phase: state.phase,
    deviceName: state.deviceName,
    platformLabel: state.platformLabel,
    codeFormatted: state.codeFormatted || "",
    checkDigits: state.checkDigits || "",
    qrSvg: state.qrSvg || "",
    url: state.url || "",
    expiresAt: state.expiresAt || 0,
    ttlMs: state.ttlMs || 0,
    serverNow: Date.now(),
  };
}

/**
 * 链接窗口页（用户定版设计：qr-window-design，四态同窗切换）。
 * 服务端只负责把当前 state 烤进首屏 JSON，之后页面每 900ms 轮询 /state 换态；
 * 二维码是真码 SVG（qrcode.js 矩阵渲染，含 4 模块静区、深码浅底），倒计时以 expiresAt 为准。
 */
function renderLinkPage(state) {
  const initial = JSON.stringify(linkWindowStateJson(state)).replace(/</g, "\\u003c");
  const deviceName = escapeHtml(state.deviceName || "");
  const platform = escapeHtml(state.platformLabel || "");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pi-Remote · 链接这台设备</title>
<style>
  :root{
    --page-bg:#0e0e10; --main-bg:rgba(20,20,23,.55);
    --t1:#ededf0; --t2:#c9c9cf; --t3:#a9a9b1; --t4:#7c7c84; --t5:#5f5f66;
    --ic:#8e8e96; --ink:#ececf1;
    --line:rgba(255,255,255,.08); --card-line:rgba(255,255,255,.07);
    --accent:#a78bfa; --wait:#e0a63f; --ok:#3fb96f;
    --hover:rgba(255,255,255,.045); --sel:rgba(255,255,255,.07);
    --font:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,"Roboto Mono",monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box;}
  body{ font-family:var(--font); color:var(--t1); background:var(--page-bg); -webkit-font-smoothing:antialiased; }
  .stage{
    min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:34px 20px 56px;
    background:
      radial-gradient(880px 520px at 10% -8%, rgba(106,74,224,.16), rgba(106,74,224,0) 60%),
      radial-gradient(760px 520px at 96% 108%, rgba(47,90,160,.12), rgba(47,90,160,0) 62%),
      linear-gradient(160deg,#17181b 0%,#0e0e10 58%,#101013 100%);
  }
  .win{
    width:400px; max-width:92vw; border-radius:16px; overflow:hidden; background:var(--main-bg);
    -webkit-backdrop-filter:blur(28px) saturate(1.2); backdrop-filter:blur(28px) saturate(1.2);
    border:1px solid var(--line); box-shadow:0 24px 64px rgba(0,0,0,.5), 0 4px 16px rgba(0,0,0,.35);
  }
  .whead{ display:flex; align-items:flex-start; padding:20px 22px 0; }
  .whead .tt{ flex:1; min-width:0; }
  .whead h1{ font-size:15px; font-weight:600; color:var(--t1); line-height:21px; }
  .whead .sub{ margin-top:3px; font-size:12.5px; line-height:17px; color:var(--t3); }
  .xbtn{
    width:26px; height:26px; flex:none; margin:-2px -4px 0 10px; border:0; border-radius:6px;
    background:transparent; color:var(--ic); cursor:pointer; display:flex; align-items:center; justify-content:center;
  }
  .xbtn:hover{ background:var(--hover); color:var(--t1); }
  .devrow{ margin:16px 22px 0; display:flex; align-items:center; gap:10px; background:rgba(255,255,255,.05); border-radius:10px; padding:9px 12px; }
  .devtile{ width:30px; height:30px; flex:none; border-radius:8px; background:rgba(255,255,255,.09); color:#dcdce0; display:flex; align-items:center; justify-content:center; }
  .devrow .dn{ flex:1; min-width:0; }
  .devrow .dn .n{ font-size:13.5px; font-weight:600; color:var(--t1); line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .devrow .dn .m{ font-size:11.5px; color:var(--t4); line-height:15px; margin-top:1px; }
  .ondot{ width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; }
  .devrow .st{ font-size:11.5px; color:var(--t3); flex:none; }
  .wbody{ padding:20px 22px 22px; }
  .qrcard{ position:relative; width:260px; margin:0 auto; border-radius:12px; background:#f4f4f5; padding:26px; box-shadow:0 2px 10px rgba(0,0,0,.35); }
  .qrbox{ width:208px; height:208px; }
  .qrbox svg{ display:block; width:208px; height:208px; }
  .qrcard .veil{
    position:absolute; inset:0; border-radius:12px; display:none;
    align-items:center; justify-content:center; flex-direction:column; gap:9px;
    background:rgba(16,16,18,.58); color:#f2f2f4; text-align:center; padding:0 18px;
  }
  .qrcard .veil.show{ display:flex; }
  .qrcard .veil .vt{ font-size:13.5px; font-weight:600; line-height:19px; }
  .qrcard .veil .vs{ font-size:11.5px; line-height:16px; color:rgba(242,242,244,.72); }
  .spin{ width:26px; height:26px; border-radius:50%; flex:none; border:3px solid rgba(255,255,255,.22); border-top-color:#fff; animation:sp 0.9s linear infinite; }
  @keyframes sp{ to{ transform:rotate(360deg);} }
  .qr-hint{ margin-top:14px; text-align:center; font-size:13px; line-height:18px; color:var(--t3); }
  .qr-hint b{ color:var(--t2); font-weight:600; }
  .is-expired .qrbox{ filter:grayscale(1); opacity:.28; }
  .is-processing .qrbox{ opacity:.35; }
  .divider{ height:1px; background:var(--card-line); margin:20px 0 16px; }
  .codelab{ display:flex; align-items:baseline; justify-content:space-between; }
  .codelab .lb{ font-size:11px; letter-spacing:.12em; color:var(--t4); text-transform:uppercase; }
  .codelab .alt{ font-size:11.5px; color:var(--t5); }
  .coderow{ margin-top:8px; display:flex; align-items:center; gap:8px; }
  .code{
    flex:1; text-align:center; font-family:var(--mono); font-size:27px; font-weight:600; letter-spacing:3px; color:var(--ink);
    line-height:36px; background:rgba(255,255,255,.04); border:1px solid var(--card-line); border-radius:10px; padding:7px 4px 8px;
  }
  .code .dash{ color:var(--t5); }
  .is-expired .code{ color:var(--t5); text-decoration:line-through; text-decoration-thickness:1px; }
  .copybtn{
    width:38px; height:38px; flex:none; border:1px solid var(--card-line); border-radius:10px;
    background:rgba(255,255,255,.04); color:var(--ic); cursor:pointer; display:flex; align-items:center; justify-content:center;
  }
  .copybtn:hover{ background:var(--hover); color:var(--t1); }
  .is-expired .copybtn, .is-processing .copybtn{ opacity:.35; pointer-events:none; }
  .cdrow{ margin-top:16px; display:flex; align-items:center; gap:10px; }
  .cdrow .ct{ font-size:12.5px; color:var(--t3); white-space:nowrap; }
  .cdrow .ct b{ font-family:var(--mono); font-weight:600; color:var(--t2); font-size:12.5px; }
  .cdrow .ct.warn b{ color:var(--wait); }
  .cdrow .ct .digits{ font-size:15px; color:var(--t1); }
  .track{ flex:1; height:3px; border-radius:99px; background:rgba(255,255,255,.09); overflow:hidden; }
  .track i{ display:block; height:100%; border-radius:99px; background:var(--accent); transition:width 1s linear; }
  .is-expired .track i{ background:var(--t5); }
  .foot{ margin-top:14px; font-size:11.5px; line-height:16px; color:var(--t5); }
  .actions{ margin-top:18px; display:flex; gap:8px; }
  .btn{
    flex:1; height:36px; border-radius:9px; border:0; cursor:pointer; font-family:var(--font); font-size:13.5px; font-weight:600;
    display:flex; align-items:center; justify-content:center; gap:7px;
  }
  .btn.pri{ background:#ececf1; color:#17181b; }
  .btn.pri:hover{ background:#ffffff; }
  .btn.ghost{ background:rgba(255,255,255,.06); color:var(--t2); flex:0 0 104px; }
  .btn.ghost:hover{ background:rgba(255,255,255,.09); color:var(--t1); }
  .okwrap{ padding:8px 0 2px; text-align:center; }
  .okring{
    width:64px; height:64px; margin:6px auto 0; border-radius:50%; border:2px solid var(--ok);
    display:flex; align-items:center; justify-content:center; color:var(--ok); box-shadow:0 0 0 8px rgba(63,185,111,.10);
  }
  .okwrap h2{ margin-top:16px; font-size:16px; font-weight:600; color:var(--t1); }
  .okwrap p{ margin-top:6px; font-size:13px; line-height:19px; color:var(--t3); }
  .okwrap .auto{ margin-top:12px; font-size:12px; color:var(--t5); }
  .okwrap .auto b{ font-family:var(--mono); color:var(--t3); font-weight:600; }
  .statepane{ display:none; }
  .statepane.on{ display:block; }
</style>
</head>
<body>
<div class="stage">
  <section class="win" id="win" aria-label="设备链接窗口">
    <div class="whead">
      <div class="tt">
        <h1>链接这台设备</h1>
        <div class="sub">用手机扫码，或在手机上输入对照码，把这台正在运行 pi 的设备链接到你的账号。</div>
      </div>
      <button class="xbtn" title="关闭" aria-label="关闭" onclick="doneClose()">
        <svg width="13" height="13" viewBox="0 0 14 14" fill="none"><path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
      </button>
    </div>
    <div class="devrow">
      <div class="devtile">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 14h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      </div>
      <div class="dn">
        <div class="n">${deviceName}</div>
        <div class="m">${platform} · pi 正在这台设备上运行</div>
      </div>
      <span class="ondot" title="在线"></span><span class="st">在线</span>
    </div>
    <div class="wbody">

      <div class="statepane on" data-pane="1">
        <div class="qrcard">
          <div class="qrbox"></div>
          <div class="veil" id="veilConn">
            <div class="spin"></div>
            <div class="vt">正在向 relay 申请链接码…</div>
            <div class="vs">马上就好</div>
          </div>
        </div>
        <div class="qr-hint">用手机相机或浏览器<b>扫一扫</b>上方二维码</div>
        <div class="divider"></div>
        <div class="codelab"><span class="lb">设备对照码</span><span class="alt">扫不了码时，在手机上输入这一枚</span></div>
        <div class="coderow">
          <div class="code paircode">····<span class="dash">-</span>····</div>
          <button class="copybtn" title="复制对照码" aria-label="复制对照码" onclick="copyCode()">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M11 5V3.6A1.6 1.6 0 0 0 9.4 2H3.6A1.6 1.6 0 0 0 2 3.6v5.8A1.6 1.6 0 0 0 3.6 11H5" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>
        <div class="cdrow" id="digitsrow" style="display:none">
          <span class="ct">核对字 <b class="digits"></b></span>
          <span class="ct" style="color:var(--t5)">手机确认页会显示同一个核对字，对上再点确认</span>
        </div>
        <div class="cdrow">
          <span class="ct cdtext">剩余 <b>--:--</b></span>
          <div class="track"><i class="cdbar"></i></div>
          <span class="ct" style="color:var(--t5)">到期自动失效</span>
        </div>
        <div class="foot">二维码与对照码是同一枚一次性链接码，只可使用一次；链接成功后立即失效。不要拍照转发给别人。</div>
      </div>

      <div class="statepane is-processing" data-pane="2">
        <div class="qrcard">
          <div class="qrbox"></div>
          <div class="veil show">
            <div class="spin"></div>
            <div class="vt">已扫码，正在完成链接…</div>
            <div class="vs">请在手机上确认链接这台设备</div>
          </div>
        </div>
        <div class="qr-hint">手机已打开链接页，<b>请在手机上确认</b></div>
        <div class="divider"></div>
        <div class="codelab"><span class="lb">设备对照码</span><span class="alt">已被手机领取，无需再输入</span></div>
        <div class="coderow">
          <div class="code paircode" style="color:var(--t4)">····<span class="dash">-</span>····</div>
          <button class="copybtn" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M11 5V3.6A1.6 1.6 0 0 0 9.4 2H3.6A1.6 1.6 0 0 0 2 3.6v5.8A1.6 1.6 0 0 0 3.6 11H5" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>
        <div class="cdrow">
          <span class="ct cdtext">剩余 <b>--:--</b></span>
          <div class="track"><i class="cdbar"></i></div>
          <span class="ct" style="color:var(--t5)">等待手机确认</span>
        </div>
        <div class="foot">如果不是你本人扫的码，请直接关闭这个窗口（或在终端按 Ctrl-C），这枚码会立即作废。</div>
      </div>

      <div class="statepane" data-pane="3">
        <div class="okwrap">
          <div class="okring">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none"><path d="M4.5 12.5l5 5L19.5 7" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </div>
          <h2>链接成功</h2>
          <p>这台设备已链接到你的账号。<br>现在可以在手机上查看并控制它的 pi 会话。</p>
          <div class="auto">窗口将在 <b id="autoclose">5</b> 秒后自动关闭</div>
        </div>
        <div class="actions">
          <button class="btn ghost" onclick="regen()">再链接一台</button>
          <button class="btn pri" onclick="doneClose()">完成</button>
        </div>
        <div class="foot" style="text-align:center">这枚链接码已使用并失效，截图留存也无法再次使用。</div>
      </div>

      <div class="statepane is-expired" data-pane="4">
        <div class="qrcard">
          <div class="qrbox"></div>
          <div class="veil show">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/><path d="M12 7v5.2l3.4 2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
            <div class="vt">这枚链接码已过期</div>
            <div class="vs">为安全起见，链接码到期后自动失效</div>
          </div>
        </div>
        <div class="qr-hint">二维码已失效，扫码不会有任何效果</div>
        <div class="divider"></div>
        <div class="codelab"><span class="lb">设备对照码</span><span class="alt">已失效</span></div>
        <div class="coderow">
          <div class="code paircode">····<span class="dash">-</span>····</div>
          <button class="copybtn" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none"><rect x="5" y="5" width="9" height="9" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M11 5V3.6A1.6 1.6 0 0 0 9.4 2H3.6A1.6 1.6 0 0 0 2 3.6v5.8A1.6 1.6 0 0 0 3.6 11H5" stroke="currentColor" stroke-width="1.3"/></svg>
          </button>
        </div>
        <div class="actions">
          <button class="btn pri" onclick="regen()">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89M13.5 1.8v2.6h-2.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>
            重新生成链接码
          </button>
        </div>
        <div class="foot">重新生成后，旧码彻底作废，只有新码有效。若按钮没反应，说明 attach 已经退出，回终端重新运行即可。</div>
      </div>

    </div>
  </section>
</div>
<script>
  var S = ${initial};
  var phase = "";
  var closeTimer = null;
  var closeLeft = 0;
  function el(id){ return document.getElementById(id); }
  function all(sel){ return Array.prototype.slice.call(document.querySelectorAll(sel)); }
  function setPane(n){
    all('.statepane').forEach(function(p){ p.classList.toggle('on', +p.getAttribute('data-pane') === n); });
  }
  function fmtRemain(ms){
    if (ms < 0) ms = 0;
    var s = Math.ceil(ms / 1000);
    var mm = String(Math.floor(s / 60)); var ss = String(s % 60);
    if (mm.length < 2) mm = '0' + mm;
    if (ss.length < 2) ss = '0' + ss;
    return mm + ':' + ss;
  }
  function tickCountdown(){
    if (!S.expiresAt) return;
    var remain = S.expiresAt - Date.now();
    var total = S.ttlMs > 0 ? S.ttlMs : 600000;
    all('.cdtext').forEach(function(t){
      t.innerHTML = '剩余 <b>' + fmtRemain(remain) + '</b>';
      t.classList.toggle('warn', remain <= 60000);
    });
    all('.cdbar').forEach(function(b){ b.style.width = Math.max(0, Math.min(100, remain / total * 100)) + '%'; });
    if (remain <= 0 && (phase === 'waiting' || phase === 'processing')) setPane(4);
  }
  function startCloseCountdown(){
    stopCloseCountdown();
    closeLeft = 5;
    var e = el('autoclose');
    if (e) e.textContent = closeLeft;
    closeTimer = setInterval(function(){
      closeLeft--;
      if (closeLeft <= 0){ stopCloseCountdown(); doneClose(); return; }
      if (e) e.textContent = closeLeft;
    }, 1000);
  }
  function stopCloseCountdown(){ if (closeTimer){ clearInterval(closeTimer); closeTimer = null; } }
  function applyState(s){
    S = s;
    if (s.qrSvg) all('.qrbox').forEach(function(b){
      if (b.getAttribute('data-svg') !== s.qrSvg){ b.innerHTML = s.qrSvg; b.setAttribute('data-svg', s.qrSvg); }
    });
    if (s.codeFormatted){
      var html = s.codeFormatted.replace('-', '<span class="dash">-</span>');
      all('.paircode').forEach(function(c){ c.innerHTML = html; });
    }
    var dr = el('digitsrow');
    if (dr) dr.style.display = s.checkDigits ? '' : 'none';
    if (s.checkDigits) all('.digits').forEach(function(d){ d.textContent = s.checkDigits; });
    el('veilConn').style.display = s.phase === 'connecting' ? 'flex' : 'none';
    if (s.phase !== phase){
      phase = s.phase;
      stopCloseCountdown();
      if (phase === 'done'){ setPane(3); startCloseCountdown(); }
      else if (phase === 'expired') setPane(4);
      else if (phase === 'processing') setPane(2);
      else setPane(1);
    }
    tickCountdown();
  }
  function regen(){ try { fetch('/regen', { method: 'POST' }); } catch (e) {} }
  function doneClose(){ try { window.close(); } catch (e) {} }
  function copyCode(){
    var t = (S.codeFormatted || '').replace(/-/g, '');
    if (t && navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).catch(function(){});
  }
  setInterval(tickCountdown, 250);
  setInterval(function(){
    fetch('/state').then(function(r){ return r.json(); }).then(applyState).catch(function(){});
  }, 900);
  applyState(S);
</script>
</body>
</html>`;
}

/** 本机窗口页服务：只绑 127.0.0.1 随机端口；GET / 出页面、GET /state 出状态、POST /regen 请求重新生成 */
function startLinkWindowServer(state, options = {}) {
  const onRegen = typeof options.onRegen === "function" ? options.onRegen : () => {};
  const server = http.createServer((request, response) => {
    try {
      const u = new URL(String(request.url || "/"), "http://127.0.0.1");
      if (request.method === "GET" && u.pathname === "/state") {
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify(linkWindowStateJson(state)));
        return;
      }
      if (request.method === "POST" && u.pathname === "/regen") {
        onRegen();
        response.writeHead(204, { "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (request.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end(renderLinkPage(state));
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("not found");
    } catch {
      try {
        response.writeHead(500);
        response.end();
      } catch {}
    }
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => {
          try {
            server.close();
          } catch {}
        },
      });
    });
  });
}

/**
 * 一轮 --link 尝试：连本地通道，第一帧发 pair_request，等 pair_request_result（onCode 出示），
 * 再等 pair_result（结果帧与 requestPairing 同形）。过期有三种到达方式——pair_expired 帧、
 * pair_result/error 带 pair_expired、本地到点——都归一成 { ok:false, code:"pair_expired", expired:true }。
 * relay 太旧不认识 pair_request（unknown_type）→ code:"unsupported"，调用方提示改用 --pair。
 */
function requestLinkAttempt({ relay, deviceId, deviceName, deviceToken, deviceKeys, platform = HOST_PLATFORM, WebSocketImpl, timeoutMs = PAIR_TIMEOUT_MS, onCode, onClaimed, registerAbort }) {
  return new Promise((resolve) => {
    let WS = WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        resolve({ ok: false, code: "internal", error: "无法加载 ws：" + (e && e.message ? e.message : e) });
        return;
      }
    }
    const expiredResult = () => ({
      ok: false,
      code: "pair_expired",
      expired: true,
      error: (PROTOCOL.errors.pair_expired && PROTOCOL.errors.pair_expired.message) || "链接码已过期，请重新生成",
    });
    let done = false;
    let ws;
    let expiryTimer = null;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      if (expiryTimer) clearTimeout(expiryTimer);
      try {
        ws && ws.close();
      } catch {}
      resolve(result);
    };
    const hardTimer = setTimeout(() => finish({ ok: false, code: "timeout", error: "relay 没有回应链接请求" }), timeoutMs);
    if (typeof registerAbort === "function") registerAbort(() => finish({ ok: false, code: "aborted", error: "已取消" }));
    try {
      ws = new WS(relay);
    } catch (e) {
      finish({ ok: false, code: "offline", error: "连不上 relay：" + (e && e.message ? e.message : e) });
      return;
    }
    const device = { name: deviceName || defaultDeviceName(platform), platform: platformId(platform) };
    if (deviceId) device.id = deviceId;
    // 重新链接已有设备时 relay 要核验旧令牌防接管：与 pair 帧同口径，device 内外各放一份
    if (deviceToken) device.deviceToken = String(deviceToken);
    // 带钥申请（阶段 1，relay 契约）：pop 必须绑一枚确定的码、而 relay 发码在申请之后——
    // 所以带钥时码由本机生成并随帧带上（frame.code），pop 签它；relay 验签后采用这枚码、
    // 核对字升级 SAS v2。不带钥的旧申请不带 code，relay 照旧发码、v1 核对字，逐字节不变。
    const selfCode = deviceKeys ? newDevicePairCode() : "";
    const onOpen = () => {
      try {
        const frame = { type: "pair_request", proto: PROTOCOL.proto, device };
        if (deviceToken) frame.deviceToken = String(deviceToken);
        if (deviceKeys) {
          frame.code = selfCode;
          frame.keys = { signPub: deviceKeys.sign.pub, boxPub: deviceKeys.box.pub, pop: signPairPop(deviceKeys, selfCode) };
        }
        ws.send(JSON.stringify(frame));
      } catch (e) {
        finish({ ok: false, code: "offline", error: "发送链接请求失败：" + (e && e.message ? e.message : e) });
      }
    };
    const onMessage = (data) => {
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (!frame || typeof frame.type !== "string") return;
      if (frame.type === "pair_request_result") {
        // 失败形态（relay 契约）：{ok:false, code:错误码, error}——这里的 code 是错误码不是配对码，别当码解析
        if (frame.ok === false) {
          finish({ ok: false, code: typeof frame.code === "string" && frame.code ? frame.code : "pair_invalid", error: frame.error || "relay 拒绝了链接请求" });
          return;
        }
        clearTimeout(hardTimer);
        const code = String(frame.code || "").toUpperCase().replace(/[\s-]+/g, "");
        const expiresAt = Number(frame.expiresAt) || 0;
        if (!code || !expiresAt) {
          finish({ ok: false, code: "pair_invalid", error: "relay 回的链接码不完整" });
          return;
        }
        const info = { code, expiresAt, checkDigits: frame.checkDigits == null ? "" : String(frame.checkDigits) };
        try {
          if (onCode) onCode(info);
        } catch {}
        expiryTimer = setTimeout(() => finish(expiredResult()), Math.max(0, expiresAt - Date.now()));
        return;
      }
      if (frame.type === "pair_claimed") {
        try {
          if (onClaimed) onClaimed();
        } catch {}
        return;
      }
      if (frame.type === "pair_expired") {
        finish(expiredResult());
        return;
      }
      if (frame.type === "pair_result") {
        const r = pairResultFromMsg(frame);
        if (r && r.ok) finish(r);
        else if ((frame.code || "") === "pair_expired") finish(expiredResult());
        else finish(r);
        return;
      }
      if (frame.type === "error" && typeof frame.code === "string") {
        if (frame.code === "unknown_type") {
          finish({ ok: false, code: "unsupported", error: "relay 版本太旧，不支持扫码链接（先升级服务器上的 relay）" });
        } else if (frame.code === "pair_expired") {
          finish(expiredResult());
        } else {
          finish({ ok: false, code: frame.code, error: frame.error || "relay 拒绝了链接请求" });
        }
      }
    };
    const onClose = () => finish({ ok: false, code: "offline", error: "等待链接时 relay 断开了连接" });
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("close", onClose);
      ws.on("error", () => {});
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {};
    }
  });
}

/** --link：向 relay 申请链接码 → 终端 + 本机窗口出示 → 等手机批准 → 复用 persistPairResult 落盘 */
async function linkMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("不知道 relay 地址：加上 --relay ws://<服务器>:7001，或先在 .env 里配 PI_REMOTE_RELAY");
    return 1;
  }
  if (options.enforceSafety === true) {
    const relaySafety = attachRelaySafetyError(relay, { allowRemote: args.allowRemote });
    if (relaySafety) {
      error(relaySafety);
      return 2;
    }
    if (!isLocalRelayHost(relayHostOf(relay) || "")) printRemoteRelayWarning(relay, envPath);
  }
  // 身份钥（阶段 1）：与 --pair 同口径——出示前确保本机有钥，损坏直接报错，不静默退回令牌路
  let keyCtx = null;
  try {
    keyCtx = ensureDeviceKeys(envPath, { env: options.env || process.env, deviceId: config.deviceId });
  } catch (e) {
    error(e && e.message ? e.message : String(e));
    return 1;
  }
  const deviceName = config.deviceName || defaultDeviceName(platform);
  const viewerPort = args.viewerPort || Number((options.env || process.env).PI_REMOTE_VIEWER_PORT) || 7002;
  // 本地模式下会被管家的当前出示源覆盖（见下方管家接入段），故用 let
  let viewer = viewerUrlFromRelay(relay, viewerPort);
  const state = {
    phase: "connecting",
    deviceName,
    platformLabel: platformLabel(platform),
    code: "",
    codeFormatted: "",
    checkDigits: "",
    url: "",
    qrSvg: "",
    expiresAt: 0,
    ttlMs: 0,
    issuedAt: 0,
  };
  // 免服务器模式的管家（下方接入）：非本地模式恒为 null，link 行为与旧版完全一致
  let keeper = null;

  // 窗口页「重新生成」/ 成功页「再链接一台」的等待者：linkMain 主循环在收尾态等它
  let regenResolve = null;
  const pokeRegen = (why) => {
    if (regenResolve) regenResolve(why || "regen");
  };
  const waitRegen = (ms) =>
    new Promise((resolve) => {
      if (!(ms > 0)) {
        resolve("timeout");
        return;
      }
      const timer = setTimeout(() => {
        regenResolve = null;
        resolve("timeout");
      }, ms);
      regenResolve = (why) => {
        clearTimeout(timer);
        regenResolve = null;
        resolve(why || "regen");
      };
    });

  let win = null;
  if (options.linkWindow !== false) {
    win = await startLinkWindowServer(state, { onRegen: () => pokeRegen("regen") });
    if (win && options.openBrowser !== false) openBrowserDefault(win.url, platform, options.spawnImpl || spawn);
  }

  let aborted = false;
  let abortAttempt = null;
  const signalSource = options.signalSource || process;
  const onSignal = () => {
    aborted = true;
    if (abortAttempt) abortAttempt();
    pokeRegen("abort");
  };
  const bindSignals = options.bindSignals !== false;
  if (bindSignals) {
    signalSource.on("SIGINT", onSignal);
    signalSource.on("SIGTERM", onSignal);
  }

  const terminalWidth = Number(options.terminalWidth) || (process.stdout && process.stdout.columns) || 80;

  // 免服务器模式：先当管家把本机 relay 拉起来（就绪后才发 pair_request，否则必然连空端口）；
  // --tunnel 时顺带开隧道，网址就绪后出示源变了——同一枚码换新地址重出示（码与地址无关，
  // 手机已经打开的确认页照常批准）。options.keeperFactory === null 时测试可显式关掉这段。
  if (options.keeperFactory !== null) {
    const info = localModeInfo(relay, options.root || ROOT);
    if (info.local || options.keeperFactory) {
      const factory = options.keeperFactory || ((keeperOptions) => createLocalKeeper(keeperOptions));
      keeper = factory({
        config: info.config || {},
        relay,
        root: options.root || ROOT,
        platform,
        out,
        env: options.env || process.env,
        stateFile: options.stateFile,
        healthz: options.healthz,
        spawnImpl: options.keeperSpawnImpl,
        spawnSyncImpl: options.spawnSyncImpl,
        readyTimeoutMs: options.readyTimeoutMs,
        lanDeps: options.lanDeps,
        resolveCloudflared: options.resolveCloudflared,
        tunnelSpawnImpl: options.tunnelSpawnImpl,
        tunnelHome: options.tunnelHome,
        onTunnel: (t) => {
          if (t.status === "failed") error(tunnelStatusLine(t));
        },
      });
    }
    if (keeper) {
      try {
        await keeper.ensureRelay();
      } catch (e) {
        error("本地 relay 没能启动：" + (e && e.message ? e.message : e));
        if (bindSignals) {
          signalSource.removeListener("SIGINT", onSignal);
          signalSource.removeListener("SIGTERM", onSignal);
        }
        if (win) win.close();
        await keeper.stop();
        return 1;
      }
      viewer = keeper.origin();
      keeper.setOnOriginChange(() => {
        if (!state.code || (state.phase !== "waiting" && state.phase !== "processing")) return;
        const next = keeper.origin() + "#pair=" + state.code;
        if (next === state.url) return;
        state.url = next;
        out("访问地址已更新（公网隧道已就绪）：同一枚链接码，改扫这个新地址的二维码——");
        printLinkOffer(state, { out, terminalWidth });
      });
      if (args.tunnel) Promise.resolve(keeper.startTunnel()).catch(() => {});
    }
  }

  out(`正在向 ${relay} 申请链接码…`);
  if (win) out(`链接窗口：${win.url}（只在本机 127.0.0.1 打开；没自动弹出来就把这个地址粘到浏览器里，或直接看终端）`);

  let exitCode = 1;
  try {
    for (;;) {
      state.phase = "connecting";
      state.code = "";
      state.codeFormatted = "";
      state.checkDigits = "";
      state.url = "";
      state.qrSvg = "";
      state.expiresAt = 0;
      state.ttlMs = 0;
      const result = await requestLinkAttempt({
        relay,
        deviceId: config.deviceId,
        deviceName,
        deviceToken: config.deviceToken,
        deviceKeys: keyCtx.keys,
        platform,
        WebSocketImpl: options.WebSocketImpl,
        timeoutMs: options.timeoutMs,
        registerAbort: (callback) => {
          abortAttempt = callback;
        },
        onClaimed: () => {
          state.phase = "processing";
        },
        onCode: (info) => {
          state.phase = "waiting";
          state.code = info.code;
          state.codeFormatted = formatPairCode(info.code);
          state.checkDigits = info.checkDigits;
          state.expiresAt = info.expiresAt;
          state.issuedAt = Date.now();
          state.ttlMs = Math.max(0, info.expiresAt - state.issuedAt);
          state.url = (keeper ? keeper.origin() : viewer) + "#pair=" + info.code;
          printLinkOffer(state, { out, terminalWidth });
        },
      });
      abortAttempt = null;
      if (aborted || result.code === "aborted") {
        out("已取消链接。");
        exitCode = 130;
        break;
      }
      if (result.ok) {
        persistPairResult(args, envPath, config, result, keyCtx);
        state.phase = "done";
        // Same auto-recognition as --pair (design 3.3): an old device token
        // was presented and keys got registered, so this link was also the
        // token-to-key upgrade — drop the token line instead of blanking it.
        const linkWasUpgrade = !!(result.keyRegistered && config.deviceToken);
        if (linkWasUpgrade) removeEnvVars(envPath, ["PI_REMOTE_DEVICE_TOKEN"]);
        if (result.keyRegistered) {
          out(`链接成功：设备 ${result.deviceId}，身份钥已登记（指纹 ${formatFingerprint(keyFingerprint(keyCtx.keys.sign.pub))}），本机不再使用设备令牌`);
          if (linkWasUpgrade) out("本机原以令牌配对：已顺带完成令牌→钥升级，.env 里的设备令牌行已删除（旧令牌已在 relay 侧作废）。");
          out(`钥文件：${keyCtx.file}（0600，含私钥，切勿外传）；.env 里只写了它的路径`);
          if (accountAckOf(keyCtx.keys, result.accountId)) out("本机持有本账号的内容钥 ACK（只存钥文件，从不打印）。");
          else if (result.hasKeyHolder === true) out("本账号已有持钥设备，本机尚未持有内容钥（ACK）：上线后会自动向持钥设备索取；若那台设备已不在，请在那台设备上处理，或走重新交付。");
          out("下一步：重启正在运行的 pi（扩展启动时读取钥文件），然后运行 attach 打开连接窗口。");
        } else {
          out(`链接成功：设备 ${result.deviceId}，令牌已写入 ${envPath}（令牌不打印，.env 权限 600）`);
          out("下一步：重启正在运行的 pi（扩展启动时读取令牌），然后运行 attach 打开连接窗口。");
        }
        const linger = options.doneLingerMs == null ? 6000 : Number(options.doneLingerMs);
        const why = await waitRegen(linger);
        if (why === "regen" && !aborted) continue;
        exitCode = aborted ? 130 : 0;
        break;
      }
      if (result.expired || result.code === "pair_expired") {
        state.phase = "expired";
        error("这枚链接码已过期，没有完成链接。");
        out("重新运行 " + linkHint(platform) + " 会生成新码；也可以改用手输配对码：" + pairHint(platform));
        const grace = options.regenGraceMs == null ? (win ? 30000 : 0) : Number(options.regenGraceMs);
        const why = grace > 0 ? await waitRegen(grace) : "timeout";
        if (why === "regen" && !aborted) {
          out("正在生成新的链接码…");
          continue;
        }
        exitCode = aborted ? 130 : 1;
        break;
      }
      error(`链接失败（${result.code}）：${result.error}`);
      if (result.code === "unsupported") error("改用手输配对码：" + pairHint(platform) + "（先在网页「添加设备」里生成配对码）");
      exitCode = 1;
      break;
    }
  } finally {
    if (bindSignals) {
      signalSource.removeListener("SIGINT", onSignal);
      signalSource.removeListener("SIGTERM", onSignal);
    }
    if (win) win.close();
    if (keeper) {
      try {
        await keeper.stop();
      } catch {}
    }
  }
  return exitCode;
}

/* ---------- 免服务器（本地）模式：attach 当管家 ----------
 * 设计 findings/local-tunnel-design.md §2/§3/§4/§5。模式判定：.env 的 relay 指向回环
 * 且仓库里有 relay/config.json（setup.cjs --local 的产物）。管家职责：拉起并看护本机 relay
 * （就绪之后才轮到控制器写状态文件放行扩展）、算局域网出示地址、按需（--tunnel / --share）
 * 开 Cloudflare quick tunnel 并换源重出示。relay 本体与协议零改动；隧道只穿 viewer 端口，
 * 本地通道（localPort）永不进隧道。隧道默认关：不开时行为与纯局域网完全一致。
 */

let cloudflaredLibCache;
function loadCloudflaredLib() {
  if (cloudflaredLibCache !== undefined) return cloudflaredLibCache;
  try {
    cloudflaredLibCache = require("../cloudflared.cjs");
  } catch {
    cloudflaredLibCache = null;
  }
  return cloudflaredLibCache;
}

const LOCAL_RELAY_READY_TIMEOUT_MS = 15000;
const RELAY_RESTART_MIN_MS = 2000;
const RELAY_RESTART_MAX_MS = 30000;
const KEEPER_STATE_NAME = "pi-remote-local.json";

/** 管家状态文件与连接窗口状态文件同目录（~/.pi/agent/）：记录自有 relay/隧道 pid 供残留清理与 doctor 核对 */
function keeperStatePath(environ = process.env) {
  return path.join(path.dirname(defaultAttachFile(environ)), KEEPER_STATE_NAME);
}

/** 读 relay/config.json（setup --local 的产物）；不存在/解析失败返回 null */
function readLocalRelayConfig(root = ROOT) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, "relay", "config.json"), "utf8"));
    return config && typeof config === "object" && !Array.isArray(config) ? config : null;
  } catch {
    return null;
  }
}

/**
 * local 模式判定：有本地 relay 配置 + relay 地址是回环 + 端口与配置的 localPort 对得上。
 * 端口对不上说明 .env 指的是另一个本地 relay（开发调试等），attach 不接管、不拉起、不杀。
 */
function localModeInfo(relayUrl, root = ROOT) {
  const configPath = path.join(root, "relay", "config.json");
  const config = readLocalRelayConfig(root);
  const info = {
    local: false,
    configExists: !!config,
    configPath,
    config,
    localPort: config ? Number(config.localPort) || 7001 : 7001,
    viewerPort: config ? Number(config.viewerPort) || 7002 : 7002,
  };
  if (!config || !relayUrl) return info;
  const host = relayHostOf(relayUrl);
  if (!host || !isLocalRelayHost(host)) return info;
  let port = 7001;
  try {
    port = Number(new URL(relayUrl).port) || 7001;
  } catch {
    return info;
  }
  info.local = port === info.localPort;
  return info;
}

const VIRTUAL_IFACE_TOKENS = ["utun", "tun", "tap", "vmnet", "vbox", "wsl", "docker", "loopback", "vethernet", "hyper-v", "virtual"];

/** 网卡打分（纯函数）：剔内部/非 IPv4/link-local；默认路由源地址置顶；虚拟网卡降分。高分在前。 */
function rankLanCandidates(interfaces, routeAddress = "") {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || item.internal) continue;
      if (item.family !== "IPv4" && item.family !== 4) continue;
      const address = String(item.address || "");
      const m = address.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (!m || m.slice(1).some((n) => Number(n) > 255)) continue;
      if (address.startsWith("169.254.")) continue;
      let score = 100;
      const lower = String(name).toLowerCase();
      if (VIRTUAL_IFACE_TOKENS.some((t) => lower.includes(t))) score -= 500;
      if (routeAddress && address === routeAddress) score += 1000;
      out.push({ name, address, score });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/** 默认路由源地址：UDP socket 只 connect 不发包，问操作系统「出门走哪块网卡」。失败/超时返回 "" */
function defaultRouteAddress(deps = {}) {
  return new Promise((resolve) => {
    let socket;
    try {
      socket = deps.createSocket ? deps.createSocket("udp4") : dgram.createSocket("udp4");
    } catch {
      resolve("");
      return;
    }
    let done = false;
    const finish = (addr) => {
      if (done) return;
      done = true;
      try {
        socket.close();
      } catch {}
      resolve(addr || "");
    };
    const timer = setTimeout(() => finish(""), deps.timeoutMs || 1000);
    try {
      socket.on("error", () => {
        clearTimeout(timer);
        finish("");
      });
      socket.connect(80, deps.target || "223.5.5.5", () => {
        clearTimeout(timer);
        let addr = "";
        try {
          addr = String(socket.address().address || "");
        } catch {}
        finish(addr);
      });
    } catch {
      clearTimeout(timer);
      finish("");
    }
  });
}

/** 局域网出示地址（只影响出示、不影响监听）：主地址 origin + 候选 origins + 备选 origins */
async function lanOrigin(viewerPort, deps = {}) {
  const port = Number(viewerPort) || 7002;
  const routeAddress = deps.defaultRouteAddress !== undefined ? deps.defaultRouteAddress : await defaultRouteAddress(deps);
  const interfaces = deps.networkInterfaces ? deps.networkInterfaces() : os.networkInterfaces();
  const ranked = rankLanCandidates(interfaces, routeAddress || "");
  let chosen = ranked.find((c) => routeAddress && c.address === routeAddress) || ranked[0] || null;
  if (!chosen && routeAddress) chosen = { name: "(默认路由)", address: routeAddress, score: 0 };
  const toOrigin = (address) => `http://${address}:${port}/`;
  return {
    address: chosen ? chosen.address : "",
    origin: chosen ? toOrigin(chosen.address) : "",
    candidates: ranked.map((c) => ({ name: c.name, address: c.address, origin: toOrigin(c.address) })),
    alternatives: ranked.filter((c) => !chosen || c.address !== chosen.address).map((c) => toOrigin(c.address)),
  };
}

/**
 * 当前出示源（纯函数，三级优先）：隧道网址 > 局域网地址（relay 在回环时） > viewerUrlFromRelay 推导。
 * lan 传 lanOrigin() 预先算好的 origin，保证本函数同步可用（状态行要同步调）。服务器模式行为与旧版一致。
 */
function currentViewerOrigin({ relay, viewerPort, tunnelUrl = "", lan = "" } = {}) {
  if (tunnelUrl) return String(tunnelUrl).replace(/\/?$/, "/");
  const derived = viewerUrlFromRelay(relay, viewerPort);
  if (lan && isLocalRelayHost(relayHostOf(relay) || "")) return lan;
  return derived;
}

/** GET http://127.0.0.1:<port>/healthz 是否 200（relay 的存活口径，不带任何令牌） */
function httpHealthz(port, timeoutMs = 1500, httpImpl = http) {
  return new Promise((resolve) => {
    let request;
    try {
      request = httpImpl.get({ host: "127.0.0.1", port: Number(port), path: "/healthz", timeout: timeoutMs }, (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      });
    } catch {
      resolve(false);
      return;
    }
    request.on("timeout", () => {
      request.destroy();
      resolve(false);
    });
    request.on("error", () => resolve(false));
  });
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

/** 进程命令行（核对残留 pid 是不是我们拉起的那个进程，防 pid 复用误杀）：Linux 读 /proc，darwin 用 ps，其他平台返回 ""=核对不了 */
function processCmdline(pid, platform = HOST_PLATFORM, spawnSyncImpl = spawnSync) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return "";
  try {
    if (platform === "linux") return fs.readFileSync(`/proc/${n}/cmdline`, "utf8").replace(/\0/g, " ");
    if (platform === "darwin") {
      const r = spawnSyncImpl("ps", ["-p", String(n), "-o", "command="], { encoding: "utf8", timeout: 3000 });
      return r && !r.error && r.status === 0 ? String(r.stdout || "") : "";
    }
  } catch {}
  return "";
}

/** 杀进程组（POSIX 子进程以 detached 拉起、自成一组；负 pid 连组收，不留孤儿）。win32 退回单进程 kill */
function killProcessGroup(child, signal, platform = HOST_PLATFORM, killImpl) {
  if (!child || child.pid == null) return;
  if (platform !== "win32") {
    try {
      (killImpl || ((pid, sig) => process.kill(pid, sig)))(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode != null || child.signalCode != null) {
      resolve(true);
      return;
    }
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(false);
      }
    }, timeoutMs);
    child.once("exit", () => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

/**
 * 本地 relay 管家。生命周期（设计 §2.2）：
 *   ensureRelay：清残留 → 探活（已有健康 relay 直接用、不接管不杀）→ spawn relay/server.js
 *                → 等 /healthz 就绪（超时抛错并带子进程输出尾巴）；自有 relay 退出按 2s→30s 退避重拉。
 *   startTunnel：按需开 quick tunnel（失败只报状态、绝不抛——隧道故障不影响局域网）。
 *   stop：先关隧道 → 再关自有 relay → 最后删管家状态文件。
 */
function createLocalKeeper(options = {}) {
  const root = options.root || ROOT;
  const config = options.config || {};
  const platform = options.platform || HOST_PLATFORM;
  const localPort = Number(config.localPort) || 7001;
  const viewerPort = Number(options.viewerPort) || Number(config.viewerPort) || 7002;
  const relay = options.relay || `ws://127.0.0.1:${localPort}`;
  const out = typeof options.out === "function" ? options.out : (line) => console.log(line);
  const spawnImpl = options.spawnImpl || spawn;
  const healthz = options.healthz || ((port) => httpHealthz(port, 1500, options.httpImpl));
  const readyTimeoutMs = options.readyTimeoutMs != null ? Number(options.readyTimeoutMs) : LOCAL_RELAY_READY_TIMEOUT_MS;
  const stateFile = options.stateFile || keeperStatePath(options.env || process.env);
  const relayEntry = path.join(root, "relay", "server.js");

  let active = false;
  let stopped = false;
  let relayChild = null;
  let relayOwned = false;
  let foreignOwner = false;
  let relayExitInfo = null;
  let outputTail = [];
  let restartTimer = null;
  let restartDelay = RELAY_RESTART_MIN_MS;
  let lan = { address: "", origin: "", candidates: [], alternatives: [] };
  let tunnel = null;
  let tunnelUrlValue = "";
  let tunnelStatus = "off";
  let wroteState = false;
  let originChangeCb = typeof options.onOriginChange === "function" ? options.onOriginChange : null;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function pushTail(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line) continue;
      outputTail.push(line);
      if (outputTail.length > 30) outputTail.shift();
    }
  }
  function tailText() {
    return outputTail.slice(-12).join("\n");
  }
  function notifyTunnel(info) {
    if (typeof options.onTunnel === "function") {
      try {
        options.onTunnel(info);
      } catch {}
    }
  }
  function fireOriginChange() {
    if (originChangeCb) {
      try {
        originChangeCb(origin());
      } catch {}
    }
  }
  function writeState() {
    try {
      writeJsonAtomic(stateFile, {
        ownerPid: process.pid,
        root,
        localPort,
        viewerPort,
        relayPid: relayChild ? relayChild.pid : 0,
        relayOwned,
        tunnelPid: tunnel && tunnel.child() ? tunnel.child().pid : 0,
        tunnelUrl: tunnelUrlValue,
        tunnelArgs: tunnel ? tunnel.args || [] : [],
        updatedAt: Date.now(),
      });
      wroteState = true;
    } catch {}
  }

  /** §5.4 残留清理：上个管家已死时，它拉起的 relay/cloudflared 是孤儿——命令行核对无误才收；
      管家还活着 → 标 foreign 不抢；核对不上（pid 复用/无关进程）→ 绝不误杀，只清记录。 */
  async function cleanupStale() {
    let rec = null;
    try {
      rec = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    } catch {
      return;
    }
    if (!rec || typeof rec !== "object") {
      removeQuiet(stateFile);
      return;
    }
    if (Number(rec.ownerPid) === process.pid) return;
    if (pidAlive(rec.ownerPid)) {
      foreignOwner = true;
      return;
    }
    const killed = [];
    const relayPid = Number(rec.relayPid);
    if (pidAlive(relayPid)) {
      const cmd = processCmdline(relayPid, platform, options.spawnSyncImpl || spawnSync);
      if (cmd && cmd.includes(relayEntry)) {
        try {
          process.kill(relayPid, "SIGTERM");
          killed.push(relayPid);
          out(`清理上次残留的本地 relay（pid ${relayPid}，上一个连接窗口已不在）`);
        } catch {}
      }
    }
    const tunnelPid = Number(rec.tunnelPid);
    if (pidAlive(tunnelPid)) {
      const cmd = processCmdline(tunnelPid, platform, options.spawnSyncImpl || spawnSync);
      if (cmd && cmd.includes("cloudflared")) {
        try {
          process.kill(tunnelPid, "SIGTERM");
          killed.push(tunnelPid);
        } catch {}
      }
    }
    removeQuiet(stateFile);
    // 等孤儿真的退场，免得探活/拉起撞上正在关闭的旧进程
    for (const pid of killed) {
      const deadline = Date.now() + 3000;
      while (pidAlive(pid) && Date.now() < deadline) await sleep(100);
    }
  }

  async function spawnRelayChild() {
    outputTail = [];
    relayExitInfo = null;
    const child = spawnImpl(process.execPath, [relayEntry], {
      cwd: root,
      detached: platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...(options.env || process.env) },
    });
    relayChild = child;
    relayOwned = true;
    if (child.stdout && typeof child.stdout.on === "function") child.stdout.on("data", pushTail);
    if (child.stderr && typeof child.stderr.on === "function") child.stderr.on("data", pushTail);
    if (typeof child.unref === "function") child.unref();
    child.on("error", () => {});
    child.on("exit", (code, signal) => {
      if (relayChild === child) relayChild = null;
      relayExitInfo = { code, signal };
      writeState();
      if (!stopped && active && relayOwned) scheduleRestart();
    });
    writeState();
    return child;
  }

  async function waitRelayReady() {
    const deadline = Date.now() + readyTimeoutMs;
    for (;;) {
      if (relayExitInfo) throw new Error(`本地 relay 启动后立刻退出（code ${relayExitInfo.code}）：\n${tailText()}`);
      if (await healthz(viewerPort)) return;
      if (Date.now() > deadline) throw new Error(`本地 relay ${Math.round(readyTimeoutMs / 1000)}s 内没就绪（http://127.0.0.1:${viewerPort}/healthz 没通）：\n${tailText()}`);
      await sleep(250);
    }
  }

  function scheduleRestart() {
    if (restartTimer || stopped || !active) return;
    const delay = restartDelay;
    restartDelay = Math.min(RELAY_RESTART_MAX_MS, restartDelay * 2);
    out(`本地 relay 退出了，${Math.round(delay / 1000)}s 后自动重拉（窗口不关，扩展会自己重连）`);
    restartTimer = setTimeout(async () => {
      restartTimer = null;
      if (stopped || !active) return;
      try {
        await spawnRelayChild();
        await waitRelayReady();
        restartDelay = RELAY_RESTART_MIN_MS;
        out("本地 relay 已恢复");
      } catch (e) {
        out("本地 relay 重拉失败：" + (e && e.message ? e.message : e));
        if (relayChild) {
          try {
            relayChild.kill("SIGKILL");
          } catch {}
          relayChild = null;
        }
        scheduleRestart();
      }
    }, delay);
    if (restartTimer.unref) restartTimer.unref();
  }

  async function killRelayChild() {
    const child = relayChild;
    relayChild = null;
    if (!child) return;
    killProcessGroup(child, "SIGTERM", platform, options.killImpl);
    const exited = await waitForExit(child, 3000);
    if (!exited) {
      killProcessGroup(child, "SIGKILL", platform, options.killImpl);
      await waitForExit(child, 1000);
    }
  }

  async function ensureRelay() {
    if (active) return { owned: relayOwned, healthy: await healthz(viewerPort), foreignOwner };
    active = true;
    await cleanupStale();
    lan = await lanOrigin(viewerPort, options.lanDeps);
    if (await healthz(viewerPort)) {
      relayOwned = false;
      return { owned: false, healthy: true, foreignOwner };
    }
    if (foreignOwner) {
      out("另一个连接窗口正在管理本地 relay，等它拉起即可（本窗口不重复拉）");
      return { owned: false, healthy: false, foreignOwner: true };
    }
    await spawnRelayChild();
    try {
      await waitRelayReady();
    } catch (e) {
      await killRelayChild();
      relayOwned = false;
      throw e;
    }
    return { owned: true, healthy: true, foreignOwner: false };
  }

  async function startTunnel() {
    if (tunnel) return { status: tunnelStatus, url: tunnelUrlValue };
    const cf = loadCloudflaredLib();
    if (!cf) {
      tunnelStatus = "failed";
      notifyTunnel({ status: "failed", url: "", error: "cloudflared 模块缺失（部署包里没有 deploy/cloudflared.cjs）" });
      return { status: "failed", url: "" };
    }
    tunnelStatus = "starting";
    notifyTunnel({ status: "starting", url: "" });
    let resolved;
    try {
      resolved = await (options.resolveCloudflared || ((o) => cf.resolveCloudflared(o)))({ log: out });
    } catch (e) {
      tunnelStatus = "failed";
      notifyTunnel({ status: "failed", url: "", error: e && e.message ? e.message : String(e) });
      return { status: "failed", url: "" };
    }
    if (stopped) return { status: "failed", url: "" };
    out(`隧道启动中（cloudflared ${resolved.version || cf.CLOUDFLARED_VERSION}，来源：${resolved.source === "path" ? "系统已装" : resolved.source}）…`);
    tunnel = (options.tunnelStartImpl || ((o) => cf.startTunnel(o)))({
      bin: resolved.bin,
      viewerPort,
      localPort,
      home: options.tunnelHome || path.join(os.homedir(), ".pi-remote", "cloudflared", "tunnel-home"),
      spawnImpl: options.tunnelSpawnImpl,
      onUrl: (url) => {
        tunnelUrlValue = url;
        writeState();
        fireOriginChange();
      },
      onReady: (url) => {
        tunnelStatus = "ready";
        notifyTunnel({ status: "ready", url: url || tunnelUrlValue });
      },
      onExit: () => {
        if (stopped) return;
        const had = tunnelUrlValue;
        tunnelUrlValue = "";
        writeState();
        // 就绪后掉线只有这一条通报路径；启动阶段退出不在这里报——ready 的拒绝带
        // cloudflared 输出尾巴（原因更具体），紧接着会到，别把同一件事报两遍
        if (tunnelStatus === "ready") {
          tunnelStatus = "failed";
          notifyTunnel({ status: "failed", url: "", error: "隧道进程退出了，已回落局域网地址" });
        }
        if (had) fireOriginChange();
      },
    });
    writeState();
    tunnel.ready.then(
      () => {},
      (e) => {
        if (stopped) return;
        if (tunnelStatus === "failed") return; // 已由 onExit（就绪后掉线）报过
        tunnelStatus = "failed";
        notifyTunnel({ status: "failed", url: "", error: e && e.message ? e.message : String(e) });
      },
    );
    return { status: tunnelStatus, url: tunnelUrlValue };
  }

  function origin() {
    return currentViewerOrigin({ relay, viewerPort, tunnelUrl: tunnelUrlValue, lan: lan.origin });
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    active = false;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    // 退出顺序（设计 §2.2）：先关隧道 → 再关自有 relay → 最后删管家状态文件
    if (tunnel) {
      const t = tunnel;
      tunnel = null;
      tunnelUrlValue = "";
      try {
        await t.stop();
      } catch {}
    }
    if (relayOwned) await killRelayChild();
    relayOwned = false;
    if (wroteState) {
      removeQuiet(stateFile);
      wroteState = false;
    }
  }

  /** 进程 exit 时的同步兜底：来不及 await stop() 时至少把信号发出去，不留孤儿进程 */
  function killAllSync() {
    try {
      if (tunnel && tunnel.child()) killProcessGroup(tunnel.child(), "SIGKILL", platform, options.killImpl);
    } catch {}
    try {
      if (relayOwned && relayChild) killProcessGroup(relayChild, "SIGKILL", platform, options.killImpl);
    } catch {}
  }

  return {
    ensureRelay,
    startTunnel,
    stop,
    killAllSync,
    origin,
    setOnOriginChange: (callback) => {
      originChangeCb = typeof callback === "function" ? callback : null;
    },
    lanInfo: () => lan,
    tunnelUrl: () => tunnelUrlValue,
    tunnelState: () => ({ status: tunnelStatus, url: tunnelUrlValue }),
    isRelayOwned: () => relayOwned,
    localPort,
    viewerPort,
    stateFile,
  };
}

/** 隧道状态 → 一句人话（ready/failed 才值得出声，starting 由调用方按场景决定） */
function tunnelStatusLine(t) {
  if (!t) return "";
  if (t.status === "ready") return `公网隧道已就绪：${t.url}（每次重启网址都会变；关掉窗口即关）`;
  if (t.status === "failed") return `公网隧道没开起来：${t.error || "未知原因"}（不影响局域网使用，手机连同一 Wi-Fi 照样能打开）`;
  if (t.status === "starting") return "公网隧道启动中…";
  return "";
}

/** 本地模式开窗时打印的访问地址行：局域网主地址 + 备选 + 无局域网时的兜底说明 */
function printLocalAccessLines(keeper, out) {
  const lan = keeper.lanInfo();
  if (lan.origin) {
    out(`局域网地址（手机连同一个 Wi-Fi 打开）：${lan.origin}`);
    if (lan.alternatives && lan.alternatives.length) out(`  手机打不开时试试：${lan.alternatives.join(" 、 ")}`);
  } else {
    out(`没探到可用的局域网地址（没连 Wi-Fi/网线？）：本机先用 http://127.0.0.1:${keeper.viewerPort}/ ，出门改用 --tunnel`);
  }
}

/* ---------- --share：只出示访问地址（不配对） ----------
 * 免服务器模式专用：管家拉起本机 relay + 按需开隧道，窗口页与终端并列出示
 * 局域网地址与隧道网址（各带二维码）。窗口骨架与 /state 轮询沿用 link 窗口的做法，
 * 样式令牌同一套（不另起设计体系）。窗口开着地址才有效，关窗即全停。
 */

function shareQrSvg(state, key, url) {
  if (!url) return "";
  state._svgCache = state._svgCache || {};
  const hit = state._svgCache[key];
  if (hit && hit.url === url) return hit.svg;
  let svg = "";
  const qr = loadQrLib();
  if (qr) {
    try {
      svg = qr.matrixToSvg(qr.createQrMatrix(url).modules);
    } catch {}
  }
  state._svgCache[key] = { url, svg };
  return svg;
}

/** 分享窗口 /state 数据面：双源地址 + 隧道状态；令牌永不进这个通道 */
function shareWindowStateJson(state) {
  const tunnelUrl = state.tunnel ? state.tunnel.url || "" : "";
  return {
    deviceName: state.deviceName || "",
    platformLabel: state.platformLabel || "",
    lanUrl: state.lanUrl || "",
    lanCandidates: state.lanCandidates || [],
    lanQrSvg: shareQrSvg(state, "lan", state.lanUrl || ""),
    tunnelStatus: state.tunnel ? state.tunnel.status || "off" : "off",
    tunnelUrl,
    tunnelQrSvg: shareQrSvg(state, "tunnel", tunnelUrl),
    tunnelError: state.tunnel && state.tunnel.error ? state.tunnel.error : "",
    serverNow: Date.now(),
  };
}

function renderSharePage(state) {
  const initial = JSON.stringify(shareWindowStateJson(state)).replace(/</g, "\\u003c");
  const deviceName = escapeHtml(state.deviceName || "");
  const platform = escapeHtml(state.platformLabel || "");
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Pi-Remote · 分享访问地址</title>
<style>
  :root{
    --page-bg:#0e0e10; --main-bg:rgba(20,20,23,.55);
    --t1:#ededf0; --t2:#c9c9cf; --t3:#a9a9b1; --t4:#7c7c84; --t5:#5f5f66;
    --ic:#8e8e96; --ink:#ececf1;
    --line:rgba(255,255,255,.08); --card-line:rgba(255,255,255,.07);
    --accent:#a78bfa; --wait:#e0a63f; --ok:#3fb96f;
    --font:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",sans-serif;
    --mono:ui-monospace,"SF Mono","Cascadia Mono",Consolas,"Roboto Mono",monospace;
  }
  *{margin:0;padding:0;box-sizing:border-box;}
  body{ font-family:var(--font); color:var(--t1); background:var(--page-bg); -webkit-font-smoothing:antialiased; }
  .stage{
    min-height:100vh; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:34px 20px 56px;
    background:
      radial-gradient(880px 520px at 10% -8%, rgba(106,74,224,.16), rgba(106,74,224,0) 60%),
      radial-gradient(760px 520px at 96% 108%, rgba(47,90,160,.12), rgba(47,90,160,0) 62%),
      linear-gradient(160deg,#17181b 0%,#0e0e10 58%,#101013 100%);
  }
  .win{
    width:400px; max-width:92vw; border-radius:16px; overflow:hidden; background:var(--main-bg);
    -webkit-backdrop-filter:blur(28px) saturate(1.2); backdrop-filter:blur(28px) saturate(1.2);
    border:1px solid var(--line); box-shadow:0 24px 64px rgba(0,0,0,.5), 0 4px 16px rgba(0,0,0,.35);
  }
  .whead{ display:flex; align-items:flex-start; padding:20px 22px 0; }
  .whead .tt{ flex:1; min-width:0; }
  .whead h1{ font-size:15px; font-weight:600; color:var(--t1); line-height:21px; }
  .whead .sub{ margin-top:3px; font-size:12.5px; line-height:17px; color:var(--t3); }
  .devrow{ margin:16px 22px 0; display:flex; align-items:center; gap:10px; background:rgba(255,255,255,.05); border-radius:10px; padding:9px 12px; }
  .devtile{ width:30px; height:30px; flex:none; border-radius:8px; background:rgba(255,255,255,.09); color:#dcdce0; display:flex; align-items:center; justify-content:center; }
  .devrow .dn{ flex:1; min-width:0; }
  .devrow .dn .n{ font-size:13.5px; font-weight:600; color:var(--t1); line-height:18px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .devrow .dn .m{ font-size:11.5px; color:var(--t4); line-height:15px; margin-top:1px; }
  .ondot{ width:7px; height:7px; border-radius:50%; background:var(--ok); flex:none; }
  .devrow .st{ font-size:11.5px; color:var(--t3); flex:none; }
  .wbody{ padding:20px 22px 22px; }
  .seclab{ display:flex; align-items:baseline; justify-content:space-between; margin-bottom:10px; }
  .seclab .lb{ font-size:11px; letter-spacing:.12em; color:var(--t4); text-transform:uppercase; }
  .seclab .alt{ font-size:11.5px; color:var(--t5); }
  .seclab .alt.ready{ color:var(--ok); }
  .seclab .alt.waiting{ color:var(--wait); }
  .qrcard{ position:relative; width:260px; margin:0 auto; border-radius:12px; background:#f4f4f5; padding:26px; box-shadow:0 2px 10px rgba(0,0,0,.35); }
  .qrbox{ width:208px; height:208px; }
  .qrbox svg{ display:block; width:208px; height:208px; }
  .qrbox .empty{ width:208px; height:208px; display:flex; align-items:center; justify-content:center; color:#55555c; font-size:12.5px; text-align:center; padding:0 18px; line-height:19px; }
  .urlbox{
    margin-top:12px; text-align:center; font-family:var(--mono); font-size:13px; color:var(--ink);
    background:rgba(255,255,255,.04); border:1px solid var(--card-line); border-radius:10px; padding:9px 8px;
    word-break:break-all; line-height:19px;
  }
  .urlbox.dim{ color:var(--t5); font-family:var(--font); }
  .divider{ height:1px; background:var(--card-line); margin:22px 0 18px; }
  .cand{ margin-top:8px; text-align:center; font-size:11.5px; line-height:17px; color:var(--t5); word-break:break-all; }
  .foot{ margin-top:14px; font-size:11.5px; line-height:16px; color:var(--t5); }
</style>
</head>
<body>
<div class="stage">
  <section class="win" aria-label="分享访问地址窗口">
    <div class="whead">
      <div class="tt">
        <h1>分享访问地址</h1>
        <div class="sub">这台电脑正以免服务器模式运行 Pi-Remote。出门用公网地址，在家用局域网地址，手机扫码或输入网址打开。</div>
      </div>
    </div>
    <div class="devrow">
      <div class="devtile">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" stroke="currentColor" stroke-width="1.3"/><path d="M5.5 14h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>
      </div>
      <div class="dn">
        <div class="n">${deviceName}</div>
        <div class="m">${platform} · 免服务器（本地）模式</div>
      </div>
      <span class="ondot" title="在线"></span><span class="st">在线</span>
    </div>
    <div class="wbody">
      <div class="seclab"><span class="lb">公网地址 · 出门用</span><span class="alt" id="tstatus">隧道启动中…</span></div>
      <div class="qrcard"><div class="qrbox" id="tqr"><div class="empty">隧道就绪后这里会出现二维码</div></div></div>
      <div class="urlbox dim" id="turl">正在向 Cloudflare 申请这次的网址…</div>
      <div class="foot">公网网址每次重启都会变，变了请重新看这个页面；关掉 attach 窗口，隧道立即关闭，网址随即失效。</div>
      <div class="divider"></div>
      <div class="seclab"><span class="lb">局域网地址 · 同一 Wi-Fi</span><span class="alt">在家用这个，不用等隧道</span></div>
      <div class="qrcard"><div class="qrbox" id="lqr"><div class="empty">没有可用的局域网地址</div></div></div>
      <div class="urlbox" id="lurl"></div>
      <div class="cand" id="lcand"></div>
      <div class="foot">只有 viewer 端口会经隧道对外，本地通道永远只留在这台电脑上。打开页面要输入的 viewer 令牌就是门锁：地址只给信任的人。</div>
    </div>
  </section>
</div>
<script>
  var S = ${initial};
  function el(id){ return document.getElementById(id); }
  function setQr(id, svg){
    var box = el(id);
    if (!box) return;
    if (svg){
      if (box.getAttribute('data-svg') !== svg){ box.innerHTML = svg; box.setAttribute('data-svg', svg); }
    }
  }
  function applyState(s){
    S = s;
    var ts = el('tstatus'), tu = el('turl');
    if (s.tunnelStatus === 'ready'){
      ts.textContent = '已就绪'; ts.className = 'alt ready';
      tu.textContent = s.tunnelUrl; tu.className = 'urlbox';
      setQr('tqr', s.tunnelQrSvg);
    } else if (s.tunnelStatus === 'failed'){
      ts.textContent = '没开起来'; ts.className = 'alt waiting';
      tu.textContent = s.tunnelError || '隧道没能建立，局域网地址照常可用'; tu.className = 'urlbox dim';
    } else if (s.tunnelStatus === 'starting'){
      ts.textContent = '启动中…'; ts.className = 'alt waiting';
    } else {
      ts.textContent = '未开启'; ts.className = 'alt';
      tu.textContent = '隧道未开启'; tu.className = 'urlbox dim';
    }
    if (s.lanUrl){
      el('lurl').textContent = s.lanUrl;
      setQr('lqr', s.lanQrSvg);
      el('lcand').textContent = (s.lanCandidates && s.lanCandidates.length)
        ? '打不开时试试：' + s.lanCandidates.join(' 、 ') : '';
    } else {
      el('lurl').textContent = '没有可用的局域网地址（没连 Wi-Fi/网线？）';
      el('lurl').className = 'urlbox dim';
    }
  }
  setInterval(function(){
    fetch('/state').then(function(r){ return r.json(); }).then(applyState).catch(function(){});
  }, 900);
  applyState(S);
</script>
</body>
</html>`;
}

/** 分享窗口服务：与 link 窗口同一骨架（只绑 127.0.0.1 随机端口，/state 轮询） */
function startShareWindowServer(state) {
  const server = http.createServer((request, response) => {
    try {
      const u = new URL(String(request.url || "/"), "http://127.0.0.1");
      if (request.method === "GET" && u.pathname === "/state") {
        response.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify(shareWindowStateJson(state)));
        return;
      }
      if (request.method === "GET" && (u.pathname === "/" || u.pathname === "/index.html")) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end(renderSharePage(state));
        return;
      }
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("not found");
    } catch {
      try {
        response.writeHead(500);
        response.end();
      } catch {}
    }
  });
  return new Promise((resolve) => {
    server.once("error", () => resolve(null));
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => {
          try {
            server.close();
          } catch {}
        },
      });
    });
  });
}

/** 终端打印一条网址的字符二维码（太长/太窄时降级为只印网址） */
function printUrlQr(url, { out, terminalWidth }) {
  const qr = loadQrLib();
  if (!qr || !url) return;
  try {
    const m = qr.createQrMatrix(url);
    if (m.version > 16) return;
    const lines = qr.matrixToTerminalLines(m.modules, { quiet: 4 });
    if (lines.length && lines[0].length <= terminalWidth) {
      for (const line of lines) out(line);
    }
  } catch {}
}

function printShareOffer(state, { out, terminalWidth }) {
  out("");
  if (state.lanUrl) {
    out("局域网地址（手机连同一个 Wi-Fi，扫一扫或输入网址）：");
    printUrlQr(state.lanUrl, { out, terminalWidth });
    out("  " + state.lanUrl);
    if (state.lanCandidates && state.lanCandidates.length) out(`  手机打不开时试试：${state.lanCandidates.join(" 、 ")}`);
  } else {
    out("没探到可用的局域网地址（没连 Wi-Fi/网线？），先用下面的公网地址。");
  }
}

function printTunnelOffer(url, { out, terminalWidth }) {
  out("");
  out("公网地址（出门也能打开，手机扫一扫）：");
  printUrlQr(url, { out, terminalWidth });
  out("  " + url);
  out("这个网址每次重启都会变；关掉 attach 窗口，隧道立即关闭、网址随即失效。");
}

/** --share：本地模式专用。管家拉起 relay + 开隧道，只出示双源地址，常驻到 Ctrl-C */
async function shareMain(args, envPath, options = {}) {
  const out = options.writeOut || ((line) => console.log(line));
  const error = options.writeErr || ((line) => console.error(line));
  const platform = options.platform || HOST_PLATFORM;
  const root = options.root || ROOT;
  const terminalWidth = Number(options.terminalWidth) || (process.stdout && process.stdout.columns) || 80;
  const config = loadConfig(envPath, options.env || process.env, platform);
  const relay = args.relay || config.relay;
  if (!relay) {
    error("不知道 relay 地址：先运行 node deploy/setup.cjs --local 初始化免服务器模式");
    return 1;
  }
  const info = localModeInfo(relay, root);
  if (!info.local) {
    error("--share 只用于免服务器（本地 relay）模式：当前 .env 的 relay 不是本机本地模式。");
    error("  先运行 node deploy/setup.cjs --local 生成本地配置，再运行 attach --share。");
    return 1;
  }
  const state = {
    deviceName: config.deviceName || defaultDeviceName(platform),
    platformLabel: platformLabel(platform),
    lanUrl: "",
    lanCandidates: [],
    tunnel: { status: "off", url: "", error: "" },
  };
  let tunnelPrinted = false;
  const factory = options.keeperFactory || ((o) => createLocalKeeper(o));
  const keeper = factory({
    config: info.config,
    relay,
    root,
    platform,
    out,
    env: options.env || process.env,
    stateFile: options.stateFile,
    healthz: options.healthz,
    spawnImpl: options.spawnImpl,
    spawnSyncImpl: options.spawnSyncImpl,
    readyTimeoutMs: options.readyTimeoutMs,
    lanDeps: options.lanDeps,
    resolveCloudflared: options.resolveCloudflared,
    tunnelSpawnImpl: options.tunnelSpawnImpl,
    tunnelHome: options.tunnelHome,
    onTunnel: (t) => {
      state.tunnel.status = t.status;
      if (t.url) state.tunnel.url = t.url;
      if (t.error) state.tunnel.error = t.error;
      const line = tunnelStatusLine(t);
      if (line) out(line);
      if (t.status === "ready" && t.url && !tunnelPrinted) {
        tunnelPrinted = true;
        printTunnelOffer(t.url, { out, terminalWidth });
      }
    },
  });

  let win = null;
  let aborted = false;
  const signalSource = options.signalSource || process;
  const bindSignals = options.bindSignals !== false;
  let resolveWait = null;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });
  const onSignal = () => {
    aborted = true;
    if (resolveWait) resolveWait();
  };
  if (bindSignals) {
    signalSource.on("SIGINT", onSignal);
    signalSource.on("SIGTERM", onSignal);
  }
  try {
    let ensured;
    try {
      ensured = await keeper.ensureRelay();
    } catch (e) {
      error("本地 relay 没能启动：" + (e && e.message ? e.message : e));
      return 1;
    }
    const lan = keeper.lanInfo();
    state.lanUrl = lan.origin;
    state.lanCandidates = lan.alternatives;
    out(ensured.owned ? "免服务器模式：本地 relay 已拉起" : "免服务器模式：本地 relay 已在运行（不是本窗口拉起的，不接管）");
    if (options.shareWindow !== false) {
      win = await startShareWindowServer(state);
      if (win && options.openBrowser !== false) openBrowserDefault(win.url, platform, options.spawnImplForBrowser || spawn);
    }
    printShareOffer(state, { out, terminalWidth });
    if (win) out(`分享窗口：${win.url}（只在本机 127.0.0.1 打开；隧道网址就绪后页面会自动更新）`);
    state.tunnel.status = "starting";
    await keeper.startTunnel();
    out("分享中：这个窗口开着，上面两个地址就有效；按 Ctrl-C 关闭（隧道与本地 relay 一并停）。");
    await waitPromise;
  } finally {
    if (bindSignals) {
      signalSource.removeListener("SIGINT", onSignal);
      signalSource.removeListener("SIGTERM", onSignal);
    }
    if (win) win.close();
    await keeper.stop();
  }
  return aborted ? 130 : 0;
}

module.exports = {
  doctorMain,
  persistPairResult,
  pairMain,
  upgradeMain,
  loadQrLib,
  escapeHtml,
  printLinkOffer,
  linkWindowStateJson,
  renderLinkPage,
  startLinkWindowServer,
  requestLinkAttempt,
  linkMain,
  loadCloudflaredLib,
  LOCAL_RELAY_READY_TIMEOUT_MS,
  RELAY_RESTART_MIN_MS,
  RELAY_RESTART_MAX_MS,
  KEEPER_STATE_NAME,
  keeperStatePath,
  readLocalRelayConfig,
  localModeInfo,
  VIRTUAL_IFACE_TOKENS,
  rankLanCandidates,
  defaultRouteAddress,
  lanOrigin,
  currentViewerOrigin,
  httpHealthz,
  pidAlive,
  processCmdline,
  killProcessGroup,
  waitForExit,
  createLocalKeeper,
  tunnelStatusLine,
  printLocalAccessLines,
  shareQrSvg,
  shareWindowStateJson,
  renderSharePage,
  startShareWindowServer,
  printUrlQr,
  printShareOffer,
  printTunnelOffer,
  shareMain,
};
