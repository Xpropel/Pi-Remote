# 智能体 A 任务书：Pi-Remote iOS / iPadOS 平板重大升级方案

> **适用范围**：iPad mini（744pt）、iPad 10/11、iPad Air 11"/13"、iPad Pro 11"/13"（含 Split View、Slide Over、Stage Manager、Magic Keyboard、Apple Pencil），同时保证 **iPhone 手机端零回归**（共用 Universal App 单包）。
>
> **必读前置**：开工前先阅读 [SHARED-CONTRACT.md](./SHARED-CONTRACT.md)，严格遵守文件归属表与冻结接口。

---

## 1. 现有 iOS 工程基线与真实问题清单（源码勘察结论）

| 文件 | 现状 | 本轮必须解决的痛点 |
| --- | --- | --- |
| [AppDelegate.swift](../ios/App/App/AppDelegate.swift) | 传统 `UIWindow(frame: UIScreen.main.bounds)` 启动，无 `UIScene` | `UIScreen.main.bounds` 在 iPadOS 分屏 / Stage Manager / 外接显示器下尺寸错误；需迁移为按当前窗口 `window.bounds` / `windowScene` 计算（本轮先做好 `UIScene` 兼容性评估，**暂不开启** `UIApplicationSupportsMultipleScenes`） |
| [PiBridgeViewController.swift](../ios/App/App/PiBridgeViewController.swift) | 已注册 `PiLiveUpdatePlugin` / `PiFileSharePlugin` / `PiQrPhotoPlugin` / `PiSpeechPlugin`；纯 ASCII 编码规范；`adaptiveCanvasColor` 当前为 `#000000` / `#F2F2F7` | ① 未注册 `PiWindowMetricsPlugin`；② `keyboardDidHide` 未按当前分屏窗口坐标计算重叠高度（悬浮小键盘/Split View 下会把内容推飞）；③ 左缘右滑返回手势在 iPad 分屏/三栏下会和系统边缘手势及侧栏手势冲突；④ 缺乏 `UIKeyCommand` 原生键盘快捷键 HUD；⑤ **注意把 `adaptiveCanvasColor` 对齐烟熏黑曜石 `#111111` / 珠光 `#F5F6F8`**（保持纯 ASCII） |
| [Info.plist](../ios/App/App/Info.plist) | `TARGETED_DEVICE_FAMILY = "1,2"`，四方向全开，`AppIcon76x76` / `83.5x83.5` 已配置，未锁 `UIRequiresFullScreen` | 确认并加防回归测试：严禁出现 `UIRequiresFullScreen = true`；检查 `CFBundleIcons~ipad` 完整性与 `NSSupportsLiveActivities` |
| [ios-chatgpt.css](../ui/src/pi/styles/ios-chatgpt.css) | 规则全部挂在 `:root[data-pi-platform="ios"]` | 未区分手机与 iPad；必须把手机专属单/双层胶囊、边距、顶栏按钮间距收敛到 `:root[data-pi-platform="ios"][data-pi-form-factor="compact"]`，防止 iPad 上被拉伸变丑 |
| [breakpoints.ts](../ui/src/shell/breakpoints.ts) · [usePiDevice.ts](../ui/src/pi/hooks/usePiDevice.ts) | `768px` 一刀切 | **iPad mini 竖屏 `744×1133` 掉进手机单列壳**；顺手修正 `usePiDevice.ts:7` 与 `PiApp.tsx:24` 残留的 `1024px` 过期注释 |
| [PiLiveUpdatePlugin.swift](../ios/App/App/PiLiveUpdatePlugin.swift) | 面向 iPhone 灵动岛 | iPad 无灵动岛硬件，但 **iPadOS 17+ 锁屏支持实时活动卡片**；确保在 iPad 上不出现错误报错，并保留 Universal App 双 App ID 额度（主 App + 扩展 = 2 ≤ 3） |

---

## 2. 系统改造方案（按阶段推进）

