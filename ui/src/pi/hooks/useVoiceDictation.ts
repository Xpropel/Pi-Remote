/**
 * Composer voice dictation hook:
 * - Prefers unified cloud STT on the relay server (hold to talk / record 16kHz PCM WAV -> POST /api/stt/transcribe -> insert into draft);
 * - Automatically falls back to the browser SpeechRecognition API when no STT key is configured on the relay.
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
import { t, tpl } from "../../i18n/index.ts"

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

  useLayoutEffect(() => {
    if (!relayAuthed || !relayToken) {
      setSttConfig(null)
      return
    }
    const cached = readCachedSttConfig({ relayUrl, token: relayToken })
    setSttConfig(cached)
    const ctrl = new AbortController()
    const unsubscribe = subscribeSttConfigChange(setSttConfig, { relayUrl, token: relayToken })
    void fetchSttConfig({ relayUrl, token: relayToken, signal: ctrl.signal }).catch(() => {
      /* Silently fall back to browser speech when legacy relay lacks /api/stt/config */
    })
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
        onNotifyRef.current?.(t("Recording too short; hold to speak and then release"), "warn")
        return
      }
      if (!relayAuthed || !relayToken) return
      const ctrl = new AbortController()
      transcribeAbortRef.current?.abort()
      transcribeAbortRef.current = ctrl
      transcribingRef.current = true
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
          onNotifyRef.current?.(t("No speech recognized; please try again"), "warn")
          return
        }
        hapticSuccess()
        onDraftChangeRef.current(mergeDictationDraft(draftRef.current, spoken))
      } catch (err) {
        if (ctrl.signal.aborted || transcribeAbortRef.current !== ctrl) return
        hapticWarning()
        const msg = err instanceof Error && err.message.trim() ? err.message.trim() : t("Please try again later")
        onNotifyRef.current?.(tpl`Speech recognition failed: ${msg}`, "bad")
      } finally {
        if (transcribeAbortRef.current === ctrl) {
          transcribeAbortRef.current = null
          transcribingRef.current = false
          setTranscribing(false)
        }
      }
    },
    [relayAuthed, relayUrl, relayToken, language],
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
    listeningRef.current = false
    transcribingRef.current = false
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
      // Native stop may finish after logout, a server switch or a new
      // recording. Never upload audio from a retired recording.
      const seq = ++recordingStartSeqRef.current
      void wav.stop().then((output) => {
        if (recordingStartSeqRef.current === seq) return submitWavForTranscription(output)
      }).catch(() => {
        if (recordingStartSeqRef.current === seq) onNotifyRef.current?.(t("Voice dictation unavailable"), "warn")
      })
      return
    }
    const rec = recognitionRef.current
    if (!rec) {
      // The permission dialog might still be open. A pending start should
      // cancel its session as soon as it resolves.
      recordingStartSeqRef.current += 1
      setVoiceLevel(null)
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
          recordingStartSeqRef.current += 1
          wavSessionRef.current = null
          setListening(false)
          setRecordingMs(0)
          setVoiceLevel(null)
          void submitWavForTranscription(output)
        },
        onError: (code) => {
          if (recordingStartSeqRef.current !== seq) return
          recordingStartSeqRef.current += 1
          wavSessionRef.current = null
          setListening(false)
          setRecordingMs(0)
          setVoiceLevel(null)
          if (code === "insecure-context") {
            onNotifyRef.current?.(t("Browser blocks recording on insecure HTTP; use HTTPS or the native app for voice input"), "warn")
          } else if (code === "not-allowed") {
            onNotifyRef.current?.(
              isNativeApp()
                ? t("Microphone permission denied — enable microphone access in system settings")
                : t("Microphone permission denied. Allow access in your browser's address bar."),
              "warn",
            )
          } else if (code === "no-device") {
            onNotifyRef.current?.(t("No audio input device detected"), "warn")
          } else {
            onNotifyRef.current?.(t("Unable to start audio recording"), "warn")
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
          onNotifyRef.current?.(t("Microphone permission denied. Allow access in your browser's address bar."), "warn")
        } else if (code && code !== "aborted" && code !== "no-speech") {
          onNotifyRef.current?.(t("Voice dictation unavailable"), "warn")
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
      onNotifyRef.current?.(t("Unable to start voice dictation"), "warn")
    }
  }, [ctor, enabled, disabled, language, relayConfigured, sttConfig?.maxDurationSec, abortSession, submitWavForTranscription])

  const toggle = useCallback(() => {
    if (listeningRef.current) stop()
    else start()
  }, [stop, start])

  useEffect(() => {
    if (!enabled || disabled) abortSession()
  }, [enabled, disabled, abortSession])

  useLayoutEffect(() => abortSession, [abortSession, relayAuthed, relayUrl, relayToken])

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
