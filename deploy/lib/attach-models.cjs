"use strict";

// One device writer for the computer's saved catalog. The model actually
// running in a room is selected separately in that room's Pi runtime.
const fs = require("node:fs");
const path = require("node:path");
const { requestId, DATA_LIMITS, isModelsFrame, isModelsData } = require("./contract.generated.mjs");
const { editProfileFiles } = require("./config-io.cjs");
const { AttachCommandError } = require("./config-bridge.cjs");
const { openAckJson } = require("./attach-launch.cjs");
const { projectLocation } = require("./attach-profile.cjs");
const { checkedUrl, fail, discover } = require("./attach-model-access.cjs");
const { installed, documents, locations, snapshot, readPage, forgetView } = require("./attach-model-catalog.cjs");

const UPDATE = "models.update";
const DISCOVER = "models.discover";
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const locked = () => fail("credential_locked");
const conflict = () => fail("revision_conflict");

function replacement(ctl, frame) {
  const ack = ctl.archiveAckKey();
  if (!ack || ctl.authMode !== "key") throw fail("crypto_required");
  const { credential } = frame.change;
  let input;
  try { input = openAckJson(ack, credential.key.ct); }
  catch { throw fail("key_mismatch"); }
  // The same key must never be accepted with a different destination.
  // All patch values are primitives. Compare keys independent of order.
  const patch = frame.change.patch;
  const inner = input?.patch;
  if (input?.type !== "models.credential" || Object.keys(input).length !== 7 || input.deviceId !== frame.deviceId ||
      !inner || typeof inner !== "object" || Array.isArray(inner) || Object.keys(inner).length !== Object.keys(patch).length ||
      Object.keys(patch).some(key => !Object.hasOwn(inner, key) || inner[key] !== patch[key]) ||
      input.binding !== credential.binding || input.ifRevision !== frame.ifRevision || input.provider !== frame.provider ||
      typeof input.key !== "string" || !input.key || input.key.length > 2000 || input.key !== input.key.trim() ||
      input.key.startsWith("!") || /[\x00-\x1f\x7f$]/.test(input.key)) throw fail("bad_args");
  return input.key;
}

function patchValue(existing, patch) {
  const next = { ...existing };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "baseUrl" && value !== null) checkedUrl(value);
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

function hasHeaders(value) {
  return value?.headers != null && Object.keys(value.headers).length > 0;
}

function localHeaders(cfg) {
  return hasHeaders(cfg) || cfg.models?.some(hasHeaders) || Object.values(cfg.modelOverrides || {}).some(hasHeaders);
}

function protectedAccess(entry) {
  return !!entry && (entry.access.source !== "none" || entry.cfg.oauth || localHeaders(entry.cfg));
}

// Pi validates the assembled provider before accepting it. A saved key
// or a display name cannot stand in for a model API and its endpoint.
function verifyProvider(cfg, entry) {
  if (!cfg) return;
  if (cfg.oauth && !cfg.baseUrl) throw fail("bad_args");
  if (!cfg.models?.length && !cfg.baseUrl && !cfg.headers && !cfg.compat &&
      !Object.keys(cfg.modelOverrides || {}).length && !cfg.apiKey && !cfg.oauth && cfg.authHeader === undefined) {
    throw fail("bad_args");
  }
  if (entry?.builtins.size) return;
  let inherited = false;
  for (const model of cfg.models || []) {
    if (!inherited && (!(model.api || cfg.api) || !(model.baseUrl || cfg.baseUrl))) throw fail("bad_args");
    inherited = true;
  }
}

function saveProvider(ctl, frame, entry, providers, auth) {
  const { provider: id, change: { patch, credential } } = frame;
  const { cfg = {}, stored } = entry || {};
  const next = patchValue(cfg, patch);
  // Changing a target while keeping effective auth (including environment
  // keys or individual model headers) could forward it to another service.
  if (protectedAccess(entry) && (next.baseUrl !== cfg.baseUrl || next.api !== cfg.api)) throw locked();
  if (!entry && !next.baseUrl) throw fail("bad_args");
  if (credential.action !== "keep") {
    const source = entry?.access.source || "none";
    if (!["none", "auth", "models"].includes(source) || (stored && cfg.apiKey !== undefined)) throw locked();
    if (credential.action === "clear") {
      if (source === "auth") delete auth[id];
      else if (source === "models") delete next.apiKey;
      else throw fail("not_found");
    } else {
      const key = replacement(ctl, frame);
      if (source === "models") next.apiKey = key;
      else auth[id] = { ...stored, type: "api_key", key };
    }
  }
  if (Object.keys(next).length) providers[id] = next;
  else if (credential.action === "clear") delete providers[id];
  else if (entry?.info.inModelsJson) throw fail("bad_args");
}

