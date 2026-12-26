"use strict";

/** Canonical JSON for enrollment, signatures and history checks: object keys sorted recursively, array order
 *  preserved, no whitespace. Deterministic for any JSON-parsed frame, so the relay and
 *  the web end derive byte-identical payloads from the same logical frame. */
function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const parts = [];
  for (const key of Object.keys(value).sort()) parts.push(JSON.stringify(key) + ":" + canonicalJson(value[key]));
  return "{" + parts.join(",") + "}";
}

module.exports = { canonicalJson };
