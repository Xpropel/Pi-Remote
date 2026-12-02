import { useEffect, useRef, useState, type ChangeEvent } from "react"
import { LanguagePicker } from "./LanguagePicker.tsx"
import { PiLoginCard, PiQrScannerModal, PiQrSourceSheet } from "@/components/pi/shell"
import { decodeQrFromImageFile } from "@/components/pi/shell/qrImageDecode"
import { PiPhonePage, PiUndoToast, usePiFrame, usePiStatic } from "@/components/pi/shared"
import { relayHostOf } from "@/pi/model/boot"
import { shouldAutoOpenDeviceHub, writeDeviceHubPicked } from "@/pi/model/deviceHub"
import { readPiSettingsPrefs } from "@/pi/model/settingsHost"
import {
  isIosNative,
  isNativeApp,
  parseRelayInput,
  readActiveRelayUrl,
  relayDisplayHostFromUrl,
  saveServerProfile,
  type RelayServerProfile,
} from "@/relay/relayEndpoint"
import { nativeHapticConfirm, nativeHapticTap, nativeHapticWarn, nativePickAndScanQrPhoto, nativeReadClipboardText } from "@/platform/android"
import type { PiContainerProps } from "./types"

/**
 * 登录（plan §7.1 login，a 线）：PiLoginCard + relay.login / authError；token 去空白后非空才能点"连接"（design §9.2）。
 * auth → auth_result；失败后 relay 清掉本地 token（4003）并写 authError，这里在输入框下红字说明。token 只在输入框和 relay.login 里，不进日志。
 * 脚注的 relay 地址口径同 useRelay 的 wsUrl（已选自定义服务器 > VITE_RELAY_URL > 同源 > 127.0.0.1:7002）。
 * 安卓 App 内默认展开服务器地址选择与粘贴/扫码填入；Web 端默认保持极简，可按需点「切换服务器」展开。
 */
