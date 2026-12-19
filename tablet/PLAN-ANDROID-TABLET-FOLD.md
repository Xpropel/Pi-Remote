# 智能体 B 任务书：Pi-Remote Android 平板 / Surface Duo / 折叠屏重大升级方案

> **适用范围**：**Surface Duo / Duo 2**（物理双屏 34px / 12px 铰链、Book 双页、Tabletop 半折）、**Galaxy Z Fold / Pixel Fold**（外屏 + 柔性内屏 + 半折悬停）、**Android 紧凑/常规/大屏平板**（8"–14.6"，如 Legion Y700 / Xiaomi Pad / Pixel Tablet / Galaxy Tab S9/S10 Ultra）及 **Samsung DeX / 自由小窗**，同时保证 **Android 手机端与 Android 16 流体云零回归**（共用 Universal APK 单包）。
>
> **必读前置**：开工前先阅读 [SHARED-CONTRACT.md](./SHARED-CONTRACT.md)，严格遵守文件归属表与冻结接口。

---

## 1. 现有 Android 工程基线与真实问题清单（源码勘察结论）

| 文件 | 现状（已核实版本） | 本轮必须解决的痛点 |
| --- | --- | --- |
| [android/variables.gradle](../android/variables.gradle) | `minSdk 23` · `compileSdk 36` · `targetSdk 36` · `appcompat 1.7.0` · `core 1.15.0` · `webkit 1.12.1` | 未声明 `androidx.window:window` 与 `androidx.window:window-java` 依赖（**注意：`MainActivity` 是 Java 工程，禁止强行引入 Kotlin 协程写法，应使用 `WindowInfoTrackerCallbackAdapter`！**） |
| [android/app/build.gradle](../android/app/build.gradle) | 标准 Capacitor 7 Java Android 应用（AGP `8.7.2`） | 接入 `androidx.window:window:1.3.0` 与 `androidx.window:window-java:1.3.0`（或兼容 compileSdk 36 的稳定 1.3.x / 1.4.x） |
| [AndroidManifest.xml](../android/app/src/main/AndroidManifest.xml) | `configChanges="orientation\|keyboardHidden\|keyboard\|screenSize\|locale\|smallestScreenSize\|screenLayout\|uiMode\|navigation"` · `adjustResize` | ① 未显式声明 `android:resizeableActivity="true"`（分屏/自由窗/DeX 基石）；② **`configChanges` 缺少 `density` 与 `fontScale`！**（折叠屏外屏切内屏 DPI 变化时，缺 `density` 会直接重建 Activity 导致 WebView/WS/PTY 断开！）③ 建议补充 Surface Duo 跨屏兼容 Meta（无需强绑旧 Duo SDK，优先走 Jetpack WindowManager 通用标准） |
| [MainActivity.java](../android/app/src/main/java/com/piremote/app/MainActivity.java) | 已注册 5 个插件；`CANVAS_DARK=#111111` / `CANVAS_LIGHT=#F5F6F8`；手动对 `android.R.id.content` 施加 `systemBars` + `ime` padding 并返回 `WindowInsetsCompat.CONSUMED` | ① 未注册 `PiWindowMetricsPlugin`；② `applyInsetsToView` 未计入 `WindowInsetsCompat.Type.displayCutout()`（横屏打孔/圆角/双屏边界保护）；③ 分屏上下窗模式下须精准仅把 `ime` 底部偏移下发给被遮挡窗口，防止误推上半窗；④ `onConfigurationChanged` 未同步触发 `PiWindowMetrics` 刷新 |
| [PiLiveUpdatePlugin.java](../android/app/src/main/java/com/piremote/app/PiLiveUpdatePlugin.java) · `LiveUpdateService.java` | Android 16 流体云状态栏胶囊 + 3 节点任务卡 | 保留手机端 100% 行为不变；在平板 / DeX 大屏上通知卡片依然可用，但避免假设存在窄手机灵动胶囊布局 |
| Web 层（`ui/src/pi/PiApp.tsx`） | 仅打了 `data-pi-platform="ios"`，尚未给 Android 打标 | 需同步补齐 `data-pi-platform="android"`（与 `data-pi-form-factor` 组合），让平板/双屏样式精确生效 |

---

## 2. 系统改造方案（按阶段推进）

### 阶段 B1：Manifest、Gradle 与 `MainActivity` 折叠/大屏底座（独占 `android/`）
1. **升级依赖**（[variables.gradle](../android/variables.gradle) + [build.gradle](../android/app/build.gradle)）：
   - 新增 `androidxWindowVersion = '1.3.0'`（先在本地 Gradle 缓存/仓库确认拉取成功，无网络冲突）。
   - 添加：
     ```gradle
     implementation "androidx.window:window:$androidxWindowVersion"
     implementation "androidx.window:window-java:$androidxWindowVersion"
     ```
2. **加固 [AndroidManifest.xml](../android/app/src/main/AndroidManifest.xml)**：
   - 在 `<activity android:name=".MainActivity">` 上：
     - 显式添加 `android:resizeableActivity="true"`。
     - 将 `android:configChanges` 补全 `|density|fontScale`（关键！确保 Z Fold / Pixel Fold / Surface Duo 展开折叠跨 DPI 切换时 **Activity 零重建、WS/PTY/草稿零丢失**）。
     - 保持 `launchMode="singleTask"` 与 `windowSoftInputMode="adjustResize"`。
