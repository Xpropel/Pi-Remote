/**
 * 模型回复引用文件的自动预上传（file_cache_put）与写后失效（file_cache_invalidate）。
 *
 * 传输与安全纪律：
 *   - 只在助手消息完成（message_end）时异步触发，按 25ms 错峰发送，绝不阻塞实时对话事件；
 *   - 每条回复最多预上传 8 个文件，单文件上限 512 KB（大文件留给用户点击时按需 get_file 拉取，上限 5 MB）；
 *   - 严格走 resolveFileInRoot / readFileInRoot 路径监狱，只上传 cwd 内普通 UTF-8 文本或小图，跳过越界/二进制；
 *   - 加密房间（contentReady / roomKeyCache）绝不向中转预上传明文；
 *   - 本机按 (roomId, realPath, mtimeMs, size) 在 4 分钟内去重，不重复上传未改动的文件；
 *   - 工具 write/edit 完成后立即发送 file_cache_invalidate，避免 5 分钟内读到旧内容。
 */

import * as fs from "node:fs";
import { resolveFileInRoot, readFileInRoot } from "./diag";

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

/** 去掉围栏代码块（```...``` / ~~~...~~~），只扫描回复正文里的文件引用。 */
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

/** 从助手回复 Markdown 文本中提取引用的文件路径（Markdown 链接、行内代码、正文裸路径）。 */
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

  // 1. Markdown 链接 [label](href)
  const linkRe = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(body)) !== null && results.length < limit) {
    if (m[0].startsWith("!")) continue;
    const rawHref = m[1].trim().replace(/^<|>$/g, "").split(/\s+/)[0];
    push(cleanRefCandidate(rawHref, true));
  }

  // 2. 行内代码 `path/to/file.ts:10-20`
  const codeRe = /`([^`\r\n]{1,240})`/g;
  while ((m = codeRe.exec(body)) !== null && results.length < limit) {
    push(cleanRefCandidate(m[1], false));
  }

  // 3. 正文裸路径（必须含 `/` 或 `\` 或 `file://`；跳过链接与行内代码已覆盖的文本）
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
  if (!bridge) return true;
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
 * 助手消息结束时，异步将回复中引用的文件预上传到中转端 5 分钟临时内存缓存。
 */
export function bridgePrefetchMessageFiles(bridge: any, message: any) {
  if (!bridge || bridge.noFileCache) return;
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
  const dedupeMap: Map<string, { mtimeMs: number; size: number; uploadedAt: number }> =
    bridge.prefetchedFiles || (bridge.prefetchedFiles = new Map());

  refs.forEach((rawRef, idx) => {
    const timer = setTimeout(() => {
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId || bridge.cwd !== cwd) return;
      if (isRoomEncryptedOnBridge(bridge)) return;
      const targetRef = resolveRefWithToolHints(rawRef, toolPaths);
      let real: string;
      let st: fs.Stats;
      try {
        real = resolveFileInRoot(cwd, targetRef, platform);
        st = fs.statSync(real);
      } catch {
        return;
      }
      if (!st.isFile() || st.size > PREFETCH_MAX_BYTES) return;
      const cacheKey = `${roomId}\0${real}`;
      const now = Date.now();
      const prev = dedupeMap.get(cacheKey);
      if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && now - prev.uploadedAt < PREFETCH_DEDUPE_MS) {
        return;
      }
      let file: any;
      try {
        file = readFileInRoot(cwd, targetRef, platform);
      } catch {
        return;
      }
      // 再次检查连接状态（读盘后）
      if (!bridge.authed || bridge.noFileCache || bridge.roomId !== roomId) return;
      bridge.send({
        type: "file_cache_put",
        room: roomId,
        cwd,
        path: targetRef,
        ...(file && file.resolvedPath ? { resolvedPath: file.resolvedPath } : {}),
        file,
      });
      if (dedupeMap.size >= PREFETCH_LOCAL_CACHE_MAX) {
        const oldestKey = dedupeMap.keys().next().value;
        if (oldestKey !== undefined) dedupeMap.delete(oldestKey);
      }
      dedupeMap.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, uploadedAt: now });
    }, idx * PREFETCH_STAGGER_MS);
    if (typeof (timer as any).unref === "function") (timer as any).unref();
  });
}

/**
 * 本机 write/edit 等修改类工具执行完成后，立即通知中转失效对应文件的 5 分钟临时缓存。
 */
export function bridgeInvalidateFileCacheForTool(bridge: any, event: any) {
  if (!bridge || bridge.noFileCache || !bridge.authed || !bridge.roomId || !bridge.cwd) return;
  if (!event || event.isError) return;
  const toolName = String(event.toolName || event.name || "").trim().toLowerCase();
  if (!MUTATING_FILE_TOOLS.has(toolName)) return;
  const paths = [
    ...extractToolPathsFromArgs(event.args),
    ...extractToolPathsFromArgs(event.input),
  ];
  if (!paths.length) return;
  const dedupeMap: Map<string, any> | undefined = bridge.prefetchedFiles;
  if (dedupeMap && dedupeMap.size > 0) {
    const platform = bridge.platform || process.platform;
    for (const p of paths) {
      try {
        const real = resolveFileInRoot(bridge.cwd, p, platform);
        dedupeMap.delete(`${bridge.roomId}\0${real}`);
      } catch {}
    }
  }
  bridge.send({
    type: "file_cache_invalidate",
    room: bridge.roomId,
    cwd: bridge.cwd,
    paths,
  });
}
