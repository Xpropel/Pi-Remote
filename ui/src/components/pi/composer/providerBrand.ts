export const SUPPORTED_PROVIDER_BRANDS = [
  // Model creators / families (matched first so aggregators like OpenRouter show the actual model's brand)
  "deepseek",
  "anthropic",
  "openai",
  "google",
  "qwen",
  "zhipu",
  "moonshot",
  "minimax",
  "stepfun",
  "doubao",
  "xai",
  "mistral",
  "meta",
  "baidu",
  "hunyuan",
  "yi",
  "baichuan",
  "spark",
  "xiaomi",
  "longcat",
  "internlm",
  "sensenova",
  "cohere",
  "perplexity",
  "nvidia",
  "microsoft",
  "amazon",
  // Gateways, clouds & local inference runtimes (fallback when model ID does not identify a creator above)
  "openrouter",
  "siliconcloud",
  "groq",
  "ollama",
  "github",
  "azure",
  "huggingface",
  "together",
  "fireworks",
  "cloudflare",
  "cerebras",
  "modelscope",
  "vllm",
  "lmstudio",
  "deepinfra",
  "vercel",
] as const

export type ProviderBrand = (typeof SUPPORTED_PROVIDER_BRANDS)[number] | "generic"

function matchModelCreator(text: string): ProviderBrand | null {
  if (!text) return null
  if (/deepseek|\bds[-_]?v?\d|\bds[-_]?r\d/.test(text)) return "deepseek"
  if (/anthropic|claude|sonnet|opus|haiku/.test(text)) return "anthropic"
  if (/openai|chatgpt|\bgpt(?:\b|[-_.\s]?\d)|codex|\bo[1345](?:[-_.\s]|$)|dall[-_]?e|whisper/.test(text)) return "openai"
  if (/gemini|gemma|\bgoogle\b|imagen|\bveo[-_\s]?\d|\bpalm\b/.test(text)) return "google"
  if (/qwen|\bqwq\b|\bqvq\b|tongyi|alibaba|dashscope|wanx|\u901a\u4e49|\u5343\u95ee/.test(text)) return "qwen"
  if (/zhipu|bigmodel|chatglm|codegeex|\bglm[-_.\s]?\d|\bz\.ai\b|\bzai\b|\u667a\u8c31/.test(text)) return "zhipu"
  if (/moonshot|kimi|\u6708\u4e4b\u6697\u9762/.test(text)) return "moonshot"
  if (/minimax|abab/.test(text)) return "minimax"
  if (/stepfun|\bstep[-_.\s]?\d|\u9636\u8dc3/.test(text)) return "stepfun"
  if (/doubao|bytedance|volcengine|volces|\bseed[-_](?:1|2|coder|thinking|oss|pro)|\u8c46\u5305|\u5b57\u8282/.test(text)) return "doubao"
  if (/\bxai\b|x-ai|grok/.test(text)) return "xai"
  if (/mistral|mixtral|codestral|pixtral|ministral|devstral|magistral/.test(text)) return "mistral"
  if (/\bmeta\b|meta[-_]llama|\bllama|\bcode[-_]?llama/.test(text)) return "meta"
  if (/baidu|wenxin|ernie|qianfan|\u6587\u5fc3|\u767e\u5ea6/.test(text)) return "baidu"
  if (/hunyuan|tencent|\u6df7\u5143|\u817e\u8baf/.test(text)) return "hunyuan"
  if (/01[-_]?ai|lingyi|\byi[-_.]?(?:\d|large|medium|lightning|vision|coder|spark|vl)|\u96f6\u4e00/.test(text)) return "yi"
  if (/baichuan|\u767e\u5ddd/.test(text)) return "baichuan"
  if (/iflytek|xinghuo|\bspark[-_.\s]?(?:desk|lite|pro|max|ultra|v?\d|x\d|general)|\u661f\u706b|\u8baf\u98de/.test(text)) return "spark"
  if (/xiaomi|\bmimo[-_.\s]?(?:v?\d|pro|flash|vl|audio)|\u5c0f\u7c73/.test(text)) return "xiaomi"
  if (/longcat|meituan|\u7f8e\u56e2/.test(text)) return "longcat"
  if (/internlm|internvl|shusheng|\u4e66\u751f/.test(text)) return "internlm"
  if (/sensenova|sensetime|\u5546\u6c64|\u65e5\u65e5\u65b0/.test(text)) return "sensenova"
  if (/cohere|\bcommand[-_](?:r|a|light|nightly)|\baya[-_]/.test(text)) return "cohere"
  if (/perplexity|\bsonar(?:[-_]|$)/.test(text)) return "perplexity"
  if (/nvidia|nemotron/.test(text)) return "nvidia"
  if (/\bphi[-_.]?\d|microsoft/.test(text)) return "microsoft"
  if (/\bnova[-_](?:pro|lite|micro|premier|sonic|canvas|reel|2)/.test(text)) return "amazon"
  return null
}

function matchPlatformHost(text: string): ProviderBrand | null {
  if (!text) return null
  if (/openrouter/.test(text)) return "openrouter"
  if (/siliconflow|siliconcloud|\u7845\u57fa/.test(text)) return "siliconcloud"
  if (/\bgroq\b/.test(text)) return "groq"
  if (/\bollama\b/.test(text)) return "ollama"
  if (/copilot|github/.test(text)) return "github"
  if (/azure/.test(text)) return "azure"
  if (/bedrock|amazon/.test(text)) return "amazon"
  if (/vertex/.test(text)) return "google"
  if (/huggingface|\bhf[-_]?inference\b/.test(text)) return "huggingface"
  if (/together/.test(text)) return "together"
  if (/fireworks/.test(text)) return "fireworks"
  if (/cloudflare/.test(text)) return "cloudflare"
  if (/cerebras/.test(text)) return "cerebras"
  if (/modelscope|\u9b54\u642d/.test(text)) return "modelscope"
  if (/\bvllm\b/.test(text)) return "vllm"
  if (/lm[-_]?studio/.test(text)) return "lmstudio"
  if (/deepinfra/.test(text)) return "deepinfra"
  if (/vercel/.test(text)) return "vercel"
  return null
}

/**
 * Resolve a canonical AI provider brand from either the configured provider ID
 * or the model ID / display name.
 *
 * Two-stage priority:
 * 1. Model creator / family (checking model name first, then provider ID) so aggregator
 *    providers such as OpenRouter, SiliconFlow, Bedrock, Azure, or custom proxies display
 *    the actual underlying model's official logo (e.g. Claude, ChatGPT, Gemini, DeepSeek).
 * 2. Platform / gateway host fallback when the model name itself is custom or generic.
 */
export function resolveProviderBrand(provider?: string | null, model?: string | null): ProviderBrand {
  const m = (model ?? "").toLowerCase()
  const p = (provider ?? "").toLowerCase()
  return matchModelCreator(m) ?? matchModelCreator(p) ?? matchPlatformHost(p) ?? matchPlatformHost(m) ?? "generic"
}

export function compactThinkingLabel(level?: string | null): string {
  const s = (level ?? "").trim().toLowerCase()
  if (!s) return ""
  if (s === "off" || s === "none") return "Off"
  if (s === "minimal" || s === "min") return "Min"
  if (s === "low") return "Low"
  if (s === "medium" || s === "med") return "Med"
  if (s === "high") return "High"
  if (s === "xhigh" || s === "max" || s === "highest") return "Max"
  return s.length > 5 ? s.slice(0, 5) : s[0]!.toUpperCase() + s.slice(1)
}
