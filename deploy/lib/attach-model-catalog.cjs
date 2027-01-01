"use strict";

// Inspect the Pi installation's *data* files. Starting a CLI or opening
// ModelRuntime would execute local credential commands, create auth.json
// and resolve every provider just to paint the first page of settings.
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { createHmac, randomBytes, createHash } = require("node:crypto");
const { findOnPath, findPiInfo, findPiPackageDir } = require("./attach-sysops.cjs");
const { AttachCommandError, attachIsObject, attachReadJsonObjectFile } = require("./config-bridge.cjs");
const { DATA_LIMITS } = require("./contract.generated.mjs");
const { access, field, visibleUrl, valid, fail } = require("./attach-model-access.cjs");
const { checkProfileShape } = require("./config-io.cjs");
const { sessionFileStamp } = require("./read-file.cjs");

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
    // Static data belongs to the installation. Never retain profile
    // documents, resolved credentials or viewer requests here.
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

function snapshot(ctl, directory, documents, epoch = ctl.modelEpoch || 0, observe) {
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
    const granted = access(id, cfg, stored, env, observe);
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

// Installed maps contain only public rows and are replaced on reload.
// Retain only references to the IDs already owned by each installation.
const installedOrders = new WeakMap();

function modelOrder(state, entry) {
  if (entry.order) return entry.order;
  const { custom, builtins } = entry;
  let order = custom.size ? undefined : installedOrders.get(builtins);
  if (!order) {
    if (custom.size && builtins.size) {
      const ids = new Set(builtins.keys());
      for (const id of custom.keys()) ids.add(id);
      order = [...ids].sort();
    } else order = [...(custom.size ? custom : builtins).keys()].sort();
    if (!custom.size && order.length <= VIEW_ROWS) installedOrders.set(builtins, order);
  }
  // The projection reserves space for orders covered by its custom rows.
  const cost = builtins.size <= custom.size ? 0 : order.length;
  if (state.projected && cost <= state.remainingIds) {
    state.remainingIds -= cost;
    entry.order = order;
  }
  return order;
}

function matchingIds(state, entry, term, fingerprint) {
  if (entry.matches?.fingerprint === fingerprint) return entry.matches.ids;
  const ids = modelOrder(state, entry).filter(id => {
    if (id.toLowerCase().includes(term)) return true;
    const raw = entry.custom.get(id) || entry.builtins.get(id);
    return typeof raw.name === "string" && raw.name.toLowerCase().includes(term);
  });
  // Keep one subset per indexed provider. The cursor fingerprint binds
  // it to the active filters without retaining the search text.
  if (entry.order) {
    const budget = state.remainingIds + (entry.matches?.ids.length ?? 0);
    if (ids.length <= budget) {
      state.remainingIds = budget - ids.length;
      entry.matches = { fingerprint, ids };
    }
  }
  return ids;
}

function providerMatches(info, term) {
  return !term || info.id.toLowerCase().includes(term) || info.name?.toLowerCase().includes(term);
}

function orderedProviders(state, provider) {
  const entries = provider ? [state.entries.get(provider)] : state.orderedProviders || [...state.entries.values()];
  if (provider && !entries[0]) throw fail("not_found");
  if (!provider && !state.orderedProviders) {
    entries.sort((a, b) => Number(b.info.configured) - Number(a.info.configured) || compare(a.info.id, b.info.id));
    if (state.projected) state.orderedProviders = entries;
  }
  return entries;
}

function pageFor(frame, state) {
  const { op, deviceId, cursor, limit = DATA_LIMITS.settingsPageDefault, query = "", provider, availableOnly = false } = frame;
  const { revision, catalog } = state;
  const term = query.toLowerCase();
  const providers = op === "models.providers";
  const fingerprint = createHmac("sha256", revisionKey)
    .update(JSON.stringify([deviceId, revision, op, term, provider, availableOnly])).digest("base64url").slice(0, 16);
  const offset = cursor ? Number(cursor.slice(17)) : 0;
  if (cursor && !cursor.startsWith(fingerprint + ".")) throw fail("stale_cursor");
  const window = !providers && state.window;
  const entries = window ? [] : orderedProviders(state, provider);
  const result = [];
  let bytes = 0, total = 0, availableCount = 0, full = false;
  function include(row) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > DATA_LIMITS.modelBytes - 2048) full = true;
    else result.push(row);
    if (result.length === limit) full = true;
  }
  if (window) {
    // An incomplete prefix must never look like the end of a catalog.
    // A different filter or a larger page may need a fresh snapshot.
    if (window.fingerprint !== fingerprint || offset < window.start ||
        (window.end < window.total && offset + limit > window.end)) return;
    total = window.total;
    for (const block of window.blocks) {
      if (block.end <= offset) continue;
      const [id, available, rows] = JSON.parse(block.body);
      for (let i = Math.max(0, offset + rows.length - block.end); !full && i < rows.length; i++) {
        const [editable, row] = rows[i];
        include({ provider: id, available, editable, ...row });
      }
      if (full) break;
    }
  }
  for (const entry of entries) {
    const { info, builtins, custom } = entry;
    const group = providerMatches(info, term);
    if (providers) {
      if (!group) continue;
      availableCount += info.availableCount;
      if (total++ >= offset && !full) include(info);
      continue;
    }
    if (!info.modelCount || (availableOnly && !info.configured)) continue;
    if (group && (full || total + info.modelCount <= offset)) {
      total += info.modelCount;
      continue;
    }
    const order = group ? modelOrder(state, entry) : matchingIds(state, entry, term, fingerprint);
    const start = Math.max(0, offset - total);
    total += order.length;
    for (let i = start; !full && i < order.length; i++) {
      const id = order[i], editable = custom.has(id);
      const raw = editable ? custom.get(id) : builtins.get(id);
      include({ provider: info.id, available: info.configured, editable, ...(editable && !state.projected ? spec(raw) : raw) });
    }
  }
  if (cursor && offset >= total) throw fail("stale_cursor");
  const end = offset + result.length;
  const nextCursor = end < total ? fingerprint + "." + end : null;
  return { deviceId, revision, total, catalog, nextCursor,
    ...(providers ? { providers: result, availableCount } : { models: result }) };
}