### 阶段 A1：原生 `PiWindowMetricsPlugin.swift`（独占 `ios/`）
在 `ios/App/App/` 新增 `PiWindowMetricsPlugin.swift`（或在纯 ASCII 规范下独立注册到 `PiBridgeViewController.capacitorDidLoad()`，同步维护 `project.pbxproj`）：
1. 实现冻结契约方法 `getMetrics()` 与事件 `windowMetricsChange`（节流 `<= 60Hz`）。
2. 几何与窗口模式判定（在 `viewDidLayoutSubviews`、`viewWillTransition(to:with:)`、`traitCollectionDidChange` 触发）：
   - `deviceClass`：`UIDevice.current.userInterfaceIdiom == .pad ? "tablet" : "phone"`。
   - `width` / `height`：取 `view.bounds.size`（**严禁使用 `UIScreen.main.bounds`**）。
   - `windowMode` 精确推断：
     - `isPad && abs(w - screenW) < 2 && abs(h - screenH) < 2` → `"full"`
     - `isPad && w <= 375 && h >= screenH * 0.7` → `"slide-over"`
     - `isPad && h >= screenH * 0.92 && w < screenW` → `"split"`
     - `isPad` 其余自由尺寸（宽高均小于屏幕）→ `"stage-manager"`
     - iPhone → `"full"`
   - `foldingFeatures`：恒返回 `[]`。
3. **分屏/悬浮键盘精确重叠高度计算**（关键修复！）：
   - 监听 `UIResponder.keyboardWillChangeFrameNotification` 与 `keyboardDidHideNotification`。
   - 从 `userInfo[UIResponder.keyboardFrameEndUserInfoKey]` 取出 `kbScreenFrame`。
   - 调用 `let kbInView = view.convert(kbScreenFrame, from: nil)`。
   - 计算交集 `let overlap = view.bounds.intersection(kbInView)`；若 `overlap.isNull || overlap.height < 1` 则 `keyboardInsetBottom = 0`，否则取 `overlap.height`。
   - **效果**：iPadOS 浮动小键盘、Split View 左侧窗口被键盘覆盖但右侧窗口未覆盖、以及 Magic Keyboard 收起只剩顶部 40pt 快捷栏时，都不会再推飞页面或留下黑洞！
4. **外接硬件键盘检测（`GCKeyboard`）**：
   - 监听 `GCKeyboard.didConnectNotification` / `didDisconnectNotification`（iOS 14+，`import GameController`），实时更新 `hardwareKeyboardConnected`。
5. **原生 `UIKeyCommand` 快捷键与长按 `⌘` HUD**：
   - 在 `PiBridgeViewController` 覆写 `keyCommands`（`canBecomeFirstResponder = true`），注册带 `discoverabilityTitle` 的 iPadOS 系统快捷键，触发后向 WebView 派发统一事件（如 `window.dispatchEvent(new CustomEvent('pi:native-shortcut', { detail: { action } }))`）：
     - `⌘K` → `palette`（命令面板/搜索）
     - `⌘N` → `new-session`（新建会话）
     - `⌘B` → `toggle-sidebar`（收起/展开侧栏）
     - `⌘\` → `toggle-pane`（展开/收起右栏并记住钉选状态）
     - `⌘1 / ⌘2 / ⌘3 / ⌘4` → `pane:shell` / `pane:terminal` / `pane:changes` / `pane:file`
     - `⌘.` → `stop`（停止生成/停止自动重试）
     - `⌘[` / `⌘]` → `prev-session` / `next-session`
   - **保护输入法**：当焦点处于 `<input>` / `<textarea>` / `xterm` 且按纯 `Esc` 时不抢夺焦点（由 Web 层统一分层处理）。
6. **手势冲突修复**：
   - 将 `PiBridgeViewController.swift` 的左缘右滑返回手势改为仅在 `formFactor === "compact"` 时触发返回；在 `tablet-*` 模式下不拦截系统边缘多任务/Split View 拖拽。
7. **画布底色对齐**：
   - 更新 `adaptiveCanvasColor` 为 `#111111`（dark，`17/255`）与 `#F5F6F8`（light，`245/246/248`），保持纯 ASCII 注释与代码，消除安全区边缘色差。

