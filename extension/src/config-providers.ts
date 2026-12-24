/** Provider access shared by the generated extension and attach kit.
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
  for (const name of Object.keys(entries)) {
    const entry = entries[name];
    if (!profileDictionary(entry)) throw invalid();
    if (key !== "providers" || entry.models === undefined) continue;
    if (!Array.isArray(entry.models)) throw invalid();
    const ids = new Set();
    for (const model of entry.models) {
      if (!profileDictionary(model) || typeof model.id !== "string" || !model.id || ids.has(model.id)) throw invalid();
      ids.add(model.id);
    }
  }
}

export function checkProfileRename(exists, taken, ErrorType) {
  if (!exists) throw new ErrorType("not_found", "The item has changed or was deleted. Reload the list and try again.");
  if (taken) throw new ErrorType("bad_args", "This name or ID is already in use. Choose a different one.");
}

/** Stored credentials take priority in Pi. A command belongs to the local
 * operator and is never executed by model discovery or created remotely. */
export function profileKeyInfo(cfg, auth, mask) {
  if (auth?.type === "oauth") return { hasApiKey: true, apiKeyHint: "OAuth", apiKeySource: "auth.json" };
  if (auth?.type === "api_key") return mask(auth.key, "auth.json");
  return mask(cfg.apiKey, "models.json");
}

function profileOrigin(value) {
  if (!value) return "";
  try { return new URL(value).origin; } catch { return ""; }
}

export function saveProfileProvider(options) {
  const { tx, id, args, modelsPath, authPath, validateUrl, validateId, builtin, ErrorType } = options;
  const models = tx.read(modelsPath, "models.json").data;
  const auth = tx.read(authPath, "auth.json").data;
  const providers = { ...models.providers };
  const existing = Object.hasOwn(providers, id) ? providers[id] : null;
  const credential = Object.hasOwn(auth, id) ? auth[id] : null;
  const entry = { ...existing };
  const clear = args.clearApiKey === true;
  const key = typeof args.apiKey === "string" ? args.apiKey.trim() : "";
  const invalid = message => new ErrorType("bad_args", message);
  if ((args.apiKey != null && typeof args.apiKey !== "string") || key.length > 2000 || /[\u0000-\u001f\u007f]/.test(key) || (key && clear)) {
    throw invalid("Invalid API Key format");
  }
  if (key.startsWith("!")) throw invalid("Configure command-based keys directly on the computer.");
  if ((key || clear) && credential && credential.type !== "api_key") {
    throw invalid("Manage this sign-in in Pi on the computer. API key changes cannot replace it.");
  }
  const has = field => Object.hasOwn(args, field);
  for (const field of ["name", "baseUrl", "api"]) {
    if (!has(field)) continue;
    if (typeof args[field] !== "string" && args[field] !== null) throw invalid("Invalid provider configuration format");
    const value = args[field]?.trim();
    if (!value) delete entry[field];
    else if (field === "baseUrl") entry[field] = validateUrl(value, "baseUrl");
    else if (field === "api") entry[field] = validateId(value, "API protocol", 80);
    else entry[field] = validateId(value, "Provider name", 120);
  }
  if (has("authHeader")) {
    if (typeof args.authHeader === "boolean") entry.authHeader = args.authHeader;
    else if (args.authHeader === null) delete entry.authHeader;
    else throw invalid("Invalid provider configuration format");
  }
  const priorOrigin = profileOrigin(existing?.baseUrl || builtin?.baseUrl);
  const newOrigin = profileOrigin(entry.baseUrl || builtin?.baseUrl);
  if (has("baseUrl") && priorOrigin !== newOrigin) {
    const headers = Object.keys(entry.headers || {}).length || entry.models?.some(model => Object.keys(model.headers || {}).length);
    if (headers || (!(key || clear) && (entry.apiKey || credential))) {
      throw invalid("The provider address changed. Use a new provider or review its credentials and headers on the computer.");
    }
  }

  // Key-only changes to a built-in provider go to auth.json. For an existing
  // stored key, update that entry and remove a shadowed models.json copy.
  const inModels = !!(existing || entry.baseUrl || entry.api || entry.name || has("authHeader") || args.storage === "models");
  const inAuth = !!credential || !inModels;
  if (!inModels && !key && !clear) throw invalid("Please provide a Base URL or API Key");
  if (inModels) {
    if (clear || (key && inAuth)) delete entry.apiKey;
    else if (key) entry.apiKey = key;
    if (!existing || JSON.stringify(existing) !== JSON.stringify(entry)) {
      tx.write(modelsPath, { ...models, providers: { ...providers, [id]: entry } });
    }
  }
  if (inAuth && (key || clear)) {
    const updated = { ...auth };
    if (clear) delete updated[id];
    else updated[id] = { ...credential, type: "api_key", key };
    tx.write(authPath, updated);
  }
  return { ok: true, id };
}

