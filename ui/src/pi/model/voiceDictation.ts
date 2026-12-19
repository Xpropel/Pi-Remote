/**
 * Composer voice dictation (Web Speech API) pure logic (no React / DOM; loaded directly by node --test).
 */
import { chordOf, chordSignature, keycapOf, type ShortcutKeyInput } from "../settings/pages/shortcutsLogic.ts"
import { tpl } from "../../i18n/index.ts"

export interface SpeechRecognitionAlternativeLike {
  transcript?: string
}

export interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean
  readonly length: number
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined
}

export interface SpeechRecognitionEventLike {
  readonly results: {
    readonly length: number
    readonly [index: number]: SpeechRecognitionResultLike | undefined
  }
}

export interface SpeechRecognitionErrorEventLike {
  readonly error?: string
  readonly message?: string
}

export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike

export interface DictationKeyEvent extends ShortcutKeyInput {
  isComposing?: boolean
  keyCode?: number
  repeat?: boolean
}

/** Extract available SpeechRecognition constructor from host object (prefer standard, fall back to webkit prefix). */
export function speechRecognitionCtorOf(
  scope: { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown } | null | undefined,
): SpeechRecognitionConstructor | null {
  if (!scope) return null
  if (typeof scope.SpeechRecognition === "function") return scope.SpeechRecognition as SpeechRecognitionConstructor
  if (typeof scope.webkitSpeechRecognition === "function") return scope.webkitSpeechRecognition as SpeechRecognitionConstructor
  return null
}

/** Join speech recognition result list into readable text. */
export function collectRecognitionTranscript(results: SpeechRecognitionEventLike["results"] | null | undefined): string {
  if (!results || typeof results.length !== "number") return ""
  const chunks: string[] = []
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]
    const transcript = result?.[0]?.transcript
    if (typeof transcript === "string" && transcript.length > 0) chunks.push(transcript)
  }
  return chunks.join("").trim()
}

/** Merge dictation transcript into pre-dictation base draft, preserving existing text and adding a space when needed. */
export function mergeDictationDraft(baseDraft: string, spoken: string): string {
  const clean = spoken.trim()
  if (!clean) return baseDraft
  if (!baseDraft) return clean
  if (/[\s\n]$/.test(baseDraft)) return `${baseDraft}${clean}`
  return tpl`${baseDraft} ${clean}`
}

const RECOGNITION_LANG_DEFAULTS: Record<string, string> = {
  zh: "zh-CN",
  en: "en-US",
  ja: "ja-JP",
  ko: "ko-KR",
  es: "es-ES",
  fr: "fr-FR",
}

const RECOGNITION_LANG_CANONICAL: Record<string, string> = {
  "zh-cn": "zh-CN",
  "en-us": "en-US",
  "ja-jp": "ja-JP",
  "ko-kr": "ko-KR",
  "es-es": "es-ES",
  "fr-fr": "fr-FR",
}

function normalizeRecognitionTag(tag: string | undefined): string {
  const trimmed = (tag ?? "").trim()
  if (!trimmed) return ""
  const lower = trimmed.toLowerCase()
  if (lower in RECOGNITION_LANG_DEFAULTS) return RECOGNITION_LANG_DEFAULTS[lower]
  if (lower in RECOGNITION_LANG_CANONICAL) return RECOGNITION_LANG_CANONICAL[lower]
  return trimmed
}

/** Normalize dictation recognition language; "auto" follows browser language and falls back to zh-CN. */
export function resolveRecognitionLang(language: string | undefined, browserLang?: string): string {
  const normalized = language?.trim()
  if (normalized && normalized.toLowerCase() !== "auto") {
    return normalizeRecognitionTag(normalized)
  }
  return normalizeRecognitionTag(browserLang) || "zh-CN"
}

const SHORTCUT_MODIFIER_ALIASES: Record<string, string> = {
  alt: "⌥",
  option: "⌥",
  opt: "⌥",
  "⌥": "⌥",
  cmd: "⌘",
  command: "⌘",
  meta: "⌘",
  super: "⌘",
  win: "⌘",
  "⌘": "⌘",
  ctrl: "Ctrl",
  control: "Ctrl",
  "⌃": "Ctrl",
  shift: "⇧",
  "⇧": "⇧",
}

function normalizeShortcutPart(part: string): string {
  const mapped = SHORTCUT_MODIFIER_ALIASES[part.trim().toLowerCase()]
  return mapped ?? part.trim()
}

/** Check whether a keydown matches the configured dictation shortcut (supports single-key Caps Lock and chords). */
export function dictationShortcutMatchesEvent(shortcut: string, event: DictationKeyEvent): boolean {
  if (!shortcut || event.isComposing || event.keyCode === 229 || event.repeat) return false
  const parts = shortcut
    .split(/\s+\+\s+/)
    .map(normalizeShortcutPart)
    .filter(Boolean)
  if (parts.length === 0) return false
  if (parts.length === 1 && parts[0].toLowerCase() === "caps lock") {
    return keycapOf(event.key) === "Caps Lock" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
  }
  const chord = chordOf(event)
  if (!chord) return false
  return chordSignature(chord) === chordSignature(parts)
}
