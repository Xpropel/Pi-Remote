/**
 * Settings > General > Cloud speech-to-text (STT) provider config (shared desktop / phone).
 *
 * - Keys are stored centrally on the relay server (data/accounts/<account>/stt.json, 0600); this page shows masked hints only;
 * - Built-in defaults for Alibaba Cloud Bailian and DeepSeek Speech, plus custom OpenAI Whisper-compatible /
 *   Chat Audio / DeepSeek ASR providers;
 * - All colors consume --st-* tokens; no literal color values, no direct localStorage writes.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent } from "react"
import { Plus, RefreshCw } from "lucide-react"
import { localizeServerMessage } from "@/i18n/serverMessages"
import {
  deleteSttProvider,
  fetchSttConfig,
  readCachedSttConfig,
  saveSttConfig,
  sttProtocolLabelOf,
  testSttProvider,
  type SttConfigSnapshot,
  type SttProtocol,
  type SttProviderSummary,
  type SttUpsertProviderInput,
} from "@/relay/stt"
import { useSttConfig } from "@/pi/hooks/useSttConfig"
import { settingsSessionKey } from "./useSettingsOperationTarget"
import { SettingsModal } from "../ConfigModals"
import { useConfigFeedback } from "../useConfigFeedback.tsx"
import { useSettings } from "../useSettings"
import {
  SettingsActionBar,
  SettingsActionButton,
  SettingsRow,
  SettingsSelect,
  SettingsStatusDot,
} from "../ui"
import {
  MobileActionBar,
  MobileActionButton,
  MobileRow,
  MobileSelect,
} from "../mobile/atoms"
import { t, tpl } from "../../../i18n/index.ts"

const MONO: CSSProperties = { fontFamily: "var(--st-font-mono)", fontSize: 12.5, letterSpacing: "-0.01em" }
const INLINE_ACTIONS: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 6 }
const TITLE_WRAP: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "4px 8px", minWidth: 0 }
const STATE_TEXT: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 5, color: "var(--st-text-3)", fontSize: 12, fontWeight: 400 }
const CUSTOM_MODEL_VALUE = "__custom_model__"

const PROTOCOL_OPTIONS: readonly { value: SttProtocol; label: string; placeholderUrl: string; placeholderModel: string }[] = [
  {
    value: "openai_whisper",
    label: t("OpenAI Whisper compatible (/audio/transcriptions)"),
    placeholderUrl: "https://api.openai.com/v1",
    placeholderModel: "whisper-1",
  },
  {
    value: "dashscope_chat_audio",
    label: t("Alibaba Cloud DashScope / Chat Audio (/chat/completions)"),
    placeholderUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    placeholderModel: "qwen3.8-omni-flash",
  },
  {
    value: "deepseek_asr",
    label: t("DeepSeek ASR (/tools/asr)"),
    placeholderUrl: "https://api.deepseek.com/v1",
    placeholderModel: "deepseek-asr",
  },
]

function errorTextOf(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return localizeServerMessage(err.message.trim())
  if (typeof err === "string" && err.trim()) return localizeServerMessage(err.trim())
  return t("Operation failed. Please try again later")
}

function endpointHostOf(url: string): string {
  try {
    const parsed = new URL(url)
    const p = parsed.pathname.replace(/\/+$/, "")
    return `${parsed.host}${p}`
  } catch {
    return url
  }
}

function useSpeechSession() {
  const { p: { relay } } = useSettings()
  const ready = Boolean(relay.authed && relay.browserOnline && relay.token)
  // Login IDs are opaque. Never put bearer credentials in a React key.
  return JSON.stringify([settingsSessionKey(relay), relay.transportUrl ?? relay.relayUrl, ready])
}

function useSttSettingsState() {
  const { p, act } = useSettings()
  const { relay } = p
  const relayUrl = relay.transportUrl ?? relay.relayUrl
  const requests = useRef<AbortController | null>(null)
  const ready = Boolean(relay.authed && relay.browserOnline && relay.token)
  const config = useSttConfig(relayUrl, ready ? relay.token : null)
  const [loading, setLoading] = useState(ready)
  const [failure, setFailure] = useState<{ at: SttConfigSnapshot | null; message: string } | null>(null)
  const error = failure?.at === config ? failure.message : null
  const [savingActive, setSavingActive] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testNotes, setTestNotes] = useState<Record<string, string>>({})
  const [modal, setModal] = useState<{ open: boolean; provider: SttProviderSummary | null }>({ open: false, provider: null })

  const load = useCallback((signal: AbortSignal) => {
    const scope = { relayUrl, token: relay.token }
    return fetchSttConfig({ ...scope, signal }).catch(err => {
      if (!signal.aborted) setFailure({ at: readCachedSttConfig(scope), message: errorTextOf(err) })
    }).finally(() => {
      if (!signal.aborted) setLoading(false)
    })
  }, [relayUrl, relay.token])

  useLayoutEffect(() => {
    if (!ready) return
    const controller = new AbortController()
    requests.current = controller
    void load(controller.signal)
    return () => {
      requests.current = null
      controller.abort()
    }
  }, [ready, load])

  const reload = () => {
    const signal = requests.current?.signal
    if (!signal || signal.aborted || loading) return
    setLoading(true)
    setFailure(null)
    void load(signal)
  }

  const selectActive = async (providerId: string) => {
    const signal = requests.current?.signal
    if (!ready || savingActive || !signal || signal.aborted) return
    setSavingActive(true)
    try {
      const next = await saveSttConfig({ relayUrl, token: relay.token, adminToken: relay.adminToken, signal, activeProviderId: providerId })
      if (signal.aborted) return
      const picked = next.providers.find((item) => item.id === next.activeProviderId)
      act.notify(picked ? tpl`Switched speech recognition provider to ${picked.name}` : t("Updated default speech recognition provider"))
    } catch (err) {
      if (signal.aborted) return
      act.notify(tpl`Failed to switch: ${errorTextOf(err)}`, "bad")
    } finally {
      if (!signal.aborted) setSavingActive(false)
    }
  }

  const runTest = async (provider: SttProviderSummary) => {
    const signal = requests.current?.signal
    if (!ready || testingId || !signal || signal.aborted) return
    setTestingId(provider.id)
    try {
      const result = await testSttProvider({
        relayUrl,
        token: relay.token,
        adminToken: relay.adminToken, signal,
        payload: { providerId: provider.id },
      })
      if (signal.aborted) return
      const note = tpl`Endpoint healthy · ${result.latencyMs} ms`
      setTestNotes((prev) => ({ ...prev, [provider.id]: note }))
      act.notify(tpl`${provider.name} (${result.model})${note}`)
    } catch (err) {
      if (signal.aborted) return
      const msg = errorTextOf(err)
      setTestNotes((prev) => ({ ...prev, [provider.id]: tpl`Test failed: ${msg}` }))
      act.notify(tpl`${provider.name} test failed: ${msg}`, "bad")
    } finally {
      if (!signal.aborted) setTestingId(null)
    }
  }

  const saveProvider = async (payload: SttUpsertProviderInput, setActive: boolean) => {
    const signal = requests.current?.signal
    if (!ready || !signal || signal.aborted) throw new Error(t("Not connected to relay server"))
    await saveSttConfig({
      relayUrl,
      token: relay.token,
      adminToken: relay.adminToken, signal,
      provider: payload,
      setActive,
    })
    if (signal.aborted) throw new DOMException("Aborted", "AbortError")
    setTestNotes({})
    act.notify(tpl`Saved speech recognition provider “${payload.name || payload.id}”`)
  }

  const removeProvider = async (id: string) => {
    const signal = requests.current?.signal
    if (!ready || !signal || signal.aborted) throw new Error(t("Not connected to relay server"))
    await deleteSttProvider({ relayUrl, token: relay.token, adminToken: relay.adminToken, signal, id })
    if (signal.aborted) throw new DOMException("Aborted", "AbortError")
    setTestNotes({})
    act.notify(t("Deleted speech recognition provider"))
  }

  const testDraft = async (payload: {
    providerId?: string
    name?: string
    protocol: SttProtocol
    baseUrl: string
    model: string
    prompt?: string
    apiKey?: string
  }) => {
    const signal = requests.current?.signal
    if (!ready || !signal || signal.aborted) throw new Error(t("Not connected to relay server"))
    return testSttProvider({ relayUrl, token: relay.token, adminToken: relay.adminToken, signal, payload })
  }

  const selectOptions = useMemo(() => {
    const list = config?.providers ?? []
    return list.map((item) => ({
      value: item.id,
      label: item.hasApiKey ? `${item.name} · ${item.model}` : tpl`${item.name} (API key not set)`,
    }))
  }, [config])

  return {
    ready,
    config,
    loading,
    error,
    savingActive,
    testingId,
    testNotes,
    modal,
    setModal,
    reload,
    selectActive,
    runTest,
    saveProvider,
    removeProvider,
    testDraft,
    selectOptions,
  }
}

function ProviderTitle({ provider, isActive }: { provider: SttProviderSummary; isActive: boolean }) {
  return (
    <span style={TITLE_WRAP} data-stt-provider={provider.id}>
      <span>{provider.name}</span>
      <span style={STATE_TEXT}>
        <SettingsStatusDot tone={provider.hasApiKey ? "online" : "offline"} />
        {provider.hasApiKey ? (isActive ? t("Active") : t("Configured")) : t("Not configured")}
      </span>
    </span>
  )
}

function ProviderDescription({ provider, testNote }: { provider: SttProviderSummary; testNote?: string }) {
  return (
    <>
      <span style={MONO}>{provider.model || sttProtocolLabelOf(provider.protocol)}</span>
      {" · "}
      <span style={MONO}>{endpointHostOf(provider.baseUrl)}</span>
      {provider.hasApiKey && provider.apiKeyHint ? (
        <>
          {t(" · Key ")}
          <span style={MONO}>{provider.apiKeyHint}</span>
        </>
      ) : (
        t(" · API key not set")
      )}
      {testNote ? ` · ${testNote}` : ""}
    </>
  )
}

function SttProviderModal({
  provider,
  isCurrentActive,
  onClose,
  onSave,
  onDelete,
  onTest,
}: {
  provider: SttProviderSummary | null
  isCurrentActive: boolean
  onClose: () => void
  onSave: (payload: SttUpsertProviderInput, setActive: boolean) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onTest: (payload: {
    providerId?: string
    name?: string
    protocol: SttProtocol
    baseUrl: string
    model: string
    prompt?: string
    apiKey?: string
  }) => Promise<{ latencyMs: number; model: string }>
}) {
  const isEdit = Boolean(provider)
  const isBuiltin = Boolean(provider?.builtin)
  const presetModels = provider?.models ?? []
  const model = provider?.model ?? ""
  const preset = presetModels.includes(model)
  const [id, setId] = useState(provider?.id ?? "")
  const [name, setName] = useState(provider?.name ?? "")
  const [protocol, setProtocol] = useState<SttProtocol>(provider?.protocol ?? "openai_whisper")
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "")
  const [modelSelect, setModelSelect] = useState(preset ? model : presetModels.length ? CUSTOM_MODEL_VALUE : "")
  const [customModel, setCustomModel] = useState(preset ? "" : model)
  const [apiKey, setApiKey] = useState("")
  const [clearApiKey, setClearApiKey] = useState(false)
  const [prompt, setPrompt] = useState(provider?.prompt ?? "")
  const [activate, setActivate] = useState<boolean | null>(null)
  const setActive = activate ?? (isCurrentActive || !isEdit)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testFeedback, setTestFeedback] = useState<string | null>(null)
  const { setError, feedback, field, clearField } = useConfigFeedback<"id" | "url" | "model">()

  const busy = saving || deleting || testing
  const effectiveModel =
    presetModels.length > 0 && modelSelect !== CUSTOM_MODEL_VALUE ? modelSelect.trim() : customModel.trim()
  const protocolMeta = PROTOCOL_OPTIONS.find((item) => item.value === protocol) ?? PROTOCOL_OPTIONS[0]

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const trimmedId = id.trim().toLowerCase()
    const trimmedUrl = baseUrl.trim()
    if (!trimmedId || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(trimmedId)) {
      setError(t("Provider ID must start with a lowercase letter or digit and use only a-z, 0-9, -, _"), "id")
      return
    }
    if (!trimmedUrl) {
      setError(t("Enter the endpoint Base URL"), "url")
      return
    }
    if (!effectiveModel && protocol !== "deepseek_asr") {
      setError(t("Enter the speech recognition model name"), "model")
      return
    }
    setError(null)
    setSaving(true)
    try {
      await onSave(
        {
          id: trimmedId,
          name: name.trim() || trimmedId,
          protocol,
          baseUrl: trimmedUrl,
          model: effectiveModel || "deepseek-asr",
          prompt: prompt.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
        },
        setActive,
      )
      onClose()
    } catch (err) {
      setError(errorTextOf(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async () => {
    if (busy) return
    setError(null)
    setTestFeedback(null)
    setTesting(true)
    try {
      const res = await onTest({
        providerId: isEdit ? provider?.id : undefined,
        name: name.trim() || id.trim() || t("Custom provider"),
        protocol,
        baseUrl: baseUrl.trim(),
        model: effectiveModel || (protocol === "deepseek_asr" ? "deepseek-asr" : ""),
        prompt: prompt.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      setTestFeedback(tpl`Test passed (${res.model} · ${res.latencyMs} ms)`)
    } catch (err) {
      setError(errorTextOf(err))
    } finally {
      setTesting(false)
    }
  }

  const handleDelete = async () => {
    if (!provider || isBuiltin || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setError(null)
    setDeleting(true)
    try {
      await onDelete(provider.id)
      onClose()
    } catch (err) {
      setError(errorTextOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <SettingsModal
      open
      title={isEdit ? tpl`Configure speech provider · ${provider?.name}` : t("Add custom speech provider")}
      subtitle={
        isEdit
          ? t("API keys are stored only on the relay server (0600); leave blank to keep the existing key.")
          : t("Supports any OpenAI Whisper-compatible, Chat Audio, or DeepSeek ASR endpoint.")
      }
      busy={busy}
      onClose={onClose}
    >
      <form
        className="settings-modal-form"
        noValidate
        onSubmit={(e) => void submit(e)}
        onChange={() => { if (testFeedback) setTestFeedback(null) }}
      >
        {feedback ?? (testFeedback && (
          <div className="settings-modal-feedback settings-modal-hint" role="status">
            {testFeedback}
          </div>
        ))}
        <div className="settings-modal-body">
          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Provider ID *")}</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              {...field("id")}
              required
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder={t("e.g. siliconflow, groq, local-whisper")}
              readOnly={isEdit}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Display name")}</span>
            <input
              type="text"
              className="settings-modal-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("e.g. SiliconFlow Speech")}
              disabled={busy}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("API protocol")}</span>
            <select
              className="settings-modal-select"
              value={protocol}
              onChange={(e) => {
                if (e.target.value === "deepseek_asr") clearField("model")
                setProtocol(e.target.value as SttProtocol)
              }}
              disabled={busy || isBuiltin}
            >
              {PROTOCOL_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Base URL *")}</span>
            <input
              type="url"
              className="settings-modal-input settings-modal-mono"
              {...field("url")}
              required
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={protocolMeta.placeholderUrl}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          {presetModels.length > 0 ? (
            <>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Speech model")}</span>
                <select
                  className="settings-modal-select settings-modal-mono"
                  value={modelSelect}
                  onChange={(e) => { clearField("model"); setModelSelect(e.target.value) }}
                  disabled={busy}
                >
                  {presetModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value={CUSTOM_MODEL_VALUE}>{t("Custom model name…")}</option>
                </select>
              </label>
              {modelSelect === CUSTOM_MODEL_VALUE ? (
                <label className="settings-modal-field">
                  <span className="settings-modal-label">{t("Custom model ID *")}</span>
                  <input
                    type="text"
                    className="settings-modal-input settings-modal-mono"
                    {...field("model")}
                    required={protocol !== "deepseek_asr"}
                    value={customModel}
                    onChange={(e) => setCustomModel(e.target.value)}
                    placeholder={protocolMeta.placeholderModel}
                    disabled={busy}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              ) : null}
            </>
          ) : (
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Speech model name *")}</span>
              <input
                type="text"
                className="settings-modal-input settings-modal-mono"
                {...field("model")}
                required={protocol !== "deepseek_asr"}
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                placeholder={protocolMeta.placeholderModel}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
          )}

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("API key")}</span>
            <input
              type="password"
              className="settings-modal-input settings-modal-mono"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value)
                if (e.target.value.trim()) setClearApiKey(false)
              }}
              placeholder={provider?.hasApiKey ? t("Configured key (leave blank to keep unchanged)") : "sk-..."}
              disabled={busy}
              autoComplete="new-password"
            />
            {provider?.hasApiKey && provider.apiKeyHint ? (
              <span className="settings-modal-hint">{t("Saved key: ")}{provider.apiKeyHint}
                {provider.keySource === "env" ? t(" (from environment variable)") : ""}
              </span>
            ) : null}
          </label>

          {provider?.hasApiKey && provider.keySource !== "env" ? (
            <label className="settings-modal-check">
              <input
                type="checkbox"
                checked={clearApiKey}
                onChange={(e) => setClearApiKey(e.target.checked)}
                disabled={busy || apiKey.trim().length > 0}
              />
              <span>{t("Clear saved API key")}</span>
            </label>
          ) : null}

          {protocol !== "deepseek_asr" ? (
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Recognition prompt (optional)")}</span>
              <input
                type="text"
                className="settings-modal-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={t("e.g. Preserve technical terms and punctuation")}
                disabled={busy}
              />
            </label>
          ) : null}

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={setActive}
              onChange={(e) => setActivate(e.target.checked)}
              disabled={busy}
            />
            <span>{t("Set as default speech recognition provider after saving")}</span>
          </label>
        </div>

        <div className="settings-modal-foot">
          {isEdit && !isBuiltin ? (
            <button
              type="button"
              className="settings-modal-btn settings-modal-btn--danger"
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {deleting ? t("Deleting…") : confirmDelete ? t("Confirm delete?") : t("Delete provider")}
            </button>
          ) : null}
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--ghost"
            disabled={busy}
            onClick={() => void handleTest()}
          >
            {testing ? t("Testing…") : t("Test endpoint")}
          </button>
          <span className="settings-modal-spacer" />
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="settings-modal-btn settings-modal-btn--primary" disabled={busy}>
            {saving ? t("Saving…") : t("Save")}
          </button>
        </div>
      </form>
    </SettingsModal>
  )
}

/** Cloud speech provider config row inside Desktop Settings > General > Voice input. */
export function DesktopSttSettingsRows() {
  const session = useSpeechSession()
  return <DesktopSpeechRows key={session} />
}

