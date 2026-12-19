# Pi-Remote Tablet & Foldable 独立工作区（规划稿）

本目录是 **Pi-Remote 平板与折叠双屏端**（iPad、iPad mini、Surface Duo、Android 折叠屏、Android 大屏平板）的专属设计与工程规划根目录，与现有 [ios/](../ios/)、[android/](../android/)、[ui/](../ui/) 平级。

> **状态**：Phase 0 规划与架构定型（尚未改动现有 `ui/`、`ios/`、`android/` 生产代码，也未影响任何构建脚本与测试）。

## 1. 产品定位

平板端既不是「放大的手机」，也不是「没有鼠标的电脑」。Pi-Remote 在平板上的定位是 **随时随地可握持、可分屏、可外接键盘的 AI 远程编码控制台**：

- **单屏小平板（iPad mini 竖屏 744pt / 8" Android 平板）**：舒适的触控主从双栏 / 抽屉布局，不再误掉入 640px 手机单列。
- **常规与大屏平板（iPad Air / Pro、Galaxy Tab、Pixel Tablet）**：**三栏工作站**（左侧可折叠设备与会话栏 · 中间对话流与毛玻璃输入框 · 右侧常驻可拖拽 Shell / Diff / 文件预览面板）。
- **双屏与折叠设备（Surface Duo / Duo 2、Galaxy Z Fold、Pixel Fold）**：**铰链感知**的双页 Book 模式（左列导航/文件/Diff，右列对话/终端，严禁文字与气泡跨越物理缝隙）和半折 **Tabletop 控制台模式**（上半屏实时输出监控，下半屏输入框 + 大号 Shell 触控键区）。
- **多任务自由窗口（iPadOS Split View / Slide Over / Stage Manager、Android Multi-Window / DeX）**：从 320pt 滑移小窗连续拖拽到 1366pt+ 全屏，**状态零丢失**（草稿、滚动位置、当前会话、已打开文件/终端、未提交审批弹窗全部保留）。

## 2. 现有代码现状摘要（规划基线）

| 层面 | 当前状态 | 主要痛点 |
| --- | --- | --- |
| 布局断点（[breakpoints.ts](../ui/src/shell/breakpoints.ts)） | `<= 767` 走 `PhoneApp`，`>= 768` 走 `DesktopApp`（`768–1023` 为窄轨 `56px` + 浮层侧栏） | iPad mini 竖屏（`744pt`）落入手机壳；`usePiDevice.ts:7` 与 `PiApp.tsx:24` 注释仍残留 `1024px` |
| 折叠/双屏感知 | 无 `FoldingFeature` / `viewport-segments` / 铰链避让 | Surface Duo 双屏跨越会被物理缝隙劈开对话气泡与弹窗 |
| iOS 原生工程（[Info.plist](../ios/App/App/Info.plist) · `project.pbxproj`） | `TARGETED_DEVICE_FAMILY = "1,2"`，支持 iPad 4 方向旋转与 `76x76` / `83.5x83.5` 图标 | 缺少 iPad 专属 `form-factor` 标识、键盘快捷键 HUD、指针悬停与 Apple Pencil 交互规划 |
| Android 原生工程（[AndroidManifest.xml](../android/app/src/main/AndroidManifest.xml)） | `configChanges` 防止折叠/旋转重建 Activity，`adjustResize` | 缺少 Jetpack WindowManager 上报铰链与折叠姿势（flat / half-opened）、大屏触控板与手写笔适配 |
| 视觉皮肤（[ios-chatgpt.css](../ui/src/pi/styles/ios-chatgpt.css)） | 按 `:root[data-pi-platform="ios"]` 生效，未区分手机与平板 | 若直接在 iPad 上复用手机版圆角与浮栏边距，会出现过度拉伸 |
| 通知栏策略 | 移动端已移除顶部浮动通知条，改为对话内联 `inline-dock` / 底部锚定 | 平板端沿用同一原则：通知留在对话列底部上方，严禁顶部丑条与跨铰链悬浮 |

## 3. 文档导航

| 文档 | 内容 |
| --- | --- |
| [SHARED-CONTRACT.md](./SHARED-CONTRACT.md) | **双端冻结契约与双智能体零冲突分工矩阵**（两个智能体均先读这一份） |
| [PLAN-IOS-IPAD.md](./PLAN-IOS-IPAD.md) | **智能体 A 独立任务书**：iOS / iPad / iPad mini / Split View / Stage Manager 重大升级方案 |
| [PLAN-ANDROID-TABLET-FOLD.md](./PLAN-ANDROID-TABLET-FOLD.md) | **智能体 B 独立任务书**：Android 平板 / Surface Duo / 折叠屏 / DeX 重大升级方案 |
| [DEVICE-MATRIX.md](./DEVICE-MATRIX.md) | 全设备尺寸、比例、窗口模式、折叠形态、铰链参数与外设矩阵 |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | 6 档形态状态机、双屏/铰链布局引擎、单仓复用 vs 原生扩展边界、与现有测试兼容方案 |
| [DESIGN-SYSTEM.md](./DESIGN-SYSTEM.md) | 平板端烟熏黑曜石 / 珠光毛玻璃大屏规范、触控/指针/键盘/手写笔交互与多窗口规则 |
| [NATIVE-BRIDGE-SPEC.md](./NATIVE-BRIDGE-SPEC.md) | iPadOS 与 Android/Foldable 原生桥契约（窗口形态、物理铰链、多窗口、软键盘与快捷键） |
| [ROADMAP.md](./ROADMAP.md) | M0–M4 实施里程碑、QA 验收矩阵、风险与回滚策略、已拍板决策记录 |

## 4. 关键工程原则

1. **单一 UI 源码复用，零整套分叉**：继续共享 `ui/src/pi/`、`relay`、`crypto`、E2EE、`i18n` 与 `protocol/v4.json`，仅新增 `ui/src/pi/tablet/`（或独立形态层）与原生 `WindowMetrics` 插件，避免形成维护灾难。
2. **形态由「窗口几何 + 折叠段 + 输入方式」驱动，而非 UA 嗅探**：iPad Pro 打开 320pt Slide Over 时自动进入紧凑单列；Surface Duo 跨越双屏时由 `viewport-segments` / `FoldingFeature` 驱动避让。
3. **不破坏既有约束**：严格保留 6 语言同步（英文源文案）、TSX 零字面色值（`test/pi-structure.test.mjs`）、`ui/src/pi/mobile/*` 自包含约束与现有桌面/手机回归测试（`test/pi-s2-tablet-r5.test.mjs`、`test/pi-s2-tablet-r6.test.mjs`）。
4. **独立发布节奏与验证通道**：平板端通过 `data-pi-form-factor` 与独立构建/验收矩阵演进，不阻塞现有 iOS 手机端或 Android 手机端发版。
