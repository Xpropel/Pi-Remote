/**
 * Mobile settings · Notifications (whole page is local; unread badge is read-only).
 *
 * Timing / condition / sound: browser-side prefs persisted locally immediately.
 * Android 16+ / ColorOS 16+ native apps provide Fluid Cloud / Live Updates controls and preview;
 * iOS 16.1+ native apps provide Dynamic Island / Live Activities controls, live preview, and system settings link.
 */
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { isAndroidNative, isIosNative } from "@/relay/relayEndpoint"
import { nativeRequestNotificationPermission } from "@/platform/android"
import { PiLiveIslandPreview } from "@/components/pi/shell"
import {
  androidLiveUpdateClear,
  androidLiveUpdateGetStatus,
  androidLiveUpdateOpenSettings,
  androidLiveUpdateOpenBatterySettings,
  androidLiveUpdateRequestBatteryOptimization,
  androidLiveUpdateRequestPermission,
  androidLiveUpdateRunDemo,
  getLiveCapsuleSnapshot,
  readAndroidLiveUpdateEnabled,
  subscribeLiveCapsule,
  watchLiveUpdates,
  writeAndroidLiveUpdateEnabled,
  type LiveUpdateStatus,
} from "@/platform/liveActivity"
import { LiveDetailContext } from "../../../hooks/useAndroidLiveUpdate.ts"
import { useSettings } from "../../useSettings.ts"
import {
  MobileActionBar,
  MobileActionButton,
  MobileGroup,
  MobileOptionList,
  MobilePageBody,
  MobileReadOnlyRow,
  MobileRow,
  MobileStatusLine,
  MobileSwitch,
  MobileValue,
} from "../atoms.tsx"
import { t } from "../../../../i18n/index.ts"

const CONDITION_OPTIONS = [
  { value: "away", title: t("Only when I’m away from the page") },
  { value: "always", title: t("Always remind me") },
] as const

function previewState() {
  const capsule = getLiveCapsuleSnapshot()
  return capsule.phase === "idle" ? "idle" : capsule.demo ? "demo" : "task"
}

/** A settings round trip can deliver focus and visibility together.
 * Read once on return, and ignore the old permission result even when
 * the native bridge resolves requests out of order. */
function useLivePermission(enabled: boolean) {
  const [liveStatus, setStatus] = useState<LiveUpdateStatus | null>()
  const request = useRef<(() => void) | null>(null)
  useEffect(() => {
    if (!enabled) return
    let revision = 0
    let frame: number | undefined
    const refresh = () => {
      revision++
      if (document.hidden) {
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = undefined
        return
      }
      if (frame !== undefined) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        if (document.hidden) return
        const current = revision
        setStatus(previous => previous ?? undefined)
        void androidLiveUpdateGetStatus().then(status => {
          if (current === revision && !document.hidden) setStatus(status ?? null)
        })
      })
    }
    request.current = refresh
    window.addEventListener("focus", refresh)
    document.addEventListener("visibilitychange", refresh)
    refresh()
    return () => {
      request.current = null
      revision++
      if (frame !== undefined) cancelAnimationFrame(frame)
      window.removeEventListener("focus", refresh)
      document.removeEventListener("visibilitychange", refresh)
    }
  }, [enabled])
  return { liveStatus, refreshLiveStatus: () => request.current?.() }
}

function permissionLabel(ios: boolean, status: LiveUpdateStatus | null | undefined) {
  if (status === undefined) return { tone: "waiting", text: t("Checking…") } as const
  if (status === null) return { tone: "error", text: t("Unavailable") } as const
  if (!ios && !status.notificationGranted) return { tone: "offline", text: t("Notification permission off") } as const
  if (status.canPostPromoted) {
    return { tone: "online", text: ios ? t("Ready · Dynamic Island active") : t("Ready · Live Updates active") } as const
  }
  if (status.supported) return { tone: "offline", text: t("Enable Live Updates in system settings") } as const
  return { tone: "online", text: ios ? t("In-app live capsule mode") : t("Standard live progress notification") } as const
}

