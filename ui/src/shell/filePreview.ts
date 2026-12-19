/**
 * File path detection and parsing in chat: shared across Markdown inline code, Markdown links, bare prose paths, and tool cards
 * to avoid false positives on commands / URLs / plain identifiers (used by PiProse / PaneContainer).
 *
 * P7 B3a: legacy openFilePreview / useFilePreviewRequest / FilePreviewRequest (right-side Agent Window file tab) were removed
 * with shell/agentWindow.ts and legacy Inspector; new UI opens PaneContainer's file pane (reads via `get_file`, cwd jail on backend).
 */

export interface FileTarget {
  /** File path stripped of line numbers / protocol (passed to `get_file`). */
  path: string
  /** 1-based start line (optional). */
  line?: number
  /** 1-based end line (optional, always > line). */
  endLine?: number
}

export type BareFileRefSegment =
  | { kind: "text"; text: string }
  | { kind: "file"; raw: string; target: FileTarget }

/** File extensions recognized inside inline code and bare prose paths. Only decides "looks like a file"; does not restrict `get_file`. */
const FILE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "jsonl",
  "ndjson",
  "md",
  "mdx",
  "markdown",
  "rst",
  "org",
  "tex",
  "bib",
  "css",
  "scss",
  "sass",
  "less",
  "styl",
  "html",
  "htm",
  "vue",
  "svelte",
  "astro",
  "hbs",
  "ejs",
  "pug",
  "twig",
  "jinja",
  "j2",
  "tmpl",
  "tpl",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "properties",
  "env",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "psm1",
  "psd1",
  "bat",
  "cmd",
  "awk",
  "sed",
  "py",
  "pyi",
  "ipynb",
  "rb",
  "gemspec",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "groovy",
  "scala",
  "swift",
  "m",
  "mm",
  "c",
  "cc",
  "cpp",
  "cxx",
  "h",
  "hpp",
  "hh",
  "cs",
  "csproj",
  "sln",
  "fs",
  "fsi",
  "fsx",
  "lua",
  "pl",
  "pm",
  "php",
  "r",
  "ex",
  "exs",
  "erl",
  "hrl",
  "clj",
  "cljs",
  "cljc",
  "edn",
  "hs",
  "ml",
  "mli",
  "dart",
  "zig",
  "sol",
  "nix",
  "proto",
  "graphql",
  "gql",
  "prisma",
  "sql",
  "xml",
  "xsd",
  "xsl",
  "xslt",
  "plist",
  "svg",
  "csv",
  "tsv",
  "txt",
  "text",
  "log",
  "lock",
  "diff",
  "patch",
  "pem",
  "crt",
  "key",
  "gradle",
  "cmake",
  "mk",
  "make",
  "mak",
  "ninja",
  "bzl",
  "bazel",
  "tf",
  "tfvars",
  "hcl",
  "cue",
  "rego",
  "ron",
  "kdl",
  "xcconfig",
  "pbxproj",
  "entitlements",
  "strings",
  "xcstrings",
  "arb",
  "po",
  "pot",
  "service",
  "socket",
  "timer",
  "desktop",
  "wgsl",
  "glsl",
  "vert",
  "frag",
  "hlsl",
  "metal",
  "shader",
  "asm",
  "wat",
  "wasm",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "pdf",
  "rtf",
  "docx",
  "xlsx",
  "pptx",
])

/** Common extensionless filenames (lowercase comparison). */
const KNOWN_FILENAMES = new Set([
  "makefile",
  "gnumakefile",
  "dockerfile",
  "containerfile",
  "procfile",
  "gemfile",
  "rakefile",
  "brewfile",
  "vagrantfile",
  "caddyfile",
  "justfile",
  "taskfile",
  "earthfile",
  "tiltfile",
  "podfile",
  "cartfile",
  "fastfile",
  "jenkinsfile",
  "berksfile",
  "puppetfile",
  "codeowners",
  "go.mod",
  "go.sum",
  "go.work",
  "license",
  "licence",
  "copying",
  "readme",
  "changelog",
  "changes",
  "contributing",
  "authors",
  "notice",
])

