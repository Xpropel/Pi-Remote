"use strict";

// Immutable build copies live outside the HTTP root. Publish hashed assets
// before the entry file so active tabs can load the previous release too.
const fs = require("node:fs");
const path = require("node:path");
const { proto } = require("../../protocol/v5.json");
const { hasViewerProtocol } = require("./web-deploy-host.cjs");
const { createHash, randomUUID } = require("node:crypto");
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = /^[0-9a-f]{64}$/;
const store = root => path.join(root, ".personal-web");
const web = root => path.join(root, "web");
const release = (root, id) => path.join(store(root), id);
const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });

function directory(dir, create = false) {
  const info = stat(dir);
  if (!info && create) fs.mkdirSync(dir, { mode: 0o700 });
  else if (info && !info.isDirectory()) throw new Error("Unexpected link or file in a web installation directory.");
  return !!info || create;
}

function tree(dir, prefix = "") {
  const files = [];
  if (!directory(dir)) return files;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const key = prefix + item.name;
    if (item.isDirectory()) files.push(...tree(path.join(dir, item.name), key + "/"));
    else if (item.isFile()) files.push(key);
    else throw new Error("Linked web files cannot be included in a local update.");
  }
  return files.sort();
}

function target(dir, name, create = false) {
  const parts = name.split("/");
  if (!parts.every(p => /^[a-zA-Z0-9_][a-zA-Z0-9+_.@-]*$/.test(p))) {
    throw new Error("Unexpected web build filename. The current web app was kept.");
  }
  directory(dir, create);
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    directory(dir, create);
  }
  const file = path.join(dir, parts.at(-1));
  const info = stat(file);
  if (info && !info.isFile()) throw new Error("A web asset is not a regular file. Check web/ before retrying.");
  return file;
}

