import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { ChevronDown, ChevronRight, Plus, RefreshCw, Search } from "lucide-react"
import { ProviderIcon } from "@/components/pi/composer/ProviderIcon"
import { getLanguage, t, tpl } from "../../../i18n/index.ts"
import { DATA_LIMITS, type CatalogModel, type ModelsData, type ProviderInfo } from "../../../relay/data/contract.generated.ts"
import type { CatalogEdit } from "../../../relay/data/computerModels.ts"
import { errorCode } from "../../../relay/devices.ts"
import { useCommittedCallback } from "../../hooks/useCommittedCallback.ts"
import { ModelConfigModal, ProviderConfigModal, ProviderModelsFetchModal, SettingsModal } from "../ConfigModals.tsx"
import { focusBoundary } from "../dialogFocus.ts"
import { useSettings } from "../useSettings.ts"
import { importedModels, keySourceLabel, modelEdit, modelError, modelForm, providerEdit, providerForm } from "./catalogEdits.ts"
import { catalogModelSpecsOf } from "./modelContextOptions.ts"
import { MODEL_THINKING_LEVELS, modelCycleOf, toggledEnabledModelsOf, type ModelCycle } from "./modelData.ts"
import { profileRestarts } from "./profileRestarts.ts"
import { defaultModelPatch, enabledModelsPatch, modelThinkingLevelsPatch, settingsSizeErrorText, settingsTargetOf } from "./settingsWrite.ts"
import type { SettingsWriter } from "./settingsWriteHooks.ts"
import { useComputerModels, useModelPage, useProviderPage, type CatalogSource } from "./useComputerModels.ts"
import "./model.css"

type Page = ReturnType<typeof useModelPage> | ReturnType<typeof useProviderPage>
type Settings = {
  writer: SettingsWriter
  configured: string[] | null | undefined
  thinking: Record<string, string>
}

function Filter({ label, data }: { label: string; data: Page }) {
  return (
    <label className="catalog-filter">
      <Search aria-hidden="true" size={16} />
      <input type="search" aria-label={label} placeholder={label} value={data.text}
        spellCheck={false} maxLength={100} onChange={event => data.setText(event.currentTarget.value)} />
    </label>
  )
}

function PageStatus({ data }: { data: Page }) {
  const previous = useRef<Element | null>(null)
  useLayoutEffect(() => {
    if (data.loading) return
    const next = previous.current?.nextElementSibling
    previous.current = null
    if (!(next instanceof HTMLElement) || !next.isConnected || document.activeElement !== document.body) return
    // Show more disappears during a read. Resume at the first new choice,
    // or its first action in the provider table, unless focus moved away.
    const target = next instanceof HTMLButtonElement ? next : focusBoundary(next)
    target?.focus()
  }, [data.loading, data.page])
  if (data.loading) return <div className="catalog-note" role="status">{t("Reading model list…")}</div>
  if (data.error) return (
    <div className="catalog-alert" role="alert">
      <span>{data.error}</span>
      <button type="button" className="catalog-btn" onClick={data.retry}>{t("Retry")}</button>
    </div>
  )
  if (!data.page?.total) return <p className="catalog-note">{data.text ? t("No results") : t("No entries yet")}</p>
  if (!data.page.nextCursor) return null
  const count = "models" in data.page ? data.page.models.length : data.page.providers.length
  return (
    <button type="button" className="catalog-btn catalog-more" onClick={event => {
      if (event.detail === 0) previous.current = event.currentTarget.previousElementSibling
      data.more()
    }}>{tpl`Show more · ${count} / ${data.page.total}`}</button>
  )
}

