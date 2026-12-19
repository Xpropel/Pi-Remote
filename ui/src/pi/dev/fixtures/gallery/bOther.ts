/**
 * Area b mock: transcripts for r-s3 (waiting for you), r-s6 (error), s7 (unloaded local log), and r-s8 (offline device).
 * Session ids, titles, and timestamps match shared/mock.ts (§3.2).
 */
import { NGINX_CONF } from "@/pi/dev/fixtures/gallery/bFiles"
import { NOW, tool } from "@/pi/dev/fixtures/gallery/bConvo"
import type { PiDialogCard, PiItem } from "@/components/pi/shared/types"

const S = 1000
const M = 60 * S
const H = 60 * M
const MODEL = "claude-sonnet-4-5"

/* ------------------------------------------------------------------ r-s3: waiting for your reply */

export const BACKFILL_TEST = [
  `import assert from "node:assert/strict"`,
  `import { test } from "node:test"`,
  `import { planBackfill } from "../ui/src/relay/history.ts"`,
  ``,
  `test("truncated: only backfill up to the top of the render window", () => {`,
  `  const plan = planBackfill({ loaded: 300, total: 420, window: 300 })`,
  `  assert.deepEqual(plan, { from: 0, count: 120, truncated: true })`,
  `})`,
  ``,
  `test("at top: stop requesting when no earlier messages remain", () => {`,
  `  assert.equal(planBackfill({ loaded: 42, total: 42, window: 300 }), null)`,
  `})`,
  ``,
].join("\n")

export const APPROVAL_DIALOG: PiDialogCard = {
  dialogId: "dlg-7f3",
  kind: "select",
  title: "Allow pi to run this command?",
  message: "npm test -- history-backfill",
  options: ["Allow once", "Allow for this session", "Deny"],
  timeout: 120_000,
  startedAt: NOW - 38 * S,
  answerable: true,
}

export const CONVO_APPROVAL: PiItem[] = [
  {
    kind: "user",
    key: "u-r3-6",
    text: "Add a few tests for history-backfill covering both truncation and reaching the top.",
    images: [],
    timestamp: NOW - 190 * S,
    from: "remote",
    status: "delivered",
  },
  {
    kind: "assistant",
    key: "a-r3-7",
    model: MODEL,
    startedAt: NOW - 188 * S,
    durationMs: 14 * S,
    timestamp: NOW - 188 * S,
    usage: { totalTokens: 12_800 },
    stopReason: "toolUse",
    blocks: [
      { kind: "thinking", observedMs: 4 * S, text: "Let's read the backfill planning helper in history.ts first to check what it returns for truncation and top-of-history." },
      tool("toolu_02Rd1a", "read", { path: "ui/src/relay/history.ts", offset: 1, limit: 160 }, "…"),
    ],
  },
  {
    kind: "assistant",
    key: "a-r3-8",
    model: MODEL,
    startedAt: NOW - 172 * S,
    durationMs: 30 * S,
    timestamp: NOW - 172 * S,
    usage: { totalTokens: 15_300 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "text",
        text: "Both cases are easy to construct...",
        prose: [{ p: ["Both cases can be constructed directly via ", { code: "planBackfill" }, "; writing a new test file:"] }],
      },
      tool("toolu_02Wr1b", "write", { path: "test/history-backfill.test.mjs", content: BACKFILL_TEST }, "Wrote 12 lines to test/history-backfill.test.mjs"),
    ],
  },
  {
    kind: "assistant",
    key: "a-r3-9",
    model: MODEL,
    startedAt: NOW - 41 * S,
    durationMs: 3 * S,
    timestamp: NOW - 41 * S,
    usage: { totalTokens: 16_100 },
    stopReason: "toolUse",
    blocks: [
      { kind: "text", text: "Running it:", prose: [{ p: ["Running this test file:"] }] },
      // Extension approval dialog blocks execution (dialog_open). Under the current protocol the tool block stays at input-available (rendered as running);
      // here we use the reserved ToolState waiting_approval to illustrate how it looks once the data source emits that state (inferred)
      tool("toolu_02Bs1c", "bash", { command: "npm test -- history-backfill" }, "", { state: "waiting_approval" }),
    ],
  },
]

/* ------------------------------------------------------------------ r-s6: errors in conversation */

