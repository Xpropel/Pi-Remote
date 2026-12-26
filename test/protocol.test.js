// Single source of truth protocol/v5.json: copies stay in sync and error code table shape is valid.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const proto = require("../protocol/v5.json");
const { BEGIN, END } = require("../protocol/sync.cjs");

const ROOT = path.join(__dirname, "..");

/** Copy a standalone sync.cjs + source-of-truth/copies for corrupted-marker tests (never touches real repo files) */
function syncFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-protocol-sync-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "protocol", "sync.cjs");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "protocol", "sync.cjs"), script);
  fs.copyFileSync(path.join(ROOT, "protocol", "v5.json"), path.join(dir, "protocol", "v5.json"));

  const json = JSON.stringify(JSON.parse(fs.readFileSync(path.join(ROOT, "protocol", "v5.json"), "utf8")), null, 2) + "\n";
  const relayCopy = path.join(dir, "relay", "protocol.json");
  fs.mkdirSync(path.dirname(relayCopy), { recursive: true });
  fs.writeFileSync(relayCopy, json);

  const ext = path.join(dir, "extension", "pi-remote-sync.ts");
  fs.mkdirSync(path.dirname(ext), { recursive: true });
  fs.writeFileSync(ext, `// fixture head\n${BEGIN}\nconst PROTOCOL = ${json.trimEnd()} as const;\n${END}\n// fixture tail\n`);
  return { dir, script, ext, relayCopy };
}

test("relay/protocol.json and extension PROTOCOL block match protocol/v5.json (run node protocol/sync.cjs if out of sync)", () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, "..", "protocol", "sync.cjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("Low-11: --check exits non-zero with error when PROTOCOL block markers are missing or corrupted", (t) => {
  const { script, ext, relayCopy } = syncFixture(t);
  const run = (args = []) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

  const clean = run(["--check"]);
  assert.equal(clean.status, 0, "fixture baseline should pass: " + clean.stderr);
  const good = fs.readFileSync(ext, "utf8");

  const cases = [
    ["missing BEGIN", good.replace(BEGIN, "// head marker removed")],
    ["missing END", good.replace(END, "// tail marker removed")],
    ["both markers missing", good.replace(BEGIN, "// head marker removed").replace(END, "// tail marker removed")],
    ["END before BEGIN", END + "\n" + good.replace(END, "// tail marker removed")],
    ["duplicate BEGIN", good.replace(BEGIN, BEGIN + "\n" + BEGIN)],
    ["duplicate END", good.replace(END, END + "\n" + END)],
  ];
  for (const [name, damaged] of cases) {
    fs.writeFileSync(ext, damaged);
    const r = run(["--check"]);
    assert.notEqual(r.status, 0, `${name}: --check must exit non-zero instead of silently passing`);
    assert.match(r.stderr, /Protocol sync failed|PROTOCOL|marker/, `${name} must report an error; actual stderr: ${r.stderr}`);
  }

  // Write mode must not silently skip either: plan() throws before any disk write so nothing is partially written
  fs.writeFileSync(relayCopy, "{}\n");
  const before = fs.readFileSync(ext, "utf8");
  const w = run();
  assert.notEqual(w.status, 0, "write mode must also fail when markers are corrupted");
  assert.match(w.stderr, /Protocol sync failed/);
  assert.equal(fs.readFileSync(ext, "utf8"), before, "must not rewrite extension when markers are corrupted");
  assert.equal(fs.readFileSync(relayCopy, "utf8"), "{}\n", "must not partially write relay copy when markers are corrupted");
});

test("error code table: every code has message and retryable flag; versions and limits are complete", () => {
  assert.equal(proto.proto, 5);
  assert.equal(proto.minProto, proto.proto);
  for (const [code, def] of Object.entries(proto.errors)) {
    assert.match(code, /^[a-z][a-z0-9_]*$/, code);
    assert.equal(typeof def.message, "string", code);
    assert.ok(def.message.length > 0, code);
    assert.equal(typeof def.retryable, "boolean", code);
  }
  for (const key of ["cidMax", "deviceNameMax", "projectsMax", "projectPathMax", "pairCodeLength", "pairCodeAlphabet", "pairCodeTtlMs", "deviceTokenBytes"]) {
    assert.ok(key in proto.limits, key);
  }
  assert.equal(new Set(proto.limits.pairCodeAlphabet).size, proto.limits.pairCodeAlphabet.length);
  assert.doesNotMatch(proto.limits.pairCodeAlphabet, /[01IO]/, "pairing code avoids visually ambiguous characters");
});
