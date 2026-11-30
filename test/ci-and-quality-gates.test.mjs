/**
 * Regression guards for CI workflow and static quality-gate scripts:
 *   - scripts/check-js-refs.mjs
 *   - scripts/check-tests-listed.mjs
 *   - scripts/build-extension.mjs --check
 *   - .github/workflows/ci.yml
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("scripts/check-js-refs.mjs exits 0 on the repository JS/CJS/MJS files", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-js-refs.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `check-js-refs failed:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /check-js-refs: OK/);
});

test("scripts/check-tests-listed.mjs verifies every test file is in package.json scripts.test", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "check-tests-listed.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `check-tests-listed failed:\n${res.stdout}\n${res.stderr}`);
  assert.match(res.stdout, /check-tests-listed: OK/);
});

test("scripts/build-extension.mjs --check verifies extension/pi-remote-sync.ts matches extension/src/*", () => {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, "scripts", "build-extension.mjs"), "--check"],
    { cwd: ROOT, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `build-extension --check failed:\n${res.stdout}\n${res.stderr}`);
});

test(".github/workflows/ci.yml covers OS matrix, quality checks, UI build, i18n, and Docker hygiene", () => {
  const yml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  for (const expected of [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
    "tmux",
    "npm run check:extension",
    "npm run check:tests",
    "npm run check:js",
    "npx tsc -b && npm run build",
    "LC_ALL=zh_CN.UTF-8",
    "npm test",
    "deploy/docker/Dockerfile",
    "/app/web/index.html",
    "! -e /app/.env",
  ]) {
    assert.ok(yml.includes(expected), `ci.yml must include ${expected}`);
  }
});
