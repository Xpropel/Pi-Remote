/**
 * Automatic prefetching of files referenced in model replies (file_cache_put) and write invalidation (file_cache_invalidate).
 *
 * Transport and safety rules:
 *   - Triggered asynchronously only when an assistant message finishes (message_end), staggered at 25ms, never blocking live conversation events;
 *   - At most 8 files prefetched per reply, max 512 KB per file (larger files are fetched on demand via get_file, up to 5 MB);
 *   - Strictly goes through the resolveFileInRoot / readFileInRoot path jail; only uploads regular UTF-8 text or small images inside cwd, skipping out-of-bounds or binary files;
 *   - Never prefetches plaintext to the relay for encrypted rooms (contentReady / roomKeyCache);
 *   - Deduplicates locally by (roomId, realPath, file identity and revision) for 4 minutes to avoid re-uploading unchanged files;
 *   - Sends file_cache_invalidate immediately after write/edit tools finish so stale content is not served within the 5-minute TTL.
 */

import * as fs from "node:fs";
import { fileReadContext, resolveFileInRoot, readFileInRoot } from "./diag";
import { previewTarget } from "./session-files";

export const PREFETCH_MAX_FILES_PER_MSG = 8;
export const PREFETCH_MAX_BYTES = 512 * 1024;
export const PREFETCH_DEDUPE_MS = 4 * 60 * 1000;
const PREFETCH_STAGGER_MS = 25;
const PREFETCH_LOCAL_CACHE_MAX = 128;

const PREFETCH_EXTENSIONS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs",
  "json", "jsonc", "json5", "jsonl", "ndjson",
  "md", "mdx", "markdown", "rst", "org", "tex", "bib",
  "css", "scss", "sass", "less", "styl", "html", "htm", "vue", "svelte", "astro",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "properties", "env",
  "sh", "bash", "zsh", "fish", "ps1", "psm1", "psd1", "bat", "cmd",
  "py", "pyi", "ipynb", "rb", "go", "rs", "java", "kt", "kts", "scala", "swift",
  "c", "cc", "cpp", "cxx", "h", "hpp", "hh", "cs", "csproj", "sln", "fs", "fsx",
  "lua", "pl", "pm", "php", "r", "ex", "exs", "erl", "clj", "dart", "zig", "sol", "nix",
  "proto", "graphql", "gql", "prisma", "sql", "xml", "plist", "svg", "csv", "tsv",
  "txt", "text", "log", "lock", "diff", "patch", "gradle", "cmake", "mk", "tf", "tfvars", "hcl",
  "service", "socket", "timer", "desktop",
  "png", "jpg", "jpeg", "gif", "webp",
]);

const PREFETCH_FILENAMES = new Set([
  "makefile", "gnumakefile", "dockerfile", "containerfile", "procfile",
  "gemfile", "rakefile", "brewfile", "vagrantfile", "caddyfile", "justfile",
  "taskfile", "jenkinsfile", "codeowners", "go.mod", "go.sum", "go.work",
  "license", "licence", "readme", "changelog", "changes", "contributing", "authors", "notice",
]);

