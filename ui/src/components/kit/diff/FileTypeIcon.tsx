import type { ComponentPropsWithoutRef } from "react"
import {
  Atom, Braces, CodeXml, Database, File, FileArchive, FileAudio, FileDiff, FileText, FileVideo, Hash,
  Image, Presentation, SlidersHorizontal, SquareTerminal, TextAlignStart, Type,
} from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import type { FileKind } from "./types"

const blue = "text-[color:var(--cw-file-icon-blue,var(--cw-link))]"
const teal = "text-[color:var(--cw-file-icon-teal,var(--cw-link))]"
const violet = "text-[color:var(--cw-file-icon-violet,var(--cw-link))]"
const muted = "text-(--cw-icon-fg)"
const COLOR: Record<FileKind, string> = {
  json: "text-[color:var(--cw-file-icon-json,var(--cw-orange))]",
  html: "text-[color:var(--cw-file-icon-html,var(--cw-syntax-func,var(--cw-orange)))]",
  ts: "text-[color:var(--cw-file-icon-ts,var(--cw-syntax-property))]",
  js: "text-[color:var(--cw-file-icon-js,var(--cw-file-icon-json,var(--cw-orange)))]",
  tsx: "text-[color:var(--cw-file-icon-tsx,var(--cw-syntax-property))]",
  markdown: blue, spreadsheet: teal, document: blue, image: violet, python: blue,
  presentation: "text-[color:var(--cw-file-icon-orange,var(--cw-link))]",
  pdf: "text-[color:var(--cw-file-icon-red,var(--cw-link))]",
  css: violet, shell: teal, database: teal, diff: teal, code: violet,
  archive: muted, audio: violet, video: violet, font: muted, config: muted, txt: muted, file: muted,
}

const icons = {
  json: Braces, html: CodeXml, tsx: Atom, txt: TextAlignStart, file: File,
  image: Image, pdf: FileText, document: FileText, presentation: Presentation, css: Hash,
  shell: SquareTerminal, config: SlidersHorizontal, database: Database, diff: FileDiff,
  code: CodeXml, archive: FileArchive, audio: FileAudio, video: FileVideo, font: Type,
}

export interface FileTypeIconProps extends ComponentPropsWithoutRef<"span"> {
  kind: FileKind
}

/** A small decorative glyph. The adjacent file name provides the accessible label. */
export function FileTypeIcon({ kind, className, ...rest }: FileTypeIconProps) {
  return (
    <span aria-hidden data-slot="file-type-icon" data-kind={kind}
      className={cn("inline-grid size-3.5 shrink-0 place-items-center [&>svg]:size-full", COLOR[kind], className)}
      {...rest}
    >
      {kind === "ts" || kind === "js" || kind === "python" ? (
        <span className="font-(family-name:--cw-font-sans) text-[9px] leading-none font-bold tracking-[-0.02em]">
          {kind === "python" ? "PY" : kind === "ts" ? "TS" : "JS"}
        </span>
      ) : <Glyph kind={kind} />}
    </span>
  )
}

function Glyph({ kind }: { kind: Exclude<FileKind, "ts" | "js" | "python"> }) {
  // Draw the two most common document references on a small grid so the
  // arrow and table cells stay legible at body-text size.
  if (kind === "markdown") return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round" strokeLinecap="round">
      <path d="M1.5 11V5l3.25 3.8L8 5v6M12.5 5v6m-2.2-2.3 2.2 2.3 2.2-2.3" />
    </svg>
  )
  if (kind === "spreadsheet") return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
      <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.5" />
      <path d="M2 5.8h12M2 10h12M6 2v12" />
    </svg>
  )
  const Icon = icons[kind]
  return <Icon size={14} strokeWidth={kind === "tsx" ? 1.6 : 1.9} aria-hidden />
}
