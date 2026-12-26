/**
 * Syntax highlighting (PLAN 4.4, D12): languages unsupported by the kit tokenizer use shiki; all colors are `--cw-syntax-*` CSS variables.
 *
 * Routing (highlightRouteOf):
 * - kit: ts / tsx / js / jsx / json / html (plus aliases such as typescript, mjs). Still uses kit's tokenizeLines + SyntaxTokens
 *   for pixel parity with gallery L1; untouched by this file.
 * - plain: empty, text, plaintext, etc. Rendered as plain text.
 * - shiki: all other languages (python, bash, go...). Calls highlightToLines; returns null for unknown languages so caller falls back to plain text.
 *
 * Lazy loading: modeled on components/ui/code-block.tsx (read-only), except shiki itself is loaded via dynamic import()
 * so the product entry chunk (index.html) does not statically bundle shiki; grammars, theme, and regex engine split into on-demand chunks.
 *
 * Theme: every color in PI_SYNTAX_THEME is a CSS variable string (shiki copies it straight to token.color), sharing SYNTAX_COLOR with kit
 * so light/dark changes follow pi-theme.css overrides of `--cw-syntax-*` without re-highlighting.
 * Tokens matching no rule get the default foreground, which toHighlightLines maps to color = undefined (inherits container text, matching kit plain).
 *
 * test/*.test.mjs runs .ts source directly in Node, so relative imports keep extensions and shiki is type-only imported.
 */
import type { BundledLanguage, ThemeRegistration, ThemedToken } from "shiki"
import { SYNTAX_COLOR, type SyntaxKind, type SyntaxLang } from "../../components/kit/diff/syntax.ts"
import { t } from "../../i18n/index.ts"

export type HighlightRoute =
  | { via: "kit"; lang: Exclude<SyntaxLang, "text"> }
  | { via: "shiki"; lang: string }
  | { via: "plain" }

export interface HighlightToken {
  text: string
  /** CSS color value, always `var(--cw-syntax-*...)`; undefined = inherit container text color */
  color?: string
  italic?: boolean
}

export type HighlightLine = HighlightToken[]

/** 6 languages and aliases supported by kit tokenizer */
const KIT_LANGS: Record<string, Exclude<SyntaxLang, "text">> = {
  ts: "ts",
  typescript: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  javascript: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  json: "json",
  html: "html",
  htm: "html",
}

const PLAIN_LANGS = new Set(["", "text", "txt", "plain", "plaintext"])

/** Normalize common aliases to canonical shiki names for caching and display; others pass straight to shiki */
const SHIKI_ALIASES: Record<string, string> = {
  py: "python",
  python3: "python",
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  golang: "go",
  yml: "yaml",
  rs: "rust",
  rb: "ruby",
  md: "markdown",
}

/** Language name -> route. Case- and whitespace-insensitive; markdown fences like "py title=a.py" take the first word only. */
export function highlightRouteOf(lang: string | null | undefined): HighlightRoute {
  const name = (lang ?? "").trim().split(/\s+/)[0].toLowerCase()
  if (PLAIN_LANGS.has(name)) return { via: "plain" }
  const kit = Object.hasOwn(KIT_LANGS, name) ? KIT_LANGS[name] : null
  if (kit) return { via: "kit", lang: kit }
  return { via: "shiki", lang: Object.hasOwn(SHIKI_ALIASES, name) ? SHIKI_ALIASES[name] : name }
}

/** Common extensionless files identified by filename */
const NAME_LANGS: Record<string, string> = {
  dockerfile: "docker",
  makefile: "make",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
}

/**
 * File path -> language name (for highlightRouteOf). Used by PiFilePane because kit langOf only knows 6 languages and treats the rest as text.
 * Returns the extension itself (shiki recognizes py / go / sh / rs aliases), or "text" when extensionless.
 */
export function highlightLangOfPath(path: string): string {
  const base = (path.split(/[\\/]/).pop() ?? "").toLowerCase()
  const byName = Object.hasOwn(NAME_LANGS, base) ? NAME_LANGS[base] : null
  if (byName) return byName
  const dot = base.lastIndexOf(".")
  if (dot <= 0 || dot === base.length - 1) return "text"
  return base.slice(dot + 1)
}