function json(file) {
  try {
    if (stat(file)?.isFile()) return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  throw new Error("Cannot read the local web release record. Preserve .personal-web and check file permissions.");
}

function stateOf(root) {
  if (!directory(store(root)) || !stat(path.join(store(root), "state.json"))) return {};
  const state = json(path.join(store(root), "state.json"));
  const valid = ref => ref == null || (typeof ref.id === "string" && digest.test(ref.id) &&
    digest.test(ref.source) && digest.test(ref.dependencies));
  if (state?.version !== 1 || ![state, state.pending].every(s => !s ||
      (valid(s.current) && valid(s.previous) && (!s.hold || digest.test(s.hold))))) {
    throw new Error("Unsupported web release record. Existing web files were kept.");
  }
  return state;
}

// Same-filesystem rename closes the publication window even during GET /.
// Temporary files never need to sit in the public directory.
function publish(root, file, bytes) {
  const tmp = path.join(store(root), randomUUID() + ".tmp");
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function record(root, state) {
  publish(root, path.join(store(root), "state.json"), JSON.stringify({ ...state, version: 1 }) + "\n");
}

function manifest(root, ref) {
  const dir = release(root, ref.id);
  directory(dir);
  const files = json(path.join(dir, "files.json"));
  if (!Array.isArray(files) || hash(JSON.stringify(files)) !== ref.id ||
      !files.some(pair => pair[0] === "index.html") ||
      !files.every(([name, sum]) => typeof name === "string" && digest.test(sum))) {
    throw new Error("The web release manifest is incomplete. Existing files were kept.");
  }
  return files;
}

function corresponds(dir, files) {
  for (const [name, checksum] of files) {
    const file = target(dir, name);
    if (!stat(file) || hash(fs.readFileSync(file)) !== checksum) return false;
  }
  return true;
}

function webReady(dir, selected = null, requireProtocol = false) {
  try {
    if (selected && !selected.has("index.html")) return false;
    const html = fs.readFileSync(target(dir, "index.html"), "utf8");
    if (requireProtocol && !hasViewerProtocol(html, proto)) return false;
    const assets = [...html.matchAll(/(?:src|href)=["']\/(assets\/[a-zA-Z0-9_.-]+)["']/g)].map(m => m[1]);
    return assets.some(name => name.endsWith(".js")) &&
      assets.every(name => (!selected || selected.has(name)) && stat(target(dir, name))?.size > 0);
  } catch { return false; }
}

function saveRelease(root, dir, source, dependencies, names = tree(dir)) {
  if (!webReady(dir)) throw new Error("The build did not produce a complete web entry point.");
  const files = names.map(name => [name, hash(fs.readFileSync(target(dir, name)))]);
  const id = hash(JSON.stringify(files));
  const ref = { id, source, dependencies };
  directory(store(root), true);
  const location = release(root, id);
  if (!directory(location)) {
    const tmp = fs.mkdtempSync(path.join(store(root), "new-"));
    try {
      const dest = path.join(tmp, "web");
      for (const [name] of files) fs.copyFileSync(target(dir, name), target(dest, name, true));
      fs.writeFileSync(path.join(tmp, "files.json"), JSON.stringify(files), { mode: 0o600, flag: "wx", flush: true });
      fs.renameSync(tmp, location);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  } else {
    // If the archive was damaged, only repair it from a verified tree
    // with the exact same manifest digest. No directory is discarded.
    const dest = path.join(location, "web");
    for (const [name, sum] of files) {
      const file = target(dest, name, true);
      if (stat(file) && hash(fs.readFileSync(file)) === sum) continue;
      const bytes = fs.readFileSync(target(dir, name));
      if (hash(bytes) !== sum) throw new Error("Web files changed while restoring the saved version.");
      publish(root, file, bytes);
    }
    publish(root, path.join(location, "files.json"), JSON.stringify(files));
  }
  if (!corresponds(path.join(location, "web"), manifest(root, ref))) {
    throw new Error("The saved web build failed verification. The active version was kept.");
  }
  return ref;
}

function apply(root, ref) {
  const files = manifest(root, ref);
  const source = path.join(release(root, ref.id), "web");
  if (!webReady(source) || !corresponds(source, files)) throw new Error("Cannot activate an incomplete web version.");
  const output = web(root);
  // Validate existing targets before touching the first file.
  for (const [name] of files) target(output, name);
  const ordered = files.filter(([name]) => name !== "index.html");
  ordered.push(files.find(([name]) => name === "index.html"));
  for (const [name, sum] of ordered) {
    const dest = target(output, name, true);
    if (stat(dest) && hash(fs.readFileSync(dest)) === sum) continue;
    const bytes = fs.readFileSync(target(source, name));
    if (hash(bytes) !== sum) throw new Error("Build changed during publication. Retry setup.");
    publish(root, dest, bytes);
  }
  if (!corresponds(output, files)) throw new Error("The published web app could not be verified.");
}

// Remove only generated, unchanged files last seen two versions ago.
// Never walk the live directory deleting files that aren't on a list.
function prune(root, old, next) {
  if (!old || old.id === next.current.id || old.id === next.previous?.id) return;
  const keep = new Set([next.current, next.previous].filter(Boolean).flatMap(ref => manifest(root, ref).map(([name]) => name)));
  for (const [name, sum] of manifest(root, old)) {
    if (keep.has(name) || !/^assets\/[^/]+-[\w-]{6,}\.[a-z0-9]+$/.test(name)) continue;
    const file = target(web(root), name);
    if (stat(file) && hash(fs.readFileSync(file)) === sum) fs.unlinkSync(file);
  }
  fs.rmSync(release(root, old.id), { recursive: true, force: true });
}

function activate(root, state, next, write) {
  const { current, previous, hold } = state;
  if (state.pending) {
    const entry = target(web(root), "index.html");
    const allowed = [current, next.current].filter(Boolean).map(ref =>
      manifest(root, ref).find(([name]) => name === "index.html")[1]);
    if (stat(entry) && !allowed.includes(hash(fs.readFileSync(entry)))) {
      throw new Error("web/index.html changed after the interruption. Keep a copy and restore the original entry before retrying.");
    }
  }
  record(root, { current, previous, hold, pending: next });
  try {
    apply(root, next.current);
    record(root, next);
  } catch (error) {
    if (current) {
      try {
        apply(root, current);
        record(root, { current, previous, hold });
        try { prune(root, next.current, { current, previous }); }
        catch { write("The original version was restored. Unused generated files could not be cleaned up."); }
      } catch {
        throw new Error("Web update interrupted. Keep .personal-web and rerun npm run personal after fixing file access.");
      }
    }
    throw error;
  }
  try { prune(root, previous, next); }
  catch { write("The web app was updated. Some older generated files could not be removed."); }
  return next;
}

function rollbackWeb(root, source, write) {
  const state = stateOf(root);
  if (state.pending) throw new Error("An update was interrupted. Run npm run personal before requesting a rollback.");
  if (!state.previous) throw new Error("There is no previous web release to restore.");
  // A valid inventory identifies files, not the protocol that they speak.
  // Check this before recording a pending activation or changing any asset.
  if (state.previous.proto !== proto ||
      !webReady(path.join(release(root, state.previous.id), "web"), null, true)) {
    throw new Error(`The previous web app is not verified for protocol ${proto}. The current web app was kept. Restore a matching installation to change protocol versions.`);
  }
  activate(root, state, { current: state.previous, previous: state.current, hold: source }, write);
  write("Previous web app restored. Refresh any open pages. Use npm run personal -- --rebuild to install the current source.");
}

module.exports = { hash, tree, release, manifest, corresponds, webReady, saveRelease, stateOf, activate, rollbackWeb };