function editModels(change, entry) {
  const { cfg } = entry;
  const models = [...(cfg.models || [])];
  if (change.kind === "models.import") {
    const seen = new Set();
    for (const item of change.models) {
      if (seen.has(item.id)) throw fail("bad_args");
      seen.add(item.id);
      if (!entry.custom.has(item.id)) models.push(item);
    }
    const added = models.length - (cfg.models?.length || 0);
    return { next: { ...cfg, models }, stats: { added, existing: seen.size - added } };
  }
  if (change.kind === "model.remove") {
    const index = models.findIndex(row => row.id === change.modelId);
    if (index < 0) throw fail("not_found");
    if (hasHeaders(models[index]) || (models[index].baseUrl && protectedAccess(entry))) throw locked();
    models.splice(index, 1);
  } else {
    const { originalId, model } = change;
    const index = originalId ? models.findIndex(row => row.id === originalId) : -1;
    if (originalId && index < 0) throw fail("not_found");
    if (model.id !== originalId && entry.custom.has(model.id)) throw conflict();
    const previous = models[index] || {};
    const next = patchValue(previous, model);
    if (protectedAccess(entry) && (next.baseUrl !== previous.baseUrl || next.api !== previous.api)) throw locked();
    if (index < 0) models.push(next);
    else models[index] = next;
  }
  return { next: { ...cfg, models } };
}

function references(ctl, change) {
  const affected = change.kind === "provider.remove" || change.kind === "model.remove" ||
    (change.kind === "model.save" && change.originalId && change.originalId !== change.model.id);
  if (!affected) return [];
  const file = path.join(ctl.configAgentDir(), "settings.json");
  const settings = [file];
  for (const workspace of ctl.projects || []) {
    const project = path.join(workspace, ".pi", "settings.json");
    try {
      if (!fs.lstatSync(project, { throwIfNoEntry: false })) continue;
      settings.push(projectLocation(ctl, workspace, file).file);
    } catch { throw fail("fs_denied"); }
  }
  return settings;
}

function verifyDefaults(tx, frame, settings) {
  if (!settings.length) return;
  const { provider, change } = frame;
  const affected = change.kind === "provider.remove" ? null : change.modelId || change.originalId;
  let defaults;
  for (const file of settings) {
    const value = tx.read(file, "settings.json").data;
    defaults ??= value;
    const id = value.defaultModel ?? defaults.defaultModel;
    if ((value.defaultProvider ?? defaults.defaultProvider) === provider && id && (!affected || id === affected)) {
      throw fail("model_in_use");
    }
  }
}

function checkedResult(op, data) {
  if (!isModelsData(op, data)) throw fail("internal");
  if (bytes(data) > DATA_LIMITS.modelBytes) throw fail("payload_too_large");
  return data;
}

