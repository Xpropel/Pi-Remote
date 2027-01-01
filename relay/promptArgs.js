// Generated from extension/src/prompt-args.ts. Run npm run build:extension.
"use strict";
/** Shared wire validation. Each attachment is carried as { data, mimeType };
 * only the workstation adds Pi's type field after accepting the whole send. */
const PROMPT_KEYS = new Set(["message", "cid", "images", "expectedSelection"]);
const PROMPT_INPUT = new Set([...PROMPT_KEYS, "streamingBehavior", "expandPromptTemplates"]);
const PROMPT_IMAGE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const PROMPT_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
// The standalone extension cannot import the relay codec. Preserve its
// single-line model identifier policy, including Unicode line separators.
const PROMPT_RESERVED_LABELS = new Set(["__proto__", "constructor", "prototype"]);
function promptLabel(value         , limit        )          {
  if (typeof value !== "string" || !value || value.length > limit ||
      PROMPT_RESERVED_LABELS.has(value) || value.trim() !== value) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127 || code === 0x2028 || code === 0x2029) return false;
  }
  return true;
}

function promptObject(value         )                                   {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function promptImages(value         )          {
  if (!Array.isArray(value) || !value.length || value.length > 5) return false;
  let total = 0;
  for (const item of value) {
    if (!promptObject(item) || Object.keys(item).length !== 2 ||
        typeof item.mimeType !== "string" || !PROMPT_IMAGE.has(item.mimeType)) return false;
    const data = item.data;
    if (typeof data !== "string" || !data.length || data.length > 131072 || data.length % 4 ||
        (total += data.length) > 196608) return false;
    const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    if (/[^A-Za-z0-9+/]/.test(data.slice(0, data.length - pad)) ||
        (pad === 2 && !/[AQgw]==$/.test(data)) || (pad === 1 && !/[AEIMQUYcgkosw048]=$/.test(data))) return false;
  }
  return true;
}

function promptSelection(value         )          {
  if (!promptObject(value) || Object.keys(value).some(k => k !== "model" && k !== "thinkingLevel" && k !== "askOnly")) return false;
  const { askOnly, model, thinkingLevel } = value;
  if (askOnly !== undefined && typeof askOnly !== "boolean") return false;
  if (thinkingLevel !== undefined && (typeof thinkingLevel !== "string" || !PROMPT_THINKING.has(thinkingLevel))) return false;
  return model === undefined || promptObject(model) && Object.keys(model).length === 2 &&
    promptLabel(model.provider, 120) && promptLabel(model.modelId, 160);
}

function validPromptArgs(command         , args         )          {
  if ((command !== "prompt" && command !== "steer" && command !== "follow_up") || !promptObject(args)) return false;
  const allowed = command === "prompt" ? PROMPT_INPUT : PROMPT_KEYS;
  if (Object.keys(args).some(k => !allowed.has(k))) return false;
  const { cid, message, images, expectedSelection, streamingBehavior, expandPromptTemplates } = args;
  if (typeof cid !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(cid) || typeof message !== "string" ||
      (images === undefined ? !message.trim() : !promptImages(images))) return false;
  if (expectedSelection !== undefined && !promptSelection(expectedSelection)) return false;
  if (streamingBehavior !== undefined && streamingBehavior !== "steer" && streamingBehavior !== "followUp") return false;
  if (expandPromptTemplates !== undefined && typeof expandPromptTemplates !== "boolean") return false;
  return !expandPromptTemplates || (images === undefined && /^\/\S/.test(message.trimStart()));
}

module.exports = { validPromptArgs };
