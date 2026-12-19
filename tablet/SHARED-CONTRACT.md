# 双端共享冻结契约 & 双智能体并行分工矩阵

本文件用于**拆分并行开发**：当你把 **iOS / iPadOS 改造** 与 **Android 平板 / Surface Duo / 折叠屏改造** 交给两个独立智能体时，双方必须共同遵守以下契约与文件写入边界，避免合并冲突或协议漂移。

## 1. 已拍板的 4 项产品与架构决策

| 决策项 | 结论（双端冻结） |
| --- | --- |
| **打包形态** | **Universal 单包**（一个 `.ipa` / `.apk` 同时服务手机、平板、折叠屏），严禁拆包 |
| **横屏大平板（`>= 1180px`）默认布局** | **默认双栏**（左侧可收起设备/会话栏 + 居中宽舒对话列）；右栏（Shell / Changes / Files）按需钉选展开为**三栏**并持久化偏好（例外：Surface Duo `dual-pane` 物理双屏直接左导航/工具 + 右对话） |
| **iPadOS 多窗口（Multiple Scenes）** | **延后至 M4**（本轮先做稳单窗口自适应与 `UIScene` 准备，不开启 `UIApplicationSupportsMultipleScenes`） |
| **视觉风格** | **「毛玻璃壳层 + IDE 级内容密度」**融合（外壳/侧栏/悬浮输入框/弹窗/设置页沿用烟熏黑曜石 `#111111` 与珠光 `#F5F6F8` 毛玻璃 + `#00A6F0` 天青蓝；代码/双栏 Diff/终端 Shell/工具流维持克制高密度） |

## 2. 双智能体文件写入归属表（严格零冲突）

| 目录 / 文件 | 归属方 | 规则 |
| --- | --- | --- |
| `ios/**` | **智能体 A（iOS / iPadOS）** | 独占写入 |
| `scripts/build-ios.mjs` | **智能体 A（iOS / iPadOS）** | 独占写入 |
| `ui/src/pi/styles/ios-chatgpt.css` | **智能体 A（iOS / iPadOS）** | 独占写入（必须将手机胶囊规则收敛到 `[data-pi-form-factor="compact"]`） |
| `ui/src/pi/tablet/tablet-ios.css` | **智能体 A（iOS / iPadOS）** | 独占写入（可选 iPad 增量样式） |
| `test/ios-app-and-pwa.test.mjs` | **智能体 A（iOS / iPadOS）** | 独占写入 |
| `android/**` | **智能体 B（Android 平板/折叠）** | 独占写入 |
| `scripts/build-android.mjs` | **智能体 B（Android 平板/折叠）** | 独占写入 |
| `ui/src/pi/styles/android-tablet.css`（或 `tablet-android.css`） | **智能体 B（Android 平板/折叠）** | 独占写入（可选 Android/Foldable 增量样式） |
| `test/android-app-and-multi-server.test.mjs` | **智能体 B（Android 平板/折叠）** | 独占写入 |
| `ui/src/pi/tablet/formFactor.ts` · `useFormFactor.ts` · `TabletShell.tsx` · `TabletRail.tsx` · `TabletSplitPane.tsx` · `TabletTabletopDock.tsx` · `TabletCommandHud.tsx` · `tablet.css` · `ui/src/platform/windowMetrics.ts` | **先合入共享底座（Phase 1）** | 建议由先开工的一方（或单独的前置任务）按下方冻结接口一次落地，另一方只消费、不重写；如必须并行，按文件级细分认领（例如 A 写 `TabletCommandHud.tsx` / `ios` 路径，B 写 `TabletTabletopDock.tsx` / `dual-pane` 路径） |
| `ui/src/pi/PiApp.tsx` · `ui/src/shell/breakpoints.ts` · `ui/src/pi/model/prefs.ts` · `package.json` · `ui/src/i18n/*` | **共享核心文件** | 仅允许最小增量修改；两个智能体**不要同时改同一行**，改前先 `git status` / `git diff` 核对；新文案必须用英文源键并同步 5 套译表（`zh-CN` / `ja` / `ko` / `es` / `fr`） |

> **关键提醒**：仓库当前可能存在其他并发会话的未提交修改，**严禁 `git reset` / `git checkout --` / 擅自提交或推送 GitHub**。