function update(ctl, frame, directory) {
  const { provider, change, deviceId, ifRevision } = frame;
  const paths = locations(ctl);
  const settings = references(ctl, change);
  const live = ctl.activeSessionCount() > 0;
  const nextEpoch = (ctl.modelEpoch || 0) + 1;
  const result = editProfileFiles([paths.models, paths.auth, ...settings], fs, AttachCommandError, tx => {
    const files = documents(ctl, tx.read);
    const before = snapshot(ctl, directory, files);
    if (before.revision !== ifRevision) throw conflict();
    const entry = before.entries.get(provider);
    if (!entry && change.kind !== "provider.save") throw fail("not_found");
    verifyDefaults(tx, frame, settings);
    const providers = { ...files.models.providers };
    const auth = { ...files.auth };
    let stats;
    if (change.kind === "provider.save") {
      saveProvider(ctl, frame, entry, providers, auth);
    } else if (change.kind === "provider.remove") {
      if (!entry.info.inModelsJson) throw fail("not_found");
      const { cfg } = entry;
      if (cfg.apiKey !== undefined || cfg.oauth || localHeaders(cfg) ||
          (protectedAccess(entry) && (cfg.baseUrl || cfg.api || cfg.models?.some(m => m.baseUrl)))) throw locked();
      delete providers[provider];
    } else {
      const edit = editModels(change, entry);
      providers[provider] = edit.next;
      stats = edit.stats;
    }
    if (Object.hasOwn(providers, provider)) verifyProvider(providers[provider], entry);
    const models = files.models.providers || Object.keys(providers).length ? { ...files.models, providers } : files.models;
    const changeModels = JSON.stringify(models) !== JSON.stringify(files.models);
    const changeAuth = JSON.stringify(auth) !== JSON.stringify(files.auth);
    const changed = changeModels || changeAuth;
    const after = changed ? snapshot(ctl, directory, { models, auth }, nextEpoch) : before;
    if (change.credential?.action === "clear" && (after.entries.get(provider)?.access.source || "none") !== "none") {
      // Removing a literal must never unexpectedly select an environment key.
      throw locked();
    }
    const data = checkedResult(UPDATE, { deviceId, revision: after.revision, provider, changed, ...stats,
      restartRequired: changed && live });
    if (changeModels) tx.write(paths.models, models);
    if (changeAuth) tx.write(paths.auth, auth);
    return data;
  });
  // Even if a later edit restores identical bytes, a previously approved
  // sealed key may not be replayed against that new state.
  if (result.changed) ctl.modelEpoch = nextEpoch;
  return result;
}

function cancel(ctl, frame) {
  if (!frame) {
    forgetView(ctl);
    for (const item of ctl.modelRequests.values()) item.abort.abort();
    ctl.modelRequests.clear();
    return;
  }
  if (!ctl.authed || frame.deviceId !== ctl.deviceId || !requestId.is(frame.requestId)) return;
  const pending = ctl.modelRequests.get(frame.requestId);
  if (pending && pending.op !== UPDATE) pending.abort.abort();
}

async function handle(ctl, frame) {
  const { deviceId, requestId: rid, op } = frame;
  if (!ctl.authed || ctl.closing || deviceId !== ctl.deviceId || !requestId.is(rid)) return;
  const ack = { type: "models_result", deviceId, requestId: rid };
  const reject = code => ctl.send({ ...ack, ok: false, code });
  if (!isModelsFrame(frame)) return reject("bad_args");
  if (bytes(frame) > DATA_LIMITS.modelBytes) return reject("payload_too_large");
  const pending = ctl.modelRequests;
  if (pending.has(rid)) return;
  if (pending.size >= 12 || (op === DISCOVER && [...pending.values()].filter(x => x.op === DISCOVER).length >= 2)) {
    return reject("busy");
  }
  const item = { op, abort: new AbortController() };
  const socket = ctl.ws;
  const current = () => !item.abort.signal.aborted && ctl.ws === socket && ctl.authed && !ctl.closing &&
    pending.get(rid) === item;
  pending.set(rid, item);
  try {
    const directory = await installed(ctl);
    if (!current()) return;
    let data;
    if (op === UPDATE) {
      forgetView(ctl);
      data = update(ctl, frame, directory);
    } else if (op === DISCOVER) {
      const state = snapshot(ctl, directory, documents(ctl));
      if (frame.ifRevision !== state.revision) throw conflict();
      data = await discover(frame, state, item.abort.signal);
      if (!current()) return;
      if (snapshot(ctl, directory, documents(ctl)).revision !== state.revision) throw conflict();
      checkedResult(op, data);
    } else data = await readPage(ctl, frame, directory, checkedResult, current);
    if (current()) ctl.send({ ...ack, ok: true, data });
  } catch (error) {
    if (current()) reject(error instanceof AttachCommandError ? error.code : "internal");
  } finally {
    if (pending.get(rid) === item) pending.delete(rid);
  }
}

module.exports = { handle, cancel };
