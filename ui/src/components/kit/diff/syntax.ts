/**
 * Tokenizer for SyntaxHighlight: small handwritten scanner (plan section 1 decision 7: no shiki).
 * Supports ts / tsx / js / jsx / json / html; scans the full snippet then splits on "\n" so block comments, template strings, and JSX can span lines.
 *
 * Palette (specs/ch3 section 0.4; context / add / del lines share text colors and differ only in background):
 * - keyword: import from const type as readonly undefined true ...
 * - string: string literals; JSON keys and values; HTML attribute values
 * - ident: identifiers and type names; also used for TS punctuation and numbers
 * - func: function / method names (identifier followed immediately by "(")
 * - tag / attr: HTML tag names and angle brackets / HTML attribute names
 * - comment: comments (italic)
 * - text: HTML text, JSON colons and commas (--cw-text)
 * - jsx-attr / jsx-text: JSX attribute names / JSX text (specs/ch5 section 3.3 I: attrs match ident, text olive brown, est.)
 * Colors not yet in tokens.css fall back via var(name, existing token): --cw-syntax-func, --cw-syntax-comment, --cw-syntax-punct,
 * --cw-syntax-number, --cw-syntax-jsx-attr, --cw-syntax-jsx-text (suggested values in kit-parallel/diff.md).
 */

export type SyntaxLang = "ts" | "tsx" | "js" | "jsx" | "json" | "html" | "text"

export type SyntaxKind =
  | "plain"
  | "text"
  | "keyword"
  | "string"
  | "number"
  | "comment"
  | "func"
  | "ident"
  | "punct"
  | "tag"
  | "attr"
  | "jsx-attr"
  | "jsx-text"

export interface SyntaxToken {
  kind: SyntaxKind
  text: string
}

export type SyntaxLine = SyntaxToken[]

/** Text color per token kind (CSS value, all referencing --cw-* variables); plain = inherit */
export const SYNTAX_COLOR: Record<SyntaxKind, string | undefined> = {
  plain: undefined,
  text: "var(--cw-text)",
  keyword: "var(--cw-syntax-keyword)",
  string: "var(--cw-syntax-string)",
  number: "var(--cw-syntax-number, var(--cw-syntax-ident))",
  comment: "var(--cw-syntax-comment, var(--cw-text-2))",
  func: "var(--cw-syntax-func, var(--cw-syntax-keyword))",
  ident: "var(--cw-syntax-ident)",
  punct: "var(--cw-syntax-punct, var(--cw-syntax-ident))",
  tag: "var(--cw-syntax-tag)",
  attr: "var(--cw-syntax-attr)",
  "jsx-attr": "var(--cw-syntax-jsx-attr, var(--cw-syntax-ident))",
  "jsx-text": "var(--cw-syntax-jsx-text, var(--cw-text))",
}

const KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "declare",
  "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from",
  "function", "if", "implements", "import", "in", "instanceof", "interface", "keyof", "let", "module",
  "namespace", "new", "null", "of", "override", "private", "protected", "public", "readonly", "return",
  "satisfies", "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined",
  "var", "void", "while", "yield",
])

/** Literal keywords: stay keywords even when followed by ":" (ternary `? true : false`) */
const LITERAL_KEYWORDS = new Set(["true", "false", "null", "undefined", "this", "default", "case"])

/** Contextual keywords: treated as identifiers when followed by = , ) ; ] } . (`const type = ...`) */
const CONTEXTUAL_KEYWORDS = new Set([
  "abstract", "as", "async", "declare", "from", "keyof", "module", "namespace", "of", "override",
  "readonly", "satisfies", "type",
])

/** When the previous token is one of these keywords, "<" starts JSX */
const JSX_AFTER_KEYWORDS = new Set(["return", "default", "yield", "await", "case", "else", "do", "in", "of"])

