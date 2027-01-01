#!/usr/bin/env node
/**
 * Static JavaScript checks for Node entry points and the modules they load.
 *
 * Uses the TypeScript compiler installed in ui/node_modules/typescript with
 * allowJs + checkJs to catch runtime ReferenceErrors (TS2304 / TS2552),
 * TDZ use-before-declaration (TS2448), duplicate block declarations (TS2451),
 * and syntax errors across relay/, team/, deploy/, protocol/, and scripts/.
 * Enforce the complete strict check in typed server modules. Keep one
 * program so diagnostic and symbol resolution are identical at boundaries.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

/** @typedef {typeof import("../ui/node_modules/typescript/lib/typescript.js")} TypeScript */
/** @import { CompilerOptions, Diagnostic } from "../ui/node_modules/typescript/lib/typescript.js" */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const SCAN_DIRS = ["relay", "team", "deploy", "protocol", "scripts"];
const EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);
const IGNORE_REL = new Set([
  "deploy/qrcode.js",
]);

// Handwritten team code is strict by default. List the other checked
// boundaries explicitly as the rest of the relay is migrated.
const STRICT = new Set([
  "deploy/team.cjs",
  "deploy/setup-runtime.cjs",
  "deploy/lib/attach-paths.cjs",
  "deploy/lib/attach-rows.cjs",
  "deploy/lib/attach-search.cjs",
  "deploy/lib/diagnostic-text.cjs",
  "deploy/lib/local-config.cjs",
  "deploy/lib/personal-config.cjs",
  "deploy/lib/personal-data.cjs",
  "deploy/lib/personal-diagnostics.cjs",
  "deploy/lib/personal-folders.cjs",
  "deploy/lib/personal-move.cjs",
  "deploy/lib/personal-network.cjs",
  "deploy/lib/personal-runtime.cjs",
  "deploy/lib/runtime-archive.cjs",
  "deploy/lib/storage-diagnostics.cjs",
  "relay/api/content.js",
  "relay/api/filePrivacy.js",
  "relay/api/host.js",
  "relay/api/lifecycle.js",
  "relay/api/mcp.js",
  "relay/api/models.js",
  "relay/api/operations.js",
  "relay/api/profile.js",
  "relay/api/queries.js",
  "relay/api/replies.js",
  "relay/api/schedules.js",
  "relay/api/sessionFiles.js",
  "relay/api/settings.js",
  "relay/catalogDatabase.js",
  "relay/catalogImports.js",
  "relay/catalogInventory.js",
  "relay/catalogRows.js",
  "relay/catalogStore.js",
  "relay/dirLock.js",
  "relay/fileCache.js",
  "relay/inbox.js",
  "relay/inspectData.js",
  "relay/inspectHistory.js",
  "relay/metadata.js",
  "relay/operationLedger.js",
  "relay/personalData.js",
  "relay/prefs.js",
  "relay/purge.js",
  "relay/queueFrames.js",
  "relay/readiness.js",
  "relay/receipts.js",
  "relay/retention.js",
  "relay/roster.js",
  "relay/schedule.js",
  "relay/scheduleFile.js",
  "relay/scheduleHandoff.js",
  "relay/scheduleRecord.js",
  "relay/scheduleRecovery.js",
  "relay/scheduleStore.js",
  "relay/sendLedger.js",
  "relay/sessionChanges.js",
  "relay/sessionCleanup.js",
  "relay/sessionPages.js",
  "relay/wire.js",
  "relay/viewerFlow.js",
  "relay/storageStatus.js",
  "relay/store.js",
  "relay/store/fileNames.js",
  "relay/store/methods.js",
  "relay/store/pressure.js",
  "relay/store/recovery.js",
  "relay/store/removal.js",
  "relay/store/reverse.js",
  "relay/store/roomDirectory.js",
  "relay/store/searchPrivacy.js",
  "relay/store/segmentOwnership.js",
  "relay/store/startup.js",
  "relay/store/tail.js",
  "relay/usage.js",
  "relay/util.js",
  "relay/web.js",
  "relay/webEncoding.js",
  "relay/webHeaders.js",
  "relay/webIndex.js",
  "scripts/android-toolchain.mjs",
  "scripts/build-android.mjs",
  "scripts/check-js-refs.mjs",
  "scripts/sign-android.mjs",
]);

