/**
 * Settings > Devices (design doc §8, source settings-set-devices.html).
 *
 * Implementation status:
 *   ● Device roster, online status, pairing / add device, revoke device: wired to relay devices /
 *     selectedDeviceId / createPairCode+revokeDevice; "Add device" opens existing pairing dialog.
 *     Revoke requires admin token (relay.adminToken); guides user to pairing dialog when missing.
 *   ● Latency: relay heartbeat ping/pong supplies devices[].latencyMs (integer ms); when online with samples,
 *     displays "Latency <n>ms"; shows "Latency —" when unsampled / offline / legacy relay, never extrapolates.
 *   ● Test connection: executes a real round-trip command (get_state on active room, get_host_diag on other online devices),
 *     displaying "Device <-> Server · xx ms"; disabled when offline.
 *   ● Set default: browser-local pref (defaultDeviceId in pi_remote_pi_settings_v2), persisted across reloads;
 *     not a relay concept and does not touch device configuration.
 *   ● System ops: expandable DeviceSystemOps section per device row: version info (get_host_diag) +
 *     Update Pi / Restart Pi / Restart device agent / Update device components; gated by device features
 *     device.ops capability, commands via runDeviceCommand, progress/status from diag operationStatus (useSystemOps / systemOpsLogic).
 *   ○ Auto-connect new sessions to default device: local pref written immediately to pi_remote_pi_settings_v2.
 *   ● Prevent device sleep: backed by device-level get_prevent_sleep / set_prevent_sleep commands.
 *
 * Never fabricates latency numbers; "default device" is purely a local preference, not relay's selected device.
 *
 * Phase 4 T-1: below the identity section, a plaintext-room list groups every
 * room the relay explicitly states as plaintext (enc === false) by the
 * relay-derived encReason, each class carrying its design-bound action:
 * keyless host -> jump to that device's row (the key-upgrade flow lands
 * there), keyed backlog -> jump to the host device's row (the backlog view
 * lands there in T-2), orphan classes -> open the room itself (disposition
 * options live on the room). Presentation only; nothing here writes room
 * data or changes any policy.
 */
import { Fragment, useEffect, useMemo, useRef, useState } from "react"
import { ChevronRight, Laptop, Monitor, Plus, Server } from "lucide-react"
import { adminTokenErrorText, registrationTarget, canRevoke, deviceErrorText, ENC_FALLBACK_LABEL, ENC_REASON_LABELS, errorCode, type Device } from "@/relay/devices"
import { useNow } from "@/pi/hooks/useNow"
import { useReducedMotion } from "@/pi/hooks/useReducedMotion"
import { hapticSelection, hapticSuccess, hapticWarning } from "@/platform/haptics"
import { useSettings } from "../SettingsContext"
import { usePreventSleepToggle } from "./deviceBehaviorHook"
import { settingsCommandsReady, settingsFallbackDeviceIdOf } from "./settingsWrite.ts"
import { useSettingsCommand, useSettingsPendingRestart } from "./settingsWriteHooks.ts"
import {
  SettingsGroup,
  SettingsPageTitle,
  SettingsRow,
  SettingsStatusDot,
  SettingsSwitch,
} from "../ui"
import {
  DEVICE_RTT_SCOPE,
  deviceLatencyTextOf,
  deviceNameOf,
  devicePlatformKindOf,
  deviceRoundTripTextOf,
  deviceStatusTextOf,
  PLAINTEXT_ACTION_LABELS,
  plaintextRoomGroupsOf,
  plaintextRoomTitleOf,
  type PlaintextRoomGroup,
  type PlaintextRoomLike,
} from "./devicesLogic"
import { DeviceSystemOps } from "./DeviceSystemOps"
import { IdentitySection } from "./IdentitySection"
import { DesktopRemoteControllersSection } from "./RemoteControllersSection"
import { deviceOpsSupportedOf } from "./systemOpsLogic"
import "./devices.css"
import { t, tpl } from "../../../i18n/index.ts"

