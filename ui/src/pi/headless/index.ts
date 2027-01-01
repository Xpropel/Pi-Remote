/**
 * Headless infrastructure barrel (P2.5): non-visual root / viewport / privacy / send-key / public type exports.
 * cursor's PiRoot reads layout semantics from here; exports no visual components, tokens, or CSS.
 */
export * from "./frame"
export * from "./geometry"
export * from "./privacyContext"
export * from "./privacy"
export * from "./root"
export * from "./usePiRootGeometry"
export * from "./composerSendKey"
export * from "./sendKeyContext"
export * from "./sendKeyProvider"
export * from "./useComposerEnter"
/** Public type exports (checklist D3): `import type { PiItem, Relay } from "@/pi/headless"` */
export type * from "./types"