function movePickerFocus(event: KeyboardEvent<HTMLDivElement>) {
  const { key, target } = event
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (!(target instanceof HTMLElement)) return
  const step = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 : 0
  // Home and End still move the caret while editing the query.
  if (!step && (target instanceof HTMLInputElement || (key !== "Home" && key !== "End"))) return
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('input[type="search"], button:not(:disabled)'))
  const index = items.indexOf(target)
  if (index < 0) return
  const next = step ? index + step : key === "Home" ? 1 : items.length - 1
  if (!items[next]) return
  event.preventDefault()
  items[next].focus()
}

function DefaultPicker({ source, value, writer, onClose }: {
  source: CatalogSource; value: string; writer: SettingsWriter; onClose: () => void
}) {
  const data = useModelPage(source)
  return (
    <SettingsModal open title={t("Default model")} onClose={onClose} busy={!!writer.saving}
      subtitle={t("Only available models on this computer are shown. This choice applies to new sessions.")}>
      <div className="settings-modal-body model-catalog" onKeyDown={movePickerFocus}>
        <Filter label={t("Search models")} data={data} />
        {data.page?.models.map(row => {
          const key = row.provider + "/" + row.id
          return (
            <button key={key} type="button" className="catalog-choice" aria-pressed={key === value}
              disabled={!writer.canWrite || !!writer.saving} onClick={async () => {
                if (key === value || await writer.save("defaultModel", defaultModelPatch(row.provider, row.id))) onClose()
              }}>
              <ProviderIcon provider={row.provider} model={row.id} size={18} />
              <span><strong>{row.name || row.id}</strong><small>{key}</small></span>
            </button>
          )
        })}
        <PageStatus data={data} />
        {writer.feedback?.tone === "bad" && <p className="catalog-alert" role="alert">{writer.feedback.text}</p>}
      </div>
    </SettingsModal>
  )
}

export function DefaultModelChoice({ value, writer }: { value: string; writer: SettingsWriter }) {
  const source = useComputerModels()
  const [opened, setOpened] = useState<CatalogSource["target"] | null>(null)
  return (
    <>
      <button type="button" className="catalog-default" disabled={!source || !writer.canWrite} aria-haspopup="dialog"
        onClick={() => setOpened(source?.target ?? null)} aria-label={t("Default model")}>
        <span>{t("Default model")}</span>
        <span className="catalog-current">{value || t("Not set (fall back to pi)")}</span>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      {source && opened === source.target && (
        <DefaultPicker source={source} value={value} writer={writer} onClose={() => setOpened(null)} />
      )}
    </>
  )
}

type Opened =
  | { kind: "provider"; provider?: ProviderInfo }
  | { kind: "model"; provider: ProviderInfo; initial?: CatalogModel; catalog: CatalogModel[] }
  | { kind: "discover"; provider: ProviderInfo }

type Editor = Opened & { source: CatalogSource; revision: string }

/** Only an explicit confirmation makes an outbound request from attach.
 * The address and credential source are the saved ones at this revision. */
function DiscoverModels({ provider, source, revision, onClose, write }: {
  provider: ProviderInfo; source: CatalogSource; revision: string; onClose: () => void; write: Write
}) {
  const [result, setResult] = useState<ModelsData<"models.discover">>()
  const [error, setError] = useState("")
  const [reading, setReading] = useState(false)
  const current = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => { current.current?.abort() }, [])
  const discover = async () => {
    if (current.current || !provider.canDiscover || !provider.baseUrl) return
    const controller = new AbortController()
    current.current = controller
    setReading(true)
    setError("")
    try {
      const data = await source.client.discover({ ...source.target, provider: provider.id, ifRevision: revision }, controller.signal)
      if (!controller.signal.aborted) setResult(data)
    } catch (reason) {
      if (!controller.signal.aborted) setError(modelError(reason))
    } finally {
      if (!controller.signal.aborted) setReading(false)
      current.current = null
    }
  }
  if (result) {
    return <ProviderModelsFetchModal open providerLabel={provider.name || provider.id} result={result}
      onClose={onClose} onImport={rows => write(provider.id, { kind: "models.import", models: importedModels(result, rows) })} />
  }
  return (
    <SettingsModal open title={t("Fetch models")} subtitle={provider.name || provider.id} onClose={onClose}>
      <div className="settings-modal-body model-catalog">
        <p className="catalog-note">{t("The computer will contact this saved endpoint using the indicated credentials.")}</p>
        <strong>{provider.baseUrl}</strong>
        <span>{keySourceLabel(provider.keySource)}</span>
        {error && <p role="alert" className="catalog-alert">{error}</p>}
        <div className="catalog-actions">
          <button type="button" className="catalog-btn" onClick={onClose}>{t("Cancel")}</button>
          <button type="button" className="catalog-btn" disabled={reading} onClick={() => void discover()}>
            {reading ? t("Fetching…") : t("Fetch models")}
          </button>
        </div>
      </div>
    </SettingsModal>
  )
}