function DesktopSpeechRows() {
  const stt = useSttSettingsState()
  const providers = stt.config?.providers ?? []

  return (
    <>
      <SettingsSelect
        label={t("Cloud speech recognition provider")}
        description={
          !stt.ready
            ? t("Connect to the relay server to configure cloud speech recognition (shared by Web and App)")
            : stt.error
              ? tpl`Failed to load: ${stt.error}`
              : stt.config?.configured
                ? t("Audio is transcribed through the relay server using the selected provider without exposing API keys")
                : t("No speech provider API key configured yet; click Configure below to enable")
        }
        value={stt.config?.activeProviderId ?? ""}
        options={stt.selectOptions.length > 0 ? stt.selectOptions : [{ value: "", label: stt.loading ? t("Loading…") : t("Not connected") }]}
        disabled={!stt.ready || stt.loading || stt.savingActive || stt.selectOptions.length === 0}
        onChange={(value) => {
          if (value) void stt.selectActive(value)
        }}
      />

      {providers.map((provider) => {
        const isActive = stt.config?.activeProviderId === provider.id
        const testing = stt.testingId === provider.id
        return (
          <SettingsRow
            key={provider.id}
            title={<ProviderTitle provider={provider} isActive={isActive} />}
            description={<ProviderDescription provider={provider} testNote={stt.testNotes[provider.id]} />}
          >
            <span style={INLINE_ACTIONS}>
              <SettingsActionButton
                title={tpl`Test ${provider.name}`}
                label={testing ? t("Testing…") : t("Test")}
                disabled={!stt.ready || !provider.hasApiKey || Boolean(stt.testingId)}
                onClick={() => void stt.runTest(provider)}
              />
              <SettingsActionButton
                title={tpl`Configure ${provider.name}`}
                label={t("Configure")}
                disabled={!stt.ready}
                onClick={() => stt.setModal({ open: true, provider })}
              />
            </span>
          </SettingsRow>
        )
      })}

      <SettingsActionBar title={t("Speech model providers")}>
        <SettingsActionButton
          title={t("Add custom speech provider")}
          label={t("Add custom provider")}
          leading={<Plus size={14} strokeWidth={2} aria-hidden="true" />}
          disabled={!stt.ready}
          onClick={() => stt.setModal({ open: true, provider: null })}
        />
        <SettingsActionButton
          title={t("Refresh speech providers")}
          label={stt.loading ? t("Refreshing…") : t("Refresh")}
          leading={<RefreshCw size={13} strokeWidth={2} aria-hidden="true" />}
          disabled={!stt.ready || stt.loading}
          onClick={() => void stt.reload()}
        />
      </SettingsActionBar>

      {stt.ready && stt.modal.open && <SttProviderModal
        key={stt.modal.provider?.id ?? ""}
        provider={stt.modal.provider}
        isCurrentActive={Boolean(stt.modal.provider && stt.config?.activeProviderId === stt.modal.provider.id)}
        onClose={() => stt.setModal({ open: false, provider: null })}
        onSave={stt.saveProvider}
        onDelete={stt.removeProvider}
        onTest={stt.testDraft}
      />}
    </>
  )
}

