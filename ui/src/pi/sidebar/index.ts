/** P11 sidebar shared exports: contract + pure data adapter + local persistence + gallery presets. */
export * from "./types.ts"
export * from "./model.ts"
export * from "./storage.ts"
export * from "./useSidebarLocal.ts"
export * from "./gallery.ts"
// B1 shared core component export (implemented by claude-dev); all three hosts integrate via `@/pi/sidebar`.
export { UnifiedSidebar } from "./UnifiedSidebar"
export type { UnifiedSidebarProps } from "./types.ts"
