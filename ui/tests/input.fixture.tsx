import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { PiFollowUpComposer } from "../src/components/pi/composer/PiFollowUpComposer"
import { PiModelMenu } from "../src/components/pi/composer/PiModelMenu"
import { ScheduleCreateForm } from "../src/components/pi/composer/PiQueuePanel"
import { PiLayerProvider } from "../src/components/pi/shared/layers"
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
  return <ScheduleCreateForm variant="desktop" segment="follow_up" onClose={() => setSaved(true)}
    onCreate={async input => {
      attempts.push(input)
      if (attempts.length === 1) throw new Error("Reply lost")
    }}
  />
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><PiLayerProvider>{location.search === "?schedule" ? <Schedule /> : <Composer />}</PiLayerProvider></StrictMode>,
)