type Write = (provider: string, edit: CatalogEdit) => Promise<void>

function CatalogEditor({ dialog, onClose }: { dialog: Editor; onClose: () => void }) {
  const { p: { relay }, act } = useSettings()
  const { source, revision, provider } = dialog
  const active = useRef(false)
  useLayoutEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])
  const input = useMemo(() => provider ? providerForm(provider) : null, [provider])
  const model = dialog.kind === "model" ? dialog.initial : undefined
  const initial = useMemo(() => model && modelForm(model), [model])
  const write: Write = async (id, edit) => {
    const { client, target } = source
    const visible = () => active.current && relay.settingsSession.current() && relay.selectedDeviceId === target.deviceId
    if (!visible() || (provider && id !== provider.id) || source.version !== client.version(target.deviceId)) {
      throw new Error(t("The model catalog changed. Refresh before continuing."))
    }
    try {
      const data = await client.update({ ...target, provider: id, ifRevision: revision }, edit, visible)
      if (data.restartRequired) profileRestarts.set(settingsTargetOf(relay, target.deviceId), true)
      if (!visible()) return
      if (data.restartRequired) act.notify(t("Saved. Restart Pi to reload the model list."), "warn")
      else if ("added" in data) act.notify(tpl`Imported ${data.added} models. Skipped ${data.existing} existing models.`)
      else act.notify(t("Saved"))
    } catch (error) {
      if (errorCode(error) === "admin_required" && visible() && relay.adminAccess === "token") relay.setAdminToken("")
      throw new Error(modelError(error))
    }
  }

  if (dialog.kind === "provider") {
    return <ProviderConfigModal open initialProvider={input} onClose={onClose}
      canSeal={relay.canSealCredentials}
      onSave={payload => write(payload.id, providerEdit(payload))}
      onDelete={input?.inModelsJson ? id => write(id, { kind: "provider.remove" }) : undefined} />
  }
  if (dialog.kind === "discover") return <DiscoverModels {...dialog} write={write} onClose={onClose} />
  return <ModelConfigModal open providerId={dialog.provider.id} providerLabel={dialog.provider.name}
    initialModel={initial} catalogModels={catalogModelSpecsOf({ models: dialog.catalog })} onClose={onClose}
    onSave={payload => write(payload.provider, modelEdit(payload))}
    onDelete={initial ? (id, modelId) => write(id, { kind: "model.remove", modelId }) : undefined} />
}

