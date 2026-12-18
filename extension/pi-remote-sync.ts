// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs — DO NOT EDIT DIRECTLY.

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";

// ================ [source: extension/src/constants.ts] ================
/**
 * pi-remote-sync —— 跑在本机 pi 进程内的多端同步扩展。
 *
 * 做三件事：
 *   1. 读：把当前会话的生命周期/消息事件实时转发给 relay（→ 手机/其他浏览器）
 *   2. 写：把 relay 转来的远程消息用 pi.sendUserMessage() 注入当前会话
 *      （忙碌时自动降级 steer，与 TUI 行为一致；模型作为普通 user message 处理）
 *   3. 快照：新订阅方接入时下发 getBranch() 全量消息
 *   4. 遥控：命令面与 pi 官方 RPC（docs/rpc-commands.md）对齐——状态/模型/思考级别/
 *      压缩/队列/会话操作全套；pi 有接口的直连，没有进程内接口的明确报不支持
 *
 * 配置（环境变量）：
 *   PI_REMOTE_RELAY         relay 的 WS 地址，如 ws://127.0.0.1:7001
 *   PI_REMOTE_TOKEN         local 通道共享 token（与 relay 的 localToken 一致）
 *   PI_REMOTE_LABEL         已不读取：设备标签不能当会话标题（房间 label = 会话名，未命名用工作区目录名）
 *   PI_REMOTE_ACCOUNT       账户，缺省 admin
 *   PI_REMOTE_DEVICE_ID     本机设备编号（uuid，attach --init 写入）。缺省则房间归「未登记设备」，
 *                           且连接窗口匹配不上，扩展不会连接
 *   PI_REMOTE_DEVICE_TOKEN  配对换来的设备令牌（attach --pair 写入）。与 DEVICE_ID 配套时，
 *                           只有它、没有共享 TOKEN 也能连
 *   PI_REMOTE_DEVICE_NAME   设备显示名，缺省按平台：Windows / Mac / Linux
 *   PI_REMOTE_DEVICE_KEY_FILE 可选，设备钥文件路径（attach 写入，只有路径、钥料在文件里）。
 *     文件有效时走挑战-签名鉴权（加密阶段 1）；缺失/损坏回退令牌鉴权并在日志里明示
 *   PI_REMOTE_PROJECTS      会话清单要扫描的项目目录，分号分隔
 *   PI_REMOTE_ATTACH_FILE   可选，连接窗口状态文件路径（默认 ~/.pi/agent/remote-attach.json）
 *   PI_REMOTE_ALWAYS_ONLINE 设为 1 时跳过连接窗口门控，总是连接（过渡用，不推荐长期）
 *
 * 安全边界：只出站连接 RELAY，无入站监听、无文件传输接口。
 * 任何异常只记录不抛出让 pi 崩掉。
 */
/** 默认值指向本机 relay；token 默认空 = 不连接（只打一次日志）。
 *  注意：设了 PI_REMOTE_RELAY / PI_REMOTE_TOKEN 并不等于“启用同步”。是否连接由连接窗口决定：
 *   - 运行 deploy/attach.cjs（Windows：deploy\attach.cmd；macOS / Linux：deploy/attach.sh）打开窗口，
 *     它会把 ~/.pi/agent/remote-attach.json 写成 {pid, deviceId, expiresAt, ...}；扩展只在窗口开着、
 *     deviceId 与 PI_REMOTE_DEVICE_ID 一致、且窗口进程还活着时连接。窗口关闭/到期/状态文件被删除
 *     立即断开，窗口外不重连（文件出现或到期由 fs.watch/定时器重新判断）。
 *   - 设备身份来自 .env：attach --init 生成 PI_REMOTE_DEVICE_ID；attach --pair <配对码> 换取
 *     PI_REMOTE_DEVICE_TOKEN 并写入 .env（两者都会把 .env 收紧到 0600）。扩展本身不参与配对。
 *   - 只有旧式 PI_REMOTE_RELAY/PI_REMOTE_TOKEN、没有 PI_REMOTE_DEVICE_ID 的配置匹配不上窗口，默认
 *     不连接；过渡期可设 PI_REMOTE_ALWAYS_ONLINE=1 跳过窗口门控（不推荐长期使用）。
 *  启动脚本只负责把 .env 读进 pi 进程环境：Windows 跑 deploy\start-pi.cmd，macOS / Linux 跑 deploy/start-pi.sh。 */
const DEFAULT_RELAY = "ws://127.0.0.1:7001";

const DEFAULT_TOKEN = "";

export const RELAY_URL = process.env.PI_REMOTE_RELAY || DEFAULT_RELAY;

export const TOKEN = process.env.PI_REMOTE_TOKEN || DEFAULT_TOKEN;

/** 配对后拿到的设备令牌（v4）。只有它、没有共享 TOKEN 也能连 */
export const HAS_DEVICE_TOKEN = !!(String(process.env.PI_REMOTE_DEVICE_TOKEN || "").trim() && String(process.env.PI_REMOTE_DEVICE_ID || "").trim());

/** Dynamic env getters: pick up values hydrated from ~/.pi/agent/pi-remote.json or .env after module import. */
export function relayUrlOf(env: any = process.env): string {
  const raw = env && typeof env.PI_REMOTE_RELAY === "string" ? env.PI_REMOTE_RELAY.trim() : "";
  return raw || DEFAULT_RELAY;
}

export function tokenOf(env: any = process.env): string {
  const raw = env && typeof env.PI_REMOTE_TOKEN === "string" ? env.PI_REMOTE_TOKEN.trim() : "";
  return raw || DEFAULT_TOKEN;
}

export function hasDeviceTokenOf(env: any = process.env): boolean {
  if (!env) return false;
  return !!(String(env.PI_REMOTE_DEVICE_TOKEN || "").trim() && String(env.PI_REMOTE_DEVICE_ID || "").trim());
}

/** 调试开关：转发 provider_stream_event 原始流（每个 provider chunk 一帧，UI 不消费，默认不转） */
export const FORWARD_RAW = process.env.PI_REMOTE_FORWARD_RAW === "1";

// @@PROTOCOL_BEGIN（由 protocol/sync.cjs 生成，勿手改）
const PROTOCOL = {
  "proto": 4,
  "minProto": 3,
  "caps": {
    "err.v4": "所有失败都带 code：ack.code / error.code / command_result.code 必填",
    "msg.cid": "远程消息带客户端 id（cid）：回显、送达、失败按 cid 对号",
    "device.token": "设备令牌：配对码换 deviceToken，local 通道按设备鉴权",
    "device.qr-link": "二维码设备链接（设备发起、手机批准）：local 通道预鉴权帧 pair_request{device:{id?,name,platform},deviceToken?}，relay 生成与 pair_create 同表同 TTL 的配对码并把条目绑定申请连接（条目扩展 pending{ws,device,deviceToken?}；连接断开即删码），回 pair_request_result{ok,code,expiresAt,checkDigits}（失败带 code：bad_args/rate_limited）；viewer 通道 pair_lookup{code} 只对 pending 条目回 pair_lookup_result{name,platform,expiresAt,checkDigits,keyFp?,boxPub?}，不存在/已过期/非 pending 回 error{code:pair_invalid|pair_expired} 且失败按来源计入配对限速记账；pair_approve{code,adminToken} 先过管理员门（与 pair_create 同门），签发与 pair 帧完全同路（令牌只存哈希、upsertDevice、删码、踢旧令牌连接、广播名册），成功沿 pending 连接回 pair_result{ok,accountId,deviceId,deviceToken} 并关闭该连接、向批准端回 ack{ok,data:{deviceId,name}}；签发被拒（如重新配对时 pending 里带的旧 deviceToken 经 checkDeviceToken 核验不达标）回 device_mismatch 并同步沿 pending 连接回 pair_result{ok:false} 通知等待端、删码；等待连接已断开回 ack 失败 code:offline 并删码。checkDigits 为 2 位数字字符串，由 relay 对裸码做 sha256 确定性派生（pairing.pairCheckDigits），终端与确认页同显供人工核对防误批，展示端只显示不计算；pair_lookup 成功时 relay 沿 pending 连接发 pair_claimed 通知等待端进入处理中（每条目只发一次，等待端不依赖它完成主链路）",
    "room.label": "local 通道支持 room_label 轻量改名帧",
    "room.attention": "注意力恢复通道（R3-1）：relay 按房维护回合摘要 lastTurnEnd{kind:done|error,at}（成败归一与页面外通知编排器同源：agent_settled 落定、看落定前最后助手终态；aborted 不记；新回合活动信号到达即清）；room_list 房间条目带 lastTurnEnd（无未读落定时为 null）；摘要变化时向设备级 viewer 连接广播 room_attention{room,lastTurnEnd|null}（字段白名单：只有 room 与 kind/at，不带任何正文/标题）；任一 viewer 订阅进房即清该房摘要并广播 null（单用户多设备口径：一端看过即全端已读）。UI 侧 RoomTurnTracker 仍是实时边沿引擎，本通道只作刷新/重连恢复种子，与 tracker 既有记录按房合并去重（先到为准）",
    "prefs.sync": "主题偏好跨设备同步（R4-1）：同步范围只取通用外观五字段 {theme, chrome, font, size, mono}（faces/color 是皮肤内部细节、completionSound/queueSend 是本设备行为，都不入）。帧：prefs_set{subset, baseRev}（viewer→relay）/ prefs_saved{rev, updatedAt}（relay→发送端回执）/ prefs_changed{subset, rev, updatedAt}（relay→同账户其他 viewer 广播，发送端不收）；auth_result 增 prefs{subset, rev, updatedAt} | null 快照字段。冲突口径 LWW：relay 维护 per-account 单调 rev、以到达顺序裁决（不信客户端时钟），发送端 baseRev 落后不拒绝、但必须以回带 rev 对齐本地。relay per-account 存储（内存态 + 小文件落盘，落盘失败降级纯内存态）。未声明 prefs.sync 的 viewer 不收 prefs_changed、auth_result 不带 prefs 字段（只剥新面）",
    "sync.v3": "local 通道支持 room_registered / sync / snapshot{mode:append} 对齐",
    "health": "viewer 端口提供 GET /healthz",
    "dialog.respond": "对话框应答（O2，接管语义）：开关 dialogRemoteAnswer 开 AND 房间有 viewer 在线才接管（任一假落回 O1 透传本机弹窗，fail-open）。帧：dialog_open{…,answerable:true}（接管时带）/ dialog_answer{dialogId,action:allow|submit|deny,value?,values?,note?}（viewer→relay→桥，先答广播：首达 resolve、迟到回 dialog_gone；values 只用于 kind=multiselect 的多选应答，与 value 互斥，见 dialog.multiselect）/ dialog_close{dialogId,outcome,reason:answered|denied|timeout|aborted,note?}（裁决后全端广播收回）/ dialog_gate{hasViewers}（relay→桥：房间 viewer 订阅数 0↔>0 推送，桥重连补发当前值）/ dialog_answer_switch{enabled}（UI→relay→桥：开关下达，桥仅内存持有、重启回默认关，桥重连由 relay 按存值重下达）/ dialog_answer_result{aid,dialogId,ok,code?}（桥→relay→答题 viewer 的回执通道）/ dialog_claim{dialogId}（可选意向提示：仅供他端显示正在作答，不承载应答权，一期未实现流程）。Deny 理由只随帧广播供 UI 呈现，不回传模型（resolve 值域装不下）同路开关帧（UI→relay→桥：relay 存当前值，桥重连时按存值重下达，桥仅内存持有、重启回默认）：ask_user_switch{enabled}（G1 ask_user 工具开关）/ approval_gate_switch{enabled,tier?,tools?}（G2 工具执行审批门：tier ∈ high-risk|all-non-readonly|list，tools 为名单制工具名数组，桥只在字段合法时采纳）。",
    "dialog.multiselect": "多选对话框（G3，dialog.respond 的增量）：dialog_open.kind 新增 multiselect，帧体带 options（复用 dialogOptionsMax/dialogOptionChars 上限）与 minSelect?/maxSelect?（缺省 minSelect=1、maxSelect=选项数，桥侧组帧时已钳制）；应答走既有 dialog_answer 帧但改带 values?: string[]（与 value 互斥），桥侧按选项表过滤伪造值、去重并按 min/maxSelect 裁决，不满足回 bad_args 且 dialog 不落定（卡留在原地可改选重交）。answerable 只发给同时声明了 dialog.respond 与 dialog.multiselect 的 viewer：未声明本能力的端收到剥掉 answerable 的只读卡（A-6 门控平移，直播/补发/等待摘要同口径），其 dialog_answer 对多选槽一律回 dialog_gone。桥侧生产者 = ask_user 工具直接登记（不经 ctx.ui，pi 无多选 dialog）；门控不满足或中途交回本机时走本机兜底（逐项 confirm 序列，仍是既有四种 dialog）。旧桥不产生 multiselect 帧，天然兼容。limits 不新增（复用 dialog* 项）",
    "dialog.observe": "对话框观察帧（O1）：dialog_open{dialogId,kind,title,options,message,placeholder,prefill,timeout,startedAt} / dialog_close{dialogId,outcome}；扩展 UI 状态帧 ext_status{statuses,widgets,title,working,tap,switches} 与 ext_notify{message,level}。switches 是设备侧开关的当前真值 {dialogRemoteAnswer, approvalGate{enabled,tier}, askUserEnabled}：开关归设备所有，观看端连上/进房时不下达本地存值、先按 switches 对齐显示，只在用户显式改动时才下达（dialog_answer_switch / approval_gate_switch / ask_user_switch）；桥在开关变化时补发快照、房间注册完成（room_registered 应答处理后）也补发一份全量快照、relay 缓存补发时原样带回；relay 侧缓存为空且房间在线时，可向桥发 ext_status_request{room} 索取一份（按房间节流，旧桥忽略未知帧、行为不变）。截断口径见 limits 的 dialog*/extNotify*/widget*/status* 项。密封形态（enc 房且设备声明 crypto.dialog）：dialog_open 的文本字段改以 textEnc/titleEnc 信封在场（明文字段缺席），ext_notify 的 message 改以 messageEnc 在场，ui_prompt_start 与 ui_prompt_end 的 title 改以 titleEnc 在场，见 crypto.dialog",
    "room.activity": "房间最近事件摘要（设计 D §2.3）：relay 在 local 事件出口旁按房维护 lastEvent{type,toolName?,at}（只记白名单事件类型 turn_start/agent_start/message_update/tool_execution_start/compaction_start，toolName 只取工具名元数据，不带任何正文/参数；回合落定 agent_settled 即清）；room_list 房间条目给声明了本能力的连接多带 lastEvent（无事件时为 null），未声明的旧端由 roomsViewFor 剥掉；不新开广播帧，lastEvent 搭 room_list 顺风车（随 busy/名册变化广播刷新）。UI 侧据它生成 busy 中的状态短语（正在执行命令/正在回复等），与 lastTurnEnd（room.attention）分工：lastEvent 管运行中、lastTurnEnd 管落定未读",
    "room.dialogs": "房间等待摘要（P9 A）：room_list 的房间条目（含 auth_result.rooms、list_rooms 回包）给声明了本能力的连接多带 waiting[] 与 waitingPrompt；waiting 只含 dialogId/kind/title/startedAt/timeout/answerable（不带 options/message/prefill），离线房间恒为空；waitingPrompt 是旧的单槽 ui_prompt 兜底信号，只在 waiting 为空时有意义；摘要变化时向设备级 viewer 连接广播 room_waiting{room,waiting,waitingPrompt}（每帧全量，不按订阅过滤，与 room_attention 的对象相同）",
    "room.inbox": "全局待答收件箱账本（设计 D §1）：relay 维护 per-account 账本（只存元数据：key/roomId/deviceId/kind/subkind/dialogKind/title≤120/answerable/at，绝不存 options/message/prefill 等正文；落盘 data/accounts/<safeKey>/inbox.json，跨 relay 重启恢复未读）；来源三路 = dialog 生命周期 / ui_prompt 兜底（仅无 dialog 条目时）/ 回合落定（lastTurnEnd 同源）；帧：auth_result 与 room_list 给声明了本能力的连接附带 inbox: InboxEntry[]（pending 全量快照），账本变化时向设备级 viewer 连接广播 inbox_update{upserts, removed}（与 room_waiting 同批听众，不按订阅过滤），inbox_dismiss{key}（viewer→relay 本地命令）只清 done/error 条目、waiting 拒清；未声明的端一律不收新字段/新帧（既有面零变化）。恢复期 waiting 条目未被房间补发确认即转 gone(stale)，turn 未读跨重启不丢",
    "room.schedule": "定时/心跳排期（设计 D §3）：排期表归 relay（per-account 落盘 data/accounts/<safeKey>/schedules.json，tmp+fsync+rename、0600；relay 重启恢复全部 armed 并按 nextAt 算账，一次 tick 5 秒粗粒度扫描）；帧：schedule_create{roomId,text,segment:steer|follow_up,kind:once|every,at?|intervalMs?,maxFires?,expireAt?} / schedule_cancel{scheduleId} / schedule_list{roomId}（三者均为 viewer→relay 本地命令、经 ack 回执，绝不转发桥；scheduleId 单独成字段，不占帧 id 回执位），room_list 房间条目给声明了本能力的连接多带 schedules: ScheduleEntry[]（armed 全量 + retired/failed 保留 24h 内），变化时广播 schedule_update{room,schedules}（单房全量替换，与 room_waiting 同批听众纪律）；ScheduleEntry={id:sch_<随机>,accountId,roomId,deviceId,text,segment,kind,at?/intervalMs?,nextAt,firedCount,maxFires?,expireAt,state:armed|retired|failed,retireReason?:canceled|session_ended|expired|max_fires|missed|delivery_failed,createdAt,stateAt,lastFiredAt?,lastError?}；到点投递 = 经既有命令通道下发普通 prompt{text,streamingBehavior:steer|followUp,cid:sch_<id>_<拍号>}（恒带段位、只入队不打断；队列条目带 cid 故排队卡可标注来源拍号）；停止条件逐条：手动取消/会话结束（clearSessionState 与房间淘汰触发退休）/投递失败（命令回执失败、remote_message_failed 按 cid 对号、队列满 busy——once、every 都停并以 sched:<id> 写收件箱账本 error 条目）/maxFires/expireAt（缺省创建+24h，静默退休不进账本）；离线口径：once 顺延宽限 15 分钟（自原 at）内补投、超限作废（missed+账本提示），every 跳过错过的拍、房间恢复后 nextAt=恢复时刻+interval 重新起算；every 按计划节律推进 nextAt=max(now,上一拍)+intervalMs 不追赶；一期只支持纯文本（带 images 的创建以 bad_args 拒绝）；上限见 limits 的 schedule* 项",
    "session.purge": "删除后清理服务器副本（P9 B）：设备确认删除成功后，relay 清掉该会话的全部副本（名册里的离线房间、正文内存与落盘文件、会话库正文、索引里的旧行只留最小墓碑），并向所有在线 viewer 广播 session_removed{deviceId,ids}（只发给声明了本能力的连接）",
    "session.files": "设备级会话文件命令（P9 B，attach 声明）：attach 能按 sessionId 在设备的整个会话根目录里执行 delete_session，成功回 data{status:deleted|already_deleted,method:trash|unlink|null}",
    "session.file_ops": "设备级未载入会话文件操作（attach 声明）：rename_session_file / export_session_file / fork_session_file 可在无活动扩展房间或目标项目无在线房间时直达设备连接",
    "fs.browse": "设备文件夹浏览（P9 C，attach 声明）：attach 能执行 list_dirs{path?,showHidden?}，只返回允许根目录内的目录名（不返回文件、不传文件内容），成功回 data{root,path,parent,entries,truncated}",
    "device.ops": "系统操作（attach 声明、relay 按设备路由）：设备级命令 get_pi_update_info（只读，回 {currentVersion,latestVersion,installMethod,canUpdate}）与 harness_restart / update_pi / restart_host / update_components（改动类，fire-and-track：命令只回验收 {accepted:true,operationId} 或错误码，实际进度与结果经 get_host_diag 回包的 operationStatus 字段观察，diag 另带 piInstallMethod / supervised / launchedPiCount）；这组命令按 deviceId 寻址、直达设备连接（attach），没有活动会话也可达，永不经房间转发；relay 在 auth_result.caps 里声明本能力表示路由/白名单/超时已就位，单台设备是否可用看 room_list.devices[].features 是否含 device.ops（attach 声明的交集），UI 据此决定是否显示系统操作区",
    "agent.state": "agent_state 全量快照事件能力位（子智能体胶囊预留：协议/通道先行，当前无生产者）",
    "usage.activity.v1": "使用活动聚合（P10）：extension 只读本机 pi 会话 jsonl，聚合每日 tokens/messages/sessions、模型分布、活跃/连续天数、峰值（本地时区分天、role=user 口径、不含 cost），经本地通道上报 usage_snapshot{deviceId,requestId,snapshot}；relay 校验并按 account+device 缓存，向 viewer 提供 usage_get{deviceId,requestId,force} → usage_snapshot{available,reason?,snapshot?,receivedAt?,stale?}；快照只含聚合计数（无正文/标题/cwd/金额）。旧端兼容：无此 cap 的 relay 收到 usage_get 回 unknown_type（UI 空态），旧 extension 收到 usage_refresh 忽略/unknown_type（relay 降级 unsupported/timeout），新 relay 不向未声明 cap 的 viewer 主动发 usage 帧",
    "viewer.controllers": "远程控制端在线名册与部署访问源（v2.2.2）：relay 追踪当前账号下所有已认证的远程控制端连接（Web / 手机 / 平板、原生 Android/iOS App 或浏览器、平台/浏览器摘要、上线时间、当前会话与 self 标记，不含 IP 与令牌），并聚合部署端可达访问地址（publicUrl / 实时临时隧道域名 / 局域网 IP，过滤 198.18.0.0/15 假 IP）；viewer 经 controllers_get 取全量快照 controllers_state{controllers,counts,access}，且声明本能力的连接在控制端上下线或公网隧道地址变化时实时收到 controllers_update 推送，用于网页/App「设备」页展示 Pi 远程方并生成「添加控制设备」扫码二维码",
    "crypto.auth": "设备/观看端身份（加密地基，设计 A §3；阶段 1 设备侧 + 阶段 2 观看端侧均已实现）：声明后配对帧 pair/pair_request 可带 keys{signPub, boxPub, pop} 登记设备公钥（设备签名钥 DIK 为 Ed25519、box 钥为 P-256；长度上限见 limits 的 signPubKeyBytes/boxPubKeyBytes，pop 为对裸配对码的签名），二维码核对字改绑握手记录（SAS v2）；local 通道 auth 带 keyFp+clientNonce 时走挑战-签名：relay 回 auth_challenge{nonce, expiresAt}（nonce 长度见 authNonceBytes），端回 auth_response{sig}（签名输入为域分隔串 pi-remote-auth-v1 与身份 id、双侧 nonce 的字节拼接，签名上限见 signatureMaxBytes），验签失败/钥已撤销/身份与钥错配复用 auth_failed/device_revoked/device_mismatch，不新增码；观看端身份（阶段 2）：VIK/VBK 均为 P-256（spki 长度上限同 boxPubKeyBytes；signPubKeyBytes 的 44 是 Ed25519 spki 长度、不适用于观看端）；新帧 viewer_register{viewerId, name?, signPub, boxPub（或 keys{signPub, boxPub}）, admin?} 经管理员门把观看端公钥登记进 viewers.jsonl（同 viewerId 在册未撤销时换钥拒绝、须先 viewer_revoke；已撤销的旧签名钥不得以同 viewerId 再登记），成功 ack 的 data 带 {viewerId, keyFp, admin}；viewer 通道 auth 带 viewerId+keyFp+clientNonce 走与设备同构的挑战-签名（签名输入里的身份 id 换成 viewerId，VIK 以 ECDSA P-256/SHA-256、IEEE P1363 编码验签），成功 auth_result 增 auth:\"key\" 与 viewerId；无名册钥的观看端仍可凭 viewerToken 登录（auth:\"token\" 口径，既有 auth_result 面逐字节不变），但令牌登录不构成管理员资格；管理帧（pair_create/pair_approve/device_revoke/viewer_revoke/list_viewers）走双轨管理员门：adminToken 或 adminSig 二选一。adminSig 是在册、admin:true、未撤销的 VIK 对帧规范化摘要的签名，摘要字节钉死为 utf8(\"pi-remote-admin-v1\") ‖ utf8(帧 type) ‖ utf8(规范 JSON)，其中规范 JSON = 帧去掉 adminSig/adminToken/type/id 四字段后的对象按「对象键递归升序、数组保序、无空白分隔符」序列化的 UTF-8 字节（id 是传输层在签名之后追加的相关句柄、不属于管理意图，故不进规范化摘要）；签名本体为 ECDSA P-256/SHA-256、IEEE P1363（r‖s）、base64；签名者由帧的 adminBy 字段指明（缺省时取连接绑定的 viewerId；注意 viewer_revoke 帧里的 viewerId 是撤销目标而非签名者），已绑 viewerId 的钥连接只能以自身 viewerId 签名；签名不合规与无 adminToken 同果：ack 失败 code=admin_required；新帧 list_viewers（管理员门）回 viewer_list{viewers:[{viewerId, name, keyFp, admin, createdAt, revokedAt, online}]}；viewer_revoke{viewerId}（管理员门）给名册行写 revokedAt 并断开该观看端的全部钥连接，成功 ack 的 data 必带 {closed, ackRotationRequired:true, hint}——撤销只关接入层，被撤销端仍持有 ACK 副本，密码学移除必须轮换 ACK 并重新分发给保留的端；auth_result 对钥连接增 ackFp（本账号各端已达成一致的内容钥指纹，contentKeyFpChars 位 hex，未知或正在分歧时为 null）供端上对账；新帧 ack_report{ackFp} 供钥端在 auth 成功后上报自己所持 ACK 的指纹（relay 只存指纹、永不接触 ACK 本体，仅内存），同账号已上报各端的指纹不一致时向这些端发 error 帧 code=key_mismatch（帧带 ackFps 列出冲突指纹），一致后自动消解；新帧 content_key_request/content_key_grant 为 ACK 包裹交付（relay 只按指纹路由透传、不落盘，包裹上限见 wrappedKeyMaxBytes）：持钥观看端与设备互为端点，转发时 relay 强制以发送方名册钥盖戳 from（发送方 keyFp）与 fromBoxPub（发送方名册 box 公钥），帧内自带的 from/fromBoxPub 不采信；新帧 key_update（旧 DIK 签新钥集合换登记）；名册设备行可带 keys{sign{alg,pub,addedAt,revokedAt?}, box{alg,pub}} 与 prevKeyFps[]，观看端行另存 viewers.jsonl，均只登记公钥（公开数据）；钥形态配对成功的 pair_result 带 keyRegistered:true 与 hasKeyHolder（布尔：本次登记之前本账号是否已有其他已登记未撤销公钥的设备，即在册持钥端存在的代理信号——relay 不持 ACK 本身、只能报存在性；设备据此不自生成 ACK、保持无内容钥状态，上线后经 content_key_request 索取；令牌形态 pair_result 不带 hasKeyHolder）；pair_approve 可带 contentKeyGrant，仅做形状清洗后透传进 pair_result，不解析、不落盘",
    "crypto.content": "正文端到端加密（加密地基，设计 A §4.1 中间档 b；阶段 3 已实现：relay 侧存储/门控/迁移全量落地；依赖 crypto.auth）：enc 房间的 msg 本体与 remote 回显以信封承载——消息信封 {enc:1, role, h, ct}（AES-256-GCM under 每房间一把 RCK，ct=base64(nonce12‖密文‖tag16)，RCK 由账号内容主密钥 ACK 包裹，rckWrap 随房间 meta 与快照 keyInfo 下发、relay 只作不透明 blob 转存、长度上限见 wrappedKeyMaxBytes），h 为 HMAC-SHA256(RCK, 规范化正文) 的 64 位小写 hex，relay 无钥用它做对锚（firstHash/lastHash/tailHashes）与 remote 取代判定（同 h 先到者被取代、FIFO）；落盘记录：msg 行 {k:\"msg\", seq, enc:1, role, h, ct}（与明文 {k:\"msg\", seq, m} 同代共存、按行判别），remote 行 {k:\"remote\", seq, enc:1, at, cid?, h, ct}，viewer→设备消息帧为 {type:\"message\", room, enc:1, ct, h, cid?}（cid 仍受 msg.cid 门控），设备→relay 的 remote 事件为扁平形 {type:\"remote_message\", enc:1, h, ct, cid?, at?}；房间 meta 记录带 enc/ackFp/rckWrap（ackFp 为 ACK 的 SHA-256 前 8 字节 hex、长度见 contentKeyFpChars），reset 换代继承 enc 不许洗回明文；检查点/清单 state 携带 encMeta{enc,ackFp,rckWrap} 与 enc 形态 pending{seq, enc:1, h, ct, cid?}（明文 pending 仍为 {seq, text, cid?}），清单 index.json 顶层另带 enc/ackFp/rckWrap；快照帧仅向声明本能力的连接带 enc:1 与 keyInfo{ackFp, rckWrap} 头（快照体 messages 为信封 JSON 串）；room_list/auth_result.rooms 条目仅向声明本能力的连接带 enc:0|1，room_registered 帧带 enc:0|1；版本门：未声明本能力的 viewer 订阅 enc 房间回 error 帧 code=crypto_required（retryable:false）且不下发任何快照，未声明本能力的扩展连接向 enc 房间的任何写入、以及已声明连接向 enc 房间写明文记录（message_end 非信封 / remote_message 非信封形 / 明文快照）同样逐次回 crypto_required 并拒绝落盘，房间转 enc（注册声明 enc 或迁移完成）时在座的未声明 viewer 被同帧摘除；明文房间收到 enc 信封消息（viewer message 带 enc）回 bad_args；正文搜索（search_session_bodies）命中 enc 房间回 ack 失败 code=unsupported 且 data{unsupported:true, reason:\"room_encrypted\", roomId}，不静默省略；迁移（设计 §5）：设备经快照通道发 {type:\"snapshot\", room, migration:{msgCount, lastHash}, messages:[信封…]} 并同帧声明 enc（扁平字段 enc:1/ackFp/rckWrap 或嵌套 enc 对象，两式都认；room_register 的 room 对象同口径），relay 先在内存核 trailer（候选条数与末条 h）再动盘：不符回 migration_result{ok:false, reason:\"trailer_mismatch\"} 且两代数据都保留可重试；房间另有 live writer（busy 或其他连接占用 local）回 reason:\"live_writer\"；核对通过才删明文代（reset 子集：活动文件截断、密封段/清单/检查点删除）并以信封代 seed，回 migration_result{ok:true, msgCount, lastHash}；relay 配置 cryptoPlaintextRooms（config.json，默认 \"allow\"）：\"readonly\" = 明文房间拒绝新写入（事件记录与快照 seed，明文策略拒绝回 code=unsupported）、\"deny\" = 明文房间读写都拒（订阅回 unsupported）；enc 房间不受该策略影响；relay 只见 seq/role/时间/字节数/toolmeta 等元数据，dialog 提示词与 ext_notify 在本档明文；声明 crypto.dialog 后在 enc 房封存，见 crypto.dialog；图片预算改写对 enc 记录自动跳过（ct 内无图可读、改写会破坏 h 对锚）；relay 永不持有 ACK/RCK",
    "crypto.dialog": "交互文本加密（(b+)；依赖 crypto.content）：声明本能力的设备在 enc 房把 dialog_open 的文本字段（title/options/message/placeholder/prefill）打包封为 textEnc（RCK 信封 {enc:1,ct}）、title 另封为 titleEnc（ACK 信封 {enc:1,ct}），ui_prompt_start 与 ui_prompt_end 的 title 封为 titleEnc（ACK 信封；end 帧同样带 title，两帧同口径），ext_notify 的 message 封为 messageEnc（RCK 信封 {enc:1,ct}）；结构字段（dialogId/kind/startedAt/timeout/minSelect/maxSelect/optionsTotal/answerable）一律明文留帧上；relay 只校验信封形状与长度（上限见 limits 的 dialogTextEncMax/dialogTitleEncMax/extNotifyEncMax），原样存槽/转发/补发，密封槽帧上同在的明文文本字段一律丢弃（dialog 本身不拒）；等待摘要（room_waiting 与 room_list 条目的 waiting/waitingPrompt）与收件箱账本条目只搬 titleEnc 的 ct 串（上限见 inboxTitleEncMax），不落明文标题，收件箱 ask 子类条目（当前有入口无生产者）同口径预留 titleEnc 承载；应答文本跟随问题形态自协商：密封槽的 dialog_answer 只收 valueEnc/valuesEnc/noteEnc（均为 ct 串，桥以本房 RCK 解开后走既有裁决），明文槽的应答带任一 *Enc 字段、密封槽的应答带任一明文 value/values/note，一律回 bad_args 且不转发；dialog_close 的 noteEnc 由桥自应答 noteEnc 原样透传，relay 只验形状与长度（替代明文清洗）；未声明本能力的观看连接只收密封 dialog 的降级只读卡（剥 textEnc/titleEnc 与 answerable，只剩结构字段），其等待摘要与收件箱条目被剥 titleEnc 与密封条目的 answerable；明文房、旧设备、旧 relay 组合下行为逐字不变；ext_status 文本不在本能力内（(b++) 候选）"
  },
  "errors": {
    "auth_failed": {
      "message": "鉴权失败",
      "retryable": false
    },
    "auth_timeout": {
      "message": "鉴权超时",
      "retryable": true
    },
    "bad_json": {
      "message": "不是合法的 JSON",
      "retryable": false
    },
    "bad_args": {
      "message": "参数错误",
      "retryable": false
    },
    "binary_not_allowed": {
      "message": "只接受 JSON 文本帧",
      "retryable": false
    },
    "payload_too_large": {
      "message": "单帧太大",
      "retryable": false
    },
    "rate_limited": {
      "message": "请求太频繁，稍后再试",
      "retryable": true
    },
    "unknown_type": {
      "message": "不认识的帧类型",
      "retryable": false
    },
    "unknown_command": {
      "message": "不认识的命令",
      "retryable": false
    },
    "unsupported": {
      "message": "当前版本不支持这个操作",
      "retryable": false
    },
    "no_room": {
      "message": "会话不存在",
      "retryable": false
    },
    "room_full": {
      "message": "该会话观看人数已满",
      "retryable": true
    },
    "room_offline": {
      "message": "本机 pi 未连接",
      "retryable": true
    },
    "session_switched": {
      "message": "目标会话已切换，操作未执行",
      "retryable": false
    },
    "busy": {
      "message": "会话正忙",
      "retryable": true
    },
    "compacting": {
      "message": "pi 正在压缩上下文",
      "retryable": true
    },
    "no_model": {
      "message": "pi 未选择模型",
      "retryable": false
    },
    "not_ready": {
      "message": "本机还没准备好",
      "retryable": true
    },
    "queue_timeout": {
      "message": "排队超时，命令未执行",
      "retryable": true
    },
    "queue_locked": {
      "message": "这条消息已注入 pi，不能修改或取消",
      "retryable": false
    },
    "queue_conflict": {
      "message": "这条待发消息已被其他端修改，请重新加载全文后再编辑",
      "retryable": true
    },
    "dialog_claimed": {
      "message": "弹窗已被处理，这次应答没有生效",
      "retryable": false
    },
    "dialog_gone": {
      "message": "弹窗已关闭或等待超时",
      "retryable": false
    },
    "timeout": {
      "message": "超时",
      "retryable": true
    },
    "not_found": {
      "message": "找不到目标",
      "retryable": false
    },
    "no_device": {
      "message": "这台设备从未连接过",
      "retryable": false
    },
    "device_offline": {
      "message": "设备未连接：先在电脑上打开 attach 窗口",
      "retryable": true
    },
    "device_no_active_session": {
      "message": "这台设备没有在跑的会话，先启用/新建一个",
      "retryable": false
    },
    "session_not_found": {
      "message": "这台设备上没有这个会话",
      "retryable": false
    },
    "cwd_not_allowed": {
      "message": "该目录不在这台设备的允许列表里",
      "retryable": false
    },
    "spawn_failed": {
      "message": "本机启动失败",
      "retryable": true
    },
    "harness_busy": {
      "message": "正在启动另一个会话，请稍候",
      "retryable": true
    },
    "pair_invalid": {
      "message": "配对码无效",
      "retryable": false
    },
    "pair_expired": {
      "message": "配对码已过期，请重新生成",
      "retryable": false
    },
    "device_revoked": {
      "message": "这台设备已被撤销，请重新配对",
      "retryable": false
    },
    "device_mismatch": {
      "message": "设备身份与令牌不符",
      "retryable": false
    },
    "offline": {
      "message": "连接已断开",
      "retryable": true
    },
    "result_unknown": {
      "message": "连接中断，命令结果未知，请确认后再操作",
      "retryable": false
    },
    "session_running": {
      "message": "会话正在运行，不能删除",
      "retryable": false
    },
    "session_outside_root": {
      "message": "这个会话不在设备的会话目录里，请在 pi 里删除",
      "retryable": false
    },
    "device_update_required": {
      "message": "这台设备的连接窗口（attach）需要更新",
      "retryable": false
    },
    "fs_outside_root": {
      "message": "不在允许浏览的范围内",
      "retryable": false
    },
    "fs_not_found": {
      "message": "文件夹不存在",
      "retryable": false
    },
    "fs_not_dir": {
      "message": "这不是文件夹",
      "retryable": false
    },
    "fs_denied": {
      "message": "没有权限读取这个文件夹",
      "retryable": false
    },
    "browse_disabled": {
      "message": "这台设备没有开启文件夹浏览",
      "retryable": false
    },
    "crypto_required": {
      "message": "该房间已加密，需要支持加密的端",
      "retryable": false
    },
    "key_mismatch": {
      "message": "本账号各端内容钥指纹不一致",
      "retryable": true
    },
    "internal": {
      "message": "内部错误",
      "retryable": true
    },
    "server_error": {
      "message": "服务端出错",
      "retryable": true
    }
  },
  "limits": {
    "cidMax": 64,
    "deviceNameMax": 64,
    "projectsMax": 64,
    "projectPathMax": 1024,
    "pairCodeLength": 8,
    "pairCodeAlphabet": "23456789ABCDEFGHJKLMNPQRSTUVWXYZ",
    "pairCodeTtlMs": 600000,
    "deviceTokenBytes": 32,
    "dialogOptionsMax": 20,
    "dialogOptionChars": 80,
    "dialogTextMax": 500,
    "dialogTitleMax": 120,
    "dialogSlotsMax": 8,
    "dialogNoteMax": 500,
    "dialogAnswerTimeoutMs": 120000,
    "dialogTextEncMax": 12288,
    "dialogTitleEncMax": 1024,
    "extNotifyMax": 2000,
    "extNotifyEncMax": 12288,
    "inboxTitleEncMax": 1024,
    "widgetLinesMax": 50,
    "widgetLineChars": 200,
    "statusTextMax": 200,
    "prefsSubsetMaxBytes": 2048,
    "scheduleMinIntervalMs": 60000,
    "scheduleTickMs": 5000,
    "scheduleOnceGraceMs": 900000,
    "scheduleDefaultExpireMs": 86400000,
    "scheduleRoomArmedMax": 10,
    "scheduleAccountArmedMax": 30,
    "scheduleTextMaxBytes": 1048576,
    "scheduleRetainMs": 86400000,
    "bodySearchQueryMin": 2,
    "bodySearchQueryMax": 100,
    "bodySearchFilesMax": 200,
    "bodySearchBytesMax": 67108864,
    "bodySearchDeadlineMs": 20000,
    "bodySearchEntryTextMax": 32768,
    "bodySearchMatchesPerSession": 50,
    "bodySearchSnippetsPerSession": 3,
    "bodySearchSnippetChars": 160,
    "bodySearchResultsMax": 20,
    "bodySearchLineMaxBytes": 4194304,
    "dirListMax": 500,
    "dirNameMax": 255,
    "browseRootsMax": 8,
    "usageDaysMax": 400,
    "usageModelsMax": 8,
    "usageSnapshotMaxBytes": 262144,
    "usageRequestTimeoutMs": 8000,
    "signPubKeyBytes": 44,
    "boxPubKeyBytes": 128,
    "signatureMaxBytes": 128,
    "wrappedKeyMaxBytes": 512,
    "authNonceBytes": 32,
    "contentKeyFpChars": 16
  }
} as const;
// @@PROTOCOL_END
export { PROTOCOL };

export const EXT_VERSION = "4.0.0";

/** 本扩展声明的能力（protocol/v4.json 的 caps 键）。
 *  dialog.observe：O1 观察帧已真实生产（dialog_open/close、ext_status、ext_notify）才声明；
 *  dialog.respond：O2 接管应答已落地（beginDialog/noteDialogAnswer，定版说明第一部分 §2）才声明。 */
export const CLIENT_CAPS = ["err.v4", "msg.cid", "device.token", "room.label", "sync.v3", "dialog.observe", "dialog.respond", "usage.activity.v1", "crypto.content", "crypto.dialog"];

/** 远程命令/注入的失败：code 取自协议错误码表，不认识的一律记 internal */
export class RemoteError extends Error {
  code: string;
  /** 已经通过 remote_message_failed 报给观众了，调用方别再报一次 */
  reported = false;
  constructor(code: string, message?: string) {
    const known = Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code);
    super(message || (known ? (PROTOCOL.errors as any)[code].message : code));
    this.code = known ? code : "internal";
  }
}

export function remoteErrorCode(e: any): string {
  const code = e && typeof e.code === "string" ? e.code : "";
  return code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code) ? code : "internal";
}

/** 网页生成的消息 id：不合法就当没有，退回按文本对号 */
export function validCid(v: any): string | undefined {
  return typeof v === "string" && v.length <= PROTOCOL.limits.cidMax && /^[A-Za-z0-9_-]+$/.test(v) ? v : undefined;
}

/** local 通道鉴权帧：有设备令牌就带上（v4 relay 按设备鉴权）；共享 token 照带，旧 relay 只认它。
 * 钥模式（keyAuth 非空，加密阶段 1 §3.3）：caps 追加 crypto.auth、带 deviceId/keyFp/clientNonce，
 * 按协议 §7 **不带 deviceToken**（带 keyFp 即走挑战路）；共享 token 字段口径不变。
 * keyAuth 为空时产出与旧版逐字节一致——无钥环境零变化。 */
export function authFrame(env: any = process.env, platform: string = process.platform, keyAuth: any = null) {
  const frame: any = {
    type: "auth",
    role: "local",
    proto: PROTOCOL.proto,
    caps: CLIENT_CAPS,
    client: { kind: "extension", version: EXT_VERSION, platform: platformId(platform) },
  };
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  const deviceToken = String((env && env.PI_REMOTE_DEVICE_TOKEN) || "").trim();
  if (keyAuth) {
    frame.caps = [...CLIENT_CAPS, "crypto.auth"];
    frame.deviceId = keyAuth.deviceId;
    frame.keyFp = keyAuth.keyFp;
    frame.clientNonce = keyAuth.clientNonce;
  } else if (deviceId && deviceToken) {
    frame.deviceId = deviceId;
    frame.deviceToken = deviceToken;
  }
  const token = String((env && env.PI_REMOTE_TOKEN) || "").trim();
  if (token) frame.token = token;
  return frame;
}

/** 清单单帧最多这么多条（按 updatedAt 倒序）；回合结束上报至少间隔这么久 */
export const MAX_MANIFEST_BATCH = 200;

/** 清单里的 firstMessage 只留预览。SessionManager.list 给的是首条用户消息全文，不能整段写进帧。 */
export const FIRST_MESSAGE_MAX = 200;

export const MANIFEST_THROTTLE_MS = 60000;

export const MANIFEST_COALESCE_MS = 40;

/** 当前持有连接的 Bridge 登记在 globalThis 上：会话替换后 pi 可能重新求值本模块，
 *  模块级变量会被重置，旧 Bridge 的 socket 就再也关不掉（每次换会话泄漏一条连接）。 */
export const BRIDGE_KEY = Symbol.for("pi-remote-sync.bridge");

const SESSION_OPS = new Set(["new_session", "switch_session", "fork", "navigate_tree", "clone"]);

export const NAME_SCAN_FILES = 20;

 // resolveSession 名字回退最多扫这么多个最近会话（限额读，防同步读爆 TUI）
/** 可丢弃的事件（流式 delta / 工具中间输出）：背压时可以丢，message_end / tool_execution_end 会给权威全量。
 *  反过来判定：**其余一律关键**（收尾/元数据/错误丢一个，远端就永久缺状态）。 */
export const DROPPABLE_FORWARD = new Set(["message_update", "tool_execution_update", "bash_execution_update", "provider_stream_event"]);

/** Event types that carry body content (Phase 3): when the relay rejects
 *  enc writes (crypto_required), or the room is key_stale / relay-encrypted
 *  without a usable key, these stop instead of falling back to plaintext;
 *  metadata-only frames keep flowing. */
export const BODY_EVENT_TYPES = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_call",
  "bash_execution_update",
  "user_bash",
  "before_agent_start",
  "turn_end",
  "entry_appended",
  "queue_update",
  "remote_queue_state",
  "compaction_end",
  "session_compact",
  "provider_stream_event",
  "remote_message",
  "shell_output",
]);

/** 只读命令：不进串行队列，立即执行（读不会和 set_model/compact 交错出问题；排在一条 30s 的 bash 后面才是问题）。
 *  abort / abort_bash 以及交互式 PTY 终端 I/O（shell_*）同样必须插队——否则终端会被 compact/bash/regenerate 锁死。 */
export const IMMEDIATE_COMMANDS = new Set([
  "get_state", "get_messages", "get_entries", "get_all_tools", "get_available_models", "get_models",
  "get_available_thinking_levels", "get_thinking_levels", "get_provider_auth", "get_models_config", "fetch_provider_models", "get_settings", "get_active_tools",
  "get_mcp_servers", "get_system_prompt", "get_entry", "get_labels", "get_children", "get_routing", "get_flags",
  "export_session", "get_scoped_models", "get_last_assistant_text", "get_context_usage", "list_sessions",
  "search_session_bodies",
  "get_commands", "get_fork_messages", "get_tree", "get_git_branch", "get_projection", "get_session_stats",
  "get_file", "get_image", "get_host_diag", "queue_get", "queue_edit", "queue_cancel", "queue_send",
  "rename_session_file", "export_session_file", "fork_session_file",
  "shell_open", "shell_input", "shell_resize", "shell_close",
  "abort", "abort_bash",
]);

/** 单帧上限：relay local 通道 16MB，超限会被顶下线 → 重连 → 再推 → 再被踢。留 4MB 余量 */
export const FRAME_MAX_BYTES = 12 * 1024 * 1024;

/** 流式草稿（text/thinking delta）在扩展内合并时的字符上限。message_end 会补权威全文，
 *  这里只防单条超大 delta / 合并窗口迟迟不触发时把进程内存撑爆。 */
export const STREAM_DELTA_MAX_CHARS = 256 * 1024;

/** 图片降级阈值：base64 > 128KB 换成结构化占位 {type:"image", mimeType, data:"", omitted:true, omittedBytes} */
export const IMAGE_MAX_CHARS = 128 * 1024;

/** get_image 单帧回图上限：base64 字符数。超过就退化为压缩占位（compressed:true、data:""），
 *  不把原图硬塞过单帧上限。留 4MB 给 JSON 外壳和其它字段。 */
export const IMAGE_RETURN_MAX_CHARS = FRAME_MAX_BYTES - 4 * 1024 * 1024;

/** 事件投影：非消息类事件里单个字段序列化超过它就换成摘要（turn_end.context 之类 O(会话) 的载荷） */
export const HEAVY_FIELD_CHARS = 16 * 1024;

/** 工具中间输出（partialResult 是累积全量）只转尾部这么多字符，权威全量在 tool_execution_end */
export const PARTIAL_TAIL_CHARS = 32 * 1024;

/** 流式 delta 合并窗口 / 工具中间输出合并窗口 */
export const DELTA_COALESCE_MS = 25;

export const TOOL_UPDATE_COALESCE_MS = 120;

/**
 * 转发给远端的 pi 事件全表 —— 契约：**本地终端出现什么，服务器就同时收到什么**（1:1，不聚合、不延迟）。
 *
 * 清单来源 = pi 官方文档的权威事件集合，不是自制筛选：
 *   - docs/json.md 的七张事件表（Agent and turn / Message / Tool execution / Queue and state /
 *     Compaction / Retry / RPC-only）——JSON 与 RPC 两种模式共用的官方 wire 事件集
 *   - docs/extensions.md 生命周期补充：before_agent_start、agent_before_settle、provider_stream_event、
 *     context、context_with_system、user_bash、cache_warming_decision、mcp_servers_change、tool_call、tool_result
 * 早期版本用自制白名单（23 条）：漏登记的事件远端永远看不到，违背“完整镜像”契约，已废止。
 *
 * 纪律：事件**一个不少、顺序不变**，但载荷做投影（projectEvent）：
 *   - message_update 剥掉 partial（与 pi 自己的 JSON/RPC wire 输出一致，json.md §Reconstruct streaming messages）；
 *     连续同类 delta 在 25ms 窗口内拼接成一帧（累加还原结果逐字相同，帧数降一个量级）
 *   - turn_end / agent_before_settle 的 context、context / context_with_system 的 messages、
 *     before_agent_start 的 systemPrompt 都是 O(会话) 的载荷（实测 19 条消息的会话每轮 >150KB），
 *     换成计数摘要；要全量走 get_projection / get_system_prompt 命令
 *   - tool_execution_update 的 partialResult 是累积全量：按 toolCallId 合并（120ms）且只转尾部
 *   - 所有图片 > 128KB 换成结构化占位；system 消息只转元数据
 *   - provider_stream_event 默认不转（UI 不消费，PI_REMOTE_FORWARD_RAW=1 打开）
 * 保护是 send() 的背压：socket 积压超 4MB 才丢可丢帧（流式 delta / 工具中间输出）；
 * 关键帧（快照/状态/回包）也不无限硬塞，积压 + 本帧超过 16MB 就断开重连。
 * 观察型 handler 返回 undefined 即直通——pi 官方示例 debug-provider.ts 就是这个用法。
 */
export const FORWARD_EVENTS = [
  // —— 运行周期（json.md §Agent and turn events；extensions.md 补 before_agent_start / agent_before_settle）——
  "before_agent_start",
  "agent_start", "agent_end", "agent_before_settle", "agent_settled",
  "turn_start", "turn_end",
  // —— 消息（json.md §Message events；message_update 是 delta，message_end 是权威完整体）——
  "message_start", "message_update", "message_end",
  // —— 工具（json.md §Tool execution events + extensions.md 的 tool_call / tool_result 钩子）——
  "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "tool_call", "tool_result",
  // —— provider 原始流 / 提示词与上下文变换（extensions.md；只读转发，返回 undefined 不影响本机行为）——
  "provider_stream_event",
  "context", "context_with_system",
  "user_bash",
  "cache_warming_decision",
  // input 不在此列：它能改写用户要发的正文。原始 input（含图片）不上线，文件末尾单独注册。
  // —— 队列/状态（json.md §Queue and state events + extensions.md）——
  "queue_update", "entry_appended", "session_info_changed", "thinking_level_changed",
  "mcp_servers_change",
  // —— 压缩（json.md §Compaction events；threshold/overflow 自动压缩也在内）——
  "compaction_start", "compaction_end",
  "summarization_retry_scheduled", "summarization_retry_attempt_start", "summarization_retry_finished",
  // —— 重试（json.md §Retry events）——
  "auto_retry_start", "auto_retry_end",
  // —— RPC/扩展级（json.md §RPC-only events + extensions.md）——
  "bash_execution_update", "extension_error",
  // —— 通知型钩子（extensions.md）：pi 对模型切换/分支跳转**没有对应 wire 事件**，
  //  只读透传补上对称（handler 返回 undefined 无副作用，[探针 probe11] 实测）——
  "model_select", "session_tree", "session_compact_failed",
  // pi 1.0.2：compaction_start / compaction_end 只进会话总线。扩展运行时实际收到的是这两条，
  // forward 里翻译成网页已在听的那两帧。处理函数返回 undefined，不取消压缩、不替换摘要。
  "session_before_compact", "session_compact",
  // —— 其余通知型钩子（[运行时代码] 实证存在）——
  //  thinking_level_select：与 wire thinking_level_changed 同帧双发，多带 previousLevel
  "thinking_level_select",
  //  ui_prompt_start/end：镜像 UI 唯一可观测的跨扩展面（任意扩展开 dialog 时 emit；
  //  只转 kind/title，无内容无响应权——白名单投影在 _forwardNow）
  "ui_prompt_start", "ui_prompt_end",
  //  after_provider_response：provider 健康/限流诊断；headers 白名单投影（防 API key 外泄）
  "after_provider_response",
];

/**
 * 本地生命周期事件：只供扩展自身维护房间（绑房/收尾/项目信任判定），**不转发**——
 * 载荷是活的 ctx / 配置对象，且房间状态本就由扩展自己管理。注册见文件末尾的专用处理器。
 */
export const INTERNAL_EVENTS = new Set(["session_start", "session_shutdown", "project_trust"]);

/**
 * pi 官方 RPC 命令别名（docs/rpc-commands.md）：旧名 → 官方名。
 * 远端命令面与 pi 官方 RPC 命令面对齐（v2.5）；旧名保留为别名，前端可平滑迁移。
 */
export const RPC_ALIAS: Record<string, string> = {
  get_models: "get_available_models",
  get_thinking_levels: "get_available_thinking_levels",
};

/**
 * pi 官方 RPC 有、但进程内扩展接口没有对应能力的命令：**明确报不支持**。
 * 不自作聪明替 pi 实现：cycle_* 的循环逻辑在 AgentSession（RPC server 只是转发调用它），
 * settings 的实时 setter / 清队列同样只在 RPC server 侧——扩展面确实没有实时接口。
 * 设置文件本身另由 settings_set 白名单写入（additive，重启后生效），不改变这些命令的“不支持热更新”结论。
 */
export const RPC_UNSUPPORTED: Record<string, string> = {
  clear_queue: "pi 未提供清空 steer/followUp 队列的进程内接口（队列内容可从 queue_update 事件读）",
  cycle_model: "进程内扩展面无 cycleModel（循环逻辑在 AgentSession，RPC server 只是转发）；请用 get_available_models.available + set_model 自循环",
  cycle_thinking_level: "进程内扩展面无 cycleThinkingLevel（同上）；请用 get_available_thinking_levels + set_thinking_level 自循环",
  set_steering_mode: "进程内扩展面没有实时 setter；可改用 settings_set 写 steeringMode（重启/重载后生效）",
  set_follow_up_mode: "进程内扩展面没有实时 setter；可改用 settings_set 写 followUpMode（重启/重载后生效）",
  set_auto_compaction: "进程内扩展面没有 setter；可改用 settings_set 写 compaction.enabled（重启/重载后生效）",
  set_auto_retry: "自动重试开关是 pi 设置项，扩展面无 setter；settings_set 当前未开放 retry.enabled",
  abort_retry: "扩展面无中断重试的接口",
  export_html: "扩展面无 HTML 导出接口（RPC 模式专有）",
};

export const BUSY_ON = new Set(["agent_start", "turn_start", "message_start"]);

export const RECONNECT_MIN = 1000;

export const RECONNECT_MAX = 20000;

/** 合盖睡眠、换 Wi‑Fi 后 socket 成了半开连接：relay 早判离线了，这边却不会收到任何 close。
 *  全局 WebSocket 没有 ping API，只能自己看：定时器晚到 WAKE_GAP_MS 以上 = 机器刚睡醒，直接重连；
 *  空闲 IDLE_PROBE_MS 没收到 relay 任何帧就发一次 sync，PROBE_DEAD_MS 内还没动静 = 连接已死。 */
export const LIVENESS_TICK_MS = 10000;

export const WAKE_GAP_MS = 30000;

export const IDLE_PROBE_MS = 60000;

export const PROBE_DEAD_MS = 20000;

/** 连上后等 auth_result 的截止：relay 假死或中间网络黑洞时，连接会停在「已建立、永不回包」，
 *  而探活要求已鉴权，未鉴权连接永远够不到——没有截止就会在这条死连接上永久挂住。 */
export const AUTH_RESULT_TIMEOUT_MS = 15000;

/** 设备平台标识（room_register.platform，与 attach 的 device_register 一致）：win32→windows、darwin→macos，其余照 Node 的叫法 */
export function platformId(platform: string = process.platform): string {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return String(platform || "unknown");
}

// ================ [source: extension/src/diag.ts] ================
/** 日志写文件，不写 stdout：TUI 模式下 console.log 会打花界面，rpc/json 模式下 stdout 是协议通道，
 *  混进一行日志客户端就解析失败。PI_REMOTE_DEBUG=1 时另抄一份到 stderr。 */
export const LOG_FILE = process.env.PI_REMOTE_LOG || path.join(os.homedir(), ".pi", "agent", "pi-remote-sync.log");

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export const LOG_CHECK_EVERY = 200;

let logCalls = 0;

/* ---------------- 诊断（get_host_diag）：最近错误环 + 日志尾部脱敏 ---------------- */
/** get_host_diag 最多回多少条最近错误；只留内存，不落盘 */
export const DIAG_ERROR_MAX = 20;

/** get_host_diag.logTail 最多回多少行；只读扩展自己的日志（含轮转出的 .old） */
export const LOG_TAIL_LINES = 100;

/** 从日志尾部最多读这么多字节再按行切，避免大日志整文件读进内存 */
const LOG_TAIL_MAX_BYTES = 256 * 1024;

/** 最近错误环形缓冲（进程内）。日志出错点与命令失败回包都会写这里。 */
export const diagRecentErrors: Array<{ at: number; message: string; code?: string }> = [];

/**
 * 日志文本脱敏：只给 get_host_diag 用。绝不把 relay token / 设备令牌 / Admin token
 * 原样带回网页；JSON/命令行里的 key=value 与 Bearer/JWT/sk- 形态也一并打码。
 * 宁可多打码，不可漏 token。
 */
export function redactDiagText(input: any): string {
  let s = String(input == null ? "" : input);
  // 当前进程拿到的真实密钥值先整段替换（最长优先，避免短 token 是长 token 的前缀时漏尾巴）
  const secrets = [process.env.PI_REMOTE_TOKEN, process.env.PI_REMOTE_DEVICE_TOKEN, process.env.PI_REMOTE_ADMIN_TOKEN]
    .map((v) => String(v || ""))
    .filter((v) => v.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) s = s.split(secret).join("***");
  // key=value / key: value / JSON 字段：token/secret/password/apiKey/authorization 等
  s = s.replace(
    /\b(token|secret|password|passwd|api[_-]?key|api[_-]?secret|authorization|auth[_-]?token|device[_-]?token|local[_-]?token|admin[_-]?token|relay[_-]?token|viewer[_-]?token|refresh[_-]?token|access[_-]?token)\b(\s*["']?\s*[:=]\s*["']?)([^\s"',;&]+)/gi,
    "$1$2***",
  );
  // URL 查询串里的 token
  s = s.replace(/([?&](?:token|access[_-]?token|device[_-]?token)=)[^&\s#]+/gi, "$1***");
  // HTTP Authorization / 常见供应商密钥
  s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1***");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "***");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "***");
  return s;
}

/** 记一条诊断错误。message 先脱敏再截断；code 可选（命令失败时带协议码）。 */
export function recordDiagError(message: any, code?: string): void {
  try {
    const text = redactDiagText(message).slice(0, 500);
    if (!text) return;
    const entry: { at: number; message: string; code?: string } = { at: Date.now(), message: text };
    if (code) entry.code = String(code);
    diagRecentErrors.push(entry);
    if (diagRecentErrors.length > DIAG_ERROR_MAX) diagRecentErrors.splice(0, diagRecentErrors.length - DIAG_ERROR_MAX);
  } catch {}
}

/** 既有日志点接入：含失败/异常/超时的日志自动进最近错误环。
 *  只做分类，不改变日志格式；真正的命令失败由 sendResult 带 code 单独记一条。 */
const DIAG_ERROR_RE = /(?:失败|异常|错误|超时|拒绝|越权|越界|崩溃|不可用|error|fail(?:ed|ure)?|exception|denied|refused)/i;

export function log(...args: any[]) {
  try {
    const text = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" ");
    // 诊断环必须写在 append 之前：日志文件写失败（磁盘满/权限）也要能被告知
    if (DIAG_ERROR_RE.test(text)) {
      let code: string | undefined;
      for (const a of args) {
        if (a && typeof a === "object" && typeof (a as any).code === "string" && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, (a as any).code)) {
          code = (a as any).code;
          break;
        }
      }
      recordDiagError(text, code);
    }
    const line = `${new Date().toISOString()} [pi-remote] ${text}\n`;
    if (process.env.PI_REMOTE_DEBUG === "1") process.stderr.write(line);
    // 每 200 行查一次体积（不是每个进程只查一次）：超过 5MB 轮转成 .old，避免无限增长
    if (++logCalls % LOG_CHECK_EVERY === 0) {
      try {
        if (fs.statSync(LOG_FILE).size > LOG_ROTATE_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + ".old");
      } catch {}
    }
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

/** 只读扩展自己的日志：默认 LOG_FILE，调用方可传 .old；任何异常都回空数组。 */
function tailLogFile(file: string, limit: number): string[] {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return [];
    const len = Math.min(st.size, LOG_TAIL_MAX_BYTES);
    const start = st.size - len;
    const fd = fs.openSync(file, "r");
    let buf: Buffer;
    try {
      let off = 0;
      const raw = Buffer.alloc(len);
      while (off < len) {
        const n = fs.readSync(fd, raw, off, len - off, start + off);
        if (!n) break;
        off += n;
      }
      buf = off === len ? raw : raw.subarray(0, off);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    let text = buf.toString("utf8");
    // 从文件中段开始时第一行可能被截断：丢掉这半行，只回完整行
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-Math.max(0, limit)).map((line) => redactDiagText(line).slice(0, 2000));
  } catch {
    return [];
  }
}

/** 日志尾部：当前日志不足 limit 行时，从 .old 尾部补足；合计最多 limit 行。 */
export function readLogTail(file: string = LOG_FILE, limit: number = LOG_TAIL_LINES): string[] {
  const cap = Math.max(0, Math.min(1000, Number(limit) || 0));
  if (!cap) return [];
  const current = tailLogFile(file, cap);
  if (current.length >= cap) return current;
  const older = tailLogFile(file + ".old", cap - current.length);
  return older.concat(current).slice(-cap);
}

/** Windows 与 macOS（APFS 默认）路径不分大小写：pi 给 D:\Users\...，调用方可能传 d:\users\...；Linux 区分 */
export function caseInsensitivePaths(platform: string = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

export function defaultDeviceName(platform: string = process.platform): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "Mac";
  if (platform === "linux") return "Linux";
  return platformId(platform);
}

function pathApiFor(platform: string = process.platform): any {
  return platform === "win32" ? path.win32 : path.posix;
}

/** 绝对路径；本机 POSIX 上再解开符号链接（pi 的 cwd 来自 getcwd()，macOS 的 /tmp 是 /private/tmp） */
export function realDir(p: any, platform: string = process.platform): string {
  let resolved = pathApiFor(platform).resolve(String(p));
  if (platform === process.platform && platform !== "win32") {
    try { resolved = fs.realpathSync.native(resolved); } catch {}
  }
  return resolved;
}

export function samePath(a: any, b: any, platform: string = process.platform): boolean {
  const x = String(a == null ? "" : a).replace(/\\/g, "/");
  const y = String(b == null ? "" : b).replace(/\\/g, "/");
  if (!x || !y) return false;
  return caseInsensitivePaths(platform) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * 上报给 relay 的 cwd 写法（房间注册与会话清单行；与 relay/devices.js 的 canonicalCwd 同一规则）：
 * Windows 上盘符 / UNC 开头的路径统一反斜杠、盘符大写、去尾分隔符（盘根留 "D:\"）；macOS / Linux 只去尾部 "/"。
 * 只改写法、不解析目录。
 */
export function canonicalCwd(p: any, platform: string = process.platform): string {
  const text = p == null ? "" : String(p);
  if (!text) return "";
  if (platform === "win32" && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(text)) {
    const windows = text.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return text.replace(/\/+$/, "") || "/";
}

/** PATH 里第一个可执行的 trash 的完整路径（Windows 也找 trash.exe / trash.cmd / trash.bat）；没有返回 ""。 */
function findTrashCommand(platform: string = process.platform, environ: any = process.env): string {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  const names = platform === "win32" ? ["trash.exe", "trash.cmd", "trash.bat", "trash"] : ["trash"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathApiFor(platform).join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return "";
}

/** 与 deploy/attach.cjs 同逻辑：Windows 的 trash.cmd 批处理 shim 必须经 cmd.exe，目标走环境变量避免 % 展开。 */
export function hasTrashCommand(platform: string = process.platform, environ: any = process.env): boolean {
  return findTrashCommand(platform, environ) !== "";
}

function runTrash(trash: string, target: string, platform: string, environ: any): any {
  const args = target.startsWith("-") ? ["--", target] : [target];
  const opts: any = { encoding: "utf8", timeout: 10000, env: environ, windowsHide: true };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(trash)) return spawnSync(trash, args, opts);
  const env = { ...(environ || process.env), PI_REMOTE_TRASH_TARGET: target };
  const comspec = String((environ && environ.ComSpec) || process.env.ComSpec || "cmd.exe");
  const quote = (s: any) => '"' + String(s).replace(/"/g, '""') + '"';
  const line = quote(trash) + (target.startsWith("-") ? " --" : "") + ' "%PI_REMOTE_TRASH_TARGET%"';
  return spawnSync(comspec, ["/d", "/s", "/c", `"${line}"`], { ...opts, env, windowsVerbatimArguments: true });
}

/**
 * 和 pi 删除会话文件一样的动作（P9 §4.2；deploy/attach.cjs 里有一份同逻辑的）：
 * 有 trash 就先移进废纸篓（文件名以 - 开头时按 pi 的写法补 --），失败或已经不在了再 unlink。
 */
export function deleteLikePi(
  file: string,
  platform: string = process.platform,
  environ: any = process.env,
): { ok: boolean; method?: "trash" | "unlink"; error?: string } {
  const target = String(file || "");
  const trash = findTrashCommand(platform, environ);
  if (trash) {
    let r: any = null;
    try {
      r = runTrash(trash, target, platform, environ);
    } catch (e: any) {
      r = { error: e };
    }
    if (r && !r.error && (r.status === 0 || !fs.existsSync(target))) return { ok: true, method: "trash" };
  }
  try {
    fs.unlinkSync(target);
    return { ok: true, method: "unlink" };
  } catch (e: any) {
    const code = e && e.code;
    return {
      ok: false,
      error: code === "EACCES" || code === "EPERM" ? "没有权限删除这个文件" : "删除失败：" + (e && e.message ? e.message : e),
    };
  }
}

/** 设备身份。account 缺省 admin；deviceId 为空时 room_register 不带该字段（服务端归未登记）。 */
export function deviceIdentity(env: any = process.env, platform: string = process.platform) {
  const accountId = String((env && env.PI_REMOTE_ACCOUNT) || "admin").trim() || "admin";
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  const fallbackName = defaultDeviceName(platform);
  const deviceName = String((env && env.PI_REMOTE_DEVICE_NAME) || fallbackName).trim() || fallbackName;
  return { accountId, deviceId, deviceName, platform: platformId(platform) };
}

export function attachStatePath(env: any = process.env) {
  const override = env && env.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(os.homedir(), ".pi", "agent", "remote-attach.json");
}

/**
 * 窗口是否允许连接。raw 为状态文件正文；null/空 = 文件不存在。
 * PI_REMOTE_ALWAYS_ONLINE=1 时直接放行。无 expiresAt 时视为长期有效；若显式写了 expiresAt 且已过期，或 JSON 损坏、deviceId 与 .env 不一致都关闭。
 */
/** 进程是否还活着：signal 0 只探测不发信号。EPERM = 存在但无权限，也算活着。 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return !!(e && e.code === "EPERM");
  }
}

export function evaluateAttachWindow(raw: any, env: any, now: number, alive: (pid: number) => boolean = pidAlive) {
  const environ = env || process.env;
  if (String(environ.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return { ok: true, reason: "always" };
  if (raw == null || raw === "") return { ok: false, reason: "missing" };
  let state: any;
  try {
    state = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, reason: "parse" };
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return { ok: false, reason: "parse" };
  const hasExp = state.expiresAt != null && state.expiresAt !== "";
  if (hasExp) {
    const exp = Number(state.expiresAt);
    if (!Number.isFinite(exp) || exp < now) return { ok: false, reason: "expired" };
  }
  const want = String(environ.PI_REMOTE_DEVICE_ID || "").trim();
  const got = String(state.deviceId || "").trim();
  if (!want || got !== want) return { ok: false, reason: "device" };
  // 窗口进程被强杀（任务管理器结束、断电）时来不及删状态文件：pid 已不存在就按窗口已关处理，
  // 不能一直放行到 expiresAt。没有 pid 字段的旧状态文件保持原行为。
  if (state.pid != null && state.pid !== "" && !alive(Number(state.pid))) return { ok: false, reason: "dead" };
  return { ok: true, reason: "open", state };
}

export function clipFirstMessage(value: any) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!text) return null;
  return text.length > FIRST_MESSAGE_MAX ? text.slice(0, FIRST_MESSAGE_MAX) : text;
}

export function readAttachWindow(file: string, env: any, now: number) {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    raw = null;
  }
  return evaluateAttachWindow(raw, env, now);
}

export function attachWindowOpen(file: string, env: any, now: number) {
  return readAttachWindow(file, env, now).ok;
}

/**
 * get_host_diag 的 attach 段：沿用 evaluateAttachWindow 的同一套窗口判定，
 * 但即使窗口已过期/设备不符也把文件里可读的 expiresAt / deviceId 带上，方便诊断。
 * 只读连接窗口自己的状态文件，不碰 cwd 之外的其它文件。
 */
export function attachDiagState(env: any = process.env, now: number = Date.now()) {
  const file = attachStatePath(env);
  let state: any = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
  } catch {}
  let active = false;
  try { active = readAttachWindow(file, env, now).ok; } catch {}
  const out: any = { active };
  if (state) {
    const hasExp = state.expiresAt != null && state.expiresAt !== "";
    const exp = hasExp ? Number(state.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp > 0) out.expiresAt = exp;
    const deviceId = String(state.deviceId || "").trim();
    if (deviceId) out.deviceId = deviceId;
  }
  return out;
}

/* ---------------- get_file：当前会话 cwd 内的只读文件 ---------------- */
/** 单个文件上限 5MB：文本可截断，图片不截断（截断的 base64 不是有效图片）。 */
export const FILE_MAX_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const FILE_TEXT_MIME: Record<string, string> = {
  txt: "text/plain", text: "text/plain", log: "text/plain", ini: "text/plain", conf: "text/plain", cfg: "text/plain", toml: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  json: "application/json", jsonc: "application/json", json5: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript", jsx: "text/plain",
  ts: "text/plain", tsx: "text/plain", mts: "text/plain", cts: "text/plain",
  css: "text/css", scss: "text/plain", less: "text/plain", html: "text/html", htm: "text/html",
  vue: "text/plain", svelte: "text/plain", xml: "application/xml", svg: "image/svg+xml",
  yml: "application/yaml", yaml: "application/yaml", csv: "text/csv", tsv: "text/tab-separated-values",
  sh: "text/x-shellscript", bash: "text/x-shellscript", zsh: "text/x-shellscript", ps1: "text/plain", bat: "text/plain", cmd: "text/plain",
  py: "text/x-python", rb: "text/plain", php: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", swift: "text/plain", dart: "text/plain", lua: "text/plain",
  c: "text/plain", h: "text/plain", cpp: "text/plain", hpp: "text/plain", cs: "text/plain",
  sql: "text/plain", env: "text/plain", diff: "text/x-diff", patch: "text/x-diff",
};

const FILE_SUFFIX_SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target",
  "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

/** 按扩展名分类：png/jpeg/gif/webp 走 base64，其余按 UTF-8 文本读（未知扩展再按内容嗅探二进制）。 */
export function mimeForFile(name: any): { kind: "image" | "text"; mimeType: string } {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

/** target 是否在 root 之内（含 root 本身）；path.relative 同时处理 `..` 与绝对路径越界。 */
function cleanWinPath(value: string, platform: string): string {
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root: string, target: string, platform: string = process.platform): boolean {
  const pa = pathApiFor(platform);
  // Windows 长路径 realpath 可能带 \\?\ 前缀：两侧去掉再比，避免同一个目录因前缀不同被判越界
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

/**
 * 相对路径直接查找 ENOENT 时，在 rootReal 内做有界 BFS 按路径后缀反查（支持模型只写短文件名如 `bridge.ts` 或 `src/bridge.ts`）。
 * 严格拒绝 `..` 与任何逃出 rootReal 的符号链接；跳过 node_modules/.git 等大目录，限定深度/条目/耗时。
 */
function findFileBySuffixInRoot(rootReal: string, requested: string, platform: string): string | null {
  const norm = String(requested || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "..")) return null;
  const needle = parts.join("/");
  const needleLower = needle.toLowerCase();
  const pa = pathApiFor(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let ciHit: string | null = null;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: rootReal, relPrefix: "", depth: 0 }];

  const verifyFile = (full: string): string | null => {
    try {
      const real = fs.realpathSync(full);
      if (!pathWithin(rootReal, real, platform)) return null;
      if (!fs.statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  while (queue.length > 0 && visited < FILE_SUFFIX_MAX_ENTRIES && Date.now() <= deadline) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) break;
      const name = String(entry.name || "");
      if (!name) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      const full = pa.join(cur.dir, name);
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (rel === needle || rel.endsWith("/" + needle)) {
          const verified = verifyFile(full);
          if (verified) return verified;
        } else if (!ciHit) {
          const relLower = rel.toLowerCase();
          if (relLower === needleLower || relLower.endsWith("/" + needleLower)) {
            const verified = verifyFile(full);
            if (verified) ciHit = verified;
          }
        }
      }
      if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
      }
    }
  }
  return ciHit;
}

function fileAccessError(e: any): RemoteError {
  const c = e && e.code;
  if (c === "ENOENT" || c === "ENOTDIR") return new RemoteError("not_found", "找不到这个文件");
  if (c === "EACCES" || c === "EPERM") return new RemoteError("unsupported", "没有权限读取这个文件");
  if (c === "ELOOP") return new RemoteError("unsupported", "符号链接循环，无法读取这个文件");
  return new RemoteError("internal", "读取文件失败：" + String((e && e.message) || e));
}

/**
 * 路径监狱：相对路径按 root（当前会话 cwd）解析，绝对路径也必须落在 root 内。
 * 先用字面路径挡 `..`，再 realpath 挡符号链接逃逸；相对路径 ENOENT 时在 root 内做有界后缀反查。
 */
export function resolveFileInRoot(root: any, requested: any, platform: string = process.platform): string {
  if (typeof requested !== "string" || !requested.trim()) throw new RemoteError("bad_args", "get_file 需要 path");
  if (requested.indexOf("\0") >= 0) throw new RemoteError("bad_args", "path 含非法字符");
  if (requested.length > 4096) throw new RemoteError("bad_args", "path 过长");
  const wantRoot = String(root || "");
  if (!wantRoot.trim()) throw new RemoteError("not_ready", "当前会话没有 cwd，无法限定文件范围");
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(wantRoot);
  } catch {
    rootReal = realDir(wantRoot, platform);
  }
  const pa = pathApiFor(platform);
  const candidate = pa.isAbsolute(requested) ? pa.resolve(requested) : pa.resolve(rootReal, requested);
  // 字面包含只在 realpath 失败时用于区分「越界」与「不存在」：
  // macOS 的 /tmp、/var 本身是符号链接，绝对路径按字面比会被误判成越界。
  const lexicalInside = pathWithin(rootReal, candidate, platform);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (e: any) {
    if (!lexicalInside) throw new RemoteError("cwd_not_allowed", "路径越界：只能读取当前会话目录内的文件");
    if (e && e.code === "ENOENT" && !pa.isAbsolute(requested)) {
      const found = findFileBySuffixInRoot(rootReal, requested, platform);
      if (found) return found;
    }
    throw fileAccessError(e);
  }
  if (!pathWithin(rootReal, real, platform)) throw new RemoteError("cwd_not_allowed", "路径越界：符号链接指向当前会话目录之外");
  return real;
}

/** 从 fd 读最多 max 字节（不把整个大文件读进内存）。 */
export function readFdBytes(fd: number, max: number): Buffer {
  const len = Math.max(0, Math.min(Number(max) || 0, FILE_MAX_BYTES));
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, off);
    if (!n) break;
    off += n;
  }
  return off === len ? buf : buf.subarray(0, off);
}

/** 严格 UTF-8 解码；截断读只允许裁掉末尾不完整的最多 3 个字节。 */
function decodeUtf8Prefix(buf: Buffer, cutTail: boolean): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    if (!cutTail) return null;
    for (let cut = 1; cut <= 3 && cut < buf.length; cut++) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      } catch {}
    }
    return null;
  }
}

/**
 * 读取 root 内一个普通文件，返回 get_file 契约：
 *   { name, mimeType, size, encoding:"utf8"|"base64", data, truncated }
 * 安全边界：只读普通文件（目录/管道/设备拒绝）、路径与符号链接都不能逃出 root。
 * 文本超过 5MB 返回前 5MB 并 truncated:true；图片超过 5MB 明确拒绝（半张 base64 无法渲染）。
 */
export function readFileInRoot(root: any, requested: any, platform: string = process.platform) {
  const real = resolveFileInRoot(root, requested, platform);
  let resolvedPath: string | undefined;
  const pa = pathApiFor(platform);
  if (typeof requested === "string" && !pa.isAbsolute(requested)) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(String(root || ""));
    } catch {
      rootReal = realDir(String(root || ""), platform);
    }
    const relPosix = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const reqNorm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (relPosix && relPosix !== reqNorm && (platform !== "win32" || relPosix.toLowerCase() !== reqNorm.toLowerCase())) {
      resolvedPath = relPosix;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(real, "r");
  } catch (e: any) {
    throw fileAccessError(e);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new RemoteError("unsupported", "只能读取普通文件（目录、管道、设备文件不支持）");
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0) throw new RemoteError("internal", "文件大小读不出来");
    const name = path.basename(real);
    const info = mimeForFile(name);
    if (info.kind === "image") {
      if (size > FILE_MAX_BYTES) {
        throw new RemoteError("payload_too_large", `图片过大（${size} 字节，上限 ${FILE_MAX_BYTES} 字节），不返回截断的图片`);
      }
      const buf = readFdBytes(fd, size);
      return {
        name,
        mimeType: info.mimeType,
        size: buf.length,
        encoding: "base64",
        data: buf.toString("base64"),
        truncated: false,
        ...(resolvedPath ? { resolvedPath } : {}),
      };
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    // 二进制嗅探：NUL 或非法 UTF-8 都明确报不支持，不把乱码当文本回给网页
    if (buf.includes(0)) throw new RemoteError("unsupported", "二进制文件不支持预览（只支持 UTF-8 文本与 png/jpeg/gif/webp 图片）");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new RemoteError("unsupported", "不是 UTF-8 文本文件，二进制不支持预览");
    return {
      name,
      mimeType: info.mimeType,
      size,
      encoding: "utf8",
      data,
      truncated,
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/* ---------------- get_host_diag：pi 版本只读 ---------------- */
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/**
 * 从 pi 包自己的 package.json 读版本（不执行外部命令、不依赖 PATH）。
 * 查找起点：显式参数 → process.argv[1]（pi 的 cli.js）→ 可执行文件所在目录 → require.main；
 * 逐级向上找 name === "@earendil-works/pi-coding-agent" 的 package.json。找不到回 null。
 * 编译成单文件的 pi（Windows 的 pi.exe）argv[1] 是内嵌虚拟路径，package.json 只在 exe 旁边。
 */
export function readPiVersion(start?: any, execPath: any = process.execPath): string | null {
  const starts: string[] = [];
  const seen = new Set<string>();
  const push = (value: any) => {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) return;
    let real = raw;
    try { real = fs.realpathSync(raw); } catch {}
    if (seen.has(real)) return;
    seen.add(real);
    starts.push(real);
  };
  push(start);
  push(process.argv[1]);
  push(execPath);
  try { push(require.main && require.main.filename); } catch {}
  try { push(require.resolve(PI_PACKAGE_NAME)); } catch {}
  for (const startPath of starts) {
    let dir = startPath;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
    } catch {
      dir = path.dirname(dir);
    }
    for (let depth = 0; depth < 12 && dir; depth++) {
      const pkgFile = path.join(dir, "package.json");
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if (pkg && pkg.name === PI_PACKAGE_NAME && typeof pkg.version === "string" && pkg.version.trim()) {
          return pkg.version.trim();
        }
      } catch {}
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

let piVersionMemo: { value: string | null } | null = null;

/** 本进程的 pi 版本（注册帧与 get_host_diag 共用）：只扫一次盘。 */
export function currentPiVersion(): string | null {
  if (!piVersionMemo) piVersionMemo = { value: readPiVersion(process.argv[1]) };
  return piVersionMemo.value;
}

/** 连接窗口关闭时给老式配置的醒目提示。老配置只有 PI_REMOTE_RELAY/PI_REMOTE_TOKEN，
 *  没有 PI_REMOTE_DEVICE_ID 时窗口文件永远匹配不上——以前这里静默不连接，用户只会以为扩展坏了。
 *  只返回文案，不改启用逻辑（PI_REMOTE_ALWAYS_ONLINE=1 仍然直接放行）。 */
export function attachGateHint(verdict: any, env: any, file: string) {
  const reason = verdict && verdict.reason;
  const windowFile = String(file || "");
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (reason === "missing") {
    return "警告：连接窗口文件不存在（" + windowFile + "），relay 未连接。"
      + (deviceId ? "" : "当前没有 PI_REMOTE_DEVICE_ID，老式 PI_REMOTE_RELAY/PI_REMOTE_TOKEN 配置不会连接；")
      + "请在网页上打开 attach 窗口（并确保 PI_REMOTE_DEVICE_ID 已配置），或临时设 PI_REMOTE_ALWAYS_ONLINE=1。";
  }
  if (reason === "device") {
    return deviceId
      ? "警告：attach 窗口的 deviceId 与本机 PI_REMOTE_DEVICE_ID（" + deviceId + "）不一致（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。"
      : "警告：缺少 PI_REMOTE_DEVICE_ID，attach 窗口（" + windowFile + "）无法匹配，relay 不会连接；请配置设备编号后重新打开 attach 窗口，或临时设 PI_REMOTE_ALWAYS_ONLINE=1。";
  }
  if (reason === "parse") return "警告：连接窗口文件损坏（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。";
  if (reason === "dead") return "警告：连接窗口所属进程已退出（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。";
  return null; // expired 是正常轮换，不刷日志
}

/** 公网 ws:// 的醒目提示：不拒绝连接（避免当前部署直接失联），只把明文传输风险写进日志。 */
export function insecureRelayWarning(relayUrl: any) {
  let u: URL;
  try {
    u = new URL(String(relayUrl || ""));
  } catch {
    return null;
  }
  if (u.protocol !== "ws:") return null;
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host);
  if (loopback) return null;
  return "警告：relay 地址 " + relayUrl + " 使用明文 ws:// 且不是本机回环地址，token 与消息会在网络上明文传输；建议改用 wss:// 或 SSH 隧道。";
}

// ================ [source: extension/src/auto-online.ts] ================
export const AUTO_PROFILE_FILE_NAME = "pi-remote.json";
export const STANDALONE_ENV_FILE_NAME = "pi-remote.env";
export const AUTO_ATTACH_LOCK_SUFFIX = ".autostart.lock";
export const AUTO_ATTACH_LOCK_STALE_MS = 15_000;
export const AUTO_ATTACH_COOLDOWN_MS = 20_000;
const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";

export interface AutoOnlineProfile {
  hydrated: boolean;
  source: string | null;
  profilePath: string;
  rootDir: string | null;
  envFile: string | null;
  attachScript: string | null;
  autoAttach: boolean;
}

export function agentDirOf(env: any = process.env, home: string = os.homedir()): string {
  const custom = env && typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
  if (custom) return path.resolve(custom);
  return path.join(home, ".pi", "agent");
}

export function autoProfilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(agentDirOf(env, home), AUTO_PROFILE_FILE_NAME);
}

function unquoteEnvValue(raw: string): string {
  let v = String(raw ?? "").trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

/** Parse a `.env` file with the same rules as deploy/lib/attach-env.cjs (no shell evaluation). */
export function parseSimpleEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    if (!key || /\s/.test(key)) continue;
    out[key] = unquoteEnvValue(s.slice(eq + 1));
  }
  return out;
}

function isFalsyFlag(value: unknown): boolean {
  return /^(0|false|off|no)$/i.test(String(value ?? "").trim());
}

function isTruthyFlag(value: unknown): boolean {
  return /^(1|true|on|yes)$/i.test(String(value ?? "").trim());
}

function resolveNodeExecutable(execPath: string = process.execPath): string {
  const p = String(execPath || "").trim();
  if (p && /^node(?:\.exe)?$/i.test(path.basename(p))) return p;
  return "node";
}

export function readAutoProfileFile(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): { path: string; data: Record<string, any> | null } {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const file = autoProfilePath(env, home);
  try {
    const raw = fsImpl.readFileSync(file, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { path: file, data: parsed };
    }
  } catch {}
  return { path: file, data: null };
}

/**
 * Hydrate missing `PI_REMOTE_*` env vars from the user's profile (`~/.pi/agent/pi-remote.json`
 * or `~/.pi/agent/pi-remote.env`) so simply running `pi` in any terminal works without a wrapper script.
 *
 * Isolation & precedence guarantees:
 * - Explicit `process.env` keys ALWAYS win and are never overwritten.
 * - `PI_REMOTE_NO_AUTO_ENV=1` completely disables profile discovery.
 * - If an explicit `PI_REMOTE_ATTACH_FILE` is already present in `env` and `PI_REMOTE_AUTO_ATTACH`
 *   is not explicitly truthy, skips reading `~/.pi/agent/pi-remote.json` so isolated tests and
 *   custom attach instances never pick up the user's global profile.
 */
export function hydrateAutoEnv(
  env: any = process.env,
  opts: { home?: string; fsImpl?: any } = {},
): AutoOnlineProfile {
  const fsImpl = opts.fsImpl || fs;
  const home = opts.home || os.homedir();
  const profileFile = autoProfilePath(env, home);
  const empty: AutoOnlineProfile = {
    hydrated: false,
    source: null,
    profilePath: profileFile,
    rootDir: null,
    envFile: null,
    attachScript: null,
    autoAttach: false,
  };
  if (!env || typeof env !== "object") return empty;
  if (String(env.PI_REMOTE_NO_AUTO_ENV || "").trim() === "1") return empty;

  const explicitAttachFile = typeof env.PI_REMOTE_ATTACH_FILE === "string" && env.PI_REMOTE_ATTACH_FILE.trim() !== "";
  const explicitAutoAttachOn = isTruthyFlag(env.PI_REMOTE_AUTO_ATTACH);
  if (explicitAttachFile && !explicitAutoAttachOn) {
    return empty;
  }

  const profileRes = readAutoProfileFile(env, { home, fsImpl });
  const profile = profileRes.data;
  const rootDir =
    profile && typeof profile.rootDir === "string" && profile.rootDir.trim()
      ? path.resolve(profile.rootDir.trim())
      : null;

  let attachScript: string | null = null;
  if (profile && typeof profile.attachScript === "string" && profile.attachScript.trim()) {
    attachScript = path.resolve(profile.attachScript.trim());
  } else if (rootDir) {
    attachScript = path.join(rootDir, "deploy", "attach.cjs");
  }

  // Candidate .env precedence: PI_REMOTE_PI_ENV_FILE > PI_REMOTE_ENV > ~/.pi/agent/pi-remote.env > profile.envFile > <rootDir>/.env
  const candidates: Array<{ file: string; source: string }> = [];
  const pushCandidate = (rawPath: unknown, source: string) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolved = path.resolve(rawPath.trim());
    if (!candidates.some((c) => c.file === resolved)) candidates.push({ file: resolved, source });
  };
  pushCandidate(env.PI_REMOTE_PI_ENV_FILE, "PI_REMOTE_PI_ENV_FILE");
  pushCandidate(env.PI_REMOTE_ENV, "PI_REMOTE_ENV");
  pushCandidate(path.join(agentDirOf(env, home), STANDALONE_ENV_FILE_NAME), STANDALONE_ENV_FILE_NAME);
  if (profile && typeof profile.envFile === "string") pushCandidate(profile.envFile, AUTO_PROFILE_FILE_NAME);
  if (rootDir) pushCandidate(path.join(rootDir, ".env"), "rootDir");

  let envFile: string | null = null;
  let source: string | null = null;
  for (const c of candidates) {
    try {
      if (fsImpl.existsSync(c.file) && fsImpl.statSync(c.file).isFile()) {
        envFile = c.file;
        source = c.source;
        break;
      }
    } catch {}
  }

  let hydrated = false;
  if (envFile) {
    try {
      const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
      const envDir = path.dirname(envFile);
      for (const [key, val] of Object.entries(vars)) {
        if (!key.startsWith("PI_REMOTE_")) continue;
        if (!val) continue;
        if (typeof env[key] === "string" && env[key].trim() !== "") continue;
        if (key === "PI_REMOTE_DEVICE_KEY_FILE" || key === "PI_REMOTE_ATTACH_FILE") {
          env[key] = path.resolve(envDir, val);
        } else {
          env[key] = val;
        }
        hydrated = true;
      }
      // Key-paired installs may place pi-remote-device.key.json right next to .env without setting PI_REMOTE_DEVICE_KEY_FILE.
      if (!(typeof env.PI_REMOTE_DEVICE_KEY_FILE === "string" && env.PI_REMOTE_DEVICE_KEY_FILE.trim())) {
        const siblingKey = path.join(envDir, DEVICE_KEY_FILE_NAME);
        try {
          if (fsImpl.existsSync(siblingKey) && fsImpl.statSync(siblingKey).isFile()) {
            env.PI_REMOTE_DEVICE_KEY_FILE = siblingKey;
            hydrated = true;
          }
        } catch {}
      }
    } catch (e: any) {
      log("读取自动配置文件失败:", envFile, e?.message || String(e));
    }
  }

  let attachExists = false;
  if (attachScript) {
    try {
      attachExists = fsImpl.existsSync(attachScript) && fsImpl.statSync(attachScript).isFile();
    } catch {
      attachExists = false;
    }
  }

  const disabledByEnv =
    isFalsyFlag(env.PI_REMOTE_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_NO_AUTO_ATTACH) ||
    isTruthyFlag(env.PI_REMOTE_REQUIRE_ATTACH);
  const disabledByProfile = profile && profile.autoAttach === false && !explicitAutoAttachOn;
  const autoAttach = !disabledByEnv && !disabledByProfile && attachExists && !!envFile;

  return {
    hydrated,
    source,
    profilePath: profileFile,
    rootDir,
    envFile,
    attachScript: attachExists ? attachScript : null,
    autoAttach,
  };
}

/**
 * If `.env` initially lacked `PI_REMOTE_DEVICE_ID` and background attach auto-initialized it,
 * pick it up into `env` without requiring the user to restart `pi`.
 */
export function refreshDeviceIdFromEnvFile(
  env: any = process.env,
  envFile: string | null | undefined,
  fsImpl: any = fs,
): string {
  const existing = env && typeof env.PI_REMOTE_DEVICE_ID === "string" ? env.PI_REMOTE_DEVICE_ID.trim() : "";
  if (existing) return existing;
  if (!envFile) return "";
  try {
    const vars = parseSimpleEnv(fsImpl.readFileSync(envFile, "utf8"));
    const fresh = typeof vars.PI_REMOTE_DEVICE_ID === "string" ? vars.PI_REMOTE_DEVICE_ID.trim() : "";
    if (fresh) {
      env.PI_REMOTE_DEVICE_ID = fresh;
      return fresh;
    }
  } catch {}
  return "";
}

function tryAcquireAutoAttachLock(lockFile: string, now: number, fsImpl: any = fs, alive: (pid: number) => boolean = pidAlive): boolean {
  try {
    fsImpl.mkdirSync(path.dirname(lockFile), { recursive: true });
  } catch {}
  const tryCreate = () => {
    const payload = JSON.stringify({ pid: process.pid, at: now });
    const fd = fsImpl.openSync(lockFile, "wx", 0o600);
    try {
      fsImpl.writeSync(fd, payload, null, "utf8");
    } finally {
      try { fsImpl.closeSync(fd); } catch {}
    }
    return true;
  };
  try {
    return tryCreate();
  } catch (e: any) {
    if (!e || e.code !== "EEXIST") return false;
  }
  // Check whether the existing lock is stale (expired or owner dead).
  try {
    const raw = fsImpl.readFileSync(lockFile, "utf8");
    const parsed = JSON.parse(raw);
    const at = Number(parsed && parsed.at);
    const ownerPid = Number(parsed && parsed.pid);
    const staleByTime = !Number.isFinite(at) || now - at > AUTO_ATTACH_LOCK_STALE_MS;
    const staleByPid = Number.isInteger(ownerPid) && ownerPid > 0 && !alive(ownerPid);
    if (!staleByTime && !staleByPid) return false;
    try { fsImpl.unlinkSync(lockFile); } catch {}
    return tryCreate();
  } catch {
    try {
      const st = fsImpl.statSync(lockFile);
      if (now - st.mtimeMs > AUTO_ATTACH_LOCK_STALE_MS) {
        try { fsImpl.unlinkSync(lockFile); } catch {}
        return tryCreate();
      }
    } catch {}
    return false;
  }
}

export interface AutoAttachSpawnResult {
  spawned: boolean;
  reason: string;
  pid?: number;
}

/**
 * Silently spawn `deploy/attach.cjs --auto-background` when plain `pi` starts without an active
 * attach window. Uses an atomic lockfile so concurrent `pi` terminals only spawn a single daemon.
 */
export function maybeSpawnAutoAttach(opts: {
  profile: AutoOnlineProfile | null | undefined;
  env?: any;
  cwd?: string | null;
  now?: number;
  fsImpl?: any;
  spawnImpl?: any;
  alive?: (pid: number) => boolean;
  execPath?: string;
}): AutoAttachSpawnResult {
  const env = opts.env || process.env;
  const fsImpl = opts.fsImpl || fs;
  const spawnImpl = opts.spawnImpl || spawn;
  const alive = opts.alive || pidAlive;
  const now = typeof opts.now === "number" ? opts.now : Date.now();
  const profile = opts.profile;

  if (!profile || !profile.autoAttach || !profile.attachScript || !profile.envFile) {
    return { spawned: false, reason: "disabled" };
  }
  if (String(env.PI_REMOTE_ALWAYS_ONLINE || "").trim() === "1") {
    return { spawned: false, reason: "always_online" };
  }
  const attachFile = attachStatePath(env);
  if (attachWindowOpen(attachFile, env, now)) {
    return { spawned: false, reason: "already_open" };
  }

  const lockFile = attachFile + AUTO_ATTACH_LOCK_SUFFIX;
  if (!tryAcquireAutoAttachLock(lockFile, now, fsImpl, alive)) {
    return { spawned: false, reason: "locked" };
  }

  try {
    // Re-check after acquiring lock in case another process just wrote remote-attach.json.
    if (attachWindowOpen(attachFile, env, now)) {
      return { spawned: false, reason: "already_open" };
    }
    const args = [profile.attachScript, "--env", profile.envFile, "--allow-remote", "--auto-background"];
    if (opts.cwd && typeof opts.cwd === "string" && opts.cwd.trim()) {
      args.push("--project", opts.cwd.trim());
    }
    const childEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined || v === null) continue;
      if (k === "PI_REMOTE_PID_FILE" || k === "PI_REMOTE_CLOSE_ON_EXIT") continue;
      childEnv[k] = String(v);
    }
    const nodeBin = resolveNodeExecutable(opts.execPath);
    const child = spawnImpl(nodeBin, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: childEnv,
    });
    if (child && typeof child.unref === "function") child.unref();
    const pid = child && typeof child.pid === "number" ? child.pid : undefined;
    log("未检测到运行中的 attach 窗口，已自动在后台静默启动 attach" + (pid ? ` (pid=${pid})` : ""));
    return { spawned: true, reason: "spawned", pid };
  } catch (e: any) {
    try { fsImpl.unlinkSync(lockFile); } catch {}
    log("自动后台启动 attach 失败:", e?.message || String(e));
    return { spawned: false, reason: "spawn_error" };
  }
}

/** Cleanly stop the currently active attach window (used by `/pi-remote offline`). */
export function stopAttachWindow(
  env: any = process.env,
  opts: { fsImpl?: any; killImpl?: (pid: number, sig?: string | number) => void; alive?: (pid: number) => boolean } = {},
): { stopped: boolean; reason: string; pid?: number } {
  const fsImpl = opts.fsImpl || fs;
  const alive = opts.alive || pidAlive;
  const killImpl = opts.killImpl || ((pid: number, sig?: any) => process.kill(pid, sig));
  const attachFile = attachStatePath(env);
  let state: any = null;
  try {
    state = JSON.parse(fsImpl.readFileSync(attachFile, "utf8"));
  } catch {
    return { stopped: false, reason: "missing" };
  }
  const pid = Number(state && state.pid);
  if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) {
    try { fsImpl.unlinkSync(attachFile); } catch {}
    return { stopped: false, reason: "not_running" };
  }
  try {
    killImpl(pid, "SIGTERM");
    return { stopped: true, reason: "signaled", pid };
  } catch (e: any) {
    return { stopped: false, reason: e?.message || "kill_failed", pid };
  }
}

// ================ [source: extension/src/file-prefetch.ts] ================
/**
 * 模型回复引用文件的自动预上传（file_cache_put）与写后失效（file_cache_invalidate）。
 *
 * 传输与安全纪律：
 *   - 只在助手消息完成（message_end）时异步触发，按 25ms 错峰发送，绝不阻塞实时对话事件；
 *   - 每条回复最多预上传 8 个文件，单文件上限 512 KB（大文件留给用户点击时按需 get_file 拉取，上限 5 MB）；
 *   - 严格走 resolveFileInRoot / readFileInRoot 路径监狱，只上传 cwd 内普通 UTF-8 文本或小图，跳过越界/二进制；
 *   - 加密房间（contentReady / roomKeyCache）绝不向中转预上传明文；
 *   - 本机按 (roomId, realPath, mtimeMs, size) 在 4 分钟内去重，不重复上传未改动的文件；
 *   - 工具 write/edit 完成后立即发送 file_cache_invalidate，避免 5 分钟内读到旧内容。
 */


export const PREFETCH_MAX_FILES_PER_MSG = 8;
export const PREFETCH_MAX_BYTES = 512 * 1024;
export const PREFETCH_DEDUPE_MS = 4 * 60 * 1000;
const PREFETCH_STAGGER_MS = 25;
const PREFETCH_LOCAL_CACHE_MAX = 128;

const PREFETCH_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "jsonc", "json5", "jsonl", "ndjson",
  "md", "mdx", "markdown", "rst", "org", "tex", "bib",
  "css", "scss", "sass", "less", "styl", "html", "htm", "vue", "svelte", "astro",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd",
  "py", "pyi", "ipynb", "rb", "go", "rs", "java", "kt", "kts", "scala", "swift",
  "c", "cc", "cpp", "cxx", "h", "hpp", "hh", "cs", "csproj", "sln", "fs", "fsx",
  "lua", "pl", "pm", "php", "r", "ex", "exs", "erl", "clj", "dart", "zig", "sol", "nix",
  "proto", "graphql", "gql", "prisma", "sql", "xml", "plist", "svg", "csv", "tsv",
  "txt", "text", "log", "lock", "diff", "patch", "gradle", "cmake", "mk", "tf", "tfvars", "hcl",
  "service", "socket", "timer", "desktop",
  "png", "jpg", "jpeg", "gif", "webp",
]);

const PREFETCH_FILENAMES = new Set([
  "makefile", "gnumakefile", "dockerfile", "containerfile", "procfile",
  "gemfile", "rakefile", "brewfile", "vagrantfile", "caddyfile", "justfile",
  "taskfile", "jenkinsfile", "codeowners", "go.mod", "go.sum", "go.work",
  "license", "licence", "readme", "changelog", "changes", "contributing", "authors", "notice",
]);

const PREFETCH_DOTFILES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".npmrc", ".nvmrc", ".yarnrc",
  ".prettierrc", ".prettierignore", ".eslintrc", ".eslintignore", ".editorconfig",
  ".dockerignore", ".bashrc", ".zshrc", ".profile", ".env",
]);

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "str_replace", "create_file"]);
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript|vbscript|blob|about):)/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_RE = /^[a-z]:[/\\]/i;
const SHELL_META_RE = /[|&;<>$`*?{}\[\]()=!\u0000-\u001f]/;
const DOMAIN_SEG_RE = /^[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai|cn|edu|gov|co|me|xyz|tv|gg)$/i;

function decodeFileUriLocal(raw: string): string | null {
  const noHash = raw.split("#")[0].split("?")[0];
  const m = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(noHash);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host && host !== "localhost") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (/^\/[a-z]:\//i.test(decoded)) return decoded.slice(1);
  return decoded;
}

function cleanRefCandidate(raw: string, allowSpaces: boolean): string | null {
  let text = String(raw || "").trim();
  if (!text || text.length > 240) return null;
  if (text.length > 1 && ((text[0] === '"' && text.endsWith('"')) || (text[0] === "'" && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  if (/^file:/i.test(text)) {
    const decoded = decodeFileUriLocal(text);
    if (!decoded) return null;
    text = decoded;
  } else {
    if (text.startsWith("#") || text.startsWith("//") || /^www\./i.test(text) || URL_SCHEME_RE.test(text)) return null;
    const hashIdx = text.indexOf("#");
    if (hashIdx >= 0) text = text.slice(0, hashIdx);
    const queryIdx = text.indexOf("?");
    if (queryIdx >= 0) text = text.slice(0, queryIdx);
    if (allowSpaces && text.includes("%")) {
      try { text = decodeURIComponent(text); } catch { return null; }
    }
  }
  text = text.replace(LINE_SUFFIX_RE, "").trim();
  if (SCHEME_RE.test(text) && !WIN_DRIVE_RE.test(text)) return null;
  if (!text || text.length > 240 || /[\r\n\u0000]/.test(text)) return null;
  if (!allowSpaces && /\s/.test(text)) return null;
  if (SHELL_META_RE.test(text) || text.startsWith("-")) return null;
  const norm = text.replace(/\\/g, "/");
  const slash = norm.indexOf("/");
  if (slash > 0 && DOMAIN_SEG_RE.test(norm.slice(0, slash))) return null;
  const base = norm.split("/").pop() || "";
  if (!base || base === "." || base === "..") return null;
  const lower = base.toLowerCase();
  if (PREFETCH_FILENAMES.has(lower) || PREFETCH_DOTFILES.has(lower) || /^\.env(?:\..+)?$/i.test(base)) return text;
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(base);
  if (!extMatch || !PREFETCH_EXTENSIONS.has(extMatch[1].toLowerCase())) return null;
  if (/^\d+(?:\.\d+)+$/.test(base)) return null;
  return text;
}

/** 去掉围栏代码块（```...``` / ~~~...~~~），只扫描回复正文里的文件引用。 */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = String(markdown || "").split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fenceChar) {
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        continue;
      }
      out.push(line);
    } else if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && /^\s*$/.test(line.slice(m[0].length))) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

/** 从助手回复 Markdown 文本中提取引用的文件路径（Markdown 链接、行内代码、正文裸路径）。 */
export function extractFileRefsFromText(markdown: string, limit: number = PREFETCH_MAX_FILES_PER_MSG): string[] {
  const body = stripFencedCodeBlocks(markdown);
  if (!body.trim()) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null) => {
    if (!candidate || results.length >= limit) return;
    const key = candidate.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    results.push(candidate);
  };

  // 1. Markdown 链接 [label](href)
  const linkRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(body)) !== null && results.length < limit) {
    if (m[0].startsWith("!")) continue;
    const rawHref = m[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
    push(cleanRefCandidate(rawHref, true));
  }

  // 2. 行内代码 `path/to/file.ts:10-20`
  const codeRe = /`([^`\r\n]{1,240})`/g;
  while ((m = codeRe.exec(body)) !== null && results.length < limit) {
    push(cleanRefCandidate(m[1], false));
  }

  // 3. 正文裸路径（必须含 `/` 或 `\` 或 `file://`；跳过链接与行内代码已覆盖的文本）
  const plain = body.replace(linkRe, " ").replace(codeRe, " ");
  if (plain.includes("/") || plain.includes("\\")) {
    const bareRe =
      /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|file:\/\/[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|(?:[A-Za-z]:[\\/]|~\/|\.\.?[\\/]|\/|[A-Za-z0-9._-]+[\\/])[A-Za-z0-9._\\/#:@+-]+/gi;
    while ((m = bareRe.exec(plain)) !== null && results.length < limit) {
      const raw = m[0];
      if (/^(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)/i.test(raw)) continue;
      const start = m.index;
      if (start > 0 && /[A-Za-z0-9_@]/.test(plain[start - 1])) continue;
      if (start >= 3 && plain.slice(start - 3, start) === "://") continue;
      const trimmed = raw.replace(/[.,;:!?]+$/, "");
      if (!trimmed || /^[^/\\]+@/.test(trimmed)) continue;
      if (!/^file:/i.test(trimmed) && !trimmed.includes("/") && !trimmed.includes("\\")) continue;
      push(cleanRefCandidate(trimmed, false));
    }
  }

  return results;
}

function extractToolPathsFromArgs(args: any): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  }
  return out;
}

function resolveRefWithToolHints(refPath: string, toolPaths: string[]): string {
  const normReq = refPath.replace(/\\/g, "/");
  if (normReq.startsWith("/") || WIN_DRIVE_RE.test(normReq) || normReq.startsWith("./") || normReq.startsWith("../")) {
    return refPath;
  }
  const suffix = "/" + normReq;
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (normCand === normReq || normCand.endsWith(suffix)) return cand;
  }
  const suffixLower = suffix.toLowerCase();
  const reqLower = normReq.toLowerCase();
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
    if (normCand === reqLower || normCand.endsWith(suffixLower)) return cand;
  }
  return refPath;
}

function isRoomEncryptedOnBridge(bridge: any): boolean {
  if (!bridge) return true;
  if (typeof bridge.contentReady === "function" && bridge.contentReady()) return true;
  if (bridge.roomId && bridge.roomKeyCache && bridge.roomKeyCache.has(bridge.roomId)) return true;
  return false;
}

function extractAssistantTextAndToolPaths(message: any): { text: string; toolPaths: string[] } {
  if (!message || typeof message !== "object") return { text: "", toolPaths: [] };
  if (typeof message.content === "string") return { text: message.content, toolPaths: [] };
  if (!Array.isArray(message.content)) return { text: "", toolPaths: [] };
  const textParts: string[] = [];
  const toolPaths: string[] = [];
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.arguments) {
      for (const p of extractToolPathsFromArgs(block.arguments)) toolPaths.push(p);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.input) {
      for (const p of extractToolPathsFromArgs(block.input)) toolPaths.push(p);
    }
  }
  return { text: textParts.join("\n\n"), toolPaths: toolPaths.reverse() };
}

/**
 * 助手消息结束时，异步将回复中引用的文件预上传到中转端 5 分钟临时内存缓存。
 */
export function bridgePrefetchMessageFiles(bridge: any, message: any) {
  if (!bridge || bridge.noFileCache) return;
  if (!bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!message || message.role !== "assistant") return;
  if (isRoomEncryptedOnBridge(bridge)) return;

  const { text, toolPaths } = extractAssistantTextAndToolPaths(message);
  if (!text) return;
  const refs = extractFileRefsFromText(text, PREFETCH_MAX_FILES_PER_MSG);
  if (!refs.length) return;

  const roomId = String(bridge.roomId);
  const cwd = String(bridge.cwd);
  const platform = bridge.platform || process.platform;
  const dedupeMap: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> =
    bridge.prefetchedFiles || (bridge.prefetchedFiles = new Map());

  refs.forEach((rawRef, idx) => {
    const timer = setTimeout(() => {
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId || bridge.cwd !== cwd) return;
      if (isRoomEncryptedOnBridge(bridge)) return;
      const targetRef = resolveRefWithToolHints(rawRef, toolPaths);
      let real: string;
      let st: fs.Stats;
      try {
        real = resolveFileInRoot(cwd, targetRef, platform);
        st = fs.statSync(real);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > PREFETCH_MAX_BYTES) return;
      const cacheKey = `${roomId}\0${real}`;
      const now = Date.now();
      const prev = dedupeMap.get(cacheKey);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && now - prev.uploadedAt < PREFETCH_DEDUPE_MS) {
        return;
      }
      let file: any;
      try {
        file = readFileInRoot(cwd, targetRef, platform);
      } catch {
        return;
      }
      // 再次检查连接状态（读盘后）
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId) return;
      bridge.send({
        type: "file_cache_put",
        room: roomId,
        cwd,
        path: targetRef,
        ...(file && file.resolvedPath ? { resolvedPath: file.resolvedPath } : {}),
        file,
      });
      if (dedupeMap.size >= PREFETCH_LOCAL_CACHE_MAX) {
        const oldestKey = dedupeMap.keys().next().value;
        if (oldestKey !== undefined) dedupeMap.delete(oldestKey);
      }
      dedupeMap.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, uploadedAt: now });
    }, idx * PREFETCH_STAGGER_MS);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  });
}

/**
 * 本机 write/edit 等修改类工具执行完成后，立即通知中转失效对应文件的 5 分钟临时缓存。
 */
export function bridgeInvalidateFileCacheForTool(bridge: any, event: any) {
  if (!bridge || bridge.noFileCache || !bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!event || event.isError) return;
  const toolName = String(event.toolName || event.name || "").trim().toLowerCase();
  if (!MUTATING_FILE_TOOLS.has(toolName)) return;
  const paths = [
    ...extractToolPathsFromArgs(event.args),
    ...extractToolPathsFromArgs(event.input),
  ];
  if (!paths.length) return;
  const dedupeMap: Map<string, any> | undefined = bridge.prefetchedFiles;
  if (dedupeMap && dedupeMap.size > 0) {
    const platform = bridge.platform || process.platform;
    for (const p of paths) {
      try {
        const real = resolveFileInRoot(bridge.cwd, p, platform);
        dedupeMap.delete(`${bridge.roomId}\0${real}`);
      } catch {}
    }
  }
  bridge.send({
    type: "file_cache_invalidate",
    room: bridge.roomId,
    cwd: bridge.cwd,
    paths,
  });
}

// ================ [source: extension/src/dialog-approval.ts] ================
/* ---------------- 对话框观察（O1：dialog_open/close、ext_status、ext_notify） ----------------
 * 机制（pi 源码查实，审查 TUI 章 §三 N2）：全部扩展共用同一个 uiContext 对象，
 * ctx.ui 是返回它的 getter，方法在调用时按属性查找——把该对象上的 dialog 与
 * fire-and-forget 方法 wrap 一层（捕获入参 → 原样透传原方法），即可被动观测。
 * 这依赖 pi 的实现细节而非文档 API，因此三件纪律是硬验收（定版说明第一部分 §1）：
 *  ①自检：ui_prompt_start 到达而 tap 未捕获到对应调用 → 判失效、回退信号模式（UI 只剩
 *    ui_prompt 等待条，即今天的行为）、Host 诊断 tap 字段可见；
 *  ②fail-open：捕获逻辑全包 try，绝不影响原方法的调用、返回值与抛出；
 *  ③本机零感知：不延迟、不改返回值、不改本机任何呈现。
 * wrap 只做一次并打标记（TAP_TAG）：模块重求值/换会话时新 Bridge 通过 tapSink 接管
 * 已 wrap 的方法，不叠第二层。宿主重设 context（ui 对象换了）时在 ui_prompt_start
 * 的自检路径里自愈重装。
 * 截断口径全部取 PROTOCOL.limits（协议登记值），不在代码里另立数字。 */

/** tap 出口：永远指向当前活跃的 Bridge。已 wrap 方法的闭包只认它，不绑旧实例。 */
export const tapSink: { bridge: any } = { bridge: null };

export const TAP_TAG = "__piRemoteTapV1";

export const DIALOG_KINDS = new Set(["select", "confirm", "input", "editor"]);

export function dialogText(value: any, max: number): string | undefined {
  return typeof value === "string" ? value.slice(0, max) : undefined;
}

/** select 选项封顶：最多 dialogOptionsMax 项、每项 dialogOptionChars 字；被截时带 optionsTotal 总数。 */
export function capDialogOptions(value: any): { options: string[]; optionsTotal?: number } {
  if (!Array.isArray(value)) return { options: [] };
  const all = value.map((v) => String(v ?? "").slice(0, PROTOCOL.limits.dialogOptionChars));
  const out: { options: string[]; optionsTotal?: number } = { options: all.slice(0, PROTOCOL.limits.dialogOptionsMax) };
  if (all.length > out.options.length) out.optionsTotal = all.length;
  return out;
}

/** 四种 dialog 的入参 → dialog_open 帧（观察形态）。字段口径见 protocol/v4.json 的 dialog.observe。 */
export function buildDialogOpen(kind: string, args: any[], dialogId: string, startedAt: number): any {
  const ev: any = { type: "dialog_open", dialogId, kind, startedAt };
  const title = dialogText(args[0], PROTOCOL.limits.dialogTitleMax);
  if (title !== undefined) ev.title = title;
  if (kind !== "editor") {
    const opts = args[2];
    const timeout = opts && typeof opts === "object" ? opts.timeout : undefined;
    if (typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0) ev.timeout = timeout;
  }
  if (kind === "select" || kind === "multiselect") Object.assign(ev, capDialogOptions(args[1]));
  // Approval-gate selects carry the full command after a newline in the
  // prompt (see checkToolCallApproval): split it into title + message so
  // the card renders the complete command in its body instead of losing
  // everything past the 120-char title cap. Only the gate's own option
  // triple marks a select as an approval; other selects keep the prompt
  // verbatim in the title, exactly as before.
  if (kind === "select" && typeof args[0] === "string" && args[0].includes("\n")) {
    const opts = (ev as any).options as string[] | undefined;
    if (opts && opts.length === 3 && opts[0] === APPROVAL_CHOICE_ONCE && opts[1] === APPROVAL_CHOICE_SESSION && opts[2] === APPROVAL_CHOICE_DENY) {
      const nl = args[0].indexOf("\n");
      const rest = args[0].slice(nl + 1).trim();
      if (rest) {
        ev.title = args[0].slice(0, nl).slice(0, PROTOCOL.limits.dialogTitleMax);
        ev.message = rest.slice(0, PROTOCOL.limits.dialogTextMax);
      }
    }
  }
  if (kind === "multiselect") {
    // 多选的选择数区间随帧下发（卡面计数与确认按钮可用性靠它）：组帧时按选项数钳制一遍，
    // 与桥侧裁决（dialogAnswerValue）同口径，消费端不必再猜缺省值
    const range = multiSelectRange(Array.isArray(args[1]) ? args[1].length : 0, args[2]?.minSelect, args[2]?.maxSelect);
    ev.minSelect = range.min;
    ev.maxSelect = range.max;
  } else if (kind === "confirm") {
    const message = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (message !== undefined) ev.message = message;
  } else if (kind === "input") {
    const placeholder = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (placeholder !== undefined) ev.placeholder = placeholder;
  } else if (kind === "editor") {
    const prefill = dialogText(args[1], PROTOCOL.limits.dialogTextMax);
    if (prefill !== undefined) ev.prefill = prefill;
  }
  return ev;
}

/* ---------------- G1 ask_user 工具 / G2 工具审批门（design-ask-cards.md §3/§4） ----------------
 * 两者都是 dialog 的「生产者」：只调 ctx.ui 四种原生 dialog，全部流量走既有 tap 管道
 * （O1 观察 / O2 接管 / fail-open），本节不新增任何帧、不改协议。
 * G3 多选（§5 路线 B）是唯一例外：pi 无多选 dialog，ask_user 的 multi 形态由桥直接向
 * dialog 子系统登记 kind=multiselect 的持留 dialog（协议增量只有 dialog.multiselect
 * 一个 cap + dialog_answer 的 values 字段），本机兜底仍只用既有 confirm 拼装。
 * Switch defaults: ask_user ON (2026-10-30 ruling; PI_REMOTE_ASK_USER=0 opts
 * out), approval gate OFF (PI_REMOTE_APPROVAL_GATE=1 opts in). State lives in
 * bridge memory only (same discipline as dialogRemoteAnswer; a restart
 * returns to these defaults) and changes at runtime via ask_user_switch /
 * approval_gate_switch frames.
 * 审批门是本节唯一的 fail-closed 点：需要问而问不到（超时/取消/拒绝/无 UI）一律 block，
 * 那是审批语义本身（§7），其余路径维持 fail-open 红线。 */

export const ASK_USER_TOOL_NAME = "ask_user";

export const ASK_FREE_TEXT_SENTINEL = "其他（自己输入）…";

export const ASK_UNANSWERED_TEXT = "用户未作答（取消或超时）。请自行做出合理假设继续，并在回复中声明该假设。";

// Stable wire values: local labels are English, answers keep these protocol IDs.
export const APPROVAL_CHOICE_ONCE = "允许一次";

export const APPROVAL_CHOICE_SESSION = "本会话都允许";

export const APPROVAL_CHOICE_DENY = "拒绝";

export const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

export const APPROVAL_SCOPES = ["read-only", "workspace", "full"] as const;

export type ApprovalPolicyScope = (typeof APPROVAL_SCOPES)[number];

export const APPROVAL_READONLY_TOOLS = new Set(["read", "read_file", "grep", "search_files", "ls", "find", "list_files", "tool_search", "searchTools", "search_tools"]);

export const APPROVAL_WORKSPACE_WRITE_TOOLS = new Set(["edit", "edit_file", "write", "write_file"]);

const APPROVAL_COMPOUND_SHELL_RE = /(?:&&|\|\||[;|`<>]|\$\(|&)/;

/** ask_user 的参数 schema（手写 JSON Schema，与本文件零依赖口径一致；pi 按 TypeBox 结构校验）。 */
export const ASK_USER_PARAMETERS: any = {
  type: "object",
  properties: {
    question: { type: "string", description: "要问用户的问题（一句话，建议 ≤120 字，会原样显示为对话框标题）" },
    options: { type: "array", items: { type: "string" }, description: "可选项（2-20 项，每项 ≤80 字）。给出 options 即单选提问；不给则为自由文本提问" },
    recommended: { type: "number", description: "推荐项下标（0 起）。只加「（推荐）」标记，不预选" },
    allowFreeText: { type: "boolean", description: "单选时是否在末尾加「其他（自己输入）…」供用户自己输入（默认 true）" },
    multi: { type: "boolean", description: "true 时 options 为多选提问（可勾选多项后统一提交）。与 kind:\"confirm\" 互斥；多选不支持「其他（自己输入）…」自由项" },
    minSelect: { type: "number", description: "多选最少选几项（缺省 1；传 0 表示可以一项都不选）" },
    maxSelect: { type: "number", description: "多选最多选几项（缺省为选项总数）" },
    kind: { type: "string", enum: ["confirm"], description: "传 \"confirm\" 时为二元确认提问（忽略 options），detail 作为确认说明" },
    detail: { type: "string", description: "confirm 提问的说明文本" },
    placeholder: { type: "string", description: "自由文本输入框的占位提示" },
    timeoutSec: { type: "number", description: "等待作答的超时秒数（10-600）。复杂问题可给更长；缺省走 120 秒兜底" },
  },
  required: ["question"],
};

/** timeoutSec → dialog 的 opts.timeout（毫秒）：钳制 10-600 秒，非法/缺省回 undefined（走协议兜底）。 */
export function askTimeoutMs(timeoutSec: any): number | undefined {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec)) return undefined;
  return Math.min(600, Math.max(10, Math.round(timeoutSec))) * 1000;
}

/** options 校验（§3.1）：超限直接拒绝让模型改问法，不静默截断——截断选项会改变语义。 */
export function validateAskOptions(options: any): { ok: true; options: string[] } | { ok: false; error: string } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  if (!Array.isArray(options)) return { ok: false, error: "ask_user 的 options 必须是字符串数组。请重新提问。" };
  if (options.length < 2) return { ok: false, error: `ask_user 的 options 至少需要 2 项（当前 ${options.length} 项）。请补足选项，或改用自由文本提问（不传 options）。` };
  if (options.length > max) return { ok: false, error: `ask_user 的 options 最多 ${max} 项（当前 ${options.length} 项）。请精简选项后重新提问。` };
  const out: string[] = [];
  for (const o of options) {
    if (typeof o !== "string" || !o) return { ok: false, error: "ask_user 的 options 必须是非空字符串数组。请重新提问。" };
    if (o.length > chars) return { ok: false, error: `ask_user 的选项「${o.slice(0, 20)}…」超过 ${chars} 字上限。请缩短选项文案后重新提问。` };
    out.push(o);
  }
  return { ok: true, options: out };
}

/** 展示用选项组装：推荐项加「（推荐）」标记（只标记不预选，§3.1）；末尾按需加哨兵自由项。
 *  标记后总长不许超 dialogOptionChars——超了先截正文再加标记，否则远程帧截断会让
 *  应答值与原始选项对不上（dialogAnswerValue 按原文校验）。选项已满 dialogOptionsMax 时
 *  不再加哨兵（帧里放不下，远程端看不见）。 */
export function prepareAskOptions(options: string[], recommended: number, allowFreeText: boolean): { display: string[]; recAt: number; sentinelAt: number } {
  const max = PROTOCOL.limits.dialogOptionsMax;
  const chars = PROTOCOL.limits.dialogOptionChars;
  const display = options.slice();
  let recAt = -1;
  if (Number.isInteger(recommended) && recommended >= 0 && recommended < display.length) {
    recAt = recommended;
    const marker = "（推荐）";
    const base = display[recAt];
    display[recAt] = (base.length + marker.length > chars ? base.slice(0, Math.max(0, chars - marker.length)) : base) + marker;
  }
  let sentinelAt = -1;
  if (allowFreeText && display.length < max && !display.includes(ASK_FREE_TEXT_SENTINEL)) {
    display.push(ASK_FREE_TEXT_SENTINEL);
    sentinelAt = display.length - 1;
  }
  return { display, recAt, sentinelAt };
}

/* ---------------- A-1: safe local (terminal) select for ask_user ----------------
 * pi's own ctx.ui.select selector owns the keyboard while it is open: it
 * handles only up/down/confirm/cancel, silently drops every printable
 * character, and resolves ANY Enter as "confirm the highlighted option"
 * (index 0 at first). A user who types a follow-up message at the
 * terminal while a question is pending therefore loses the message (the
 * editor is displaced, the keystrokes go nowhere) and unintentionally
 * answers the question with option 1. The renderer below restores the
 * web card's semantics at the terminal: selection is explicit (arrow
 * keys, then Enter with an empty input buffer); typed text accumulates
 * in a buffer instead, and Enter with a non-empty buffer resolves as
 * the free-text answer when the question allows one, or is ignored
 * (selector stays open) when it does not. The key handling is a pure
 * state machine so it can be unit-tested without a TUI; the component
 * built on top of it is a thin shell. */

export interface AskSelectState { selectedIndex: number; typed: string }

export type AskSelectKey =
  | { kind: "up" }
  | { kind: "down" }
  | { kind: "confirm" }
  | { kind: "cancel" }
  | { kind: "backspace" }
  | { kind: "chars"; text: string };

export type AskSelectOutcome =
  | { type: "continue" }
  | { type: "pick"; value: string }
  | { type: "text"; value: string }
  | { type: "cancel" };

/** Marker object a settled local select returns for a typed free-text
 *  answer, so the caller can tell it apart from a picked display option
 *  (a picked option is always one of the display strings). */
export interface AskLocalFreeText { __askLocalFreeText: string }

export function isAskLocalFreeText(value: any): value is AskLocalFreeText {
  return !!value && typeof value === "object" && typeof value.__askLocalFreeText === "string";
}

export function createAskSelectState(): AskSelectState {
  return { selectedIndex: 0, typed: "" };
}

/** Normalize one raw terminal input chunk into semantic keys. A chunk is
 *  usually a single key event, but a paste (or a batched send) can carry
 *  many characters at once, so this returns a list. Inside a multi-char
 *  chunk CR/LF count as spaces (a pasted multi-line message must not
 *  fire confirm mid-paste); a chunk that is only CR/LF is the Enter key.
 *  `kb` is the host keybindings manager when available (its select
 *  bindings win over the raw-sequence fallbacks). */
export function normalizeAskSelectKeys(data: string, kb?: any): AskSelectKey[] {
  if (typeof data !== "string" || data === "") return [];
  const matches = (action: string): boolean => {
    try { return !!(kb && typeof kb.matches === "function" && kb.matches(data, action)); } catch { return false; }
  };
  if (matches("tui.select.cancel") || data === "\x03") return [{ kind: "cancel" }];
  if (matches("tui.select.up") || data === "\x1b[A" || data === "\x1bOA") return [{ kind: "up" }];
  if (matches("tui.select.down") || data === "\x1b[B" || data === "\x1bOB") return [{ kind: "down" }];
  if (matches("tui.select.confirm")) return [{ kind: "confirm" }];
  if (data === "\x1b") return [{ kind: "cancel" }];
  if (data === "\r" || data === "\n") return [{ kind: "confirm" }];
  if (data === "\x7f" || data === "\b") return [{ kind: "backspace" }];
  // Bracketed paste: unwrap it and treat the payload as typed text.
  let text = data;
  const paste = text.match(/^\x1b\[200~([\s\S]*?)(?:\x1b\[201~)?$/);
  if (paste) text = paste[1];
  if (text.startsWith("\x1b")) return []; // any other escape sequence (mouse, function keys): ignore
  // A batched chunk can end with the Enter key (send-keys style): split a
  // trailing CR/LF off so it still confirms after the text has landed.
  let trailingConfirm = false;
  if (text.length > 1 && /[\r\n]$/.test(text)) {
    trailingConfirm = true;
    text = text.replace(/[\r\n]+$/, "");
  }
  const clean = text.replace(/[\r\n]+/g, " ").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  const out: AskSelectKey[] = [];
  if (clean) out.push({ kind: "chars", text: clean });
  if (trailingConfirm) out.push({ kind: "confirm" });
  return out;
}

/** Advance the local-select state machine by one semantic key. Note what
 *  is deliberately NOT here: j/k are ordinary typed characters (a
 *  message may start with them), and digits never select an option (a
 *  message may start with a digit). Only the arrow keys move the
 *  highlight, and only Enter on an empty buffer confirms it. */
export function askSelectApplyKey(state: AskSelectState, display: string[], key: AskSelectKey, allowFreeText: boolean): AskSelectOutcome {
  switch (key.kind) {
    case "up":
      state.selectedIndex = Math.max(0, state.selectedIndex - 1);
      return { type: "continue" };
    case "down":
      state.selectedIndex = Math.min(Math.max(0, display.length - 1), state.selectedIndex + 1);
      return { type: "continue" };
    case "backspace":
      state.typed = Array.from(state.typed).slice(0, -1).join("");
      return { type: "continue" };
    case "chars":
      state.typed += key.text;
      return { type: "continue" };
    case "cancel":
      return { type: "cancel" };
    case "confirm": {
      if (!state.typed.trim()) {
        const value = display[state.selectedIndex];
        return value === undefined ? { type: "continue" } : { type: "pick", value };
      }
      // Text was typed: it must never silently turn into "option 1".
      // With a free-text slot the text IS the answer; without one the
      // Enter is ignored and the selector stays open (text stays
      // editable, Esc still cancels the question).
      if (!allowFreeText) return { type: "continue" };
      return { type: "text", value: state.typed };
    }
  }
  return { type: "continue" };
}

/** The ctx.ui.custom() component factory for the safe local select: a
 *  thin shell over normalizeAskSelectKeys + askSelectApplyKey. Settles
 *  exactly once -- a picked display string, an AskLocalFreeText marker,
 *  or undefined for cancel / timeout / abort (pi's select cancel value,
 *  so the caller normalizes it to "unanswered" as before). Rendering is
 *  plain text on purpose: no theme or width-helper dependency. */
export function askSelectComponentFactory(title: string, display: string[], opts: any, allowFreeText: boolean): (tui: any, theme: any, kb: any, done: (result: any) => void) => any {
  return (tui: any, _theme: any, kb: any, done: (result: any) => void) => {
    const state = createAskSelectState();
    let settled = false;
    let timer: any = null;
    let tick: any = null;
    let onAbort: (() => void) | null = null;
    const signal = opts && typeof opts === "object" ? opts.signal : null;
    const timeoutMs = opts && typeof opts.timeout === "number" && opts.timeout > 0 ? opts.timeout : 0;
    const deadline = timeoutMs ? Date.now() + timeoutMs : 0;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (tick) { clearInterval(tick); tick = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
        onAbort = null;
      }
    };
    const settle = (result: any) => {
      if (settled) return;
      settled = true;
      cleanup();
      done(result);
    };
    if (signal && typeof signal.addEventListener === "function") {
      if (signal.aborted) {
        // Settle on the next tick so the host finishes mounting first.
        setTimeout(() => settle(undefined), 0);
      } else {
        onAbort = () => settle(undefined);
        try { signal.addEventListener("abort", onAbort, { once: true }); } catch { onAbort = null; }
      }
    }
    if (timeoutMs) {
      timer = setTimeout(() => settle(undefined), timeoutMs);
      // 不 unref：超时一到就要 settle 掉宿主弹窗，unref 会让进程在定时器触发前退出。
      // 倒计时 tick 只是重绘，仍然可以 unref。
      // Keep the countdown in the title roughly current.
      tick = setInterval(() => { try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {} }, 1000);
      if (tick && typeof tick.unref === "function") tick.unref();
    }
    const clip = (line: string, width: number): string => {
      if (!width || width <= 0) return line;
      const chars = Array.from(line);
      return chars.length > width ? chars.slice(0, width).join("") : line;
    };
    return {
      render(width: number): string[] {
        const lines: string[] = [];
        let heading = title;
        if (deadline) heading = `${title} (${Math.max(0, Math.ceil((deadline - Date.now()) / 1000))}s)`;
        lines.push(heading, "");
        for (let i = 0; i < display.length; i++) {
          lines.push((i === state.selectedIndex ? "→ " : "  ") + display[i]);
        }
        lines.push("");
        if (state.typed) {
          lines.push(`Typing: ${state.typed}`);
          lines.push(allowFreeText
            ? "Enter = submit this text · Backspace to edit · Esc to cancel"
            : "Choose an option: clear typed text with Backspace, then use ↑↓ + Enter · Esc to cancel");
        } else {
          lines.push(allowFreeText
            ? "↑↓ to choose · Enter to confirm · Type a custom answer"
            : "↑↓ to choose · Enter to confirm");
        }
        return lines.map((l) => clip(l, width));
      },
      handleInput(data: string) {
        if (settled) return;
        for (const key of normalizeAskSelectKeys(data, kb)) {
          const out = askSelectApplyKey(state, display, key, allowFreeText);
          if (out.type === "pick") { settle(out.value); return; }
          if (out.type === "text") { settle({ __askLocalFreeText: out.value }); return; }
          if (out.type === "cancel") { settle(undefined); return; }
        }
        try { if (tui && typeof tui.requestRender === "function") tui.requestRender(); } catch {}
      },
      dispose() { cleanup(); },
    };
  };
}

/** 多选的选择数区间（§5）：minSelect 缺省 1、maxSelect 缺省选项总数；两者钳进
 *  [0, 选项数] 且 min ≤ max。组帧（buildDialogOpen）、桥侧裁决、本机兜底共用同一口径。 */
export function multiSelectRange(optionCount: number, minSelect?: any, maxSelect?: any): { min: number; max: number } {
  const total = Number.isFinite(optionCount) && optionCount > 0 ? Math.floor(optionCount) : 0;
  let min = Number.isInteger(minSelect) ? minSelect : 1;
  let max = Number.isInteger(maxSelect) ? maxSelect : total;
  min = Math.min(Math.max(0, min), total);
  max = Math.min(Math.max(min, max), total);
  return { min, max };
}

/** 多选应答校验（§5）：values 必须为字符串数组；不在选项表内的伪造值过滤掉、重复值去重
 *  （按提交顺序保留）；过滤后的项数不满足 [min, max] 回 { ok:false }——桥侧据此回
 *  bad_args 且不落定（卡留在原地改选重交），本机兜底产出同理按未作答收口。 */
export function validateMultiValues(options: string[], values: any, min: number, max: number): { ok: true; values: string[] } | { ok: false } {
  if (!Array.isArray(values)) return { ok: false };
  const allowed = new Set(options);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (typeof v !== "string" || !allowed.has(v) || seen.has(v)) continue;
    seen.add(v);
    out.push(v);
  }
  if (out.length < min || out.length > max) return { ok: false };
  return { ok: true, values: out };
}

export function askResultOk(answer: string, kind: string): any {
  return { content: [{ type: "text", text: `用户回答：${answer}` }], details: { answer, cancelled: false, kind } };
}

/** 多选的规范结果（§3.3 的多选形态）：content 为顿号连接的全文，details 同时带
 *  answers 数组（逐项）与 answer 连接串（与单值形态同名字段，方便渲染/重建共用）。 */
export function askResultMultiOk(answers: string[]): any {
  const joined = answers.join("、");
  return {
    content: [{ type: "text", text: answers.length ? `用户回答：${joined}` : "用户回答：（未选择任何项）" }],
    details: { answer: joined, answers, cancelled: false, kind: "multiselect" },
  };
}

export function askResultUnanswered(reason?: string): any {
  const details: any = { cancelled: true };
  if (reason) details.reason = reason;
  return { content: [{ type: "text", text: ASK_UNANSWERED_TEXT }], details };
}

export function askResultError(message: string): any {
  return { content: [{ type: "text", text: message }], details: { cancelled: false, error: true }, isError: true };
}

/** 判断单条 bash 命令是否命中免审名单。包含换行或复合/重定向/子壳元字符的命令一律拒绝免审。 */
export function approvalCommandMatchesAllowlist(command: string, allowlist: readonly string[]): boolean {
  if (typeof command !== "string" || !Array.isArray(allowlist) || allowlist.length === 0) return false;
  const trimmedEnd = command.replace(/[\r\n]+$/, "");
  if (!trimmedEnd.trim() || /[\r\n]/.test(trimmedEnd)) return false;
  const normalized = trimmedEnd.trim();
  if (APPROVAL_COMPOUND_SHELL_RE.test(normalized)) return false;
  for (const rawPattern of allowlist) {
    if (typeof rawPattern !== "string") continue;
    const pattern = rawPattern.trim();
    if (!pattern || /[\u0000-\u001f\u007f]/.test(pattern)) continue;
    if (pattern.indexOf("*") < 0) {
      if (normalized === pattern) return true;
      continue;
    }
    const regexSource = "^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$";
    try {
      if (new RegExp(regexSource).test(normalized)) return true;
    } catch {}
  }
  return false;
}

/** 解析真实路径（含尚未创建的子路径与悬空符号链接）：逐级上溯到最近存在的祖先并解开符号链接，
 *  防止工作区内符号链接指向 /etc 或 ~/.ssh 等越界位置绕过 workspace 边界检查。符号链接循环返回 null（fail-closed）。 */
function resolveRealOrAncestor(p: string, maxLinks = 40): string | null {
  let cur = path.resolve(p);
  let remaining = maxLinks;
  while (remaining-- > 0) {
    try {
      return fs.realpathSync(cur);
    } catch {}
    const suffix: string[] = [];
    let walk = cur;
    let followedLink = false;
    for (;;) {
      try {
        const lst = fs.lstatSync(walk);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(walk);
          const resolvedLink = path.resolve(path.dirname(walk), linkTarget);
          cur = suffix.length ? path.join(resolvedLink, ...suffix) : resolvedLink;
          followedLink = true;
          break;
        }
      } catch {}
      const parent = path.dirname(walk);
      if (parent === walk) return cur;
      suffix.unshift(path.basename(walk));
      walk = parent;
      try {
        const realAncestor = fs.realpathSync(walk);
        return path.join(realAncestor, ...suffix);
      } catch {}
    }
    if (!followedLink) return cur;
  }
  return null;
}

/** 判断目标路径是否落在工作区根目录内（展开 ~ 并解析真实路径与符号链接，准确识别越界写入）。 */
export function approvalPathWithinRoot(targetPath: string, rootDir: string): boolean {
  if (typeof targetPath !== "string" || typeof rootDir !== "string") return false;
  const raw = targetPath.trim();
  const rootRaw = rootDir.trim();
  if (!raw || !rootRaw || raw.includes("\0") || rootRaw.includes("\0")) return false;
  let expanded = raw;
  if (raw === "~") expanded = os.homedir();
  else if (/^~[\\/]/.test(raw)) expanded = path.join(os.homedir(), raw.slice(2));
  const resolvedRoot = path.resolve(rootRaw);
  const resolvedTarget = path.resolve(resolvedRoot, expanded);
  const realRoot = resolveRealOrAncestor(resolvedRoot);
  const realTarget = resolveRealOrAncestor(resolvedTarget);
  if (!realRoot || !realTarget) return false;
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 审批门策略判定（§4.2 三档）：返回 true = 需要弹窗确认。
 *  high-risk（建议默认）：destructive 问；readOnly 放行；hints 缺失/未知按「非只读、可能破坏」问。
 *  all-non-readonly：非 readOnly 一律问。list：名单命中才问，hints 不参与。 */
export function approvalGateDecision(tier: string, toolName: string, annotations: any, list: string[]): boolean {
  if (tier === "list") return Array.isArray(list) && list.includes(toolName);
  const readOnly = !!annotations && annotations.readOnlyHint === true;
  const destructive = !!annotations && annotations.destructiveHint === true;
  if (tier === "all-non-readonly") return !readOnly;
  if (destructive) return true;
  if (readOnly) return false;
  return true;
}

/** 审批卡入参摘要（§4.3，只供人看、不回模型）：bash 取命令首行，write/edit 取路径，其余 JSON 截断。 */
export function approvalSummary(toolName: string, input: any): string {
  const max = PROTOCOL.limits.dialogTextMax;
  try {
    const inp = input && typeof input === "object" ? input : {};
    if ((toolName === "bash" || toolName === "powershell") && typeof inp.command === "string") {
      // Full command, not just the first line: the approval card shows this
      // as its message body (buildDialogOpen splits it out of the prompt),
      // and approving a command you cannot fully read is the failure mode
      // the gate exists to prevent. Capped at dialogTextMax like every
      // other dialog text field.
      return inp.command.slice(0, max);
    }
    if ((toolName === "write" || toolName === "edit") && typeof inp.path === "string") {
      return inp.path.slice(0, max);
    }
    const s = JSON.stringify(input ?? {});
    return (typeof s === "string" ? s : "").slice(0, max);
  } catch { return ""; }
}

/** Block-reason text for an approval prompt that did not approve (§4):
 *  the model (and anyone reading the transcript) must be able to tell WHY
 *  the call did not run. Only an explicit refusal -- the local pick of the
 *  deny option, or a remote dialog_answer with action "deny" (settle
 *  reason "denied") -- may be reported as the user rejecting the call. A
 *  bridge-side timeout means nobody answered; any other unresolved
 *  outcome (terminal Esc, abort, session teardown) means the confirmation
 *  never completed. Neither may borrow the rejection wording. */
export function approvalBlockReason(picked: any, settleReason: string): string {
  if (picked === APPROVAL_CHOICE_DENY || settleReason === "denied") return "The user denied this tool call.";
  if (settleReason === "timeout") return "Pi-Remote approval gate: confirmation timed out; nobody responded. This tool call was blocked.";
  return "Pi-Remote approval gate: confirmation was not completed (cancelled or interrupted). This tool call was blocked.";
}

/** dialog 方法的 wrap：O2 接管判定 → 命中则桥持 promise 等远程裁决；否则 O1 观察路径
 * （捕获 → 原样透传 → settle 时发 dialog_close，原 promise 本体返回，不换对象）。
 * 接管判定全包 try：任何异常都落回透传（fail-open 红线，定版说明第一部分 §2）。 */
export function makeDialogMethod(ui: any, orig: any, kind: string): any {
  const wrapped: any = function (...args: any[]) {
    const bridge = tapSink.bridge;
    if (bridge) {
      try {
        const held = bridge.beginDialog(kind, args, () => orig.apply(ui, args));
        if (held) return held;
      } catch {}
    }
    let dialogId: string | null = null;
    try { dialogId = tapSink.bridge ? tapSink.bridge.noteDialogCapture(kind, args) : null; } catch {}
    let result: any;
    try {
      result = orig.apply(ui, args);
    } catch (e) {
      try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "error"); } catch {}
      throw e;
    }
    try {
      if (result && typeof result.then === "function") {
        result.then(
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "resolved"); } catch {} },
          () => { try { if (dialogId && tapSink.bridge) tapSink.bridge.noteDialogClosed(dialogId, "rejected"); } catch {} },
        );
      } else if (dialogId && tapSink.bridge) {
        tapSink.bridge.noteDialogClosed(dialogId, "resolved");
      }
    } catch {}
    return result;
  };
  wrapped[TAP_TAG] = kind;
  return wrapped;
}

/** fire-and-forget 方法的 wrap：先捕获、再原样透传，返回值不动。 */
export function makeObserveMethod(ui: any, orig: any, name: string): any {
  const wrapped: any = function (...args: any[]) {
    try { if (tapSink.bridge) tapSink.bridge.noteUiObserve(name, args); } catch {}
    return orig.apply(ui, args);
  };
  wrapped[TAP_TAG] = name;
  return wrapped;
}

// ================ [source: extension/src/event-projection.ts] ================
/** pi Model 对象的官方线上形态（rpc-commands.md §Model object）+ modelId 别名字段
 *  （本通道既有契约为 {provider, modelId, name}，别名保证两种读法都能用）。 */
export function toModel(m: any): any {
  if (!m) return null;
  const out: any = {
    id: m.id,
    name: m.name,
    api: m.api,
    provider: m.provider,
    baseUrl: m.baseUrl,
    reasoning: m.reasoning,
    input: m.input,
    contextWindow: m.contextWindow,
    maxTokens: m.maxTokens,
    cost: m.cost,
    type: m.type,
    modelId: m.modelId || m.id,
  };
  if (typeof m.fast === "boolean") out.fast = m.fast;
  if (typeof m.serviceTier === "string" && m.serviceTier) out.serviceTier = m.serviceTier;
  return out;
}

/** 没有当前模型时回退的基础档（不含需显式开通的 xhigh/max）。 */
const BASE_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

/** pi 思考档全表。xhigh/max 只有 thinkingLevelMap 给出非 undefined 值才保留。 */
const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 当前模型可用的思考级别。
 *  非空 thinkingLevels 原样返回，不看 map；没有当前模型时回退基础五档。
 *  有模型但没有这份数组：reasoning 为假只给 off；否则按 thinkingLevelMap 过滤
 *  （值为 null 的档丢掉；xhigh/max 必须该键的值不是 undefined 才保留）。 */
export function availableThinkingLevels(model: any): string[] {
  if (model && Array.isArray(model.thinkingLevels) && model.thinkingLevels.length) return model.thinkingLevels;
  if (!model) return BASE_THINKING_LEVELS.slice();
  if (model.reasoning === false) return ["off"];
  const map = model.thinkingLevelMap;
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * message_update 瘦身：SDK 事件带累积 message 快照 + assistantMessageEvent.partial，
 * wire 上只保留 {type, usage, assistantMessageEvent(无 partial)}（与官方 JSON 流一致，省流量）。
 */
/** 通知钩子载荷白名单投影（_forwardNow 用）：只放行安全字段。 */
const SAFE_RESP_HEADERS = /^(x-ratelimit|x-rate-limit|retry-after|x-request-id|x-should-retry|anthropic-ratelimit|openai-processing|cf-ray|server-timing)/i;

export const NOTIFY_PROJECTED = new Set(["after_provider_response", "session_before_compact", "ui_prompt_start", "ui_prompt_end"]);

export function projectNotifyEvent(event: any): any {
  try {
    if (event.type === "after_provider_response") {
      const out: any = { type: event.type, status: event.status ?? null };
      const h = event.headers;
      if (h && typeof h === "object") {
        const keep: any = {};
        for (const [k, v] of Object.entries(h)) {
          if (SAFE_RESP_HEADERS.test(k)) keep[k] = typeof v === "string" ? v.slice(0, 200) : v;
        }
        if (Object.keys(keep).length) out.headers = keep;
      }
      return out;
    }
    if (event.type === "session_before_compact") {
      // 不上线 signal、branchEntries、整份 preparation（不可序列化 / 大体积 / 敏感）。
      // 只留计数和生效阈值（settings 是终端 /compact 面板里那套生效值）。
      const p: any = event.preparation || {};
      const out: any = { type: event.type, reason: event.reason ?? null, willRetry: !!event.willRetry };
      if (p.firstKeptEntryId) out.firstKeptEntryId = String(p.firstKeptEntryId);
      if (typeof p.isSplitTurn === "boolean") out.isSplitTurn = p.isSplitTurn;
      if (typeof p.tokensBefore === "number") out.tokensBefore = p.tokensBefore;
      if (p.settings && typeof p.settings === "object") {
        out.settings = { enabled: p.settings.enabled ?? null, reserveTokens: p.settings.reserveTokens ?? null, keepRecentTokens: p.settings.keepRecentTokens ?? null };
      }
      if (p.fileOps && typeof p.fileOps === "object") {
        out.fileOps = { readFiles: Array.isArray(p.fileOps.readFiles) ? p.fileOps.readFiles.length : 0, modifiedFiles: Array.isArray(p.fileOps.modifiedFiles) ? p.fileOps.modifiedFiles.length : 0 };
      }
      if (Array.isArray(p.messagesToSummarize)) out.messagesToSummarize = p.messagesToSummarize.length;
      if (event.customInstructions) out.customInstructions = String(event.customInstructions).slice(0, 500);
      return out;
    }
    if (event.type === "ui_prompt_start" || event.type === "ui_prompt_end") {
      return { type: event.type, reason: event.reason ?? "ui_prompt", kind: event.kind ?? null, title: dialogText(event.title, PROTOCOL.limits.dialogTitleMax) };
    }
  } catch {}
  return null;
}

function stripPartial(event: any): any {
  if (!event || event.type !== "message_update" || !event.assistantMessageEvent) return event;
  const ame = event.assistantMessageEvent;
  const cleanAme: any = {};
  for (const k of Object.keys(ame)) {
    if (k !== "partial") cleanAme[k] = ame[k];
  }
  return { type: "message_update", usage: event.usage, assistantMessageEvent: cleanAme };
}

/** 从 getBranch() 的 entries 里取出消息：条目形如 {type:"message", message:AgentMessage} */
export function extractMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && typeof e.message.role === "string") out.push(e.message);
    else if (typeof e.role === "string") out.push(e); // 兜底：有的路径直接给 message
  }
  return out;
}

function entryTime(t: any): number {
  const n = typeof t === "number" ? t : new Date(t).getTime();
  return Number.isFinite(n) ? n : 0;
}

/** 镜像用的消息序列 = 当前分支路径上的全部条目，按 pi 的 sessionEntryToContextMessages 规则转成消息：
 *  message 原样；custom_message → role:"custom"；branch_summary → branchSummary；compaction → compactionSummary。
 *  只取 type:"message" 会丢掉自定义消息（远程 bash 输出）和压缩/分支摘要——而这些实时 message_end 是会到的，
 *  于是 relay 存储与快照条数对不上，每次重连都整库 reset 重灌。system 消息不进镜像。 */
export function mirrorMessages(branch: any[]): any[] {
  if (!Array.isArray(branch)) return [];
  const out: any[] = [];
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message") {
      const m = e.message;
      if (m && typeof m.role === "string" && m.role !== "system") out.push(addressMirroredMessage(m, e));
    } else if (e.type === "custom_message") {
      const m = { role: "custom", customType: e.customType, content: e.content ?? [], display: e.display, details: e.details, timestamp: entryTime(e.timestamp) };
      out.push(addressMirroredMessage(m, e));
    } else if (e.type === "branch_summary" && e.summary) {
      out.push({ role: "branchSummary", summary: e.summary, fromId: e.fromId, timestamp: entryTime(e.timestamp) });
    } else if (e.type === "compaction") {
      out.push({ role: "compactionSummary", summary: e.summary, tokensBefore: e.tokensBefore, timestamp: entryTime(e.timestamp) });
    } else if (!e.type && typeof e.role === "string" && e.role !== "system") {
      out.push(addressMirroredMessage(e, e));
    }
  }
  return out;
}

/* ---------------- 任务清单（task_list_state） ----------------
 * 事件契约（与网页共用，字段不可增删）：
 *   { type:"task_list_state", tasks:[{ id, content, status:"pending"|"in_progress"|"completed", activeForm? }],
 *     source?:"todo"|"plan", at? }
 * 状态只有两个来源：todo 工具结果的 details、plan-mode 扩展的 custom entry。这里只归一化，
 * 认不出就返回 null（调用方不发），不伪造内容；空数组是合法的“清空”。 */
type TaskStatus = "pending" | "in_progress" | "completed";

export type TaskSource = "todo" | "plan";

export interface TaskItem {
  id: string;
  content: string;
  status: TaskStatus;
  activeForm?: string;
}

/** pi 的 todo 示例扩展叫 todo；兼容常见别名，不做模糊匹配防误伤其他工具。 */
const TODO_TOOL_NAMES = new Set(["todo", "todos", "todowrite", "todo_write"]);

export function isTodoToolName(name: any): boolean {
  return typeof name === "string" && TODO_TOOL_NAMES.has(name.trim().toLowerCase());
}

function normalizeTaskStatus(value: any): TaskStatus | null {
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active") return "in_progress";
  if (s === "completed" || s === "complete" || s === "done") return "completed";
  if (s === "pending" || s === "todo" || s === "open" || s === "not_started") return "pending";
  return null;
}

function normalizeTaskItem(raw: any, index: number): TaskItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const content =
    typeof raw.content === "string" ? raw.content
    : typeof raw.text === "string" ? raw.text
    : typeof raw.title === "string" ? raw.title
    : "";
  if (!content.trim()) return null;
  let id = "";
  if (typeof raw.id === "string" && raw.id) id = raw.id;
  else if (typeof raw.id === "number" && Number.isFinite(raw.id)) id = String(raw.id);
  else if (typeof raw.step === "number" && Number.isFinite(raw.step)) id = String(raw.step);
  if (!id) id = String(index + 1);
  let status = normalizeTaskStatus(raw.status);
  if (!status) {
    if (typeof raw.done === "boolean") status = raw.done ? "completed" : "pending";
    else if (typeof raw.completed === "boolean") status = raw.completed ? "completed" : "pending";
    else status = "pending";
  }
  const item: TaskItem = { id, content, status };
  if (typeof raw.activeForm === "string" && raw.activeForm.trim()) item.activeForm = raw.activeForm;
  return item;
}

/** 空数组保持空（清空）；非空数组一条都认不出时返回 null，避免坏帧把远端清单清空。 */
function normalizeTaskItems(list: any): TaskItem[] | null {
  if (!Array.isArray(list)) return null;
  const out: TaskItem[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = normalizeTaskItem(list[i], i);
    if (item) out.push(item);
  }
  return list.length && !out.length ? null : out;
}

/** todo 工具结果 details：优先 tasks（Claude 风格），其次 todos（pi todo 示例）。 */
export function taskListFromDetails(details: any): TaskItem[] | null {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  if (Array.isArray(details.tasks)) return normalizeTaskItems(details.tasks);
  if (Array.isArray(details.todos)) return normalizeTaskItems(details.todos);
  return null;
}

function isPlanModeType(value: any): boolean {
  return typeof value === "string" && value.trim().toLowerCase().replace(/_/g, "-") === "plan-mode";
}

/** plan-mode 扩展 appendEntry("plan-mode", { enabled, executing, todos:[{step,text,completed}] })。 */
export function taskListFromPlanEntry(entry: any): { tasks: TaskItem[]; at?: number } | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type !== "custom" && entry.type !== "custom_message") return null;
  if (!isPlanModeType(entry.customType)) return null;
  const data = entry.data && typeof entry.data === "object" ? entry.data : entry.details;
  if (!data || typeof data !== "object" || !Array.isArray(data.todos)) return null;
  const tasks = normalizeTaskItems(data.todos);
  if (!tasks) return null;
  const out: { tasks: TaskItem[]; at?: number } = { tasks };
  const at = entryTime(entry.timestamp);
  if (at) out.at = at;
  return out;
}

/** 当前分支最后一份 todo 工具结果 / plan-mode 条目：按分支顺序，后出现的覆盖先出现的。
 *  两者都没有返回 null（调用方据此不发空帧）。 */
export function taskListFromBranch(branch: any[]): any | null {
  if (!Array.isArray(branch)) return null;
  let found: any = null;
  for (const e of branch) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "message" && e.message && e.message.role === "toolResult" && isTodoToolName(e.message.toolName)) {
      const tasks = taskListFromDetails(e.message.details);
      if (!tasks) continue;
      found = { type: "task_list_state", tasks, source: "todo" as TaskSource };
      const at = entryTime(e.message.timestamp);
      if (at) found.at = at;
    } else if (e.customType) {
      const plan = taskListFromPlanEntry(e);
      if (!plan) continue;
      found = { type: "task_list_state", tasks: plan.tasks, source: "plan" as TaskSource };
      if (plan.at) found.at = plan.at;
    }
  }
  return found;
}

/** 与 relay/store.js 的 contentText/hashOf **逐字一致**：append 模式靠它判断 relay 存储是不是本机分支的前缀 */
function contentTextForHash(m: any): string {
  const c = m && m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((b: any) => (b && b.type === "text" ? b.text || "" : b && b.type === "toolCall" ? `[tool:${b.name}]` : "")).join("");
  if (m && typeof m.summary === "string") return m.summary;
  if (m && typeof m.output === "string") return `${m.command || ""}\n${m.output}`;
  return "";
}

/** 只有这些角色的 timestamp 在实时 message_end 与会话条目里是同一个值；
 *  custom_message / 摘要条目的时间戳是落盘时另取的，参与 hash 就永远对不齐 */
const STAMPED_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution"]);

/** 只取文本前 2048 字符：超大消息过线时会被截断（oversizeFallback 保留头部），hash 必须不受影响 */
export function hashOf(m: any): string {
  if (!m || typeof m !== "object") return "";
  const ts = STAMPED_ROLES.has(m.role) ? m.timestamp || "" : "";
  const raw = `${m.role}|${ts}|${contentTextForHash(m).slice(0, 2048)}`;
  return crypto.createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/** 深度降级图片（不改原对象）：没命中返回原引用；命中则只复制命中路径上的容器。
 *  **必须不可变**：输入是会话条目/事件的活引用，就地改写会把 base64 永久换掉——后续模型请求、落盘全被污染。 */
export function shrinkDeep(v: any, depth = 0): any {
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) {
    let out: any[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = v[i];
      const y = shrinkDeep(x, depth + 1);
      if (y !== x) {
        if (!out) out = v.slice();
        out[i] = y;
      }
    }
    return out || v;
  }
  if (v.type === "image" && typeof v.data === "string" && v.data.length > IMAGE_MAX_CHARS) {
    return { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
  }
  let out: any = null;
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (!x || typeof x !== "object") continue;
    const y = shrinkDeep(x, depth + 1);
    if (y !== x) {
      if (!out) out = { ...v };
      out[k] = y;
    }
  }
  return out || v;
}

/** 条目里 get_image 能按 blockIndex 读到的内容块数组；与 cmdGetImage 的 entryContentBlocks 同口径。
 *  没有数组就不返回（不猜位置），调用方也就不写可寻址字段。 */
export function entryAddressableBlocks(entry: any): any[] | null {
  if (!entry || typeof entry !== "object") return null;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) return entry.message.content;
  if (Array.isArray(entry.content)) return entry.content;
  return null;
}

/** 给内容块里的 image 补 entryId/blockIndex（不改原数组/原块）。blockIndex 必须是条目原始 content
 *  的下标——get_image 按这个下标读原图，投影后数组的下标不能拿来顶替。 */
function addressImageBlocks(blocks: any[], entryId: string): any[] {
  let out: any[] | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object" || block.type !== "image") continue;
    // 空 data 的图片块没有可补拉的原图（get_image 会报 not_found），不提供假的可点位置。
    if (typeof block.data !== "string" || !block.data) continue;
    if (block.entryId === entryId && block.blockIndex === i) continue;
    if (!out) out = blocks.slice();
    out[i] = { ...block, entryId, blockIndex: i };
  }
  return out || blocks;
}

/** 给消息的顶层图片块补可寻址字段。调用方必须保证 message.content 与条目原始 content 同序。 */
export function addressMessageImages(message: any, entryId: string): any {
  if (!message || typeof message !== "object" || !entryId) return message;
  if (!Array.isArray(message.content)) return message;
  const content = addressImageBlocks(message.content, entryId);
  return content === message.content ? message : { ...message, content };
}

/** 会话条目 → 带图片可寻址字段的副本。只在 entry.id 是字符串且 content 能定位时添加。 */
export function addressEntryImages(entry: any): any {
  if (!entry || typeof entry !== "object") return entry;
  const entryId = typeof entry.id === "string" ? entry.id : "";
  if (!entryId) return entry;
  if (entry.type === "message" && entry.message && Array.isArray(entry.message.content)) {
    const message = addressMessageImages(entry.message, entryId);
    return message === entry.message ? entry : { ...entry, message };
  }
  if (Array.isArray(entry.content)) {
    const content = addressImageBlocks(entry.content, entryId);
    return content === entry.content ? entry : { ...entry, content };
  }
  return entry;
}

/** 镜像消息 → 只有当 message.content 就是条目原始 content（同一引用）时才补地址：
 *  context_edit / 合成消息的 content 是新数组，blockIndex 对不上 get_image 的原始下标，不能写。 */
function addressMirroredMessage(message: any, entry: any): any {
  const entryId = entry && typeof entry.id === "string" ? entry.id : "";
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  const raw = entryAddressableBlocks(entry);
  if (!raw || message.content !== raw) return message;
  return addressMessageImages(message, entryId);
}

/** 投影后的消息里有没有因超限被换成占位的图片块（data 已清空、omitted=true）。 */
export function projectedHasOmittedImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && b.omitted === true);
}

/** 原始消息里有没有可补拉的真实图片数据。 */
export function rawHasAddressableImage(message: any): boolean {
  if (!message || !Array.isArray(message.content)) return false;
  return message.content.some((b: any) => b && b.type === "image" && typeof b.data === "string" && b.data.length > 0);
}

/** 把原始 content 的真实下标写到**投影后**的图片块上（message_end 投影发生在持久化之前）。
 *  shrinkDeep 对数组逐位映射，所以两边长度与块类型必须完全对齐才写；任何一位对不上就整体不写，
 *  绝不拿投影数组的下标去猜 get_image 的原始下标。 */
function addressProjectedMessage(message: any, rawContent: any[], entryId: string): any {
  if (!entryId || !message || typeof message !== "object" || !Array.isArray(message.content)) return message;
  if (!Array.isArray(rawContent) || rawContent.length !== message.content.length) return message;
  let out: any[] | null = null;
  for (let i = 0; i < message.content.length; i += 1) {
    const shown = message.content[i];
    const raw = rawContent[i];
    if (!shown || typeof shown !== "object" || shown.type !== "image") {
      // 投影只在原块结构上做同类替换；这一位不是图片就要求原位也不是图片，否则说明错位了。
      if (raw && typeof raw === "object" && raw.type === "image") return message;
      continue;
    }
    if (!raw || typeof raw !== "object" || raw.type !== "image") return message;
    if (typeof raw.data !== "string" || !raw.data) continue;
    if (shown.entryId === entryId && shown.blockIndex === i) continue;
    if (!out) out = message.content.slice();
    out[i] = { ...shown, entryId, blockIndex: i };
  }
  return out ? { ...message, content: out } : message;
}

/** 给 message_end 帧补图片地址；只处理带 message 字段的帧。 */
export function addressProjectedFrame(frame: any, rawContent: any[], entryId: string): any {
  if (!frame || frame.type !== "message_end" || !frame.message) return frame;
  const message = addressProjectedMessage(frame.message, rawContent, entryId);
  return message === frame.message ? frame : { ...frame, message };
}

/** 原始条目：先补可寻址字段再走图片降级（shrinkDeep 的展开会保留这些字段）。 */
export function shrinkEntryDeep(entry: any): any {
  return shrinkDeep(addressEntryImages(entry));
}

/** 大字段摘要：{omitted:true, kind, length?, chars} */
function summarizeField(v: any, chars: number): any {
  return { omitted: true, kind: Array.isArray(v) ? "array" : typeof v, length: Array.isArray(v) ? v.length : undefined, chars };
}

function safeLen(v: any): number {
  try {
    const s = JSON.stringify(v);
    return s ? s.length : 0;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** bash / powershell 的结束文本后缀：超时与中断。只在文本末尾命中时写 termStatus。 */
const TERM_TIMEOUT_SUFFIX = /Command timed out after \d+(?:\.\d+)? seconds\s*$/;

const TERM_ABORTED_SUFFIX = /Command aborted\s*$/;

/** tool_execution_end 的 result.content 文本：数组只拼 text 块；旧形态直接是字符串时照收。 */
function toolResultText(result: any): string {
  if (typeof result === "string") return result;
  const content = result && typeof result === "object" ? result.content : undefined;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (block && block.type === "text" && typeof block.text === "string") text += block.text;
  }
  return text;
}

/** structuredContent 在 bash 的 tool result 上（tool_execution_end.result.structuredContent）；
 *  兼容未来把同源字段挂到事件顶层的形态。没有就返回 null，不伪造。 */
function toolStructuredContent(event: any): any {
  const result = event && typeof event === "object" ? event.result : null;
  if (result && typeof result === "object" && result.structuredContent && typeof result.structuredContent === "object" && !Array.isArray(result.structuredContent)) {
    return result.structuredContent;
  }
  if (event && event.structuredContent && typeof event.structuredContent === "object" && !Array.isArray(event.structuredContent)) {
    return event.structuredContent;
  }
  return null;
}

/** end 帧的自有字段：退出码/墙钟从 structuredContent 抄出，超时/中断从文本后缀识别成枚举。
 *  pi 的 toolResult 落盘历史不带 structuredContent，end 帧是这些信息唯一能带走的时机；
 *  只在命中时写字段，UI 不解析文本。 */
function toolEndFields(event: any): any {
  const extra: any = {};
  const structured = toolStructuredContent(event);
  if (structured) {
    if (typeof structured.exit_code === "number" && Number.isFinite(structured.exit_code)) extra.exit_code = structured.exit_code;
    if (typeof structured.wall_time_seconds === "number" && Number.isFinite(structured.wall_time_seconds)) {
      extra.wall_time_seconds = structured.wall_time_seconds;
    }
  }
  const text = toolResultText(event && event.result);
  // 只有失败的 end 才认后缀：成功命令的普通输出也可能以 "Command aborted" 结尾，
  // 若写进 termStatus 会被 UI 的状态映射（termStatus 优先）误判成已取消。
  if (event && event.isError === true) {
    if (TERM_TIMEOUT_SUFFIX.test(text)) extra.termStatus = "timeout";
    else if (TERM_ABORTED_SUFFIX.test(text)) extra.termStatus = "aborted";
  }
  return extra;
}

/** 文本内容只留尾部（工具中间输出是累积全量，实时预览只需要末尾） */
function tailContent(content: any, max: number): { content: any; cut: boolean } {
  if (!Array.isArray(content)) return { content, cut: false };
  let cut = false;
  const out = content.map((b: any) => {
    if (b && b.type === "text" && typeof b.text === "string" && b.text.length > max) {
      cut = true;
      return { ...b, text: b.text.slice(-max) };
    }
    return b;
  });
  return { content: out, cut };
}

/**
 * 事件载荷投影（见 FORWARD_EVENTS 注释）。返回 null = 不转发。
 * 只换掉 UI 不消费、且体积随会话线性增长的字段；事件本身一个不少。
 */
/** 用户停止后要打 stopped 标的收尾事件：消息终态、回合/运行结束、流错误。 */
export function stoppedMarkable(ev: any): boolean {
  const t = ev && ev.type;
  if (t === "message_end" || t === "turn_end" || t === "agent_end" || t === "agent_settled") return true;
  return t === "message_update" && !!ev.assistantMessageEvent && ev.assistantMessageEvent.type === "error";
}

export function projectEvent(event: any): any {
  if (!event || typeof event !== "object") return event;
  const t = event.type;
  switch (t) {
    case "message_update":
      return stripPartial(event);
    case "message_start":
    case "message_end": {
      const m = event.message;
      if (m && m.role === "system") {
        const chars = typeof m.content === "string" ? m.content.length : safeLen(m.content);
        return { type: t, message: { role: "system", timestamp: m.timestamp, chars, omitted: true } };
      }
      const sm = shrinkDeep(m);
      return sm === m ? event : { ...event, message: sm };
    }
    case "entry_appended": {
      // 这条事件自带条目 id：图片块能真实定位，补 entryId/blockIndex 后再降级。
      const entry = event.entry ? addressEntryImages(event.entry) : event.entry;
      const out = entry === event.entry ? event : { ...event, entry };
      return capHeavyFields(shrinkDeep(out), []);
    }
    case "turn_end": {
      const out: any = { type: t };
      for (const k of Object.keys(event)) {
        if (k === "type") continue;
        const v = event[k];
        if (k === "context") out.context = summarizeContext(v);
        else if (k === "entries" && Array.isArray(v)) out.entries = { omitted: true, kind: "array", length: v.length };
        else if (k === "message" || k === "toolResults") out[k] = shrinkDeep(v);
        else out[k] = v;
      }
      return capHeavyFields(out, ["message", "toolResults"]);
    }
    case "agent_before_settle": {
      const out: any = { ...event };
      if ("context" in out) out.context = summarizeContext(out.context);
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return capHeavyFields(out, []);
    }
    case "agent_end": {
      const out: any = { ...event };
      if (Array.isArray(out.messages)) {
        out.messageCount = out.messages.length;
        delete out.messages;
      }
      return capHeavyFields(out, []);
    }
    case "context":
    case "context_with_system":
      return { type: t, messageCount: Array.isArray(event.messages) ? event.messages.length : 0 };
    case "before_agent_start": {
      const out: any = { type: t };
      if (typeof event.prompt === "string") out.prompt = event.prompt;
      if (Array.isArray(event.images)) out.images = shrinkDeep(event.images);
      if (typeof event.systemPrompt === "string") out.systemPromptChars = event.systemPrompt.length;
      const o = event.systemPromptOptions;
      if (o && typeof o === "object") {
        out.systemPromptOptions = {
          selectedTools: Array.isArray(o.selectedTools) ? o.selectedTools : undefined,
          contextFiles: Array.isArray(o.contextFiles) ? o.contextFiles.length : undefined,
          skills: Array.isArray(o.skills) ? o.skills.length : undefined,
        };
      }
      return out;
    }
    case "tool_execution_update": {
      const pr = event.partialResult;
      if (pr && typeof pr === "object" && Array.isArray(pr.content)) {
        const { content, cut } = tailContent(pr.content, PARTIAL_TAIL_CHARS);
        const npr: any = { ...pr, content: shrinkDeep(content) };
        if (cut) npr.truncatedHead = true;
        if ("details" in npr && safeLen(npr.details) > HEAVY_FIELD_CHARS) npr.details = summarizeField(npr.details, safeLen(npr.details));
        return { ...event, partialResult: npr };
      }
      return capHeavyFields(event, []);
    }
    case "tool_execution_end": {
      const out = capHeavyFields(shrinkDeep(event), ["result", "args"]);
      const extra = toolEndFields(event);
      // 有字段才复制一层：绝不改写 pi 的活事件对象（会话条目引用同一份）
      return Object.keys(extra).length ? { ...out, ...extra } : out;
    }
    case "tool_execution_start":
      return capHeavyFields(shrinkDeep(event), ["result", "args"]);
    case "tool_result": {
      // 与随后的 toolResult message_end 重复：只留身份与错误位
      const out: any = { type: t };
      for (const k of ["toolCallId", "toolName", "isError"]) if (k in event) out[k] = event[k];
      return out;
    }
    case "provider_stream_event":
      if (!FORWARD_RAW) return null;
      return capHeavyFields(event, []);
    case "queue_update":
      // 自己记的待发队列：两侧都原样留下。不走大字段摘要，8000 字以内的正文要到网页。
      return {
        type: "queue_update",
        steering: Array.isArray(event.steering) ? event.steering : [],
        followUp: Array.isArray(event.followUp) ? event.followUp : [],
      };
    case "remote_queue_state":
      // 扩展自管待发缓冲：item 已在 publish 前做过投影（正文截断、图片只留元数据）。
      return {
        type: "remote_queue_state",
        rev: Number.isFinite(event.rev) && event.rev >= 0 ? Math.floor(event.rev) : 0,
        items: Array.isArray(event.items) ? event.items.slice(0, 120) : [],
      };
    default:
      return capHeavyFields(shrinkDeep(event), []);
  }
}

function summarizeContext(c: any): any {
  if (!c || typeof c !== "object") return c;
  const out: any = { omitted: true };
  for (const k of Object.keys(c)) {
    const v = c[k];
    if (Array.isArray(v)) out[k] = v.length;
    else if (typeof v === "boolean" || typeof v === "number" || v === null) out[k] = v;
  }
  return out;
}

/** 兜底：除 keep 外，任何超过 HEAVY_FIELD_CHARS 的顶层字段换成摘要（防未来新事件带 O(会话) 载荷） */
function capHeavyFields(ev: any, keep: string[]): any {
  if (!ev || typeof ev !== "object") return ev;
  let out: any = null;
  for (const k of Object.keys(ev)) {
    if (k === "type" || keep.includes(k)) continue;
    const v = ev[k];
    if (!v || typeof v !== "object") {
      if (typeof v === "string" && v.length > HEAVY_FIELD_CHARS) {
        if (!out) out = { ...ev };
        out[k] = v.slice(0, HEAVY_FIELD_CHARS);
        out[k + "Truncated"] = v.length;
      }
      continue;
    }
    const n = safeLen(v);
    if (n > HEAVY_FIELD_CHARS) {
      if (!out) out = { ...ev };
      out[k] = summarizeField(v, n);
    }
  }
  return out || ev;
}

/** 可合并的流式 delta：同类型、同 contentIndex、只有 type/contentIndex/delta 三个字段 */
const MERGEABLE_DELTAS = new Set(["text_delta", "thinking_delta", "toolcall_delta"]);

export function mergeableDelta(ev: any): boolean {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || !MERGEABLE_DELTAS.has(a.type) || typeof a.delta !== "string") return false;
  for (const k of Object.keys(a)) if (k !== "type" && k !== "contentIndex" && k !== "delta") return false;
  return true;
}

/** 单条消息过线上限：超长字符串保留头部 + 截断标记（头部保留 ⇒ hashOf 不变） */
export const OVERSIZE_STRING_KEEP = 256 * 1024;

export function truncateStringsDeep(v: any, max: number, depth = 0): any {
  if (typeof v === "string") return v.length > max ? v.slice(0, max) + `\n…[远端镜像已截断 ${v.length - max} 字符]` : v;
  if (!v || typeof v !== "object" || depth > 12) return v;
  if (Array.isArray(v)) return v.map((x) => truncateStringsDeep(x, max, depth + 1));
  const o: any = {};
  for (const k of Object.keys(v)) o[k] = truncateStringsDeep(v[k], max, depth + 1);
  return o;
}

/** 超过单帧上限时的降级帧：消息截断长字符串；命令结果改报错；其余事件只留类型 */
export function oversizeFallback(obj: any, bytes: number): any {
  if (!obj || typeof obj !== "object") return null;
  const mb = (bytes / 1048576).toFixed(1);
  if (obj.type === "command_result") {
    return { type: "command_result", room: obj.room, id: obj.id, ok: false, code: "payload_too_large", error: `结果过大（${mb}MB，超过单帧上限 ${FRAME_MAX_BYTES / 1048576}MB）；请缩小范围后重试（如 get_entries 的 limit）` };
  }
  if (obj.type === "event" && obj.event && typeof obj.event === "object") {
    const ev = obj.event;
    if (ev.message) return { ...obj, event: { ...ev, message: { ...truncateStringsDeep(ev.message, OVERSIZE_STRING_KEEP), truncated: true } } };
    // 工具卡的身份字段必须留下：丢了 toolCallId，UI 上的卡片永远停在"运行中"。
    // 终端胶囊的退出码/超时枚举同样很小，降级时不能跟着丢掉。
    const keep: any = { type: ev.type, omitted: true, bytes };
    for (const k of ["toolCallId", "toolName", "isError", "exit_code", "wall_time_seconds", "termStatus"]) if (k in ev) keep[k] = ev[k];
    return { ...obj, event: keep };
  }
  return null;
}

/** 发给网页的 queue_update 正文上限。待发镜像留全文，发出去再截到前 8000 字。 */
const QUEUE_BODY_MAX = 8000;

/** 无正文只有图片时的队列占位。pi 1.0.2 正文为空时不从待发数组删除，不能靠 hasPendingMessages() 清掉。 */
export const IMAGE_QUEUE_BODY = "（附图）";

/** 待发镜像正文：有 text 留全文，停止交回才能和输入框里的完整排队对上。
 *  没有正文但有图片记「（附图）」；都没有则不记。网页那一帧另截到 QUEUE_BODY_MAX。 */
export function queueBody(text: any, images: any): string | null {
  if (typeof text === "string" && text.length > 0) return text;
  if (Array.isArray(images) && images.length > 0) return IMAGE_QUEUE_BODY;
  return null;
}

/** queue_update 上的一条正文。超过上限只留开头，镜像里的全文不动。 */
export function clipQueueBody(body: string): string {
  return body.length > QUEUE_BODY_MAX ? body.slice(0, QUEUE_BODY_MAX) : body;
}

/* ---------- 远程自管待发缓冲（P1 §6） ----------
 * 只缓冲远程消息，不碰 pi 原生 steer/followUp 队列（那两套仍由上面的 queue_update 镜像）。
 * 状态机：pending → injected（交给 pi，终态，不可改）/ failed（注入失败，终态）。
 * 编辑/取消只对 pending 生效；位置由数组下标固定，编辑不移动。
 */
export type RemoteQueueSegment = "steer" | "follow_up";

type RemoteQueueStatus = "pending" | "injected" | "failed";

export type RemoteQueueItem = {
  id: string;
  segment: RemoteQueueSegment;
  source: string;
  text: string;
  /** pi 的图片块（完整 base64）；上线投影只给 mimeType/bytes，不搬图片本体 */
  images: any[];
  status: RemoteQueueStatus;
  cid: string | null;
  at: number;
  updatedAt?: number;
  injectedAt?: number;
  error?: string;
  code?: string;
  /** 用户取消（内部终态标记）：队列里已经移除，但可能还有 cmdQueueSend 的打断等待
   *  持有这条引用——它必须能认出「已取消」，绝不把取消了的消息再注入。 */
  canceled?: boolean;
};

/** 单房间同时待发的远程消息上限；超过就拒绝新消息，不无限吃 TUI 进程内存。 */
export const REMOTE_QUEUE_PENDING_MAX = 20;

/** 终态（已注入/失败）只留最近这么多条，给网页标记用；待发条目永不因修剪丢失。 */
export const REMOTE_QUEUE_TERMINAL_MAX = 10;

export const REMOTE_QUEUE_SOURCE = "web";

/** 单条上线正文上限：20 条 pending + 10 条终态 × 4000 仍能装进 relay 256KB 的补发预算。
 *  注入与扩展内存仍保留全文；只有状态帧/queue_get 快照会截。截断必须带 truncated/textLen
 *  标记（R3-3 第 1 项）：UI 拿截断文本当编辑初值保存会静默丢全文，编辑前须按 id 拉全文。 */
const REMOTE_QUEUE_WIRE_TEXT_MAX = 4000;

/** 单条全文回包（queue_get 的 {id, full:true} 模式）字节上限：一次性命令回包不进状态帧与
 *  relay 补发缓存，但仍须装进单帧（扩展侧帧上限 12MB）。1MB 远超手打长文（网页编辑框上限
 *  10 万字），超过即明确报 payload_too_large，不许再截了假装全文（R3-3 第 1 项定版）。 */
export const REMOTE_QUEUE_FULL_TEXT_MAX_BYTES = 1024 * 1024;

export function newRemoteQueueId(): string {
  return "rq_" + crypto.randomBytes(6).toString("hex");
}

/** 图片只上报元数据：排队区要显示张数，但 128KB+ 的 base64 不该每帧重发。 */
function remoteQueueImageMeta(images: any[]): { mimeType: string; bytes: number }[] {
  const out: { mimeType: string; bytes: number }[] = [];
  for (const img of Array.isArray(images) ? images : []) {
    if (!img || typeof img !== "object" || typeof img.data !== "string") continue;
    const mimeType = typeof img.mimeType === "string" && img.mimeType ? img.mimeType : "image/png";
    out.push({ mimeType, bytes: Math.floor((img.data.length * 3) / 4) });
  }
  return out;
}

/** 待发正文的版本指纹（FNV-1a 32 位，对全文逐字计算）：queue_edit 乐观并发的基线。
 *  必须对全文算——投影里的截断文本算出的指纹没有比对意义。UI 从状态帧/queue_get
 *  回包拿到它、编辑保存时以 baseHash 回带，扩展比对不符即 queue_conflict，
 *  不许拿旧稿无声覆盖他端的修改（第 3 轮代码审 C-8）。 */
export function remoteQueueTextHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** 网页/命令看到的单条形状。正文截到 REMOTE_QUEUE_WIRE_TEXT_MAX；图片只带元数据。
 *  截断时必带 truncated:true + textLen（全文长度）——无标记的截断曾让 UI 以截断文本
 *  为编辑初值、保存即丢全文（R3-3 第 1 项）；全文只许经 queue_get 的 full 模式按需拉。
 *  textHash 恒带（全文指纹，与正文是否截断无关），供编辑基线比对与 UI 缓存失效判定。 */
export function projectRemoteQueueItem(item: RemoteQueueItem): any {
  const truncated = item.text.length > REMOTE_QUEUE_WIRE_TEXT_MAX;
  const out: any = {
    id: item.id,
    segment: item.segment,
    source: item.source,
    text: truncated ? item.text.slice(0, REMOTE_QUEUE_WIRE_TEXT_MAX) : item.text,
    textHash: remoteQueueTextHash(item.text),
    images: remoteQueueImageMeta(item.images),
    status: item.status,
    at: item.at,
  };
  if (truncated) {
    out.truncated = true;
    out.textLen = item.text.length;
  }
  if (item.cid) out.cid = item.cid;
  if (typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt)) out.updatedAt = item.updatedAt;
  if (typeof item.injectedAt === "number" && Number.isFinite(item.injectedAt)) out.injectedAt = item.injectedAt;
  if (typeof item.error === "string" && item.error) out.error = item.error;
  if (typeof item.code === "string" && item.code) out.code = item.code;
  return out;
}

/** 远程消息送达确认用的文本指纹（空白归一 + 截前 500 字） */
export function deliveryKey(s: string): string {
  return String(s || "").trim().replace(/\s+/g, " ").slice(0, 500);
}

/** 已归一的指纹是否是同一条消息。pi 会在文本后追加 "\\n\\n[Image ...]"（缩放/转码提示），
 *  空白归一后是 " [Image"。不能用裸 startsWith：短消息 "ok" 会把 "ok, 我来处理" 误认成送达。 */
export function deliveryMatches(pendingKey: string, seenKey: string): boolean {
  if (!pendingKey || !seenKey) return false;
  if (seenKey === pendingKey) return true;
  const prefix = pendingKey + " ";
  if (!seenKey.startsWith(prefix)) return false;
  return seenKey.slice(prefix.length).startsWith("[Image");
}

/** 远程消息送达确认窗口：pi 空闲且这么久都没出现这条 user 消息 → 报失败 */
export const DELIVERY_TIMEOUT_MS = 15000;

/** 已空闲后仍未被消费的确认窗口。忙时只续等、不按墙钟杀长回合：排队消息可能等一小时以上的工具，
 *  只有 pi 已经空闲、且从登记起超过这个时长仍未出现这条 user 消息，才判送达失败。 */
export const DELIVERY_MAX_WAIT_MS = 10 * 60 * 1000;

/** 远程 bash：命令长度上限 / 结果回包保留的输出尾部 / 进模型上下文的输出尾部 */
export const BASH_COMMAND_MAX_CHARS = 16000;

export const BASH_RESULT_MAX_CHARS = 1024 * 1024;

export const BASH_CONTEXT_MAX_CHARS = 100 * 1024;

export function normalizeImages(list: any): any[] {
  if (!Array.isArray(list)) return [];
  const out: any[] = [];
  for (const x of list) {
    if (!x || typeof x !== "object" || typeof x.data !== "string" || !x.data) continue;
    out.push({ type: "image", data: x.data, mimeType: typeof x.mimeType === "string" && x.mimeType ? x.mimeType : "image/png" });
  }
  return out;
}

/** 取消息纯文本（string content 或 text 块数组） */
export function msgText(m: any): string {
  if (!m) return "";
  const c = m.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
  return "";
}

/** content 里有没有图片块。纯附图的 user message_start 正文为空，图片在这里。 */
export function contentHasImage(message: any): boolean {
  const c = message && message.content;
  if (!Array.isArray(c)) return false;
  for (const block of c) {
    if (block && block.type === "image") return true;
  }
  return false;
}

/** 敏感键脱敏（键名命中即打码，值递归处理）——get_settings 用。
 *  命中即打码，**不限于 string**：数值型 token/id、布尔开关同样可能泄密。
 *  `token$` 而不是 `token`：maxTokens / reserveTokens / keepRecentTokens 这类**计数**设置
 *  不能被打成 "***"（压缩阈值面板会全变星号）；accessToken / github_token / token 仍命中。 */
const SENSITIVE_KEY = /api[-_]?key|access[-_]?key|signing[-_]?key|private[-_]?key|session[-_]?key|client[-_]?secret|refresh[-_]?token|auth[-_]?token|jwt|passphrase|authorization|secret|password|passwd|credential|bearer|cookie|token$/i;

export function redactDeep(v: any): any {
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, val] of Object.entries(v)) {
      // 命中敏感键 → 只把**这一个值**换成占位符并继续循环。
      // 绝不整个 return：否则 get_settings 会返回 {settings:"***"}，整个设置对象丢失。
      if (SENSITIVE_KEY.test(k) && val !== null && val !== undefined) {
        o[k] = "***";
        continue;
      }
      o[k] = redactDeep(val);
    }
    return o;
  }
  return v;
}

// ================ [source: extension/src/crypto.ts] ================
/* ---------------- 设备钥与挑战-签名鉴权（加密阶段 1，设计 A §3.1/§3.2/§3.3） ----------------
 * 钥模式是叠加分支：PI_REMOTE_DEVICE_KEY_FILE 指向的钥文件（attach 生成，只经 .env 里的
 * 路径引用，钥料不进 .env）存在且校验通过才启用；缺失/损坏一律回退既有令牌鉴权并在
 * 日志里明示（红线：不许静默回退）。钥文件形状（§3.1）：
 *   {v:1, deviceId, createdAt, sign:{alg:"ed25519", pub, priv}, box:{alg:"p256", pub, priv},
 *    contentKeys?: {<accountId>: <ACK base64>},
 *    contentKeysPrev?: {<accountId>: <ACK base64>}}
 *  contentKeysPrev is the dual-key transition slot (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): the single previous ACK per account,
 *  kept so wraps sealed under it still open during a rotation window. It
 *  is a sibling field on purpose -- parseDeviceKeyData validates
 *  contentKeys values as plain strings, so the current slot's shape must
 *  not change.
 * 公私钥均 pkcs8/spki 的 der base64。本节全部函数只在钥模式下被调用，旧路径零改动。
 * 签名输入钉死（§3.3）：utf8("pi-remote-auth-v1") ‖ utf8(deviceId) ‖ relayNonce(原字节)
 * ‖ clientNonce(原字节)，域分隔串不许挪作他用。
 * ACK 包裹口径（§3.2，与交付方同源、测试对拍）：ECDH(box 私钥, 交付方 box 公钥) →
 * HKDF-SHA256(ikm=协商秘密, salt=utf8(accountId + ":" + 交付方指纹 + ":" + 本机指纹),
 * info=utf8("pi-remote-ack-wrap-v1"), 32B) → AES-256-GCM(nonce 12B, ct = 密文‖tag 16B)。 */

export const DEVICE_KEY_FILE_ENV = "PI_REMOTE_DEVICE_KEY_FILE";

export const AUTH_SIGN_DOMAIN = "pi-remote-auth-v1";

export const ACK_WRAP_INFO = "pi-remote-ack-wrap-v1";

/** auth 帧 clientNonce 长度（§3.3：16B；relay 侧 nonce 长度走协议 limits authNonceBytes=32） */
export const CLIENT_NONCE_BYTES = 16;

/** 公钥指纹：与 relay/util.js 的 keyFingerprint 同源同算法（公钥字节 SHA-256 前 8 字节 hex，
 *  位数走协议 limits contentKeyFpChars）。两处实现靠测试对拍——指纹对不上即钥不对。 */
export function keyFingerprintHex(pub: any): string {
  const buf = Buffer.isBuffer(pub) ? pub : Buffer.from(String(pub), "base64");
  return crypto.createHash("sha256").update(buf).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

/** ACK 指纹：ACK 原字节同法摘要（auth_result.ackFp 对账与状态展示用，16 位 hex） */
export function contentKeyFingerprint(ack: Buffer): string {
  return crypto.createHash("sha256").update(ack).digest("hex").slice(0, PROTOCOL.limits.contentKeyFpChars);
}

function b64ToBuffer(v: any): Buffer | null {
  if (typeof v !== "string" || !v) return null;
  try {
    const b = Buffer.from(v, "base64");
    return b.length ? b : null;
  } catch {
    return null;
  }
}

/** 钥文件内容 → 钥状态。任何一处不合口径都回 {error}（调用方回退令牌并明示），绝不带病启用。
 *  除形状/算法/长度外还验公私钥配对：由私钥导出的公钥必须与文件登记的公钥逐字节一致。 */
export function parseDeviceKeyData(data: any, filePath: string): { key: any } | { error: string } {
  const fail = (error: string) => ({ error });
  if (!data || typeof data !== "object") return fail("钥文件不是 JSON 对象");
  if (data.v !== 1) return fail("钥文件版本不支持（v=" + String(data.v) + "）");
  const deviceId = typeof data.deviceId === "string" ? data.deviceId.trim() : "";
  if (!deviceId) return fail("钥文件缺 deviceId");
  const sign = data.sign;
  const box = data.box;
  if (!sign || sign.alg !== "ed25519") return fail("sign 段缺失或算法不是 ed25519");
  if (!box || box.alg !== "p256") return fail("box 段缺失或算法不是 p256");
  const signPubDer = b64ToBuffer(sign.pub);
  const signPrivDer = b64ToBuffer(sign.priv);
  const boxPubDer = b64ToBuffer(box.pub);
  const boxPrivDer = b64ToBuffer(box.priv);
  if (!signPubDer || !signPrivDer || !boxPubDer || !boxPrivDer) return fail("公私钥字段缺失或不是 base64");
  if (signPubDer.length > PROTOCOL.limits.signPubKeyBytes) return fail("签名公钥长度超协议上限");
  if (boxPubDer.length > PROTOCOL.limits.boxPubKeyBytes) return fail("box 公钥长度超协议上限");
  let signPriv: any, signPub: any, boxPriv: any, boxPub: any;
  try {
    signPriv = crypto.createPrivateKey({ key: signPrivDer, format: "der", type: "pkcs8" });
    signPub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    boxPriv = crypto.createPrivateKey({ key: boxPrivDer, format: "der", type: "pkcs8" });
    boxPub = crypto.createPublicKey({ key: boxPubDer, format: "der", type: "spki" });
  } catch (e: any) {
    return fail("密钥材料无法导入：" + (e?.message || String(e)));
  }
  if (signPriv.asymmetricKeyType !== "ed25519" || signPub.asymmetricKeyType !== "ed25519") return fail("签名钥不是 Ed25519");
  const curveOf = (k: any) => (k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve) || "";
  if (boxPriv.asymmetricKeyType !== "ec" || boxPub.asymmetricKeyType !== "ec" || curveOf(boxPriv) !== "prime256v1" || curveOf(boxPub) !== "prime256v1") {
    return fail("box 钥不是 P-256");
  }
  try {
    const derivedSign = crypto.createPublicKey(signPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedSign.equals(signPubDer)) return fail("签名公私钥不配对（钥文件损坏）");
    const derivedBox = crypto.createPublicKey(boxPriv).export({ format: "der", type: "spki" }) as Buffer;
    if (!derivedBox.equals(boxPubDer)) return fail("box 公私钥不配对（钥文件损坏）");
  } catch (e: any) {
    return fail("公私钥配对校验失败：" + (e?.message || String(e)));
  }
  const contentKeys: Record<string, string> = {};
  if (data.contentKeys && typeof data.contentKeys === "object") {
    for (const acc of Object.keys(data.contentKeys)) {
      const v = data.contentKeys[acc];
      if (typeof v === "string" && v) contentKeys[acc] = v;
    }
  }
  // Previous-ACK slot (Phase 4 slice R-1): same string-value discipline
  // as contentKeys; unknown or malformed entries are dropped, never fatal.
  const contentKeysPrev: Record<string, string> = {};
  if (data.contentKeysPrev && typeof data.contentKeysPrev === "object") {
    for (const acc of Object.keys(data.contentKeysPrev)) {
      const v = data.contentKeysPrev[acc];
      if (typeof v === "string" && v) contentKeysPrev[acc] = v;
    }
  }
  // Phase 3: per-room key wraps (roomId -> rckWrap base64). Only the
  // ACK-wrapped RCK is ever stored; the RCK itself never touches disk.
  const roomKeys: Record<string, string> = {};
  if (data.roomKeys && typeof data.roomKeys === "object") {
    for (const rid of Object.keys(data.roomKeys)) {
      const v = data.roomKeys[rid];
      if (typeof v === "string" && v) roomKeys[rid] = v;
    }
  }
  // D-5: validate content-key entries at load time. An entry that does
  // not decode to exactly 32 bytes can never seal or open anything (the
  // use sites already treat it as "no key held"); before D-5 that state
  // was invisible and only ever showed up as per-message seal failures
  // in a log nobody watches. Record metadata only -- account, slot and
  // decoded byte length, never the value -- so start() can raise one
  // loud, persistent diagnostic. Malformed entries stay non-fatal: the
  // sign/box identity above is what authentication depends on.
  const invalidContentKeys: { account: string; slot: string; bytes: number }[] = [];
  const auditContentKeys = (map: Record<string, string>, slot: string) => {
    for (const account of Object.keys(map)) {
      const buf = b64ToBuffer(map[account]);
      if (!buf || buf.length !== 32) {
        invalidContentKeys.push({ account, slot, bytes: buf ? buf.length : -1 });
      }
    }
  };
  auditContentKeys(contentKeys, "current");
  auditContentKeys(contentKeysPrev, "prev");
  return {
    key: {
      filePath,
      deviceId,
      invalidContentKeys,
      keyFp: keyFingerprintHex(signPubDer),
      signPriv,
      signPub,
      signPubB64: String(sign.pub),
      boxPriv,
      boxPub,
      boxPubB64: String(box.pub),
      contentKeys,
      contentKeysPrev,
      roomKeys,
    },
  };
}

/** 桥启动时加载设备钥。回 {status:"none"}（环境变量未设——普通无钥环境，不算异常）、
 *  {status:"ok", key} 或 {status:"fallback", warning}（已配置钥却缺失/损坏/与 .env 的
 *  deviceId 不一致：回退令牌鉴权，warning 必须进日志明示，不许静默）。 */
export function loadDeviceKey(env: any = process.env, fsImpl: any = fs): { status: string; key?: any; warning?: string } {
  const file = String((env && env[DEVICE_KEY_FILE_ENV]) || "").trim();
  if (!file) return { status: "none" };
  let raw: string;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (e: any) {
    return { status: "fallback", warning: "设备钥文件读取失败（" + file + "：" + (e?.message || String(e)) + "），已回退令牌鉴权；如非本意请检查 " + DEVICE_KEY_FILE_ENV };
  }
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return { status: "fallback", warning: "设备钥文件不是合法 JSON（" + file + "），已回退令牌鉴权" };
  }
  const parsed: any = parseDeviceKeyData(data, file);
  if (parsed.error) {
    return { status: "fallback", warning: "设备钥文件不可用（" + file + "：" + parsed.error + "），已回退令牌鉴权" };
  }
  const envId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (envId && envId !== parsed.key.deviceId) {
    return { status: "fallback", warning: "设备钥文件的 deviceId（" + parsed.key.deviceId + "）与 .env 的 PI_REMOTE_DEVICE_ID（" + envId + "）不一致，已回退令牌鉴权" };
  }
  return { status: "ok", key: parsed.key };
}

/** 本机当前持有的某账号 ACK（钥文件 contentKeys 里解出来恰好 32B 才算数，其余视同没有） */
export function heldContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeys) return null;
  const buf = b64ToBuffer(key.contentKeys[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** The previous-slot ACK for an account (Phase 4 slice R-1 dual-key
 *  transition storage): the key the current slot displaced most recently.
 *  Same validity bar as heldContentKey -- only exactly 32 bytes counts. */
export function heldPrevContentKey(key: any, accountId: string): Buffer | null {
  if (!key || !key.contentKeysPrev) return null;
  const buf = b64ToBuffer(key.contentKeysPrev[accountId]);
  return buf && buf.length === 32 ? buf : null;
}

/** Ordered ACK candidates for opening a wrap (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3): selection is by fingerprint -- the
 *  candidate whose fp equals ackFpHint (the fp a room's meta/keyInfo
 *  names) goes first; with no matching hint the current slot leads and
 *  the previous slot follows. Each slot contributes at most one
 *  candidate, and both slots holding the same key collapse to one. */
export function contentKeyCandidates(key: any, accountId: string, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  const out: { ack: Buffer; fp: string; prev: boolean }[] = [];
  const cur = heldContentKey(key, accountId);
  if (cur) out.push({ ack: cur, fp: contentKeyFingerprint(cur), prev: false });
  const prev = heldPrevContentKey(key, accountId);
  if (prev) {
    const fp = contentKeyFingerprint(prev);
    if (!out.some((c) => c.fp === fp)) out.push({ ack: prev, fp, prev: true });
  }
  if (ackFpHint) {
    const i = out.findIndex((c) => c.fp === ackFpHint);
    if (i > 0) out.unshift(out.splice(i, 1)[0]);
  }
  return out;
}

/** Deterministic install plan for an incoming ACK (Phase 4 slice R-1,
 *  ACK-rotation design section 1.3). Outcomes:
 *    "current" -- the new key takes the current slot; a displaced current
 *                 key with a different fingerprint is demoted into the
 *                 previous slot instead of vanishing.
 *    "noop"    -- the incoming key IS the held key (same fingerprint):
 *                 nothing changes, for legacy and rotation grants alike.
 *    "stash"   -- a rotation grant whose supersedes does not name the
 *                 locally held key (or names nothing usable): the
 *                 current slot is NOT switched; the new key is only
 *                 parked in the previous slot and the divergence is
 *                 surfaced for manual resolution.
 *  Legacy grants (no purpose) always take "current", subject to "noop".
 *  A rotation grant arriving while NO key is held also takes "current":
 *  there is no local key whose claim needs protecting. */
export function planContentKeyInstall(currentFp: string | null, newFp: string, opts?: { purpose?: string | null; supersedes?: string | null }): "current" | "noop" | "stash" {
  if (currentFp && currentFp === newFp) return "noop";
  if (opts && opts.purpose === "rotation" && currentFp) {
    const supersedes = typeof opts.supersedes === "string" ? opts.supersedes : "";
    if (supersedes !== currentFp) return "stash";
  }
  return "current";
}

/** 挑战签名（§3.3）：Ed25519 签 utf8(域分隔串)‖utf8(deviceId)‖relayNonce‖clientNonce。
 *  nonce 长度不合口径回 null（调用方不作答、不降级，本次连接等鉴权截止关闭）。 */
export function signAuthChallenge(key: any, relayNonceB64: any, clientNonceB64: any): string | null {
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  if (!relayNonce || relayNonce.length !== PROTOCOL.limits.authNonceBytes) return null;
  if (!clientNonce || clientNonce.length !== CLIENT_NONCE_BYTES) return null;
  const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(key.deviceId), "utf8"), relayNonce, clientNonce]);
  try {
    return crypto.sign(null, data, key.signPriv).toString("base64");
  } catch {
    return null;
  }
}

/** 验签（relay 侧将采用的同一验法，供测试自证与将来复用）：公钥 spki base64 + 同一签名输入。 */
export function verifyAuthSignature(signPubB64: any, deviceId: string, relayNonceB64: any, clientNonceB64: any, sigB64: any): boolean {
  const signPubDer = b64ToBuffer(signPubB64);
  const relayNonce = b64ToBuffer(relayNonceB64);
  const clientNonce = b64ToBuffer(clientNonceB64);
  const sig = b64ToBuffer(sigB64);
  if (!signPubDer || !relayNonce || !clientNonce || !sig) return false;
  if (sig.length > PROTOCOL.limits.signatureMaxBytes) return false;
  try {
    const pub = crypto.createPublicKey({ key: signPubDer, format: "der", type: "spki" });
    const data = Buffer.concat([Buffer.from(AUTH_SIGN_DOMAIN, "utf8"), Buffer.from(String(deviceId), "utf8"), relayNonce, clientNonce]);
    return crypto.verify(null, data, pub, sig);
  } catch {
    return false;
  }
}

/** 解开一份 ACK 交付（§3.2 包裹口径）：blob = {nonce, ct}，ct = AES-256-GCM 密文‖tag。
 *  上下文对不上（账号/任一指纹/对端 box 公钥）或密文被篡改一律回 null，不留半份钥。 */
export function unwrapAckGrant(key: any, accountId: string, grant: any, granterFp: string, granterBoxPubB64: any): Buffer | null {
  const nonce = b64ToBuffer(grant && grant.nonce);
  const ct = b64ToBuffer(grant && grant.ct);
  if (!nonce || nonce.length !== 12 || !ct || ct.length <= 16) return null;
  const granterBoxPubDer = b64ToBuffer(granterBoxPubB64);
  if (!granterBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: granterBoxPubDer, format: "der", type: "spki" });
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(granterFp || "") + ":" + String(key.keyFp), "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, nonce);
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const ack = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()]);
    return ack.length === 32 ? ack : null;
  } catch {
    return null;
  }
}

/** Wrap the account ACK for a requester (Phase 2: this bridge as grant deliverer).
 *  Exact mirror of unwrapAckGrant: ECDH(own box private key, requester box public
 *  key) -> HKDF-SHA256(ikm = shared secret, salt = utf8(accountId + ":" + own
 *  fingerprint + ":" + requester fingerprint), info = "pi-remote-ack-wrap-v1",
 *  32B) -> AES-256-GCM with a fresh 12B nonce, blob ct = ciphertext || tag (16B).
 *  Returns the {to, nonce, ct} grant fields (base64) or null on any bad input:
 *  the requester fingerprint must be the 16-hex roster shape and the requester
 *  box public key must import as P-256 (a viewer's VBK and a device's DBK are
 *  both P-256 SPKI, byte-identical in shape). */
export function wrapAckGrant(key: any, accountId: string, ack: any, recipientFp: any, recipientBoxPubB64: any): { to: string; nonce: string; ct: string } | null {
  if (!Buffer.isBuffer(ack) || ack.length !== 32) return null;
  if (typeof recipientFp !== "string" || !/^[0-9a-f]{16}$/.test(recipientFp)) return null;
  const recipientBoxPubDer = b64ToBuffer(recipientBoxPubB64);
  if (!recipientBoxPubDer) return null;
  let shared: Buffer;
  try {
    const pub = crypto.createPublicKey({ key: recipientBoxPubDer, format: "der", type: "spki" });
    const details: any = pub.asymmetricKeyDetails || {};
    if (pub.asymmetricKeyType !== "ec" || details.namedCurve !== "prime256v1") return null;
    shared = crypto.diffieHellman({ privateKey: key.boxPriv, publicKey: pub });
  } catch {
    return null;
  }
  const salt = Buffer.from(String(accountId) + ":" + String(key.keyFp) + ":" + recipientFp, "utf8");
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from(ACK_WRAP_INFO, "utf8"), 32));
  try {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce);
    const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()]);
    return { to: recipientFp, nonce: nonce.toString("base64"), ct: ct.toString("base64") };
  } catch {
    return null;
  }
}

/** ACK 存回钥文件：读-改-写防覆盖（先重读磁盘现状，只动 contentKeys 一个字段，其余原样），
 *  落盘纪律与 attach 写 .env 同源（tmp + 0600 + chmod + rename）。成功同步更新内存态；
 *  失败回 false（调用方留内存态并告警）。 */
export function storeAckInKeyFile(key: any, accountId: string, ack: Buffer, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.contentKeys && typeof data.contentKeys === "object" ? data.contentKeys : {};
  data.contentKeys = { ...existing, [accountId]: ack.toString("base64") };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  key.contentKeys[accountId] = ack.toString("base64");
  return true;
}

/** Install an incoming ACK under the R-1 dual-key rules (see
 *  planContentKeyInstall) and persist it. Persistence follows the
 *  storeAckInKeyFile discipline (read-modify-write of the on-disk JSON,
 *  atomic tmp+rename at 0600) and touches only this account's entries in
 *  contentKeys / contentKeysPrev -- every other field and account passes
 *  through verbatim. The slot values themselves are computed from the
 *  in-memory key object, which every writer in this module keeps in sync
 *  with the file. The in-memory object is updated for every non-noop
 *  outcome, including a failed write: a multi-slot update cannot be
 *  half-applied by the caller the way storeAckInKeyFile's single field
 *  could, so a failed write reports saved:false and the caller warns
 *  that the keys live in memory only. Returns the plan outcome, the
 *  write status, the incoming key's fingerprint, and the fingerprint of
 *  a demoted key when one was displaced into the previous slot. */
export function installContentKeyInKeyFile(
  key: any,
  accountId: string,
  ack: Buffer,
  opts?: { purpose?: string | null; supersedes?: string | null },
  fsImpl: any = fs,
): { action: "current" | "noop" | "stash"; saved: boolean; fp: string; demotedFp: string | null } {
  const fp = contentKeyFingerprint(ack);
  const current = heldContentKey(key, accountId);
  const currentFp = current ? contentKeyFingerprint(current) : null;
  const action = planContentKeyInstall(currentFp, fp, opts);
  if (action === "noop") return { action, saved: true, fp, demotedFp: null };
  const ackB64 = ack.toString("base64");
  const demotedFp = action === "current" && current && currentFp !== fp ? currentFp : null;

  let saved = false;
  let data: any = null;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    data = null;
  }
  if (data && typeof data === "object") {
    const cur = data.contentKeys && typeof data.contentKeys === "object" ? { ...data.contentKeys } : {};
    const prev = data.contentKeysPrev && typeof data.contentKeysPrev === "object" ? { ...data.contentKeysPrev } : {};
    if (action === "current") {
      if (demotedFp && current) prev[accountId] = current.toString("base64");
      cur[accountId] = ackB64;
      data.contentKeys = cur;
      if (demotedFp) data.contentKeysPrev = prev;
    } else {
      prev[accountId] = ackB64;
      data.contentKeysPrev = prev;
    }
    const tmp = `${key.filePath}.${process.pid}.tmp`;
    try {
      fsImpl.rmSync(tmp, { force: true });
      fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
      fsImpl.chmodSync(tmp, 0o600);
      fsImpl.renameSync(tmp, key.filePath);
      saved = true;
    } catch {
      try { fsImpl.rmSync(tmp, { force: true }); } catch {}
      saved = false;
    }
  }

  if (!key.contentKeys || typeof key.contentKeys !== "object") key.contentKeys = {};
  if (!key.contentKeysPrev || typeof key.contentKeysPrev !== "object") key.contentKeysPrev = {};
  if (action === "current") {
    if (demotedFp && current) key.contentKeysPrev[accountId] = current.toString("base64");
    key.contentKeys[accountId] = ackB64;
  } else {
    key.contentKeysPrev[accountId] = ackB64;
  }
  return { action, saved, fp, demotedFp };
}

/** Persist one room key wrap into the device key file (read-modify-write,
 *  atomic tmp+rename at 0600, same discipline as storeAckInKeyFile). Only
 *  the ACK-wrapped RCK (rckWrap) is stored -- never the RCK itself. */
export function storeRoomKeyInKeyFile(key: any, roomId: string, rckWrap: string, fsImpl: any = fs): boolean {
  let data: any;
  try {
    data = JSON.parse(fsImpl.readFileSync(key.filePath, "utf8"));
  } catch {
    return false;
  }
  if (!data || typeof data !== "object") return false;
  const existing = data.roomKeys && typeof data.roomKeys === "object" ? data.roomKeys : {};
  data.roomKeys = { ...existing, [roomId]: rckWrap };
  const tmp = `${key.filePath}.${process.pid}.tmp`;
  try {
    fsImpl.rmSync(tmp, { force: true });
    fsImpl.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, key.filePath);
  } catch {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
  if (!key.roomKeys || typeof key.roomKeys !== "object") key.roomKeys = {};
  key.roomKeys[roomId] = rckWrap;
  return true;
}

/* ---------------- Phase 3: content encryption (design section 4.1, tier b) ----------------
 * Pinned constructions (identical on extension / relay / web; cross-checked
 * by the stage-3 acceptance harness):
 *   envelope = { enc: 1, role, h, ct }
 *   ct       = base64( nonce(12) || AES-256-GCM(RCK, utf8(canonicalJson(m))) || tag(16) )
 *   h        = HMAC-SHA256(RCK, utf8(canonicalJson(m))) as hex -- over the
 *              exact bytes ct encrypts, so resealing a body (fresh nonce)
 *              keeps the same h anchor while ct changes.
 *   rckWrap  = base64( nonce(12) || AES-256-GCM(ACK, RCK) || tag(16) )
 * canonicalJson is the codebase's signed-payload canonical form (object keys
 * sorted recursively, arrays in order, no whitespace; relay/pairing.js
 * canonicalJson semantics). String envelopes (streaming delta text, remote
 * echo text) reuse the same ct construction over the raw string. */

/** Canonical JSON serialization (pairing.js canonicalJson semantics). */
export function canonicalJsonOf(value: any): string {
  if (value === null || typeof value !== "object") {
    const s = JSON.stringify(value);
    return s === undefined ? "null" : s;
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonOf).join(",") + "]";
  const parts: string[] = [];
  for (const k of Object.keys(value).sort()) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ":" + canonicalJsonOf(value[k]));
  }
  return "{" + parts.join(",") + "}";
}

/** AES-256-GCM seal: base64( nonce(12) || ciphertext || tag(16) ). */
function gcmSeal(key: Buffer, plain: Buffer): string {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64");
}

/** Inverse of gcmSeal; null on any failure (wrong key, tampered, malformed). */
function gcmOpen(key: Buffer, b64: any): Buffer | null {
  const buf = b64ToBuffer(b64);
  if (!buf || buf.length < 12 + 16) return null;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
  } catch {
    return null;
  }
}

/** The content hash of a message body under a room key (envelope field h). */
export function contentHashOf(rck: Buffer, m: any): string {
  return crypto.createHmac("sha256", rck).update(canonicalJsonOf(m), "utf8").digest("hex");
}

/** Seal a message body into its wire/store envelope (design section 4.1). */
export function sealBody(rck: Buffer, m: any): any {
  const norm = canonicalJsonOf(m);
  return {
    enc: 1,
    role: m && typeof m.role === "string" ? m.role : "",
    h: crypto.createHmac("sha256", rck).update(norm, "utf8").digest("hex"),
    ct: gcmSeal(rck, Buffer.from(norm, "utf8")),
  };
}

export const encryptMessageBody = sealBody;

/** Inverse of sealBody; null when the envelope is malformed, the key is
 *  wrong, or the ciphertext was tampered with. Also verifies h against the
 *  decrypted body so a swapped envelope cannot pass silently. */
export function openBody(rck: Buffer, env: any): any {
  if (!env || env.enc !== 1 || typeof env.ct !== "string") return null;
  const plain = gcmOpen(rck, env.ct);
  if (!plain) return null;
  let body: any;
  try {
    body = JSON.parse(plain.toString("utf8"));
  } catch {
    return null;
  }
  if (typeof env.h === "string" && env.h && contentHashOf(rck, body) !== env.h) return null;
  return body;
}

export const decryptMessageBody = openBody;

/** The h of a remote echo under a room key: HMAC-SHA256(RCK, utf8(text)).
 *  The superseding user message carries this value as echoH so the relay
 *  can retire the remote record by plain h equality (design section 4.1). */
export function remoteHashOf(rck: Buffer, text: string): string {
  return crypto.createHmac("sha256", rck).update(String(text ?? ""), "utf8").digest("hex");
}

/** Seal a raw string under a key (streaming deltas, remote echo text). */
export function encryptTextCt(key: Buffer, text: string): string {
  return gcmSeal(key, Buffer.from(String(text ?? ""), "utf8"));
}

/** Inverse of encryptTextCt; null on failure. */
export function decryptTextCt(key: Buffer, ct: any): string | null {
  const plain = gcmOpen(key, ct);
  return plain ? plain.toString("utf8") : null;
}

/** Wrap a room key under the account ACK (room meta rckWrap, design 5).
 *  Both keys must be exactly 32 bytes; anything else is refused (null)
 *  rather than wrapped into a grant no peer could ever use. */
export function wrapRoomKey(ack: Buffer, rck: Buffer): string | null {
  try {
    if (!ack || ack.length !== 32 || !rck || rck.length !== 32) return null;
    return gcmSeal(ack, rck);
  } catch { return null; }
}

/** Inverse of wrapRoomKey; only a 32-byte result counts as a room key. */
export function unwrapRoomKey(ack: Buffer, wrap: any): Buffer | null {
  const plain = gcmOpen(ack, wrap);
  return plain && plain.length === 32 ? plain : null;
}

/** ACK-level envelope for short body slices (session firstMessage previews,
 *  design section 4.1): { enc: 1, ct } sealed with the ACK directly. */
export function encryptAckText(ack: Buffer, text: string): any {
  return { enc: 1, ct: encryptTextCt(ack, text) };
}

/** Inverse of encryptAckText; null on failure. */
export function decryptAckText(ack: Buffer, env: any): string | null {
  if (!env || env.enc !== 1) return null;
  return decryptTextCt(ack, env.ct);
}

/** Mirror of relay/store.js remoteEchoMatches (same source, same behavior):
 *  exact equality, or the user text only appends pi's image-hint lines. */
export function remoteEchoMatchesText(remoteText: any, userText: any): boolean {
  if (typeof remoteText !== "string" || typeof userText !== "string") return false;
  if (userText === remoteText) return true;
  if (!remoteText || !userText.startsWith(remoteText)) return false;
  const rest = userText.slice(remoteText.length);
  if (!rest.startsWith("\n\n")) return false;
  const lines = rest.slice(2).split("\n");
  return lines.length > 0 && lines.every((line) => line.startsWith("[Image"));
}

/** One batch's total image budget (base64 chars), mirroring relay/rooms.js
 *  IMAGE_TOTAL_MAX_CHARS. The per-image cap is IMAGE_MAX_CHARS above. */
export const IMAGE_TOTAL_MAX_CHARS = 192 * 1024;

/** Apply the relay's image budget (relay/rooms.js shrinkImagesDeep +
 *  omitImageIfNeeded) with identical decisions: an image is replaced by the
 *  standard placeholder when it exceeds the per-image cap or would push the
 *  batch total over IMAGE_TOTAL_MAX_CHARS; traversal is pre-order in
 *  document order (first come, first served). For plaintext rooms the relay
 *  applies this itself before record(); for enc rooms it only sees
 *  ciphertext, so the extension must apply the SAME budget before sealing
 *  (design section 4.1). Immutable: pi's live objects are never rewritten
 *  in place (see shrinkDeep) -- an unchanged input returns by reference. */
export function shrinkImagesWithBudget(root: any): any {
  if (!root || typeof root !== "object") return root;
  // Pass 1: decide omissions in relay's exact traversal order.
  const omitted = new WeakSet<any>();
  const seen = new WeakSet<any>();
  const state = { total: 0 };
  const stack: any[] = [root];
  let hits = 0;
  while (stack.length) {
    const v = stack.pop();
    if (!v || typeof v !== "object" || seen.has(v)) continue;
    seen.add(v);
    if (Array.isArray(v)) {
      for (let i = v.length - 1; i >= 0; i--) {
        const x = v[i];
        if (x && typeof x === "object") stack.push(x);
      }
      continue;
    }
    if (v.type === "image" && typeof v.data === "string") {
      const chars = v.data.length;
      if (chars <= IMAGE_MAX_CHARS && state.total + chars <= IMAGE_TOTAL_MAX_CHARS) {
        state.total += chars;
      } else {
        omitted.add(v);
        hits++;
      }
      continue;
    }
    const keys = Object.keys(v);
    for (let i = keys.length - 1; i >= 0; i--) {
      const x = v[keys[i]];
      if (x && typeof x === "object") stack.push(x);
    }
  }
  if (!hits) return root;
  // Pass 2: rebuild with omitted nodes swapped for the standard placeholder.
  const memo = new WeakMap<any, any>();
  const rebuild = (v: any): any => {
    if (!v || typeof v !== "object") return v;
    if (memo.has(v)) return memo.get(v);
    if (omitted.has(v)) {
      const out = { ...v, data: "", omitted: true, omittedBytes: Math.floor((v.data.length * 3) / 4) };
      memo.set(v, out);
      return out;
    }
    if (Array.isArray(v)) {
      const out: any[] = new Array(v.length);
      memo.set(v, out);
      let changed = false;
      for (let i = 0; i < v.length; i++) {
        const y = rebuild(v[i]);
        out[i] = y;
        if (y !== v[i]) changed = true;
      }
      if (!changed) {
        memo.set(v, v);
        return v;
      }
      return out;
    }
    const out: any = {};
    memo.set(v, out);
    let changed = false;
    for (const k of Object.keys(v)) {
      const y = rebuild(v[k]);
      out[k] = y;
      if (y !== v[k]) changed = true;
    }
    if (!changed) {
      memo.set(v, v);
      return v;
    }
    return out;
  };
  return rebuild(root);
}

/** Seal every { type: "text", text } block inside a tool result structure
 *  (tool_execution_update partialResult / tool_execution_end result): each
 *  text becomes a string envelope under the room key and gains enc: 1.
 *  Non-text blocks (images) pass through untouched -- the relay still
 *  applies its image budget to these events since they are not enveloped
 *  whole. Depth-bounded; returns the input by reference when nothing hit. */
export function encryptTextBlocksDeep(rck: Buffer, root: any, depth = 0): any {
  if (!root || typeof root !== "object" || depth > 12) return root;
  if (Array.isArray(root)) {
    let out: any[] | null = null;
    for (let i = 0; i < root.length; i++) {
      const y = encryptTextBlocksDeep(rck, root[i], depth + 1);
      if (y !== root[i]) {
        if (!out) out = root.slice();
        out[i] = y;
      }
    }
    return out || root;
  }
  if (root.type === "text" && typeof root.text === "string") {
    return { ...root, text: encryptTextCt(rck, root.text), enc: 1 };
  }
  let out: any = null;
  for (const k of Object.keys(root)) {
    const x = root[k];
    if (!x || typeof x !== "object") continue;
    const y = encryptTextBlocksDeep(rck, x, depth + 1);
    if (y !== root[k]) {
      if (!out) out = { ...root };
      out[k] = y;
    }
  }
  return out || root;
}

// ================ [source: extension/src/session-files.ts] ================
function toEpoch(v: any): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  // SessionManager.list 的 created/modified 是 Date 对象，不是字符串：
  // 以前只认 number/string，清单里所有会话的 updatedAt 都变成 0，排序和“最近会话”全失效。
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
    const asNum = Number(v);
    if (Number.isFinite(asNum)) return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
  }
  return 0;
}

/** 当前 cwd 加上 PI_REMOTE_PROJECTS，去重。清单以这些目录的 SessionManager.list 为准。 */
export function manifestProjectDirs(cwd: any, env: any = process.env, platform: string = process.platform) {
  const parts = String((env && env.PI_REMOTE_PROJECTS) || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (cwd) parts.push(String(cwd));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    let resolved = p;
    try {
      // 符号链接要解开：pi 按真实路径给会话目录起名，白名单写链接时 SessionManager.list 会扑空
      resolved = realDir(p, platform);
    } catch {}
    const key = caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/** 父会话路径归一：SessionInfo 叫 parentSessionPath、文件头/清单行叫 parentSession，两口径同值。 */
export function sessionParentPathOf(raw: any): string | null {
  const value = raw && (raw.parentSession ?? raw.parentSessionPath);
  return typeof value === "string" && value ? value.replace(/\\/g, "/") : null;
}

function cleanLastModel(raw: any): { provider?: string; modelId: string; name?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : typeof raw.id === "string" ? raw.id.trim() : "";
  if (!modelId) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  };
}

export function normalizeSessionEntry(raw: any, cwd: any, platform: string = process.platform) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const filePath = raw.path ? String(raw.path) : "";
  let sizeBytes = Number(raw.sizeBytes ?? raw.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    sizeBytes = 0;
    if (filePath) {
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {}
    }
  }
  const messageCount = Number(raw.messageCount);
  const lastModel = cleanLastModel(raw.lastModel);
  const lastThinkingLevel = typeof raw.lastThinkingLevel === "string" && raw.lastThinkingLevel.trim() ? raw.lastThinkingLevel.trim() : "";
  return {
    id,
    path: filePath.replace(/\\/g, "/"),
    name: raw.name ? String(raw.name) : null,
    // 与房间注册、attach 上报同一写法（D:\x）；不能改成正斜杠，名册会多出 D:/x 一种写法
    cwd: canonicalCwd(raw.cwd || cwd || "", platform),
    firstMessage: clipFirstMessage(raw.firstMessage),
    messageCount: Number.isFinite(messageCount) ? messageCount : 0,
    sizeBytes,
    createdAt: toEpoch(raw.createdAt ?? raw.created),
    updatedAt: toEpoch(raw.updatedAt ?? raw.modified ?? raw.updated),
    // fork 谱系（R3-3 第 3 项）：父会话文件路径。数据源已核实——pi 的 SessionHeader.parentSession
    // 与 SessionManager.list 的 SessionInfo.parentSessionPath 同值同义，都是 fork 时写下的父路径。
    parentSession: sessionParentPathOf(raw),
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  };
}

/** 全量或增量清单帧。超过 maxBatch 时只留 updatedAt 最新的一批，并标 truncated。 */
export function buildSessionManifest(opts: any) {
  const now = Number(opts && opts.now) || Date.now();
  const activeId = opts && opts.activeId != null ? String(opts.activeId) : "";
  const maxBatch = Number(opts && opts.maxBatch) > 0 ? Number(opts.maxBatch) : MAX_MANIFEST_BATCH;
  const rows = (opts && Array.isArray(opts.sessions) ? opts.sessions : []).map((s: any) => {
    const lastModel = cleanLastModel(s.lastModel);
    const lastThinkingLevel = typeof s.lastThinkingLevel === "string" && s.lastThinkingLevel.trim() ? s.lastThinkingLevel.trim() : "";
    return {
      id: String(s.id),
      path: s.path ? String(s.path) : "",
      name: s.name ? String(s.name) : null,
      cwd: s.cwd ? String(s.cwd) : "",
      firstMessage: clipFirstMessage(s.firstMessage),
      messageCount: Number(s.messageCount) || 0,
      sizeBytes: Number(s.sizeBytes) || 0,
      createdAt: Number(s.createdAt) || 0,
      updatedAt: Number(s.updatedAt) || 0,
      parentSession: sessionParentPathOf(s),
      ...(lastModel ? { lastModel } : {}),
      ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
      active: !!activeId && String(s.id) === activeId,
    };
  });
  rows.sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id)));
  let sessions = rows;
  let truncated = false;
  if (rows.length > maxBatch) {
    sessions = rows.slice(0, maxBatch);
    truncated = true;
    // 截断也要保住活动会话那一行：否则 >200 会话时全量帧里可能一个 active 都没有，
    // 手机端「现在开着哪个」直接丢（用末尾位置换，不要打乱 updatedAt 倒序）
    const active = activeId ? rows.find((r: any) => r.id === activeId) : null;
    if (active && !sessions.some((r: any) => r.id === active.id)) {
      sessions = [...sessions.slice(0, Math.max(0, maxBatch - 1)), active];
    }
  }
  const frame: any = {
    type: "session_manifest",
    accountId: (opts && opts.accountId) || "admin",
    deviceId: (opts && opts.deviceId) || "",
    full: !!(opts && opts.full),
    updatedAt: now,
    sessions,
    removed: opts && Array.isArray(opts.removed) ? opts.removed.map((id: any) => String(id)).filter(Boolean) : [],
  };
  if (!frame.deviceId) delete frame.deviceId;
  if (truncated) frame.truncated = true;
  return frame;
}

export function sessionIdFromPath(p: any) {
  const base = path.basename(String(p || "")).replace(/\.jsonl$/i, "");
  const i = base.lastIndexOf("_");
  if (i >= 0 && i < base.length - 1) return base.slice(i + 1);
  return base;
}

/** 只读会话文件第一行头，取出 session id。读失败则退回文件名。 */
export function sessionIdFromFile(p: string) {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    const line = buf.slice(0, n).toString("utf8").split(/\r?\n/, 1)[0];
    const header = JSON.parse(line);
    if (header && header.type === "session" && header.id) return String(header.id);
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return sessionIdFromPath(p);
}

export async function defaultSessionLister(cwd: string) {
  const pkg: any = await import("@earendil-works/pi-coding-agent");
  const SM = pkg && (pkg.SessionManager || (pkg.default && pkg.default.SessionManager));
  if (!SM || typeof SM.list !== "function") return [];
  return (await SM.list(cwd)) || [];
}

/** ================= 未载入会话的文件级操作（不需要活动房间） =================
 *  改名/导出/冷 fork 都只碰目标 .jsonl：路径先过 jailSessionPath，再按文件自身解析。
 *  改名与冷 fork 是**纯文件实现**，不依赖 pi 包；大文件逐块流式扫描/写出，内存上限是
 *  “单行字节数”，不会把整份会话读进内存。损坏行、越界路径、权限错误仍然明确报错。 */
export const SESSION_FILE_EXPORT_DEFAULT_BYTES = 512 * 1024;

export const SESSION_FILE_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export const SESSION_FILE_TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;

const SESSION_FILE_SCAN_CHUNK = 256 * 1024;

/** 单行上限：一行可能含 base64 图片，允许远大于 8MB，但不能无界。 */
const SESSION_FILE_LINE_MAX_BYTES = 64 * 1024 * 1024;

export const SESSION_INFO_NAME_MAX = 200;

export function formatBytes(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return Math.round(v / 1024) + " KB";
  return v + " B";
}

/** fs 错误 → 带真实原因的 RemoteError。没有权限不能伪装成“文件不存在”。 */
export function sessionFileError(e: any, action: string): RemoteError {
  if (e instanceof RemoteError) return e;
  const code = e && typeof e.code === "string" ? e.code : "";
  const detail = String((e && e.message) || e || "未知错误");
  if (code === "ENOENT") return new RemoteError("not_found", action + "失败：文件不存在（" + detail + "）");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("internal", action + "失败：没有权限（" + detail + "）");
  if (code === "EISDIR") return new RemoteError("bad_args", action + "失败：目标是目录");
  return new RemoteError("internal", action + "失败：" + detail);
}

/** 严格读取会话文件：每条非空行都必须是 JSON 对象，且要有合法 session 头。
 *  与 pi 的宽容加载不同：改名/冷 fork 写回时不能把损坏行留在新文件里，所以这里先明确报错。 */
export function readSessionFileStrict(p: string, action: string): { text: string; header: any; entries: any[] } {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + "失败：不是普通文件");
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch (e: any) { throw sessionFileError(e, action); }
  const lines = text.split(/\r?\n/);
  const parsed: any[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let entry: any;
    try { entry = JSON.parse(lines[i]); } catch { throw new RemoteError("internal", action + "失败：会话文件第 " + (i + 1) + " 行不是合法 JSON（文件可能损坏）"); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + "失败：会话文件第 " + (i + 1) + " 行不是 pi 会话条目（文件可能损坏）");
    }
    parsed.push(entry);
  }
  // pi 会话文件的第一条非空行必须是 session 头；后面再出现“session”条目按普通损坏数据拒绝。
  const header = parsed.length ? parsed[0] : null;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
  }
  return { text, header, entries: parsed.slice(1) };
}

/** 流式扫描得到的条目元数据。只保留定位/链信息，不缓存正文；大文件的内存与正文大小无关。 */
export type SessionEntryMeta = {
  id: string;
  parentId: string | null;
  type: string;
  role: string;
  offset: number;
  length: number;
  firstKeptEntryId?: string;
};

export type SessionFileScan = {
  header: any;
  size: number;
  entryCount: number;
  messageCount: number;
  lastId: string | null;
  latestSessionName: string;
  endsWithNewline: boolean;
  byId: Map<string, SessionEntryMeta> | null;
  labels: Map<string, { label: string; timestamp?: string }> | null;
};

/** 严格流式扫描会话文件：逐块读、逐行 JSON 解析，不把整份文件读进内存。
 *  - 每条非空行必须是 JSON 对象；第一行必须是合法 session 头；后面的 session 头视为损坏。
 *  - entries=true 时额外建 id→元数据 索引与 label 表（冷 fork 用），正文仍不驻留。
 *  - 损坏/超长行/IO 错误都明确报 error；调用方不会拿到半份结果去写文件。 */
export function scanSessionFile(p: string, action: string, opts: { entries?: boolean } = {}): SessionFileScan {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + "失败：不是普通文件");
  const byId = opts.entries ? new Map<string, SessionEntryMeta>() : null;
  const labels = opts.entries ? new Map<string, { label: string; timestamp?: string }>() : null;
  let header: any = null;
  let entryCount = 0;
  let messageCount = 0;
  let lastId: string | null = null;
  let latestSessionName = "";
  let lineNo = 0;

  const lineTooLarge = (n: number) => new RemoteError(
    "internal",
    action + "失败：会话文件第 " + n + " 行超过单行上限 " + formatBytes(SESSION_FILE_LINE_MAX_BYTES) + "（文件可能损坏）",
  );
  const handleLine = (buf: Buffer, offset: number, length: number) => {
    lineNo += 1;
    if (length > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo);
    let text = buf.toString("utf8");
    if (lineNo === 1) text = text.replace(/^\uFEFF/, "");
    if (!text.trim()) return; // 空行不影响行号/头校验
    let entry: any;
    try { entry = JSON.parse(text); } catch {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行不是合法 JSON（文件可能损坏）");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行不是 pi 会话条目（文件可能损坏）");
    }
    if (!header) {
      if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) {
        throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
      }
      header = entry;
      return;
    }
    if (entry.type === "session") {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行重复出现 session 头（文件可能损坏）");
    }
    entryCount += 1;
    if (entry.type === "message") messageCount += 1;
    else if (entry.type === "session_info") latestSessionName = entry.name == null ? "" : String(entry.name).trim();
    else if (entry.type === "label" && labels && typeof entry.targetId === "string") {
      if (entry.label == null || entry.label === "") labels.delete(entry.targetId);
      else labels.set(entry.targetId, {
        label: String(entry.label),
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      });
    }
    const id = typeof entry.id === "string" ? entry.id : "";
    if (id) lastId = id;
    else lastId = null;
    if (byId) {
      if (id) {
        const meta: SessionEntryMeta = {
          id,
          parentId: typeof entry.parentId === "string" ? entry.parentId : null,
          type: typeof entry.type === "string" ? entry.type : "",
          role: entry.type === "message" && entry.message ? String(entry.message.role || "") : "",
          offset,
          length,
        };
        if (entry.type === "compaction" && typeof entry.firstKeptEntryId === "string") meta.firstKeptEntryId = entry.firstKeptEntryId;
        byId.set(id, meta);
      }
    }
  };

  let fd: any = null;
  let lastByte = -1;
  try {
    try { fd = fs.openSync(p, "r"); } catch (e: any) { throw sessionFileError(e, action); }
    const chunk = Buffer.allocUnsafe(SESSION_FILE_SCAN_CHUNK);
    let readPos = 0;
    let carry: Buffer[] = [];
    let carryLen = 0;
    let carryOffset = 0;
    for (;;) {
      let n = 0;
      try { n = fs.readSync(fd, chunk, 0, chunk.length, null); } catch (e: any) { throw sessionFileError(e, action); }
      if (!n) break;
      lastByte = chunk[n - 1];
      let start = 0;
      for (let i = 0; i < n; i += 1) {
        if (chunk[i] !== 0x0a) continue;
        const part = chunk.subarray(start, i);
        const lineOffset = carry.length ? carryOffset : readPos + start;
        let lineBuf: Buffer;
        let lineLength = part.length;
        if (carry.length) {
          carry.push(part);
          lineLength += carryLen;
          lineBuf = Buffer.concat(carry, lineLength);
          carry = [];
          carryLen = 0;
        } else {
          lineBuf = part;
        }
        handleLine(lineBuf, lineOffset, lineLength);
        start = i + 1;
      }
      if (start < n) {
        const rest = Buffer.from(chunk.subarray(start, n));
        if (!carry.length) carryOffset = readPos + start;
        carry.push(rest);
        carryLen += rest.length;
        if (carryLen > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo + 1);
      }
      readPos += n;
    }
    if (carry.length) {
      const lineBuf = Buffer.concat(carry, carryLen);
      handleLine(lineBuf, carryOffset, carryLen);
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
  if (!header) throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
  return {
    header,
    size: st.size,
    entryCount,
    messageCount,
    lastId,
    latestSessionName,
    endsWithNewline: st.size > 0 && lastByte === 0x0a,
    byId,
    labels,
  };
}

/** 大文件写入：Node 的 writeSync 可能短写，必须循环到写满；按 UTF-8 Buffer 写，避免重复编码。 */
export function writeAllSync(fd: any, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!n) throw new Error("写入返回 0 字节");
    off += n;
  }
}

/** 按偏移读满一行；源文件在读的过程中被截断时返回 false（调用方按“已变化”报错）。 */
export function readAllSync(fd: any, length: number, position: number): Buffer | null {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = fs.readSync(fd, buf, off, length - off, position + off);
    if (!n) return null;
    off += n;
  }
  return buf;
}

/** 只读会话文件第一行（session 头），用于校验刚写出的 fork 结果；不读整份文件。 */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (!n) throw new RemoteError("internal", action + "失败：新会话文件为空");
    const nl = buf.subarray(0, n).indexOf(0x0a);
    const line = buf.subarray(0, nl >= 0 ? nl : n).toString("utf8").replace(/^\uFEFF/, "");
    let header: any;
    try { header = JSON.parse(line); } catch {
      throw new RemoteError("internal", action + "失败：新会话文件头不是合法 JSON");
    }
    if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
      throw new RemoteError("internal", action + "失败：新会话文件缺少 session 头");
    }
    return header;
  } catch (e: any) {
    throw sessionFileError(e, action);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** 流式索引里到指定节点（缺省为活动叶）的路径（root → target）；坏 parent 链只保留能走到的部分。 */
export function pathFromScan(scan: SessionFileScan, leafId?: string | null): SessionEntryMeta[] {
  const byId = scan.byId;
  const startId = leafId !== undefined ? leafId : scan.lastId;
  if (!byId || !startId) return [];
  let cur: string | null = startId;
  const out: SessionEntryMeta[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const meta = byId.get(cur);
    if (!meta) break;
    out.push(meta);
    cur = meta.parentId;
  }
  return out.reverse();
}

/** 流式索引里的活动叶路径（root → leaf）；坏 parent 链只保留能走到的部分。 */
export function activeSessionPathFromScan(scan: SessionFileScan): SessionEntryMeta[] {
  return pathFromScan(scan, scan.lastId);
}

/** 当前活动叶路径（root → leaf）；坏 parent 链只保留能走到的部分。 */
function activeSessionPath(entries: any[]): any[] {
  const byId = new Map<string, any>();
  for (const e of entries) if (e && typeof e.id === "string") byId.set(e.id, e);
  let cur: any = entries.length ? entries[entries.length - 1] : null;
  const out: any[] = [];
  const seen = new Set<string>();
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(String(cur.parentId)) : null;
  }
  return out.reverse();
}

function contentTextOf(message: any): string {
  const c = message && message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
}

/** 没有 pi 包时的文本导出兜底：格式与 pi 的 serializeConversation 接近，只用于旧环境/测试。 */
export function fallbackConversationText(entries: any[]): string {
  const parts: string[] = [];
  for (const entry of activeSessionPath(entries)) {
    if (entry.type === "message" && entry.message) {
      const message = entry.message;
      const role = message.role;
      if (role === "user") {
        const text = contentTextOf(message);
        if (text) parts.push("[User]: " + text);
      } else if (role === "assistant") {
        const text = contentTextOf(message);
        if (text) parts.push("[Assistant]: " + text);
        const calls = Array.isArray(message.content)
          ? message.content.filter((b: any) => b && b.type === "toolCall").map((b: any) => {
            const args = b.arguments && typeof b.arguments === "object"
              ? Object.entries(b.arguments).map(([k, v]) => k + "=" + JSON.stringify(v)).join(", ")
              : "";
            return String(b.name || "tool") + "(" + args + ")";
          })
          : [];
        if (calls.length) parts.push("[Assistant tool calls]: " + calls.join("; "));
      } else if (role === "toolResult") {
        const text = contentTextOf(message);
        if (text) parts.push("[Tool result]: " + text);
      }
    } else if (entry.type === "branch_summary" && entry.summary) {
      parts.push("[Branch summary]: " + String(entry.summary));
    } else if (entry.type === "compaction" && entry.summary) {
      parts.push("[Compaction summary]: " + String(entry.summary));
    }
  }
  return parts.join("\n\n");
}

// ================ [source: extension/src/config-bridge.ts] ================
/* ================= 设置写桥（settings_set） =================
 *
 * pi 1.3 的扩展 API 只有只读 `pi.getSettings()`；运行中的 SettingsManager 把设置缓存在内存里，
 * 扩展拿不到它的 setter，也没有事件上下文的 reload。即便经 pi 的 jiti alias import 到公开的
 * SettingsManager 类，也只能 create 出第二个实例（改不到宿主实例）。所以写桥只做两件事：
 *   1. 把**白名单字段**合并进 `~/.pi/agent/settings.json`（或 PI_CODING_AGENT_DIR 指定的 agentDir）；
 *   2. 诚实返回 restartRequired——运行中的进程不会热更新。
 * 研究证据、白名单、写后生效条件见 DOC/76-settings-write-bridge.md。
 *
 * 纪律：只写全局 agentDir，不碰项目本地 `.pi/settings.json`；不返回路径、完整设置或任何密钥；
 * 只接受白名单字段（未知字段 bad_args）；现有 JSON 解析失败/顶层不是对象/嵌套容器不是对象时
 * 一律拒绝，绝不覆盖原文件。原子写：同目录 .tmp → fsync → chmod 0600 → rename。 */
export const SETTINGS_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const SETTINGS_DEFAULT_PROJECT_TRUST = ["ask", "always", "never"];

const SETTINGS_DELIVERY_MODES = ["one-at-a-time", "all"];

const SETTINGS_TOP_LEVEL_FIELDS = new Set([
  "steeringMode", "followUpMode", "hideThinkingBlock", "defaultProjectTrust",
  "enableInstallTelemetry", "enableSkillCommands", "defaultThinkingLevel", "defaultModel", "defaultProvider",
  "enabledModels", "modelThinkingLevels", "defaultTools",
  "skills", "prompts", "extensions", "packages",
]);

const SETTINGS_NESTED_FIELDS: Record<string, Set<string>> = {
  compaction: new Set(["enabled", "reserveTokens", "keepRecentTokens"]),
  images: new Set(["blockImages", "autoResize"]),
};

const SETTINGS_PATCH_MAX_FIELDS = 32;

const SETTINGS_FILE_MAX_BYTES = 1024 * 1024;

const SETTINGS_STRING_MAX = 200;

const SETTINGS_RESOURCE_STRING_MAX = 500;

const SETTINGS_NULLABLE_TOP_LEVEL_FIELDS = new Set([
  "enabledModels", "modelThinkingLevels", "defaultTools", "defaultThinkingLevel",
  "skills", "prompts", "extensions", "packages",
]);

const PACKAGE_FILTER_KEYS = ["extensions", "skills", "prompts", "themes"] as const;

const SETTINGS_FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const MCP_VALID_EXPOSURES = new Set(["codemode", "deferred", "direct", "hidden"]);

const MCP_VALID_TRANSPORTS = new Set(["stdio", "http", "sse"]);

function settingsIsObject(v: any): boolean {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** agentDir 解析：PI_CODING_AGENT_DIR 优先，否则 ~/.pi/agent。不把绝对路径回传远端。 */
export function settingsAgentDir(env: any = process.env, home: string = os.homedir()): string {
  const raw = String((env && env.PI_CODING_AGENT_DIR) || "").trim();
  let dir: string;
  try {
    if (!raw) dir = path.join(home, ".pi", "agent");
    else if (raw === "~") dir = home;
    else if (/^~[\\/]/.test(raw)) dir = path.join(home, raw.slice(2));
    else if (/^file:\/\//i.test(raw)) dir = fileURLToPath(raw);
    else dir = path.resolve(raw);
  } catch {
    // 不把 env 里的路径/URL 回传；调用方只需要知道“目录配置无法解析”
    throw new RemoteError("internal", "无法解析设置目录（检查 PI_CODING_AGENT_DIR）");
  }
  return dir;
}

/** 全局设置文件路径。与 pi 的 getAgentDir() 同口径：PI_CODING_AGENT_DIR 优先，否则 ~/.pi/agent。
 *  home 可注入，测试用；生产传默认值。不读项目本地设置。 */
export function settingsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "settings.json");
}

export function modelsFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "models.json");
}

export function authFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "auth.json");
}

export function mcpFilePath(env: any = process.env, home: string = os.homedir()): string {
  return path.join(settingsAgentDir(env, home), "mcp.json");
}

/** IO 失败只回错误码，不回 fs 错误里的绝对路径（避免把用户目录带到远端）。 */
function settingsIoFailure(action: string, e: any): never {
  const code = e && typeof e.code === "string" && /^[A-Z0-9_]+$/.test(e.code) ? e.code : "";
  throw new RemoteError("internal", action + (code ? "（" + code + "）" : ""));
}

function settingsBadArg(field: string, detail: string): never {
  throw new RemoteError("bad_args", "设置 " + field + " " + detail);
}

function validateStringList(field: string, value: any, limit: number, maxLen: number): string[] {
  if (!Array.isArray(value)) settingsBadArg(field, "必须是字符串数组或 null");
  if (value.length > limit) settingsBadArg(field, "条目过多（上限 " + limit + "）");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") settingsBadArg(field, "数组项必须是字符串");
    const text = item.trim();
    if (!text) settingsBadArg(field, "数组项不能为空");
    if (text.length > maxLen) settingsBadArg(field, "数组项过长（上限 " + maxLen + " 字符）");
    if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "数组项不能包含控制字符");
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

/** 单个白名单字段的类型/范围校验。值与 pi settings-schema 对齐。 */
function validateSettingValue(field: string, value: any): any {
  switch (field) {
    case "steeringMode":
    case "followUpMode":
      if (typeof value !== "string" || SETTINGS_DELIVERY_MODES.indexOf(value) < 0) {
        settingsBadArg(field, "只能是 one-at-a-time 或 all");
      }
      return value;
    case "compaction.enabled":
    case "hideThinkingBlock":
    case "enableInstallTelemetry":
    case "enableSkillCommands":
    case "images.blockImages":
    case "images.autoResize":
      if (typeof value !== "boolean") settingsBadArg(field, "必须是布尔值");
      return value;
    case "compaction.reserveTokens":
    case "compaction.keepRecentTokens":
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
        settingsBadArg(field, "必须是非负安全整数");
      }
      return value;
    case "defaultProjectTrust":
      if (typeof value !== "string" || SETTINGS_DEFAULT_PROJECT_TRUST.indexOf(value) < 0) {
        settingsBadArg(field, "只能是 ask、always 或 never");
      }
      return value;
    case "defaultThinkingLevel":
      if (value === null) return null;
      if (typeof value !== "string" || SETTINGS_THINKING_LEVELS.indexOf(value) < 0) {
        settingsBadArg(field, "不是 pi 合法档位（" + SETTINGS_THINKING_LEVELS.join("/") + "）");
      }
      return value;
    case "defaultModel":
    case "defaultProvider": {
      if (typeof value !== "string") settingsBadArg(field, "必须是字符串");
      const text = value.trim();
      if (!text) settingsBadArg(field, "不能为空");
      if (text.length > SETTINGS_STRING_MAX) settingsBadArg(field, "过长（上限 " + SETTINGS_STRING_MAX + " 字符）");
      if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "不能包含控制字符");
      return text;
    }
    case "enabledModels":
    case "defaultTools": {
      if (value === null) return null;
      return validateStringList(field, value, field === "enabledModels" ? 200 : 100, SETTINGS_STRING_MAX);
    }
    case "skills":
    case "prompts":
    case "extensions": {
      if (value === null) return null;
      return validateStringList(field, value, 200, SETTINGS_RESOURCE_STRING_MAX);
    }
    case "packages": {
      if (value === null) return null;
      if (!Array.isArray(value)) settingsBadArg(field, "必须是数组或 null");
      if (value.length > 200) settingsBadArg(field, "条目过多（上限 200）");
      const seenSources = new Set<string>();
      const out: any[] = [];
      for (const item of value) {
        if (typeof item === "string") {
          const text = item.trim();
          if (!text) settingsBadArg(field, "包来源不能为空");
          if (text.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "包来源过长（上限 " + SETTINGS_RESOURCE_STRING_MAX + " 字符）");
          if (/[\u0000-\u001f\u007f]/.test(text)) settingsBadArg(field, "包来源不能包含控制字符");
          if (!seenSources.has(text)) {
            seenSources.add(text);
            out.push(text);
          }
          continue;
        }
        if (!settingsIsObject(item)) settingsBadArg(field, "数组项必须是字符串或对象");
        for (const k of Object.keys(item)) {
          if (SETTINGS_FORBIDDEN_KEYS.has(k)) settingsBadArg(field, "包含禁用键名");
        }
        if (typeof item.source !== "string") settingsBadArg(field, "对象项必须包含字符串 source");
        const src = item.source.trim();
        if (!src) settingsBadArg(field, "包 source 不能为空");
        if (src.length > SETTINGS_RESOURCE_STRING_MAX) settingsBadArg(field, "包 source 过长（上限 " + SETTINGS_RESOURCE_STRING_MAX + " 字符）");
        if (/[\u0000-\u001f\u007f]/.test(src)) settingsBadArg(field, "包 source 不能包含控制字符");
        const normalizedObj: Record<string, any> = { source: src };
        for (const fk of PACKAGE_FILTER_KEYS) {
          if (item[fk] !== undefined) {
            normalizedObj[fk] = validateStringList(`packages.${fk}`, item[fk], 200, SETTINGS_RESOURCE_STRING_MAX);
          }
        }
        if (!seenSources.has(src)) {
          seenSources.add(src);
          out.push(normalizedObj);
        }
      }
      return out;
    }
    case "modelThinkingLevels": {
      if (value === null) return null;
      if (!settingsIsObject(value)) settingsBadArg(field, "必须是对象或 null");
      const keys = Object.keys(value);
      if (keys.length > 200) settingsBadArg(field, "条目过多（上限 200）");
      const out: Record<string, string> = {};
      for (const rawKey of keys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(rawKey)) settingsBadArg(field, "包含禁用键名");
        const k = String(rawKey).trim();
        if (!k || k.length > SETTINGS_STRING_MAX || /[\u0000-\u001f\u007f]/.test(k)) {
          settingsBadArg(field, "模型键不合法");
        }
        const lvl = value[rawKey];
        if (lvl === null || lvl === undefined) continue;
        if (typeof lvl !== "string" || SETTINGS_THINKING_LEVELS.indexOf(lvl) < 0) {
          settingsBadArg(field, "思考档位不合法（" + SETTINGS_THINKING_LEVELS.join("/") + "）");
        }
        out[k] = lvl;
      }
      return out;
    }
    default:
      return settingsBadArg(field, "不在写桥白名单");
  }
}

/** 校验补丁并归一成「点号扁平键」→ 值。支持嵌套（compaction/images 对象）与点号扁平两种写法；
 *  未知字段、重复字段、空补丁、model/provider 不成对一律 bad_args。 */
export function validateSettingsPatch(patch: any): Record<string, any> {
  if (!settingsIsObject(patch)) throw new RemoteError("bad_args", "settings_set 需要 settings 对象");
  const keys = Object.keys(patch);
  if (!keys.length) throw new RemoteError("bad_args", "settings_set 至少要有一个设置项");
  if (keys.length > SETTINGS_PATCH_MAX_FIELDS) {
    throw new RemoteError("bad_args", "settings_set 一次最多 " + SETTINGS_PATCH_MAX_FIELDS + " 个设置项");
  }
  const out: Record<string, any> = Object.create(null);
  const add = (field: string, value: any) => {
    if (Object.prototype.hasOwnProperty.call(out, field)) settingsBadArg(field, "重复出现");
    out[field] = validateSettingValue(field, value);
  };
  for (const key of keys) {
    if (SETTINGS_FORBIDDEN_KEYS.has(key)) settingsBadArg(key, "不是允许的设置名");
    if (Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, key)) {
      const nested = patch[key];
      if (!settingsIsObject(nested)) settingsBadArg(key, "必须是对象");
      const subKeys = Object.keys(nested);
      if (!subKeys.length) settingsBadArg(key, "不能是空对象");
      for (const sub of subKeys) {
        if (SETTINGS_FORBIDDEN_KEYS.has(sub) || !SETTINGS_NESTED_FIELDS[key].has(sub)) {
          settingsBadArg(key + "." + sub, "不在写桥白名单");
        }
        add(key + "." + sub, nested[sub]);
      }
      continue;
    }
    if (key.indexOf(".") >= 0) {
      const parts = key.split(".");
      if (parts.length !== 2 || !Object.prototype.hasOwnProperty.call(SETTINGS_NESTED_FIELDS, parts[0]) ||
          !SETTINGS_NESTED_FIELDS[parts[0]].has(parts[1])) {
        settingsBadArg(key, "不在写桥白名单");
      }
      add(key, patch[key]);
      continue;
    }
    if (!SETTINGS_TOP_LEVEL_FIELDS.has(key)) settingsBadArg(key, "不在写桥白名单");
    add(key, patch[key]);
  }
  const hasModel = Object.prototype.hasOwnProperty.call(out, "defaultModel");
  const hasProvider = Object.prototype.hasOwnProperty.call(out, "defaultProvider");
  if (hasModel !== hasProvider) {
    throw new RemoteError("bad_args", "defaultModel 与 defaultProvider 必须成对提供（只改一个会留下不匹配的默认模型）");
  }
  return out;
}

/** 从命令参数取补丁：优先 args.settings（协议推荐），兼容 args.patch 与直接平铺；
 *  两种 wrapper 同时出现时明确拒绝，避免歧义。 */
export function settingsPatchFromArgs(args: any): any {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "settings_set 需要 settings 对象");
  const hasSettings = Object.prototype.hasOwnProperty.call(args, "settings");
  const hasPatch = Object.prototype.hasOwnProperty.call(args, "patch");
  if (hasSettings && hasPatch) throw new RemoteError("bad_args", "settings_set 不能同时带 settings 与 patch");
  if (hasSettings) {
    if (!settingsIsObject(args.settings)) throw new RemoteError("bad_args", "settings_set 的 settings 必须是对象");
    return args.settings;
  }
  if (hasPatch) {
    if (!settingsIsObject(args.patch)) throw new RemoteError("bad_args", "settings_set 的 patch 必须是对象");
    return args.patch;
  }
  return args;
}

export function safeReadJsonObjectFile(filePath: string, fileLabel: string = "settings.json", fsImpl: any = fs): { data: any; existed: boolean } {
  let st: any;
  try {
    st = fsImpl.lstatSync(filePath);
  } catch (e: any) {
    if (e && e.code === "ENOENT") return { data: {}, existed: false };
    settingsIoFailure("读取" + (fileLabel === "settings.json" ? "设置文件" : " " + fileLabel + " ") + "失败", e);
  }
  if (typeof st.isSymbolicLink === "function" && st.isSymbolicLink()) {
    throw new RemoteError("internal", fileLabel + " 是符号链接；为不替换链接，写桥本次不写入（可改为普通文件或手动修改）");
  }
  if (!st.isFile()) throw new RemoteError("internal", fileLabel + " 不是普通文件；写桥本次不写入");
  if (Number(st.size) > SETTINGS_FILE_MAX_BYTES) {
    throw new RemoteError("internal", fileLabel + " 过大（" + st.size + " 字节）；写桥本次不写入");
  }
  let text: string;
  try {
    text = fsImpl.readFileSync(filePath, "utf8");
  } catch (e: any) {
    settingsIoFailure("读取" + (fileLabel === "settings.json" ? "设置文件" : " " + fileLabel + " ") + "失败", e);
  }
  const body = String(text || "").replace(/^\uFEFF/, "");
  if (!body.trim()) return { data: {}, existed: true };
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new RemoteError("internal", "现有 " + fileLabel + " 不是合法 JSON；为不破坏原文件，本次未写入");
  }
  if (!settingsIsObject(parsed)) {
    throw new RemoteError("internal", "现有 " + fileLabel + " 顶层不是对象；为不破坏原文件，本次未写入");
  }
  return { data: parsed, existed: true };
}

/** 读取现有全局设置。文件不存在 = {}；空文件 = {}；坏 JSON / 顶层非对象 / 符号链接 / 非普通文件
 *  一律报错拒绝（宁可写不进去，也不能把用户的设置文件冲掉）。 */
export function settingsReadFile(filePath: string, fsImpl: any = fs): { settings: any; existed: boolean } {
  const res = safeReadJsonObjectFile(filePath, "settings.json", fsImpl);
  return { settings: res.data, existed: res.existed };
}

/** 把扁平补丁合并进现有设置：保留文件里其它键和未知嵌套键（如 modelOverrides），只改白名单命中项。 */
export function settingsApplyPatch(base: any, patch: Record<string, any>): any {
  const next: any = { ...(settingsIsObject(base) ? base : {}) };
  for (const field of Object.keys(patch)) {
    const value = patch[field];
    const dot = field.indexOf(".");
    if (dot < 0) {
      if (value === null && SETTINGS_NULLABLE_TOP_LEVEL_FIELDS.has(field)) {
        delete next[field];
      } else {
        next[field] = value;
      }
      continue;
    }
    const parent = field.slice(0, dot);
    const child = field.slice(dot + 1);
    const current = next[parent];
    if (current === undefined) next[parent] = { [child]: value };
    else if (settingsIsObject(current)) next[parent] = { ...current, [child]: value };
    else throw new RemoteError("internal", "现有 settings.json 的 " + parent + " 不是对象；为不破坏原文件，本次未写入");
  }
  return next;
}

/** 原子写：同目录随机 .tmp（wx、0600）→ write → fsync → close → chmod 0600 → rename。
 *  任一环节失败都清理 tmp、原文件保持不变。最后 best-effort fsync 目录（Windows 上忽略失败）。 */
export function settingsAtomicWrite(filePath: string, settings: any, fsImpl: any = fs): { bytes: number } {
  const dir = path.dirname(filePath);
  const json = JSON.stringify(settings, null, 2) + "\n";
  try {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    settingsIoFailure("创建设置目录失败", e);
  }
  const tmp = path.join(dir, "." + path.basename(filePath) + ".tmp-" + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  let fd: any = null;
  try {
    fd = fsImpl.openSync(tmp, "wx", 0o600);
    fsImpl.writeFileSync(fd, json, "utf8");
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    // umask 可能把 openSync 的 0600 改掉；chmod 保证最终就是 0600（比 pi 自己的 writeFileSync 更严）。
    fsImpl.chmodSync(tmp, 0o600);
    fsImpl.renameSync(tmp, filePath);
  } catch (e: any) {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch {}
    }
    try { fsImpl.unlinkSync(tmp); } catch {}
    if (e instanceof RemoteError) throw e;
    settingsIoFailure("写入设置失败，原文件未改动", e);
  }
  try {
    const dfd = fsImpl.openSync(dir, "r");
    try { fsImpl.fsyncSync(dfd); } finally { fsImpl.closeSync(dfd); }
  } catch {}
  return { bytes: Buffer.byteLength(json, "utf8") };
}

/** 读 → 校验 → 合并 → 原子写。返回 applied（点号扁平）供命令回包；不返回路径/完整设置。 */
export function settingsWritePatch(filePath: string, rawPatch: any, options: { fs?: any } = {}): { applied: Record<string, any>; existed: boolean; bytes: number } {
  const fsImpl = options.fs || fs;
  const patch = validateSettingsPatch(rawPatch);
  const current = settingsReadFile(filePath, fsImpl);
  const next = settingsApplyPatch(current.settings, patch);
  const info = settingsAtomicWrite(filePath, next, fsImpl);
  const applied: Record<string, any> = {};
  for (const key of Object.keys(patch)) applied[key] = patch[key];
  return { applied, existed: current.existed, bytes: info.bytes };
}

/* ================= 模型/Provider 与 MCP 配置读写（models.json / auth.json / mcp.json） ================= */
function safeConfigId(raw: any, label: string, maxLen: number = 120): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " 必须是字符串");
  const text = raw.trim();
  if (!text) throw new RemoteError("bad_args", label + " 不能为空");
  if (text.length > maxLen) throw new RemoteError("bad_args", label + " 过长（上限 " + maxLen + " 字符）");
  if (/[\u0000-\u001f\u007f]/.test(text) || SETTINGS_FORBIDDEN_KEYS.has(text)) {
    throw new RemoteError("bad_args", label + " 包含非法字符");
  }
  return text;
}

function safeHttpUrl(raw: any, label: string): string {
  if (typeof raw !== "string") throw new RemoteError("bad_args", label + " 必须是字符串");
  const text = raw.trim();
  if (!text || text.length > 1000 || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new RemoteError("bad_args", label + " 格式不合法");
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw new RemoteError("bad_args", label + " 不是合法 URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RemoteError("bad_args", label + " 仅支持 http/https 协议");
  }
  return text;
}

function redactSafeUrl(raw: any): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.origin + (u.pathname && u.pathname !== "/" ? u.pathname : "");
  } catch {
    return undefined;
  }
}

function maskApiKeyInfo(raw: any, sourceIfSet: "models.json" | "auth.json"): { hasApiKey: boolean; apiKeyHint?: string; apiKeySource: "models.json" | "auth.json" | "env" | "none" } {
  if (typeof raw !== "string" || !raw.trim()) return { hasApiKey: false, apiKeySource: "none" };
  const text = raw.trim();
  if (text.startsWith("$") && text.length <= 80 && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    return { hasApiKey: true, apiKeyHint: text, apiKeySource: "env" };
  }
  if (text.startsWith("!")) {
    return { hasApiKey: true, apiKeyHint: "命令解析", apiKeySource: sourceIfSet };
  }
  const tail = text.length >= 8 ? text.slice(-4) : "";
  return {
    hasApiKey: true,
    apiKeyHint: tail ? "已配置（****" + tail + "）" : "已配置",
    apiKeySource: sourceIfSet,
  };
}

function redactModelConfigEntry(m: any): any {
  const out: any = { id: String(m.id || "") };
  if (typeof m.name === "string" && m.name) out.name = m.name;
  if (typeof m.api === "string" && m.api) out.api = m.api;
  if (typeof m.baseUrl === "string" && m.baseUrl) out.baseUrl = m.baseUrl;
  if (typeof m.reasoning === "boolean") out.reasoning = m.reasoning;
  if (Array.isArray(m.input)) out.input = m.input.filter((x: any) => typeof x === "string");
  if (typeof m.contextWindow === "number") out.contextWindow = m.contextWindow;
  if (typeof m.maxTokens === "number") out.maxTokens = m.maxTokens;
  if (settingsIsObject(m.headers)) out.headerKeys = Object.keys(m.headers);
  return out;
}

/** 安全读取 models.json 与 auth.json 的脱敏投影，绝不返回明文密钥或请求头值。 */
export function modelsReadConfig(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { providers: any[] } {
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const rawProviders = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const ids = new Set<string>([...Object.keys(rawProviders), ...Object.keys(authData)]);
  const providers: any[] = [];
  for (const id of [...ids].sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(id)) continue;
    const cfg = settingsIsObject(rawProviders[id]) ? rawProviders[id] : {};
    const authEntry = settingsIsObject(authData[id]) ? authData[id] : null;
    const keyInfo = typeof cfg.apiKey === "string" && cfg.apiKey.trim()
      ? maskApiKeyInfo(cfg.apiKey, "models.json")
      : authEntry && authEntry.type === "api_key" && typeof authEntry.key === "string"
        ? maskApiKeyInfo(authEntry.key, "auth.json")
        : authEntry && authEntry.type === "oauth"
          ? { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" as const }
          : { hasApiKey: false, apiKeySource: "none" as const };
    const row: any = {
      id,
      inModelsJson: Object.prototype.hasOwnProperty.call(rawProviders, id),
      inAuthJson: !!authEntry,
      hasApiKey: keyInfo.hasApiKey,
      apiKeySource: keyInfo.apiKeySource,
      ...(keyInfo.apiKeyHint ? { apiKeyHint: keyInfo.apiKeyHint } : {}),
      models: Array.isArray(cfg.models) ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map(redactModelConfigEntry) : [],
    };
    if (typeof cfg.name === "string" && cfg.name) row.name = cfg.name;
    if (typeof cfg.baseUrl === "string" && cfg.baseUrl) row.baseUrl = cfg.baseUrl;
    if (typeof cfg.api === "string" && cfg.api) row.api = cfg.api;
    if (typeof cfg.authHeader === "boolean") row.authHeader = cfg.authHeader;
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    providers.push(row);
  }
  return { providers };
}

export function upsertModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_model_provider 需要对象参数");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const authRead = safeReadJsonObjectFile(authPath, "auth.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existing = settingsIsObject(providers[id]) ? { ...providers[id] } : null;

  const hasName = Object.prototype.hasOwnProperty.call(args, "name");
  const hasBaseUrl = Object.prototype.hasOwnProperty.call(args, "baseUrl");
  const hasApi = Object.prototype.hasOwnProperty.call(args, "api");
  const hasAuthHeader = Object.prototype.hasOwnProperty.call(args, "authHeader");
  const clearApiKey = args.clearApiKey === true;
  const rawApiKey = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  if (rawApiKey && (rawApiKey.length > 2000 || /[\u0000-\u001f\u007f]/.test(rawApiKey))) {
    throw new RemoteError("bad_args", "API Key 格式不合法");
  }

  const nextBaseUrl = hasBaseUrl ? (typeof args.baseUrl === "string" && args.baseUrl.trim() ? safeHttpUrl(args.baseUrl, "baseUrl") : "") : undefined;
  const nextApi = hasApi ? (typeof args.api === "string" && args.api.trim() ? safeConfigId(args.api, "API 协议", 80) : "") : undefined;
  const nextName = hasName ? (typeof args.name === "string" && args.name.trim() ? safeConfigId(args.name, "Provider 名称", 120) : "") : undefined;

  const writeToModelsJson = !!(existing || nextBaseUrl || nextApi || nextName || hasAuthHeader || args.storage === "models");

  if (writeToModelsJson) {
    const entry: any = existing ? { ...existing } : {};
    if (hasName) {
      if (nextName) entry.name = nextName;
      else delete entry.name;
    }
    if (hasBaseUrl) {
      if (nextBaseUrl) entry.baseUrl = nextBaseUrl;
      else delete entry.baseUrl;
    }
    if (hasApi) {
      if (nextApi) entry.api = nextApi;
      else delete entry.api;
    }
    if (hasAuthHeader) {
      if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader;
      else delete entry.authHeader;
    }
    if (clearApiKey) delete entry.apiKey;
    else if (rawApiKey) entry.apiKey = rawApiKey;
    providers[id] = entry;
    modelsData.providers = providers;
    settingsAtomicWrite(modelsPath, modelsData, fsImpl);

    if (clearApiKey && settingsIsObject(authRead.data[id])) {
      const nextAuth = { ...authRead.data };
      delete nextAuth[id];
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    }
  } else {
    const nextAuth: any = { ...authRead.data };
    if (clearApiKey) {
      delete nextAuth[id];
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    } else if (rawApiKey) {
      nextAuth[id] = { type: "api_key", key: rawApiKey };
      settingsAtomicWrite(authPath, nextAuth, fsImpl);
    } else {
      throw new RemoteError("bad_args", "请提供 Base URL 或 API Key");
    }
  }
  return { ok: true, id };
}

export function deleteModelProviderConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; id: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_model_provider 需要对象参数");
  const id = safeConfigId(args.id, "Provider ID", 120);
  const modelsPath = modelsFilePath(env, home);
  const authPath = authFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const authRead = safeReadJsonObjectFile(authPath, "auth.json", fsImpl);
  let deleted = false;
  if (settingsIsObject(modelsRead.data.providers) && Object.prototype.hasOwnProperty.call(modelsRead.data.providers, id)) {
    const nextProviders = { ...modelsRead.data.providers };
    delete nextProviders[id];
    settingsAtomicWrite(modelsPath, { ...modelsRead.data, providers: nextProviders }, fsImpl);
    deleted = true;
  }
  if (Object.prototype.hasOwnProperty.call(authRead.data, id)) {
    const nextAuth = { ...authRead.data };
    delete nextAuth[id];
    settingsAtomicWrite(authPath, nextAuth, fsImpl);
    deleted = true;
  }
  return { ok: true, id, deleted };
}

function validateModelDefinitionInput(raw: any): any {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", "model 必须是对象");
  const id = safeConfigId(raw.id, "模型 ID", 160);
  const out: any = { id };
  if (typeof raw.name === "string" && raw.name.trim()) out.name = safeConfigId(raw.name, "模型名称", 160);
  if (typeof raw.api === "string" && raw.api.trim()) out.api = safeConfigId(raw.api, "模型 API", 80);
  if (typeof raw.baseUrl === "string" && raw.baseUrl.trim()) out.baseUrl = safeHttpUrl(raw.baseUrl, "模型 baseUrl");
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  if (raw.contextWindow !== undefined && raw.contextWindow !== null) {
    const cw = Number(raw.contextWindow);
    if (!Number.isSafeInteger(cw) || cw <= 0 || cw > 10_000_000) throw new RemoteError("bad_args", "contextWindow 必须是正整数");
    out.contextWindow = cw;
  }
  if (raw.maxTokens !== undefined && raw.maxTokens !== null) {
    const mt = Number(raw.maxTokens);
    if (!Number.isSafeInteger(mt) || mt <= 0 || mt > 2_000_000) throw new RemoteError("bad_args", "maxTokens 必须是正整数");
    out.maxTokens = mt;
  }
  if (Array.isArray(raw.input)) {
    const modalities = raw.input.filter((x: any) => x === "text" || x === "image");
    if (modalities.length) out.input = [...new Set(modalities)];
  }
  return out;
}

export function upsertProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_provider_model 需要对象参数");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const model = validateModelDefinitionInput(args.model);
  const originalId = typeof args.originalId === "string" && args.originalId.trim() ? safeConfigId(args.originalId, "原模型 ID", 160) : model.id;

  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];

  const idx = list.findIndex((m: any) => m && m.id === originalId);
  if (idx >= 0) {
    const rawM = settingsIsObject(args.model) ? args.model : {};
    const merged: any = { ...list[idx], ...model };
    if (Object.prototype.hasOwnProperty.call(rawM, "name") && !model.name) delete merged.name;
    if (Object.prototype.hasOwnProperty.call(rawM, "api") && !model.api) delete merged.api;
    if (Object.prototype.hasOwnProperty.call(rawM, "baseUrl") && !model.baseUrl) delete merged.baseUrl;
    if (Object.prototype.hasOwnProperty.call(rawM, "input") && !model.input) delete merged.input;
    if (Object.prototype.hasOwnProperty.call(rawM, "contextWindow") && (rawM.contextWindow === null || rawM.contextWindow === "")) {
      delete merged.contextWindow;
    }
    if (Object.prototype.hasOwnProperty.call(rawM, "maxTokens") && (rawM.maxTokens === null || rawM.maxTokens === "")) {
      delete merged.maxTokens;
    }
    list[idx] = merged;
  } else {
    list.push(model);
  }
  existingProvider.models = list;
  providers[provider] = existingProvider;
  modelsData.providers = providers;
  settingsAtomicWrite(modelsPath, modelsData, fsImpl);
  return { ok: true, provider, modelId: model.id };
}

export function upsertProviderModelsConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; added: number; existing: number; total: number } {
  if (!settingsIsObject(args) || !Array.isArray(args.models) || args.models.length === 0) {
    throw new RemoteError("bad_args", "upsert_provider_models 需要 provider 与非空 models 数组");
  }
  if (args.models.length > 200) throw new RemoteError("bad_args", "单次最多批量导入 200 个模型");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const incoming: any[] = [];
  const seenIds = new Set<string>();
  for (const rawM of args.models) {
    const validated = validateModelDefinitionInput(rawM);
    if (seenIds.has(validated.id)) continue;
    seenIds.add(validated.id);
    incoming.push(validated);
  }
  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const modelsData: any = { ...modelsRead.data };
  const providers: any = settingsIsObject(modelsData.providers) ? { ...modelsData.providers } : {};
  const existingProvider = settingsIsObject(providers[provider]) ? { ...providers[provider] } : {};
  const list: any[] = Array.isArray(existingProvider.models) ? existingProvider.models.map((m: any) => ({ ...m })) : [];
  const indexById = new Map<string, number>();
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] && typeof list[i].id === "string") indexById.set(list[i].id, i);
  }
  let added = 0;
  let existing = 0;
  for (const model of incoming) {
    const idx = indexById.get(model.id);
    if (idx !== undefined) {
      existing += 1;
      const cur: any = { ...list[idx] };
      if (!cur.name && model.name) cur.name = model.name;
      if (cur.contextWindow === undefined && model.contextWindow !== undefined) cur.contextWindow = model.contextWindow;
      if (cur.maxTokens === undefined && model.maxTokens !== undefined) cur.maxTokens = model.maxTokens;
      if (cur.reasoning === undefined && model.reasoning !== undefined) cur.reasoning = model.reasoning;
      if (!cur.input && model.input) cur.input = model.input;
      list[idx] = cur;
    } else {
      indexById.set(model.id, list.length);
      list.push(model);
      added += 1;
    }
  }
  existingProvider.models = list;
  providers[provider] = existingProvider;
  modelsData.providers = providers;
  settingsAtomicWrite(modelsPath, modelsData, fsImpl);
  return { ok: true, provider, added, existing, total: list.length };
}

export const BUILTIN_PROVIDER_DEFAULTS: Record<string, { baseUrl: string; api: string; envVars: string[] }> = {
  openai: { baseUrl: "https://api.openai.com/v1", api: "openai-completions", envVars: ["OPENAI_API_KEY"] },
  anthropic: { baseUrl: "https://api.anthropic.com", api: "anthropic-messages", envVars: ["ANTHROPIC_API_KEY"] },
  google: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", api: "google-generative-ai", envVars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"] },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", api: "openai-completions", envVars: ["DEEPSEEK_API_KEY"] },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", api: "openai-completions", envVars: ["OPENROUTER_API_KEY"] },
  groq: { baseUrl: "https://api.groq.com/openai/v1", api: "openai-completions", envVars: ["GROQ_API_KEY"] },
  xai: { baseUrl: "https://api.x.ai/v1", api: "openai-completions", envVars: ["XAI_API_KEY"] },
  mistral: { baseUrl: "https://api.mistral.ai/v1", api: "openai-completions", envVars: ["MISTRAL_API_KEY"] },
  together: { baseUrl: "https://api.together.xyz/v1", api: "openai-completions", envVars: ["TOGETHER_API_KEY"] },
  fireworks: { baseUrl: "https://api.fireworks.ai/inference/v1", api: "openai-completions", envVars: ["FIREWORKS_API_KEY"] },
  siliconflow: { baseUrl: "https://api.siliconflow.cn/v1", api: "openai-completions", envVars: ["SILICONFLOW_API_KEY"] },
  moonshot: { baseUrl: "https://api.moonshot.cn/v1", api: "openai-completions", envVars: ["MOONSHOT_API_KEY"] },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", envVars: [] },
};

const EXT_FETCH_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const EXT_FETCH_MODELS_MAX_ITEMS = 500;
const EXT_FETCH_MODELS_TIMEOUT_MS = 12000;

function resolveHostSecretValue(raw: any, env: any): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text || text.startsWith("!")) return "";
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    const val = env && env[text.slice(1)];
    return typeof val === "string" ? val.trim() : "";
  }
  return text;
}

function positiveSafeInt(value: any, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) return undefined;
  return value;
}

function parseFetchedProviderModels(payload: any, protocol: string): { models: any[]; totalFound: number; truncated: boolean } | null {
  let rawItems: any[] = [];
  if (Array.isArray(payload)) rawItems = payload;
  else if (settingsIsObject(payload)) {
    if (Array.isArray(payload.data)) rawItems = payload.data;
    else if (Array.isArray(payload.models)) rawItems = payload.models;
    else return null;
  } else {
    return null;
  }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      const id = item.trim().replace(/^models\//, "");
      if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id) || SETTINGS_FORBIDDEN_KEYS.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push({ id });
      continue;
    }
    if (!settingsIsObject(item)) continue;
    let rawId = typeof item.id === "string" && item.id.trim()
      ? item.id.trim()
      : typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item.model === "string" && item.model.trim()
          ? item.model.trim()
          : "";
    if (!rawId) continue;
    if (protocol === "google-generative-ai" || rawId.startsWith("models/")) {
      rawId = rawId.replace(/^models\//, "");
    }
    if (!rawId || rawId.length > 160 || /[\u0000-\u001f\u007f]/.test(rawId) || SETTINGS_FORBIDDEN_KEYS.has(rawId) || seen.has(rawId)) continue;
    seen.add(rawId);
    const entry: any = { id: rawId };
    const displayRaw = typeof item.display_name === "string" ? item.display_name
      : typeof item.displayName === "string" ? item.displayName
        : typeof item.name === "string" && item.name.trim() !== rawId && !item.name.startsWith("models/") ? item.name : "";
    const display = displayRaw.trim();
    if (display && display !== rawId && display.length <= 160 && !/[\u0000-\u001f\u007f]/.test(display)) {
      entry.name = display;
    }
    const cw = positiveSafeInt(
      item.context_window ?? item.context_length ?? item.contextWindow ?? item.inputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.context_length : undefined),
      10_000_000,
    );
    if (cw !== undefined) entry.contextWindow = cw;
    const mt = positiveSafeInt(
      item.max_output_tokens ?? item.max_tokens ?? item.maxTokens ?? item.outputTokenLimit ?? (settingsIsObject(item.top_provider) ? item.top_provider.max_completion_tokens : undefined),
      2_000_000,
    );
    if (mt !== undefined) entry.maxTokens = mt;
    if (typeof item.reasoning === "boolean") entry.reasoning = item.reasoning;
    else if (typeof item.thinking === "boolean") entry.reasoning = item.thinking;
    else if (settingsIsObject(item.capabilities) && typeof item.capabilities.reasoning === "boolean") entry.reasoning = item.capabilities.reasoning;
    const rawMods = Array.isArray(item.input) ? item.input
      : settingsIsObject(item.architecture) && Array.isArray(item.architecture.input_modalities) ? item.architecture.input_modalities
        : settingsIsObject(item.capabilities) && item.capabilities.vision === true ? ["text", "image"] : null;
    if (rawMods) {
      const mods = [...new Set(rawMods.filter((x: any) => x === "text" || x === "image"))];
      if (mods.length) entry.input = mods;
    }
    out.push(entry);
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  const totalFound = out.length;
  const truncated = totalFound > EXT_FETCH_MODELS_MAX_ITEMS;
  return { models: truncated ? out.slice(0, EXT_FETCH_MODELS_MAX_ITEMS) : out, totalFound, truncated };
}

async function readResponseTextCapped(res: any, maxBytes: number): Promise<string> {
  if (res && res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch {}
        throw new RemoteError("internal", "上游模型列表响应过大（超过 4 MB）");
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new RemoteError("internal", "上游模型列表响应过大（超过 4 MB）");
  }
  return text;
}

export async function fetchProviderModelsConfig(
  args: any,
  env: any = process.env,
  home: string = os.homedir(),
  fsImpl: any = fs,
  opts: { fetch?: any; timeoutMs?: number } = {},
): Promise<{ ok: true; provider: string; endpoint: string; protocol: string; models: any[]; totalFound: number; truncated: boolean; existingIds: string[] }> {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "fetch_provider_models 需要对象参数");
  const provider = safeConfigId(args.provider ?? args.id, "Provider ID", 120);
  const fetchImpl = opts.fetch || (globalThis as any).fetch;
  if (typeof fetchImpl !== "function") {
    throw new RemoteError("internal", "当前 Node 运行时不支持 fetch");
  }
  const modelsData = safeReadJsonObjectFile(modelsFilePath(env, home), "models.json", fsImpl).data;
  const authData = safeReadJsonObjectFile(authFilePath(env, home), "auth.json", fsImpl).data;
  const providersMap = settingsIsObject(modelsData.providers) ? modelsData.providers : {};
  const cfg = settingsIsObject(providersMap[provider]) ? providersMap[provider] : {};
  const authEntry = settingsIsObject(authData[provider]) ? authData[provider] : null;
  const builtin = BUILTIN_PROVIDER_DEFAULTS[provider.toLowerCase()] || null;

  const baseUrlRaw = typeof args.baseUrl === "string" && args.baseUrl.trim()
    ? args.baseUrl.trim()
    : typeof cfg.baseUrl === "string" && cfg.baseUrl.trim()
      ? cfg.baseUrl.trim()
      : builtin ? builtin.baseUrl : "";
  if (!baseUrlRaw) {
    throw new RemoteError("bad_args", "该供应商未配置接口地址（Base URL），请先配置接口地址后再拉取模型");
  }
  const baseUrl = safeHttpUrl(baseUrlRaw, "baseUrl").replace(/\/+$/, "");

  const apiRaw = typeof args.api === "string" && args.api.trim()
    ? args.api.trim()
    : typeof cfg.api === "string" && cfg.api.trim()
      ? cfg.api.trim()
      : builtin ? builtin.api : "";
  const protocol = apiRaw === "google-generative-ai" || (!apiRaw && /generativelanguage\.googleapis\.com/i.test(baseUrl))
    ? "google-generative-ai"
    : apiRaw === "anthropic-messages"
      ? "anthropic-messages"
      : "openai-compatible";

  let apiKey = "";
  if (typeof args.apiKey === "string" && args.apiKey.trim()) {
    apiKey = resolveHostSecretValue(args.apiKey, env);
  }
  if (!apiKey && typeof cfg.apiKey === "string" && cfg.apiKey.trim()) {
    apiKey = resolveHostSecretValue(cfg.apiKey, env);
  }
  if (!apiKey && authEntry) {
    if (authEntry.type === "api_key" && typeof authEntry.key === "string") apiKey = resolveHostSecretValue(authEntry.key, env);
    else if (authEntry.type === "oauth" && typeof authEntry.access === "string") apiKey = resolveHostSecretValue(authEntry.access, env);
  }
  if (!apiKey && builtin && Array.isArray(builtin.envVars)) {
    for (const envName of builtin.envVars) {
      if (env && typeof env[envName] === "string" && env[envName].trim()) {
        apiKey = env[envName].trim();
        break;
      }
    }
  }

  const useAuthHeader = typeof args.authHeader === "boolean"
    ? args.authHeader
    : typeof cfg.authHeader === "boolean"
      ? cfg.authHeader
      : true;

  const customHeaders: Record<string, string> = {};
  if (settingsIsObject(cfg.headers)) {
    for (const [k, v] of Object.entries(cfg.headers)) {
      if (SETTINGS_FORBIDDEN_KEYS.has(k) || typeof v !== "string") continue;
      const resolved = resolveHostSecretValue(v, env);
      if (resolved) customHeaders[k] = resolved;
    }
  }

  const candidates: Array<{ url: string; headers: Record<string, string>; protocol: string; retryOnAuthError?: boolean }> = [];
  if (protocol === "google-generative-ai") {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && !h["x-goog-api-key"]) h["x-goog-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1(beta)?(\/|$)/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1beta/models`, headers: h, protocol });
    }
  } else if (protocol === "anthropic-messages") {
    const hKey: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders };
    if (apiKey && !hKey["x-api-key"]) hKey["x-api-key"] = apiKey;
    const primary = /\/models$/i.test(baseUrl)
      ? baseUrl
      : /\/v1$/i.test(baseUrl)
        ? `${baseUrl}/models`
        : `${baseUrl}/v1/models`;
    candidates.push({ url: primary, headers: hKey, protocol });
    if (apiKey && useAuthHeader) {
      const hBearer: Record<string, string> = { Accept: "application/json", "anthropic-version": "2023-06-01", ...customHeaders, Authorization: `Bearer ${apiKey}` };
      candidates.push({ url: primary, headers: hBearer, protocol, retryOnAuthError: true });
    }
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/models`, headers: hKey, protocol });
    }
  } else {
    const h: Record<string, string> = { Accept: "application/json", ...customHeaders };
    if (apiKey && useAuthHeader && !h.Authorization && !h.authorization) {
      h.Authorization = `Bearer ${apiKey}`;
    }
    const primary = /\/models$/i.test(baseUrl) ? baseUrl : `${baseUrl}/models`;
    candidates.push({ url: primary, headers: h, protocol });
    if (!/\/v1$/i.test(baseUrl) && !/\/models$/i.test(baseUrl)) {
      candidates.push({ url: `${baseUrl}/v1/models`, headers: h, protocol });
    }
    try {
      const u = new URL(baseUrl);
      if (provider.toLowerCase() === "ollama" || u.port === "11434" || /^(127\.0\.0\.1|localhost|::1)$/i.test(u.hostname)) {
        candidates.push({ url: `${u.origin}/api/tags`, headers: { Accept: "application/json", ...customHeaders }, protocol: "ollama" });
      }
    } catch {}
  }

  let lastStatus = 0;
  let lastErrorMsg = "";
  let gotNonJson = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (cand.retryOnAuthError && lastStatus !== 401 && lastStatus !== 403) continue;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs || EXT_FETCH_MODELS_TIMEOUT_MS);
    let res: any;
    try {
      res = await fetchImpl(cand.url, { method: "GET", headers: cand.headers, signal: ac.signal });
    } catch (e: any) {
      clearTimeout(timer);
      const isAbort = e && (e.name === "AbortError" || e.code === "ABORT_ERR");
      lastErrorMsg = isAbort
        ? "请求供应商模型列表超时，请检查宿主机网络或接口地址"
        : "无法连接到供应商接口，请检查宿主机网络与 Base URL";
      continue;
    }
    try {
      lastStatus = Number(res.status) || 0;
      if (lastStatus === 404 || lastStatus === 405) {
        lastErrorMsg = `该供应商接口未提供模型列表端点（HTTP ${lastStatus}），请使用「添加模型」手动录入`;
        continue;
      }
      if (lastStatus === 401 || lastStatus === 403) {
        lastErrorMsg = `供应商鉴权失败（HTTP ${lastStatus}），请检查 API Key 或鉴权方式`;
        continue;
      }
      if (!res.ok) {
        lastErrorMsg = `供应商返回错误（HTTP ${lastStatus}），无法拉取模型列表`;
        break;
      }
      const text = await readResponseTextCapped(res, EXT_FETCH_MODELS_MAX_BYTES);
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        gotNonJson = true;
        lastErrorMsg = "供应商返回了非 JSON 响应，请检查 Base URL 是否指向 API 根路径";
        continue;
      }
      const parsed = parseFetchedProviderModels(json, cand.protocol);
      if (!parsed) {
        lastErrorMsg = "供应商返回了无法识别的模型列表结构";
        continue;
      }
      const existingIds = Array.isArray(cfg.models)
        ? cfg.models.filter((m: any) => settingsIsObject(m) && typeof m.id === "string").map((m: any) => String(m.id))
        : [];
      return {
        ok: true,
        provider,
        endpoint: redactSafeUrl(cand.url) || redactSafeUrl(baseUrl) || "",
        protocol: cand.protocol,
        models: parsed.models,
        totalFound: parsed.totalFound,
        truncated: parsed.truncated,
        existingIds,
      };
    } finally {
      clearTimeout(timer);
    }
  }
  if (lastStatus === 401 || lastStatus === 403) {
    throw new RemoteError("auth_failed", lastErrorMsg);
  }
  if (lastStatus === 404 || lastStatus === 405) {
    throw new RemoteError("unsupported", lastErrorMsg);
  }
  throw new RemoteError(gotNonJson ? "bad_args" : "internal", lastErrorMsg || "拉取供应商模型列表失败");
}

export function deleteProviderModelConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; provider: string; modelId: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_provider_model 需要对象参数");
  const provider = safeConfigId(args.provider, "Provider ID", 120);
  const modelId = safeConfigId(args.modelId, "模型 ID", 160);
  const modelsPath = modelsFilePath(env, home);
  const modelsRead = safeReadJsonObjectFile(modelsPath, "models.json", fsImpl);
  const providers = settingsIsObject(modelsRead.data.providers) ? modelsRead.data.providers : null;
  if (!providers || !settingsIsObject(providers[provider]) || !Array.isArray(providers[provider].models)) {
    return { ok: true, provider, modelId, deleted: false };
  }
  const before = providers[provider].models;
  const after = before.filter((m: any) => !m || m.id !== modelId);
  if (after.length === before.length) return { ok: true, provider, modelId, deleted: false };
  const nextProviders = { ...providers, [provider]: { ...providers[provider], models: after } };
  settingsAtomicWrite(modelsPath, { ...modelsRead.data, providers: nextProviders }, fsImpl);
  return { ok: true, provider, modelId, deleted: true };
}

function validateStringMap(raw: any, label: string): Record<string, string> {
  if (!settingsIsObject(raw)) throw new RemoteError("bad_args", label + " 必须是键值对对象");
  const keys = Object.keys(raw);
  if (keys.length > 64) throw new RemoteError("bad_args", label + " 键值过多");
  const out: Record<string, string> = {};
  for (const k of keys) {
    const key = safeConfigId(k, label + " 键名", 120);
    const val = raw[k];
    if (typeof val !== "string" || val.length > 2000 || /[\u0000-\u001f\u007f]/.test(val)) {
      throw new RemoteError("bad_args", label + " 值不合法");
    }
    out[key] = val;
  }
  return out;
}

export function mcpReadConfigList(env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): any[] {
  const mcpData = safeReadJsonObjectFile(mcpFilePath(env, home), "mcp.json", fsImpl).data;
  const servers = settingsIsObject(mcpData.mcpServers) ? mcpData.mcpServers : {};
  const list: any[] = [];
  for (const name of Object.keys(servers).sort()) {
    if (SETTINGS_FORBIDDEN_KEYS.has(name)) continue;
    const cfg = servers[name];
    if (!settingsIsObject(cfg)) continue;
    const transport = typeof cfg.transport === "string" && cfg.transport
      ? cfg.transport
      : typeof cfg.url === "string" && cfg.url
        ? "http"
        : "stdio";
    const row: any = {
      name,
      id: name,
      transport,
      enabled: cfg.enabled !== false,
      exposure: typeof cfg.exposure === "string" && cfg.exposure ? cfg.exposure : "codemode",
      source: "config",
      editable: true,
    };
    if (typeof cfg.command === "string" && cfg.command) row.command = cfg.command;
    if (Array.isArray(cfg.args)) row.args = cfg.args.filter((a: any) => typeof a === "string").slice(0, 64);
    const safeUrl = redactSafeUrl(cfg.url);
    if (safeUrl) {
      row.url = safeUrl;
      try {
        if (new URL(String(cfg.url)).search) row.hasUrlQuery = true;
      } catch {}
    }
    if (typeof cfg.description === "string" && cfg.description) row.description = cfg.description;
    if (typeof cfg.timeout === "number") row.timeout = cfg.timeout;
    if (settingsIsObject(cfg.env)) row.envKeys = Object.keys(cfg.env);
    if (settingsIsObject(cfg.headers)) row.headerKeys = Object.keys(cfg.headers);
    list.push(row);
  }
  return list;
}

export function upsertMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "upsert_mcp_server 需要对象参数");
  const name = safeConfigId(args.name, "MCP 名称", 120);
  const originalName = typeof args.originalName === "string" && args.originalName.trim()
    ? safeConfigId(args.originalName, "原 MCP 名称", 120)
    : name;
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  const root: any = { ...read.data };
  const servers: any = settingsIsObject(root.mcpServers) ? { ...root.mcpServers } : {};
  const existing = settingsIsObject(servers[originalName]) ? { ...servers[originalName] } : {};

  let transport = typeof args.transport === "string" ? args.transport.trim().toLowerCase() : "";
  if (!transport) transport = args.url ? "http" : args.command ? "stdio" : (existing.url ? "http" : "stdio");
  if (!MCP_VALID_TRANSPORTS.has(transport)) throw new RemoteError("bad_args", "MCP transport 只能是 stdio、http 或 sse");

  const nextEntry: any = { ...existing, transport };
  if (transport === "stdio") {
    const cmdRaw = Object.prototype.hasOwnProperty.call(args, "command") ? args.command : existing.command;
    if (typeof cmdRaw !== "string" || !cmdRaw.trim() || cmdRaw.trim().length > 500 || /[\u0000-\u001f\u007f]/.test(cmdRaw)) {
      throw new RemoteError("bad_args", "stdio 类型 MCP 需要合法 command");
    }
    nextEntry.command = cmdRaw.trim();
    if (Object.prototype.hasOwnProperty.call(args, "args")) {
      if (Array.isArray(args.args)) {
        nextEntry.args = args.args.slice(0, 64).map((a: any) => {
          if (typeof a !== "string" || a.length > 1000 || /[\u0000-\u001f\u007f]/.test(a)) {
            throw new RemoteError("bad_args", "MCP args 项不合法");
          }
          return a;
        });
      } else if (args.args == null) {
        delete nextEntry.args;
      } else {
        throw new RemoteError("bad_args", "MCP args 必须是字符串数组");
      }
    }
    delete nextEntry.url;
  } else {
    const urlRaw = Object.prototype.hasOwnProperty.call(args, "url") ? args.url : existing.url;
    nextEntry.url = safeHttpUrl(urlRaw, "MCP URL");
    delete nextEntry.command;
    delete nextEntry.args;
  }

  if (Object.prototype.hasOwnProperty.call(args, "enabled")) {
    if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled 必须是布尔值");
    nextEntry.enabled = args.enabled;
  } else if (nextEntry.enabled === undefined) {
    nextEntry.enabled = true;
  }
  if (Object.prototype.hasOwnProperty.call(args, "exposure")) {
    const exp = String(args.exposure || "").trim();
    if (exp) {
      if (!MCP_VALID_EXPOSURES.has(exp)) throw new RemoteError("bad_args", "exposure 不合法");
      nextEntry.exposure = exp;
    } else {
      delete nextEntry.exposure;
    }
  }
  if (Object.prototype.hasOwnProperty.call(args, "description")) {
    const desc = typeof args.description === "string" ? args.description.trim() : "";
    if (desc) nextEntry.description = desc.slice(0, 500);
    else delete nextEntry.description;
  }
  if (Object.prototype.hasOwnProperty.call(args, "timeout")) {
    if (args.timeout === null || args.timeout === "") delete nextEntry.timeout;
    else {
      const t = Number(args.timeout);
      if (!Number.isSafeInteger(t) || t < 100 || t > 600000) throw new RemoteError("bad_args", "timeout 需为 100~600000 整数");
      nextEntry.timeout = t;
    }
  }
  if (args.clearEnv === true) delete nextEntry.env;
  else if (Object.prototype.hasOwnProperty.call(args, "env") && args.env != null) {
    nextEntry.env = validateStringMap(args.env, "MCP env");
  }
  if (args.clearHeaders === true) delete nextEntry.headers;
  else if (Object.prototype.hasOwnProperty.call(args, "headers") && args.headers != null) {
    nextEntry.headers = validateStringMap(args.headers, "MCP headers");
  }

  if (originalName !== name) delete servers[originalName];
  servers[name] = nextEntry;
  root.mcpServers = servers;
  settingsAtomicWrite(mcpPath, root, fsImpl);
  return { ok: true, name };
}

export function toggleMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; enabled: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "toggle_mcp_server 需要对象参数");
  const name = safeConfigId(args.name, "MCP 名称", 120);
  if (typeof args.enabled !== "boolean") throw new RemoteError("bad_args", "enabled 必须是布尔值");
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  const servers = settingsIsObject(read.data.mcpServers) ? { ...read.data.mcpServers } : {};
  if (!settingsIsObject(servers[name])) {
    throw new RemoteError("not_found", "mcp.json 中不存在该 MCP 服务");
  }
  servers[name] = { ...servers[name], enabled: args.enabled };
  settingsAtomicWrite(mcpPath, { ...read.data, mcpServers: servers }, fsImpl);
  return { ok: true, name, enabled: args.enabled };
}

export function deleteMcpServerConfig(args: any, env: any = process.env, home: string = os.homedir(), fsImpl: any = fs): { ok: true; name: string; deleted: boolean } {
  if (!settingsIsObject(args)) throw new RemoteError("bad_args", "delete_mcp_server 需要对象参数");
  const name = safeConfigId(args.name, "MCP 名称", 120);
  const mcpPath = mcpFilePath(env, home);
  const read = safeReadJsonObjectFile(mcpPath, "mcp.json", fsImpl);
  if (!settingsIsObject(read.data.mcpServers) || !Object.prototype.hasOwnProperty.call(read.data.mcpServers, name)) {
    return { ok: true, name, deleted: false };
  }
  const servers = { ...read.data.mcpServers };
  delete servers[name];
  settingsAtomicWrite(mcpPath, { ...read.data, mcpServers: servers }, fsImpl);
  return { ok: true, name, deleted: true };
}

// ================ [source: extension/src/usage-scanner.ts] ================
/* ================================================================================================
 * P10「使用活动」聚合（usage.activity.v1）
 *
 * 数据源：本机 pi 会话日志 `PI_CODING_AGENT_DIR|~/.pi/agent` + `/sessions/<project>/<session>.jsonl`（一个会话一个文件）。
 * 只读、只上聚合计数：**不读/不传 cost，不带正文/标题/cwd**；relay 侧缓存聚合快照（见 p10-usage-data-plan.md）。
 * 增量缓存：`<agentDir>/usage-days.json`（按文件 mtime+size 命中；时区/版本变化全量重扫）。
 * 本扩展单文件安装 → 类型镜像 ui/src/pi/usage/types.ts，由 test/usage-contract.test.mjs 防漂移。
 * ============================================================================================== */

export const USAGE_ACTIVITY_VERSION = "usage.activity.v1";

export const USAGE_CACHE_VERSION = 1;

export const USAGE_DAYS_MAX = 400;

export const USAGE_MODELS_MAX = 8;

const USAGE_MODELS_WINDOW_DAYS = 30;

const USAGE_MAX_FILES = 5000;

const USAGE_MAX_FILE_BYTES = 256 * 1024 * 1024;

const USAGE_CACHE_MAX_BYTES = 2 * 1024 * 1024;

const USAGE_CACHE_MAX_FILES = 2000;

const USAGE_PARSE_YIELD_LINES = 3000;

type UsageTokensShape = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

type UsageMessagesShape = { user: number; assistant: number };

type UsageDayShape = { date: string; tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number };

type UsageModelSliceShape = { provider: string; model: string; tokens: number };

type UsagePeakShape = { date: string; value: number } | null;

type UsageTimezoneShape = { id: string; offsetMinutes: number };

type UsageContribution = {
  days: Record<string, { tokens: UsageTokensShape; messages: UsageMessagesShape; sessions: number }>;
  /** date -> modelKey -> tokens（只保留近 USAGE_DAYS_MAX 天，供 30 天分布合并） */
  models: Record<string, Record<string, number>>;
};

const usageNum = (v: any): number => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

const usageEmptyTokens = (): UsageTokensShape => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const usageEmptyMessages = (): UsageMessagesShape => ({ user: 0, assistant: 0 });

export const usageDayKeyOf = (ms: number): string => {
  const d = new Date(ms);
  if (!Number.isFinite(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export const usageTodayKey = (now = Date.now()): string => usageDayKeyOf(now);

export const usageAddDays = (dayKey: string, delta: number): string => {
  const [y, m, d] = dayKey.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d) + delta * 86_400_000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
};

/** 设备本地时区（IANA + 采样偏移；分天按本地时区） */
export function usageTimezone(): UsageTimezoneShape {
  let id = "local";
  try { id = Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; } catch {}
  return { id, offsetMinutes: -new Date().getTimezoneOffset() };
}

export function usageModelKey(provider: any, model: any): string {
  const p = typeof provider === "string" && provider.trim() ? provider.trim() : "unknown";
  const m = typeof model === "string" && model.trim() ? model.trim() : "unknown";
  return `${p}/${m}`;
}

function usageModelParts(key: string): UsageModelSliceShape {
  const i = key.indexOf("/");
  return i < 0 ? { provider: "unknown", model: key, tokens: 0 } : { provider: key.slice(0, i), model: key.slice(i + 1), tokens: 0 };
}

const usageYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type UsageContributionResult = { contribution: UsageContribution; errors: number; sessions: number; firstDay: string | null };

/**
 * 增量聚合器：逐行 push，不在内存里攒整份 rows/文件文本。
 * 口径：message.role=user/assistant 才计消息；assistant.usage 计 token；session header 计会话日；
 * 其他条目（system/toolResult/model_change/compaction/branchSummary/custom…）忽略。
 * usageContributionOfRows / usageContributionOfText / usageContributionOfFile 共用这一份实现。
 */
function usageAggregator(timezone: UsageTimezoneShape = usageTimezone()) {
  const contribution: UsageContribution = { days: {}, models: {} };
  let errors = 0;
  let sessions = 0;
  let firstDay: string | null = null;
  const ensureDay = (day: string) => {
    if (!contribution.days[day]) contribution.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 };
    if (!contribution.models[day]) contribution.models[day] = {};
    return contribution.days[day];
  };
  const addSession = (day: string) => {
    if (!day) return;
    sessions += 1;
    if (!firstDay || day < firstDay) firstDay = day;
    ensureDay(day).sessions += 1;
  };
  const push = (row: any): void => {
    if (!row || typeof row !== "object") { errors += 1; return; }
    if (row.type === "session") {
      const ts = Date.parse(typeof row.timestamp === "string" ? row.timestamp : "");
      const day = Number.isFinite(ts) ? usageDayKeyOf(ts) : "";
      if (day) addSession(day);
      return;
    }
    if (row.type !== "message") return;
    const m = (row as any).message;
    if (!m || typeof m !== "object") return;
    const role = m.role;
    if (role !== "user" && role !== "assistant") return;
    const tsRaw = typeof m.timestamp === "number" ? m.timestamp : (typeof m.timestamp === "string" ? Date.parse(m.timestamp) : Date.parse(typeof (row as any).timestamp === "string" ? (row as any).timestamp : ""));
    if (!Number.isFinite(tsRaw)) { errors += 1; return; }
    const day = usageDayKeyOf(tsRaw);
    if (!day) { errors += 1; return; }
    const bucket = ensureDay(day);
    if (!firstDay || day < firstDay) firstDay = day;
    if (role === "user") { bucket.messages.user += 1; return; }
    bucket.messages.assistant += 1;
    const u = m.usage && typeof m.usage === "object" ? m.usage : null;
    if (!u) return;
    const input = usageNum(u.input);
    const output = usageNum(u.output);
    const cacheRead = usageNum(u.cacheRead);
    const cacheWrite = usageNum(u.cacheWrite);
    const total = usageNum(u.totalTokens) || input + output + cacheRead + cacheWrite;
    bucket.tokens.total += total;
    bucket.tokens.input += input;
    bucket.tokens.output += output;
    bucket.tokens.cacheRead += cacheRead;
    bucket.tokens.cacheWrite += cacheWrite;
    if (total > 0) {
      const key = usageModelKey(m.provider, m.model);
      contribution.models[day][key] = (contribution.models[day][key] || 0) + total;
    }
  };
  const finish = (): UsageContributionResult => {
    // 没有 session header 的旧文件：首个消息日补记一个会话，保证"一个文件 = 一个会话"口径
    if (sessions === 0) {
      const first = Object.keys(contribution.days).sort()[0];
      if (first) addSession(first);
    }
    return { contribution, errors, sessions, firstDay };
  };
  return { push, finish };
}

/** 解析单个会话 jsonl 文本的聚合贡献（测试直调；内部按行喂增量聚合器）。 */
export function usageContributionOfRows(rows: readonly any[], timezone: UsageTimezoneShape = usageTimezone()): UsageContributionResult {
  const agg = usageAggregator(timezone);
  for (const row of rows) agg.push(row);
  return agg.finish();
}

/** 文本入口：行为与 usageContributionOfRows 完全一致；每解析若干行让出一次事件循环。 */
export async function usageContributionOfText(text: string, timezone: UsageTimezoneShape = usageTimezone()): Promise<UsageContributionResult> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try { agg.push(JSON.parse(line)); } catch { errors += 1; }
    if (i > 0 && i % USAGE_PARSE_YIELD_LINES === 0) await usageYield();
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

/** 文件入口（usage 扫描用）：按块流式切行并增量聚合，不再把整份会话文件读成 string + rows。
 *  逐行语义与 usageContributionOfText 一致（含空行跳过、\r 原样交给 JSON.parse、末行无换行照常解析）。 */
async function usageContributionOfFile(file: string, timezone: UsageTimezoneShape = usageTimezone()): Promise<UsageContributionResult> {
  const agg = usageAggregator(timezone);
  let errors = 0;
  let lines = 0;
  let pending = "";
  const feed = (line: string): void => {
    if (!line) return;
    try { agg.push(JSON.parse(line)); } catch { errors += 1; }
  };
  const stream = fs.createReadStream(file);
  const decoder = new StringDecoder("utf8");
  try {
    for await (const chunk of stream) {
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (nl < 0) { pending += rest; break; }
        feed(pending + rest.slice(0, nl));
        pending = "";
        rest = rest.slice(nl + 1);
        lines += 1;
        if (lines % USAGE_PARSE_YIELD_LINES === 0) await usageYield();
      }
    }
    // 文件末尾：解码器残余 + 没有换行收尾的最后一行
    pending += decoder.end();
    feed(pending);
  } finally {
    try { stream.destroy(); } catch {}
  }
  const parsed = agg.finish();
  return { ...parsed, errors: parsed.errors + errors };
}

const usageMergeContribution = (into: UsageContribution, from: UsageContribution): void => {
  for (const [day, bucket] of Object.entries(from.days)) {
    const target = into.days[day] || (into.days[day] = { tokens: usageEmptyTokens(), messages: usageEmptyMessages(), sessions: 0 });
    target.sessions += bucket.sessions;
    for (const k of ["total", "input", "output", "cacheRead", "cacheWrite"] as const) target.tokens[k] += bucket.tokens[k];
    target.messages.user += bucket.messages.user;
    target.messages.assistant += bucket.messages.assistant;
  }
  for (const [day, models] of Object.entries(from.models)) {
    const target = into.models[day] || (into.models[day] = {});
    for (const [key, tokens] of Object.entries(models)) target[key] = (target[key] || 0) + tokens;
  }
};

/** 会话根目录（与 pi 本体一致：PI_CODING_AGENT_DIR 可覆盖） */
export function usageSessionsRoot(env: any = process.env): string {
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "sessions");
}

export function usageCachePath(env: any = process.env): string {
  const agentDir = String((env && env.PI_CODING_AGENT_DIR) || "").trim() || path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "usage-days.json");
}

function usageWalkJsonl(root: string, maxFiles: number): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  let truncated = false;
  // 只有真的还有下一个 .jsonl 没装下才标 truncated：旧实现在文件数达到上限后，
  // 只要同目录还剩任意条目（日志/子目录等非 jsonl）就误标「遍历超限」。
  const walk = (dir: string): boolean => {
    let entries: any[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(p)) return true;
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (files.length >= maxFiles) { truncated = true; return true; }
        files.push(p);
      }
    }
    return false;
  };
  walk(root);
  return { files, truncated };
}

type UsageCacheFileShape = {
  v: number;
  generatedAt: number;
  timezone: UsageTimezoneShape;
  files: Record<string, { mtimeMs: number; size: number; days: UsageContribution["days"]; models: UsageContribution["models"] }>;
};

function usageReadCache(cachePath: string, timezone: UsageTimezoneShape): UsageCacheFileShape | null {
  try {
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    if (!raw || raw.v !== USAGE_CACHE_VERSION) return null;
    if (!raw.timezone || raw.timezone.id !== timezone.id || Number(raw.timezone.offsetMinutes) !== timezone.offsetMinutes) return null;
    if (!raw.files || typeof raw.files !== "object") return null;
    if (Object.keys(raw.files).length > USAGE_CACHE_MAX_FILES) return null;
    return raw as UsageCacheFileShape;
  } catch { return null; }
}

function usageWriteCache(cachePath: string, cache: UsageCacheFileShape): void {
  try {
    const json = JSON.stringify(cache);
    if (Buffer.byteLength(json, "utf8") > USAGE_CACHE_MAX_BYTES) {
      // 太大就只留 fingerprint（下次全量重扫），避免缓存无限膨胀
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const slim = { v: USAGE_CACHE_VERSION, generatedAt: cache.generatedAt, timezone: cache.timezone, files: {} as any };
      const tmp = `${cachePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(slim), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, cachePath);
      return;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch (e: any) { try { log("usage 缓存写入失败（忽略）:", e?.message); } catch {} }
}

/**
 * 某本地日是否「活跃」：有任意活动（会话 / 用户消息 / assistant 回复）。
 * 口径必须与 summary.totals.activeDays、streak 完全一致——真实数据里会话 header 只落在开始日，
 * 后续几天"只有消息、没有新会话"也是活跃日；只按 sessions>0 会把连续 streak 切断（R9 bug）。
 */
function usageDayIsActive(bucket: { sessions: number; messages: { user: number; assistant: number } }): boolean {
  return bucket.sessions > 0 || bucket.messages.user > 0 || bucket.messages.assistant > 0;
}

/** 由合并后的日数据生成快照（近 30 天 totals + 全期 streak/峰值 + 近 30 天模型分布） */
export function usageSnapshotFromContributions(
  merged: UsageContribution,
  meta: { files: number; parsedFiles: number; cacheHitFiles: number; skippedFiles: number; errors: number; truncated: boolean; scanMs: number; cacheHit: boolean; generatedFrom: "incremental" | "full"; timezone: UsageTimezoneShape; deviceId?: string; now: number; daysCapped?: boolean },
): any {
  const allDates = Object.keys(merged.days).sort();
  let truncated = meta.truncated;
  let dates = allDates;
  if (dates.length > USAGE_DAYS_MAX) { dates = dates.slice(dates.length - USAGE_DAYS_MAX); truncated = true; }
  const today = usageTodayKey(meta.now);
  const windowStart = usageAddDays(today, -(USAGE_MODELS_WINDOW_DAYS - 1));
  const days: UsageDayShape[] = [];
  const totals = { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 };
  let allTimeActive = 0;
  const modelsWindow: Record<string, number> = {};
  for (const date of dates) {
    const bucket = merged.days[date];
    days.push({ date, tokens: { ...bucket.tokens }, messages: { ...bucket.messages }, sessions: bucket.sessions });
    if (date >= windowStart) {
      totals.tokens += bucket.tokens.total;
      totals.messagesUser += bucket.messages.user;
      totals.messagesAssistant += bucket.messages.assistant;
      totals.sessions += bucket.sessions;
      if (usageDayIsActive(bucket)) totals.activeDays += 1;
      for (const [key, tokens] of Object.entries(merged.models[date] || {})) modelsWindow[key] = (modelsWindow[key] || 0) + tokens;
    }
    if (bucket.sessions > 0) allTimeActive += 1;
  }
  // streak：全期最长；current 以今天（无今天数据则昨天）为准往回数
  const activeSet = new Set(dates.filter((d) => usageDayIsActive(merged.days[d])));
  let longest = 0, run = 0, prev = "";
  for (const date of [...activeSet].sort()) {
    run = prev && usageAddDays(prev, 1) === date ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = date;
  }
  let current = 0;
  let cursor = activeSet.has(today) ? today : usageAddDays(today, -1);
  while (activeSet.has(cursor)) { current += 1; cursor = usageAddDays(cursor, -1); }
  // peaks（快照覆盖窗口内）：tokens = 单日 totalTokens 峰；messages = 单日 **user 消息数**峰（不叠加 assistant）
  let peakTokens: UsagePeakShape = null, peakMessages: UsagePeakShape = null;
  for (const day of days) {
    if (!peakTokens || day.tokens.total > peakTokens.value) peakTokens = { date: day.date, value: day.tokens.total };
    if (!peakMessages || day.messages.user > peakMessages.value) peakMessages = { date: day.date, value: day.messages.user };
  }
  const models: UsageModelSliceShape[] = Object.entries(modelsWindow)
    .map(([key, tokens]) => ({ ...usageModelParts(key), tokens }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
    .slice(0, USAGE_MODELS_MAX);
  const snapshot = {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: meta.now,
    ...(meta.deviceId ? { deviceId: meta.deviceId } : null),
    timezone: meta.timezone,
    range: { firstDay: dates.length ? dates[0] : null, lastDay: dates.length ? dates[dates.length - 1] : null, days: days.length },
    days,
    summary: {
      totals,
      streaks: { current, longest },
      peaks: { tokens: peakTokens, messages: peakMessages },
      models,
      modelsWindowDays: USAGE_MODELS_WINDOW_DAYS,
    },
    coverage: {
      files: meta.files, parsedFiles: meta.parsedFiles, cacheHitFiles: meta.cacheHitFiles, skippedFiles: meta.skippedFiles,
      truncated, errors: meta.errors, scanMs: meta.scanMs, source: "pi-sessions",
    },
    cache: { hit: meta.cacheHit, generatedFrom: meta.generatedFrom },
  };
  return snapshot;
}

/**
 * 扫描 + 聚合（extension 收到 usage_refresh 时调用；也可被测试直接调用）。
 * @returns snapshot（usage.activity.v1）与诊断信息；永不抛出（出错回空快照 + errors 计数）。
 */
export async function usageScanSnapshot(options: any = {}): Promise<any> {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  const root = String(options.sessionRoot || usageSessionsRoot());
  const cachePath = String(options.cachePath || usageCachePath());
  const maxFiles = Number(options.maxFiles) || USAGE_MAX_FILES;
  const maxFileBytes = Number(options.maxFileBytes) || USAGE_MAX_FILE_BYTES;
  const useCache = options.useCache !== false;
  const started = Date.now();
  const merged: UsageContribution = { days: {}, models: {} };
  const filesMeta: Record<string, any> = {};
  let files = 0, parsedFiles = 0, cacheHitFiles = 0, skippedFiles = 0, errors = 0, truncated = false;
  try {
    const walk = usageWalkJsonl(root, maxFiles);
    truncated = walk.truncated;
    files = walk.files.length;
    const cache = useCache ? usageReadCache(cachePath, timezone) : null;
    const cacheHit = !!cache;
    for (const file of walk.files) {
      const rel = path.relative(root, file);
      let st: any;
      try { st = fs.statSync(file); } catch { skippedFiles += 1; continue; }
      if (!st.isFile()) continue;
      // 超过单文件上限仍跳过（避免一次刷新被超大文件拖死），但必须让 coverage.truncated 诚实：
      // 旧实现只 +skippedFiles、truncated 仍为 false，等于把整份会话静默漏掉。
      if (st.size > maxFileBytes) { skippedFiles += 1; truncated = true; continue; }
      const cached = cache && cache.files[rel];
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        cacheHitFiles += 1;
        usageMergeContribution(merged, { days: cached.days, models: cached.models });
        filesMeta[rel] = { mtimeMs: st.mtimeMs, size: st.size, days: cached.days, models: cached.models };
        continue;
      }
      parsedFiles += 1;
      let parsed: any;
      try {
        // 流式解析：大文件不再先 readFileSync 成整份 string 再 split/rows（低-1 内存尖峰）。
        parsed = await usageContributionOfFile(file, timezone);
      } catch { skippedFiles += 1; continue; }
      errors += parsed.errors;
      usageMergeContribution(merged, parsed.contribution);
      filesMeta[rel] = { mtimeMs: st.mtimeMs, size: st.size, days: parsed.contribution.days, models: parsed.contribution.models };
    }
    if (useCache) {
      usageWriteCache(cachePath, { v: USAGE_CACHE_VERSION, generatedAt: now, timezone, files: filesMeta });
    }
    const snapshot = usageSnapshotFromContributions(merged, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated,
      scanMs: Date.now() - started, cacheHit, generatedFrom: cacheHit ? "incremental" : "full",
      timezone, deviceId: options.deviceId, now,
    });
    return { snapshot, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors, truncated, scanMs: Date.now() - started, cacheHit } };
  } catch (e: any) {
    try { log("usage 扫描失败（回空快照）:", e?.message); } catch {}
    const empty = usageSnapshotFromContributions({ days: {}, models: {} }, {
      files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated,
      scanMs: Date.now() - started, cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
    });
    return { snapshot: empty, diagnostics: { files, parsedFiles, cacheHitFiles, skippedFiles, errors: errors + 1, truncated, scanMs: Date.now() - started, cacheHit: false } };
  }
}

/** 空快照（与 shared 的 piUsageEmptySnapshot 同形状；relay 降级/无数据用） */
export function usageEmptySnapshot(options: any = {}): any {
  const now = Number(options.now) || Date.now();
  const timezone = options.timezone || usageTimezone();
  return usageSnapshotFromContributions({ days: {}, models: {} }, {
    files: 0, parsedFiles: 0, cacheHitFiles: 0, skippedFiles: 0, errors: 0, truncated: false, scanMs: 0,
    cacheHit: false, generatedFrom: "full", timezone, deviceId: options.deviceId, now,
  });
}

// ================ [source: extension/src/pty-shell.ts] ================
export interface ActiveShellState {
  id: string;
  roomId: string;
  shell: string;
  cwd: string;
  pty: boolean;
  detachedGroup: boolean;
  encrypted: boolean;
  cols: number;
  rows: number;
  proc: any;
  buffer: string;
  outputSeq: number;
  closed: boolean;
  coalesceText: string;
  coalesceTimer: any;
  flush: () => void;
}

export const SHELL_BUFFER_MAX = 64 * 1024;
export const SHELL_INPUT_MAX_CHARS = 65536;

export const PY_PTY_SCRIPT = [
  "import os, sys, pty, fcntl, termios, struct, select, signal, time, subprocess",
  "cols = max(10, min(500, int(sys.argv[1])))",
  "rows = max(4, min(200, int(sys.argv[2])))",
  "shell = sys.argv[3]",
  "args = sys.argv[4:]",
  "master, slave = pty.openpty()",
  'fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))',
  "pid = os.fork()",
  "if pid == 0:",
  "    try:",
  "        os.close(master)",
  "        try:",
  "            os.close(3)",
  "        except OSError:",
  "            pass",
  "        os.setsid()",
  "        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)",
  "        os.dup2(slave, 0)",
  "        os.dup2(slave, 1)",
  "        os.dup2(slave, 2)",
  "        if slave > 2:",
  "            os.close(slave)",
  "        os.execvp(shell, [shell] + args)",
  "    except Exception:",
  "        os._exit(127)",
  "os.close(slave)",
  "try:",
  "    fl = fcntl.fcntl(master, fcntl.F_GETFL)",
  "    fcntl.fcntl(master, fcntl.F_SETFL, fl | os.O_NONBLOCK)",
  "except OSError:",
  "    pass",
  "stop_requested = False",
  "def on_term(signum, frame):",
  "    global stop_requested",
  "    stop_requested = True",
  "signal.signal(signal.SIGTERM, on_term)",
  "signal.signal(signal.SIGHUP, on_term)",
  "ctl_open = True",
  "try:",
  "    os.fstat(3)",
  "except OSError:",
  "    ctl_open = False",
  "stdin_open = True",
  'ctl_buf = b""',
  "master_out_buf = bytearray()",
  "MAX_MASTER_OUT = 65536",
  "def write_all(fd, data):",
  "    view = memoryview(data)",
  "    while len(view) > 0:",
  "        try:",
  "            n = os.write(fd, view)",
  "            if n <= 0:",
  "                break",
  "            view = view[n:]",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            break",
  "def drain_master_out():",
  "    while master_out_buf:",
  "        try:",
  "            n = os.write(master, master_out_buf)",
  "            if n <= 0:",
  "                break",
  "            del master_out_buf[:n]",
  "        except BlockingIOError:",
  "            break",
  "        except InterruptedError:",
  "            continue",
  "        except OSError:",
  "            return False",
  "    return True",
  "def apply_resize(line):",
  "    parts = line.strip().split()",
  "    if len(parts) == 2:",
  "        try:",
  "            c = max(10, min(500, int(parts[0])))",
  "            r = max(4, min(200, int(parts[1])))",
  '            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
  "            os.killpg(pid, signal.SIGWINCH)",
  "        except Exception:",
  "            pass",
  "while not stop_requested:",
  "    watch = [master]",
  "    if stdin_open and len(master_out_buf) < MAX_MASTER_OUT:",
  "        watch.append(0)",
  "    if ctl_open:",
  "        watch.append(3)",
  "    wlist = [master] if master_out_buf else []",
  "    try:",
  "        rlist, ready_w, _ = select.select(watch, wlist, [], 0.25)",
  "    except InterruptedError:",
  "        continue",
  "    if stop_requested:",
  "        break",
  "    if master in rlist:",
  "        try:",
  "            data = os.read(master, 8192)",
  "        except BlockingIOError:",
  "            data = None",
  "        except OSError:",
  "            break",
  "        if data is not None:",
  "            if not data:",
  "                break",
  "            write_all(1, data)",
  "    if master in ready_w:",
  "        if not drain_master_out():",
  "            break",
  "    if 0 in rlist:",
  "        try:",
  "            data = os.read(0, 4096)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            stdin_open = False",
  "            break",
  "        master_out_buf.extend(data)",
  "        if not drain_master_out():",
  "            break",
  "    if ctl_open and 3 in rlist:",
  "        try:",
  "            data = os.read(3, 1024)",
  "        except OSError:",
  '            data = b""',
  "        if not data:",
  "            ctl_open = False",
  "        else:",
  "            ctl_buf += data",
  '            while b"\\n" in ctl_buf:',
  '                line, ctl_buf = ctl_buf.split(b"\\n", 1)',
  '                apply_resize(line.decode("ascii", "ignore"))',
  "def collect_tree(root_pid):",
  "    pids = set()",
  "    pgids = {root_pid}",
  "    try:",
  "        fg = os.tcgetpgrp(master)",
  "        if fg > 0:",
  "            pgids.add(fg)",
  "    except OSError:",
  "        pass",
  "    try:",
  '        out = subprocess.check_output(["ps", "-ax", "-o", "pid=,ppid=,pgid="], stderr=subprocess.DEVNULL, timeout=1).decode("ascii", "ignore")',
  "        children = {}",
  "        pgid_of = {}",
  "        for raw in out.splitlines():",
  "            parts = raw.split()",
  "            if len(parts) != 3:",
  "                continue",
  "            try:",
  "                p, pp, pg = int(parts[0]), int(parts[1]), int(parts[2])",
  "            except ValueError:",
  "                continue",
  "            children.setdefault(pp, []).append(p)",
  "            pgid_of[p] = pg",
  "        stack = [root_pid]",
  "        seen = {root_pid}",
  "        while stack:",
  "            cur = stack.pop()",
  "            for ch in children.get(cur, ()):",
  "                if ch not in seen:",
  "                    seen.add(ch)",
  "                    pids.add(ch)",
  "                    pg = pgid_of.get(ch)",
  "                    if pg and pg > 0:",
  "                        pgids.add(pg)",
  "                    stack.append(ch)",
  "    except Exception:",
  "        pass",
  "    return pids, pgids",
  "tracked_pids = set()",
  "tracked_pgids = {pid}",
  "def kill_tree(sig):",
  "    for pg in list(tracked_pgids):",
  "        try:",
  "            os.killpg(pg, sig)",
  "        except OSError:",
  "            pass",
  "    for p in list(tracked_pids):",
  "        try:",
  "            os.kill(p, sig)",
  "        except OSError:",
  "            pass",
  "if stop_requested or not stdin_open:",
  "    tracked_pids, tracked_pgids = collect_tree(pid)",
  "try:",
  "    os.close(master)",
  "except OSError:",
  "    pass",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGHUP)",
  "    kill_tree(signal.SIGTERM)",
  "exit_code = 0",
  "deadline = time.monotonic() + 1.0",
  "while True:",
  "    try:",
  "        wpid, status = os.waitpid(pid, os.WNOHANG)",
  "    except ChildProcessError:",
  "        break",
  "    if wpid == pid:",
  "        if os.WIFEXITED(status):",
  "            exit_code = os.WEXITSTATUS(status)",
  "        elif os.WIFSIGNALED(status):",
  "            exit_code = 128 + os.WTERMSIG(status)",
  "        break",
  "    if time.monotonic() >= deadline:",
  "        kill_tree(signal.SIGKILL)",
  "        try:",
  "            _, status = os.waitpid(pid, 0)",
  "            if os.WIFEXITED(status):",
  "                exit_code = os.WEXITSTATUS(status)",
  "            elif os.WIFSIGNALED(status):",
  "                exit_code = 128 + os.WTERMSIG(status)",
  "        except ChildProcessError:",
  "            pass",
  "        break",
  "    time.sleep(0.02)",
  "if stop_requested or not stdin_open:",
  "    kill_tree(signal.SIGKILL)",
  "sys.exit(exit_code)",
].join("\n");

export function resolveInteractiveShell(platform: string = process.platform, env: Record<string, any> = process.env): string {
  if (platform === "win32") return "powershell.exe";
  const candidates = [
    env.SHELL ? String(env.SHELL).trim() : "",
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "/bin/sh";
}

export function buildShellEnv(sourceEnv: Record<string, any> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (v === undefined) continue;
    if (
      k === "PI_REMOTE_TOKEN" ||
      k === "PI_REMOTE_DEVICE_TOKEN" ||
      k === "PI_REMOTE_VIEWER_TOKEN" ||
      k === "PI_REMOTE_ADMIN_TOKEN" ||
      k === "PI_REMOTE_LOCAL_TOKEN" ||
      k === "PI_REMOTE_PI_ENV_FILE" ||
      k === "PI_REMOTE_DEVICE_KEY_FILE" ||
      k === "PI_REMOTE_NOTIFY_WEBHOOK_URL"
    ) {
      continue;
    }
    env[k] = String(v);
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "Pi-Remote";
  if (!env.LANG) env.LANG = "en_US.UTF-8";
  return env;
}

export function clampShellSize(raw: any, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/** ================= Interactive Shell (PTY + E2EE enc:1) ================= */
export function bridgeHasPythonPty(bridge: any): boolean {
  if (bridge.platform === "win32") return false;
  if (bridge._pyPtyAvailable !== null) return bridge._pyPtyAvailable;
  try {
    const r = spawnSync("python3", ["-c", "import pty, termios, fcntl, select, struct"], {
      stdio: "ignore",
      timeout: 2000,
      windowsHide: true,
    });
    bridge._pyPtyAvailable = r.status === 0;
  } catch {
    bridge._pyPtyAvailable = false;
  }
  return bridge._pyPtyAvailable;
}

export function bridgeResolveInteractiveShell(bridge: any): string {
  return resolveInteractiveShell(bridge.platform, process.env);
}

export function bridgeBuildShellEnv(_bridge: any): Record<string, string> {
  return buildShellEnv(process.env);
}

export function bridgeClampShellSize(_bridge: any, raw: any, min: number, max: number, fallback: number): number {
  return clampShellSize(raw, min, max, fallback);
}

export function bridgeResizeShellProc(_bridge: any, shellState: ActiveShellState, cols: number, rows: number) {
  shellState.cols = cols;
  shellState.rows = rows;
  if (!shellState.pty || shellState.closed) return;
  try {
    const ctl = shellState.proc && shellState.proc.stdio && shellState.proc.stdio[3];
    if (ctl && !ctl.destroyed && ctl.writable) ctl.write(`${cols} ${rows}\n`);
  } catch {}
}

export function bridgeCloseActiveShell(bridge: any, reason = "closed") {
  const s = bridge.activeShell;
  if (!s) return;
  bridge.activeShell = null;
  s.closed = true;
  if (s.coalesceTimer) {
    clearTimeout(s.coalesceTimer);
    s.coalesceTimer = null;
  }
  s.coalesceText = "";
  try {
    const ctl = s.proc && s.proc.stdio && s.proc.stdio[3];
    if (ctl && !ctl.destroyed) ctl.end();
  } catch {}
  try {
    if (s.proc && s.proc.stdin && !s.proc.stdin.destroyed) s.proc.stdin.end();
  } catch {}
  const killProc = (sig: NodeJS.Signals) => {
    if (!s.proc) return;
    if (bridge.platform === "win32" && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        spawnSync("taskkill", ["/PID", String(s.proc.pid), "/T", "/F"], {
          stdio: "ignore",
          timeout: 5000,
          windowsHide: true,
        });
      } catch {}
    }
    if (s.detachedGroup && Number.isInteger(s.proc.pid) && s.proc.pid > 0) {
      try {
        process.kill(-s.proc.pid, sig);
        return;
      } catch {}
    }
    try {
      if (typeof s.proc.kill === "function") s.proc.kill(sig);
    } catch {}
  };
  try {
    killProc("SIGTERM");
    const killer = setTimeout(() => {
      killProc("SIGKILL");
    }, 1500);
    if (typeof killer.unref === "function") killer.unref();
    if (s.proc && typeof s.proc.once === "function") {
      s.proc.once("close", () => clearTimeout(killer));
    }
  } catch {}
  log("关闭交互终端:", s.id, reason);
}

export function bridgeCmdShellOpen(bridge: any, args: any) {
  if (!bridge.roomId) throw new RemoteError("not_ready", "No active session room");
  if (process.env.PI_REMOTE_DISABLE_SHELL === "1") {
    throw new RemoteError("unsupported", "Interactive shell is disabled on this host");
  }
  const roomEncrypted = bridge.isRoomEncrypted(bridge.roomId);
  let enc: any = null;
  if (roomEncrypted) {
    enc = bridge.encEntry(bridge.roomId);
    if (!enc || args?.enc !== 1) {
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
  }
  const cols = bridge.clampShellSize(args?.cols, 10, 500, 80);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, 24);
  const reset = !!args?.reset;
  const existing = bridge.activeShell;
  if (!reset && existing && !existing.closed && existing.roomId === bridge.roomId && !!existing.encrypted === roomEncrypted) {
    existing.flush();
    if (existing.cols !== cols || existing.rows !== rows) bridge.resizeShellProc(existing, cols, rows);
    if (roomEncrypted && enc) {
      return {
        shellId: existing.id,
        pty: existing.pty,
        shell: existing.shell,
        cwd: existing.cwd,
        cols: existing.cols,
        rows: existing.rows,
        buffer: "",
        enc: 1,
        bufferEnc: existing.buffer ? encryptTextCt(enc.rck, existing.buffer) : "",
        seq: existing.outputSeq,
        reused: true,
      };
    }
    return {
      shellId: existing.id,
      pty: existing.pty,
      shell: existing.shell,
      cwd: existing.cwd,
      cols: existing.cols,
      rows: existing.rows,
      buffer: existing.buffer,
      seq: existing.outputSeq,
      reused: true,
    };
  }
  bridge.closeActiveShell(reset ? "reset" : "replaced");

  const shell = bridge.resolveInteractiveShell();
  const cwd = (bridge.cwd && fs.existsSync(bridge.cwd) ? bridge.cwd : process.cwd());
  const env = bridge.buildShellEnv();
  const ptySupported = bridge.hasPythonPty();
  const detachedGroup = !ptySupported && bridge.platform !== "win32";
  const shellId = `sh_${crypto.randomBytes(6).toString("hex")}`;

  let proc: any;
  if (ptySupported) {
    proc = spawn("python3", ["-u", "-c", PY_PTY_SCRIPT, String(cols), String(rows), shell, "-i"], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
  } else if (bridge.platform === "win32") {
    proc = spawn(shell, ["-NoLogo"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  } else {
    proc = spawn(shell, ["-i"], { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
  }

  const state: ActiveShellState = {
    id: shellId,
    roomId: bridge.roomId,
    shell,
    cwd,
    pty: ptySupported,
    detachedGroup,
    encrypted: roomEncrypted,
    cols,
    rows,
    proc,
    buffer: "",
    outputSeq: 0,
    closed: false,
    coalesceText: "",
    coalesceTimer: null,
    flush: () => {},
  };
  bridge.activeShell = state;

  const flush = () => {
    if (state.coalesceTimer) {
      clearTimeout(state.coalesceTimer);
      state.coalesceTimer = null;
    }
    if (!state.coalesceText) return;
    const chunk = state.coalesceText;
    state.coalesceText = "";
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (state.encrypted || curRoomEnc) {
      if (!state.encrypted) {
        if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
        return;
      }
      const curEnc = bridge.encEntry(state.roomId);
      if (!curEnc) {
        // Room has no usable RCK (e.g. key_stale): never emit plaintext.
        return;
      }
      if (bridge.roomId === state.roomId && !bridge.closing) {
        state.outputSeq += 1;
        bridge.send(
          {
            type: "event",
            room: state.roomId,
            event: {
              type: "shell_output",
              shellId: state.id,
              seq: state.outputSeq,
              enc: 1,
              ct: encryptTextCt(curEnc.rck, chunk),
            },
          },
          { essential: false },
        );
      }
      return;
    }
    if (bridge.roomId === state.roomId && !bridge.closing) {
      state.outputSeq += 1;
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_output", shellId: state.id, data: chunk, seq: state.outputSeq } },
        { essential: false },
      );
    }
  };
  state.flush = flush;
  const pushChunk = (text: string) => {
    if (!text || state.closed) return;
    if (!state.encrypted && bridge.isRoomEncrypted(state.roomId)) {
      if (bridge.activeShell === state) bridge.closeActiveShell("room_encrypted");
      return;
    }
    state.buffer += text;
    if (state.buffer.length > SHELL_BUFFER_MAX) {
      state.buffer = state.buffer.slice(-SHELL_BUFFER_MAX);
    }
    state.coalesceText += text;
    if (state.coalesceText.length >= 16384) flush();
    else if (!state.coalesceTimer) state.coalesceTimer = setTimeout(flush, 16);
  };

  const outDec = new StringDecoder("utf8");
  const errDec = new StringDecoder("utf8");
  proc.stdout?.on("data", (chunk: Buffer) => pushChunk(outDec.write(chunk)));
  proc.stderr?.on("data", (chunk: Buffer) => pushChunk(errDec.write(chunk)));
  const ctlPipe = proc.stdio && proc.stdio[3];
  if (ctlPipe && typeof ctlPipe.on === "function") ctlPipe.on("error", () => {});
  proc.stdin?.on("error", () => {});

  let finalized = false;
  const finalize = (code: number | null, signal: string | null) => {
    if (finalized) return;
    finalized = true;
    const curRoomEnc = bridge.isRoomEncrypted(state.roomId);
    if (!curRoomEnc || (state.encrypted && !!bridge.encEntry(state.roomId))) {
      pushChunk(outDec.end());
      pushChunk(errDec.end());
      flush();
    } else {
      if (state.coalesceTimer) {
        clearTimeout(state.coalesceTimer);
        state.coalesceTimer = null;
      }
      state.coalesceText = "";
    }
    const wasActive = bridge.activeShell === state;
    state.closed = true;
    if (wasActive) bridge.activeShell = null;
    if (bridge.roomId === state.roomId && !bridge.closing) {
      bridge.send(
        { type: "event", room: state.roomId, event: { type: "shell_exit", shellId: state.id, code, signal } },
        { essential: true },
      );
    }
  };
  proc.on("close", (code: number | null, signal: string | null) => finalize(typeof code === "number" ? code : null, signal || null));
  proc.on("error", (err: any) => {
    pushChunk(`\r\n[shell error: ${err?.message || err}]\r\n`);
    finalize(-1, null);
  });

  if (roomEncrypted) {
    return {
      shellId: state.id,
      pty: state.pty,
      shell: state.shell,
      cwd: state.cwd,
      cols: state.cols,
      rows: state.rows,
      buffer: "",
      enc: 1,
      bufferEnc: "",
      seq: state.outputSeq,
      reused: false,
    };
  }
  return {
    shellId: state.id,
    pty: state.pty,
    shell: state.shell,
    cwd: state.cwd,
    cols: state.cols,
    rows: state.rows,
    buffer: "",
    seq: state.outputSeq,
    reused: false,
  };
}

export function bridgeCmdShellInput(bridge: any, args: any) {
  const s = bridge.activeShell;
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (!s || s.closed || (sid && sid !== s.id)) {
    throw new RemoteError("not_found", "No active shell session");
  }
  const roomEnc = bridge.isRoomEncrypted(s.roomId) || bridge.isRoomEncrypted(bridge.roomId);
  let data: string;
  if (s.encrypted || roomEnc) {
    if (!s.encrypted) {
      bridge.closeActiveShell("room_encrypted");
      throw new RemoteError("unsupported", "Encrypted rooms do not support plaintext interactive shell");
    }
    const enc = bridge.encEntry(s.roomId);
    if (!enc || args?.enc !== 1 || typeof args?.ct !== "string") {
      throw new RemoteError("unsupported", "Encrypted shell requires encrypted input");
    }
    const plain = decryptTextCt(enc.rck, args.ct);
    if (plain === null) {
      throw new RemoteError("bad_args", "Failed to decrypt shell input");
    }
    data = plain;
  } else {
    data = typeof args?.data === "string" ? args.data : "";
  }
  if (!data) return { ok: true };
  if (data.length > SHELL_INPUT_MAX_CHARS) throw new RemoteError("bad_args", "Shell input exceeds maximum chunk size");
  if (!s.proc || !s.proc.stdin || s.proc.stdin.destroyed || !s.proc.stdin.writable) {
    throw new RemoteError("not_found", "Shell stdin is closed");
  }
  s.proc.stdin.write(data);
  return { ok: true };
}

export function bridgeCmdShellResize(bridge: any, args: any) {
  const s = bridge.activeShell;
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (!s || s.closed || (sid && sid !== s.id)) return { ok: false };
  const cols = bridge.clampShellSize(args?.cols, 10, 500, s.cols);
  const rows = bridge.clampShellSize(args?.rows, 4, 200, s.rows);
  bridge.resizeShellProc(s, cols, rows);
  return { ok: true, cols: s.cols, rows: s.rows };
}

export function bridgeCmdShellClose(bridge: any, args: any) {
  const s = bridge.activeShell;
  if (!s) return { ok: true };
  const sid = typeof args?.shellId === "string" ? args.shellId : "";
  if (sid && sid !== s.id) return { ok: true, stale: true };
  bridge.closeActiveShell("client");
  return { ok: true };
}

// ================ [source: extension/src/bridge-dialog.ts] ================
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

// ================ [source: extension/src/bridge-crypto.ts] ================
export function bridgeApplyRelayCaps(bridge: any, msg: any) {
  if (!Array.isArray(msg.caps)) {
    bridge.relayCaps = null;
    bridge.relayAuth = null;
    return;
  }
  bridge.relayCaps = new Set(msg.caps.map((c: any) => String(c)));
  bridge.relayAuth = typeof msg.auth === "string" ? msg.auth : null;
  // 能力明说了就不用再猜：sync.v3 → 直接走轻量 sync；没有 room.label 就一直用整包 room_register 改名
  if (bridge.relayCaps.has("sync.v3")) bridge.relayV3 = true;
  bridge.noRoomLabel = !bridge.relayCaps.has("room.label");
  if (bridge.relayAuth === "legacy" && hasDeviceTokenOf(process.env)) log("relay 没接受设备令牌，按共享令牌登录了（检查 PI_REMOTE_DEVICE_ID / PI_REMOTE_DEVICE_TOKEN）");
}

/** 钥鉴权成功后的 ACK 自持对账（加密阶段 1，§3.2）：已持有 → 记 ackFp 并与
 *  auth_result.ackFp 对账（不一致只告警，key_mismatch 的正式警告帧归 relay）；
 *  未持有 → 每条连接至多发一次 content_key_request，等在线持钥端经 grant 交付。
 *  本阶段 ACK 只自持不用（正文加密在阶段 3），但持有状态必须日志可查。 */
export function bridgeNoteKeyAuthed(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (ack) {
    const fp = contentKeyFingerprint(ack);
    log("钥鉴权成功，本账号 ACK 已持有（ackFp " + fp + "）");
    if (typeof msg.ackFp === "string" && msg.ackFp && msg.ackFp !== fp) {
      log("警告：relay 侧 ackFp（" + msg.ackFp + "）与本机 ACK 指纹（" + fp + "）不一致，各端内容钥可能已分叉，需重新交付或轮换");
    }
    bridge.reportAckFp();
    return;
  }
  if (bridge.ackRequestSent) return;
  bridge.ackRequestSent = true;
  log("钥鉴权成功，本账号尚无 ACK，已发 content_key_request 等待在线持钥端交付");
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
}

/** Report the held ACK's fingerprint to the relay (ack_report frame, design
 *  section 3.5): the relay reconciles fingerprints across the account's keyed
 *  ends and warns every reporting end with key_mismatch on divergence, but
 *  never sees the ACK itself -- only the 16-hex fingerprint is sent.
 *  Emission rules: key-authed connections only (the relay drops reports from
 *  token connections), only while an ACK is actually held, and at most once
 *  per fingerprint per connection -- a mid-connection ACK change (a grant
 *  replacing the held key) reports the new fingerprint again. */
export function bridgeReportAckFp(bridge: any) {
  const key = bridge.deviceKey;
  if (!key || bridge.relayAuth !== "key") return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = heldContentKey(key, accountId);
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  if (bridge.ackReportedFp === fp) return;
  bridge.ackReportedFp = fp;
  bridge.send({ type: "ack_report", ackFp: fp }, { essential: true });
  log("已向 relay 上报本账号 ACK 指纹（ackFp " + fp + "），供各端内容钥对账");
}

/** 收到 ACK 交付（content_key_grant）：只收指名给本机指纹的；交付方指纹与 box 公钥
 *  随帧带来（from / fromBoxPub，relay 转发时盖戳），缺一即无法解包、丢弃并记日志。
 *  解出后按 R-1 双钥安装规则存回钥文件（installContentKeyInKeyFile）：旧式交付覆盖
 *  现钥槽但被覆盖的钥降入旧钥槽；purpose:"rotation" 的交付只在 supersedes 命中
 *  本机现钥时才切换，未命中只暂存旧槽并上报分歧。写失败时钥只留内存并告警。 */
export function bridgeAcceptContentKeyGrant(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  if (typeof msg.to === "string" && msg.to && msg.to !== key.keyFp) {
    log("收到指名给其他设备（to " + msg.to + "）的 content_key_grant，已忽略");
    return;
  }
  const granterFp = typeof msg.from === "string" ? msg.from : "";
  const granterBoxPub = typeof msg.fromBoxPub === "string"
    ? msg.fromBoxPub
    : typeof msg.boxPub === "string"
      ? msg.boxPub
      : msg.from && typeof msg.from === "object" && typeof msg.from.boxPub === "string"
        ? msg.from.boxPub
        : "";
  if (!granterFp || !granterBoxPub) {
    log("content_key_grant 缺交付方指纹或 box 公钥，无法解包，已丢弃");
    return;
  }
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  const ack = unwrapAckGrant(key, accountId, msg, granterFp, granterBoxPub);
  if (!ack) {
    log("content_key_grant 解包失败（账号/指纹上下文对不上或密文被篡改），已丢弃");
    return;
  }
  const heldBefore = heldContentKey(key, accountId);
  const heldBeforeFp = heldBefore ? contentKeyFingerprint(heldBefore) : null;
  const install = installContentKeyInKeyFile(key, accountId, ack, {
    purpose: typeof msg.purpose === "string" ? msg.purpose : null,
    supersedes: typeof msg.supersedes === "string" ? msg.supersedes : null,
  });
  if (install.action === "stash") {
    // A rotation grant that does not supersede the locally held key:
    // the current slot stays untouched, the incoming key is parked in
    // the previous slot, and the divergence goes through the existing
    // key_mismatch presentation for manual resolution (design 1.3).
    bridge.noteKeyMismatch(
      "收到轮换交付（ackFp " + install.fp + "，supersedes " + (typeof msg.supersedes === "string" && msg.supersedes ? msg.supersedes : "（缺失）") +
        "）与本机现钥（ackFp " + String(heldBeforeFp) + "）对不上：未切换现钥，新钥仅暂存入旧钥槽" +
        (install.saved ? "" : "；且钥文件写回失败，暂存只在本进程内存中"),
    );
  } else if (install.action === "noop") {
    log("收到本账号 ACK 交付（ackFp " + install.fp + "），与本机现钥相同，无需变更");
  } else {
    log(
      "已收到本账号 ACK（ackFp " + install.fp + "）" +
        (install.demotedFp ? "，被覆盖的旧钥（ackFp " + install.demotedFp + "）已降入旧钥槽" : "") +
        (install.saved ? "并存入钥文件" : "；警告：钥文件写回失败，ACK 只在本进程内存中持有，重启后需重新交付"),
    );
  }
  // A grant is the one mid-connection event that can create or replace the
  // held ACK: (re)report its fingerprint so relay-side reconciliation tracks
  // this end's current copy. reportAckFp itself no-ops unless this
  // connection is key-authed, and dedupes an unchanged fingerprint.
  bridge.reportAckFp();
  // Phase 3: a freshly arrived ACK may be the last missing leg for
  // content encryption (re-wrap cached room keys under it, offer room
  // meta for an empty room, or kick off a deferred migration).
  try { bridge.maybeContentBecameReady(); } catch {}
}

/** Answer a content_key_request (Phase 2, design sections 3.2/7): when this
 *  device holds the account ACK, wrap it for the requester and return it as a
 *  content_key_grant via the relay. The relay stamps from/fromBoxPub from the
 *  roster when it forwards a request, so the frame already carries the
 *  requester's fingerprint and box public key (the requester may be another
 *  device or a viewer -- the handling is identical). Requests for a different
 *  account, malformed frames, self-requests, and requests we cannot serve
 *  because no ACK is held stay unanswered: silence on the wire, never a
 *  partial or wrong grant. */
export function bridgeAnswerContentKeyRequest(bridge: any, msg: any) {
  const key = bridge.deviceKey;
  if (!key) return;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  if (typeof msg.accountId !== "string" || msg.accountId !== accountId) {
    log("收到 content_key_request 但 accountId 对不上（帧：" + String(msg.accountId || "") + "，本机：" + accountId + "），已忽略");
    return;
  }
  const requesterFp = typeof msg.from === "string" ? msg.from : "";
  const requesterBoxPub = typeof msg.fromBoxPub === "string" ? msg.fromBoxPub : "";
  if (!/^[0-9a-f]{16}$/.test(requesterFp) || !requesterBoxPub || requesterFp === key.keyFp) {
    log("content_key_request 缺合法的请求方指纹/box 公钥（或指名本机自己），已忽略");
    return;
  }
  const ack = heldContentKey(key, accountId);
  if (!ack) {
    log("收到 " + requesterFp + " 的 content_key_request，但本机未持有本账号 ACK，无法交付（不作答）");
    return;
  }
  const ackFp = contentKeyFingerprint(ack);
  if (bridge.ackGrantsAnswered.get(requesterFp) === ackFp) return;
  const grant = wrapAckGrant(key, accountId, ack, requesterFp, requesterBoxPub);
  if (!grant) {
    log("为 " + requesterFp + " 包裹 ACK 失败（请求方 box 公钥不可用），未交付");
    return;
  }
  bridge.send({ type: "content_key_grant", to: grant.to, nonce: grant.nonce, ct: grant.ct }, { essential: true });
  bridge.ackGrantsAnswered.set(requesterFp, ackFp);
  log("已应答 " + requesterFp + " 的 content_key_request，ACK 已包裹交付（ackFp " + ackFp + "）");
}

/** React to a key_mismatch warning (design section 3.5): the relay found this
 *  account's content-key fingerprints diverging across its ends. Surface it
 *  as a loud log warning and stop there -- this phase never rotates, replaces,
 *  or deletes keys on its own; recovery is a fresh grant delivery from a
 *  trusted end or a deliberate ACK rotation by the user. */
export function bridgeNoteKeyMismatch(bridge: any, detail: string) {
  log(
    "警告 key_mismatch：relay 报告本账号各端内容钥指纹不一致" +
      (detail ? "（" + detail + "）" : "") +
      "；本机未自动改动任何钥，请从可信端重新交付 ACK，或由用户执行 ACK 轮换",
  );
}

/* ---------------- Phase 3: room content keys + migration (design sections 4.1 / 5) ---------------- */

/** The ACK this bridge currently holds for its account (32 bytes) or null. */
export function bridgeAccountAck(bridge: any): Buffer | null {
  if (!bridge.deviceKey) return null;
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  return heldContentKey(bridge.deviceKey, accountId);
}

/** Dual-key candidates for opening wraps (Phase 4 slice R-1): the
 *  account's held ACKs ordered for a room whose meta/keyInfo names
 *  ackFpHint (exact fingerprint first, then the current slot, then the
 *  previous slot). Empty when this bridge holds no usable ACK. */
export function bridgeAccountAckCandidates(bridge: any, ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] {
  if (!bridge.deviceKey) return [];
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  return contentKeyCandidates(bridge.deviceKey, accountId, ackFpHint);
}

/** Content encryption may only activate when all three legs stand:
 *  key-mode auth on this connection, the relay declared crypto.content
 *  back in auth_result, and an ACK is actually held. Anything less and
 *  every byte on the wire stays exactly as before Phase 3 (old relay,
 *  token mode, or no ACK delivered yet). */
export function bridgeContentReady(bridge: any): boolean {
  return (
    !!bridge.deviceKey &&
    bridge.relayAuth === "key" &&
    !!bridge.relayCaps &&
    bridge.relayCaps.has("crypto.content") &&
    !!bridge.accountAck()
  );
}

/** Get (or create) the content key entry for a room. Creation generates a
 *  fresh random RCK, wraps it under the held ACK, and persists the wrap
 *  in the device key file, so a restart recovers the same RCK. Recovery
 *  order: memory -> key file wrap -> (relay wrap, via adoptRoomWrap).
 *  Phase 4 gate A (ACK-rotation design section 1.2): the mint fallback is
 *  reserved for rooms with no wrap anywhere. When a wrap source exists
 *  (a key-file roomKeys entry, or a relay meta enc record for the room)
 *  but the held ACK opens none of them, minting is forbidden -- the room
 *  enters key_stale instead (see noteRoomKeyStale). */
export function bridgeEnsureRoomKey(bridge: any, roomId: string): any {
  if (!roomId) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Dual-key recovery (Phase 4 slice R-1): a wrap sealed under the
  // previous ACK still opens during a rotation window -- try the
  // current slot first, then the previous slot. Minting below stays
  // reserved for the current slot: a superseded key never seals new
  // room keys.
  const candidates = bridge.accountAckCandidates();
  if (!candidates.length) return null;
  const key = bridge.deviceKey;
  let rck: Buffer | null = null;
  let rckWrap = "";
  let rckFp = "";
  const stored = key && key.roomKeys ? key.roomKeys[roomId] : "";
  if (stored) {
    for (const cand of candidates) {
      rck = unwrapRoomKey(cand.ack, stored);
      if (rck) {
        rckWrap = stored;
        rckFp = cand.fp;
        break;
      }
    }
    if (!rck && !bridge.keyStaleRooms.has(roomId)) {
      log("房间", roomId, "本地保存的 rckWrap 无法用当前 ACK 解开（ACK 可能已轮换或被覆盖）");
    }
  }
  if (!rck) {
    if (stored || bridge.relayEncRooms.has(roomId)) {
      bridge.noteRoomKeyStale(roomId);
      return null;
    }
    const cur = candidates.find((c) => !c.prev);
    if (!cur) return null;
    rck = crypto.randomBytes(32);
    rckWrap = wrapRoomKey(cur.ack, rck);
    rckFp = cur.fp;
    if (key && key.filePath && !storeRoomKeyInKeyFile(key, roomId, rckWrap)) {
      log("警告：房间", roomId, "的 rckWrap 写回钥文件失败，RCK 只在本进程内存中持有，重启后需靠 relay 房间 meta 恢复");
    }
  }
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  bridge.clearRoomKeyStale(roomId);
  return entry;
}

/** Phase 4 gate A: put a room into key_stale state. The transition is
 *  logged loudly exactly once per episode; while stale, body sends for
 *  the room stop (sendEvent / pushSnapshot enforce it). The current
 *  content key is requested through the existing content_key_request
 *  path -- one request per room per connection -- because the self-heal
 *  for a stale room is a holder answering with the consensus ACK, after
 *  which the room's relay wrap opens again (adoptRoomWrap) and the room
 *  leaves this state via clearRoomKeyStale. */
export function bridgeNoteRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.has(roomId)) {
    bridge.keyStaleRooms.add(roomId);
    log("错误：房间", roomId, "已有内容钥包裹（本机钥文件或 relay 房间 meta），但当前 ACK 解不开——已进入 key_stale 状态：停止发送正文，且禁止重新生成房间钥（造钥并改声明会让该房全部加密历史永久不可解）；将向在线持钥端索取当前内容钥");
  }
  if (bridge.activeShell && bridge.activeShell.roomId === roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.deviceKey || !bridge.authed || bridge.staleKeyRequestsSent.has(roomId)) return;
  bridge.staleKeyRequestsSent.add(roomId);
  const accountId = deviceIdentity(process.env, bridge.platform).accountId;
  bridge.send({ type: "content_key_request", want: accountId }, { essential: true });
  log("房间", roomId, "处于 key_stale，已发 content_key_request 向在线持钥端索取当前内容钥");
}

/** A room leaves key_stale once real key material for it is in hand
 *  (key-file wrap recovered, or the relay wrap adopted). */
export function bridgeClearRoomKeyStale(bridge: any, roomId: string) {
  if (!bridge.keyStaleRooms.delete(roomId)) return;
  bridge.staleKeyRequestsSent.delete(roomId);
  log("房间", roomId, "已取得可用房间钥，退出 key_stale 状态");
}

/** Adopt a relay-carried rckWrap for a room we hold no key for (room meta
 *  carries the wrap precisely so RCKs survive, design section 5). The
 *  adopted wrap is also persisted into the device key file. During a
 *  rotation window the wrap may still be sealed under the previous ACK:
 *  candidates are tried in fingerprint order (the meta/keyInfo ackFp
 *  first when the caller passes it, then current, then previous --
 *  Phase 4 slice R-1). */
export function bridgeAdoptRoomWrap(bridge: any, roomId: string, rckWrap: any, ackFpHint?: string | null): any {
  if (!roomId || typeof rckWrap !== "string" || !rckWrap) return null;
  const existing = bridge.roomKeyCache.get(roomId);
  if (existing) return existing;
  let rck: Buffer | null = null;
  let rckFp = "";
  for (const cand of bridge.accountAckCandidates(ackFpHint)) {
    rck = unwrapRoomKey(cand.ack, rckWrap);
    if (rck) {
      rckFp = cand.fp;
      break;
    }
  }
  if (!rck) return null;
  const entry = { rck, ackFp: rckFp, rckWrap };
  bridge.roomKeyCache.set(roomId, entry);
  // Adopting the relay wrap is the key_stale self-heal landing point
  // (Phase 4 gate A): the room has real key material again.
  bridge.clearRoomKeyStale(roomId);
  const key = bridge.deviceKey;
  if (key && key.filePath && (!key.roomKeys || key.roomKeys[roomId] !== rckWrap)) {
    storeRoomKeyInKeyFile(key, roomId, rckWrap);
  }
  return entry;
}

/** The room's live content key entry when bodies must be sealed for it:
 *  content ready, the room is the confirmed live room, and key material
 *  exists. Any other state sends plaintext exactly as before Phase 3. */
export function bridgeEncEntry(bridge: any, roomId: string | null): any {
  if (!roomId || bridge.confirmedRoom !== roomId || !bridge.contentReady()) return null;
  const cached = bridge.roomKeyCache.get(roomId);
  if (cached) return cached;
  // Create on demand: every caller of encEntry is a post-registration
  // send path, and a room with no known plaintext history must never
  // emit a plaintext body just because registration's roomPayload ran
  // before the ACK arrived. Rooms WITH known plaintext history are
  // excluded -- their key material is created by migration, not here.
  if (bridge.plainHistoryRooms.has(roomId)) return null;
  return bridge.ensureRoomKey(roomId);
}

/** Room crypto bookkeeping on room_registered. Returns true when it
 *  started a migration (the caller then skips the normal syncSnapshot:
 *  bumpEpoch already queued a fresh registration whose reply drives the
 *  encrypted seed). */
export function bridgeNoteRoomCrypto(bridge: any, msg: any): boolean {
  const room = bridge.roomId;
  if (!room) return false;
  // Recover a relay-carried wrap first (room meta / snapshot keyInfo shapes).
  const wrap =
    typeof msg.rckWrap === "string"
      ? msg.rckWrap
      : msg.meta && typeof msg.meta.rckWrap === "string"
        ? msg.meta.rckWrap
        : msg.keyInfo && typeof msg.keyInfo.rckWrap === "string"
          ? msg.keyInfo.rckWrap
          : "";
  if (wrap && !bridge.roomKeyCache.has(room)) {
    // The ackFp the meta/keyInfo names orders the dual-key candidates
    // (Phase 4 slice R-1): the wrap's own key is tried first.
    const ackFpHint =
      msg.keyInfo && typeof msg.keyInfo.ackFp === "string"
        ? msg.keyInfo.ackFp
        : msg.meta && typeof msg.meta.ackFp === "string"
          ? msg.meta.ackFp
          : typeof msg.ackFp === "string"
            ? msg.ackFp
            : null;
    if (bridge.adoptRoomWrap(room, wrap, ackFpHint)) log("已从 relay 房间 meta 恢复本房 RCK（ackFp", bridge.roomKeyCache.get(room).ackFp + "）");
  }
  const relayEnc =
    msg.enc === 1 || msg.enc === true || (msg.meta && (msg.meta.enc === 1 || msg.meta.enc === true)) || !!wrap;
  // Gate A bookkeeping: an enc record at the relay is one of the two
  // wrap sources that forbid minting a fresh RCK for this room.
  if (relayEnc) {
    bridge.relayEncRooms.add(room);
    if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
      bridge.closeActiveShell("room_encrypted");
    }
  }
  const n = Number(msg.msgCount) || 0;
  if (relayEnc) {
    bridge.plainHistoryRooms.delete(room);
    return false;
  }
  if (!bridge.contentReady()) return false;
  if (n > 0) {
    // The relay holds plaintext history for this room. Any key material
    // created speculatively at register time must NOT seal live traffic
    // into the plaintext generation: drop it (its wrap persists in the
    // key file, and migration re-adopts the very same RCK for the
    // encrypted generation it seeds).
    bridge.roomKeyCache.delete(room);
    bridge.plainHistoryRooms.add(room);
    return bridge.maybeMigrateRoom(room);
  }
  // n === 0 with a pending migration: the relay now holds (part of) the
  // encrypted generation. Once its count reaches the migrated count,
  // re-offer the verification trailer once per connection via a full
  // snapshot (seedOrMerge makes the duplicate content a no-op).
  if (bridge.migrationPending && bridge.migrationPending.roomId === room && !bridge.migrationTrailerSent) {
    if (n === bridge.migrationPending.msgCount) {
      log("迁移校验重提：relay 加密世代条数已与迁移账目一致（", n, "条），重发带校验尾的快照");
      bridge.pushSnapshot("migration-verify");
      return true;
    }
  }
  return false;
}

/** Migrate the live room's plaintext history to an encrypted generation
 *  (design section 5): seal the full local mirror, seed it as a new
 *  generation through the existing epoch/seedOrMerge channel, and attach
 *  the verification trailer (msgCount + lastHash, where lastHash is the
 *  last record's h). The relay deletes the plaintext generation only
 *  after its own verification passes. Refuses to run while the room has
 *  live write traffic -- mixing a generation swap with a live stream
 *  would interleave plaintext and encrypted records. Re-entrant: an
 *  interrupted migration simply re-runs on the next idle registration. */
export function bridgeMaybeMigrateRoom(bridge: any, room: string): boolean {
  if (room !== bridge.roomId) {
    // The relay binds one room per local socket, so a non-live room
    // cannot be seeded from this connection. It migrates when its own
    // session's pi next connects (design section 5 keeps it plaintext
    // and labelled until then).
    log("房间", room, "有明文存量待迁移，将在该会话的 pi 下次连接时迁移");
    return false;
  }
  if (bridge.migrationPending && bridge.migrationPending.roomId === room) return false;
  if (!bridge.contentReady()) {
    log("房间", room, "有明文存量，但当前未持有 ACK 或 relay 未声明 crypto.content，本轮不迁移");
    return false;
  }
  if (bridge.busy || bridge.pendingDelta || bridge.pendingTools.size || bridge.pendingDeliveries.length) {
    log("房间", room, "有明文存量待迁移，但当前有实时写入在飞，本轮跳过（空闲后的注册/探测会重试）");
    return false;
  }
  const L = bridge.mirror();
  if (!L) {
    log("房间", room, "迁移跳过：本机镜像不可用");
    return false;
  }
  const entry = bridge.ensureRoomKey(room);
  if (!entry) {
    log("房间", room, "迁移跳过：无 ACK 可生成房间钥");
    return false;
  }
  const envs = L.map((m) => sealBody(entry.rck, shrinkImagesWithBudget(m)));
  const lastHash = envs.length ? envs[envs.length - 1].h : "";
  bridge.migrationPending = { roomId: room, msgCount: envs.length, lastHash };
  bridge.migrationTrailerSent = false;
  if (bridge.activeShell && bridge.activeShell.roomId === room && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  log(
    "开始迁移房间", room, "的明文存量：", envs.length,
    "条将加密为新世代（msgCount " + envs.length + "，lastHash " + lastHash + "），relay 校验通过前保留明文世代",
  );
  bridge.bumpEpoch("crypto-migration");
  return true;
}

/** An ACK arrived (or changed) mid-connection: refresh cached room key
 *  wraps under the current ACK for rooms not yet registered as encrypted
 *  on the relay (relay Gate B forbids changing an existing enc room's
 *  ackFp via a plain room_register), then give a still-plain live room its
 *  chance to turn enc (empty room: re-register with meta; room with
 *  relay-side plaintext history: try migration, idle-gated inside). */
export function bridgeMaybeContentBecameReady(bridge: any) {
  const ack = bridge.accountAck();
  if (!ack) return;
  const fp = contentKeyFingerprint(ack);
  const key = bridge.deviceKey;
  for (const [roomId, entry] of bridge.roomKeyCache) {
    if (entry.ackFp !== fp) {
      if (bridge.relayEncRooms.has(roomId)) {
        log("房间", roomId, "已在 relay 登记为加密房间（ackFp", entry.ackFp + "），保留既有 rckWrap，不随新 ACK 改写注册声明");
        continue;
      }
      const wrapped = wrapRoomKey(ack, entry.rck);
      if (!wrapped) {
        log("警告：房间", roomId, "的 rckWrap 按新 ACK 重新包裹失败，保留既有包裹");
        continue;
      }
      entry.rckWrap = wrapped;
      entry.ackFp = fp;
      if (key && key.filePath) storeRoomKeyInKeyFile(key, roomId, wrapped);
      log("房间", roomId, "的 rckWrap 已按新 ACK 重新包裹（ackFp", fp + "）");
    }
  }
  if (bridge.roomId && bridge.isRoomEncrypted(bridge.roomId) && bridge.activeShell && bridge.activeShell.roomId === bridge.roomId && !bridge.activeShell.encrypted) {
    bridge.closeActiveShell("room_encrypted");
  }
  if (!bridge.roomId || bridge.confirmedRoom !== bridge.roomId || !bridge.contentReady()) return;
  if (bridge.plainHistoryRooms.has(bridge.roomId)) {
    bridge.maybeMigrateRoom(bridge.roomId);
    return;
  }
  if (!bridge.roomKeyCache.has(bridge.roomId)) bridge.requestSync("content-ready", true);
}

/** FIFO-match a superseding user message against echoes sent for this
 *  room and return the echo's h (for the envelope's echoH), consuming the
 *  echo entry. Mirrors the relay's plaintext rule exactly: earliest
 *  unmatched echo whose text remoteEchoMatches the user text. */
export function bridgeConsumeRemoteEcho(bridge: any, userMessage: any): string | null {
  if (!bridge.pendingRemoteEchoes.length) return null;
  const userText = msgText(userMessage);
  const i = bridge.pendingRemoteEchoes.findIndex((p) => remoteEchoMatchesText(p.text, userText));
  if (i < 0) return null;
  const hit = bridge.pendingRemoteEchoes.splice(i, 1)[0];
  return hit && typeof hit.h === "string" ? hit.h : null;
}

/** Seal or strip body-carrying outgoing events for the live enc room.
 *  Returns null to suppress events whose entire payload is plaintext body
 *  that has no enc wire representation. Metadata-only events (agent_start,
 *  agent_end, agent_settled, turn_start, dialog_open/dialog_close,
 *  ext_status, ext_notify, etc.) pass through by design (tier b / b+). */
export function bridgeEncryptEventForRoom(bridge: any, ev: any): any {
  const entry = bridge.encEntry(bridge.roomId);
  if (!entry || !ev || typeof ev.type !== "string") return ev;
  const rck: Buffer = entry.rck;
  const sealObjEnvelope = (obj: any) => ({
    enc: 1,
    ct: encryptTextCt(rck, canonicalJsonOf(shrinkImagesWithBudget(obj))),
  });
  switch (ev.type) {
    case "message_start":
    case "message_end": {
      if (!ev.message || typeof ev.message !== "object") return ev;
      const shrunk = shrinkImagesWithBudget(ev.message);
      const env = sealBody(rck, shrunk);
      if (ev.type === "message_end" && shrunk && shrunk.role === "user") {
        const echoH = bridge.consumeRemoteEcho(shrunk);
        if (echoH) env.echoH = echoH;
      }
      return { ...ev, message: env };
    }
    case "message_update": {
      const a = ev.assistantMessageEvent;
      let out = ev;
      if (a && typeof a === "object") {
        const nextA: any = { ...a };
        delete nextA.partial;
        if ((a.type === "text_delta" || a.type === "thinking_delta") && typeof a.delta === "string") {
          nextA.delta = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if ((a.type === "text_end" || a.type === "thinking_end") && typeof a.content === "string") {
          delete nextA.content;
          nextA.ct = encryptTextCt(rck, a.content);
          nextA.enc = 1;
        } else if (a.type === "toolcall_delta" && typeof a.delta === "string") {
          delete nextA.delta;
          nextA.ct = encryptTextCt(rck, a.delta);
          nextA.enc = 1;
        } else if (a.type === "toolcall_end" && a.toolCall && typeof a.toolCall === "object") {
          delete nextA.toolCall;
          nextA.ct = encryptTextCt(rck, JSON.stringify(a.toolCall));
          nextA.enc = 1;
        } else {
          if (typeof nextA.delta === "string") {
            nextA.ct = encryptTextCt(rck, nextA.delta);
            nextA.enc = 1;
            delete nextA.delta;
          } else if (typeof nextA.content === "string") {
            nextA.ct = encryptTextCt(rck, nextA.content);
            nextA.enc = 1;
            delete nextA.content;
          }
          if (nextA.toolCall !== undefined) delete nextA.toolCall;
        }
        out = { ...out, assistantMessageEvent: nextA };
      }
      if (out.message && typeof out.message === "object") {
        out = { ...out, message: sealBody(rck, shrinkImagesWithBudget(out.message)) };
      }
      return out;
    }
    case "tool_execution_start": {
      const out: any = { ...ev };
      if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
        out.args = sealObjEnvelope(out.args);
      } else {
        delete out.args;
      }
      delete out.input;
      delete out.result;
      delete out.partialResult;
      return out;
    }
    case "tool_execution_update":
    case "tool_execution_end": {
      const field = ev.type === "tool_execution_update" ? "partialResult" : "result";
      let out: any = { ...ev };
      if (typeof out[field] === "string") {
        out[field] = encryptTextCt(rck, out[field]);
        out.enc = 1;
      } else if (out[field] && typeof out[field] === "object") {
        let sealed = encryptTextBlocksDeep(rck, out[field]);
        if ("details" in sealed) {
          sealed = { ...sealed };
          delete sealed.details;
        }
        out[field] = sealed;
      }
      if ("args" in out) {
        if (out.args && typeof out.args === "object" && !Array.isArray(out.args)) {
          out.args = sealObjEnvelope(out.args);
        } else {
          delete out.args;
        }
      }
      return out;
    }
    case "tool_call": {
      const out: any = { type: "tool_call" };
      if (ev.toolCallId !== undefined) out.toolCallId = ev.toolCallId;
      if (ev.toolName !== undefined) out.toolName = ev.toolName;
      return out;
    }
    case "bash_execution_update": {
      const out: any = { ...ev };
      delete out.command;
      if (typeof out.output === "string" && out.output) {
        out.output = encryptTextCt(rck, out.output);
        out.enc = 1;
      }
      return out;
    }
    case "user_bash":
      return { type: "user_bash", enc: 1 };
    case "before_agent_start": {
      const out: any = { type: "before_agent_start" };
      if (ev.systemPromptChars !== undefined) out.systemPromptChars = ev.systemPromptChars;
      if (ev.systemPromptOptions !== undefined) out.systemPromptOptions = ev.systemPromptOptions;
      return out;
    }
    case "turn_end": {
      const out: any = { ...ev };
      delete out.message;
      delete out.toolResults;
      if (Array.isArray(out.entries)) out.entries = { omitted: true, kind: "array", length: out.entries.length };
      return out;
    }
    case "entry_appended":
    case "queue_update":
    case "provider_stream_event":
      return null;
    case "shell_output":
      return ev.enc === 1 && typeof ev.ct === "string" && ev.data === undefined ? ev : null;
    case "remote_queue_state": {
      const items = Array.isArray(ev.items)
        ? ev.items.map((it: any) => {
            if (!it || typeof it !== "object") return it;
            const copy: any = { ...it, text: "", images: [] };
            delete copy.preview;
            return copy;
          })
        : [];
      return { type: "remote_queue_state", rev: ev.rev ?? 0, items, enc: 1 };
    }
    case "compaction_end": {
      const out: any = { type: "compaction_end" };
      for (const k of ["aborted", "reason", "willRetry", "errorMessage", "tokensBefore", "estimatedTokensAfter"]) {
        if (ev[k] !== undefined) out[k] = ev[k];
      }
      if (ev.result && typeof ev.result === "object") {
        const safeRes: any = {};
        if (typeof ev.result.tokensBefore === "number" && Number.isFinite(ev.result.tokensBefore)) {
          safeRes.tokensBefore = ev.result.tokensBefore;
        }
        if (typeof ev.result.estimatedTokensAfter === "number" && Number.isFinite(ev.result.estimatedTokensAfter)) {
          safeRes.estimatedTokensAfter = ev.result.estimatedTokensAfter;
        }
        if (Object.keys(safeRes).length) out.result = safeRes;
      }
      return out;
    }
    case "session_compact": {
      const out: any = { type: "session_compact" };
      if (ev.fromExtension !== undefined) out.fromExtension = !!ev.fromExtension;
      if (ev.reason !== undefined) out.reason = ev.reason;
      return out;
    }
    case "remote_message": {
      if (ev.enc === 1) return ev;
      if (typeof ev.text === "string") {
        const out: any = { ...ev, enc: 1, ct: encryptTextCt(rck, ev.text), h: remoteHashOf(rck, ev.text) };
        delete out.text;
        return out;
      }
      return ev;
    }
    default:
      return ev;
  }
}

export function bridgeIsRoomEncrypted(bridge: any, roomId: string | null): boolean {
  if (!roomId) return false;
  return !!(bridge.encEntry(roomId) || bridge.relayEncRooms.has(roomId) || bridge.keyStaleRooms.has(roomId));
}

// ================ [source: extension/src/bridge-sync.ts] ================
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

// ================ [source: extension/src/bridge-queue.ts] ================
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

// ================ [source: extension/src/bridge-commands.ts] ================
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

// ================ [source: extension/src/bridge-sessions.ts] ================
/** 未载入会话改名：向目标 .jsonl 追加一条 pi 语义的 session_info。
 *  不切会话、不改文件名/id；当前会话必须走 set_session_name（否则内存里的 leaf 会与文件脱节）。 */
export async function bridgeCmdRenameSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const name = String(args.name == null ? "" : args.name).replace(/[\r\n]+/g, " ").trim();
  if (!name) throw new RemoteError("bad_args", "rename_session_file 需要 name");
  if (name.length > SESSION_INFO_NAME_MAX) throw new RemoteError("bad_args", "会话名过长（上限 " + SESSION_INFO_NAME_MAX + " 字符）");
  const cur = bridge.currentSessionFile();
  if (cur && samePath(p, cur, bridge.platform)) {
    throw new RemoteError("bad_args", "当前活动会话改名请用 set_session_name（不能直接改正在使用的文件）");
  }

  // 纯文件实现：流式扫描只取头/叶/上一名字/消息数，不依赖 pi 包，也不整份读进内存。
  const scan = scanSessionFile(p, "改名");
  const headerId = String(scan.header.id);
  const cwd = String(scan.header.cwd || "");
  const previousName = scan.latestSessionName;
  const knownMessageCount = scan.messageCount;
  const entryId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const entry = {
    type: "session_info",
    id: entryId,
    parentId: scan.lastId,
    timestamp: new Date().toISOString(),
    name,
  };
  // 文件末尾没有换行时先补一个，避免把新条目拼到上一行 JSON 里。
  const prefix = scan.endsWithNewline ? "" : "\n";
  let fd: any = null;
  try {
    fd = fs.openSync(p, "a");
    writeAllSync(fd, prefix + JSON.stringify(entry) + "\n");
    try { fs.fsyncSync(fd); } catch {}
  } catch (e: any) {
    throw sessionFileError(e, "改名");
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }

  // 清单即时更新：不依赖 SessionManager.list 是否扫到这个会话目录。
  const one = bridge.parseSessionFile(p, null) || {};
  const row = normalizeSessionEntry({
    ...one,
    id: headerId,
    path: p,
    cwd,
    name,
    messageCount: knownMessageCount != null ? knownMessageCount : one.messageCount,
    updatedAt: Date.now(),
  }, cwd || bridge.cwd || "", bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  return {
    ok: true,
    id: headerId,
    sessionPath: p.replace(/\\/g, "/"),
    name,
    previousName: previousName || null,
    entryId,
    session: row || null,
  };
}

/** 未载入会话导出：直接读目标文件。JSONL 原样；文本按该文件自己的活动叶转换。
 *  超限明确报错，不返回截断的半份导出。 */
export async function bridgeCmdExportSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const format = args.format === "jsonl" ? "jsonl" : args.format === "text" || args.format == null ? "text" : "";
  if (!format) throw new RemoteError("bad_args", "export_session_file 的 format 只能是 text 或 jsonl");
  const requested = Number(args.maxBytes);
  const maxBytes = Math.max(16 * 1024, Math.min(
    SESSION_FILE_EXPORT_MAX_BYTES,
    Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : SESSION_FILE_EXPORT_DEFAULT_BYTES,
  ));
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, "导出"); }
  if (format === "jsonl" && st.size > maxBytes) {
    throw new RemoteError("payload_too_large", "会话文件 " + formatBytes(st.size) + "，超过 JSONL 导出上限 " + formatBytes(maxBytes) + "；请在本机打开 " + p + " 或在导出时调大上限（最多 " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + "）");
  }
  if (format === "text" && st.size > SESSION_FILE_TEXT_READ_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "会话文件 " + formatBytes(st.size) + "，超过文本导出读取上限 " + formatBytes(SESSION_FILE_TEXT_READ_MAX_BYTES) + "；请在本机打开 " + p + " 或改用 JSONL（上限 " + formatBytes(maxBytes) + "）");
  }

  const info = readSessionFileStrict(p, "导出");
  let text = "";
  if (format === "jsonl") {
    text = info.text;
  } else {
    const pkg = await bridge.loadPiPackage();
    if (pkg && typeof pkg.buildSessionContext === "function" && typeof pkg.convertToLlm === "function" && typeof pkg.serializeConversation === "function") {
      try {
        const ctx = pkg.buildSessionContext(info.entries, info.entries.length ? info.entries[info.entries.length - 1].id : null);
        text = String(pkg.serializeConversation(pkg.convertToLlm(ctx.messages || [])) || "");
      } catch (e: any) {
        log("pi 会话文本转换失败，回退内置转换:", e?.message);
        text = fallbackConversationText(info.entries);
      }
    } else {
      text = fallbackConversationText(info.entries);
    }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new RemoteError("payload_too_large", "导出结果 " + formatBytes(bytes) + "，超过上限 " + formatBytes(maxBytes) + "；请调大 maxBytes（最多 " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + "）或在本机导出");
  }
  return {
    format,
    sessionId: String(info.header.id),
    sessionPath: p.replace(/\\/g, "/"),
    text,
    chars: text.length,
    bytes,
    totalBytes: st.size,
    truncated: false,
  };
}

/** 冷 fork：纯文件实现，复制目标文件 root→leaf 的活动分支并落一个新会话文件。
 *  不启动 pi 进程、不改当前活动会话、不依赖 pi 包；源文件流式扫描，正文不整份驻留。 */
export async function bridgeCmdForkSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const targetDir = path.dirname(p);
  const entryId = typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (args.position != null && args.position !== "at" && args.position !== "before") {
    throw new RemoteError("bad_args", "fork_session_file 的 position 只能是 at 或 before");
  }
  const position: "at" | "before" | undefined = args.position === "before" ? "before" : args.position === "at" ? "at" : undefined;

  // 严格扫描源文件：损坏行/缺头/越界/权限都在写新文件之前报清楚（不拿半份解析结果去 fork）。
  const scan = scanSessionFile(p, "分叉", { entries: true });
  let pathEntries: SessionEntryMeta[];
  let allowEmptyBefore = false;
  if (entryId) {
    const entry = scan.byId ? scan.byId.get(entryId) : null;
    if (!entry) throw new RemoteError("not_found", "找不到分叉节点：" + entryId);
    if (position === "before") {
      allowEmptyBefore = true;
      pathEntries = entry.parentId ? pathFromScan(scan, entry.parentId) : [];
    } else {
      pathEntries = pathFromScan(scan, entry.id);
    }
  } else {
    pathEntries = activeSessionPathFromScan(scan);
  }

  if (!allowEmptyBefore) {
    if (!pathEntries.length) {
      const anyMessage = scan.byId
        ? [...scan.byId.values()].some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"))
        : false;
      if (!anyMessage) throw new RemoteError("bad_args", "这个会话还没有用户/助手消息，没有可分叉的分支");
      throw new RemoteError("bad_args", "这个会话没有活动分支");
    }
    const canFork = pathEntries.some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"));
    if (!canFork) throw new RemoteError("bad_args", "这个会话还没有用户/助手消息，没有可分叉的分支");
  }

  const newFile = bridge.forkSessionFileReadOnly(p, targetDir, scan, pathEntries, { allowEmpty: allowEmptyBefore });
  // 新文件也必须落在允许的会话目录监狱内；写文件名由我们生成，这里再校一次防止未来改动越界。
  const safe = bridge.jailInactiveSessionPath(newFile);
  const created = readSessionHeaderLine(safe, "读取分叉结果");
  const one = bridge.parseSessionFile(safe, null) || {};
  const cwd = String(created.cwd || scan.header.cwd || bridge.cwd || "");
  const messageCount = pathEntries.filter((e) => e.type === "message").length;
  const row = normalizeSessionEntry({
    ...one,
    id: String(created.id),
    path: safe,
    cwd,
    messageCount,
    updatedAt: Date.now(),
  }, cwd, bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  log("冷 fork 完成:", p, "→", safe);
  return {
    ok: true,
    id: String(created.id),
    sessionPath: safe.replace(/\\/g, "/"),
    parentSession: p.replace(/\\/g, "/"),
    cwd,
    name: (row && row.name) || null,
    firstMessage: (row && row.firstMessage) || null,
    session: row || null,
  };
}

/** 纯文件冷 fork：按 pi createBranchedSession 的规则复制 root→target，滤掉 label 后重新挂链。
 *  第一遍流式扫描已建好 id→{parentId,offset,length} 索引；这里只按偏移逐行读取目标分支，
 *  边读边写新文件，内存上限是一条条目的字节数。源文件在读的过程中被改写/截断会明确失败。 */
export function bridgeForkSessionFileReadOnly(bridge: any, sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string {
  const byId = scan.byId;
  if (!byId) throw new RemoteError("internal", "冷 fork 缺少流式索引");
  const pathEntries = customPath !== undefined ? customPath : activeSessionPathFromScan(scan);
  if (!pathEntries.length && !opts?.allowEmpty) throw new RemoteError("bad_args", "这个会话没有活动分支");

  // 和 pi 一样：路径里的 label 条目不是模型上下文的一部分；先记下全部 label，
  // 重建活动链后再把“目标仍在路径里”的书签挂到末尾。
  const labels = scan.labels || new Map<string, { label: string; timestamp?: string }>();
  const kept: SessionEntryMeta[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let parentId: string | null = null;
  for (const entry of pathEntries) {
    if (entry.type === "label") {
      pendingLabelIds.push(entry.id);
      continue;
    }
    for (const lid of pendingLabelIds) replacementByLabelId.set(lid, entry.id);
    pendingLabelIds.length = 0;
    kept.push(entry);
    parentId = entry.id;
  }
  const pathIds = new Set(kept.map((e) => e.id));
  const extraLabels: any[] = [];
  for (const [targetId, label] of labels) {
    if (!pathIds.has(targetId)) continue;
    let lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    while (pathIds.has(lid)) lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    pathIds.add(lid);
    extraLabels.push({
      type: "label",
      id: lid,
      parentId,
      timestamp: label.timestamp || new Date().toISOString(),
      targetId,
      label: label.label,
    });
    parentId = lid;
  }

  const newId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const name = timestamp.replace(/[:.]/g, "-") + "_" + newId + ".jsonl";
  const newFile = path.join(dir, name);
  const header = {
    type: "session",
    version: Number(scan.header.version) || 3,
    id: newId,
    timestamp,
    cwd: scan.header.cwd || bridge.cwd || process.cwd(),
    parentSession: sourcePath,
  };
  let srcFd: any = null;
  let outFd: any = null;
  let created = false;
  try {
    srcFd = fs.openSync(sourcePath, "r");
    outFd = fs.openSync(newFile, "wx");
    created = true;
    writeAllSync(outFd, JSON.stringify(header) + "\n");
    let nextParent: string | null = null;
    for (const meta of kept) {
      const buf = readAllSync(srcFd, meta.length, meta.offset);
      if (!buf) throw new RemoteError("internal", "分叉失败：源会话在操作期间被截断（条目 " + meta.id + "）");
      let entry: any;
      try { entry = JSON.parse(buf.toString("utf8")); } catch {
        throw new RemoteError("internal", "分叉失败：源会话在操作期间被修改或损坏（第 " + (meta.offset + 1) + " 字节附近）");
      }
      if (!entry || entry.id !== meta.id) {
        throw new RemoteError("internal", "分叉失败：源会话在操作期间被修改（条目 " + meta.id + " 已变化）");
      }
      const copy: any = { ...entry, parentId: nextParent };
      if (entry.type === "compaction") {
        if (entry.firstKeptEntryId === entry.id) copy.firstKeptEntryId = entry.id;
        else copy.firstKeptEntryId = replacementByLabelId.get(String(entry.firstKeptEntryId)) || entry.firstKeptEntryId;
      }
      writeAllSync(outFd, JSON.stringify(copy) + "\n");
      nextParent = meta.id;
    }
    for (const label of extraLabels) writeAllSync(outFd, JSON.stringify(label) + "\n");
    try { fs.fsyncSync(outFd); } catch {}
  } catch (e: any) {
    // 先关句柄再删半成品（Windows 上打开的文件不能 unlink）。
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    if (created) {
      try { fs.unlinkSync(newFile); } catch {}
    }
    throw sessionFileError(e, "写入新会话");
  } finally {
    if (srcFd !== null) { try { fs.closeSync(srcFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
  return newFile;
}

/** 测试可替换：返回 pi 包时用官方 SessionManager / 分支摘要；返回 null 时走明确降级路径。 */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi 包不可用:", e?.message);
    return null;
  }
}

export function bridgeCurrentSessionFile(bridge: any): string | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  return bridge.safeRead(() => (sm && typeof sm.getSessionFile === "function" && sm.getSessionFile() ? String(sm.getSessionFile()) : null), null);
}

/** 解析单个会话文件：头 256KB + 尾 64KB。
 *  尾扫描是必须的——`session_info`（改名）条目通常落在文件后段，只读头部会丢名字。 */
export function bridgeParseSessionFile(bridge: any, p: string, cur: string | null): any {
  let fd: any = null;
  try {
    const st = fs.statSync(p);
    const HEAD = Math.min(st.size, 256 * 1024);
    const TAIL = st.size > HEAD ? Math.min(65536, st.size - HEAD) : 0;
    fd = fs.openSync(p, "r");
    let text: string;
    if (st.size <= HEAD + TAIL) {
      // 头+尾已经覆盖整份文件（≤ 320KB）：一次读完，避免“头尾拼接”把边界行拆断/丢弃。
      text = readFdBytes(fd, st.size).toString("utf8");
    } else {
      const headBuf = Buffer.alloc(HEAD);
      fs.readSync(fd, headBuf, 0, HEAD, 0);
      text = headBuf.toString("utf8");
      const tailBuf = Buffer.alloc(TAIL);
      fs.readSync(fd, tailBuf, 0, TAIL, st.size - TAIL);
      const tailText = tailBuf.toString("utf8");
      // 尾部第一段通常从行中间开始：丢掉半行，接在头部之后的完整行才是连续的。
      const nl = tailText.indexOf("\n");
      text += "\n" + (nl >= 0 ? tailText.slice(nl + 1) : tailText);
    }
    let id: any = null;
    let created: any = null;
    let name: any = null;
    let firstUser: any = null;
    let parentSession: string | null = null;
    let msgCount = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "session") {
        id = e.id;
        created = e.timestamp;
        // 文件头 parentSession 是 fork 的权威父指针（pi 与本扩展冷 fork 都写），不靠标题/时间猜。
        if (typeof e.parentSession === "string" && e.parentSession) parentSession = e.parentSession.replace(/\\/g, "/");
      }
      else if (e.type === "message") {
        msgCount++;
        if (!firstUser && e.message && e.message.role === "user") { const t = msgText(e.message).trim(); if (t) firstUser = t; }
      } else if (e.type === "session_info" && e.name) { name = String(e.name).trim(); }
    }
    const self = p.replace(/\\/g, "/");
    return {
      id: id || path.basename(p).replace(/\.jsonl$/, ""),
      path: self,
      name: name || null,
      firstMessage: firstUser ? String(firstUser).slice(0, 80) : null,
      created: created || null,
      modified: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      messageCount: msgCount,
      // 头 256KB + 尾 64KB 都读了；只有中间真被跳过才算截断。
      // 旧写法 `st.size > HEAD` 会把 256KB~320KB 的小会话文件误标成 truncated（整份其实已读完）。
      truncated: st.size > HEAD + TAIL,
      parentSession,
      current: !!cur && cur === self,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** ================= 只读：会话列表 / Fork 点 / 树 / 统计（event ctx 即可执行） ================= */
export async function bridgeCmdListSessions(bridge: any, args: any) {
  // 官方 API 优先：SessionManager.list(cwd)（[探针 probe11]：每项 10 字段，
  // messageCount/firstMessage/name/created/modified 均为准确值）。失败回退 fs 扫描。
  const sm0 = bridge.ctx && bridge.ctx.sessionManager;
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (pkg && pkg.SessionManager && typeof pkg.SessionManager.list === "function") {
      const dir = bridge.sessionDir();
      // list() 要的是**项目 cwd**（不是会话目录）——[探针 probe11] 口径；传会话目录会返回空
      const list = (await pkg.SessionManager.list(bridge.cwd || process.cwd())) || [];
      const cur0 = bridge.safeRead(() => (sm0 && sm0.getSessionFile ? String(sm0.getSessionFile()).replace(/\\/g, "/") : null), null);
      const limit2 = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
      let out2: any[] = list.map((x: any) => ({
        id: x.id,
        path: String(x.path).replace(/\\/g, "/"),
        name: x.name ?? null,
        firstMessage: x.firstMessage ? String(x.firstMessage).slice(0, 80) : null,
        created: x.created ?? null,
        modified: x.modified ?? null,
        size: null,
        messageCount: Number(x.messageCount) || 0,
        truncated: false,
        parentSession: sessionParentPathOf(x),
        current: samePath(x.path, cur0, bridge.platform),
      }));
      const q2 = args && args.query ? String(args.query).trim().toLowerCase() : "";
      if (args && args.namedOnly) out2 = out2.filter((x: any) => !!x.name);
      if (q2) out2 = out2.filter((x: any) => String(x.name || "").toLowerCase().includes(q2) || String(x.firstMessage || "").toLowerCase().includes(q2) || String(x.id || "").toLowerCase().includes(q2));
      return { sessions: out2.slice(0, limit2), total: list.length, matched: out2.length, sessionDir: dir, source: "SessionManager.list" };
    }
  } catch (e: any) {
    log("SessionManager.list 不可用，回退 fs 扫描:", e?.message);
  }
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  // 单文件模式：resolveSession 按名字匹配用，避免每次全目录 readdir + 逐文件 stat
  if (args && typeof args.only === "string" && dir) {
    // only 也走路径监狱：不监狱的话 ../ 能读出会话目录以外的文件内容
    let p = "";
    try {
      p = bridge.jailSessionPath(path.join(dir, args.only));
    } catch {
      return { sessions: [], total: 0, sessionDir: dir };
    }
    const cur0 = sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null;
    const one = bridge.parseSessionFile(p, cur0);
    return { sessions: one ? [one] : [], total: one ? 1 : 0, sessionDir: dir };
  }
  // 默认 30、硬顶 200：原来的 100/500 会让最坏 500×256KB=128MB 同步读堵住命令通道
  const limit = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
  // runtime 失效时 sessionManager 的 getter 会直接抛（同文件 bindSession 的注释已说明）：
  // 裸访问会让整条只读命令失败，而目录列举本可以成功。
  const cur = bridge.safeRead(() => (sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null), null);
  let out: any[] = [];
  let total = 0;
  if (dir && fs.existsSync(dir)) {
    let ents: any[] = [];
    try {
      ents = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
        .map((e: any) => {
          try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
    } catch { ents = []; }
    total = ents.length;
    for (const ent of ents.slice(0, limit)) {
      const one = bridge.parseSessionFile(path.join(dir, ent.name), cur);
      if (one) out.push({ ...one, modified: new Date(ent.mtimeMs).toISOString() });
    }
  }
  // query / namedOnly 过滤（rpc-commands.md 无此参数，前端选择器要按名字/首条消息搜索）
  const q = args && args.query ? String(args.query).trim().toLowerCase() : "";
  const namedOnly = !!(args && args.namedOnly);
  let filtered = out;
  if (namedOnly) filtered = filtered.filter((x: any) => !!x.name);
  if (q) filtered = filtered.filter((x: any) => String(x.name || "").toLowerCase().includes(q) || String(x.firstMessage || "").toLowerCase().includes(q) || String(x.id || "").toLowerCase().includes(q));
  return { sessions: filtered, total, matched: filtered.length, sessionDir: dir };
}

/** 只读：会话正文搜索（R4-2）。只在宿主侧扫 sessionDir 内的 .jsonl——正文只经命令回包
 *  透传给发起的 viewer，relay 不落盘、不建索引（红线）。预算全部取 PROTOCOL.limits：
 *  文件数 / 总字节 / 自设 deadline / 单行字节上限 / 每会话命中与 snippet 上限 / 全局结果上限，任一到限
 *  即停并回 truncated:true + 已扫计数，绝不假装搜全。文件只从 sessionDir 枚举
 *  （readdir 的文件名拼路径），没有外部路径入口，监狱外文件天然搜不到。 */
export async function bridgeCmdSearchSessionBodies(bridge: any, args: any) {
  const L: any = PROTOCOL.limits as any;
  const query = typeof (args && args.query) === "string" ? args.query.trim() : "";
  if (query.length < L.bodySearchQueryMin) throw new RemoteError("bad_args", "搜索词至少 " + L.bodySearchQueryMin + " 个字");
  if (query.length > L.bodySearchQueryMax) throw new RemoteError("bad_args", "搜索词太长（上限 " + L.bodySearchQueryMax + " 字）");
  const needle = query.toLowerCase();
  const resultsMax = Math.max(1, Math.min(L.bodySearchResultsMax, Number(args && args.limit) || L.bodySearchResultsMax));
  const dir = bridge.sessionDir();
  if (!dir) return { query, results: [], truncated: false, scannedFiles: 0, totalFiles: 0 };
  let ents: { name: string; mtimeMs: number }[] = [];
  try {
    ents = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e: any) => {
        try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
  } catch { ents = []; }
  const totalFiles = ents.length;
  const deadline = Date.now() + L.bodySearchDeadlineMs;
  const results: any[] = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let truncated = false;
  const budgetHit = () => scannedBytes >= L.bodySearchBytesMax || Date.now() >= deadline;
  for (const ent of ents) {
    if (results.length >= resultsMax || scannedFiles >= L.bodySearchFilesMax || budgetHit()) { truncated = true; break; }
    const p = path.join(dir, ent.name);
    const hit = await bridge.scanSessionBody(p, needle, budgetHit, (n: number) => { scannedBytes += n; });
    if (hit.stopped) truncated = true;
    // 完整扫完才计入已扫：中途停（预算/deadline/读异常）的文件不算已扫，
    // 「已扫 X/Y」文案与 truncated 诚实态同口径（B-1/B-3）。
    else scannedFiles++;
    if (hit.matchCount > 0) {
      results.push({
        session: p.replace(/\\/g, "/"),
        id: hit.id || path.basename(ent.name, ".jsonl"),
        title: hit.name || hit.firstMessage || hit.id || path.basename(ent.name, ".jsonl"),
        cwd: hit.cwd || "",
        mtime: ent.mtimeMs,
        matchCount: hit.matchCount,
        snippets: hit.snippets,
      });
    }
  }
  if (scannedFiles < totalFiles) truncated = true;
  return { query, results, truncated, scannedFiles, totalFiles };
}

/** 扫单个会话文件：按字节块流式切行，只抽消息类条目文本（msgText 既有口径，单条先截到
 *  bodySearchEntryTextMax 再匹配——工具大块输出按条截断计入）。命中记 snippet：
 *  命中点前约 60 字上下文、整段压到 bodySearchSnippetChars，空白折叠成单行呈现文本。
 *  预算到限（字节/deadline）立刻停、读异常中断同理：stopped=true 让上层标 truncated，
 *  且上层只把 stopped=false（扫完或命中早停收尾）的文件计入已扫计数。
 *  B-2 加固（R5-1）：读法是裸字节块 + StringDecoder 切行——字节/deadline 检查点在
 *  每一块之后、任何单行物化之前；单行超 bodySearchLineMaxBytes 的巨行整行丢弃
 *  （丢弃其剩余字节直至下一个换行、不解析、超限行内的命中不计），置 lineSkipped
 *  并入 stopped——跳过的行没搜过，不假装搜全。跨块多字节字符由 StringDecoder
 *  兜住（半截字符先扣住、拼齐再吐），不会切出乱码。 */
export async function bridgeScanSessionBody(bridge: any, p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> {
  const L: any = PROTOCOL.limits as any;
  const lineMax = typeof L.bodySearchLineMaxBytes === "number" && L.bodySearchLineMaxBytes > 0 ? L.bodySearchLineMaxBytes : 4194304;
  let id: string | null = null;
  let cwd = "";
  let name: string | null = null;
  let firstMessage: string | null = null;
  let matchCount = 0;
  const snippets: { text: string; entryId?: string }[] = [];
  let stopped = false;
  let lineSkipped = false;
  let finished = false; // 命中早停收尾：结果已完整，不算 stopped（与旧逐行版 break 同义）

  // 单行处理：返回 false = 结果已完整、提前收尾。逐行语义与旧 readline 版逐字一致。
  const handleLine = (line: string): boolean => {
    if (!line.trim()) return true;
    let e: any;
    try { e = JSON.parse(line); } catch { return true; }
    if (!e || typeof e !== "object") return true;
    if (e.type === "session") {
      if (typeof e.id === "string" && e.id) id = e.id;
      if (typeof e.cwd === "string") cwd = e.cwd;
      return true;
    }
    if (e.type === "session_info") {
      if (e.name) name = String(e.name).trim() || name;
      return true;
    }
    if (e.type !== "message" && e.type !== "custom_message") return true;
    const raw = e.type === "message" ? msgText(e.message) : msgText(e);
    if (!raw) return true;
    if (!firstMessage && e.type === "message" && e.message && e.message.role === "user") {
      const t = raw.trim();
      if (t) firstMessage = t.slice(0, 80);
    }
    const text = raw.length > L.bodySearchEntryTextMax ? raw.slice(0, L.bodySearchEntryTextMax) : raw;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return true;
    if (matchCount < L.bodySearchMatchesPerSession) matchCount++;
    if (snippets.length < L.bodySearchSnippetsPerSession) {
      let start = Math.max(0, at - 60);
      if (at - start + needle.length > L.bodySearchSnippetChars) start = Math.max(0, at + needle.length - L.bodySearchSnippetChars);
      const snippet = text.slice(start, start + L.bodySearchSnippetChars).replace(/\s+/g, " ").trim();
      if (snippet) snippets.push(typeof e.id === "string" && e.id ? { text: snippet, entryId: e.id } : { text: snippet });
    }
    // 命中计数与 snippet 都到顶、且名字已捡到：这个文件剩下的行不可能再改变结果，
    // 提前收尾（不算 stopped——按协议上限，结果已经完整）。名字没捡到时继续走，
    // session_info 常在尾段；字节照样计入预算，预算到限仍会停。
    if (name && matchCount >= L.bodySearchMatchesPerSession && snippets.length >= L.bodySearchSnippetsPerSession) return false;
    return true;
  };

  const stream = fs.createReadStream(p);
  const decoder = new StringDecoder("utf8");
  let pending = "";        // 当前行已解码、尚未成行的部分
  let pendingBytes = 0;    // pending 的字节数（与 lineMax 同口径计账）
  let discarding = false;  // 当前行已超限：丢弃其剩余字节直到下一个换行
  try {
    for await (const chunk of stream) {
      addBytes((chunk as Buffer).length);
      if (budgetHit()) { stopped = true; break; }
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (discarding) {
          if (nl < 0) { rest = ""; break; }
          discarding = false;
          rest = rest.slice(nl + 1);
          continue;
        }
        if (nl < 0) {
          if (rest) {
            const n = Buffer.byteLength(rest, "utf8");
            if (pendingBytes + n > lineMax) {
              lineSkipped = true;
              discarding = true;
              pending = "";
              pendingBytes = 0;
            } else {
              pending += rest;
              pendingBytes += n;
            }
          }
          break;
        }
        const seg = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (pendingBytes + Buffer.byteLength(seg, "utf8") > lineMax) {
          lineSkipped = true;
          pending = "";
          pendingBytes = 0;
          continue;
        }
        let line = pending + seg;
        pending = "";
        pendingBytes = 0;
        if (line.endsWith("\r")) line = line.slice(0, -1); // \r\n 与旧 readline(crlfDelay) 同口径
        if (!handleLine(line)) { finished = true; break; }
      }
      if (finished) break;
    }
    if (!stopped && !finished) {
      // 文件末尾：解码器残余 + 没有换行收尾的最后一行
      const tail = decoder.end();
      if (!discarding) {
        if (tail) {
          const n = Buffer.byteLength(tail, "utf8");
          if (pendingBytes + n > lineMax) { lineSkipped = true; pending = ""; pendingBytes = 0; }
          else { pending += tail; pendingBytes += n; }
        }
        if (pending) handleLine(pending);
      }
    }
  } catch {
    // 读到一半文件被删/换：已命中的照常回、不整单失败，但这文件没扫完——置 stopped
    // 让上层标 truncated。哪怕它是最后一个文件（已扫计数兜底判断不到）也不假装搜全。
    stopped = true;
  } finally {
    try { stream.destroy(); } catch {}
  }
  if (lineSkipped) stopped = true;
  return { id, cwd, name, firstMessage, matchCount, snippets, stopped };
}

export function bridgeCmdGetForkMessages(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getBranch === "function"
    ? sm.getBranch()
    : sm && typeof sm.getEntries === "function"
      ? sm.getEntries()
      : null;
  if (!Array.isArray(entries)) return { messages: [] };
  const out: any[] = [];
  for (const e of entries) {
    if (e && e.type === "message" && e.message && e.message.role === "user") {
      const t = msgText(e.message).trim();
      if (t) out.push({ entryId: e.id, text: t.slice(0, 120) });
    }
  }
  return { messages: out };
}

/** 会话树。默认节点里的 entry 只给轻量字段（id/parentId/type/timestamp/role/preview/customType）：
 *  完整条目让结果随会话线性增长（长会话轻松超过单帧上限），树导航也用不到正文。
 *  args.full=true 时给完整条目（图片照例降级）。 */
export function bridgeCmdGetTree(bridge: any, args?: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getTree !== "function") return { tree: [], leafId: null };
  let r: any = null;
  try { r = sm.getTree(); } catch (e: any) { return { tree: [], leafId: null, error: e?.message }; }
  const raw = Array.isArray(r) ? r : (r && r.tree) || [];
  const leafId = r && r.leafId !== undefined ? r.leafId : (typeof sm.getLeafId === "function" ? sm.getLeafId() : null);
  const full = !!(args && args.full);
  const lite = (e: any) => {
    if (!e || typeof e !== "object") return e;
    const o: any = { id: e.id, parentId: e.parentId ?? null, type: e.type, timestamp: e.timestamp };
    const m = e.type === "message" ? e.message : null;
    if (m && m.role) o.role = m.role;
    if (e.customType) o.customType = e.customType;
    const text = m ? msgText(m) : typeof e.summary === "string" ? e.summary : e.type === "custom_message" ? msgText(e) : "";
    if (text) o.preview = text.trim().slice(0, 120);
    return o;
  };
  // 重建节点（不改 pi 返回的对象）。显式栈先序遍历：树深度 = 分支长度，长会话递归会爆栈
  const tree: any[] = [];
  const byId = new Map<string, any>();
  const st: { list: any[]; i: number; dest: any[] }[] = [{ list: raw, i: 0, dest: tree }];
  while (st.length) {
    const top = st[st.length - 1];
    if (top.i >= top.list.length) { st.pop(); continue; }
    const nd = top.list[top.i++];
    if (!nd || typeof nd !== "object") continue;
    const node: any = { ...nd, entry: full ? shrinkEntryDeep(nd.entry) : lite(nd.entry), children: [] };
    top.dest.push(node);
    const id = nd.entry && nd.entry.id ? String(nd.entry.id) : null;
    if (id) byId.set(id, node);
    if (Array.isArray(nd.children) && nd.children.length) st.push({ list: nd.children, i: 0, dest: node.children });
  }
  // 活动路径（root → leaf 的 entry id 链）：pi 的 get_tree 不给 isOnActivePath，这里服务端算好
  const path: string[] = [];
  const onPath = new Set<string>();
  let cur: any = leafId ? byId.get(String(leafId)) : null;
  let guard = 0;
  while (cur && guard++ < 1000000) {
    const id = String(cur.entry.id);
    path.push(id);
    onPath.add(id);
    const pid = cur.entry.parentId;
    cur = pid ? byId.get(String(pid)) : null;
  }
  path.reverse();
  for (const [id, node] of byId) node.onPath = onPath.has(id);
  return { tree, leafId: leafId ?? null, path };
}

/** pi 的会话目录（路径监狱的基准） */
export function bridgeSessionDir(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
    return dir && fs.existsSync(dir) ? String(dir) : null;
  } catch {
    return null;
  }
}

export function bridgeResolveSessionJailPath(bridge: any, p: string, allowSiblingProjects: boolean): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "拿不到会话目录，拒绝切换会话");
  const abs = path.resolve(p);
  const b = path.resolve(base);
  // Windows 盘符/目录大小写可能不同（pi 给的 D:\Users\...，调用方传 d:\users\...），macOS 同样不分大小写：统一小写后再比，别把合法路径判越界
  const ci = caseInsensitivePaths(bridge.platform);
  const eqOrInside = (candidate: string, dir: string) => {
    const c = ci ? candidate.toLowerCase() : candidate;
    const d = ci ? dir.toLowerCase() : dir;
    return c === d || c.startsWith(d + path.sep.toLowerCase());
  };
  const isProjectFolder = (dirPath: string) => {
    const name = path.basename(dirPath);
    const parent = path.basename(path.dirname(dirPath));
    return name.startsWith("--") && (ci ? parent.toLowerCase() === "sessions" : parent === "sessions");
  };
  const inSiblingProject = (candidate: string, baseDir: string, useRealRoot: boolean) => {
    if (!allowSiblingProjects || !isProjectFolder(baseDir)) return false;
    const rootRaw = path.dirname(baseDir);
    const sessionsRoot = useRealRoot ? fs.realpathSync(rootRaw) : rootRaw;
    const parent = path.dirname(candidate);
    const folder = path.basename(parent);
    const grandParent = path.dirname(parent);
    if (!folder.startsWith("--") || !folder.endsWith("--") || folder.length <= 4) return false;
    return ci
      ? grandParent.toLowerCase() === sessionsRoot.toLowerCase()
      : grandParent === sessionsRoot;
  };

  if (!eqOrInside(abs, b) && !inSiblingProject(abs, b, false)) {
    throw new RemoteError("bad_args", "会话路径越界（必须在 " + base + " 内）");
  }
  if (!abs.toLowerCase().endsWith(".jsonl")) throw new RemoteError("bad_args", "只支持 .jsonl 会话文件");
  // existsSync 会把 EACCES 也当成“不存在”：先 stat，权限错误要原样报出来。
  let st: any;
  try { st = fs.statSync(abs); } catch (e: any) {
    if (e && e.code === "ENOENT") throw new RemoteError("not_found", "会话文件不存在：" + abs);
    throw sessionFileError(e, "读取会话文件");
  }
  if (!st.isFile()) throw new RemoteError("bad_args", "不是普通会话文件：" + abs);
  // 符号链接可能在 sessionDir 内指向外面：真实路径也必须在允许的监狱范围内。
  try {
    const realAbs = fs.realpathSync(abs);
    const realBase = fs.realpathSync(b);
    if (!eqOrInside(realAbs, realBase) && !inSiblingProject(realAbs, b, true)) {
      throw new RemoteError("bad_args", "会话路径越界（符号链接指向 " + realAbs + "）");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    throw sessionFileError(e, "检查会话路径");
  }
  return abs;
}

/** 路径监狱：把任意输入收敛成 sessionDir 内的绝对 .jsonl 路径，越界即抛错 */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, false);
}

/** 未载入会话文件操作的路径监狱：允许当前 sessionDir，或当当前处于 sessions/--cwd-- 下时允许同级 --*-- 项目目录 */
export function bridgeJailInactiveSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, true);
}

/** 轻量解析会话标识（id 或名字 → path）：先按文件名匹配（文件名含 sessionId），命中不了再限量扫内容 */
export function bridgeResolveSession(bridge: any, q: string): any {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  if (!dir || !fs.existsSync(dir)) return null;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f: string) => f.endsWith(".jsonl")); } catch { return null; }
  const byName = names.find((f) => f.replace(/\.jsonl$/, "") === q || f === q || f.replace(/\.jsonl$/, "").endsWith("_" + q));
  if (byName) return { path: path.join(dir, byName).replace(/\\/g, "/") };
  // 名字匹配：只扫最近 NAME_SCAN_FILES 个会话（原实现循环体不用 ent 且首轮 break = 死循环，
  // 且每次调用都读最多 500 个文件，聚合可达 ~128MB 同步读，堵住命令通道）
  try {
    const ents = names
      .map((f: string) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a: any, b: any) => b.m - a.m)
      .slice(0, NAME_SCAN_FILES);
    for (const ent of ents) {
      const one = bridge.parseSessionFile(path.join(dir, ent.f), null);
      if (one && one.name === q) return one;
    }
  } catch {}
  return null;
}

/** 会话操作参数归一化：**远端命令与手动 /pi-remote 必须走同一条路**，
 *  否则两条路径的默认值/校验会漂移（手动 fork 不带参曾传 null，与远端行为不一致）。 */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: String(a.parentSession) } : {};
  if (kind === "switch_session") {
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "switch_session 需要 sessionPath（先用 list_sessions 拿路径）");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "找不到会话：" + p + "（用 list_sessions 拿可用会话）");
      p = hit.path;
    }
    // 路径监狱：无论直接传 .jsonl 还是经 resolveSession 解析，最终文件必须落在 sessionDir 内
    return { sessionPath: bridge.jailSessionPath(p) };
  }
  if (kind === "fork") {
    let entryId = a.entryId ? String(a.entryId) : "";
    if (!entryId) {
      const ms = bridge.cmdGetForkMessages().messages;
      if (!ms.length) throw new RemoteError("not_found", "会话中没有 user 消息可 fork");
      entryId = ms[ms.length - 1].entryId; // 默认 fork 最后一条 user 消息
    }
    const out: any = { entryId };
    if (a.position === "at" || a.position === "before") out.position = a.position;
    return out;
  }
  if (kind === "navigate_tree") {
    let targetId = String(a.targetId || a.entryId || "").trim();
    if (!targetId) {
      // 不带参时默认跳到当前叶（等价于"刷新到模型当前所见"），与远端语义一致
      const tree = bridge.cmdGetTree();
      if (!tree || !tree.leafId) throw new RemoteError("bad_args", "navigate_tree 需要 targetId（用 get_tree 拿节点 id）");
      targetId = String(tree.leafId);
    }
    const out: any = { targetId };
    // 与 pi 的 navigateTree(targetId, {summarize}) 同名参数；只有明确 true 才生成摘要，
    // 缺省/旧客户端保持原来的直接跳转（不伪造上游没有的默认值）。
    if (a.summarize === true) out.summarize = true;
    return out;
  }
  if (kind === "clone") return {};
  throw new RemoteError("unsupported", "不支持的操作：" + kind);
}

/** 换会话或跳树前先等当前回答停下来。空闲时不调用 abort。
 *  正在输出时走现有 cmdAbort（内部最多等 10 秒）；到点仍不空闲就报 busy，调用方不得改会话。
 *  压缩中跳树会和摘要写入打架：直接报 busy，不 abort，不写分支摘要。 */
export async function bridgeSettleBeforeSessionOp(bridge: any, kind: string): Promise<void> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi 正在压缩上下文，不能跳转");
  }
  if (bridge.isIdleNow()) return;
  await bridge.cmdAbort();
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "会话仍在输出，未切换");
}

/** ================= 会话操作：直接执行，无需本机确认 ================= */
/** 远端命令与终端里输命令**完全等价**：直接改 SessionManager，不排队、不要求本机按键。
 *
 *  背景：早先以为"pi 的会话替换 API 只在命令上下文可用"，于是做成
 *  "远程入队 → 本机按 Ctrl+Alt+S → 才真执行"。实测（见 tests/probe3-ext.ts）：
 *  `ctx.sessionManager` 上本来就有 newSession/setSessionFile/createBranchedSession/branch，
 *  在 WebSocket 回调这种**非 pi 生命周期**的上下文里直接调用完全不会死锁，
 *  而且运行时确实跟着切（下一条 prompt 落进新会话/新分支），与终端行为一致。
 *
 *  注意：这些操作**不会触发 session_start**，所以完成后必须自己重新绑定房间 + 推快照，
 *  否则镜像还停在旧会话/旧分支上。 */
/** 找 pi 的公开 navigateTree：命令上下文（ExtensionCommandContext）优先；AgentSession / 未来
 *  可能挂到 ctx 上的同名额也可用。事件/WS 回调的普通 ExtensionContext 在 pi 1.3 没有该方法，
 *  返回 null 时由调用方走等价的手动实现（不会伪造钩子）。 */
export function bridgeResolveNavigateTree(bridge: any, commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null {
  let ctxSm: any = null;
  try { ctxSm = bridge.ctx && bridge.ctx.sessionManager; } catch {}
  const owners: any[] = [commandCtx, bridge.ctx, ctxSm, bridge.pi];
  for (const owner of owners) {
    if (!owner) continue;
    try {
      if (typeof owner.navigateTree === "function") {
        return (targetId: string, options?: any) => owner.navigateTree(targetId, options);
      }
      const session = owner.session || owner.agentSession;
      if (session && typeof session.navigateTree === "function") {
        return (targetId: string, options?: any) => session.navigateTree(targetId, options);
      }
    } catch {
      // getter 在 runtime 失效时可能抛：换下一个候选
    }
  }
  return null;
}

/** pi navigateTree 抛出的错误 → 协议错误码。保持真实原因，不把“没模型”伪装成内部错误。 */
export function bridgeNavigateTreeError(bridge: any, e: any): RemoteError {
  if (e instanceof RemoteError) return e;
  const msg = String((e && e.message) || e || "未知错误");
  if (/no model/i.test(msg)) return new RemoteError("no_model", "pi 未选择模型，无法生成分支摘要；可改用直接跳转");
  if (/not found/i.test(msg)) return new RemoteError("not_found", "找不到要跳转的节点");
  if (/wait for the current|compaction|navigat.*finish|streaming/i.test(msg)) return new RemoteError("busy", msg);
  if (/abort|cancel/i.test(msg)) return new RemoteError("timeout", "分支摘要已中止，未跳转");
  return new RemoteError("internal", "跳转失败：" + msg);
}

function branchLastModelMeta(branch: any[]): { lastModel: { provider?: string; modelId: string } | null; lastThinkingLevel: string | null } {
  let lastModel: { provider?: string; modelId: string } | null = null;
  let lastModelChange: { provider?: string; modelId: string } | null = null;
  let lastThinkingLevel: string | null = null;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const modelId = typeof entry.modelId === "string" ? entry.modelId.trim() : typeof entry.model === "string" ? entry.model.trim() : "";
      if (modelId) {
        const next = provider ? { provider, modelId } : { modelId };
        lastModelChange = next;
        lastModel = next;
      }
    } else if (entry.type === "thinking_level_change") {
      const lvl = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel.trim() : typeof entry.level === "string" ? entry.level.trim() : "";
      if (lvl) lastThinkingLevel = lvl;
    } else if (entry.type === "message" && entry.message && entry.message.role === "assistant") {
      const msg = entry.message;
      const modelId = typeof msg.modelId === "string" ? msg.modelId.trim() : typeof msg.model === "string" ? msg.model.trim() : "";
      let provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      if (!provider && modelId && lastModelChange && lastModelChange.modelId === modelId && lastModelChange.provider) {
        provider = lastModelChange.provider;
      }
      if (modelId) lastModel = provider ? { provider, modelId } : { modelId };
      const msgThinking = typeof msg.thinkingLevel === "string" ? msg.thinkingLevel.trim() : "";
      if (msgThinking) lastThinkingLevel = msgThinking;
    }
  }
  return { lastModel, lastThinkingLevel };
}

function resolveRegistryModel(bridge: any, provider?: string, modelId?: string): any {
  if (!modelId) return null;
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return null;
  if (provider && typeof mr.find === "function") {
    try {
      const hit = mr.find(provider, modelId);
      if (hit) return hit;
    } catch {}
  }
  const lists: any[][] = [];
  try { if (typeof mr.getAvailable === "function") lists.push(mr.getAvailable() || []); } catch {}
  try { if (typeof mr.getAll === "function") lists.push(mr.getAll() || []); } catch {}
  for (const list of lists) {
    for (const m of list) {
      if (!m) continue;
      const mId = String(m.modelId || m.id || "");
      const mProv = String(m.provider || "");
      if (provider ? (mProv === provider && mId === modelId) : mId === modelId) return m;
    }
  }
  return null;
}

async function applySessionModelAfterOp(bridge: any, kind: string, sm: any): Promise<void> {
  if (kind !== "new_session" && kind !== "switch_session") return;
  if (!bridge.pi || typeof bridge.pi.setModel !== "function") return;
  let desiredModel: { provider?: string; modelId: string } | null = null;
  let desiredThinking: string | null = null;
  const defaultDef = (() => {
    const fromBridge = typeof bridge._defaultModelSetting === "function" ? bridge._defaultModelSetting() : null;
    if (fromBridge && fromBridge.provider && fromBridge.id) {
      return { provider: String(fromBridge.provider), modelId: String(fromBridge.id) };
    }
    return null;
  })();
  const defaultThinking = (() => {
    try {
      const fp = settingsFilePath();
      if (fp && fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
        if (st.mtimeMs > startedAt) {
          const disk = settingsReadFile(fp).settings || {};
          if (typeof disk.defaultThinkingLevel === "string" && disk.defaultThinkingLevel.trim()) {
            return disk.defaultThinkingLevel.trim();
          }
        }
      }
    } catch {}
    const lvl = typeof bridge._settingOr === "function" ? bridge._settingOr("defaultThinkingLevel", null) : null;
    return typeof lvl === "string" && lvl.trim() ? lvl.trim() : null;
  })();

  if (kind === "new_session") {
    desiredModel = defaultDef;
    desiredThinking = defaultThinking;
  } else if (kind === "switch_session") {
    const branch = sm && typeof sm.getBranch === "function" ? bridge.safeRead(() => sm.getBranch(), []) || [] : [];
    const meta = branchLastModelMeta(branch);
    desiredModel = meta.lastModel || defaultDef;
    desiredThinking = meta.lastThinkingLevel || (!meta.lastModel ? defaultThinking : null);
  }

  let target = desiredModel ? resolveRegistryModel(bridge, desiredModel.provider, desiredModel.modelId) : null;
  if (!target && kind === "switch_session" && desiredModel !== defaultDef && defaultDef) {
    target = resolveRegistryModel(bridge, defaultDef.provider, defaultDef.modelId);
  }
  if (target) {
    const cur = bridge.ctx ? bridge.ctx.model : null;
    const sameModel = cur && String(cur.provider || "") === String(target.provider || "") && String(cur.modelId || cur.id || "") === String(target.modelId || target.id || "");
    if (!sameModel) {
      try { await bridge.pi.setModel(target); } catch (e: any) { log("切换会话后应用模型失败（已忽略）:", e?.message); }
    }
  }
  if (desiredThinking && typeof bridge.pi.setThinkingLevel === "function") {
    try {
      const curLvl = typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
      if (curLvl !== desiredThinking) await bridge.pi.setThinkingLevel(desiredThinking);
    } catch (e: any) {
      log("切换会话后应用思考等级失败（已忽略）:", e?.message);
    }
  }
}

export async function bridgeRunSessionOp(bridge: any, kind: string, args: any, commandCtx?: any): Promise<any> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi 正在压缩上下文，不能跳转");
  }
  const opArgs = bridge.normalizeOpArgs(kind, args || {});
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "当前上下文不可用（runtime 可能已失效），请重试");
  await bridge.settleBeforeSessionOp(kind);
  const before = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  const norm = (p: any) => (p ? String(p).replace(/\\/g, "/") : null);
  const readSessionId = () => {
    const sid = bridge.safeRead(() => (typeof sm.getSessionId === "function" ? sm.getSessionId() : null), null);
    return sid ? String(sid) : null;
  };

  if (kind === "navigate_tree" && opArgs.summarize) {
    // 优先走 pi 的公开 navigateTree：它内部会发 session_before_tree / session_tree，
    // 其他扩展的钩子与终端 /tree 自然一致。pi 1.3 只在命令上下文/AgentSession 上暴露它，
    // 事件/WS 回调的 ctx 没有；拿不到才走下面的等价手动实现（说明见报告）。
    const navigate = bridge.resolveNavigateTree(commandCtx);
    if (navigate) {
      bridge.snapshotPreSwitchContext(sm);
      let result: any;
      try {
        result = await navigate(opArgs.targetId, { summarize: true });
      } catch (e: any) {
        throw bridge.navigateTreeError(e);
      }
      if (result && result.cancelled) {
        // 摘要被中止（aborted）不是“用户取消跳转”：沿用扩展原来的 timeout 语义，别伪装成已跳转。
        if (result.aborted) throw new RemoteError("timeout", "分支摘要已中止，未跳转");
        return { ok: true, cancelled: true, kind, sessionFile: norm(before), summarize: true, summary: false };
      }
      bridge.markSessionContextDirty(commandCtx);
      // 成功换代由 pi 的 session_tree 事件驱动（forward 里 bumpEpoch），这里不能再 bump 一次。
      const entry = result && result.summaryEntry;
      const details = entry && entry.details;
      const out: any = {
        ok: true,
        cancelled: false,
        kind,
        sessionFile: norm(before),
        sessionId: readSessionId(),
        summarize: true,
        summary: !!(entry && typeof entry.summary === "string" && entry.summary),
      };
      if (entry && typeof entry.summary === "string") out.summaryChars = entry.summary.length;
      if (details && Array.isArray(details.readFiles)) out.readFiles = details.readFiles.length;
      if (details && Array.isArray(details.modifiedFiles)) out.modifiedFiles = details.modifiedFiles.length;
      return out;
    }
    // 兜底：pi 版本/上下文没有公开 navigateTree。摘要算法与 AgentSession 内部一致，但钩子不会触发；
    // 生成失败时不改叶（原子性），只有 branchWithSummary 成功才换代。
    const extra = await bridge.navigateTreeWithSummary(opArgs.targetId, commandCtx);
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: norm(before), sessionId: readSessionId(), summarize: true, ...extra };
  }

  bridge.snapshotPreSwitchContext(sm);
  let newFile: string | null = null;
  let forkText: string | null = null;
  if (kind === "new_session") {
    const r = sm.newSession(opArgs.parentSession ? { parentSession: opArgs.parentSession } : {});
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "switch_session") {
    sm.setSessionFile(opArgs.sessionPath);
    newFile = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "fork") {
    // 官方 fork 语义：position==="before"（或未显式传 position 时的 user 消息）停在所选条目的 parentId
    // 并回填用户输入；position==="at"（或非 user 条目缺省）停在所选条目本身且不回填 text。
    const entries = typeof sm.getEntries === "function" ? (bridge.safeRead(() => sm.getEntries(), []) || []) : [];
    const selectedEntry = entries.find((e: any) => e && String(e.id) === String(opArgs.entryId))
      || (typeof sm.getEntry === "function" ? bridge.safeRead(() => sm.getEntry(opArgs.entryId), null) : null);
    const isUser = !!(selectedEntry?.type === "message" && selectedEntry?.message?.role === "user");
    const pos = opArgs.position || (isUser ? "before" : "at");
    if (pos === "before") {
      forkText = isUser ? (msgText(selectedEntry.message).trim() || null) : null;
      const r = selectedEntry?.parentId
        ? sm.createBranchedSession(selectedEntry.parentId)
        : sm.newSession(before ? { parentSession: before } : {});
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    } else {
      const r = sm.createBranchedSession(opArgs.entryId);
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    }
  } else if (kind === "clone") {
    // pi RPC clone：把当前活动分支原样复制进一个新会话。
    // pi 的对应原语就是 createBranchedSession(当前叶)（probe 实测存在）。
    const leaf = typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
    if (!leaf) throw new RemoteError("not_found", "当前会话为空，无法 clone");
    const r = sm.createBranchedSession(leaf);
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "navigate_tree") {
    sm.branch(opArgs.targetId); // 同一会话，只把活动叶切到目标节点
  } else {
    throw new RemoteError("unsupported", "不支持的操作：" + kind);
  }

  bridge.markSessionContextDirty(commandCtx);
  const beforeN = norm(before);
  const afterN = norm(newFile);

  if (kind === "navigate_tree") {
    // 换分支：房间 id 与会话文件都不变，但内容全变 → 换代（relay reset 存储 → 回 0 条 → 推新分支全量）
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: beforeN, sessionId: readSessionId() };
  }

  // 换会话：先对齐目标会话模型（已有会话恢复最后模型，新会话恢复默认模型），再下线旧房间并重新绑定
  try {
    await applySessionModelAfterOp(bridge, kind, sm);
  } catch (e: any) {
    log("换会话后对齐模型失败（已忽略）:", e?.message);
  }
  if (beforeN && afterN && beforeN !== afterN) {
    bridge.flushPending();
    bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  }
  try {
    bridge.bindSession(bridge.ctx, { preserveContextDirty: true });
  } catch (e: any) {
    log("换会话后重新绑定失败:", e?.message);
  }
  const out: any = { ok: true, cancelled: false, kind, sessionFile: afterN || beforeN, sessionId: readSessionId() };
  if (kind === "fork" && forkText) out.text = forkText;
  return out;
}

/** 跳树并总结被放弃的分支（**兜底路径**：仅当 resolveNavigateTree() 拿不到公开 API 时使用）。
 *
 *  pi 1.3 的 AgentSession.navigateTree(targetId, {summarize}) 只通过 ExtensionCommandContext /
 *  AgentSession 暴露，事件 ctx 与 WebSocket 回调里没有这个方法。此时这里直接调用 pi 导出的
 *  collectEntriesForBranchSummary + generateBranchSummary（与 AgentSession 内部同一条实现），
 *  成功后用 SessionManager.branchWithSummary 落一条 branch_summary。
 *
 *  已知差异：这条兜底路径不会触发其他扩展的 session_before_tree / session_tree 钩子（没有公开的
 *  emit 入口，无法在不改 pi 的前提下手动触发）；能拿到公开 API 时走上面的 navigateTree。
 *
 *  与终端 /tree 的差异：终端选中 user message 时会把叶移到它的 parent 并把原文放回编辑器；
 *  本扩展的历史语义一直是“叶移到所选节点”，这里保持该语义，只额外附加摘要，避免同类节点
 *  在“直接跳转/跳转并总结”两种模式下落到不同位置。
 */
export async function bridgeNavigateTreeWithSummary(bridge: any, targetId: string, commandCtx?: any): Promise<any> {
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getLeafId !== "function" || typeof sm.branchWithSummary !== "function" || typeof sm.getEntry !== "function") {
    throw new RemoteError("not_ready", "当前上下文不支持带摘要的跳转");
  }
  const target = bridge.safeRead(() => sm.getEntry(targetId), null);
  if (!target) throw new RemoteError("not_found", "找不到要跳转的节点：" + targetId);
  const oldLeaf = bridge.safeRead(() => sm.getLeafId(), null);
  if (oldLeaf && String(oldLeaf) === String(targetId)) return { summary: false, noop: true };

  const pkg = await bridge.loadPiPackage();
  const collect = pkg && typeof pkg.collectEntriesForBranchSummary === "function" ? pkg.collectEntriesForBranchSummary : null;
  const generate = pkg && typeof pkg.generateBranchSummary === "function" ? pkg.generateBranchSummary : null;
  if (!collect || !generate) {
    throw new RemoteError("unsupported", "当前 pi 版本没有分支摘要接口（需要 collectEntriesForBranchSummary / generateBranchSummary）；请升级 pi，或改用直接跳转");
  }
  let entries: any[] = [];
  try {
    const prep = collect(sm, oldLeaf, targetId);
    entries = prep && Array.isArray(prep.entries) ? prep.entries : [];
  } catch (e: any) {
    throw new RemoteError("internal", "收集待总结分支失败：" + String((e && e.message) || e));
  }
  if (!entries.length) {
    // 没有可总结的条目（例如旧叶为空），仍然完成跳转，不能把“没摘要”当成“已成功总结”。
    bridge.snapshotPreSwitchContext(sm);
    try { sm.branch(targetId); } catch (e: any) {
      throw new RemoteError("internal", "跳转失败：" + String((e && e.message) || e));
    }
    bridge.markSessionContextDirty(commandCtx);
    return { summary: false, noop: false };
  }

  const model = bridge.ctx ? bridge.ctx.model : null;
  if (!model) throw new RemoteError("no_model", "pi 未选择模型，无法生成分支摘要；可改用直接跳转");

  // 认证与 pi 内部同源：模型注册表按 provider 解析；拿不到就交给 provider 自己的环境变量。
  let auth: any = {};
  try {
    const registry: any = bridge.ctx ? bridge.ctx.modelRegistry : null;
    if (registry && typeof registry.getApiKeyAndHeaders === "function") {
      const resolved = await registry.getApiKeyAndHeaders(model);
      if (resolved && resolved.ok) auth = resolved;
    }
  } catch (e: any) {
    log("分支摘要取认证失败（继续尝试环境变量）:", e?.message);
  }

  // relay 对 summarize 的 timeout 是 120s；这里留 10s 余量，超时就中止且不写摘要。
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 110000);
  if (timer.unref) timer.unref();
  let result: any = null;
  try {
    result = await generate(entries, {
      model,
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      signal: ac.signal,
    });
  } catch (e: any) {
    if (ac.signal.aborted) throw new RemoteError("timeout", "分支摘要超时，未跳转");
    throw new RemoteError("internal", "生成分支摘要失败：" + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  if (ac.signal.aborted || (result && result.aborted)) throw new RemoteError("timeout", "分支摘要已中止，未跳转");
  if (result && result.error) throw new RemoteError("internal", "生成分支摘要失败：" + String(result.error));
  const summary = String((result && result.summary) || "").trim();
  if (!summary) throw new RemoteError("internal", "分支摘要为空，未跳转");

  bridge.snapshotPreSwitchContext(sm);
  try {
    sm.branchWithSummary(targetId, summary, {
      readFiles: Array.isArray(result.readFiles) ? result.readFiles : [],
      modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles : [],
    }, false, result.usage);
  } catch (e: any) {
    throw new RemoteError("internal", "写入分支摘要失败：" + String((e && e.message) || e));
  }
  bridge.markSessionContextDirty(commandCtx);
  return {
    summary: true,
    summaryChars: summary.length,
    readFiles: Array.isArray(result.readFiles) ? result.readFiles.length : 0,
    modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles.length : 0,
  };
}

/** 手动入口 /pi-remote：与远端命令走同一个 runSessionOp，行为完全一致 */
export async function bridgeRunManualOp(bridge: any, manualArgs: string, cmdCtx: any): Promise<any> {
  const m = String(manualArgs || "").trim();
  if (!m) {
    bridge.notifySafe(cmdCtx, `用法：/pi-remote [status | online | offline | new | switch <路径> | fork [entryId] | goto <entryId>]`, "warning");
    return { ok: false, error: "缺少参数" };
  }
  const sp = m.split(/\s+/);
  const kind = sp[0];
  const rest = sp.slice(1).join(" ").trim();
  try {
    if (kind === "status") {
      const idn = deviceIdentity(process.env, bridge.platform);
      const attach = attachDiagState(process.env, Date.now());
      const connState = bridge.authed ? "在线" : bridge.connected ? "鉴权中" : "离线";
      const attachState = attach.active ? "窗口已开" : "窗口未开";
      const summary = `Pi-Remote ${connState} · 设备 ${idn.deviceName}${idn.deviceId ? ` (${idn.deviceId.slice(0, 8)})` : ""} · ${attachState} · relay ${relayUrlOf(process.env)}`;
      bridge.notifySafe(cmdCtx, summary, bridge.authed ? "info" : "warning");
      return { ok: true, status: connState, attach, device: idn, relay: relayUrlOf(process.env) };
    }
    if (kind === "online") {
      bridge.autoStopped = false;
      bridge.autoAttachLastAt = 0;
      bridge.evaluateGate("manual-online");
      bridge.notifySafe(cmdCtx, "Pi-Remote：正在上线连接...", "info");
      return { ok: true };
    }
    if (kind === "offline") {
      bridge.autoStopped = true;
      const stopped = stopAttachWindow(process.env);
      bridge.suspendConnection();
      bridge.notifySafe(
        cmdCtx,
        stopped.stopped ? `Pi-Remote：已断开并停止后台 attach (pid=${stopped.pid})` : "Pi-Remote：当前会话已离线",
        "info",
      );
      return { ok: true, stopped };
    }
    // 命令上下文（ExtensionCommandContext）里有 pi 的公开 navigateTree；传给 runSessionOp，
    // 让手动 /pi-remote goto 与终端一样触发 session_before_tree / session_tree。
    if (kind === "new" || kind === "new_session") return await bridge.runSessionOp("new_session", {}, cmdCtx);
    if (kind === "switch" || kind === "switch_session" || kind === "resume") {
      if (!rest) throw new Error("用法：/pi-remote switch <sessionPath 或会话 id>");
      return await bridge.runSessionOp("switch_session", { sessionPath: rest }, cmdCtx);
    }
    if (kind === "fork") return await bridge.runSessionOp("fork", { entryId: rest || undefined }, cmdCtx);
    if (kind === "goto" || kind === "navigate_tree") {
      if (!rest) throw new Error("用法：/pi-remote goto <entryId>");
      return await bridge.runSessionOp("navigate_tree", { targetId: rest }, cmdCtx);
    }
    throw new Error("用法：/pi-remote [status | online | offline | new | switch <路径> | fork [entryId] | goto <entryId>]");
  } catch (e: any) {
    bridge.notifySafe(cmdCtx, String((e && e.message) || e), "error");
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function bridgeNotifySafe(bridge: any, ctx: any, text: string, level?: string) {
  const ui = (ctx && ctx.ui) || (bridge.ctx && bridge.ctx.ui);
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const r = ui.notify(text, level || "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}

export function bridgeNotifyRemote(bridge: any, text: string) {
  const ui = bridge.ctx && bridge.ctx.ui;
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const short = text.length > 60 ? `${text.slice(0, 60)}…` : text;
    const r = ui.notify(`📱 远程消息：${short}`, "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}

// ================ [source: extension/src/bridge-transport.ts] ================
export function registerBridgePidFile(bridge: any, env: any = process.env, opts: { pid?: number; ppid?: number; cwd?: string; pollMs?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const raw = env && typeof env.PI_REMOTE_PID_FILE === "string" ? env.PI_REMOTE_PID_FILE.trim() : "";
  if (!raw) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const selfPpid = Number.isSafeInteger(opts.ppid) && (opts.ppid as number) > 0 ? (opts.ppid as number) : process.ppid;
  const selfCwd = typeof opts.cwd === "string" && opts.cwd ? opts.cwd : process.cwd();
  try {
    fs.mkdirSync(path.dirname(raw), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      raw,
      JSON.stringify({ pid: selfPid, ppid: selfPpid, startedAt: Date.now(), cwd: selfCwd }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (e: any) {
    log("写入 PI_REMOTE_PID_FILE 失败（已忽略）:", e?.message);
    return false;
  }
  bridge.pidFilePath = raw;
  bridge.pidStopping = false;
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pollMs = Number.isFinite(opts.pollMs) && (opts.pollMs as number) > 0 ? (opts.pollMs as number) : 350;
  bridge.pidStopTimer = setInterval(() => {
    checkBridgeStopSignal(bridge, { pid: selfPid, exit: opts.exit, exitDelayMs: opts.exitDelayMs });
  }, pollMs);
  if (bridge.pidStopTimer && typeof bridge.pidStopTimer.unref === "function") bridge.pidStopTimer.unref();
  return true;
}

export function checkBridgeStopSignal(bridge: any, opts: { pid?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  if (!pidFile || bridge.pidStopping) return false;
  const stopFile = `${pidFile}.stop`;
  if (!fs.existsSync(stopFile)) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  try {
    const raw = JSON.parse(fs.readFileSync(stopFile, "utf8"));
    const reqPid = Number(raw && raw.pid);
    if (Number.isSafeInteger(reqPid) && reqPid > 0 && reqPid !== selfPid) return false;
  } catch {}
  bridge.pidStopping = true;
  try { fs.unlinkSync(stopFile); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  log("收到本机 attach 停机/重启信号，正在安全退出");
  try { bridge.stop(); } catch {}
  try {
    if (bridge.ctx && typeof bridge.ctx.shutdown === "function") bridge.ctx.shutdown();
  } catch {}
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code: number) => process.exit(code);
  const delayMs = Number.isFinite(opts.exitDelayMs) && (opts.exitDelayMs as number) >= 0 ? (opts.exitDelayMs as number) : 250;
  setTimeout(() => {
    try { exitFn(0); } catch {}
  }, delayMs);
  return true;
}

export function cleanupBridgePidFile(bridge: any, selfPid: number = process.pid) {
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  bridge.pidFilePath = null;
  if (!pidFile) return;
  try {
    const raw = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    if (Number(raw && raw.pid) === selfPid) fs.unlinkSync(pidFile);
  } catch {}
}

/** 连接只在 session_start 里建立（pi 文档：不要在扩展工厂里开 socket——
 *  `pi --list-models` 之类不进会话的调用也会执行工厂，会凭空注册一个幽灵房间） */
export function bridgeStart(bridge: any) {
  if (bridge.started) return;
  bridge.started = true;
  bridge.closing = false;
  registerBridgePidFile(bridge);
  // 被更新的 Bridge 取代时，旧 socket 已无人使用（它的 ws._room 仍指向旧房间）：关掉它。
  const g: any = globalThis as any;
  const old = g[BRIDGE_KEY];
  if (old && old !== bridge) {
    old.closing = true;
    try { old.abandonDeliveries("扩展已重载，消息未确认送达"); } catch {}
    old.clearTimers();
    try { old.suspendConnection(); } catch {}
    log("关闭已被取代的旧连接");
  }
  g[BRIDGE_KEY] = bridge;
  tapSink.bridge = bridge;
  // 加密阶段 1：启动先加载设备钥。钥模式下设备可以没有任何令牌（配对不再签发），
  // 故连接门槛把「持有有效设备钥」也算一份凭据；缺失/损坏时 loadDeviceKey 给出
  // warning 并回退令牌——在这里打进日志明示，绝不静默。
  const keyLoad = loadDeviceKey(process.env);
  bridge.deviceKey = keyLoad.key || null;
  if (keyLoad.warning) log(keyLoad.warning);
  if (bridge.deviceKey) {
    log("设备钥已加载，钥模式待命（deviceId " + bridge.deviceKey.deviceId + "，keyFp " + bridge.deviceKey.keyFp + "）");
    // D-5: a malformed content key in the file is announced once,
    // loudly, at load time -- not discovered per sealed message.
    bridge.noteSealKeyFileFault();
  }
  const relayUrl = relayUrlOf(process.env);
  if (!relayUrl || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !bridge.deviceKey)) {
    log("PI_REMOTE_RELAY 为空，或 PI_REMOTE_TOKEN 与设备令牌都没配，扩展不连接");
    return;
  }
  const insecure = insecureRelayWarning(relayUrl);
  if (insecure) log(insecure);
  bridge.armAttachWatch();
  bridge.armLiveness();
  bridge.evaluateGate("start");
}

/** 会话关闭：声明房间离线并断线，清掉所有定时器（否则旧 runtime 的定时器还会往新 socket 上发东西） */
export function bridgeStop(bridge: any) {
  try { bridge.uninstallDialogTap(); } catch {}
  try {
    if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
    bridge.flushPending();
    bridge.abandonDeliveries("本机会话已关闭，消息未注入");
    bridge.resetRemoteQueueForSession("本机会话已关闭，待发消息未注入", "session_switched");
    bridge.closeActiveShell("shutdown");
    if (bridge.roomId) bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  } catch {}
  bridge.closing = true;
  bridge.started = false;
  cleanupBridgePidFile(bridge);
  bridge.clearTimers();
  const g: any = globalThis as any;
  if (g[BRIDGE_KEY] === bridge) g[BRIDGE_KEY] = null;
  const ws = bridge.ws;
  bridge.ws = null;
  bridge.detachSocket(ws);
  setTimeout(() => { try { ws && ws.close(); } catch {} }, 150);
}

export function bridgeClearTimers(bridge: any) {
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.clearAuthDeadline();
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  if (bridge.probeTimer) { clearTimeout(bridge.probeTimer); bridge.probeTimer = null; }
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  if (bridge.livenessTimer) { clearInterval(bridge.livenessTimer); bridge.livenessTimer = null; }
  if (bridge.pidStopTimer) { clearInterval(bridge.pidStopTimer); bridge.pidStopTimer = null; }
  bridge.pendingManifest = null;
  bridge.releaseAttachWatch();
  for (const p of bridge.pendingDeliveries) clearTimeout(p.timer);
  bridge.pendingDeliveries = [];
}

export function bridgeGateOpen(bridge: any) {
  return attachWindowOpen(attachStatePath(), process.env, Date.now());
}

/** 窗口开着且还没连上 → 立刻连（退避清零）。窗口关着或已过期 → 断开并停止重连。 */
export function bridgeEvaluateGate(bridge: any, reason: string) {
  if (bridge.closing) return;
  if (bridge.autoStopped) {
    bridge.clearExactExpiry();
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("已手动离线，断开 relay（", reason, "）");
      bridge.suspendConnection();
    }
    return;
  }
  if (!String(process.env.PI_REMOTE_DEVICE_ID || "").trim() && bridge.autoProfile && bridge.autoProfile.envFile) {
    refreshDeviceIdFromEnvFile(process.env, bridge.autoProfile.envFile);
  }
  const open = bridge.gateOpen();
  // 窗口原因单独算一次：gateOpen() 在测试里可被替换，日志只用于解释真实关闭原因
  const verdict = readAttachWindow(attachStatePath(), process.env, Date.now());
  if (!open) {
    bridge.clearExactExpiry();
    const key = String((verdict && verdict.reason) || "closed");
    if (key !== bridge._gateHintKey) {
      bridge._gateHintKey = key;
      const hint = attachGateHint(verdict, process.env, attachStatePath());
      if (hint) log(hint);
    }
    if (!bridge.authFailed && bridge.autoProfile && bridge.autoProfile.autoAttach) {
      const now = Date.now();
      if (now - (bridge.autoAttachLastAt || 0) >= AUTO_ATTACH_COOLDOWN_MS) {
        bridge.autoAttachLastAt = now;
        let cwd: string | null = bridge.cwd || null;
        if (!cwd) {
          try { cwd = process.cwd(); } catch { cwd = null; }
        }
        maybeSpawnAutoAttach({ profile: bridge.autoProfile, env: process.env, cwd, now });
      }
    }
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("连接窗口关闭，断开 relay（", reason, "）");
      bridge.suspendConnection();
    }
    return;
  }
  bridge._gateHintKey = "";
  if (verdict.ok) bridge.armExactExpiry(verdict.state);
  else bridge.clearExactExpiry();
  if (bridge.connected || bridge.ws) return;
  if (bridge.authFailed) return; // 鉴权失败：窗口开着也不重连（原来这里每 5 秒连一次）
  // 已有重连计时器 = 正在按退避等待。5 秒窗口轮询不能把它清掉重来，
  // 否则 onopen 前就被断开的对端会永远以 1s 间隔狂连（退避形同虚设）。
  if (bridge.reconnectTimer) return;
  bridge.backoff = RECONNECT_MIN;
  log("连接窗口已开，连接 relay（", reason, "）");
  bridge.connect();
}

/** 到 expiresAt 就重评，不等 5 秒轮询。文件内容不变时 fs.watch 不会响。 */
export function bridgeArmExactExpiry(bridge: any, state: any) {
  bridge.clearExactExpiry();
  const hasExp = state && state.expiresAt != null && state.expiresAt !== "";
  const exp = hasExp ? Number(state.expiresAt) : NaN;
  if (!Number.isFinite(exp) || exp <= 0) return;
  const wait = exp - Date.now();
  const delay = Math.min(Math.max(wait, 1), 0x7fffffff);
  bridge.exactExpiry = setTimeout(() => {
    bridge.exactExpiry = null;
    bridge.evaluateGate("expiresAt");
  }, delay);
  if (bridge.exactExpiry.unref) bridge.exactExpiry.unref();
}

export function bridgeClearExactExpiry(bridge: any) {
  if (!bridge.exactExpiry) return;
  clearTimeout(bridge.exactExpiry);
  bridge.exactExpiry = null;
}

/** 摘掉一条旧 socket 的全部回调。关窗/被顶替后，即使底层仍投递在途帧，也进不了 handle()。 */
export function bridgeDetachSocket(bridge: any, ws: any) {
  if (!ws) return;
  try {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  } catch {}
}

export function bridgeSuspendConnection(bridge: any) {
  bridge.clearExactExpiry();
  bridge.clearAuthDeadline();
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  bridge.pendingManifest = null;
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  const ws = bridge.ws;
  bridge.ws = null;
  bridge.connected = false;
  bridge.authed = false;
  // 先摘回调再关：close 事件不该再触发重连，在途 message/command 也不该再执行
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
}

export function bridgeArmAttachWatch(bridge: any) {
  if (String(process.env.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return;
  if (bridge.attachWatcher || bridge.watchRetry || bridge.expiryTimer) return;
  const file = attachStatePath();
  const dir = path.dirname(file);
  const base = path.basename(file);
  const arm = () => {
    if (bridge.closing) return;
    bridge.watchRetry = null;
    try {
      if (!fs.existsSync(dir)) {
        bridge.watchRetry = setTimeout(arm, 1000);
        if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        return;
      }
      bridge.attachWatcher = fs.watch(dir, (_event: any, filename: any) => {
        // 原子写会先出现 remote-attach.json.<pid>.tmp，再改名为正式文件。日志文件在同一目录，不能跟着每次 append 重评。
        if (filename && !String(filename).startsWith(base)) return;
        bridge.evaluateGate("watch");
      });
      if (bridge.attachWatcher && typeof bridge.attachWatcher.unref === "function") bridge.attachWatcher.unref();
      if (bridge.attachWatcher && typeof bridge.attachWatcher.on === "function") {
        bridge.attachWatcher.on("error", () => {
          try { bridge.attachWatcher.close(); } catch {}
          bridge.attachWatcher = null;
          if (bridge.closing) return;
          bridge.watchRetry = setTimeout(arm, 1000);
          if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        });
      }
    } catch {
      bridge.watchRetry = setTimeout(arm, 1000);
      if (bridge.watchRetry && bridge.watchRetry.unref) bridge.watchRetry.unref();
    }
  };
  arm();
  bridge.expiryTimer = setInterval(() => bridge.evaluateGate("expiry"), 5000);
  if (bridge.expiryTimer.unref) bridge.expiryTimer.unref();
}

export function bridgeReleaseAttachWatch(bridge: any) {
  if (bridge.watchRetry) { clearTimeout(bridge.watchRetry); bridge.watchRetry = null; }
  bridge.clearExactExpiry();
  if (bridge.expiryTimer) { clearInterval(bridge.expiryTimer); bridge.expiryTimer = null; }
  if (bridge.attachWatcher) {
    try { bridge.attachWatcher.close(); } catch {}
    bridge.attachWatcher = null;
  }
}

export function bridgeConnect(bridge: any) {
  // 鉴权失败后任何路径都不再连（onclose、5 秒窗口轮询 evaluateGate、scheduleReconnect）：
  // token 只在 pi 启动时读取，不重启 pi 重连也只会再失败一次
  if (bridge.closing || bridge.authFailed || !bridge.gateOpen()) return;
  try {
    const relayUrl = relayUrlOf(process.env);
    const ws = new WebSocket(relayUrl);
    bridge.ws = ws;

    ws.onopen = () => {
      if (bridge.ws !== ws) return;
      if (!bridge.gateOpen()) {
        log("连接完成时窗口已关，放弃");
        bridge.suspendConnection();
        return;
      }
      bridge.connected = true;
      // 退避只在 auth_result.ok 之后清零：对端“握手成功但立刻断开、不回 auth”时，
      // 在这里清零会让退避永远停在 1s，变成无限快连。
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      bridge.confirmedRoom = null;
      log("已连接 relay:", relayUrl);
      // 钥模式：每条连接生成新 clientNonce 并随 auth 帧带出（§3.3），挑战回来时按它签名；
      // 无钥时 keyAuth 为 null，auth 帧与旧版逐字节一致。
      bridge.pendingClientNonce = null;
      let keyAuth: any = null;
      if (bridge.deviceKey) {
        bridge.pendingClientNonce = crypto.randomBytes(CLIENT_NONCE_BYTES).toString("base64");
        keyAuth = { deviceId: bridge.deviceKey.deviceId, keyFp: bridge.deviceKey.keyFp, clientNonce: bridge.pendingClientNonce };
      }
      bridge.send(authFrame(process.env, bridge.platform, keyAuth));
      bridge.armAuthDeadline(ws);
      // Nothing but the auth frame may leave on this socket before
      // auth_result ok (the catch-up lives in onAuthSuccess): with key
      // auth, the challenge round trip completes a full RTT later, so
      // anything sent here reaches the relay while this connection is
      // still unauthenticated.
      bridge.relayV3 = false;
      bridge.relayCaps = null;
      bridge.relayAuth = null;
    };

    ws.onmessage = (ev: any) => {
      // 归属守卫：suspendConnection / 关窗 / 被新连接取代后，这条 socket 上已在途的帧一律不执行。
      // 只挡记账不够——handle() 会真的注入消息、执行命令，与“窗口关闭立即断开”的承诺对不上。
      if (bridge.ws !== ws) return;
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      // 顶层兜底（与 forward()「绝不能抛」同一条红线）：单帧处理出异常只丢这一帧并记日志，
      // 不能冒泡进 ws 事件分发、把宿主进程的事件循环带下水。只记帧类型/命令名，不记帧内容。
      try {
        const r: any = bridge.handle(msg);
        if (r && typeof r.catch === "function") {
          r.catch((e: any) => log("处理帧异步异常:", msg.type, e?.message || String(e)));
        }
      } catch (e: any) {
        log("处理帧异常（已丢弃该帧）:", msg.type, typeof msg.command === "string" ? msg.command : "", e?.message || String(e));
      }
    };

    ws.onclose = () => {
      if (bridge.ws !== ws) return; // 已被更新的连接取代（重连竞态）：旧 socket 的 close 不能把新连接标成断开
      bridge.socketGone();
      if (bridge.closing) return;
      if (bridge.authFailed) {
        log("鉴权失败，不重连（修正 .env 的 PI_REMOTE_TOKEN 后重启 pi）");
        return;
      }
      if (!bridge.gateOpen()) {
        log("窗口未开，不重连");
        return;
      }
      log("relay 连接断开，安排重连");
      bridge.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  } catch (e: any) {
    log("连接失败:", e?.message);
    bridge.scheduleReconnect();
  }
}

/** 鉴权截止：onopen 发完鉴权帧后挂上；AUTH_RESULT_TIMEOUT_MS 内没等到 auth_result 就关掉
 *  这条 socket，让既有 onclose → scheduleReconnect 接管。归属按 socket 认：回调触发时连接
 *  已被新连接取代、或已经鉴权成功，都不动手。 */
export function bridgeArmAuthDeadline(bridge: any, ws: any) {
  bridge.clearAuthDeadline();
  bridge.authTimer = setTimeout(() => {
    bridge.authTimer = null;
    if (bridge.ws !== ws || bridge.authed || bridge.closing) return;
    log("连接后", Math.round(AUTH_RESULT_TIMEOUT_MS / 1000), "秒未收到鉴权结果（auth_timeout），关闭连接重连");
    try { ws.close(); } catch {}
  }, AUTH_RESULT_TIMEOUT_MS);
  if (bridge.authTimer.unref) bridge.authTimer.unref();
}

export function bridgeClearAuthDeadline(bridge: any) {
  if (bridge.authTimer) { clearTimeout(bridge.authTimer); bridge.authTimer = null; }
}

/** 当前连接没了（收到 close，或被判定为半开连接主动丢弃）：清掉只属于这条连接的状态 */
export function bridgeSocketGone(bridge: any) {
  bridge.connected = false;
  bridge.authed = false;
  bridge.ws = null;
  bridge.clearAuthDeadline();
  bridge.confirmedRoom = null;
  bridge.probeSentAt = 0;
  // 钥模式的连接级状态一并作废：clientNonce 单次有效、ACK 请求标记按连接重计
  bridge.pendingClientNonce = null;
  bridge.ackRequestSent = false;
  // Gate A: a key_stale room may ask for the current content key once
  // per connection; a fresh connection re-arms that request.
  bridge.staleKeyRequestsSent.clear();
  bridge.authReplayDone = false;
  // Grant-answer dedupe is scoped to the connection session too.
  bridge.ackGrantsAnswered.clear();
  // The relay drops this end's ackFp report together with the connection,
  // so forget what was reported: the next connection must report again.
  bridge.ackReportedFp = null;
  // Phase 3: a crypto_required rejection is per-connection (the next
  // connection re-negotiates caps/meta), and a pending migration
  // verification trailer must be re-offered after reconnect.
  bridge.encWriteRejected = false;
  bridge.encRejectLogged = false;
  bridge.migrationTrailerSent = false;
  // 接管门控随连接作废（重连后 relay 补发当前值）；持留 dialog 交回本机弹窗——
  // 答案通道已断，继续持留只会让调用方干等到超时（fail-open 红线）
  bridge.dialogGateHasViewers = false;
  try { bridge.releaseAllHeldDialogs("local"); } catch {}
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  bridge.pendingDelta = null;
  bridge.pendingTools.clear();
  // 这条连接上的等待窗作废；重连后由快照/对齐补齐，不能把旧队列发到新 socket。
  bridge.dropPendingImageAddress();
}

export function bridgeArmLiveness(bridge: any) {
  if (bridge.livenessTimer) return;
  bridge.lastTick = Date.now();
  bridge.livenessTimer = setInterval(() => bridge.checkLiveness(), LIVENESS_TICK_MS);
  if (bridge.livenessTimer.unref) bridge.livenessTimer.unref();
}

/** 每 LIVENESS_TICK_MS 跑一次；返回判定结果给测试看 */
export function bridgeCheckLiveness(bridge: any, now: number = Date.now()): string {
  const prev = bridge.lastTick || now;
  bridge.lastTick = now;
  if (bridge.closing || !bridge.ws || !bridge.connected) return "idle";
  if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
    bridge.reviveConnection(`定时器晚了 ${Math.round((now - prev) / 1000)}s，像是刚从睡眠中醒来`);
    return "wake";
  }
  if (bridge.probeSentAt) {
    if (now - bridge.probeSentAt < PROBE_DEAD_MS) return "probing";
    bridge.reviveConnection(`探活 ${Math.round((now - bridge.probeSentAt) / 1000)}s 没有回应`);
    return "dead";
  }
  // 只在空闲、且 relay 已确认本连接拥有这个房间时探：sync 对不属于本连接的房间不回包；忙时补尾部会和在途事件抢先后
  if (!bridge.authed || !bridge.relayV3 || bridge.busy || !bridge.roomId || bridge.confirmedRoom !== bridge.roomId) return "ok";
  if (now - bridge.lastInbound < IDLE_PROBE_MS) return "ok";
  bridge.flushPending();
  if (!bridge.send({ type: "sync", room: bridge.roomId }, { essential: true })) return "ok";
  bridge.probeSentAt = now;
  return "probe";
}

/** 丢掉疑似半开的连接，立刻另起一条。旧 socket 摘掉回调再关：半开时 close 握手可能永远等不到回音 */
export function bridgeReviveConnection(bridge: any, why: string) {
  const ws = bridge.ws;
  if (!ws) return;
  log("relay 连接疑似已断（", why, "），丢弃旧连接立刻重连");
  bridge.socketGone();
  bridge.detachSocket(ws);
  try { ws.close(); } catch {}
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.backoff = RECONNECT_MIN;
  bridge.connect();
}

export function bridgeScheduleReconnect(bridge: any) {
  if (bridge.reconnectTimer || bridge.closing || bridge.authFailed) return;
  if (!bridge.gateOpen()) return;
  const wait = bridge.backoff;
  bridge.backoff = Math.min(bridge.backoff * 2, RECONNECT_MAX);
  bridge.reconnectTimer = setTimeout(() => {
    bridge.reconnectTimer = null;
    bridge.connect();
  }, wait);
}

export function bridgeSend(bridge: any, obj: any, opts?: { essential?: boolean }): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  let payload: string;
  try {
    payload = JSON.stringify(obj);
  } catch (e: any) {
    // 循环引用/超深结构：必须留痕，否则远端只看到"命令超时"
    log("发送序列化失败:", obj && obj.type, e?.message);
    if (obj && obj.type === "command_result") return bridge.send({ type: "command_result", room: obj.room, id: obj.id, ok: false, code: "internal", error: "结果无法序列化：" + (e?.message || e) }, opts);
    return false;
  }
  // 超过 relay local 通道单帧上限的帧会让 relay 直接断开连接（1009）→ 重连 → 再发 → 再断。
  // 字符数 ×3 ≥ 字节数：绝大多数帧不用真的去算字节
  if (payload.length * 3 > FRAME_MAX_BYTES && Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) {
    const smaller = oversizeFallback(obj, Buffer.byteLength(payload, "utf8"));
    log("帧超过单帧上限，已降级:", obj && obj.type, (obj && obj.event && obj.event.type) || "", Math.round(payload.length / 1048576) + "MB");
    if (!smaller) return false;
    try {
      payload = JSON.stringify(smaller);
    } catch {
      return false;
    }
  }
  return bridge.sendRaw(payload, opts, obj && obj.type);
}

/** 关键帧把发送缓冲顶过硬上限：断开重连（不清退避；认证成功后会从 1s 重新开始）。
 *  不能在这里继续 send：bufferedAmount 只增不减会把 TUI 进程内存拖爆。 */
export function bridgeReconnectForBacklog(bridge: any, what: string, buffered: number, bytes: number) {
  if (!bridge._backlogHardLogged || Date.now() - bridge._backlogHardLogged > 5000) {
    bridge._backlogHardLogged = Date.now();
    log("发送背压超过硬上限，断开重连:", what || "raw", "buffered=", Math.round(buffered / 1048576) + "MB", "frame=", Math.round(bytes / 1048576) + "MB");
  }
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
  if (!bridge.closing && !bridge.authFailed && bridge.gateOpen()) bridge.scheduleReconnect();
}

/** 发送已序列化好的字符串（快照等大帧：避免 stringify → parse → stringify 的双倍 CPU） */
export function bridgeSendRaw(bridge: any, payload: string, opts?: { essential?: boolean }, what?: string): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  const essential = !!(opts && opts.essential);
  const buffered = Number(bridge.ws.bufferedAmount) || 0;
  // 背压：慢网络下 bufferedAmount 无人理会会让 TUI 进程内存持续膨胀
  if (!essential && buffered > (bridge.constructor as any).SEND_BACKLOG_BYTES) {
    if (!bridge._backlogLogged || Date.now() - bridge._backlogLogged > 5000) {
      bridge._backlogLogged = Date.now();
      log("发送背压：丢弃可丢帧", what || "", "buffered=", buffered);
    }
    return false;
  }
  if (essential && buffered > 0) {
    const bytes = Buffer.byteLength(payload, "utf8");
    if (buffered > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES || buffered + bytes > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES) {
      bridge.reconnectForBacklog(what, buffered, bytes);
      return false;
    }
  }
  try {
    bridge.ws.send(payload);
    return true;
  } catch (e: any) {
    log("发送失败:", what || "raw", e?.message);
    return false;
  }
}

export function bridgeArmCoalesce(bridge: any, ms: number) {
  if (bridge.coalesceTimer) return;
  bridge.coalesceTimer = setTimeout(() => {
    bridge.coalesceTimer = null;
    bridge.flushPending();
  }, ms);
}

/** 把挂起的合并帧按到达顺序发出。任何非合并事件发送前都必须先调用它，保证远端看到的顺序与本机一致 */
export function bridgeFlushPending(bridge: any) {
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.pendingDelta) {
    const d = bridge.pendingDelta;
    bridge.pendingDelta = null;
    bridge.sendEvent(d, false);
  }
  if (bridge.pendingTools.size) {
    const list = [...bridge.pendingTools.values()];
    bridge.pendingTools.clear();
    for (const ev of list) bridge.sendEvent(ev, false);
  }
}

export function bridgeSendEvent(bridge: any, ev: any, essential: boolean) {
  if (!bridge.roomId) return;
  // Every event frame -- message mirrors, and the dialog / ext_status /
  // task-list observation frames that share this choke point -- must
  // wait for auth_result ok: during the key-auth challenge window the
  // relay has not accepted this connection yet. Dropping is safe: the
  // post-auth snapshot resync and the dialog re-publish on sync
  // reconcile whatever was in flight.
  if (!bridge.authed) return;
  // Phase 4 gate A: a key_stale room's history is sealed under an ACK
  // this device cannot open, so there is no key to seal with -- and a
  // plaintext fallback must never enter an enc room's history. Likewise,
  // a room already known to be relay-encrypted whose key is not yet ready
  // must never leak plaintext body events. Non-body frames keep flowing.
  const enc = bridge.encEntry(bridge.roomId);
  if (
    ev &&
    typeof ev.type === "string" &&
    (bridge.keyStaleRooms.has(bridge.roomId) || (bridge.relayEncRooms.has(bridge.roomId) && !enc)) &&
    BODY_EVENT_TYPES.has(ev.type)
  ) {
    return;
  }
  // Phase 3 (tier b): for an enc room, body-carrying events are sealed
  // here -- the single choke point every live event passes through
  // (direct sends, coalesced deltas and queued tool updates alike). If
  // the relay has rejected enc writes on this connection
  // (crypto_required), body events stop loudly instead of ever falling
  // back to plaintext; non-body frames (dialog, status) keep flowing.
  if (ev && typeof ev.type === "string" && enc) {
    if (bridge.encWriteRejected && BODY_EVENT_TYPES.has(ev.type)) {
      if (!bridge.encRejectLogged) {
        bridge.encRejectLogged = true;
        log("错误：relay 已以 crypto_required 拒绝本房的加密写入，已停止发送正文（不会回退明文）；请先处理 relay 侧问题");
      }
      return;
    }
    ev = bridge.encryptEventForRoom(ev);
    if (!ev) return;
  }
  bridge.send({ type: "event", room: bridge.roomId, event: ev }, { essential });
}

/** 流式草稿截断记录：累计字符数只做诊断；5 秒内最多写一行日志，避免每帧刷盘。 */
export function bridgeNoteStreamTruncated(bridge: any, type: string, dropped: number) {
  if (dropped <= 0) return;
  bridge.streamTruncatedChars += dropped;
  const now = Date.now();
  if (!bridge._streamTruncatedLoggedAt || now - bridge._streamTruncatedLoggedAt > 5000) {
    bridge._streamTruncatedLoggedAt = now;
    log("流式草稿超过上限，已截断:", type, "丢弃", dropped, "字符，累计", bridge.streamTruncatedChars);
  }
}

/** text/thinking delta 入口先封顶：单条超大 delta 也不进 pendingDelta。 */
export function bridgeCapDeltaEvent(bridge: any, ev: any) {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || (a.type !== "text_delta" && a.type !== "thinking_delta") || typeof a.delta !== "string") return ev;
  if (a.delta.length <= STREAM_DELTA_MAX_CHARS) return ev;
  bridge.noteStreamTruncated(a.type, a.delta.length - STREAM_DELTA_MAX_CHARS);
  return { ...ev, assistantMessageEvent: { ...a, delta: a.delta.slice(0, STREAM_DELTA_MAX_CHARS) } };
}

/** 合并时只保留剩余额度，超出部分计数后丢弃（message_end 会补权威全文）。 */
export function bridgeAppendDelta(bridge: any, pending: any, a: any) {
  const cur = pending.assistantMessageEvent.delta;
  if (cur.length >= STREAM_DELTA_MAX_CHARS) {
    bridge.noteStreamTruncated(a.type, a.delta.length);
    return;
  }
  const room = STREAM_DELTA_MAX_CHARS - cur.length;
  if (a.delta.length <= room) {
    pending.assistantMessageEvent.delta = cur + a.delta;
    return;
  }
  pending.assistantMessageEvent.delta = cur + a.delta.slice(0, room);
  bridge.noteStreamTruncated(a.type, a.delta.length - room);
}

/** 已投影的事件入口：有 message_end 在等图片地址时先排队，保证顺序不变 */
export function bridgeEmitEvent(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.queue.push(ev);
    return;
  }
  bridge.emitEventNow(ev);
}

/** 真正进入合并/发送队列；等待图片地址的 message_end 补完地址后也从这里发出。 */
export function bridgeEmitEventNow(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  ev = bridge.capDeltaEvent(ev);
  ev = bridge.sealInteractionEvent(ev);
  if (mergeableDelta(ev)) {
    const p = bridge.pendingDelta;
    const a = ev.assistantMessageEvent;
    if (p && p.assistantMessageEvent.type === a.type && p.assistantMessageEvent.contentIndex === a.contentIndex) {
      bridge.appendDelta(p, a);
      if (ev.usage !== undefined) p.usage = ev.usage;
      return;
    }
    if (bridge.pendingTools.size || p) bridge.flushPending();
    bridge.pendingDelta = { ...ev, assistantMessageEvent: { ...a } };
    bridge.armCoalesce(DELTA_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_update" && ev.toolCallId) {
    if (bridge.pendingDelta) bridge.flushPending();
    // partialResult 是累积全量：同一工具只需要最新一帧
    bridge.pendingTools.delete(String(ev.toolCallId));
    bridge.pendingTools.set(String(ev.toolCallId), ev);
    bridge.armCoalesce(TOOL_UPDATE_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_end" && ev.toolCallId) bridge.pendingTools.delete(String(ev.toolCallId));
  bridge.flushPending();
  bridge.sendEvent(ev, !DROPPABLE_FORWARD.has(ev.type));
}

/** 从当前分支里找回“这条 message 对应的持久化条目”。只认对象同一性（pi 的
 *  SessionManager.appendMessage(event.message) 存的就是同一个对象），不做内容相似匹配。 */
export function bridgePersistedMessageEntry(bridge: any, message: any): { entryId: string; raw: any[] } | null {
  if (!message) return null;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return null; }
  if (!sm) return null;
  const match = (e: any) => {
    if (!e || typeof e !== "object" || typeof e.id !== "string" || !e.id) return null;
    const same = e.type === "message"
      ? e.message === message
      : e.type === "custom_message" && message.role === "custom" && e.content === message.content;
    if (!same) return null;
    const raw = entryAddressableBlocks(e);
    return raw && rawHasAddressableImage({ content: raw }) ? { entryId: e.id, raw } : null;
  };
  let entries: any = null;
  try {
    if (typeof sm.getBranch === "function") entries = sm.getBranch();
    else if (typeof sm.getEntries === "function") entries = sm.getEntries();
  } catch {
    entries = null;
  }
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const hit = match(entries[i]);
      if (hit) return hit;
    }
  }
  // 有的 runtime/测试只暴露 leaf：回读 leaf 同样只认对象同一性，内容像不算。
  try {
    if (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function") {
      const leafId = sm.getLeafId();
      if (leafId) {
        const hit = match(sm.getEntry(leafId));
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

/** message_end 先挂起（只有投影里出现 omit 图片才挂）：pi 已经持久化时这里第一时间补地址；
 *  还没持久化就微任务/下一拍再回读，最多几十次；拿不到就原样发出，不猜。 */
export function bridgeBeginImageAddressWait(bridge: any, event: any, frame: any): boolean {
  if (!event || event.type !== "message_end" || !frame || frame.type !== "message_end") return false;
  if (!rawHasAddressableImage(event.message) || !projectedHasOmittedImage(frame.message)) return false;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return false; }
  const canLookup = sm && (typeof sm.getBranch === "function" || typeof sm.getEntries === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function"));
  if (!canLookup) return false;
  // 之前若还有一条在等（极端的同步连发），先把它按无地址原样放出去，避免覆盖/乱序。
  if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
  if (bridge.pendingDelta || bridge.pendingTools.size) bridge.flushPending();
  // 有的 runtime 会先把消息放进 branch 再发扩展事件：能同步定位就不引入等待。
  const syncHit = bridge.persistedMessageEntry(event.message);
  if (syncHit) {
    bridge.emitEvent(addressProjectedFrame(frame, syncHit.raw, syncHit.entryId));
    return true;
  }
  bridge.pendingImageAddress = {
    roomId: String(bridge.roomId || ""),
    frame,
    message: event.message,
    queue: [],
    attempts: 0,
    afterUsage: false,
  };
  bridge.scheduleImageAddressResolve();
  return true;
}

export function bridgeScheduleImageAddressResolve(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  if (p.attempts < 12) queueMicrotask(() => bridge.resolveImageAddress());
  else if (p.attempts < 40) {
    const run = () => bridge.resolveImageAddress();
    if (typeof setImmediate === "function") setImmediate(run);
    else setTimeout(run, 0);
  } else {
    bridge.finishImageAddress(null);
  }
}

export function bridgeResolveImageAddress(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  if (bridge.closing || !bridge.roomId || String(bridge.roomId) !== p.roomId) {
    bridge.finishImageAddress(null);
    return;
  }
  p.attempts += 1;
  const hit = bridge.persistedMessageEntry(p.message);
  if (hit) {
    bridge.finishImageAddress(hit);
    return;
  }
  bridge.scheduleImageAddressResolve();
}

/** entry_appended 自带真实条目 id：如果正好是挂起的那条，立刻补地址放行。 */
export function bridgeTryResolveImageAddress(bridge: any, entry: any): boolean {
  const p = bridge.pendingImageAddress;
  if (!p || !entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) return false;
  const same = entry.type === "message"
    ? entry.message === p.message
    : entry.type === "custom_message" && p.message.role === "custom" && entry.content === p.message.content;
  if (!same) return false;
  const raw = entryAddressableBlocks(entry);
  if (!raw || !rawHasAddressableImage({ content: raw })) return false;
  bridge.finishImageAddress({ entryId: entry.id, raw });
  return true;
}

/** 放行挂起的 message_end：能定位就补 entryId/blockIndex（原数组下标），然后把等待期间
 *  排队的事件按原顺序发出。拿不到地址时 frame 原样发出，不在消息上伪造任何定位字段。 */
export function bridgeFinishImageAddress(bridge: any, hit: { entryId: string; raw: any[] } | null) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  bridge.pendingImageAddress = null;
  const frame = hit ? addressProjectedFrame(p.frame, hit.raw, hit.entryId) : p.frame;
  bridge.emitEventNow(frame);
  if (p.afterUsage) bridge.pushUsage();
  for (const ev of p.queue) bridge.emitEventNow(ev);
  p.queue.length = 0;
}

export function bridgeDropPendingImageAddress(bridge: any) {
  bridge.pendingImageAddress = null;
}

/** 当前分支里最近一份任务清单（todo 工具结果 / plan-mode entry）；没有返回 null。 */
export function bridgeBranchTaskList(bridge: any): any | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") return null;
    return taskListFromBranch(sm.getBranch() || []);
  } catch {
    // sessionManager getter 在 runtime 失效时直接抛（同 bindSession）
    return null;
  }
}

/** 对齐/快照之后补发任务清单：分支里有状态才发（空清单只在明确清空时发，不伪造）。
 *  不带 seq/rev，relay 按房间缓存后给新观众补发。 */
export function bridgePushTaskList(bridge: any) {
  const state = bridge.branchTaskList();
  if (state) bridge.emitEvent(state);
}

/** todo 工具执行结束：用本次 result.details 即时发（此刻 toolResult 可能还没进分支）。
 *  嵌套调用（parentToolCallId）不进主分支，非 todo 工具不发。 */
export function bridgePushTaskListFromTool(bridge: any, event: any) {
  if (!event || event.parentToolCallId) return;
  if (!isTodoToolName(event.toolName)) return;
  const result = event.result;
  const tasks = taskListFromDetails(result && typeof result === "object" ? result.details : undefined);
  if (!tasks) return;
  bridge.emitTaskList(tasks, "todo", Date.now());
}

/** plan-mode 扩展 appendEntry 的即时推送（会话内状态变化不一定伴随工具执行）。 */
export function bridgePushTaskListFromEntry(bridge: any, entry: any) {
  const plan = taskListFromPlanEntry(entry);
  if (!plan) return;
  bridge.emitTaskList(plan.tasks, "plan", plan.at || Date.now());
}

export function bridgeEmitTaskList(bridge: any, tasks: TaskItem[], source: TaskSource, at?: number) {
  if (!bridge.roomId) return;
  const state: any = { type: "task_list_state", tasks, source };
  if (typeof at === "number" && Number.isFinite(at)) state.at = at;
  bridge.emitEvent(state);
}

// ================ [source: extension/src/bridge.ts] ================
export class Bridge {

  /** 路径规则与上报的平台标识按它来；测试可改成别的平台 */
  platform: string = process.platform;

  ws: any = null;

  connected = false;

  authed = false;

  backoff = RECONNECT_MIN;

  reconnectTimer: any = null;

  /** 本条连接的鉴权截止定时器（connect 时挂、auth_result / 连接作废时清） */
  authTimer: any = null;

  closing = false;

  livenessTimer: any = null;

  lastTick = 0;

  /** 本条连接最后一次收到 relay 帧的时刻；探活帧发出的时刻（0 = 没有在等回应） */
  lastInbound = 0;

  probeSentAt = 0;

  /** 本条连接上 relay 回过 room_registered 的房间：没确认归属前 sync 会被 relay 静默丢弃，不能拿来探活 */
  confirmedRoom: string | null = null;

  roomId: string | null = null;

  sessionName: string | null = null;

  /** 仅本机刚改名时才用 sessionName 覆盖清单，避免把旧名字反复写回 */
  nameDirty = false;

  /** runSessionOp / navigateTreeWithSummary 改写 SessionManager 后 AgentSession.state.messages 可能仍带旧上下文，
   *  通过 context 钩子把模型上下文与 SessionManager.buildSessionContext() 重新对齐。 */
  sessionContextDirty = false;

  preSwitchMessages: any[] = [];

  sessionSwitchAt = 0;

  sentStamp = new Map<string, { at: number; name: any; messageCount: number; path: string; active: boolean; cwd: string }>();

  _writtenDefaultModel: { provider: string; id: string } | null = null;

  _startedAt = Date.now();

  roomLabel: string | null = null;

  cwd: string | null = null;

  busy = false;

  /** 这一轮运行被用户停止了：到下一次 before_agent_start / agent_start 前，收尾事件都带 stopped:true。
   *  pi 停止后可能再起一个 turn、以「请求被中断」（stopReason=error）收尾，各端靠它不报出错也不报完成。 */
  turnStopped = false;

  /** 命令串行队列：会改状态的远端命令逐个执行，避免 set_model/compact 等交错（只读命令不排队） */
  cmdQueue: Promise<any> = Promise.resolve();

  pi: any = null;

  ctx: any = null;

  started = false;

  /** Auto-hydrated profile from ~/.pi/agent/pi-remote.json (or pi-remote.env) when pi is started directly. */
  autoProfile: any = null;

  /** Timestamp of the last silent background attach spawn attempt (cooldown guard). */
  autoAttachLastAt = 0;

  /** Set to true when the user explicitly runs `/pi-remote offline` in this pi session. */
  autoStopped = false;

  /** 独立窗口（Windows 控制台 / macOS Terminal）启动时 attach 注入的 PID 文件与停机监听 */
  pidFilePath: string | null = null;

  pidStopTimer: any = null;

  pidStopping = false;

  /** 连接窗口监视：文件出现立刻连，消失或过期立刻断，窗口外不重连 */
  attachWatcher: any = null;

  watchRetry: any = null;

  expiryTimer: any = null;

  exactExpiry: any = null;

  manifestTimer: any = null;

  pendingManifest: any = null;

  manifestArmed = false;

  lastActivityManifestAt = 0;

  indexCache = new Map<string, any>();

  /** 测试可替换。缺省走 SessionManager.list(cwd) */
  sessionLister: any = null;

  _unknownLogged = false;

  /** P10：usage 刷新串行队列（relay 的 usage_refresh 合并执行，避免并发扫描） */
  usageQueue: Promise<any> = Promise.resolve();

  /** relay 回过 unknown_type(room_label)：旧版 relay，改名走 room_register */
  noRoomLabel = false;

  /** relay 回过 unknown_type(file_cache_*)：旧版 relay，停止引用文件预上传 */
  noFileCache = false;

  /** 本机已预上传到中转 5 分钟缓存的文件去重表：(roomId + realPath) -> { mtimeMs, size, uploadedAt } */
  prefetchedFiles: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> = new Map();

  _manifestSkipLogged = false;

  /** 已打过日志的连接窗口关闭原因（避免 5 秒轮询/文件事件反复刷同一行） */
  _gateHintKey = "";

  /** 流式草稿被截断的累计字符数（诊断用；只增计数，不留原文） */
  streamTruncatedChars = 0;

  /* ---------------- 对话框观察 tap 的状态（机制与纪律见 buildDialogOpen 上方注释） ---------------- */
  /** 已 wrap 的 ui 对象（身份比对：宿主重设 context 换了对象就重装） */
  tapUi: any = null;

  /** 方法名 → 原函数：会话关闭时还原，只在仍是 tapSink 属主时做 */
  tapOriginals = new Map<string, any>();

  /** off=未装 / ok=捕获中 / failed=自检判失效（已回退信号模式，仍会自愈重试） */
  tapState: "off" | "ok" | "failed" = "off";

  tapCaptures = 0;

  /** 连续未命中的 ui_prompt_start 计数（dialog 类），命中捕获即清零 */
  tapMissed = 0;

  tapLastCaptureAt = 0;

  tapLastInstallTryAt = 0;

  tapSeq = 0;

  /** 已捕获未关闭的 dialog：dialogId → startedAt */
  tapOpenDialogs = new Map<string, number>();

  /* ---------------- 对话框应答接管（O2，定版说明第一部分 §2） ----------------
   * 默认开（与 ask_user 同口径，PI_REMOTE_DIALOG_REMOTE_ANSWER=0 显式退出）；
   * 运行时仍经 relay 命令帧 dialog_answer_switch 动态切换、仅内存持有；
   * 门控 = 开关开 AND relay 推送的 viewer 在线状态（dialog_gate 帧）为真，两条同真才接管。
   * 无 viewer 在线时仍自动回落本机终端弹窗，viewer 离场立即交回本机。 */
  dialogAnswerEnabled = process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER !== "0";

  dialogGateHasViewers = false;

  /** 本机等待中的可回收 ask_user 弹窗回调集合：当 viewer 回到房间或开启网页回答时，
   *  通过 AbortSignal 干净收起本机选择器并无缝升级为远程可答卡。 */
  reclaimableLocalDialogs = new Set<() => void>();

  /* ---------------- G1/G2 producer state (in-memory only; see the G1/G2 section) ----------------
   * Env vars only seed the initial value. ask_user is ON by default (2026-10-30
   * ruling: the tool must be in the model's default tool set or the ask flow
   * can never start); PI_REMOTE_ASK_USER=0 is the explicit opt-out. The
   * approval gate stays opt-in: PI_REMOTE_APPROVAL_GATE=1 (+ _TIER / _TOOLS).
   * Runtime changes still arrive via ask_user_switch / approval_gate_switch. */
  askUserEnabled = process.env.PI_REMOTE_ASK_USER !== "0";

  /** registerTool 抛错（如同名冲突由宿主拒绝）后置真：ask 永远保持未激活 */
  askUserRegisterFailed = false;

  _askConflictLogged = false;

  approvalGateEnabled = process.env.PI_REMOTE_APPROVAL_GATE === "1";

  approvalGateTier: string = (APPROVAL_GATE_TIERS as readonly string[]).includes(process.env.PI_REMOTE_APPROVAL_GATE_TIER || "")
    ? (process.env.PI_REMOTE_APPROVAL_GATE_TIER as string)
    : "high-risk";

  approvalGateList: string[] = (process.env.PI_REMOTE_APPROVAL_GATE_TOOLS || "").split(",").map((s) => s.trim()).filter(Boolean);

  /** 审批执行范围（read-only / workspace / full）与免审 bash 命令名单（仅内存，由浏览器按偏好同步）。 */
  approvalScope: ApprovalPolicyScope = "workspace";

  approvalCommandAllowlist: string[] = [];

  /** 「本会话都允许」的工具名集合（仅内存，随会话切换清空、不落盘，§4.3） */
  approvalSessionAllow = new Set<string>();

  /* ---------------- 设备钥状态（加密阶段 1，§3） ----------------
   * deviceKey 在 start() 时按 PI_REMOTE_DEVICE_KEY_FILE 加载；null = 无钥或已回退令牌，
   * 此时本节全部逻辑不启用、桥行为与旧版一致。私钥只存内存 KeyObject，不进日志/帧。 */
  deviceKey: any = null;

  /** 本条连接 auth 帧带出的 clientNonce（钥模式）：auth_challenge 回来时按它签名；连接作废即清 */
  pendingClientNonce: string | null = null;

  /** 本条连接已发过 content_key_request（每条连接至多发一次；持有 ACK 后不再发） */
  ackRequestSent = false;

  /** Whether the post-auth catch-up (onAuthSuccess) already ran on this
   *  connection; reset in socketGone so every new connection replays it
   *  exactly once. */
  authReplayDone = false;

  /** Grants already answered on this connection: requester fingerprint -> ackFp
   *  that was granted. One grant per requester per connection session; only a
   *  changed ACK (different ackFp, e.g. after a rotation) re-arms an answer. */
  ackGrantsAnswered = new Map<string, string>();

  /** ackFp most recently sent to the relay in an ack_report frame on this
   *  connection; null = nothing reported yet. The relay forgets an end's
   *  report when the connection drops, so the marker is per-connection state
   *  (cleared in socketGone): a fresh report goes out after every reconnect,
   *  and within one connection only a changed ACK re-reports. */
  ackReportedFp: string | null = null;

  /** Phase 3 (tier b) room content keys: roomId -> { rck, ackFp, rckWrap }.
   *  An entry's presence means the room runs encrypted from this bridge:
   *  bodies leave as envelopes and the room meta rides room_register. */
  roomKeyCache = new Map<string, any>();

  /** Rooms the relay reported holding plaintext history. Such a room must
   *  be encrypted through migration (a new encrypted generation via
   *  seedOrMerge), never by silently flipping its meta to enc. */
  plainHistoryRooms = new Set<string>();

  /** Phase 4 gate A (ACK-rotation design section 1.2): rooms that already
   *  have a key wrap somewhere -- a key-file roomKeys entry or a relay meta
   *  enc record -- which the currently held ACK cannot open. Minting a
   *  fresh RCK for such a room would orphan its whole encrypted history,
   *  so ensureRoomKey refuses and the room sits in this set instead: body
   *  sends stop (sendEvent / pushSnapshot) and the current content key is
   *  requested from the account's key holders (noteRoomKeyStale). A room
   *  leaves the set when real key material for it is recovered. */
  keyStaleRooms = new Set<string>();

  /** Rooms the relay has reported as enc (room_registered enc / keyInfo):
   *  the relay-side wrap source gate A consults. Monotonic within the
   *  process -- a room never returns to plaintext once enc (generation
   *  resets inherit enc), so entries are never removed. */
  relayEncRooms = new Set<string>();

  /** Rooms for which a key_stale content_key_request already went out on
   *  this connection; re-armed by socketGone and when a room heals. */
  staleKeyRequestsSent = new Set<string>();

  /** Remote echoes sent for enc rooms, FIFO: { text, h, cid }. Matched
   *  against the superseding user message_end so its envelope can carry
   *  echoH -- the relay retires remote records by h equality (section 4.1). */
  pendingRemoteEchoes: any[] = [];

  /** In-flight plaintext -> enc migration of the live room:
   *  { roomId, msgCount, lastHash }. The verification trailer rides full
   *  snapshots until the relay confirms (migration_result) or a reconnect
   *  re-offers it, so an interrupted migration is safe to re-enter. */
  migrationPending: any = null;

  migrationTrailerSent = false;

  /** Set when the relay rejects an enc write with crypto_required on this
   *  connection: body sends for the room stop loudly instead of falling
   *  back to plaintext -- an enc room must never receive plaintext. */
  encWriteRejected = false;

  private encRejectLogged = false;

  /** D-5: dialog seal-key health. sealKeyFault is a persistent,
   *  human-readable diagnosis (key-material metadata only, never key
   *  values), set at start() when the loaded key file carries a content
   *  key that is not exactly 32 bytes, or latched at runtime when
   *  sealing/opening actually throws. It stays visible in get_host_diag
   *  (the seal block) until the key material is fixed; fail-closed
   *  behavior (textless frames) is unchanged either way. */
  sealKeyFault: string | null = null;

  sealFailures = 0;

  sealLastError: string | null = null;

  private sealFaultAnnounced = false;

  /** 接管持留的 dialog：dialogId → HeldDialog（含排队中的）。同一时刻只一个 active。 */
  dialogHeld = new Map<string, any>();

  dialogHeldQueue: string[] = [];

  dialogActiveId: string | null = null;

  /** 已交回本机、仍在本机开着的 dialog：dialogId → { kind, args, startedAt }（发现 A-5）。
   *  断线时 relay 清槽并广播 gone，桥重连 sync 完成后按此表重发观察形态 dialog_open，
   *  否则等待卡 / 注意力对这些 dialog 断粮；startedAt 沿用原值，时限不重算。 */
  localOpenDialogs = new Map<string, any>();

  /** 交回本机的串行链（发现 A-4）：等待交回的 entry 与在飞标记——前一个在本机落定
   *  后才调起下一个的原方法，与本机单焦点对齐。 */
  dialogLocalReleaseQueue: any[] = [];

  dialogLocalReleaseBusy = false;

  /** setStatus 自建状态表：key → text（text 空即删 key，等价本机 footer 的状态行） */
  extStatusByKey = new Map<string, string>();

  /** setWidget 自建表：key → { key, lines?, placement?, factory? } */
  extWidgets = new Map<string, any>();

  extTitle: string | null = null;

  /** setWorking* 原文：{ message?, visible?, indicatorFrames?, hiddenThinkingLabel? } */
  extWorking: any = null;

  private _streamTruncatedLoggedAt = 0;

  /** 压缩中标记：由 compaction_start/compaction_end 事件维护，供 get_state.isCompacting（官方字段） */
  /** 鉴权失败后停止重连：token 错时每秒重连一次只会把日志和流量刷爆 */
  private authFailed = false;

  private compacting = false;

  /** 正在执行的远程 bash（id -> AbortController）：abort_bash 命令取消用。
   *  探针实测（probe8）：pi.exec 认 signal，abort 后返回 killed:true。 */
  private runningBash = new Map<string, AbortController>();

  /** 上次推送的用量帧 payload（去重：没变就不发） */
  private _lastUsagePayload = "";

  /** 忙时待发正文。pi 1.0.2 的 queue_update 只进会话总线，扩展收不到，只能从 input 自己记。 */
  private steeringQueue: string[] = [];

  private followUpQueue: string[] = [];

  /** 上次发出的两侧正文。一开始就是空：空队列上的 message_start 不再多发一帧。 */
  private queueSig = "[]\n[]";

  /** 远程自管待发缓冲：只放远程消息，按入队顺序保存；pending 可编辑/取消。 */
  private remoteQueue: RemoteQueueItem[] = [];

  /** 状态帧版本号：每次入队/编辑/取消/状态变化 +1，网页只按整帧替换。 */
  private remoteQueueRev = 0;

  /** 注入入口防重入：deliverText 可能同步触发 message_start → forward → 再次 refresh。 */
  private remoteQueueFlushing = false;

  /** 立即发送先 abort 当前 run，期间禁止 agent_settled 把其他 pending 批量注入。 */
  private remoteQueueInterrupting = false;

  /** 实时 message_end 的图片地址等待窗：pi 先发扩展事件、后 appendMessage，此刻拿不到 entryId。
   *  只对“投影里有 omit 图片”的消息挂起；持久化后回读 branch 拿到真实条目再随同一帧下发地址。
   *  等待期间后面的事件全部排队，保证远端看到的事件顺序不变。拿不到就原样发出，绝不猜。 */
  private pendingImageAddress: {
    roomId: string;
    frame: any;
    message: any;
    queue: any[];
    attempts: number;
    afterUsage: boolean;
  } | null = null;

  private _pyPtyAvailable: boolean | null = null;

  activeShell: ActiveShellState | null = null;

  /** 发送缓冲上限：可丢帧超过它就丢；关键帧（快照/状态/回包）另有一个硬上限。 */
  static readonly SEND_BACKLOG_BYTES = 4 * 1024 * 1024;

  /** 关键帧硬上限：一帧最大 12MB + 4MB 软上限。超过说明网络长时间跟不上，
   *  再硬发只会让 bufferedAmount（TUI 进程内存）无界增长；断开重连让 relay 侧重新对齐。 */
  static readonly SEND_BACKLOG_MAX_BYTES = FRAME_MAX_BYTES + Bridge.SEND_BACKLOG_BYTES;

  private _backlogLogged = 0;

  private _backlogHardLogged = 0;

  /* ---------- 事件合并（保序）：流式 delta 拼接、工具中间输出按 toolCallId 取最新 ---------- */
  private pendingDelta: any = null;

  private pendingTools = new Map<string, any>();

  private coalesceTimer: any = null;

  /** 分支世代（epoch）：同一 Bridge 实例里换分支（navigate_tree / 终端 /tree）后 +1。
   *  relay 收到**同一 instance** 的 epoch 变化 → store.reset()，随后的对齐必然走全量 seed，
   *  否则新旧分支消息会在存储里并集。
   *  instance 是本 Bridge 的随机 id：pi 重启 / runtime 重载后 instance 变了，epoch 从 1 重来
   *  不代表换了分支——relay 不清库，由 room_registered 的首尾 hash 判断能否只补尾部。 */
  private static nextGeneration = 1;

  private gen = 1;

  private readonly generation = Bridge.nextGeneration++;

  private readonly instance = crypto.randomBytes(6).toString("hex");

  /* ---------- 镜像同步：先问 relay 有多少，再决定只补尾部（append）还是推全量 ---------- */
  private syncTimer: any = null;

  private probeTimer: any = null;

  /** relay 回过 room_registered = 支持 v3 对齐协议（sync / append / snapshot_request） */
  private relayV3 = false;

  /** v4 relay 在 auth_result 里声明的能力；旧 relay 不带时为 null，退回按回包猜 */
  relayCaps: Set<string> | null = null;

  /** 这条连接是按设备令牌（token）还是共享令牌（legacy）登录的 */
  relayAuth: string | null = null;

  private pendingDeliveries: { text: string; key: string; at: number; timer: any; room: string | null; cid: string | null; queueId: string | null }[] = [];



  async cmdRegenerate(args) {
    // 重复回复：重发指定（默认最后一条）user 消息
    const sm = this.ctx && this.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") throw new RemoteError("not_ready", "无法读取会话历史");
    const messages = extractMessages(sm.getBranch() || []);
    const userMsgs = messages.filter((m) => m && typeof m.role === "string" && m.role === "user");
    if (!userMsgs.length) throw new RemoteError("not_found", "会话中没有 user 消息可重发");
    const idx = typeof args.fromIndex === "number" ? args.fromIndex : userMsgs.length - 1;
    const target = userMsgs[Math.max(0, Math.min(userMsgs.length - 1, idx))];
    let text = "";
    const content = target.content;
    if (typeof content === "string") text = content;
    else if (Array.isArray(content)) {
      text = content.filter((b) => b && b.type === "text").map((b) => b.text || "").join("\n");
    }
    if (!text.trim()) throw new RemoteError("bad_args", "目标消息没有可重发的文本");
    const idle = this.isIdleNow();
    this.deliverText(text, "steer");
    return { ok: true, resent: text.slice(0, 120), mode: idle ? "prompt" : "steer" };
  }



  // --- Delegated to bridge-transport.ts ---
  start() { return bridgeStart(this); }
  stop() { return bridgeStop(this); }
  clearTimers() { return bridgeClearTimers(this); }
  gateOpen() { return bridgeGateOpen(this); }
  evaluateGate(reason: string) { return bridgeEvaluateGate(this, reason); }
  armExactExpiry(state: any) { return bridgeArmExactExpiry(this, state); }
  clearExactExpiry() { return bridgeClearExactExpiry(this); }
  detachSocket(ws: any) { return bridgeDetachSocket(this, ws); }
  suspendConnection() { return bridgeSuspendConnection(this); }
  armAttachWatch() { return bridgeArmAttachWatch(this); }
  releaseAttachWatch() { return bridgeReleaseAttachWatch(this); }
  connect() { return bridgeConnect(this); }
  armAuthDeadline(ws: any) { return bridgeArmAuthDeadline(this, ws); }
  clearAuthDeadline() { return bridgeClearAuthDeadline(this); }
  socketGone() { return bridgeSocketGone(this); }
  armLiveness() { return bridgeArmLiveness(this); }
  checkLiveness(now: number = Date.now()): string { return bridgeCheckLiveness(this, now); }
  reviveConnection(why: string) { return bridgeReviveConnection(this, why); }
  scheduleReconnect() { return bridgeScheduleReconnect(this); }
  send(obj: any, opts?: { essential?: boolean }): boolean { return bridgeSend(this, obj, opts); }
  private reconnectForBacklog(what: string, buffered: number, bytes: number) { return bridgeReconnectForBacklog(this, what, buffered, bytes); }
  sendRaw(payload: string, opts?: { essential?: boolean }, what?: string): boolean { return bridgeSendRaw(this, payload, opts, what); }
  private armCoalesce(ms: number) { return bridgeArmCoalesce(this, ms); }
  flushPending() { return bridgeFlushPending(this); }
  private sendEvent(ev: any, essential: boolean) { return bridgeSendEvent(this, ev, essential); }
  private noteStreamTruncated(type: string, dropped: number) { return bridgeNoteStreamTruncated(this, type, dropped); }
  private capDeltaEvent(ev: any) { return bridgeCapDeltaEvent(this, ev); }
  private appendDelta(pending: any, a: any) { return bridgeAppendDelta(this, pending, a); }
  emitEvent(ev: any) { return bridgeEmitEvent(this, ev); }
  private emitEventNow(ev: any) { return bridgeEmitEventNow(this, ev); }
  private persistedMessageEntry(message: any): { entryId: string; raw: any[] } | null { return bridgePersistedMessageEntry(this, message); }
  private beginImageAddressWait(event: any, frame: any): boolean { return bridgeBeginImageAddressWait(this, event, frame); }
  private scheduleImageAddressResolve() { return bridgeScheduleImageAddressResolve(this); }
  private resolveImageAddress() { return bridgeResolveImageAddress(this); }
  private tryResolveImageAddress(entry: any): boolean { return bridgeTryResolveImageAddress(this, entry); }
  private finishImageAddress(hit: { entryId: string; raw: any[] } | null) { return bridgeFinishImageAddress(this, hit); }
  private dropPendingImageAddress() { return bridgeDropPendingImageAddress(this); }
  branchTaskList(): any | null { return bridgeBranchTaskList(this); }
  pushTaskList() { return bridgePushTaskList(this); }
  pushTaskListFromTool(event: any) { return bridgePushTaskListFromTool(this, event); }
  pushTaskListFromEntry(entry: any) { return bridgePushTaskListFromEntry(this, entry); }
  private emitTaskList(tasks: TaskItem[], source: TaskSource, at?: number) { return bridgeEmitTaskList(this, tasks, source, at); }

  // --- Delegated to bridge-dialog.ts ---
  installDialogTap() { return bridgeInstallDialogTap(this); }
  uninstallDialogTap() { return bridgeUninstallDialogTap(this); }
  noteDialogCapture(kind: string, args: any[]): string | null { return bridgeNoteDialogCapture(this, kind, args); }
  noteDialogClosed(dialogId: string, outcome: string) { return bridgeNoteDialogClosed(this, dialogId, outcome); }
  private dialogCancelValue(kind: string): any { return bridgeDialogCancelValue(this, kind); }
  canRemoteAnswerDirect(): boolean { return bridgeCanRemoteAnswerDirect(this); }
  reclaimLocalDialogs() { return bridgeReclaimLocalDialogs(this); }
  beginDialog(kind: string, args: any[], release: () => any, onSettle?: (reason: string) => void, opts?: { directRemote?: boolean; allowFreeText?: boolean }): Promise<any> | null { return bridgeBeginDialog(this, kind, args, release, onSettle, opts); }
  private activateHeldDialog(entry: any) { return bridgeActivateHeldDialog(this, entry); }
  private activateNextHeldDialog() { return bridgeActivateNextHeldDialog(this); }
  private fireDialogSettle(entry: any, reason: string) { return bridgeFireDialogSettle(this, entry, reason); }
  private settleHeldDialog(entry: any, value: any, reason: string, note?: string, noteEnc?: string) { return bridgeSettleHeldDialog(this, entry, value, reason, note, noteEnc); }
  private dropQueuedDialog(entry: any) { return bridgeDropQueuedDialog(this, entry); }
  private dialogAnswerValue(entry: any, msg: any): { ok: boolean; value?: any } { return bridgeDialogAnswerValue(this, entry, msg); }
  private dialogSealContext(): { entry: any; ack: Buffer } | null { return bridgeDialogSealContext(this); }
  private sealKeyFileInvalid(): boolean { return bridgeSealKeyFileInvalid(this); }
  noteSealKeyFileFault() { return bridgeNoteSealKeyFileFault(this); }
  noteSealFailure(what: string, err?: any) { return bridgeNoteSealFailure(this, what, err); }
  noteSealSuccess() { return bridgeNoteSealSuccess(this); }
  private sealInteractionEvent(ev: any): any { return bridgeSealInteractionEvent(this, ev); }
  private openSealedAnswer(msg: any): { ok: boolean; msg?: any } { return bridgeOpenSealedAnswer(this, msg); }
  noteDialogAnswer(msg: any) { return bridgeNoteDialogAnswer(this, msg); }
  foreignAskUserPresent(): boolean { return bridgeForeignAskUserPresent(this); }
  syncAskUserActivation() { return bridgeSyncAskUserActivation(this); }
  setAskUserEnabled(enabled: boolean) { return bridgeSetAskUserEnabled(this, enabled); }
  async executeAskUser(params: any, ctx: any, signal?: any): Promise<any> { return bridgeExecuteAskUser(this, params, ctx, signal); }
  private async askConfirmHeldOrLocal(ui: any, title: string, detail: string, opts: any): Promise<any> { return bridgeAskConfirmHeldOrLocal(this, ui, title, detail, opts); }
  private async askInputHeldOrLocal(ui: any, title: string, placeholder: string | undefined, opts: any): Promise<any> { return bridgeAskInputHeldOrLocal(this, ui, title, placeholder, opts); }
  private async askSelectHeldOrLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectHeldOrLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async askSelectLocal(ui: any, ctx: any, title: string, display: string[], opts: any, allowFreeText: boolean): Promise<any> { return bridgeAskSelectLocal(this, ui, ctx, title, display, opts, allowFreeText); }
  private async executeAskMulti(title: string, options: string[], p: any, ui: any, opts: any): Promise<any> { return bridgeExecuteAskMulti(this, title, options, p, ui, opts); }
  private async askMultiLocalFallback(ui: any, title: string, display: string[], max: number, opts: any): Promise<string[]> { return bridgeAskMultiLocalFallback(this, ui, title, display, max, opts); }
  setApprovalGate(cfg: any) { return bridgeSetApprovalGate(this, cfg); }
  getApprovalPolicy() { return bridgeGetApprovalPolicy(this); }
  setApprovalPolicy(args: any) { return bridgeSetApprovalPolicy(this, args); }
  async checkToolCallApproval(event: any, ctx: any): Promise<any> { return bridgeCheckToolCallApproval(this, event, ctx); }
  private async approvalSelectHeldOrLocal(ctx: any, title: string): Promise<{ picked: any; settleReason: string }> { return bridgeApprovalSelectHeldOrLocal(this, ctx, title); }
  private releaseHeldDialogToLocal(entry: any, onDone?: () => void) { return bridgeReleaseHeldDialogToLocal(this, entry, onDone); }
  private pumpLocalReleases() { return bridgePumpLocalReleases(this); }
  releaseAllHeldDialogs(mode: "local" | "cancel") { return bridgeReleaseAllHeldDialogs(this, mode); }
  private republishLocalDialogs() { return bridgeRepublishLocalDialogs(this); }
  noteUiObserve(name: string, args: any[]) { return bridgeNoteUiObserve(this, name, args); }
  emitExtStatus() { return bridgeEmitExtStatus(this); }
  noteUiPromptSignal(event: any) { return bridgeNoteUiPromptSignal(this, event); }

  // --- Delegated to bridge-crypto.ts ---
  applyRelayCaps(msg: any) { return bridgeApplyRelayCaps(this, msg); }
  noteKeyAuthed(msg: any) { return bridgeNoteKeyAuthed(this, msg); }
  reportAckFp() { return bridgeReportAckFp(this); }
  acceptContentKeyGrant(msg: any) { return bridgeAcceptContentKeyGrant(this, msg); }
  answerContentKeyRequest(msg: any) { return bridgeAnswerContentKeyRequest(this, msg); }
  noteKeyMismatch(detail: string) { return bridgeNoteKeyMismatch(this, detail); }
  accountAck(): Buffer | null { return bridgeAccountAck(this); }
  accountAckCandidates(ackFpHint?: string | null): { ack: Buffer; fp: string; prev: boolean }[] { return bridgeAccountAckCandidates(this, ackFpHint); }
  contentReady(): boolean { return bridgeContentReady(this); }
  ensureRoomKey(roomId: string): any { return bridgeEnsureRoomKey(this, roomId); }
  noteRoomKeyStale(roomId: string) { return bridgeNoteRoomKeyStale(this, roomId); }
  clearRoomKeyStale(roomId: string) { return bridgeClearRoomKeyStale(this, roomId); }
  adoptRoomWrap(roomId: string, rckWrap: any, ackFpHint?: string | null): any { return bridgeAdoptRoomWrap(this, roomId, rckWrap, ackFpHint); }
  encEntry(roomId: string | null): any { return bridgeEncEntry(this, roomId); }
  noteRoomCrypto(msg: any): boolean { return bridgeNoteRoomCrypto(this, msg); }
  maybeMigrateRoom(room: string): boolean { return bridgeMaybeMigrateRoom(this, room); }
  maybeContentBecameReady() { return bridgeMaybeContentBecameReady(this); }
  consumeRemoteEcho(userMessage: any): string | null { return bridgeConsumeRemoteEcho(this, userMessage); }
  encryptEventForRoom(ev: any): any { return bridgeEncryptEventForRoom(this, ev); }
  private isRoomEncrypted(roomId: string | null): boolean { return bridgeIsRoomEncrypted(this, roomId); }

  // --- Delegated to bridge-sync.ts ---
  roomPayload() { return bridgeRoomPayload(this); }
  bumpEpoch(reason: string) { return bridgeBumpEpoch(this, reason); }
  clearSessionContextDirty() { return bridgeClearSessionContextDirty(this); }
  snapshotPreSwitchContext(sm: any) { return bridgeSnapshotPreSwitchContext(this, sm); }
  markSessionContextDirty(commandCtx?: any) { return bridgeMarkSessionContextDirty(this, commandCtx); }
  contextMsgKey(m: any): string { return bridgeContextMsgKey(this, m); }
  reconcileDirtyContext(canonical: any[], rawIncoming: any[]): any[] { return bridgeReconcileDirtyContext(this, canonical, rawIncoming); }
  bindSession(ctx: any, opts?: { preserveContextDirty?: boolean }) { return bridgeBindSession(this, ctx, opts); }
  noteSessionBound(changed: boolean, previousId: any) { return bridgeNoteSessionBound(this, changed, previousId); }
  noteManifestActivity() { return bridgeNoteManifestActivity(this); }
  enqueueManifest(partial: any) { return bridgeEnqueueManifest(this, partial); }
  async collectSessions() { return bridgeCollectSessions(this); }
  liveMessageCount() { return bridgeLiveMessageCount(this); }
  syntheticSession(id: any) { return bridgeSyntheticSession(this, id); }
  stampSession(row: any) { return bridgeStampSession(this, row); }
  async flushManifest() { return bridgeFlushManifest(this); }
  mirror(): any[] | null { return bridgeMirror(this); }
  requestSync(reason: string, register = false) { return bridgeRequestSync(this, reason, register); }
  scheduleProbe(ms: number) { return bridgeScheduleProbe(this, ms); }
  alignTail(L: any[], info: any, hashFn: (m: any) => string = hashOf): number { return bridgeAlignTail(this, L, info, hashFn); }
  syncSnapshot(info: any) { return bridgeSyncSnapshot(this, info); }
  serializeSnapshot(msgs: any[], extra: any, allowDrop = false, roomId?: string, preEnveloped = false): { json: string; dropped: number } | null { return bridgeSerializeSnapshot(this, msgs, extra, allowDrop, roomId, preEnveloped); }
  pushSnapshot(reason: string, pre?: any[], roomId?: string) { return bridgePushSnapshot(this, reason, pre, roomId); }
  private translateCompactionHook(event: any): boolean { return bridgeTranslateCompactionHook(this, event); }
  forward(event: any, translate = true) { return bridgeForward(this, event, translate); }
  setBusy(b: boolean) { return bridgeSetBusy(this, b); }
  isIdleNow(): boolean { return bridgeIsIdleNow(this); }
  noteTurnStopped(source: "remote" | "local") { return bridgeNoteTurnStopped(this, source); }
  private retryAuthLater(code: string, error: any) { return bridgeRetryAuthLater(this, code, error); }
  refreshUsage(msg: any): Promise<any> { return bridgeRefreshUsage(this, msg); }
  private onAuthSuccess() { return bridgeOnAuthSuccess(this); }
  handle(msg: any) { return bridgeHandle(this, msg); }

  // --- Delegated to bridge-queue.ts ---
  cannotPrompt(): RemoteError | null { return bridgeCannotPrompt(this); }
  private commandCatalog(): any[] | null { return bridgeCommandCatalog(this); }
  private isExtensionCommand(text: string): boolean { return bridgeIsExtensionCommand(this, text); }
  deliverText(text: string, behavior: string, images?: any[], cid?: string, options?: { expandPromptTemplates?: boolean; queueId?: string }) { return bridgeDeliverText(this, text, behavior, images, cid, options); }
  dropDeliveryEntry(entry: any): boolean { return bridgeDropDeliveryEntry(this, entry); }
  dropDelivery(text: string): boolean { return bridgeDropDelivery(this, text); }
  async inject(text: string, cid?: string) { return bridgeInject(this, text, cid); }
  watchDelivery(text: string, cid?: string, queueId?: string): any { return bridgeWatchDelivery(this, text, cid, queueId); }
  abandonDeliveries(error: string) { return bridgeAbandonDeliveries(this, error); }
  trackDelivery(event: any) { return bridgeTrackDelivery(this, event); }
  noteQueuedInput(event: any) { return bridgeNoteQueuedInput(this, event); }
  private syncOutboundQueue(event: any) { return bridgeSyncOutboundQueue(this, event); }
  private consumeQueuedUser(message: any) { return bridgeConsumeQueuedUser(this, message); }
  private shiftPlaceholderHead(queue: string[]): boolean { return bridgeShiftPlaceholderHead(this, queue); }
  private shiftDeliveredText(queue: string[], seenKey: string): boolean { return bridgeShiftDeliveredText(this, queue, seenKey); }
  private clearQueueIfIdle() { return bridgeClearQueueIfIdle(this); }
  private publishQueue() { return bridgePublishQueue(this); }
  remoteQueueSnapshot(): { rev: number; items: any[] } { return bridgeRemoteQueueSnapshot(this); }
  publishRemoteQueue() { return bridgePublishRemoteQueue(this); }
  private trimRemoteQueue() { return bridgeTrimRemoteQueue(this); }
  private touchRemoteQueue() { return bridgeTouchRemoteQueue(this); }
  private enqueueRemoteMessage(segment: RemoteQueueSegment, text: string, images: any[], cid?: string | null): RemoteQueueItem { return bridgeEnqueueRemoteMessage(this, segment, text, images, cid); }
  private findRemoteQueueItem(id: string): RemoteQueueItem | undefined { return bridgeFindRemoteQueueItem(this, id); }
  private markRemoteQueueFailed(queueId: string | null | undefined, error: string, code?: string) { return bridgeMarkRemoteQueueFailed(this, queueId, error, code); }
  private failAllPendingRemoteQueue(error: string, code: string, room?: string | null) { return bridgeFailAllPendingRemoteQueue(this, error, code, room); }
  cmdQueueGet(args?: any) { return bridgeCmdQueueGet(this, args); }
  cmdQueueEdit(args: any) { return bridgeCmdQueueEdit(this, args); }
  cmdQueueCancel(args: any) { return bridgeCmdQueueCancel(this, args); }
  private injectRemoteQueueItem(item: RemoteQueueItem, forceSteer = false) { return bridgeInjectRemoteQueueItem(this, item, forceSteer); }
  async cmdQueueSend(args: any) { return bridgeCmdQueueSend(this, args); }
  flushRemoteQueue(kind: "turn_end" | "settled" | "idle" = "idle") { return bridgeFlushRemoteQueue(this, kind); }
  resetRemoteQueueForSession(error: string, code: string, room?: string | null) { return bridgeResetRemoteQueueForSession(this, error, code, room); }
  failRemote(text: string, error: string, room?: string | null, cid?: string | null, code?: string) { return bridgeFailRemote(this, text, error, room, cid, code); }
  echoRemote(text: string, cid?: string) { return bridgeEchoRemote(this, text, cid); }
  async cmdSetModel(args: any) { return bridgeCmdSetModel(this, args); }
  async cmdSendLike(kind: string, args: any) { return bridgeCmdSendLike(this, kind, args); }
  private pendingMessagesNow(): boolean | null { return bridgePendingMessagesNow(this); }
  private editorTextApi(): { get: () => string | null; set: (text: string) => void } | null { return bridgeEditorTextApi(this); }
  private tuiJoinedQueue(queued: string[], currentText: string): string { return bridgeTuiJoinedQueue(this, queued, currentText); }
  private captureAbortQueue(): { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null } { return bridgeCaptureAbortQueue(this); }
  private matchQueueDeliveries(queued: string[]): any[] | null { return bridgeMatchQueueDeliveries(this, queued); }
  private handBackAbortedQueue(snap: { pending: boolean | null; queued: string[]; beforeText: string | null; editor: { get: () => string | null; set: (text: string) => void } | null }): void { return bridgeHandBackAbortedQueue(this, snap); }
  async cmdAbort() { return bridgeCmdAbort(this); }

  // --- Delegated to bridge-commands.ts ---
  runCommand(msg: any) { return bridgeRunCommand(this, msg); }
  sendResult(room: any, id: any, ok: boolean, data: any, error?: string, code?: string) { return bridgeSendResult(this, room, id, ok, data, error, code); }
  withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> { return bridgeWithTimeout<T>(this, p, ms, what); }
  async executeCommand(command: string, args: any): Promise<any> { return bridgeExecuteCommand(this, command, args); }
  cmdGetState() { return bridgeCmdGetState(this); }
  _settingOr(path: string, dflt: any): any { return bridge_SettingOr(this, path, dflt); }
  async cmdCompact(args: any) { return bridgeCmdCompact(this, args); }
  cmdGetMessages(args?: any) { return bridgeCmdGetMessages(this, args); }
  cmdGetEntries(args: any) { return bridgeCmdGetEntries(this, args); }
  cmdGetLastAssistantText() { return bridgeCmdGetLastAssistantText(this); }
  _defaultModelSetting(): any { return bridge_DefaultModelSetting(this); }
  cmdGetModels() { return bridgeCmdGetModels(this); }
  cmdGetAllTools() { return bridgeCmdGetAllTools(this); }
  cmdGetGitBranch() { return bridgeCmdGetGitBranch(this); }
  cmdGetProjection() { return bridgeCmdGetProjection(this); }
  cmdGetProviderAuth() { return bridgeCmdGetProviderAuth(this); }
  async _refreshModelRegistry(): Promise<{ refreshed: boolean; restartRequired: boolean; refreshError?: string }> { return bridge_RefreshModelRegistry(this); }
  async cmdUpsertModelProvider(args: any) { return bridgeCmdUpsertModelProvider(this, args); }
  async cmdDeleteModelProvider(args: any) { return bridgeCmdDeleteModelProvider(this, args); }
  async cmdUpsertProviderModel(args: any) { return bridgeCmdUpsertProviderModel(this, args); }
  async cmdUpsertProviderModels(args: any) { return bridgeCmdUpsertProviderModels(this, args); }
  async cmdDeleteProviderModel(args: any) { return bridgeCmdDeleteProviderModel(this, args); }
  async cmdFetchProviderModels(args: any) { return bridgeCmdFetchProviderModels(this, args); }
  cmdGetMcpServers() { return bridgeCmdGetMcpServers(this); }
  cmdUpsertMcpServer(args: any) { return bridgeCmdUpsertMcpServer(this, args); }
  cmdToggleMcpServer(args: any) { return bridgeCmdToggleMcpServer(this, args); }
  cmdDeleteMcpServer(args: any) { return bridgeCmdDeleteMcpServer(this, args); }
  cmdGetSystemPrompt() { return bridgeCmdGetSystemPrompt(this); }
  cmdGetFlags(args: any) { return bridgeCmdGetFlags(this, args); }
  async cmdExportSession(args: any) { return bridgeCmdExportSession(this, args); }
  cmdGetEntry(args: any) { return bridgeCmdGetEntry(this, args); }
  cmdGetRouting() { return bridgeCmdGetRouting(this); }
  cmdGetLabels() { return bridgeCmdGetLabels(this); }
  cmdGetChildren(args: any) { return bridgeCmdGetChildren(this, args); }
  cmdGetScopedModels() { return bridgeCmdGetScopedModels(this); }
  cmdDeleteSession(args: any) { return bridgeCmdDeleteSession(this, args); }
  cmdGetSettings() { return bridgeCmdGetSettings(this); }
  cmdSettingsSet(args: any) { return bridgeCmdSettingsSet(this, args); }
  bashCwdAllowed(want: any): boolean { return bridgeBashCwdAllowed(this, want); }
  async cmdBash(args: any) { return bridgeCmdBash(this, args); }
  cmdAbortBash() { return bridgeCmdAbortBash(this); }
  safeRead<T>(fn: () => T, fallback: T): T { return bridgeSafeRead<T>(this, fn, fallback); }
  buildUsage() { return bridgeBuildUsage(this); }
  pushUsage(_reason?: string) { return bridgePushUsage(this, _reason); }
  cmdGetSessionStats() { return bridgeCmdGetSessionStats(this); }
  sessionCwd(): string | null { return bridgeSessionCwd(this); }
  cmdGetFile(args: any) { return bridgeCmdGetFile(this, args); }
  private entryContentBlocks(entryId: string): { entry: any; blocks: any[] } { return bridgeEntryContentBlocks(this, entryId); }
  cmdGetImage(args: any) { return bridgeCmdGetImage(this, args); }
  cmdGetHostDiag() { return bridgeCmdGetHostDiag(this); }

  // --- Delegated to bridge-sessions.ts ---
  async cmdRenameSessionFile(args: any) { return bridgeCmdRenameSessionFile(this, args); }
  async cmdExportSessionFile(args: any) { return bridgeCmdExportSessionFile(this, args); }
  async cmdForkSessionFile(args: any) { return bridgeCmdForkSessionFile(this, args); }
  forkSessionFileReadOnly(sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string { return bridgeForkSessionFileReadOnly(this, sourcePath, dir, scan, customPath, opts); }
  async loadPiPackage(): Promise<any> { return bridgeLoadPiPackage(this); }
  currentSessionFile(): string | null { return bridgeCurrentSessionFile(this); }
  parseSessionFile(p: string, cur: string | null): any { return bridgeParseSessionFile(this, p, cur); }
  async cmdListSessions(args: any) { return bridgeCmdListSessions(this, args); }
  async cmdSearchSessionBodies(args: any) { return bridgeCmdSearchSessionBodies(this, args); }
  async scanSessionBody(p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> { return bridgeScanSessionBody(this, p, needle, budgetHit, addBytes); }
  cmdGetForkMessages() { return bridgeCmdGetForkMessages(this); }
  cmdGetTree(args?: any) { return bridgeCmdGetTree(this, args); }
  sessionDir(): string | null { return bridgeSessionDir(this); }
  resolveSessionJailPath(p: string, allowSiblingProjects: boolean): string { return bridgeResolveSessionJailPath(this, p, allowSiblingProjects); }
  jailSessionPath(p: string): string { return bridgeJailSessionPath(this, p); }
  jailInactiveSessionPath(p: string): string { return bridgeJailInactiveSessionPath(this, p); }
  resolveSession(q: string): any { return bridgeResolveSession(this, q); }
  normalizeOpArgs(kind: string, raw: any): any { return bridgeNormalizeOpArgs(this, kind, raw); }
  async settleBeforeSessionOp(kind: string): Promise<void> { return bridgeSettleBeforeSessionOp(this, kind); }
  resolveNavigateTree(commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null { return bridgeResolveNavigateTree(this, commandCtx); }
  navigateTreeError(e: any): RemoteError { return bridgeNavigateTreeError(this, e); }
  async runSessionOp(kind: string, args: any, commandCtx?: any): Promise<any> { return bridgeRunSessionOp(this, kind, args, commandCtx); }
  async navigateTreeWithSummary(targetId: string, commandCtx?: any): Promise<any> { return bridgeNavigateTreeWithSummary(this, targetId, commandCtx); }
  async runManualOp(manualArgs: string, cmdCtx: any): Promise<any> { return bridgeRunManualOp(this, manualArgs, cmdCtx); }
  notifySafe(ctx: any, text: string, level?: string) { return bridgeNotifySafe(this, ctx, text, level); }
  notifyRemote(text: string) { return bridgeNotifyRemote(this, text); }

  // --- Delegated to pty-shell.ts ---
  private hasPythonPty(): boolean { return bridgeHasPythonPty(this); }
  private resolveInteractiveShell(): string { return bridgeResolveInteractiveShell(this); }
  private buildShellEnv(): Record<string, string> { return bridgeBuildShellEnv(this); }
  private clampShellSize(raw: any, min: number, max: number, fallback: number): number { return bridgeClampShellSize(this, raw, min, max, fallback); }
  private resizeShellProc(shellState: NonNullable<Bridge["activeShell"]>, cols: number, rows: number) { return bridgeResizeShellProc(this, shellState, cols, rows); }
  closeActiveShell(reason = "closed") { return bridgeCloseActiveShell(this, reason); }
  cmdShellOpen(args: any) { return bridgeCmdShellOpen(this, args); }
  cmdShellInput(args: any) { return bridgeCmdShellInput(this, args); }
  cmdShellResize(args: any) { return bridgeCmdShellResize(this, args); }
  cmdShellClose(args: any) { return bridgeCmdShellClose(this, args); }

}

// ================ [source: extension/src/index.ts] ================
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
