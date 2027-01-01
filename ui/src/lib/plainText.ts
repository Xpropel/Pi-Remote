// Match C0 and DEL by allowing printable ASCII and every non-ASCII UTF-16
// unit. Non-ASCII text, including both halves of a surrogate pair, survives.
const asciiControls = /[^\x20-\x7e\u0080-\uffff]/g
const nonLayoutControls = /[^\t\n\r\x20-\x7e\u0080-\uffff]/g

export function hasAsciiControl(value: string): boolean {
  return value.search(asciiControls) !== -1
}

export function replaceAsciiControls(value: string, replacement = ""): string {
  return value.replace(asciiControls, replacement)
}

export function stripNonLayoutControls(value: string): string {
  return value.replace(nonLayoutControls, "")
}

/** Keep a UTF-16 length budget without leaving a dangling high surrogate. */
export function boundedText(value: string, limit: number): string {
  if (limit <= 0) return ""
  if (value.length <= limit) return value
  const last = value.charCodeAt(limit - 1)
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit)
}

export function cleanServerName(value: string | null | undefined): string {
  return typeof value === "string" ? boundedText(replaceAsciiControls(value).trim(), 64) : ""
}
