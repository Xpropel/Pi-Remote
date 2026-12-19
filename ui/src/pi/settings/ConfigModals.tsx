/**
 * Settings configuration modals (shared by desktop and phone).
 *
 * - ProviderConfigModal: add / edit custom providers & API keys (`upsert_model_provider` / `delete_model_provider`)
 * - ModelConfigModal:    add / edit models under a provider (`upsert_provider_model` / `delete_provider_model`)
 * - McpServerModal:      add / edit MCP servers (`upsert_mcp_server` / `delete_mcp_server`)
 *
 * Note: secrets and env/headers are write-only; existing config shows masked hints only (hasApiKey / apiKeyHint / envKeys / headerKeys).
 * All styles reuse `.settings-modal-*` classes and tokens.css variables with no literal color values.
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { X } from "lucide-react"
import { formatCommandArgs, splitCommandArgs } from "./pages/extensionsLogic.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { buildUpsertProviderPayload } from "./pages/modelData.ts"
import {
  CUSTOM_TOKEN_SENTINEL,
  formatTokenPresetLabel,
  resolveModelContextOptions,
  resolveModelOutputOptions,
  type CatalogModelSpec,
} from "./pages/modelContextOptions.ts"
import { t, tpl } from "../../i18n/index.ts"

export { formatCommandArgs, splitCommandArgs }

export interface ModelConfigModel {
  id: string
  name?: string
  api?: string
  baseUrl?: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  headerKeys?: string[]
}

export interface ModelConfigProvider {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  authHeader?: boolean
  headerKeys?: string[]
  inModelsJson: boolean
  inAuthJson: boolean
  hasApiKey: boolean
  apiKeySource?: string | null
  apiKeyHint?: string | null
  models: ModelConfigModel[]
}

export type UpsertProviderPayload = {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  authHeader?: boolean
  apiKey?: string
  clearApiKey?: boolean
  storage?: "models" | "auth" | "both"
}

export type UpsertModelPayload = {
  provider: string
  originalId?: string
  model: {
    id: string
    name?: string
    api?: string
    baseUrl?: string | null
    contextWindow?: number | null
    maxTokens?: number | null
    reasoning?: boolean
    input?: string[]
  }
}

export interface McpConfigServer {
  name: string
  transport: string
  exposure: string
  enabled: boolean
  command?: string
  args?: string[]
  url?: string
  hasUrlQuery?: boolean
  description?: string
  timeout?: number
  envKeys?: string[]
  headerKeys?: string[]
  connected?: boolean
  toolCount?: number | null
  error?: string
}

export type UpsertMcpServerPayload = {
  name: string
  originalName?: string
  transport: "stdio" | "http" | "sse"
  command?: string
  args?: string[] | null
  url?: string
  enabled?: boolean
  exposure?: "codemode" | "deferred" | "direct" | "hidden"
  description?: string
  timeout?: number | null
  env?: Record<string, string>
  clearEnv?: boolean
  headers?: Record<string, string>
  clearHeaders?: boolean
}

const API_TYPE_OPTIONS = [
  { value: "openai-completions", label: "OpenAI Completions (openai-completions)" },
  { value: "openai-responses", label: "OpenAI Responses (openai-responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
  { value: "google-generative-ai", label: "Google Generative AI (google-generative-ai)" },
] as const

const MCP_TRANSPORT_OPTIONS = [
  { value: "stdio", label: t("stdio (local command)") },
  { value: "http", label: t("http (Streamable HTTP)") },
  { value: "sse", label: t("sse (Server-Sent Events)") },
] as const

const MCP_EXPOSURE_OPTIONS = [
  { value: "codemode", label: t("codemode (recommended · on-demand code)") },
  { value: "deferred", label: t("deferred (on-demand search)") },
  { value: "direct", label: t("direct (full injection)") },
  { value: "hidden", label: t("hidden (save config only)") },
] as const

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",")

function visibleFocusablesOf(container: HTMLElement | null): HTMLElement[] {
  if (!container) return []
  const list: HTMLElement[] = []
  for (const el of container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) {
    const style = window.getComputedStyle(el)
    if (style.display === "none" || style.visibility === "hidden") continue
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    list.push(el)
  }
  return list
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return localizeServerMessage(error.message.trim())
  if (typeof error === "string" && error.trim()) return localizeServerMessage(error.trim())
  return t("Operation failed. Please try again later")
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
}

function parseEnvLines(raw: string): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const value: Record<string, string> = {}
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line) continue
    const eq = line.indexOf("=")
    if (eq <= 0) return { ok: false, error: tpl`Environment variable on line ${i + 1} must be in KEY=VALUE format` }
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1)
    if (!key) return { ok: false, error: tpl`Environment variable on line ${i + 1} is missing a key` }
    value[key] = val
  }
  return { ok: true, value }
}

function parseHeaderLines(raw: string): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const value: Record<string, string> = {}
  const lines = raw.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim()
    if (!line) continue
    const colon = line.indexOf(":")
    const eq = line.indexOf("=")
    const sep = colon > 0 && (eq < 0 || colon < eq) ? colon : eq
    if (sep <= 0) return { ok: false, error: tpl`Line ${i + 1}: Request header must be in Name: Value format` }
    const key = line.slice(0, sep).trim()
    const val = line.slice(sep + 1).trim()
    if (!key) return { ok: false, error: tpl`Line ${i + 1}: Request header is missing a name` }
    value[key] = val
  }
  return { ok: true, value }
}

export function SettingsModal({
  open,
  title,
  subtitle,
  busy = false,
  onClose,
  children,
}: {
  open: boolean
  title: string
  subtitle?: string
  busy?: boolean
  onClose: () => void
  children: ReactNode
}) {
  const titleId = useId()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  const busyRef = useRef(busy)
  onCloseRef.current = onClose
  busyRef.current = busy

  useEffect(() => {
    if (!open || typeof document === "undefined") return
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const raf = window.requestAnimationFrame(() => {
      const panel = panelRef.current
      if (!panel) return
      const preferred = panel.querySelector<HTMLElement>(
        "input:not([disabled]):not([readonly]):not([type='hidden']), select:not([disabled]), textarea:not([disabled])",
      )
      const target = preferred ?? visibleFocusablesOf(panel)[0] ?? panel
      target.focus({ preventScroll: true })
    })

    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (event.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!busyRef.current) onCloseRef.current()
        return
      }
      if (event.key !== "Tab") return
      const panel = panelRef.current
      if (!panel) return
      const focusables = visibleFocusablesOf(panel)
      if (focusables.length === 0) {
        event.preventDefault()
        panel.focus({ preventScroll: true })
        return
      }
      const active = document.activeElement as HTMLElement | null
      const index = active ? focusables.indexOf(active) : -1
      if (event.shiftKey) {
        if (index <= 0) {
          event.preventDefault()
          focusables[focusables.length - 1].focus({ preventScroll: true })
        }
        return
      }
      if (index === -1 || index === focusables.length - 1) {
        event.preventDefault()
        focusables[0].focus({ preventScroll: true })
      }
    }

    window.addEventListener("keydown", onKeyDownCapture, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener("keydown", onKeyDownCapture, true)
      if (prev && prev.isConnected) {
        window.requestAnimationFrame(() => {
          if (prev.isConnected) prev.focus({ preventScroll: true })
        })
      }
    }
  }, [open])

  if (!open || typeof document === "undefined") return null
  const settingsRoot = document.querySelector<HTMLElement>("[data-pi-settings]")
  const portalTarget = settingsRoot ?? document.body
  const fallbackAttrs = settingsRoot
    ? undefined
    : {
        "data-pi-settings": "",
        "data-pi-settings-style": "cursor",
        "data-pi-theme": document.documentElement.dataset.piTheme ?? "light",
      }

  return createPortal(
    <div
      className="settings-modal-backdrop"
      {...fallbackAttrs}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div
        ref={panelRef}
        className="settings-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="settings-modal-head">
          <div className="settings-modal-titles">
            <h2 id={titleId} className="settings-modal-title">
              {title}
            </h2>
            {subtitle ? <p className="settings-modal-subtitle">{subtitle}</p> : null}
          </div>
          <button
            type="button"
            className="settings-modal-close"
            aria-label={t("Close dialog")}
            disabled={busy}
            onClick={onClose}
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        {children}
      </div>
    </div>,
    portalTarget,
  )
}

/* ------------------------------------------------------------------ */
/* 1. Provider config modal                                             */
/* ------------------------------------------------------------------ */