/** Pi supports $NAME, braced variables and escaped $ / ! characters.
 * Resolution here is confined to the supplied environment. Never run a
 * configured command or quietly switch to an unrelated fallback key. */
function profileSettingValue(raw, env, ErrorType) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const text = raw.trim();
  const fail = () => new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  if (text.startsWith("!")) throw new ErrorType("bad_args", "Model discovery cannot run a command. Add models manually or use an environment variable.");
  const value = text.replace(/\$(?:([$!])|\{([^}]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, literal, braced, bare) => {
    if (literal) return literal;
    const name = braced ?? bare;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return match;
    const replacement = env && Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof replacement !== "string" || !replacement.trim()) throw fail();
    return replacement;
  });
  if (/[\u0000-\u001f\u007f]/.test(value)) throw fail();
  return value.trim();
}

export function profileDiscoveryAccess({ cfg, authEntry, args, builtin, baseUrl, env, ErrorType }) {
  const configured = profileOrigin(cfg.baseUrl || builtin?.baseUrl);
  const origin = profileOrigin(baseUrl);
  const moved = origin !== configured && (configured || authEntry || cfg.apiKey || cfg.headers);
  if (moved) throw new ErrorType("bad_args", "The provider address changed. Use a new provider or review its credentials and headers on the computer.");
  const override = typeof args.apiKey === "string" && args.apiKey.trim();
  let apiKey = "";
  if (override) apiKey = profileSettingValue(override, env, ErrorType);
  else if (authEntry?.type === "api_key") {
    // Credential-local environment values take precedence for this key.
    const vars = profileDictionary(authEntry.env) ? { ...env, ...authEntry.env } : env;
    apiKey = profileSettingValue(authEntry.key, vars, ErrorType);
    if (!apiKey) throw new ErrorType("bad_args", "A configured key or header could not be resolved. Check the environment on the computer.");
  } else if (authEntry?.type === "oauth") {
    if (!authEntry.access || (Number.isFinite(authEntry.expires) && authEntry.expires <= Date.now())) {
      throw new ErrorType("auth_failed", "Sign in again in Pi on the computer, then retry.");
    }
    apiKey = authEntry.access;
  } else if (cfg.apiKey) apiKey = profileSettingValue(cfg.apiKey, env, ErrorType);
  else if (builtin?.envVars && origin === profileOrigin(builtin.baseUrl)) {
    for (const name of builtin.envVars) {
      if (typeof env?.[name] === "string" && env[name].trim()) { apiKey = env[name].trim(); break; }
    }
  }
  const customHeaders = {};
  if (profileDictionary(cfg.headers)) {
    for (const [key, raw] of Object.entries(cfg.headers)) {
      if (["__proto__", "constructor", "prototype"].includes(key) || typeof raw !== "string") continue;
      const value = profileSettingValue(raw, env, ErrorType);
      if (value) customHeaders[key] = value;
    }
  }
  return { apiKey, customHeaders };
}

export async function fetchProfileList(fetcher, candidate, signal, ErrorType) {
  const configured = new URL(candidate.url);
  let endpoint = configured;
  for (let redirect = 0; redirect <= 3; redirect++) {
    const res = await fetcher(endpoint.href, { method: "GET", headers: candidate.headers, signal, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(res.status)) return res;
    try { await res.body?.cancel(); } catch { /* finished */ }
    const location = res.headers?.get?.("location");
    if (!location) break;
    endpoint = new URL(location, endpoint);
    if (endpoint.origin !== configured.origin || endpoint.username || endpoint.password) break;
  }
  throw new ErrorType("bad_args", "Model list redirected to a different address or too many times. Check the provider URL.");
}
