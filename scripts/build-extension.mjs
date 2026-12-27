#!/usr/bin/env node
/**
 * Deterministic single-file assembler for the pi-remote-sync extension.
 *
 * Reads the ordered manifest of TypeScript modules under `extension/src/`,
 * merges and deduplicates top-level external `import` statements, strips
 * internal relative `./...` imports and re-exports, preserves all module
 * `export` declarations, and emits standalone `extension/pi-remote-sync.ts`.
 *
 * Usage:
 *   node scripts/build-extension.mjs          # write extension/pi-remote-sync.ts
 *   node scripts/build-extension.mjs --check  # exit 0 if up-to-date, 1 if drifted
 */
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const ROOT = path.resolve(__dirname, "..");
export const SRC_DIR = path.join(ROOT, "extension", "src");
export const OUT_FILE = path.join(ROOT, "extension", "pi-remote-sync.ts");

export const AUTO_GEN_BANNER =
  "// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs — DO NOT EDIT DIRECTLY.\n// Pi-Remote supports session.launch";

export const MANIFEST = [
  "constants.ts",
  "diagnostic-log.ts",
  "diagnostic-text.ts",
  "provider-failure.ts",
  "read-file.ts",
  "diag.ts",
  "auto-online.ts",
  "file-prefetch.ts",
  "dialog-approval.ts",
  "event-projection.ts",
  "account-keys.ts",
  "crypto.ts",
  "session-files.ts",
  "config-providers.ts",
  "config-io.ts",
  "config-bridge.ts",
  "pty-shell.ts",
  "bridge-dialog.ts",
  "bridge-crypto.ts",
  "bridge-manifest.ts",
  "message-preview.ts",
  "message-view.ts",
  "room-history.ts",
  "migration-source.ts",
  "room-migration.ts",
  "branch-history.ts",
  "session-tree.ts",
  "bridge-sync.ts",
  "prompt-args.ts",
  "message-delivery.ts",
  "bridge-queue.ts",
  "room-commands.ts",
  "live-preview.ts",
  "live-usage.ts",
  "bridge-commands.ts",
  "bridge-sessions.ts",
  "bridge-transport.ts",
  "bridge.ts",
  "index.ts",
];

function isRelativeSpec(spec) {
  return spec.startsWith("./") || spec.startsWith("../");
}

/**
 * Scan top-level lines of a TS source file, collecting external `import`
 * statements and stripping internal `./` or `../` imports and re-exports.
 * Handles both single-line and multi-line import/export-from statements.
 */
