# 平板与折叠双屏端实施路线图与验收计划

## 1. 分阶段里程碑（M0 – M4）

| 阶段 | 核心交付 | 预计工作范围 | 关键验收门禁 |
| --- | --- | --- | --- |
| **M0 · 规划定型（已完成）** | 创建 `tablet/` 目录与 5 份架构/矩阵/设计/原生桥/路线图文档 | 文档与契约对齐 | 不影响现有构建、`check:js`、`check:tests` 与任何回归测试 |
| **M1 · 形态层与 Web/PWA 适配（最快出效果）** | 新增 `ui/src/pi/tablet/formFactor.ts`、`useFormFactor.ts`、`tablet.css`；修复 iPad mini `744pt` 落入手机壳；收窄 `ios-chatgpt.css` 手机限定符；更新 `usePiDevice.ts`/`PiApp.tsx` 过期注释；增加 `test/pi-tablet-form-factor.test.mjs` | 纯前端（零原生依赖） | Playwright 全矩阵渲染（744 / 820 / 834 / 1024 / 1180 / 1376 / 1480px 深浅双色）无溢出、无撕裂 |
| **M2 · 三栏工作站外壳与键盘快捷键** | 实现 `TabletShell.tsx`、`TabletRail.tsx`、`TabletSplitPane.tsx`、`TabletCommandHud.tsx`；侧栏/右面板比例拖拽持久化；外接键盘全套快捷键；双栏 Diff 对比视图 | `ui/src/pi/tablet/` + `PiApp.tsx` 路由接入 | Stage Manager 自由拖拽 `320 ↔ 1376px` 状态零丢失（草稿、滚动、xterm PTY、审批弹窗存活）；全部 44pt 热区检查通过 |
| **M3 · 双屏与折叠原生桥（Surface Duo & Android 折叠屏）** | 实现 `PiWindowMetricsPlugin.swift`、`PiWindowMetricsPlugin.java`（Jetpack WindowManager）；实现 Book 双屏左右段布局与 `TabletTabletopDock.tsx` 半折桌面控制台；接入 Web `viewport-segments` 兜底 | `ios/` + `android/` + `ui/src/platform/windowMetrics.ts` | Surface Duo 模拟器（跨屏 1114×720 / 34px 缝隙）零内容跨铰链；Z Fold 模拟器半折 Tabletop 上下分区正确；iPadOS Split View 键盘重叠计算准确 |
| **M4 · 大屏生产力增强与独立发布验收** | 评估 iPadOS 多窗口（`UIApplicationSupportsMultipleScenes`，双窗分看不同电脑）；Apple Pencil / S Pen 悬停预览与代码行标注；Android DeX 桌面窗口快捷键；独立平板截图基线与 CI 校验 | 增强特性 | 真机/模拟器全链路回归 + `npm run build:ios` / `build:android` 验证 |

## 2. QA 自动化验证矩阵（建议 Playwright 脚本）

在 M1–M3 阶段补齐 `tablet/` 对应的自动化截图检查，固定覆盖以下视口（深/浅双色）：

1. `390 × 844`（回归确认：手机端不受任何影响）
2. `744 × 1133`（iPad mini 竖屏 → `tablet-compact`）
3. `820 × 1180`（iPad Air 竖屏 → `tablet-compact`）
4. `1180 × 820`（iPad Air 横屏 → `tablet-workstation` 三栏）
5. `1376 × 1032`（iPad Pro 13" 横屏 → `tablet-workstation` 宽屏三栏）
6. `1114 × 720` + 模拟 `34px` 纵向遮挡铰链（Surface Duo Book 双屏 → `dual-pane`）
7. `884 × 1104` + 模拟横向 `HALF_OPENED`（Foldable Tabletop → `tabletop`）
8. `320 × 820`（iPadOS Slide Over 窄窗 → `compact` 回退）

## 3. 主要风险与缓解措施

| 风险 | 影响 | 缓解策略 |
| --- | --- | --- |
| 窗口缩放/折叠导致 `xterm` 黑屏或尺寸错位 | 高 | 绝不卸载重挂载终端实例；监听 `ResizeObserver` 合帧触发 `fit()` |
| iPadOS 26 顶部窗口三点控件遮挡会话标题 | 中 | 顶栏标题避让居中安全区或左对齐并留出系统控件空间 |
| 分屏下 `visualViewport` / 键盘高度误算 | 高 | 原生 `PiWindowMetrics` 改用窗口坐标系交集计算，仅压缩当前分屏窗口 |
| `ios-chatgpt.css` 手机圆角规则污染 iPad | 中 | 强制以 `[data-pi-form-factor="compact"]` 限定手机圆角/悬浮边距 |
| 误改 `PI_LAYOUT_BREAKPOINT = 768` 冲毁旧测试 | 中 | 保留 `breakpoints.ts` 原导出语义不变，独立新增 `formFactor.ts` 调度新壳 |
| 现有 iOS 手机端进度受影响 | 高 | 平板增强外壳支持开关/灰度，不阻塞手机端 IPA/APK 打包发布 |

## 4. 已拍板的 4 项关键决策（已冻结至 [SHARED-CONTRACT.md](./SHARED-CONTRACT.md)）

1. **打包形态**：与现有 `Pi-Remote` 共用 **Universal 单包**（一个 `.ipa` / `.apk` 自动适配手机、平板和折叠屏，避免免费 Apple ID 3 App ID 限额爆满，且天然契合折叠屏/Slide Over 同机形态切换）。
2. **横屏大平板（`>= 1180px`）默认布局**：**默认双栏**（左侧可收起设备/会话栏 + 居中宽舒对话列），右栏（Shell / Changes / Files）按需钉选展开为**三栏**并持久化偏好（例外：Surface Duo `dual-pane` 物理双屏直接左工具/导航 + 右对话）。
3. **iPadOS 多窗口**：**延后至 M4**（本轮先做好单窗口尺寸自适应与 `UIScene` 兼容，待 `useRelay()` / `localStorage` 多窗口状态隔离完成后再开启 `UIApplicationSupportsMultipleScenes`）。
4. **视觉风格取向**：**「毛玻璃壳层 + IDE 级内容密度」**融合（外壳/侧栏/悬浮输入框/弹窗/设置页沿用 ChatGPT iOS 26 烟熏黑曜石 / 珠光毛玻璃 + 天青蓝；代码/双栏 Diff/终端 Shell 维持克制高可读密度）。

## 5. 双智能体并行派发入口

- **智能体 A（iOS / iPadOS / iPad mini）**：直接交给 [PLAN-IOS-IPAD.md](./PLAN-IOS-IPAD.md) + [SHARED-CONTRACT.md](./SHARED-CONTRACT.md)
- **智能体 B（Android 平板 / Surface Duo / 折叠屏）**：直接交给 [PLAN-ANDROID-TABLET-FOLD.md](./PLAN-ANDROID-TABLET-FOLD.md) + [SHARED-CONTRACT.md](./SHARED-CONTRACT.md)