const PREFETCH_DOTFILES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".npmrc", ".nvmrc", ".yarnrc",
  ".prettierrc", ".prettierignore", ".eslintrc", ".eslintignore", ".editorconfig",
  ".dockerignore", ".bashrc", ".zshrc", ".profile", ".env",
]);

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "str_replace", "create_file"]);
const LINE_SUFFIX_RE = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i;
const URL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript|vbscript|blob|about):)/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const WIN_DRIVE_RE = /^[a-z]:[/\\]/i;
const SHELL_META_RE = /[|&;<>$`*?{}\[\]()=!\u0000-\u001f]/;
const DOMAIN_SEG_RE = /^[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai|cn|edu|gov|co|me|xyz|tv|gg)$/i;

function decodeFileUriLocal(raw: string): string | null {
  const noHash = raw.split("#")[0].split("?")[0];
  const m = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(noHash);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (host && host !== "localhost") return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (/^\/[a-z]:\//i.test(decoded)) return decoded.slice(1);
  return decoded;
}

function cleanRefCandidate(raw: string, allowSpaces: boolean): string | null {
  let text = String(raw || "").trim();
  if (!text || text.length > 240) return null;
  if (text.length > 1 && ((text[0] === '"' && text.endsWith('"')) || (text[0] === "'" && text.endsWith("'")))) {
    text = text.slice(1, -1).trim();
  }
  if (/^file:/i.test(text)) {
    const decoded = decodeFileUriLocal(text);
    if (!decoded) return null;
    text = decoded;
  } else {
    if (text.startsWith("#") || text.startsWith("//") || /^www\./i.test(text) || URL_SCHEME_RE.test(text)) return null;
    const hashIdx = text.indexOf("#");
    if (hashIdx >= 0) text = text.slice(0, hashIdx);
    const queryIdx = text.indexOf("?");
    if (queryIdx >= 0) text = text.slice(0, queryIdx);
    if (allowSpaces && text.includes("%")) {
      try { text = decodeURIComponent(text); } catch { return null; }
    }
  }
  text = text.replace(LINE_SUFFIX_RE, "").trim();
  if (SCHEME_RE.test(text) && !WIN_DRIVE_RE.test(text)) return null;
  if (!text || text.length > 240 || /[\r\n\u0000]/.test(text)) return null;
  if (!allowSpaces && /\s/.test(text)) return null;
  if (SHELL_META_RE.test(text) || text.startsWith("-")) return null;
  const norm = text.replace(/\\/g, "/");
  const slash = norm.indexOf("/");
  if (slash > 0 && DOMAIN_SEG_RE.test(norm.slice(0, slash))) return null;
  const base = norm.split("/").pop() || "";
  if (!base || base === "." || base === "..") return null;
  const lower = base.toLowerCase();
  if (PREFETCH_FILENAMES.has(lower) || PREFETCH_DOTFILES.has(lower) || /^\.env(?:\..+)?$/i.test(base)) return text;
  const extMatch = /\.([A-Za-z0-9]+)$/.exec(base);
  if (!extMatch || !PREFETCH_EXTENSIONS.has(extMatch[1].toLowerCase())) return null;
  if (/^\d+(?:\.\d+)+$/.test(base)) return null;
  return text;
}

/** Strip fenced code blocks (```...``` / ~~~...~~~) so only file references in reply prose are scanned. */
function stripFencedCodeBlocks(markdown: string): string {
  const lines = String(markdown || "").split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!fenceChar) {
      if (m) {
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        continue;
      }
      out.push(line);
    } else if (m && m[1][0] === fenceChar && m[1].length >= fenceLen && /^\s*$/.test(line.slice(m[0].length))) {
      fenceChar = "";
      fenceLen = 0;
    }
  }
  return out.join("\n");
}

/** Extract referenced file paths from assistant reply Markdown (Markdown links, inline code, bare prose paths). */
export function extractFileRefsFromText(markdown: string, limit: number = PREFETCH_MAX_FILES_PER_MSG): string[] {
  const body = stripFencedCodeBlocks(markdown);
  if (!body.trim()) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | null) => {
    if (!candidate || results.length >= limit) return;
    const key = candidate.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!key || seen.has(key)) return;
    seen.add(key);
    results.push(candidate);
  };

  // 1. Markdown links [label](href)
  const linkRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(body)) !== null && results.length < limit) {
    if (m[0].startsWith("!")) continue;
    const rawHref = m[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
    push(cleanRefCandidate(rawHref, true));
  }

  // 2. Inline code `path/to/file.ts:10-20`
  const codeRe = /`([^`\r\n]{1,240})`/g;
  while ((m = codeRe.exec(body)) !== null && results.length < limit) {
    push(cleanRefCandidate(m[1], false));
  }

  // 3. Bare paths in prose (must contain `/`, `\`, or `file://`; skips text already covered by links and inline code)
  const plain = body.replace(linkRe, " ").replace(codeRe, " ");
  if (plain.includes("/") || plain.includes("\\")) {
    const bareRe =
      /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|file:\/\/[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|(?:[A-Za-z]:[\\/]|~\/|\.\.?[\\/]|\/|[A-Za-z0-9._-]+[\\/])[A-Za-z0-9._\\/#:@+-]+/gi;
    while ((m = bareRe.exec(plain)) !== null && results.length < limit) {
      const raw = m[0];
      if (/^(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)/i.test(raw)) continue;
      const start = m.index;
      if (start > 0 && /[A-Za-z0-9_@]/.test(plain[start - 1])) continue;
      if (start >= 3 && plain.slice(start - 3, start) === "://") continue;
      const trimmed = raw.replace(/[.,;:!?]+$/, "");
      if (!trimmed || /^[^/\\]+@/.test(trimmed)) continue;
      if (!/^file:/i.test(trimmed) && !trimmed.includes("/") && !trimmed.includes("\\")) continue;
      push(cleanRefCandidate(trimmed, false));
    }
  }

  return results;
}

function extractToolPathsFromArgs(args: any): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "file"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  }
  return out;
}

function resolveRefWithToolHints(refPath: string, toolPaths: string[]): string {
  const normReq = refPath.replace(/\\/g, "/");
  if (normReq.startsWith("/") || WIN_DRIVE_RE.test(normReq) || normReq.startsWith("./") || normReq.startsWith("../")) {
    return refPath;
  }
  const suffix = "/" + normReq;
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (normCand === normReq || normCand.endsWith(suffix)) return cand;
  }
  const suffixLower = suffix.toLowerCase();
  const reqLower = normReq.toLowerCase();
  for (const cand of toolPaths) {
    const normCand = cand.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").toLowerCase();
    if (normCand === reqLower || normCand.endsWith(suffixLower)) return cand;
  }
  return refPath;
}

function isRoomEncryptedOnBridge(bridge: any): boolean {
  if (!bridge || bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms?.has(bridge.roomId)) return true;
  if (typeof bridge.contentReady === "function" && bridge.contentReady()) return true;
  if (bridge.roomId && bridge.roomKeyCache && bridge.roomKeyCache.has(bridge.roomId)) return true;
  return false;
}

function extractAssistantTextAndToolPaths(message: any): { text: string; toolPaths: string[] } {
  if (!message || typeof message !== "object") return { text: "", toolPaths: [] };
  if (typeof message.content === "string") return { text: message.content, toolPaths: [] };
  if (!Array.isArray(message.content)) return { text: "", toolPaths: [] };
  const textParts: string[] = [];
  const toolPaths: string[] = [];
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      textParts.push(block.text);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.arguments) {
      for (const p of extractToolPathsFromArgs(block.arguments)) toolPaths.push(p);
    } else if ((block.type === "toolCall" || block.type === "tool_use") && block.input) {
      for (const p of extractToolPathsFromArgs(block.input)) toolPaths.push(p);
    }
  }
  return { text: textParts.join("\n\n"), toolPaths: toolPaths.reverse() };
}

