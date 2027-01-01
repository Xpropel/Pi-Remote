"use strict";

// Offline maintenance only. Never construct an AccountIndex, install
// packages, start a listener or write to a configured data file here.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { RESTORE_MARKER, BACKUP_MARKER, acquireDataDirLock, releaseDataDirLock } = require("../../relay/dirLock.js");
const { sameRevision, syncParent, syncDirectory } = require("../../relay/metadata.js");
const { fileErrorCode } = require("../../relay/util.js");
const { inspectDataFile } = require("../../relay/inspectData.js");
const { historyFolder, historyReport } = require("../../relay/inspectHistory.js");
const { readObject } = require("./personal-config.cjs");

const FORMAT = "pi-remote-personal-backup.v1";
const archiveFlag = FORMAT + "\nUse --restore-backup to prepare a separate data directory.\n";
const actions = /** @type {const} */ (["backup", "verify-backup", "restore-backup"]);
const sourceNames = /** @type {const} */ (["accounts", "rooms"]);
const digest = /^[a-f0-9]{64}$/;
const privateFile = { flag: "wx", mode: 0o600, flush: true };
const privateDir = { mode: 0o700 };
const messages = {
  options: "Use one backup operation with its own options. See npm run personal -- --help.",
  source: "Cannot identify both personal data folders. Check the relay configuration, data paths and permissions.",
  running: "The personal relay owns this data. Stop the relay and automatic attach before making a backup.",
  backup_source: "Selected an offline backup. Use --restore-backup to prepare a separate data directory.",
  destination: "Choose a new directory with an existing parent, outside the source, backup and web folders.",
  incomplete: "The backup is incomplete or the backup format is not supported.",
  changed: "Data changed during the operation. Keep the original, stop background writers and use a new destination.",
  files: "A linked or unsupported data file was found. Use a private directory containing only regular files and folders.",
  owner: "Cannot verify the account that owns these transcripts. Keep the original profile binding.",
  credentials: "Registration records could not be verified. Keep the original files and run personal --diagnose.",
  cleanup: "Cannot verify the relay cleanup journal. Preserve the original data and check the account directory.",
  schedules: "A scheduled message table is incomplete or belongs to another account. Preserve the original data.",
  operations: "Cannot verify operation receipts. Keep the original database and its journal together and use a verified backup.",
  catalog: "A session database is incomplete or cannot be verified. Keep the original database and any journal together.",
  integrity: "Backup contents or timestamps differ from the recorded fingerprint. Use a verified copy.",
  restore_uncertain: "Could not confirm the restored directory is safely offline. Do not start it. Keep it private and restore to a new destination.",
  io: "The operation did not finish. Check disk space and file permissions. Keep any unfinished copy private.",
};

/**
 * @typedef {keyof typeof messages} Failure
 * @typedef {{accounts: string, rooms: string}} Roots
 * @typedef {{files: number, directories: number, bytes: number, catalogs: number, registries: number,
 *   interrupted: number, pendingRemovals: number, armedSchedules: number, heldSchedules: number}} Counts
 * @typedef {Counts & {sha256: string}} Inventory
 * @typedef {Inventory & {format: string, createdAt: number, backupSha256?: string}} Report
 * @typedef {{createdAt: number, held?: boolean, validate?: boolean, history?: ReturnType<typeof historyReport>}} Inspection
 * @typedef {(line: string) => void} Output
 * @typedef {{location: string} & (
 *   {op: "backup", data?: string} |
 *   {op: "restore-backup", expected?: string, out: string} |
 *   {op: "verify-backup", expected?: string, checkHistory: boolean}
 * )} Operation
 */

class DataError extends Error {
  /** @param {Failure} code */
  constructor(code) {
    super(messages[code]);
    this.name = "PersonalDataError";
    this.code = code;
  }
}
/** @param {Failure} code @returns {never} */
function fail(code) { throw new DataError(code); }

/** @param {readonly string[]} args @param {string} root @returns {Operation} */
function options(args, root) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(args[i]);
    if (!match || values.has(match[1])) fail("options");
    const key = match[1];
    if ((key === "json" || key === "check-history") && match[2] === undefined) {
      values.set(key, "");
      continue;
    }
    if (![...actions, "data", "out", "expect"].includes(key)) fail("options");
    const value = match[2] ?? args[++i];
    if (!value || value.startsWith("--") || !value.trim() || value.includes("\0")) fail("options");
    if (key === "expect" && !digest.test(value)) fail("options");
    values.set(key, key === "expect" ? value : path.resolve(root, value));
  }
  const selected = actions.filter(key => values.has(key));
  const op = selected[0];
  if (selected.length !== 1 || (values.has("out") !== (op === "restore-backup")) ||
      (op === "backup" ? values.has("expect") : values.has("data"))) fail("options");
  const checkHistory = values.has("check-history");
  if (checkHistory && op !== "verify-backup") fail("options");
  const location = values.get(op);
  if (!location) fail("options");
  const expected = values.get("expect");
  if (op === "restore-backup") {
    const out = values.get("out");
    if (!out) fail("options");
    return { op, location, expected, out };
  }
  if (op === "backup") return { op, location, data: values.get("data") };
  return { op, location, expected, checkHistory };
}