const ID_START = /[A-Za-z_$]/
const ID_PART = /[\w$]/
const SPACE = /[ \t\r\n]/
const OPERATOR = /[=+\-*/%&|^!~<>?:.@#]/
const NUMBER = /^(?:0[xXbBoO][\da-fA-F_]+n?|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?|\.\d[\d_]*(?:[eE][+-]?\d+)?)/

// JSDoc continuation (line starting with "*" or closing a block comment): diff hunks often start mid-comment with the opening inside a collapsed region (#14 line 557)
const COMMENT_CONTINUATION = /^\s*\*(?:\s|\/|$)/

export interface TokenizeOptions {
  /** Start scanning inside a block comment; if omitted, auto-detect from whether the first line looks like a JSDoc continuation (ts/tsx/js/jsx only) */
  startInComment?: boolean
}

/** Tokenize multiple lines of code; returns an array with the same length as lines */
export function tokenizeLines(lines: readonly string[], lang: SyntaxLang, options: TokenizeOptions = {}): SyntaxLine[] {
  if (lines.length === 0) return []
  const src = lines.join("\n")
  let tokens: SyntaxToken[]
  switch (lang) {
    case "ts":
    case "js":
    case "tsx":
    case "jsx": {
      const first = lines.find((l) => l.trim() !== "") ?? ""
      const startInComment = options.startInComment ?? COMMENT_CONTINUATION.test(first)
      tokens = scanScript(src, lang === "tsx" || lang === "jsx", startInComment)
      break
    }
    case "json":
      tokens = scanJson(src)
      break
    case "html":
      tokens = scanHtml(src)
      break
    default:
      tokens = [{ kind: "plain", text: src }]
  }
  const out = splitLines(tokens)
  while (out.length < lines.length) out.push([])
  return out.slice(0, lines.length)
}

/** Tokenize a code snippet (may contain newlines) */
export function tokenize(code: string, lang: SyntaxLang, options?: TokenizeOptions): SyntaxLine[] {
  return tokenizeLines(code.split("\n"), lang, options)
}

function splitLines(tokens: SyntaxToken[]): SyntaxLine[] {
  const lines: SyntaxLine[] = [[]]
  for (const t of tokens) {
    const parts = t.text.split("\n")
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push([])
      if (!part) return
      const line = lines[lines.length - 1]
      const last = line[line.length - 1]
      if (last && last.kind === t.kind) last.text += part
      else line.push({ kind: t.kind, text: part })
    })
  }
  return lines
}

