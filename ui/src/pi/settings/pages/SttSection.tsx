/**
 * 设置 › 通用 › 云端语音识别（STT）供应商配置（桌面 / 手机共用）。
 *
 * - 密钥统一保存在中转服务器（data/accounts/<account>/stt.json，0600 权限），本页仅展示脱敏提示；
 * - 默认内置阿里云百炼与 DeepSeek 语音两个供应商，同时支持用户自行添加 OpenAI Whisper 兼容 /
 *   Chat Audio / DeepSeek ASR 等自定义语音识别供应商；
 * - 全部颜色消费 --st-* token，不出现字面色值，不直写 localStorage。
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties, type FormEvent } from "react"
import { Plus, RefreshCw } from "lucide-react"
import { localizeServerMessage } from "@/i18n/serverMessages"
import {
  deleteSttProvider,
  fetchSttConfig,
  readCachedSttConfig,
  saveSttConfig,
  sttProtocolLabelOf,
  subscribeSttConfigChange,
  testSttProvider,
  type SttConfigSnapshot,
  type SttProtocol,
  type SttProviderSummary,
  type SttUpsertProviderInput,
} from "@/relay/stt"
import { SettingsModal } from "../ConfigModals"
import { useSettings } from "../SettingsContext"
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

const MONO: CSSProperties = { fontFamily: "var(--st-font-mono)", fontSize: 12.5, letterSpacing: "-0.01em" }
const INLINE_ACTIONS: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 6 }
const TITLE_WRAP: CSSProperties = { display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: "4px 8px", minWidth: 0 }
const STATE_TEXT: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 5, color: "var(--st-text-3)", fontSize: 12, fontWeight: 400 }
const CUSTOM_MODEL_VALUE = "__custom_model__"

const PROTOCOL_OPTIONS: readonly { value: SttProtocol; label: string; placeholderUrl: string; placeholderModel: string }[] = [
  {
    value: "openai_whisper",
    label: "OpenAI Whisper 兼容（/audio/transcriptions）",
    placeholderUrl: "https://api.openai.com/v1",
    placeholderModel: "whisper-1",
  },
  {
    value: "dashscope_chat_audio",
    label: "阿里云百炼 / Chat Audio（/chat/completions）",
    placeholderUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    placeholderModel: "qwen3.8-omni-flash",
  },
  {
    value: "deepseek_asr",
    label: "DeepSeek ASR（/tools/asr）",
    placeholderUrl: "https://api.deepseek.com/v1",
    placeholderModel: "deepseek-asr",
  },
]

function errorTextOf(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return localizeServerMessage(err.message.trim())
  if (typeof err === "string" && err.trim()) return localizeServerMessage(err.trim())
  return "操作失败，请稍后重试"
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

function useSttSettingsState() {
  const { p, act } = useSettings()
  const { relay } = p
  const ready = Boolean(relay.authed && relay.browserOnline && relay.token)
  const [config, setConfig] = useState<SttConfigSnapshot | null>(() =>
    readCachedSttConfig({ relayUrl: relay.relayUrl, token: relay.token }),
  )
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savingActive, setSavingActive] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [testNotes, setTestNotes] = useState<Record<string, string>>({})
  const [modal, setModal] = useState<{ open: boolean; provider: SttProviderSummary | null }>({ open: false, provider: null })

  const reload = useCallback(async () => {
    if (!relay.token) {
      setConfig(null)
      setError(null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const next = await fetchSttConfig({ relayUrl: relay.relayUrl, token: relay.token })
      setConfig(next)
    } catch (err) {
      setError(errorTextOf(err))
    } finally {
      setLoading(false)
    }
  }, [relay.relayUrl, relay.token])

  useEffect(() => {
    if (ready) void reload()
  }, [ready, reload])

  useEffect(() => subscribeSttConfigChange((next) => setConfig(next)), [])

  const selectActive = async (providerId: string) => {
    if (!relay.token || savingActive) return
    setSavingActive(true)
    try {
      const next = await saveSttConfig({ relayUrl: relay.relayUrl, token: relay.token, activeProviderId: providerId })
      setConfig(next)
      const picked = next.providers.find((item) => item.id === next.activeProviderId)
      act.notify(picked ? `已切换语音识别供应商为 ${picked.name}` : "已更新默认语音识别供应商")
    } catch (err) {
      act.notify(`切换失败：${errorTextOf(err)}`, "bad")
    } finally {
      setSavingActive(false)
    }
  }

  const runTest = async (provider: SttProviderSummary) => {
    if (!relay.token || testingId) return
    setTestingId(provider.id)
    try {
      const result = await testSttProvider({
        relayUrl: relay.relayUrl,
        token: relay.token,
        payload: { providerId: provider.id },
      })
      const note = `接口正常 · ${result.latencyMs} ms`
      setTestNotes((prev) => ({ ...prev, [provider.id]: note }))
      act.notify(`${provider.name}（${result.model}）${note}`)
    } catch (err) {
      const msg = errorTextOf(err)
      setTestNotes((prev) => ({ ...prev, [provider.id]: `测试失败：${msg}` }))
      act.notify(`${provider.name}测试失败：${msg}`, "bad")
    } finally {
      setTestingId(null)
    }
  }

  const saveProvider = async (payload: SttUpsertProviderInput, setActive: boolean) => {
    if (!relay.token) throw new Error("未连接到中转服务器")
    const next = await saveSttConfig({
      relayUrl: relay.relayUrl,
      token: relay.token,
      provider: payload,
      setActive,
    })
    setConfig(next)
    act.notify(`已保存语音识别供应商「${payload.name || payload.id}」`)
  }

  const removeProvider = async (id: string) => {
    if (!relay.token) throw new Error("未连接到中转服务器")
    const next = await deleteSttProvider({ relayUrl: relay.relayUrl, token: relay.token, id })
    setConfig(next)
    act.notify("已删除语音识别供应商")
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
    if (!relay.token) throw new Error("未连接到中转服务器")
    return testSttProvider({ relayUrl: relay.relayUrl, token: relay.token, payload })
  }

  const selectOptions = useMemo(() => {
    const list = config?.providers ?? []
    return list.map((item) => ({
      value: item.id,
      label: item.hasApiKey ? `${item.name} · ${item.model}` : `${item.name}（未配置密钥）`,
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
        {provider.hasApiKey ? (isActive ? "当前使用" : "已配置") : "未配置"}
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
          {" · 密钥 "}
          <span style={MONO}>{provider.apiKeyHint}</span>
        </>
      ) : (
        " · 未配置 API 密钥"
      )}
      {testNote ? ` · ${testNote}` : ""}
    </>
  )
}

function SttProviderModal({
  open,
  provider,
  isCurrentActive,
  onClose,
  onSave,
  onDelete,
  onTest,
}: {
  open: boolean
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
  const [id, setId] = useState("")
  const [name, setName] = useState("")
  const [protocol, setProtocol] = useState<SttProtocol>("openai_whisper")
  const [baseUrl, setBaseUrl] = useState("")
  const [modelSelect, setModelSelect] = useState("")
  const [customModel, setCustomModel] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [clearApiKey, setClearApiKey] = useState(false)
  const [prompt, setPrompt] = useState("")
  const [setActive, setSetActive] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testFeedback, setTestFeedback] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const presetModels = useMemo(() => provider?.models ?? [], [provider])

  useEffect(() => {
    if (!open) return
    const nextProto: SttProtocol = provider?.protocol ?? "openai_whisper"
    const nextModel = provider?.model ?? ""
    const presets = provider?.models ?? []
    setId(provider?.id ?? "")
    setName(provider?.name ?? "")
    setProtocol(nextProto)
    setBaseUrl(provider?.baseUrl ?? "")
    if (presets.length > 0 && presets.includes(nextModel)) {
      setModelSelect(nextModel)
      setCustomModel("")
    } else if (presets.length > 0) {
      setModelSelect(CUSTOM_MODEL_VALUE)
      setCustomModel(nextModel)
    } else {
      setModelSelect("")
      setCustomModel(nextModel)
    }
    setApiKey("")
    setClearApiKey(false)
    setPrompt(provider?.prompt ?? "")
    setSetActive(isCurrentActive || !isEdit)
    setSaving(false)
    setDeleting(false)
    setConfirmDelete(false)
    setTesting(false)
    setTestFeedback(null)
    setError(null)
  }, [open, provider, isEdit, isCurrentActive])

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
      setError("供应商 ID 须以小写字母或数字开头，仅允许小写字母、数字、-、_")
      return
    }
    if (!trimmedUrl) {
      setError("请填写接口地址（Base URL）")
      return
    }
    if (!effectiveModel && protocol !== "deepseek_asr") {
      setError("请填写语音识别模型名称")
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
        name: name.trim() || id.trim() || "自定义供应商",
        protocol,
        baseUrl: baseUrl.trim(),
        model: effectiveModel || (protocol === "deepseek_asr" ? "deepseek-asr" : ""),
        prompt: prompt.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      })
      setTestFeedback(`测试通过（${res.model} · ${res.latencyMs} ms）`)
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
      open={open}
      title={isEdit ? `配置语音供应商 · ${provider?.name}` : "添加自定义语音供应商"}
      subtitle={
        isEdit
          ? "密钥仅保存在中转服务器（0600 权限），留空密钥将保持原值不变。"
          : "预留支持任意 OpenAI Whisper 兼容、Chat Audio 或 DeepSeek ASR 接口。"
      }
      busy={busy}
      onClose={onClose}
    >
      <form className="settings-modal-form" noValidate onSubmit={(e) => void submit(e)}>
        <div className="settings-modal-body">
          {error ? (
            <div className="settings-modal-error" role="alert">
              {error}
            </div>
          ) : null}
          {testFeedback ? (
            <div className="settings-modal-hint" role="status">
              {testFeedback}
            </div>
          ) : null}

          <label className="settings-modal-field">
            <span className="settings-modal-label">供应商 ID *</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder="例如 siliconflow、groq、local-whisper"
              readOnly={isEdit}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">显示名称</span>
            <input
              type="text"
              className="settings-modal-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 SiliconFlow 语音"
              disabled={busy}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">接口协议</span>
            <select
              className="settings-modal-select"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as SttProtocol)}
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
            <span className="settings-modal-label">接口地址（Base URL）*</span>
            <input
              type="url"
              className="settings-modal-input settings-modal-mono"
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
                <span className="settings-modal-label">语音模型</span>
                <select
                  className="settings-modal-select settings-modal-mono"
                  value={modelSelect}
                  onChange={(e) => setModelSelect(e.target.value)}
                  disabled={busy}
                >
                  {presetModels.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                  <option value={CUSTOM_MODEL_VALUE}>自定义模型名称…</option>
                </select>
              </label>
              {modelSelect === CUSTOM_MODEL_VALUE ? (
                <label className="settings-modal-field">
                  <span className="settings-modal-label">自定义模型 ID *</span>
                  <input
                    type="text"
                    className="settings-modal-input settings-modal-mono"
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
              <span className="settings-modal-label">语音模型名称 *</span>
              <input
                type="text"
                className="settings-modal-input settings-modal-mono"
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
            <span className="settings-modal-label">API 密钥</span>
            <input
              type="password"
              className="settings-modal-input settings-modal-mono"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value)
                if (e.target.value.trim()) setClearApiKey(false)
              }}
              placeholder={provider?.hasApiKey ? "已配置密钥（留空保持不变）" : "sk-..."}
              disabled={busy}
              autoComplete="new-password"
            />
            {provider?.hasApiKey && provider.apiKeyHint ? (
              <span className="settings-modal-hint">
                已保存密钥：{provider.apiKeyHint}
                {provider.keySource === "env" ? "（来自环境变量）" : ""}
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
              <span>清除已保存的 API 密钥</span>
            </label>
          ) : null}

          {protocol !== "deepseek_asr" ? (
            <label className="settings-modal-field">
              <span className="settings-modal-label">识别提示词（可选）</span>
              <input
                type="text"
                className="settings-modal-input"
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="例如：保留中英文编程术语与标点"
                disabled={busy}
              />
            </label>
          ) : null}

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={setActive}
              onChange={(e) => setSetActive(e.target.checked)}
              disabled={busy}
            />
            <span>保存后设为当前默认语音识别供应商</span>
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
              {deleting ? "删除中…" : confirmDelete ? "确认删除？" : "删除供应商"}
            </button>
          ) : null}
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--ghost"
            disabled={busy}
            onClick={() => void handleTest()}
          >
            {testing ? "测试中…" : "测试接口"}
          </button>
          <span className="settings-modal-spacer" />
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="settings-modal-btn settings-modal-btn--primary" disabled={busy}>
            {saving ? "保存中…" : "保存"}
          </button>
        </div>
      </form>
    </SettingsModal>
  )
}

/** 桌面端设置 › 通用 › 语音输入 内的云端语音模型供应商配置行。 */
export function DesktopSttSettingsRows() {
  const stt = useSttSettingsState()
  const providers = stt.config?.providers ?? []

  return (
    <>
      <SettingsSelect
        label="云端语音识别供应商"
        description={
          !stt.ready
            ? "连接中转服务器后可配置云端语音识别（Web 与 App 共用）"
            : stt.error
              ? `读取失败：${stt.error}`
              : stt.config?.configured
                ? "录音经中转服务器调用所选语音模型转文字，密钥不暴露给客户端"
                : "尚未配置语音供应商密钥；点击下方「配置」填写 API 密钥即可启用"
        }
        value={stt.config?.activeProviderId ?? ""}
        options={stt.selectOptions.length > 0 ? stt.selectOptions : [{ value: "", label: stt.loading ? "读取中…" : "未连接" }]}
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
                title={`测试 ${provider.name}`}
                label={testing ? "测试中…" : "测试"}
                disabled={!stt.ready || !provider.hasApiKey || Boolean(stt.testingId)}
                onClick={() => void stt.runTest(provider)}
              />
              <SettingsActionButton
                title={`配置 ${provider.name}`}
                label="配置"
                disabled={!stt.ready}
                onClick={() => stt.setModal({ open: true, provider })}
              />
            </span>
          </SettingsRow>
        )
      })}

      <SettingsActionBar title="语音模型供应商">
        <SettingsActionButton
          title="添加自定义语音供应商"
          label="添加自定义供应商"
          leading={<Plus size={14} strokeWidth={2} aria-hidden="true" />}
          disabled={!stt.ready}
          onClick={() => stt.setModal({ open: true, provider: null })}
        />
        <SettingsActionButton
          title="刷新语音供应商配置"
          label={stt.loading ? "刷新中…" : "刷新"}
          leading={<RefreshCw size={13} strokeWidth={2} aria-hidden="true" />}
          disabled={!stt.ready || stt.loading}
          onClick={() => void stt.reload()}
        />
      </SettingsActionBar>

      <SttProviderModal
        open={stt.modal.open}
        provider={stt.modal.provider}
        isCurrentActive={Boolean(stt.modal.provider && stt.config?.activeProviderId === stt.modal.provider.id)}
        onClose={() => stt.setModal({ open: false, provider: null })}
        onSave={stt.saveProvider}
        onDelete={stt.removeProvider}
        onTest={stt.testDraft}
      />
    </>
  )
}

