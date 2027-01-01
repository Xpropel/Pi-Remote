/**
 * Settings > Restart Pi · pure logic (no React / no DOM; directly loadable via node --test).
 *
 * Unifies target device resolution, capability checks, and status copy for restarting Pi from any settings page.
 * Actual restart capability reuses `harness_restart` (`device.ops`) from attach.cjs / systemOpsLogic.ts.
 */
import { deviceNameOf } from "./devicesLogic.ts"
import { settingsFallbackDeviceIdOf, SETTINGS_RESTART_APPLIED_TEXT, type SettingsRelayLike } from "./settingsWrite.ts"
import {
  SYSTEM_OPS_NO_COMMAND_TEXT,
  SYSTEM_OPS_OFFLINE_TEXT,
  SYSTEM_OPS_UNSUPPORTED_TEXT,
  deviceBusyOf,
  deviceOpsSupportedOf,
  type DeviceBusy,
  type RoomBusyLike,
} from "./systemOpsLogic.ts"
import { t } from "../../../i18n/index.ts"

export interface SettingsPiRestartDevice {
  id: string
  pairRef?: string
  name?: string | null
  platform?: string | null
  online?: boolean
  bridgeOnline?: boolean
  features?: readonly string[] | null
}

export interface SettingsPiRestartRoom extends RoomBusyLike {
  id: string
}

