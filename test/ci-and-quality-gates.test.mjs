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

test("the full runner and CI verify every test file in the same manifest", () => {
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
  const ui = JSON.parse(fs.readFileSync(path.join(ROOT, "ui/package.json"), "utf8"));
  assert.match(ui.scripts.build, /\btsc -b\s*&&\s*vite build\b/, "the UI build includes a typecheck");
  assert.match(yml, /working-directory: ui\s+run: npm run build\b/);
  assert.match(ui.scripts["check:browser"], /tsc -p tsconfig\.tests\.json/);
  assert.match(yml, /working-directory: ui\s+run: npm run check:browser\b/);
  for (const expected of [
    "ubuntu-latest",
    "macos-latest",
    "windows-latest",
    "tmux",
    "npm run check:extension",
    "npm run check:tests",
    "npm run check:js",
    "npm run build",
    "npm run package:release",
    "node --no-experimental-strip-types test/labs/release.mjs",
    "LC_ALL=zh_CN.UTF-8",
    "npm test",
    "deploy/docker/Dockerfile",
    "test/labs/container-context.sh",
    "test/labs/container-personal.sh",
    "test/labs/container-team.sh",
    "/app/web/index.html",
    "! -e /app/.env",
  ]) {
    assert.ok(yml.includes(expected), `ci.yml must include ${expected}`);
  }
});

test("the release workflow starts both packaged services before uploading any ZIPs", () => {
  const yml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");
  const position = [
    "npm run package:release",
    "node --no-experimental-strip-types test/labs/release.mjs",
    "name: Upload package artifacts",
  ].map(step => yml.indexOf(step));
  assert.ok(position[0] >= 0 && position[1] > position[0] && position[2] > position[1]);
  assert.doesNotMatch(yml.slice(0, position[2]), /\bzip -[a-z]*r/, "never recursively package a runtime directory");
});

test("the launcher stays short on Windows and visits every registered case exactly once", async () => {
  const { testPlan, batches } = await import("../scripts/test-plan.mjs");
  const plan = testPlan();
  assert.ok(plan.isolated.includes("test/store.test.js"));
  const all = [...plan.isolated, ...plan.parallel];
  assert.ok(all.length > 200);
  assert.equal(plan.count, all.length);
  const upcoming = Array.from({ length: 12 }, (_, round) => plan.parallel.map(name => name + "-" + round)).flat();
  const work = batches(upcoming);
  assert.ok(work.length > 1);
  assert.deepEqual(work.flat(), upcoming);
  assert.ok(work.every(group => group.map(file => JSON.stringify(file)).join(" ").length <= 16000));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.ok(pkg.scripts.test.length < 256);
  assert.equal(pkg.scripts.test, "node scripts/run-tests.mjs");
});

test("the test plan rejects an omitted, duplicate, absent or unrecognized test", async t => {
  const { testPlan } = await import("../scripts/test-plan.mjs");
  const root = fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "pi-test-plan-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "node scripts/run-tests.mjs" } }));
  fs.mkdirSync(path.join(root, "test"));
  const isolated = ["test/one.test.mjs"], parallel = ["test/two.test.cjs", "test/three.test.js"];
  for (const file of [...isolated, ...parallel]) fs.writeFileSync(path.join(root, file), "");
  function load(extra) {
    fs.writeFileSync(path.join(root, "test/suite.json"), JSON.stringify({ isolated, parallel, ...extra }));
    return testPlan(root);
  }
  assert.equal(load().count, 3);
  assert.throws(() => load({ parallel: parallel.slice(0, 1) }), /missing from test/);
  assert.throws(() => load({ parallel: [...parallel, ...isolated] }), /Duplicate/);
  assert.throws(() => load({ parallel: [...parallel, "test/absent.test.js"] }), /missing from checkout/);
  assert.throws(() => load({ unrecognized: [] }), /Unknown test group/);
});

test("the test runner owns temporary data on success, failure and a prebuilt web run", async t => {
  const { tmpdir } = await import("node:os");
  const dir = fs.mkdtempSync(path.join(tmpdir(), "test-run-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const tmp = path.join(dir, "private");
  for (const d of ["test", "scripts", "web", "ui/node_modules/vite/bin", "private"]) {
    fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
  for (const file of ["run-tests.mjs", "test-plan.mjs"]) {
    fs.copyFileSync(path.join(ROOT, "scripts", file), path.join(dir, "scripts", file));
  }
  fs.writeFileSync(path.join(tmp, "keep"), "not part of the test");
  fs.writeFileSync(path.join(dir, "web/index.html"), "prebuilt");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node scripts/run-tests.mjs" } }));
  fs.writeFileSync(path.join(dir, "test/suite.json"), JSON.stringify({
    isolated: ["test/isolated.test.cjs"], parallel: ["test/other.test.cjs"],
  }));
  fs.writeFileSync(path.join(dir, "ui/node_modules/vite/bin/vite.js"), `
    const fs = require("node:fs");
    fs.mkdirSync(process.env.PI_REMOTE_TEST_WEB, { recursive: true });
    fs.writeFileSync(require("node:path").join(process.env.PI_REMOTE_TEST_WEB, "index.html"), "rebuilt");
    if (process.env.TEST_CASE === "build") process.exit(7);
  `);
  for (const testCase of ["isolated", "other"]) {
    fs.writeFileSync(path.join(dir, "test/" + testCase + ".test.cjs"), `
      const fs = require("node:fs");
      const tmp = require("node:os").tmpdir();
      const path = require("node:path");
      fs.writeFileSync(path.join(tmp, "leftover-${testCase}"), "mock data");
      require("node:assert/strict").equal(fs.readFileSync(path.join(process.env.PI_REMOTE_TEST_WEB, "index.html"), "utf8"), process.env.SITE);
      if (process.env.TEST_CASE === "${testCase}") process.exitCode = 1;
    `);
  }
  for (const failure of ["", "build", "isolated", "other"]) {
    const built = failure === "" || failure === "isolated";
    const env = { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, TEST_CASE: failure, SITE: built ? "prebuilt" : "rebuilt" };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ["scripts/run-tests.mjs", ...(built ? ["--built-web"] : [])],
      { cwd: dir, encoding: "utf8", env });
    assert.equal(run.status, failure === "build" ? 7 : failure ? 1 : 0, run.stdout + run.stderr);
    assert.deepEqual(fs.readdirSync(tmp), ["keep"], "remove only the runner's own temporary data");
    assert.equal(fs.readFileSync(path.join(dir, "web/index.html"), "utf8"), "prebuilt");
  }
});
