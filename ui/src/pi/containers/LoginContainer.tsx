import { useLayoutEffect, useRef, useState, type ChangeEvent } from "react"
import { ModePicker } from "../team/ModeGate"
import { useFromTeam } from "../team/mode"
import { LanguagePicker } from "./LanguagePicker.tsx"
import { PiLoginCard } from "@/components/pi/shell/PiLoginCard"
import { PiPhonePage } from "@/components/pi/shared/PiShell"
import { PiUndoToast } from "@/components/pi/shared/PiFeedback"
import { usePiFrame } from "@/components/pi/shared/frame"
import { usePiStatic } from "@/components/pi/shared/layers"
import { addressKey, changeRelayAddress, looksLikeViewerToken, type RelayLoginFields } from "@/relay/loginForm"
import { wsUrl } from "@/relay/targetUrl"
import { rosterLimitText } from "@/relay/flowNotice"
import { shouldAutoOpenDeviceHub, writeDeviceHubPicked } from "@/pi/model/initialView"
import { readPiSettingsPrefs } from "@/pi/model/settingsHost"
import {
  hasTeamCredential,
  teamCredentialHint,
  isIosNative,
  isNativeApp,
  parseRelayInput,
  relayDisplayHostFromUrl,
  type RelayServerProfile,
} from "@/relay/relayEndpoint"
import { dismissNativeLaunchLink, nativeHapticConfirm, nativeHapticTap, nativeHapticWarn, nativePickAndScanQrPhoto, nativeReadClipboardText } from "@/platform/android"
import { watchAppVisibility } from "@/platform/appVisibility"
import type { PiContainerProps, Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/** A photo picker can return before Android reports the app is active.
 * Keep just the selected file while suspended. Each foreground attempt
 * owns its own decoder, and a new form interaction retires the selection. */
function decodeLoginPhoto(file: File, signal: AbortSignal) {
  return new Promise<string | null>(resolve => {
    let attempt: AbortController | undefined
    const finish = (value: string | null) => {
      unwatch()
      signal.removeEventListener("abort", cancel)
      resolve(value)
    }
    const cancel = () => {
      attempt?.abort()
      finish(null)
    }
    const unwatch = watchAppVisibility(visible => {
      if (!visible || signal.aborted) {
        attempt?.abort()
        return
      }
      const current = new AbortController()
      attempt = current
      // Opening the QR chooser already loads this module. Manual login
      // remains independent of the optional image decoder.
      void import("@/components/pi/shell/qrImageDecode")
        .then(({ decodeQrFromImageFile }) => decodeQrFromImageFile(file, current.signal))
        .catch(() => null)
        .then(value => {
          if (!current.signal.aborted) finish(value)
        })
    })
    if (signal.aborted) cancel()
    else signal.addEventListener("abort", cancel, { once: true })
  })
}

/**
 * Login (plan section 7.1 login, lane a): PiLoginCard + relay.login / authError; "Connect" enables only when trimmed token is non-empty (design section 9.2).
 * A successful token handshake binds the credential to its exact server. Rejection forgets only a matching credential.
 * Footnote relay URL precedence matches useRelay wsUrl (custom server > VITE_RELAY_URL > same origin > 127.0.0.1:7002).
 * Native Android app expands server picker and paste/QR actions by default; web stays minimal and expands on "Switch server".
 */
export function LoginContainer(props: Pick<PiContainerProps, "act" | "variant" | "onReviewPair"> & {
  prepare?: () => void
  relay: Pick<Relay, "customRelayUrl" | "relayUrl" | "savedServers" | "removeSavedServer" |
    "restoreSavedServer" | "login" | "switchServer" | "authError">
}) {
  const { relay, act, variant } = props
  const frame = usePiFrame()
  const isStatic = usePiStatic()
  const native = isNativeApp()
  const activeUrl = relay.customRelayUrl ?? relay.relayUrl ?? ""
  const fromTeam = useFromTeam()
  const initialAddress = fromTeam && !activeUrl ? "" : wsUrl(activeUrl)
  const [serverEditable, setServerEditable] = useState(() => native || fromTeam || !!activeUrl)
  const [serverValue, setServerValue] = useState(initialAddress)
  const selected = serverEditable ? addressKey(serverValue) : initialAddress
  const host = selected ? relayDisplayHostFromUrl(selected) : ""
  const [serverError, setServerError] = useState("")
  const [pair, setPair] = useState<{ address: string; code: string } | null>(null)
  const [value, setValue] = useState("")
  const [qrControls, setQrControls] = useState<typeof import("@/components/pi/shell/PiQrScannerModal")>()
  const { PiQrScannerModal, PiQrSourceSheet } = qrControls ?? {}
  const [qrChoiceOpen, setQrChoiceOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [qrDecoding, setQrDecoding] = useState(false)
  const [deletedServer, setDeletedServer] = useState<RelayServerProfile | null>(null)
  const undoTimerRef = useRef<number | null>(null)
  const qrFileInputRef = useRef<HTMLInputElement | null>(null)

  // A scan can resolve long after a person edits the form or moves to a
  // different login. Only the latest interaction can supply credentials.
  const read = useRef<AbortController | null>(null)
  const cancelRead = () => {
    if (native) dismissNativeLaunchLink()
    if (!read.current) return
    read.current.abort()
    read.current = null
    setQrDecoding(false)
  }
  const beginRead = (album: boolean) => {
    if (native) dismissNativeLaunchLink()
    read.current?.abort()
    const controller = new AbortController()
    read.current = controller
    setQrDecoding(album)
    return controller.signal
  }

  useLayoutEffect(
    () => () => {
      read.current?.abort()
      if (undoTimerRef.current != null) window.clearTimeout(undoTimerRef.current)
    },
    [],
  )

  const handleDeleteServer = (id: string) => {
    cancelRead()
    const found = (relay.savedServers ?? []).find((s) => s.id === id) ?? null
    relay.removeSavedServer?.(id)
    if (!found) return
    void nativeHapticWarn()
    if (selected === found.url) {
      setValue("")
      setPair(null)
    }
    setDeletedServer({ ...found, token: undefined })
    if (undoTimerRef.current != null) window.clearTimeout(undoTimerRef.current)
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null
      setDeletedServer(null)
    }, 4000)
  }

  const handleUndoDeleteServer = () => {
    cancelRead()
    if (!deletedServer) return
    if (undoTimerRef.current != null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    const restore = deletedServer
    setDeletedServer(null)
    void nativeHapticConfirm()
    // Undo restores the saved address only. Another relay or a new pairing
    // may already be in the form, even if the removed entry was selected.
    relay.restoreSavedServer?.(restore)
  }

  const showScanOptions = async () => {
    if (qrControls) {
      cancelRead()
      setQrChoiceOpen(true)
      return
    }
    const signal = beginRead(true)
    try {
      const controls = await import("@/components/pi/shell/PiQrScannerModal")
      if (signal.aborted) return
      setQrControls(controls)
      setQrChoiceOpen(true)
    } catch {
      if (!signal.aborted) setServerError(t("Camera QR scanning is unavailable here; paste a link instead."))
    } finally {
      if (!signal.aborted) setQrDecoding(false)
    }
  }

  const handleChooseCamera = () => {
    cancelRead()
    setQrChoiceOpen(false)
    setQrOpen(true)
  }

  const handleChooseAlbum = () => {
    setQrChoiceOpen(false)
    setQrOpen(false)
    if (isIosNative()) {
      setServerError("")
      const signal = beginRead(true)
      void nativePickAndScanQrPhoto()
        .then((res) => {
          if (signal.aborted) return
          if (res.handled) {
            if (res.ok && res.text) {
              void nativeHapticTap()
              applyScannedOrPasted(res.text, { autoSubmit: true })
            } else if (res.notFound || (!res.cancelled && res.error)) {
              setServerError(t("No QR code found in the image. Please choose a clearer image or paste the link instead."))
            }
            return
          }
          // Fallback to standard file input if native plugin is unavailable
          qrFileInputRef.current?.click()
        })
        .catch(() => {
          if (!signal.aborted) setServerError(t("No QR code found in the image. Please choose a clearer image or paste the link instead."))
        })
        .finally(() => {
          if (!signal.aborted) setQrDecoding(false)
        })
      return
    }
    // Trigger file chooser synchronously inside the click handler so mobile WebViews allow opening the Photo Picker.
    qrFileInputRef.current?.click()
  }

  const handleQrImageChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ""
    if (!file) return
    setServerError("")
    const signal = beginRead(true)
    void decodeLoginPhoto(file, signal)
      .then((decoded) => {
        if (signal.aborted) return
        if (decoded) {
          void nativeHapticTap()
          applyScannedOrPasted(decoded, { autoSubmit: true })
        } else {
          setServerError(t("No QR code found in the image. Please choose a clearer image or paste the link instead."))
        }
      })
      .catch(() => {
        if (!signal.aborted) setServerError(t("No QR code found in the image. Please choose a clearer image or paste the link instead."))
      })
      .finally(() => {
        if (!signal.aborted) setQrDecoding(false)
      })
  }

  const finishAfterLogin = (effectiveToken: string, review?: string) => {
    if (review && props.onReviewPair) {
      props.onReviewPair(review)
      return
    }
    writeDeviceHubPicked(false, typeof sessionStorage === "undefined" ? null : sessionStorage)
    const search = typeof location === "undefined" ? "" : location.search
    const startView = readPiSettingsPrefs(typeof localStorage === "undefined" ? null : localStorage).startView
    if (
      shouldAutoOpenDeviceHub({
        isProduct: frame.mode === "product",
        isStatic,
        token: effectiveToken,
        search,
        hubPicked: false,
        startView,
      })
    ) {
      act.openDeviceHub()
    }
  }

  const updateAddress = (form: RelayLoginFields) => {
    setServerValue(form.address)
    setValue(form.token)
    setServerError(form.error)
    setPair(form.pairCode ? { address: form.address, code: form.pairCode } : null)
  }

  const applyScannedOrPasted = (raw: string, opts?: { autoSubmit?: boolean }) => {
    const text = raw.trim()
    if (!text) return
    if (looksLikeViewerToken(text)) {
      setValue(text)
      setServerError("")
      return
    }
    const parsed = parseRelayInput(text)
    setServerEditable(true)
    if ("error" in parsed) {
      setPair(null)
      setValue("")
      setServerError(parsed.error)
      return
    }
    updateAddress({ address: parsed.wsUrl, token: parsed.token ?? "", error: "", pairCode: parsed.pairCode })
    if (!parsed.token) return
    if (opts?.autoSubmit && !isStatic) {
      const switched = relay.switchServer?.(parsed.wsUrl, {
        token: parsed.token,
        ...(parsed.name ? { name: parsed.name } : {}),
      })
      if (switched && !switched.ok) {
        setServerError(switched.error)
        return
      }
      finishAfterLogin(parsed.token, switched?.ok && switched.url === parsed.wsUrl ? parsed.pairCode : undefined)
    }
  }

  const handleAddress = (next: string) => {
    cancelRead()
    if (next.length - serverValue.length > 1 && looksLikeViewerToken(next)) {
      setValue(next.trim())
      setServerError("")
      return
    }
    updateAddress(changeRelayAddress(serverValue, value, next))
  }

  const toggleEditor = () => {
    cancelRead()
    if (serverEditable && selected !== initialAddress) setValue("")
    setPair(null)
    setServerValue(initialAddress)
    setServerError("")
    setServerEditable(prev => !prev)
  }

  const handlePasteLink = () => {
    const signal = beginRead(false)
    void (async () => {
      const nativeText = await nativeReadClipboardText()
      if (signal.aborted) return
      if (nativeText !== null) {
        if (nativeText.trim()) applyScannedOrPasted(nativeText)
        else setServerError(t("Clipboard is empty"))
        return
      }
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        try {
          const text = await navigator.clipboard.readText()
          if (signal.aborted) return
          if (text.trim()) applyScannedOrPasted(text)
          else setServerError(t("Clipboard is empty"))
          return
        } catch {
          /* fall through */
        }
      }
      if (!signal.aborted) setServerError(t("Unable to read clipboard; long-press the input field to paste manually"))
    })()
  }

  const handlePickServer = (profile: RelayServerProfile) => {
    cancelRead()
    setPair(null)
    setServerValue(profile.url)
    setServerError("")
    setValue(profile.token || "")
  }

  const handleSubmit = () => {
    cancelRead()
    let effectiveToken = value.trim()
    if (hasTeamCredential(effectiveToken)) {
      setValue("")
      setServerError(teamCredentialHint())
      return
    }
    if (serverEditable) {
      const parsed = parseRelayInput(serverValue)
      if ("error" in parsed) {
        setServerError(parsed.error)
        return
      }
      setServerError("")
      if (!effectiveToken && parsed.token) {
        effectiveToken = parsed.token
        setValue(effectiveToken)
      }
      const switched = relay.switchServer?.(parsed.wsUrl, {
        token: effectiveToken,
        ...(parsed.name ? { name: parsed.name } : {}),
      })
      if (switched && !switched.ok) {
        setServerError(switched.error)
        return
      }
      finishAfterLogin(effectiveToken, switched?.ok && pair?.address === switched.url ? pair.code : undefined)
    } else {
      relay.login(effectiveToken)
      finishAfterLogin(effectiveToken)
    }
  }

  const card = (
    <PiLoginCard
      variant={variant}
      modePicker={<ModePicker />}
      relayHost={host}
      state={value.trim() ? "typing" : relay.authError || (!serverEditable && serverError) ? "error" : "empty"}
      value={value}
      onValueChange={(next) => {
        cancelRead()
        if (next.includes("://")) applyScannedOrPasted(next)
        else { setValue(next); setServerError("") }
      }}
      serverEditable={serverEditable}
      serverValue={serverValue}
      onServerChange={handleAddress}
      serverError={serverError || undefined}
      onCancelPair={pair && pair.address === selected ? () => {
        cancelRead()
        setPair(null)
      } : undefined}
      savedServers={relay.savedServers}
      onPickServer={handlePickServer}
      onDeleteServer={relay.removeSavedServer ? handleDeleteServer : undefined}
      onPasteLink={handlePasteLink}
      onScanQr={showScanOptions}
      scanningQr={qrDecoding}
      onToggleServerEdit={native || (fromTeam && !activeUrl) ? undefined : toggleEditor}
      onSubmit={handleSubmit}
      onConnectIntent={props.prepare}
      errorText={!serverEditable && serverError ? serverError : relay.authError === rosterLimitText() ? relay.authError : relay.authError ? tpl`${relay.authError} ${t("Check the server address and enter its viewer token again.")}` : undefined}
    />
  )
  const qrChoiceSheet = PiQrSourceSheet && !qrOpen && (
    <PiQrSourceSheet
      open={qrChoiceOpen}
      onOpenChange={setQrChoiceOpen}
      onSelectCamera={handleChooseCamera}
      onSelectAlbum={handleChooseAlbum}
      busy={qrDecoding}
    />
  )
  const scanner = (
    <>
      <input
        ref={qrFileInputRef}
        type="file"
        accept="image/*"
        hidden
        data-cw-id="pi-qr-album-input"
        onChange={handleQrImageChange}
      />
      {PiQrScannerModal && (
        <PiQrScannerModal
          open={qrOpen}
          onClose={() => setQrOpen(false)}
          onDetected={(decoded) => {
            void nativeHapticTap()
            applyScannedOrPasted(decoded, { autoSubmit: true })
          }}
          onPickPhoto={handleChooseAlbum}
        />
      )}
      {deletedServer && (
        <PiUndoToast
          message={tpl`Removed ${deletedServer.name || deletedServer.host}`}
          undoLabel={t("Undo")}
          onUndo={handleUndoDeleteServer}
          onDismiss={() => {
            if (undoTimerRef.current != null) {
              window.clearTimeout(undoTimerRef.current)
              undoTimerRef.current = null
            }
            setDeletedServer(null)
          }}
        />
      )}
    </>
  )
  if (variant === "phone") {
    return (
      <PiPhonePage
        className="pi-hub-surface"
        contentClassName="flex min-h-full flex-col justify-center px-5 pt-16 pb-10"
        sheet={qrChoiceSheet}
      >
        <LanguagePicker />
        {card}
        {scanner}
      </PiPhonePage>
    )
  }
  return (
    <div className="pi-hub-surface absolute inset-0 flex flex-col items-center overflow-y-auto pt-16 pb-14 [&>form]:my-auto [&>form]:shrink-0">
      <LanguagePicker />
      {card}
      {qrChoiceSheet}
      {scanner}
    </div>
  )
}