export const CONVO_ERRORS: PiItem[] = [
  {
    kind: "user",
    key: "u-r6-9",
    text: "Run the reconciliation script to check September refunds.",
    images: [],
    timestamp: NOW - 44 * M,
    from: "remote",
    status: "delivered",
  },
  {
    kind: "assistant",
    key: "a-r6-10",
    model: MODEL,
    startedAt: NOW - 44 * M + 2 * S,
    durationMs: 6 * S,
    timestamp: NOW - 44 * M + 2 * S,
    usage: { totalTokens: 9_400 },
    stopReason: "toolUse",
    blocks: [
      { kind: "text", text: "Running the reconciliation script first:", prose: [{ p: ["Running the reconciliation script first:"] }] },
      tool(
        "toolu_03Bs1a",
        "bash",
        { command: "node scripts/reconcile.mjs --month 2026-09" },
        "Reconciling refunds for 2026-09…\nConnecting to postgres://127.0.0.1:5432/billing",
        { state: "output-error", exitCode: 1, stderr: "Error: connect ECONNREFUSED 127.0.0.1:5432" },
      ),
    ],
  },
  {
    kind: "assistant",
    key: "a-r6-11",
    model: MODEL,
    startedAt: NOW - 43 * M,
    durationMs: 8 * S,
    timestamp: NOW - 43 * M,
    usage: { totalTokens: 10_900 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "text",
        text: "Cannot connect to database...",
        prose: [{ p: ["Local Postgres isn't running. Clearing the temporary files from the last export, then running the check SQL directly:"] }],
      },
      tool("toolu_03Bs1b", "bash", { command: "rm -rf tmp/exports" }, "Tool execution was blocked: user denied this command", {
        state: "output-error",
        outcome: "denied",
      }),
      tool("toolu_03Bs1c", "bash", { command: "psql -f checks.sql", timeout: 120 }, "Command timed out after 120 seconds", {
        state: "output-error",
        outcome: "timeout",
      }),
    ],
  },
  // Receipt slot for auto_retry_start / auto_retry_end (after 3 failed attempts)
  { kind: "receipt", key: "rt-r6-12", text: "Auto-retry 3/3 failed", timestamp: NOW - 38 * M - 20 * S },
  {
    kind: "assistant",
    key: "a-r6-13",
    model: MODEL,
    startedAt: NOW - 38 * M - 12 * S,
    durationMs: 2 * S,
    timestamp: NOW - 38 * M - 12 * S,
    stopReason: "error",
    errorMessage: "overloaded_error",
    blocks: [],
  },
  {
    kind: "user",
    key: "u-r6-14",
    text: "Database is up now, try again",
    images: [],
    timestamp: NOW - 37 * M,
    from: "remote",
    cid: "c-2b7q0",
    status: "sending",
    failed: "ack timeout",
  },
]

/* ------------------------------------------------------------------ s7: unloaded session (local log, SessionArchiveView) */

/** Start of s7's final turn (user message): one day ago; turn duration 3m 31s */
const T7 = NOW - 24 * H - 4 * M - 12 * S

