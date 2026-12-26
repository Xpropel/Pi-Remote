import { StrictMode, useLayoutEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import ToolChips from "../vendor/beautifului/ToolChips"
import { StreamText } from "../vendor/beautifului/StreamText"
import { Image } from "../vendor/more/image"
import { FileUpload, FileUploadContent, FileUploadTrigger } from "../vendor/more/file-upload"
import { TitleBar } from "../src/components/kit/chrome/TitleBar"

const history: string[] = []
Object.assign(window, { eventsSeen: history })

function Tools() {
  return <ToolChips steps={[{ icon: "think", label: "Solve", chip: "Steps", mono: false, detailMono: false, detail: [] }]}
    labels={{ header: "Summary" }} diffs={[]}
    onOpenChange={open => history.push("summary " + open)}
    onToggleRow={(label, open) => history.push(label + " " + open)}
  />
}

function Stream() {
  const [text, change] = useState("🌱线索")
  const [name, rename] = useState("before")
  useLayoutEffect(() => {
    history.push("first " + document.getElementById("text")!.textContent)
  }, [text])
  return <>
    <button onClick={() => change("Fresh")}>Replace</button>
    <button onClick={() => rename("after")}>Change handler</button>
    <div id="text"><StreamText text={text} tickMs={100} charsPerTick={1} blurTail={1}
      onProgress={() => history.push("tick " + name)} onDone={() => history.push("done " + name)} /></div>
  </>
}

function Upload() {
  const [disabled, disable] = useState(false)
  return <FileUpload disabled={disabled} multiple={false} onFilesAdded={files => history.push(files.map(f => f.name).join(","))}>
    <button onClick={() => disable(value => !value)}>Toggle</button>
    <FileUploadTrigger>Choose</FileUploadTrigger>
    <FileUploadContent>Drop files</FileUploadContent>
  </FileUpload>
}

const source = '<svg xmlns="http://www.w3.org/2000/svg"/>'
const bytes = new TextEncoder().encode(source)

function Preview() {
  const [kind, change] = useState("both")
  useLayoutEffect(() => {
    const src = document.querySelector("img")?.getAttribute("src")
    history.push("first " + (src?.split(":")[0] ?? kind))
  }, [kind])
  return <>
    <button onClick={() => change("bytes")}>Bytes</button>
    <button onClick={() => change("both")}>Both</button>
    <button onClick={() => change("none")}>Clear</button>
    <Image alt="preview" mediaType="image/svg+xml"
      base64={kind === "both" ? btoa(source) : undefined}
      uint8Array={kind === "none" ? undefined : bytes} />
  </>
}

export function Samples() {
  switch (location.search.slice(1)) {
    case "stream": return <Stream />
    case "upload": return <Upload />
    case "image": return <Preview />
    case "tools": return <Tools />
    default: return <TitleBar variant="chat-pane" title="Session" badge={2} />
  }
}

createRoot(document.getElementById("root")!).render(<StrictMode><Samples /></StrictMode>)
