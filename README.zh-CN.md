<p align="center">
  <img src="assets/icon/pi-remote-icon-256.png" alt="Pi-Remote 图标" width="112">
</p>

<h1 align="center">Pi-Remote</h1>

<p align="center">面向 <strong>pi</strong> 编码智能体的多端实时同步与远程控制台 —— 现已全面覆盖 Web、Android 与 iOS。</p>

<p align="center">
  <a href="https://github.com/Xpropel/Pi-Remote/tags"><img src="https://img.shields.io/github/v/tag/Xpropel/Pi-Remote?style=flat-square&label=version&logo=git&logoColor=white&color=047abd" alt="Version"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/stargazers"><img src="https://img.shields.io/github/stars/Xpropel/Pi-Remote?style=flat-square&logo=github&color=f59e0b" alt="Stars"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/network/members"><img src="https://img.shields.io/github/forks/Xpropel/Pi-Remote?style=flat-square&logo=github&color=6366f1" alt="Forks"></a>
  <a href="https://github.com/Xpropel/Pi-Remote/commits/main"><img src="https://img.shields.io/github/last-commit/Xpropel/Pi-Remote?style=flat-square&logo=git&logoColor=white&color=10b981" alt="Last Commit"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/Xpropel/Pi-Remote?style=flat-square&color=0ea5e9" alt="License"></a>
  <a href="#一起参与优化和改进"><img src="https://img.shields.io/badge/PRs-welcome-10b981?style=flat-square&logo=githubsponsors&logoColor=white" alt="PRs Welcome"></a>
</p>

<p align="center">
  <a href="#手机端-appandroid--ios"><img src="https://img.shields.io/badge/Android-Live%20Updates%20%C2%B7%20%E6%B5%81%E4%BD%93%E4%BA%91-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android App"></a>
  <a href="#手机端-appandroid--ios"><img src="https://img.shields.io/badge/iOS-%E7%81%B5%E5%8A%A8%E5%B2%9B%20%C2%B7%20SwiftPM-111827?style=flat-square&logo=apple&logoColor=white" alt="iOS App"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/%E4%B8%BB%E6%9C%BA%E7%AB%AF-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-475569?style=flat-square&logo=gnubash&logoColor=white" alt="主机端平台"></a>
  <a href="#安全模型"><img src="https://img.shields.io/badge/%E5%AE%89%E5%85%A8-%E5%8F%AF%E9%80%89%20E2EE%20%C2%B7%205m%20%E5%86%85%E5%AD%98%E7%BC%93%E5%AD%98-7C3AED?style=flat-square&logo=letsencrypt&logoColor=white" alt="安全模型"></a>
  <a href="#核心特性"><img src="https://img.shields.io/badge/i18n-6%20%E5%9B%BD%E8%AF%AD%E8%A8%80-0284C7?style=flat-square&logo=googletranslate&logoColor=white" alt="6 国语言"></a>
</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/React%2019-Vite%208-0EA5E9?style=flat-square&logo=react&logoColor=white" alt="React 19 + Vite 8"></a>
  <a href="ui/capacitor.config.ts"><img src="https://img.shields.io/badge/Capacitor-7-119EFF?style=flat-square&logo=capacitor&logoColor=white" alt="Capacitor 7"></a>
  <a href="#工作原理"><img src="https://img.shields.io/badge/Transport-WebSocket%20v5-F97316?style=flat-square&logo=socketdotio&logoColor=white" alt="WebSocket v5"></a>
</p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

