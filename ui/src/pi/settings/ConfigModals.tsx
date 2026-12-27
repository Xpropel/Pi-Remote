/**
 * Settings configuration modals (shared by desktop and phone).
 *
 * - ProviderConfigModal: add / edit provider details and credentials
 * - ModelConfigModal:    add / edit models under a provider
 *
 * Note: secrets and env/headers are write-only; the model catalog contains only safe configuration metadata.
 * All styles reuse `.settings-modal-*` classes and tokens.css variables with no literal color values.
 */
import { useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react"
import { useCommittedCallback } from "../hooks/useCommittedCallback"
import { createPortal } from "react-dom"
import { X } from "lucide-react"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { buildUpsertProviderPayload } from "./pages/modelData.ts"
import {
  CUSTOM_TOKEN_SENTINEL,
  formatTokenPresetLabel,
  tokenPresetField,
  resolveModelContextOptions,
  resolveModelOutputOptions,
  type CatalogModelSpec,
} from "./pages/modelContextOptions.ts"
import { t, tpl } from "../../i18n/index.ts"


export interface ModelConfigModel {
  id: string
  name?: string
  api?: string
  baseUrl?: string
  baseUrlHidden?: boolean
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
  baseUrlHidden?: boolean
  managedSignIn?: boolean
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

const API_TYPE_OPTIONS = [
  { value: "openai-completions", label: "OpenAI Completions (openai-completions)" },
  { value: "openai-responses", label: "OpenAI Responses (openai-responses)" },
  { value: "anthropic-messages", label: "Anthropic Messages (anthropic-messages)" },
  { value: "google-generative-ai", label: "Google Generative AI (google-generative-ai)" },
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

type ConfigField = "id" | "url" | "context" | "output"

/** Save stays visible while the form scrolls. Keep its feedback visible
 * too, and take the user to the field that needs a correction. */
function useConfigFeedback() {
  const [issue, setIssue] = useState<{ message: string; field?: ConfigField } | null>(null)
  const invalid = useRef<HTMLInputElement>(null)
  const summary = useRef<HTMLDivElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    if (!issue) return
    const input = invalid.current
    const target = input ?? summary.current
    target?.focus({ preventScroll: true })
    input?.scrollIntoView({ block: "nearest" })
  }, [issue])

  const setError = (message: string | null, field?: ConfigField) => setIssue(message ? { message, field } : null)
  const clearField = (field: ConfigField) => {
    if (issue?.field === field) setIssue(null)
  }
  const feedback = issue && (
    <div ref={summary} id={id} className="settings-modal-error settings-modal-feedback" role="alert" tabIndex={-1}>
      {issue.message}
    </div>
  )
  const field = (name: ConfigField, hint?: string) => issue?.field === name
    ? { ref: invalid, "aria-invalid": true, "aria-describedby": id, onInput: () => clearField(name) }
    : { "aria-describedby": hint }
  return { setError, feedback, field, clearField }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === "http:" || parsed.protocol === "https:"
  } catch {
    return false
  }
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
  const closeOnEscape = useEffectEvent(() => {
    if (!busy) onClose()
  })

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
        closeOnEscape()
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
  // The standalone backdrop also carries settings styles. It cannot be
  // its own portal target on the next keystroke.
  const settingsRoot = document.querySelector<HTMLElement>("[data-pi-settings]:not(.settings-modal-backdrop)")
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
  canSeal?: boolean
  onClose: () => void
  onSave: (payload: UpsertProviderPayload) => Promise<void>
  onDelete?: (providerId: string) => Promise<void>
}

