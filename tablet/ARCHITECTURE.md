# 平板与折叠双屏端技术架构方案

## 1. 核心架构选择：单仓多形态外壳（而非另起 React/RN 代码库）

- **推荐方案**：**复用 `ui/src/pi/` 现有业务层（`useRelay`、`transcript`、`crypto`、`settings`、`i18n`、`composer`）**，新增轻量的 **形态判定层 + 平板外壳层 + 原生窗口桥**。
- **为什么不新开 Flutter / SwiftUI / Compose 全量重写？**
  - 本项目已包含 E2EE 会话密钥、PTY Shell、IndexedDB 身份、20+ `settings_set` 写桥、6 语言词库与 212 个契约测试。重写会带来双倍 Bug 与协议漂移。
  - iOS（Capacitor 7）与 Android（Capacitor 7）均已天然支持 iPad (`TARGETED_DEVICE_FAMILY = "1,2"`) 与大屏/折叠屏 Activity 免重建。

### 目标模块布局（实施阶段创建，当前仅规划）

```text
ui/src/pi/
├── tablet/                       # [新增] 平板与折叠双屏专属 UI 壳与样式（不破坏 mobile/）
│   ├── formFactor.ts             # 5 档形态与铰链纯函数（可用 node --test 直接单测）
│   ├── useFormFactor.ts          # 订阅 resize + viewport-segments + 原生 FoldingFeature
│   ├── TabletShell.tsx           # 统一外壳：三栏 / 双栏 / Book 双屏 / Tabletop 半折
│   ├── TabletRail.tsx            # 触控友好侧栏窄轨（64px，>=44px 点击热区，设备切换 + 快捷入口）
│   ├── TabletSplitPane.tsx       # 可拖拽分栏 + 铰链安全区分割器（支持持久化比例）
│   ├── TabletTabletopDock.tsx    # 半折桌面控制台底部区（Composer + Shell 触控键盘 + 审批条）
│   ├── TabletCommandHud.tsx      # 外接键盘快捷键速查 HUD（长按 ⌘ / ? 触发）
│   └── tablet.css                # 仅在 [data-pi-form-factor^="tablet"|"dual"|"tabletop"] 下生效
└── platform/
    └── windowMetrics.ts          # [新增] 统一消费原生 WindowMetrics / FoldingFeature / 指针能力
```

原生工程增量（保持与手机端共用同一安装包，也可按需输出独立 `tablet` 风味/配置）：

- `ios/App/App/PiWindowMetricsPlugin.swift`：上报 iPadOS sizeClass、Split View / Slide Over / Stage Manager 状态、外接键盘存在状态、键盘覆盖高度。
- `android/app/src/main/java/com/piremote/app/PiWindowMetricsPlugin.java`：集成 `androidx.window:window` (`WindowInfoTracker`)，上报 `FoldingFeature`（bounds、orientation、state、occlusionType、isSeparating）与 DeX / 多窗口状态。

## 2. 六档形态状态机（解决 744pt iPad mini 与折叠双屏断档）

替代当前「`<=767` 手机 / `>=768` 桌面」的粗暴二分，定义纯函数 `resolveFormFactor(input)`：