/** @param {string} file */
const relative = file => path.relative(ROOT, file).replaceAll(path.sep, "/");

/** @param {string} name */
function isStrict(name) {
  if (!name.startsWith("team/")) return STRICT.has(name);
  // The JS mirrors have the same basename as their .mts sources. Check
  // the sources strictly, the mirrors for references, and use
  // check:protocol for byte-for-byte parity with generated output.
  return !(name.startsWith("team/protocol/") && name.endsWith(".mjs") &&
    fs.existsSync(path.join(ROOT, name.slice(0, -4) + ".mts")));
}

// High-signal diagnostic codes that indicate real ReferenceErrors / SyntaxErrors
// in plain JavaScript without demanding full JSDoc type annotations.
const FATAL_SEMANTIC_CODES = new Set([
  2300, // Duplicate identifier
  2304, // Cannot find name 'X'
  2393, // Duplicate function implementation
  2448, // Block-scoped variable used before its declaration (TDZ)
  2451, // Cannot redeclare block-scoped variable
  2552, // Cannot find name 'X'. Did you mean 'Y'?
  2662, // Cannot find name 'X'. Did you mean the static member ...?
  2663, // Cannot find name 'X'. Did you mean the instance member ...?
]);

/** @param {string} dirAbs @param {string[]} out */
function walkFiles(dirAbs, out) {
  if (!fs.existsSync(dirAbs)) return;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      const rel = relative(full);
      const serverType = rel.endsWith(".mts") && isStrict(rel);
      if ((serverType || EXTENSIONS.has(path.extname(entry.name))) && !IGNORE_REL.has(rel)) out.push(full);
    }
  }
}

/** @returns {TypeScript} */
function loadTypeScript() {
  const uiPkgReq = createRequire(path.join(ROOT, "ui", "package.json"));
  try {
    return uiPkgReq("typescript");
  } catch (err) {
    console.error(
      "check-js-refs: unable to load typescript from ui/node_modules. Run `npm --prefix ui ci` first.",
    );
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  }
}

/** @param {TypeScript} ts @param {Diagnostic} diag */
function formatDiagnostic(ts, diag) {
  const msg = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
  if (!diag.file) return `TS${diag.code}: ${msg}`;
  const rel = relative(diag.file.fileName);
  const pos = diag.file.getLineAndCharacterOfPosition(diag.start ?? 0);
  return `${rel}:${pos.line + 1}:${pos.character + 1} - error TS${diag.code}: ${msg}`;
}

function main() {
  const ts = loadTypeScript();
  /** @type {string[]} */
  const files = [];
  for (const dir of SCAN_DIRS) {
    walkFiles(path.join(ROOT, dir), files);
  }
  files.sort();

  const typeRoots = [path.join(ROOT, "node_modules", "@types"), path.join(ROOT, "ui", "node_modules", "@types")];
  /** @type {CompilerOptions} */
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    moduleDetection: ts.ModuleDetectionKind.Force,
    lib: ["lib.esnext.d.ts"],
    typeRoots,
    types: ["node"],
    skipLibCheck: true,
    allowSyntheticDefaultImports: true,
  };

  const program = ts.createProgram(files, compilerOptions);
  const failures = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
    .map(d => formatDiagnostic(ts, d));
  let checkedStrictly = 0;

  for (const file of files) {
    const sf = program.getSourceFile(file);
    const name = relative(file);
    if (!sf) {
      failures.push(`${name}: source missing from the compiler program`);
      continue;
    }
    const strict = isStrict(name);
    if (strict) checkedStrictly++;
    for (const d of program.getSyntacticDiagnostics(sf)) {
      failures.push(formatDiagnostic(ts, d));
    }
    for (const d of program.getSemanticDiagnostics(sf)) {
      if (strict || FATAL_SEMANTIC_CODES.has(d.code)) {
        failures.push(formatDiagnostic(ts, d));
      }
    }
  }

  if (failures.length > 0) {
    console.error(
      `check-js-refs: found ${failures.length} issue(s) across ${files.length} files:`,
    );
    for (const line of failures) console.error("  " + line);
    process.exit(1);
  }

  console.log(
    `check-js-refs: OK (${files.length} files, ${checkedStrictly} strict, across ${SCAN_DIRS.join(", ")})`,
  );
}

main();