export function NotificationsPage() {
  const { prefs, act } = useSettings()
  const details = useContext(LiveDetailContext)
  const android = isAndroidNative()
  const ios = isIosNative()
  const nativeMobile = android || ios
  const [liveEnabled, setLiveEnabled] = useState(() => (nativeMobile ? readAndroidLiveUpdateEnabled() : false))
  const preview = useSyncExternalStore(subscribeLiveCapsule, previewState, () => "idle")
  useEffect(() => nativeMobile ? watchLiveUpdates(setLiveEnabled) : undefined, [nativeMobile])
  const { liveStatus, refreshLiveStatus } = useLivePermission(nativeMobile)
  const [startingDemo, setStartingDemo] = useState(false)
  const demoRunning = startingDemo || preview === "demo"

  const toggleLiveUpdate = (checked: boolean) => {
    const saved = writeAndroidLiveUpdateEnabled(checked)
    if (!saved) act.notify(t("Unable to save settings. Please allow browser storage."), "warn")
    if (!checked) {
      void androidLiveUpdateClear()
      return
    }
    if (saved) void androidLiveUpdateRequestPermission().then(() => refreshLiveStatus())
  }

  const handleOpenLiveSettings = () => {
    void (async () => {
      await androidLiveUpdateRequestPermission()
      if (!await androidLiveUpdateOpenSettings()) {
        act.notify(t("Open Android settings and select Pi-Remote to change this setting."), "warn")
      }
    })()
  }

  const battery = useRef<symbol | null>(null)
  const [openingBattery, setOpeningBattery] = useState(false)
  useEffect(() => () => { battery.current = null }, [])
  const batteryAction = liveStatus?.ignoringBatteryOptimizations ? t("Battery settings") : t("Request exemption")
  const handleBattery = async () => {
    if (!android || !liveStatus || battery.current) return
    const ticket = Symbol()
    battery.current = ticket
    setOpeningBattery(true)
    const res = liveStatus.ignoringBatteryOptimizations
      ? await androidLiveUpdateOpenBatterySettings()
      : await androidLiveUpdateRequestBatteryOptimization()
    if (battery.current !== ticket) return
    battery.current = null
    setOpeningBattery(false)
    if (res.alreadyIgnoring) {
      refreshLiveStatus()
      act.notify(t("Battery optimization is already off for this app."))
    } else if (!res.opened) {
      act.notify(t("Open Android settings and select Pi-Remote to change this setting."), "warn")
    }
    // Returning from Settings triggers the normal focus/visibility check.
  }

  const handleTestLiveUpdate = () => {
    if (demoRunning) return
    setStartingDemo(true)
    void (async () => {
      const res = await androidLiveUpdateRunDemo()
      setStartingDemo(false)
      if (res.reason === "notification_permission_denied") {
        act.notify(t("Enable notification permission in system settings first"), "warn")
        return
      }
      if (res.reason === "superseded") return
      refreshLiveStatus()
      if (ios) {
        if (res.ok) {
          act.notify(t("Dynamic Island 4-stage preview started (Working → Thinking → Running → Worked)"))
        } else {
          act.notify(t("In-app live capsule preview started; tap \"Enable Live Activities\" for Dynamic Island"))
        }
      } else if (res.ok) {
        act.notify(
          res.canPostPromoted
            ? t("Fluid Cloud 5-stage preview started (Working → Thinking → Running → Asking → Worked)")
            : t("Android accepted the preview. If it does not appear, check Live Updates in system settings."),
        )
      } else {
        act.notify(t("Android could not start the preview. Check notification and background activity settings."), "warn")
      }
    })()
  }

  const toggleSystemNotify = (checked: boolean) => {
    if (!checked) {
      act.setPref("notifySystem", false)
      return
    }
    if (nativeMobile) {
      void nativeRequestNotificationPermission().then((ok) => {
        if (ok) act.setPref("notifySystem", true)
        else act.notify(t("System notification permission not granted"), "warn")
      })
      return
    }
    if (typeof Notification === "undefined") {
      act.notify(t("This browser doesn’t support system notifications"), "warn")
      return
    }
    if (Notification.permission === "granted") {
      act.setPref("notifySystem", true)
      return
    }
    if (Notification.permission === "denied") {
      act.notify(t("The browser has blocked system notifications. Enable them in site permissions."), "warn")
      return
    }
    void Notification.requestPermission().then((perm) => {
      if (perm === "granted") act.setPref("notifySystem", true)
      else act.notify(t("System notification permission not granted"), "warn")
    })
  }

  const permission = permissionLabel(ios, liveStatus)

  return (
    <MobilePageBody page="notifications">
      {nativeMobile ? (
        <MobileGroup label={ios ? t("Dynamic Island / Live Activities") : t("Fluid Cloud / Live Updates")}>
          {preview !== "idle" && <PiLiveIslandPreview platform={ios ? "ios" : "android"} />}
          <MobileRow
            title={ios ? t("Dynamic Island & Lock Screen") : t("Live status capsule")}
            description={t("By default, live updates show task status and progress only.")}
          >
            <MobileSwitch
              label={ios ? t("Dynamic Island & Lock Screen") : t("Live status capsule")}
              checked={liveEnabled}
              onChange={toggleLiveUpdate}
            />
          </MobileRow>
          {liveEnabled && (
            <MobileRow
              title={t("Show details on the lock screen")}
              description={prefs.privacyMode
                ? t("Privacy mode hides lock screen details.")
                : details.available
                  ? t("Anyone nearby could read the session title, model, reasoning, replies, tasks, commands and questions. Details turn off when you switch sessions or disconnect.")
                  : t("Open a verified, unencrypted session to enable details. Encrypted sessions show status and progress only.")}
            >
              <MobileSwitch
                label={t("Show details on the lock screen")}
                checked={details.enabled}
                disabled={!details.available || prefs.privacyMode}
                onChange={details.change}
              />
            </MobileRow>
          )}
          <MobileRow title={t("System permission")}>
            <span role="status"><MobileStatusLine tone={permission.tone}>{permission.text}</MobileStatusLine></span>
          </MobileRow>
          {android && liveStatus ? (
            <MobileRow
              title={t("Battery optimization")}
              description={t("An exemption may help updates arrive in the background. It can increase battery use.")}
            >
              <MobileValue>{liveStatus.ignoringBatteryOptimizations ? t("Exempt for this app") : t("System default")}</MobileValue>
            </MobileRow>
          ) : null}
          <MobileActionBar>
            {liveStatus === null && (
              <MobileActionButton title={t("Retry")} label={t("Retry")} onClick={refreshLiveStatus} />
            )}
            <MobileActionButton
              title={ios ? t("Enable Live Activities") : t("Enable Live Updates")}
              label={ios ? t("Enable Live Activities") : t("Enable Live Updates")}
              onClick={handleOpenLiveSettings}
            />
            {android && liveStatus ? (
              <MobileActionButton
                title={batteryAction}
                label={batteryAction}
                onClick={() => void handleBattery()}
                disabled={openingBattery}
              />
            ) : null}
            <MobileActionButton
              title={ios ? t("Test Dynamic Island") : t("Test Live Capsule")}
              label={demoRunning ? t("Running demo…") : ios ? t("Test Dynamic Island") : t("Test Live Capsule")}
              disabled={demoRunning}
              onClick={handleTestLiveUpdate}
            />
          </MobileActionBar>
        </MobileGroup>
      ) : null}

      <MobileGroup label={t("When to remind")}>
        <MobileRow title={t("When waiting for your response")}>
          <MobileSwitch
            label={t("Remind me when waiting for your response")}
            checked={prefs.notifyWaiting}
            onChange={(checked) => act.setPref("notifyWaiting", checked)}
          />
        </MobileRow>
        <MobileRow title={t("On error")}>
          <MobileSwitch
            label={t("Remind me on error")}
            checked={prefs.notifyError}
            onChange={(checked) => act.setPref("notifyError", checked)}
          />
        </MobileRow>
        <MobileRow title={t("When task is complete")}>
          <MobileSwitch
            label={t("Remind me when the task is complete")}
            checked={prefs.notifyComplete}
            onChange={(checked) => act.setPref("notifyComplete", checked)}
          />
        </MobileRow>
      </MobileGroup>

      <MobileGroup label={t("Reminder conditions")}>
        <MobileOptionList
          label={t("Reminder conditions")}
          marker="radio"
          value={prefs.notifyOnlyWhenAway ? "away" : "always"}
          options={CONDITION_OPTIONS}
          onChange={(value) => act.setPref("notifyOnlyWhenAway", value === "away")}
        />
      </MobileGroup>

      <MobileGroup label={t("Method")}>
        <MobileRow title={t("Notification sound")}>
          <MobileSwitch
            label={t("Notification sound")}
            checked={prefs.notifySound}
            onChange={(checked) => act.setPref("notifySound", checked)}
          />
        </MobileRow>
        <MobileRow title={t("Unread badge")}>
          <MobileSwitch label={t("Unread badge")} checked={prefs.notifyBadge} onChange={(checked) => act.setPref("notifyBadge", checked)} />
        </MobileRow>
        <MobileRow title={t("System desktop notification")} tooltip={t("Send system notifications through the browser when you leave the page (does not include conversation content)")}>
          <MobileSwitch label={t("System desktop notification")} checked={prefs.notifySystem} onChange={toggleSystemNotify} />
        </MobileRow>
        <MobileReadOnlyRow title={t("Current method")} value={prefs.notifySystem ? t("In-app reminders + system notifications") : t("In-app reminders")} />
      </MobileGroup>
    </MobilePageBody>
  )
}
