import { t } from "../../i18n/index.ts"
import { usageCoverageText } from "./format.ts"
import type { UsageActivityFailureReason, UseUsageActivityState } from "./useUsage.ts"

export const USAGE_UNAVAILABLE = {
  access: {
    title: t("Waiting for session access"),
    body: t("Connect the computer to verify which sessions count toward usage."),
  },
  unsupported: {
    title: t("Usage activity data unavailable"),
    body: t("Connect the computer to collect usage data."),
  },
  no_data: { title: t("No usage activity yet"), body: t("Your usage activity will appear here once you start chatting with pi.") },
  device_offline: {
    title: t("Device offline; no data to display"),
    body: t("The device is currently offline, and no cached data is available. It will update automatically when the connection is restored."),
  },
  timeout: { title: t("Read timed out"), body: t("Timed out reading local usage data. Please try again later.") },
  stale: { title: t("Data may not be up to date"), body: t("Read again") },
  invalid: {
    title: t("Failed to read usage activity data"),
    body: t("The aggregated data reported by the device failed validation and was not displayed."),
  },
} satisfies Record<UsageActivityFailureReason, { title: string; body: string }>

/** Viewing a cached measurement is a local operation. Refreshing it needs
 * the selected computer. A partial or failed refresh has a separate
 * message from the empty state, so the last good values remain usable. */
export function usageStatus(
  usage: UseUsageActivityState, deviceId: string | null | undefined, deviceOffline: boolean,
) {
  const { snapshot, loading, reason, stale } = usage
  const offline = deviceOffline || reason === "device_offline"
  const failure = reason && USAGE_UNAVAILABLE[reason]
  const warning = !snapshot ? null
    : offline ? t("Device offline; showing last cached data")
    : stale ? [failure?.title, t("Showing the last saved usage data.")].filter(Boolean).join(" · ")
    : null
  return {
    unavailable: deviceId ? failure || USAGE_UNAVAILABLE.no_data : {
      title: t("Select a device first"), body: t("Connect the computer to collect usage data."),
    },
    coverage: usageCoverageText(snapshot),
    warning,
    offline,
    canRefresh: !!deviceId && !loading && !offline && reason !== "access",
    refreshLabel: loading ? t("Refreshing…") : t("Refresh"),
    detail: usage.error?.replace(/\s+/g, " ").trim().slice(0, 160) || null,
  }
}
