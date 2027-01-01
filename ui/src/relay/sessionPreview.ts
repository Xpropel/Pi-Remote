/** Presentation and decryption of a single selected session. The stream
 * owner handles transport IDs, deadlines and cancellation independently. */
import type { SessionPreviewData } from "./data/contract.generated.ts"
import type { PreviewTarget, WatchPreview } from "./data/previewStream.ts"
import type { ServerInfo } from "./protocol.ts"
import { isSealedArchiveSession } from "./relayFrameParsers.ts"
import type { ArchiveSession } from "./sessionArchive.ts"

export type PreviewStatus = { state: "loading" | "unavailable"; code?: string }
export type PreviewSnapshot = PreviewTarget & { server: ServerInfo; status: PreviewStatus }
type Selection = {
  server: ServerInfo
  target: PreviewTarget
  current: () => boolean
  decrypt: (session: ArchiveSession) => Promise<ArchiveSession | null>
  store: (deviceId: string, session: ArchiveSession) => void
}
type Subscription = Selection & {
  revision: number
  status?: PreviewStatus
  stop?: () => void
}

export class SessionPreview {
  private active?: Subscription
  private readonly watch: WatchPreview
  private readonly publish: (view: PreviewSnapshot | null) => void

  constructor(watch: WatchPreview, publish: (view: PreviewSnapshot | null) => void) {
    this.watch = watch
    this.publish = publish
  }

  select(selection: Selection) {
    this.cancel()
    const sub: Subscription = { ...selection, revision: 0 }
    this.active = sub
    this.open(sub)
    return () => { if (this.active === sub) this.cancel() }
  }

  private open(sub: Subscription) {
    if (!sub.current()) return
    sub.stop?.()
    sub.revision++
    this.show(sub, { state: "loading" })
    sub.stop = this.watch(sub.target, data => { void this.receive(sub, data) })
  }

  private cancel() {
    const sub = this.active
    this.active = undefined
    sub?.stop?.()
    if (sub?.status) this.publish(null)
  }

  private show(sub: Subscription, status?: PreviewStatus) {
    if (this.active !== sub || (sub.status?.state === status?.state && sub.status?.code === status?.code)) return
    sub.status = status
    this.publish(status ? { ...sub.target, server: sub.server, status } : null)
  }

  retry(deviceId?: string, sessionId?: string) {
    const sub = this.active
    if (sub?.status?.state === "unavailable" && sub.target.deviceId === deviceId && sub.target.sessionId === sessionId) this.open(sub)
  }

  forget(deviceId: string, sessionIds?: readonly string[]) {
    const sub = this.active
    if (sub && sub.target.deviceId === deviceId && (!sessionIds || sessionIds.includes(sub.target.sessionId))) this.cancel()
  }

  private async receive(sub: Subscription, data: SessionPreviewData) {
    if (this.active !== sub || !sub.current()) return
    const revision = ++sub.revision
    if (data.state !== "ready") {
      this.show(sub, data.state === "loading" ? { state: "loading" } : { state: "unavailable", code: data.code })
      return
    }
    const session: ArchiveSession = "enc" in data.session ? { ...data.session, messages: [] } : data.session
    const active = () => this.active === sub && revision === sub.revision && sub.current()
    try {
      const opened = isSealedArchiveSession(session) ? await sub.decrypt(session) : session
      if (!active()) return
      if (!opened || opened.id !== sub.target.sessionId) {
        this.show(sub, { state: "unavailable", code: "crypto_required" })
        return
      }
      sub.store(sub.target.deviceId, opened)
      this.show(sub)
    } catch {
      if (active()) this.show(sub, { state: "unavailable", code: "server_error" })
    }
  }
}
