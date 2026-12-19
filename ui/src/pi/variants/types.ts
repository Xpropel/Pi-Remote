/**
 * UI entry contract. The product ships exactly one interface, the Cursor style
 * (light / dark / follow-system themes), entered via `./cursor/CursorApp`.
 *
 * `PiUiVariant` is narrowed to the single value "cursor": PiRoot's `ui` prop and
 * the composer's CPrefs still carry the field, and the runtime value has been
 * constantly "cursor" since the Claude/Codex shells were removed.
 * Stored `ui: "claude" | "codex"` values from older versions are dropped by the
 * migration in model/prefs.ts — no error, no version bump.
 */
import type { PiDeviceFrame } from "@/components/pi/shared/frame"
import type { PiTheme } from "@/components/pi/shared/viewport"
import type { PiAppProps, PiVariant } from "@/pi/containers/types"
import { t } from "../../i18n/index.ts"

export type PiUiVariant = "cursor"

/** Metadata for the "Interface" card in the legacy settings page (components/pi/composer/PiSettingsPage) */
export interface PiUiVariantMeta {
  id: PiUiVariant
  label: string
  description: string
  /** Stable data-testid, fixed as `pi-ui-variant-<id>` */
  testId: string
}

export const PI_UI_VARIANT_LIST: readonly PiUiVariantMeta[] = [
  { id: "cursor", label: "Cursor", description: t("Light / dark follows theme settings"), testId: "pi-ui-variant-cursor" },
]

/**
 * Props received by the UI entry: = PiAppProps (relay / ui / act / keyboardOpen, created once by PiApp) + three presentation fields.
 */
export interface VariantAppProps extends PiAppProps {
  /** Resolved theme from usePiTheme (light / dark); written to root data-pi-theme */
  theme: PiTheme
  /** Layout: 1024 breakpoint, same branch as PiAppBody (desktop / phone shell) */
  layout: PiVariant
  /** Product-mode viewport frame (PiApp / gallery vp=device); omitted in gallery stage so PiRoot uses stage mode */
  device?: PiDeviceFrame
}
