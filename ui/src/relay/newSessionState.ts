/** Selection and launch state shared across the phone and desktop views.
 * Draft text has its own persistence and subscription in drafts.ts. */
type ChosenNewModel = { provider: string; modelId: string; name: string; thinkingLevels?: string[] }

/** phase existing: a session already runs in this folder (already_running), roomId = that room.
 *  knownRoomIds (F3): every room id that existed when the start was issued.
 *  The start phase may only treat a room change as "the new room is ready"
 *  when the room is NOT in this set -- a switch to a pre-existing room is
 *  the already-running room, never a freshly created one. */
export type Starting = {
  deviceId: string
  cwd: string
  text: string
  prevRoomId: string
  askOnly: boolean
  at: number
  phase: "select" | "start" | "send" | "existing"
  launchId?: string
  tmuxSession?: string
  confirmed?: boolean
  roomId?: string
  knownRoomIds: readonly string[]
  model?: ChosenNewModel | null
  defaultModel?: ChosenNewModel | null
  thinking?: string | null
}

export type NewState = {
  deviceId: string | null
  folder: string | null
  model: ChosenNewModel | null
  thinking: string | null
  starting: Starting | null
  error: string | null
  browsing: boolean
  auto: { deviceId: string; folder: string | null } | null
}

const empty: NewState = {
  deviceId: null, folder: null, model: null, thinking: null,
  starting: null, error: null, browsing: false, auto: null,
}

// Keep selection across component refreshes without persisting pending sends.
type Selection = Pick<NewState, "deviceId" | "folder" | "model" | "thinking">
const restored = import.meta.hot?.data.newSession as Selection | undefined
let store: NewState = { ...empty, ...restored }
const listeners = new Set<() => void>()

export function subscribeNewSession(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function newSessionSnapshot() {
  return store
}

export function updateNewSession(patch: Partial<NewState>) {
  if ((Object.keys(patch) as (keyof NewState)[]).every(key => patch[key] === store[key])) return
  store = { ...store, ...patch }
  if (import.meta.hot) {
    const { deviceId, folder, model, thinking } = store
    import.meta.hot.data.newSession = { deviceId, folder, model, thinking }
  }
  for (const listener of [...listeners]) listener()
}

/** Clear the launch, including any prompt, on a change of draft owner. */
export function clearNewSessionState() {
  updateNewSession(empty)
}

/** Sidebar group “+” chooses a folder without replacing the user's draft.
 * Never publish another computer’s model alongside the new device. */
export function presetNewSession(deviceId: string, folder: string) {
  if (store.starting) return
  updateNewSession({
    deviceId, folder, error: null, browsing: false, auto: null,
    ...(store.deviceId !== deviceId && { model: null, thinking: null }),
  })
}

export function resetNewSessionSelection() {
  if (!store.starting) clearNewSessionState()
}

let activeView: symbol | null = null

/** Switching layouts replaces the view in the same commit. Release only
 * after a true departure, preserving the draft for the next visit. */
export function attachNewSessionView(cancel: (deviceId: string) => void) {
  const view = Symbol()
  activeView = view
  return () => {
    queueMicrotask(() => {
      if (activeView !== view) return
      activeView = null
      if (store.starting) cancel(store.starting.deviceId)
      clearNewSessionState()
    })
  }
}
