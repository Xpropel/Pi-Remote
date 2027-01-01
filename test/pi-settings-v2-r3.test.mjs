// Settings v2 · Round 3 P3 regression fixes:
//   1. External hardware keyboard on phone (Ctrl/Meta+Enter): follows desktop sendKey; bare Enter keeps soft-keyboard newline;
//   2. Immediate privacy attribute sync: settings writes broadcast within the same tab so host stops waiting for 1s poll;
//   3. Check updates: Releases list 200 + [] replaces releases/latest expected 404.
//
// Pure decisions driven directly; React wiring pinned via source assertions (no browser).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const sendKey = await import("../ui/src/pi/headless/composerSendKey.ts")
const settings = await import("../ui/src/pi/settings/model.ts")
const aboutData = await import("../ui/src/pi/settings/pages/aboutData.ts")

const key = (patch = {}) => ({
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...patch,
})

/* ------------------------------------------------------------------ */
/* 1. Phone external hardware keyboard                                */
/* ------------------------------------------------------------------ */

test("P3-1 phone external keyboard: Ctrl/Meta+Enter follows desktop sendKey (enter=newline / ctrl-enter=send)", () => {
  for (const pref of ["enter", "ctrl-enter"]) {
    const d = (patch) => sendKey.decideComposerEnter(key({ mobile: true, ...patch }), pref)
    const modified = pref === "ctrl-enter" ? "send" : "newline"
    assert.equal(d({ ctrlKey: true }), modified, `${pref}: phone Ctrl+Enter`)
    assert.equal(d({ metaKey: true }), modified, `${pref}: phone Cmd/Meta+Enter`)
    assert.equal(d({ ctrlKey: true, shiftKey: true }), "newline", `${pref}: Ctrl+Shift+Enter always inserts newline`)
    assert.equal(d({ metaKey: true, shiftKey: true }), "newline", `${pref}: Cmd+Shift+Enter always inserts newline`)
    assert.equal(d({ ctrlKey: true, altKey: true }), "ignore", `${pref}: Ctrl+Alt+Enter ignored`)
    assert.equal(d({ isComposing: true, ctrlKey: true }), "ignore", `${pref}: composing does not send`)
    assert.equal(d({ keyCode: 229, metaKey: true }), "ignore", `${pref}: Safari IME keyCode 229`)
  }
})

test("P3-1 phone bare Enter / Shift / Alt: soft-keyboard behavior unchanged (native newline, ignores desktop pref)", () => {
  for (const pref of ["enter", "ctrl-enter"]) {
    const d = (patch) => sendKey.decideComposerEnter(key({ mobile: true, ...patch }), pref)
    assert.equal(d({}), "native", `${pref}: unmodified Enter inserts newline`)
    assert.equal(d({ shiftKey: true }), "native", `${pref}: phone Shift+Enter`)
    assert.equal(d({ altKey: true }), "native", `${pref}: phone Alt+Enter`)
    assert.equal(d({ key: "a" }), "ignore")
  }
})

test("P3-1 desktop semantics unaffected: Ctrl/Cmd and Shift/Alt precedence unchanged", () => {
  for (const pref of ["enter", "ctrl-enter"]) {
    const d = (patch) => sendKey.decideComposerEnter(key(patch), pref)
    assert.equal(d({}), pref === "ctrl-enter" ? "newline" : "send")
    assert.equal(d({ ctrlKey: true }), pref === "ctrl-enter" ? "send" : "newline")
    assert.equal(d({ metaKey: true }), pref === "ctrl-enter" ? "send" : "newline")
    assert.equal(d({ ctrlKey: true, shiftKey: true }), "newline")
    assert.equal(d({ ctrlKey: true, altKey: true }), "ignore")
  }
})

test("P3-1 phone composer and empty composer pass mobile flag consistently", () => {
  const mobileWired = [
    ["ui/src/components/pi/composer/PiFollowUpComposer.tsx", /mobile: phone/],
    ["ui/src/components/pi/composer/PiEmptyComposer.tsx", /mobile: phone/],
  ]
  for (const [file, pattern] of mobileWired) {
    assert.match(read(file), pattern, `${file} must pass mobile flag to shared Enter decision`)
  }
  const hook = read("ui/src/pi/headless/useComposerEnter.ts")
  assert.match(hook, /ctrlKey: event\.ctrlKey/)
  assert.match(hook, /metaKey: event\.metaKey/)
  assert.match(hook, /mobile,/)
})

/* ------------------------------------------------------------------ */
/* 2. Immediate privacy attribute sync                                */
/* ------------------------------------------------------------------ */

test("P3-2 settings write broadcasts in same tab: host rereads immediately instead of waiting for 1s poll", () => {
  assert.equal(settings.SETTINGS_PREFS_EVENT, "pi-remote:settings-prefs")
  const context = read("ui/src/pi/settings/useSettingsLocalState.ts")
  // Since R5 writes run synchronously in actions (read latest -> merge patch -> save -> broadcast).
  assert.match(context, /const commit = useCallback\([\s\S]*?editSettingsLocal\(target\(\), change\)[\s\S]*?if \(!result\.ok\)[\s\S]*?setPrefs\(next\)[\s\S]*?window\.dispatchEvent\(new Event\(SETTINGS_PREFS_EVENT\)\)/)
  assert.doesNotMatch(context, /useLayoutEffect\(\(\) => \{[^}]*?\b(?:editSettingsLocal|commit|applyPatch)\(/, "save + broadcast must not wait for layout effect")
  assert.match(context, /window\.addEventListener\("storage", onStorage\)/, "missing cross-tab storage sync")

  const prefsHook = read("ui/src/pi/hooks/usePiSettingsPrefs.ts")
  assert.match(prefsHook, /window\.addEventListener\(SETTINGS_PREFS_EVENT, refresh\)/)
  assert.match(prefsHook, /window\.removeEventListener\(SETTINGS_PREFS_EVENT, refresh\)/)
  assert.match(prefsHook, /const raw = readRaw\(storage\)/, "compares raw string before parsing")

  const root = read("ui/src/pi/headless/root.tsx")
  assert.match(root, /useLayoutEffect\(\(\) => \{[\s\S]*?el\.setAttribute\("data-pi-privacy", "on"\)/)
  assert.match(root, /el\.removeAttribute\("data-pi-privacy"\)/)
  assert.match(root, /data-pi-privacy=\{privacy \? "on" : undefined\}/)
})

/* ------------------------------------------------------------------ */
/* 3. Update check 404 noise reduction                                */
/* ------------------------------------------------------------------ */

test("P3-3 update check uses Releases list API: 200 + [] when no release exists instead of 404 from latest", async () => {
  assert.match(aboutData.GITHUB_RELEASES_API, /\/releases\?per_page=10$/)
  assert.doesNotMatch(aboutData.GITHUB_RELEASES_API, /\/releases\/latest$/)

  const response = (status, payload) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  })

  const none = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(200, []),
  })
  assert.equal(none.status, "none")
  assert.match(none.text, /No releases on GitHub yet/)

  const inaccessible = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(404, { message: "Not Found" }),
  })
  assert.equal(inaccessible.status, "error")
  assert.doesNotMatch(inaccessible.text, /No releases on GitHub yet/, "404 must not assert that no releases exist")
  assert.match(inaccessible.text, /may not be public|may not have any releases/)
})