export const ARCHIVE: { items: PiItem[]; truncated: boolean; olderCount: number } = {
  truncated: true,
  olderCount: 22,
  items: [
    {
      kind: "summary",
      key: "sm-s7-1",
      title: "Context compacted",
      text: "Previously discussed the nginx 1.24 → 1.27 upgrade order and certificate paths.",
      tokensBefore: 132_000,
      tokensAfter: 18_000,
      timestamp: T7 - 5 * M,
    },
    {
      kind: "user",
      key: "u-s7-2",
      text: "Upgrade nginx to 1.27 and also check ssl_protocols in the config.",
      images: [],
      timestamp: T7,
      from: "local",
    },
    {
      kind: "bash",
      key: "bs-s7-3",
      command: "nginx -t",
      label: "You ran",
      output:
        "nginx: the configuration file /etc/nginx/nginx.conf syntax is ok\nnginx: configuration file /etc/nginx/nginx.conf test is successful",
      timestamp: T7 + 25 * S,
    },
    {
      kind: "assistant",
      key: "a-s7-4",
      model: MODEL,
      startedAt: T7 + 38 * S,
      durationMs: 46 * S,
      timestamp: T7 + 38 * S,
      stopReason: "stop",
      blocks: [
        {
          kind: "text",
          text: "Config check results...",
          prose: [
            { p: ["The config passes ", { code: "nginx -t" }, ", with three recommended updates:"] },
            {
              table: {
                head: ["Setting", "Current", "Recommended"],
                rows: [
                  [{ code: "ssl_protocols" }, "TLSv1 TLSv1.1 TLSv1.2", "TLSv1.2 TLSv1.3"],
                  [{ code: "gzip" }, "off", "on (text/css, application/json)"],
                  [{ code: "client_max_body_size" }, "1m", "20m"],
                ],
              },
            },
            { p: ["Updated server block:"] },
            { code: NGINX_CONF, lang: "plain" },
            {
              task: [
                { done: true, text: ["Back up ", { code: "/etc/nginx" }] },
                { done: false, text: ["Canary one host first"] },
              ],
            },
          ],
        },
      ],
    },
    {
      kind: "custom",
      key: "cu-s7-5",
      label: "Command output · remote-bash",
      text: "$ nginx -v\nnginx version: nginx/1.27.2",
      timestamp: T7 + 2 * M + 40 * S,
    },
    {
      kind: "assistant",
      key: "a-s7-6",
      model: MODEL,
      startedAt: T7 + 3 * M + 5 * S,
      durationMs: 4 * S,
      timestamp: T7 + 3 * M + 5 * S,
      stopReason: "toolUse",
      blocks: [
        tool(
          "toolu_04Rd1a",
          "read",
          { path: "docs/nginx-dashboard.png" },
          "",
          { images: [{ data: "", mimeType: "image/png", omitted: true, bytes: 2_516_582 }] },
        ),
      ],
    },
    {
      kind: "assistant",
      key: "a-s7-7",
      model: MODEL,
      startedAt: T7 + 3 * M + 10 * S,
      durationMs: 21 * S,
      timestamp: T7 + 3 * M + 10 * S,
      stopReason: "stop",
      blocks: [
        {
          kind: "text",
          text: "Canary steps...",
          prose: [
            { h: ["Canary steps"] },
            {
              ol: [
                ["Drain ", { code: "web-2" }, " from the load balancer and wait until active connections hit 0;"],
                ["Install 1.27.2 on ", { code: "web-2" }, ", swap in the new server block, and run ", { code: "nginx -t" }, ";"],
                ["Send 5% of traffic back and monitor 5xx and TLS handshake failure rates for 10 minutes;"],
                ["If everything looks good, ramp to 100% and repeat for ", { code: "web-1" }, "."],
              ],
            },
            { p: ["Rollback: keep ", { code: "/etc/nginx.bak-1024" }, ", restore the old config, and run ", { code: "nginx -s reload" }, "."] },
            { quote: ["Note: disabling TLSv1.1 breaks the legacy internal reconciliation client (Java 7); confirm it is decommissioned first."] },
          ],
        },
      ],
    },
  ],
}

/* ------------------------------------------------------------------ r-s8: last snapshot from offline device (used by area a device-offline) */

export const CONVO_OFFLINE: PiItem[] = [
  {
    kind: "user",
    key: "u-r8-24",
    text: "Tile coordinates are shifted by half a cell when exporting the map — check the exporter.",
    images: [],
    timestamp: NOW - 27 * H - 6 * M,
    from: "local",
  },
  {
    kind: "assistant",
    key: "a-r8-25",
    model: MODEL,
    startedAt: NOW - 27 * H - 5 * M,
    durationMs: 48 * S,
    timestamp: NOW - 27 * H - 5 * M,
    usage: { totalTokens: 14_200 },
    stopReason: "stop",
    blocks: [
      { kind: "thinking", text: "A half-cell offset usually means pixel centers and cell top-left corners are being mixed up." },
      tool("toolu_05Rd1a", "read", { path: "src/export/tiles.ts", offset: 1, limit: 140 }, "…"),
      {
        kind: "text",
        text: "Found it...",
        prose: [
          {
            p: [
              "Found it: ",
              { code: "toTileCoord" },
              " adds 0.5 before rounding, and the export step shifts by the cell center a second time, causing the half-cell offset. Removing either one fixes it.",
            ],
          },
        ],
      },
    ],
  },
  {
    kind: "user",
    key: "u-r8-26",
    text: "Don't change it yet, wait until I'm back",
    images: [],
    timestamp: NOW - 27 * H - 2 * M,
    from: "remote",
    status: "delivered",
  },
  {
    kind: "assistant",
    key: "a-r8-27",
    model: MODEL,
    startedAt: NOW - 27 * H - 2 * M + 3 * S,
    durationMs: 6 * S,
    timestamp: NOW - 27 * H - 2 * M + 3 * S,
    usage: { totalTokens: 14_900 },
    stopReason: "stop",
    blocks: [{ kind: "text", text: "Got it, leaving it untouched for now. The plan is noted above — let me know when you're back and I'll apply it." }],
  },
]
