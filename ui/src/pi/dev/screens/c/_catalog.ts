import type { PiScreenMeta } from "@/pi/dev/registry"

export default [
  {
    id: "attach-menu",
    area: "c",
    title: "+ menu",
    states: [
      "When keyboard is open (switches to popover above input)",
      "Image rejected (warning \"This image couldn't fit under 128 KB\", deduped count)",
      "Desktop drop overlay (\"Release to add image\")",
      "Unloaded session (\"Commands…\" disabled)",
    ],
    notes:
      "E05 E06 E07. Menu items: Image… (png / jpeg / gif / webp, max 5), Text file… (UTF-8 up to 64 KB, inserted into input) — Commands…, Usage & cost — @ mention footnote (replaces the old \"@ mentions unsupported\" error footer). Desktop opens above + at 280px wide; phone uses bottom PiSheet with 52px rows when keyboard is closed.",
  },
  {
    id: "command-palette",
    area: "c",
    title: "Command palette",
    states: [
      "With query (adds \"Suggestions\" group: \"New session: \\\"…\\\"\")",
      "No results",
      "Offline (command rows disabled with muted reason)",
      "↑↓ moves selected row",
    ],
    notes:
      "G01 G07 B14. Opened with ⌘K (no longer focuses search). Layout mirrors ch1/ActionsPalette (680px wide, 120px from top, radius 16, --cw-palette-bg, scope pill), composed with Pi's \"Commands / Sessions\" groups; trailing keycaps reuse ch1/KeycapGroup with only browser-triggerable bindings (New session is ⇧⌘O, not ⌘N). Sessions group = 4 most recent (status marker + muted group name). Phone: full-height PiSheet, no keycaps or shortcut rows.",
  },
  {
    id: "composer-keyboard",
    area: "c",
    title: "Composer · Keyboard open",
    themes: ["light", "dark"],
    keyboard: true,
    states: [
      "S0 idle & empty (muted ↑, disabled)",
      "S2 sending (↑ briefly disabled; shows \"Sending…\" below box if ack > 200ms)",
      "S5 offline / device offline (placeholder \"Draft to queue\", reason in status line, sends to outbox)",
      "S7 revoked or read-only (whole input disabled, placeholder \"Input disabled\", reason in status line)",
      "Reason while keyboard is open (status line collapses; reason moves to top row of the 2-layer composer: 13px, --cw-pi-text-secondary, single-line truncate above mention chips; returns to status line on dismiss)",
      "Over length limit (red \"Too long, max 100,000 characters\" below box)",
      "Scrolls internally after reaching 132px cap",
      "Context ≥70% warning ring (shown at right end of status line only when keyboard is closed)",
      "Desktop ↑ / ↓ prompt history (K04)",
    ],
    notes:
      "E01 E02 E06 E15 J06 K04. S1: 2-line draft + 1 @ mention chip + 1 pending image (jpeg 96 KB). Phone keyboard open: 2-layer composer sits 8px above keyboard placeholder; tray, status line, and Home indicator collapse; transcript stays pinned to bottom; input font is 16px (prevents iOS zoom), Enter inserts newline, black circle sends. 336px keyboard height is estimated and unverified on hardware. 20px layered radius inferred.",
  },
  {
    id: "dialog-usage",
    area: "c",
    title: "Usage & cost (dialog family representative)",
    states: [
      "Loading",
      "Load failed ('Failed to load · Retry')",
      "Unreliable window (token count only, no ring)",
      "Compact (G04: optional summary instructions + primary 'Compact' -> 'Compacting...' -> before/after tokens)",
      "Fork (G08: user message list, cold fork confirmation)",
      "Clone (G09)",
      "Session tree (G10: jump mode, filter, search, indented nodes, bold active leaf)",
      "Export (G12: text preview + copy / download .txt, <=512KB)",
      "Host settings (G14: JSON, sensitive keys masked ***)",
      "System prompt (G15: full text + char count + truncation badge)",
      "Tools (G16: checkbox rows + Save)",
      "Session state (G17: key-value rows)",
      "Inspect host info (G18: category tabs + JSON)",
      "Command failed (dialog stays open, red line above buttons e.g. 'Compaction failed: pi is busy'; button re-enabled)",
    ],
    notes:
      "G05 G06 (/stats + /usage merged into one dialog). Data: get_session_stats (totalMessages 48 = you 8 + pi 20 + tool results 20; 20 tool calls — adjusted from design draft's 12/36/63 which couldn't sum to 48) + r-s1 usage_state (MOCK_USAGE: cost $3.84, context 61.8k / 200k = 30.9%, cache hit = cacheRead / (input + cacheRead) = 87%, two model rows). No green progress bar. Desktop PiDialog 480px centered with scrim; phone PiDialog becomes full-height PiSheet. Outline 'Refresh' button is custom-composed (kit Button only has solid black/blue, inferred).",
  },
  {
    id: "mention-menu",
    area: "c",
    title: "@ file mention",
    keyboard: true,
    states: [
      "No candidates ('No matching files seen in this session yet')",
      "Max 10 mentions reached (stops suggesting, shows muted hint)",
    ],
    notes:
      "E08. Typing 'Check out @mob' with shell.css already attached (blue FileChip above composer). Candidate pool = tool input paths + files viewed in file pane (cap 20); sorted per mention.ts filterMentionFiles: basename prefix > basename substring > path substring, placing useMobileViewport.ts last; matching substring bolded (inferred). Muted header note: 'Path attached on send'.",
  },
  {
    id: "model-menu",
    area: "c",
    title: "Model picker",
    states: [
      "Switching (trailing Spinner)",
      "Switch failed (reverts picker + warning notice)",
      "Unconfigured providers omitted (configure in Settings)",
      "Keyboard open (popover above composer instead of sheet)",
    ],
    notes:
      "E10 E11 G02; 2026-11-09 redesign (Cursor-style structure): search -> model list (configured only; name + trailing column, checkmark on active; Qwen3 Coder unconfigured and excluded). Desktop hover shows trailing Edit and side explainer card (fact rows + cost note, reusing ch4/ModelExplainerCard; amber cost line is the only amber in the app); clicking Edit opens parameter panel (context variant + thinking level). Phone uses a two-level PiSheet: Edit stays visible at row end, tapping Edit / active row drills into level-2 params without an explainer card. Mock model list.",
  },
  {
    id: "new-session-picker",
    area: "c",
    title: "Select folder",
    states: [
      "Folder menu open (search \"Search folders…\" -> Recent -> divider -> workspace \"On this Mac ›\")",
      "Submenu open (search \"Search this Mac…\" -> allowlist + recent folders -> divider -> \"Open folder…\")",
      "No browse root on this device (older attach / browsing disabled): \"Open folder…\" dimmed with reason; recent and allowlisted folders remain selectable",
      "Device offline: folder menu shows only recent / allowlisted dirs for that device; \"Open folder…\" dimmed",
      "No search matches (\"No matching folders\")",
    ],
    notes:
      "C06 C02 + P9 C (spec §5.1-2 / §5.1-3). Pick device first, then list only that device's folders (never mixed); top-level Recent paths start with ~/, current item checked. Desktop expands both menu levels side by side (mirroring replica kit RepoPicker frame 18); phone uses a 2-step PiSheet with back arrow and 52px rows. Static frame mocks a newer attach (browse root = home /Users/dev).",
  },
  {
    id: "new-session",
    area: "c",
    title: "New session",
    themes: ["light", "dark"],
    states: [
      "No folder selected yet (\"Select folder ∨\", send disabled)",
      "Single device (hides device selector)",
      "Starting (\"Starting pi on MacBook Pro… 12s\" below box; input locked, draft preserved)",
      "Start failed (red text below box: device_offline / cwd_not_allowed / session_not_found / spawn_failed / timeout + \"Retry\")",
      "Device offline (device segment \"ThinkPad · offline\", send disabled with reason)",
      "Device online with no sessions (preselects device and its first project so user can type immediately)",
      "Read-only selector when sessions list is empty (plain text device / folder, hides ∨)",
      "P9 C: device with browse root (newer attach) enables \"Open folder…\"; disabled reasons: \"Update required\" (old attach), \"Folder browsing disabled\", \"Device offline\"",
    ],
    notes:
      "C06 D22. Pick folder and write first message; pi starts only on send (awaiting user confirmation 12). Selectors use borderless text + ∨ (empty-state-composer); suggestion pills reuse ch4/SuggestionPills (3 outlined pills from existing empty-state suggestions). Empty input renders muted send circle (hunt-og-render#9). Dark theme inferred. P9 C: 2-level folder menu in c/new-session-picker; browser in _folder/folder-browser.",
  },
  {
    id: "queue-panel",
    area: "c",
    title: "Queue panel",
    states: [
      "Editing (inline textarea + Save / Cancel; truncated entries first show 'Fetching full text...')",
      "Conflict ('Edited elsewhere just now · Keep mine / Use latest')",
      "Send now (per settings: 'Interrupt current action' or 'Wait for current tool')",
      "Send failed (red 'Failed to send · Retry')",
      "Offline outbox (first section 'Pending on this page · waiting to reconnect' with Cancel per row; failed replays show red 'Failed to send · Retry / Cancel'; tray pill reads 'Queued N · waiting to reconnect' including outbox)",
      "Phone edit sheet with keyboard (PiSheet keyboardOpen sized via sheetLayout in pi/model/phoneDock.ts: max height <= 508 - 47 - 24 = 437, Save / Cancel pinned above keyboard with 8px bottom padding, inner scroll)",
    ],
    notes:
      "F08 F09. Running r-s1: remote_queue_state rev 12 (q1 waiting for turn end, q2 injected into current turn) + local queue_update (1 read-only followUp); tray 'Queued 2' = pending entries (q1 + 1 local). Queue editing / cancellation is unverified (run-brief #7), layout inferred. Mock tweaks: q1 text and q2 timestamps (see c/mock.ts comments).",
  },
  {
    id: "quick-settings",
    area: "c",
    title: "Display options",
    states: ["Filtered (top sidebar chip \"MacBook Pro only ×\", group headers show folder name only)"],
    notes:
      "K01 C03 H06 (awaiting user confirmation 6). Quick settings moved off the top bar to the sliders icon at the right end of the account footer (hunt-fullwindow-poster#9 shows icon only; menu contents inferred): Grouping -> Theme -> Tool display -> All settings…. Desktop opens above sliders at 260px wide aligned with sidebar left edge; phone = list page + PiSheet with 48px rows.",
  },
  {
    id: "settings",
    area: "c",
    title: "Settings",
    states: [
      "Devices section (H02: device card, command copy, expiring window warning, 'Pair new device')",
      "Connection & help section (B07 / B08: relay URL copy, protocol v4, capabilities, reconnect now, 3-step setup, shortcuts table)",
      "About section (version, two-step sign out A02: first click turns into 'Click again to sign out')",
      "Preference sync unsupported (footnote changes to 'This relay does not support sync')",
    ],
    notes:
      "H01–H05 H08 H09 B07 B08 A02 I03 K13. Sidebar unchanged (account gear pressed), main area replaced by settings: middle category nav reuses ch5/MarketplaceNav (200px wide), right white card groups (560px wide). Drops skins, 11 palettes, and fonts (pending confirmation 1), keeping 3-way theme, 3 font sizes, and 3 tool display densities (segmented controls inferred). External notifications show explanation only (K13). Phone: pushed page where category nav becomes inline groups with 52px rows. Mock version number.",
  },
  {
    id: "slash-menu",
    area: "c",
    title: "Slash commands",
    keyboard: true,
    states: [
      "Prefix filter (\"/co\" -> /compact, /copy, /clone, /commands, flat ungrouped)",
      "With arguments (\"/model \" -> model list submenu)",
      "Execution receipt",
      "No matches (\"No matching command\")",
    ],
    notes:
      "E09. Typing \"/\" opens grouped browse view with first row selected: Frequent (by slashUsage count: /compact /model /fork) -> Built-in (remaining 16 commands from slash.tsx COMMANDS) -> Local resources (1 mocked template + 1 skill from get_commands). Grouping follows groupSlashBrowse in slashParse.ts (production omits heading for built-ins and labels resources \"Resource commands\"; design uses \"Built-in\" and \"Local resources\"). Phone keyboard open: menu floats above composer within visual viewport (max 288, 48px rows); desktop max 360, 32px rows.",
  },
] satisfies PiScreenMeta[]
