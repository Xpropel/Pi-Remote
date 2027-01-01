/** File format checks shared by the generated extension and attach kit.
 * This module stays valid JavaScript for the standalone Node build. */
function profileDictionary(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

export function checkProfileShape(data, label, ErrorType) {
  const key = label === "models.json" ? "providers" : label === "mcp.json" ? "mcpServers" : "";
  if (!key || data[key] === undefined) return;
  const entries = data[key];
  const invalid = () => new ErrorType("internal", "Unexpected configuration format. Check the file on the computer before editing.");
  if (!profileDictionary(entries)) throw invalid();
  // Pi skips invalid MCP siblings. The MCP writer validates the selected
  // entry and preserves all other definitions, including malformed ones.
  if (key === "mcpServers") return;
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
}
