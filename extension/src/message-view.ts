import { FRAME_MAX_BYTES } from "./constants";
import { shrinkImagesWithBudget } from "./crypto";
import { fitsHistoryBody, previewHistoryMessage } from "./message-preview";
export { compactHistoryMessage, fitsHistoryBody, historyExcerpt } from "./message-preview";

// A stored record is independent of the browser's display budget. Leave
// space for a complete GCM envelope, base64 expansion and frame metadata.
const COMPLETE_HISTORY_BYTES = Math.floor((FRAME_MAX_BYTES - 128 * 1024) * 3 / 4) - 28;

export function historyMessage(raw: any, complete = false): any {
  if (!complete) return previewHistoryMessage(raw, shrinkImagesWithBudget);
  const body = shrinkImagesWithBudget(raw);
  return fitsHistoryBody(body, COMPLETE_HISTORY_BYTES) ? body : null;
}
