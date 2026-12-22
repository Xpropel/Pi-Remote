#!/usr/bin/env node
/**
 * Guard ensuring every test/*.test.{js,mjs,cjs} file on disk is listed in
 * package.json scripts.test (and that scripts.test contains no dead or
 * duplicate entries).
 *
 * The store heartbeat tests run before the parallel suite so unrelated
 * compilers and browser builds cannot compete with their timer probe.
 * Count test paths across both commands.
 *
 * We intentionally keep package.json scripts.test as an explicit list (rather
 * than a wildcard runner) because several regression tests verify specific
 * test filenames appear in pkg.scripts.test.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const TEST_FILE_RE = /\.test\.(js|mjs|cjs)$/;

function main() {
  const pkgPath = path.join(ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const testCmd = String(pkg?.scripts?.test || "");
  const tokens = testCmd.trim().split(/\s+/).filter(Boolean);

  const listed = [];
  const duplicates = [];
  const seen = new Set();
  for (const tok of tokens) {
    if (tok.startsWith("test/") && TEST_FILE_RE.test(tok)) {
      if (seen.has(tok)) duplicates.push(tok);
      seen.add(tok);
      listed.push(tok);
    }
  }

  const testDir = path.join(ROOT, "test");
  const onDisk = fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter((d) => d.isFile() && TEST_FILE_RE.test(d.name))
    .map((d) => `test/${d.name}`)
    .sort();
  const onDiskSet = new Set(onDisk);

  const missingFromPkg = onDisk.filter((f) => !seen.has(f));
  const missingOnDisk = listed.filter((f) => !onDiskSet.has(f));

  const problems = [];
  if (missingFromPkg.length > 0) {
    problems.push(
      `Test file(s) on disk missing from package.json scripts.test (${missingFromPkg.length}):\n` +
        missingFromPkg.map((f) => `  - ${f}`).join("\n"),
    );
  }
  if (missingOnDisk.length > 0) {
    problems.push(
      `Test file(s) in package.json scripts.test not found on disk (${missingOnDisk.length}):\n` +
        missingOnDisk.map((f) => `  - ${f}`).join("\n"),
    );
  }
  if (duplicates.length > 0) {
    problems.push(
      `Duplicate test file(s) in package.json scripts.test (${duplicates.length}):\n` +
        duplicates.map((f) => `  - ${f}`).join("\n"),
    );
  }

  if (problems.length > 0) {
    console.error("check-tests-listed: FAILED");
    for (const p of problems) console.error(p);
    process.exit(1);
  }

  console.log(
    `check-tests-listed: OK (${onDisk.length}/${onDisk.length} test files listed in package.json scripts.test)`,
  );
}

main();