function ProviderCredentials({ initialProvider, busy, canSeal }: {
  initialProvider?: ModelConfigProvider | null
  busy: boolean
  canSeal: boolean
}) {
  const managedSignIn = initialProvider?.managedSignIn
  const [apiKey, setApiKey] = useState("")
  const [clearApiKey, setClearApiKey] = useState(false)
  const keyHintParts = [
    initialProvider?.apiKeySource ? tpl`Source: ${initialProvider.apiKeySource}` : null,
  ].filter(Boolean)

  return <>
    <label className="settings-modal-field">
      <span className="settings-modal-label">API Key</span>
      <input
        type="password"
        name="apiKey"
        className="settings-modal-input settings-modal-mono"
        value={apiKey}
        onChange={(e) => {
          setApiKey(e.target.value)
          if (e.target.value.trim()) setClearApiKey(false)
        }}
        placeholder={initialProvider?.hasApiKey ? t("Configured key (leave blank to keep unchanged)") : "sk-..."}
        disabled={busy || managedSignIn || !canSeal}
        autoComplete="new-password"
      />
      {!managedSignIn && !canSeal && <span className="settings-modal-hint">{t("A matching content key is required to replace an API key.")}</span>}
      {managedSignIn && <span className="settings-modal-hint">{t("Manage this sign-in in Pi on the computer. API key changes cannot replace it.")}</span>}
      {keyHintParts.length > 0 ? <span className="settings-modal-hint">{keyHintParts.join(" · ")}</span> : null}
    </label>

    {initialProvider?.hasApiKey && !managedSignIn ? (
      <label className="settings-modal-check">
        <input
          type="checkbox"
          name="clearApiKey"
          checked={clearApiKey}
          onChange={(e) => setClearApiKey(e.target.checked)}
          disabled={busy || apiKey.trim().length > 0}
        />
        <span>{t("Clear stored API Key")}</span>
      </label>
    ) : null}
  </>
}

export function ProviderConfigModal(props: ProviderConfigModalProps) {
  if (!props.open) return null
  return <ProviderForm key={props.initialProvider?.id ?? ""} {...props} />
}

