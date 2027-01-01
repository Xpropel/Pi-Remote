import type { PiScreenMeta } from "@/pi/dev/registry"

export default [
  {
    id: "background-alerts",
    area: "a",
    title: "Notices & background alerts",
    states: [
      "info (\"\\\"Tidy up pairing steps in README\\\" completed · View\", 5s)",
      "success (4s)",
      "error (persistent)",
      "Deduplicated same key (\"×3\" after title)",
      "Tab title (\"● Fix composer jump… · pi\" running, \"✓ …\" finished in background, \"Disconnected · …\")",
      "favicon (gray PiMark + blue dot = done / red '!' circle = error)",
      "Notification sound (no visual, toggled in Settings)",
    ],
    notes:
      "F10 A05 I01 I02 C09. Returned from background: relay restarted (boot changed), a command with side effects (compact context) has an unknown outcome and is not auto-resent; 2 more notices queued (\"+2\" top-right). On desktop, centered 420px wide 12px below top bar without covering dock; on phone, full width minus 32px with back count \"‹ 4\" for other sessions' attention items. Needs-attention group stays in sidebar. Inferred: notice card styling (no notice card in Cursor frames).",
  },
  {
    id: "boot-loading",
    area: "a",
    title: "Initial loading",
    states: [
      "Snapshot pending after opening a session (centered \"Loading session from MacBook Pro…\" + Spinner, composer editable)",
      "Broken deep link (J08: PiCenteredState \"Session unavailable · Session not found or device offline\" + \"Back to sessions\", 5s rule unchanged)",
      "UI crash (error boundary: white card \"Something went wrong\" + muted reason line + black \"Reload\")",
    ],
    notes:
      "A06. This view = initial connect (LinkView first), devices / rooms empty: sidebar shows only brand row, two entry rows, and static skeleton rows (no shimmer), main area shows centered Spinner; no empty-session card before snapshot confirms (fixes U-12). Inferred: skeleton row styling.",
  },
  {
    id: "device-offline",
    area: "a",
    title: "Device offline",
    states: [
      "Local pi not running (A08: stream top 'This session has ended: pi is not running on the computer' + 'Re-enable'; keeps current session and body)",
      "Offline with no snapshot ('No history available')",
    ],
    notes:
      "C04 A08. Opens r-s8 on offline ThinkPad: reads last snapshot stored by relay (CONVO_OFFLINE from area b), composer still accepts text and queues into outbox (S5); v1.2 (D-02): placeholder 'Draft to queue', status row 'ThinkPad disconnected · will send when online' (tone=warn) + attach command copy field (Windows: deploy\\attach.cmd, matching relay/devices.ts attachCommand). ThinkPad group dimmed in sidebar with '· Disconnected'. Inferred: status row + copy field layout (phone puts copy field on its own 44px row).",
  },
  {
    id: "device-pairing",
    area: "a",
    title: "Devices & pairing",
    states: [
      "Empty admin token (Generate code and Revoke disabled + muted hint \"Admin token required to generate pairing codes or revoke devices\")",
      "Expired pairing code (\"Pairing code expired, generate a new one\")",
      "Paired (blue ✓ \"ThinkPad paired\" + restart pi and attach hint)",
      "Revoke armed (\"Click again to revoke\", explains token is invalidated immediately)",
      "Click \"Replace\" to enter admin token with keyboard open (phone full-height PiDialog = PiSheet keyboardOpen, anchored to visual viewport per §4.3 sheetLayout in pi/model/phoneDock.ts: height ≤ 508 − 47 − 24 = 437, \"Save / Cancel\" pinned above keyboard, 8px bottom padding, content scrolls inside; desktop unaffected)",
      "Relay lacks device.token capability (shows unsupported notice only)",
    ],
    notes:
      "C05 G19. Token saved, valid pairing code (pairings.create: 8-char code formatted as K7Q4-MX2P by formatPairCode, 9:12 remaining), waiting for new device; commands match pairCommands in relay/devices.ts (macOS / Linux: deploy/attach.sh --pair …; Windows: node deploy\\attach.cjs --pair …). Registered devices = MOCK_DEVICES. Desktop PiDialog 560 dimmed, phone full-height sheet. Inferred: full layout (Cursor has no pairing UI).",
  },
  {
    id: "login",
    area: "a",
    title: "Login",
    themes: ["light", "dark"],
    states: [
      "Typing (\"Connect\" enabled)",
      "Invalid token (red text under input: invalid token, cleared saved token from this browser)",
      "Connecting (Spinner inside button + Connecting…)",
      "Returns to this page after signing out",
      "Card shifts below top bar when phone keyboard opens",
    ],
    notes:
      "A01, brand mark. This view = empty form, \"Connect\" disabled (design §9.2: enabled only when trimmed token is non-empty). Inferred: whole login card (no login page in Cursor frames), monochrome PiMark π icon, dark palette.",
  },
  {
    id: "no-devices",
    area: "a",
    title: "No devices yet",
    states: [
      "Devices exist but all offline (dimmed groups in list, main area shows '2 devices disconnected')",
      "Relay does not support device tokens (hides 'Pair new device', shows setup instructions only)",
    ],
    notes:
      "Empty state, C01. room_list.devices = [], rooms empty: sidebar shows only entry rows plus muted 'No devices yet'; main area centers PiMark -> heading -> two-step instructions -> ch4/SuggestionPills (primary 'Pair new device' + outline 'View setup guide'). Phone centers the same block inside the list with stacked full-width pills. Inferred copy and layout (no equivalent empty state in Cursor).",
  },
  {
    id: "reconnecting",
    area: "a",
    title: "Disconnected from server",
    states: [
      "Reconnecting (Spinner + \"Reconnecting…\")",
      "Disconnected 30s+ (\"Disconnected · Reconnect now\")",
      "Recovered (\"Reconnected\" fades out after 1s; outbox flushes in order with cid + dedupeKey)",
      "First connection fails (\"Cannot reach server, retrying in 8s\")",
    ],
    notes:
      "A03 A04 K02 A07 K07. Disconnected waiting for retry #3 in 4s (LinkView waiting); user sent one message while offline into local outbox: muted \"Queued for reconnect\" under user card, tray \"Queued 1 · offline\". List and transcript preserve last state; connection status appears only in the status line under the top bar (matching footer line 2), never in the notice slot. v1.2 (D-02): composer placeholder \"Draft to queue\", reason in status line \"Offline · messages will queue\" (tone=warn); phone shows reason only, desktop appends \" · MacBook Pro · main\"; phone stays a single-line capsule. Inferred: status line and outbox styling.",
  },
  {
    id: "session-info",
    area: "a",
    title: "Session info (title hover card)",
    states: [
      "No branch (get_git_branch returns none: row omitted)",
      "Unreliable window ('Context 61.8k tokens' only, no ring)",
      ">=70% (darker ring and label)",
      ">=90% (red ring)",
      "'Rename' inside phone sheet",
    ],
    notes:
      "B03 B06 K09 E13. Title hover card for r-s1 (320px wide): title -> device -> branch (get_git_branch) -> working directory -> model · thinking level -> context ring 30.9% · 61.8k / 200k -> $3.84 · cache hit 87% (cacheRead / (input + cacheRead)) -> session id -> usage details. Adds device, cost, and session id rows beyond ch2/SessionHoverCard, so composed locally following its geometry. Phone title tap opens a sheet with the same body plus outline 'Rename' / primary 'Usage details'. Inferred: icons and three ring thresholds.",
  },
  {
    id: "session-list",
    area: "a",
    title: "Session list (home)",
    themes: ["light", "dark"],
    states: [
      "rail mode (B02: 48px wide, keeping only New, Search, and a column of leading markers)",
      "Filtered (top chip \"MacBook Pro only ×\", group header shows directory name only)",
      "Over 200 items (muted footer \"Showing most recent 200 sessions\")",
      "Empty after filter",
      "Expand more N (v1.2 M-08: click \"… 7 more\" to expand all 12 rows inline; last row becomes \"Show less\" at 44px height; tracked per group in usePiUiState and cleared when grouping changes; same on phone. piSessionGroups({ expanded: [\"d-mbp:/Users/dev/code/pi-remote\"] }))",
      "Flat / ungrouped (v1.2 D-07: choose \"Flat (recent activity)\" in Display options: Needs-attention stays on top; remaining sessions sorted by updatedAt desc without headers, fold rows, or folder rows, still capped at 200; two-line rows (46 desktop, 64 phone) with \"Device/folder\" on line 2, offline rows dim marker only and show \"ThinkPad/game-tools · offline\"; device filter still applies. PiSidebar grouping=\"flat\" + piSessionGroups({ grouping: \"flat\" }))",
    ],
    notes:
      "C07 C08 C09 C01 B01 B02 J01 J02 J03 K12. All devices merged into one list grouped by Device/folder, up to 5 rows + more per group; Needs-attention on top (waiting / error / device offline / unread done). Desktop selects r-s1 and hovers r-s2 (trailing time turns into …). Main area = b's PiTranscript (CONVO_SHORT) + c's PiComposerDock. Inferred: blue question ring, red dot, 36px group header, no selected row on phone list.",
  },
  {
    id: "session-menu",
    area: "a",
    title: "Session menu",
    states: [
      "Unloaded session (first item \"Enable session\"; \"Fork from message…\" becomes \"Fork session (unloaded)…\")",
      "Disabled items while busy (muted text, hover tooltip explains: pi is busy, wait for turn to finish)",
      "Delete armed (\"Click again to delete\")",
      "Rename dialog (G11: PiDialog input + black \"Save\", non-empty after trim)",
      "Rename input focused with keyboard open (phone PiDialog = PiSheet keyboardOpen, anchored to visual viewport per §4.3 sheetLayout in pi/model/phoneDock.ts: height ≤ 508 − 47 − 24 = 437, \"Save / Cancel\" pinned above keyboard, 8px bottom padding, inner scroll; desktop unaffected)",
      "Delete confirmation (G13: PiDialog destructive confirm; disabled for active session)",
    ],
    notes:
      "C12 B04 G11 G13 J07. Opened for r-s4 \"Tidy up pairing steps in README\": desktop right-click (row stays highlighted, menu opens at cursor, 240px wide); phone long-press -> dimmed list + PiSheet (2-line header, 48px rows, red Delete last, no \"Open in new tab\"). Top bar … opens the same items + \"Copy working directory\" (B04, not captured). Inferred: menu item icons.",
  },
  {
    id: "session-search",
    area: "a",
    title: "Session search",
    states: [
      "No results (\"No matching sessions\" + \"Clear search\")",
      "Body search running (Spinner + \"Searching on MacBook Pro…\")",
      "Body search error (device offline / no running session / timeout / unsupported extension + Retry)",
      "Truncated (\"Scanned 50/120 session files; results may be incomplete\")",
      "Query under 2 chars (title filter only; hides \"Search inside messages\")",
    ],
    notes:
      "C10 C11. Query \"keyboard\": 2 title matches (local filter on title / first message) + 2 content matches after clicking \"Search inside messages\" (search_session_bodies on MacBook Pro across 13 session files). Matched terms are bolded with no background highlight. Inferred: white bordered search input (design specifies borderless MenuSearch with bottom divider, which lacked contrast on the gray sidebar) and 2-line body match rows (title + snippet) with trailing \"N matches\".",
  },
] satisfies PiScreenMeta[]
