/**
 * Edit records for session r-s1 and numbers derived from them: inline diff cards, changes view,
 * tray "Changes +N −M", and git diff --stat output are all computed from here.
 */
import {
  CONVERSATION_PATCH,
  CONVERSATION_PATH,
  KEYBOARD_TEST_CONTENT,
  KEYBOARD_TEST_PATH,
  VIEWPORT_PATH,
  VIEWPORT_V0,
  VIEWPORT_V1,
  VIEWPORT_V2,
} from "@/pi/dev/fixtures/gallery/bFiles"
import { contentToRows, hunksToRows, parsePatch, unifiedPatch } from "@/components/pi/conversation/patch"
import type { DiffRow } from "@/components/kit"
import type { PiEditRecord } from "@/components/pi/shared/types"

/** First edit (earlier turn): add focused check */
export const EDIT_VIEWPORT_1 = unifiedPatch(VIEWPORT_PATH, VIEWPORT_V0, VIEWPORT_V1)
/** Second edit (CONVO_DONE turn): split collapse check into two steps */
export const EDIT_VIEWPORT_2 = unifiedPatch(VIEWPORT_PATH, VIEWPORT_V1, VIEWPORT_V2)

/** Edit / write records in this session (in chronological order) */
export const EDIT_RECORDS: PiEditRecord[] = [
  { toolCallId: "toolu_01W3n8", tool: "write", path: KEYBOARD_TEST_PATH, patch: "" },
  { toolCallId: "toolu_01Kp2q", tool: "edit", path: VIEWPORT_PATH, patch: EDIT_VIEWPORT_1 },
  { toolCallId: "toolu_01Rz7c", tool: "edit", path: CONVERSATION_PATH, patch: CONVERSATION_PATCH },
  { toolCallId: "toolu_01Hd5v", tool: "edit", path: VIEWPORT_PATH, patch: EDIT_VIEWPORT_2 },
]

export interface ChangedFile {
  path: string
  added: number
  removed: number
  isNew: boolean
  /** Number of edits made in this session */
  edits: number
  /** Unified diff in the changes view (including "N unchanged lines" fold rows) */
  rows: DiffRow[]
}

/** File rows for the changes view (sorted by path; multiple edits to the same file are merged, unlike git: only considers this session's edits) */
export const CHANGED_FILES: ChangedFile[] = (() => {
  const viewport = parsePatch(unifiedPatch(VIEWPORT_PATH, VIEWPORT_V0, VIEWPORT_V2))
  const conversation = parsePatch(CONVERSATION_PATCH)
  const testRows = contentToRows(KEYBOARD_TEST_CONTENT)
  const files: ChangedFile[] = [
    {
      path: VIEWPORT_PATH,
      added: viewport.added,
      removed: viewport.removed,
      isNew: false,
      edits: EDIT_RECORDS.filter((r) => r.path === VIEWPORT_PATH).length,
      rows: hunksToRows(viewport.hunks, undefined, VIEWPORT_V2.length),
    },
    {
      path: CONVERSATION_PATH,
      added: conversation.added,
      removed: conversation.removed,
      isNew: false,
      edits: 1,
      rows: hunksToRows(conversation.hunks),
    },
    { path: KEYBOARD_TEST_PATH, added: testRows.length, removed: 0, isNew: true, edits: 1, rows: testRows },
  ]
  return files
})()

export const CHANGES_TOTAL = CHANGED_FILES.reduce(
  (acc, f) => ({ added: acc.added + f.added, removed: acc.removed + f.removed }),
  { added: 0, removed: 0 },
)

/** Output of `git diff --stat` (same source as the numbers above; workspace was clean when the session started) */
export const GIT_DIFF_STAT = (() => {
  const sorted = [...CHANGED_FILES].sort((a, b) => a.path.localeCompare(b.path))
  const w = Math.max(...sorted.map((f) => f.path.length))
  const nw = Math.max(...sorted.map((f) => String(f.added + f.removed).length))
  const lines = sorted.map(
    (f) => ` ${f.path.padEnd(w)} | ${String(f.added + f.removed).padStart(nw)} ${"+".repeat(f.added)}${"-".repeat(f.removed)}`,
  )
  lines.push(
    ` ${sorted.length} files changed, ${CHANGES_TOTAL.added} insertions(+), ${CHANGES_TOTAL.removed} deletions(-)`,
  )
  return lines.join("\n")
})()

/** Content returned by read (v1; line numbers are added by the tool if needed; raw text here) */
export const VIEWPORT_V1_TEXT = VIEWPORT_V1.join("\n") + "\n"
export const VIEWPORT_V2_TEXT = VIEWPORT_V2.join("\n") + "\n"
