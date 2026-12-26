import type { CatalogModel, ModelEdit, ModelSpec, ProviderInfo } from "../../../relay/data/contract.generated.ts"
import type { CatalogEdit } from "../../../relay/data/computerModels.ts"
import type { FetchedProviderModel, ModelConfigModel, ModelConfigProvider, UpsertModelPayload, UpsertProviderPayload } from "../ConfigModals.tsx"
import { deviceErrorText, errorCode } from "../../../relay/devices.ts"
import { t } from "../../../i18n/index.ts"

/** Model pages exchange only editable fields. Empty user input clears a
 * value. An omitted field (including a hidden URL) must stay untouched. */
export function providerEdit(input: UpsertProviderPayload): CatalogEdit {
  const patch = {
    ...(input.name !== undefined && { name: input.name || null }),
    ...(input.api !== undefined && { api: input.api || null }),
    ...(input.baseUrl !== undefined && { baseUrl: input.baseUrl || null }),
    ...(input.authHeader !== undefined && { authHeader: input.authHeader }),
  }
  return { kind: "provider.save", patch, credential: input.apiKey
    ? { action: "replace", secret: input.apiKey } : input.clearApiKey ? { action: "clear" } : { action: "keep" } }
}

export function modelEdit({ originalId, model }: UpsertModelPayload): CatalogEdit {
  const { id, name, api, baseUrl, input, reasoning, contextWindow, maxTokens } = model
  const patch: ModelEdit = {
    id,
    ...(name !== undefined && { name: name || null }),
    ...(api !== undefined && { api: api || null }),
    ...(baseUrl !== undefined && { baseUrl: baseUrl || null }),
    ...(input !== undefined && { input: input.includes("image") ? ["text", "image"] : ["text"] }),
    ...(reasoning !== undefined && { reasoning }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(maxTokens !== undefined && { maxTokens }),
  }
  return { kind: "model.save", ...(originalId && { originalId }), model: patch }
}

export function providerForm(provider: ProviderInfo): ModelConfigProvider {
  const { id, name, baseUrl, api, authHeader, inModelsJson, inAuthJson, keySource, baseUrlHidden } = provider
  return {
    id, name, baseUrl, api, authHeader, inModelsJson, inAuthJson, baseUrlHidden,
    hasApiKey: keySource === "models" || keySource === "auth",
    managedSignIn: keySource !== "none" && keySource !== "models" && keySource !== "auth",
    apiKeySource: keySourceLabel(keySource), models: [],
  }
}

export function modelForm(model: CatalogModel): ModelConfigModel {
  const { id, name, api, baseUrl, baseUrlHidden, input, reasoning, contextWindow, maxTokens } = model
  return { id, name, api, baseUrl, baseUrlHidden, input, reasoning, contextWindow, maxTokens }
}

export function importedModels(source: ModelsDataForImport, rows: FetchedProviderModel[]): ModelSpec[] {
  const byId = new Map(source.models.map(row => [row.id, row]))
  return rows.map(row => {
    const saved = byId.get(row.id)
    if (!saved) throw new Error(t("The model catalog changed. Refresh before continuing."))
    return saved
  })
}
type ModelsDataForImport = { models: ModelSpec[] }

export function keySourceLabel(source: ProviderInfo["keySource"]): string {
  switch (source) {
    case "models": return "models.json"
    case "auth": return "auth.json"
    case "oauth": return "OAuth"
    case "env": return t("Environment variable")
    case "command": return t("Local command")
    case "none": return t("No key configured")
    default: return t("Managed on the computer")
  }
}

export function modelError(error: unknown): string {
  switch (errorCode(error)) {
    case "credential_locked": return t("This credential is managed on the computer. Review it there before changing the endpoint.")
    case "model_in_use": return t("Choose a different default model before deleting this one.")
    case "revision_conflict":
    case "stale_cursor": return t("The model catalog changed. Refresh before continuing.")
    case "crypto_required":
    case "key_mismatch": return t("A matching content key is required to replace an API key.")
    case "result_unknown":
    case "already_applied": return t("Check the refreshed catalog before trying again. The computer may have already saved this change.")
    default: return deviceErrorText(error)
  }
}