/** Cloud speech provider config row inside Mobile Settings > General > Voice input. */
export function MobileSttSettingsRows() {
  const session = useSpeechSession()
  return <MobileSpeechRows key={session} />
}

function MobileSpeechRows() {
  const stt = useSttSettingsState()
  const providers = stt.config?.providers ?? []

  return (
    <>
      <MobileSelect
        label={t("Cloud speech recognition provider")}
        tooltip={t("Audio is transcribed via the relay server; API keys stay on the relay and are shared by Web and App.")}
        value={stt.config?.activeProviderId ?? ""}
        options={stt.selectOptions.length > 0 ? stt.selectOptions : [{ value: "", label: stt.loading ? t("Loading…") : t("Not connected") }]}
        disabled={!stt.ready || stt.loading || stt.savingActive || stt.selectOptions.length === 0}
        onChange={(value) => {
          if (value) void stt.selectActive(value)
        }}
      />

      {providers.map((provider) => {
        const isActive = stt.config?.activeProviderId === provider.id
        const testing = stt.testingId === provider.id
        return (
          <MobileRow
            key={provider.id}
            title={<ProviderTitle provider={provider} isActive={isActive} />}
            description={<ProviderDescription provider={provider} testNote={stt.testNotes[provider.id]} />}
          >
            <span style={INLINE_ACTIONS}>
              <MobileActionButton
                title={tpl`Test ${provider.name}`}
                label={testing ? t("Testing…") : t("Test")}
                disabled={!stt.ready || !provider.hasApiKey || Boolean(stt.testingId)}
                onClick={() => void stt.runTest(provider)}
              />
              <MobileActionButton
                title={tpl`Configure ${provider.name}`}
                label={t("Configure")}
                disabled={!stt.ready}
                onClick={() => stt.setModal({ open: true, provider })}
              />
            </span>
          </MobileRow>
        )
      })}

      <MobileActionBar title={t("Speech model providers")}>
        <MobileActionButton
          title={t("Add custom speech provider")}
          label={t("Add custom provider")}
          disabled={!stt.ready}
          onClick={() => stt.setModal({ open: true, provider: null })}
        />
        <MobileActionButton
          title={t("Refresh speech providers")}
          label={stt.loading ? t("Refreshing…") : t("Refresh")}
          disabled={!stt.ready || stt.loading}
          onClick={() => void stt.reload()}
        />
      </MobileActionBar>

      {stt.ready && stt.modal.open && <SttProviderModal
        key={stt.modal.provider?.id ?? ""}
        provider={stt.modal.provider}
        isCurrentActive={Boolean(stt.modal.provider && stt.config?.activeProviderId === stt.modal.provider.id)}
        onClose={() => stt.setModal({ open: false, provider: null })}
        onSave={stt.saveProvider}
        onDelete={stt.removeProvider}
        onTest={stt.testDraft}
      />}
    </>
  )
}