/** Extensionless dotfile allowlist; avoids matching member accesses like `.map` / `.toString`. */
const KNOWN_DOTFILES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".npmrc",
  ".nvmrc",
  ".yarnrc",
  ".prettierrc",
  ".prettierignore",
  ".eslintrc",
  ".eslintignore",
  ".babelrc",
  ".browserslistrc",
  ".editorconfig",
  ".dockerignore",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".profile",
  ".vimrc",
  ".env",
])

/**
 * Line suffixes: supports `:12`, `:12:5`, `:12-20`, `:12:5-20:10`, `#L12`, `#L12-L20`, `#L12-20`, `#L12C5-L20C10`.
 * Line numbers only control code-view jump/highlight; `get_file` receives the bare path.
 */
const LINE_SUFFIX = /(?::(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?|#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?)$/i
const HASH_LINE_ONLY = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i
const URL_PREFIX = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:mailto|tel|data|javascript|vbscript|blob|file):|www\.)/i
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i
const WINDOWS_DRIVE_PREFIX = /^[a-z]:[/\\]/i
const DOMAIN_FIRST_SEG = /^[a-z0-9-]+\.(?:com|net|org|io|dev|app|ai|cn|edu|gov|co|me|xyz|tv|gg)$/i
const SHELL_META = /[|&;<>$`*?{}\[\]()=!\u0000-\u001f]/
const DOTFILE = /^\.(?=[A-Za-z])[A-Za-z0-9._-]*$/

function unwrapQuotes(raw: string): string {
  let text = raw.trim()
  if (text.length > 1) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' || first === "'" || first === "`") && first === last) {
      text = text.slice(1, -1).trim()
    }
  }
  return text
}

function parseLineNums(startRaw?: string, endRaw?: string): { line?: number; endLine?: number } {
  if (!startRaw) return {}
  const line = Number.parseInt(startRaw, 10)
  if (!Number.isFinite(line) || line < 1) return {}
  if (!endRaw) return { line }
  const endLine = Number.parseInt(endRaw, 10)
  if (!Number.isFinite(endLine) || endLine <= line) return { line }
  return { line, endLine }
}

