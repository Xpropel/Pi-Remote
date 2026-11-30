import { useEffect, useRef, useState } from "react"
import { Camera, X } from "lucide-react"
import { cn } from "@/lib/utils"

export interface PiQrScannerModalProps {
  open: boolean
  onClose: () => void
  onDetected: (rawText: string) => void
}

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>
}

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike

/**
 * Lightweight camera QR code scanner modal for scanning `attach --share` and
 * `attach --link` QR codes on Android (and mobile browsers).
 *
 * Uses Android WebView's built-in `BarcodeDetector` when available and falls
 * back to lazy-loaded `jsqr` over an offscreen canvas so zero QR decoding code
 * ships in the initial bundle.
 */
export function PiQrScannerModal({ open, onClose, onDetected }: PiQrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const onDetectedRef = useRef(onDetected)
  const onCloseRef = useRef(onClose)
  const [error, setError] = useState("")
  const [starting, setStarting] = useState(true)

  useEffect(() => {
    onDetectedRef.current = onDetected
    onCloseRef.current = onClose
  }, [onDetected, onClose])

  useEffect(() => {
    if (!open) return
    let disposed = false
    let stream: MediaStream | null = null
    let rafId = 0
    let lastScanAt = 0

    const stopAll = () => {
      disposed = true
      if (rafId) window.cancelAnimationFrame(rafId)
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

    const start = async () => {
      setError("")
      setStarting(true)
      if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
        setStarting(false)
        setError("当前环境不支持调用摄像头扫码，请改用粘贴链接。")
        return
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        })
      } catch {
        if (!disposed) {
          setStarting(false)
          setError("未能打开摄像头，请检查相机权限或改用粘贴链接。")
        }
        return
      }
      if (disposed) {
        stopAll()
        return
      }
      const video = videoRef.current
      if (!video) {
        stopAll()
        return
      }
      video.srcObject = stream
      try {
        await video.play()
      } catch {
        /* autoplay policy fallback */
      }
      if (!disposed) setStarting(false)

      const Ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
      let detector: BarcodeDetectorLike | null = null
      if (typeof Ctor === "function") {
        try {
          detector = new Ctor({ formats: ["qr_code"] })
        } catch {
          detector = null
        }
      }

      type JsQrDecode = (data: Uint8ClampedArray, w: number, h: number) => { data?: string } | null
      let jsQrFn: JsQrDecode | null = null
      if (!detector) {
        try {
          const mod = await import("jsqr")
          const fn = (mod as unknown as { default?: JsQrDecode }).default ?? (mod as unknown as JsQrDecode)
          jsQrFn = typeof fn === "function" ? fn : null
        } catch {
          jsQrFn = null
        }
      }

      const canvas = document.createElement("canvas")
      const ctx = canvas.getContext("2d", { willReadFrequently: true })

      const tick = async () => {
        if (disposed) return
        const now = performance.now()
        if (now - lastScanAt >= 220 && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
          lastScanAt = now
          try {
            let value = ""
            if (detector) {
              const hits = await detector.detect(video)
              value = hits.find((h) => h.rawValue)?.rawValue?.trim() || ""
            } else if (jsQrFn && ctx) {
              const scale = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight))
              const w = Math.max(1, Math.round(video.videoWidth * scale))
              const h = Math.max(1, Math.round(video.videoHeight * scale))
              if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w
                canvas.height = h
              }
              ctx.drawImage(video, 0, 0, w, h)
              const img = ctx.getImageData(0, 0, w, h)
              const res = jsQrFn(img.data, w, h)
              value = res?.data?.trim() || ""
            }
            if (!disposed && value) {
              stopAll()
              onDetectedRef.current(value)
              onCloseRef.current()
              return
            }
          } catch {
            /* ignore transient frame decode error */
          }
        }
        if (!disposed) {
          rafId = window.requestAnimationFrame(() => {
            void tick()
          })
        }
      }
      rafId = window.requestAnimationFrame(() => {
        void tick()
      })
    }

    void start()
    return stopAll
  }, [open])

  if (!open) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="扫描二维码"
      data-cw-id="pi-qr-scanner-modal"
      className="fixed inset-0 z-(--cw-pi-z-modal) flex flex-col bg-(--cw-pi-scanner-bg) text-white"
    >
      <div
        className="flex shrink-0 items-center justify-between px-5 pb-3"
        style={{ paddingTop: "calc(var(--cw-pi-safe-top, 0px) + 14px)" }}
      >
        <div className="flex items-center gap-2 text-[16px] font-semibold tracking-[-0.01em] text-white">
          <Camera size={18} strokeWidth={1.8} aria-hidden className="text-white/80" />
          <span>扫描二维码</span>
        </div>
        <button
          type="button"
          data-cw-id="pi-qr-scanner-close"
          aria-label="关闭扫码"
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
            <button
              type="button"
              onClick={onClose}
              className="mt-5 inline-flex h-11 w-full items-center justify-center rounded-full bg-white px-5 text-[15px] font-semibold text-(--cw-pi-scanner-btn-fg) transition active:scale-[0.98]"
            >
              返回手动输入
            </button>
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
                  <span>正在打开摄像头…</span>
                </div>
              )}
            </div>
            <p className="mt-5 max-w-[260px] text-center text-[13px] leading-[19px] text-white/65">
              对准电脑端 Pi-Remote 出示的连接二维码，自动识别服务器地址与令牌。
            </p>
          </>
        )}
      </div>
    </div>
  )
}