function stripModuleImports(source, filename) {
  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const externalImports = [];
  const outLines = [];

  let i = 0;
  let inBlockComment = false;

  while (i < lines.length) {
    const line = lines[i];

    // Track multiline block comments at column 0 so we don't misparse comments.
    if (inBlockComment) {
      outLines.push(line);
      if (line.includes("*/")) inBlockComment = false;
      i += 1;
      continue;
    }
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith("/*")) {
      outLines.push(line);
      if (!trimmedStart.includes("*/")) inBlockComment = true;
      i += 1;
      continue;
    }

    // Match top-level ES import declaration (not dynamic import() expression)
    // or top-level re-export (`export { ... } from "..."`, `export * from "..."`).
    const isTopImport = /^import(?:\s+type)?(?:\s+["']|\s+[\w*{])/.test(line);
    const isTopReexport = /^export(?:\s+type)?\s+(?:\*|\{)/.test(line);

    if (isTopImport || isTopReexport) {
      let end = i;
      let combined = line;
      // Accumulate until the statement terminates (`from "..."` or `import "..."` or `;` / closing `}`).
      while (end + 1 < lines.length && !/;\s*(?:\/\/.*)?$/.test(combined) && !/\bfrom\s+["'][^"']+["']/.test(combined)) {
        end += 1;
        combined += "\n" + lines[end];
      }

      if (isTopImport) {
        const fromMatch = combined.match(/\bfrom\s+["']([^"']+)["']\s*;?\s*(?:\/\/.*)?$/);
        const sideEffectMatch = !fromMatch && combined.match(/^import\s+["']([^"']+)["']\s*;?\s*(?:\/\/.*)?$/);
        const spec = fromMatch ? fromMatch[1] : sideEffectMatch ? sideEffectMatch[1] : null;
        if (!spec) {
          throw new Error(`Unrecognized top-level import statement in ${filename}:${i + 1}:\n${combined}`);
        }
        if (!isRelativeSpec(spec)) {
          externalImports.push({ statement: combined.trim(), spec, filename, line: i + 1 });
        }
        i = end + 1;
        continue;
      }

      if (isTopReexport) {
        const fromMatch = combined.match(/\bfrom\s+["']([^"']+)["']\s*;?\s*(?:\/\/.*)?$/);
        if (fromMatch) {
          const spec = fromMatch[1];
          if (isRelativeSpec(spec)) {
            // Strip internal relative re-export; the originating module already exports the symbol.
            i = end + 1;
            continue;
          }
        }
        // Local `export { foo };` (no `from`) or external re-export: preserve verbatim.
        for (let k = i; k <= end; k += 1) outLines.push(lines[k]);
        i = end + 1;
        continue;
      }
    }

    outLines.push(line);
    i += 1;
  }

  // Trim leading/trailing blank lines for clean section joining.
  while (outLines.length > 0 && outLines[0].trim() === "") outLines.shift();
  while (outLines.length > 0 && outLines[outLines.length - 1].trim() === "") outLines.pop();

  return {
    externalImports,
    body: outLines.join("\n"),
  };
}

/**
 * Parse and deduplicate external import statements across all manifest modules.
 */
function mergeExternalImports(rawImports) {
  const bySpec = new Map();

  const ensureEntry = (spec) => {
    let entry = bySpec.get(spec);
    if (!entry) {
      entry = {
        spec,
        sideEffect: false,
        defaultName: null,
        namespaceName: null,
        named: new Map(), // localName -> { imported, local, isType }
        typeOnlyNamed: new Map(),
      };
      bySpec.set(spec, entry);
    }
    return entry;
  };

  for (const item of rawImports) {
    const stmt = item.statement.replace(/;\s*(?:\/\/.*)?$/, "").trim();
    const entry = ensureEntry(item.spec);

    if (/^import\s+["']/.test(stmt)) {
      entry.sideEffect = true;
      continue;
    }

    const m = stmt.match(/^import\s+(type\s+)?([\s\S]+?)\s+from\s+["'][^"']+["']$/);
    if (!m) {
      throw new Error(`Cannot parse external import in ${item.filename}:${item.line}: ${stmt}`);
    }
    const wholeTypeOnly = !!m[1];
    let clause = m[2].trim();

    // Namespace import: `* as name`
    const nsMatch = clause.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
    if (nsMatch) {
      const name = nsMatch[1];
      if (entry.namespaceName && entry.namespaceName !== name) {
        throw new Error(
          `Conflicting namespace import for "${item.spec}": "${entry.namespaceName}" vs "${name}" (${item.filename}:${item.line})`,
        );
      }
      entry.namespaceName = name;
      continue;
    }

    // Default import (optionally followed by `, { ... }` or `, * as ...`)
    const defaultMatch = clause.match(/^([A-Za-z_$][\w$]*)(?:\s*,\s*([\s\S]+))?$/);
    if (defaultMatch && !clause.startsWith("{")) {
      const name = defaultMatch[1];
      if (entry.defaultName && entry.defaultName !== name) {
        throw new Error(
          `Conflicting default import for "${item.spec}": "${entry.defaultName}" vs "${name}" (${item.filename}:${item.line})`,
        );
      }
      entry.defaultName = name;
      clause = (defaultMatch[2] || "").trim();
      if (!clause) continue;
    }

    // Namespace after default: `* as name`
    const nsAfterDefault = clause.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)$/);
    if (nsAfterDefault) {
      const name = nsAfterDefault[1];
      if (entry.namespaceName && entry.namespaceName !== name) {
        throw new Error(
          `Conflicting namespace import for "${item.spec}": "${entry.namespaceName}" vs "${name}" (${item.filename}:${item.line})`,
        );
      }
      entry.namespaceName = name;
      continue;
    }

    // Named imports: `{ a, b as c, type D }`
    const namedMatch = clause.match(/^\{([\s\S]*)\}$/);
    if (!namedMatch) {
      throw new Error(`Unsupported import clause in ${item.filename}:${item.line}: ${stmt}`);
    }
    const specs = namedMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rawSpec of specs) {
      const sm = rawSpec.match(/^(type\s+)?([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
      if (!sm) {
        throw new Error(`Unsupported named specifier "${rawSpec}" in ${item.filename}:${item.line}`);
      }
      const isType = wholeTypeOnly || !!sm[1];
      const imported = sm[2];
      const local = sm[3] || imported;
      const targetMap = isType ? entry.typeOnlyNamed : entry.named;
      if (!isType && entry.typeOnlyNamed.has(local)) {
        entry.typeOnlyNamed.delete(local);
      }
      if (isType && entry.named.has(local)) {
        continue;
      }
      const prev = targetMap.get(local);
      if (prev && prev.imported !== imported) {
        throw new Error(
          `Conflicting named import alias "${local}" for "${item.spec}": "${prev.imported}" vs "${imported}"`,
        );
      }
      targetMap.set(local, { imported, local, isType });
    }
  }

  const lines = [];
  for (const entry of bySpec.values()) {
    const specLit = JSON.stringify(entry.spec);
    if (entry.namespaceName) {
      if (entry.defaultName) {
        lines.push(`import ${entry.defaultName}, * as ${entry.namespaceName} from ${specLit};`);
      } else {
        lines.push(`import * as ${entry.namespaceName} from ${specLit};`);
      }
    } else if (entry.defaultName && entry.named.size === 0) {
      lines.push(`import ${entry.defaultName} from ${specLit};`);
    }

    if (entry.named.size > 0) {
      const parts = Array.from(entry.named.values()).map((s) =>
        s.imported === s.local ? s.imported : `${s.imported} as ${s.local}`,
      );
      if (entry.defaultName && !entry.namespaceName) {
        lines.push(`import ${entry.defaultName}, { ${parts.join(", ")} } from ${specLit};`);
      } else {
        lines.push(`import { ${parts.join(", ")} } from ${specLit};`);
      }
    }

    if (entry.typeOnlyNamed.size > 0) {
      const parts = Array.from(entry.typeOnlyNamed.values()).map((s) =>
        s.imported === s.local ? s.imported : `${s.imported} as ${s.local}`,
      );
      lines.push(`import type { ${parts.join(", ")} } from ${specLit};`);
    }

    if (
      entry.sideEffect &&
      !entry.defaultName &&
      !entry.namespaceName &&
      entry.named.size === 0 &&
      entry.typeOnlyNamed.size === 0
    ) {
      lines.push(`import ${specLit};`);
    }
  }
  return lines;
}

/**
 * Assemble all modules in `MANIFEST` into the standalone `extension/pi-remote-sync.ts` source string.
 */
export function assembleExtension(opts = {}) {
  const srcDir = opts.srcDir || SRC_DIR;
  const manifest = opts.manifest || MANIFEST;

  if (!fs.existsSync(srcDir)) {
    throw new Error(`Extension source directory does not exist: ${srcDir}`);
  }

  // Ensure no orphan `.ts` file under extension/src/ was left out of MANIFEST.
  const diskFiles = fs
    .readdirSync(srcDir)
    .filter((f) => f.endsWith(".ts"))
    .sort();
  const manifestSet = new Set(manifest);
  const missingFromManifest = diskFiles.filter((f) => !manifestSet.has(f));
  if (missingFromManifest.length > 0) {
    throw new Error(`Unlisted files in extension/src/ not in MANIFEST: ${missingFromManifest.join(", ")}`);
  }

  const allExternalImports = [];
  const sections = [];

  for (const name of manifest) {
    const fullPath = path.join(srcDir, name);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Manifest file missing: extension/src/${name}`);
    }
    const raw = fs.readFileSync(fullPath, "utf8");
    const { externalImports, body } = stripModuleImports(raw, `extension/src/${name}`);
    allExternalImports.push(...externalImports);
    sections.push(`// ================ [source: extension/src/${name}] ================\n${body}`);
  }

  const mergedImports = mergeExternalImports(allExternalImports);
  const chunks = [AUTO_GEN_BANNER];
  if (mergedImports.length > 0) {
    chunks.push(mergedImports.join("\n"));
  }
  chunks.push(...sections);

  return chunks.join("\n\n") + "\n";
}

function firstDiffLine(expected, actual) {
  const a = expected.split("\n");
  const b = actual.split("\n");
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) {
      return { line: i + 1, expected: a[i], actual: b[i] };
    }
  }
  return null;
}

function main() {
  const check = process.argv.includes("--check");
  // Keep UI-only Docker builds, the Linux attach kit and the Pi extension
  // self-contained while maintaining one plain-text privacy filter.
  const banner = "// Generated from extension/src/diagnostic-text.ts. Run npm run build:extension.\n";
  const source = fs.readFileSync(path.join(SRC_DIR, "diagnostic-text.ts"), "utf8").replace(/\r\n/g, "\n");
  const writer = fs.readFileSync(path.join(SRC_DIR, "diagnostic-log.ts"), "utf8").replace(/\r\n/g, "\n")
    .replace('import * as fs from "node:fs";', 'const fs = require("node:fs");')
    .replace(/^export (function|const) /gm, "$1 ");
  const providerCode = fs.readFileSync(path.join(SRC_DIR, "config-providers.ts"), "utf8").replace(/\r\n/g, "\n")
    .replace(/^export (async )?function /gm, "$1function ");
  const configIo = fs.readFileSync(path.join(SRC_DIR, "config-io.ts"), "utf8").replace(/\r\n/g, "\n")
    .replace(/^import .* from "\.\/config-providers";\n/m, "")
    .replace(/^import \* as (\w+) from ("node:\w+");$/gm, "const $1 = require($2);")
    .replace(/^export function /gm, "function ");
  const reader = fs.readFileSync(path.join(SRC_DIR, "read-file.ts"), "utf8").replace(/\r\n/g, "\n")
    .replace('import { RemoteError } from "./constants";', 'class FileReadError extends Error {\n  constructor(code, message) { super(message); this.code = code; }\n}')
    .replace(/^import \* as (\w+) from ("node:\w+");$/gm, "const $1 = require($2);")
    .replace(/^export (function|const) /gm, "$1 ")
    .replace(/\bRemoteError\b/g, "FileReadError");
  const accounts = fs.readFileSync(path.join(SRC_DIR, "account-keys.ts"), "utf8").replace(/\r\n/g, "\n")
    .replace('import { PROTOCOL } from "./constants";', 'const PROTOCOL = require("../../protocol/v5.json");')
    .replace('import { editProfileFiles, readProfileDocument } from "./config-io";', 'const { editProfileFiles, readProfileDocument } = require("./config-io.cjs");')
    .replace(/^import \* as (\w+) from ("node:\w+");$/gm, "const $1 = require($2);")
    .replace(/^export (function|const) /gm, "$1 ");
  const preview = fs.readFileSync(path.join(SRC_DIR, "message-preview.ts"), "utf8").replace(/\r\n/g, "\n");
  const promptBanner = "// Generated from extension/src/prompt-args.ts. Run npm run build:extension.\n";
  const promptArgs = fs.readFileSync(path.join(SRC_DIR, "prompt-args.ts"), "utf8").replace(/\r\n/g, "\n");
  const relayPrompt = stripTypeScriptTypes(promptArgs).replace(/[ \t]+$/gm, "")
    .replace("export function validPromptArgs", "function validPromptArgs");
  const failureBanner = "// Generated from extension/src/provider-failure.ts. Run npm run build:extension.\n";
  const failures = fs.readFileSync(path.join(SRC_DIR, "provider-failure.ts"), "utf8").replace(/\r\n/g, "\n");
  const copies = [
    [path.join(ROOT, "ui/src/relay/providerFailure.generated.ts"), failureBanner + failures],
    [path.join(ROOT, "team/provider-failure.mjs"), failureBanner + stripTypeScriptTypes(failures).replace(/[ \t]+$/gm, "")],
    [path.join(ROOT, "ui/src/relay/promptArgs.generated.ts"), promptBanner + promptArgs],
    [path.join(ROOT, "relay/promptArgs.js"), promptBanner + '"use strict";\n' +
      relayPrompt + "\nmodule.exports = { validPromptArgs };\n"],
    [path.join(ROOT, "ui/src/relay/messagePreview.generated.ts"), "// Generated from extension/src/message-preview.ts. Run npm run build:extension.\n" + preview],
    [path.join(ROOT, "deploy/lib/account-keys.cjs"), "// Generated from extension/src/account-keys.ts. Run npm run build:extension.\n" +
      '"use strict";\n' + accounts + "\nmodule.exports = { readIdentityDocument, contentKeyFingerprint, heldContentKey, heldPrevContentKey, planContentKeyInstall, installContentKeyInKeyFile, wrapAckGrant, unwrapAckGrant, storeAckInKeyFile, storeRoomKeyInKeyFile, acceptAccountGrant, answerAccountRequest, observeIdentityFile };\n"],
    [path.join(ROOT, "deploy/lib/read-file.cjs"), "// Generated from extension/src/read-file.ts. Run npm run build:extension.\n" +
      '"use strict";\n' + reader + "\nmodule.exports = { FILE_MAX_BYTES, FileReadError, mimeForFile, resolveFileInRoot, readFileInRoot, previewReply, sessionFileStamp, sessionContentTag, sessionFileRevision };\n"],
    [path.join(ROOT, "deploy/lib/config-io.cjs"), "// Generated from extension/src/config-io.ts and config-providers.ts. Run npm run build:extension.\n" +
      '"use strict";\n' + providerCode + "\n" + configIo + "\nmodule.exports = { readProfileDocument, editProfileFiles, checkProfileShape, profileRuntimeOverrides, checkRuntimePatch, profileDirectories, sessionProjectKey, pinnedSessionProjects };\n"],
    [path.join(ROOT, "ui/src/relay/diagnosticText.ts"), banner + source],
    [path.join(ROOT, "deploy/lib/diagnostic-text.cjs"), banner + '"use strict";\n' +
      source.replace("export function redactDiagnosticText", "function redactDiagnosticText") +
      "\n// Shared writer from extension/src/diagnostic-log.ts\n" + writer +
      "\nmodule.exports = { redactDiagnosticText, appendPrivateLog };\n"],
  ];
  const stale = copies.filter(([file, text]) => !fs.existsSync(file) || fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") !== text);
  if (check && stale.length) throw new Error("Shared extension modules are out of sync. Run npm run build:extension.");
  const generated = assembleExtension();

  if (check) {
    if (!fs.existsSync(OUT_FILE)) {
      console.error(`FAIL: ${path.relative(ROOT, OUT_FILE)} is missing. Run: node scripts/build-extension.mjs`);
      process.exit(1);
    }
    const current = fs.readFileSync(OUT_FILE, "utf8").replace(/\r\n/g, "\n");
    if (current !== generated) {
      const diff = firstDiffLine(generated, current);
      console.error(
        `FAIL: ${path.relative(ROOT, OUT_FILE)} is out of sync with extension/src/*.ts` +
          (diff ? ` (first difference at line ${diff.line})` : "") +
          `. Run: node scripts/build-extension.mjs`,
      );
      process.exit(1);
    }
    console.log(
      `OK: ${path.relative(ROOT, OUT_FILE)} matches extension/src/*.ts (${MANIFEST.length} modules, ${generated.split("\n").length - 1} lines).`,
    );
    return;
  }

  for (const [file, text] of stale) fs.writeFileSync(file, text, "utf8");
  fs.writeFileSync(OUT_FILE, generated, "utf8");
  console.log(
    `Built ${path.relative(ROOT, OUT_FILE)} from ${MANIFEST.length} modules (${generated.split("\n").length - 1} lines).`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
