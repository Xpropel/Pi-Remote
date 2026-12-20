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
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MITNC--1.0-dc2626?style=flat-square" alt="许可证: MITNC-1.0"></a>
  <a href="#一起参与优化和改进"><img src="https://img.shields.io/badge/PRs-welcome-10b981?style=flat-square&logo=githubsponsors&logoColor=white" alt="PRs Welcome"></a>
</p>

<p align="center">
  <a href="#手机端-appandroid--ios"><img src="https://img.shields.io/badge/Android-Live%20Updates%20%C2%B7%20%E6%B5%81%E4%BD%93%E4%BA%91-3DDC84?style=flat-square&logo=android&logoColor=white" alt="Android App"></a>
  <a href="#手机端-appandroid--ios"><img src="https://img.shields.io/badge/iOS-%E7%81%B5%E5%8A%A8%E5%B2%9B%20%C2%B7%20SwiftPM-111827?style=flat-square&logo=apple&logoColor=white" alt="iOS App"></a>
  <a href="#快速开始"><img src="https://img.shields.io/badge/%E4%B8%BB%E6%9C%BA%E7%AB%AF-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-475569?style=flat-square&logo=gnubash&logoColor=white" alt="主机端平台"></a>
  <a href="#安全模型"><img src="https://img.shields.io/badge/%E5%AE%89%E5%85%A8-E2EE%20%C2%B7%205m%20%E5%86%85%E5%AD%98%E7%BC%93%E5%AD%98-7C3AED?style=flat-square&logo=letsencrypt&logoColor=white" alt="安全模型"></a>
  <a href="#核心特性"><img src="https://img.shields.io/badge/i18n-6%20%E5%9B%BD%E8%AF%AD%E8%A8%80-0284C7?style=flat-square&logo=googletranslate&logoColor=white" alt="6 国语言"></a>
</p>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="ui/package.json"><img src="https://img.shields.io/badge/React%2019-Vite%208-0EA5E9?style=flat-square&logo=react&logoColor=white" alt="React 19 + Vite 8"></a>
  <a href="ui/capacitor.config.ts"><img src="https://img.shields.io/badge/Capacitor-7-119EFF?style=flat-square&logo=capacitor&logoColor=white" alt="Capacitor 7"></a>
  <a href="#工作原理"><img src="https://img.shields.io/badge/Transport-WebSocket%20v4-F97316?style=flat-square&logo=socketdotio&logoColor=white" alt="WebSocket v4"></a>
</p>

<p align="center"><a href="README.md">English</a> | 简体中文</p>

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
  <img src="https://img.shields.io/badge/%E6%B5%81%E4%BD%93%E4%BA%91-%E5%9B%9B%E9%98%B6%E6%AE%B5%E5%AE%9E%E6%97%B6%E8%83%B6%E5%9B%8A-0EA5E9?style=flat-square" alt="流体云">
  <img src="https://img.shields.io/badge/%E6%9E%84%E5%BB%BA-%E9%9B%B6%20Docker%20%E6%9C%AC%E5%9C%B0%20APK-475569?style=flat-square" alt="零 Docker APK">
</p>

- **Android 16 Live Updates / 流体云实时状态胶囊**：内置 `LiveUpdateService` 与 `PiLiveUpdatePlugin`，支持 `Working` / `Thinking` / `Running` / `Worked` 四阶段胶囊展示、3 节点任务进度卡、实时思考摘要、模型厂商图标徽标以及后台保活引导，避免系统切后台后冻结状态。
- **多服务器管理与深链扫码**：支持同时配置并切换多台中转服务器（局域网、Cloudflare 隧道或自建云服务器），支持扫码配对与 `pi-remote://` 深链直达。
- **原生文件下载**：查看远程文件时可通过内置 `PiFileSaverPlugin` 直接保存到系统 `Download/Pi-Remote/` 目录。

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
# 前置准备：Node >= 22.18，先安装依赖
npm install
npm --prefix ui install

# 构建 Android APK（需本机安装 JDK 17/21 与 Android SDK）
# 产物：dist/Pi-Remote-v<version>-android-debug.apk（加 --release 打发布包）
npm run build:android

