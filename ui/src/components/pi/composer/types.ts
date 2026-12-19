/**
 * Data shapes for composer-zone (c) components (extracted from c/mock.ts in P3.3: used by component props, populated by gallery fixtures / P5 containers).
 */
import type { PiModelMeta, PiRowMarkerKind } from "@/components/pi/shared/types"
import type { PiUiVariant } from "@/pi/variants/types"

/** Pending image attachment (product SendImage is { data, mimeType }; design only needs type and size) */
export interface CImage {
  mimeType: string
  bytes: number
  /** P5: real thumbnail (data: URL); omit for neutral placeholder (gallery screens) */
  src?: string
}

export interface SlashRow {
  key: string
  name: string
  desc: string
}

export interface SlashGroup {
  title: string
  rows: SlashRow[]
}

export interface CModel extends PiModelMeta {
  key: string
  /** Spec: context window · image support */
  spec: string
  current?: boolean
  /** Unauthenticated provider: muted "Not configured", unselectable */
  unconfigured?: boolean
  /** Inline mobile cost note (the only orange text in the product, used here and in the explainer card) */
  costNote?: string
}

/** queue_update items are AgentMessage (usually user messages, data-interface §5.0 / §6.1: content is string or Text/Image block array) */
export interface CHostMessage {
  role: "user"
  content: string | ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]
  timestamp: number
}

export interface PaletteCommand {
  key: string
  label: string
  /** Keycaps (ch1/KeycapGroup); only list shortcuts that actually work in the browser */
  keys?: string[]
  icon: "new" | "sidebar" | "pane" | "compact" | "regenerate" | "tree" | "usage" | "inspect" | "settings"
}

export interface PaletteSession {
  id: string
  title: string
  marker: PiRowMarkerKind
  group: string
}

/** Preferences read by settings and display options (shaped like C_PREFS in c mock; sourced from pi/model/prefs.ts in product) */
export interface CPrefs {
  /** UI shell (PI-UI-REFS architecture line): narrowed to "cursor", the only shell left. */
  ui: PiUiVariant
  theme: "system" | "light" | "dark"
  fontSize: "small" | "standard" | "large"
  density: "compact" | "balanced" | "detailed"
  /** Default delivery when sending while busy (pending user confirmation 10) */
  busyDelivery: "steer" | "follow_up"
  /** When clicking "Send now" on a queued message */
  sendNow: "interrupt" | "after_tool"
  /** Answer desktop confirmation dialogs from the web */
  dialogRemote: boolean
  /** G1: allow agent to ask via ask_user tool (off by default) */
  askUser: boolean
  /** G2: tool execution approval gate (off by default) */
  approvalGate: boolean
  /** G2 approval level (high-risk only by default) */
  approvalGateTier: "high-risk" | "all-non-readonly" | "list"
  /** Completion sound chime (off by default) */
  sound: boolean
  /** List grouping */
  grouping: "device" | "flat"
}