function extractLineSuffix(text: string): { path: string; line?: number; endLine?: number } {
  const match = LINE_SUFFIX.exec(text)
  if (!match) return { path: text.trim() }
  const startRaw = match[1] ?? match[3]
  const endRaw = match[2] ?? match[4]
  const path = text.slice(0, match.index).trim()
  const lines = parseLineNums(startRaw, endRaw)
  return { path, ...lines }
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

/** Decode `file:///...` or `file://localhost/...`; reject remote UNC hosts. */
function decodeFileUri(raw: string): string | null {
  const match = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(raw)
  if (!match) return null
  const host = match[1].toLowerCase()
  if (host && host !== "localhost") return null
  const decoded = safeDecodeURIComponent(match[2])
  if (!decoded) return null
  // Windows drive-letter URI: `file:///D:/pi-myself/AGENTS.md` -> `D:/pi-myself/AGENTS.md`.
  if (/^\/[a-z]:\//i.test(decoded)) return decoded.slice(1)
  return decoded
}

/** Encode file path and optional line range into canonical string (for `ui.file` / `openFile`). */
export function formatFileTarget(path: string, line?: number, endLine?: number): string {
  const clean = path.trim()
  if (!clean) return ""
  if (line == null || !Number.isFinite(line) || line < 1) return clean
  const start = Math.trunc(line)
  if (endLine != null && Number.isFinite(endLine) && Math.trunc(endLine) > start) {
    return `${clean}#L${start}-L${Math.trunc(endLine)}`
  }
  return `${clean}#L${start}`
}

/** Strip wrapping quotes and `:12` / `:12-20` / `#L12-L20` suffixes to get a path suitable for `get_file`. */
export function normalizeFileTarget(value: unknown): string {
  if (typeof value !== "string") return ""
  const text = unwrapQuotes(value)
  return extractLineSuffix(text).path
}

/**
 * Structured `path` from tool cards: reject only empty strings, newlines, and URLs; allow extensionless files.
 * Spaces are allowed because tool parameters are structured input, not natural language.
 */
export function filePathTarget(value: unknown): string | null {
  const text = normalizeFileTarget(value)
  if (!text || text.length > 240) return null
  if (/[\r\n\u0000]/.test(text)) return null
  if (URL_PREFIX.test(text)) return null
  return text
}

/** Parse path + optional line range (supports `foo.ts:10-20`, `foo.ts#L10-L20`, `file:///...#L10`). */
export function parseFileTarget(value: unknown): FileTarget | null {
  if (typeof value !== "string") return null
  const unwrapped = unwrapQuotes(value)
  if (!unwrapped) return null
  if (/^file:/i.test(unwrapped)) return parseFileLinkTarget(unwrapped)
  const extracted = extractLineSuffix(unwrapped)
  const path = filePathTarget(extracted.path)
  if (!path) return null
  return extracted.line != null ? { path, line: extracted.line, ...(extracted.endLine != null ? { endLine: extracted.endLine } : {}) } : { path }
}

function baseNameOf(path: string): string {
  const parts = path.split(/[/\\]/)
  return parts[parts.length - 1] || ""
}

function startsWithDomainSegment(path: string): boolean {
  const normalized = path.replace(/\\/g, "/")
  const slash = normalized.indexOf("/")
  if (slash <= 0) return false
  const first = normalized.slice(0, slash)
  return DOMAIN_FIRST_SEG.test(first)
}

/**
 * Path detection inside Markdown inline code:
 *  - Has allowlisted extension (optionally with directory) or common extensionless filename;
 *  - Rejects URLs, shell commands, wildcards, plain identifiers, and bare version strings.
 */
export function looksLikeFilePath(value: string, options?: { allowSpaces?: boolean }): boolean {
  const text = filePathTarget(value)
  if (!text) return false
  if (!options?.allowSpaces && /\s/.test(text)) return false
  if (SHELL_META.test(text)) return false
  if (text.startsWith("-")) return false
  if (text.startsWith("//")) return false
  if (startsWithDomainSegment(text)) return false
  const base = baseNameOf(text)
  if (!base || base === "." || base === "..") return false
  if (KNOWN_FILENAMES.has(base.toLowerCase())) return true
  if (DOTFILE.test(base)) {
    if (KNOWN_DOTFILES.has(base.toLowerCase())) return true
    if (/^\.env(?:\..+)?$/i.test(base)) return true
  }
  const match = /\.([A-Za-z0-9]+)$/.exec(base)
  if (!match) return false
  if (!FILE_EXTENSIONS.has(match[1].toLowerCase())) return false
  if (/^\d+(?:\.\d+)+$/.test(base)) return false
  return true
}

/**
 * Resolve local file targets from Markdown links:
 *  - Supports `file:///abs/path#L10-L20`, `file:///D:/dir/a.md#L5`
 *  - Supports relative `./README.md`, `extension/src/bridge.ts#L10-L20`, `docs/my%20note.md`
 *  - Supports absolute `/Users/a/foo.ts`, `D:/pi-myself/AGENTS.md`
 *  - Strictly rejects `http(s):` / `mailto:` / `javascript:` / `data:` / `//host/...` protocols and external URLs
 */
export function parseFileLinkTarget(href: string | undefined): FileTarget | null {
  const raw = (href ?? "").trim()
  if (!raw || raw.startsWith("#") || raw.startsWith("//")) return null

  const hashIdx = raw.indexOf("#")
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const hash = hashIdx >= 0 ? raw.slice(hashIdx) : ""
  const hashMatch = hash ? HASH_LINE_ONLY.exec(hash) : null
  const hashLines = hashMatch ? parseLineNums(hashMatch[1], hashMatch[2]) : {}

  if (/^file:/i.test(beforeHash)) {
    const decoded = decodeFileUri(beforeHash)
    if (!decoded) return null
    const extracted = extractLineSuffix(decoded)
    const cleanPath = filePathTarget(extracted.path)
    if (!cleanPath) return null
    const line = hashLines.line ?? extracted.line
    const endLine = hashLines.line != null ? hashLines.endLine : extracted.endLine
    return line != null ? { path: cleanPath, line, ...(endLine != null ? { endLine } : {}) } : { path: cleanPath }
  }

  // Skip explicit external schemes (http://, https://, javascript:, data:, mailto:, etc.); allow Windows drive `D:/` and bare filenames `app.ts:10`.
  if (URL_PREFIX.test(beforeHash)) return null

  const queryIdx = beforeHash.indexOf("?")
  const rawPath = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash
  const decodedPath = safeDecodeURIComponent(rawPath)
  if (!decodedPath) return null
  const extracted = extractLineSuffix(decodedPath)
  if (SCHEME_PREFIX.test(extracted.path) && !WINDOWS_DRIVE_PREFIX.test(extracted.path)) return null
  if (!looksLikeFilePath(extracted.path, { allowSpaces: true })) return null
  const cleanPath = filePathTarget(extracted.path)
  if (!cleanPath) return null
  const line = hashLines.line ?? extracted.line
  const endLine = hashLines.line != null ? hashLines.endLine : extracted.endLine
  return line != null ? { path: cleanPath, line, ...(endLine != null ? { endLine } : {}) } : { path: cleanPath }
}

const BARE_REF_SCAN =
  /(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|file:\/\/[^\s"'<>()[\]{}\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+|(?:[A-Za-z]:[\\/]|~\/|\.\.?[\\/]|\/|[A-Za-z0-9._-]+[\\/])[A-Za-z0-9._\\/#:@+-]+/gi
const TRAILING_PUNCT = /[.,;:!?]+$/

/**
 * Split un-backticked bare file paths in prose (must include `/`, `\`, or `file://` to avoid matching `Node.js` / `v2.2.0`).
 * Skips URLs (http/https/mailto/git@) and strips trailing CJK/ASCII punctuation.
 */
export function splitBareFileRefs(text: string): BareFileRefSegment[] {
  if (!text || (!text.includes("/") && !text.includes("\\"))) return [{ kind: "text", text }]
  const segments: BareFileRefSegment[] = []
  let cursor = 0
  BARE_REF_SCAN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BARE_REF_SCAN.exec(text)) !== null) {
    const rawMatched = match[0]
    const start = match.index
    // Skip entire URL match without splitting its path tail.
    if (/^(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)/i.test(rawMatched)) continue
    // Do not split immediately after [A-Za-z0-9_@] (e.g. inside `foo/bar` or `user@host/file.ts`) or after `://`.
    if (start > 0) {
      const prev = text[start - 1]
      if (/[A-Za-z0-9_@]/.test(prev)) continue
      if (start >= 3 && text.slice(start - 3, start) === "://") continue
    }
    // Trim trailing periods/commas/colons while keeping valid line suffixes like `:12` / `:12-20`.
    let candidate = rawMatched
    while (candidate.length > 0 && TRAILING_PUNCT.test(candidate)) {
      const next = candidate.replace(TRAILING_PUNCT, "")
      if (next === candidate) break
      candidate = next
    }
    if (!candidate) continue

    let target: FileTarget | null = null
    if (/^file:/i.test(candidate)) {
      target = parseFileLinkTarget(candidate)
    } else if (!/^[^/\\]+@/.test(candidate)) {
      const parsed = parseFileTarget(candidate)
      if (parsed && (parsed.path.includes("/") || parsed.path.includes("\\")) && looksLikeFilePath(parsed.path)) {
        target = parsed
      }
    }
    if (!target) continue

    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) })
    segments.push({ kind: "file", raw: candidate, target })
    cursor = start + candidate.length
  }
  if (segments.length === 0) return [{ kind: "text", text }]
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) })
  return segments
}

