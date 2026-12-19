import type { ComponentPropsWithoutRef } from "react"
import { Atom, Braces, CodeXml, File, TextAlignStart } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import type { FileKind } from "./types"

/**
 * Small file type icon (internal kit/diff part shared by InlineDiffCard and DiffFileRow; not in catalog).
 * 14px box, glyph 9-10 (specs/ch3 §1.8). Colors are not in tokens.css yet, falling back to existing tokens:
 * json gold-brown (fallback --cw-orange), html orange-brown (fallback --cw-syntax-func -> --cw-orange),
 * ts / tsx blue-gray / teal-gray (fallback --cw-syntax-property), js yellow-brown (--cw-file-icon-js, fallback same as json), txt and others --cw-icon-fg.
 */
const COLOR: Record<FileKind, string> = {
  json: "text-[color:var(--cw-file-icon-json,var(--cw-orange))]",
  html: "text-[color:var(--cw-file-icon-html,var(--cw-syntax-func,var(--cw-orange)))]",
  ts: "text-[color:var(--cw-file-icon-ts,var(--cw-syntax-property))]",
  js: "text-[color:var(--cw-file-icon-js,var(--cw-file-icon-json,var(--cw-orange)))]",
  tsx: "text-[color:var(--cw-file-icon-tsx,var(--cw-syntax-property))]",
  txt: "text-(--cw-icon-fg)",
  file: "text-(--cw-icon-fg)",
}

export interface FileTypeIconProps extends ComponentPropsWithoutRef<"span"> {
  kind: FileKind
}

export function FileTypeIcon({ kind, className, ...rest }: FileTypeIconProps) {
  return (
    <span
      aria-hidden
      data-slot="file-type-icon"
      data-kind={kind}
      className={cn("inline-grid size-3.5 shrink-0 place-items-center", COLOR[kind], className)}
      {...rest}
    >
      {kind === "ts" || kind === "js" ? (
        // Text badge "TS" / "JS" (9px / 700), card header in #13 #14
        <span className="font-(family-name:--cw-font-sans) text-[9px] leading-none font-bold tracking-[-0.02em]">{kind === "ts" ? "TS" : "JS"}</span>
      ) : (
        <Glyph kind={kind} />
      )}
    </span>
  )
}

function Glyph({ kind }: { kind: Exclude<FileKind, "ts" | "js"> }) {
  const props = { size: 14, strokeWidth: 1.75, "aria-hidden": true } as const
  switch (kind) {
    case "json":
      return <Braces {...props} />
    case "html":
      return <CodeXml {...props} />
    case "tsx":
      // React atom (spec calls it a "gear", zoomed in it's an atom)
      return <Atom {...props} strokeWidth={1.5} />
    case "txt":
      // Unequal horizontal lines ≡
      return <TextAlignStart {...props} strokeWidth={1.5} />
    case "file":
      return <File {...props} strokeWidth={1.5} />
  }
}
