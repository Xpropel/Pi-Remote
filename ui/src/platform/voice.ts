/**
 * Lightweight browser & mobile WebView speech-to-text helper (`Voice Input`).
 * Uses Web Speech API (`SpeechRecognition` / `webkitSpeechRecognition`) with automatic
 * language mapping, interim previews, and clean teardown. Gracefully degrades to unavailable
 * on runtimes without native speech recognition.
 */

interface SpeechRecognitionAlternativeLike {
  transcript?: string
}

interface SpeechRecognitionResultLike {
  isFinal?: boolean
  0?: SpeechRecognitionAlternativeLike
}

interface SpeechRecognitionEventLike {
  resultIndex?: number
  results?: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionErrorEventLike {
  error?: string
}

interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start: () => void
  stop: () => void
  abort: () => void
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike

import { DEFAULT_LANGUAGE, detectSystemLanguage, matchLanguageTag, readSpeechLanguage, type Language } from "../i18n/locale.ts"
import { isAndroidNative, isIosNative } from "../relay/relayEndpoint.ts"

interface PiWavStopResult {
  ok?: boolean
  base64?: string
  durationMs?: number
  mimeType?: string
  tooShort?: boolean
  error?: string
}

interface PiSpeechPluginLike {
  isAvailable?: () => Promise<{ available?: boolean; wavRecorder?: boolean }>
  start?: (opts: { lang?: string }) => Promise<{ ok?: boolean; error?: string }>
  stop?: () => Promise<{ ok?: boolean }>
  abort?: () => Promise<{ ok?: boolean }>
  startWavRecording?: (opts?: { maxDurationMs?: number }) => Promise<{ ok?: boolean; error?: string }>
  stopWavRecording?: () => Promise<PiWavStopResult>
  cancelWavRecording?: () => Promise<{ ok?: boolean }>
  addListener?: (
    event: string,
    cb: (data: {
      text?: string
      isFinal?: boolean
      code?: string
      level?: number
      durationMs?: number
      ok?: boolean
      base64?: string
      mimeType?: string
      tooShort?: boolean
      error?: string
    }) => void,
  ) => Promise<{ remove: () => Promise<void> }>
}

function getIosNativeSpeechPlugin(): PiSpeechPluginLike | null {
  if (!isIosNative() || typeof window === "undefined") return null
  const cap = (window as unknown as { Capacitor?: { Plugins?: { PiSpeech?: PiSpeechPluginLike } } }).Capacitor
  const plugin = cap?.Plugins?.PiSpeech
  return plugin && typeof plugin.start === "function" ? plugin : null
}

function getAndroidNativeSpeechPlugin(): PiSpeechPluginLike | null {
  if (!isAndroidNative() || typeof window === "undefined") return null
  const cap = (window as unknown as { Capacitor?: { Plugins?: { PiSpeech?: PiSpeechPluginLike } } }).Capacitor
  const plugin = cap?.Plugins?.PiSpeech
  return plugin && typeof plugin.start === "function" ? plugin : null
}

function getNativeSpeechPlugin(): PiSpeechPluginLike | null {
  return getIosNativeSpeechPlugin() ?? getAndroidNativeSpeechPlugin()
}

function getSpeechCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition || w.webkitSpeechRecognition || null
}

const SPEECH_LOCALE_BY_LANGUAGE: Record<Language, string> = {
  en: "en-US",
  "zh-CN": "zh-CN",
  ja: "ja-JP",
  ko: "ko-KR",
  es: "es-ES",
  fr: "fr-FR",
}

/** Map app / browser short lang tag to BCP-47 speech recognition locale. */
export function resolveSpeechLocale(lang?: string): string {
  const explicit = lang?.trim()
  if (explicit === "auto") return SPEECH_LOCALE_BY_LANGUAGE[detectSystemLanguage()]
  const selected =
    explicit ||
    (typeof document !== "undefined" ? document.documentElement?.lang?.trim() : "") ||
    readSpeechLanguage()
  const matched = matchLanguageTag(selected)
  return matched ? SPEECH_LOCALE_BY_LANGUAGE[matched] : SPEECH_LOCALE_BY_LANGUAGE[DEFAULT_LANGUAGE]
}

