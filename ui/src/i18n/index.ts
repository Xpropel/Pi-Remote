import { getLanguage, type Language } from "./locale.ts"
export { getLanguage } from "./locale.ts"

/** Loaded non-source catalogs by language; English is the source language and needs none. */
export const CATALOGS: Partial<Record<Language, Record<string, string>>> = {}

const CATALOG_LOADERS: Record<Exclude<Language, "en">, () => Promise<Record<string, string>>> = {
  "zh-CN": () => import("./zh-CN.ts").then((m) => m.ZH_CN),
  ja: () => import("./ja.ts").then((m) => m.JA),
  ko: () => import("./ko.ts").then((m) => m.KO),
  es: () => import("./es.ts").then((m) => m.ES),
  fr: () => import("./fr.ts").then((m) => m.FR),
}

export function registerCatalog(language: Exclude<Language, "en">, catalog: Record<string, string>): void {
  CATALOGS[language] = catalog
}

/** Lazy-load only the active non-English catalog. */
export async function loadCatalog(language: Language = getLanguage()): Promise<void> {
  if (language === "en" || CATALOGS[language]) return
  const dict = await CATALOG_LOADERS[language]()
  CATALOGS[language] = dict
}

function lookup(catalog: Record<string, string>, source: string): string | null {
  if (Object.hasOwn(catalog, source)) return catalog[source]
  const trimmed = source.trim()
  if (Object.hasOwn(catalog, trimmed)) {
    return (source.match(/^\s+/)?.[0] ?? "") + catalog[trimmed] + (source.match(/\s+$/)?.[0] ?? "")
  }
  return null
}

/** Translate an English source message into the active UI language. */
export function translate(source: string, values: readonly unknown[] = [], language: Language = getLanguage()): string {
  let message = source
  if (language !== "en") {
    const catalog = CATALOGS[language]
    message = (catalog ? lookup(catalog, source) : null) ?? source
  }
  if (!values.length) return message
  return message.replace(/\{(\d+)\}/g, (placeholder, index: string) => {
    const position = Number(index)
    return position < values.length ? String(values[position]) : placeholder
  })
}

/** Short alias for explicit English-first UI copy translation. */
export const t = translate

// Template literal arrays are stable at a call site. Cache only the
// source key, never substituted data or the active translation.
const templateKeys = new WeakMap<TemplateStringsArray, string>()

/** Tagged template helper preserving evaluation order and keeping dynamic values out of catalogs. */
export function template(parts: TemplateStringsArray, ...values: unknown[]): string {
  let source = templateKeys.get(parts)
  if (source === undefined) {
    source = parts.reduce((message, part, index) => message + (index ? `{${index - 1}}` : "") + part, "")
    templateKeys.set(parts, source)
  }
  return translate(source, values)
}

/** Short alias for tagged template translation. */
export const tpl = template
