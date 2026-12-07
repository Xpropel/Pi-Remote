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