3. **加固 [MainActivity.java](../android/app/src/main/java/com/piremote/app/MainActivity.java)**：
   - 注册 `PiWindowMetricsPlugin.class`。
   - `applyInsetsToView` 改为合并 `systemBars()` 与 `displayCutout()` 的左右/顶部安全区（`Math.max`），防止横屏平板/折叠屏打孔屏贴边遮挡侧栏按钮。
   - 保持现有 `resetContentChildHeight` 黑边防泄漏逻辑（已在手机上验证有效！），并在 `onConfigurationChanged` 中通知 `PiWindowMetricsPlugin` 立即推送新窗口指标。

### 阶段 B2：原生 `PiWindowMetricsPlugin.java`（Jetpack WindowManager）
在 `android/app/src/main/java/com/piremote/app/` 新增 **`PiWindowMetricsPlugin.java`**（纯 Java + `WindowInfoTrackerCallbackAdapter`，零 Kotlin 依赖）：
1. **监听 `WindowLayoutInfo`**：
   - 在 `load()` / Activity `onStart` 注册 `WindowInfoTrackerCallbackAdapter.addWindowLayoutInfoListener(activity, mainExecutor, consumer)`，在 `onStop` / `handleOnDestroy` 安全移除，防内存泄漏。
2. **提取 `FoldingFeature` 并转成 CSS 逻辑像素（除以 `displayMetrics.density`）**：
   - 对每个 `DisplayFeature instanceof FoldingFeature`：
     - `bounds`: `{ x, y, width, height }`（`rect.left / density`, `rect.top / density`, `rect.width() / density`, `rect.height() / density`）
     - `isSeparating`: `feature.isSeparating()`（**Surface Duo 1/2 物理黑缝 = `true`；柔性屏平放 = `false`**）
     - `orientation`: `VERTICAL` → `"vertical"`，`HORIZONTAL` → `"horizontal"`
     - `state`: `HALF_OPENED` → `"half-opened"`，`FLAT` → `"flat"`
     - `occlusionType`: `FULL` → `"full"`，`NONE` → `"none"`
3. **设备分类与窗口模式识别**：
   - `deviceClass`：
     - 存在任何 `FoldingFeature`（或系统特性 `android.hardware.sensor.hinge_angle`）→ `"foldable"`
     - 否则 `smallestScreenWidthDp >= 600` → `"tablet"`
     - 否则 → `"phone"`
   - `windowMode`：
     - 检测 Samsung DeX（`config.semDesktopModeEnabled == 1` 反射安全判断，失败忽略）或 ChromeOS/Desktop 窗口 → `"dex"`
     - 否则若 `activity.isInMultiWindowMode()`：通过窗口尺寸与全屏 `WindowMetricsCalculator.computeMaximumWindowMetrics` 比例区分 `"split"` 与 `"freeform"`（自由小窗宽高同时显著小于最大窗口）
     - 否则 → `"full"`
4. **外接键盘与软键盘遮挡高度**：
   - `hardwareKeyboardConnected`：`config.keyboard == Configuration.KEYBOARD_QWERTY && config.hardKeyboardHidden == Configuration.HARDKEYBOARDHIDDEN_NO`。
   - `keyboardInsetBottom`：`WindowInsetsCompat.isVisible(Type.ime()) ? imeBottomPx / density : 0`。
5. **节流推送**：
   - 实现 `getMetrics()`（返回当前快照）和 `windowMetricsChange` 事件（16ms 合帧节流，内容未变不重复发包）。
   - **降级保护**：任何旧 ROM / 模拟环境抛异常时安全回退为无折痕 `flat` 快照，绝不崩溃。