# 在 macOS 上构建 iOS 未签名 IPA（需安装 Xcode；加 --simulator 构建模拟器版）
# 产物：dist/Pi-Remote-v<version>-ios-unsigned.ipa
npm run build:ios
```

---

## 核心特性

- **实时镜像与远程交互**：终端输出、思考过程、工具调用、代码 Diff 与状态变化实时同步，断线重连按增量补齐；pi 忙碌时支持排队与插队（steer）发送消息。
- **远程问答与审批（`ask_user`）**：支持在网页和手机 App 中直接回答模型发起的单选（内置行内自定义输入，输入时所有选项保持可见）、多选、确认与自由输入，并支持将终端中已打开的本地问答热接管为远程可答。
- **回复引用文件远程查看 + 中转 5 分钟临时内存缓存**：模型回复中的 Markdown 链接（`[label](path)`、`file:///...#L10-L20`）、带行号范围的行内代码（`bridge.ts:160-170`）及正文裸路径均可直接点击查看，归档 / 未载入会话同样支持：
  - 支持行号区间定位高亮、`.md` 文件 Markdown 预览 / 源码一键切换、文件加载过渡动画与手动重新拉取。
  - **中转服务器绝不持久化保存用户文件**：模型引用文件时，本机扩展自动在后台将小文件（≤ 512 KB）预上传到中转服务器的**纯内存 5 分钟临时缓存**（不写磁盘、`write`/`edit` 修改后立即失效、加密房间跳过预上传）；超过 5 分钟过期后再次点击，立即向本机实时拉取最新版本（支持最大 5 MB）。
- **会话、模型选择器与官方上下文规格**：打开已有会话自动沿用最后一次使用的模型与思考级别；Cursor 风格模型选择器直接展示上下文窗口与思考强度（如 `1M Max`、`128K High`、`Fast`），仅悬停显示模型简介，并支持内联编辑上下文 / 思考强度 / Fast 选项；设置 › 模型页按 pi 官方目录与模型家族自动提供官方上下文窗口与最大输出档位。
- **中转端统一语音转文字（STT）与按住说话**：中转服务提供 `/api/stt/{config,test,transcribe}` 统一接口（支持原始 WAV 二进制、JSON base64 与 multipart 表单上传），密钥仅存于中转端 `0600` 文件且全量脱敏，音频仅在内存转发不落盘；内置 **阿里云百炼**（`qwen3.8-omni-flash`、`qwen3-asr-flash`）与 **DeepSeek 语音**（`/tools/asr`），并在「设置 › 通用 › 语音输入」预留自定义供应商配置（兼容 OpenAI Whisper / Chat Audio / DeepSeek ASR），配合 Web / iOS / Android 统一 16kHz PCM WAV 录音实现按住说话与上滑取消。
- **多设备、远程控制端管理与扫码加入**：Windows / macOS / Linux 多台电脑可同时接入同一中转；设置 › 设备页分为上下两区——上方管理 **Pi 设备方**（「添加设备」配对主机），下方实时查看 **Pi 远程方**（在线 Web / 手机 / 平板控制端统计与列表），点击 **「添加控制设备」** 即可直接生成可扫码/分享/保存 PNG 的二维码（自动感知部署公网域名、`--tunnel` 临时随机域名与局域网地址）。没有云服务器也可通过 `setup --local` / `npm run relay:tunnel` 开启免服务器模式。
- **交互式终端与排期收件箱**：内置交互式 PTY Shell（支持 E2EE 加密终端）、远程 bash、会话树导航 / 分叉 / 克隆 / 压缩、收件箱提醒与定时消息。
- **6 国语言与主题自适应**：内置简体中文、English、日本語、한국어、Français、Español 六种界面语言，桌面 / 平板 / 手机全端支持浅色、深色与跟随系统主题。

---

## 工作原理

<p align="center">
  <img src="assets/readme/how-it-works-zh.png" alt="Pi-Remote 工作原理示意图" width="100%">
</p>