function CycleSummary({ cycle, writer }: { cycle: ModelCycle; writer: SettingsWriter }) {
  // A refreshed profile retires the confirmation, even if the new list has
  // the same length. Never apply a reset to an unreviewed selection.
  const [review, setReview] = useState<ModelCycle>()
  const status = useRef<HTMLSpanElement>(null)
  const reset = async () => {
    setReview(undefined)
    const saved = await writer.save("enabledModels", enabledModelsPatch(null))
    if (saved && document.activeElement === document.body) status.current?.focus({ preventScroll: true })
  }
  const summary = cycle.kind === "rules" ? t("Pi resolves these model rules. Edit them with /scoped-models in Pi.")
    : cycle.kind === "all" ? t("Ctrl+P cycles through all available models.")
    : t("Ctrl+P cycles through the selected models.")
  return (
    <div className="catalog-cycle">
      <span ref={status} tabIndex={-1}>{summary}</span>
      {cycle.kind !== "all" && (
        <button type="button" className="catalog-btn" disabled={!writer.canWrite} aria-haspopup="dialog"
          onClick={() => setReview(cycle)}>{t("Use all available models")}</button>
      )}
      {review === cycle && (
        <SettingsModal open title={t("Use all available models?")} onClose={() => setReview(undefined)}>
          <div className="settings-modal-body model-catalog">
            <p>{t("This clears the saved model list and its rules on this computer. Your default model and per-model thinking settings stay the same.")}</p>
            <div className="catalog-actions">
              <button type="button" className="catalog-btn" onClick={() => setReview(undefined)}>{t("Cancel")}</button>
              <button type="button" className="catalog-btn" disabled={!writer.canWrite}
                onClick={() => void reset()}>{t("Use all available models")}</button>
            </div>
          </div>
        </SettingsModal>
      )}
    </div>
  )
}

type DetailProps = Omit<Settings, "configured"> & {
  cycle: ModelCycle | null
  data: ReturnType<typeof useModelPage>
  source: CatalogSource
  revision: string
  provider: ProviderInfo
  canEdit: boolean
  open: (dialog: Opened) => void
  refresh: () => void
}

type ModelRowProps = {
  item: CatalogModel
  language: ReturnType<typeof getLanguage>
  checked: boolean | null
  issue?: string
  level: string
  canEdit: boolean
  canWrite: boolean
  edit: (item: CatalogModel) => void
  setLevel: (key: string, level: string) => void
  select: (key: string, on: boolean) => void
}

// Appending a page keeps the preceding model objects intact. Reuse their
// controls across appends, navigation searches and unrelated dialog edits.
const ModelRow = memo(function ModelRow({
  item, language, checked, issue, level, canEdit, canWrite, edit, setLevel, select,
}: ModelRowProps) {
  const key = item.provider + "/" + item.id
  return (
    <div className="catalog-model" data-model-id={item.id}>
      <div className="catalog-title">
        <strong>{item.name || item.id}</strong>
        {item.name && item.name !== item.id && <small>{item.id}</small>}
      </div>
      <div className="catalog-actions">
        {item.editable && <button type="button" className="catalog-btn" disabled={!canEdit}
          onClick={() => edit(item)}>{t("Edit", [], language)}</button>}
        <select aria-label={t("Thinking level for {0}", [item.id], language)} disabled={!canWrite}
          value={level} onChange={event => setLevel(key, event.target.value)}>
          <option value="">{t("Default", [], language)}</option>
          {MODEL_THINKING_LEVELS.map(option => (
            <option key={option} disabled={item.thinkingLevels && !item.thinkingLevels.includes(option)}>{option}</option>
          ))}
        </select>
        {checked !== null && (
          <label className="catalog-toggle">
            <input type="checkbox" role="switch" aria-label={t("Enable {0}", [item.id], language)} checked={checked}
              disabled={!canWrite || (!checked && !item.available)}
              onChange={event => select(key, event.target.checked)} />
          </label>
        )}
      </div>
      {issue && <p className="catalog-alert" role="alert">{issue}</p>}
    </div>
  )
})