export function isVoiceInputSupported(): boolean {
  return getSpeechCtor() !== null || getNativeSpeechPlugin() !== null
}

export interface VoiceSession {
  stop: () => void
  abort: () => void
}

export function startVoiceRecognition(options: {
  lang?: string
  onInterim?: (text: string) => void
  onFinal: (text: string) => void
  onLevel?: (level: number) => void
  onError?: (code: string) => void
  onEnd?: () => void
}): VoiceSession | null {
  const nativePlugin = getNativeSpeechPlugin()
  if (nativePlugin?.start) {
    let disposed = false
    let committedFinal = false
    let latestText = ""
    const handles: Array<{ remove: () => Promise<void> }> = []

    const cleanup = () => {
      if (disposed) return
      disposed = true
      for (const h of handles) {
        void h.remove().catch(() => {})
      }
      handles.length = 0
    }

    const bind = async () => {
      try {
        if (nativePlugin.addListener) {
          handles.push(
            await nativePlugin.addListener("result", (ev) => {
              if (disposed) return
              const text = String(ev?.text ?? "").trim()
              if (text) latestText = text
              if (ev?.isFinal) {
                if (!committedFinal && latestText) {
                  committedFinal = true
                  options.onFinal(latestText)
                }
                options.onInterim?.("")
              } else {
                options.onInterim?.(text)
              }
            }),
          )
          handles.push(
            await nativePlugin.addListener("level", (ev) => {
              if (!disposed && typeof ev?.level === "number") options.onLevel?.(ev.level)
            }),
          )
          handles.push(
            await nativePlugin.addListener("error", (ev) => {
              if (disposed) return
              options.onError?.(String(ev?.code || "unknown"))
            }),
          )
          handles.push(
            await nativePlugin.addListener("end", () => {
              if (disposed) return
              if (!committedFinal && latestText) {
                committedFinal = true
                options.onFinal(latestText)
              }
              options.onInterim?.("")
              cleanup()
              options.onEnd?.()
            }),
          )
        }
        const res = await nativePlugin.start?.({ lang: resolveSpeechLocale(options.lang) })
        if (disposed) {
          void nativePlugin.abort?.()
          return
        }
        if (res && res.ok === false) {
          options.onError?.(String(res.error || "start_failed"))
          cleanup()
          options.onEnd?.()
        }
      } catch {
        if (!disposed) {
          options.onError?.("start_failed")
          cleanup()
          options.onEnd?.()
        }
      }
    }
    void bind()

    return {
      stop: () => {
        void nativePlugin.stop?.().catch(() => {})
      },
      abort: () => {
        latestText = ""
        committedFinal = true
        cleanup()
        void nativePlugin.abort?.().catch(() => {})
        options.onInterim?.("")
        options.onEnd?.()
      },
    }
  }

  const Ctor = getSpeechCtor()
  if (!Ctor) return null
  const rec = new Ctor()
  rec.lang = resolveSpeechLocale(options.lang)
  rec.continuous = false
  rec.interimResults = true
  rec.maxAlternatives = 1

  let committed = ""
  rec.onresult = (ev) => {
    const results = ev.results
    if (!results) return
    let interim = ""
    let finalDelta = ""
    const startIdx = typeof ev.resultIndex === "number" ? ev.resultIndex : 0
    for (let i = startIdx; i < results.length; i += 1) {
      const item = results[i]
      const text = item?.[0]?.transcript?.trim() ?? ""
      if (!text) continue
      if (item?.isFinal) finalDelta += (finalDelta ? " " : "") + text
      else interim += (interim ? " " : "") + text
    }
    if (finalDelta) {
      committed += (committed ? " " : "") + finalDelta
      options.onFinal(finalDelta)
    }
    options.onInterim?.(interim)
  }
  rec.onerror = (ev) => {
    options.onError?.(String(ev?.error || "unknown"))
  }
  rec.onend = () => {
    options.onInterim?.("")
    options.onEnd?.()
  }
  try {
    rec.start()
  } catch {
    options.onError?.("start_failed")
    options.onEnd?.()
    return null
  }
  return {
    stop: () => {
      try {
        rec.stop()
      } catch {
        /* already stopped */
      }
    },
    abort: () => {
      try {
        rec.abort()
      } catch {
        /* already stopped */
      }
    },
  }
}

