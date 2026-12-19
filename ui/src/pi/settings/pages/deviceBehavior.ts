/**
 * Pure logic for controlled-device host behavior (shared by Desktop / Mobile DevicesPage, loadable directly by node --test).
 *
 * Parse `get_prevent_sleep` / `set_prevent_sleep` response:
 *   { supported: boolean, enabled: boolean, active: boolean, tool?: string }
 */

import { t, tpl } from "../../../i18n/index.ts"
export interface PreventSleepState {
  supported: boolean
  enabled: boolean
  active: boolean
  tool: string | null
}

export function parsePreventSleepData(data: unknown): PreventSleepState | null {
  if (!data || typeof data !== "object") return null
  const record = data as Record<string, unknown>
  if (typeof record.supported !== "boolean" && typeof record.enabled !== "boolean") return null
  return {
    supported: record.supported !== false,
    enabled: record.enabled === true,
    active: record.active === true,
    tool: typeof record.tool === "string" && record.tool.trim() ? record.tool.trim() : null,
  }
}

export function preventSleepDescriptionOf(input: {
  ready: boolean
  phase: "idle" | "loading" | "ready" | "error"
  errorText?: string
  state: PreventSleepState | null
  saving?: boolean
}): string {
  if (!input.ready) return t("Requires the default device to be online for reading and writing (takes effect on the controlled device; long-running tasks can run overnight without being interrupted by system sleep)")
  if (input.saving) return t("Syncing the controlled device's sleep prevention settings…")
  if (input.phase === "error" && !input.state) {
    return input.errorText ? tpl`Failed to read sleep prevention status: ${input.errorText}` : t("Failed to read sleep prevention status")
  }
  if (input.state && !input.state.supported) {
    return t("The current controlled device system does not support sleep prevention")
  }
  if (input.state?.enabled) {
    if (input.state.active && input.state.tool) {
      return tpl`Enabled (prevents the system from sleeping on the controlled device via ${input.state.tool})`
    }
    return t("Keep-awake preference enabled; the device stays awake while connected")
  }
  if (input.phase === "loading" && !input.state) return t("Reading the controlled device's sleep-prevention status…")
  return t("Applies on the controlled device; long-running tasks can run overnight without being interrupted by system sleep")
}

export function preventSleepViewOf(input: {
  ready: boolean
  phase: "idle" | "loading" | "ready" | "error"
  errorText?: string
  state: PreventSleepState | null
  saving: boolean
}): { checked: boolean; disabled: boolean; description: string } {
  const unsupported = input.state?.supported === false
  const disabled = !input.ready || input.saving || unsupported || (input.phase !== "ready" && !input.state)
  return {
    checked: Boolean(input.state?.enabled),
    disabled,
    description: preventSleepDescriptionOf(input),
  }
}
