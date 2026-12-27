/**
 * Mobile settings · Notifications (whole page is local; unread badge is read-only).
 *
 * Timing / condition / sound: browser-side prefs persisted locally immediately.
 * Android 16+ / ColorOS 16+ native apps provide Fluid Cloud / Live Updates controls and preview;
 * iOS 16.1+ native apps provide Dynamic Island / Live Activities controls, live preview, and system settings link.
 */
import { useCallback, useContext, useEffect, useState, useSyncExternalStore } from "react"
import { isAndroidNative, isIosNative } from "@/relay/relayEndpoint"
import { nativeRequestNotificationPermission } from "@/platform/android"
import { PiLiveIslandPreview } from "@/components/pi/shell"
import {
  androidLiveUpdateClear,
  androidLiveUpdateGetStatus,
  androidLiveUpdateOpenSettings,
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

export function NotificationsPage() {
  const { prefs, act } = useSettings()
  const details = useContext(LiveDetailContext)
  const android = isAndroidNative()
  const ios = isIosNative()
  const nativeMobile = android || ios
  const [liveEnabled, setLiveEnabled] = useState(() => (nativeMobile ? readAndroidLiveUpdateEnabled() : false))
  const preview = useSyncExternalStore(subscribeLiveCapsule, previewState, () => "idle")
  useEffect(() => nativeMobile ? watchLiveUpdates(setLiveEnabled) : undefined, [nativeMobile])
  const [liveStatus, setLiveStatus] = useState<LiveUpdateStatus | null>(null)
  const [startingDemo, setStartingDemo] = useState(false)
  const demoRunning = startingDemo || preview === "demo"

  const refreshLiveStatus = useCallback(() => {
    if (!nativeMobile) return
    void androidLiveUpdateGetStatus().then((st) => {
      if (st) setLiveStatus(st)
    })
  }, [nativeMobile])

  useEffect(() => {
    if (!nativeMobile) return
    refreshLiveStatus()
    const onFocus = () => refreshLiveStatus()
    window.addEventListener("focus", onFocus)
    document.addEventListener("visibilitychange", onFocus)
    return () => {
      window.removeEventListener("focus", onFocus)
      document.removeEventListener("visibilitychange", onFocus)
    }
  }, [nativeMobile, refreshLiveStatus])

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

  const handleRequestBatteryKeepAlive = () => {
    void (async () => {
      const res = await androidLiveUpdateRequestBatteryOptimization()
      refreshLiveStatus()
      if (res.alreadyIgnoring) {
        act.notify(t("Battery optimization is already off for this app."))
      } else if (!res.opened) {
        act.notify(t("Open Android settings and select Pi-Remote to change this setting."), "warn")
      }
    })()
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

  const liveStatusText = ios
    ? !liveStatus
      ? t("Checking…")
      : liveStatus.canPostPromoted
        ? t("Ready · Dynamic Island active")
        : liveStatus.supported
          ? t("Enable Live Updates in system settings")
          : t("In-app live capsule mode")
    : !liveStatus
      ? t("Checking…")
      : !liveStatus.notificationGranted
        ? t("Notification permission off")
        : liveStatus.supported
          ? liveStatus.canPostPromoted
            ? t("Ready · Live Updates active")
            : t("Enable Live Updates in system settings")
          : t("Standard live progress notification")

  const liveReady = ios
    ? Boolean(!liveStatus || liveStatus.canPostPromoted || !liveStatus.supported)
    : Boolean(liveStatus?.notificationGranted && (!liveStatus.supported || liveStatus.canPostPromoted))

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
            <MobileStatusLine tone={liveReady ? "online" : "offline"}>{liveStatusText}</MobileStatusLine>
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
            <MobileActionButton
              title={ios ? t("Enable Live Activities") : t("Enable Live Updates")}
              label={ios ? t("Enable Live Activities") : t("Enable Live Updates")}
              onClick={handleOpenLiveSettings}
            />
            {android && liveStatus && !liveStatus.ignoringBatteryOptimizations ? (
              <MobileActionButton
                title={t("Request exemption")}
                label={t("Request exemption")}
                onClick={handleRequestBatteryKeepAlive}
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
