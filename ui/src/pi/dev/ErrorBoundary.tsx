import { Component, type ErrorInfo, type ReactNode } from "react"

/**
 * Catches render errors for a single screen (modeled after replica's app/ErrorBoundary.tsx;
 * split out of PiStage.tsx in P4, shared by #/pi and #/play):
 * the rest of the page keeps working, errors are pushed to window.__PI_GALLERY__.renderErrors
 * and logged via console.error, and a [data-render-error] marker is left in the DOM.
 */
export class ErrorBoundary extends Component<{ where: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    window.__PI_GALLERY__?.renderErrors.push({ where: this.props.where, message: `${error.message}\n${info.componentStack ?? ""}` })
    console.error(`[render] ${this.props.where}: ${error.message}`)
  }
  render() {
    if (this.state.error) {
      return (
        <div data-render-error={this.props.where} className="m-2 rounded-md border border-red-300 bg-red-50 p-3 font-mono text-xs text-red-800">
          Render failed: {this.props.where}
          <br />
          {this.state.error.message}
        </div>
      )
    }
    return this.props.children
  }
}
