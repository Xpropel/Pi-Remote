const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { readArchive, listSessionFiles, manifestRow } = require("../deploy/session-library.cjs");
const { sanitizeArchive } = require("../relay/sessionArchive.js");

test("session file: reads user and assistant text, skips thinking, keeps newer messages when over budget", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sessions-"));
  const file = path.join(dir, "s.jsonl");
  const lines = [
    JSON.stringify({ type: "session", id: "sess-1", timestamp: 10, cwd: "/work/app" }),
    JSON.stringify({ type: "session_info", name: "Organize logs" }),
    JSON.stringify({
      type: "message",
      id: "u1",
      timestamp: 11,
      message: { role: "user", content: [{ type: "text", text: "Check directory first" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "a1",
      timestamp: 12,
      message: { role: "assistant", content: [{ type: "thinking", text: "internal thinking" }, { type: "text", text: "There are three files in the directory" }] },
    }),
    JSON.stringify({
      type: "message",
      id: "u2",
      timestamp: 13,
      message: { role: "user", content: [{ type: "text", text: "long".repeat(50) }] },
    }),
  ];
  fs.writeFileSync(file, lines.join("\n"));
  const full = readArchive(file);
  assert.equal(full.id, "sess-1");
  assert.equal(full.cwd, "/work/app");
  assert.equal(full.name, "Organize logs");
  assert.equal(full.firstMessage, "Check directory first");
  assert.equal(full.messages.length, 3);
  assert.equal(full.messages[1].text, "There are three files in the directory");
  assert.equal(full.truncated, false);

  const capped = readArchive(file, { textBudget: 40, perMessage: 100 });
  assert.equal(capped.truncated, true);
  assert.ok(capped.omitted >= 1);
  assert.equal(capped.messages[capped.messages.length - 1].role, "user");
  const row = manifestRow(full);
  assert.equal(row.active, false);
  assert.equal(row.messageCount, 3);
  assert.equal("messages" in row, false);
});

test("session directory: collects only jsonl files inside subdirectories", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-root-"));
  const child = path.join(root, "--work--");
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, "a.jsonl"), "");
  fs.writeFileSync(path.join(child, "note.txt"), "");
  fs.writeFileSync(path.join(root, "loose.jsonl"), "");
  const files = listSessionFiles(root);
  assert.deepEqual(files, [path.join(child, "a.jsonl")]);
});

test("relay accepts only the closed preview shape and rejects oversized bodies", () => {
  const message = { id: "entry", role: "user", text: "hello", timestamp: 1 };
  const page = { id: "s1", messages: [message] };
  assert.deepEqual(sanitizeArchive(page), page);
  for (const invalid of [
    { ...message, role: "toolResult" }, { ...message, id: 9 }, { ...message, timestamp: -1 },
    { ...message, timestamp: 2.5 }, { ...message, secret: "not allowed" },
  ]) assert.equal(sanitizeArchive({ ...page, messages: [invalid] }), null);
  const huge = sanitizeArchive({
    id: "s3",
    messages: Array.from({ length: 40 }, (_, i) => ({ role: "user", text: "x".repeat(8000), id: String(i) })),
  });
  assert.equal(huge, null);
});
