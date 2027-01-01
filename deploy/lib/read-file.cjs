// Generated from extension/src/read-file.ts. Run npm run build:extension.
"use strict";
/** Shared by the live extension and attach. The build also emits deploy/lib/read-file.cjs.
 * Resolve and authorize both the requested name and the file behind it.
 * No caller may pass a process cwd as a substitute for the selected workspace. */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
class FileReadError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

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
  ".ssh", ".gnupg", ".aws", ".pi", "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

function filePathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function cleanWinPath(value, platform) {
  if (platform === "darwin" && /^\/(?:tmp|var|etc)(?:$|\/)/.test(value)) return "/private" + value;
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root, target, platform = process.platform) {
  const pa = filePathApi(platform);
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
  if (c === "EACCES" || c === "EPERM") return new FileReadError("fs_denied", "Permission denied when reading this file");
  if (c === "ELOOP") return new FileReadError("unsupported", "Symlink loop; unable to read this file");
  return e instanceof FileReadError ? e : new FileReadError("internal", "Failed to read file");
}

function privateFile() {
  return new FileReadError("fs_denied", "Private configuration and credentials cannot be previewed");
}

/** These names have well-known credential semantics anywhere in a tree.
 * Plain config.json, auth.json and settings.json are ordinary project files
 * unless they belong to the selected installation or a Pi profile. */
function privateFileName(file) {
  const key = file.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.netrc|\.pypirc|\.git-credentials|pi-remote\.env|pi-remote-device\.key\.json(?:\.[0-9]+\.tmp)?|\.pi-remote-device\.key\.json\.tmp-[^/]+|pi-remote-credentials-[a-f0-9-]+\.tmp|\.(?:auth|settings|models|mcp|mcp-auth)\.json\.tmp-[^/]+)(?:~)?$/i.test(key) ||
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.pi\/agent)\//i.test(key) ||
    /(?:^|\/)(?:\.docker\/config\.json|\.kube\/config|\.git\/config|\.pi\/(?:auth|settings|models|mcp)\.json)(?:[.~][^/]*)?$/i.test(key);
}

/** Recompute protected targets for every preview so changing a symlink,
 * rotating a device identity, or switching the install cannot leave an
 * old file authorized. Only inspect locally configured private paths. */
function filePrivacy(root, platform, options) {
  const pa = filePathApi(platform);
  const env = options.env || process.env;
  const profile = options.agentDir || env.PI_CODING_AGENT_DIR;
  const installs = [options.deployRoot, env.PI_REMOTE_DEPLOY_ROOT];
  const files = [
    options.envFile, options.keyFilePath, options.attachFile, options.logFile,
    env.PI_REMOTE_PI_ENV_FILE, env.PI_REMOTE_ENV, env.PI_REMOTE_ENV_FILE, env.ATTACH_ENV_FILE,
    env.PI_REMOTE_DEVICE_KEY_FILE, env.PI_REMOTE_ATTACH_FILE, env.PI_REMOTE_LOG,
  ];
  const dirs = [env.PI_REMOTE_DATA_DIR];
  const envFile = options.envFile || env.PI_REMOTE_PI_ENV_FILE || env.PI_REMOTE_ENV;
  if (envFile && !installs.some(Boolean)) installs.push(pa.dirname(envFile));
  for (const base of installs) {
    if (!base) continue;
    files.push(pa.join(base, "relay", "config.json"), pa.join(base, "team", "config.json"));
    dirs.push(pa.join(base, "data"));
  }
  for (const name of ["auth.json", "models.json", "settings.json", "mcp.json"]) {
    if (profile) files.push(pa.join(profile, name));
    files.push(pa.join(root, ".pi", name));
  }
  if (profile) {
    for (const name of ["pi-remote.json", "pi-remote.env", "remote-attach.json", "pi-remote-sync.log", "mcp-auth.json", "mcp.log"]) {
      files.push(pa.join(profile, name));
    }
    dirs.push(pa.join(profile, "sessions"));
  }
  const key = (file) => {
    const value = cleanWinPath(pa.resolve(file), platform);
    return platform === "win32" ? value.toLowerCase() : value;
  };
  const collect = (items) => {
    const paths = new Set();
    for (const file of items) {
      if (typeof file !== "string" || !file) continue;
      const normalized = key(file);
      if (paths.has(normalized)) continue;
      paths.add(normalized);
      try { paths.add(key(fs.realpathSync.native(file))); } catch {}
    }
    return [...paths];
  };
  const protectedFiles = collect(files);
  // Atomic profile writes stage data next to the target under
  // .<basename>.tmp-*. This also covers custom identity and env paths.
  const staging = protectedFiles.map(p => pa.join(pa.dirname(String(p)), "." + pa.basename(String(p)) + ".tmp-"));
  const protectedDirs = collect(dirs);
  return (file) => {
    const value = key(file);
    if (privateFileName(value) ||
        protectedFiles.some(p => value === p || value.startsWith(p + ".") || value === p + "~") ||
        staging.some(prefix => value.startsWith(prefix)) ||
        protectedDirs.some(p => pathWithin(p, value, platform))) throw privateFile();
  };
}

