"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { check, TeamError, secretHash, issue, digest } = require("./access");
const { privateDir, syncFolder } = require("./private-paths");
const { snapshotInfo, snapshotChanges } = require("./shared-files");
const { readPrivate, collect, samePath, verifySelection } = require("./host-files");
const { serverOrigin } = require("./origin");
const { contact } = require("./host-api");
const { hasTeamCredential, id } = require("./protocol/models.mjs");
const { objectValue } = require("./protocol/schema.mjs");

/**
 * @typedef {{dir: string, server: string}} EnrollmentTarget
 * @typedef {import("./protocol/contract.mjs").Result<"inspectHost">} Inspection
 * @typedef {{team: string, server: string, project: Inspection["project"] & {operator: string},
 *   files: string[], approval: boolean, grantOwner: boolean}} EnrollmentPlan
 * @typedef {{dir: string, root?: string, share?: readonly string[]}} Selection
 * @typedef {ReturnType<typeof enrollmentState>} Enrollment
 * @typedef {import("./protocol/contract.mjs").Result<"hostSnapshots">} Inventory
 * @typedef {{name: string, bytes: number}} ListedFile
 * @typedef {{status: string, server: string, team: string, project: string, device: string, id: string,
 *   projectRevision: number, snapshotRevision: string, files: ListedFile[]}} Summary
 * @typedef {Summary & Omit<ReturnType<typeof snapshotChanges>, "changed"> & {confirmation: string}} SnapshotPlan
 */

/** @param {string} content */
function parseRecord(content) {
  /** @type {unknown} */
  let record;
  try { record = JSON.parse(content); }
  catch { throw new TeamError("invalid_host"); }
  check(objectValue(record), "invalid_host");
  return record;
}

/** @param {Record<string, unknown>} record */
function hostIdentity({ team, project, key }) {
  check(id.is(team) && id.is(project) && typeof key === "string" && secretHash("host", team, key), "invalid_host");
  return { team, project, key };
}

