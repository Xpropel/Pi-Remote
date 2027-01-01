import type { PiScreenMeta } from "@/pi/dev/registry"
import { STRESS_ITEMS } from "./stressData"

export default [
  {
    id: "approval-countdown",
    area: "b",
    title: "Approval card countdown announcements (dev screen)",
    states: ["Appear: announce title and question", "10s left: announce '10 seconds remaining'", "Timeout: muted single-line receipt"],
    notes: "PLAN 4.5 / design §4.7 live region. Starts with 13s remaining (APPROVAL_DIALOG 120s timeout shifted backward).",
  },
  {
    id: "code-langs",
    area: "b",
    title: "Syntax highlighting: shiki languages (dev)",
    themes: ["light", "dark"],
    states: ["shiki loading (plain text)", "Unknown language (plain text)"],
    notes: "PLAN 4.4. All colors use --cw-syntax-* variables (PI_SYNTAX_THEME in highlight.ts), so theme switching never re-highlights. kit's ts / tsx / js / jsx / json / html still use kit's tokenizer (gallery L1 unchanged).",
  },
  {
    id: "long-transcript",
    area: "b",
    title: "Long transcript stress test (dev)",
    states: [
      "10,000 items (= TRANSCRIPT_MAX_ITEMS), 300-item render window",
      "Click \"Show 300 earlier items\" to mount another page without scroll jump",
      "Scroll up to detach, scroll to bottom to re-stick",
      "Top-right \"Switch session (dev)\": resets render window to 300, scrolls to bottom, fades in (skipped under reduced motion)",
    ],
    notes: `PLAN 4.3. ${STRESS_ITEMS} items, 10 items per turn (user card, explore row, read, prose, terminal card, ts code block, diff card, test output). First-frame target < 500 ms (estimated); probe-long under R2/logs/p4/lane-b records Chrome timings.`,
  },
] satisfies PiScreenMeta[]
