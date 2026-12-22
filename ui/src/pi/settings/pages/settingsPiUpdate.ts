/**
 * Settings > Update Pi · pure logic (no React / no DOM; directly loadable via node --test).
 *
 * Unifies state derivation, availability checks, and copy for checking/updating Pi (`get_pi_update_info` / `update_pi`) from any settings page.
 */
import type { SettingsPiRestartTarget } from "./settingsPiRestart.ts"
import {
  restartFailureTextOf,
  operationElapsedTextOf,
  operationPhaseTextOf,
  type OperationStatus,
  type PiUpdateInfo,
} from "./systemOpsLogic.ts"
import { t, tpl } from "../../../i18n/index.ts"

export const SETTINGS_PI_UPDATE_TIMEOUT_TEXT = t("Pi update timed out. See “Devices › System actions” for live status")

export interface SettingsPiUpdateRowModel {
  title: string
  description: string
  actionLabel: string
  actionKind: "update" | "recheck" | "none"
  disabled: boolean
  canUpdate: boolean
  badgeText: string | null
}

export function settingsPiUpdateRowOf({
  target,
  checking,
  update,
  checkError,
  status,
  otherRunning,
  now,
}: {
  target: SettingsPiRestartTarget
  checking: boolean
  update: PiUpdateInfo | null
  checkError: string | null
  status: OperationStatus
  otherRunning: boolean
  now: number
}): SettingsPiUpdateRowModel {
  const title = t("Update Pi")
  const isThisRunning = status.state === "running" && status.kind === "update_pi"

  if (!target.canRestart && !isThisRunning) {
    return {
      title,
      description: target.reason,
      actionLabel: t("Unavailable"),
      actionKind: "none",
      disabled: true,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (isThisRunning) {
    const phaseText = operationPhaseTextOf(status, update)
    const elapsed = status.startedAt != null ? operationElapsedTextOf(status.startedAt, now) : ""
    return {
      title,
      description: [phaseText, elapsed, t("Automatically restart the Pi on the connected device after the update completes")].filter(Boolean).join(" · "),
      actionLabel: t("Updating…"),
      actionKind: "none",
      disabled: true,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (otherRunning || (status.state === "running" && status.kind !== "update_pi")) {
    return {
      title,
      description: t("This device is performing another system operation. Please wait"),
      actionLabel: t("Please wait"),
      actionKind: "none",
      disabled: true,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (checking && !update) {
    return {
      title,
      description: t("Checking the device and npm registry for the latest Pi version…"),
      actionLabel: t("Checking…"),
      actionKind: "none",
      disabled: true,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (status.state === "failed" && status.kind === "update_pi") {
    if (status.restart?.failed && (!status.installedVersion || status.installedVersion !== update?.currentVersion || !update?.canUpdate)) {
      return {
        title,
        description: `${t("Pi updated. Restart incomplete.")} ${restartFailureTextOf(status)}`,
        actionLabel: checking ? t("Checking…") : t("Check again"),
        actionKind: "recheck",
        disabled: checking,
        canUpdate: false,
        badgeText: null,
      }
    }
    const err = status.error || status.detail || t("The last Pi update did not complete. You can retry")
    const canRetryUpdate = Boolean(update?.canUpdate && update.latestVersion)
    return {
      title,
      description: tpl`Last update failed: ${err}`,
      actionLabel: checking ? t("Checking…") : canRetryUpdate ? tpl`Retry update to ${update!.latestVersion}` : t("Check again"),
      actionKind: canRetryUpdate ? "update" : "recheck",
      disabled: checking,
      canUpdate: canRetryUpdate,
      badgeText: canRetryUpdate ? tpl`New version ${update!.latestVersion}` : null,
    }
  }

  if (checkError || (update && !update.latestVersion && update.installMethod === "npm-global")) {
    const cur = update?.currentVersion ? tpl`Current Pi ${update.currentVersion} · ` : ""
    const err = checkError || update?.checkError || t("Failed to connect to npm registry")
    return {
      title,
      description: tpl`${cur}Update check failed: ${err}`,
      actionLabel: checking ? t("Checking…") : t("Check again"),
      actionKind: "recheck",
      disabled: checking,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (update && update.installMethod !== "npm-global") {
    const cur = update.currentVersion ? tpl`Current Pi ${update.currentVersion} · ` : ""
    const reason =
      update.installMethod === "other"
        ? t("Not an npm global installation. Upgrade from the device terminal using the original installation method")
        : t("Could not identify Pi installation method. Upgrade manually from the device terminal")
    return {
      title,
      description: `${cur}${reason}`,
      actionLabel: checking ? t("Checking…") : t("Check again"),
      actionKind: "recheck",
      disabled: checking,
      canUpdate: false,
      badgeText: null,
    }
  }

  if (update && update.canUpdate && update.latestVersion) {
    const busyWarn = target.busy.generating
      ? t("A session is currently generating a reply. Restarting to update will interrupt it;")
      : target.busy.pendingDialog
        ? t("There is an unanswered prompt. Restarting to update will invalidate it;")
        : ""
    const cur = update.currentVersion ? tpl`Current ${update.currentVersion}, ` : ""
    return {
      title,
      description: tpl`${busyWarn}${cur}New version ${update.latestVersion} found. Confirm to automatically upgrade and restart Pi`,
      actionLabel: checking ? t("Checking…") : tpl`Update to ${update.latestVersion}`,
      actionKind: "update",
      disabled: checking,
      canUpdate: true,
      badgeText: tpl`New version ${update.latestVersion}`,
    }
  }

  if (update) {
    const ver = update.currentVersion || update.latestVersion || "—"
    const donePrefix = status.state === "succeeded" && status.kind === "update_pi" ? t("Updated to the latest version · ") : ""
    return {
      title,
      description: tpl`${donePrefix}Current Pi ${ver} is already up to date (npm global installation)`,
      actionLabel: checking ? t("Checking…") : t("Check again"),
      actionKind: "recheck",
      disabled: checking,
      canUpdate: false,
      badgeText: null,
    }
  }

  return {
    title,
    description: t("Check whether Pi on the connected device has a new npm version and upgrade with one click"),
    actionLabel: checking ? t("Checking…") : t("Check again"),
    actionKind: "recheck",
    disabled: checking,
    canUpdate: false,
    badgeText: null,
  }
}
