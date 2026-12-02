/**
 * Composer 语音听写 Hook：
 * - 优先使用中转服务器统一云端 STT（按住说话 / 录音转 16kHz PCM WAV → POST /api/stt/transcribe → 填入草稿）；
 * - 中转端未配置 STT 密钥时，自动回落到浏览器 SpeechRecognition API。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  collectRecognitionTranscript,
  dictationShortcutMatchesEvent,
  mergeDictationDraft,
  resolveRecognitionLang,
  speechRecognitionCtorOf,
  type SpeechRecognitionLike,
} from "@/pi/model/voiceDictation"
import { hapticSuccess, hapticWarning } from "@/platform/haptics"
import { startWavRecording, type WavRecordingOutput, type WavRecordingSession } from "@/platform/voice"
import { isNativeApp } from "@/relay/relayEndpoint"
import {
  fetchSttConfig,
  readCachedSttConfig,
  subscribeSttConfigChange,
  transcribeAudioViaRelay,
  type SttConfigSnapshot,
} from "@/relay/stt"

export interface UseVoiceDictationOptions {
  enabled: boolean
  draft: string
  onDraftChange: (next: string) => void
  shortcut: string
  language?: string
  disabled?: boolean
  overlayBlocked?: boolean
  relayUrl?: string | null
  relayToken?: string | null
  relayAuthed?: boolean
  onNotify?: (text: string, tone?: "warn" | "bad") => void
}

export interface UseVoiceDictationResult {
  supported: boolean
  mode: "relay" | "browser"
  providerName: string
  listening: boolean
  transcribing: boolean
  recordingMs: number
  voiceLevel: number | null
  start: () => void
  toggle: () => void
  stop: () => void
  abort: () => void
}

export function useVoiceDictation({
  enabled,
  draft,
  onDraftChange,
  shortcut,
  language,
  disabled = false,
  overlayBlocked = false,
  relayUrl,
  relayToken,
  relayAuthed = false,
  onNotify,
}: UseVoiceDictationOptions): UseVoiceDictationResult {
  const ctor = useMemo(
    () => speechRecognitionCtorOf(typeof window !== "undefined" ? (window as unknown as Record<string, unknown>) : null),
    [],
  )
  const [sttConfig, setSttConfig] = useState<SttConfigSnapshot | null>(() =>
    readCachedSttConfig({ relayUrl, token: relayToken }),
  )
  const [listening, setListening] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [recordingMs, setRecordingMs] = useState(0)
  const [voiceLevel, setVoiceLevel] = useState<number | null>(null)

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const wavSessionRef = useRef<WavRecordingSession | null>(null)
  const transcribeAbortRef = useRef<AbortController | null>(null)
  const recordingStartSeqRef = useRef(0)
  const baseDraftRef = useRef(draft)
  const draftRef = useRef(draft)
  const listeningRef = useRef(listening)
  const transcribingRef = useRef(transcribing)
  const onDraftChangeRef = useRef(onDraftChange)
  const onNotifyRef = useRef(onNotify)

  useLayoutEffect(() => {
    draftRef.current = draft
    listeningRef.current = listening
    transcribingRef.current = transcribing
    onDraftChangeRef.current = onDraftChange
    onNotifyRef.current = onNotify
  })

  useEffect(() => {
    if (!relayAuthed || !relayToken) {
      setSttConfig(null)
      return
    }
    const cached = readCachedSttConfig({ relayUrl, token: relayToken })
    if (cached) setSttConfig(cached)
    const ctrl = new AbortController()
    void fetchSttConfig({ relayUrl, token: relayToken, signal: ctrl.signal })
      .then((next) => {
        if (!ctrl.signal.aborted) setSttConfig(next)
      })
      .catch(() => {
        /* 中转旧版本无 /api/stt/config 时静默回落浏览器语音 */
      })
    const unsubscribe = subscribeSttConfigChange((next) => setSttConfig(next))
    return () => {
      ctrl.abort()
      unsubscribe()
    }
  }, [relayAuthed, relayToken, relayUrl])

  const relayConfigured = Boolean(sttConfig?.configured && relayAuthed && relayToken)
  const mode: "relay" | "browser" = relayConfigured ? "relay" : "browser"
  const providerName = useMemo(() => {
    if (!sttConfig) return ""
    const active = sttConfig.providers.find((item) => item.id === sttConfig.activeProviderId)
    return active?.name || ""
  }, [sttConfig])
  const supported = relayConfigured || ctor !== null

  const submitWavForTranscription = useCallback(
    async (output: WavRecordingOutput | null) => {
      if (!output) {
        hapticWarning()
        onNotifyRef.current?.("说话时间太短，请按住说话后再松开", "warn")
        return
      }
      if (!relayToken) return
      const ctrl = new AbortController()
      transcribeAbortRef.current?.abort()
      transcribeAbortRef.current = ctrl
      setTranscribing(true)
      try {
        const res = await transcribeAudioViaRelay({
          relayUrl,
          token: relayToken,
          audio: output.blob,
          mimeType: output.mimeType,
          language: resolveRecognitionLang(language, typeof navigator !== "undefined" ? navigator.language : undefined),
          signal: ctrl.signal,
        })
        if (transcribeAbortRef.current !== ctrl) return
        const spoken = res.text.trim()
        if (!spoken) {
          hapticWarning()
          onNotifyRef.current?.("未识别到语音内容，请重试", "warn")
          return
        }
        hapticSuccess()
        onDraftChangeRef.current(mergeDictationDraft(draftRef.current, spoken))
      } catch (err) {
        if (ctrl.signal.aborted || transcribeAbortRef.current !== ctrl) return
        hapticWarning()
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : "请稍后重试"
        onNotifyRef.current?.(`语音识别失败：${msg}`, "bad")
      } finally {
        if (transcribeAbortRef.current === ctrl) {
          transcribeAbortRef.current = null
          setTranscribing(false)
        }
      }
    },
    [relayUrl, relayToken, language],
  )

  const abortSession = useCallback(() => {
    recordingStartSeqRef.current += 1
    const wav = wavSessionRef.current
    wavSessionRef.current = null
    if (wav) wav.cancel()
    const ctrl = transcribeAbortRef.current
    transcribeAbortRef.current = null
    if (ctrl) ctrl.abort()

    const rec = recognitionRef.current
    recognitionRef.current = null
    if (rec) {
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      try {
        rec.abort()
      } catch {
        // ignore abort errors after teardown
      }
    }
    setListening(false)
    setTranscribing(false)
    setRecordingMs(0)
    setVoiceLevel(null)
  }, [])

  const stop = useCallback(() => {
    const wav = wavSessionRef.current
    if (wav) {
      wavSessionRef.current = null
      setListening(false)
      setRecordingMs(0)
      setVoiceLevel(null)
      void wav.stop().then((output) => submitWavForTranscription(output))
      return
    }
    const rec = recognitionRef.current
    if (!rec) {
      setListening(false)
      return
    }
    try {
      rec.stop()
    } catch {
      abortSession()
    }
  }, [abortSession, submitWavForTranscription])

  const start = useCallback(() => {
    if (!enabled || disabled || transcribingRef.current) return
    if (relayConfigured) {
      abortSession()
      const seq = recordingStartSeqRef.current
      setRecordingMs(0)
      setVoiceLevel(0)
      const maxDurationMs = Math.min(120, Math.max(10, sttConfig?.maxDurationSec ?? 90)) * 1000
      void startWavRecording({
        maxDurationMs,
        onLevel: (level) => {
          if (recordingStartSeqRef.current === seq) setVoiceLevel(level)
        },
        onDurationMs: (ms) => {
          if (recordingStartSeqRef.current === seq) setRecordingMs(ms)
        },
        onAutoStop: (output) => {
          if (recordingStartSeqRef.current !== seq) return
          wavSessionRef.current = null
          setListening(false)
          setRecordingMs(0)
          setVoiceLevel(null)
          void submitWavForTranscription(output)
        },
        onError: (code) => {
          if (recordingStartSeqRef.current !== seq) return
          wavSessionRef.current = null
          setListening(false)
          setRecordingMs(0)
          setVoiceLevel(null)
          if (code === "insecure-context") {
            onNotifyRef.current?.("当前为 HTTP 非安全上下文，浏览器禁止录音；请通过 HTTPS 或原生 App 使用语音输入", "warn")
          } else if (code === "not-allowed") {
            onNotifyRef.current?.(
              isNativeApp()
                ? "麦克风权限被拒绝，请在系统设置中开启麦克风权限"
                : "麦克风权限被拒绝，请在浏览器地址栏允许访问",
              "warn",
            )
          } else if (code === "no-device") {
            onNotifyRef.current?.("未检测到可用音频输入设备", "warn")
          } else {
            onNotifyRef.current?.("无法启动语音录制", "warn")
          }
        },
      }).then((session) => {
        if (!session) return
        if (recordingStartSeqRef.current !== seq) {
          session.cancel()
          return
        }
        wavSessionRef.current = session
        setListening(true)
      })
      return
    }

    if (!ctor) return
    abortSession()
    try {
      const rec = new ctor()
      baseDraftRef.current = draftRef.current
      rec.continuous = true
      rec.interimResults = true
      rec.lang = resolveRecognitionLang(language, typeof navigator !== "undefined" ? navigator.language : undefined)
      rec.onresult = (event) => {
        if (recognitionRef.current !== rec) return
        const spoken = collectRecognitionTranscript(event.results)
        if (!spoken) return
        onDraftChangeRef.current(mergeDictationDraft(baseDraftRef.current, spoken))
      }
      rec.onerror = (event) => {
        if (recognitionRef.current !== rec) return
        rec.onresult = null
        rec.onerror = null
        rec.onend = null
        recognitionRef.current = null
        setListening(false)
        const code = event.error ?? ""
        if (code === "not-allowed" || code === "service-not-allowed") {
          onNotifyRef.current?.("麦克风权限被拒绝，请在浏览器地址栏允许访问", "warn")
        } else if (code && code !== "aborted" && code !== "no-speech") {
          onNotifyRef.current?.("语音听写不可用", "warn")
        }
      }
      rec.onend = () => {
        if (recognitionRef.current !== rec) return
        recognitionRef.current = null
        setListening(false)
      }
      recognitionRef.current = rec
      rec.start()
      setListening(true)
    } catch {
      recognitionRef.current = null
      setListening(false)
      onNotifyRef.current?.("无法启动语音听写", "warn")
    }
  }, [ctor, enabled, disabled, language, relayConfigured, sttConfig?.maxDurationSec, abortSession, submitWavForTranscription])

  const toggle = useCallback(() => {
    if (listeningRef.current) stop()
    else start()
  }, [stop, start])

  useEffect(() => {
    if (!enabled || disabled) abortSession()
  }, [enabled, disabled, abortSession])

  useEffect(() => abortSession, [abortSession])

  useEffect(() => {
    if (!enabled || !supported || disabled || overlayBlocked || !shortcut) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as Element | null
      if (target && typeof target.closest === "function" && target.closest('[data-pi-part="shell-pane"], .xterm')) {
        return
      }
      if (listeningRef.current && event.key === "Escape") {
        event.preventDefault()
        abortSession()
        return
      }
      if (!dictationShortcutMatchesEvent(shortcut, event)) return
      event.preventDefault()
      toggle()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enabled, supported, disabled, overlayBlocked, shortcut, toggle, abortSession])

  return {
    supported,
    mode,
    providerName,
    listening,
    transcribing,
    recordingMs,
    voiceLevel,
    start,
    toggle,
    stop,
    abort: abortSession,
  }
}
