import { getLanguage, type Language } from "./locale.ts"
export { getLanguage } from "./locale.ts"

/** Loaded non-source catalogs by language; zh-CN is the source language and needs none. */
export const CATALOGS: Partial<Record<Language, Record<string, string>>> = {}

const CATALOG_LOADERS: Record<Exclude<Language, "zh-CN">, () => Promise<Record<string, string>>> = {
  en: () => import("./en.ts").then((m) => m.EN),
  ja: () => import("./ja.ts").then((m) => m.JA),
  ko: () => import("./ko.ts").then((m) => m.KO),
  es: () => import("./es.ts").then((m) => m.ES),
  fr: () => import("./fr.ts").then((m) => m.FR),
}

export function registerCatalog(language: Exclude<Language, "zh-CN">, catalog: Record<string, string>): void {
  CATALOGS[language] = catalog
}

/** Lazy-load only the active language catalog (plus English fallback for non-zh/non-en locales). */
export async function loadCatalog(language: Language = getLanguage()): Promise<void> {
  if (language === "zh-CN") return
  const jobs: Promise<void>[] = []
  if (!CATALOGS.en) {
    jobs.push(
      CATALOG_LOADERS.en().then((dict) => {
        CATALOGS.en = dict
      }),
    )
  }
  if (language !== "en" && !CATALOGS[language]) {
    jobs.push(
      CATALOG_LOADERS[language]().then((dict) => {
        CATALOGS[language] = dict
      }),
    )
  }
  if (jobs.length) await Promise.all(jobs)
}

function lookup(catalog: Record<string, string>, source: string): string | null {
  if (Object.hasOwn(catalog, source)) return catalog[source]
  const trimmed = source.trim()
  if (Object.hasOwn(catalog, trimmed)) {
    return (source.match(/^\s+/)?.[0] ?? "") + catalog[trimmed] + (source.match(/\s+$/)?.[0] ?? "")
  }
  return null
}

/** Exact source copy and recognized approval labels only; never free-form user/session text. */
export function translate(source: string, values: readonly unknown[] = [], language: Language = getLanguage()): string {
  let message = source
  if (language !== "zh-CN") {
    const catalog = CATALOGS[language]
    const english = CATALOGS.en
    // A missing entry falls back to English before the Chinese source, so a
    // lagging catalog degrades to English instead of mixing in Chinese.
    message = (catalog ? lookup(catalog, source) : null) ?? (english ? lookup(english, source) : null) ?? source
  }
  return message.replace(/\{(\d+)\}/g, (placeholder, index: string) => {
    const position = Number(index)
    return position < values.length ? String(values[position]) : placeholder
  })
}

/** Tagged templates preserve evaluation order and keep values out of the catalog. */
export function template(parts: TemplateStringsArray, ...values: unknown[]): string {
  const source = parts.reduce((message, part, index) => message + (index ? `{${index - 1}}` : "") + part, "")
  return translate(source, values)
}
