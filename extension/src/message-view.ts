import { shrinkImagesWithBudget } from "./crypto";
import { previewHistoryMessage } from "./message-preview";
export { compactHistoryMessage, fitsHistoryBody, historyExcerpt } from "./message-preview";

export function historyMessage(raw: any, complete = false): any {
  const displayed = previewHistoryMessage(raw, shrinkImagesWithBudget);
  return complete && displayed !== raw ? null : displayed;
}