export function LoginContainer(props: PiContainerProps) {
  const { relay, act, variant } = props
  const frame = usePiFrame()
  const isStatic = usePiStatic()
  const native = isNativeApp()
  const activeUrl = relay.relayUrl || readActiveRelayUrl()
  const host = activeUrl
    ? relayDisplayHostFromUrl(activeUrl)
    : native
      ? ""
      : relayHostOf(import.meta.env.VITE_RELAY_URL, location)
  const [serverEditable, setServerEditable] = useState(() => native || !!activeUrl)
  const [serverValue, setServerValue] = useState(() => activeUrl || (native ? "" : host))
  const [serverError, setServerError] = useState("")
  const [value, setValue] = useState("")
  const [qrChoiceOpen, setQrChoiceOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)
  const [qrDecoding, setQrDecoding] = useState(false)
  const [deletedServer, setDeletedServer] = useState<RelayServerProfile | null>(null)
  const undoTimerRef = useRef<number | null>(null)
  const qrFileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(
    () => () => {
      if (undoTimerRef.current != null) window.clearTimeout(undoTimerRef.current)
    },
    [],
  )

  const handleDeleteServer = (id: string) => {
    const found = (relay.savedServers ?? []).find((s) => s.id === id) ?? null
    relay.removeSavedServer?.(id)
    if (!found) return
    void nativeHapticWarn()
    setDeletedServer(found)
    if (undoTimerRef.current != null) window.clearTimeout(undoTimerRef.current)
    undoTimerRef.current = window.setTimeout(() => {
      undoTimerRef.current = null
      setDeletedServer(null)
    }, 4000)
  }

  const handleUndoDeleteServer = () => {
    if (!deletedServer) return
    if (undoTimerRef.current != null) {
      window.clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    const restore = deletedServer
    setDeletedServer(null)
    void nativeHapticConfirm()
    saveServerProfile({ url: restore.url, name: restore.name, token: restore.token })
    setServerValue(restore.url)
    if (restore.token) setValue(restore.token)
  }

  const handleChooseCamera = () => {
    setQrChoiceOpen(false)
    setQrOpen(true)
  }

  const handleChooseAlbum = () => {
    setQrChoiceOpen(false)
    setQrOpen(false)
    if (isIosNative()) {
      setServerError("")
      setQrDecoding(true)
      void nativePickAndScanQrPhoto()
        .then((res) => {
          if (res.handled) {
            if (res.ok && res.text) {
              void nativeHapticTap()
              applyScannedOrPasted(res.text, { autoSubmit: true })
            } else if (res.notFound || (!res.cancelled && res.error)) {
              setServerError("未在图片中识别到二维码，请确认图片清晰完整或改用粘贴链接")
            }
            return
          }
          // Fallback to standard file input if native plugin is unavailable
          qrFileInputRef.current?.click()
        })
        .catch(() => {
          setServerError("未在图片中识别到二维码，请确认图片清晰完整或改用粘贴链接")
        })
        .finally(() => {
          setQrDecoding(false)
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
    setQrDecoding(true)
    void decodeQrFromImageFile(file)
      .then((decoded) => {
        if (decoded) {
          void nativeHapticTap()
          applyScannedOrPasted(decoded, { autoSubmit: true })
        } else {
          setServerError("未在图片中识别到二维码，请确认图片清晰完整或改用粘贴链接")
        }
      })
      .catch(() => {
        setServerError("未在图片中识别到二维码，请确认图片清晰完整或改用粘贴链接")
      })
      .finally(() => {
        setQrDecoding(false)
      })
  }

  const finishAfterLogin = (effectiveToken: string) => {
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

  const applyScannedOrPasted = (raw: string, opts?: { autoSubmit?: boolean }) => {
    const text = raw.trim()
    if (!text) return
    const parsed = parseRelayInput(text)
    if (!("error" in parsed)) {
      setServerEditable(true)
      setServerValue(parsed.wsUrl)
      setServerError("")
      if (parsed.token) {
        setValue(parsed.token)
        if (opts?.autoSubmit && !isStatic) {
          const switched = relay.switchServer?.(parsed.wsUrl, {
            token: parsed.token,
            ...(parsed.name ? { name: parsed.name } : {}),
          })
          if (switched && !switched.ok) {
            setServerError(switched.error)
            return
          }
          finishAfterLogin(parsed.token)
        }
      }
      return
    }
    // Plain token pasted directly when server is already filled
    if (text.length >= 16 && !/\s/.test(text) && !text.includes("://")) {
      setValue(text)
      return
    }
    setServerValue(text)
    setServerError(parsed.error)
  }

  const handlePasteLink = () => {
    void (async () => {
      const nativeText = await nativeReadClipboardText()
      if (nativeText !== null) {
        if (nativeText.trim()) applyScannedOrPasted(nativeText)
        else setServerError("剪贴板为空")
        return
      }
      if (typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function") {
        try {
          const text = await navigator.clipboard.readText()
          if (text.trim()) applyScannedOrPasted(text)
          else setServerError("剪贴板为空")
          return
        } catch {
          /* fall through */
        }
      }
      setServerError("无法读取剪贴板，请长按输入框手动粘贴")
    })()
  }

  const handlePickServer = (profile: RelayServerProfile) => {
    setServerValue(profile.url)
    setServerError("")
    if (profile.token) setValue(profile.token)
  }

  const handleSubmit = () => {
    let effectiveToken = value.trim()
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
    } else {
      relay.login(effectiveToken)
    }
    finishAfterLogin(effectiveToken)
  }

  const card = (
    <PiLoginCard
      variant={variant}
      relayHost={host}
      state={relay.authError ? "error" : value.trim() ? "typing" : "empty"}
      value={value}
      onValueChange={setValue}
      serverEditable={serverEditable}
      serverValue={serverValue}
      onServerChange={(next) => {
        setServerError("")
        const parsed = parseRelayInput(next)
        if (!("error" in parsed) && parsed.token && !value.trim()) {
          setServerValue(parsed.wsUrl)
          setValue(parsed.token)
          return
        }
        setServerValue(next)
      }}
      serverError={serverError || undefined}
      savedServers={relay.savedServers}
      onPickServer={handlePickServer}
      onDeleteServer={relay.removeSavedServer ? handleDeleteServer : undefined}
      onPasteLink={handlePasteLink}
      onScanQr={() => setQrChoiceOpen(true)}
      scanningQr={qrDecoding}
      onToggleServerEdit={native ? undefined : () => setServerEditable((prev) => !prev)}
      onSubmit={handleSubmit}
      // relay 的原话（"token 不正确"）+ 它已经做了的事（清掉本地 token）
      errorText={
        relay.authError
          ? `${relay.authError}，${native ? "已清除本机保存的 token" : "已清除这个浏览器里保存的 token"}`
          : undefined
      }
    />
  )
  const qrChoiceSheet = (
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
      <PiQrScannerModal
        open={qrOpen}
        onClose={() => setQrOpen(false)}
        onDetected={(decoded) => {
          void nativeHapticTap()
          applyScannedOrPasted(decoded, { autoSubmit: true })
        }}
        onPickPhoto={handleChooseAlbum}
      />
      {deletedServer && (
        <PiUndoToast
          message={`已移除 ${deletedServer.name || deletedServer.host}`}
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
    <div className="pi-hub-surface absolute inset-0 flex items-center justify-center pb-20">
      <LanguagePicker />
      {card}
      {qrChoiceSheet}
      {scanner}
    </div>
  )
}
