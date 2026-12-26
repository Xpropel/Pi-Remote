// Split large replies only between complete top-level blocks. Avoid any
// split at a possible reference definition or HTML block because those can
// affect a distant paragraph. Lists, quotes, indents and fences stay intact.
const TARGET = 1280
const OPEN = /^ {0,3}(\x60{3,}|~{3,})(.*)$/
const CLOSE = /^ {0,3}(\x60{3,}|~{3,})[ \t]*$/
const CONTINUATION = /^(?:\s|>|(?:[-+*]|\d{1,9}[.)])(?:\s|$))/

export function replySections(text: string): string[] {
  if (text.length <= TARGET * 3 || /\]:|\r(?!\n)|^ {0,3}</m.test(text)) return [text]
  let start = 0, at = 0
  let blank = false, fence = ""
  const sections: string[] = []
  while (at < text.length) {
    const newline = text.indexOf("\n", at)
    const end = newline < 0 ? text.length : newline
    const line = text.slice(at, text[end - 1] === "\r" ? end - 1 : end)
    if (fence) {
      const close = CLOSE.exec(line)?.[1]
      if (close && fence[0] === close[0] && close.length >= fence.length) fence = ""
    } else if (/^[ \t]*$/.test(line)) {
      blank = true
    } else {
      const marker = OPEN.exec(line)
      if (marker && (marker[1][0] === "~" || !marker[2].includes("\x60"))) fence = marker[1]
      if (blank && at && (at - start >= TARGET || line.length >= TARGET || fence) && !CONTINUATION.test(line)) {
        sections.push(text.slice(start, at))
        start = at
      }
      blank = false
    }
    at = end + 1
  }
  sections.push(text.slice(start))
  return sections
}

// Plain single paragraphs need no Markdown or file-link parsing. Separate
// text nodes at word boundaries so appending to the last one does not
// replace 100+ KiB of already laid-out text or split a Unicode character.
export function plainParagraph(text: string): string[] | null {
  if (text.length < TARGET || /^(?:\s|[-+=]|\d{1,9}[.)]\s)/.test(text)) return null
  const value = text.trimEnd()
  if (/[\r\n\x60\\<>[\]#_*~|&@/]|\.\S/.test(value)) return null
  const parts = []
  let at = 0
  for (;;) {
    const next = value.indexOf(" ", at + 1024)
    if (next < 0) break
    parts.push(value.slice(at, next + 1))
    at = next + 1
  }
  parts.push(value.slice(at))
  return parts
}
