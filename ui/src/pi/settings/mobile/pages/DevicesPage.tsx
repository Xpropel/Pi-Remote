/**
 * Mobile Settings · Devices (compact mobile layout).
 *
 *   ● Device roster / online state: from relay.devices; pairing opens pairing overlay, revoke uses double confirm + relay.revokeDevice;
 *   ● Latency: devices[].latencyMs from relay heartbeat; shows "Latency <int>ms" when online with sample, otherwise "Latency —";
 *   ● Test connection: sends a real round-trip command (get_state on current session, get_host_diag on other online devices),
 *     displays "Device ↔ Server · xx ms"; disabled when offline;
 *   ● Set default: local-only defaultDeviceId preference, persists across refresh without modifying device config;
 *   ● System ops: "System operations" row navigates into single-device SystemOpsPage (shares useSystemOps / systemOpsLogic
 *     with desktop expanded panel), back returns to device list;
 *   ○ Auto-connect new sessions to default device: local preference, takes effect immediately;
 *   ● Prevent sleep: uses device-level get_prevent_sleep / set_prevent_sleep commands.
 *   Viewer identity + authorized viewers: MobileIdentitySection, mounted
 *     between the device roster and the plaintext-room groups (same slot as
 *     the desktop devices page); it shares the desktop identity bridge.
 */
import { useEffect, useMemo, useState } from "react"
import { adminTokenErrorText, registrationTarget, canRevoke, deviceErrorText, ENC_FALLBACK_LABEL, ENC_REASON_LABELS, errorCode, type Device } from "@/relay/devices"
import { useReducedMotion } from "@/pi/hooks/useReducedMotion"
import { hapticSelection, hapticSuccess, hapticWarning } from "@/platform/haptics"
import { useSettings } from "../../SettingsContext.tsx"
import { usePreventSleepToggle } from "../../pages/deviceBehaviorHook.ts"
import { settingsFallbackDeviceIdOf } from "../../pages/settingsWrite.ts"
import { hostCommandsReady, useHostCommand } from "../data.ts"
import { SettingsStatusDot } from "../../ui.tsx"
import {
  DEVICE_RTT_SCOPE,
  deviceLatencyTextOf,
  deviceNameOf,
  deviceRoundTripTextOf,
  PLAINTEXT_ACTION_LABELS,
  plaintextRoomGroupsOf,
  plaintextRoomTitleOf,
  type PlaintextRoomGroup,
  type PlaintextRoomLike,
} from "../../pages/devicesLogic.ts"
import {
  MobileActionRow,
  MobileCard,
  MobileEmpty,
  MobileGroup,
  MobilePageBody,
  MobileRow,
  MobileSwitch,
  MobileTag,
} from "../atoms.tsx"
import { MobileIdentitySection } from "./IdentitySection.tsx"
import { MobileSystemOpsPage } from "./SystemOpsPage.tsx"
import { MobileRemoteControllersSection } from "../../pages/RemoteControllersSection.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

/** Timer origin for connection test; uses monotonic performance clock when available. */
function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now()
}

function pad(value: number): string {
  return String(value).padStart(2, "0")
}

function clockLabel(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  const today = new Date(now)
  const yesterday = new Date(now - 86_400_000)
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (sameDay(date, today)) return tpl`Today ${time}`
  if (sameDay(date, yesterday)) return tpl`Yesterday ${time}`
  return tpl`${date.getMonth() + 1}/${date.getDate()} ${time}`
}

const REVOKE_ARM_MS = 3000

function deviceMetaOf(device: Device): string {
  if (!device.online) {
    const last = device.lastAttachAt ? tpl` · Last online ${clockLabel(device.lastAttachAt)}` : ""
    return tpl`Offline for ${last}`
  }
  const status = device.bridgeOnline === false ? t("Online in remote window only") : t("Online")
  return `${status} · ${deviceLatencyTextOf(device.latencyMs)}`
}

interface DeviceProbe {
  phase: "probing" | "ready" | "error"
  ms?: number
  text?: string
}

function MobilePreventSleepRow() {
  const { p } = useSettings()
  const { relay } = p
  const deviceKey = settingsFallbackDeviceIdOf(relay) ?? relay.selectedDeviceId ?? ""
  const ready = hostCommandsReady(relay, "get_prevent_sleep") && relay.browserOnline
  const query = useHostCommand(relay, "get_prevent_sleep", ready, deviceKey)
  const sleep = usePreventSleepToggle(relay, ready, query)
  const sleepDesc =
    sleep.description === t("Applies on the controlled device; long-running tasks can run overnight without being interrupted by system sleep") ? undefined : sleep.description
  return (
    <MobileRow
      title={t("Prevent the device from sleeping while long-running tasks run")}
      tooltip={t("Applies on the controlled device; when enabled, long-running tasks can run overnight without being interrupted by system sleep")}
      description={sleepDesc}
    >
      <MobileSwitch
        label={t("Prevent the device from sleeping while long-running tasks run")}
        checked={sleep.checked}
        disabled={sleep.disabled}
        onChange={(next) => {
          void sleep.toggle(next)
        }}
      />
    </MobileRow>
  )
}