/** A session may live in a custom flat directory alongside project data.
 * Such history must use the scoped, revision-checked sessions interface. */
function privateSessionFile(buf) {
  const start = buf.subarray(0, 65536);
  const end = start.indexOf(10);
  const line = start.subarray(0, end < 0 ? start.length : end).toString("utf8").replace(/^\uFEFF/, "");
  if (!line.includes("session")) return false;
  try {
    const entry = JSON.parse(line);
    return entry?.type === "session" && typeof entry.id === "string" && typeof entry.cwd === "string";
  } catch { return false; }
}

/** Search only for unique relative suffixes. Never use a filesystem's
 * enumeration order as a tie breaker. Bound both work and allocation. */
function findFileBySuffixInRoot(rootReal, requested, platform, verify) {
  const norm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some(p => p === "..")) return null;
  const fold = text => platform === "win32" ? text.toLowerCase() : text;
  const needle = fold(parts.join("/"));
  const pa = filePathApi(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let match = null;
  const queue = [{ dir: rootReal, relPrefix: "", depth: 0 }];
  for (const cur of queue) {
    let dir;
    try {
      if (fs.realpathSync.native(cur.dir) !== cur.dir) continue;
      verify(cur.dir);
      dir = fs.opendirSync(cur.dir);
      for (let entry; (entry = dir.readSync());) {
        if (++visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) return null;
        const name = entry.name;
        const rel = cur.relPrefix ? cur.relPrefix + "/" + name : name;
        const full = pa.join(cur.dir, name);
        if ((entry.isFile() || entry.isSymbolicLink()) && (fold(rel) === needle || fold(rel).endsWith("/" + needle))) {
          let real;
          try {
            verify(full);
            real = fs.realpathSync.native(full);
            if (!pathWithin(rootReal, real, platform)) continue;
            verify(real);
            if (!fs.lstatSync(real).isFile()) continue;
          } catch { continue; }
          if (match && match !== real) return null;
          match = real;
        }
        if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
          queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
        }
      }
    } catch { /* Inaccessible and private directories are not candidates. */ }
    finally { try { dir?.closeSync(); } catch {} }
  }
  return match;
}