/** 手机端设置 › 通用 › 语音输入 内的云端语音模型供应商配置行。 */
export function MobileSttSettingsRows() {
  const stt = useSttSettingsState()
  const providers = stt.config?.providers ?? []

  return (
    <>
      <MobileSelect
        label="云端语音识别供应商"
        tooltip="录音经中转服务器调用所选语音模型转文字，密钥仅保存在中转端，Web 与 App 共用配置。"
        value={stt.config?.activeProviderId ?? ""}
        options={stt.selectOptions.length > 0 ? stt.selectOptions : [{ value: "", label: stt.loading ? "读取中…" : "未连接" }]}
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
                title={`测试 ${provider.name}`}
                label={testing ? "测试中…" : "测试"}
                disabled={!stt.ready || !provider.hasApiKey || Boolean(stt.testingId)}
                onClick={() => void stt.runTest(provider)}
              />
              <MobileActionButton
                title={`配置 ${provider.name}`}
                label="配置"
                disabled={!stt.ready}
                onClick={() => stt.setModal({ open: true, provider })}
              />
            </span>
          </MobileRow>
        )
      })}

      <MobileActionBar title="语音模型供应商">
        <MobileActionButton
          title="添加自定义语音供应商"
          label="添加自定义供应商"
          disabled={!stt.ready}
          onClick={() => stt.setModal({ open: true, provider: null })}
        />
        <MobileActionButton
          title="刷新语音供应商配置"
          label={stt.loading ? "刷新中…" : "刷新"}
          disabled={!stt.ready || stt.loading}
          onClick={() => void stt.reload()}
        />
      </MobileActionBar>

      <SttProviderModal
        open={stt.modal.open}
        provider={stt.modal.provider}
        isCurrentActive={Boolean(stt.modal.provider && stt.config?.activeProviderId === stt.modal.provider.id)}
        onClose={() => stt.setModal({ open: false, provider: null })}
        onSave={stt.saveProvider}
        onDelete={stt.removeProvider}
        onTest={stt.testDraft}
      />
    </>
  )
}
