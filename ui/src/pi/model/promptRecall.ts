/**
 * Desktop composer ↑ / ↓ prompt history (design K04 "wire to product composer", PLAN §7.3 composer-keyboard row; P5 round 2, review P5-R1-2).
 *
 * Matches legacy UI ComposerBody in style/faces.tsx: history, paging, and "when to intercept arrow keys" are pure functions in chat/promptHistory.ts
 * (promptHistoryFromItems / recallPrompt / shouldRecallOlder / shouldRecallNewer); this file wraps the "browsing" state into a small state machine
 * shared by ComposerContainer and node tests:
 *  - ↑ starts from the draft prior to entering history and steps older; ↓ steps newer, past the newest back to original draft;
 *  - Does not intercept when caret is not on first / last line (arrows move caret normally in multiline drafts); single-line always intercepts while browsing;
 *  - Any external draft change (user typing, slash command / fork fill) exits browsing; container resets on session change or history change (new send).
 * Desktop only: mobile omits callback (design K04 specifies "PiFollowUpComposer desktop ↑ / ↓").
 * Loaded directly by node --test: relative imports carry .ts extension.
 */
import { promptHistoryFromItems, recallPrompt, shouldRecallNewer, shouldRecallOlder } from "../../chat/promptHistory.ts"

export interface PromptRecall {
  /** -1 = not browsing; 0 = newest */
  index: number
  /** Draft saved before entering history (restored when stepping back to -1) */
  savedDraft: string | null
  /** Text filled into composer while browsing: any divergence exits browsing */
  shown: string | null
}

export const PROMPT_RECALL_IDLE: PromptRecall = { index: -1, savedDraft: null, shown: null }

/** Single arrow key press: direction + current composer value and selection */
export interface PromptRecallKey {
  direction: "older" | "newer"
  value: string
  selectionStart: number | null
  selectionEnd: number | null
}

/**
 * On ↑ / ↓: returns new state and text to fill when stepping succeeds; returns null when it shouldn't intercept (caret not on first/last line, no history, at boundary),
 * letting the key move the caret normally. items = relay.transcript.items (uses user-kind bodies only).
 */
export function promptRecallStep(state: PromptRecall, items: unknown, key: PromptRecallKey): { state: PromptRecall; text: string } | null {
  const browsing = state.index >= 0
  const allow =
    key.direction === "older"
      ? shouldRecallOlder(browsing, key.value, key.selectionStart, key.selectionEnd)
      : shouldRecallNewer(browsing, key.value, key.selectionStart, key.selectionEnd)
  if (!allow) return null
  const next = recallPrompt(promptHistoryFromItems(items), state.index, state.savedDraft, key.value, key.direction)
  if (!next) return null
  if (next.index < 0) return { state: PROMPT_RECALL_IDLE, text: next.text }
  return { state: { index: next.index, savedDraft: next.savedDraft, shown: next.text }, text: next.text }
}

/** Draft changed: keep browsing if it still matches what we filled, else exit (do not restore draft: user's edited text is the new draft) */
export function promptRecallAfterDraft(state: PromptRecall, draft: string): PromptRecall {
  if (state.index < 0 || draft === state.shown) return state
  return PROMPT_RECALL_IDLE
}

/** History fingerprint (changes only when content changes): after sending a new message, index meanings shift so container exits browsing; assistant streaming does not affect it */
export function promptHistoryKey(items: unknown): string {
  return promptHistoryFromItems(items).join("\u0001")
}