function normalizeSlash(value: string): string {
  return value.replace(/\\/g, "/")
}

function isAbsoluteFilePath(path: string): boolean {
  return path.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(path)
}

/** Resolve relative links clicked inside a previewed Markdown file (`./` and `../` only, joined against current file directory). */
export function resolveRelativeFilePath(baseFilePath: string, rawTarget: string): string {
  const parsed = parseFileTarget(rawTarget)
  if (!parsed) return rawTarget
  const link = normalizeSlash(parsed.path)
  if (!link.startsWith("./") && !link.startsWith("../")) {
    return formatFileTarget(parsed.path, parsed.line, parsed.endLine)
  }
  const base = normalizeSlash(baseFilePath)
  const slash = base.lastIndexOf("/")
  const dir = slash >= 0 ? base.slice(0, slash) : ""
  const absolute = dir.startsWith("/") || WINDOWS_DRIVE_PREFIX.test(dir)
  const driveMatch = /^([A-Za-z]:)(?:\/(.*))?$/.exec(dir)
  const prefix = driveMatch ? driveMatch[1] : dir.startsWith("/") ? "/" : ""
  const baseParts = (driveMatch ? (driveMatch[2] ?? "") : dir.replace(/^\/+/, "")).split("/").filter(Boolean)
  const linkParts = link.split("/").filter(Boolean)
  const stack = [...baseParts]
  for (const part of linkParts) {
    if (part === ".") continue
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop()
      else if (!absolute) stack.push("..")
    } else {
      stack.push(part)
    }
  }
  const joined = driveMatch ? `${prefix}/${stack.join("/")}` : prefix === "/" ? `/${stack.join("/")}` : stack.join("/")
  return formatFileTarget(joined || parsed.path, parsed.line, parsed.endLine)
}

