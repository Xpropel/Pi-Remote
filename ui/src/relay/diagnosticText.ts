// Generated from extension/src/diagnostic-text.ts. Run npm run build:extension.
/** Plain-text diagnostics only. Exporters separately allowlist non-secret
 * values, so a malformed entry or unrecognized token is never shared.
 * Keep this dependency-free and valid JavaScript. The build publishes this
 * pure function for the standalone web and attach installations. */
export function redactDiagnosticText(input = "", mask = "***", values = [""]) {
  if (!input) return "";
  if (input.length > 64 * 1024) return "[oversized diagnostic entry omitted]";
  let text = input;
  for (const secret of values) {
    if (secret.length >= 4) text = text.split(secret).join(mask);
  }
  // Remove full links with embedded authentication, including nested app
  // links and escaped query strings. Ordinary URLs and host:port survive.
  text = text.replace(/(?:https?|wss?|pi-remote):\/\/[^\s<>"']+/gi, raw => {
    if (!/[?#@%]/.test(raw)) return raw;
    if (/^pi-remote:/i.test(raw)) return mask;
    try {
      const url = new URL(raw);
      return url.origin + (url.pathname === "/" ? "/" : "/…");
    } catch { return mask; }
  });
  // A cookie header can contain multiple fields with unrecognized names.
  // Do not try to split on semicolons or commas inside a header value.
  text = text.replace(/\b((?:set-)?cookie["']?[ \t]*[:=][ \t]*)[^\r\n]+/gi, (_all, name) => name + mask);
  text = text.replace(/\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*)("[^\r\n]*|'[^\r\n]*)/gi, (_all, name) => name + mask);
  // Match authorization before assignments. Masking just the word
  // "Bearer" would expose the credential that immediately follows it.
  text = text.replace(/\b((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*["']?(?:(?:bearer|basic|token)[ \t]+)?)[^\s,"';]+/gi, (_all, header) => header + mask);
  text = text.replace(/\b((?:bearer|basic)[ \t]+)[A-Za-z0-9._~+/=-]{6,}/gi, (_all, scheme) => scheme + mask);
  // Quoted values may contain whitespace and escaped characters. If a
  // value runs off the end of the line discard the rest of that line.
  text = text.replace(
    /\b((?:[a-z0-9_-]{1,64}[_-])?(?:token|secret|password|passwd|passphrase|api[_-]?(?:key|secret)|authorization[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?key|(?:auth|device|local|admin|relay|viewer|refresh|access|id)[_-]?token|pair(?:ing)?[_-]?code|cookie|set-cookie|jwt|priv|content[_-]?key)["']?[ \t]*[:=][ \t]*)("(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s"',;&]+)/gi,
    (_all, name, value) => {
      const quote = /^["']/.test(value) ? value[0] : "";
      return name + quote + mask + quote;
    },
  );
  return text
    .replace(/([?#&](?:t|token|pair|key|access[_-]?token)=)[^&\s#]+/gi, (_all, prefix) => prefix + mask)
    .replace(/(--pair(?:=|[ \t]+))(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[a-z0-9]{4}[ \t]+[a-z0-9]{4}\b|\S+)/gi, (_all, prefix) => prefix + mask)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, mask)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9._-]{8,}/gi, mask);
}