export function DevicesPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const reducedMotion = useReducedMotion()
  const devices = relay.devices ?? []
  const [armed, setArmed] = useState<string | null>(null)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [probes, setProbes] = useState<Record<string, DeviceProbe>>({})
  const [probingId, setProbingId] = useState<string | null>(null)
  const [opsDeviceId, setOpsDeviceId] = useState<string | null>(null)

  useEffect(() => {
    if (!armed) return
    const timer = window.setTimeout(() => setArmed(null), REVOKE_ARM_MS)
    return () => window.clearTimeout(timer)
  }, [armed])

  /** First tap arms revoke, second revokes that registration; opens pairing dialog if token is missing. */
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
    hapticWarning()
    setRevoking(device.id)
    void relay.revokeDevice(device.id, device.pairRef).then(
      () => {
        setArmed(null)
        setRevoking(null)
        hapticSuccess()
        relay.pushNotice({ level: "success", title: tpl`Revoked “${deviceNameOf(device)}”. It must be paired again before it can reconnect` })
      },
      (error: unknown) => {
        setRevoking(null)
        act.notify(adminTokenErrorText(error), "bad")
      },
    )
  }

  const makeDefault = (device: Device) => {
    if (prefs.defaultDeviceId === device.id) return
    hapticSuccess()
    act.setPref("defaultDeviceId", device.id)
    act.notify(tpl`Set “${deviceNameOf(device)}” as the default device on this machine`)
  }

  // Phase 4 T-1: plaintext rooms grouped by the relay's encReason (same
  // derivation and bound actions as the desktop devices page).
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
    p.act.openSession()
  }

  const runPlaintextAction = (group: PlaintextRoomGroup, room: PlaintextRoomLike) => {
    if (group.action === "orphan_disposal") openPlaintextRoom(room)
    else focusDevice(room.deviceId)
  }

  /** Waits for an actual command response to measure round-trip time; skips offline devices. */
  const probeDevice = (device: Device) => {
    if (!device.online || probingId) return
    const current = device.id === relay.selectedDeviceId
    const room = relay.rooms.find((r) => r.id === relay.roomId)
    const roomOwned = !room?.deviceId || room.deviceId === device.id
    const roomReady =
      relay.authed &&
      relay.browserOnline &&
      relay.online &&
      !!relay.roomId &&
      roomOwned &&
      !(relay.lazySession && relay.lazySession.id === relay.roomId)
    const runDeviceCommand = typeof relay.runDeviceCommand === "function" ? relay.runDeviceCommand : null
    let command: Promise<unknown>
    if (current && roomReady) {
      command = relay.runCommand("get_state")
    } else if (runDeviceCommand) {
      command = runDeviceCommand(device.id, "get_host_diag")
    } else {
      setProbes((prev) => ({ ...prev, [device.id]: { phase: "error", text: t("No device commands are available in the current version") } }))
      return
    }
    setProbingId(device.id)
    setProbes((prev) => ({ ...prev, [device.id]: { phase: "probing" } }))
    const started = nowMs()
    void command.then(
      () => {
        const finished = nowMs()
        setProbes((prev) => ({ ...prev, [device.id]: { phase: "ready", ms: finished - started } }))
        setProbingId(null)
      },
      (error: unknown) => {
        const hint =
          errorCode(error) === "device_no_active_session" ? t("Open a session on the left first, then test") : deviceErrorText(error)
        setProbes((prev) => ({ ...prev, [device.id]: { phase: "error", text: tpl`Test failed: ${hint}` } }))
        setProbingId(null)
      },
    )
  }

  const opsDevice = opsDeviceId ? devices.find((device) => device.id === opsDeviceId) : undefined
  if (opsDevice) {
    return (
      <MobileSystemOpsPage relay={relay} device={opsDevice} rooms={relay.rooms ?? []} onBack={() => setOpsDeviceId(null)} />
    )
  }

  return (
    <MobilePageBody page="devices">
      <MobileGroup
        label={t("My devices")}
        tooltip={tpl`Latency is based on device heartbeats (${DEVICE_RTT_SCOPE}); “Test connection” sends a read-only command to measure round-trip time; “Set as default” is saved only in this browser and does not change device-side settings.`}
        stacked
      >
        {devices.length === 0 ? (
          <MobileCard>
            <MobileEmpty title={t("No devices yet")} body={t("Open Pi-Remote on another device and complete pairing to see it listed here.")} />
          </MobileCard>
        ) : (
          <MobileCard>
            {devices.map((device) => {
              const selected = device.id === relay.selectedDeviceId
              const isDefault = prefs.defaultDeviceId === device.id
              const probe = probes[device.id]
              const removeLabel = revoking === device.id ? t("Revoking…") : armed === registrationTarget(relay.viewerGrant.owner, device) ? t("Click again to remove") : t("Remove")
              return (
                <div key={device.id} className="sm-device" data-settings-device={device.id}>
                  <div className="sm-device-head">
                    <SettingsStatusDot tone={device.online ? (device.bridgeOnline === false ? "waiting" : "online") : "offline"} />
                    <span className="sm-device-name">{device.name}</span>
                    {selected ? <MobileTag>{t("Current device")}</MobileTag> : null}
                    {isDefault ? <MobileTag>{t("Default device")}</MobileTag> : null}
                    {device.paired ? <MobileTag>{t("Paired")}</MobileTag> : null}
                  </div>
                  <div className="sm-device-meta pi-tabular">
                    <span>{deviceMetaOf(device)}</span>
                    {probe?.phase === "probing" ? <span className="sm-device-probe">{t("Testing connection…")}</span> : null}
                    {probe?.phase === "ready" ? (
                      <span className="sm-device-probe pi-tabular" data-device-probe="ready">
                        {DEVICE_RTT_SCOPE} · {deviceRoundTripTextOf(probe.ms)}
                      </span>
                    ) : null}
                    {probe?.phase === "error" ? (
                      <span className="sm-device-probe is-error" data-device-probe="error">
                        {probe.text}
                      </span>
                    ) : null}
                  </div>
                  <div className="sm-device-actions">
                    <button
                      type="button"
                      className="sm-device-action"
                      disabled={!device.online || probingId === device.id}
                      title={device.online ? t("Send a read-only command to the device and measure the time until a response is received") : t("Device is offline; unable to test connection")}
                      onClick={() => {
                        hapticSelection()
                        probeDevice(device)
                      }}
                    >
                      {probingId === device.id ? t("Testing…") : t("Test connection")}
                    </button>
                    <button
                      type="button"
                      className="sm-device-action"
                      disabled={!device.online}
                      title={device.online ? t("View diagnostic information about pi, extensions, and the runtime environment on this device") : t("Device is offline; unable to run diagnostics")}
                      onClick={() => {
                        hapticSelection()
                        act.openHostDiag(device.id)
                      }}
                    >{t("Diagnostics")}</button>
                    <button
                      type="button"
                      className="sm-device-action"
                      disabled={!device.online}
                      title={device.online ? t("Version, update Pi, restart Pi, restart device service, update device components") : t("Device is offline; unable to perform system operations")}
                      onClick={() => {
                        hapticSelection()
                        setOpsDeviceId(device.id)
                      }}
                    >{t("System operations")}</button>
                    {isDefault ? (
                      <span className="sm-device-default">{t("Default set")}</span>
                    ) : (
                      <button type="button" className="sm-device-action" onClick={() => makeDefault(device)}>{t("Set as default")}</button>
                    )}
                    {!selected && canRevoke(device) ? (
                      <button
                        type="button"
                        className="sm-device-action sm-device-action--danger"
                        disabled={revoking === device.id}
                        onClick={() => revoke(device)}
                      >
                        {removeLabel}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </MobileCard>
        )}
        <MobileCard>
          <MobileActionRow title={t("Add device")} description={t("Pair a new computer or server as a Pi host device")} onClick={act.openPairing} />
        </MobileCard>
      </MobileGroup>

      <MobileRemoteControllersSection />

      <MobileIdentitySection />

      {plaintextGroups.length ? (
        <MobileGroup label={t("Unencrypted sessions")} stacked>
          <MobileCard>
            <div className="sm-plaintext-intro">{t("The contents of the following sessions are not encrypted and are stored in plain text on the relay server. They are grouped by cause; the action for each is on the right side of its row.")}</div>
            {plaintextGroups.map((group) => (
              <div key={group.key} className="sm-plaintext-group">
                <div className="sm-plaintext-class">
                  {group.key === "unknown" ? ENC_FALLBACK_LABEL : ENC_REASON_LABELS[group.key]}
                  <span className="sm-plaintext-count">{group.rooms.length}{t(" sessions")}</span>
                </div>
                {group.rooms.map((room) => {
                  const host = room.deviceId ? deviceById.get(room.deviceId) : undefined
                  return (
                    <div key={room.id} className="sm-plaintext-row">
                      <div className="sm-plaintext-meta">
                        <span className="sm-plaintext-title">{plaintextRoomTitleOf(room)}</span>
                        <span className="sm-plaintext-sub">
                          {host ? deviceNameOf(host) : t("Original device is no longer in the device list")}
                          {room.cwd ? ` · ${room.cwd}` : ""}
                        </span>
                      </div>
                      {group.action ? (
                        <button type="button" className="sm-device-action" onClick={() => runPlaintextAction(group, room)}>
                          {PLAINTEXT_ACTION_LABELS[group.action]}
                        </button>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ))}
          </MobileCard>
        </MobileGroup>
      ) : null}

      <MobileGroup label={t("Host behavior")}>
        <MobilePreventSleepRow />
        <MobileSwitchRowLocal checked={prefs.autoConnectDevice} onChange={(checked) => act.setPref("autoConnectDevice", checked)} />
      </MobileGroup>
    </MobilePageBody>
  )
}

/** Prevents long headings from collapsing awkwardly; extracted to keep group JSX compact. */
function MobileSwitchRowLocal({ checked, onChange }: { checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <MobileRow title={t("Automatically connect new sessions to the default device")}>
      <MobileSwitch label={t("Automatically connect new sessions to the default device")} checked={checked} onChange={onChange} />
    </MobileRow>
  )
}
