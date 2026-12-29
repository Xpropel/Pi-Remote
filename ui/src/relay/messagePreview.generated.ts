// Generated from extension/src/message-preview.ts. Run npm run build:extension.
// A 3 MiB ASCII record uses about 6 MiB of the viewer's 8 MiB
// transcript window. Leave room for the next reply and its metadata.
const HISTORY_BODY_BYTES = 3 * 1024 * 1024;
const HISTORY_TEXT_CHARS = 256 * 1024;
const HISTORY_MAX_BLOCKS = 2000;
const HISTORY_MAX_IMAGES = 64;

/** Most messages are small. Count a conservative JSON upper bound without
 * encoding twice. A huge string or collection stops the walk early. Only
 * near the limit is a precise UTF-8 measurement needed. */
export function fitsHistoryBody(value: any, budget: number = HISTORY_BODY_BYTES, scan?: { images: boolean }): boolean {
  let upper = 0;
  let lower = 0;
  let nodes = 0;
  function fits(v: any, depth: number): boolean {
    if (depth > 48 || ++nodes > 200000) return false;
    if (typeof v === "string") {
      upper += 3 + v.length * 6;
      return (lower += v.length) <= budget;
    }
    if (!v || typeof v !== "object") {
      upper += 26;
      return typeof v !== "bigint" && typeof v !== "function" && typeof v !== "symbol";
    }
    upper += 3;
    if (Array.isArray(v)) {
      if (v.length > 200000) return false;
      for (let i = 0; i < v.length; i++) if (!fits(v[i], depth + 1)) return false;
      return true;
    }
    if (scan && v.type === "image" && typeof v.data === "string") scan.images = true;
    for (const k in v) {
      if (!Object.hasOwn(v, k)) continue;
      upper += 3 + k.length * 6;
      if ((lower += k.length) > budget || !fits(v[k], depth + 1)) return false;
    }
    return true;
  }
  if (!fits(value, 0)) return false;
  if (upper <= budget) return true;
  const json = JSON.stringify(value);
  return typeof json === "string" && json.length <= budget &&
    (json.length * 3 <= budget || new TextEncoder().encode(json).byteLength <= budget);
}

// A short V8 substring may retain its entire source, even after the message
// is discarded. Copy when that would keep at least twice the visible text.
// A nearly full terminal tail can slide on each delta without an extra copy.
function retainedSlice(text: string, start: number, end: number): string {
  const part = text.slice(start, end);
  return part.length && text.length >= 2 * part.length ? (" " + part).slice(1) : part;
}

