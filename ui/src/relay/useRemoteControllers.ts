import { useSyncExternalStore } from "react"
import { EMPTY_CONTROLLERS_STATE } from "./controllers.ts"
import type { ControllerFeed } from "./data/controllerFeed.ts"

const offline = () => EMPTY_CONTROLLERS_STATE
const noop = () => () => {}

/** Subscribe only while the Devices UI is mounted. */
export function useRemoteControllers(relay: { authed: boolean; controllerFeed?: ControllerFeed }) {
  const feed = relay.authed ? relay.controllerFeed : undefined
  const state = useSyncExternalStore(feed?.subscribe ?? noop, feed?.getSnapshot ?? offline, offline)
  return { state, refresh: feed?.refresh }
}