/** @param {string} dir @param {Failure} reason */
function directory(dir, reason) {
  try {
    if (fs.lstatSync(dir).isDirectory()) return fs.realpathSync.native(dir);
  } catch {}
  fail(reason);
}

/** @param {string} ancestor @param {string} entry */
function inside(ancestor, entry) {
  const rel = path.relative(ancestor, entry);
  return !rel || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep));
}

/** @param {string} file @param {readonly string[]} avoid */
function outputFolder(file, avoid) {
  const parent = directory(path.dirname(file), "destination");
  const target = path.join(parent, path.basename(file));
  if (avoid.some(dir => inside(dir, target)) || fs.lstatSync(target, { throwIfNoEntry: false })) fail("destination");
  return target;
}

/** @param {string} root @param {NodeJS.ProcessEnv} env */
function configured(root, env) {
  /** @type {Record<string, unknown>} */
  let config;
  try { config = readObject(path.join(root, "relay", "config.json"), "relay/config.json") || {}; }
  catch { fail("source"); }
  /** @param {keyof Roots} name @param {"accountsDir" | "dataDir"} setting @param {string} variable */
  const locate = (name, setting, variable) => {
    const value = env[variable] || config[setting] || path.join("data", name);
    if (typeof value !== "string" || !value.trim()) fail("source");
    return path.resolve(root, value);
  };
  const accounts = locate("accounts", "accountsDir", "PI_REMOTE_ACCOUNTS_DIR");
  const rooms = locate("rooms", "dataDir", "PI_REMOTE_DATA_DIR");
  // A private copy must never become a public static asset, even when
  // a different source was chosen with --data or a web root is a link.
  const avoid = [accounts, rooms, path.resolve(root, "web"), path.resolve(root, "ui/public")];
  if (typeof config.webRoot === "string" && config.webRoot) avoid.push(path.resolve(root, config.webRoot));
  for (const dir of avoid.slice()) {
    if (fs.existsSync(dir)) avoid.push(fs.realpathSync.native(dir));
  }
  return { accounts, rooms, avoid };
}

/** @param {string} root @param {string | undefined} data @param {Roots} settings */
function sources(root, data, settings) {
  const roots = {
    accounts: directory(data ? path.join(data, "accounts") : settings.accounts, "source"),
    rooms: directory(data ? path.join(data, "rooms") : settings.rooms, "source"),
  };
  if (roots.accounts === roots.rooms || Object.values(roots).some(dir => inside(dir, root))) fail("source");
  return roots;
}

/**
 * @param {string} file @param {fs.Stats} version @param {string | null} output
 * @param {Buffer} buffer @param {crypto.Hash} hash
 * @param {{push(bytes: Buffer): void, finish(): void}} [scan]
 */
function copyFile(file, version, output, buffer, hash, scan) {
  if (!version.isFile() || version.nlink !== 1 || !Number.isSafeInteger(version.size)) fail("files");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!sameRevision(version, fs.fstatSync(fd))) fail("changed");
    const to = output ? fs.openSync(output, "wx", 0o600) : undefined;
    try {
      for (let offset = 0; offset < version.size;) {
        const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, version.size - offset), offset);
        if (!length) fail("changed");
        const bytes = buffer.subarray(0, length);
        hash.update(bytes);
        scan?.push(bytes);
        if (to !== undefined) {
          for (let written = 0; written < length;) {
            const amount = fs.writeSync(to, buffer, written, length - written, offset + written);
            if (!amount) fail("io");
            written += amount;
          }
        }
        offset += length;
      }
      scan?.finish();
      if (to !== undefined) {
        // Expiration and idle clocks must not turn old history into new
        // activity simply because it was moved to a replacement server.
        const modified = new Date(Math.round(version.mtimeMs));
        fs.futimesSync(to, modified, modified);
        fs.fsyncSync(to);
        if (fs.fstatSync(to).size !== version.size) fail("io");
      }
    } finally { if (to !== undefined) fs.closeSync(to); }
    if (!sameRevision(version, fs.fstatSync(fd)) || !sameRevision(version, fs.lstatSync(file))) fail("changed");
  } finally { fs.closeSync(fd); }
}