/* -------------------------------------------------------------------------- */
/* Unified 16kHz 16-bit Mono PCM WAV recording & encoding (for relay cloud STT) */
/* -------------------------------------------------------------------------- */

const TARGET_STT_SAMPLE_RATE = 16000
const DEFAULT_MAX_RECORDING_MS = 90_000
const MIN_RECORDING_MS = 250

/** Linear-interpolation downsample to target sample rate (default 16kHz); pure math, no DOM dependency. */
export function downsamplePcm(samples: Float32Array, inputRate: number, targetRate = TARGET_STT_SAMPLE_RATE): Float32Array {
  if (!samples.length || !Number.isFinite(inputRate) || inputRate <= 0 || inputRate <= targetRate) {
    return samples
  }
  const ratio = inputRate / targetRate
  const outLength = Math.max(1, Math.floor(samples.length / ratio))
  const out = new Float32Array(outLength)
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = samples[idx] ?? 0
    const b = samples[Math.min(idx + 1, samples.length - 1)] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

/** Encode [-1, 1] Float32 PCM as standard 16-bit mono RIFF/WAVE bytes (provider-agnostic). */
export function encodePcm16Wav(samples: Float32Array, sampleRate = TARGET_STT_SAMPLE_RATE): Uint8Array {
  const dataBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeAscii(0, "RIFF")
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, "WAVE")
  writeAscii(12, "fmt ")
  view.setUint32(16, 16, true) // PCM chunk size
  view.setUint16(20, 1, true) // PCM format
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byteRate
  view.setUint16(32, 2, true) // blockAlign
  view.setUint16(34, 16, true) // bitsPerSample
  writeAscii(36, "data")
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(44 + i * 2, int16, true)
  }
  return new Uint8Array(buffer)
}

function getAudioContextCtor(): (new (opts?: AudioContextOptions) => AudioContext) | null {
  if (typeof window === "undefined") return null
  const w = window as unknown as {
    AudioContext?: new (opts?: AudioContextOptions) => AudioContext
    webkitAudioContext?: new (opts?: AudioContextOptions) => AudioContext
  }
  return w.AudioContext || w.webkitAudioContext || null
}

/** Browser secure-context check (true on HTTPS / localhost / native app; false on public plain HTTP). */
export function isAudioSecureContext(): boolean {
  if (typeof window === "undefined") return true
  if (isIosNative() || isAndroidNative()) return true
  return window.isSecureContext !== false
}

/** Decode a Base64 string into raw Uint8Array bytes (works in Browser, WKWebView, and Node). */
export function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = String(base64 || "").replace(/\s+/g, "")
  if (!cleaned) return new Uint8Array(0)
  if (typeof atob === "function") {
    const bin = atob(cleaned)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
    return out
  }
  const Buf = (globalThis as unknown as { Buffer?: { from: (s: string, enc: string) => Uint8Array } }).Buffer
  return Buf ? new Uint8Array(Buf.from(cleaned, "base64")) : new Uint8Array(0)
}

