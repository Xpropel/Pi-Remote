"use strict";

// Inspect the Pi installation's *data* files. Starting a CLI or opening
// ModelRuntime would execute local credential commands, create auth.json
// and resolve every provider just to paint the first page of settings.
const fs = require("node:fs");
const path = require("node:path");
const { createHmac, randomBytes, createHash } = require("node:crypto");
const { findOnPath, findPiInfo, findPiPackageDir } = require("./attach-sysops.cjs");
const { AttachCommandError, attachIsObject, attachReadJsonObjectFile } = require("./config-bridge.cjs");
const { DATA_LIMITS } = require("./contract.generated.mjs");
const { access, field, visibleUrl, valid, fail } = require("./attach-model-access.cjs");
const { checkProfileShape } = require("./config-io.cjs");

const revisionKey = randomBytes(32);
const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const empty = () => ({ providers: new Map(), catalog: "configured", stamp: "" });

function service(row, input) {
  if (valid(input.api, 80)) row.api = input.api;
  if (input.baseUrl) {
    if (visibleUrl(input.baseUrl)) row.baseUrl = input.baseUrl;
    else row.baseUrlHidden = true;
  }
}

// An editable row carries only properties of that exact definition. Never
// fill editor fields with an inherited endpoint or built-in token limit.
function spec(source) {
  const row = { id: source.id };
  service(row, source);
  if (valid(source.name)) row.name = source.name;
  if (typeof source.reasoning === "boolean") row.reasoning = source.reasoning;
  if (Array.isArray(source.input)) {
    const clean = [...new Set(source.input.filter(x => x === "text" || x === "image"))];
    if (clean.length) row.input = clean;
  }
  for (const key of ["contextWindow", "maxTokens"]) {
    const n = source[key];
    if (Number.isSafeInteger(n) && n > 0 && n <= (key === "contextWindow" ? 10000000 : 2000000)) row[key] = n;
  }
  if (source.reasoning === false) row.thinkingLevels = ["off"];
  else if (Array.isArray(source.thinkingLevels)) {
    row.thinkingLevels = levels.filter(x => source.thinkingLevels.includes(x));
  } else if (source.reasoning === true || source.thinkingLevelMap) {
    const mapping = source.thinkingLevelMap;
    row.thinkingLevels = levels.filter(x => mapping?.[x] !== null &&
      ((x !== "xhigh" && x !== "max") || mapping?.[x] !== undefined));
  }
  if (typeof source.fast === "boolean" || source.serviceTier === "fast") row.fast = !!source.fast || source.serviceTier === "fast";
  return row;
}

function installation(ctl) {
  const { platform } = ctl;
  const env = { ...ctl.env, ...ctl.childEnv };
  const names = platform === "win32" ? ["pi.exe", "pi.cmd", "pi.bat", "pi"] : ["pi"];
  const selected = String(env.PI_REMOTE_PI_BIN || "").trim();
  const bin = selected && selected !== "pi" ? selected :
    findOnPath(names, platform, env) || findPiInfo(() => null, env, platform)?.path;
  if (!bin || !path.isAbsolute(bin)) return;
  let info = findPiPackageDir(bin, platform);
  if (!info && platform === "win32") {
    // Windows npm shims are adjacent to node_modules, not symlinks.
    info = findPiPackageDir(path.join(path.dirname(bin), "node_modules/@earendil-works/pi-coding-agent"), platform);
  }
  if (!info) return;
  for (let dir = info.packageDir; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const ai = path.join(dir, "node_modules/@earendil-works/pi-ai");
    try {
      const pkg = attachReadJsonObjectFile(path.join(ai, "package.json"), "package.json").data;
      if (pkg.name === "@earendil-works/pi-ai") return path.join(ai, "dist/providers/data");
    } catch {}
  }
}

async function loadData(ctl) {
  const root = installation(ctl);
  if (!root) return empty();
  const files = (await fs.promises.readdir(root)).filter(name => /^[a-z0-9._-]+\.json$/i.test(name)).sort();
  if (!files.length || files.length > 256) return empty();
  const providers = new Map();
  const hash = createHash("sha256");
  let bytes = 0;
  for (const name of files) {
    const file = path.join(root, name);
    const info = await fs.promises.lstat(file);
    bytes += info.size;
    if (!info.isFile() || info.size > 2 * 1024 * 1024 || bytes > 16 * 1024 * 1024) return empty();
    const raw = await fs.promises.readFile(file, "utf8");
    hash.update(raw);
    const groups = JSON.parse(raw);
    for (const group of Object.values(groups)) {
      for (const model of Object.values(group)) {
        if (model?.type !== "chat" || !valid(model.provider, 120) || !valid(model.id)) continue;
        let items = providers.get(model.provider);
        if (!items) providers.set(model.provider, items = new Map());
        items.set(model.id, spec(model));
      }
    }
  }
  return providers.size ? { providers, catalog: "installed", stamp: hash.digest("hex") } : empty();
}