/**
 * When an assistant message finishes, asynchronously prefetch referenced files into the relay's 5-minute in-memory cache.
 */
export function bridgePrefetchMessageFiles(bridge: any, message: any) {
  if (!bridge) return;
  if (!bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!message || message.role !== "assistant") return;
  if (isRoomEncryptedOnBridge(bridge)) return;

  const { text, toolPaths } = extractAssistantTextAndToolPaths(message);
  if (!text) return;
  const refs = extractFileRefsFromText(text, PREFETCH_MAX_FILES_PER_MSG);
  if (!refs.length) return;

  const roomId = String(bridge.roomId);
  const cwd = String(bridge.cwd);
  const platform = bridge.platform || process.platform;
  const socket = bridge.ws;
  const generation = bridge.shareGeneration;
  const epoch = bridge.gen;
  const current = () => bridge.authed && bridge.ws === socket && !bridge.shareBlocked &&
    bridge.shareGeneration === generation && bridge.gen === epoch && bridge.roomId === roomId &&
    bridge.cwd === cwd && !isRoomEncryptedOnBridge(bridge);
  const dedupeMap: Map<string, { revision: string; uploadedAt: number }> =
    bridge.prefetchedFiles || (bridge.prefetchedFiles = new Map());

  refs.forEach((rawRef, idx) => {
    const timer = setTimeout(() => {
      if (!current()) return;
      const targetRef = resolveRefWithToolHints(rawRef, toolPaths);
      let real: string;
      let revision: string;
      let context;
      try {
        previewTarget(bridge, { sessionId: roomId, cwd });
        context = { ...fileReadContext(bridge), maxBytes: PREFETCH_MAX_BYTES };
        real = resolveFileInRoot(cwd, targetRef, platform, context);
        const st = fs.lstatSync(real, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n || st.size > PREFETCH_MAX_BYTES) return;
        revision = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join("/");
      } catch {
        return;
      }
      const cacheKey = `${roomId}\0${real}`;
      const now = Date.now();
      const prev = dedupeMap.get(cacheKey);
      if (prev && prev.revision === revision && now - prev.uploadedAt < PREFETCH_DEDUPE_MS) {
        return;
      }
      let file: any;
      try {
        file = readFileInRoot(cwd, targetRef, platform, context);
      } catch {
        return;
      }
      // Re-check connection state after reading from disk.
      if (!current()) return;
      const sent = bridge.send({
        type: "file_cache_put",
        room: roomId,
        cwd,
        path: targetRef,
        ...(file && file.resolvedPath ? { resolvedPath: file.resolvedPath } : {}),
        file,
      });
      if (sent === false) return;
      if (dedupeMap.size >= PREFETCH_LOCAL_CACHE_MAX) {
        const oldestKey = dedupeMap.keys().next().value;
        if (oldestKey !== undefined) dedupeMap.delete(oldestKey);
      }
      dedupeMap.set(cacheKey, { revision, uploadedAt: now });
    }, idx * PREFETCH_STAGGER_MS);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  });
}

