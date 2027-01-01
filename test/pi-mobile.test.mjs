import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"

const ROOT = new URL("../", import.meta.url)
const read = (path) => fs.readFile(new URL(path, ROOT), "utf8")

test("P11 mobile framework exports complete (MobileTopBar/MobileListHome/SwipeRow/MobileDrawerNav/LongPressCard/MobileSearchPage/MobileNavSetting/MobileNavShell)", async () => {
  const index = await read("ui/src/pi/mobile/index.ts")
  for (const name of [
    "MobileTopBar",
    "MobileListHome",
    "SwipeRow",
    "MobileDrawerNav",
    "LongPressCard",
    "MobileSearchPage",
    "MobileNavSetting",
    "MobileNavShell",
  ]) {
    assert.equal(index.includes(name), true, `index must export ${name}`)
  }
})

test("mobile framework self-contained: no variant/cursor kit imports and no --cw-*/--claude-*/--codex-* vars", async () => {
  const files = await fs.readdir(new URL("ui/src/pi/mobile/", ROOT))
  for (const file of files) {
    if (!/\.(tsx?|css)$/.test(file)) continue
    const text = await read(`ui/src/pi/mobile/${file}`)
    assert.equal(/from\s+"@\/components\//.test(text), false, `${file} must not import @/components`)
    assert.equal(/--cw-|--claude-|--codex-/.test(text), false, `${file} must not use variant-private vars`)
  }
})

test("mobile CSS key geometry: drawer clamp(288,100vw-68,340), swipe 148, safe bottom 30, topbar 54", async () => {
  const css = await read("ui/src/pi/mobile/mobile.css")
  assert.equal(css.includes("clamp(288px, calc(100vw - 68px), 340px)"), true)
  assert.equal(css.includes("width: 148px"), true)
  assert.equal(css.includes("--pm-safe-bottom: 30px"), true)
  assert.equal(css.includes("height: 54px"), true)
  const types = await read("ui/src/pi/mobile/types.ts")
  assert.equal(types.includes("MOBILE_SWIPE_WIDTH = 148"), true)
  assert.equal(types.includes("MOBILE_SAFE_BOTTOM = 30"), true)
})

test("mobile surface markers: P11-MOB-01 through P11-MOB-11 all selectable", async () => {
  const dir = new URL("ui/src/pi/mobile/", ROOT)
  const files = await fs.readdir(dir)
  let all = ""
  for (const file of files) if (file.endsWith(".tsx")) all += await read(`ui/src/pi/mobile/${file}`)
  for (const id of ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11"]) {
    assert.equal(all.includes(`P11-MOB-${id}`), true, `missing P11-MOB-${id}`)
  }
})

test("P11: folders collapsed by default and group headers omit session count (desktop + mobile)", async () => {
  const desktop = await read("ui/src/pi/containers/CursorUnifiedSidebar.tsx")
  assert.ok(desktop.includes("useSessionSidebar"), "desktop uses the shared folder model")
  const mobile = await read("ui/src/pi/mobile/useMobileSidebarData.ts")
  assert.equal((await read("ui/src/pi/hooks/useSessionSidebar.ts")).includes("scopeState.folders[group.key] !== false"), true)
  const shared = await read("ui/src/pi/sidebar/useSidebarLocal.ts")
  assert.ok(mobile.includes("toggleFolder(groupId, shown?.collapsed)"))
  assert.ok(shared.includes("!(cur.folders[groupId] ?? true)"), "first tap expands and writes false")
  const home = await read("ui/src/pi/mobile/MobileListHome.tsx")
  assert.equal(home.includes("pm-group-count"), false, "group header never shows session count")
})

test("P11 a11y/tokens: mobile.css maps real --sb-* vars; drawer/long-press/search/radio keyboard paths exist", async () => {
  const css = await read("ui/src/pi/mobile/mobile.css")
  for (const token of ["--sb-t1", "--sb-t2", "--sb-t3", "--sb-t4", "--sb-t5", "--sb-pill-bg", "--sb-hover-bg", "--sb-selected-bg", "--sb-run", "--sb-backdrop"]) {
    assert.equal(css.includes(`var(${token}`), true, `must map ${token}`)
  }
  assert.equal(/var\(--sb-(text-|surface|accent[,)])/.test(css), false, "must not reference nonexistent --sb-text-*/--sb-surface/--sb-accent")
  assert.equal(css.includes("--pm-swipe-pin-bg"), true, "light swipe button needs readable token")
  const drawer = await read("ui/src/pi/mobile/MobileDrawerNav.tsx")
  assert.equal(drawer.includes('document.addEventListener("keydown", onKey)'), true)
  assert.equal(drawer.includes('event.key === "Escape"'), true)
  assert.equal(drawer.includes("focusables()[0]?.focus()"), true)
  const card = await read("ui/src/pi/mobile/LongPressCard.tsx")
  assert.equal(card.includes("firstRef.current?.focus()"), true)
  assert.equal(card.includes('event.key === "Escape"'), true)
  const search = await read("ui/src/pi/mobile/MobileSearchPage.tsx")
  assert.equal(search.includes('event.key === "Escape"'), true)
  const setting = await read("ui/src/pi/mobile/MobileNavSetting.tsx")
  assert.equal(setting.includes('event.key === "ArrowDown"'), true)
  assert.equal(setting.includes("tabIndex={checked ? 0 : -1}"), true)
  const shell = await read("ui/src/pi/mobile/MobileNavShell.tsx")
  for (const attr of ['"data-pi-sidebar"', '"data-pi-mobile"', '"data-pi-sidebar-style"', '"data-pi-theme"']) assert.equal(shell.includes(attr), true, `root missing ${attr}`)
})

test("Stack3 fix: drawer session rows answer a touch long-press, not only contextmenu/Shift+F10", async () => {
  const drawer = await read("ui/src/pi/mobile/MobileDrawerNav.tsx")
  for (const needle of [
    "DRAWER_LONG_PRESS_MS = 480",
    "onPointerDown",
    'event.pointerType === "mouse"',
    "DRAWER_LONG_PRESS_SLOP = 10",
    "suppressClickRef",
    "onClickCapture",
    "onContextMenu",
  ]) {
    assert.equal(drawer.includes(needle), true, `drawer row missing touch long-press piece ${needle}`)
  }
  // The list rows keep their own pointer-driven long-press (SwipeRow).
  const swipe = await read("ui/src/pi/mobile/SwipeRow.tsx")
  assert.equal(swipe.includes("LONG_PRESS_MS = 480"), true)
  assert.equal(swipe.includes("onPointerDown"), true)
})

test("S6 r3: phone renders notices inline in chat/new composer dock and bottom-anchored on other pages (no top floating bar)", async () => {
  const phone = await read("ui/src/pi/containers/PhoneApp.tsx")
  assert.equal(phone.split("data-pi-notice-slot").length - 1, 2, "PhoneApp has one inline chat-dock slot and one shared bottom slot for non-composer pages")
  assert.equal(phone.split("<NoticeContainer").length - 1, 2, "chat dock and shared bottom outlet each mount NoticeContainer once")
  assert.equal(phone.includes("notice={"), false, "embedded session page must not mount a top notice prop")
  assert.equal(phone.includes("top: `calc("), false, "PhoneNoticeOutlet must never float at the top beneath the header")
  assert.equal(phone.includes('data-pi-notice-placement="inline-dock"'), true, "chat dock marks inline notice placement")
  assert.equal(phone.includes('data-pi-notice-placement="bottom"'), true, "non-composer outlet marks bottom placement")
  assert.equal(phone.includes('inlineInDock={page === "new" || (page === "chat" && opening == null)}'), true, "bottom outlet skips chat and new pages so only one notice slot is active at a time")
  const shell = phone.slice(phone.indexOf("function PhoneShell"), phone.indexOf("function PhoneNoticeOutlet"))
  assert.ok(shell.indexOf("<PhonePage") > 0 && shell.indexOf("<PhoneNoticeOutlet") > shell.indexOf("<PhonePage"), "outlet follows page")
  assert.match(phone, /page === "settings"\s*\?\s*"pointer-events-none absolute z-\(--cw-pi-z-popover\)/)
  assert.equal(phone.includes('"pointer-events-none absolute z-(--cw-pi-z-raised) flex justify-center"'), true)
  const newSession = await read("ui/src/pi/containers/NewSessionContainer.tsx")
  assert.equal(newSession.includes('data-pi-notice-placement="inline-dock"'), true, "new session mobile dock renders notices inline")
  const hub = await read("ui/src/pi/containers/DeviceHubContainer.tsx")
  const phoneHub = hub.slice(hub.indexOf('if (variant === "phone")'), hub.indexOf("return (\n    <div className=\"pi-hub-surface"))
  assert.equal(phoneHub.includes("notice={"), false, "phone device hub must not pass top notice prop")
  assert.equal(phoneHub.includes("footer={"), true, "phone device hub renders notices in bottom footer")
  // Page transitions skip the notice outlet when locating page root
  const nav = await read("ui/src/pi/hooks/usePiPhoneNav.ts")
  assert.equal(nav.includes('while (el?.hasAttribute("data-pi-notice-slot")) el = el.previousElementSibling'), true)
  // Search page creates no stacking context so outlet stays above it
  const css = await read("ui/src/pi/mobile/mobile.css")
  const searchPage = css.match(/\.pm-search-page \{[^}]*\}/)?.[0] ?? ""
  assert.ok(searchPage.length > 0)
  assert.equal(searchPage.includes("z-index"), false)
})

test("S6 r3: session topbar carries data-pi-topbar and compresses theme padding", async () => {
  const bar = await read("ui/src/pi/mobile/MobileTopBar.tsx")
  assert.equal(bar.includes('data-pi-topbar={variant === "chat" ? "phone-chat" : variant === "page" ? "phone-page" : undefined}'), true)
  assert.equal(bar.includes('variant === "chat" ? "pm-topbar-title pm-topbar-title-chat" : "pm-topbar-title"'), true, "privacy blur applies only to chat title")
  const css = await read("ui/src/pi/mobile/mobile.css")
  assert.equal(css.includes('.pi-mobile .pm-topbar[data-pi-topbar]:not([data-variant="home"]) {'), true)
})

test("S6 r3: drawer mode also exposes search entry and both modes render fullscreen search page", async () => {
  const drawer = await read("ui/src/pi/mobile/MobileDrawerNav.tsx")
  assert.equal(drawer.includes("onSearch?: () => void"), true)
  assert.equal(drawer.includes('aria-label={t("Search")}'), true)
  const shell = await read("ui/src/pi/mobile/MobileNavShell.tsx")
  assert.equal(shell.includes("if (data.search.open) {"), true)
  assert.equal(shell.includes("actions.openSearch()"), true)
})

test("S6 r3: mobile inbox push page layout (54 topbar, two-line rows, 44px touch targets)", async () => {
  const index = await read("ui/src/pi/mobile/index.ts")
  assert.equal(index.includes("MobileInboxPage"), true)
  const page = await read("ui/src/pi/mobile/MobileInboxPage.tsx")
  assert.equal(page.includes('<MobileTopBar variant="page" title={t("Pending")}'), true)
  assert.equal(page.includes("pm-icon-btn pm-inbox-dismiss"), true, "dismiss uses 36px visual / 44px hit-area icon button")
  const css = await read("ui/src/pi/mobile/mobile.css")
  assert.match(css, /\.pm-inbox-btn \{\s*min-height: 44px;/)
  const phone = await read("ui/src/pi/containers/PhoneApp.tsx")
  assert.equal(phone.includes('if (page === "inbox") return <PhoneInboxPage'), true)
  assert.equal(phone.includes("<InboxContainer"), false, "phone no longer embeds desktop inbox")
})

test("S6 r3: at 744px phone layout caps list, inbox, search, and session column to 640px centered", async () => {
  const types = await read("ui/src/pi/mobile/types.ts")
  assert.equal(types.includes("columnMaxW: 640"), true)
  const css = await read("ui/src/pi/mobile/mobile.css")
  assert.equal(css.includes("--pm-column-gutter: max(0px, calc((100% - 640px) / 2));"), true)
  assert.equal(css.includes("padding: 0 var(--pm-column-gutter) calc(var(--pm-inset-bottom) + 24px);"), true, "list scroller")
  assert.match(css, /\.pm-session-host \{[^}]*position: relative;/, "embedded PiPhonePage positions relative to .pm-session-host")
  assert.match(css, /\.pm-session-host \[data-pi-part="transcript"\]\[data-variant="phone"\] \{[^}]*max-width: 640px;/)
})

test("S6 r3: deep-link opening/unavailable guards precede list/session; batch workspace collapse updates all groups", async () => {
  const phone = await read("ui/src/pi/containers/PhoneApp.tsx")
  const opening = phone.indexOf("if (opening && nav) {")
  assert.ok(opening > 0 && opening < phone.indexOf("return <CursorMobileShell"), "otherwise renders the previously open session")
  assert.equal(phone.includes("mobileSide.setGroupsCollapsed("), true)
  const data = await read("ui/src/pi/mobile/useMobileSidebarData.ts")
  const shared = await read("ui/src/pi/sidebar/useSidebarLocal.ts")
  assert.ok(data.includes("setGroupsCollapsed, revealFolder"))
  assert.ok(shared.includes("groupIds.reduce((next, group) => setSidebarFolderCollapsed(next, scope, group, collapsed), s)"))
})

const inboxView = await import("../ui/src/pi/model/inboxView.ts")
const MIN = 60_000
const NOW = Date.UTC(2026, 10, 13, 12, 0, 0)
const ledger = (over) => ({ key: "k", accountId: "default", roomId: "r1", deviceId: "d1", kind: "waiting", subkind: "ask", at: NOW - 3 * MIN, ...over })

test("S6 r4: shared inboxViewOf model defines group order, title fallback, workspace · detail, time, confirm/dismiss", () => {
  const sections = inboxView.inboxViewOf({
    entries: [
      ledger({ key: "turn:r2:1", roomId: "r2", kind: "done", subkind: "turn", at: NOW - 2 * 3600_000 }),
      ledger({ key: "dialog:d9", subkind: "dialog", dialogKind: "confirm", answerable: true, title: "" }),
      ledger({ key: "ask:r3", roomId: "r3", deviceId: "d2" }),
      ledger({ key: "turn:r4:1", roomId: "r4", deviceId: "d2", kind: "error", subkind: "turn", at: 0 }),
    ],
    rooms: [{ id: "r1", cwd: "/w/pi-remote", online: true }],
    sessions: [
      { id: "r1", title: "Fix login", cwd: "/w/pi-remote" },
      { id: "r2", title: "Organize logs", cwd: "D:\\code\\notes\\" },
    ],
    devices: [{ id: "d2", name: "ThinkPad" }],
    now: NOW,
  })
  assert.deepEqual(sections.map((s) => `${s.kind}:${s.label}:${s.rows.length}`), ["waiting:Waiting for your response:2", "error:Something went wrong:1", "done:Completed, unread:1"])
  const [confirm, ask] = sections[0].rows
  assert.deepEqual(
    { title: confirm.title, detail: confirm.detail, timeLabel: confirm.timeLabel, confirm: confirm.confirm, dismissible: confirm.dismissible },
    { title: "Fix login", detail: "pi-remote · Waiting for your confirmation", timeLabel: "3m", confirm: { dialogId: "d9", allowLabel: "Allow", denyLabel: "Deny" }, dismissible: false },
  )
  assert.equal(ask.title, "ThinkPad", "missing from manifest and rooms falls back to device name")
  assert.equal(ask.detail, "Waiting for your response", "missing cwd shows status line only")
  assert.equal(ask.confirm, null, "ask has no payload; tap row to open room")
  const [error] = sections[1].rows
  assert.deepEqual([error.title, error.detail, error.timeLabel, error.dismissible], ["ThinkPad", "Turn errored, not yet viewed", "", true])
  const [done] = sections[2].rows
  assert.deepEqual([done.title, done.detail, done.timeLabel, done.dismissible], ["Organize logs", "notes · Turn completed, not yet viewed", "2h", true])
  assert.equal(done.entry.key, "turn:r2:1")
  assert.deepEqual(inboxView.inboxViewOf({ entries: [], rooms: [], sessions: [], devices: [], now: NOW }), [])
})

test("S6 r4: openInboxEntry switches device when needed and skips redundant room selection", () => {
  const calls = []
  const relay = (selectedDeviceId, roomId) => ({
    selectedDeviceId,
    roomId,
    selectDevice: (id) => calls.push(`device:${id}`),
    selectRoom: (id) => calls.push(`room:${id}`),
  })
  inboxView.openInboxEntry(relay("d1", "r0"), ledger({ deviceId: "d2", roomId: "r5" }))
  inboxView.openInboxEntry(relay("d1", "r5"), ledger({ deviceId: "d1", roomId: "r5" }))
  inboxView.openInboxEntry(relay(null, ""), ledger({ deviceId: "", roomId: "r6" }))
  assert.deepEqual(calls, ["device:d2", "room:r5", "room:r6"])
})

test("S6 r4: desktop InboxContainer and phone inbox share inboxViewOf without duplicating rules", async () => {
  for (const rel of ["ui/src/pi/containers/InboxContainer.tsx", "ui/src/pi/containers/PhoneApp.tsx"]) {
    const src = await read(rel)
    assert.equal(src.includes("inboxViewOf({"), true, rel)
    assert.equal(src.includes("openInboxEntry(relay, row.entry)"), true, rel)
    assert.equal(/dialogKind === "confirm"|inboxDialogIdOf|inboxDetailOf|inboxEntryTitleOf|kind === "waiting" \?/.test(src), false, `${rel} must not reimplement inbox rules`)
  }
  const page = await read("ui/src/pi/mobile/MobileInboxPage.tsx")
  assert.equal(page.includes("{row.confirm.denyLabel}"), true)
  assert.equal(page.includes("{row.confirm.allowLabel}"), true)
})

test("S6 r4: search page enters history stack below overlays and waits for sentinel before pushing session", async () => {
  const nav = await read("ui/src/pi/hooks/usePiPhoneNav.ts")
  assert.equal(nav.includes("phonePageOf({ boot, view: ui.view, pane: ui.pane, phonePage: ui.phonePage, search: null, roomId, opening: opening != null })"), true, "opening search does not drop back to list")
  assert.equal(nav.includes('const layers: NavLayer[] = ui.search != null ? ["search", ...overlays] : overlays'), true)
  assert.equal(nav.includes('} else if (top === "search") act.setSearch(null)'), true)
  assert.equal(nav.includes("useMobileNavigation({ overlayCount: layers.length, closeTopOverlay })"), true)
  assert.equal(nav.includes("if (historyState()?.__piMobileLayer) pushAfterSentinel(targetOf(step))"), true, "wait for a pop even across separate commits")
  assert.equal(nav.includes("if (historyState()?.__piMobileLayer) pushAfterSentinel(to)"), true, "pushed page forward waits on sentinel")
  // Both modes mutate only ui.search and close via actions.closeSearch
  const phone = await read("ui/src/pi/containers/PhoneApp.tsx")
  assert.equal(phone.includes('openSearch: () => act.setSearch(""),'), true)
  assert.equal(phone.includes("closeSearch: () => act.setSearch(null),"), true)
  // Search disables row capping so rows folded under More N remain searchable
  const data = await read("ui/src/pi/hooks/useSessionSidebar.ts")
  assert.match(data, /showAll = searching \|\| !!listHome \|\| archiveView/)
  assert.match(data, /sidebarLimits\(paged \? \{\} : undefined, showAll\)/)
  const { mapSidebarGroups, sidebarLimits } = await import("../ui/src/pi/model/sidebarGroups.ts")
  const devices = [{ id: "pc", name: "Test", projects: ["/work"], online: true }]
  const sessions = Array.from({ length: 206 }, (_, i) => ({
    id: String(i), title: String(i), deviceId: "pc", cwd: "/work", updatedAt: 207 - i, online: true,
  }))
  for (const [grouping, capped] of [["device", 5], ["flat", 200]]) {
    const visible = showAll => mapSidebarGroups(sessions, devices, [], {
      grouping, ...sidebarLimits(undefined, showAll),
    }, (_, source) => source).groups[0].rows
    assert.equal(visible(false).length, capped)
    assert.deepEqual(visible(true), sessions)
  }
  assert.deepEqual(sidebarLimits(undefined, true), { maxRows: Infinity, limit: Infinity })
  assert.deepEqual(sidebarLimits(undefined, false), {})
  assert.deepEqual(sidebarLimits({}, false), { limit: Infinity })
  assert.deepEqual(sidebarLimits({ expanded: true }, false), { maxRows: Infinity, limit: Infinity })
})

test("S6 r4: deep-link opening/unavailable sets page title stand-in instead of previous session", async () => {
  const hooks = await read("ui/src/chat/hooks.ts")
  assert.equal(hooks.includes("export function setPageTitleStandIn(text: string | null)"), true)
  assert.equal(hooks.includes("const standIn = useSyncExternalStore(subscribeTitleStandIn, readTitleStandIn)"), true)
  assert.equal(hooks.includes("? pageTitle({ room: standIn, busy: false, unseenDone: false, linkLost, waiting: waiting > 0 })"), true)
  const nav = await read("ui/src/pi/hooks/usePiPhoneNav.ts")
  assert.equal(nav.includes('const titleStandIn = opening ? (unavailable ? __piT("Session unavailable") : __piT("Opening session…")) : null'), true)
  assert.equal(nav.includes("useEffect(() => () => setPageTitleStandIn(null), [])"), true, "cleared on unmount")
})

const phoneRoute = await import("../ui/src/pi/model/phoneRoute.ts")

test("S6 r5: desktopAddressOf mirrors mobile deep-link format on room switch and corrects stale session URLs", () => {
  const at = (search, pathname = "/", hash = "") => ({ pathname, search, hash })
  const { desktopAddressOf } = phoneRoute
  assert.equal(desktopAddressOf(at("?device=d-mbp&session=r-s1"), "r-s2", "d-mbp", true), "/?device=d-mbp&session=r-s2")
  assert.equal(desktopAddressOf(at("?token=x", "/m", "#top"), "r-s6", "d-studio", true), "/m?token=x&device=d-studio&session=r-s6#top", "preserves other query/hash")
  assert.equal(desktopAddressOf(at("?device=d-mbp&session=r-s0"), "r-s1", undefined, true), "/?session=r-s1", "local mode omits device")
  assert.equal(desktopAddressOf(at("?device=d-mbp&session=r-s1"), "", "d-mbp", true), "/?device=d-mbp", "no room yields list URL")
  assert.equal(desktopAddressOf(at("?device=d-mbp&session=r-s2"), "r-s2", "d-mbp", true), null, "already synced")
  // Initial mount without room switch preserves list URL
  assert.equal(desktopAddressOf(at("?device=d-mbp"), "r-s1", "d-mbp", false), null)
  assert.equal(desktopAddressOf(at(""), "r-s1", "d-mbp", false), null)
  assert.equal(desktopAddressOf(at("?session=r-s4"), "", null, false), null)
  // Initial mount pointing at another session or missing device rewrites to active room
  assert.equal(desktopAddressOf(at("?session=r-s4"), "r-s1", "d-mbp", false), "/?session=r-s1&device=d-mbp")
  assert.equal(desktopAddressOf(at("?session=r-s1"), "r-s1", "d-mbp", false), "/?session=r-s1&device=d-mbp")
})

test("S6 r5: DesktopApp mounts usePiAddressSync (no-op in static mode; replaceState preserves state)", async () => {
  const hook = await read("ui/src/pi/hooks/usePiAddressSync.ts")
  assert.equal(hook.includes("if (isStatic) return"), true)
  assert.match(hook, /JSON\.stringify\(\[deviceId, roomId\]\)/)
  assert.equal(hook.includes("const moved = lastRoomRef.current !== null && lastRoomRef.current !== owner"), true, "initial mount is not a switch")
  assert.equal(hook.includes('if (url != null) window.history.replaceState(window.history.state, "", url)'), true)
  assert.equal(hook.includes("pushState"), false)
  const desktop = await read("ui/src/pi/containers/DesktopApp.tsx")
  assert.equal(desktop.includes('import { usePiAddressSync } from "@/pi/hooks/usePiAddressSync"'), true)
  assert.match(desktop, /const frame = usePiFrame\(\)\r?\n {2}usePiAddressSync\(relay\)\r?\n/)
})

test("S6 r5: switching session on conversation page replaces state in place; drains stale layer sentinels on load", async () => {
  const nav = await read("ui/src/mobile/useMobileNavigation.ts")
  const open = nav.slice(nav.indexOf("const openConversation = useCallback("), nav.indexOf("const goIndex = useCallback("))
  assert.match(open, /if \(saved\.__piMobile === "conversation" && !saved\.__piMobileLayer\) \{\r?\n\s*\/\/[^\n]*\r?\n\s*window\.history\.replaceState\(entry\("conversation"\), "", currentUrl\(next\)\)/)
  assert.equal(open.split("window.history.pushState(").length - 1, 1, "only pushes when entering from list")
  const phone = await read("ui/src/pi/hooks/usePiPhoneNav.ts")
  assert.equal(phone.includes("if (drainRef.current === null && historyState()?.__piMobileLayer && layers.length === 0) {"), true)
  assert.equal(phone.includes("if (historyState()?.__piMobileLayer) window.history.back()"), true, "drains stacked layers one by one")
  assert.equal(phone.includes("later(finish, POP_WAIT_MS)"), true, "still finishes if popstate never arrives")
  assert.equal(phone.includes("if (startedRef.current || drainRef.current === \"draining\") return"), true)
  const onPop = phone.slice(phone.indexOf("const onPop = (event: PopStateEvent) => {"), phone.indexOf("const next = parseMobileRoute(window.location.search)"))
  assert.equal(onPop.includes("if (!startedRef.current) return"), true, "drain popstate is not treated as user back")
})

const sidebarSearch = await import("../ui/src/pi/model/sidebarSearch.ts")

test("S6 r5: shared sidebarSearchSessionsOf matches title/cwd/firstMessage in group order without duplicates", async () => {
  const row = (key, title, cwd) => ({ key, id: key.split("::")[1], title, cwd })
  const groups = [
    { id: "pinned", kind: "pinned", label: "Pinned", sessions: [row("d1::b", "Keyboard jump", "/w/app")] },
    { id: "g1", kind: "workspace", label: "app", cwd: "/w/app", sessions: [row("d1::a", "Login page", "/w/app"), row("d1::b", "Keyboard jump", "/w/app"), row("d1::c", "README", "/w/app")] },
    { id: "g2", kind: "workspace", label: "keyboard-lab", cwd: "/w/keyboard-lab", sessions: [row("d2::d", "Experiment", "/w/keyboard-lab")] },
  ]
  const first = { a: "Fix keyboard dismiss jump", c: "Organize docs" }
  const hits = sidebarSearch.sidebarSearchSessionsOf(groups, " keyboard ", (s) => first[s.id])
  assert.deepEqual(hits, [
    { kind: "session", id: "d1::b", label: "Keyboard jump", detail: "/w/app" },
    { kind: "session", id: "d1::a", label: "Login page", detail: "app" },
    { kind: "session", id: "d2::d", label: "Experiment", detail: "keyboard-lab" },
  ])
  assert.deepEqual(sidebarSearch.sidebarSearchSessionsOf(groups, "KEYBOARD-LAB").map((h) => h.id), ["d2::d"], "directory match is case-insensitive")
  assert.deepEqual(sidebarSearch.sidebarSearchSessionsOf(groups, "  "), [])
  const data = await read("ui/src/pi/hooks/useSessionSidebar.ts")
  assert.equal(data.includes("sidebarSearchSessionsOf(groups, term, row => byKey.get(row.key)?.firstMessage)"), true)
  const page = await read("ui/src/pi/mobile/MobileSearchPage.tsx")
  assert.equal(page.includes('return results.flatMap((result) => (result.kind === "session" ? (byKey.get(result.id) ?? []) : []))'), true, "preserves host ordering")
  assert.equal(page.includes("if (!results) return searchSessions(all, query)"), true)
  assert.equal(page.includes("summary ?? \"\").toLowerCase()"), false, "no longer filters by status summary")
})

test("S6 r5: gallery fixture s6-pending-past-cap reveals waiting/error rows past row 5 and folds remaining 6", async () => {
  const { liveRelayOf } = await import("../ui/src/pi/dev/fixtures/derive.ts")
  const { default: fx } = await import("../ui/src/pi/dev/fixtures/live/s6-pending-past-cap.ts")
  const { sidebarGroups } = await import("../ui/src/pi/model/sidebarGroups.ts")
  const { sidebarDataOf } = await import("../ui/src/pi/model/sidebarSource.ts")
  const r = liveRelayOf(fx)
  // Both shells share sidebarDataOf with inbox ledger (other-room waiting counts only from ledger)
  const base = sidebarDataOf({ devices: r.devices, rooms: r.rooms, sessionsByDevice: r.sessionsByDevice, roomId: r.roomId, dialogs: r.dialogs, uiPrompt: r.uiPrompt, turnEnd: r.turnEnd, roomTurnEnds: r.roomTurnEnds, inbox: r.inbox, selectedDevice: r.selectedDevice })
  const piRemote = sidebarGroups(base.sessions, base.devices, base.attention).groups[0]
  assert.deepEqual(piRemote.rows.map((x) => x.id), ["r-s2", "r-s3", "r-s1", "r-s4", "r-s10", "r-s20", "s12"])
  assert.deepEqual(piRemote.rows.slice(5).map((x) => x.marker), ["waiting", "error"])
  assert.equal(piRemote.more, 6)
  // Without ledger entry (room.waiting only), row 6 is not treated as pending
  const bare = sidebarDataOf({ ...r, inbox: [] })
  assert.deepEqual(sidebarGroups(bare.sessions, bare.devices, bare.attention).groups[0].rows.slice(5).map((x) => x.id), ["s12"])
})

test("S6 r5: mobile shell font size / line height / row density follow Settings > Appearance", async () => {
  const css = await read("ui/src/pi/mobile/mobile.css")
  assert.equal(/font-size:\s*[\d.]+px/.test(css), false, "all font sizes must include --pm-fs")
  assert.equal(/line-height:\s*[\d.]+px/.test(css), false, "all line heights must include --pm-lh")
  assert.equal(css.includes("--pm-fs: var(--pm-host-font-step, 0px);"), true)
  assert.equal(css.includes("--pm-lh: var(--pm-host-lead-step, 0px);"), true)
  assert.equal(css.includes("font-size: calc(15px + var(--pm-fs));"), true)
  assert.match(css, /:root\[data-pi-density="standard"\] \.pi-mobile \{\s*--pm-density: 2px;/)
  assert.match(css, /:root\[data-pi-density="relaxed"\] \.pi-mobile \{\s*--pm-density: 4px;/)
  assert.equal(css.includes("height: calc(60px + var(--pm-density));"), true, "list row")
  assert.equal(css.includes("height: calc(48px + var(--pm-density));"), true, "drawer session row")
  assert.equal(css.includes("min-height: calc(60px + var(--pm-density));"), true, "search / inbox row")
  const phone = await read("ui/src/pi/containers/PhoneApp.tsx")
  assert.equal(phone.includes('"--pm-host-font-step": "calc(var(--cw-text-base, 15px) - 15px)",'), true)
  assert.equal(phone.includes('"--pm-host-lead-step": "calc(var(--cw-leading-tight, 20px) - 20px)",'), true)
  // Baseline matches pi-theme.css phone defaults: 15/20 (small 14/19, large 16/21)
  const theme = await read("ui/src/components/pi/shared/pi-theme.css")
  const px = (selector, name) => {
    const at = theme.indexOf(selector)
    assert.ok(at >= 0, selector)
    return Number(theme.slice(at, theme.indexOf("}", at)).match(new RegExp(`${name}: ([\\d.]+)px;`))[1])
  }
  const phoneBlock = '\n[data-pi-root][data-pi-layout="phone"] {'
  const small = ':root[data-pi-font-size="small"] [data-pi-root][data-pi-layout="phone"] {'
  const large = ':root[data-pi-font-size="large"] [data-pi-root][data-pi-layout="phone"] {'
  assert.deepEqual([px(phoneBlock, "--cw-text-base"), px(phoneBlock, "--cw-leading-tight")], [15, 20])
  assert.deepEqual([px(small, "--cw-text-base"), px(small, "--cw-leading-tight")], [14, 19])
  assert.deepEqual([px(large, "--cw-text-base"), px(large, "--cw-leading-tight")], [16, 21])
})