function wavOutputFromNative(res: PiWavStopResult | null | undefined): WavRecordingOutput | null {
  if (!res || res.ok === false || res.tooShort || !res.base64) return null
  const bytes = base64ToUint8Array(res.base64)
  if (bytes.byteLength <= 44) return null
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  return {
    blob: new Blob([buf], { type: "audio/wav" }),
    durationMs: typeof res.durationMs === "number" && res.durationMs > 0 ? res.durationMs : MIN_RECORDING_MS,
    mimeType: "audio/wav",
  }
}

export function isWavRecordingSupported(): boolean {
  if (getNativeSpeechPlugin()?.startWavRecording) return true
  if (typeof window === "undefined" || typeof navigator === "undefined") return false
  return Boolean(navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === "function" && getAudioContextCtor())
}

export interface WavRecordingOutput {
  blob: Blob
  durationMs: number
  mimeType: "audio/wav"
}

export interface WavRecordingSession {
  stop: () => Promise<WavRecordingOutput | null>
  cancel: () => void
}

export async function startWavRecording(options?: {
  maxDurationMs?: number
  onLevel?: (level: number) => void
  onDurationMs?: (ms: number) => void
  onAutoStop?: (output: WavRecordingOutput | null) => void
  onError?: (code: string) => void
}): Promise<WavRecordingSession | null> {
  // On native mobile (iOS AVAudioRecorder / Android AudioRecord), capture 16kHz mono PCM WAV
  // directly via PiSpeechPlugin: avoids WebView getUserMedia prompts and ScriptProcessor glitches.
  const nativeWavPlugin = getNativeSpeechPlugin()
  if (nativeWavPlugin?.startWavRecording && nativeWavPlugin.stopWavRecording) {
    const maxMs = Math.max(3000, options?.maxDurationMs ?? DEFAULT_MAX_RECORDING_MS)
    const handles: Array<{ remove: () => Promise<void> }> = []
    let closed = false

    const cleanupListeners = () => {
      for (const h of handles) {
        void h.remove().catch(() => {})
      }
      handles.length = 0
    }

    try {
      if (nativeWavPlugin.addListener) {
        handles.push(
          await nativeWavPlugin.addListener("wavLevel", (ev) => {
            if (closed) return
            if (typeof ev?.level === "number") options?.onLevel?.(ev.level)
            if (typeof ev?.durationMs === "number") options?.onDurationMs?.(ev.durationMs)
          }),
        )
        handles.push(
          await nativeWavPlugin.addListener("wavAutoStop", (ev) => {
            if (closed) return
            closed = true
            cleanupListeners()
            options?.onAutoStop?.(wavOutputFromNative(ev))
          }),
        )
      }
      const res = await nativeWavPlugin.startWavRecording({ maxDurationMs: maxMs })
      if (!res || res.ok === false) {
        closed = true
        cleanupListeners()
        options?.onError?.(String(res?.error || "start_failed"))
        return null
      }
    } catch {
      closed = true
      cleanupListeners()
      options?.onError?.("start_failed")
      return null
    }

    return {
      stop: async () => {
        if (closed) return null
        closed = true
        cleanupListeners()
        try {
          const res = await nativeWavPlugin.stopWavRecording?.()
          return wavOutputFromNative(res)
        } catch {
          return null
        }
      },
      cancel: () => {
        if (closed) return
        closed = true
        cleanupListeners()
        void nativeWavPlugin.cancelWavRecording?.().catch(() => {})
      },
    }
  }

  const AudioCtx = getAudioContextCtor()
  const legacyGetUserMedia =
    typeof navigator !== "undefined"
      ? ((navigator as unknown as {
          getUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: unknown) => void) => void
          webkitGetUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: unknown) => void) => void
        }).getUserMedia ||
          (navigator as unknown as {
            webkitGetUserMedia?: (c: MediaStreamConstraints, ok: (s: MediaStream) => void, err: (e: unknown) => void) => void
          }).webkitGetUserMedia)
      : undefined

  const hasModernGUM = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia)
  if (!AudioCtx || (!hasModernGUM && !legacyGetUserMedia)) {
    options?.onError?.(!isAudioSecureContext() ? "insecure-context" : "unsupported")
    return null
  }

  const audioConstraints: MediaStreamConstraints = {
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  }

  let stream: MediaStream
  try {
    stream = hasModernGUM
      ? await navigator.mediaDevices.getUserMedia(audioConstraints)
      : await new Promise<MediaStream>((resolve, reject) => {
          legacyGetUserMedia!.call(navigator, audioConstraints, resolve, reject)
        })
  } catch (err) {
    const name = err instanceof Error ? err.name : ""
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
      options?.onError?.("not-allowed")
    } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      options?.onError?.("no-device")
    } else {
      options?.onError?.("start_failed")
    }
    return null
  }

  let ctx: AudioContext
  try {
    ctx = new AudioCtx()
    if (ctx.state === "suspended") await ctx.resume()
  } catch {
    for (const t of stream.getTracks()) t.stop()
    options?.onError?.("start_failed")
    return null
  }

  const inputSampleRate = ctx.sampleRate || 48000
  const chunks: Float32Array[] = []
  let totalSamples = 0
  let closed = false
  const startedAt = Date.now()
  const maxMs = Math.max(3000, options?.maxDurationMs ?? DEFAULT_MAX_RECORDING_MS)

  const source = ctx.createMediaStreamSource(stream)
  const processor = ctx.createScriptProcessor(4096, 1, 1)
  const silentGain = ctx.createGain()
  silentGain.gain.value = 0

  let tickTimer: number | null = null
  const teardown = async () => {
    if (tickTimer !== null) {
      window.clearInterval(tickTimer)
      tickTimer = null
    }
    try {
      processor.onaudioprocess = null
      source.disconnect()
      processor.disconnect()
      silentGain.disconnect()
    } catch {
      /* ignore disconnect errors */
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        /* ignore */
      }
    }
    try {
      await ctx.close()
    } catch {
      /* ignore */
    }
  }

  const finalize = async (): Promise<WavRecordingOutput | null> => {
    if (closed) return null
    closed = true
    const durationMs = Math.max(0, Date.now() - startedAt)
    await teardown()
    if (durationMs < MIN_RECORDING_MS || totalSamples === 0) {
      return null
    }
    const merged = new Float32Array(totalSamples)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.length
    }
    const downsampled = downsamplePcm(merged, inputSampleRate, TARGET_STT_SAMPLE_RATE)
    const wavBytes = encodePcm16Wav(downsampled, TARGET_STT_SAMPLE_RATE)
    const wavBuffer = wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength) as ArrayBuffer
    const blob = new Blob([wavBuffer], { type: "audio/wav" })
    return { blob, durationMs, mimeType: "audio/wav" }
  }

  processor.onaudioprocess = (event) => {
    if (closed) return
    const input = event.inputBuffer.getChannelData(0)
    if (!input || input.length === 0) return
    const copy = new Float32Array(input.length)
    let sumSq = 0
    for (let i = 0; i < input.length; i += 1) {
      const s = input[i] ?? 0
      copy[i] = s
      sumSq += s * s
    }
    chunks.push(copy)
    totalSamples += copy.length
    const rms = Math.sqrt(sumSq / input.length)
    options?.onLevel?.(Math.min(1, rms * 5.5))
  }

  source.connect(processor)
  processor.connect(silentGain)
  silentGain.connect(ctx.destination)

  tickTimer = window.setInterval(() => {
    if (closed) return
    const elapsed = Date.now() - startedAt
    options?.onDurationMs?.(elapsed)
    if (elapsed >= maxMs) {
      void finalize().then((out) => options?.onAutoStop?.(out))
    }
  }, 200)

  return {
    stop: finalize,
    cancel: () => {
      if (closed) return
      closed = true
      chunks.length = 0
      totalSamples = 0
      void teardown()
    },
  }
}