const REVOKE_ARM_MS = 3000

/** Timing origin for connection test; uses monotonic performance clock when available. */
function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

interface DeviceProbe {
  phase: "probing" | "ready" | "error"
  /** Round-trip milliseconds when ready. */
  ms?: number
  /** One-line error message shown to user when error. */
  text?: string
}

function DeviceGlyph({ device }: { device: Device }) {
  const kind = devicePlatformKindOf(device.platform)
  const Icon = kind === "mac" ? Laptop : kind === "linux" ? Server : Monitor
  return (
    <span className="settings-device-icon" aria-hidden="true">
      <Icon size={19} strokeWidth={1.7} />
    </span>
  )
}

function PreventSleepRow() {
  const { p } = useSettings()
  const { relay } = p
  const deviceKey = settingsFallbackDeviceIdOf(relay) ?? relay.selectedDeviceId ?? ""
  const ready = settingsCommandsReady(relay, "get_prevent_sleep") && relay.browserOnline
  const query = useSettingsCommand(relay, "get_prevent_sleep", ready, deviceKey)
  const sleep = usePreventSleepToggle(relay, ready, query)
  const sleepDesc =
    sleep.description === t("Applies on the controlled device; long-running tasks can run overnight without being interrupted by system sleep") ? undefined : sleep.description
  return (
    <SettingsRow
      title={t("Prevent the device from sleeping while long-running tasks run")}
      tooltip={t("Applies on the controlled device; when enabled, long-running tasks can run overnight without being interrupted by system sleep")}
      description={sleepDesc}
    >
      <SettingsSwitch
        label={t("Prevent the device from sleeping while long-running tasks run")}
        checked={sleep.checked}
        disabled={sleep.disabled}
        onChange={(next) => {
          void sleep.toggle(next)
        }}
      />
    </SettingsRow>
  )
}

