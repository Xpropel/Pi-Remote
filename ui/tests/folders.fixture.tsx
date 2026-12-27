import { useState } from "react"
import { useFolderProbe, useMissingFolders } from "../src/pi/model/folderExistence"
import { folderForDevice } from "../src/pi/model/newSession"

const requests: string[] = []
const pending = new Map<string, (error?: string) => void>()
const listDirs = (id: string, path: string) => new Promise<void>((resolve, reject) => {
  const name = id + ":" + path + ":" + requests.length
  requests.push(name)
  pending.set(name, code => {
    pending.delete(name)
    if (code) reject({ code })
    else resolve()
  })
})
Object.assign(window, { folderQueries: requests, replyFolder: (n: number, error?: string) => pending.get(requests[n])!(error) })

const device = {
  id: "pc", online: true, accountId: "private", platform: "linux",
  projects: ["/home/one", "/home/two"], features: ["fs.browse"], browseRoots: ["/home"],
}

function Picker({ id, login, active }: { id: string; login: number; active: boolean }) {
  const relay = { relayUrl: "ws://localhost:7002", listDirs, settingsSession: { id: String(login) } }
  const missing = useMissingFolders(relay, device)
  const selected = folderForDevice(device, null, missing)
  useFolderProbe(relay, device, active ? selected : null)
  return <output id={id}>{selected}-{missing.size}</output>
}

export function Folders() {
  const [login, signIn] = useState(1)
  const [open, show] = useState(true)
  return <>
    <button onClick={() => signIn(n => n + 1)}>New login</button>
    <button onClick={() => show(false)}>Close</button>
    {open && <>
      <Picker id="chosen" login={login} active />
      <Picker id="mirror" login={login} active={false} />
    </>}
  </>
}
