/**
 * Shared helpers and style snippets internal to the diff family (not components, excluded from catalog).
 *
 * Component-level vars (not yet in tokens.css; fallback via var(name, existingToken), promotable to tokens.local.css):
 * - --cw-diff-code-size     diff code and line-number font size. Measured 7.68 CSS px/char ~13px across five frames (specs/ch3 §0.2), fallback --cw-text-code-block
 * - --cw-diff-row-h         diff row height 21 (fallback --cw-leading-code)
 * - --cw-diff-gutter-w      gutter width 45 (includes 2px leading bar zone; specs/ch3 §1.3 columns 0-2 / 2-46)
 * - --cw-diff-lineno-pad    right edge of line number to right edge of gutter 10 (right-aligned at 35-36)
 * - --cw-diff-code-pad      code col 0 to right edge of gutter 13.5 (code starts at 59.5); 12 without gutter (inline card)
 * Screens may override these variables via an outer style prop, e.g. style={{ "--cw-diff-code-size": "12px" }}.
 */
import type { FileKind } from "./types"

/** Child data-cw-id: root data-cw-id + suffix (e.g. "idc-1" -> "idc-1-toggle") for targeting inner buttons in interaction steps */
export function subId(rootProps: object, suffix: string): string | undefined {
  const id = (rootProps as Record<string, unknown>)["data-cw-id"]
  return typeof id === "string" && id ? `${id}-${suffix}` : undefined
}

/** Code area: monospace, 13px, line-height 21 (see component-level vars in header) */
export const DIFF_CODE_TEXT =
  "font-(family-name:--cw-font-mono) text-[length:var(--cw-diff-code-size,var(--cw-text-code-block))] leading-[var(--cw-diff-row-h,var(--cw-leading-code))]"

/** Pane UI text: 13px / 400 SF Pro (specs/ch3 §0.2) */
export const PANE_TEXT =
  "font-(family-name:--cw-font-sans) text-(length:--cw-text-md) leading-(--cw-leading-tight) font-(--cw-weight-regular)"

// One mapping for model citations, the file pane, diffs and @ suggestions.
// The target, not the label chosen by the model, determines the icon.
const groups: Partial<Record<FileKind, string>> = {
  markdown: "md mdx markdown mdown mkd",
  spreadsheet: "csv tsv xls xlsx ods",
  document: "doc docx odt rtf rst tex org",
  pdf: "pdf",
  presentation: "ppt pptx odp",
  json: "json jsonc json5 jsonl ndjson geojson",
  html: "html htm xml xsd xsl xslt vue svelte astro hbs ejs pug twig jinja j2 tmpl tpl",
  css: "css scss sass less styl",
  ts: "ts mts cts",
  js: "js mjs cjs",
  tsx: "tsx jsx",
  python: "py pyi ipynb",
  shell: "sh bash zsh fish ps1 psm1 psd1 bat cmd awk sed",
  database: "sql sqlite sqlite3 db prisma graphql gql",
  image: "svg png jpg jpeg gif webp bmp ico avif heic tiff tif",
  txt: "txt text log",
  diff: "diff patch",
  config: "yaml yml toml ini cfg conf properties env lock gradle plist cmake mk make mak ninja bazel bzl tf tfvars hcl service socket timer desktop",
  code: "rb gemspec go rs java kt kts groovy scala swift m mm c cc cpp cxx h hpp hh cs csproj sln fs fsi fsx lua pl pm php r ex exs erl hrl clj cljs cljc hs ml mli dart zig sol nix proto asm wat wasm wgsl glsl vert frag hlsl metal shader",
  archive: "zip tar gz bz2 xz tgz 7z rar zst",
  audio: "mp3 wav flac ogg m4a aac",
  video: "mp4 webm mov mkv avi",
  font: "woff woff2 ttf otf",
}
const extensions = new Map<string, FileKind>()
for (const [kind, suffixes] of Object.entries(groups)) {
  for (const suffix of suffixes.split(" ")) extensions.set(suffix, kind as FileKind)
}

export function fileKindOf(path: string): FileKind {
  const name = path.split(/[?#]/, 1)[0].split(/[\\/]/).pop()?.toLowerCase().replace(/:\d+(?::\d+)?(?:-\d+(?::\d+)?)?$/, "") || ""
  if (/^\.env(?:\.|$)/.test(name) || /^(?:dockerfile|makefile|justfile|go\.mod|go\.sum|go\.work)$/.test(name)) return "config"
  const idx = name.lastIndexOf(".")
  if (idx < 0) return /^(?:readme|license|changelog|authors)$/.test(name) ? "txt" : "file"
  return extensions.get(name.slice(idx + 1)) ?? (name.startsWith(".") ? "config" : "file")
}
