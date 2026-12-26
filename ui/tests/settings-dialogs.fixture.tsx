import { useState } from "react"
import { ModelConfigModal, ProviderConfigModal, ProviderModelsFetchModal } from "../src/pi/settings/ConfigModals"
import { ExtensionResourceModal } from "../src/pi/settings/ExtensionResourceModal"

export function Configuration({ kind }: { kind: string }) {
  const [version, refresh] = useState(0)
  const [open, show] = useState(true)
  const [sealed, setSealed] = useState(true)
  const [id, choose] = useState("alpha")
  const [count, setCount] = useState(3)
  const [source, setSource] = useState("")
  const [useExisting, setExisting] = useState(false)
  const onClose = () => show(false)
  const save = async () => new Promise<void>(resolve => {
    Reflect.set(window, "finishSave", resolve)
  })
  return <>
    <div id="controls">
      <button onClick={() => refresh(n => n + 1)}>Refresh</button>
      <button onClick={() => choose("beta")}>Change target</button>
      <button onClick={() => setSealed(v => !v)}>Toggle encryption</button>
      <button onClick={() => setExisting(true)}>Replace existing IDs</button>
      <button onClick={() => setCount(14)}>Show more</button>
      <button onClick={() => show(true)}>Reopen</button>
      <output id="version">{version}</output>
      <output id="source">{source}</output>
    </div>
    {kind === "provider" && <ProviderConfigModal open={open} initialProvider={{
      id, name: id + " initial", inAuthJson: false, inModelsJson: true, hasApiKey: false, models: [],
    }} canSeal={sealed} onClose={onClose} onSave={payload => {
      setSource(payload.apiKey ? "credential included" : "name only")
      return save()
    }} />}
    {kind === "model" && <ModelConfigModal open={open} providerId={id}
      initialModel={{ id: "shared", name: id + " initial", reasoning: true, input: ["text", "image"],
        maxTokens: 32000, contextWindow: 128000 }} onSave={save} onClose={onClose} />}
    {kind === "discovery" && <ProviderModelsFetchModal open={open} providerLabel={id}
      onImport={async rows => setSource(rows.map(row => row.id).join(","))}
      result={{
        provider: id, protocol: "openai-completions", endpoint: "https://models.invalid",
        existingIds: useExisting ? ["m-1", "m-2"] : ["m-1"], truncated: false, totalFound: count,
        models: Array.from({ length: count }, (_, n) => ({ id: "m-" + (n + 1) })),
      }} onClose={onClose} />}
    {kind === "resource" && <ExtensionResourceModal open={open}
      kind={id === "alpha" ? "extension" : "skill"} onClose={onClose} onAdd={save} />}
  </>
}