export interface ProviderConfigModalProps {
  open: boolean
  initialProvider?: ModelConfigProvider | null
  onClose: () => void
  onSave: (payload: UpsertProviderPayload) => Promise<void>
  onDelete?: (providerId: string) => Promise<void>
}

export function ProviderConfigModal({ open, initialProvider, onClose, onSave, onDelete }: ProviderConfigModalProps) {
  const isEdit = Boolean(initialProvider)
  const [id, setId] = useState("")
  const [name, setName] = useState("")
  const [api, setApi] = useState("openai-completions")
  const [apiTouched, setApiTouched] = useState(false)
  const [baseUrl, setBaseUrl] = useState("")
  const [apiKey, setApiKey] = useState("")
  const [clearApiKey, setClearApiKey] = useState(false)
  const [authHeader, setAuthHeader] = useState(true)
  const [authHeaderTouched, setAuthHeaderTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setId(initialProvider?.id ?? "")
    setName(initialProvider?.name && initialProvider.name !== initialProvider.id ? initialProvider.name : "")
    setApi(initialProvider ? (initialProvider.api ?? "") : "openai-completions")
    setApiTouched(false)
    setBaseUrl(initialProvider?.baseUrl ?? "")
    setApiKey("")
    setClearApiKey(false)
    setAuthHeader(initialProvider ? initialProvider.authHeader !== false : true)
    setAuthHeaderTouched(false)
    setSaving(false)
    setDeleting(false)
    setConfirmDelete(false)
    setError(null)
  }, [open, initialProvider])

  const busy = saving || deleting
  const apiOptions = [...API_TYPE_OPTIONS]
  const extraApi = initialProvider?.api && !API_TYPE_OPTIONS.some((item) => item.value === initialProvider.api)
    ? initialProvider.api
    : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const trimmedId = id.trim()
    const trimmedName = name.trim()
    const trimmedBaseUrl = baseUrl.trim()
    const trimmedKey = apiKey.trim()
    if (!trimmedId) {
      setError(t("Please enter a provider ID (e.g. openai, deepseek, or a custom identifier)"))
      return
    }
    if (/[\s/\\]/.test(trimmedId)) {
      setError(t("Provider ID cannot contain spaces or slashes"))
      return
    }
    if (trimmedBaseUrl && !isValidHttpUrl(trimmedBaseUrl)) {
      setError(t("Endpoint URL must start with http:// or https://"))
      return
    }
    setError(null)
    setSaving(true)
    try {
      await onSave(
        buildUpsertProviderPayload({
          isEdit,
          inModelsJson: Boolean(initialProvider?.inModelsJson),
          id: trimmedId,
          name: trimmedName,
          baseUrl: trimmedBaseUrl,
          api,
          apiTouched,
          authHeader,
          authHeaderTouched,
          apiKey: trimmedKey,
          clearApiKey,
        }),
      )
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!onDelete || !initialProvider || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setError(null)
    setDeleting(true)
    try {
      await onDelete(initialProvider.id)
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  const keyHintParts = [
    initialProvider?.apiKeySource ? tpl`Source: ${initialProvider.apiKeySource}` : null,
    initialProvider?.apiKeyHint ? localizeServerMessage(initialProvider.apiKeyHint) : null,
  ].filter(Boolean)

  return (
    <SettingsModal
      open={open}
      title={isEdit ? tpl`Configure provider · ${initialProvider?.id}` : t("Add provider")}
      subtitle={isEdit ? t("Modify connection settings or update the API key; leave the key blank to keep the current value.") : t("Configure model providers compatible with OpenAI / Anthropic / Google APIs")}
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

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Provider ID *")}</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder={t("e.g. deepseek, my-relay")}
              readOnly={isEdit}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Display name (optional)")}</span>
            <input
              type="text"
              className="settings-modal-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("e.g. DeepSeek Relay")}
              disabled={busy}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("API protocol")}</span>
            <select
              className="settings-modal-select"
              value={api}
              onChange={(e) => {
                setApi(e.target.value)
                setApiTouched(true)
              }}
              disabled={busy}
            >
              <option value="">{t("Auto / Default (for built-in providers only)")}</option>
              {extraApi ? <option value={extraApi}>{extraApi}</option> : null}
              {apiOptions.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Endpoint URL (Base URL)")}</span>
            <input
              type="url"
              className="settings-modal-input settings-modal-mono"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.example.com/v1"
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">API Key</span>
            <input
              type="password"
              className="settings-modal-input settings-modal-mono"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value)
                if (e.target.value.trim()) setClearApiKey(false)
              }}
              placeholder={initialProvider?.hasApiKey ? t("Configured key (leave blank to keep unchanged)") : "sk-..."}
              disabled={busy}
              autoComplete="new-password"
            />
            {keyHintParts.length > 0 ? <span className="settings-modal-hint">{keyHintParts.join(" · ")}</span> : null}
          </label>

          {initialProvider?.hasApiKey ? (
            <label className="settings-modal-check">
              <input
                type="checkbox"
                checked={clearApiKey}
                onChange={(e) => setClearApiKey(e.target.checked)}
                disabled={busy || apiKey.trim().length > 0}
              />
              <span>{t("Clear stored API Key")}</span>
            </label>
          ) : null}

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={authHeader}
              onChange={(e) => {
                setAuthHeader(e.target.checked)
                setAuthHeaderTouched(true)
              }}
              disabled={busy}
            />
            <span>{t("Send Authorization: Bearer header (recommended for OpenAI-compatible endpoints)")}</span>
          </label>
        </div>

        <div className="settings-modal-foot">
          {isEdit && onDelete ? (
            <button
              type="button"
              className="settings-modal-btn settings-modal-btn--danger"
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {deleting ? t("Deleting…") : confirmDelete ? t("Confirm provider deletion?") : t("Delete provider")}
            </button>
          ) : null}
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

