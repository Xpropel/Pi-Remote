"use strict";

// Access to a project and the location of its Pi history are separate.
// A location change can hide earlier observations. Only a fresh observation
// can publish them again. The opaque tags are identifiers, never credentials.
const { hash } = require("node:crypto");
const { catalogSources, DATA_LIMITS } = require("./api/contract.mjs");

const states = new WeakMap();
const TAG = /^[a-f0-9]{64}$/;
const valid = value => typeof value === "string" && TAG.test(value);

function bad() {
  throw Object.assign(new Error("Invalid session source policy"), { code: "invalid_session_access" });
}

function validate(sources) {
  if (!catalogSources.is(sources) || (sources.root === null && sources.overrides.length)) bad();
  let prior = "";
  for (const item of sources.overrides) {
    if (item.project <= prior || item.source === sources.root) bad();
    prior = item.project;
    Object.freeze(item);
  }
  Object.freeze(sources.overrides);
  return Object.freeze(sources);
}

// The first ordinary source keeps the original on-disk path. Changes of
// root or a per-project override select independent transcript directories.
function transition(previous, incoming) {
  const prior = previous?.sources;
  const sources = incoming === undefined ? prior : validate(incoming);
  if (!sources) return {};
  const origin = prior ? previous.origin : sources.root;
  let sourceChanges = [];
  if (prior && prior.root !== sources.root) sourceChanges = true;
  else {
    const old = new Map(prior?.overrides.map(item => [item.project, item.source]));
    for (const { project, source } of sources.overrides) {
      if (old.get(project) !== source) sourceChanges.push(project);
      old.delete(project);
    }
    for (const key of old.keys()) sourceChanges.push(key);
    sourceChanges.sort();
  }
  return { sources, origin, sourceChanges };
}

function install(policy) {
  const { sources, origin, sourceChanges } = policy;
  if (sources === undefined) {
    if (origin !== undefined || sourceChanges !== undefined) bad();
    return;
  }
  validate(sources);
  if (origin !== null && !valid(origin)) bad();
  if (sourceChanges !== true && (!Array.isArray(sourceChanges) ||
    sourceChanges.length > DATA_LIMITS.sourceOverrides * 2 ||
    !sourceChanges.every((key, i) => valid(key) && (!i || key > sourceChanges[i - 1])))) bad();
  if (!policy.fenced && (sources.root === null || sources.overrides.length || changed(policy))) bad();
  Object.freeze(sourceChanges);
  states.set(policy, {
    overrides: new Map(sources.overrides.map(item => [item.project, item.source])),
    changed: sourceChanges === true ? null : new Set(sourceChanges),
    tags: new Map(),
  });
}

function changed(policy) {
  return policy.sourceChanges === true || !!policy.sourceChanges?.length;
}

function tag(state, project) {
  let value = state.tags.get(project);
  if (!value) {
    value = hash("sha256", project);
    if (state.tags.size >= 512) state.tags.delete(state.tags.keys().next().value);
    state.tags.set(project, value);
  }
  return value;
}

function sourceFor(policy, project) {
  if (!policy.sources) return undefined;
  if (policy.sources.root === null) return null;
  const state = states.get(policy);
  if (state.overrides.size) {
    if (!project) return null;
    const source = state.overrides.get(tag(state, project));
    if (source !== undefined) return source;
  }
  return policy.sources.root === policy.origin ? undefined : policy.sources.root;
}

function resetFor(policy, project) {
  if (policy.sourceChanges === true) return true;
  if (!policy.sourceChanges?.length) return false;
  const state = states.get(policy);
  return !project || state.changed.has(tag(state, project));
}

module.exports = { install, transition, changed, sourceFor, resetFor };