export function historyPrefix(text: string, n: number): string {
  if (n <= 0) return "";
  if (n >= text.length) return text;
  const c = text.charCodeAt(n - 1);
  return retainedSlice(text, 0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

export function historySuffix(text: string, n: number): string {
  if (n <= 0) return "";
  if (n >= text.length) return text;
  const start = text.length - n;
  const c = text.charCodeAt(start);
  return retainedSlice(text, c >= 0xdc00 && c <= 0xdfff ? start + 1 : start, text.length);
}

export function historyExcerpt(text: string, budget: number = HISTORY_TEXT_CHARS): string {
  if (text.length <= budget) return text;
  return historyPrefix(text, Math.floor(budget * 0.75)) + "\n…\n" + historySuffix(text, Math.floor(budget / 4));
}

function historyBlockText(block: any): string {
  if (block?.type === "text" && typeof block.text === "string") return block.text;
  if (block?.type === "thinking" && typeof block.thinking === "string") return block.thinking;
  return "";
}

function historyField(target: any, source: any, key: string, max = 1024) {
  const v = source[key];
  if ((typeof v === "string" && v.length <= max) || typeof v === "boolean" || Number.isFinite(v)) target[key] = v;
}

/** Keep tool identities in order, independently of how many text blocks
 * precede them. Never synthesize an image address or incomplete arguments.
 * The text allowance belongs to the entire message, including thinking. */
function historyBlocks(blocks: any[], budget: number): any[] {
  let tools = 0;
  let chars = 0;
  let lastText = -1;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block?.type === "toolCall") tools++;
    const text = historyBlockText(block);
    if (text) { chars += text.length; lastText = i; }
  }
  const out: any[] = [];
  const clipped = chars > budget;
  const head = clipped ? Math.floor(budget * 3 / 4) : chars;
  const tail = clipped ? chars - Math.floor(budget / 4) : chars;
  let offset = 0, images = 0, marker = false, skipped = false;
  for (let i = 0; i < blocks.length && out.length < HISTORY_MAX_BLOCKS; i++) {
    const block = blocks[i];
    if (block?.type === "toolCall") {
      tools--;
      const call: any = { type: "toolCall", arguments: {}, truncated: true };
      historyField(call, block, "id");
      historyField(call, block, "name");
      if (call.id && call.name) out.push(call);
      continue;
    }
    const text = historyBlockText(block);
    const start = offset;
    offset += text.length;
    if (out.length + tools + Number(i < lastText) >= HISTORY_MAX_BLOCKS) {
      if (text) skipped = true;
      continue;
    }
    if (block?.type === "image" && ++images <= HISTORY_MAX_IMAGES) {
      const image: any = { type: "image", data: "", omitted: true };
      historyField(image, block, "mimeType", 128);
      historyField(image, block, "omittedBytes");
      if (typeof block.data === "string" && block.data.length) image.omittedBytes = Math.floor(block.data.length * 3 / 4);
      if (typeof block.entryId === "string" && block.entryId.length <= 256 &&
          Number.isSafeInteger(block.blockIndex) && block.blockIndex >= 0) {
        image.entryId = block.entryId;
        image.blockIndex = block.blockIndex;
      }
      out.push(image);
      continue;
    }
    if (!text) continue;
    let shown = historyPrefix(text, head - start);
    if (skipped && !marker) { shown = "\n…\n" + shown; marker = true; }
    if (clipped && !marker && offset > head) { shown += "\n…\n"; marker = true; }
    if (offset > tail) shown += historySuffix(text, offset - tail);
    if (shown) out.push({ type: block.type, [block.type]: shown });
  }
  return out;
}

/** This is a view of the message, never an edit to the Pi object. Wire
 * markers live inside the authenticated body. Do not trim an envelope. */
export function compactHistoryMessage(message: any, budget: number = HISTORY_TEXT_CHARS): any {
  const out: any = { truncated: true };
  for (const key of ["role", "timestamp", "toolCallId", "toolName", "isError", "stopReason", "customType",
    "display", "exitCode", "cancelled", "provider", "model", "fromId", "tokensBefore", "excludeFromContext"]) {
    historyField(out, message, key);
  }
  if (typeof message.content === "string") out.content = historyExcerpt(message.content, budget);
  else if (Array.isArray(message.content)) out.content = historyBlocks(message.content, budget);
  if (typeof message.summary === "string") out.summary = historyExcerpt(message.summary, budget);
  if (typeof message.output === "string") out.output = historyExcerpt(message.output, budget);
  if (typeof message.command === "string") out.command = historyExcerpt(message.command, 8192);
  if (typeof message.errorMessage === "string") out.errorMessage = historyExcerpt(message.errorMessage, 2048);
  if (message.usage && fitsHistoryBody(message.usage, 8192)) out.usage = message.usage;
  // Pathological identifier or collection sizes still cannot break framing.
  if (!fitsHistoryBody(out)) out.content = [{ type: "text", text: "…" }];
  return out;
}

/** Workstation and viewer share the same display budget. The workstation
 * can apply the image policy before sizing. Already safe messages keep
 * their original identity, without another serialization. */
export function previewHistoryMessage(raw: any, filterImages?: (value: any) => any): any {
  if (!raw || typeof raw !== "object") return raw;
  const blocks = raw?.content;
  let images = 0;
  const tooMany = Array.isArray(blocks) && (blocks.length > HISTORY_MAX_BLOCKS ||
    blocks.length > HISTORY_MAX_IMAGES && blocks.some(block => block?.type === "image" && ++images > HISTORY_MAX_IMAGES));
  const scan = { images: false };
  const fits = !tooMany && fitsHistoryBody(raw, HISTORY_BODY_BYTES, scan);
  // Avoid a second object walk and two WeakSets for normal text.
  if (fits && (!filterImages || !scan.images)) return raw;
  const message = filterImages ? filterImages(raw) : raw;
  if (fits || (!tooMany && raw !== message && fitsHistoryBody(message))) return message;
  return compactHistoryMessage(message);
}
