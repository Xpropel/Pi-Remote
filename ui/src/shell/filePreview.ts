/**
 * 聊天里的文件路径判定与解析：Markdown 行内代码、Markdown 链接、正文裸路径与工具卡共用，
 * 避免命令 / URL / 普通标识符误判（新界面 PiProse / PaneContainer 用）。
 *
 * P7 B3a：旧界面"点路径 → 右侧 Agent Window 文件 tab"的 openFilePreview、兼容导出 useFilePreviewRequest / FilePreviewRequest
 * 随 shell/agentWindow.ts、旧 Inspector 一起删了；新界面点文件开 PaneContainer 的文件页（读取仍走本机 get_file，cwd 监狱在后端）。
 */

export interface FileTarget {
  /** 去掉行号/协议后的文件路径（交给 get_file） */
  path: string
  /** 1-based 起始行号（可选） */
  line?: number
  /** 1-based 结束行号（可选，始终 > line） */
  endLine?: number
}

export type BareFileRefSegment =
  | { kind: "text"; text: string }
  | { kind: "file"; raw: string; target: FileTarget }

/** 行内代码与正文裸路径里可识别的文件扩展名。只用于判断“像不像文件”，不限制 get_file。 */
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

/** 没有扩展名、但几乎总是文件的常见名字（小写比较）。 */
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

/** 无扩展名的 dotfile 白名单；.map / .toString 这类成员访问不会被当成文件。 */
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
 * 行号后缀：支持 `:12`、`:12:5`、`:12-20`、`:12:5-20:10`、`#L12`、`#L12-L20`、`#L12-20`、`#L12C5-L20C10`。
 * 行号只影响代码视图定位与高亮，get_file 需要的是纯路径。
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

/** 解码 `file:///...` 或 `file://localhost/...`；拒绝远端 UNC 主机。 */
function decodeFileUri(raw: string): string | null {
  const match = /^file:\/\/([^/?#]*)(\/[^?#]*)/i.exec(raw)
  if (!match) return null
  const host = match[1].toLowerCase()
  if (host && host !== "localhost") return null
  const decoded = safeDecodeURIComponent(match[2])
  if (!decoded) return null
  // Windows 盘符 URI：`file:///D:/pi-myself/AGENTS.md` → `D:/pi-myself/AGENTS.md`
  if (/^\/[a-z]:\//i.test(decoded)) return decoded.slice(1)
  return decoded
}

/** 把文件路径和可选行号范围编码成规范字符串（供 ui.file / openFile 传递）。 */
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

/** 去掉包裹引号与 `:12` / `:12-20` / `#L12-L20` 行号，得到可交给 get_file 的路径。 */
export function normalizeFileTarget(value: unknown): string {
  if (typeof value !== "string") return ""
  const text = unwrapQuotes(value)
  return extractLineSuffix(text).path
}

/**
 * 工具卡的结构化 path：只挡空串、换行与 URL，不要求扩展名（后端可能读无扩展名文件）。
 * 允许空格——工具参数里的路径是可信结构，不是一段自然语言。
 */
export function filePathTarget(value: unknown): string | null {
  const text = normalizeFileTarget(value)
  if (!text || text.length > 240) return null
  if (/[\r\n\u0000]/.test(text)) return null
  if (URL_PREFIX.test(text)) return null
  return text
}

/** 解析路径 + 可选行号范围（支持 `foo.ts:10-20`、`foo.ts#L10-L20`、`file:///...#L10`）。 */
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
 * Markdown 行内代码里的路径判定：
 *  - 有白名单扩展名（可带目录）或常见无扩展名文件；
 *  - 拒绝 URL、命令行、通配符、普通标识符与纯版本号。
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
 * Markdown 链接的本地文件目标解析：
 *  - 支持 `file:///abs/path#L10-L20`、`file:///D:/dir/a.md#L5`
 *  - 支持相对路径 `./README.md`、`extension/src/bridge.ts#L10-L20`、`docs/my%20note.md`
 *  - 支持本地绝对路径 `/Users/a/foo.ts`、`D:/pi-myself/AGENTS.md`
 *  - 严格拒绝 `http(s):` / `mailto:` / `javascript:` / `data:` / `//host/...` 等协议或外部 URL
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

  // 显式外部协议（http://, https://, javascript:, data:, mailto: 等）一律放手；Windows 盘符 `D:/` 与裸文件名 `app.ts:10` 放行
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
 * 切分回复正文里未加反引号的裸文件路径（必须含 `/` 或 `\` 或 `file://` 前缀，避免误伤 `Node.js` / `v2.2.0`）。
 * 跳过 URL（http/https/mailto/git@）并自动剥离尾随中英文标点。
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
    // URL 分支整体跳过，不拆它的路径尾巴
    if (/^(?:https?:\/\/|mailto:|ftp:\/\/|ssh:\/\/|git@)/i.test(rawMatched)) continue
    // 紧挨在字母/数字/下划线/@ 后面（例如 `foo/bar` 里的半截、或 `user@host/file.ts`）或 `://` 后面不切
    if (start > 0) {
      const prev = text[start - 1]
      if (/[A-Za-z0-9_@]/.test(prev)) continue
      if (start >= 3 && text.slice(start - 3, start) === "://") continue
    }
    // 去掉尾随句号/逗号/冒号等标点（但保留有效行号后缀 `:12` / `:12-20`）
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

/** 解析在预览 Markdown 文件内点击的相对链接（仅对 `./` 与 `../` 按当前文件所在目录拼接）。 */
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
 * 在当前会话的工具调用记录里反查短文件名 / 后缀路径（如 `PiApprovalCard.tsx` → `ui/src/.../PiApprovalCard.tsx`）。
 * 显式相对 `./` / `../` 或绝对路径保持原样；命中时保留原行号范围。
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
  // 1. 精确命中（完全一致）
  for (const cand of candidates) {
    const normCand = normalizeSlash(cand).replace(/^(?:\.\/)+/, "")
    if (normCand === normReq) return formatFileTarget(cand, parsed.line, parsed.endLine)
  }
  // 2. 大小写敏感后缀命中（优先最近一次工具调用触碰的文件）
  const suffix = `/${normReq}`
  for (const cand of candidates) {
    const normCand = normalizeSlash(cand).replace(/^(?:\.\/)+/, "")
    if (normCand.endsWith(suffix)) return formatFileTarget(cand, parsed.line, parsed.endLine)
  }
  // 3. 大小写不敏感后缀兜底（Windows 路径常见）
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