// A single model picker can page through the same catalog dozens of
// times. Share only detached public fields during that short interaction.
const views = new WeakMap();
const preparing = new WeakMap();
const VIEW_MS = 1500;
const VIEW_BYTES = 1024 * 1024;
const VIEW_ROWS = 4096;
const BLOCK_ROWS = 128;

function forgetView(ctl) {
  const view = views.get(ctl);
  if (view) clearTimeout(view.timer);
  views.delete(ctl);
}

function source(ctl) {
  const files = locations(ctl);
  const stamp = file => {
    const info = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) return "";
    if (!info.isFile() || info.nlink !== 1n) throw fail("internal");
    return sessionFileStamp(info);
  };
  try {
    const models = stamp(files.models);
    // Pi's bundled models already share the static installation index.
    if (!models) return null;
    return JSON.stringify([ctl.accountId, ctl.deviceId, ctl.manifestBatch?.generation, ctl.modelEpoch,
      files.models, models, stamp(files.auth)]);
  } catch { return null; }
}

// Once the reader continues beyond a full view, keep a byte-bounded range
// from this cursor. Blocks contain just the public fields in display order,
// with a shared provider label and an editable flag for each definition.
async function nextWindow(state, frame, data, bytes, current) {
  if (!frame.cursor || !data.nextCursor) return;
  const [fingerprint, next] = data.nextCursor.split(".");
  const start = Number(next) - data.models.length;
  const term = frame.query?.toLowerCase();
  const blocks = [];
  await yieldTurn();
  if (!current()) return;
  let skip = start, end = start, until = performance.now() + 3;
  outer: for (const entry of orderedProviders(state, frame.provider)) {
    const { info, builtins, custom } = entry;
    if (frame.availableOnly && !info.configured) continue;
    const group = providerMatches(info, term);
    if (group && skip >= info.modelCount) {
      skip -= info.modelCount;
      continue;
    }
    const ids = group ? modelOrder(state, entry) : matchingIds(state, entry, term, fingerprint);
    if (skip >= ids.length) {
      skip -= ids.length;
      continue;
    }
    for (let i = skip; i < ids.length; i += BLOCK_ROWS) {
      if (performance.now() >= until) {
        await yieldTurn();
        if (!current()) return;
        until = performance.now() + 3;
      }
      const rows = [];
      for (const id of ids.slice(i, i + BLOCK_ROWS)) {
        const value = custom.get(id);
        const row = value ? spec(value) : builtins.get(id);
        if (typeof value?.name === "string" && value.name !== row.name) return;
        rows.push([!!value, row]);
      }
      const body = JSON.stringify([info.id, info.configured, rows]);
      bytes += Buffer.byteLength(body);
      if (bytes > VIEW_BYTES || blocks.length === VIEW_ROWS) break outer;
      end += rows.length;
      blocks.push({ end, body });
    }
    skip = 0;
  }
  if (!blocks.length) return;
  return { start, end, total: data.total, blocks, fingerprint };
}

