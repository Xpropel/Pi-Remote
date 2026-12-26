import type { PiScreenMeta } from "@/pi/dev/registry"

export default [
  {
    id: "approval-waiting",
    area: "b",
    title: "Waiting for your answer",
    themes: ["light", "dark"],
    states: [
      "confirm type (black \"Allow\" + outlined \"Deny\")",
      "input / editor type (input + black \"Submit\")",
      "Deny with reason (expands input)",
      "Sending (Spinner at option row end)",
      "Send failed (red error inside card + Retry)",
      "Answered elsewhere (collapses to muted line then clears)",
      "Read-only observer (answerable empty: answer on desktop)",
      "Legacy signal (F07: single-line PiPromptSignal)",
      "Denial receipt (F06: muted line, 8s)",
      "Expired (state \"expired\": collapses to muted line \"Timed out, pi used the default\", clears after 8s or on next card; composer blockedBy resets to null)",
    ],
    notes:
      "F05 F06 F07 M-06 D-08. DialogCard for r-s3 (select, timeout 120s, startedAt NOW−38s -> 1:22 remaining). Approval card layout inferred; sits in dock's approval slot (above tray). Approval block is not S7: state = S3 (turn running, empty input) + blockedBy \"approval\", placeholder \"Input disabled\", status note \"Answer the question above first\" (warn), filled button stays stop. Card has role=group and aria-labelledby pointing at its header; announces title and prompt politely on arrival and again at 10s left. Blocked bash row uses ToolState waiting_approval to show trailing blue \"Waiting for approval\" (inferred: current protocol leaves it in input-available / running). Waiting state is shown only in the approval card, with no running row at stream bottom.",
  },
  {
    id: "changes-pane",
    area: "b",
    title: "Changes pane",
    themes: ["light", "dark"],
    states: [
      "No changes ('No files edited in this session yet')",
      "Loading",
      "Multiple edits to same file (listed chronologically with 'Edit #2')",
      "New file from write expanded (all green + New)",
      "Failed edit (trailing red 'Not applied')",
    ],
    notes:
      "G7 (new) D14 B05. Session changes for r-s1 (aggregated from edit / write records, not git status): 3 files +32 -9, first file expanded as single-column unified diff + 'N unchanged lines' fold bar (count computed from hunk header). Single line-number column (kit UnifiedDiff and Cursor #15 both use one column: new line for add/context, old line for remove); dual line numbers requested on kit. No checkboxes, revert, or Commit & Push (§8). Phone diff soft-wraps (inferred).",
  },
  {
    id: "conversation-streaming",
    area: "b",
    title: "Conversation · Running",
    themes: ["light", "dark"],
    states: [
      "S4 (draft present: black circle ↑ + bare stop square on left)",
      "Scrolled up (scroll-to-bottom button on right of tray with \"3 new messages\")",
      "Compacting (inline \"Compacting context…\" + Spinner)",
      "Auto-retrying (\"Auto-retry 2/3 · in 5s\")",
      "No agent_state (subagent row hidden)",
      "Esc to stop (K06)",
      "Thinking (live: \"Thinking ∨\" + step heading + body, see notes)",
      "Streaming text (matches final appearance, no blinking caret)",
    ],
    notes:
      "D06 D10 D13 D21 F01 F03 F04 B13 E03 E04. Captures mid-tool execution: while pi runs a tool the model is paused, so thinking is finished (Thought 5s) but stays expanded while running (inferred); terminal card is running and shows the last 4 lines; text precedes bash. Subagent row comes from agent_state (1 mock entry, startedAt NOW−36s). Terminal card states inferred (run-brief ⑦).",
  },
  {
    id: "conversation",
    area: "b",
    title: "Conversation · completed",
    themes: ["light", "dark"],
    states: [
      "Reply action bar hover",
      "Code copy succeeded (checkmark 1.2s)",
      "Tap image to open PiLightbox (layout in §2 D15, dev screen b/_lightbox: #/pi/lightbox)",
      "Original image load failed (inside oversized placeholder: 'Failed to load · Retry', M-04)",
      "Density compact / detailed",
      "Extension statuses (K08, via status.extra: trailing muted text on status row, up to 2 segments <=24 chars each; hidden on phone when note is set)",
      "Regenerate confirmation (G03)",
    ],
    notes:
      "D03–D05 D08–D12 D14 D15 D17 D20 K10. Final turn of r-s1: user card (phone icon for web origin, 1 screenshot) -> duration -> thinking 6s -> viewed 3 files, searched twice -> read -> prose -> diff card (details.patch) -> terminal card -> closing prose -> action bar. Inferred: friendly terminal summary looked up from command table (pi bash has no description field), always-visible diff chevron, numbered soft-wrap on phone diff cards.",
  },
  {
    id: "file-pane",
    area: "b",
    title: "File pane",
    states: [
      "Manual open (B09: top 'Open file...' input row)",
      "Loading",
      "Not found ('File not found · ENOENT')",
      "Truncated ('Showing first 256 KB only')",
      "Binary ('Binary file cannot be previewed · Download')",
      "Image (MediaImage)",
    ],
    notes:
      "B09 B11 K11. Opened ui/src/mobile/useMobileViewport.ts via FileChip click in stream (get_file result, post-two-edits version matching changes pane). Breadcrumbs + 'size · language' + download; code shows muted line numbers, low-saturation syntax highlight, no minimap / LSP / blame. Breadcrumbs composed from kit rather than ch5/FileBreadcrumbs (which hardcodes outline / in-file find / back / forward buttons Pi lacks). Phone soft-wraps code with line numbers (inferred); toolbar pins below top bar via PiPhonePage.subHeader (M-10). File size matches actual byte count of mock text.",
  },
  {
    id: "session-archived",
    area: "b",
    title: "Unloaded session (local archive)",
    states: [
      "Sending phase (status line \"Starting session on Mac Studio… 6s\" -> \"Loading session and sending…\")",
      "Timed out after 60s (red \"Failed to load within 60s · Retry\")",
      "No local record (shows title + first-message card only)",
      "Reading archive (Spinner)",
      "Older messages outside render window (D01 \"Show 120 earlier messages\")",
    ],
    notes:
      "C13 D01 D07 D16 D19. s7 (Mac Studio/infra, openable:false, local SessionArchiveView). Compaction summary, local !nginx -t (ran by you), table (horizontal scroll, horizontal rules only), 14-line code block (fade + chevron over 12 lines), task list, extension message (remote-bash), oversized image placeholder (omitted image inside read result), collapsed long reply. Supported record entry types depend on sessionArchive.ts (unverified). Collapsed long reply, image placeholder, and code fade are inferred.",
  },
  {
    id: "stream-errors",
    area: "b",
    title: "Errors in conversation",
    states: [
      "Stopped (muted 'Generation stopped')",
      "Reached length limit",
      "No text reply",
      "Compaction failed ('Context compaction failed: ...')",
      "extension_error (PiTurnError 'Extension error: ...')",
      "Auto-retrying ('Auto-retry 2/3 · in 5s' + Spinner)",
      "8s unconfirmed (PiNoticeCard warning 'Send confirmation timed out')",
      "Stop failed (PiNoticeCard error + Retry)",
    ],
    notes:
      "D02 D18 F11 F12 F13. r-s6 (Mac Studio/billing-service) showcases multiple errors on one screen: backfill failure, failed terminal card (expanded with red stderr), denied / timeout muted rows, auto-retry receipt, turn error (overloaded_error) + regenerate, failed user send + retry. Opening the session clears its error dot. Retry receipt displays final state '3/3 failed' (transient '2/3 · in 5s' listed in states). Failed terminal card layout inferred (run-brief #7).",
  },
  {
    id: "task-panel",
    area: "b",
    title: "Task panel",
    states: ["All done (pill flashes briefly then stays)", "After turn ends (panel stays viewable)", "Empty array (pill hidden)"],
    notes:
      "F02 D13. Running r-s1 with 4 task_list_state items (2 done / 1 in progress / 1 pending) -> tray 'Tasks 2/4' active. Desktop: 360px popover above tray; phone: half-height PiSheet 'Tasks' with 48px rows. Panel layout inferred (run-brief #7: expanded tray panel unverified); removed the legacy blue progress bar.",
  },
  {
    id: "terminal-pane",
    area: "b",
    title: "Terminal view",
    states: [
      "No commands run yet (\"No commands run in this session yet\")",
      "Retained after exit (\"Ended · removes in 30s\", 60s on failure)",
      "Disconnected with unknown result (state unknown: muted \"Connection lost, outcome unknown\")",
      "Scrolled up (\"↓ Latest\")",
    ],
    notes:
      "B10 B12 F03 K11. 3 commands in this session (TerminalItem[], matching the 3 bash blocks in the stream): git diff --stat succeeded 0.4s, npm run lint failed (red stderr, collapsed), npm test -- mobile --grep landscape running (expanded, following bottom). Both finished entries are still within retention (30 / 60s). Inline running terminal cards show only the last 4 lines; full output expands only here (§1.8). Running/failed card styles inferred; phone soft-wraps output (fixes U-15) with line numbers off by default; phone toolbar pins below top bar (PiPhonePage.subHeader, M-10).",
  },
] satisfies PiScreenMeta[]
