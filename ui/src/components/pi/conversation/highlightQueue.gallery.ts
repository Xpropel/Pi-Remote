// The static gallery opens from file:// and has one self-contained script.
// It needs no remote viewer or worker and only renders local examples.
export { highlightToLines as workerHighlight } from "../../../pi/model/highlight.ts"
export function stopHighlighting() {}