async function projection(state, { detail, bytes, current, frame, data }) {
  let rows = state.entries.size;
  if (rows > VIEW_ROWS) return;
  const entries = new Map();
  let until = performance.now();
  for (const { info, builtins, custom } of state.entries.values()) {
    // Login activity can change with the clock alone.
    if (info.keySource === "oauth") return;
    // Detach even sliced labels from the source JSON. Installed models
    // are already public, owned by the installation's independent cache.
    const body = JSON.stringify(info);
    bytes += Buffer.byteLength(body);
    if (bytes > VIEW_BYTES) return;
    const copy = JSON.parse(body);
    entries.set(copy.id, { info: copy, builtins, custom: new Map() });
    if (detail === true || detail === info.id) rows += custom.size;
  }
  // A provider with at least as many custom as installed models needs
  // at most two IDs per custom row. Reserve its combined order first.
  // Other orders and filtered subsets share the remaining references.
  const view = { catalog: state.catalog, revision: state.revision, entries, projected: true, remainingIds: VIEW_ROWS * 2 };
  if (!detail) return view;
  // Keep the summaries for other settings tabs, charging the same byte
  // budget whether the model rows are held decoded or in blocks.
  const headerBytes = bytes;
  const packed = async () => {
    const window = await nextWindow(state, frame, data, headerBytes, current);
    if (window) return { ...view, window };
  };
  if (rows > VIEW_ROWS) return packed();
  for (const { info, builtins, custom } of state.entries.values()) {
    if (detail !== true && detail !== info.id) continue;
    const selected = entries.get(info.id).custom;
    if (builtins.size <= custom.size) view.remainingIds -= info.modelCount;
    // Limit transient string copies as well as the retained map. On a
    // longer rebuild let ordinary device commands and cancellation run.
    const chunk = [];
    for (const value of custom.values()) {
      const row = spec(value);
      if (typeof value.name === "string" && value.name !== row.name) return;
      chunk.push(row);
      if (chunk.length < BLOCK_ROWS && selected.size + chunk.length < custom.size) continue;
      const block = JSON.stringify(chunk);
      bytes += Buffer.byteLength(block);
      if (bytes > VIEW_BYTES) {
        for (const entry of entries.values()) entry.custom.clear();
        return packed();
      }
      for (const item of JSON.parse(block)) selected.set(item.id, item);
      chunk.length = 0;
      if (rows >= 512 && performance.now() >= until) {
        await yieldTurn();
        if (!current()) return;
        until = performance.now() + 3;
      }
    }
  }
  return view;
}

function unchangedEnvironment(ctl, missing) {
  for (const name of missing) {
    if (Object.hasOwn(ctl.env ?? {}, name) || Object.hasOwn(ctl.childEnv ?? {}, name)) return false;
  }
  return true;
}

async function readPage(ctl, frame, directory, check, current) {
  // Allow an abandoned picker to cancel before opening configuration
  // files again. Read all source versions after this scheduling point.
  if (!views.has(ctl)) {
    await yieldTurn();
    if (!current()) return;
  }
  // Readers of the same continuation wait only for preparation. Each
  // request still rechecks cancellation, files and its own filters.
  while (frame.cursor) {
    const pending = preparing.get(ctl);
    if (pending?.cursor !== frame.cursor) break;
    await pending.promise;
    if (!current()) return;
  }
  const before = source(ctl);
  const prior = views.get(ctl);
  const list = frame.op === "models.list";
  const front = list && !frame.provider && !frame.cursor && !frame.query;
  if (before && prior?.source === before && prior.installed === directory.providers &&
      unchangedEnvironment(ctl, prior.missing)) {
    if (!list || prior.detail === true || (frame.provider && prior.detail === frame.provider)) {
      const page = pageFor(frame, prior.state);
      if (page) return check(frame.op, page);
    }
    if (front && prior.front && prior.front.limit === frame.limit && prior.front.available === frame.availableOnly) {
      return JSON.parse(prior.front.body);
    }
  }
  forgetView(ctl);
  const missing = new Set();
  let eligible = !!before;
  const observe = (name, present) => {
    if (present || name.length > 200 || (missing.size >= 128 && !missing.has(name))) eligible = false;
    else missing.add(name);
  };
  const state = snapshot(ctl, directory, documents(ctl), undefined, before ? observe : undefined);
  const data = check(frame.op, pageFor(frame, state));
  if (!eligible || preparing.has(ctl)) return data;
  // Summary requests never materialize all model rows. On a broad list,
  // wait for a continuation to prepare the rest of the picker.
  const detail = list && (frame.provider || !!frame.cursor);
  const body = front ? JSON.stringify(data) : "";
  let projected;
  const { promise, resolve } = Promise.withResolvers();
  preparing.set(ctl, { cursor: frame.cursor, promise });
  try {
    projected = await projection(state, { detail, bytes: Buffer.byteLength(body), current, frame, data });
  } finally {
    preparing.delete(ctl);
    resolve();
  }
  if (!current()) return;
  if (before !== source(ctl) || !unchangedEnvironment(ctl, missing)) {
    // A local save can arrive while the user is paging through a long
    // list. Re-evaluate the cursor against the new revision exactly once.
    return check(frame.op, pageFor(frame, snapshot(ctl, directory, documents(ctl))));
  }
  if (projected) {
    const timer = setTimeout(forgetView, VIEW_MS, ctl);
    timer.unref?.();
    views.set(ctl, {
      source: before, installed: directory.providers, state: projected, detail, timer,
      missing: JSON.parse(JSON.stringify([...missing])),
      front: front ? { body, limit: frame.limit, available: frame.availableOnly } : null,
    });
  }
  return data;
}

module.exports = { installed, locations, documents, snapshot, pageFor, readPage, forgetView };