/** @param {string} key @returns {key is Failure} */
function knownFailure(key) {
  return Object.hasOwn(messages, key);
}

/** @param {string} name @param {string} file @param {Counts} stats */
function inspect(name, file, stats) {
  const result = inspectDataFile(name, file, stats);
  if (result?.startsWith("invalid_")) {
    const key = result.slice(8);
    fail(knownFailure(key) ? key : "files");
  }
  if (result === "catalog" || result === "legacy") stats.catalogs++;
  if (result === "interrupted") stats.interrupted++;
  if (result === "registry" || result === "interrupted") stats.registries++;
}

// Walk the actual directory. No paths from the manifest are interpreted.
// Sorted length-delimited metadata and exact bytes cover extra files,
// missing files, empty directories and changed timestamps. Memory is
// bounded by one listing per active level and one reusable copy buffer.
/**
 * @param {Roots} roots @param {string | null} dest
 * @param {Inspection & {versions?: crypto.Hash, statOnly?: boolean}} options
 * @returns {Inventory}
 */
function mirror(roots, dest, { held = false, validate = false, createdAt, versions, statOnly = false, history }) {
  const buffer = statOnly ? null : Buffer.allocUnsafe(256 * 1024);
  const hash = crypto.createHash("sha256").update(JSON.stringify([FORMAT, createdAt]) + "\n");
  /** @param {string} name @param {fs.Stats} st */
  const observe = (name, st) => versions?.update(JSON.stringify(
    [name, st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs, st.nlink],
  ) + "\n");
  const stats = { files: 0, directories: 0, bytes: 0, catalogs: 0, registries: 0, interrupted: 0, pendingRemovals: 0, armedSchedules: 0, heldSchedules: 0 };
  /** @param {string} dir @param {string} relative @param {number} level */
  function walk(dir, relative, level) {
    const before = fs.lstatSync(dir);
    if (!before.isDirectory() || level > 40) fail("files");
    observe(relative, before);
    hash.update(JSON.stringify(["directory", relative]) + "\n");
    const out = dest && path.join(dest, relative);
    if (out) fs.mkdirSync(out, privateDir);
    stats.directories++;
    const names = fs.readdirSync(dir).sort();
    const scan = history && (relative === "rooms" || relative.startsWith("rooms/")) ? historyFolder(history, names) : null;
    for (const name of names) {
      const file = path.join(dir, name);
      if (held && (file === roots.accounts || file === roots.rooms || (!level && name === ".relay.lock"))) continue;
      if (name === ".relay.lock" || name.includes("\uFFFD") || name.includes("\\")) fail("files");
      const child = relative + "/" + name;
      const version = fs.lstatSync(file);
      if (version.isDirectory()) {
        // A mistaken directory at a known file location is not a
        // missing optional database. Validate the name before recursing.
        if (validate) inspect(child, file, stats);
        walk(file, child, level + 1);
        continue;
      }
      observe(child, version);
      if (!buffer) continue;
      hash.update(JSON.stringify(["file", child, version.size, Math.round(version.mtimeMs)]) + "\n");
      copyFile(file, version, out && path.join(out, name), buffer, hash, scan?.(name));
      if (validate) inspect(child, file, stats);
      stats.files++;
      stats.bytes += version.size;
      if (!Number.isSafeInteger(stats.bytes)) fail("files");
    }
    if (!sameRevision(before, fs.lstatSync(dir))) fail("changed");
    if (out) syncDirectory(out);
  }
  for (const key of sourceNames) walk(roots[key], key, 0);
  return { ...stats, sha256: hash.digest("hex") };
}

/** @param {string} dir @returns {Roots} */
function layout(dir) {
  const names = fs.readdirSync(dir).sort();
  if (names.length !== 3 || names[0] !== BACKUP_MARKER || names[1] !== "accounts" || names[2] !== "rooms") fail("incomplete");
  const file = path.join(dir, BACKUP_MARKER);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(archiveFlag) ||
      fs.readFileSync(file, "utf8") !== archiveFlag) fail("incomplete");
  return { accounts: directory(path.join(dir, "accounts"), "files"), rooms: directory(path.join(dir, "rooms"), "files") };
}