/* ------------------------------------------------------------------ */
/* 2. Model config modal                                                */
/* ------------------------------------------------------------------ */

export interface ModelConfigModalProps {
  open: boolean
  providerId: string
  providerLabel?: string
  initialModel?: ModelConfigModel | null
  /** Pi's live built-in model catalog (`get_available_models`), used to match official context/output caps first. */
  catalogModels?: readonly CatalogModelSpec[]
  onClose: () => void
  onSave: (payload: UpsertModelPayload) => Promise<void>
  onDelete?: (providerId: string, modelId: string) => Promise<void>
}

export function ModelConfigModal({
  open,
  providerId,
  providerLabel,
  initialModel,
  catalogModels,
  onClose,
  onSave,
  onDelete,
}: ModelConfigModalProps) {
  const isEdit = Boolean(initialModel)
  const [id, setId] = useState("")
  const [name, setName] = useState("")
  const [api, setApi] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [reasoning, setReasoning] = useState(false)
  const [supportsImage, setSupportsImage] = useState(false)
  const [contextWindow, setContextWindow] = useState("")
  const [contextCustomMode, setContextCustomMode] = useState(false)
  const [maxTokens, setMaxTokens] = useState("")
  const [outputCustomMode, setOutputCustomMode] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const contextPlan = useMemo(
    () =>
      resolveModelContextOptions({
        modelId: id,
        providerId,
        catalogModels,
        currentValue: initialModel?.contextWindow ?? null,
      }),
    [id, providerId, catalogModels, initialModel?.contextWindow],
  )
  const outputPlan = useMemo(
    () =>
      resolveModelOutputOptions({
        modelId: id,
        providerId,
        catalogModels,
        currentValue: initialModel?.maxTokens ?? null,
      }),
    [id, providerId, catalogModels, initialModel?.maxTokens],
  )

  useEffect(() => {
    if (!open) return
    const nextId = initialModel?.id ?? ""
    const initCw = typeof initialModel?.contextWindow === "number" ? initialModel.contextWindow : null
    const initMt = typeof initialModel?.maxTokens === "number" ? initialModel.maxTokens : null
    const cwPlan = resolveModelContextOptions({ modelId: nextId, providerId, catalogModels, currentValue: initCw })
    const mtPlan = resolveModelOutputOptions({ modelId: nextId, providerId, catalogModels, currentValue: initMt })
    setId(nextId)
    setName(initialModel?.name && initialModel.name !== initialModel.id ? initialModel.name : "")
    setApi(initialModel?.api ?? "")
    setBaseUrl(initialModel?.baseUrl ?? "")
    setReasoning(Boolean(initialModel?.reasoning))
    setSupportsImage(Array.isArray(initialModel?.input) ? initialModel.input.includes("image") : false)
    setContextWindow(initCw != null ? String(initCw) : "")
    setContextCustomMode(Boolean(cwPlan.allowCustom && initCw != null && !cwPlan.options.some((o) => o.tokens === initCw)))
    setMaxTokens(initMt != null ? String(initMt) : "")
    setOutputCustomMode(Boolean(mtPlan.allowCustom && initMt != null && !mtPlan.options.some((o) => o.tokens === initMt)))
    setSaving(false)
    setDeleting(false)
    setConfirmDelete(false)
    setError(null)
  }, [open, initialModel, providerId])

  // If the user changes the model ID while adding a new model and it matches an official cap,
  // drop out of custom mode and ensure any selected preset remains within the official options.
  useEffect(() => {
    if (!open) return
    if (!contextPlan.allowCustom) {
      if (contextCustomMode) setContextCustomMode(false)
      if (contextWindow && !contextPlan.options.some((o) => o.value === contextWindow)) {
        setContextWindow(contextPlan.officialMax ? String(contextPlan.officialMax) : "")
      }
    }
  }, [open, contextPlan, contextCustomMode, contextWindow])

  useEffect(() => {
    if (!open) return
    if (!outputPlan.allowCustom) {
      if (outputCustomMode) setOutputCustomMode(false)
      if (maxTokens && !outputPlan.options.some((o) => o.value === maxTokens)) {
        setMaxTokens(outputPlan.officialMax ? String(outputPlan.officialMax) : "")
      }
    }
  }, [open, outputPlan, outputCustomMode, maxTokens])

  const contextSelectValue = contextPlan.allowCustom && contextCustomMode
    ? CUSTOM_TOKEN_SENTINEL
    : contextPlan.options.some((o) => o.value === contextWindow)
      ? contextWindow
      : contextPlan.allowCustom && contextWindow
        ? CUSTOM_TOKEN_SENTINEL
        : ""

  const outputSelectValue = outputPlan.allowCustom && outputCustomMode
    ? CUSTOM_TOKEN_SENTINEL
    : outputPlan.options.some((o) => o.value === maxTokens)
      ? maxTokens
      : outputPlan.allowCustom && maxTokens
        ? CUSTOM_TOKEN_SENTINEL
        : ""

  const contextHint =
    contextPlan.source === "pi-catalog" && contextPlan.officialMax
      ? tpl`Matched pi official catalog · max ${formatTokenPresetLabel(contextPlan.officialMax)}`
      : contextPlan.source === "official-family" && contextPlan.officialMax
        ? tpl`Matched official reference spec · max ${formatTokenPresetLabel(contextPlan.officialMax)}`
        : t("No official spec matched; pick a preset or customize")

  const outputHint =
    outputPlan.source === "pi-catalog" && outputPlan.officialMax
      ? tpl`Matched pi official catalog · max ${formatTokenPresetLabel(outputPlan.officialMax)}`
      : outputPlan.source === "official-family" && outputPlan.officialMax
        ? tpl`Matched official reference spec · max ${formatTokenPresetLabel(outputPlan.officialMax)}`
        : t("No official spec matched; pick a preset or customize")

  const busy = saving || deleting
  const extraApi = initialModel?.api && !API_TYPE_OPTIONS.some((item) => item.value === initialModel.api)
    ? initialModel.api
    : null

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const trimmedId = id.trim()
    if (!trimmedId) {
      setError(t("Please enter a model ID"))
      return
    }
    if (/\s/.test(trimmedId)) {
      setError(t("Model ID cannot contain spaces"))
      return
    }
    const trimmedBaseUrl = baseUrl.trim()
    if (trimmedBaseUrl && !isValidHttpUrl(trimmedBaseUrl)) {
      setError(t("Endpoint URL must be a complete http:// or https:// URL"))
      return
    }
    let parsedCw: number | undefined
    if (contextWindow.trim()) {
      const n = Number(contextWindow.trim())
      if (!Number.isSafeInteger(n) || n <= 0 || n > 10_000_000) {
        setError(t("Context window must be a positive integer (1 - 10,000,000)"))
        return
      }
      parsedCw = n
    }
    let parsedMt: number | undefined
    if (maxTokens.trim()) {
      const n = Number(maxTokens.trim())
      if (!Number.isSafeInteger(n) || n <= 0 || n > 2_000_000) {
        setError(t("Maximum output tokens must be a positive integer (1 - 2,000,000)"))
        return
      }
      parsedMt = n
    }
    const inputModalities = supportsImage ? ["text", "image"] : ["text"]
    setError(null)
    setSaving(true)
    try {
      await onSave({
        provider: providerId,
        ...(isEdit && initialModel ? { originalId: initialModel.id } : {}),
        model: {
          id: trimmedId,
          ...(isEdit
            ? {
                name: name.trim(),
                api,
                baseUrl: trimmedBaseUrl,
                contextWindow: parsedCw ?? null,
                maxTokens: parsedMt ?? null,
              }
            : {
                ...(name.trim() ? { name: name.trim() } : {}),
                ...(api ? { api } : {}),
                ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
                ...(parsedCw !== undefined ? { contextWindow: parsedCw } : {}),
                ...(parsedMt !== undefined ? { maxTokens: parsedMt } : {}),
              }),
          reasoning,
          input: inputModalities,
        },
      })
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!onDelete || !initialModel || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setError(null)
    setDeleting(true)
    try {
      await onDelete(providerId, initialModel.id)
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <SettingsModal
      open={open}
      title={isEdit ? tpl`Edit model · ${initialModel?.id}` : t("Add model")}
      subtitle={tpl`Provider: ${providerLabel || providerId}`}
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

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Model ID *")}</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              value={id}
              onChange={(e) => setId(e.target.value)}
              placeholder={t("e.g. deepseek-chat, gpt-4o")}
              readOnly={isEdit}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Display name (optional)")}</span>
            <input
              type="text"
              className="settings-modal-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("Leave blank to display the model ID")}
              disabled={busy}
            />
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("API protocol (optional override)")}</span>
            <select
              className="settings-modal-select"
              value={api}
              onChange={(e) => setApi(e.target.value)}
              disabled={busy}
            >
              <option value="">{t("Inherit provider default")}</option>
              {extraApi ? <option value={extraApi}>{extraApi}</option> : null}
              {API_TYPE_OPTIONS.map((item) => (
                <option key={item.value} value={item.value}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Endpoint Base URL (optional override)")}</span>
            <input
              type="url"
              className="settings-modal-input settings-modal-mono"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={t("Leave blank to inherit the provider URL, e.g. https://39api.cn")}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <div className="settings-modal-row2">
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Context window (optional)")}</span>
              <select
                className="settings-modal-select"
                data-settings-model-context-select=""
                value={contextSelectValue}
                onChange={(e) => {
                  const next = e.target.value
                  if (next === CUSTOM_TOKEN_SENTINEL) {
                    setContextCustomMode(true)
                  } else {
                    setContextCustomMode(false)
                    setContextWindow(next)
                  }
                }}
                disabled={busy}
              >
                {contextPlan.options.map((opt) => (
                  <option key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {contextPlan.allowCustom && contextSelectValue === CUSTOM_TOKEN_SENTINEL ? (
                <input
                  type="number"
                  min={1}
                  step={1}
                  data-settings-model-context-custom=""
                  className="settings-modal-input settings-modal-mono"
                  value={contextWindow}
                  onChange={(e) => setContextWindow(e.target.value)}
                  placeholder={t("e.g. 128000")}
                  disabled={busy}
                />
              ) : null}
              <span className="settings-modal-hint" data-settings-model-context-hint="">
                {contextHint}
              </span>
            </label>
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Maximum output tokens (optional)")}</span>
              <select
                className="settings-modal-select"
                data-settings-model-output-select=""
                value={outputSelectValue}
                onChange={(e) => {
                  const next = e.target.value
                  if (next === CUSTOM_TOKEN_SENTINEL) {
                    setOutputCustomMode(true)
                  } else {
                    setOutputCustomMode(false)
                    setMaxTokens(next)
                  }
                }}
                disabled={busy}
              >
                {outputPlan.options.map((opt) => (
                  <option key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {outputPlan.allowCustom && outputSelectValue === CUSTOM_TOKEN_SENTINEL ? (
                <input
                  type="number"
                  min={1}
                  step={1}
                  data-settings-model-output-custom=""
                  className="settings-modal-input settings-modal-mono"
                  value={maxTokens}
                  onChange={(e) => setMaxTokens(e.target.value)}
                  placeholder={t("e.g. 8192")}
                  disabled={busy}
                />
              ) : null}
              <span className="settings-modal-hint" data-settings-model-output-hint="">
                {outputHint}
              </span>
            </label>
          </div>

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={reasoning}
              onChange={(e) => setReasoning(e.target.checked)}
              disabled={busy}
            />
            <span>{t("Supports reasoning / Thinking mode")}</span>
          </label>

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={supportsImage}
              onChange={(e) => setSupportsImage(e.target.checked)}
              disabled={busy}
            />
            <span>{t("Supports image input (Vision)")}</span>
          </label>
        </div>

        <div className="settings-modal-foot">
          {isEdit && onDelete ? (
            <button
              type="button"
              className="settings-modal-btn settings-modal-btn--danger"
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {deleting ? t("Deleting…") : confirmDelete ? t("Confirm model deletion?") : t("Delete model")}
            </button>
          ) : null}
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

/* ------------------------------------------------------------------ */
/* 3. MCP server config modal                                           */
/* ------------------------------------------------------------------ */

export interface McpServerModalProps {
  open: boolean
  initialServer?: McpConfigServer | null
  onClose: () => void
  onSave: (payload: UpsertMcpServerPayload) => Promise<void>
  onDelete?: (name: string) => Promise<void>
}

function normalizeTransport(raw?: string): "stdio" | "http" | "sse" {
  const lower = (raw ?? "").trim().toLowerCase()
  if (lower === "http" || lower === "sse") return lower
  return "stdio"
}

function normalizeExposure(raw?: string): "codemode" | "deferred" | "direct" | "hidden" {
  const lower = (raw ?? "").trim().toLowerCase()
  if (lower === "deferred" || lower === "direct" || lower === "hidden") return lower
  return "codemode"
}

export function McpServerModal({ open, initialServer, onClose, onSave, onDelete }: McpServerModalProps) {
  const isEdit = Boolean(initialServer)
  const [name, setName] = useState("")
  const [transport, setTransport] = useState<"stdio" | "http" | "sse">("stdio")
  const [command, setCommand] = useState("")
  const [argsText, setArgsText] = useState("")
  const [url, setUrl] = useState("")
  const [exposure, setExposure] = useState<"codemode" | "deferred" | "direct" | "hidden">("codemode")
  const [timeout, setTimeout] = useState("")
  const [description, setDescription] = useState("")
  const [envText, setEnvText] = useState("")
  const [clearEnv, setClearEnv] = useState(false)
  const [headersText, setHeadersText] = useState("")
  const [clearHeaders, setClearHeaders] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setName(initialServer?.name ?? "")
    setTransport(normalizeTransport(initialServer?.transport))
    setCommand(initialServer?.command ?? "")
    setArgsText(formatCommandArgs(initialServer?.args))
    setUrl(initialServer?.url ?? "")
    setExposure(normalizeExposure(initialServer?.exposure))
    setTimeout(typeof initialServer?.timeout === "number" ? String(initialServer.timeout) : "")
    setDescription(initialServer?.description ?? "")
    setEnvText("")
    setClearEnv(false)
    setHeadersText("")
    setClearHeaders(false)
    setEnabled(initialServer ? initialServer.enabled : true)
    setSaving(false)
    setDeleting(false)
    setConfirmDelete(false)
    setError(null)
  }, [open, initialServer])

  const busy = saving || deleting

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    const trimmedName = name.trim()
    if (!trimmedName) {
      setError(t("Please enter a server name"))
      return
    }
    if (/\s/.test(trimmedName)) {
      setError(t("Server name cannot contain spaces"))
      return
    }

    let parsedTimeout: number | undefined
    if (timeout.trim()) {
      const n = Number(timeout.trim())
      if (!Number.isSafeInteger(n) || n < 100 || n > 600_000) {
        setError(t("Timeout must be an integer (100 - 600,000 ms)"))
        return
      }
      parsedTimeout = n
    }

    if (transport === "stdio") {
      const trimmedCmd = command.trim()
      if (!trimmedCmd) {
        setError(t("Startup command is required for stdio transport"))
        return
      }
      const envParsed = parseEnvLines(envText)
      if (!envParsed.ok) {
        setError(envParsed.error)
        return
      }
      const parsedArgs = splitCommandArgs(argsText)
      setError(null)
      setSaving(true)
      try {
        await onSave({
          name: trimmedName,
          ...(isEdit && initialServer && initialServer.name !== trimmedName ? { originalName: initialServer.name } : {}),
          transport: "stdio",
          command: trimmedCmd,
          args: parsedArgs.length > 0 ? parsedArgs : isEdit ? null : [],
          enabled,
          exposure,
          ...(isEdit
            ? { description: description.trim(), timeout: parsedTimeout ?? null }
            : {
                ...(description.trim() ? { description: description.trim() } : {}),
                ...(parsedTimeout !== undefined ? { timeout: parsedTimeout } : {}),
              }),
          ...(Object.keys(envParsed.value).length > 0 ? { env: envParsed.value } : clearEnv ? { clearEnv: true } : {}),
        })
        onClose()
      } catch (err) {
        setError(errorMessageOf(err))
      } finally {
        setSaving(false)
      }
      return
    }

    const trimmedUrl = url.trim()
    if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
      setError(t("Please enter a server URL starting with http:// or https://"))
      return
    }
    const keepRedactedUrl = isEdit && Boolean(initialServer?.hasUrlQuery) && trimmedUrl === (initialServer?.url ?? "").trim()
    const headersParsed = parseHeaderLines(headersText)
    if (!headersParsed.ok) {
      setError(headersParsed.error)
      return
    }
    setError(null)
    setSaving(true)
    try {
      await onSave({
        name: trimmedName,
        ...(isEdit && initialServer && initialServer.name !== trimmedName ? { originalName: initialServer.name } : {}),
        transport,
        ...(keepRedactedUrl ? {} : { url: trimmedUrl }),
        enabled,
        exposure,
        ...(isEdit
          ? { description: description.trim(), timeout: parsedTimeout ?? null }
          : {
              ...(description.trim() ? { description: description.trim() } : {}),
              ...(parsedTimeout !== undefined ? { timeout: parsedTimeout } : {}),
            }),
        ...(Object.keys(headersParsed.value).length > 0
          ? { headers: headersParsed.value }
          : clearHeaders
            ? { clearHeaders: true }
            : {}),
      })
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!onDelete || !initialServer || busy) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    setError(null)
    setDeleting(true)
    try {
      await onDelete(initialServer.name)
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <SettingsModal
      open={open}
      title={isEdit ? tpl`Configure MCP server · ${initialServer?.name}` : t("Add MCP server")}
      subtitle={t("Writes to the connected device's mcp.json; changes take effect when you start a new session or reconnect.")}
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

          <div className="settings-modal-row2">
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Server name *")}</span>
              <input
                type="text"
                className="settings-modal-input settings-modal-mono"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("e.g. filesystem, github")}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Transport")}</span>
              <select
                className="settings-modal-select"
                value={transport}
                onChange={(e) => setTransport(normalizeTransport(e.target.value))}
                disabled={busy}
              >
                {MCP_TRANSPORT_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {transport === "stdio" ? (
            <>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Startup command *")}</span>
                <input
                  type="text"
                  className="settings-modal-input settings-modal-mono"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder={t("e.g. npx, uvx, node")}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>

              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Command arguments (space-separated, quotes supported)")}</span>
                <input
                  type="text"
                  className="settings-modal-input settings-modal-mono"
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder={t("e.g. -y @modelcontextprotocol/server-filesystem /path")}
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>

              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Environment variables (one KEY=VALUE per line, optional)")}</span>
                <textarea
                  rows={2}
                  className="settings-modal-textarea settings-modal-mono"
                  value={envText}
                  onChange={(e) => {
                    setEnvText(e.target.value)
                    if (e.target.value.trim()) setClearEnv(false)
                  }}
                  placeholder={
                    initialServer?.envKeys?.length
                      ? tpl`Configured keys: ${initialServer.envKeys.join(", ")} (leave blank to keep unchanged)`
                      : "API_TOKEN=..."
                  }
                  disabled={busy}
                />
              </label>
              {initialServer?.envKeys?.length ? (
                <label className="settings-modal-check">
                  <input
                    type="checkbox"
                    checked={clearEnv}
                    onChange={(e) => setClearEnv(e.target.checked)}
                    disabled={busy || envText.trim().length > 0}
                  />
                  <span>{t("Clear existing environment variables (")}{initialServer.envKeys.join(", ")}{t(")")}</span>
                </label>
              ) : null}
            </>
          ) : (
            <>
              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Server URL *")}</span>
                <input
                  type="url"
                  className="settings-modal-input settings-modal-mono"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/mcp"
                  disabled={busy}
                  autoComplete="off"
                  spellCheck={false}
                />
                {isEdit && initialServer?.hasUrlQuery && url.trim() === (initialServer.url ?? "").trim() ? (
                  <span className="settings-modal-hint">{t("The current URL contains a redacted query parameter; leaving this unchanged will preserve the original full address.")}</span>
                ) : null}
              </label>

              <label className="settings-modal-field">
                <span className="settings-modal-label">{t("Request headers (one per line, Name: Value, optional)")}</span>
                <textarea
                  rows={2}
                  className="settings-modal-textarea settings-modal-mono"
                  value={headersText}
                  onChange={(e) => {
                    setHeadersText(e.target.value)
                    if (e.target.value.trim()) setClearHeaders(false)
                  }}
                  placeholder={
                    initialServer?.headerKeys?.length
                      ? tpl`Configured request headers: ${initialServer.headerKeys.join(", ")} (leave blank to keep unchanged)`
                      : "Authorization: Bearer ..."
                  }
                  disabled={busy}
                />
              </label>
              {initialServer?.headerKeys?.length ? (
                <label className="settings-modal-check">
                  <input
                    type="checkbox"
                    checked={clearHeaders}
                    onChange={(e) => setClearHeaders(e.target.checked)}
                    disabled={busy || headersText.trim().length > 0}
                  />
                  <span>{t("Clear existing request headers (")}{initialServer.headerKeys.join(", ")}{t(")")}</span>
                </label>
              ) : null}
            </>
          )}

          <div className="settings-modal-row2">
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Tool exposure tier")}</span>
              <select
                className="settings-modal-select"
                value={exposure}
                onChange={(e) => setExposure(normalizeExposure(e.target.value))}
                disabled={busy}
              >
                {MCP_EXPOSURE_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="settings-modal-field">
              <span className="settings-modal-label">{t("Timeout (ms, optional)")}</span>
              <input
                type="number"
                min={100}
                max={600000}
                step={1}
                className="settings-modal-input settings-modal-mono"
                value={timeout}
                onChange={(e) => setTimeout(e.target.value)}
                placeholder={t("e.g. 30000")}
                disabled={busy}
              />
            </label>
          </div>

          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Description (optional)")}</span>
            <input
              type="text"
              className="settings-modal-input"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t("Usage notes")}
              disabled={busy}
            />
          </label>

          <label className="settings-modal-check">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              disabled={busy}
            />
            <span>{t("Enable this server after saving")}</span>
          </label>
        </div>

        <div className="settings-modal-foot">
          {isEdit && onDelete ? (
            <button
              type="button"
              className="settings-modal-btn settings-modal-btn--danger"
              disabled={busy}
              onClick={() => void handleDelete()}
            >
              {deleting ? t("Deleting…") : confirmDelete ? t("Confirm delete server?") : t("Delete server")}
            </button>
          ) : null}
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

/* ------------------------------------------------------------------ */
/* 4. Fetch-models selection modal by provider                          */
/* ------------------------------------------------------------------ */

export interface FetchedProviderModel {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: string[]
}

export interface FetchedProviderModelsResult {
  provider: string
  endpoint: string
  protocol: string
  models: FetchedProviderModel[]
  totalFound: number
  truncated: boolean
  existingIds: string[]
}

export interface ProviderModelsFetchModalProps {
  open: boolean
  providerLabel: string
  result: FetchedProviderModelsResult | null
  onClose: () => void
  onImport: (models: FetchedProviderModel[]) => Promise<void>
}

function formatTokenShort(count?: number): string | null {
  if (!count || count <= 0) return null
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count % 1_000_000 === 0 ? 0 : 1)}M`
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`
  return String(count)
}

export function ProviderModelsFetchModal({
  open,
  providerLabel,
  result,
  onClose,
  onImport,
}: ProviderModelsFetchModalProps) {
  const [query, setQuery] = useState("")
  const [onlyNew, setOnlyNew] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const existingSet = useMemo(() => new Set(result?.existingIds ?? []), [result?.existingIds])

  useEffect(() => {
    if (!open || !result) return
    setQuery("")
    setOnlyNew(false)
    setSaving(false)
    setError(null)
    // Preselect all when newly discovered count is small (<= 12) for quick import; otherwise let users search/pick to avoid flooding.
    const freshIds = result.models.filter((m) => !result.existingIds.includes(m.id)).map((m) => m.id)
    setSelectedIds(freshIds.length > 0 && freshIds.length <= 12 ? freshIds : [])
  }, [open, result])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const filtered = useMemo(() => {
    const list = result?.models ?? []
    const needle = query.trim().toLowerCase()
    return list.filter((m) => {
      if (onlyNew && existingSet.has(m.id)) return false
      if (!needle) return true
      return m.id.toLowerCase().includes(needle) || (m.name?.toLowerCase().includes(needle) ?? false)
    })
  }, [result?.models, query, onlyNew, existingSet])

  const toggleId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]))
  }

  const selectVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const m of filtered) {
        if (!existingSet.has(m.id)) next.add(m.id)
      }
      return [...next]
    })
  }

  const clearSelected = () => setSelectedIds([])

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!result || saving) return
    const chosen = result.models.filter((m) => selectedSet.has(m.id))
    if (chosen.length === 0) {
      setError(t("Select at least one model to import"))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onImport(chosen)
      onClose()
    } catch (err) {
      setError(errorMessageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const totalFound = result?.totalFound ?? 0
  const subtitle = result
    ? tpl`${result.endpoint ? tpl`Source ${result.endpoint} · ` : ""}Found ${totalFound} available models${result.truncated ? tpl` (showing first ${result.models.length})` : ""}`
    : ""

  return (
    <SettingsModal
      open={open && Boolean(result)}
      title={tpl`Fetch models · ${providerLabel || result?.provider || ""}`}
      subtitle={subtitle}
      busy={saving}
      onClose={onClose}
    >
      <form className="settings-modal-form" noValidate onSubmit={(e) => void submit(e)}>
        <div className="settings-modal-body">
          {error ? (
            <div className="settings-modal-error" role="alert">
              {error}
            </div>
          ) : null}

          <div className="settings-fetch-toolbar">
            <input
              type="search"
              className="settings-modal-input"
              aria-label={t("Search models")}
              placeholder={t("Search model ID or name…")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              disabled={saving}
              autoComplete="off"
              spellCheck={false}
            />
            <label className="settings-modal-check">
              <input
                type="checkbox"
                checked={onlyNew}
                onChange={(e) => setOnlyNew(e.target.checked)}
                disabled={saving}
              />
              <span>{t("Not added only")}</span>
            </label>
          </div>

          <div className="settings-fetch-actions">
            <span>{tpl`${selectedIds.length} / ${result?.models.length ?? 0} selected`}</span>
            <span className="settings-fetch-quick">
              <button
                type="button"
                className="settings-fetch-link"
                disabled={saving || filtered.length === 0}
                onClick={selectVisible}
              >{t("Select all not added")}</button>
              <button
                type="button"
                className="settings-fetch-link"
                disabled={saving || selectedIds.length === 0}
                onClick={clearSelected}
              >{t("Clear selection")}</button>
            </span>
          </div>

          <div className="settings-fetch-list" role="group" aria-label={t("Fetched model list")}>
            {filtered.length === 0 ? (
              <div className="settings-fetch-empty">
                {totalFound === 0 ? t("This provider endpoint returned no available models") : t("No matching models")}
              </div>
            ) : (
              filtered.map((model) => {
                const already = existingSet.has(model.id)
                const checked = selectedSet.has(model.id)
                const cw = formatTokenShort(model.contextWindow)
                const mt = formatTokenShort(model.maxTokens)
                const metaParts = [
                  model.name && model.name !== model.id ? model.name : null,
                  cw ? tpl`Context ${cw}` : null,
                  mt ? tpl`Output ${mt}` : null,
                ].filter(Boolean)
                return (
                  <label key={model.id} className="settings-fetch-item">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={saving}
                      onChange={() => toggleId(model.id)}
                    />
                    <span className="settings-fetch-item-main">
                      <span className="settings-fetch-item-head">
                        <span className="settings-fetch-item-id">{model.id}</span>
                        {already ? <span className="settings-fetch-tag">{t("Added")}</span> : null}
                        {model.reasoning ? <span className="settings-fetch-tag">{t("Reasoning")}</span> : null}
                        {model.input?.includes("image") ? <span className="settings-fetch-tag">{t("Image")}</span> : null}
                      </span>
                      {metaParts.length > 0 ? (
                        <span className="settings-fetch-item-meta">{metaParts.join(" · ")}</span>
                      ) : null}
                    </span>
                  </label>
                )
              })
            )}
          </div>
        </div>

        <div className="settings-modal-foot">
          <span className="settings-modal-hint">{t("Existing models keep their custom settings and will not be overwritten")}</span>
          <span className="settings-modal-spacer" />
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost" disabled={saving} onClick={onClose}>{t("Cancel")}</button>
          <button
            type="submit"
            className="settings-modal-btn settings-modal-btn--primary"
            disabled={saving || selectedIds.length === 0}
          >
            {saving ? t("Importing…") : tpl`Import selected (${selectedIds.length})`}
          </button>
        </div>
      </form>
    </SettingsModal>
  )
}
