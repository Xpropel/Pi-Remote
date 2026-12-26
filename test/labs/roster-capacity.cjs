// Exercise the real 32 MiB limit with private local fixtures. Only one
// large file at a time. Run separately from the ordinary unit test suite.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { AccountIndex } = require("../../relay/index.js");
const { checkSize } = require("../../relay/credentialFiles.js");

const limit = 32 * 1024 * 1024;
const root = fs.mkdtempSync(join(os.tmpdir(), "private-roster-"));
const fingerprint = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
function atLimit(file, prefix, suffix = "\n") {
  const remaining = limit - Buffer.byteLength(prefix + suffix);
  const chunk = Buffer.alloc(256 * 1024, 32);
  fs.writeFileSync(file, prefix, { mode: 0o600 });
  for (let n = remaining; n > 0; n -= chunk.length) fs.appendFileSync(file, chunk.subarray(0, n));
  fs.appendFileSync(file, suffix);
  assert.equal(fs.statSync(file).size, limit);
}

try {
  checkSize(limit);
  assert.throws(() => checkSize(limit + 1), { code: "ROSTER_CAPACITY" });
  let index = new AccountIndex(root);
  index.touchAccount("admin", 1);
  index.upsertDevice("admin", { id: "desk", name: "original", pairedAt: 1 });
  index.issueDeviceToken("admin", "desk", "initial", 1);
  const device = index._devicesFile("admin");
  const tokens = index._tokensFile("admin");
  index.release();

  atLimit(device, fs.readFileSync(device, "utf8"));
  index = new AccountIndex(root);
  index.upsertDevice("admin", { id: "desk", name: "测试", lastAttachAt: 3 });
  assert.ok(fs.statSync(device).size < 1024);
  index.release();
  atLimit(tokens, fs.readFileSync(tokens, "utf8"));
  index = new AccountIndex(root);
  assert.equal(index.getDeviceRow("admin", "desk").name, "测试");
  assert.equal(index.getDeviceRow("admin", "desk").pairedAt, 1);
  let commits = 0;
  const companion = () => { commits++; };
  assert.equal(index.issueDeviceToken("admin", "desk", "second", 10, companion).revoked, 1);
  assert.ok(fs.statSync(tokens).size < 1024);
  assert.equal(commits, 1);
  index.release();
  index = new AccountIndex(root);
  assert.equal(index.deviceToken("admin", "initial").revokedAt, 10);
  assert.equal(index.deviceToken("admin", "second").createdAt, 10);
  index.release();

  // An irreducible live record must never be discarded just to make room.
  atLimit(device, '{"kind":"device","id":"desk","name":"', '"}\n');
  const before = fingerprint(device);
  index = new AccountIndex(root);
  assert.throws(() => index.upsertDevice("admin", { id: "new", name: "中文" }), { code: "ROSTER_CAPACITY" });
  assert.equal(index.getDeviceRow("admin", "new"), null);
  assert.equal(fingerprint(device), before);
  index.release();
  index = new AccountIndex(root);
  assert.equal(index.listDevices("admin").length, 1);
  index.release();
  console.log(JSON.stringify({ fileLimit: limit, compactedDevice: true, compactedRotation: true,
    commits, rejectedOversize: true, retainedOriginal: true }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