/**
 * Language -> display label shown in file view top-right "3 KB · Python" (PLAN 4.4). Keys are normalized highlightRouteOf names (6 kit + canonical shiki);
 * kit labels match PiFilePane's prior mime lookup (TypeScript, TypeScript JSX...) so gallery .ts output is unchanged.
 */
const LANG_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TypeScript JSX",
  js: "JavaScript",
  jsx: "JavaScript JSX",
  json: "JSON",
  html: "HTML",
  python: "Python",
  bash: "Shell",
  go: "Go",
  rust: "Rust",
  ruby: "Ruby",
  java: "Java",
  kotlin: "Kotlin",
  swift: "Swift",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  php: "PHP",
  lua: "Lua",
  sql: "SQL",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  vue: "Vue",
  svelte: "Svelte",
  xml: "XML",
  yaml: "YAML",
  toml: "TOML",
  ini: "INI",
  markdown: "Markdown",
  docker: "Dockerfile",
  make: "Makefile",
  nginx: "Nginx",
  diff: "Diff",
  powershell: "PowerShell",
}

/** Language name -> display label; plain variants return "Plain text"; unknown returns null (caller falls back to mime) */
export function highlightLabelOf(lang: string | null | undefined): string | null {
  const route = highlightRouteOf(lang)
  if (route.via === "plain") return t("Plain text")
  return Object.hasOwn(LANG_LABELS, route.lang) ? LANG_LABELS[route.lang] : null
}

/** Language lookup by mime for file view (from get_file); these are too generic so defer to extension */
const MIME_LABELS: Record<string, string> = {
  "text/typescript": "TypeScript",
  "text/tsx": "TypeScript JSX",
  "text/javascript": "JavaScript",
  "application/json": "JSON",
  "text/html": "HTML",
  "text/markdown": "Markdown",
}
const GENERIC_MIMES = new Set(["", "text/plain", "application/octet-stream"])

/**
 * Language label at top-right of file view: specific mimes hit the table first (gallery mock text/typescript -> TypeScript);
 * generic or unknown mimes fall back to extension (highlightLangOfPath -> highlightLabelOf), then raw mime.
 */
export function fileLangLabelOf(mime: string, path: string): string {
  const byMime = !GENERIC_MIMES.has(mime) && Object.hasOwn(MIME_LABELS, mime) ? MIME_LABELS[mime] : undefined
  return byMime ?? highlightLabelOf(highlightLangOfPath(path)) ?? (mime || t("Plain text"))
}

/** Default foreground: unmatched tokens get this value and toHighlightLines converts it to undefined */
export const PI_SYNTAX_FOREGROUND = "var(--cw-text)"

const c = (kind: SyntaxKind) => SYNTAX_COLOR[kind] as string

/** TextMate scope -> color. shiki picks rules by scope specificity (longer wins), independent of array order. */
const SCOPE_RULES: { scope: string[]; kind: SyntaxKind; italic?: boolean }[] = [
  { scope: ["comment", "punctuation.definition.comment"], kind: "comment", italic: true },
  {
    scope: ["string", "constant.character", "string.regexp", "punctuation.definition.string", "markup.inline.raw"],
    kind: "string",
  },
  { scope: ["constant.numeric"], kind: "number" },
  {
    scope: [
      "keyword",
      "storage",
      "storage.type",
      "storage.modifier",
      "constant.language",
      "variable.language",
      "support.type.primitive",
      "keyword.type",
    ],
    kind: "keyword",
  },
  { scope: ["keyword.operator", "punctuation", "meta.brace"], kind: "punct" },
  {
    scope: [
      "entity.name.function",
      "support.function",
      "variable.function",
      "meta.function-call.generic",
      "entity.name.command",
    ],
    kind: "func",
  },
  {
    scope: [
      "variable",
      "variable.other",
      "variable.parameter",
      "entity.name.type",
      "entity.name.class",
      "entity.name.namespace",
      "entity.name.package",
      "support.type",
      "support.class",
      "entity.other.inherited-class",
      "support.variable",
    ],
    kind: "ident",
  },
  { scope: ["entity.name.tag", "punctuation.definition.tag"], kind: "tag" },
  { scope: ["entity.other.attribute-name", "meta.decorator", "entity.name.function.decorator"], kind: "attr" },
]