// A directory's mtime misses edits to the contents of files that were
// already visited. Verify the whole read set with one more metadata walk,
// without buffering a list of all file versions or reading bodies twice.
/** @param {Roots} roots @param {string | null} dest @param {Inspection} options */
function stableMirror(roots, dest, options) {
  const versions = crypto.createHash("sha256");
  const result = mirror(roots, dest, { ...options, versions });
  const current = crypto.createHash("sha256");
  mirror(roots, null, { held: options.held, createdAt: options.createdAt, versions: current, statOnly: true });
  if (versions.digest("hex") !== current.digest("hex")) fail("changed");
  return result;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown> & {createdAt: number, sha256: string}}
 */
function validManifest(value) {
  return !!value && typeof value === "object" && "format" in value && value.format === FORMAT &&
    "sha256" in value && typeof value.sha256 === "string" && digest.test(value.sha256) &&
    "createdAt" in value && typeof value.createdAt === "number" && Number.isSafeInteger(value.createdAt) && value.createdAt > 0;
}

/** @param {string} backup @param {string} [expected] @param {ReturnType<typeof historyReport>} [history] */
function verify(backup, expected, history) {
  const manifest = path.join(backup, "manifest.json");
  const stat = fs.lstatSync(manifest, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 4096) fail("incomplete");
  /** @type {unknown} */
  let note;
  try { note = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch { fail("incomplete"); }
  if (!validManifest(note)) fail("incomplete");
  if (expected && note.sha256 !== expected) fail("integrity");
  const roots = layout(directory(path.join(backup, "data"), "incomplete"));
  const result = stableMirror(roots, null, { validate: true, createdAt: note.createdAt, history });
  if (!sameRevision(stat, fs.lstatSync(manifest))) fail("changed");
  for (const [key, value] of Object.entries(result)) {
    // Earlier manifests lack these derived counts. Always recompute them
    // from the verified contents before the recovered copy can be used.
    if ((key === "armedSchedules" || key === "heldSchedules" || key === "pendingRemovals") && !Object.hasOwn(note, key)) continue;
    if (note[key] !== value) fail("integrity");
  }
  return { roots, result, createdAt: note.createdAt };
}

// The manifest and state markers are small. Verify the exact bytes
// before relying on a completed write to announce a usable copy.
/** @param {string} file @param {string} text */
function writeNote(file, text) {
  fs.writeFileSync(file, text, privateFile);
  if (fs.lstatSync(file).size !== Buffer.byteLength(text) || fs.readFileSync(file, "utf8") !== text) fail("io");
}

/** @param {Roots} roots @param {string} out @returns {Report} */
function backup(roots, out) {
  const locks = acquireDataDirLock(...Object.values(roots));
  try {
    fs.mkdirSync(out, privateDir);
    const data = path.join(out, "data");
    fs.mkdirSync(data, privateDir);
    const createdAt = Date.now();
    const flag = path.join(data, BACKUP_MARKER);
    writeNote(flag, archiveFlag);
    syncParent(flag);
    const copied = stableMirror(roots, data, { held: true, createdAt });
    syncDirectory(data);
    const result = stableMirror(layout(data), null, { validate: true, createdAt });
    if (result.sha256 !== copied.sha256) fail("integrity");
    const report = { format: FORMAT, createdAt, ...result };
    const manifest = path.join(out, "manifest.json");
    syncParent(out);
    writeNote(manifest, JSON.stringify(report) + "\n");
    syncParent(manifest);
    return report;
  } finally { releaseDataDirLock(locks); }
}

/** @param {ReturnType<typeof verify>} snapshot @param {string} out @returns {Report} */
function restore(snapshot, out) {
  // Verify before creating anything. Keep the copy separate from the
  // installed service even after success. Never merge restored records
  // into a more recent set of grants or delivery receipts.
  fs.mkdirSync(out, privateDir);
  const pending = path.join(out, RESTORE_MARKER);
  const warning = "Do not activate this private data directory.\n";
  writeNote(pending, warning);
  syncParent(pending);
  syncParent(out);
  const copied = mirror(snapshot.roots, out, { createdAt: snapshot.createdAt });
  if (copied.sha256 !== snapshot.result.sha256) fail("changed");
  const restored = { accounts: path.join(out, "accounts"), rooms: path.join(out, "rooms") };
  const check = () => stableMirror(restored, null, { validate: true, createdAt: snapshot.createdAt });
  let result = check();
  if (result.sha256 !== copied.sha256) fail("integrity");
  if (result.armedSchedules) {
    const changed = require("../../relay/scheduleRecovery").holdAfterRestore(restored.accounts);
    if (changed !== result.armedSchedules) fail("changed");
    const expected = changed + result.heldSchedules;
    result = check();
    if (result.armedSchedules || result.heldSchedules !== expected) fail("schedules");
  }
  // The marker is the final publication step. If the directory sync
  // fails after unlink, put the guard back before returning the error.
  try {
    fs.unlinkSync(pending);
    syncParent(pending);
  } catch (error) {
    try {
      if (!fs.lstatSync(pending, { throwIfNoEntry: false })) writeNote(pending, warning);
      syncParent(pending);
    } catch { fail("restore_uncertain"); }
    throw error;
  }
  return { format: FORMAT, createdAt: snapshot.createdAt, backupSha256: copied.sha256, ...result };
}

/** @param {ReturnType<typeof historyReport>} history @param {Output} write */
function describeHistory(history, write) {
  if (!history.transcripts) {
    write("No stored relay transcripts were found in this backup.");
    return;
  }
  /** @param {number} value @param {string} noun */
  const count = (value, noun) => value + " " + noun + (value === 1 ? "" : noun.endsWith("ch") ? "es" : "s");
  write("Checked " + count(history.transcripts, "transcript") + ", " + count(history.messages, "Pi message") +
    " and " + count(history.checkpoints, "checkpoint") + ".");
  if (!history.needsReview) return;
  /** @type {[number, string][]} */
  const counts = [
    [history.sequenceBreaks, "sequence break"], [history.checkpointMismatches, "checkpoint count mismatch"],
    [history.segmentBreaks, "segment break"], [history.invalidRecords, "invalid record"],
    [history.oversizedRecords, "oversized record"], [history.unfinishedLines, "unfinished line"],
  ];
  const findings = counts.filter(([value]) => value).map(([value, noun]) => count(value, noun));
  write("Found " + findings.join(", ") + " across " + count(history.needsReview, "transcript") + ".");
  write("Preserve the backup and original files. Check history in Pi before relying on this copy.");
}

/** @param {{args: readonly string[], root: string, env: NodeJS.ProcessEnv, write: Output}} input */
function run({ args, root, env, write }) {
  try {
    const operation = options(args, root);
    const { op, location } = operation;
    const history = op === "verify-backup" && operation.checkHistory ? historyReport() : undefined;
    let report;
    if (op === "backup") {
      const settings = configured(root, env);
      const roots = sources(root, operation.data, settings);
      report = backup(roots, outputFolder(location, [...Object.values(roots), ...settings.avoid]));
    } else {
      const origin = directory(location, "incomplete");
      const snapshot = verify(origin, operation.expected, history);
      report = op === "verify-backup" ? { format: FORMAT, createdAt: snapshot.createdAt, ...snapshot.result }
        : restore(snapshot, outputFolder(operation.out, [origin, ...configured(root, env).avoid]));
    }
    const result = {
      ok: !history?.needsReview, operation: op, ...report,
      ...(history ? { history, backupVerified: true } : {}),
      ...(history?.needsReview ? { code: "history_needs_review" } : {}),
    };
    if (args.includes("--json")) write(JSON.stringify(result));
    else {
      const status = op === "backup" ? "Backup created and verified" :
        op === "verify-backup" ? "Backup verified" : "Restored to a new data directory and verified";
      write(status + ". " + report.files + " files, " + report.bytes + " bytes, " + report.catalogs + " session catalogs.");
      if (report.backupSha256 && report.backupSha256 !== report.sha256) {
        write("Source backup SHA-256 " + report.backupSha256);
        write("Recovered data SHA-256 " + report.sha256);
      } else write("SHA-256 " + report.sha256);
      if (history) describeHistory(history, write);
      if (report.pendingRemovals) write("Pending relay removals " + report.pendingRemovals +
        ". The restored relay will retry local cleanup without requesting another deletion from Pi.");
      if (report.armedSchedules) write(report.armedSchedules + " active schedules will be held for review on restore.");
      if (report.heldSchedules) write(report.heldSchedules + " schedules are on hold. Check past deliveries before scheduling again.");
      if (report.interrupted) write("An interrupted activity record was preserved. Run personal --diagnose before returning to service.");
      if (op !== "verify-backup") write("Keep the copy private. Pi sessions, server configuration and browser keys need separate backups.");
      if (op === "restore-backup") write("No installation was changed. Review registrations and scheduled messages before switching directories.");
    }
    return result;
  } catch (error) {
    if (error instanceof DataError) throw error;
    const code = fileErrorCode(error);
    if (code === "INVALID_SCHEDULES") fail("schedules");
    if (code === "BACKUP_DIRECTORY") fail("backup_source");
    if (code === "RESTORE_INCOMPLETE") fail("incomplete");
    fail(code === "LOCK_BUSY" ? "running" : code === "EEXIST" ? "destination" : "io");
  }
}

module.exports = { run, DataError };
