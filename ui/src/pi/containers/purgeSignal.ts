/**
 * Container-level decision for deleted-session signal (relay.purgedRoom) (UI low-risk: delayed handling falsely opens new-session page).
 *
 * useRelay emits a one-shot signal; PiAppBody effect waits until roomId actually clears before navigating to new-session page.
 * Previously checked only "dedupe signal at + wait while roomId non-empty": if the user navigated to another
 * session / new page / settings while waiting, the signal stayed pending; once roomId later became empty again
 * (e.g. leaving that session), the stale signal still hijacked navigation to the new-session page.
 *
 * Extracted here as a pure function:
 *  - idle: no new signal;
 *  - consume: signal expired (user left session view or opened another session) → mark seen, do not navigate;
 *  - wait: roomId still points to the deleted room → wait for clearRoom to land;
 *  - navigate: matches one-shot intent → go to new-session page.
 *
 * Pure function, loadable directly with node --test.
 */
export type PurgeSignal = { id: string; at: number }

export type PurgeSignalDecision = "idle" | "consume" | "wait" | "navigate"

export type PurgeSignalInput = {
  purge: PurgeSignal | null
  /** Signal timestamp already processed (PiAppBody ref) */
  handledAt: number
  /** relay.roomId: currently open session; empty string = none */
  roomId: string
  /** ui.view: session / new / settings */
  view: string
}

export function purgeSignalDecision(input: PurgeSignalInput): PurgeSignalDecision {
  const { purge, handledAt, roomId, view } = input
  if (!purge || purge.at === handledAt) return "idle"
  // User already left session view (settings / new page / other phone page): do not hijack later
  if (view !== "session") return "consume"
  // Another session is already open (not the deleted one): user navigated away, signal expired
  if (roomId && roomId !== purge.id) return "consume"
  // roomId is still the deleted room: wait for the effect after clearRoom clears roomId
  if (roomId === purge.id) return "wait"
  return "navigate"
}
