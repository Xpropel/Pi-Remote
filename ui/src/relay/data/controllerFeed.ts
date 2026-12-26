import { t } from "../../i18n/index.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import type { CommandChannel, SocketLike } from "../commands.ts"
import { controllerView, EMPTY_CONTROLLERS_STATE, type RemoteControllersState } from "../controllers.ts"
import { isQueryFrame, isResultFrame, isUpdateFrame, type ControllerUpdate } from "./contract.generated.ts"

type Link = { accountId: string; socket: SocketLike; channel: Pick<CommandChannel, "acceptsFrame"> }
type Watch = { id: string; link: Link; timer?: ReturnType<typeof setTimeout>; selfId?: string; revision: number }

const invalid = () => t("Incomplete server response. Please try again.")

/** One live query for all mounted device lists. Updates are local to the
 * subscribers, so a sign-in elsewhere never rerenders the conversation. */
export class ControllerFeed {
  private observers = new Set<() => void>()
  private link?: Link
  private watch?: Watch
  private serial = 0
  private value = EMPTY_CONTROLLERS_STATE

  readonly getSnapshot = () => this.value

  private publish(next: RemoteControllersState) {
    if (next === this.value) return
    this.value = next
    for (const update of this.observers) update()
  }

  connect(link: Link) {
    this.disconnect()
    this.link = link
    if (this.observers.size) this.refresh()
  }

  disconnect() {
    this.stop()
    this.link = undefined
    this.publish(EMPTY_CONTROLLERS_STATE)
  }

  readonly subscribe = (notify: () => void) => {
    this.observers.add(notify)
    if (this.observers.size === 1 && this.link) this.refresh()
    return () => {
      this.observers.delete(notify)
      if (this.observers.size) return
      this.stop()
      this.value = EMPTY_CONTROLLERS_STATE
    }
  }

  readonly refresh = () => {
    const link = this.link
    if (!this.observers.size || this.value.refreshing) return
    if (!link || link.socket.readyState !== 1) return this.fail(t("Connection disconnected"))
    this.stop()
    const id = "controllers-" + ++this.serial
    const frame = { type: "query", id, op: "controllers.watch", params: { ifAccountId: link.accountId } }
    const wire = JSON.stringify(frame)
    if (!isQueryFrame(frame) || !link.channel.acceptsFrame(wire)) return this.fail(t("Request failed"))
    const watch: Watch = { link, id, revision: 0 }
    this.watch = watch
    watch.timer = setTimeout(() => {
      if (this.watch === watch) this.fail(t("Request timed out"))
    }, 10_000)
    this.publish({ ...this.value, refreshing: true, error: undefined })
    if (this.watch !== watch) return
    try { link.socket.send(wire) }
    catch { this.fail(t("Connection disconnected")) }
  }

  private stop() {
    const watch = this.watch
    if (!watch) return
    this.watch = undefined
    clearTimeout(watch.timer)
    const { link, id } = watch
    if (link.socket.readyState !== 1) return
    const wire = JSON.stringify({ type: "cancel", op: "controllers.watch", id })
    try { if (link.channel.acceptsFrame(wire)) link.socket.send(wire) }
    catch { /* Closing a socket also releases its watch. */ }
  }

  private fail(error: string) {
    this.stop()
    this.publish({ ...EMPTY_CONTROLLERS_STATE, error })
  }

  private accept(watch: Watch, data: ControllerUpdate) {
    if (data.accountId !== watch.link.accountId || !watch.selfId) return this.fail(invalid())
    if (data.revision <= watch.revision) return
    const view = controllerView(data, watch.selfId)
    if (!view) return this.fail(invalid())
    watch.revision = data.revision
    this.publish(view)
  }

  receive(socket: SocketLike, frame: Record<string, unknown>) {
    const watch = this.watch
    if (frame.type === "update" && frame.op === "controllers") {
      if (!watch?.selfId || socket !== watch.link.socket) return true
      if (isUpdateFrame(frame) && frame.op === "controllers") this.accept(watch, frame.data)
      else this.fail(invalid())
      return true
    }
    if (frame.type !== "result" || typeof frame.id !== "string" || !frame.id.startsWith("controllers-")) return false
    if (!watch || watch.id !== frame.id || watch.selfId || socket !== watch.link.socket) return true
    clearTimeout(watch.timer)
    if (!isResultFrame(frame) || frame.op !== "controllers.watch") this.fail(invalid())
    else if (!frame.ok) this.fail(localizeServerMessage(frame.error.message))
    else {
      watch.selfId = frame.data.selfId
      this.accept(watch, frame.data)
    }
    return true
  }
}
