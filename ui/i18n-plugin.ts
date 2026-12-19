import type { Plugin } from "vite"

/**
 * UI strings are now explicitly localized at source with `t(...)` / `tpl\`...\``
 * using English as the canonical source language. Keeping this no-op plugin export
 * avoids breaking callers that import `piI18n()` while ensuring bare English
 * identifiers, CSS values, and protocol enums are never implicitly rewritten.
 */
export function piI18n(): Plugin {
  return { name: "pi-source-i18n" }
}