/** ts / tsx / js / jsx */
function scanScript(src: string, jsx: boolean, startInComment: boolean): SyntaxToken[] {
  const out: SyntaxToken[] = []
  const n = src.length
  let i = 0
  /** Last meaningful token (excluding whitespace and comments), used to tell if "<" starts JSX or "." introduces a member */
  let prev: SyntaxToken | undefined

  const push = (kind: SyntaxKind, text: string) => {
    if (!text) return
    const t = { kind, text }
    out.push(t)
    if (kind !== "plain" && kind !== "comment") prev = t
  }

  const readSpace = () => {
    let j = i
    while (j < n && SPACE.test(src[j])) j++
    push("plain", src.slice(i, j))
    i = j
  }

  const readString = (quote: string) => {
    let j = i + 1
    while (j < n && src[j] !== quote && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1
    if (j < n && src[j] === quote) j++
    push("string", src.slice(i, Math.min(j, n)))
    i = Math.min(j, n)
  }

  const readTemplate = () => {
    let j = i + 1
    while (j < n && src[j] !== "`") j += src[j] === "\\" ? 2 : 1
    if (j < n) j++
    push("string", src.slice(i, Math.min(j, n)))
    i = Math.min(j, n)
  }

  const readBlockComment = () => {
    const end = src.indexOf("*/", i + 2)
    const stop = end < 0 ? n : end + 2
    push("comment", src.slice(i, stop))
    i = stop
  }

  const nextNonSpace = (from: number) => {
    let k = from
    while (k < n && (src[k] === " " || src[k] === "\t")) k++
    return k
  }

  const jsxAllowed = () => {
    if (!jsx) return false
    if (!prev) return true
    if (prev.kind === "tag") return true
    if (prev.kind === "keyword") return JSX_AFTER_KEYWORDS.has(prev.text)
    if (prev.kind === "punct") return "([{,=:?!&|>;}".includes(prev.text[prev.text.length - 1])
    return false
  }

  const readWord = () => {
    let j = i + 1
    while (j < n && ID_PART.test(src[j])) j++
    const word = src.slice(i, j)
    const k = nextNonSpace(j)
    const after = src[k] ?? ""
    const isKey = (after === ":" && src[k + 1] !== ":") || (after === "?" && src[k + 1] === ":")
    const isMember = prev?.kind === "punct" && prev.text.endsWith(".") && !prev.text.endsWith("...")
    let kind: SyntaxKind
    if (KEYWORDS.has(word) && !isMember && !(isKey && !LITERAL_KEYWORDS.has(word))) {
      const usedAsName =
        CONTEXTUAL_KEYWORDS.has(word) && /[=,);\]}.]/.test(after) && !(after === "=" && src[k + 1] === ">")
      kind = usedAsName ? "ident" : "keyword"
    } else if (src[j] === "(") {
      kind = "func"
    } else {
      kind = "ident"
    }
    push(kind, word)
    i = j
  }

  /** Scan normal code; stopAtBrace = inside JSX {...}, return on an unmatched "}" without consuming it */
  const scanCode = (stopAtBrace: boolean) => {
    let depth = 0
    while (i < n) {
      const c = src[i]
      const d = src[i + 1] ?? ""
      if (SPACE.test(c)) readSpace()
      else if (c === "/" && d === "/") {
        let j = i
        while (j < n && src[j] !== "\n") j++
        push("comment", src.slice(i, j))
        i = j
      } else if (c === "/" && d === "*") readBlockComment()
      else if (c === '"' || c === "'") readString(c)
      else if (c === "`") readTemplate()
      else if (/\d/.test(c) || (c === "." && /\d/.test(d))) {
        const m = NUMBER.exec(src.slice(i))
        const text = m ? m[0] : c
        push("number", text)
        i += text.length
      } else if (ID_START.test(c)) readWord()
      else if (c === "<" && (ID_START.test(d) || d === ">") && jsxAllowed()) scanJsxElement()
      else if (c === "{") {
        depth++
        push("punct", c)
        i++
      } else if (c === "}") {
        if (stopAtBrace && depth === 0) return
        depth--
        push("punct", c)
        i++
      } else if (OPERATOR.test(c)) {
        let j = i + 1
        while (j < n && OPERATOR.test(src[j]) && !(src[j] === "/" && (src[j + 1] === "/" || src[j + 1] === "*"))) j++
        push("punct", src.slice(i, j))
        i = j
      } else {
        push("punct", c)
        i++
      }
    }
  }

  /** `{...}` inside a JSX attribute or child */
  const scanBraceExpr = () => {
    push("punct", "{")
    i++
    scanCode(true)
    if (src[i] === "}") {
      push("punct", "}")
      i++
    }
  }

  /** Scan one JSX element from "<" to its end (self-closing or matching closing tag) */
  const scanJsxElement = () => {
    if (src[i + 1] === ">") {
      push("tag", "<>")
      i += 2
      scanJsxChildren()
      return
    }
    push("tag", "<")
    i++
    let j = i
    while (j < n && /[\w$.:-]/.test(src[j])) j++
    push("tag", src.slice(i, j))
    i = j
    while (i < n) {
      const c = src[i]
      if (SPACE.test(c)) readSpace()
      else if (c === "/" && src[i + 1] === ">") {
        push("tag", "/>")
        i += 2
        return
      } else if (c === ">") {
        push("tag", ">")
        i++
        scanJsxChildren()
        return
      } else if (c === "{") scanBraceExpr()
      else if (c === '"' || c === "'") readString(c)
      else if (c === "=") {
        push("punct", "=")
        i++
      } else if (ID_START.test(c)) {
        let k = i + 1
        while (k < n && /[\w$:-]/.test(src[k])) k++
        push("jsx-attr", src.slice(i, k))
        i = k
      } else {
        push("punct", c)
        i++
      }
    }
  }

  /** JSX children: text, {...}, nested elements, until the closing tag */
  const scanJsxChildren = () => {
    while (i < n) {
      const c = src[i]
      if (c === "<" && src[i + 1] === "/") {
        let j = i + 2
        while (j < n && /[\w$.:-]/.test(src[j])) j++
        push("tag", "</")
        push("tag", src.slice(i + 2, j))
        i = j
        while (i < n && SPACE.test(src[i])) readSpace()
        if (src[i] === ">") {
          push("tag", ">")
          i++
        }
        return
      }
      if (c === "<" && (ID_START.test(src[i + 1] ?? "") || src[i + 1] === ">")) scanJsxElement()
      else if (c === "{") scanBraceExpr()
      else {
        let j = i
        while (j < n && src[j] !== "<" && src[j] !== "{") j++
        if (j === i) j++
        pushMixed(src.slice(i, j), "jsx-text")
        i = j
      }
    }
  }

  /** Emit whitespace runs as plain and everything else as kind */
  const pushMixed = (text: string, kind: SyntaxKind) => {
    for (const part of text.split(/(\s+)/)) {
      if (part) push(/^\s+$/.test(part) ? "plain" : kind, part)
    }
  }

  if (startInComment) {
    const end = src.indexOf("*/")
    const stop = end < 0 ? n : end + 2
    push("comment", src.slice(0, stop))
    i = stop
  }
  while (i < n) {
    scanCode(false)
    // scanCode(false) only returns at EOF; advance defensively to prevent accidental infinite loops
    if (i < n) {
      push("punct", src[i])
      i++
    }
  }
  return out
}

