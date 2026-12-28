import { StrictMode, useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { PiFollowUpComposer } from "../src/components/pi/composer/PiFollowUpComposer"
import { PiModelMenu } from "../src/components/pi/composer/PiModelMenu"
import { ScheduleCreateForm } from "../src/components/pi/composer/PiQueuePanel"
import { PiLayerProvider } from "../src/components/pi/shared/layers"
import { useQueueEditor } from "../src/pi/containers/useQueueEditor"
import type { RemoteQueueItem } from "../src/relay/remoteQueue"
import type { ScheduleCreateInput } from "../src/relay/schedule"

const attempts: ScheduleCreateInput[] = []
Object.assign(window, { attempts })

export function Composer() {
  const [draft, setDraft] = useState("")
  return <>
    <style>{`
      [data-slot=pi-follow-up-composer] { width: 500px }
      [data-slot=pi-composer-measure] { display: block; width: max-content; white-space: pre; font: 16px monospace }
      textarea { width: 240px }
    `}</style>
    <PiFollowUpComposer variant="desktop" state="S1" draft={draft} onDraftChange={setDraft}
      model={{ name: "Local", thinking: "low" }} voiceSlot={null}
      modelMenu={<PiModelMenu variant="desktop" models={[
        { name: "Local", key: "local", current: true, spec: "32K" },
        { name: "Alternate", key: "alternate", spec: "32K" },
      ]} thinking="low" thinkingLevels={[{ value: "low", label: "Low" }]} />}
    />
  </>
}

export function Schedule() {
  const [saved, setSaved] = useState(false)
  if (saved) return <div>Saved</div>
  const phone = window.matchMedia("(pointer: coarse)").matches
  return <ScheduleCreateForm variant={phone ? "phone" : "desktop"} segment="follow_up" onClose={() => setSaved(true)}
    onCreate={async input => {
      attempts.push(input)
      if (attempts.length === 1) throw new Error("Reply lost")
    }}
  />
}

const writes: string[][] = []
const notices: string[] = []
const frames: string[] = []
const reads: ((text: string) => void)[] = []
Object.assign(window, { writes, notices, editFrames: frames })

function Editor() {
  const [login, signIn] = useState(1)
  const [room, switchRoom] = useState("a")
  const [file, changeFile] = useState("device1")
  const [state, set] = useState("ready")
  const item: RemoteQueueItem = {
    id: "same", text: room + "-original", textHash: room, images: [], segment: "steer", source: "test", at: 1,
    status: state === "sent" ? "injected" : "pending", truncated: state === "short",
  }
  const editor = useQueueEditor({
    settingsSession: { id: String(login), current: () => true },
    draftKey: file, roomId: room, remoteQueue: { rev: 1, items: state === "gone" ? [] : [item] },
    notify(message) { notices.push(message) },
    async queueEdit(id, text, base) {
      writes.push([room, id, text, base ?? ""])
      if (state === "conflict" && (writes.length === 1 || base !== "latest")) throw Object.assign(Error("Changed"), { code: "queue_conflict" })
    },
    queueFetchFullText: () => new Promise(resolve => { reads.push(text => resolve({ text, textHash: "latest" })) }),
  })
  const text = editor.editing?.text ?? "-"
  useLayoutEffect(() => { frames.push([login, room, file, state, text].join("|")) })
  return <>
    <button onClick={() => signIn(x => x + 1)}>Login</button>
    <button onClick={() => switchRoom(room === "a" ? "b" : "a")}>Room</button>
    <button onClick={() => changeFile(file === "device1" ? "device2" : "device1")}>Device</button>
    {["sent", "gone", "ready", "short", "conflict"].map(key => <button key={key} onClick={() => set(key)}>{key}</button>)}
    <button onClick={() => editor.beginEdit("same")}>Edit</button>
    <button onClick={editor.onEditCancel}>Cancel</button>
    <button onClick={editor.onEditSave}>Save</button>
    <button onClick={() => editor.onEditResolve("mine")}>Use mine</button>
    <button onClick={() => editor.onEditResolve("theirs")}>Use latest</button>
    <button onClick={() => reads.shift()?.("fresh")}>Reply</button>
    {editor.editing && <input value={text} onChange={event => editor.onEditChange(event.target.value)} />}
    <output id="phase">{editor.editing?.phase ?? "idle"}</output>
    <output id="conflict">{editor.editing?.conflict ? "conflict" : ""}</output>
  </>
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><PiLayerProvider>{location.search === "?queue" ? <Editor /> : location.search === "?schedule" ? <Schedule /> : <Composer />}</PiLayerProvider></StrictMode>,
)