/**
 * Immediately notify the relay to invalidate the 5-minute temporary cache for files modified by local write/edit tools.
 */
export function bridgeInvalidateFileCacheForTool(bridge: any, event: any) {
  if (!bridge || !bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!event || event.isError || isRoomEncryptedOnBridge(bridge)) return;
  try { previewTarget(bridge, { sessionId: bridge.roomId, cwd: bridge.cwd }); } catch { return; }
  const toolName = String(event.toolName || event.name || "").trim().toLowerCase();
  if (!MUTATING_FILE_TOOLS.has(toolName)) return;
  const paths = [
    ...extractToolPathsFromArgs(event.args),
    ...extractToolPathsFromArgs(event.input),
  ];
  if (!paths.length) return;
  const dedupeMap: Map<string, any> | undefined = bridge.prefetchedFiles;
  const platform = bridge.platform || process.platform;
  let invalidate = paths;
  for (const p of paths) {
    try {
      const real = resolveFileInRoot(bridge.cwd, p, platform, { ...fileReadContext(bridge), exactPathOnly: true });
      dedupeMap?.delete(bridge.roomId + "\0" + real);
    } catch {
      // A removed, moved, or private path need not cross the wire.
      // Invalidate the workspace as a whole, including previous aliases.
      dedupeMap?.clear();
      invalidate = [];
      break;
    }
  }
  bridge.send({
    type: "file_cache_invalidate",
    room: bridge.roomId,
    cwd: bridge.cwd,
    paths: invalidate,
  });
}
