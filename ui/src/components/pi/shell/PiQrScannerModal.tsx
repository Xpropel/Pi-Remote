import { useEffect, useEffectEvent, useRef, useState } from "react"
import { Camera, Image as ImageIcon, X } from "lucide-react"
import { PiOverlay, PiSheet } from "@/components/pi/shared/PiOverlay"
import { cn } from "@/lib/utils"
import { watchAppVisibility } from "@/platform/appVisibility"
import { createBarcodeDetector } from "./qrImageDecode"
import { LocalQrDecoder } from "./qrLocal"
import { t } from "../../../i18n/index.ts"

const scanButton = () => document.querySelector<HTMLButtonElement>('[data-cw-id="pi-login-scan-qr"]')

export interface PiQrSourceSheetProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelectCamera: () => void
  onSelectAlbum: () => void
  busy?: boolean
}

/**
 * Concise bottom choice sheet shown when tapping "Scan QR to fill".
 * Lets the user pick between live camera scanning or decoding a QR code
 * from an album photo/screenshot without triggering any camera permission prompt.
 */
export function PiQrSourceSheet({
  open,
  onOpenChange,
  onSelectCamera,
  onSelectAlbum,
  busy = false,
}: PiQrSourceSheetProps) {
  return (
    <PiSheet
      open={open}
      onOpenChange={onOpenChange}
      title={t("Choose QR scan method")}
      returnFocus={scanButton}
      className="sm:mx-auto sm:w-full sm:max-w-[440px]"
      bodyClassName="px-4 pt-1 pb-2"
    >
      <div data-cw-id="pi-qr-source-sheet" className="flex flex-col gap-2.5">
        <button
          type="button"
          data-cw-id="pi-qr-source-camera"
          disabled={busy}
          onClick={onSelectCamera}
          className="flex min-h-[60px] w-full items-center gap-3.5 rounded-[14px] border border-(--cw-border) bg-(--cw-surface) px-4 py-3 text-left transition active:scale-[0.99] active:bg-(--cw-row-hover) disabled:opacity-50"
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-(--cw-pi-hub-icon-bg) text-(--cw-text)">
            <Camera size={19} strokeWidth={1.8} aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] leading-[20px] font-semibold text-(--cw-text)">{t("Scan with camera")}</span>
            <span className="mt-0.5 block text-[12px] leading-[17px] text-(--cw-text-3)">{t("Point camera at the desktop connection QR code")}</span>
          </span>
        </button>

        <button
          type="button"
          data-cw-id="pi-qr-source-album"
          disabled={busy}
          onClick={onSelectAlbum}
          className="flex min-h-[60px] w-full items-center gap-3.5 rounded-[14px] border border-(--cw-border) bg-(--cw-surface) px-4 py-3 text-left transition active:scale-[0.99] active:bg-(--cw-row-hover) disabled:opacity-50"
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-(--cw-pi-hub-icon-bg) text-(--cw-text)">
            <ImageIcon size={19} strokeWidth={1.8} aria-hidden />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[15px] leading-[20px] font-semibold text-(--cw-text)">{t("Choose image from album")}</span>
            <span className="mt-0.5 block text-[12px] leading-[17px] text-(--cw-text-3)">
              {busy ? t("Scanning…") : t("Decode a QR code from photos or screenshots without camera permission")}
            </span>
          </span>
        </button>

        <button
          type="button"
          data-cw-id="pi-qr-source-cancel"
          onClick={() => onOpenChange(false)}
          className="mt-1 flex h-11 w-full items-center justify-center rounded-[12px] text-[15px] font-medium text-(--cw-text-2) transition active:bg-(--cw-row-hover)"
        >{t("Cancel")}</button>
      </div>
    </PiSheet>
  )
}

export interface PiQrScannerModalProps {
  open: boolean
  onClose: () => void
  onDetected: (rawText: string) => void
  /** Optional shortcut to switch from camera viewfinder or error screen to album photo decoding. */
  onPickPhoto?: () => void
}

/**
 * Lightweight camera QR code scanner modal for scanning `attach --share` and
 * `attach --link` QR codes on iOS, Android, and mobile browsers.
 *
 * Uses built-in `BarcodeDetector` when available and falls back to lazy-loaded
 * `jsqr` (with `inversionAttempts: "attemptBoth"` for dark-theme terminal QR codes)
 * over an offscreen canvas so zero QR decoding code ships in the initial bundle.
 */