function installed(ctl) {
  if (!ctl.staticModelCache || ctl.staticModelCache.expires <= Date.now()) {
    // This is the only retained cache. Never retain profile contents,
    // resolved credentials or a viewer request in this cache.
    ctl.staticModelCache = {
      expires: Date.now() + 60000,
      result: loadData(ctl).catch(empty),
    };
  }
  return ctl.staticModelCache.result;
}

function locations(ctl) {
  const dir = ctl.configAgentDir();
  return { auth: path.join(dir, "auth.json"), models: path.join(dir, "models.json") };
}

function documents(ctl, read = attachReadJsonObjectFile) {
  const files = locations(ctl);
  const models = read(files.models, "models.json").data;
  const auth = read(files.auth, "auth.json").data;
  checkProfileShape(models, "models.json", AttachCommandError);
  return { models, auth };
}

function snapshot(ctl, directory, documents, epoch = ctl.modelEpoch || 0) {
  const { models, auth } = documents;
  const env = { ...ctl.env, ...ctl.childEnv };
  const entries = new Map();
  const digest = createHmac("sha256", revisionKey)
    .update(JSON.stringify([ctl.deviceId, epoch, directory.stamp, models, auth]));
  const ids = new Set([...directory.providers.keys(), ...Object.keys(models.providers || {}), ...Object.keys(auth)]);
  for (const id of ids) {
    if (!valid(id, 120)) continue;
    const cfg = field(models.providers, id) || {};
    const stored = field(auth, id);
    const granted = access(id, cfg, stored, env);
    const builtins = directory.providers.get(id) || new Map();
    const custom = new Map();
    let count = builtins.size;
    for (const model of cfg.models || []) {
      if (!valid(model.id)) continue;
      custom.set(model.id, model);
      if (!builtins.has(model.id)) count++;
    }
    const info = {
      id, inModelsJson: field(models.providers, id) !== undefined, inAuthJson: stored !== undefined,
      configured: granted.configured, keySource: granted.source,
      modelCount: count, availableCount: granted.configured ? count : 0,
      canDiscover: granted.canDiscover,
    };
    if (valid(cfg.name)) info.name = cfg.name;
    if (typeof cfg.authHeader === "boolean") info.authHeader = cfg.authHeader;
    service(info, cfg);
    if (!info.inModelsJson && granted.canDiscover) info.baseUrl = granted.target;
    entries.set(id, { cfg, stored, access: granted, builtins, custom, info });
    // Include any effective environment changes without disclosing the
    // value or giving an offline oracle for low-entropy settings.
    digest.update(JSON.stringify([id, granted]));
  }
  return { revision: digest.digest("hex").slice(0, 32), catalog: directory.catalog, entries };
}

function pageFor(frame, state) {
  const { op, deviceId, cursor, limit = 50, query = "", provider, availableOnly = false } = frame;
  const { revision, catalog } = state;
  const term = query.toLowerCase();
  const providers = op === "models.providers";
  const fingerprint = createHmac("sha256", revisionKey)
    .update(JSON.stringify([deviceId, revision, op, term, provider, availableOnly])).digest("base64url").slice(0, 16);
  const offset = cursor ? Number(cursor.slice(17)) : 0;
  if (cursor && !cursor.startsWith(fingerprint + ".")) throw fail("stale_cursor");
  const entries = provider ? [state.entries.get(provider)] : [...state.entries.values()];
  if (provider && !entries[0]) throw fail("not_found");
  entries.sort((a, b) => Number(b.info.configured) - Number(a.info.configured) || compare(a.info.id, b.info.id));
  const result = [];
  let bytes = 0, total = 0, availableCount = 0, full = false;
  function include(row) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > DATA_LIMITS.modelBytes - 2048) full = true;
    else result.push(row);
    if (result.length === limit) full = true;
  }
  for (const { info, builtins, custom } of entries) {
    const group = !term || info.id.toLowerCase().includes(term) || info.name?.toLowerCase().includes(term);
    if (providers) {
      if (!group) continue;
      availableCount += info.availableCount;
      if (total++ >= offset && !full) include(info);
      continue;
    }
    if (availableOnly && !info.configured) continue;
    if (!term && (full || total + info.modelCount <= offset)) {
      total += info.modelCount;
      continue;
    }
    const ids = custom.size ? new Set([...builtins.keys(), ...custom.keys()]) : builtins.keys();
    for (const id of [...ids].sort()) {
      const raw = custom.get(id) || builtins.get(id);
      if (!group && !id.toLowerCase().includes(term) &&
          !(typeof raw.name === "string" && raw.name.toLowerCase().includes(term))) continue;
      if (total++ < offset || full) continue;
      const editable = custom.has(id);
      include({ provider: info.id, available: info.configured, editable, ...(editable ? spec(raw) : raw) });
    }
  }
  if (cursor && offset >= total) throw fail("stale_cursor");
  const end = offset + result.length;
  const nextCursor = end < total ? fingerprint + "." + end : null;
  return { deviceId, revision, total, catalog, nextCursor,
    ...(providers ? { providers: result, availableCount } : { models: result }) };
}

module.exports = { installed, locations, documents, snapshot, pageFor };