### 阶段 A2：iPad 视觉与交互适配（`ios-chatgpt.css` + `tablet-ios.css`）
1. **收窄手机样式**：把 `ios-chatgpt.css` 中手机专属布局规则（如顶部 36px 圆按钮紧贴边距、底部悬浮 `新建` / `[搜索|设置]` 大胶囊、`pi-follow-up-composer` 极窄单行胶囊宽度）收敛至 `:root[data-pi-platform="ios"][data-pi-form-factor="compact"]`，**确保 iPhone 手机端视觉 100% 不变**。
2. **新增 `ui/src/pi/tablet/tablet-ios.css`**（毛玻璃壳层 + IDE 级内容密度）：
   - **侧栏（268px 默认，可拖 `220–360px`）/ 窄轨（64px，iPad mini `744pt` & 竖屏 `820/834pt`）**：采用低饱和烟熏/珠光毛玻璃 + `0.5px` 发丝边，顶部整合 `新建`、`搜索`、`待处理`、`设置`，释放底部空间。
   - **主对话列**：阅读宽 `680–780px`（Pro 13" 上放宽至 `840px`），代码块、终端与双栏 Diff 采用紧凑 IDE 密度（等宽清晰、可横滚）。
   - **悬浮 Composer**：iPad 上为 `22–26px` 圆角高光毛玻璃卡片（最大宽 `760px`），显示完整模型名称与快捷动作；连接 Magic Keyboard 时自动收起多余底部留白。
   - **右栏辅助面板（默认收起，按需钉选三栏）**：
     - `tablet-workstation` (`>= 1180px`)：默认双栏（`tabletPanePinned` 首次为 `false`）；点开 Shell / Changes / Files 或按 `⌘\` 后平滑推开为三栏并持久化，分隔条视觉 `1px`、触控抓取热区 `16px`。
     - `tablet-compact` (`700–1023px`) / `tablet-regular` (`1024–1179px`)：以右侧滑出玻璃 Sheet 浮层呈现（宽 `<= 52%`），不挤压对话阅读宽度。
   - **iPadOS 顶部系统多任务三点 / 窗口控件避让**：顶栏居中留出 `>= 72pt` 无障碍安全区，会话标题靠左或自动截断避开系统控件，杜绝重叠。
   - **Apple Pencil 防误触与指针悬停**：检测 `pointerType === "pen"` 禁用整行滑动归档；在 `hover: hover`（Magic Keyboard 触控板）下恢复克制的悬停背景与分栏 `col-resize` 光标。
   - **通知卡片**：严格延续对话列 `inline-dock`（紧贴悬浮 Composer 上方），禁止横跨整个 iPad 顶部。

### 阶段 A3：iPad 专属验收矩阵与构建交付
1. **自动化单元测试**（新增于 `test/ios-app-and-pwa.test.mjs` 或独立测试文件并注册到 `package.json`）：
   - 断言 `Info.plist` 不包含 `UIRequiresFullScreen = true`、`TARGETED_DEVICE_FAMILY = "1,2"`、`PiWindowMetricsPlugin` 注册完整、`adaptiveCanvasColor` 对齐 `#111111` / `#F5F6F8`。
   - 断言 `ios-chatgpt.css` 手机专属规则已收窄至 `[data-pi-form-factor="compact"]`，无 iPhone 回归。
   - 断言 `PiBridgeViewController.swift` 保持纯 ASCII，键盘重叠使用 `view.convert(..., from: nil)` + `intersection`。
2. **Playwright 深浅双色截图矩阵**（`channel: "chrome"`，`data-pi-platform="ios"`）：
   - `390 × 844 @2x`（iPhone 回归：确认与改前零变化）
   - `320 × 820 @2x`（iPadOS Slide Over → `compact`）
   - `744 × 1133 @2x`（iPad mini 竖屏 → `tablet-compact`）
   - `820 × 1180 @2x`（iPad Air 11" 竖屏 → `tablet-compact`）
   - `1180 × 820 @2x`（iPad Air 11" 横屏 → `tablet-workstation`，双栏默认态 + 三栏钉选态）
   - `1376 × 1032 @2x`（iPad Pro 13" 横屏 → `tablet-workstation`，宽屏 Diff 双栏对照态）
3. **iPad Simulator 实机验收 + 打包**：
   - 运行 `node scripts/build-ios.mjs --simulator --debug`，在 **iPad Air 11" / iPad mini / iPad Pro 13"** 模拟器至少实测：① 竖屏/横屏旋转不丢草稿和连接；② Split View 拖宽/拖窄不闪屏；③ 软键盘弹起/收起与浮动小键盘不留黑洞；④ `⌘K`/`⌘B`/`⌘\` 快捷键与长按 `⌘` HUD 正常。
   - 运行 `node scripts/build-ios.mjs --skip-ui`，输出最新未签名 Universal `arm64` `.ipa`（[Pi-Remote-v2.3.0-ios-unsigned.ipa](../dist/Pi-Remote-v2.3.0-ios-unsigned.ipa)）及 SHA-256。
   - *提醒*：本机保留 `iPhone 17 Pro Max` 回归验证；**不要**删除 `PiLiveActivityExtension`，也不要把包拆分成两个 App ID。

---

## 3. 明确不做（Out of Scope，防范围蔓延）
- **不做** `UIApplicationSupportsMultipleScenes` 真多窗口（已拍板延后到 M4）。
- **不做** `Pi-Remote Pad` 独立拆包。
- **不改** `android/**` 与 `scripts/build-android.mjs`。
- **不擅自**提交或推送到 GitHub。
- **严禁**回退工作区已有未提交改动。
