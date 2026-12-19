// G3 multiselect UI pure functions (design-ask-cards.md §5/§6): dialog_open reducer carries min/maxSelect,
// caps declare dialog.multiselect, and status phrases provide named copy for multiselect.
import test from "node:test"
import assert from "node:assert/strict"
import { dialogsAfterEvent, normalizeDialogCard } from "../ui/src/chat/composer/promptModel.ts"
import { VIEWER_CAPS } from "../ui/src/relay/protocol.ts"
import { dialogStatusPhrase } from "../ui/src/relay/roomStatus.ts"

const MULTI_OPEN = {
  type: "dialog_open",
  dialogId: "dlg-m1",
  kind: "multiselect",
  title: "Which ones?",
  options: ["A", "B", "C"],
  minSelect: 1,
  maxSelect: 2,
  answerable: true,
  timeout: 120000,
  startedAt: 4242,
}

test("G3 UI: multiselect dialog_open reducer keeps options and min/maxSelect", () => {
  const card = normalizeDialogCard(MULTI_OPEN, 9999)
  assert.ok(card)
  assert.equal(card.kind, "multiselect")
  assert.deepEqual(card.options, ["A", "B", "C"])
  assert.equal(card.minSelect, 1)
  assert.equal(card.maxSelect, 2)
  assert.equal(card.answerable, true)
  assert.equal(card.startedAt, 4242, "startedAt uses frame value so all clients share one timer anchor")
})

test("G3 UI: invalid min/maxSelect values are excluded (negative/NaN/string); floats floor down", () => {
  const bad = normalizeDialogCard({ ...MULTI_OPEN, dialogId: "d2", minSelect: -1, maxSelect: "2" }, 1)
  assert.equal(bad.minSelect, undefined)
  assert.equal(bad.maxSelect, undefined)
  const frac = normalizeDialogCard({ ...MULTI_OPEN, dialogId: "d3", minSelect: 0.6, maxSelect: 2.9 }, 1)
  assert.equal(frac.minSelect, 0)
  assert.equal(frac.maxSelect, 2)
})

test("G3 UI: existing dialog kinds are unaffected (select omits min/max fields)", () => {
  const card = normalizeDialogCard({ type: "dialog_open", dialogId: "d4", kind: "select", title: "Pick", options: ["A", "B"], startedAt: 5 }, 1)
  assert.equal(card.kind, "select")
  assert.equal("minSelect" in card, false)
  assert.equal("maxSelect" in card, false)
})

test("G3 UI: dialogsAfterEvent multiselect open->close round trip; replaying same id updates in place", () => {
  let dialogs = dialogsAfterEvent([], MULTI_OPEN, 5000)
  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0].kind, "multiselect")
  dialogs = dialogsAfterEvent(dialogs, { ...MULTI_OPEN, title: "Updated question" }, 6000)
  assert.equal(dialogs.length, 1, "reconnecting replay with same id must not add a duplicate card")
  assert.equal(dialogs[0].title, "Updated question")
  dialogs = dialogsAfterEvent(dialogs, { type: "dialog_close", dialogId: "dlg-m1" }, 7000)
  assert.deepEqual(dialogs, [], "close removes card by id")
})

test("G3 UI: VIEWER_CAPS declares dialog.multiselect (shipped alongside relay gating)", () => {
  assert.ok(VIEWER_CAPS.includes("dialog.multiselect"))
  assert.ok(VIEWER_CAPS.includes("dialog.respond"), "prerequisite dialog.respond cap remains present")
})

test("G3 UI: status phrases provide named copy for multiselect alongside select/confirm", () => {
  assert.equal(dialogStatusPhrase("multiselect"), "Waiting for you to select multiple")
  assert.equal(dialogStatusPhrase("select"), "Waiting for your selection")
  assert.equal(dialogStatusPhrase("confirm"), "Waiting for your confirmation")
})
