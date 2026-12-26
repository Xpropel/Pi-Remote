"use strict";
// The host pins real project directories. The relay compares only their
// native lexical forms and never attempts to resolve a remote path here.
const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { normalizePlatform } = require("./devicePaths");
const sources = require("./sessionSources");

const VALID = new WeakSet();
const KEYS = new WeakMap();
const MODES = new Set(["all", "projects"]);
const TOKEN = /^[0-9a-f]{32}$/;
const SUPPORTED = new Set(["windows", "macos", "linux", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android"]);

function projectKey(raw, platform) {
  if (typeof raw !== "string" || !raw || raw !== raw.trim() || /[;\x00-\x1f\x7f]/.test(raw)) return "";
  if (platform === "windows") {
    const text = raw.replace(/\//g, "\\");
    if (!/^(?:[a-z]:\\|\\\\[^\\]+\\[^\\]+)/i.test(text) || /["&|<>^%?*]/.test(text) ||
        text.split("\\").some(segment => segment.endsWith(".") || segment.endsWith(" "))) return "";
    return path.win32.normalize(text).replace(/\\+$/, "").toLowerCase();
  }
  if (!SUPPORTED.has(platform) || !raw.startsWith("/") ||
      raw.split("/").some(segment => segment === "." || segment === "..")) return "";
  const value = path.posix.normalize(raw).replace(/\/+$/, "") || "/";
  return platform === "macos" && /^\/(?:tmp|var|etc)(?:$|\/)/.test(value) ? "/private" + value : value;
}

function invalid() {
  return Object.assign(new Error("Missing or invalid session sharing policy"), { code: "invalid_session_access" });
}

function pinned(paths, platform) {
  if (!SUPPORTED.has(platform) || !Array.isArray(paths) || paths.length > 64) throw invalid();
  const unique = new Map();
  for (const directory of paths) {
    const key = projectKey(directory, platform);
    if (!key || directory.length > 1024) throw invalid();
    if (!unique.has(key)) unique.set(key, directory);
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

// A policy is saved separately from mutable launch options and roster
// fields. A room announcement, pairing or revocation cannot change it.
function validate(policy) {
  if (VALID.has(policy)) return policy;
  if (!policy || !MODES.has(policy.mode) || typeof policy.platform !== "string" ||
      normalizePlatform(policy.platform) !== policy.platform ||
      typeof policy.revision !== "string" || !TOKEN.test(policy.revision) ||
      (policy.previous !== null && (typeof policy.previous !== "string" || !TOKEN.test(policy.previous))) ||
      typeof policy.fenced !== "boolean" || (policy.mode === "projects" && !policy.fenced) ||
      !Array.isArray(policy.projects) || (policy.mode === "all" && policy.projects.length)) throw invalid();
  const entries = policy.mode === "projects" ? pinned(policy.projects, policy.platform) : [];
  sources.install(policy);
  KEYS.set(policy, new Set(entries.map(([key]) => key)));
  Object.freeze(policy.projects);
  Object.freeze(policy);
  VALID.add(policy);
  return policy;
}

function nextPolicy(previous, input) {
  if (previous != null) validate(previous);
  const mode = input.sessionAccess;
  if (!MODES.has(mode)) throw invalid();
  const platform = normalizePlatform(input.platform);
  const entries = mode === "projects" ? pinned(input.projects, platform) : [];
  const update = sources.transition(previous, input.sessionSources);
  const changed = sources.changed(update);
  if (!changed && !!previous?.sources === !!update.sources && previous?.platform === platform && previous.mode === mode) {
    const before = KEYS.get(previous);
    if (before.size === entries.length && entries.every(([key]) => before.has(key))) return previous;
  }
  return validate({
    mode, platform, projects: entries.map(([, value]) => value),
    revision: randomBytes(16).toString("hex"), previous: previous?.revision ?? null,
    ...update,
    fenced: mode === "projects" || !!previous?.fenced || changed || update.sources?.root === null,
  });
}

function allows(policy, cwd, platform) {
  if (!policy) return false;
  validate(policy);
  if (policy.mode === "all" && !policy.sources) return true;
  if (platform && normalizePlatform(platform) !== policy.platform) return false;
  const project = projectKey(cwd, policy.platform);
  return (policy.mode === "all" || KEYS.get(policy).has(project)) && sources.sourceFor(policy, project) !== null;
}

function sourceChanged(policy, cwd) {
  return sources.changed(policy) && sources.resetFor(validate(policy), projectKey(cwd, policy.platform));
}

function projectFields(policy) {
  if (!policy) return {};
  validate(policy);
  return { sessionAccess: policy.mode, accessRevision: policy.revision };
}

module.exports = { allows, nextPolicy, validate, projectFields, projectKey, sourceChanged };
