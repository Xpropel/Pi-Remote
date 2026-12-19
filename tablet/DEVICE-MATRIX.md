# 设备尺寸、折叠形态与输入外设矩阵

所有尺寸均为 **CSS 逻辑像素（pt / dp）**，用作 Playwright 自动化截图验收与布局断点设计的唯一基准。

## 1. 目标设备全景表

| 设备类别 | 代表机型 | 竖屏 / 折叠单屏 | 横屏 / 展开全屏 | 特殊形态 / 铰链参数 | 建议默认形态档位 |
| --- | --- | --- | --- | --- | --- |
| **Compact iPad** | iPad mini (6th/7th) | `744 × 1133` | `1133 × 744` | 现状 `744 < 768` 误掉手机壳 | 竖屏 `tablet-compact` · 横屏 `tablet-regular` |
| **Standard iPad** | iPad 10th/11th / Air 11" | `820 × 1180` | `1180 × 820` | 支持 Split View / Slide Over | 竖屏 `tablet-compact` · 横屏 `tablet-regular` |
| **Pro 11" iPad** | iPad Pro 11" (M4) | `834 × 1210` | `1210 × 834` | ProMotion 120Hz、Magic Keyboard、Pencil Pro | 竖屏 `tablet-compact` · 横屏 `tablet-workstation` |
| **Pro 13" iPad** | iPad Pro 13" (M4) | `1032 × 1376` | `1376 × 1032` | Stage Manager 默认大画布、三栏宽裕 | 竖屏 `tablet-regular` · 横屏 `tablet-workstation` |
| **双屏手机/平板** | Surface Duo | 单屏 `540 × 720` | 跨屏 `1114 × 720` | 物理铰链宽 **34px**（`540 \| 34 \| 540`），竖跨为 `720 × 1114` | 单屏 `compact` · 双屏 `dual-pane` / `tabletop` |
| **双屏手机/平板** | Surface Duo 2 | 单屏 `586 × 836` | 跨屏 `1184 × 836` | 物理铰链宽 **12px**（`586 \| 12 \| 586`） | 单屏 `compact` · 双屏 `dual-pane` / `tabletop` |
| **Android 大折叠** | Galaxy Z Fold 6 / Pixel Fold | 外屏 `~374–412 × 900+` | 内屏 `~768–884 × 900–1104` | 柔性折痕（无黑缝但有半折 `HALF_OPENED` 姿势） | 外屏 `compact` · 内屏 `tablet-compact` / `tabletop` |
| **Android 紧凑平板** | Lenovo Legion Y700 / 8" Tab | `800 × 1280` | `1280 × 800` | 手持阅读与竖屏编码监控高频场景 | 竖屏 `tablet-compact` · 横屏 `tablet-workstation` |
| **Android 常规平板** | Xiaomi Pad 6/7 / Pixel Tablet | `800–900 × 1280–1440` | `1280–1440 × 800–900` | 常见 16:10 / 3:2 比例 | 竖屏 `tablet-compact` · 横屏 `tablet-workstation` |
| **Android 旗舰大平板** | Galaxy Tab S9/S10 Ultra (14.6") | `924 × 1480` | `1480 × 924` | 支持 Samsung DeX 自由窗口与 S Pen | 竖屏 `tablet-compact` · 横屏 `tablet-workstation` |

## 2. 多任务与自由窗口尺寸档位

| 系统能力 | 典型窗口宽度 | 目标布局行为 | 关键约束 |
| --- | --- | --- | --- |
| **iPadOS Slide Over** | `320 – 375pt` | `compact`（单列，沿用 `PhoneApp` 交互） | 必须保留草稿/房间/滚动位置 |
| **iPadOS Split View (1/3)** | `375 – 440pt` | `compact` | 禁止出现横向滚动条 |
| **iPadOS Split View (1/2)** | `507 – 688pt` | `compact`（`>= 600` 可启用紧凑侧栏抽屉） | 对话列宽 `<= 640px` 居中 |
| **iPadOS Split View (2/3)** | `688 – 915pt` | `tablet-compact`（56px 窄轨 + 覆盖抽屉 + 覆盖右面板） | 避让顶部窗口圆点控件（iPadOS 26） |
| **iPadOS Stage Manager** | 任意 `320 – 1376pt+` 拖拽 | 连续响应，**阈值设 `16px` 迟滞**避免边界闪烁 | 窗口大小拖拽期间禁止卸载对话与 xterm 实例 |
| **Android 分屏 / 自由小窗 / DeX** | 任意 `320 – 1920dp` | 同上，优先读取 `WindowMetrics` + `DisplayCutout` | 避免 Activity 重建，软键盘仅压缩所在窗口 |

## 3. 输入方式组合（决定热区与快捷入口）

| 输入主模式 | 检测信号 | 热区策略 | 悬停 / 键盘行为 |
| --- | --- | --- | --- |
| **纯触控（Touch）** | `pointer: coarse` 且无外接键盘 | 全部按钮/行高 **≥ 44px**；滑动手势可用 | 不依赖 hover 暴露操作，常显/长按可达 |
| **触控板 / 鼠标（Trackpad/Mouse）** | `any-pointer: fine` / `hover: hover` | 保持 ≥ 36–40px 舒适热区 | 启用消息操作浮条、可拖拽分栏分隔条、Tooltip |
| **外接硬键盘（Magic Keyboard / 蓝牙键盘）** | 窗口高度未压缩且触发 `keydown` 组合键 | 底部 Composer 收起冗余空隙，增加快捷键提示 | 启用 `⌘K`/`Ctrl+K`、`⌘B`/`Ctrl+B`、`⌘\`、`⌘N`、`Esc`、方向键切会话 |
| **手写笔（Apple Pencil / S Pen）** | `pointerType === "pen"` | 支持精确选取代码行、Diff 评论锚点（P3 增强） | 避免笔触误触发左右整行滑动归档 |

## 4. 关键视觉与硬件安全区

- **iPadOS 圆角屏幕与底部 Home Bar**：四角避让 `env(safe-area-inset-*)`，横向全出血但操作区内缩。
- **iPadOS 顶部多任务三点 / 窗口控制栏**：居中避让（不要把会话标题死板贴顶居中撞到 `•••` 系统按钮）。
- **Surface Duo / 折叠屏双屏铰链**：
  - 物理遮挡区（`isSeparating === true` && `occlusionType === FULL`）必须**完全留空**（纯画布背景），严禁放文字、弹窗居中按钮或代码行。
  - 半折悬停（`state === HALF_OPENED` && `orientation === HORIZONTAL`）进入 **Tabletop 布局**：折痕上方展示滚动输出与状态，折痕下方放置 Composer + Shell 快捷键条。
