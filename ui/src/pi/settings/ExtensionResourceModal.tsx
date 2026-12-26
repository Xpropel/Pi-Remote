/**
 * Add-resource modal for Settings > Extensions (skill / prompt template / extension / Pi package).
 * Reuses SettingsModal and `.settings-modal-*` classes with no hardcoded color literals.
 */
import { useState, type FormEvent } from "react"
import { useCommittedCallback } from "../hooks/useCommittedCallback"
import { SettingsModal } from "./ConfigModals.tsx"
import type { ExtensionResourceKind } from "./pages/extensionsLogic.ts"
import { t } from "../../i18n/index.ts"

const RESOURCE_META: Record<
  ExtensionResourceKind,
  {
    title: string
    subtitle: string
    fieldLabel: string
    placeholder: string
    hint: string
    emptyError: string
  }
> = {
  skill: {
    title: t("Add skill"),
    subtitle: t("Writes to the skills list in the device's settings.json"),
    fieldLabel: t("Skill path or matching pattern *"),
    placeholder: t("~/.pi/skills/my-skill or ./skills/review"),
    hint: t("Supports local directories, SKILL.md file paths, or glob patterns."),
    emptyError: t("Enter a skill path or matching pattern"),
  },
  prompt: {
    title: t("Add prompt"),
    subtitle: t("Writes to the prompts list in the device's settings.json"),
    fieldLabel: t("Prompt path or matching pattern *"),
    placeholder: "~/.pi/prompts/review.md",
    hint: t("The prompt filename becomes the slash command name. Supports .md files, directories, or glob patterns."),
    emptyError: t("Enter a prompt path or matching pattern"),
  },
  extension: {
    title: t("Add extension"),
    subtitle: t("Writes to the extensions list in the device's settings.json"),
    fieldLabel: t("Extension path or source *"),
    placeholder: t("~/.pi/extensions/my-ext.ts or npm:@scope/pi-ext"),
    hint: t("Extensions have full system permissions. Only add trusted sources."),
    emptyError: t("Enter an extension path or source"),
  },
  package: {
    title: t("Add Pi package"),
    subtitle: t("Writes to the packages list in the device's settings.json"),
    fieldLabel: t("Package source (npm / git / local path)*"),
    placeholder: t("npm:@scope/pi-package or git:https://github.com/..."),
    hint: t("Imports extensions, skills, and prompts from the entire package. Restart pi after saving to install and apply."),
    emptyError: t("Enter a package source (npm: / git: / local path)"),
  },
}

function validateResourceInput(raw: string, emptyError: string): { ok: true; value: string } | { ok: false; error: string } {
  const value = raw.trim()
  if (!value) return { ok: false, error: emptyError }
  if (value.length > 400) return { ok: false, error: t("Path or source is too long (max. 400 characters)") }
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return { ok: false, error: t("Cannot contain newlines or control characters") }
  }
  return { ok: true, value }
}

export interface ExtensionResourceModalProps {
  open: boolean
  kind: ExtensionResourceKind | null
  onClose: () => void
  onAdd: (kind: ExtensionResourceKind, source: string) => Promise<boolean | void> | boolean | void
}

export function ExtensionResourceModal(props: ExtensionResourceModalProps) {
  if (!props.open || !props.kind) return null
  return <ResourceForm key={props.kind} {...props} kind={props.kind} />
}

function ResourceForm({ kind, onClose, onAdd }: ExtensionResourceModalProps & { kind: ExtensionResourceKind }) {
  const closeAfterWrite = useCommittedCallback(onClose)
  const [source, setSource] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const meta = RESOURCE_META[kind]

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    const checked = validateResourceInput(source, meta.emptyError)
    if (!checked.ok) {
      setError(checked.error)
      return
    }
    setSaving(true)
    setError(null)
    try {
      const ok = await onAdd(kind, checked.value)
      if (ok !== false) closeAfterWrite()
    } catch (err: unknown) {
      setError(err instanceof Error && err.message ? err.message : t("Failed to save"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsModal open title={meta.title} subtitle={meta.subtitle} busy={saving} onClose={onClose}>
      <form className="settings-modal-form" noValidate onSubmit={(event) => void submit(event)}>
        <div className="settings-modal-body">
          {error ? (
            <div className="settings-modal-error" role="alert">
              {error}
            </div>
          ) : null}

          <label className="settings-modal-field">
            <span className="settings-modal-label">{meta.fieldLabel}</span>
            <input
              type="text"
              className="settings-modal-input settings-modal-mono"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              placeholder={meta.placeholder}
              disabled={saving}
            />
            <span className="settings-modal-hint">{meta.hint}</span>
          </label>
        </div>

        <div className="settings-modal-foot">
          <span className="settings-modal-spacer" />
          <button type="button" className="settings-modal-btn settings-modal-btn--ghost" disabled={saving} onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="settings-modal-btn settings-modal-btn--primary" disabled={saving}>
            {saving ? t("Saving…") : t("Add")}
          </button>
        </div>
      </form>
    </SettingsModal>
  )
}
