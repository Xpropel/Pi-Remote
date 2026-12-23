#!/usr/bin/env node
/**
 * Static undeclared-identifier and syntax guard for plain JS/CJS/MJS files.
 *
 * Uses the TypeScript compiler installed in ui/node_modules/typescript with
 * allowJs + checkJs to catch runtime ReferenceErrors (TS2304 / TS2552),
 * TDZ use-before-declaration (TS2448), duplicate block declarations (TS2451),
 * and syntax errors across relay/, team/, deploy/, protocol/, and scripts/.
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const SCAN_DIRS = ["relay", "team", "deploy", "protocol", "scripts"];
const EXTENSIONS = new Set([".js", ".cjs", ".mjs"]);
const IGNORE_REL = new Set([
  "deploy/qrcode.js",
]);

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

function walkFiles(dirAbs, out) {
  if (!fs.existsSync(dirAbs)) return;
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
      const rel = path.relative(ROOT, full).replace(/\\/g, "/");
      if (!IGNORE_REL.has(rel)) out.push(full);
    }
  }
}

function loadTypeScript() {
  const uiPkgReq = createRequire(path.join(ROOT, "ui", "package.json"));
  try {
    return uiPkgReq("typescript");
  } catch (err) {
    console.error(
      "check-js-refs: unable to load typescript from ui/node_modules. Run `npm --prefix ui ci` first.",
    );
    console.error(err?.message || err);
    process.exit(2);
  }
}

function formatDiagnostic(ts, diag) {
  const msg = ts.flattenDiagnosticMessageText(diag.messageText, "\n");
  if (!diag.file) return `TS${diag.code}: ${msg}`;
  const rel = path.relative(ROOT, diag.file.fileName).replace(/\\/g, "/");
  const pos = diag.file.getLineAndCharacterOfPosition(diag.start ?? 0);
  return `${rel}:${pos.line + 1}:${pos.character + 1} - error TS${diag.code}: ${msg}`;
}

function main() {
  const ts = loadTypeScript();
  const files = [];
  for (const dir of SCAN_DIRS) {
    walkFiles(path.join(ROOT, dir), files);
  }
  files.sort();

  const typeRoots = [path.join(ROOT, "ui", "node_modules", "@types")];
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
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
  const failures = [];

  for (const file of files) {
    const sf = program.getSourceFile(file);
    if (!sf) continue;
    for (const d of program.getSyntacticDiagnostics(sf)) {
      failures.push(formatDiagnostic(ts, d));
    }
    for (const d of program.getSemanticDiagnostics(sf)) {
      if (FATAL_SEMANTIC_CODES.has(d.code)) {
        failures.push(formatDiagnostic(ts, d));
      }
    }
  }

  if (failures.length > 0) {
    console.error(
      `check-js-refs: found ${failures.length} JS reference/syntax issue(s) across ${files.length} files:`,
    );
    for (const line of failures) console.error("  " + line);
    process.exit(1);
  }

  console.log(
    `check-js-refs: OK (${files.length} files checked across ${SCAN_DIRS.join(", ")})`,
  );
}

main();