## 3. 冻结接口：`PiWindowMetrics` 原生插件与 DOM 属性

### 3.1 Capacitor 插件名与事件（iOS & Android 必须完全一致）
- 插件注册名：**`PiWindowMetrics`**（Swift 与 Java 都注册此精确名称）
- 方法：**`getMetrics(): Promise<WindowMetricsSnapshot>`**
- 事件：**`windowMetricsChange`**（Payload 同 `WindowMetricsSnapshot`，节流 `<= 60Hz`）

```ts
export type WindowPosture = "flat" | "half-opened"
export type FoldOrientation = "vertical" | "horizontal"
export type WindowOcclusion = "none" | "full"
export type WindowMode = "full" | "split" | "slide-over" | "stage-manager" | "freeform" | "dex"
export type FormFactor =
  | "compact"
  | "tablet-compact"
  | "tablet-regular"
  | "tablet-workstation"
  | "dual-pane"
  | "tabletop"

export interface FoldSegmentRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FoldingFeatureInfo {
  bounds: FoldSegmentRect
  isSeparating: boolean
  orientation: FoldOrientation
  state: WindowPosture
  occlusionType: WindowOcclusion
}

export interface WindowMetricsSnapshot {
  platform: "ios" | "android" | "web"
  deviceClass: "phone" | "tablet" | "foldable" | "desktop"
  width: number
  height: number
  windowMode: WindowMode
  foldingFeatures: FoldingFeatureInfo[]
  hardwareKeyboardConnected: boolean
  keyboardInsetBottom: number
}
```

### 3.2 根节点 HTML 属性（供 CSS 与测试统一读取）
在 `document.documentElement` 上统一写入：
- `data-pi-platform="ios" | "android" | "web"`（已有 `ios`，本轮 Android 同步补齐 `"android"`）
- `data-pi-form-factor="compact" | "tablet-compact" | "tablet-regular" | "tablet-workstation" | "dual-pane" | "tabletop"`
- `data-pi-window-mode="full" | "split" | "slide-over" | "stage-manager" | "freeform" | "dex"`
- `data-pi-hw-keyboard="true" | "false"`
- CSS 变量（由 `useFormFactor.ts` 统一写入 `:root`）：
  - `--pi-fold-x`、`--pi-fold-y`、`--pi-fold-w`、`--pi-fold-h`（无折痕时均为 `0px`）
  - `--pi-kb-inset`（当前分屏窗口真正被软键盘遮挡的底部高度，CSS `px`）

### 3.3 形态判定冻结规则（`resolveFormFactor`）
1. 若 `foldingFeatures[0]?.isSeparating === true`：
   - `orientation === "horizontal" && state === "half-opened"` → **`tabletop`**
   - `orientation === "vertical"` → **`dual-pane`**
2. 否则按逻辑宽度（含 `±16px` 迟滞带，防 Stage Manager / 自由窗拖拽边缘闪烁）：
   - `< 700` → **`compact`**
   - `700 – 1023` → **`tablet-compact`**（含 **iPad mini 744pt**、竖屏 iPad 820/834pt、8" Android 平板）
   - `1024 – 1179` → **`tablet-regular`**
   - `>= 1180` → **`tablet-workstation`**（默认双栏，右栏可钉选三栏并持久化）

## 4. 共同红线与交付检查

- **零状态丢失**：形态切换或旋转/折叠/分屏拖拽期间，严禁销毁重建 `useRelay()`、草稿、审批弹窗或活跃 `xterm` 实例。
- **零顶部丑陋通知条**：所有错误/警告/提示保持在主对话列 `inline-dock` 输入框上方或当前窗格底部，严禁横跨多栏/铰链悬浮在顶部。
- **零字面色值**：`.tsx` 中严禁出现 literal hex/rgb（遵守 `test/pi-structure.test.mjs`）。
- **English-first i18n**：新增文案全部使用英文源键并用 `t()`/`tpl`，同步更新 `zh-CN` / `ja` / `ko` / `es` / `fr` 5 套词表。
- **全量校验门禁**：`(cd ui && npx tsc -b --noEmit) && npm run check:js && npm run check:tests` 全部 0 报错；新增测试文件必须注册到根 `package.json` 的 `scripts.test` 中。
