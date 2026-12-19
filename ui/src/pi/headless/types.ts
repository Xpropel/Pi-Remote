/**
 * Public type exports for variant v2 (P2.5, `independence-checklist.md` D3).
 *
 * Background: data types such as `PiItem` / `PiTopLine` / `PiDialogCardView` live in cursor modules (`@/components/pi/shared/types`,
 * `@/pi/containers/types`, etc.); importing them directly in v2 would trip the "no cursor UI imports" guard. Re-exporting them
 * **as types only** leaves this file empty after compilation (all `import type` / `export type`),
 * so no cursor components, styles, or runtime modules enter the variant chunk.
 *
 * Variant usage:
 * ```ts
 * import type { PiItem, PiTopLine, Relay, RoomInfo } from "@/pi/headless"
 * ```
 * Only `@/pi/headless` is permitted for importing these types (allowlist: `PI_VARIANT_TYPE_EXPORT_SOURCES`).
 */

/* transcript / session model: items, blocks, prose, tools, terminal, usage, dialog cards, queue, session rows */
export type {
  PiBlock,
  PiImageAddress,
  PiImagePart,
  PiInline,
  PiAssistantItem,
  PiItem,
  PiProseNode,
  PiUserItem,
  PiSendStatus,
  PiToolBlock,
  PiToolState,
  PiToolTaskEntry,
  PiToolDetailEntry,
  PiToolOutcome,
  PiTerminalEntryState,
  PiTerminalItem,
  PiDialogCard,
  PiTaskListItem,
  PiTaskStatus,
  PiUsage,
  PiUsageState,
  PiRemoteQueueSegment,
  PiRemoteQueueStatus,
  PiRemoteQueueImage,
  PiRemoteQueueItem,
  PiRemoteQueueState,
  PiRoom,
  PiDevice,
  PiListedSession,
  PiDeviceSession,
  PiSessionRowData,
  PiSessionGroup,
  PiGrouping,
  PiDensity,
  PiRowMarkerKind,
  PiAttentionKind,
  PiAttentionItem,
  PiModelMeta,
  PiLinkView,
  PiLinkSummary,
} from "@/components/pi/shared/types"

/* App contract: VariantAppProps comes from @/pi/variants/types; adds PiAppProps / shell extras / layout */
export type { PiAppProps, PiSessionExtras, PiVariant } from "@/pi/containers/types"

/* relay data layer types (values/pure functions import directly from @/relay/**; types may come from here) */
export type { Device, ListedSession, PendingStart, Relay, RoomInfo, SessionEntry } from "@/relay/useRelay"
export type {
  AgentMessage,
  AssistantEvent,
  Block,
  DividerKind,
  ImagePart,
  Item,
  ItemGroup,
  ItemGroupRole,
  SendImage,
  ToolDisplayFields,
  ToolDisplayState,
  Transcript,
} from "@/relay/transcript"
export type { AttentionDialog, AttentionItem, AttentionKind, AttentionSnapshot, AttentionTurnEnd, AttentionUiPrompt } from "@/relay/attention"

/* pi/model view-model types (pure functions) */
export type { HistoryLike, PiArchiveLike, PiExpandInput, PiOutboxStreamEntry, PiThinkingClock, PiTopLine } from "@/pi/model/transcriptView"
export type { PiTranscriptWindow } from "@/pi/model/transcriptWindow"
export type { PiDiffLine, PiDiffRows, PiPatchSource } from "@/pi/model/diffRows"
export type { PiChangesView, PiChangedFileView, PiPaneDiffRow, PiFoldRow } from "@/pi/model/changesView"
export type { PiBlockedBy, PiComposerBlock, PiComposerButton, PiComposerButtonVariant } from "@/pi/model/composerButton"
export type { PiComposerStatus, PiComposerViewInput } from "@/pi/model/composerView"
export type { PiLegacyStylePrefs, PiSettingsPrefs, PiSettingsWrite } from "@/pi/model/settingsView"
export type { PiOutboxItemView, PiLocalQueue, PiQueueSection, PiTrayInput, PiTrayItem, PiTrayKind } from "@/pi/model/tray"
export type { PiDialogCardStatus, PiDialogCardView, PiDialogLike, PiDialogReceiptView } from "@/pi/model/dialogCard"
export type { PiLocalAnswer } from "@/pi/model/approvalReceipt"
export type { PiSidebarGroup, PiSidebarModel, PiSidebarRow, PiSidebarSession } from "@/pi/model/sidebarGroups"
export type { HighlightLine, HighlightRoute, HighlightToken } from "@/pi/model/highlight"
export type { PiModelRow } from "@/pi/model/models"
export type { PiRowMarkerShape } from "@/pi/model/rowMarker"