/** shiki theme reading `--cw-syntax-*`; type "light" affects only shiki internals since all colors come from CSS variables */
export const PI_SYNTAX_THEME: ThemeRegistration = {
  name: "pi-cw-syntax",
  type: "light",
  colors: {
    "editor.background": "transparent",
    "editor.foreground": PI_SYNTAX_FOREGROUND,
  },
  settings: [
    { settings: { foreground: PI_SYNTAX_FOREGROUND } },
    ...SCOPE_RULES.map((rule) => ({
      scope: rule.scope,
      settings: { foreground: c(rule.kind), ...(rule.italic ? { fontStyle: "italic" } : {}) },
    })),
  ],
}

/** Subset of shiki token fields used by this file */
export type ShikiTokenLike = Pick<ThemedToken, "content"> & Partial<Pick<ThemedToken, "color" | "fontStyle">>

/** shiki FontStyle.Italic */
const FONT_ITALIC = 1

/**
 * shiki token lines -> HighlightLine: default foreground becomes undefined; italic bit becomes italic; adjacent same-style tokens merge.
 * Pure function, directly unit-tested in Node.
 */
export function toHighlightLines(
  lines: readonly (readonly ShikiTokenLike[])[],
  foreground: string = PI_SYNTAX_FOREGROUND,
): HighlightLine[] {
  return lines.map((line) => {
    const out: HighlightLine = []
    for (const token of line) {
      if (!token.content) continue
      const color = token.color && token.color.toLowerCase() !== foreground.toLowerCase() ? token.color : undefined
      const italic = ((token.fontStyle ?? 0) & FONT_ITALIC) !== 0 ? true : undefined
      const prev = out[out.length - 1]
      if (prev && prev.color === color && prev.italic === italic) {
        prev.text += token.content
      } else {
        out.push({ text: token.content, ...(color ? { color } : {}), ...(italic ? { italic } : {}) })
      }
    }
    return out
  })
}

type ShikiModule = typeof import("shiki")
let shikiModule: Promise<ShikiModule> | null = null

// Long unbroken lines and generated files remain readable without the
// memory or CPU cost of a second, tokenized copy.
export function canHighlightSource(code: string, lang: string) {
  if (!code || code.length > 32 * 1024 || !lang || lang.length > 64) return false
  let start = 0, lines = 1
  for (let at = 0; at < code.length; at++) {
    if (code[at] === "\n") {
      start = at + 1
      if (++lines > 600) return false
    } else if (at - start >= 2048) return false
  }
  return true
}

/** Use JavaScript regular expressions. The relay doesn't grant WebAssembly execution. */
export function loadShiki(): Promise<ShikiModule> {
  if (!shikiModule) {
    shikiModule = import("shiki").then(async module => {
      await module.getSingletonHighlighter({ engine: module.createJavaScriptRegexEngine() })
      return module
    })
  }
  return shikiModule
}

/**
 * Code + lang -> token lines colored with CSS variables (line count matches "\n" splits; \r\n normalized to \n).
 * Always uses shiki without routing: callers should check highlightRouteOf first so kit/plain languages skip this.
 * Returns null for unknown languages or shiki load failures so callers render plain text.
 */
export async function highlightToLines(code: string, lang: string): Promise<HighlightLine[] | null> {
  if (!canHighlightSource(code, lang)) return null
  const route = highlightRouteOf(lang)
  const name = route.via === "shiki" ? route.lang : route.via === "kit" ? route.lang : "text"
  const source = code.replace(/\r\n?/g, "\n")
  try {
    const shiki = await loadShiki()
    if (name !== "text" && !Object.hasOwn(shiki.bundledLanguages, name)) return null
    const result = await shiki.codeToTokens(source, { lang: name as BundledLanguage | "text", theme: PI_SYNTAX_THEME })
    const lines = toHighlightLines(result.tokens)
    if (lines.reduce((n, line) => n + line.length, 0) > 4096 ||
        lines.map(line => line.map(token => token.text).join("")).join("\n") !== source) return null
    return lines
  } catch {
    return null
  }
}
