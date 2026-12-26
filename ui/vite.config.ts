import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig, type Plugin } from "vite"
import { piI18n } from "./i18n-plugin.ts"
import { DATA_PROTOCOL } from "./src/relay/data/contract.generated.ts"

/**
 * Build entry points (impl plan D1, D6):
 * - Default: index.html (new UI, entry src/pi/main.tsx; sole product entry since P7 B1, legacy UI and next.html removed).
 * - PI_GALLERY=1: builds only gallery.html (dev gallery baseline page, excluded from prod), outputs to dist/gallery without touching ../web.
 * dev server is unaffected: both HTML files open directly.
 */
const gallery = process.env.PI_GALLERY === "1"

/**
 * Production vendor splitting (P4 R2 perf): splits large entry deps into stably named chunks
 * so UI code edits don't bust third-party caches (smaller entry chunk, stable vendor hashes);
 * total initial closure stays roughly equivalent (just a few cacheable requests). Product builds only:
 * - gallery builds must stay single-chunk (file:// inline) and skip this;
 * - shiki grammars/core are already lazy on-demand chunks and must not be pulled into initial vendor bundles.
 * Group order = match priority (declaration order on tie); test uses [\\/] for Windows paths.
 */
const VENDOR_GROUPS = [
  { name: "vendor-react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
  { name: "vendor-radix", test: /node_modules[\\/](?:radix-ui|@radix-ui|@floating-ui|floating-ui)[\\/]/ },
  {
    name: "vendor-markdown",
    test: /node_modules[\\/](?:remark|remark-[a-z-]+|micromark|micromark-[a-z-]+|mdast|mdast-[a-z-]+|hast|hast-[a-z-]+|unified|react-markdown|ccount|character-entities|decode-named-character-reference|devlop|trim-lines|space-separated-tokens|comma-separated-tokens|property-information|unist|unist-[a-z-]+|vfile|vfile-[a-z-]+|bail|is-plain-obj|trough|extend|longest-streak|markdown-table|zwitch|html-url-attributes|style-to-object|inline-style-parser|estree|estree-[a-z-]+)[\\/]/,
  },
  { name: "vendor-lucide", test: /node_modules[\\/]lucide-react[\\/]/ },
  { name: "vendor-marked", test: /node_modules[\\/]marked[\\/]/ },
  // Shared endpoint helpers and appearance preferences must stay separate
  // from the personal connection lifecycle. The transcript is only needed
  // when a conversation can actually open.
  { name: "mode-shared", test: /[\\/]src[\\/](?:relay[\\/](?:credentials|relayEndpoint|schedule)|pi[\\/]model[\\/]prefs|platform[\\/]mediaQuery)\.ts$/ },
  { name: "shared-transcript", test: /[\\/]src[\\/]conversation[\\/]remoteImage\.ts$/ },
  // Separate relay protocol / crypto / transcript layer into a stable chunk so UI edits don't bust protocol cache and PiApp entry stays < 900KB
  { name: "pi-relay", test: /[\\/]src[\\/]relay[\\/]/ },
  // Note: do NOT add a `/node_modules[\\/]/` catch-all -- dynamic-import shiki grammars also live in node_modules,
  // and a catch-all pulls them into the initial load (measured vendor-misc 9.9MB). Unmatched small deps stay in entry.
]

/**
 * Gallery builds must open from file:// (L1 screenshots load file://.../dist/gallery/gallery.html, impl plan P2.4, section 8.2):
 * Chrome blocks module scripts and external CSS with crossorigin under file:// due to CORS (origin 'null').
 * So PI_GALLERY=1 emits a single JS chunk, inlines it into gallery.html, and strips crossorigin from HTML tags; CSS links without it load fine over file://.
 * Mirrors inlineEntryForFile in replica vite.config.ts; enabled for gallery builds only.
 */
function inlineEntryForFile(htmlName: string): Plugin {
  return {
    name: "pi-gallery-inline-entry",
    apply: "build",
    enforce: "post",
    // order: "post": vite's build-import-analysis also rewrites dynamic import() preload markers (__VITE_PRELOAD__) inside generateBundle,
    // so inlining must run after it. Running earlier removes the inlined chunk while leaving the marker, causing ReferenceError on import("shiki").
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const chunks = Object.values(bundle).filter((f) => f.type === "chunk")
        if (chunks.length !== 1) {
          this.error(`pi-gallery-inline-entry: expected exactly 1 JS chunk, got ${chunks.length}: ${chunks.map((c) => c.fileName).join(", ")}`)
        }
        const chunk = chunks[0]
        if (chunk.type !== "chunk") return
        const html = bundle[htmlName]
        if (!html || html.type !== "asset") this.error(`pi-gallery-inline-entry: ${htmlName} not found in bundle`)
        if (html.type !== "asset") return
        let source = typeof html.source === "string" ? html.source : new TextDecoder().decode(html.source)
        const scriptRe = new RegExp(`<script[^>]*src="[^"]*${chunk.fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*></script>`)
        if (!scriptRe.test(source)) this.error(`pi-gallery-inline-entry: <script src=${chunk.fileName}> not found in ${htmlName}`)
        // Strip crossorigin from HTML tags before inlining the script: inlined JS also contains "crossorigin" and must not be altered
        source = source.replace(/\s+crossorigin(=("[^"]*"|'[^']*'))?/g, "")
        const code = chunk.code.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--")
        source = source.replace(scriptRe, () => `<script type="module">\n${code}\n</script>`)
        html.source = source
        delete bundle[chunk.fileName]
        if (chunk.sourcemapFileName) delete bundle[chunk.sourcemapFileName]
      },
    },
  }
}

// Supply the hashed filename without initiating a download. A member can
// prepare the Personal entry on focus or pointer intent from the Team page.
function personalEntryHint(): Plugin {
  return {
    name: "pi-personal-entry-hint",
    apply: "build",
    transformIndexHtml(_html, { bundle }) {
      const entry = Object.values(bundle ?? {}).find(item => item.type === "chunk" && item.name === "PiApp")
      // An installer can check the actual viewer before switching sites,
      // including an offline rollback with no source checkout available.
      const info = (name: string, content: string) => ({ tag: "meta", attrs: { name, content }, injectTo: "head" as const })
      const tags = [info("pi-relay-protocol", String(DATA_PROTOCOL))]
      if (entry) tags.push(info("pi-personal-entry", entry.fileName))
      return tags
    },
  }
}

export default defineConfig({
  worker: { format: "es" },
  plugins: [...(gallery ? [] : [piI18n(), personalEntryHint()]), react(), tailwindcss(), ...(gallery ? [inlineEntryForFile("gallery.html")] : [])],
  // Use relative paths for gallery output so it opens from file:// (CLI --base still takes precedence)
  ...(gallery ? { base: "./" } : {}),
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      ...(gallery ? {
        "./highlightQueue.ts": path.resolve(import.meta.dirname, "./src/components/pi/conversation/highlightQueue.gallery.ts"),
      } : {}),
    },
  },
  build: {
    outDir: gallery ? "dist/gallery" : "../web",
    emptyOutDir: true,
    // After vendor splitting, each vendor chunk is <500KB; entry stays ~695KB (cursor default UI code); only lazy shiki grammar chunks
    // exceed 500KB (e.g. emacs-lisp), as expected. Raising limit to 900KB silences known noise while still catching unexpected bloat.
    chunkSizeWarningLimit: 900,
    ...(gallery ? { modulePreload: false } : {}),
    rolldownOptions: {
      input: gallery
        ? { gallery: path.resolve(import.meta.dirname, "gallery.html") }
        : { index: path.resolve(import.meta.dirname, "index.html") },
      // Gallery: single JS chunk for inlineEntryForFile above;
      // Product build: vendor splitting (see VENDOR_GROUPS); shiki grammars remain lazy chunks unaffected.
      ...(gallery ? { output: { codeSplitting: false } } : { output: { codeSplitting: { groups: VENDOR_GROUPS } } }),
    },
  },
})