| 形态值（`data-pi-form-factor`） | 触发条件 | 布局形态 | 对应组件策略 |
| --- | --- | --- | --- |
| `compact` | `width < 700` 且无分隔铰链（不含 Surface Duo 双屏） | 单列导航 + 对话推页 | 直接复用 `PhoneApp` |
| `tablet-compact` | `700 <= width < 1024`（**纳入 iPad mini 744pt**、竖屏 iPad 820/834pt、8" Android 平板） | 64px 窄轨 + 浮层侧栏抽屉 + 右侧滑出 Inspector Sheet（≤50% 宽） | `TabletShell` 紧凑双层 |
| `tablet-regular` | `1024 <= width < 1180` | 可折叠侧栏（260px）+ 对话主列 + 右侧抽屉/可钉选面板 | `TabletShell` 双栏+按需三栏 |
| `tablet-workstation` | `width >= 1180`（横屏 iPad Air/Pro、Android 大平板、DeX） | 常驻可拖拽三栏（侧栏 `240–320px` · 对话 `flex-1` · 右面板 `320–560px`） | `TabletShell` 三栏工作站 |
| `dual-pane` | 检测到 `isSeparating === true` 且为纵向折痕（Book 模式，如 Surface Duo / Duo 2） | 左段 = 会话列表 / 文件树 / Diff，右段 = 对话 / 终端；**中间铰链区绝对留空** | `TabletShell` 双段分屏 |
| `tabletop` | 检测到 `state === HALF_OPENED` 且折痕为水平方向（折叠屏半折桌面放置） | 上段 = 对话输出 / 状态监控 / 审批预览，下段 = Composer + Shell 按键板 + 审批操作 | `TabletShell` 上下控台 |

> **迟滞防抖（Hysteresis）**：在 Stage Manager / Android 自由窗口拖拽边缘时，增加 `±16px` 迟滞带与 `requestAnimationFrame` 合帧，避免窗口停在 `1024px` 附近时来回闪烁切换外壳。

> **状态零丢失（Critical）**：切换 `compact <-> tablet-compact <-> tablet-workstation <-> dual-pane <-> tabletop` 时，**严禁销毁并重建 `useRelay()`、草稿、审批状态、图片附件或活跃 `xterm` PTY 会话**。采用 React 稳定的顶级 Key + `ResizeObserver` 触发 xterm `fit()` + Portal/CSS Grid 槽位重排。

## 3. 与现有代码的兼容策略（渐进迁移）

| 现有模块/测试 | 兼容方式 |
| --- | --- |
| `ui/src/shell/breakpoints.ts` | 保持 `PI_LAYOUT_BREAKPOINT = 768` 与现有 `isDesktop()` 导出语义不变，新增 `TABLET_COMPACT_MIN = 700` 与 `isTabletFormFactor()`，避免一次性冲毁几十个旧测试 |
| `test/pi-s2-tablet-r5.test.mjs` / `r6.test.mjs` | 保留桌面端浏览器 `768–1023` 窄轨浮层逻辑和 `PiDesktopShell` 契约，平板 App / 启用新形态开关时走 `TabletShell` |
| `ui/src/pi/styles/ios-chatgpt.css` | 后续迁移时将手机专属胶囊/浮栏规则收窄为 `:root[data-pi-platform="ios"][data-pi-form-factor="compact"]`，让平板端加载专属 `tablet.css` |
| `ui/src/pi/hooks/usePiDevice.ts` & `PiApp.tsx` | 顺手修复过期注释（`1024px` → 实际断点说明） |
| 桌面 Web 与手机原生 App | 完全零影响；可通过构建环境变量或偏好设置（如 `平板增强布局` 开关）先灰度验收，稳定后默认开启 |

## 4. 三栏工作站的数据与分栏状态

在 `ui/src/pi/model/prefs.ts`（同步与本地偏好）中新增平板专用轻状态（不污染桌面/手机偏好）：

- `tabletSidebarWidth`（默认 `268`，范围 `220..360`）
- `tabletPaneWidth`（默认 `420`，范围 `320..640`）
- `tabletPanePinned`（boolean，`tablet-workstation` 下首次默认 `false`，即默认双栏，按需钉选展开为三栏并持久化；竖屏自动回落浮层）
- `tabletDualLeftMode`: `"sessions" | "files" | "changes" | "terminal"`（Book 双屏模式下左屏内容切换）

## 5. 通知栏与状态提示统一继承原则

- **延续移动端已确定的「零顶部丑陋通知条」原则**：所有错误、警告、提示卡片一律内联显示在**对话列 `dock` 输入框上方**（`inline-dock`）或当前焦点窗格底部，严禁横跨双屏/三栏顶部悬浮，更不允许压在物理铰链上。
- `auto_retry` 维持极简灰度单行英文（`Retrying (2/3)…` + 纯图标停止按钮）。