export interface FileRefItemLike {
  kind: string
  blocks?: readonly {
    kind: string
    input?: Record<string, unknown>
  }[]
}

function toolPathsFromItems(items: readonly FileRefItemLike[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (!item || item.kind !== "assistant" || !Array.isArray(item.blocks)) continue
    for (let j = item.blocks.length - 1; j >= 0; j--) {
      const block = item.blocks[j]
      if (!block || block.kind !== "tool" || !block.input || typeof block.input !== "object") continue
      const input = block.input
      for (const key of ["path", "file_path", "filePath", "file"]) {
        const val = input[key]
        if (typeof val !== "string") continue
        const clean = filePathTarget(val)
        if (!clean) continue
        const norm = normalizeSlash(clean).replace(/^(?:\.\/)+/, "")
        if (!norm || seen.has(norm)) continue
        seen.add(norm)
        out.push(clean)
      }
    }
  }
  return out
}

/**
 * Resolve short filenames / suffix paths against tool-call paths in the current session (e.g. `PiApprovalCard.tsx` -> `ui/src/.../PiApprovalCard.tsx`).
 * Explicit relative (`./`, `../`) and absolute paths stay unchanged; preserves original line range on match.
 */
export function resolveFileRefFromItems(rawTarget: string, items: readonly FileRefItemLike[]): string {
  const parsed = parseFileTarget(rawTarget)
  if (!parsed) return rawTarget
  const normReq = normalizeSlash(parsed.path)
  if (isAbsoluteFilePath(normReq) || normReq.startsWith("./") || normReq.startsWith("../")) {
    return formatFileTarget(parsed.path, parsed.line, parsed.endLine)
  }
  const candidates = toolPathsFromItems(items)
  if (candidates.length === 0) return formatFileTarget(parsed.path, parsed.line, parsed.endLine)
  // 1. Exact match.
  for (const cand of candidates) {
    const normCand = normalizeSlash(cand).replace(/^(?:\.\/)+/, "")
    if (normCand === normReq) return formatFileTarget(cand, parsed.line, parsed.endLine)
  }
  // 2. Case-sensitive suffix match (prefer most recently touched file).
  const suffix = `/${normReq}`
  for (const cand of candidates) {
    const normCand = normalizeSlash(cand).replace(/^(?:\.\/)+/, "")
    if (normCand.endsWith(suffix)) return formatFileTarget(cand, parsed.line, parsed.endLine)
  }
  // 3. Case-insensitive suffix fallback (common on Windows paths).
  const suffixLower = suffix.toLowerCase()
  const reqLower = normReq.toLowerCase()
  for (const cand of candidates) {
    const normCand = normalizeSlash(cand).replace(/^(?:\.\/)+/, "").toLowerCase()
    if (normCand === reqLower || normCand.endsWith(suffixLower)) {
      return formatFileTarget(cand, parsed.line, parsed.endLine)
    }
  }
  return formatFileTarget(parsed.path, parsed.line, parsed.endLine)
}