| 组件 | 位置 | 说明 |
|---|---|---|
| 同步扩展 | `extension/src/` → `extension/pi-remote-sync.ts` | 运行在本地 `pi` 进程内，订阅会话事件并转发、执行远程命令、接管远程问答，并在回复完成后异步将小文件预上传至中转 5 分钟内存缓存 |
| 设备连接窗口 | `deploy/attach.cjs` 与 `deploy/lib/` | 维持设备在线门控、按需拉起新会话、同步本地会话归档，并在归档/未载入会话中按路径监狱提供只读文件读取 |
| 中转服务 | `relay/` | 轻量 Node WebSocket 服务，负责鉴权、转发、设备与会话索引以及 5 分钟纯内存临时文件缓存（不持有模型密钥、不落盘保存用户文件） |
| 网页界面 | `ui/` | 基于 React + Vite 的 Cursor 风格桌面/平板/移动端界面 |
| 手机端 App | `android/` 与 `ios/` | 基于 Capacitor 7 的原生 Android 与 iOS 工程，提供 Android 流体云/实时更新、iOS 灵动岛、多服务器切换与原生文件导出 |

完整协议帧定义见 [readyUI/data-interface.md](readyUI/data-interface.md)。

---

## 快速开始

**前置条件**：请先在电脑上安装 [pi](https://github.com/earendil-works/pi) 并确认可以正常运行（需要 `Node >= 22.18`）：

```bash
npm install -g @earendil-works/pi-coding-agent
```

以下为本地免云服务器快速体验（内置随机临时域名 + 手机扫码一键加入，免手输长域名与令牌）：

**1. 一键初始化本地配置（macOS / Linux / Windows 通用）：**

```bash
npm install
node deploy/setup.cjs --local   # 自动生成 relay/config.json（三枚随机令牌）与本机 .env（权限 0600）
```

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

---

## 安全模型

- **双通道令牌隔离**：扩展通道（7001）与观看端通道（7002）使用独立令牌，并支持 Ed25519 设备密钥鉴权与扫码配对；敏感配置与 `.env` 均已加入 `.gitignore`。
- **严格路径监狱与零落盘文件缓存**：`get_file` 严格限制在当前会话 `cwd` 内（拦截 `..` 穿越与符号链接逃逸）；中转端 5 分钟临时缓存仅驻留内存、绝不写盘、到期自动清除，且端到端加密房间（E2EE）绝不缓存明文文件。
- **连接门控**：设备仅在连接窗口 / 扩展运行期间在线，关闭即立即断开。
- **终端权限可控**：可通过本机环境变量 `PI_REMOTE_ALLOW_BASH=0` 关闭远程 bash，或 `PI_REMOTE_DISABLE_SHELL=1` 同时关闭交互式终端与远程 bash。
- **单用户自托管定位**：持有 viewer token 即具备向本机会话发消息的能力，公网访问请务必配合内网穿透、Cloudflare Tunnel 或 TLS 反向代理使用。

---

## 开发与校验

```bash
npm install
npm --prefix ui install

npm run build:extension    # 从 extension/src/*.ts 组装 extension/pi-remote-sync.ts
npm run check:extension    # 校验扩展产物同步状态
npm run check:js           # 检查 relay/deploy/scripts 的静态语法与引用
npm run check:tests        # 校验全部测试文件已纳入清单
npm run test:i18n          # 校验 6 国语言翻译完整性
npm test                   # 运行单元与协议测试（不依赖 pi 或模型）
cd ui && npx tsc -b && npm run build
```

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

- 部署与排障：[deploy/README.md](deploy/README.md)
- 界面开发：[ui/README.md](ui/README.md)
- 同步协议与命令定义：[readyUI/data-interface.md](readyUI/data-interface.md)
- 终端与远端能力对照：[readyUI/pi-interface-inventory.md](readyUI/pi-interface-inventory.md)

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

[MITNC-1.0](LICENSE) — MIT + No Claude License（`LicenseRef-MITNC-1.0`，源代码可用协议，禁止 Anthropic, PBC 及 Claude 相关系统使用）。

> **说明**：第三方依赖与内置文件（如 `qrcode-generator`、`@lobehub/icons-static-svg`、Gradle wrapper 等）继续保留其原有许可证；本次变更仅适用于版权持有人授权重新许可的内容，历史以 MIT 提交的外部贡献仍尊重其原始授权。
