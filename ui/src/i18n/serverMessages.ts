import { getLanguage, translate } from "./index.ts"
import type { Language } from "./locale.ts"

const HAN_OR_FW_RE = /[\u4e00-\u9fff，。！？；：（）「」『』、【】《》]/

/** Exact server/extension messages and labels that may arrive over the wire. */
const EXACT_KEYS: ReadonlySet<string> = new Set([
  // relay/controllers.js
  "Android 平板",
  "Android 手机",
  "手机",
  "平板",
  "Android 平板 · App",
  "Android 手机 · App",
  "Web 浏览器",

  // relay/commands.js
  "这台设备从未连接过",
  "设备未连接：先在电脑上打开 attach 窗口",
  "这台设备没有在跑的会话，先启用/新建一个",
  "这台设备上没有这个会话",
  "该目录不在这台设备的允许列表里",
  "正在启动另一个会话，请稍候",
  "参数错误：cwd 与 sessionId 必须二选一",

  // relay/conn.js
  "10 秒内未完成认证",
  "本服务只接受 JSON 文本帧",
  "操作太频繁",
  "不是合法 JSON",
  "服务端处理消息时出错",

  // relay/local.js & viewer.js
  "这台设备已启用密钥配对，不能用旧方式重新配对（请用新版 attach；确需重来先在管理端撤销该设备）",
  "这台设备的钥已登记且未撤销，配对不能换钥（换钥请用 key_update，或先撤销设备再重新配对）",
  "这台设备已经配过对；重新配对需要旧设备令牌（先撤销或在本机 attach --pair 时带上原令牌）",
  "设备公钥保存失败",
  "设备令牌保存失败",
  "配对尝试太频繁，请一分钟后再试",
  "设备信息不完整：需要 name、platform，id 只能用字母数字和 ._-",
  "公钥材料不合规：需要 Ed25519 签名公钥与 P-256 box 公钥（spki der base64）及 pop 签名",
  "公钥持有证明（pop）验签失败：签名与所登记的公钥不匹配",
  "未使用的配对码太多，等旧的过期后再生成",
  "带公钥申请链接码时必须自带配对码（pop 签的就是它），请重新生成后再申请",
  "自带的配对码已被占用，请换一个重新申请",
  "没有待验签的挑战，请重新发起 auth",
  "鉴权挑战已过期，请重连后重试",
  "签名不正确",
  "token 不正确",
  "钥鉴权需要合法的 deviceId",
  "这台设备没有登记公钥，无法用密钥登录（先完成密钥配对）",
  "出示的钥指纹与名册登记不一致",
  "clientNonce 不合规（需 16–64 字节的 base64）",
  "这台设备已启用密钥登录，设备令牌已停用",
  "设备令牌不正确",
  "relay 只接受配对换来的设备令牌，请先配对",
  "该连接已登记房间",
  "设备登记字段不完整",
  "该连接已登记为设备窗口",
  "房间 id 非法",
  "本机执行失败",
  "消息未注入",
  "本设备未登记公钥，不能请求内容钥交付",
  "本账号当前没有其他在线的持钥端，内容钥交付要等持钥设备上线后再请求",
  "content_key_grant 字段不合规（需要 to 指纹、nonce 与 ct 包裹）",
  "本设备未登记公钥，不能发送内容钥交付",
  "目标设备不在线，内容钥未能送达（relay 不缓存交付，请待其上线后重发）",
  "ackFp 必须是 16 位小写十六进制指纹",
  "本设备没有在册公钥，不能轮换（先完成密钥配对）",
  "新公钥不合规：需要 Ed25519 签名公钥与 P-256 box 公钥（spki der base64）",
  "key_update 验签失败：须由当前登记的设备私钥对新公钥签名",
  "新公钥保存失败",
  "本机连接已断开，命令结果未知",
  "需要管理员令牌",
  "cid 不合法",
  "本机未连接，无法执行",
  "本机消息通道不可用，命令未能送出，请稍后重试",
  "该会话已加密，正文搜索不支持",
  "该命令必须指定房间",
  "会话 id 不合法",
  "会话正在运行，不能删除",
  "设备未连接，连上后才能删除",
  "这台设备的连接窗口（attach）需要更新",
  "钥鉴权需要合法的 viewerId",
  "该观看端没有登记公钥，无法用密钥登录（先完成观看端登记）",
  "名册中的观看端签名公钥不合规",
  "此端未声明 room.inbox 能力",
  "此端未声明 room.schedule 能力",
  "会话不存在",
  "已加密会话不支持明文定时消息",
  "定时消息不存在或已结束",
  "定时消息不存在",
  "查询超时",
  "读取会话清单失败",
  "该会话已加密，需要支持正文加密的客户端",
  "该会话观看人数已满",
  "history 分页已废弃，请以 subscribe 时的 snapshot 为准",
  "加密消息缺少合法的 enc 信封（ct/h）",
  "本机未连接，消息无法送达",
  "本机消息通道积压，消息未能送出，请稍后重试",
  "该会话未加密，不能发送 enc 信封",
  "消息为空",
  "此端未声明 prefs.sync 能力",
  "偏好同步太频繁，请稍后再试",
  "偏好子集帧太大",
  "偏好子集不合法（只收 theme/chrome/font/size/mono + mobileNav）",
  "该弹窗已加密，需要支持 crypto.dialog 的客户端",
  "action 只能是 allow / submit / deny",
  "应答形态与弹窗形态不一致",
  "本机没有回应应答结果，请重试",
  "本机未连接，无法中断",
  "本机消息通道积压，中断请求未能送出，请稍后重试",
  "设备等待连接已断开，请在设备上重新运行 attach --link",
  "relay 内部未就绪",
  "缺少 deviceId",
  "撤销失败：令牌文件写不进去",
  "viewerId 不合规",
  "公钥不合规：signPub/boxPub 都必须是 P-256 spki 公钥（base64）",
  "该 viewerId 已登记其他公钥；换钥请先撤销旧登记再重新登记",
  "这把签名公钥已被撤销，请生成新钥后重新登记",
  "登记失败：名册文件写不进去",
  "缺少 viewerId",
  "观看端不存在",
  "撤销失败：名册文件写不进去",
  "撤销只关掉接入层：这台观看端仍留有本账号内容钥（ACK）的副本，密码学上并未移除。要彻底移除，必须轮换 ACK——让任一在线持钥端生成新 ACK 并重新分发给保留的端，被撤销的端不要再收到新钥。",
  "只有完成密钥登录的观看端能请求内容钥交付",
  "观看端名册钥不可用，不能请求内容钥交付",
  "只有完成密钥登录的观看端能发送内容钥交付",
  "观看端名册钥不可用，不能发送内容钥交付",
  "目标端不在线，内容钥未能送达（relay 不缓存交付，请待其上线后重发）",

  // relay/rooms.js & schedule.js
  "此中继未启用定时消息",
  "投递未确认（本机未回执或连接已断开）",
  "排期参数不合法",
  "定时消息需要目标房间",
  "定时消息正文为空",
  "定时消息正文超过 1MB 上限",
  "一期定时消息只支持纯文本（带图片不能设定时）",
  "定时消息需要段位（steer / follow_up）",
  "定时方式不合法（once / every）",
  "一次定时需要目标时刻",
  "目标时刻已过",
  "心跳间隔不能小于 60 秒",
  "触发次数上限不合法",
  "到期时刻必须是未来",
  "定时消息投递失败",
  "定时消息已作废（错过投递窗口）",
  "定时消息已作废（会话已结束）",
  "投递失败",

  // relay/stt.js
  "阿里云百炼 / Chat Audio",
  "OpenAI Whisper 兼容",
  "阿里云百炼",
  "DeepSeek 语音",
  "自定义供应商",
  "接口地址不能为空",
  "接口地址不能包含空格或控制字符",
  "接口地址不是合法的 URL",
  "接口地址不能包含用户名或密码",
  "接口地址仅支持 https://（本机自托管支持 http://127.0.0.1 或 http://localhost）",
  "不允许访问该目标主机地址",
  "远程接口必须使用 https://（仅本机回环地址允许 http://）",
  "供应商配置格式不正确",
  "供应商 ID 须以小写字母或数字开头，仅允许小写字母、数字、-、_（1~48 位）",
  "请填写语音识别模型名称",
  "API 密钥不能包含换行或控制字符",
  "API 密钥过长",
  "无效的供应商 ID",
  "未配置语音识别供应商",
  "音频数据为空",
  "不支持的音频格式（支持 wav / ogg / webm / mp4 / m4a / mp3 / flac）",
  "请指定阿里云百炼语音模型名称",
  "DeepSeek 语音接口仅支持 WAV（16-bit PCM）或 Ogg Opus 格式，请以 audio/wav 上传",
  "请指定语音识别模型名称",
  "语音识别上游请求超时",
  "请求已中止",
  "认证失败次数过多，请稍后再试",
  "需要有效的访问令牌",
  "请求体不是合法的 JSON",
  "配置请求体必须为 JSON 对象",
  "无效的供应商 ID 编码",
  "语音测试请求过于频繁，请稍后再试",
  "语音识别请求过于频繁，请稍后再试",
  "缺少 audioBase64 音频字段",
  "multipart 表单缺少音频 file 字段",
  "不支持的请求方法",
  "未知语音接口路径",
  "语音服务处理失败",

  // extension/src/constants.ts err.v4 defaults
  "鉴权失败",
  "鉴权超时",
  "不是合法的 JSON",
  "参数错误",
  "只接受 JSON 文本帧",
  "单帧太大",
  "请求太频繁，稍后再试",
  "不认识的帧类型",
  "不认识的命令",
  "当前版本不支持这个操作",
  "本机 pi 未连接",
  "目标会话已切换，操作未执行",
  "会话正忙",
  "pi 正在压缩上下文",
  "pi 未选择模型",
  "本机还没准备好",
  "排队超时，命令未执行",
  "这条消息已注入 pi，不能修改或取消",
  "这条待发消息已被其他端修改，请重新加载全文后再编辑",
  "弹窗已被处理，这次应答没有生效",
  "弹窗已关闭或等待超时",
  "超时",
  "找不到目标",
  "本机启动失败",
  "配对码无效",
  "配对码已过期，请重新生成",
  "这台设备已被撤销，请重新配对",
  "设备身份与令牌不符",
  "连接已断开",
  "连接中断，命令结果未知，请确认后再操作",
  "这个会话不在设备的会话目录里，请在 pi 里删除",
  "不在允许浏览的范围内",
  "文件夹不存在",
  "这不是文件夹",
  "没有权限读取这个文件夹",
  "这台设备没有开启文件夹浏览",
  "该房间已加密，需要支持加密的端",
  "本账号各端内容钥指纹不一致",
  "内部错误",
  "服务端出错",

  // extension/src/bridge-commands.ts
  "执行失败",
  "set_model 需要 provider 和 modelId",
  "set_thinking_level 需要 level",
  "set_session_name 需要 name",
  "set_active_tools 需要 tools 数组",
  "会话正忙（模型还在跑），请等当前回合结束再重新生成",
  "会话正忙（模型还在跑），压缩易失败，请等它闲了再试",
  "当前上下文不支持 compact",
  "since 不是有效的 entry id（先全量 get_entries 或用 get_tree 的节点 id）",
  "本机 pi 的 SessionManager 没有 buildSessionProjection",
  "新会话或重载 pi 后连接生效",
  "新会话或重载 pi 后连接状态更新",
  "新会话或重载 pi 后断开移除",
  "无法读取会话",
  "导出函数不可用",
  "get_entry 需要 entryId",
  "不能删除当前会话（先切换走再删）",
  "删除失败",
  "运行中的 pi 从内存读取设置（SettingsManager 缓存）；写入 settings.json 不会热更新",
  "重启 pi 后生效。在本机 TUI 执行 /reload 会重载设置与扩展，但启动期设置（主题/TUI 模式等）仍需重启",
  "bash 接口已在本机禁用（移除 PI_REMOTE_ALLOW_BASH=0 / PI_REMOTE_DISABLE_SHELL=1 后重启 pi）",
  "bash 需要 command",
  "当前 pi 不支持 exec",
  "无法读取会话条目",
  "get_image 需要 entryId",
  "get_image 需要非负整数 blockIndex",
  "该图片块没有可读的 base64 数据",

  // extension/src/bridge-dialog.ts & bridge-queue.ts & bridge-sync.ts & bridge-transport.ts & bridge.ts
  "是",
  "否",
  "set_approval_policy 需要对象参数",
  "approval scope 只能是 read-only、workspace 或 full",
  "allowlist 必须是字符串数组",
  "allowlist 条目过多（上限 64）",
  "allowlist 每项必须是字符串",
  "allowlist 命令不合法（需 1-160 字符且不含控制字符）",
  "扩展未就绪",
  "pi 正在压缩上下文，消息未注入（压缩结束后重发）",
  "pi 未选择模型，消息未注入",
  "（附图）",
  "pi 引用已失效（会话切换/reload），消息未送达",
  "pi 没有接收这条消息（可能正在压缩、模型/认证不可用，或被其他扩展拦截）",
  "等待送达确认的消息过多，这条未确认",
  "queue_edit 需要 id",
  "queue_edit 需要非空 text",
  "queue_cancel 需要 id",
  "这条待发消息已被取消",
  "queue_send 需要 id",
  "当前上下文不支持中断，无法立即发送",
  "中断当前操作超时，消息仍在待发中；请稍后重试",
  "注入失败",
  "模型切换被拒绝（pi.setModel 返回 false）",
  "会话正忙：请指定 streamingBehavior（steer=当前回合后插入 / followUp=等结束后）",
  "已在设置中开启「禁止发送图片」",
  "已停止，这条排队消息没有送进会话",
  "当前上下文不支持 abort",
  "已停止，待发消息没有送进会话",
  "目标会话已切换，消息未注入",
  "目标会话已切换，待发消息未注入",
  "加密消息缺少密文，消息未注入",
  "当前房间内容钥未就绪，消息未注入",
  "加密消息解密失败，消息未注入",
  "加密消息校验失败，消息未注入",
  "扩展已重载，消息未确认送达",
  "本机会话已关闭，消息未注入",
  "本机会话已关闭，待发消息未注入",
  "无法读取会话历史",
  "会话中没有 user 消息可重发",
  "目标消息没有可重发的文本",
  "（推荐）",

  // extension/src/bridge-sessions.ts
  "rename_session_file 需要 name",
  "当前活动会话改名请用 set_session_name（不能直接改正在使用的文件）",
  "export_session_file 的 format 只能是 text 或 jsonl",
  "fork_session_file 的 position 只能是 at 或 before",
  "这个会话还没有用户/助手消息，没有可分叉的分支",
  "这个会话没有活动分支",
  "冷 fork 缺少流式索引",
  "拿不到会话目录，拒绝切换会话",
  "只支持 .jsonl 会话文件",
  "switch_session 需要 sessionPath（先用 list_sessions 拿路径）",
  "会话中没有 user 消息可 fork",
  "navigate_tree 需要 targetId（用 get_tree 拿节点 id）",
  "pi 正在压缩上下文，不能跳转",
  "会话仍在输出，未切换",
  "pi 未选择模型，无法生成分支摘要；可改用直接跳转",
  "找不到要跳转的节点",
  "分支摘要已中止，未跳转",
  "当前上下文不可用（runtime 可能已失效），请重试",
  "当前会话为空，无法 clone",
  "当前上下文不支持带摘要的跳转",
  "当前 pi 版本没有分支摘要接口（需要 collectEntriesForBranchSummary / generateBranchSummary）；请升级 pi，或改用直接跳转",
  "分支摘要超时，未跳转",
  "分支摘要为空，未跳转",

  // extension/src/config-bridge.ts
  "无法解析设置目录（检查 PI_CODING_AGENT_DIR）",
  "defaultModel 与 defaultProvider 必须成对提供（只改一个会留下不匹配的默认模型）",
  "settings_set 需要 settings 对象",
  "settings_set 至少要有一个设置项",
  "settings_set 不能同时带 settings 与 patch",
  "settings_set 的 settings 必须是对象",
  "settings_set 的 patch 必须是对象",
  "读取设置文件失败",
  "创建设置目录失败",
  "写入设置失败，原文件未改动",
  "命令解析",
  "已配置",
  "upsert_model_provider 需要对象参数",
  "API Key 格式不合法",
  "请提供 Base URL 或 API Key",
  "delete_model_provider 需要对象参数",
  "model 必须是对象",
  "contextWindow 必须是正整数",
  "maxTokens 必须是正整数",
  "upsert_provider_model 需要对象参数",
  "upsert_provider_models 需要 provider 与非空 models 数组",
  "单次最多批量导入 200 个模型",
  "上游模型列表响应过大（超过 4 MB）",
  "fetch_provider_models 需要对象参数",
  "当前 Node 运行时不支持 fetch",
  "该供应商未配置接口地址（Base URL），请先配置接口地址后再拉取模型",
  "请求供应商模型列表超时，请检查宿主机网络或接口地址",
  "无法连接到供应商接口，请检查宿主机网络与 Base URL",
  "供应商返回了非 JSON 响应，请检查 Base URL 是否指向 API 根路径",
  "供应商返回了无法识别的模型列表结构",
  "拉取供应商模型列表失败",
  "delete_provider_model 需要对象参数",
  "upsert_mcp_server 需要对象参数",
  "MCP transport 只能是 stdio、http 或 sse",
  "stdio 类型 MCP 需要合法 command",
  "MCP args 项不合法",
  "MCP args 必须是字符串数组",
  "enabled 必须是布尔值",
  "exposure 不合法",
  "timeout 需为 100~600000 整数",
  "toggle_mcp_server 需要对象参数",
  "mcp.json 中不存在该 MCP 服务",
  "delete_mcp_server 需要对象参数",

  // extension/src/diag.ts
  "没有权限删除这个文件",
  "找不到这个文件",
  "没有权限读取这个文件",
  "符号链接循环，无法读取这个文件",
  "get_file 需要 path",
  "path 含非法字符",
  "path 过长",
  "当前会话没有 cwd，无法限定文件范围",
  "路径越界：只能读取当前会话目录内的文件",
  "路径越界：符号链接指向当前会话目录之外",
  "只能读取普通文件（目录、管道、设备文件不支持）",
  "文件大小读不出来",
  "二进制文件不支持预览（只支持 UTF-8 文本与 png/jpeg/gif/webp 图片）",
  "不是 UTF-8 文本文件，二进制不支持预览",

  // Sub-tokens used by pattern rules
  "未知原因",
  "未知错误",
  "改名",
  "导出",
  "分叉",
  "读取分叉结果",
  "写入新会话",
  "读取会话文件",
  "检查会话路径",
  "API 协议",
  "Provider 名称",
  "模型 ID",
  "模型名称",
  "模型 API",
  "模型 baseUrl",
  "原模型 ID",
  "MCP 名称",
  "原 MCP 名称",
  "必须是字符串数组或 null",
  "数组项必须是字符串",
  "数组项不能为空",
  "数组项不能包含控制字符",
  "只能是 one-at-a-time 或 all",
  "必须是布尔值",
  "必须是非负安全整数",
  "只能是 ask、always 或 never",
  "必须是字符串",
  "不能为空",
  "不能包含控制字符",
  "必须是数组或 null",
  "包来源不能为空",
  "包来源不能包含控制字符",
  "数组项必须是字符串或对象",
  "包含禁用键名",
  "对象项必须包含字符串 source",
  "包 source 不能为空",
  "包 source 不能包含控制字符",
  "必须是对象或 null",
  "模型键不合法",
  "不在写桥白名单",
  "重复出现",
  "不是允许的设置名",
  "必须是对象",
  "不能是空对象",
  "包含非法字符",
  "格式不合法",
  "不是合法 URL",
  "仅支持 http/https 协议",
  "必须是键值对对象",
  "键值过多",
  "值不合法",
  "上一把",
  "当前",
  "无法 base64 解码",
  "（缺失）",
  "（已省略）",
])

