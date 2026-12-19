import { useEffect, useRef, useState } from "react"
import { commandErrorText } from "@/pi/containers/cShared"
import { useSettings } from "../SettingsContext.tsx"
import { parsePreventSleepData, preventSleepViewOf, type PreventSleepState } from "./deviceBehavior.ts"
import { settingsFallbackDeviceIdOf, settingsRunCommand, type SettingsRelayLike } from "./settingsWrite.ts"
import { t, tpl } from "../../../i18n/index.ts"

export interface PreventSleepQueryLike {
  phase: "idle" | "loading" | "ready" | "error"
  data: unknown
  error?: string
  reload: () => void
}

export function usePreventSleepToggle(
  relay: SettingsRelayLike,
  ready: boolean,
  query: PreventSleepQueryLike,
) {
  const { act } = useSettings()
  const deviceKey = settingsFallbackDeviceIdOf(relay) ?? relay.selectedDeviceId ?? ""
  const [optimistic, setOptimistic] = useState<{ key: string; state: PreventSleepState; baseData: unknown } | null>(null)
  const [saving, setSaving] = useState(false)
  const queryDataRef = useRef(query.data)
  queryDataRef.current = query.data

  useEffect(() => {
    setOptimistic(null)
    setSaving(false)
  }, [deviceKey])

  // Clear optimistic overlay as soon as query.reload() delivers a fresh data reference.
  useEffect(() => {
    setOptimistic((cur) => (cur && cur.baseData !== query.data ? null : cur))
  }, [query.data])

  const queryState = parsePreventSleepData(query.data)
  const effectiveState =
    optimistic && optimistic.key === deviceKey && optimistic.baseData === query.data ? optimistic.state : queryState
  const view = preventSleepViewOf({
    ready,
    phase: query.phase,
    errorText: query.error || undefined,
    state: effectiveState,
    saving,
  })

  const toggle = async (nextEnabled: boolean) => {
    if (view.disabled) return
    setSaving(true)
    try {
      const result = await settingsRunCommand(relay, "set_prevent_sleep", { enabled: nextEnabled })
      const nextState = parsePreventSleepData(result) ?? {
        supported: true,
        enabled: nextEnabled,
        active: nextEnabled,
        tool: effectiveState?.tool ?? null,
      }
      setOptimistic({ key: deviceKey, state: nextState, baseData: queryDataRef.current })
      query.reload()
      act.notify(nextEnabled ? t("Sleep prevention enabled on the controlled device") : t("Sleep prevention disabled on the controlled device"))
    } catch (error) {
      act.notify(tpl`Failed to update sleep-prevention settings: ${commandErrorText(error)}`, "bad")
    } finally {
      setSaving(false)
    }
  }

  return { ...view, toggle }
}
