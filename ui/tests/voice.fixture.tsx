import { useLayoutEffect, useState } from "react"
import { useVoiceDictation } from "../src/pi/hooks/useVoiceDictation"
import { DesktopSttSettingsRows, MobileSttSettingsRows } from "../src/pi/settings/pages/SttSection"
import { SettingsProvider } from "../src/pi/settings/SettingsContext"
import type { SettingsContextValue } from "../src/pi/settings/types"
import { notifySttConfigChanged, type SttProviderSummary } from "../src/relay/stt"

const relayUrl = "ws://127.0.0.1/"
const token = "speech-fixture"
let late: (() => void) | undefined
let aborts = 0
const snapshots: string[] = []

export function Dictation() {
  const [roomId, setRoom] = useState("first")
  const [sessionId, signIn] = useState("one")
  const [draft, setDraft] = useState("")
  const [enabled, enable] = useState(true)
  const [disabled, disable] = useState(false)
  const [relayToken, setToken] = useState(token)
  const voice = useVoiceDictation({
    roomId, sessionId, enabled, disabled, draft, onDraftChange: setDraft,
    shortcut: "", relayAuthed: true, relayUrl, relayToken,
  })
  useLayoutEffect(() => {
    snapshots.push(voice.providerName)
    if (!enabled || disabled || roomId !== "first" || sessionId !== "one") late?.()
  }, [roomId, sessionId, enabled, disabled, relayToken, voice.providerName])

  return <>
    <button onClick={voice.start}>Listen</button>
    <button onClick={voice.stop}>Stop</button>
    <button onClick={() => enable(false)}>Turn off</button>
    <button onClick={() => disable(true)}>Block</button>
    <button onClick={() => setRoom("next")}>Switch room</button>
    <button onClick={() => signIn("two")}>Log in again</button>
    <button onClick={() => setToken("other")}>Change viewer</button>
    <output id="draft">{draft}</output>
    <output id="listening">{String(voice.listening)}</output>
    <output id="provider">{voice.providerName}</output>
  </>
}

class Recognition {
  onresult?: (e: unknown) => void
  start() {
    const result = this.onresult
    late = () => result?.({ results: [[{ transcript: "old room" }]] })
  }
  abort() { aborts++ }
}

const ready = Promise.withResolvers<{ ok: boolean }>()
const stopped = Promise.withResolvers<{ ok: boolean; base64: string; durationMs: number }>()
const native = {
  starts: 0, stops: 0, cancels: 0,
  async start() { return { ok: true } },
  async startWavRecording() { this.starts++; return ready.promise },
  async stopWavRecording() { this.stops++; return stopped.promise },
  async cancelWavRecording() { this.cancels++; return { ok: true } },
}

function installSpeechFixture(android: boolean) {
  Object.assign(window, {
    SpeechRecognition: Recognition, snapshots, abortCount: () => aborts,
    native, allow: () => ready.resolve({ ok: true }),
    release: () => stopped.resolve({ ok: true, base64: btoa("RIFF" + "\0".repeat(60)), durationMs: 1000 }),
  })
  if (android) Object.assign(window, { Capacitor: {
    isNativePlatform: () => true, getPlatform: () => "android", Plugins: { PiSpeech: native },
  } })
}

const scenario = new URLSearchParams(location.search).get("case")
if (scenario?.startsWith("voice")) installSpeechFixture(scenario === "voice-android")

export function SpeechSettings({ mobile }: { mobile: boolean }) {
  const [login, signIn] = useState(1)
  const context = {
    p: { relay: { relayUrl, token, authed: true, browserOnline: true, settingsSession: { id: String(login) } } },
    act: { notify: () => {} },
  } as unknown as SettingsContextValue
  const provider = (id: string, name: string): SttProviderSummary => ({
    id, name, protocol: "openai_whisper", baseUrl: "http://127.0.0.1/", model: "standard",
    models: ["standard"], prompt: "", builtin: false, hasApiKey: false, apiKeyHint: null, keySource: null,
  })
  const switchDefault = () => notifySttConfigChanged({
    configured: false, activeProviderId: "next", updatedAt: 200,
    providers: [provider("first", "Provider"), provider("next", "Second")],
    maxBytes: 8_388_608, maxDurationSec: 90, protocols: [],
  }, { relayUrl, token })
  return <SettingsProvider {...context}>
    <button onClick={() => signIn(n => n + 1)}>New login</button>
    <button onClick={switchDefault}>Change default</button>
    {mobile ? <MobileSttSettingsRows /> : <DesktopSttSettingsRows />}
  </SettingsProvider>
}
