/**
 * Device-level settings and prevent-sleep bridge.
 *
 * Pure filesystem helpers shared by `deploy/attach.cjs` (and testable standalone
 * without instantiating `AttachController`). All mutations validate inputs
 * strictly, reject symlinks/prototype keys/control chars, and persist atomically
 * with 0600 permissions.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { editProfileFiles, readProfileDocument, profileRuntimeOverrides, checkRuntimePatch } = require("./config-io.cjs");
const { dataSchema, isProfilePatch, isProjectPatch, isSavedSettings, isProjectSettings } = require("./contract.generated.mjs");

/* ---------------- Device profile and configuration helpers ---------------- */
class AttachCommandError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function attachIsObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function resolveConfigAgentDir(env = process.env, fallbackDir = "", preferFallback = false) {
  if (preferFallback && fallbackDir) return fallbackDir;
  if (!String(env?.PI_CODING_AGENT_DIR || "").trim() && fallbackDir) return fallbackDir;
  return require("./attach-env.cjs").agentDirectory(env);
}

function attachReadJsonObjectFile(filePath, fileLabel) {
  return readProfileDocument(filePath, fileLabel, fs, AttachCommandError);
}

function attachAtomicWrite0600(filePath, obj) {
  editProfileFiles([filePath], fs, AttachCommandError, tx => tx.write(filePath, obj));
}

// Use the same closed settings schemas as the client and the relay. Only
// the fields declared by the read schemas can leave this computer. Grouped
// fields are independent leaves. Maps such as modelThinkingLevels remain
// atomic so changing one map never writes a dotted key to the Pi file.
const { ProfileSettings, ProjectSettings } = dataSchema().$defs;
function profileFields(schema) {
  const fields = [];
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (!spec.properties) fields.push([key]);
    else for (const leaf of Object.keys(spec.properties)) {
      if (key !== "piRemote" || leaf === "launcher" || leaf === "idleTimeoutMinutes") fields.push([key, leaf]);
    }
  }
  return fields;
}
const deviceFields = profileFields(ProfileSettings);
const projectFields = profileFields(ProjectSettings);
const defaults = { launcher: "hidden", idleTimeoutMinutes: 0 };

// Never send local credentials embedded in an otherwise valid resource
// URL or silently replace the hidden list when editing other preferences.
function privateProfileValue(value) {
  if (typeof value === "string") {
    return /:\/\/[^/?#\s]*@|:\/\/\S*\?|[?#&](?:api[-_]?key|password|credential|auth|signature|token|access[-_]?token)=/i.test(value);
  }
  return value !== null && typeof value === "object" &&
    Object.entries(value).some(([key, item]) => privateProfileValue(key) || privateProfileValue(item));
}

function validateProfilePatch(patch, env = {}, project = false) {
  const valid = project ? isProjectPatch : isProfilePatch;
  if (!valid(patch) || privateProfileValue(patch)) {
    throw new AttachCommandError("bad_args", "Invalid profile settings");
  }
  const flat = Object.create(null);
  for (const [top, child] of project ? projectFields : deviceFields) {
    if (!Object.hasOwn(patch, top)) continue;
    if (!child) flat[top] = patch[top];
    else if (Object.hasOwn(patch[top], child)) flat[top + "." + child] = patch[top][child];
  }
  checkRuntimePatch(flat, env, AttachCommandError);
  return flat;
}

function readProfileFields(raw, project = false) {
  const result = {};
  for (const [top, child] of project ? projectFields : deviceFields) {
    const value = child ? raw[top]?.[child] : raw[top];
    if (value == null) continue;
    const candidate = { [top]: child ? { [child]: value } : value };
    if (!project) candidate.piRemote = { ...defaults, ...candidate.piRemote };
    // A local field from a newer Pi version must not hide all other settings.
    const valid = project ? isProjectSettings : isSavedSettings;
    if (!valid(candidate) || privateProfileValue(value)) continue;
    if (child) (result[top] ??= {})[child] = value;
    else result[top] = value;
  }
  return result;
}

function applyProfilePatch(raw, flat) {
  const next = { ...raw };
  for (const [field, value] of Object.entries(flat)) {
    const [top, child] = field.split(".");
    if (!child) {
      const prior = raw[top];
      // A newer Pi may store a selection in a different format. An
      // omitted selection in the public profile is not an empty list.
      const selection = top === "enabledModels" || top === "modelThinkingLevels";
      if (prior != null && (selection || Array.isArray(prior) || attachIsObject(prior)) &&
          (!isSavedSettings({ piRemote: defaults, [top]: prior }) || privateProfileValue(prior))) {
        throw new AttachCommandError("bad_args", "Review this setting on the computer before replacing it");
      }
      if (value === null) delete next[top];
      else next[top] = value;
      continue;
    }
    if (next[top] !== undefined && !attachIsObject(next[top])) {
      throw new AttachCommandError("internal", "Existing settings group is not an object");
    }
    next[top] = { ...next[top], [child]: value };
  }
  return next;
}

function readPreventSleepPref(agentDir) {
  try {
    const filePath = path.join(agentDir, "remote-prevent-sleep.json");
    if (!fs.existsSync(filePath)) return null;
    const data = attachReadJsonObjectFile(filePath, "remote-prevent-sleep.json").data;
    if (typeof data.enabled === "boolean") return { enabled: data.enabled };
    return null;
  } catch { return null; }
}

function writePreventSleepPref(agentDir, enabled) {
  try {
    attachAtomicWrite0600(path.join(agentDir, "remote-prevent-sleep.json"), { enabled: !!enabled, updatedAt: Date.now() });
    return true;
  } catch { return false; }
}

module.exports = {
  profileRuntimeOverrides,
  AttachCommandError,
  attachIsObject,
  resolveConfigAgentDir,
  attachReadJsonObjectFile,
  attachAtomicWrite0600,
  validateProfilePatch,
  readProfileFields,
  applyProfilePatch,
  readPreventSleepPref,
  writePreventSleepPref,
};
