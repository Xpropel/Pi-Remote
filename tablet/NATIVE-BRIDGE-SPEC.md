# 平板与折叠双屏原生桥契约（`PiWindowMetrics`）

为 Web 层（`ui/src/platform/windowMetrics.ts`）提供跨平台一致的窗口几何、铰链遮挡与外设输入信息，使 iPadOS、Surface Duo 与 Android 折叠屏/平板无需写平台判断散落于各组件中。

## 1. 统一 TypeScript 数据结构

```ts
export type WindowPosture = "flat" | "half-opened"
export type FoldOrientation = "vertical" | "horizontal"
export type WindowOcclusion = "none" | "full"

export interface FoldSegmentRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FoldingFeatureInfo {
  /** 物理铰链或折痕在 CSS 逻辑像素下的矩形区域 */
  bounds: FoldSegmentRect
  /** 是否真正把屏幕切成两个独立交互平面（Surface Duo = true；部分柔性内屏平放时 = false） */
  isSeparating: boolean
  orientation: FoldOrientation
  state: WindowPosture
  occlusionType: WindowOcclusion
}

export interface WindowMetricsSnapshot {
  platform: "ios" | "android" | "web"
  /** 是否原生识别为平板/折叠家族设备（仅作初始建议，布局以窗口宽度与折叠段为准） */
  deviceClass: "phone" | "tablet" | "foldable" | "desktop"
  /** 当前 App 窗口 CSS 逻辑宽高（含分屏/Slide Over/Stage Manager/DeX） */
  width: number
  height: number
  /** iPadOS: "full" | "split" | "slide-over" | "stage-manager"；Android: "full" | "split" | "freeform" | "dex" */
  windowMode: "full" | "split" | "slide-over" | "stage-manager" | "freeform" | "dex"
  /** 存在物理铰链/折痕时非空（当前单折设备取第一项，保留数组为三折屏预留） */
  foldingFeatures: FoldingFeatureInfo[]
  /** 是否检测到外接物理键盘 */
  hardwareKeyboardConnected: boolean
  /** 软键盘当前实际遮挡本窗口底部的高度（CSS px，分屏时仅计入遮挡本窗口部分） */
  keyboardInsetBottom: number
}
```

## 2. 三端采集来源

### 2.1 Web / PWA 兜底（零原生依赖）
- 窗口尺寸：`window.innerWidth` / `window.innerHeight` + `ResizeObserver`。
- 双屏铰链：标准 CSS Viewport Segments API（Edge / Chromium 支持 Surface Duo）：
  - `window.visualViewport?.segments` / `window.getWindowSegments?.()`
  - CSS 媒体查询 `@media (horizontal-viewport-segments: 2)` / `(vertical-viewport-segments: 2)`
  - CSS 环境变量：`env(viewport-segment-width 0 0)`、`env(viewport-segment-left 1 0)` 等。
- 输入设备：`matchMedia("(any-pointer: fine)")`、`matchMedia("(hover: hover)")`。

### 2.2 Android 原生插件（`PiWindowMetricsPlugin.java`）
- 引入依赖：`androidx.window:window:1.3.x`（零破坏兼容手机端与 Android 16 流体云）。
- 通过 `WindowInfoTracker.getOrCreate(activity).windowLayoutInfo(activity)` 持续监听 `WindowLayoutInfo`：
  - 将 `FoldingFeature` 的物理像素坐标除以 `displayMetrics.density` 转为 CSS 逻辑 px。
  - 上报 `state` (`FLAT` / `HALF_OPENED`)、`orientation` (`VERTICAL` / `HORIZONTAL`)、`isSeparating`、`occlusionType` (`NONE` / `FULL`)。
  - 兼容 Surface Duo 1/2（双屏 `occlusionType = FULL`，`isSeparating = true`）与 Galaxy Z Fold / Pixel Fold（柔性折痕）。
- 窗口模式识别：`activity.isInMultiWindowMode()` + `configuration.keyboard == KEYBOARD_QWERTY` + `UiModeManager` / DeX 检测。
- `WindowInsetsCompat.Type.ime()` 精确上报软键盘遮挡高度，避免分屏下半窗键盘异常上推上半窗。
- 关键要求：`AndroidManifest.xml` 中保持 `android:resizeableActivity="true"` 与现有 `configChanges`，折叠展开绝不重建 Activity。

### 2.3 iPadOS 原生插件（`PiWindowMetricsPlugin.swift`）
- 读取 `UIApplication` 当前 `UIWindowScene` 几何：
  - 判断 `traitCollection.userInterfaceIdiom == .pad`。
  - 通过 `window.bounds` vs `screen.bounds` 组合推断 `full` / `split` / `slide-over` / `stage-manager`。
  - 监听 `GCKeyboard.didConnectNotification` / `didDisconnectNotification` 上报 `hardwareKeyboardConnected`。
  - 监听 `UIResponder.keyboardWillChangeFrameNotification` 并以 `window.convert(kbFrame, from: nil)` 计算**与当前分屏窗口真正重叠的底部高度**（修复 Split View / Stage Manager 下误算整个屏幕键盘高度的问题）。
- `Info.plist` 检查项：
  - 确认未设置 `UIRequiresFullScreen = true`（确保支持 Split View、Slide Over 与 Stage Manager）。
  - 后续如启用 iPadOS 多窗口（同时开两个 Pi-Remote 窗口看不同设备），可在 `UIApplicationSceneManifest` 中评估 `UIApplicationSupportsMultipleScenes = true`。

## 3. 插件事件与降级契约

- 方法：`getMetrics(): Promise<WindowMetricsSnapshot>`
- 事件：`windowMetricsChange`（窗口大小、折叠姿势、外接键盘连接、软键盘高度变化时节流 `<= 60Hz` 推送）
- 降级：插件不存在（旧安装包 / Safari PWA）时自动无缝回退到 **Web Viewport Segments + `matchMedia`** 路径，零异常抛出。