function locatePreview(root, requested, platform, options) {
  if (typeof requested !== "string" || !requested.trim()) throw new FileReadError("bad_args", "get_file requires path");
  if (/[\x00-\x1f\x7f]/.test(requested)) throw new FileReadError("bad_args", "path contains invalid characters");
  if (requested.length > 4096) throw new FileReadError("bad_args", "path is too long");
  const pa = filePathApi(platform);
  if (!root || !pa.isAbsolute(root)) throw new FileReadError("not_ready", "Current session has no absolute working directory");
  if (platform === "win32" && (/[:"*?<>|]/.test(requested.replace(/^[a-z]:[\\/]/i, "")) ||
      requested.split(/[\\/]+/).some(s => s !== "." && s !== ".." && (/[. ]$/.test(s) || /^(?:aux|nul|con|prn|com\d|lpt\d)(?:\.|$)/i.test(s))))) {
    throw new FileReadError("bad_args", "Invalid Windows file name");
  }
  let rootReal;
  try { rootReal = fs.realpathSync.native(root); } catch (error) { throw fileAccessError(error); }
  const absolute = pa.isAbsolute(requested);
  const candidate = pa.resolve(rootReal, requested);
  if (!pathWithin(rootReal, candidate, platform) && !(absolute && pathWithin(root, candidate, platform))) {
    throw new FileReadError("cwd_not_allowed", "Only files inside the selected workspace can be read");
  }
  const verify = filePrivacy(rootReal, platform, options);
  verify(candidate);
  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch (error) {
    if (error.code === "ENOENT" && !absolute && !options.exactPathOnly) real = findFileBySuffixInRoot(rootReal, requested, platform, verify);
    if (!real) throw fileAccessError(error);
    return { real, rootReal, source: real };
  }
  if (!pathWithin(rootReal, real, platform)) throw new FileReadError("cwd_not_allowed", "Link points outside the selected workspace");
  verify(real);
  return { real, rootReal, source: candidate };
}

function resolveFileInRoot(root, requested, platform = process.platform, options = Object.create(null)) {
  return locatePreview(root, requested, platform, options).real;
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

function samePreviewFile(a, b) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function readFileInRoot(root, requested, platform = process.platform, options = Object.create(null)) {
  const { real, rootReal, source } = locatePreview(root, requested, platform, options);
  const pa = filePathApi(platform);
  let resolvedPath;
  if (!pa.isAbsolute(requested)) {
    const rel = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const req = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (rel && rel !== req && (platform !== "win32" || rel.toLowerCase() !== req.toLowerCase())) resolvedPath = rel;
  }
  const changed = () => new FileReadError("revision_conflict", "File changed during preview. Try opening it again.");
  let fd;
  try {
    const stat = fs.lstatSync(real, { bigint: true });
    if (!stat.isFile()) throw new FileReadError("unsupported", "Only regular files can be previewed");
    if (stat.nlink !== 1n) throw privateFile();
    fd = fs.openSync(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!samePreviewFile(stat, fs.fstatSync(fd, { bigint: true }))) throw changed();
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) throw new FileReadError("internal", "Unable to determine file size");
    const name = pa.basename(real);
    const info = mimeForFile(name);
    if ((info.kind === "image" && size > FILE_MAX_BYTES) || (options.maxBytes && size > options.maxBytes)) {
      throw new FileReadError("payload_too_large", "File exceeds the preview size limit");
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    if (buf.length !== Math.min(size, FILE_MAX_BYTES) || !samePreviewFile(stat, fs.fstatSync(fd, { bigint: true })) ||
        !samePreviewFile(stat, fs.lstatSync(real, { bigint: true })) ||
        fs.realpathSync.native(root) !== rootReal || fs.realpathSync.native(source) !== real) throw changed();
    if (/\.(?:nd)?jsonl?$/i.test(name) && privateSessionFile(buf)) throw privateFile();
    const base = { name, mimeType: info.mimeType, size, ...(resolvedPath ? { resolvedPath } : {}) };
    if (info.kind === "image") return { ...base, encoding: "base64", data: buf.toString("base64"), truncated: false };
    if (buf.includes(0)) throw new FileReadError("unsupported", "Binary files cannot be previewed");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new FileReadError("unsupported", "Not a UTF-8 text file");
    return { ...base, encoding: "utf8", data, truncated };
  } catch (e) {
    throw fileAccessError(e);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/** A file or entry image read never silently switches between sealed and
 * plain replies. Bind the exact request, including aliases, before any I/O. */
function previewReply(command, args, deviceId, required, key, seal) {
  if (!required && !key) {
    if (args?.binding !== undefined) throw new FileReadError("crypto_required", "This computer cannot seal the preview");
    return (data) => data;
  }
  if (!key || !deviceId || typeof args?.binding !== "string" || !/^[a-f0-9]{32}$/.test(args.binding)) {
    throw new FileReadError("crypto_required", "A matching account key and request binding are required");
  }
  if (typeof args.cwd !== "string" || !args.cwd || args.cwd.length > 4096 ||
      (command === "get_image" && (!args.sessionId || !Number.isSafeInteger(args.blockIndex)))) {
    throw new FileReadError("bad_args", "A sealed preview requires an exact target");
  }
  const target = command === "get_file" ? { path: args.path } : { entryId: args.entryId, blockIndex: args.blockIndex };
  const request = {
    type: "file.preview", command, deviceId, sessionId: args.sessionId ?? null,
    cwd: args.cwd, binding: args.binding, ...target,
  };
  return (data) => {
    const body = JSON.stringify({ ...request, data });
    if (Buffer.byteLength(body) > 7 * 1024 * 1024) {
      throw new FileReadError("payload_too_large", "Preview exceeds the sealed size limit");
    }
    return { enc: 1, ct: seal(key, body) };
  };
}

/** The live Pi verifies a switch against the computer's exact published
 * version. Neither endpoint relies on an mtime or a session ID alone. */
function sessionFileStamp(st) {
  if (!st.isFile()) throw new Error("Not a regular session file");
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, st.birthtimeNs].join("/");
}

function sessionContentTag(key, required) {
  return key ? crypto.createHash("sha256").update(key).digest("base64url") : required ? "locked" : "plain";
}

function sessionFileRevision(file, stamp, contentTag) {
  return crypto.createHash("sha256").update(JSON.stringify([file, stamp, contentTag])).digest("base64url");
}

module.exports = { FILE_MAX_BYTES, FileReadError, mimeForFile, resolveFileInRoot, readFileInRoot, previewReply, sessionFileStamp, sessionContentTag, sessionFileRevision };