### 阶段 B3：Surface Duo 双屏 Book 模式 + 折叠屏 Tabletop 悬停控台 + Android 平板三栏适配
1. **Android 端增量样式（`ui/src/pi/tablet/tablet-android.css`）**：
   - **Android 常规/大屏平板（`tablet-compact` / `tablet-regular` / `tablet-workstation`）**：
     - 对齐「毛玻璃壳层 + IDE 级内容密度」：烟熏黑曜石 `#111111` / 珠光 `#F5F6F8` + `#00A6F0` 天青蓝；注意中低端 Android WebView 适当控制 `backdrop-filter` 叠加层数（最多 2 层同时开启模糊，保障 60/120fps 滑动不掉帧！）。
     - 横屏 `>= 1180dp` 默认双栏，点击终端/Diff/文件或按 `Ctrl+\` 钉选展开三栏并持久化。
     - 通知卡片保持主对话列底部 `inline-dock`，绝不横跨三栏/铰链。
   - **Surface Duo / Duo 2 物理双屏（`data-pi-form-factor="dual-pane"`）**：
     - 利用 `--pi-fold-x` 与 `--pi-fold-w`（Duo 1 = `34px`，Duo 2 = `12px`）将布局严格切成左右两段 CSS Grid：`grid-template-columns: var(--pi-fold-x) var(--pi-fold-w) 1fr`。
     - **中间铰链列绝对留空（纯背景实色、禁止阴影/边框/文字/气泡/弹窗跨越）**。
     - 左段顶部提供紧凑分段切换：`Sessions` / `Changes` / `Files` / `Terminal`；右段常驻实时对话 + 居中悬浮输入框（单屏点击或弹窗默认落在本段中心，不骑跨黑缝！）。
   - **折叠屏 / Surface Duo 半折悬停控台（`data-pi-form-factor="tabletop"`）**：
     - 利用 `--pi-fold-y` 与 `--pi-fold-h` 切成上下两段：`grid-template-rows: var(--pi-fold-y) var(--pi-fold-h) 1fr`。
     - **上半屏（显示器）**：无干扰展示流式对话输出、思考链、活跃任务进度、工具审批详情与终端日志（自动保持底贴）。
     - **下半屏（控制台 — `TabletTabletopDock.tsx`）**：居中 Composer 输入框 + **大号触控 Shell 快捷键板**（`Esc`、`Tab`、`Ctrl`、`^C`、`↑↓←→`、`Enter`、常用 `/` 指令胶囊）+ **高辨识度审批按钮区**（`Allow` / `Deny` 大热区 ≥48dp，不用抬手点上半屏！）。
   - **Samsung DeX / 蓝牙键盘 / S Pen**：
     - DeX 窗口支持 `Ctrl+K` / `Ctrl+N` / `Ctrl+B` / `Ctrl+\` / `Ctrl+1..4` / `Ctrl+.` / `Esc` 快捷键。
     - S Pen（`pointerType === "pen"`）禁用列表整行滑动归档，避免写点误触发。
     - 返回键分层处理（升级 `resolveAndroidBackAction`）：先关浮层/命令面板 → 收起浮层右面板 → 收起平板覆盖侧栏 → 回退对话 → 退出。

### 阶段 B4：自动化测试、模拟验证与 APK 交付
1. **自动化单元测试**（新增于 `test/android-app-and-multi-server.test.mjs` 或独立测试文件并注册到 `package.json`）：
   - 断言 `variables.gradle` & `build.gradle` 已引入 `androidx.window:window` 与 `window-java`。
   - 断言 `AndroidManifest.xml` 声明 `android:resizeableActivity="true"` 且 `configChanges` 包含 `density` 和 `fontScale`。
   - 断言 `MainActivity.java` 注册 `PiWindowMetricsPlugin` 并处理 `displayCutout()`，且保留 `resetContentChildHeight`。
   - 断言 `dual-pane`（Surface Duo 34px/12px 铰链）与 `tabletop`（`half-opened` 横折）计算零跨铰链。
   - 断言 Android 16 流体云相关测试与手机端行为 0 回归。
2. **Playwright 深浅双色 + 铰链模拟截图矩阵**（`channel: "chrome"`，`data-pi-platform="android"`）：
   - `412 × 915 @2x`（Android 手机回归：零变化）
   - `540 × 720 @2x`（Surface Duo 单屏 → `compact`）
   - `1114 × 720 @2x` + 模拟 `34px` 纵向遮挡铰链（`x=540, w=34` → `dual-pane`，肉眼确认零文字/弹窗跨铰链）
   - `1184 × 836 @2x` + 模拟 `12px` 纵向遮挡铰链（Surface Duo 2 → `dual-pane`）
   - `884 × 1104 @2x` + 模拟横向 `half-opened`（`y=548, h=8` → `tabletop`，确认上半屏输出 / 下半屏控台）
   - `800 × 1280 @2x`（8" Android 平板竖屏 → `tablet-compact`）
   - `1280 × 800 @2x`（Android 平板横屏 → `tablet-workstation`，双栏默认 + 三栏钉选）
   - `1480 × 924 @2x`（Tab S Ultra / DeX 宽屏 → `tablet-workstation`）
3. **Android 构建与模拟器验证**：
   - 运行 `node scripts/build-android.mjs`（确认零 Docker、Gradle 编译通过，产出最新 `dist/Pi-Remote-v2.3.0-android-debug.apk`）。
   - 如本机装有 Android Emulator（Resizable / Pixel Fold / Medium Tablet / Surface Duo Emulator）：实测折叠展开不重建 Activity（不断 WebSocket）、分屏下半窗键盘不遮挡、半折 Tabletop 自动切换。

---

## 3. 明确不做（Out of Scope，防范围蔓延）
- **不做**独立 `Pi-Remote Pad` APK 拆包。
- **不引入** Kotlin/Compose 全量重写（保留 `MainActivity.java` + Java `WindowInfoTrackerCallbackAdapter`，最小依赖风险）。
- **不改** `ios/**`、`scripts/build-ios.mjs`、`ui/src/pi/styles/ios-chatgpt.css`。
- **不破坏** Android 16 流体云 / `LiveUpdateService` / `PiSpeechPlugin` / `PiHapticsPlugin`。
- **不擅自**提交或推送到 GitHub。
- **严禁**回退工作区已有未提交改动。