function ProviderForm({ initialProvider, canSeal = false, onClose, onSave, onDelete }: ProviderConfigModalProps) {
  const closeAfterWrite = useCommittedCallback(onClose)
  const managedSignIn = initialProvider?.managedSignIn
  const isEdit = Boolean(initialProvider)
  const [id, setId] = useState(initialProvider?.id ?? "")
  const [name, setName] = useState(initialProvider?.name && initialProvider.name !== initialProvider.id ? initialProvider.name : "")
  const [api, setApi] = useState(initialProvider ? initialProvider.api ?? "" : "openai-completions")
  const [apiTouched, setApiTouched] = useState(false)
  const [baseUrl, setBaseUrl] = useState(initialProvider?.baseUrl ?? "")
  const [authHeader, setAuthHeader] = useState(initialProvider?.authHeader !== false)
  const [authHeaderTouched, setAuthHeaderTouched] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const { setError, feedback, field } = useConfigFeedback()

  const busy = saving || deleting
  const apiOptions = [...API_TYPE_OPTIONS]
  const extraApi = initialProvider?.api && !API_TYPE_OPTIONS.some((item) => item.value === initialProvider.api)
    ? initialProvider.api
    : null

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const trimmedId = id.trim()
    const trimmedName = name.trim()
    const trimmedBaseUrl = baseUrl.trim()
    // Disabled or replaced credential controls must not submit an earlier
    // draft. Other fields can survive a change in encryption availability.
    const form = new FormData(event.currentTarget)
    const trimmedKey = canSeal && !managedSignIn ? String(form.get("apiKey") ?? "").trim() : ""
    const clearApiKey = !managedSignIn && form.has("clearApiKey")
    if (!trimmedId) {
      setError(t("Please enter a provider ID (e.g. openai, deepseek, or a custom identifier)"), "id")
      return
    }
    if (/[\s/\\]/.test(trimmedId)) {
      setError(t("Provider ID cannot contain spaces or slashes"), "id")
      return
    }
    if (trimmedBaseUrl && (!isValidHttpUrl(trimmedBaseUrl) || /[?#@]/.test(trimmedBaseUrl))) {
      setError(t("Endpoint URL must start with http:// or https://"), "url")
      return
    }
    setError(null)
    setSaving(true)
    try {
      const payload = buildUpsertProviderPayload({
        original: initialProvider,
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
      })
      if (Object.keys(payload).length > 1) await onSave(payload)
      else if (!isEdit) {
        // A provider ID on its own creates no entry on the computer.
        setError(canSeal ? t("Please provide a Base URL or API Key") : t("Enter the endpoint Base URL"), "url")
        return
      }
      closeAfterWrite()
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
      closeAfterWrite()
    } catch (err) {
      setError(errorMessageOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <SettingsModal
      open
      title={isEdit ? tpl`Configure provider · ${initialProvider?.id}` : t("Add provider")}
      subtitle={isEdit ? t("Modify connection settings or update the API key; leave the key blank to keep the current value.") : t("Configure model providers compatible with OpenAI / Anthropic / Google APIs")}
      busy={busy}
      onClose={onClose}
    >
      <form className="settings-modal-form" noValidate onSubmit={(e) => void submit(e)}>
        {feedback}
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
              {...field("url")}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={initialProvider?.baseUrlHidden ? t("Saved address hidden") : "https://api.example.com/v1"}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <ProviderCredentials
            key={managedSignIn ? "managed" : canSeal ? "sealed" : "unavailable"}
            initialProvider={initialProvider} busy={busy} canSeal={canSeal}
          />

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
  /** Visible provider models for matching context and output limits. */
  catalogModels?: readonly CatalogModelSpec[]
  onClose: () => void
  onSave: (payload: UpsertModelPayload) => Promise<void>
  onDelete?: (providerId: string, modelId: string) => Promise<void>
}

export function ModelConfigModal(props: ModelConfigModalProps) {
  if (!props.open) return null
  return <ModelForm key={JSON.stringify([props.providerId, props.initialModel?.id])} {...props} />
}

function ModelForm({
  providerId,
  providerLabel,
  initialModel,
  catalogModels,
  onClose,
  onSave,
  onDelete,
}: ModelConfigModalProps) {
  const isEdit = Boolean(initialModel)
  const closeAfterWrite = useCommittedCallback(onClose)
  const [id, setId] = useState(initialModel?.id ?? "")
  const [name, setName] = useState(initialModel?.name && initialModel.name !== initialModel.id ? initialModel.name : "")
  const [api, setApi] = useState(initialModel?.api ?? "")
  const [baseUrl, setBaseUrl] = useState(initialModel?.baseUrl ?? "")
  const [reasoning, setReasoning] = useState(Boolean(initialModel?.reasoning))
  const [supportsImage, setSupportsImage] = useState(initialModel?.input?.includes("image") ?? false)
  const [contextWindow, setContextWindow] = useState(String(initialModel?.contextWindow ?? ""))
  const [contextCustomMode, setContextCustomMode] = useState(false)
  const [maxTokens, setMaxTokens] = useState(String(initialModel?.maxTokens ?? ""))
  const [outputCustomMode, setOutputCustomMode] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const { setError, feedback, field, clearField } = useConfigFeedback()
  const contextId = useId()
  const outputId = useId()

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

  const contextField = tokenPresetField(contextPlan, contextWindow, contextCustomMode)
  const outputField = tokenPresetField(outputPlan, maxTokens, outputCustomMode)
  const aboveReference = t("This value exceeds the reference limit. Check your provider’s settings before saving.")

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

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    const trimmedId = id.trim()
    if (!trimmedId) {
      setError(t("Please enter a model ID"), "id")
      return
    }
    if (/\s/.test(trimmedId)) {
      setError(t("Model ID cannot contain spaces"), "id")
      return
    }
    const trimmedBaseUrl = baseUrl.trim()
    if (trimmedBaseUrl && (!isValidHttpUrl(trimmedBaseUrl) || /[?#@]/.test(trimmedBaseUrl))) {
      setError(t("Endpoint URL must be a complete http:// or https:// URL"), "url")
      return
    }
    let parsedCw: number | undefined
    if (contextWindow.trim()) {
      const n = Number(contextWindow.trim())
      if (!Number.isSafeInteger(n) || n <= 0 || n > 10_000_000) {
        setError(t("Context window must be a positive integer (1 - 10,000,000)"), "context")
        return
      }
      parsedCw = n
    }
    let parsedMt: number | undefined
    if (maxTokens.trim()) {
      const n = Number(maxTokens.trim())
      if (!Number.isSafeInteger(n) || n <= 0 || n > 2_000_000) {
        setError(t("Maximum output tokens must be a positive integer (1 - 2,000,000)"), "output")
        return
      }
      parsedMt = n
    }
    const inputModalities = supportsImage ? ["text", "image"] : ["text"]
    setError(null)
    setSaving(true)
    try {
      const original = isEdit ? initialModel : null
      const initialName = original?.name && original.name !== original.id ? original.name : ""
      const model: UpsertModelPayload["model"] = { id: trimmedId }
      if (initialName !== name.trim()) model.name = name.trim()
      if ((original?.api ?? "") !== api) model.api = api
      if ((original?.baseUrl ?? "") !== trimmedBaseUrl) model.baseUrl = trimmedBaseUrl
      if (original?.contextWindow !== parsedCw) model.contextWindow = parsedCw ?? null
      if (original?.maxTokens !== parsedMt) model.maxTokens = parsedMt ?? null
      if (!original || Boolean(original.reasoning) !== reasoning) model.reasoning = reasoning
      if (!original || Boolean(original.input?.includes("image")) !== supportsImage) model.input = inputModalities
      if (!original || original.id !== model.id || Object.keys(model).length > 1) {
        await onSave({ provider: providerId, ...(original ? { originalId: original.id } : {}), model })
      }
      closeAfterWrite()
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
      closeAfterWrite()
    } catch (err) {
      setError(errorMessageOf(err))
      setConfirmDelete(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <SettingsModal
      open
      title={isEdit ? tpl`Edit model · ${initialModel?.id}` : t("Add model")}
      subtitle={tpl`Provider: ${providerLabel || providerId}`}
      busy={busy}
      onClose={onClose}
    >
      <form className="settings-modal-form" noValidate onSubmit={(e) => void submit(e)}>
        {feedback}
        <div className="settings-modal-body">
          <label className="settings-modal-field">
            <span className="settings-modal-label">{t("Model ID *")}</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              {...field("id")}
              required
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
              {...field("url")}
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={initialModel?.baseUrlHidden ? t("Saved address hidden") : t("Leave blank to inherit the provider URL, e.g. https://39api.cn")}
              disabled={busy}
              autoComplete="off"
              spellCheck={false}
            />
          </label>

          <div className="settings-modal-row2">
            <div className="settings-modal-field">
              <label className="settings-modal-label" htmlFor={contextId}>{t("Context window (optional)")}</label>
              <select
                id={contextId}
                aria-describedby={contextId + "-hint"}
                className="settings-modal-select"
                data-settings-model-context-select=""
                value={contextField.value}
                onChange={(e) => {
                  clearField("context")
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
                {contextField.options.map((opt) => (
                  <option key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {contextField.value === CUSTOM_TOKEN_SENTINEL ? (
                <input
                  type="number"
                  aria-label={t("Context window (optional)")}
                  {...field("context", contextId + "-hint")}
                  min={1}
                  step={1}
                  data-settings-model-context-custom=""
                  className="settings-modal-input settings-modal-mono"
                  value={contextWindow}
                  onChange={(e) => { setContextCustomMode(true); setContextWindow(e.target.value) }}
                  placeholder={t("e.g. 128000")}
                  disabled={busy}
                />
              ) : null}
              <span id={contextId + "-hint"} className="settings-modal-hint" data-settings-model-context-hint="">
                {contextHint}
                {contextField.aboveReference ? " " + aboveReference : null}
              </span>
            </div>
            <div className="settings-modal-field">
              <label className="settings-modal-label" htmlFor={outputId}>{t("Maximum output tokens (optional)")}</label>
              <select
                id={outputId}
                aria-describedby={outputId + "-hint"}
                className="settings-modal-select"
                data-settings-model-output-select=""
                value={outputField.value}
                onChange={(e) => {
                  clearField("output")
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
                {outputField.options.map((opt) => (
                  <option key={opt.value || "default"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {outputField.value === CUSTOM_TOKEN_SENTINEL ? (
                <input
                  type="number"
                  aria-label={t("Maximum output tokens (optional)")}
                  {...field("output", outputId + "-hint")}
                  min={1}
                  step={1}
                  data-settings-model-output-custom=""
                  className="settings-modal-input settings-modal-mono"
                  value={maxTokens}
                  onChange={(e) => { setOutputCustomMode(true); setMaxTokens(e.target.value) }}
                  placeholder={t("e.g. 8192")}
                  disabled={busy}
                />
              ) : null}
              <span id={outputId + "-hint"} className="settings-modal-hint" data-settings-model-output-hint="">
                {outputHint}
                {outputField.aboveReference ? " " + aboveReference : null}
              </span>
            </div>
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
/* 3. Fetch-models selection modal by provider                          */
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

export function ProviderModelsFetchModal(props: ProviderModelsFetchModalProps) {
  const { result } = props
  if (!props.open || !result) return null
  const key = JSON.stringify([result.provider, result.protocol, result.endpoint])
  return <ModelSelection key={key} {...props} result={result} />
}

function ModelSelection({
  providerLabel, result, onClose, onImport,
}: ProviderModelsFetchModalProps & { result: FetchedProviderModelsResult }) {
  const closeAfterWrite = useCommittedCallback(onClose)
  const [query, setQuery] = useState("")
  const [onlyNew, setOnlyNew] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const existingSet = useMemo(() => new Set(result.existingIds), [result.existingIds])
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    // Preselect only small batches, and never implicitly add new arrivals.
    const fresh = result.models.filter(m => !existingSet.has(m.id))
    return fresh.length <= 12 ? fresh.map(m => m.id) : []
  })
  const selectedSet = useMemo(() => {
    const selected = new Set(selectedIds)
    return new Set(result.models.filter(m => selected.has(m.id) && !existingSet.has(m.id)).map(m => m.id))
  }, [selectedIds, existingSet, result.models])

  const filtered = useMemo(() => {
    const list = result.models
    const needle = query.trim().toLowerCase()
    return list.filter((m) => {
      if (onlyNew && existingSet.has(m.id)) return false
      if (!needle) return true
      return m.id.toLowerCase().includes(needle) || (m.name?.toLowerCase().includes(needle) ?? false)
    })
  }, [result.models, query, onlyNew, existingSet])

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

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const chosen = result.models.filter((m) => selectedSet.has(m.id))
    if (chosen.length === 0) {
      setError(t("Select at least one model to import"))
      return
    }
    setSaving(true)
    setError(null)
    try {
      await onImport(chosen)
      closeAfterWrite()
    } catch (err) {
      setError(errorMessageOf(err))
    } finally {
      setSaving(false)
    }
  }

  const totalFound = result.totalFound
  const subtitle = tpl`${result.endpoint ? tpl`Source ${result.endpoint} · ` : ""}Found ${totalFound} available models${result.truncated ? tpl` (showing first ${result.models.length})` : ""}`

  return (
    <SettingsModal
      open
      title={tpl`Fetch models · ${providerLabel || result.provider}`}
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
            <span>{tpl`${selectedSet.size} / ${result.models.length} selected`}</span>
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
                disabled={saving || selectedSet.size === 0}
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
                      disabled={saving || already}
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
            disabled={saving || selectedSet.size === 0}
          >
            {saving ? t("Importing…") : tpl`Import selected (${selectedSet.size})`}
          </button>
        </div>
      </form>
    </SettingsModal>
  )
}
