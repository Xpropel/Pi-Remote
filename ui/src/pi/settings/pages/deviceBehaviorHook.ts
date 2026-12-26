import { useLayoutEffect, useRef, useState } from "react"
import { commandErrorText } from "@/pi/containers/cShared"
import { useSettings } from "../SettingsContext.tsx"
import { parsePreventSleepData, preventSleepViewOf } from "./deviceBehavior.ts"
import { settingsRunCommand, type SettingsRelayLike } from "./settingsWrite.ts"
import type { SettingsCommandState } from "./settingsWriteHooks.ts"
import { t, tpl } from "../../../i18n/index.ts"

export function usePreventSleepToggle(
  relay: SettingsRelayLike,
  ready: boolean,
  query: SettingsCommandState,
) {
  const { act } = useSettings()
  // The reload callback is stable for a single visit to this command's
  // target. A late response cannot complete another device's pending save.
  const { reload } = query
  const [saving, setSaving] = useState<{ reload: typeof reload } | null>(null)
  const pending = useRef<typeof saving>(null)
  useLayoutEffect(() => () => { pending.current = null }, [reload])
  const state = parsePreventSleepData(query.data)
  const view = preventSleepViewOf({
    ready, phase: query.phase, errorText: query.error || undefined, state,
    saving: saving?.reload === reload,
  })

  const toggle = async (nextEnabled: boolean) => {
    if (view.disabled || pending.current || relay.settingsSession?.current() === false) return
    const request = { reload }
    pending.current = request
    setSaving(request)
    try {
      const result = await settingsRunCommand(relay, "set_prevent_sleep", { enabled: nextEnabled })
      if (pending.current !== request || relay.settingsSession?.current() === false) return
      reload(parsePreventSleepData(result) ?? {
        supported: true, enabled: nextEnabled, active: nextEnabled, tool: state?.tool ?? null,
      })
      act.notify(nextEnabled ? t("Sleep prevention enabled on the controlled device") : t("Sleep prevention disabled on the controlled device"))
    } catch (error) {
      if (pending.current === request && relay.settingsSession?.current() !== false) {
        act.notify(tpl`Failed to update sleep-prevention settings: ${commandErrorText(error)}`, "bad")
      }
    } finally {
      if (pending.current === request) {
        pending.current = null
        setSaving(null)
      }
    }
  }

  return { ...view, toggle }
}
