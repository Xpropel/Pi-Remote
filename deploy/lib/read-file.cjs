/**
 * Device-level read-only file access (same contract as `readFileInRoot` in `extension/src/diag.ts`).
 * Used by `deploy/attach.cjs` to handle `get_file` for archived/unloaded sessions or when no active extension room exists:
 *   - Strict path jail: relative/absolute paths and symlinks cannot escape the allowed root
 *   - On ENOENT for relative paths, runs a bounded suffix lookup inside root and includes `resolvedPath` in the response
 *   - Text up to 5 MB (UTF-8 boundary-safe truncation), images up to 5 MB (base64); rejects directories and binary files
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const FILE_MAX_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const FILE_TEXT_MIME = {
  txt: "text/plain", text: "text/plain", log: "text/plain", ini: "text/plain", conf: "text/plain", cfg: "text/plain", toml: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  json: "application/json", jsonc: "application/json", json5: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript", jsx: "text/plain",
  ts: "text/plain", tsx: "text/plain", mts: "text/plain", cts: "text/plain",
  css: "text/css", scss: "text/plain", less: "text/plain", html: "text/html", htm: "text/html",
  vue: "text/plain", svelte: "text/plain", xml: "application/xml", svg: "image/svg+xml",
  yml: "application/yaml", yaml: "application/yaml", csv: "text/csv", tsv: "text/tab-separated-values",
  sh: "text/x-shellscript", bash: "text/x-shellscript", zsh: "text/x-shellscript", ps1: "text/plain", bat: "text/plain", cmd: "text/plain",
  py: "text/x-python", rb: "text/plain", php: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", swift: "text/plain", dart: "text/plain", lua: "text/plain",
  c: "text/plain", h: "text/plain", cpp: "text/plain", hpp: "text/plain", cs: "text/plain",
  sql: "text/plain", env: "text/plain", diff: "text/x-diff", patch: "text/x-diff",
};

const FILE_SUFFIX_SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target",
  "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

class FileReadError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function pathApiFor(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function cleanWinPath(value, platform) {
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root, target, platform = process.platform) {
  const pa = pathApiFor(platform);
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

function mimeForFile(name) {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

function fileAccessError(e) {
  const c = e && e.code;
  if (c === "ENOENT" || c === "ENOTDIR") return new FileReadError("not_found", "File not found");
  if (c === "EACCES" || c === "EPERM") return new FileReadError("unsupported", "Permission denied when reading this file");
  if (c === "ELOOP") return new FileReadError("unsupported", "Symlink loop; unable to read this file");
  return new FileReadError("internal", "Failed to read file: " + String((e && e.message) || e));
}

function findFileBySuffixInRoot(rootReal, requested, platform) {
  const norm = String(requested || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "..")) return null;
  const needle = parts.join("/");
  const needleLower = needle.toLowerCase();
  const pa = pathApiFor(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let ciHit = null;
  const queue = [{ dir: rootReal, relPrefix: "", depth: 0 }];

  const verifyFile = (full) => {
    try {
      const real = fs.realpathSync(full);
      if (!pathWithin(rootReal, real, platform)) return null;
      if (!fs.statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  while (queue.length > 0 && visited < FILE_SUFFIX_MAX_ENTRIES && Date.now() <= deadline) {
    const cur = queue.shift();
    if (!cur) break;
    let entries;
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) break;
      const name = String((entry && entry.name) || "");
      if (!name) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      const full = pa.join(cur.dir, name);
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (rel === needle || rel.endsWith("/" + needle)) {
          const verified = verifyFile(full);
          if (verified) return verified;
        } else if (!ciHit) {
          const relLower = rel.toLowerCase();
          if (relLower === needleLower || relLower.endsWith("/" + needleLower)) {
            const verified = verifyFile(full);
            if (verified) ciHit = verified;
          }
        }
      }
      if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
      }
    }
  }
  return ciHit;
}

function resolveRootReal(wantRoot, platform) {
  const pa = pathApiFor(platform);
  try {
    return fs.realpathSync(wantRoot);
  } catch {
    return pa.resolve(wantRoot);
  }
}

function resolveFileInRoot(root, requested, platform = process.platform) {
  if (typeof requested !== "string" || !requested.trim()) throw new FileReadError("bad_args", "get_file requires path");
  if (requested.indexOf("\0") >= 0) throw new FileReadError("bad_args", "path contains invalid characters");
  if (requested.length > 4096) throw new FileReadError("bad_args", "path is too long");
  const wantRoot = String(root || "");
  if (!wantRoot.trim()) throw new FileReadError("not_ready", "Current session has no cwd; cannot restrict file scope");
  const rootReal = resolveRootReal(wantRoot, platform);
  const pa = pathApiFor(platform);
  const candidate = pa.isAbsolute(requested) ? pa.resolve(requested) : pa.resolve(rootReal, requested);
  const lexicalInside = pathWithin(rootReal, candidate, platform);
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch (e) {
    if (!lexicalInside) throw new FileReadError("cwd_not_allowed", "Path out of bounds: only files inside the current session directory can be read");
    if (e && e.code === "ENOENT" && !pa.isAbsolute(requested)) {
      const found = findFileBySuffixInRoot(rootReal, requested, platform);
      if (found) return found;
    }
    throw fileAccessError(e);
  }
  if (!pathWithin(rootReal, real, platform)) throw new FileReadError("cwd_not_allowed", "Path out of bounds: symlink points outside the current session directory");
  return real;
}

function readFdBytes(fd, max) {
  const len = Math.max(0, Math.min(Number(max) || 0, FILE_MAX_BYTES));
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, off);
    if (!n) break;
    off += n;
  }
  return off === len ? buf : buf.subarray(0, off);
}

function decodeUtf8Prefix(buf, cutTail) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    if (!cutTail) return null;
    for (let cut = 1; cut <= 3 && cut < buf.length; cut++) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      } catch {}
    }
    return null;
  }
}

function readFileInRoot(root, requested, platform = process.platform) {
  const real = resolveFileInRoot(root, requested, platform);
  const pa = pathApiFor(platform);
  let resolvedPath;
  if (typeof requested === "string" && !pa.isAbsolute(requested)) {
    const rootReal = resolveRootReal(String(root || ""), platform);
    const relPosix = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const reqNorm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (relPosix && relPosix !== reqNorm && (platform !== "win32" || relPosix.toLowerCase() !== reqNorm.toLowerCase())) {
      resolvedPath = relPosix;
    }
  }
  let fd;
  try {
    fd = fs.openSync(real, "r");
  } catch (e) {
    throw fileAccessError(e);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new FileReadError("unsupported", "Only regular files can be read (directories, pipes, and device files are not supported)");
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0) throw new FileReadError("internal", "Unable to determine file size");
    const name = path.basename(real);
    const info = mimeForFile(name);
    if (info.kind === "image") {
      if (size > FILE_MAX_BYTES) {
        throw new FileReadError("payload_too_large", `Image is too large (${size} bytes, limit ${FILE_MAX_BYTES} bytes); refusing to return a truncated image`);
      }
      const buf = readFdBytes(fd, size);
      return {
        name,
        mimeType: info.mimeType,
        size: buf.length,
        encoding: "base64",
        data: buf.toString("base64"),
        truncated: false,
        ...(resolvedPath ? { resolvedPath } : {}),
      };
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    if (buf.includes(0)) throw new FileReadError("unsupported", "Binary files cannot be previewed (only UTF-8 text and png/jpeg/gif/webp images are supported)");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new FileReadError("unsupported", "Not a UTF-8 text file; binary preview is not supported");
    return {
      name,
      mimeType: info.mimeType,
      size,
      encoding: "utf8",
      data,
      truncated,
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

module.exports = {
  FILE_MAX_BYTES,
  FileReadError,
  mimeForFile,
  resolveFileInRoot,
  readFileInRoot,
};