export interface SettingsPiRestartRelay extends SettingsRelayLike {
  online?: boolean
  browserOnline?: boolean
  devices?: readonly SettingsPiRestartDevice[]
  rooms?: readonly SettingsPiRestartRoom[]
  runDeviceCommand?: (deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>
}

export type SettingsPiRestartPhase = "idle" | "running" | "succeeded" | "failed"

export interface SettingsPiRestartTarget {
  deviceId: string | null
  deviceName: string
  canRestart: boolean
  /** Explicit reason restart is unavailable (offline / missing device.ops / browser offline / no device). */
  reason: string
  busy: DeviceBusy
}

export interface SettingsPiRestartBannerModel {
  tone: "warn" | "ok" | "bad"
  title: string
  description: string
  buttonLabel: string
  buttonDisabled: boolean
}

function deviceOnlineOf(device: SettingsPiRestartDevice): boolean {
  return Boolean(device.online ?? device.bridgeOnline)
}

/**
 * Resolve which connected device's Pi the current settings page should restart:
 *   1. Explicitly selected device (`selectedDeviceId`) -- never silently jump to another device even if offline;
 *   2. Resolve via settings write-bridge rules (active session device / sole online device);
 *   3. When unselected with multiple records, auto-anchor to the sole online device if it supports `device.ops`.
 */
export function resolveSettingsPiRestartDevice(
  relay: SettingsPiRestartRelay | null | undefined,
): SettingsPiRestartDevice | null {
  const devices = Array.isArray(relay?.devices) ? relay.devices : []
  if (devices.length === 0) return null

  const explicitId = (relay?.selectedDeviceId ?? "").trim()
  if (explicitId) {
    return devices.find((d) => d.id === explicitId) ?? null
  }

  const fallbackId = (settingsFallbackDeviceIdOf(relay ?? {}) ?? "").trim()
  if (fallbackId) {
    const found = devices.find((d) => d.id === fallbackId)
    if (found) return found
  }

  if (devices.length === 1) return devices[0] ?? null

  const onlineDevices = devices.filter(deviceOnlineOf)
  if (onlineDevices.length === 1) return onlineDevices[0] ?? null

  const onlineOpsDevices = onlineDevices.filter((d) => deviceOpsSupportedOf(d))
  if (onlineOpsDevices.length === 1) return onlineOpsDevices[0] ?? null

  return null
}

export type DevicePanelChoice = {
  scope: string
  deviceId: string | null
  pairRef?: string
  reminder: number
}

/** Respect manual choices until the login or registration changes. A
 * later reminder can reopen a collapsed panel, never an unrelated one. */
export function settingsOpsPanelId(
  relay: SettingsPiRestartRelay, scope: string, reminder: number, choice: DevicePanelChoice | null,
): string | null {
  if (choice?.scope === scope) {
    if (choice.deviceId) {
      const selected = relay.devices?.find(device => device.id === choice.deviceId)
      if (selected && selected.pairRef === choice.pairRef) return selected.id
    } else if (!reminder || choice.reminder === reminder) {
      return null
    }
  }
  const target = resolveSettingsPiRestartDevice(relay)
  return target && deviceOpsSupportedOf(target) ? target.id : null
}

/** Compute restart availability, display name, and busy session state for the target device. */
export function settingsPiRestartTargetOf(
  relay: SettingsPiRestartRelay | null | undefined,
): SettingsPiRestartTarget {
  const device = resolveSettingsPiRestartDevice(relay)
  if (!device || !device.id) {
    const hasDevices = Array.isArray(relay?.devices) && relay.devices.length > 0
    return {
      deviceId: null,
      deviceName: t("Device"),
      canRestart: false,
      reason: hasDevices ? t("Select an online device under “Devices” first") : t("No paired devices"),
      busy: { generating: false, pendingDialog: false },
    }
  }

  const deviceId = device.id
  const deviceName = deviceNameOf(device)
  const busy = deviceBusyOf(relay?.rooms, deviceId)

  if (relay?.authed === false || relay?.browserOnline === false) {
    return { deviceId, deviceName, canRestart: false, reason: t("Browser is offline; cannot restart"), busy }
  }
  if (!deviceOnlineOf(device)) {
    return { deviceId, deviceName, canRestart: false, reason: SYSTEM_OPS_OFFLINE_TEXT, busy }
  }
  if (!deviceOpsSupportedOf(device)) {
    return { deviceId, deviceName, canRestart: false, reason: SYSTEM_OPS_UNSUPPORTED_TEXT, busy }
  }
  if (typeof relay?.runDeviceCommand !== "function") {
    return { deviceId, deviceName, canRestart: false, reason: SYSTEM_OPS_NO_COMMAND_TEXT, busy }
  }

  return { deviceId, deviceName, canRestart: true, reason: "", busy }
}

/** Build shared "Restart Pi" card and status copy for sidebar, mobile home, and settings pages. */
export function settingsPiRestartBannerOf({
  pendingRestart,
  phase,
  error,
  canRestart,
  unsupportedReason,
}: {
  pendingRestart: boolean
  phase: SettingsPiRestartPhase
  error?: string
  canRestart: boolean
  unsupportedReason: string
}): SettingsPiRestartBannerModel {
  if (phase === "running") {
    return {
      tone: "warn",
      title: t("Restarting Pi…"),
      description: t("Restarting the Pi process on the connected device; settings will take effect automatically when complete"),
      buttonLabel: t("Restarting…"),
      buttonDisabled: true,
    }
  }
  if (phase === "failed") {
    return {
      tone: "bad",
      title: t("Failed to restart Pi"),
      description: error?.trim() || t("Restart could not be completed. See “Devices › System actions” for details"),
      buttonLabel: t("Retry restart"),
      buttonDisabled: !canRestart,
    }
  }
  if (phase === "succeeded") {
    return {
      tone: "ok",
      title: SETTINGS_RESTART_APPLIED_TEXT,
      description: t("Current settings are synced to the running Pi"),
      buttonLabel: t("Restart Pi"),
      buttonDisabled: !canRestart,
    }
  }
  if (pendingRestart) {
    return {
      tone: "warn",
      title: t("Settings are pending a Pi restart to take effect"),
      description: canRestart ? t("The Pi process on the connected device must be restarted for changes to take effect after saving") : unsupportedReason,
      buttonLabel: t("Restart Pi"),
      buttonDisabled: !canRestart,
    }
  }
  return {
    tone: "ok",
    title: t("Restart Pi"),
    description: canRestart
      ? t("Restart the Pi process on the connected device to apply settings already written to the config file")
      : unsupportedReason,
    buttonLabel: t("Restart Pi"),
    buttonDisabled: !canRestart,
  }
}

export const SETTINGS_PI_RESTART_TIMEOUT_TEXT = t("Restart timed out. Check the device connection or confirm the status under “Devices › System actions”")
