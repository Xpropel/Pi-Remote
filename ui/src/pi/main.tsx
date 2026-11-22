import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
// 顺序照 replica 的 src/main.tsx：kit 补充 token → 官方 tokens（同名以官方为准）→ Tailwind + 主题映射 + 基础样式
import "./styles/tokens.local.css"
import "./styles/tokens.css"
import "./styles/index.css"
import { loadCatalog } from "../i18n/index.ts"
import { installLanguageSync } from "../i18n/locale.ts"

installLanguageSync()

async function boot() {
  try {
    await loadCatalog()
  } catch {
    // Catalog chunk load failed; continue with source strings.
  }
  const { default: PiApp } = await import("./PiApp")
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <PiApp />
    </StrictMode>,
  )
}

void boot()