function ProviderDetail({ source, revision, provider, data, canEdit, open, writer, cycle, thinking, refresh }: DetailProps) {
  const catalog = data.page?.models ?? []
  const stale = !!data.page && data.page.revision !== revision
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<{ key: string; text: string }>()
  const request = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => request.current?.abort(), [source])
  const language = getLanguage()
  // Existing rows must act on the latest catalog and whole-profile maps.
  const edit = useCommittedCallback((item: CatalogModel) => open({ kind: "model", provider, initial: item, catalog }))
  const setLevel = useCommittedCallback((key: string, value: string) => {
    const next = { ...thinking }
    if (value) next[key] = value
    else delete next[key]
    const patch = modelThinkingLevelsPatch(next)
    if (!patch) return setError({ key, text: settingsSizeErrorText() })
    setError(undefined)
    void writer.save("modelThinkingLevels", patch)
  })
  const select = useCommittedCallback(async (key: string, on: boolean) => {
    if (request.current || !writer.canWrite || !cycle || cycle.kind === "rules") return
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError(undefined)
    try {
      let baseline = cycle.kind === "selected" ? cycle.entries : null
      if (!baseline) {
        // A provider page is not an allow-list. Fetch all available keys
        // once, on the first edit, to preserve other providers and pages.
        const all = await source.client.available(source.target.deviceId, {
          signal: controller.signal, maxChoices: DATA_LIMITS.modelSelection + (on ? 0 : 1),
        })
        if (all.revision !== revision) throw new Error(t("The model catalog changed. Refresh before continuing."))
        baseline = all.available.map(item => item.provider + "/" + item.id)
      }
      if (controller.signal.aborted) return
      const next = toggledEnabledModelsOf([], baseline, key, on)
      if (!next.length) return setError({ key, text: t("Select another model first. An empty list tells Pi to use all models.") })
      const patch = enabledModelsPatch(next)
      if (!patch) return setError({ key, text: settingsSizeErrorText() })
      await writer.save("enabledModels", patch)
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError({ key, text: errorCode(reason) === "payload_too_large" ? settingsSizeErrorText() : modelError(reason) })
      }
    } finally {
      request.current = null
      if (!controller.signal.aborted) setPending(false)
    }
  })
  const canWrite = !pending && writer.canWrite && canEdit
  if (stale) return (
    <div className="catalog-alert" role="alert">
      <span>{t("The model catalog changed. Refresh before continuing.")}</span>
      <button type="button" className="catalog-btn" onClick={refresh}>{t("Refresh model catalog")}</button>
    </div>
  )
  return (
    <div className="catalog-detail">
      <div className="catalog-actions">
        <button type="button" className="catalog-btn" disabled={!canEdit} onClick={() => open({ kind: "provider", provider })}>{t("Configure")}</button>
        <button type="button" className="catalog-btn" disabled={!canEdit} onClick={() => open({ kind: "model", provider, catalog })}>{t("Add model")}</button>
        {provider.canDiscover && provider.baseUrl && (
          <button type="button" className="catalog-btn" disabled={!canEdit} onClick={() => open({ kind: "discover", provider })}>{t("Fetch models")}</button>
        )}
      </div>
      <Filter label={t("Search models")} data={data} />
      {catalog.map(item => {
        const key = item.provider + "/" + item.id
        const checked = !cycle || cycle.kind === "rules" ? null :
          cycle.kind === "selected" ? cycle.keys.has(key.toLowerCase()) : item.available
        return <ModelRow key={key} item={item} language={language} checked={checked} level={thinking[key] ?? ""}
          issue={error?.key === key ? error.text : undefined} canEdit={canEdit} canWrite={canWrite} edit={edit} setLevel={setLevel} select={select} />
      })}
      <PageStatus data={data} />
    </div>
  )
}

/** Provider summaries are the sole first-page dependency. Fetch a
 * provider's models only after expansion, or choices in the picker. */