/** @param {string} file @param {object} value */
function writePrivate(file, value) {
  fs.writeFileSync(file, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
  syncFolder(path.dirname(file));
}

/** @param {string} base @param {ReturnType<typeof hostIdentity>} pending */
async function confirmed(base, pending) {
  try {
    const result = await contact(base, "confirmHost", { projectId: pending.project, key: pending.key });
    return result.projectId === pending.project;
  } catch (error) {
    if (error instanceof TeamError && error.code === "bad_key") return false;
    throw new TeamError("enrollment_pending");
  }
}

// Only the private staging record can recover a committed key. Check both
// the directory and the credential file again after asynchronous calls.
// A receipt may arrive after the local operator moved or replaced a folder.
/** @param {string} dir @param {string} base @param {boolean} [allowActive] */
function enrollmentState(dir, base, allowActive = false) {
  /** @param {string} file */
  const stat = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const home = stat(dir);
  check(home && home.isDirectory(), "unsafe_directory");
  const folder = privateDir(dir);
  const agent = path.join(folder, "pi");
  const profile = stat(agent);
  check(profile && profile.isDirectory() && samePath(privateDir(agent), agent), "unsafe_directory");
  const stage = path.join(folder, "host.pending.json");
  const config = path.join(folder, "host.json");
  const pending = stat(stage), active = stat(config);
  check(!active || (allowActive && !pending), "host_dir_in_use");
  const file = pending || active;
  check(file, "invalid_host");
  const content = readPrivate(pending ? stage : config);
  const data = parseRecord(content);
  check(data.server === base, "host_dir_in_use");
  const { ticket, fingerprint } = data;
  check(typeof ticket === "string" && /^[a-f0-9]{64}$/.test(ticket) &&
    typeof fingerprint === "string" && /^[a-f0-9]{64}$/.test(fingerprint), "invalid_host");
  const record = { ...hostIdentity(data), ticket, fingerprint };
  const identity = [home.dev, home.ino, profile.dev, profile.ino, file.dev, file.ino, digest(content)].join("/");
  return { dir, base, record, identity, folder, agent, stage, config, active: !!active };
}

/** @param {Enrollment} saved */
function verifyEnrollment(saved) {
  const actual = enrollmentState(saved.dir, saved.base, saved.active);
  check(samePath(actual.folder, saved.folder) && actual.active === saved.active && actual.identity === saved.identity, "enrollment_changed");
}

/** @param {Enrollment} saved */
function activateEnrollment(saved) {
  verifyEnrollment(saved);
  if (!saved.active) fs.renameSync(saved.stage, saved.config);
  syncFolder(saved.folder);
  return { agent: saved.agent, project: saved.record.project };
}

// No enrollment code, files, permissions or second registration are sent.
// A previously completed activation can be checked again after a lost exit.
/** @param {EnrollmentTarget} target */
async function resumeEnrollment({ server, dir }) {
  const base = serverOrigin(server);
  const saved = enrollmentState(dir, base, true);
  const { team } = await contact(base, "service", null);
  check(team.id === saved.record.team, "wrong_team");
  verifyEnrollment(saved);
  check(await confirmed(base, saved.record), "enrollment_not_accepted");
  return activateEnrollment(saved);
}

/**
 * @param {EnrollmentTarget & Selection & {code: string, approval?: boolean, grantOwner?: boolean,
 *   confirm: (plan: EnrollmentPlan) => boolean | Promise<boolean>}} options
 */
async function enrollHost({ server, dir, code, root, share = [], approval = false, grantOwner = false, confirm }) {
  const base = serverOrigin(server);
  const { team: info } = await contact(base, "service", null);
  const ticket = secretHash("enrollment", info.id, code);
  check(ticket, "wrong_team");
  // Nothing is published until the operator confirms. Only the matching
  // private directory can resume an interrupted transaction.
  const folder = fs.existsSync(dir) ? privateDir(dir) : path.resolve(dir);
  const stage = path.join(folder, "host.pending.json");
  const config = path.join(folder, "host.json");
  const agent = path.join(folder, "pi");
  const settings = path.join(agent, "settings.json");
  check(!fs.lstatSync(config, { throwIfNoEntry: false }), "host_dir_in_use");
  let saved;
  if (fs.lstatSync(stage, { throwIfNoEntry: false })) {
    saved = enrollmentState(dir, base);
    const pending = saved.record;
    check(pending.team === info.id && pending.ticket === ticket, "host_dir_in_use");
    if (await confirmed(base, pending)) return activateEnrollment(saved);
  }
  const inspected = await contact(base, "inspectHost", { code });
  const project = { ...inspected.project, operator: inspected.operator };
  check(![info.name, project.name, project.device, project.operator].some(hasTeamCredential), "private_content");
  check(root || !share.length, "invalid_root");
  const read = () => root ? collect(root, share, folder) : [];
  const files = read();
  const grant = grantOwner ? { name: project.operator, bits: 127 } : undefined;
  // The private staging-file fingerprint stays stable across software upgrades.
  const fingerprint = digest(JSON.stringify({ project: project.id, code, approval, files, grant }));
  if (saved) check(saved.record.project === project.id && saved.record.fingerprint === fingerprint, "host_dir_in_use");
  check(await confirm({ team: info.name, server: base, project, files: files.map(f => f.name), approval, grantOwner }), "not_confirmed");
  if (files.length) verifySelection(files, read);
  privateDir(folder);
  if (saved) verifyEnrollment(saved);
  else {
    check(!fs.readdirSync(folder).length, "host_dir_in_use");
    privateDir(agent);
    writePrivate(settings, { cacheWarming: "off", retry: { enabled: false } });
    const pending = { server: base, team: info.id, project: project.id, key: issue("host", info.id), ticket, fingerprint };
    writePrivate(stage, pending);
    saved = enrollmentState(dir, base);
    check(saved.record.key === pending.key && saved.record.fingerprint === fingerprint &&
      saved.record.team === info.id && saved.record.project === project.id && saved.record.ticket === ticket, "enrollment_changed");
  }
  const pending = saved.record;
  try {
    const result = await contact(base, "enrollHost", { projectId: project.id, code, approval, files, grantOwner, hostKey: pending.key });
    check(result.project.id === pending.project, "wrong_team");
  } catch (error) {
    // A transport error can arrive after SQLite committed the enrollment.
    // Check ownership without consuming the invitation a second time.
    if (!await confirmed(base, pending)) {
      if (error instanceof TeamError) throw error;
      throw new TeamError("enrollment_pending");
    }
  }
  return activateEnrollment(saved);
}

/** @param {string} dir */
function readHost(dir) {
  check(fs.existsSync(dir), "invalid_host");
  const folder = privateDir(dir);
  const content = readPrivate(path.join(folder, "host.json"));
  const record = parseRecord(content);
  const config = hostIdentity(record);
  const base = serverOrigin(record.server);
  return { folder, config, base };
}

// Validate the same private identity as startup. This check stays offline
// and does not claim that the server still accepts the local enrollment.
/** @param {{dir: string, model?: string}} options */
function checkHost({ dir, model }) {
  const { folder } = readHost(dir);
  require("./pi").preparePi(folder, model);
}

// The host chooses every path. No server field is ever used as a local
// filename. Previews and console output contain metadata only.
/**
 * @param {Selection & {clear?: boolean, checkOnly?: boolean,
 *   confirm?: (plan: SnapshotPlan) => boolean | Promise<boolean>}} options
 */
async function updateSnapshots({ dir, root, share = [], clear = false, checkOnly = false, confirm }) {
  check(dir && (clear ? !root && !share.length : !!root === !!share.length), "usage");
  const { folder, config, base } = readHost(dir);
  const { team } = await contact(base, "service", null);
  check(team.id === config.team, "wrong_team");
  const inspect = () => contact(base, "hostSnapshots", null, config);
  const current = await inspect();
  const { project, snapshotRevision } = current;
  /** @param {string} name */
  const label = name => hasTeamCredential(name) ? "[redacted]" : name;
  /** @param {string} status @param {{snapshotRevision: string, files: ListedFile[]}} inventory @returns {Summary} */
  const summary = (status, inventory) => ({
    status, server: base, team: label(team.name), project: label(project.name), device: label(project.device),
    id: project.id, projectRevision: project.revision, snapshotRevision: inventory.snapshotRevision,
    files: inventory.files.map(({ name, bytes }) => ({ name: label(name), bytes })),
  });
  if (!clear && !share.length) return summary("listed", current);
  const read = () => root ? collect(root, share, folder) : [];
  const files = read();
  const desired = files.map(snapshotInfo);
  const changes = snapshotChanges(current.files, desired);
  if (!changes.changed) return summary("unchanged", current);

  // A non-interactive approval is tied to this exact before/after image.
  // A new file, content edit, different server or concurrent publisher
  // requires the operator to review the changes again.
  const fingerprints = desired.map(file => [file.name, file.sha256]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const plan = {
    ...summary("preview", { snapshotRevision, files: desired }),
    added: changes.added, updated: changes.updated, removed: changes.removed.map(label), kept: changes.kept,
    confirmation: digest(JSON.stringify([base, team.id, project.id, project.revision, snapshotRevision, fingerprints])),
  };
  if (checkOnly) return plan;
  check(typeof confirm === "function" && await confirm(plan), "not_confirmed");
  const latest = readHost(folder);
  check(latest.base === base && latest.config.key === config.key && latest.config.project === config.project, "invalid_host");
  verifySelection(files, read);
  /** @param {Inventory} result */
  const matches = result => result.project.revision === project.revision && !snapshotChanges(result.files, desired).changed;
  try {
    const result = await contact(base, "publishSnapshots", { projectRevision: project.revision, snapshotRevision, files }, config);
    check(matches(result) && result.snapshotRevision !== snapshotRevision, "invalid_host");
    return summary(result.changed ? "updated" : "unchanged", result);
  } catch (error) {
    if (error instanceof TeamError && ["bad_key", "conflict", "private_content", "slow_down", "forbidden"].includes(error.code)) throw error;
    // Verify the postcondition after a lost receipt. Never blind-write over
    // a newer selection, even if the first response was malformed.
    try {
      const saved = await inspect();
      if (saved.snapshotRevision !== snapshotRevision && matches(saved)) return summary("confirmed", saved);
    } catch { /* The operator must inspect again on a healthy connection. */ }
    throw new TeamError("snapshot_uncertain");
  }
}

/**
 * @param {import("./worker").Hooks & {dir: string, model?: string, execute?: import("./pi-turn").Execute}} options
 */
function startHost({ dir, model, log, execute, onStop }) {
  const { folder, config, base } = readHost(dir);
  const run = execute || require("./pi").preparePi(folder, model);
  return require("./worker").startWorker(base, config, run, { log, onStop });
}

module.exports = { startHost, checkHost, enrollHost, resumeEnrollment, updateSnapshots, readPrivate, collect, samePath };
