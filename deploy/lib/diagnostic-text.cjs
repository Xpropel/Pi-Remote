// Generated from extension/src/diagnostic-text.ts. Run npm run build:extension.
"use strict";
/** Plain-text diagnostics only. Exporters separately allowlist non-secret
 * values, so a malformed entry or unrecognized token is never shared.
 * Keep this dependency-free and valid JavaScript. The build publishes this
 * pure function for the standalone web and attach installations. */
function redactDiagnosticText(input = "", mask = "***", values = [""]) {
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

// Shared writer from extension/src/diagnostic-log.ts
const fs = require("node:fs");

// Shared by the standalone Pi extension and the background attach process.
// Keep this file valid JavaScript for the dependency-free CLI build.
const LOCAL_LOG_FLAGS = (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

function regularPrivateLog(file = "") {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return !st || (st.isFile() && st.nlink === 1);
}

/** Open for append and restrict access before deciding whether to rotate.
 * Recheck the observed file identity at rotation time. Another Pi instance
 * may have renamed it already. Never truncate or reopen a linked file. */
function appendPrivateLog(file = "", line = "", limit = 0) {
  for (let pass = 0; pass < 2; pass++) {
    if (!regularPrivateLog(file)) return;
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | LOCAL_LOG_FLAGS;
    const fd = fs.openSync(file, flags, 0o600);
    let st;
    try {
      st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return;
      if (process.platform !== "win32" && (st.mode & 0o077)) fs.fchmodSync(fd, 0o600);
      if (st.size + Buffer.byteLength(line) <= limit) {
        fs.writeFileSync(fd, line, "utf8");
        return;
      }
    } finally { fs.closeSync(fd); }
    if (pass || !regularPrivateLog(file + ".old")) return;
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!current || current.dev !== st.dev || current.ino !== st.ino) continue;
    if (!current.isFile() || current.nlink !== 1) return;
    fs.renameSync(file, file + ".old");
  }
}

module.exports = { redactDiagnosticText, appendPrivateLog };