**只在自己的设备上用**　先按[快速开始](#快速开始)在电脑上完成本机安装，再按需[连接手机](#用可信-wi-fi-连接自己的手机)、[暂停共享](#停止和暂停远程访问)或[排查安装问题](#自行排查并恢复)。个人访问没有最长在线时限，后台会话默认不会因空闲而退出。

Pi-Remote 通过 [pi](https://github.com/earendil-works/pi) 官方扩展 API 接入正在运行的本机会话，不修改 pi 源码，也不接管本机终端。会话始终由你电脑（Windows / macOS / Linux）上的 pi 进程持有；你可以随时通过浏览器、Android App 或 iPhone App 实时查看输出、点击浏览模型引用的本地文件、回答模型提问、切换模型、执行命令以及管理多台设备上的会话。

> **与 pi 的关系**：Pi-Remote 是为 [pi](https://github.com/earendil-works/pi)（Earendil 的终端编码智能体）开发的配套工具，基于 pi 官方扩展 API 构建，服务对象是 pi 的使用者。它不是 pi 的分支、变体或替代品：pi 本体始终在本机终端中运行，Pi-Remote 只为它提供跨端实时镜像与远程操作能力。

> [!NOTE]
> **项目状态声明**：Pi-Remote 目前仍处于快速迭代阶段，在架构设计、交互细节与多端适配上**仍存在大量设计不合理之处以及潜在的 BUG**。非常欢迎大家一起参与测试、提交 [Issue](https://github.com/Xpropel/Pi-Remote/issues) 反馈问题，或直接提交 PR 共同优化与改进！

<p align="center">
  <img src="assets/readme/design-single.png" alt="Pi-Remote 桌面端与移动端界面预览" width="100%">
</p>
<p align="center"><sub>左侧为支持浅色/深色主题的三栏桌面工作区（内联 Diff、可点击文件引用与右侧变更面板），右侧为移动端实时同步界面。</sub></p>

---

## 手机端 App（Android & iOS）

除了自适应桌面与移动浏览器，Pi-Remote 现已正式推出 **Android 与 iOS 原生封装 App**（基于 Capacitor 7），把智能体的实时工作状态直接带到灵动岛、锁屏与状态栏。

<p align="center">
  <img src="assets/readme/mobile-showcase.png" alt="Pi-Remote 移动端界面展示：实时 Diff、多主机管理与云端语音识别" width="100%">
</p>
<p align="center"><sub>移动端实拍：内联代码 Diff 与文件预览、多主机与远程控制端管理、统一云端语音识别（STT）供应商配置。</sub></p>

### Android 版（`android/`）

<p>
  <img src="https://img.shields.io/badge/Android%2016-API%2036%20Live%20Updates-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android 16 Live Updates">
  <img src="https://img.shields.io/badge/%E6%B5%81%E4%BD%93%E4%BA%91-%E5%AE%9E%E6%97%B6%E7%8A%B6%E6%80%81-0EA5E9?style=flat-square" alt="流体云">
  <img src="https://img.shields.io/badge/%E6%9E%84%E5%BB%BA-%E9%9B%B6%20Docker%20%E6%9C%AC%E5%9C%B0%20APK-475569?style=flat-square" alt="零 Docker APK">
</p>

- **Android 16 实时更新与流体云** 会显示任务进度，并在需要回复或确认时提醒你。锁屏默认只显示状态和进度。对于当前已验证且未加密的会话，可在**设置 → 通知**中允许显示详情。切换会话或断开连接后，详情会自动关闭。
- **后台更新** 受设备省电策略影响。需要后台提醒时，可在 **设置 → 通知** 中选择 **申请豁免**，这可能增加耗电。已豁免时可点 **电池设置** 前往 Android 恢复默认策略，返回应用后会重新读取状态。
- **多服务器管理与深链扫码**：支持同时配置并切换多台中转服务器（局域网、Cloudflare 隧道或自建云服务器），支持扫码配对与 `pi-remote://` 深链直达。
- **文件下载** 在 Android 10 及以上版本会保存到 `Download/Pi-Remote/`，旧版 Android 会保存到应用专属的下载目录。同名下载会保留原文件，并显示实际保存位置。若 Pi 只返回文件或当前会话的部分内容，下载文件名会带上 `preview-` 前缀。请在电脑上查看完整内容。

### iOS 版（`ios/`）

<p>
  <img src="https://img.shields.io/badge/iOS-ActivityKit%20%C2%B7%20%E7%81%B5%E5%8A%A8%E5%B2%9B-111827?style=flat-square&logo=apple&logoColor=white" alt="iOS 灵动岛">
  <img src="https://img.shields.io/badge/%E4%BE%9D%E8%B5%96-SwiftPM%20%C2%B7%20%E9%9B%B6%20CocoaPods-F05138?style=flat-square&logo=swift&logoColor=white" alt="SwiftPM">
  <img src="https://img.shields.io/badge/%E5%AE%89%E8%A3%85-%E6%9C%AA%E7%AD%BE%E5%90%8D%20IPA%20%C2%B7%20%E6%94%AF%E6%8C%81%E8%87%AA%E7%AD%BE-6366F1?style=flat-square" alt="未签名 IPA">
</p>

- **灵动岛与锁屏实时活动（Live Activities）**：基于 `ActivityKit` + `PiLiveActivityExtension`（WidgetKit），无需切回应用即可在灵动岛和锁屏界面实时查看模型运行阶段、任务进度与厂商图标。
- **原生文件导出与键盘优化**：支持通过系统分享面板导出远程文件，内置 WKWebView 键盘聚焦恢复优化，同时完整兼容 iOS Safari PWA。
- **零 CocoaPods、免付费苹果开发者账号即可本地构建**：基于 Capacitor 7 + SwiftPM（`ios/App/CapApp-SPM`），可直接打包干净的未签名 `.ipa` 安装包，支持通过 SideStore、AltStore、Sideloadly、TrollStore 安装，或在 Xcode 中打开 `ios/App/App.xcodeproj` 使用免费 Apple ID 真机部署。

### 本地一键构建手机 App（无需 Docker）

```bash
# 使用 Node.js 22.18 或更高版本，在项目根目录安装依赖
npm ci
npm --prefix ui ci

# 构建 Android APK（需要 JDK 21、Android SDK 36 和 Build Tools 35.0.0）
# 本地调试包位于 dist/Pi-Remote-v<version>-android-debug.apk
npm run build:android -- --check
npm run build:android

# 如需与主应用并存，改用此命令构建并行调试版
npm run build:android -- --parallel

# 在 macOS 上构建 iOS 未签名 IPA（需安装 Xcode；加 --simulator 构建模拟器版）
# 产物：dist/Pi-Remote-v<version>-ios-unsigned.ipa
npm run build:ios
```

**Android 升级注意事项。** v2.5.3 的调试包与 v2.4.0 至 v2.5.2 签名不同。请先备份查看端身份、保存草稿并检查待发消息，保留旧应用直到确认新版本可以正常使用。正式发布需校验证书指纹。原签名丢失时，可用独立包名的 Parallel 版并行安装。详见 [Android 签名与升级指南](DOC/android-signing.md)。

---

## 核心特性

- **实时镜像与远程交互**：终端输出、思考过程、工具调用、代码 Diff 与状态变化实时同步，断线重连按增量补齐；pi 忙碌时支持排队与插队（steer）发送消息。
- **远程问答与审批（`ask_user`）**：支持在网页和手机 App 中直接回答模型发起的单选（内置行内自定义输入，输入时所有选项保持可见）、多选、确认与自由输入，并支持将终端中已打开的本地问答热接管为远程可答。
- **回复引用文件远程查看 + 中转 5 分钟临时内存缓存**：模型回复中的 Markdown 链接（`[label](path)`、`file:///...#L10-L20`）、带行号范围的行内代码（`bridge.ts:160-170`）及正文裸路径均可直接点击查看，归档 / 未载入会话同样支持：
  - 支持行号区间定位高亮、`.md` 文件 Markdown 预览 / 源码一键切换、文件加载过渡动画与手动重新拉取。
  - **文件预览只缓存在内存中。** 扩展可预取不超过 512 KiB 的引用文件。预览默认保留 5 分钟，使用 Pi 改写文件后失效。加密会话跳过预取。来源电脑在线时可重新打开文件获取最新内容，手动请求上限为 5 MiB。
- **会话、模型选择器与官方上下文规格**：打开已有会话自动沿用最后一次使用的模型与思考级别；Cursor 风格模型选择器直接展示上下文窗口与思考强度（如 `1M Max`、`128K High`、`Fast`），仅悬停显示模型简介，并支持内联编辑上下文 / 思考强度 / Fast 选项；设置 › 模型页按 pi 官方目录与模型家族自动提供官方上下文窗口与最大输出档位。
- **中转端统一语音转文字（STT）与按住说话**：中转服务提供 `/api/stt/{config,test,transcribe}` 统一接口（支持原始 WAV 二进制、JSON base64 与 multipart 表单上传），密钥仅存于中转端 `0600` 文件且全量脱敏，音频仅在内存转发不落盘；内置 **阿里云百炼**（`qwen3.8-omni-flash`、`qwen3-asr-flash`）与 **DeepSeek 语音**（`/tools/asr`），并在「设置 › 通用 › 语音输入」预留自定义供应商配置（兼容 OpenAI Whisper / Chat Audio / DeepSeek ASR），配合 Web / iOS / Android 统一 16kHz PCM WAV 录音实现按住说话与上滑取消。
- **设备管理与扫码登录** — Windows、macOS 和 Linux 电脑可以同时连接到同一中继。在**设置 → 设备**中配对 Pi 主机，查看当前账号在线的网页、手机和平板控制端。选择**添加控制设备**即可分享服务器地址或保存二维码。默认二维码只包含地址。选择一键加入或勾选在 App 链接中包含查看令牌后，持有链接或图片的人就能登录，请只发给可信的人。可选地址包括已配置的 `PI_REMOTE_PUBLIC_URL`、`--tunnel` 临时域名和已启用的局域网地址。
- **交互式终端与排期收件箱**：内置交互式 PTY Shell（支持 E2EE 加密终端）、远程 bash、会话树导航 / 分叉 / 克隆 / 压缩、收件箱提醒与定时消息。
- **6 种语言与主题自适应**　桌面、平板和手机首次打开时默认使用英文。可在登录页或设置中切换为简体中文、日语、韩语、法语或西班牙语，选择会保存在当前设备上。可在**设置 → 通用 → 语音输入 → 听写语言**中单独选择语音识别语言。**系统默认**会按设备语言列表的顺序选用支持的语言，找不到匹配项时使用英语。支持浅色、深色与跟随系统主题。

---

## 工作原理

<p align="center">
  <img src="assets/readme/how-it-works-zh.png" alt="Pi-Remote 工作原理示意图" width="100%">
</p>

| 组件 | 位置 | 说明 |
|---|---|---|
| 同步扩展 | `extension/src/` → `extension/pi-remote-sync.ts` | 运行在本地 `pi` 进程内，订阅会话事件并转发、执行远程命令、接管远程问答，并在回复完成后异步将小文件预上传至中转 5 分钟内存缓存 |
| 设备连接窗口 | `deploy/attach.cjs` 与 `deploy/lib/` | 维持设备在线门控、按需拉起新会话、同步本地会话归档，并在归档/未载入会话中按路径监狱提供只读文件读取 |
| 中转服务 | `relay/` | 负责设备和浏览器认证、消息转发与会话索引。文件预览仅驻留内存。中继会保存运行所需的数据，也可选择保存消息正文。详见下方[会话保存和恢复](#会话保存和恢复)。 |
| 网页界面 | `ui/` | 基于 React + Vite 的 Cursor 风格桌面/平板/移动端界面 |
| 手机端 App | `android/` 与 `ios/` | 基于 Capacitor 7 的原生 Android 与 iOS 工程，提供 Android 流体云/实时更新、iOS 灵动岛、多服务器切换与原生文件导出 |

个人版请查阅[实时同步和命令](protocol/relay-sync.md)及[数据查询和修改](DOC/personal-data-api.md)。[团队接口](DOC/team-api.md)独立处理登录、项目授权和实时事件。

---

## 快速开始

在运行会话的电脑上安装 [Pi](https://github.com/earendil-works/pi)。推荐 Node.js 24 LTS，也可使用同时满足 Pi-Remote 和 Pi 要求的版本。Pi-Remote 的最低版本为 22.18，Pi 1.10.0 则要求 22.19 或更高。

```bash
npm install -g @earendil-works/pi-coding-agent
pi --version
```

**和熟人共用一个私人团队时**，在登录页选择「团队」，填写团队服务器地址和自己的成员登录密钥。首次加入可凭邀请领取密钥。独立服务的安装、首位管理员、设备登记、项目授权和恢复步骤请看[私人团队模式使用指南](DOC/90-private-team-mode.zh-CN.md)。个人模式仍可独立使用。

本分支的个人服务只接受 [WebSocket 协议 5](protocol/v5.json)，私人团队使用[独立的 HTTP 和 WebSocket API v2](DOC/team-api.md)。升级前请先[备份个人中继](#备份个人中继)或[保存团队备份](DOC/90-private-team-mode.zh-CN.md#备份恢复与退回个人模式)。服务、电脑端连接进程、Pi 扩展、团队工作进程和浏览器或移动客户端应使用同一版本。旧版本连接会被明确拒绝。团队成员使用各自的密钥，管理员按项目授权。[Docker 部署指南](deploy/docker/README.md)提供两套独立配置。

### 本机个人使用

**网络受限时可使用发行压缩包。** 设备包和中继包内含锁定版本的 `ws`。安装器会与 `package-lock.json` 核对 SHA-512，再用临时 npm 缓存离线安装。请先备好 Node.js 和 npm，设备端还需要 Pi。只部署服务器时，在中继包解压目录运行 `npm run setup:runtime`，这一步不会创建服务凭据或改动 Pi 配置。使用源码安装或重新构建网页时仍可能需要访问 npm 仓库。

1. 在 Pi-Remote 目录运行 `npm run personal`。它会检查 Pi，安装锁定版本的中继依赖，准备网页，生成本机凭据并安装扩展。设备压缩包自带网页，安装器核对源码、锁文件和网页资源一致后即可直接使用。源码安装和验证未通过的安装会重新构建网页。新安装只监听本机。
2. 进入自己的项目目录，运行 `pi`。首次使用 Pi 时，先在 Pi 中配置模型服务，发一条消息确认可用。Pi-Remote 使用该会话的模型，不需要把模型密钥复制到网页。
3. 在这台电脑上打开安装提示中的地址。用 `relay/config.json` 中的 `viewerToken` 登录。请妥善保管令牌，设备令牌和模型密钥不能用于网页登录。
4. 打开正在运行的会话，发一条短消息，再刷新页面。应当能看到同一条回复，且只出现一次。

`npm run personal -- --plan` 用于预览改动，`npm run personal -- --check` 只读检查安装文件。两者都不会启动服务器。如果已关闭自动上线，请先在 Pi-Remote 目录运行 `node deploy/attach.cjs`，再启动 Pi。

安装失败后可重新运行 `npm run personal`。它会保留原有凭据、用户偏好和其他开发依赖。中继依赖损坏时，先验证新包可加载，替换后在提示的备份目录中保留旧包。若安装在验证新包后中断，请保留以 `.personal-deps-` 开头的文件夹。重试时安装器会核对依赖配置并重新加载新包，这一步可以离线完成。两个终端同时安装时，等第一个完成再重试。安装器会核对网页源码、依赖锁文件和构建结果，包括按需加载的页面。没有变化就沿用现有版本。

**请保护数据目录。** 即使关闭消息正文存储，中继仍会保存设备和会话名称、偏好以及投递回执。定时发送需要把待发送的明文内容保存在服务器上。分享任何备份前请先查看[会话保存和恢复](#会话保存和恢复)。

#### 登录和添加设备

- **用浏览器或手机查看会话。** 使用同一份安装的访问地址和 `viewerToken`。登录二维码含可重复使用的凭据，应当作密码保管。截图或共享屏幕时使用仅含地址的二维码。默认地址只适用于本机。手机接入方法见下方私人局域网说明。
- **添加运行 Pi 的电脑。** 在“设置 → 设备”里选择“添加设备”，用已有管理员权限的查看端，或在当前标签页输入 `adminToken`，生成一次性配对码。在待添加的电脑上运行界面给出的命令。关闭弹窗只会隐藏配对码。如需提前失效，点击**作废配对码**。如果没收到确认，在同一标签页重新打开弹窗，点击**查看上一次申请**。个人模式的局域网开关只开放查看端口。
- **从电脑发起配对请求。** 电脑能访问设备通道时，可以运行 `node deploy/attach.cjs --link`。如果地址仅限本机，点击 **Open on this computer to approve**。如果地址可在私人网络中访问，在个人登录页选择扫码或粘贴链接。网页版需要先点“切换服务器”展开这些选项。核对中转服务器地址后输入对应的查看令牌。登录后会显示电脑名称和两位核对数字，确认无误后再单独批准。撤回申请时，点击配对窗口中的 **Cancel request**，或在终端按 Ctrl-C。
- **打开加密会话。** 点击“启用查看者身份”，按提示输入 `adminToken` 并确认备份提醒。这里输入的令牌只用于本次注册。可以为查看端命名。默认不勾选“管理员”，仅在需要此查看端管理其他查看端和电脑时勾选。请让一台持有内容密钥的电脑保持在线。清除网站数据前，保存一份受密码保护的备份。若浏览器不支持身份注册，请使用 HTTPS 或电脑本机浏览器。仅靠访问凭据无法恢复加密历史。
- **切换或退出。** 使用“设置 → 通用 → 切换服务器”或设备中心的“退出”。共用这次登录的其他标签页也会退出。保留服务器地址，清除该登录保存的查看令牌和管理员令牌。本地身份和加密历史所需的密钥会保留，供下次登录使用。如需删除身份，请先查看设备页的备份提醒。
- **管理浏览器或 App 的访问权限。** 打开“设置 → 设备 → 已授权观看端”。如果提示需要权限，请选择“管理查看端”，在当前标签页输入管理员令牌。点击“编辑”可为浏览器命名或调整其他查看端的管理员权限。此操作仅影响个人中继。修改权限前核对名称和密钥指纹。如果记录在确认期间发生变化，请在刷新的列表里重新核对。撤销会断开该身份的连接，设备已保存的消息和密钥副本仍会保留。
- **撤销一台电脑。** 在设备页点击“撤销”并确认，检查该电脑已离线。此操作会停用当前设备密钥和令牌，电脑上的 Pi 会继续运行。设备已取得的数据和密钥副本不会被远程删除。

#### 设置新会话的默认模型和轮换范围

在**设置 → 模型与会话**里选择新会话的默认模型。展开提供商后，可以调整在 Pi 中按 **Ctrl+P** 时轮换的模型。搜索和翻页会保留其他页面和提供商的选择。请至少保留一个模型。要让当前和以后新增的可用模型都参与轮换，点击「使用全部可用模型」并确认。这会清除保存的模型选择和匹配规则，保留默认模型和单独设置的思考档位。

Pi 也支持 `local/*:high` 这类规则和可能匹配多个提供商的短名称。请在 Pi 中使用 `/scoped-models`，或者在电脑上的 `settings.json` 中编辑 `enabledModels`。只有在你明确确认清除后，应用才会移除这些规则。

#### 核对 Pi 的操作权限

打开运行中的会话，进入“设置 → 审批与执行”。这里显示的是工作机上 Pi 当前使用的规则。连接手机、切回标签页或打开设置都不会更改规则。请一起核对操作范围和免确认命令，再保存更改。导入浏览器里以前保存的偏好只会填入草稿。单独的工具执行审批开关只在当前会话立即生效。中继开启管理员确认后，每次修改审批策略、工具选择或审批开关都要单独核对管理权限。打开会话不会把管理员凭据发送给工作机。

另一台设备先保存了更改时，请读取最新规则，与草稿对照后再保存。重连同一运行中的会话会保留原设置。Pi 切换到新会话时会清空临时免确认命令，只读限制继续保留，完全访问会恢复为工作区范围。

#### 选择允许启动新会话的目录

默认项目列表包含 Pi Remote 安装目录，文件夹选择器还可以浏览当前用户的主目录。要改为自己指定的目录，请在安装目录中执行下面的命令，把示例路径换成已存在的文件夹。已有安装请先停止共享，并关闭独立运行的中继，再应用更改。

```sh
npm run personal -- --plan --workspace="../我的项目"
npm run personal -- --workspace="../我的项目"
```

- 设备配置用分号分隔项目。安装目录名含分号或以空格结尾时，请在首次安装时用 `--workspace` 指定其他项目。搬迁已有安装时，请选择能完整保留每个项目路径的目标目录。
- 同一次命令中的所有 `--workspace` 会**替换原项目列表**。可重复指定最多八个目录，浏览器也能进入这些目录下的子目录。相对路径从安装目录算起，建议先预览。
- 加上 `--projects-only` 后只能在列出的目录启动。单独执行 `npm run personal -- --projects-only` 会保留现有项目列表并关闭目录浏览。
- 这些选项控制文件夹浏览和远程启动。正在运行的 Pi 会话、工具权限、历史会话库仍按各自的规则工作。请妥善保管访问凭据。诊断报告只显示目录数量，不包含实际路径。

文件夹浏览器支持切换根目录，每页最多 500 项。如果目录暂时不可用，点重试会打开刚才失败的目录。也可以改选根目录，或通过路径导航返回上次成功打开的位置。

首次选择 **tmux** 启动后，如果会话迟迟没有上线，请在运行 Pi 的电脑上查看是否需要确认。网页可能会显示进入对应会话的命令。在这台电脑上执行，核对项目路径，自行决定是否信任该目录。在 tmux 内按 `Ctrl+b`，松开后按 `d`，即可离开窗口并保留进程。再次发送草稿前请先核对原会话。

**在两个标签页工作**　未编辑的页面会同步同一会话的共享草稿。两页内容发生冲突时，检测到冲突的页面会保留本标签页的版本并提醒你。关闭标签页、退出登录或清空缓存前，请先发送或复制希望保留的内容。浏览器报告断网后，排队的文字会等新连接登录成功再发送。投递结果不确定时请先在 Pi 核对。

#### 停止和暂停远程访问

个人连接没有上线时长限制。旧脚本的 `--max-hours` 参数仅保留解析兼容，传入后会提示已忽略。Mac 登录启动项也不再设置时长。配对码和无响应的网络请求仍会超时。

远程启动的隐藏 Pi 会话在回复结束后默认也会一直保留。若希望空闲时释放内存，可在**设置 → 通用 → 后台运行 → 空闲自动停止**中自行选择。以前设置过时长的用户可选“从不自动停止”。电脑上显式设置的 `PI_REMOTE_IDLE_TIMEOUT_MINUTES` 优先，值为 `0` 时关闭自动停止。此项不会关闭中继或手动打开的终端。

| 目的 | 在 Pi Remote 目录执行 | 结果 |
| --- | --- | --- |
| 停止当前窗口 | `node deploy/attach.cjs --stop` | 已在运行的 Pi 不会自行重开后台。新开 Pi 或手动恢复后可以再次上线 |
| 后续启动也保持离线 | `node deploy/attach.cjs --pause`，或在 Pi 输入 `/pi-remote offline` | 暂停这份配置的远程访问，同时影响其他项目 |
| 恢复自动上线 | `node deploy/attach.cjs --resume`，或在 Pi 输入 `/pi-remote online` | 已打开的 Pi 可重新连接。手动模式仍需显式启动上线窗口 |

操作只针对选中的 Pi 配置。本地 Pi 进程会继续运行。主动在前台运行 `node deploy/attach.cjs` 也可恢复访问。单独启动的中继仍由原来管理它的程序控制。

#### 自行排查并恢复

在项目目录运行 `npm run personal -- --diagnose`，尚未安装依赖时也能用。命令会用临时配置目录探测 Pi，再检查安装文件、默认模型设置、本机配置、启动状态和两个端口。它不会启动服务、发消息或上传报告。已选默认模型只能说明设置存在，实际可用性还需收发验证。

1. 如果提示源码缺失、Pi 配置目录不一致或凭据不匹配，优先处理这些问题。保留原文件，避免在已有安装上重新生成凭据。
2. 如果是依赖、网页损坏或扩展过旧，运行 `npm run personal` 修复并重启 Pi。启动 Pi 前显示服务已停止是正常的。若仍离线，检查是否手动暂停了访问。
3. 再次运行诊断，在 Pi 里发一条短消息，确认网页上能看到回复。

`/healthz` 返回成功表示中继仍在运行。电脑列表突然为空时，运行 `npm run personal -- --diagnose`。本机检查能区分空列表和读取失败（`device_list_unavailable`）。请保留原有登记记录，先检查数据目录，恢复访问后再运行一次诊断，确认正常再考虑重新配对。

需要协助时，用 `npm run --silent personal -- --diagnose --json` 输出摘要。退出码 1 表示有阻塞问题，0 表示未发现阻塞问题。也可以在网页的「设置 → 关于 → 导出诊断」下载摘要，或从「设置 → 设备 → 诊断 → 复制诊断」复制摘要。摘要省略名称、标识符、路径、原始日志、凭据和消息正文，分享前仍建议预览。本机界面、日志原文和设备端详细诊断命令 `node deploy/attach.cjs --doctor` 的输出可能含私人信息。

#### 长时间使用时的内存

诊断提示最近消息超过缓存目标时，可关闭闲置项目，检查有无写入异常，再等空闲会话释放后复查。正在使用的对话可以继续。中继会在内存里保留尚未写入的内容，不会自动开启聊天记录落盘。请保留电脑上 Pi 的会话原文件，中继缓存仅供临时使用。

`relay/config.json` 中的 `cacheTotalMaxBytes` 默认给所有会话的近期消息合计预留 96 MiB，含预加载的历史。中继可按需重读已安全落盘的闲置会话，在内存里压缩其他消息。为保留无法安全重读的内容，实际用量可能超过目标。每个会话的缓存限制和空闲清理仍然生效。设为 `0` 可关闭合计用量管理。准备发给网页的快照缓存另有 32 MiB 上限（`snapshotCacheMaxBytes`，设为 `0` 关闭复用）。这些数字不含进程的其他内存。

#### 会话保存和恢复

Pi 在电脑上保留自己的会话文件。中继默认只在内存中缓存最近的消息。回到原项目运行 `pi --continue` 可继续最近的会话，也可以用 `pi --resume` 选择会话。中继仍可能保存会话名、设备信息、偏好和投递回执。

**如果改过 Pi 的历史目录**，请让启动器和终端使用相同的 `PI_CODING_AGENT_SESSION_DIR`。这个变量优先于 Pi 的 `sessionDir`。相对目录从对应项目解析，请用 `--workspace` 登记项目本身。需要在整台电脑上浏览项目外的共享历史时，请在自己的全局 Pi 设置中指定目录。项目内的设置不能直接让设备去扫描其他位置。

更改项目的历史目录后，电脑下次扫描时会从共享列表中收起旧目录的会话，清除旧预览和用量缓存。项目配置无法读取时，该项目的历史会暂停共享。请在电脑上核对原文件并修复配置。中继会保留已隐藏的记录，等电脑再次确认后才重新显示。

重新打开失败时，在本机 Pi 核对实际打开的文件。请把原件保留在原路径，备份放在活动历史目录以外。同一个会话编号对应多份文件时，Pi Remote 可能会要求先确认原件。核对前请保留两份文件。

确实需要额外保存消息正文时，在 `relay/config.json` 中把 `persistTranscripts` 设为 `true` 后重启中继，并检查环境变量 `PI_REMOTE_PERSIST_TRANSCRIPTS` 是否覆盖了配置。请保护数据目录并保留 Pi 原文件。中继保存当前分支的副本，每个会话默认文件上限为 256 MiB，另有历史保留策略。浏览器默认最多加载最近 10,000 条或 24 MiB。只看到部分记录时，可先在 Pi 中核对原文。

- **无法核对登记记录**　运行 `npm run personal -- --diagnose`，分别检查账号记录、电脑登记、设备凭据和查看端身份。恢复文件前先停止中继，私下备份全部数据，包括受损文件。请按[登记记录恢复说明](deploy/README.md#registration-recovery)操作，防止已撤销的设备重新获得权限。
- **数据读写重试**　在中继电脑上运行 `npm run personal -- --diagnose`，查看读取受阻、未写入的元数据和正在重试的会话数量。如果有内容尚未写入，请保持 Pi 和中继运行，检查磁盘空间和目录权限，重启前再次诊断。恢复提示保留五分钟，显示从首次观察到积压到重试结束的时长。重发消息或再次取消任务前，先在 Pi 中核对实际状态。
- **暂时无法核实投递记录**　重发前先在电脑上的 Pi 核对对话。Pi 运行期间会暂存近期的投递回执，服务器能重新核实并保存后，提示会自动消失。请检查磁盘空间、目录权限和可能替换文件的同步软件。恢复备份前先停止中继。
- **更换个人账号**　中继只运行当前配置的定时任务。更换配置前先停服，备份时把账号目录、数据目录和隐藏的 `.pi-remote-profile.json`、`.profiles/` 一起保留。其他配置使用独立的聊天记录目录。切回后恢复原数据，错过的定时任务按原规则处理。已绑定其他个人配置的设备不能直接接入当前配置，请先检查账号。当旧目录可能有多个归属时，原文件留在原处。迁移前先在 Pi 核对原记录。
- **中继历史文件变更或移走**　让 Pi 继续运行，在中继电脑上暂停文件同步并保留两份文件。若同步软件只是临时移走了原件，原件回到原位后等提示消失，再核对最新回复。如果提示一直存在，请先在 Pi 中另存工作。待写缓存有限，关闭服务可能丢失尚未保存的消息。需要从备份恢复时，先停中继。请让一个进程独占中继数据目录的写入。
- **正在重试保存**　检查中继磁盘空间和运行账号的写权限。让 Pi 保持运行，等待中继自动重试。突然关机可能丢失尚未写完的数据。待写缓存满时，请在 Pi 中核对遗漏的记录。
- **已暂停保存**　修复文件前先停止中继。备份整个相关目录，保留所有带编号的分段文件。检查磁盘，从已核实的备份恢复缺失或损坏的文件，再重启中继并用 Pi 打开原会话。新版扩展可在保护受损文件的同时刷新实时画面，无法凭空还原磁盘缺失的记录。
- **达到会话存储上限**　在线设备仍可收到新回复。请保留 Pi 会话，另开新会话，或检查可用空间并核对 `persistMaxRoomBytes` 后再重启。提高上限本身无法补回遗漏的记录。

#### 备份个人中继

关闭 Pi，运行 `node deploy/attach.cjs --stop`，并停止另外启动的中继服务。为备份选择安装目录以外的私有位置，父目录需要已经存在，目标目录必须是新的。在 Pi Remote 目录中执行第一条命令，单独保存输出的 SHA-256 值。执行后两条命令时，用这个值替换 `SAVED_SHA256`。

```sh
node deploy/personal.cjs --backup=../private-copy
node deploy/personal.cjs --verify-backup=../private-copy --expect=SAVED_SHA256
node deploy/personal.cjs --restore-backup=../private-copy --out=../recovery --expect=SAVED_SHA256
```

如果中继曾经写入失败，校验备份时可以加上 `--check-history`。它会核对日志序号和检查点中的消息数，只输出统计结果。如果提示需要复核，请保留备份，到 Pi 中核对原始会话。[检查范围和限制](deploy/README.md#check-stored-conversations)

若校验报告显示有待清理的会话，表示 Pi 已确认原文件移除。恢复后的服务会在启动时继续清理中继端副本。

恢复操作会在新目录下生成 `accounts/` 和 `rooms/`，原来的安装保持不变。即使未开启消息持久化，也要妥善保管备份。请另行备份 Pi 原始会话、配置、凭据和浏览器身份。启用恢复副本前，先复核历史授权和待发送的定时消息。详见[切换和回退](deploy/README.md#7-backups)、[Docker 恢复](deploy/docker/README.md#back-up-and-restore)和[团队版说明](DOC/90-private-team-mode.zh-CN.md)。

#### 预览、隐藏和删除会话

选好设备后，可以在桌面侧栏、手机会话列表或搜索结果底部点「加载更早的会话」。计数显示该设备已加载的条数和总数。当前会话和搜索词都会保留。如果仍然只能看到最近一部分记录，请一起更新中继、电脑端启动器、扩展和网页或手机应用。旧版客户端仍有原来的条数限制。

在「搜索会话」里输入关键词，点「搜索更早的会话」，就能查找所选设备上的标题、工作目录和未加密的首条消息摘要。即使电脑离线，也可以查询中继已保存的索引。搜索完整正文或读取尚未缓存的预览需要电脑在线。

选中尚未加载的会话即可查看预览，无需启动 Pi。新版本按需读取当前选中的会话。历史较长时，预览显示最近的消息和省略条数，原始 Pi 文件仍保留完整内容和分支。读取失败时，可以点「重试预览」重新读取文件，不会发送消息。设备离线时请先让电脑重新连接。

| 操作 | 影响范围 | 找回方式 |
| --- | --- | --- |
| 归档 | 只整理当前浏览器的列表。Pi 和定时消息继续运行。 | 在“归档”里选择“取消归档”。手机上先点“更多”。若已启用自动归档，该会话从取回时重新计算周期。 |
| 从此浏览器的列表移除 | 关闭“删除会话时同步删记录”后，只隐藏列表项。 | 选中对应设备，在“设置 → 数据与隐私”里选择“显示已隐藏的会话”。 |
| 删除原文件 | 开启同步删除后，先在 Pi 中退出目标会话。确认设备、回收站提示和定时消息数量。删除时会取消该会话的日程并清理服务器副本。新版浏览器也会清理对应的草稿和待发送消息。 | 若已移入回收站，可把文件放回原项目目录并等待扫描。直接删除后需从自有备份恢复。恢复文件不会重建已取消的日程或重发旧队列。 |

回收站移动失败时，请在电脑上核对原文件。目录扫描不完整时会保留旧记录。若提示“服务器副本尚未清理完”，说明电脑已确认删除。请检查服务器的磁盘空间和写权限，保留账号目录中的 `pending-removals.json`。服务器会自动重试清理，成功写入待清理记录后，重启也能接着处理。无需再次删除原文件。回收站和备份中的副本由你自行管理。

中继停止后，运行 `npm run personal -- --diagnose` 可以只读检查当前账号的待清理记录。若提示还有会话待清理，检查存储空间和写权限后启动中继即可继续。若记录无法核对，请保留原账号目录，先检查文件权限和最近一次验证通过的备份，再启动中继。

#### 手机或网页跟不上输出

连接变慢时，浏览器可能跳过部分中间更新。恢复后，当前版本可以单独补齐正在生成的内容，超大的预览会标明只显示了一部分。持续阻塞的设备会独立重连，其他设备和 Pi 可以继续工作。某次操作的执行结果不明确时，先在 Pi 中核对再决定是否重试。

默认每个浏览器积压超过 1 MiB（`viewerLagBytes`）时开始跳过中间更新。发送上限为 64 MiB（`viewerMaxBufferBytes`），关键结果还能按顺序短暂等候，连续 3.5 秒没有进展或队列已满时触发重连。等候队列每个连接最多 4 MiB 或 96 帧，全部连接合计最多 32 MiB。默认配置下所有连接正在发送的数据总计最多 128 MiB。进程还有其他内存开销。超大快照只保留最近的整条消息，省略部分请在 Pi 查阅。可在五分钟内运行 `npm run personal -- --diagnose`，检查是否出现过连接阻塞或回复超限。

#### 检查正在运行的服务

运行 `npm run personal -- --status` 可只读核对两个本机端口、网页及入口脚本、上线窗口和额外的局域网监听。首次启动前显示已停止是正常状态。要深入检查安装文件，请用 `--check`。

- 如果端口已被其他安装或程序使用，请保留正在使用的服务，给这份安装选两个空闲端口。如果是本项目旧版仍在运行，请关闭 Pi，在对应目录运行 `node deploy/attach.cjs --stop`，再停止单独启动的旧中继。执行 `npm run personal` 后重新启动 Pi。
- 如果网页缺失或损坏，可在中继运行时执行 `npm run personal` 修复网页并刷新。查看令牌变更后，浏览器可能需要重新登录。

#### 用可信 Wi-Fi 连接自己的手机

先完成 `npm run personal`。关闭 Pi，运行 `node deploy/attach.cjs --stop`，并停止单独启动的中继。在 Pi Remote 目录运行 `npm run personal -- --lan`。如果有多个可用的私人地址，请明确指定可信网卡上的地址，例如 `npm run personal -- --lan=192.168.1.15`。重新启动 Pi，在电脑上打开“添加控制设备”或运行 `npm run qr`，再用同一网络内的手机扫码。如果无法连接，请检查防火墙和 Wi-Fi 的客户端隔离设置。

- 新地址只接受网页端连接。Pi 的设备端口保持本机访问。局域网使用未加密的 HTTP。扫码登录会携带可重复使用的查看令牌，务必保护好二维码。只展示地址可用 `npm run qr -- --url-only`。
- 运行 `npm run personal -- --local-only` 可关闭额外的监听并断开已连接的手机，本机会话继续工作。生效可能需要几秒。此操作不轮换凭据，独立的公网代理或隧道需要另外停止。旧版若正在监听全部网卡，请先停止旧版再更改。
- 选定地址消失或额外端口占用时，本机仍可用。换网后，请停止中继再选地址。访问范围按 IP 地址限定，离开可信网络前请先关闭。
- 需要错开端口时，在停止服务后运行 `npm run personal -- --ports=7101,7102`，同时设置设备和网页端口。请用输出的新地址打开网页，浏览器可能需要重新登录。

#### 移动安装目录或同时使用两份安装

- 独立的第二份安装需使用不同的 `PI_CODING_AGENT_DIR` 绝对路径。安装前和每次启动 Pi 的终端都要设置。两份同时运行还需错开两组监听端口。历史、扩展设置、日志和上线状态跟随各自的 Pi 配置。如果另设了 `PI_CODING_AGENT_SESSION_DIR`，也请分别指定。
- 在同一台电脑上搬迁，先关闭 Pi，运行 `node deploy/attach.cjs --stop`，并停止单独启动的中继。备份后移动整个目录，包括隐藏文件、`.env`、`relay/config.json`、`data/` 和 `.personal-web/`。保持原来的 Pi 配置目录。在新位置先运行 `npm run personal -- --relocate`，再运行 `npm run personal -- --check`，然后重新启动 Pi。
- 原安装目录需要已搬走。迁移命令只更新 Pi 的指向和原安装目录内的绝对配置路径，保留凭据、手动上线选项、外部路径和会话原文。如果中断，重新运行迁移命令。`.pi-remote-*.pending` 恢复文件可能包含敏感信息，请妥善保管。中断后手动改过文件时，请先保存两份内容再核对。
- 如果提示冲突，请核对报错中提到的环境变量，或者 Pi 配置目录下单独的 `pi-remote.env`，确保 Pi 和服务端使用同一套身份和地址。变更已有配置前请先备份。

#### 更新和恢复网页

- 切换源码版本后，先运行 `npm run personal -- --plan` 查看能否复用已验证的网页，再运行 `npm run personal` 应用。上一份构建与当前源码、依赖和协议都匹配时，可以直接离线恢复。需要强制构建时用 `npm run personal -- --rebuild`。
- 构建网页时，安装器会让 npm 安装开发工具、当前平台组件和本地命令链接，不会改动你的 npm 配置。已有编译器运行失败时，安装器可在临时目录自动重试一次。离线缓存不足时，恢复对 npm 仓库的访问后重新执行原命令即可。请保留锁文件和本地依赖。
- 保留 `.personal-web/` 及其中的 `state.json`。文件清单丢失后，安装器会检查已保存的构建或当前安装文件，只有文件名和内容摘要都与记录的版本完全匹配，才会恢复清单。更新中断后，重新运行安装命令即可。如果中断后又手动改过网页，请先保留改动副本。
- 执行 `npm run personal -- --rollback-web` 可以恢复兼容的上一版网页，随后刷新页面即可。此操作仅切换网页版本，保留服务器、Pi、凭据、会话和 `web/` 中其他文件。普通重跑会继续使用回退后的版本，直到源码更新或显式执行 `--rebuild`。
- 切换网页前，安装器会核对网页声明的协议版本。旧版网页或缺少协议标记的网页无法用于回滚。请保留当前安装，用同版本源码执行 `npm run personal -- --rebuild`。跨版本切换时，请将配套程序与升级前的数据备份一并保留。
- 当前和上一版的资源会同时保留，升级过程中旧页面仍能打开设置。更早的标签页可能需要刷新，刷新前请保存未发送的草稿。

#### 更新 Pi 和设备端组件

- **选择 Pi 版本。** 如果电脑上有多份 Pi，可在 `.env` 中将 `PI_REMOTE_PI_BIN` 设为需要使用的可执行文件。文件里非空的设置优先，相对路径从 `.env` 所在目录算起。如果只在终端里设置，相对路径从当前工作目录算起。先运行 `npm run personal -- --plan` 核对版本。自己启动 Pi 时也请使用同一份程序。
- **核对更新目标。** 进入**设置 → 设备**，选择电脑并检查版本。在线更新面向检测到的 npm 全局安装，支持自定义安装目录。确认后若可用版本发生变化，先核对新版本再更新。远程重启设备代理和更新组件需要有守护进程管理启动器。
- **保留工作进度。** 重启前先等回复完成并处理待确认事项。Pi Remote 只重启它管理的进程，在同一个 Pi 里切换对话后会跟随当前会话。若 tmux 会话还有其他窗格，请在 Pi 所在的窗格里手动重启。若提示更新成功但重启未完成，先查看处理数量，单独重启受影响的 Pi。自己在终端里启动的 Pi 仍由自己管理。
- **无法核实会话文件。** 使用当前扩展管理的会话，在重启前会先检查历史文件。请恢复原目录的访问权限后重试。若同一个编号对应多份文件，请先各自备份，再核对哪份属于当前项目。Pi 0.76 及以上版本中，经确认的空会话在发出第一条消息、生成历史文件前也能用原编号重开。旧启动器没有会话标记时，可能只会在原目录新开对话。
- **恢复中断的组件更新。** 妥善保留私有恢复文件 `.pi-remote-device.pending`。先确认没有更新仍在执行。使用原来的配置重新执行同一条 attach 启动命令，完整源码安装也可以运行 `npm run personal`。完整落盘的版本会保留，未完成的更新会回退。遇到独立修改过的文件，先另存当前文件，对照设备状态目录中的 `component-backup/` 再处理。旧日志可能含有私人信息，请勿直接分享。

#### 保留自己修改过的 Pi 扩展

日常安装和升级直接运行 `npm run personal`。如果本机扩展有手动修改，或安装程序无法确认它的来源，就会在覆盖前停止。需要保留自定义功能时，请先核对差异。

1. 运行 `npm run personal -- --plan`，核对 Pi 配置目录和冲突文件。用 `npm run personal -- --replace-extension --plan` 预览替换操作。
2. 确定要换成项目自带的版本后，先结束手头任务，退出 Pi 和设备启动器，再运行 `npm run personal -- --replace-extension`。遇到冲突时，程序会先把现有文件备份到扩展目录之外。重新启动 Pi 后生效。
3. 备份目录位于 `PI_CODING_AGENT_DIR` 指定的位置，默认在 `~/.pi/agent/` 下，名称以 `pi-remote-extension-backup-` 开头。请妥善保管。需要恢复时，先退出 Pi 和设备启动器，再按备份里的 `RESTORE.txt` 操作。更新中断后，请保留 `.pi-remote-extension.pending`，在同一安装目录、同一 Pi 配置下重新运行 `npm run personal`。

### 手动安装并允许局域网访问

如果要在一套新安装上直接使用家庭局域网连接手机，可按以下步骤操作。查看端口会对其他设备开放。请保护登录令牌，仅在可信网络内使用。

**1. 一键初始化本地配置（macOS / Linux / Windows 通用）：**

```bash
npm install
npm --prefix ui install
npm --prefix ui run build
node deploy/setup.cjs --local --lan   # 自动生成 relay/config.json（三枚随机令牌）与本机 .env（权限 0600）
```

不加 `--lan` 时，网页端只接受本机连接。加上 `--lan` 后，远程 bash 和 shell 默认关闭，需要时再加 `--allow-remote-exec` 开启。开启后，持有 `viewerToken` 的人都能在这台电脑上执行命令。已有的 `relay/config.json` 保持原设置。

**2. 同步一次扩展，之后在任意终端直接输入 `pi` 即可自动上线：**

```bash
# macOS / Linux：
deploy/sync-extension.sh        # 安装扩展并写入 ~/.pi/agent/pi-remote.json
pi                              # 任意目录直接运行 pi —— 自动读取 .env 并静默后台拉起 attach 上线！
# 如需免服务器模式并出示局域网 / Cloudflare 扫码二维码，可前台运行：
# deploy/attach.sh --tunnel     # 或仅局域网：deploy/attach.sh --qr

# Windows（PowerShell / CMD）：
powershell -ExecutionPolicy Bypass -File deploy\sync-extension.ps1
pi                              # 任意终端/目录直接运行 pi —— 无黑窗弹窗，设备与会话自动上线！
# 随时查看或关闭后台连接窗口：
# deploy\attach.cmd --status  |  deploy\attach.cmd --stop（或在 pi 内输入 /pi-remote status | offline）
```

> **直接运行 `pi` 自动上线**：跑过一次 `sync-extension` 后，扩展会通过 `~/.pi/agent/pi-remote.json` 自动加载你的 `.env`；当你直接在命令行输入 `pi` 且尚未手动开启连接窗口时，扩展会在后台静默拉起 `attach`（Windows 零黑窗弹窗），让本机设备与当前会话立即出现在网页 / 手机 App 中。如果你希望恢复“仅手动开 attach 窗口才允许上线”的严格门控，只需在 `.env` 中设置 `PI_REMOTE_AUTO_ATTACH=0`。

**3. 手机扫码即连**：用 **Android / iOS App「扫码填入」**或手机系统相机直接扫描终端 / 本机 `127.0.0.1` 扫码页中的二维码（支持一键加入通用码与 `pi-remote://` App 直连码），自动填入临时域名与查看端令牌并直接进入工作区；也可随时运行 `npm run relay:tunnel`、`npm run relay:qr` 或 `node deploy/qr.cjs <任意临时域名>`（兼容 `ngrok` / `cpolar` / `frp` / Docker）生成二维码。

云服务器长期部署（systemd、反向代理、令牌管理与排障）请参阅 [deploy/README.md](deploy/README.md)，Docker Compose 一键部署（含本地 `tunnel` profile 与扫码加入）请参阅 [deploy/docker/README.md](deploy/docker/README.md)。

个人模式两个端口默认只供本机访问。使用新版 [Docker 配置](deploy/docker/README.md)时，`PI_REMOTE_VIEWER_BIND` 缺失或留空均视为 `127.0.0.1`。如需保留局域网访问，请明确设置主机的内网 IPv4 地址。独立中继对应的变量是 `PI_REMOTE_VIEWER_HOST`。升级前请先[备份并验证恢复副本](deploy/docker/README.md#back-up-and-restore)。

### Tailscale 私网模式

如果你的多台设备都在同一个 Tailscale 网络里，可以让中继两个端口都只监听 `127.0.0.1`、零公网端口开放，由 Tailscale 负责 WireGuard 加密和可信 HTTPS 证书（浏览器与手机语音输入开箱即用）：

```bash
# 生成 Tailscale 个人中继配置（回环监听 + 默认关闭共享 localToken）
node deploy/setup.cjs --local --tailscale

# 或在 deploy/docker 目录使用 Tailscale overlay 启动
docker compose -f docker-compose.yml -f docker-compose.tailscale.yml up -d

# 仅在私网内暴露 HTTPS
tailscale serve --bg https / http://127.0.0.1:7002
```

- **本机配对。** 使用 `--local --tailscale` 后，执行 `node deploy/attach.cjs --link` 并在查看端批准该设备。保持 `allowLegacyLocal` 关闭。尚未配对时，`--check`、`--status` 和 `--diagnose` 会将设备凭据问题与服务状态分开报告。
- **跨机接入 `7001`**：在 `relay/config.json` 设置 `"localHost": "tailscale"`（或环境变量 `PI_REMOTE_LOCAL_HOST=tailscale`），可让 `7001` 仅绑定本机探测到的 `100.64.0.0/10` 地址；`viewerHost: "tailscale"` 同理。
- **二维码与诊断**：`npm run qr` 与 `npm run personal -- --diagnose` 支持只读探测 `tailscale serve` 和公网 Funnel 告警（诊断报告不输出主机名/IP），且 Tailscale 地址会与普通局域网二维码候选分离。
- **团队模式（`8443`）**：在 `<team-data-dir>/config.json` 设置 `"deploymentMode": "tailscale"` 和 `"publicOrigin": "https://<node>.<tailnet>.ts.net"`（详见 [team/config.example.json](team/config.example.json)），再运行 `tailscale serve --bg https / http://127.0.0.1:8443`。

---

## 消息发送和定时任务

- **第一条消息**。选择电脑、工作区和模型，等待电脑确认新会话、模型、思考档位以及所选只问模式的工具范围。已有会话时，文字只会放进它的草稿。设置被拒时，请检查消息与设置再重试。网页和 Pi 扩展应配套更新，以便电脑在排队消息送出前再次核对。
- **草稿恢复**。启动新会话期间，当前标签页会暂存已提交的原文。刷新后可回到新建会话查看。会话已打开时请到相应会话查看。恢复的文字不会自动发送。
- **两端同时工作**。另一端先保存排队消息时，可选「使用新版本」加载对方保存的内容，或选「使用我的版本」保存当前编辑。重试带图消息会使用原图，保留后来写的新草稿。原图不可用时请重新添加。
- **投递状态**。Pi 忙碌时也能接收消息。浏览器还在等待回执时，队列只显示一条可编辑的设备记录。遇到“尚未确认送达”，请先核对原会话。点“重试”可查看提示，点“返回”保留消息。选择“再次发送”会发起新请求，可能重复执行任务和计费。移除本地记录不能撤回 Pi 已收到的请求。
- **单次定时**。表单显示当前设备的时区。切换夏令时跳过的时间不可选，重复出现的时间需要指定 UTC 偏移量。未提交的计划以设备当地时间为准。首次提交后，即使设备切换了时区，在原表单中保持内容和设置不变并重试，仍会使用首次提交的执行时刻。主机恢复在线后，最多可以延迟 15 分钟送达。手动指定更早的到期时间会缩短这个窗口。结果不明时，先检查原会话再决定是否重发。
- **待办**。从手机首页或桌面侧栏查看问题、错误和未读结果。新版在后台重新加载时保留未读。前台显示到会话底部的回复后，各端同步标记这一轮已读。清除失败时会保留原提醒，可再次操作。
- **任务清单**。长清单显示当前步骤附近的最多 120 项，进度使用全表计数。受保护的会话只同步序号和状态，原始任务名称可在 Pi 中查看。
- **周期任务**。等待上一条消息的投递结果时，中继会跳过错过的周期。中继必须在满 10 分钟前收到投递或取消回执，任务才能继续。刚好满 10 分钟或更晚收到的回执只能修正结果，任务保持停止。重启后按中继原先收到回执的时间判断，不补发错过的消息。停止定时器只影响后续触发，已经排到设备上的那一条需要到设备队列里单独取消。
- **恢复日程**。如果日程表暂时无法安全读取，服务器会暂停这个账号的定时发送并自动重试。如果其他程序替换了已载入的日程表，内容逐字节相同的副本可以自动继续使用。内容不同则会暂停该账号的新投递和保存。请先检查存储状态，并保留两份文件，再决定使用哪一份。需要恢复可靠备份时，先关闭服务器，按整个账号目录恢复，包括可能存在的 `schedules.handoff`。该文件只记录同批消息的临时随机编号。恢复后请在 Pi 中逐项核对标记为未确认的消息。 同一份任务表依赖的会话删除记录暂时无法读取时，中继也会暂停恢复这份表，核对后再继续。
- **从备份恢复定时消息**。正常重启后，定时计划会继续运行。通过个人版或 Docker 的恢复工具还原旧备份时，原先待发送的消息会暂停。在会话队列中查看「待核对」项，先到 Pi 核对是否已经发过，再展开消息。可以移除，或重新选时间或间隔。重新安排会生成新的任务和投递编号，原来的重复次数和过期时间不会沿用。
- **重试日程变更**。移除恢复副本时如果保存失败，消息仍会保持搁置。选择「重试」即可再次尝试移除。如果取消正在运行的计划时保存失败，请在重启服务器前重试，否则上次保存的计划仍可能执行。存储恢复后服务器也会自动重试待保存的变更。
- **会话副本**。新的离线消息和定时任务按账号、设备、会话匹配。旧版没有设备标识的任务仍按会话匹配。在其他设备上打开副本前，建议检查这类任务。没有设备标识的多个实例共用“未注册设备”这一身份。
- **离线文字**。同一服务器、账号和设备上的每个会话最多可排 50 条消息。浏览器把消息保存在本次登录的 IndexedDB 中。共享登录的多个标签页按保存顺序发送，目标会话重新可用且已选中后继续。每条消息保留入队时的投递方式。提示未加入队列时，文字会留在输入框中。请检查浏览器存储，确认后手动发送。
- **升级旧队列**。有明确接收设备的旧消息在登录时迁移。缺少设备信息的旧消息，请先检查当前电脑和会话历史，再选择重试或取消。无法读取的旧数据会原样保留。换版本、换服务器或清除网站数据前，请先处理待发消息。
- **浏览器数据**。文字草稿保存在网站的本地存储里，退出登录后可能仍在。图片草稿保存在当前标签页的会话存储中，最多保留 10 个会话。离线时，带图片的消息留在输入框中。退出会清理本次登录的队列。存储暂不可用时，恢复后可在下次登录时继续清理。取消保存失败时，浏览器会尝试另存消息编号。请保留标签页，等存储恢复后再次核对队列。共用电脑时建议使用独立的浏览器配置。
- **定时正文**。为了按时发送，服务器会在账号目录的 `schedules.json` 中保存完整的明文内容，列表只显示预览。已结束的任务保留 24 小时后清理。创建任务和到期执行时，服务器都会检查当前会话是否已加密以及服务器是否允许发送明文。

---

## 安全模型

以下配置适用于个人中继。[团队服务](DOC/90-private-team-mode.zh-CN.md)使用独立的凭据、数据库和纯文本 Pi 工作进程。服务端可以读取共享对话及明确共享的文件快照。

- **投递回执**。即使未开启聊天记录持久化，中继也在 `data/accounts/<account>/receipts/` 中按账号、设备和会话保存最近 200 条消息编号、结果和时间。转发带客户端编号的消息前，另将该范围内的编号摘要和时间写入 `.sends` 文件。检查覆盖最近 10 分钟，每个会话最多 4,096 个编号。表满或写入失败时暂缓转发。两种文件都不含消息正文，启动时及每分钟清理过期文件。删除会话会清理对应记录。
- **端到端加密有前提条件**：只有设备使用设备密钥、中继支持加密，且设备已收到账号内容密钥时，消息正文才会加密。否则会话以明文传输，中继的运营者可以读取。会话标题旁的锁形图标显示当前状态。标题、时间等元数据始终对中继可见。`relay/config.json` 中的 `cryptoPlaintextRooms` 默认为 `allow`，可改为 `readonly` 或 `deny` 来限制明文会话。
- **双通道令牌隔离**：扩展通道（7001）与观看端通道（7002）使用独立令牌，并支持 Ed25519 设备密钥鉴权与扫码配对；敏感配置与 `.env` 均已加入 `.gitignore`。
- **严格路径监狱与零落盘文件缓存**：`get_file` 严格限制在当前会话 `cwd` 内（拦截 `..` 穿越与符号链接逃逸）；中转端 5 分钟临时缓存仅驻留内存、绝不写盘、到期自动清除，且端到端加密房间（E2EE）绝不缓存明文文件。
- **连接门控**：设备仅在连接窗口 / 扩展运行期间在线，关闭即立即断开。
- **仅服务端可改的完整配置文件**：个人中继配置见 [relay/config.example.json](relay/config.example.json)（复制到 `relay/config.json`），私人团队配置见 [team/config.example.json](team/config.example.json)（`<team-data-dir>/config.json` 或 `--config`）。Web / iOS / Android 前端均无法修改这些服务端参数。
- **个人权限。** `adminToken` 为可选项。`requireAdminForCommands` 和 `requireAdminForStt` 默认为 `false`。远程 Bash 和交互式终端默认开启，可将 `allowRemoteBash` 和 `allowRemoteShell` 设为 `false` 关闭。
- **团队操作确认。** 默认设置 `requireAdminProof=true`，修改管理设置和删除共享会话时需要输入本人的成员密钥。更换工作设备和退出其他设备始终需要本人密钥。详见[团队权限设置](DOC/90-private-team-mode.zh-CN.md)。
- **HTTP 安全响应头与 CSP**：静态页面、`/healthz` 和 `/api/stt/*` 统一返回 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`；静态页面为 `index.html` 内联启动脚本自动计算 SHA-256 `script-src` hash（支持 `cspConnectSrc` / `cspExtraConnectSrc` 与 `securityHeaders: false`）。
- **终端与 `ask_user` 独立开关**：可通过 `PI_REMOTE_ALLOW_BASH=0` 关闭远程 bash、`PI_REMOTE_ALLOW_SHELL=0` 单独关闭交互式 PTY shell，或 `PI_REMOTE_DISABLE_SHELL=1` 同时关闭。设置 `PI_REMOTE_ASK_USER=0` 可跳过注册本扩展的 `ask_user` 以便与宿主 `pi-ask-user` 共存（`ctx.ui.custom()` 回退副作用见 `.env.example`）。
- **单用户自托管定位**：持有 viewer token 即具备向本机会话发消息的能力，远程访问请务必配合 Tailscale、私网隧道、Cloudflare Tunnel 或 TLS 反向代理使用。

---

## 开发与校验

开发环境使用 Node.js 22.18 或更新版本。根目录和前端都需要按锁文件安装依赖。完整测试在临时目录构建网页，不会覆盖当前个人版网页。新增测试请登记到 [test/suite.json](test/suite.json)，本地和 CI 都会检查遗漏和重复。

```bash
npm ci
npm --prefix ui ci
npm run check:protocol
npm run check:extension
npm run check:deploy
npm run check:types
npm run check:js
npm run check:tests
npm run test:i18n
npm test
```

`npm run check:js` 检查服务端和工具脚本的语法与名称引用，并对团队模式的手写模块和[清单中的个人服务与安装模块](scripts/check-js-refs.mjs)执行严格类型检查。调整团队协议时，修改 `team/protocol/*.mts` 中的源文件，再运行 `npm run sync:protocol` 更新服务端和浏览器使用的副本。

浏览器测试需要先安装 Playwright Chromium，再构建正式网页。这一步会更新项目下的 `web/`。如果已经构建过，可以运行 `npm test -- --built-web` 复用这份网页。

```bash
npm --prefix ui exec -- playwright install chromium
npm --prefix ui run build
npm --prefix ui run check:browser
npm --prefix ui run test:queue
npm --prefix ui run test:i18n
npm --prefix ui run test:team
```

以下脚本使用合成数据，在本机测量分页刷新、档案读取和设备列表开销。

```bash
node test/labs/viewer-directory.mjs 100 2000
node --expose-gc test/labs/attach-history.mjs --long
node test/labs/relay-interface.mjs
node test/labs/session-window.mjs
node --expose-gc test/labs/relay-archive.mjs 5000 32 64
node --expose-gc test/labs/relay-roster.mjs 250 40
node --expose-gc test/labs/transcript-batches.mjs
```

第一个脚本统计 100 个在线身份、2,000 条登记记录下的文件核验次数。第二个脚本用 18,000 条合成消息测试连续追加、预览和重写。需要对照版本时，在这两条命令末尾追加另一个已安装依赖的 v5 工作目录。请结合 CPU 时间、内存峰值、首条和末条响应时间比较。

流式消息测试会比较批量处理和逐条处理的结果。安装 Chromium 并构建网页后，以下脚本使用临时本地服务，分别测量个人和团队模式下的长任务、帧间隔和输入后两个动画帧的耗时。比较版本时请使用同一台机器和相同的测试参数。个人模式脚本还会核对最终回复和未发送的草稿。

```bash
node test/labs/transcript-browser.mjs --cpu 2 --rows 900 --shape tools --rounds 3
node test/labs/team-browser.mjs --cpu 2 --shape markdown --rounds 3
```

个人模式浏览器测试可以加上 `--stream list`，检查 385 个带格式的列表项和最后一次修正。加上 `--stream terminal` 可以模拟命令持续输出时上滑阅读，再回到底部跟随新输出。测试会核对完整输出、草稿和滚动位置。

构建网页后，运行 `node test/labs/personal-link.mjs`，用 Chromium 批准电脑配对，验证设备密钥登录，再取消另一条申请。安装 Pi 后，`node test/labs/personal-pi.mjs` 会通过本机测试模型发送五条消息，切换真实 Pi 会话、复制最新回复并从较早回复创建分支，然后检查草稿恢复、上下文和用量总计。两者都使用临时配置。[团队版验证](DOC/team-api.md#storage-and-verification)覆盖共享会话、权限与长对话。

Linux 上安装 Pi、Playwright 的 Chromium 浏览器、`zip` 和 `unzip` 后，可以运行下面的命令测试两个版本的安装包。测试在临时用户目录安装设备端，验证 Pi 自动启动，再将单独的团队工作进程接入打包后的服务器。两次浏览器测试各向本地测试模型发送一条请求。省略 `--with-pi` 时只做常规压缩包检查，无需安装 Pi。

```bash
npm run package:release
node test/labs/release.mjs --with-pi
```

如需复现相同的 ZIP，请使用相同的 Git 暂存内容、提交和同版本的 Node、Vite、ZIP 工具。打包时统一采用提交的 UTC 时间和 Git 记录的执行权限。也可以将 `SOURCE_DATE_EPOCH` 设为 Unix 秒数来指定时间。ZIP 向下取整到偶数秒，早于 1980 年的时间按 1980 年初处理。

---

## 一起参与优化和改进

**Pi-Remote 仍在持续快速迭代，非常期待大家一起来体验、优化和改进这个项目！**

无论你是重度终端开发者，还是刚在手机上装好最新的 **Android / iOS App**，都非常欢迎加入共建：

- **反馈问题与机型适配**：欢迎随时提交 [Issue](https://github.com/Xpropel/Pi-Remote/issues) —— 尤其欢迎反馈不同品牌安卓机型的实时更新 / 流体云效果、iOS 灵动岛与自签安装体验、弱网断线重连场景以及交互细节建议。
- **欢迎提交 Pull Request**：不论是移动端原生能力增强、UI/UX 打磨、性能优化、安全加固、多语言润色还是文档补充，每一份贡献都非常珍贵。
- **提交前自检**：请确认 `npm test`、`npm run check:extension`、`npm run check:js`、`npm run test:i18n` 与 `cd ui && npx tsc -b && npm run build` 全部通过，且不包含 `.env`、token、私钥或个人会话记录。

如果你觉得 Pi-Remote 好用，欢迎点个 Star 支持，也欢迎直接提 Issue 或 PR，和我们一起把它打磨得更好用！

---

## 更多文档

- [个人数据接口、升级和验证说明](DOC/personal-data-api.md)
- [团队数据接口和数据库升级说明](DOC/team-api.md)
- 部署与排障：[deploy/README.md](deploy/README.md)
- Docker Compose 部署：[deploy/docker/README.md](deploy/docker/README.md)
- 个人中继服务端配置模板：[relay/config.example.json](relay/config.example.json)
- 私人团队模式与配置模板：[DOC/90-private-team-mode.zh-CN.md](DOC/90-private-team-mode.zh-CN.md)、[team/config.example.json](team/config.example.json)
- 界面开发：[ui/README.md](ui/README.md)
- [个人版同步协议与命令定义](protocol/relay-sync.md)
- [早期 Pi 能力对照表](readyUI/pi-interface-inventory.md)

## 致谢

| 分工 | 担当 |
| --- | --- |
| 创始人 | Xpropel |
| UI 设计 | Muse（Meta） |
| 代码执行 | DeepSeek |
| 项目规划 | Claude、ChatGPT |

## Star 趋势

[![Star History Chart](https://api.star-history.com/svg?repos=Xpropel/Pi-Remote&type=Date)](https://star-history.com/#Xpropel/Pi-Remote&Date)

## 许可证

[MIT](LICENSE)
