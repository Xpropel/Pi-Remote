/**
 * Error boundary for UI tree rendering failures: without it React unmounts the whole tree -> white screen with no recovery path.
 *
 * - Catches subtree render errors and shows a friendly error state: title + one-line cause + "Reload";
 * - `role="alert"` + `aria-live="assertive"` for screen-reader announcements;
 * - `data-pi-variant-error` for verification/screenshot tooling; error details log only in dev console, never in user UI.
 * Wraps only the presentation tree; relay / room state lives in PiApp's useRelay.
 */
import { Component, type ErrorInfo, type ReactNode } from "react"
import { variantFallbackTheme } from "./variants/fallback"
import { t } from "../i18n/index.ts"

export interface PiVariantBoundaryProps {
  children: ReactNode
}

interface PiVariantBoundaryState {
  failed: boolean
  message: string
}

export class PiVariantBoundary extends Component<PiVariantBoundaryProps, PiVariantBoundaryState> {
  state: PiVariantBoundaryState = { failed: false, message: "" }

  static getDerivedStateFromError(error: unknown): PiVariantBoundaryState {
    return { failed: true, message: error instanceof Error ? error.message : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Log details only in dev; never expose stack traces/error text to users in prod
    if (import.meta.env?.DEV) console.error("[pi] app tree failed:", error, info.componentStack)
  }

  private reload = (): void => {
    window.location.reload()
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    // Error screen sits outside PiRoot: <html data-pi-theme> is cleared when the old root unmounts, so it must carry its own
    // data-pi-root + data-pi-theme to inherit shared dark tokens (otherwise dark mode flashes white).
    const theme = variantFallbackTheme()
    return (
      <div
        role="alert"
        aria-live="assertive"
        data-pi-variant-error=""
        data-pi-root=""
        data-pi-theme={theme}
        className="fixed inset-0 flex flex-col items-center justify-center gap-4 bg-(--cw-bg) p-6 text-center text-(--cw-text)"
        style={{ colorScheme: theme }}
      >
        <h1 className="text-lg font-semibold">{t("Interface error")}</h1>
        <p className="max-w-md text-sm text-(--cw-text-2)">{t("Something went wrong rendering the interface, possibly due to a recent update. Reloading the page usually fixes it.")}</p>
        <div className="flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            autoFocus
            onClick={this.reload}
            className="rounded-md px-4 py-2 text-sm font-medium"
            style={{ background: "var(--cw-blue)", color: "var(--cw-bg)" }}
          >{t("Reload")}</button>
        </div>
        {import.meta.env?.DEV ? <p className="max-w-md text-xs text-(--cw-text-3)">{this.state.message}</p> : null}
      </div>
    )
  }
}