export function DevicesPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const now = useNow(60_000)
  const reducedMotion = useReducedMotion()
  const devices = useMemo(() => {
    const list = [...relay.devices]
    const rank = (device: Device) => (device.id === relay.selectedDeviceId ? 0 : device.online ? 1 : 2)
    return list.sort((a, b) => rank(a) - rank(b))
  }, [relay.devices, relay.selectedDeviceId])
  const [armed, setArmed] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, DeviceProbe>>({})
  const [probingId, setProbingId] = useState<string | null>(null)
  const [opsDeviceId, setOpsDeviceId] = useState<string | null>(null)
  const pendingRestart = useSettingsPendingRestart(relay)
  const initialAutoExpandedRef = useRef(false)
  const autoExpandedRestartRef = useRef(false)

  useEffect(() => {
    if (initialAutoExpandedRef.current || opsDeviceId !== null) return
    const onlineOps = devices.filter((d) => d.online && deviceOpsSupportedOf(d))
    const target =
      devices.find((d) => d.id === relay.selectedDeviceId && d.online && deviceOpsSupportedOf(d)) ??
      (onlineOps.length === 1 ? onlineOps[0] : undefined)
    if (target) {
      initialAutoExpandedRef.current = true
      setOpsDeviceId(target.id)
    }
  }, [opsDeviceId, devices, relay.selectedDeviceId])

  useEffect(() => {
    if (!pendingRestart) {
      autoExpandedRestartRef.current = false
      return
    }
    if (opsDeviceId !== null || autoExpandedRestartRef.current) return
    const target =
      devices.find((d) => d.id === relay.selectedDeviceId && d.online && deviceOpsSupportedOf(d)) ??
      devices.find((d) => d.online && deviceOpsSupportedOf(d))
    if (target) {
      autoExpandedRestartRef.current = true
      setOpsDeviceId(target.id)
    }
  }, [pendingRestart, opsDeviceId, devices, relay.selectedDeviceId])

  useEffect(() => {
    if (!armed) return
    const timer = window.setTimeout(() => setArmed(null), REVOKE_ARM_MS)
    return () => window.clearTimeout(timer)
  }, [armed])

  /** First click arms, second click revokes that registration; opens pairing dialog if admin token is missing. */
  const revoke = (device: Device) => {
    if (revoking) return
    if (armed !== registrationTarget(relay.viewerGrant.owner, device)) {
      hapticWarning()
      setArmed(registrationTarget(relay.viewerGrant.owner, device))
      return
    }
    if (!relay.canManageDevices) {
      setArmed(null)
      act.notify(t("The current server does not support device revocation"), "warn")
      return
    }
    if (relay.viewerGrant.mode !== "token" && relay.viewerGrant.mode !== "signature") {
      setArmed(null)
      act.notify(t("An administrator token is required to revoke devices. Please enter it under Pairing first."), "warn")
      act.openPairing()
      return
    }
    setRevoking(device.id)
    void relay.revokeDevice(device.id, device.pairRef).then(
      () => {
        hapticSuccess()
        setArmed(null)
        setRevoking(null)
        relay.pushNotice({ level: "success", title: tpl`Revoked “${deviceNameOf(device)}”. It must be paired again before it can reconnect` })
      },
      (error: unknown) => {
        setRevoking(null)
        act.notify(adminTokenErrorText(error), "bad")
      },
    )
  }

  /**
   * "Test connection": waits for a real command round-trip before computing RTT.
   * Uses get_state when the current room is loaded (lightest room command); uses device-level get_host_diag for other online devices
   * so we don't need to open a session for them. Skipped when offline or no command channel exists.
   */
  const probeDevice = (device: Device) => {
    if (!device.online || probingId) return
    const room = relay.rooms.find((r) => r.id === relay.roomId)
    const roomOwned = !room?.deviceId || room.deviceId === device.id
    const roomReady =
      relay.authed &&
      relay.online &&
      !!relay.roomId &&
      roomOwned &&
      !(relay.lazySession && relay.lazySession.id === relay.roomId)
    const current = device.id === relay.selectedDeviceId
    hapticSelection()
    setProbingId(device.id)
    setProbes((prev) => ({ ...prev, [device.id]: { phase: "probing" } }))
    const started = nowMs()
    const command =
      current && roomReady ? relay.runCommand("get_state") : relay.runDeviceCommand(device.id, "get_host_diag")
    void command.then(
      () => {
        const finished = nowMs()
        hapticSuccess()
        setProbes((prev) => ({ ...prev, [device.id]: { phase: "ready", ms: finished - started } }))
        setProbingId(null)
      },
      (error: unknown) => {
        const hint =
          errorCode(error) === "device_no_active_session"
            ? t("Open a session on the left first, then test")
            : deviceErrorText(error)
        setProbes((prev) => ({ ...prev, [device.id]: { phase: "error", text: tpl`Test failed: ${hint}` } }))
        setProbingId(null)
      },
    )
  }

  const makeDefault = (device: Device) => {
    if (prefs.defaultDeviceId === device.id) return
    hapticSuccess()
    act.setPref("defaultDeviceId", device.id)
    act.notify(tpl`Set “${deviceNameOf(device)}” as the default device on this machine`)
  }

  // Phase 4 T-1: plaintext rooms grouped by the relay's encReason. Rooms the
  // relay never stated a state for (enc undefined) are not listed.
  const plaintextGroups = useMemo(() => plaintextRoomGroupsOf(relay.rooms), [relay.rooms])
  const deviceById = useMemo(() => new Map(devices.map((d) => [d.id, d])), [devices])

  /** Deep-link to a device entry on this page: scroll it into view and flash it.
   *  The scroll is instant when reduced motion applies (OS setting or the in-app
   *  setting, via useReducedMotion); an explicit "smooth" would ignore both. */
  const focusDevice = (deviceId: string | undefined) => {
    if (!deviceId) return
    const el = document.querySelector(`[data-settings-device="${deviceId.replace(/"/g, "")}"]`)
    if (!el) return
    el.scrollIntoView({ block: "center", behavior: reducedMotion ? "auto" : "smooth" })
    el.classList.add("is-focus")
    window.setTimeout(() => el.classList.remove("is-focus"), 1600)
  }

  /** Deep-link to a room: select its device when it is still on the roster, open the room, leave settings. */
  const openPlaintextRoom = (room: PlaintextRoomLike) => {
    if (room.deviceId && room.deviceId !== relay.selectedDeviceId && deviceById.has(room.deviceId)) {
      relay.selectDevice(room.deviceId)
    }
    relay.selectRoom(room.id)
    act.back()
  }

  const runPlaintextAction = (group: PlaintextRoomGroup, room: PlaintextRoomLike) => {
    if (group.action === "orphan_disposal") openPlaintextRoom(room)
    else focusDevice(room.deviceId)
  }

  return (
    <div className="settings-page settings-devices" data-settings-page="devices">
      <SettingsPageTitle title={t("Device")} />

      <SettingsGroup
        label={t("My devices")}
        tooltip={tpl`Latency is based on device heartbeats (${DEVICE_RTT_SCOPE}); “Test connection” sends a read-only command to measure round-trip time; “Set as default” is saved only in this browser and does not change device-side settings.`}
        first
      >
        {devices.length === 0 ? (
          <div className="settings-row">
            <span className="settings-device-empty">{t("No devices connected")}</span>
          </div>
        ) : (
          devices.map((device) => {
            const current = device.id === relay.selectedDeviceId
            const isDefault = prefs.defaultDeviceId === device.id
            const name = deviceNameOf(device)
            const removeLabel = revoking === device.id ? t("Revoking…") : armed === registrationTarget(relay.viewerGrant.owner, device) ? t("Click again to remove") : t("Remove")
            const probe = probes[device.id]
            const opsOpen = opsDeviceId === device.id
            return (
              <Fragment key={device.id}>
              <div className="settings-device-row" data-settings-device={device.id}>
                <DeviceGlyph device={device} />
                <span className="settings-device-meta">
                  <span className="settings-device-name">
                    {name}
                    {isDefault ? <span className="settings-device-default">{t("Default device")}</span> : null}
                  </span>
                  <span className="settings-device-status">
                    <SettingsStatusDot tone={device.online ? (device.bridgeOnline === false ? "waiting" : "online") : "offline"} />
                    <span>{deviceStatusTextOf(device, current, now)}</span>
                    {device.online ? (
                      <>
                        <span className="settings-device-sep">·</span>
                        <span className="settings-device-latency pi-tabular">{deviceLatencyTextOf(device.latencyMs)}</span>
                      </>
                    ) : null}
                    {probe?.phase === "probing" ? (
                      <span className="settings-device-probe">{t("Testing connection…")}</span>
                    ) : null}
                    {probe?.phase === "ready" ? (
                      <span className="settings-device-probe pi-tabular" data-device-probe="ready">
                        {DEVICE_RTT_SCOPE} · {deviceRoundTripTextOf(probe.ms)}
                      </span>
                    ) : null}
                    {probe?.phase === "error" ? (
                      <span className="settings-device-probe is-error" data-device-probe="error">
                        {probe.text}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="settings-device-actions">
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={!device.online || probingId === device.id}
                    title={device.online ? t("Send a read-only command to the device and measure the time until a response is received") : t("Device is offline; unable to test connection")}
                    onClick={() => probeDevice(device)}
                  >
                    {probingId === device.id ? t("Testing…") : t("Test connection")}
                  </button>
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={!device.online}
                    title={device.online ? t("View diagnostic information about pi, extensions, and the runtime environment on this device") : t("Device is offline; unable to run diagnostics")}
                    onClick={() => act.openHostDiag(device.id)}
                  >{t("Diagnostics")}</button>
                  <button
                    type="button"
                    className="settings-device-action"
                    disabled={!device.online && !opsOpen}
                    aria-expanded={opsOpen}
                    title={device.online || opsOpen ? t("Version, update Pi, restart Pi, restart device service, update device components") : t("Device is offline; unable to perform system operations")}
                    onClick={() => {
                      hapticSelection()
                      setOpsDeviceId(opsOpen ? null : device.id)
                    }}
                  >{t("System operations")}</button>
                  {isDefault ? (
                    <span className="settings-device-default is-action">{t("Default set")}</span>
                  ) : (
                    <button type="button" className="settings-device-action" onClick={() => makeDefault(device)}>{t("Set as default")}</button>
                  )}
                  {!current && canRevoke(device) ? (
                    <button
                      type="button"
                      className="settings-device-action is-danger"
                      disabled={revoking === device.id}
                      onClick={() => revoke(device)}
                    >
                      {removeLabel}
                    </button>
                  ) : null}
                </span>
              </div>
              {opsOpen ? <DeviceSystemOps relay={relay} device={device} rooms={relay.rooms} /> : null}
              </Fragment>
            )
          })
        )}
        <button
          type="button"
          className="settings-device-add settings-device-add--divided"
          data-add-host-device-btn=""
          onClick={act.openPairing}
        >
          <span className="settings-device-icon" aria-hidden="true">
            <Plus size={17} strokeWidth={1.8} />
          </span>
          <span className="settings-device-meta">
            <span className="settings-device-name">{t("Add device")}</span>
            <span className="settings-device-add-desc">{t("Pair a new computer or server as a Pi host device")}</span>
          </span>
          <ChevronRight size={15} strokeWidth={2} aria-hidden="true" className="settings-device-chevron" />
        </button>
      </SettingsGroup>

      <DesktopRemoteControllersSection />

      <IdentitySection />

      {plaintextGroups.length ? (
        <SettingsGroup label={t("Unencrypted sessions")}>
          <div className="settings-row">
            <span className="settings-plaintext-intro">{t("The contents of the following sessions are not encrypted and are stored in plain text on the relay server. They are grouped by cause; the action for each is on the right side of its row.")}</span>
          </div>
          {plaintextGroups.map((group) => (
            <div key={group.key} className="settings-plaintext-group">
              <div className="settings-plaintext-class">
                {group.key === "unknown" ? ENC_FALLBACK_LABEL : ENC_REASON_LABELS[group.key]}
                <span className="settings-plaintext-count pi-tabular">{group.rooms.length}{t(" sessions")}</span>
              </div>
              {group.rooms.map((room) => {
                const host = room.deviceId ? deviceById.get(room.deviceId) : undefined
                return (
                  <div className="settings-plaintext-row" key={room.id}>
                    <span className="settings-device-meta">
                      <span className="settings-plaintext-title">{plaintextRoomTitleOf(room)}</span>
                      <span className="settings-device-status">
                        <span>{host ? deviceNameOf(host) : t("Original device is no longer in the device list")}</span>
                        {room.cwd ? (
                          <>
                            <span className="settings-device-sep">·</span>
                            <span className="settings-plaintext-cwd">{room.cwd}</span>
                          </>
                        ) : null}
                      </span>
                    </span>
                    {group.action ? (
                      <span className="settings-device-actions">
                        <button type="button" className="settings-device-action" onClick={() => runPlaintextAction(group, room)}>
                          {PLAINTEXT_ACTION_LABELS[group.action]}
                        </button>
                      </span>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ))}
        </SettingsGroup>
      ) : null}

      <SettingsGroup label={t("Host behavior")}>
        <PreventSleepRow />
        <SettingsRow title={t("Automatically connect new sessions to the default device")}>
          <SettingsSwitch
            label={t("Automatically connect new sessions to the default device")}
            checked={prefs.autoConnectDevice}
            onChange={(checked) => act.setPref("autoConnectDevice", checked)}
          />
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