export function PiQrScannerModal({ open, onClose, ...props }: PiQrScannerModalProps) {
  if (!open) return null
  return (
    <PiOverlay
      label={t("Scan QR code")}
      onOpenChange={(next) => { if (!next) onClose() }}
      returnFocus={scanButton}
      backdrop={false}
      contentData={{ "data-cw-id": "pi-qr-scanner-modal" }}
      className="absolute inset-0 flex flex-col bg-(--cw-pi-scanner-bg) text-white"
    >
      <CameraView {...props} onClose={onClose} />
    </PiOverlay>
  )
}

function CameraView({ onClose, onDetected, onPickPhoto }: Omit<PiQrScannerModalProps, "open">) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [error, setError] = useState("")
  const [starting, setStarting] = useState(true)
  const close = useEffectEvent(onClose)
  const report = useEffectEvent(onDetected)

  useEffect(() => {
    let disposed = false
    let stream: MediaStream | null = null
    const decoder = new LocalQrDecoder()
    let nextScan: number | undefined
    let nextFrame: number | undefined
    let camera: MediaStreamTrack | undefined
    const video = videoRef.current

    const stopAll = () => {
      disposed = true
      decoder.dispose()
      window.clearTimeout(nextScan)
      if (nextFrame !== undefined) {
        try { video?.cancelVideoFrameCallback?.(nextFrame) }
        catch { /* A partial WebView API must not prevent track cleanup. */ }
        nextFrame = undefined
      }
      camera?.removeEventListener("ended", cameraUnavailable)
      if (video) video.srcObject = null
      if (stream) {
        for (const track of stream.getTracks()) {
          try {
            track.stop()
          } catch {
            /* ignore */
          }
        }
        stream = null
      }
    }

    const cameraUnavailable = () => {
      if (disposed) return
      stopAll()
      setStarting(false)
      setError(t("Camera QR scanning is unavailable here; paste a link instead."))
    }

    const start = async () => {
      if (disposed) return
      if (!video || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return cameraUnavailable()
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        })
      } catch {
        if (!disposed) {
          setStarting(false)
          setError(t("Could not open camera; check camera permissions or paste a link instead."))
        }
        return
      }
      if (disposed) {
        // Permission may have resolved after the user closed the scanner.
        stopAll()
        return
      }
      camera = stream.getVideoTracks()[0]
      if (!camera || camera.readyState === "ended") return cameraUnavailable()
      camera.addEventListener("ended", cameraUnavailable)
      video.srcObject = stream
      try {
        await video.play()
      } catch {
        return cameraUnavailable()
      }
      if (disposed) return
      setStarting(false)

      let detector = createBarcodeDetector()

      const canvas = document.createElement("canvas")
      const ctx = canvas.getContext("2d", { willReadFrequently: true })
      let lastFrame = 0
      let observeFrames = typeof video.requestVideoFrameCallback === "function" && typeof video.getVideoPlaybackQuality === "function"

      const tick = async () => {
        if (disposed) return
        const now = performance.now()
        if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          // A stalled camera can leave a frozen frame readable. If the
          // usual interval produced no new pixels, wait for the next frame.
          if (observeFrames) {
            try {
              const frame = video.getVideoPlaybackQuality().totalVideoFrames
              if (frame && frame === lastFrame) {
                nextFrame = video.requestVideoFrameCallback(() => {
                  nextFrame = undefined
                  lastFrame = 0
                  void tick()
                })
                return
              }
              lastFrame = frame
            } catch {
              // Some WebViews expose incomplete playback APIs.
              observeFrames = false
            }
          }
          try {
            let value = ""
            if (detector) {
              try {
                const hits = await detector.detect(video)
                value = hits.find((h) => h.rawValue)?.rawValue?.trim() || ""
              } catch {
                // Some embedded browsers expose the constructor but can't
                // process video. Switch once, without requesting a new stream.
                detector = null
              }
            }
            if (!disposed && !detector && ctx) {
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight))
              const w = Math.max(1, Math.round(video.videoWidth * scale))
              const h = Math.max(1, Math.round(video.videoHeight * scale))
              if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w
                canvas.height = h
              }
              ctx.drawImage(video, 0, 0, w, h)
              value = await decoder.decode(ctx, { inversionAttempts: "attemptBoth" }) || ""
            }
            if (camera?.readyState === "ended") return cameraUnavailable()
            if (!disposed && value) {
              stopAll()
              report(value)
              close()
              return
            }
          } catch {
            /* ignore transient frame decode error */
          }
        }
        // Sample at most once per interval. No animation-frame polling
        // while the camera is still starting or between slow decodes.
        if (!disposed) nextScan = window.setTimeout(tick, Math.max(0, 220 - (performance.now() - now)))
      }
      void tick()
    }

    const unwatch = watchAppVisibility(visible => {
      if (disposed || visible) return
      stopAll()
      close()
    })
    void start()
    return () => {
      unwatch()
      stopAll()
    }
  }, [])

  return (
    <>
      <div
        className="flex shrink-0 items-center justify-between px-5 pb-3"
        style={{ paddingTop: "calc(var(--cw-pi-safe-top, 0px) + 14px)" }}
      >
        <div className="flex items-center gap-2 text-[16px] font-semibold tracking-[-0.01em] text-white">
          <Camera size={18} strokeWidth={1.8} aria-hidden className="text-white/80" />
          <span>{t("Scan QR code")}</span>
        </div>
        <button
          type="button"
          data-cw-id="pi-qr-scanner-close"
          aria-label={t("Close scanner")}
          onClick={onClose}
          className="inline-flex size-9 items-center justify-center rounded-full border border-white/15 bg-white/10 text-white backdrop-blur-md transition active:scale-95 active:bg-white/20"
        >
          <X size={17} strokeWidth={2} aria-hidden />
        </button>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden px-6 pb-10">
        {error ? (
          <div className="flex w-full max-w-[310px] flex-col items-center rounded-[24px] border border-white/12 bg-(--cw-pi-scanner-card) p-6 text-center shadow-2xl">
            <div className="flex size-12 items-center justify-center rounded-full bg-white/8 text-white/80">
              <Camera size={22} strokeWidth={1.8} aria-hidden />
            </div>
            <p className="mt-4 mb-0 text-[15px] leading-[22px] font-medium text-white/90">{error}</p>
            {onPickPhoto && (
              <button
                type="button"
                data-cw-id="pi-qr-scanner-pick-photo"
                onClick={onPickPhoto}
                className="mt-5 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-white px-5 text-[15px] font-semibold text-(--cw-pi-scanner-btn-fg) transition active:scale-[0.98]"
              >
                <ImageIcon size={17} strokeWidth={2} aria-hidden />
                <span>{t("Choose image from album")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className={cn(
                "inline-flex h-11 w-full items-center justify-center rounded-full px-5 text-[15px] font-semibold transition active:scale-[0.98]",
                onPickPhoto
                  ? "mt-2.5 border border-white/15 bg-white/10 text-white"
                  : "mt-5 bg-white text-(--cw-pi-scanner-btn-fg)",
              )}
            >{t("Enter manually")}</button>
          </div>
        ) : (
          <>
            <div className="relative aspect-square w-full max-w-[280px] overflow-hidden rounded-[24px] border border-white/15 bg-(--cw-pi-scanner-frame) shadow-2xl">
              <video
                ref={videoRef}
                playsInline
                muted
                className={cn("size-full object-cover", starting && "opacity-0")}
              />
              {/* Four crisp scanner corner reticles */}
              <span aria-hidden className="pointer-events-none absolute top-4 left-4 h-7 w-7 rounded-tl-[10px] border-t-[3px] border-l-[3px] border-white" />
              <span aria-hidden className="pointer-events-none absolute top-4 right-4 h-7 w-7 rounded-tr-[10px] border-t-[3px] border-r-[3px] border-white" />
              <span aria-hidden className="pointer-events-none absolute bottom-4 left-4 h-7 w-7 rounded-bl-[10px] border-b-[3px] border-l-[3px] border-white" />
              <span aria-hidden className="pointer-events-none absolute bottom-4 right-4 h-7 w-7 rounded-br-[10px] border-b-[3px] border-r-[3px] border-white" />
              {starting && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[14px] text-white/70">
                  <Camera size={24} strokeWidth={1.6} aria-hidden className="animate-pulse text-white/60" />
                  <span>{t("Opening camera…")}</span>
                </div>
              )}
            </div>
            <p className="mt-5 max-w-[260px] text-center text-[13px] leading-[19px] text-white/65">{t("Point at the connection QR code shown by Pi-Remote to fill server and token automatically.")}</p>
            {onPickPhoto && (
              <button
                type="button"
                data-cw-id="pi-qr-scanner-pick-photo"
                onClick={onPickPhoto}
                className="mt-5 inline-flex h-10 items-center justify-center gap-2 rounded-full border border-white/15 bg-white/10 px-5 text-[14px] font-medium text-white backdrop-blur-md transition active:scale-[0.98] active:bg-white/20"
              >
                <ImageIcon size={16} strokeWidth={1.9} aria-hidden />
                <span>{t("Choose image from album")}</span>
              </button>
            )}
          </>
        )}
      </div>
    </>
  )
}