function scanJson(src: string): SyntaxToken[] {
  const out: SyntaxToken[] = []
  const n = src.length
  let i = 0
  while (i < n) {
    const c = src[i]
    if (SPACE.test(c)) {
      let j = i
      while (j < n && SPACE.test(src[j])) j++
      out.push({ kind: "plain", text: src.slice(i, j) })
      i = j
    } else if (c === '"') {
      let j = i + 1
      while (j < n && src[j] !== '"' && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1
      if (j < n && src[j] === '"') j++
      out.push({ kind: "string", text: src.slice(i, Math.min(j, n)) })
      i = Math.min(j, n)
    } else if (/[-\d]/.test(c)) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i))
      const text = m ? m[0] : c
      out.push({ kind: m ? "number" : "text", text })
      i += text.length
    } else if (/[A-Za-z]/.test(c)) {
      let j = i
      while (j < n && /[A-Za-z]/.test(src[j])) j++
      const word = src.slice(i, j)
      out.push({ kind: word === "true" || word === "false" || word === "null" ? "keyword" : "text", text: word })
      i = j
    } else {
      out.push({ kind: "text", text: c })
      i++
    }
  }
  return out
}

function scanHtml(src: string): SyntaxToken[] {
  const out: SyntaxToken[] = []
  const n = src.length
  let i = 0
  const push = (kind: SyntaxKind, text: string) => {
    if (text) out.push({ kind, text })
  }
  while (i < n) {
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4)
      const stop = end < 0 ? n : end + 3
      push("comment", src.slice(i, stop))
      i = stop
      continue
    }
    const c = src[i]
    const d = src[i + 1] ?? ""
    if (c === "<" && (/[A-Za-z]/.test(d) || d === "/" || d === "!")) {
      const open = d === "/" || d === "!" ? c + d : c
      push("tag", open)
      i += open.length
      let j = i
      while (j < n && /[\w:-]/.test(src[j])) j++
      push("tag", src.slice(i, j))
      i = j
      // Attributes, until ">" or "/>"
      while (i < n) {
        const a = src[i]
        if (SPACE.test(a)) {
          let k = i
          while (k < n && SPACE.test(src[k])) k++
          push("plain", src.slice(i, k))
          i = k
        } else if (a === "/" && src[i + 1] === ">") {
          push("tag", "/>")
          i += 2
          break
        } else if (a === ">") {
          push("tag", ">")
          i++
          break
        } else if (a === '"' || a === "'") {
          const end = src.indexOf(a, i + 1)
          const stop = end < 0 ? n : end + 1
          push("string", src.slice(i, stop))
          i = stop
        } else if (a === "=") {
          push("text", a)
          i++
        } else {
          let k = i
          while (k < n && !SPACE.test(src[k]) && !/[=>"'/]/.test(src[k])) k++
          if (k === i) k++
          push("attr", src.slice(i, k))
          i = k
        }
      }
      continue
    }
    // Text: up to the next "<"
    let j = i + 1
    while (j < n && src[j] !== "<") j++
    for (const part of src.slice(i, j).split(/(\s+)/)) {
      if (part) push(/^\s+$/.test(part) ? "plain" : "text", part)
    }
    i = j
  }
  return out
}

/** Word-level highlights: convert DiffMark (index ranges or substrings) into sorted, non-overlapping [start, end) ranges */
export function resolveMarks(text: string, marks: readonly (readonly [number, number] | string)[]): [number, number][] {
  const ranges: [number, number][] = []
  for (const m of marks) {
    if (typeof m === "string") {
      const at = m ? text.indexOf(m) : -1
      if (at >= 0) ranges.push([at, at + m.length])
    } else {
      const s = Math.max(0, Math.min(text.length, m[0]))
      const e = Math.max(s, Math.min(text.length, m[1]))
      if (e > s) ranges.push([s, e])
    }
  }
  ranges.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  for (const r of ranges) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else merged.push([r[0], r[1]])
  }
  return merged
}
