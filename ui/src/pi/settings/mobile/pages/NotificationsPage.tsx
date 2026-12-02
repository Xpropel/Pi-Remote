/**
 * 手机端设置 · 通知（整页 ○ 纯本地；未读角标按 ◐ 只读）。
 *
 * 提醒时机 / 提醒条件 / 提示音：浏览器侧实现，改完即写本机偏好。
 * Android 16+ / ColorOS 16+ 原生应用内提供「流体云 / 实时活动」控制与预览；
 * iOS 16.1+ 原生应用内提供「灵动岛 / 实时活动」控制、实时效果预览与系统权限直达入口。
 */
import { useCallback, useEffect, useState } from "react"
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
  readAndroidLiveUpdateEnabled,
  writeAndroidLiveUpdateEnabled,
  type LiveUpdateStatus,
} from "@/platform/liveActivity"
import { useSettings } from "../../SettingsContext.tsx"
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
} from "../atoms.tsx"

const CONDITION_OPTIONS = [
  { value: "away", title: "仅当我不在页面时" },
  { value: "always", title: "总是提醒" },
] as const

export function NotificationsPage() {
  const { prefs, act } = useSettings()
  const android = isAndroidNative()
  const ios = isIosNative()
  const nativeMobile = android || ios
  const [liveEnabled, setLiveEnabled] = useState(() => (nativeMobile ? readAndroidLiveUpdateEnabled() : false))
  const [liveStatus, setLiveStatus] = useState<LiveUpdateStatus | null>(null)
  const [demoRunning, setDemoRunning] = useState(false)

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
    setLiveEnabled(checked)
    writeAndroidLiveUpdateEnabled(checked)
    if (!checked) {
      void androidLiveUpdateClear()
      return
    }
    void androidLiveUpdateRequestPermission().then(() => refreshLiveStatus())
  }

  const handleOpenLiveSettings = () => {
    void (async () => {
      await androidLiveUpdateRequestPermission()
      await androidLiveUpdateOpenSettings()
    })()
  }

  const handleRequestBatteryKeepAlive = () => {
    void (async () => {
      const res = await androidLiveUpdateRequestBatteryOptimization()
      refreshLiveStatus()
      if (res.alreadyIgnoring) {
        act.notify("已允许后台持续运行")
      }
    })()
  }

  const handleTestLiveUpdate = () => {
    if (demoRunning) return
    setDemoRunning(true)
    void (async () => {
      const perm = await androidLiveUpdateRequestPermission()
      if (android && perm && !perm.granted) {
        setDemoRunning(false)
        act.notify("请先在系统设置中开启通知权限", "warn")
        return
      }
      const res = await androidLiveUpdateRunDemo()
      refreshLiveStatus()
      if (ios) {
        if (res.ok) {
          act.notify("已触发灵动岛四阶段演示（Working → Thinking → Running → Worked）")
        } else {
          act.notify("已启动应用内灵动胶囊演示；若未上岛请点「开启灵动岛权限」")
        }
      } else if (res.ok) {
        act.notify(
          res.canPostPromoted
            ? "已触发流体云五阶段演示（Working → Thinking → Running → Asking → Worked）"
            : "已发送实时进度通知；若未上岛请点「开启流体云权限」",
        )
      } else {
        act.notify("无法启动实时活动演示，请检查通知权限", "warn")
      }
      window.setTimeout(() => setDemoRunning(false), 12500)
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
        else act.notify("未授予系统通知权限", "warn")
      })
      return
    }
    if (typeof Notification === "undefined") {
      act.notify("当前浏览器不支持系统通知", "warn")
      return
    }
    if (Notification.permission === "granted") {
      act.setPref("notifySystem", true)
      return
    }
    if (Notification.permission === "denied") {
      act.notify("浏览器已拦截系统通知，请在站点权限中开启", "warn")
      return
    }
    void Notification.requestPermission().then((perm) => {
      if (perm === "granted") act.setPref("notifySystem", true)
      else act.notify("未授予系统通知权限", "warn")
    })
  }

  const liveStatusText = ios
    ? !liveStatus
      ? "检测中…"
      : liveStatus.canPostPromoted
        ? "已就绪 · 支持灵动岛上岛"
        : liveStatus.supported
          ? "需在系统设置开启实时活动"
          : "应用内灵动胶囊模式"
    : !liveStatus
      ? "检测中…"
      : !liveStatus.notificationGranted
        ? "未开启通知权限"
        : liveStatus.supported
          ? liveStatus.canPostPromoted
            ? "已就绪 · 支持流体云上岛"
            : "需在系统设置开启实时活动"
          : "状态栏实时进度模式"

  const liveReady = ios
    ? Boolean(!liveStatus || liveStatus.canPostPromoted || !liveStatus.supported)
    : Boolean(liveStatus?.notificationGranted && (!liveStatus.supported || liveStatus.canPostPromoted))

  return (
    <MobilePageBody page="notifications">
      {nativeMobile ? (
        <MobileGroup label={ios ? "灵动岛 / 实时活动" : "流体云 / 实时活动"}>
          <PiLiveIslandPreview platform={ios ? "ios" : "android"} />
          <MobileRow
            title={ios ? "灵动岛与锁屏实时活动" : "状态栏实时胶囊"}
            tooltip="对话运行时以全英文胶囊显示 Working / Thinking / Running / Asking，展开可看任务进度、实时思考或模型提问，完成后显示 Worked"
          >
            <MobileSwitch
              label={ios ? "灵动岛与锁屏实时活动" : "状态栏实时胶囊"}
              checked={liveEnabled}
              onChange={toggleLiveUpdate}
            />
          </MobileRow>
          <MobileRow title="系统授权状态">
            <MobileStatusLine tone={liveReady ? "online" : "offline"}>{liveStatusText}</MobileStatusLine>
          </MobileRow>
          {android && liveStatus ? (
            <MobileRow
              title="后台保活状态"
              tooltip="允许后台运行可防止 ColorOS 切后台 5 秒后冻结动画与完成回调"
            >
              <MobileStatusLine tone={liveStatus.ignoringBatteryOptimizations ? "online" : "offline"}>
                {liveStatus.ignoringBatteryOptimizations ? "已开启 · 切后台持续动画" : "建议开启 · 防止切后台暂停"}
              </MobileStatusLine>
            </MobileRow>
          ) : null}
          <MobileActionBar>
            <MobileActionButton
              title={ios ? "开启灵动岛权限" : "开启流体云权限"}
              label={ios ? "开启灵动岛权限" : "开启流体云权限"}
              onClick={handleOpenLiveSettings}
            />
            {android && liveStatus && !liveStatus.ignoringBatteryOptimizations ? (
              <MobileActionButton
                title="允许后台保活"
                label="允许后台保活"
                onClick={handleRequestBatteryKeepAlive}
              />
            ) : null}
            <MobileActionButton
              title={ios ? "测试灵动岛" : "测试流体云"}
              label={demoRunning ? "演示中…" : ios ? "测试灵动岛" : "测试流体云"}
              disabled={demoRunning}
              onClick={handleTestLiveUpdate}
            />
          </MobileActionBar>
        </MobileGroup>
      ) : null}

      <MobileGroup label="提醒时机">
        <MobileRow title="等你回答时">
          <MobileSwitch
            label="等你回答时提醒"
            checked={prefs.notifyWaiting}
            onChange={(checked) => act.setPref("notifyWaiting", checked)}
          />
        </MobileRow>
        <MobileRow title="出错时">
          <MobileSwitch
            label="出错时提醒"
            checked={prefs.notifyError}
            onChange={(checked) => act.setPref("notifyError", checked)}
          />
        </MobileRow>
        <MobileRow title="任务完成时">
          <MobileSwitch
            label="任务完成时提醒"
            checked={prefs.notifyComplete}
            onChange={(checked) => act.setPref("notifyComplete", checked)}
          />
        </MobileRow>
      </MobileGroup>

      <MobileGroup label="提醒条件">
        <MobileOptionList
          label="提醒条件"
          marker="radio"
          value={prefs.notifyOnlyWhenAway ? "away" : "always"}
          options={CONDITION_OPTIONS}
          onChange={(value) => act.setPref("notifyOnlyWhenAway", value === "away")}
        />
      </MobileGroup>

      <MobileGroup label="方式">
        <MobileRow title="提示音">
          <MobileSwitch
            label="提示音"
            checked={prefs.notifySound}
            onChange={(checked) => act.setPref("notifySound", checked)}
          />
        </MobileRow>
        <MobileRow title="未读角标">
          <MobileSwitch label="未读角标" checked={prefs.notifyBadge} onChange={(checked) => act.setPref("notifyBadge", checked)} />
        </MobileRow>
        <MobileRow title="系统桌面通知" tooltip="离开页面时通过浏览器发送系统通知（不含对话正文）">
          <MobileSwitch label="系统桌面通知" checked={prefs.notifySystem} onChange={toggleSystemNotify} />
        </MobileRow>
        <MobileReadOnlyRow title="当前方式" value={prefs.notifySystem ? "应用内提醒 + 系统通知" : "应用内提醒"} />
      </MobileGroup>
    </MobilePageBody>
  )
}
