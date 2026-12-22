import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { t } from "../../../i18n/index.ts"
import type { SettingsRelayLike } from "./settingsWrite.ts"

export function settingsSessionKey(relay?: Pick<SettingsRelayLike, "settingsSession" | "sidebarOwner"> | null): string {
  return JSON.stringify([relay?.sidebarOwner?.relayId, relay?.sidebarOwner?.accountId, relay?.settingsSession?.id])
}

export function sameSettingsSession(a?: SettingsRelayLike | null, b?: SettingsRelayLike | null): boolean {
  return !!a && !!b && settingsSessionKey(a) === settingsSessionKey(b) && a.settingsSession?.current() !== false
}

/** A dialog's subject must survive both confirmation and the asynchronous
 * status read. Closing it or leaving this view retires that exact request. */
export function useSettingsOperationTarget(relay: SettingsRelayLike | null | undefined, deviceId: string | null) {
  const target = JSON.stringify([settingsSessionKey(relay), deviceId])
  const stamp = useMemo(() => ({ target }), [target])
  const [request, setRequest] = useState<{ stamp: typeof stamp } | null>(null)
  const active = useRef<typeof request>(null)
  const confirmOpen = request?.stamp === stamp
  const setConfirmOpen = useCallback((open: boolean) => {
    active.current = open ? { stamp } : null
    setRequest(active.current)
  }, [stamp])
  useLayoutEffect(() => () => { active.current = null }, [stamp])
  const checkTarget = useCallback(() => {
    if (!request || request !== active.current || request.stamp !== stamp || relay?.settingsSession?.current() === false) {
      throw new Error(t("The selected computer changed. Review the target before continuing."))
    }
  }, [request, relay, stamp])
  return { confirmOpen, setConfirmOpen, checkTarget }
}