function Providers({ source, children, ...settings }: Settings & { source: CatalogSource; children: ReactNode }) {
  const { p: { relay } } = useSettings()
  const data = useProviderPage(source)
  const cycle = useMemo(() => settings.configured === undefined ? null : modelCycleOf(settings.configured),
    [settings.configured])
  const [expanded, setExpanded] = useState<string | null>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const returnTo = useRef<{ provider: string; model: string } | null>(null)
  const revision = data.page?.revision
  const providers = data.page?.providers ?? []
  // The detail rows disappear while a new revision loads. Keep the search
  // in the computer's catalog, and read only once the provider is confirmed.
  const present = expanded && providers.some(provider => provider.id === expanded)
  const models = useModelPage(present ? source : null, expanded ?? undefined)
  const toggle = (id: string) => {
    returnTo.current = null
    models.setText("")
    setExpanded(id === expanded ? null : id)
  }
  const canEdit = !!revision && relay.adminAccess !== "required" && !settings.writer.saving
  const open = (dialog: Opened) => {
    if (revision && canEdit) setEditor({ ...dialog, source, revision })
  }
  const close = () => {
    if (editor?.kind === "model" && editor.initial) {
      returnTo.current = { provider: editor.provider.id, model: editor.initial.id }
    }
    setEditor(null)
  }
  useLayoutEffect(() => {
    if (editor || data.loading || models.loading) return
    const prior = returnTo.current
    returnTo.current = null
    if (!prior || prior.provider !== expanded || document.activeElement !== document.body) return
    // The dialog's original opener may have unmounted. If the edit moved
    // the model out of the results, keep the search reachable.
    const target = root.current?.querySelector<HTMLElement>(`[data-model-id="${CSS.escape(prior.model)}"] button`) ??
      root.current?.querySelector<HTMLElement>('.catalog-detail input[type="search"]') ??
      root.current?.querySelector<HTMLElement>('input[type="search"]')
    target?.focus()
  }, [editor, expanded, data.loading, models.loading])
  return (
    <div ref={root} className="model-catalog" data-model-catalog="">
      <div className="catalog-actions">
        <button className="catalog-btn" type="button" disabled={!canEdit} onClick={() => open({ kind: "provider" })}>
          <Plus size={15} aria-hidden="true" />{t("Add provider")}
        </button>
        <button className="catalog-btn" type="button" disabled={data.loading} onClick={data.reload}>
          <RefreshCw size={14} aria-hidden="true" />{t("Refresh model catalog")}
        </button>
        {children}
      </div>
      {cycle && <CycleSummary cycle={cycle} writer={settings.writer} />}
      <Filter label={t("Search providers")} data={data} />
      {data.page && (
        <div className="catalog-stat" role="status">
          <span>{data.page.catalog === "installed" ? t("Installed catalog") : t("Configured providers only")}</span>
          <span>{tpl`${data.page.availableCount} available models`}</span>
        </div>
      )}
      {providers.map(provider => {
        const active = provider.id === expanded
        return (
          <div key={provider.id} className="catalog-provider" data-settings-provider={provider.id}>
            <button type="button" className="catalog-choice" aria-expanded={active}
              onClick={() => toggle(provider.id)}>
              <ProviderIcon provider={provider.id} model={provider.name} size={19} />
              <span className="catalog-title">
                <strong>{provider.name || provider.id}</strong>
                <small>{provider.baseUrlHidden ? t("Saved address hidden") : provider.baseUrl || keySourceLabel(provider.keySource)}</small>
              </span>
              <span className="catalog-count">{provider.modelCount}</span>
              {active ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
            </button>
            {active && revision && (
              <ProviderDetail key={revision} source={source} provider={provider} revision={revision} data={models}
                canEdit={canEdit} open={open} refresh={data.reload} cycle={cycle}
                writer={settings.writer} thinking={settings.thinking} />
            )}
          </div>
        )
      })}
      <PageStatus data={data} />
      {editor && <CatalogEditor dialog={editor} onClose={close} />}
    </div>
  )
}

export function ModelCatalog(props: Settings & { children: ReactNode }) {
  const source = useComputerModels()
  if (!source) return <p className="catalog-note">{t("Reconnect to the host to reload the model list")}</p>
  return <Providers key={JSON.stringify(source.target)} source={source} {...props} />
}
