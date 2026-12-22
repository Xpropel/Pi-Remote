import { useEffect, useState } from "react"
import { PiHostDiagDialog } from "@/components/pi/composer"
import { formatHostDiag, hostDiagUnavailableOf, hostDiagViewOf, normalizeHostDiag, type HostDiag } from "@/pi/model/hostDiag"
import { copyToClipboard } from "./cShared"
import { closePiDialog, PI_UI_IDS, piDialogOf, piLayoutOf, type PiContainerProps, type Relay } from "./types"
import { t } from "../../i18n/index.ts"

/**
 * Host diagnostics (design B07 "Settings > Devices > <device> > Diagnostics", PLAN §7.3 settings/dialog row; P5 round 2, review P5-R1-1).
 * Opened when piDialogOf(p)?.id === PI_UI_IDS.hostDiag, arg = deviceId (from device rows in Settings). Desktop renders in shell overlay slot (DialogsContainer);
 * mobile renders in sheet slot (SettingsContainer hosts its own sheet; other pages go through PhoneApp DialogsContainer).
 * Data: relay.runDeviceCommand(deviceId, "get_host_diag"), a read-only device-level command (READONLY_DEVICE_COMMANDS in relay/commands.js),
 * addressed by device without needing an open session, so any online device works (relay.getHostDiag() only queries the selected one). State layer untouched.
 * Matches legacy conversation/HostDiagView.tsx (pure helpers in pi/model/hostDiag.ts): skip when offline/disconnected; distinguish unsupported, error, and refresh failure.
 */

type DiagResult = { sig: string; phase: "ready" | "error"; data: unknown; error: unknown }

/** Fetch get_host_diag once (deviceId null = skip); reload fetches again. last = previous successful result (kept during refresh / refresh failure) */
function useHostDiag(run: Relay["runDeviceCommand"], deviceId: string | null) {
  const [nonce, setNonce] = useState(0)
  const [result, setResult] = useState<DiagResult | null>(null)
  const [last, setLast] = useState<HostDiag | null>(null)
  const sig = `${deviceId ?? ""}|${nonce}`
  useEffect(() => {
    if (!deviceId) return
    let alive = true
    Promise.resolve()
      .then(() => run(deviceId, "get_host_diag"))
      .then(
        (data) => {
          if (!alive) return
          setResult({ sig, phase: "ready", data, error: null })
          setLast(normalizeHostDiag(data))
        },
        (error: unknown) => {
          if (alive) setResult({ sig, phase: "error", data: undefined, error })
        },
      )
    return () => {
      alive = false
    }
  }, [run, deviceId, sig])
  const fresh = !!deviceId && result?.sig === sig
  return {
    phase: !deviceId ? ("idle" as const) : fresh && result ? result.phase : ("loading" as const),
    data: fresh ? result?.data : undefined,
    error: fresh ? result?.error : null,
    last,
    reload: () => setNonce((n) => n + 1),
  }
}

function HostDiagBody(props: PiContainerProps & { deviceId: string }) {
  const { relay, deviceId } = props
  const device = relay.devices.find((d) => d.id === deviceId) ?? null
  const unavailable = hostDiagUnavailableOf({ authed: relay.authed, browserOnline: relay.browserOnline, device })
  const res = useHostDiag(relay.runDeviceCommand, unavailable ? null : deviceId)
  const view = hostDiagViewOf({ unavailable, phase: res.phase, data: res.data, error: res.error, last: res.last })
  const [copied, setCopied] = useState<{ data: unknown; text: string } | null>(null)
  const copy = () => {
    if (view.kind !== "ready") return
    setCopied(null)
    void copyToClipboard(formatHostDiag(view.diag)).then((ok) => {
      setCopied({ data: res.data, text: ok ? t("Host diagnostics copied") : t("Copy failed: browser does not allow clipboard access") })
    })
  }
  return (
    <PiHostDiagDialog
      viewport={piLayoutOf(props.variant)}
      subtitle={device?.name ?? null}
      view={view}
      onRetry={res.reload}
      onRefresh={res.reload}
      copyNote={copied && res.data && copied.data === res.data ? copied.text : undefined}
      onCopy={copy}
      onOpenChange={(next) => {
        if (!next) closePiDialog(props)
      }}
    />
  )
}

/** Render nothing when closed; reset when switching devices (key = device id) */
export function HostDiagContainer(props: PiContainerProps) {
  const open = piDialogOf(props)
  if (open?.id !== PI_UI_IDS.hostDiag || !open.arg) return null
  return <HostDiagBody key={JSON.stringify([props.relay.relayUrl, open.arg])} {...props} deviceId={open.arg} />
}