/** Sub-value translator for dynamic fragments like actions, labels, and field validation details. */
function localizeFragment(raw: string, language: Language): string {
  const trimmed = raw.trim()
  if (!trimmed || !HAN_OR_FW_RE.test(trimmed)) return raw
  if (EXACT_KEYS.has(trimmed)) return translate(trimmed, [], language)
  return localizeWithPatterns(trimmed, language)
}

type PatternRule = {
  re: RegExp
  key: string
  args?: (match: RegExpExecArray, language: Language) => unknown[]
}

const PATTERN_RULES: readonly PatternRule[] = [
  // relay/controllers.js
  { re: /^(.+) · Web$/, key: "{0} · Web" },

  // relay/commands.js
  { re: /^本机执行超时（(.+?)s）$/, key: "本机执行超时（{0}s）" },

  // relay/local.js & viewer.js
  { re: /^设备身份与令牌不符（(.+)）$/, key: "设备身份与令牌不符（{0}）" },
  { re: /^这台设备已经配对，必须用设备令牌连接（共享 localToken 不能冒用；(.+)）$/, key: "这台设备已经配对，必须用设备令牌连接（共享 localToken 不能冒用；{0}）" },
  { re: /^未知消息类型：(.+)$/, key: "未知消息类型：{0}" },

  // relay/schedule.js
  { re: /^这个会话的定时消息已达上限（(\d+) 条）$/, key: "这个会话的定时消息已达上限（{0} 条）" },
  { re: /^定时消息总数已达上限（(\d+) 条）$/, key: "定时消息总数已达上限（{0} 条）" },

  // relay/stt.js
  { re: /^未知语音供应商：(.+)$/, key: "未知语音供应商：{0}" },
  { re: /^自定义语音供应商最多支持 (\d+) 个$/, key: "自定义语音供应商最多支持 {0} 个" },
  { re: /^不支持的语音识别协议：(.+)$/, key: "不支持的语音识别协议：{0}" },
  { re: /^未找到自定义供应商：(.+)$/, key: "未找到自定义供应商：{0}" },
  { re: /^未找到语音识别供应商：(.+)$/, key: "未找到语音识别供应商：{0}" },
  { re: /^上游鉴权失败（HTTP (\d+)）：([\s\S]+)$/, key: "上游鉴权失败（HTTP {0}）：{1}" },
  { re: /^上游 API 密钥无效或无权限（HTTP (\d+)）$/, key: "上游 API 密钥无效或无权限（HTTP {0}）" },
  { re: /^上游识别失败（HTTP (\d+)）：([\s\S]+)$/, key: "上游识别失败（HTTP {0}）：{1}" },
  { re: /^上游识别失败（HTTP (\d+)）$/, key: "上游识别失败（HTTP {0}）" },
  { re: /^语音识别供应商「(.+)」尚未配置 API 密钥$/, key: "语音识别供应商「{0}」尚未配置 API 密钥", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^连接语音识别服务失败：([\s\S]+)$/, key: "连接语音识别服务失败：{0}" },
  { re: /^请求体超过上限（最大 (\d+) MB）$/, key: "请求体超过上限（最大 {0} MB）" },
  { re: /^音频体积超过上限（最大 (\d+) MB）$/, key: "音频体积超过上限（最大 {0} MB）" },

  // relay/wire.js
  { re: /^协议版本过低（proto=(.+)），本 relay 最低支持 (.+)；请升级客户端$/, key: "协议版本过低（proto={0}），本 relay 最低支持 {1}；请升级客户端" },

  // extension/src/bridge-commands.ts
  { re: /^目标会话已切换（当前会话 (.*?)），命令未执行$/, key: "目标会话已切换（当前会话 {0}），命令未执行" },
  { re: /^排队超时：前面的命令占用太久，(.+?) 未执行$/, key: "排队超时：前面的命令占用太久，{0} 未执行" },
  { re: /^(.+?) 超时（(\d+)s）$/, key: "{0} 超时（{1}s）" },
  { re: /^本模式不支持 ([^：]+)：([\s\S]+)$/, key: "本模式不支持 {0}：{1}" },
  { re: /^未知命令：(.+?)（可用命令见 readyUI\/data-interface\.md）$/, key: "未知命令：{0}（可用命令见 readyUI/data-interface.md）" },
  { re: /^导出失败：([\s\S]+)$/, key: "导出失败：{0}" },
  { re: /^找不到条目：(.+)$/, key: "找不到条目：{0}" },
  { re: /^删除失败：([\s\S]+)$/, key: "删除失败：{0}", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^命令过长（(\d+) 字符，上限 (\d+)），未执行$/, key: "命令过长（{0} 字符，上限 {1}），未执行" },
  { re: /^bash 的 cwd 越界（必须在会话目录或已登记项目内）：([\s\S]+)$/, key: "bash 的 cwd 越界（必须在会话目录或已登记项目内）：{0}" },
  { re: /^条目没有可按 blockIndex 寻址的内容块：(.+)$/, key: "条目没有可按 blockIndex 寻址的内容块：{0}" },
  { re: /^内容块不存在：blockIndex=(\d+)（共 (\d+) 块）$/, key: "内容块不存在：blockIndex={0}（共 {1} 块）" },
  { re: /^第 (\d+) 个内容块不是图片$/, key: "第 {0} 个内容块不是图片" },

  // extension/src/bridge-dialog.ts
  { re: /^设备钥文件的内容钥无效：([\s\S]+)$/, key: "设备钥文件的内容钥无效：{0}" },
  { re: /^对话文本密封失败（([^）]+)）：([\s\S]+)$/, key: "对话文本密封失败（{0}）：{1}" },
  { re: /^对话文本密封失败（([^）]+)）$/, key: "对话文本密封失败（{0}）" },

  // extension/src/bridge-queue.ts
  { re: /^远程待发消息已有 (\d+) 条，等前面的消息注入后再试$/, key: "远程待发消息已有 {0} 条，等前面的消息注入后再试" },
  { re: /^待发消息不存在或已被移除：(.+)$/, key: "待发消息不存在或已被移除：{0}" },
  { re: /^这条待发消息全文约 (.+?)，超过单条全文拉取上限 (.+?)；请在本机查看全文$/, key: "这条待发消息全文约 {0}，超过单条全文拉取上限 {1}；请在本机查看全文" },
  { re: /^找不到模型：(.+?)（用 get_available_models 拿可用清单）$/, key: "找不到模型：{0}（用 get_available_models 拿可用清单）" },
  { re: /^(.+?) 需要 message$/, key: "{0} 需要 message" },
  { re: /^本机没有可执行的命令：(.+?)（用 get_commands 刷新清单）$/, key: "本机没有可执行的命令：{0}（用 get_commands 刷新清单）" },

  // extension/src/bridge-sessions.ts
  { re: /^会话名过长（上限 (\d+) 字符）$/, key: "会话名过长（上限 {0} 字符）" },
  { re: /^会话文件 (.+?)，超过 JSONL 导出上限 (.+?)；请在本机打开 (.+?) 或在导出时调大上限（最多 (.+?)）$/, key: "会话文件 {0}，超过 JSONL 导出上限 {1}；请在本机打开 {2} 或在导出时调大上限（最多 {3}）" },
  { re: /^会话文件 (.+?)，超过文本导出读取上限 (.+?)；请在本机打开 (.+?) 或改用 JSONL（上限 (.+?)）$/, key: "会话文件 {0}，超过文本导出读取上限 {1}；请在本机打开 {2} 或改用 JSONL（上限 {3}）" },
  { re: /^导出结果 (.+?)，超过上限 (.+?)；请调大 maxBytes（最多 (.+?)）或在本机导出$/, key: "导出结果 {0}，超过上限 {1}；请调大 maxBytes（最多 {2}）或在本机导出" },
  { re: /^找不到分叉节点：(.+)$/, key: "找不到分叉节点：{0}" },
  { re: /^分叉失败：源会话在操作期间被截断（条目 (.+)）$/, key: "分叉失败：源会话在操作期间被截断（条目 {0}）" },
  { re: /^分叉失败：源会话在操作期间被修改或损坏（第 (\d+) 字节附近）$/, key: "分叉失败：源会话在操作期间被修改或损坏（第 {0} 字节附近）" },
  { re: /^分叉失败：源会话在操作期间被修改（条目 (.+) 已变化）$/, key: "分叉失败：源会话在操作期间被修改（条目 {0} 已变化）" },
  { re: /^搜索词至少 (\d+) 个字$/, key: "搜索词至少 {0} 个字" },
  { re: /^搜索词太长（上限 (\d+) 字）$/, key: "搜索词太长（上限 {0} 字）" },
  { re: /^会话路径越界（必须在 (.+) 内）$/, key: "会话路径越界（必须在 {0} 内）" },
  { re: /^会话文件不存在：(.+)$/, key: "会话文件不存在：{0}" },
  { re: /^不是普通会话文件：(.+)$/, key: "不是普通会话文件：{0}" },
  { re: /^会话路径越界（符号链接指向 (.+)）$/, key: "会话路径越界（符号链接指向 {0}）" },
  { re: /^找不到会话：(.+?)（用 list_sessions 拿可用会话）$/, key: "找不到会话：{0}（用 list_sessions 拿可用会话）" },
  { re: /^不支持的操作：(.+)$/, key: "不支持的操作：{0}" },
  { re: /^跳转失败：([\s\S]+)$/, key: "跳转失败：{0}" },
  { re: /^找不到要跳转的节点：(.+)$/, key: "找不到要跳转的节点：{0}" },
  { re: /^收集待总结分支失败：([\s\S]+)$/, key: "收集待总结分支失败：{0}" },
  { re: /^生成分支摘要失败：([\s\S]+)$/, key: "生成分支摘要失败：{0}" },
  { re: /^写入分支摘要失败：([\s\S]+)$/, key: "写入分支摘要失败：{0}" },

  // extension/src/bridge-transport.ts & event-projection.ts
  { re: /^结果无法序列化：([\s\S]+)$/, key: "结果无法序列化：{0}" },
  { re: /^结果过大（(.+?)MB，超过单帧上限 (.+?)MB）；请缩小范围后重试（如 get_entries 的 limit）$/, key: "结果过大（{0}MB，超过单帧上限 {1}MB）；请缩小范围后重试（如 get_entries 的 limit）" },

  // extension/src/config-bridge.ts
  { re: /^已配置（\*\*\*\*(.+)）$/, key: "已配置（****{0}）" },
  { re: /^settings_set 一次最多 (\d+) 个设置项$/, key: "settings_set 一次最多 {0} 个设置项" },
  { re: /^该供应商接口未提供模型列表端点（HTTP (\d+)），请使用「添加模型」手动录入$/, key: "该供应商接口未提供模型列表端点（HTTP {0}），请使用「添加模型」手动录入" },
  { re: /^供应商鉴权失败（HTTP (\d+)），请检查 API Key 或鉴权方式$/, key: "供应商鉴权失败（HTTP {0}），请检查 API Key 或鉴权方式" },
  { re: /^供应商返回错误（HTTP (\d+)），无法拉取模型列表$/, key: "供应商返回错误（HTTP {0}），无法拉取模型列表" },
  { re: /^现有 (.+?) 不是合法 JSON；为不破坏原文件，本次未写入$/, key: "现有 {0} 不是合法 JSON；为不破坏原文件，本次未写入" },
  { re: /^现有 (.+?) 顶层不是对象；为不破坏原文件，本次未写入$/, key: "现有 {0} 顶层不是对象；为不破坏原文件，本次未写入" },
  { re: /^现有 settings\.json 的 (.+?) 不是对象；为不破坏原文件，本次未写入$/, key: "现有 settings.json 的 {0} 不是对象；为不破坏原文件，本次未写入" },
  { re: /^(.+?) 是符号链接；为不替换链接，写桥本次不写入（可改为普通文件或手动修改）$/, key: "{0} 是符号链接；为不替换链接，写桥本次不写入（可改为普通文件或手动修改）" },
  { re: /^(.+?) 不是普通文件；写桥本次不写入$/, key: "{0} 不是普通文件；写桥本次不写入" },
  { re: /^(.+?) 过大（(\d+) 字节）；写桥本次不写入$/, key: "{0} 过大（{1} 字节）；写桥本次不写入" },
  { re: /^读取 (.+?) 失败（([^）]+)）$/, key: "读取 {0} 失败（{1}）" },
  { re: /^读取 (.+?) 失败$/, key: "读取 {0} 失败" },
  { re: /^读取设置文件失败（([^）]+)）$/, key: "读取设置文件失败（{0}）" },
  { re: /^创建设置目录失败（([^）]+)）$/, key: "创建设置目录失败（{0}）" },
  { re: /^写入设置失败，原文件未改动（([^）]+)）$/, key: "写入设置失败，原文件未改动（{0}）" },
  { re: /^设置 (\S+) (.+)$/, key: "设置 {0} {1}", args: (m, lang) => [m[1], localizeFragment(m[2], lang)] },
  { re: /^条目过多（上限 (\d+)）$/, key: "条目过多（上限 {0}）" },
  { re: /^数组项过长（上限 (\d+) 字符）$/, key: "数组项过长（上限 {0} 字符）" },
  { re: /^不是 pi 合法档位（(.+)）$/, key: "不是 pi 合法档位（{0}）" },
  { re: /^思考档位不合法（(.+)）$/, key: "思考档位不合法（{0}）" },
  { re: /^过长（上限 (\d+) 字符）$/, key: "过长（上限 {0} 字符）" },
  { re: /^包来源过长（上限 (\d+) 字符）$/, key: "包来源过长（上限 {0} 字符）" },
  { re: /^包 source 过长（上限 (\d+) 字符）$/, key: "包 source 过长（上限 {0} 字符）" },
  { re: /^(.+?) 过长（上限 (\d+) 字符）$/, key: "{0} 过长（上限 {1} 字符）", args: (m, lang) => [localizeFragment(m[1], lang), m[2]] },
  { re: /^(.+?) (必须是字符串|不能为空|包含非法字符|格式不合法|不是合法 URL|仅支持 http\/https 协议|必须是键值对对象|键值过多|值不合法)$/, key: "{0} {1}", args: (m, lang) => [localizeFragment(m[1], lang), localizeFragment(m[2], lang)] },
  { re: /^(.+?) 键名 (.+)$/, key: "{0} 键名 {1}", args: (m, lang) => [localizeFragment(m[1], lang), localizeFragment(m[2], lang)] },

  // extension/src/diag.ts
  { re: /^读取文件失败：([\s\S]+)$/, key: "读取文件失败：{0}" },
  { re: /^图片过大（(\d+) 字节，上限 (\d+) 字节），不返回截断的图片$/, key: "图片过大（{0} 字节，上限 {1} 字节），不返回截断的图片" },

  // extension/src/session-files.ts
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：文件不存在（([\s\S]+)）$/, key: "{0}失败：文件不存在（{1}）", args: (m, lang) => [localizeFragment(m[1], lang), localizeFragment(m[2], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：没有权限（([\s\S]+)）$/, key: "{0}失败：没有权限（{1}）", args: (m, lang) => [localizeFragment(m[1], lang), localizeFragment(m[2], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：目标是目录$/, key: "{0}失败：目标是目录", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：不是普通文件$/, key: "{0}失败：不是普通文件", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：会话文件第 (\d+) 行不是合法 JSON（文件可能损坏）$/, key: "{0}失败：会话文件第 {1} 行不是合法 JSON（文件可能损坏）", args: (m, lang) => [localizeFragment(m[1], lang), m[2]] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：会话文件第 (\d+) 行不是 pi 会话条目（文件可能损坏）$/, key: "{0}失败：会话文件第 {1} 行不是 pi 会话条目（文件可能损坏）", args: (m, lang) => [localizeFragment(m[1], lang), m[2]] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：会话文件第 (\d+) 行超过单行上限 (.+?)（文件可能损坏）$/, key: "{0}失败：会话文件第 {1} 行超过单行上限 {2}（文件可能损坏）", args: (m, lang) => [localizeFragment(m[1], lang), m[2], m[3]] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：会话文件第 (\d+) 行重复出现 session 头（文件可能损坏）$/, key: "{0}失败：会话文件第 {1} 行重复出现 session 头（文件可能损坏）", args: (m, lang) => [localizeFragment(m[1], lang), m[2]] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：不是有效的 pi 会话文件（缺少 session 头）$/, key: "{0}失败：不是有效的 pi 会话文件（缺少 session 头）", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：新会话文件为空$/, key: "{0}失败：新会话文件为空", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：新会话文件头不是合法 JSON$/, key: "{0}失败：新会话文件头不是合法 JSON", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：新会话文件缺少 session 头$/, key: "{0}失败：新会话文件缺少 session 头", args: (m, lang) => [localizeFragment(m[1], lang)] },
  { re: /^(改名|导出|分叉|读取分叉结果|写入新会话|读取会话文件|检查会话路径)失败：([\s\S]+)$/, key: "{0}失败：{1}", args: (m, lang) => [localizeFragment(m[1], lang), localizeFragment(m[2], lang)] },

  // Spawn prefix fallback
  { re: /^本机启动失败：([\s\S]+)$/, key: "本机启动失败：{0}", args: (m, lang) => [localizeFragment(m[1], lang)] },
]

function localizeWithPatterns(text: string, language: Language): string {
  for (const rule of PATTERN_RULES) {
    const match = rule.re.exec(text)
    if (!match) continue
    const args = rule.args ? rule.args(match, language) : match.slice(1)
    return translate(rule.key, args, language)
  }
  return text
}

/**
 * Localize known relay/extension messages (errors, reload hints, API key hints,
 * controller labels, built-in STT provider names) for the active UI language.
 * Free-form user text, paths, and unknown messages are returned untouched.
 */
export function localizeServerMessage(raw: string, language: Language = getLanguage()): string {
  if (!raw || language === "zh-CN" || !HAN_OR_FW_RE.test(raw)) return raw
  const trimmed = raw.trim()
  if (!trimmed) return raw
  let translated: string
  if (EXACT_KEYS.has(trimmed)) {
    translated = translate(trimmed, [], language)
  } else {
    translated = localizeWithPatterns(trimmed, language)
    if (translated === trimmed) {
      // Handle trailing truncation marker embedded in remote tool/message previews.
      translated = translated.replace(/\n…\[远端镜像已截断 (\d+) 字符\]$/, (_m, count: string) =>
        translate("\n…[远端镜像已截断 {0} 字符]", [count], language),
      )
      translated = translated.replace(/^…\[前 (\d+) 字符已省略\]\n/, (_m, count: string) =>
        translate("…[前 {0} 字符已省略]\n", [count], language),
      )
      if (translated === trimmed) {
        const direct = translate(trimmed, [], language)
        if (direct !== trimmed) translated = direct
      }
    }
  }
  if (translated === trimmed) return raw
  const leading = raw.match(/^\s+/)?.[0] ?? ""
  const trailing = raw.match(/\s+$/)?.[0] ?? ""
  return leading + translated + trailing
}

/** Localize the bridge-supplied "(recommended)" suffix for display without altering wire values. */
export function localizeOptionLabel(option: string, language: Language = getLanguage()): string {
  if (!option || language === "zh-CN") return option
  if (option.endsWith("（推荐）")) {
    return option.slice(0, -4) + translate("（推荐）", [], language)
  }
  return option
}

export const SERVER_MESSAGE_EXACT_KEYS: readonly string[] = [...EXACT_KEYS]
export const SERVER_MESSAGE_TEMPLATE_KEYS: readonly string[] = [
  ...PATTERN_RULES.map((rule) => rule.key),
  "\n…[远端镜像已截断 {0} 字符]",
  "…[前 {0} 字符已省略]\n",
]
