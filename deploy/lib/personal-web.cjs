"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { proto } = require("../../protocol/v5.json");
const { spawnSync } = require("node:child_process");
const { hash, tree, stateOf, release, manifest, corresponds, webReady, saveRelease, activate, rollbackWeb } = require("./web-releases.cjs");

function inputs(root) {
  const ui = path.join(root, "ui");
  const names = fs.readdirSync(ui).filter(name =>
    /^(?:index\.html|package(?:-lock)?\.json|tsconfig(?:\.\w+)?\.json|vite\.config\.\w+|i18n-plugin\.ts|\.env(?:\.production)?(?:\.local)?)$/.test(name));
  for (const folder of ["src", "public", "vendor"]) {
    names.push(...tree(path.join(ui, folder)).map(key => folder + "/" + key));
  }
  let viewerProtocol;
  const records = names.sort().map(name => {
    const file = path.join(ui, name);
    if (!fs.lstatSync(file).isFile()) throw new Error("Unexpected link in web build inputs. Check the source directory.");
    const bytes = fs.readFileSync(file);
    if (name === "src/relay/data/contract.generated.ts") {
      viewerProtocol = /^export const DATA_PROTOCOL = (\d+) as const;?\r?$/m.exec(bytes.toString("utf8"))?.[1];
    }
    return [name, hash(bytes)];
  });
  const packages = records.filter(([name]) => name === "package.json" || name === "package-lock.json");
  if (packages.length !== 2 || !names.includes("index.html")) {
    throw new Error("The UI sources are incomplete. Restore ui/index.html, ui/package.json and ui/package-lock.json.");
  }
  if (viewerProtocol !== String(proto)) {
    throw new Error(`The web sources must include the viewer contract for protocol ${proto}. Restore ui/ from the same release as the relay.`);
  }
  return { names, source: hash(JSON.stringify(records)), dependencies: hash(JSON.stringify(packages)) };
}

// A device archive contains the UI sources and the matching production
// build. This receipt belongs outside the served tree. It is a consistency
// check within a verified release archive, not a signature for an untrusted
// download. Derive all paths locally, never read paths supplied by the file.
const receipt = root => path.join(root, "deploy", "web-build.json");
function bundleInventory(root, snapshot = inputs(root), selected = null) {
  const output = path.join(root, "web");
  if (!webReady(output, selected, true)) throw new Error(`The packaged web app is incomplete or incompatible with protocol ${proto}.`);
  const assets = new Set(snapshot.names.filter(name => name.startsWith("public/")).map(name => name.slice(7)));
  const names = tree(output).filter(name => !selected || selected.has(name));
  const files = names.map(name => {
    if (name !== "index.html" && !assets.delete(name) &&
        !/^assets\/[\w][\w.+@-]*-[\w-]{6,}\.(?:css|js|woff2?|png|svg)$/.test(name)) {
      throw new Error("Unexpected file in production web output. Use a clean build directory.");
    }
    return [name, hash(fs.readFileSync(path.join(output, name)))];
  });
  if (assets.size) throw new Error("Public files are missing from the production build.");
  return { version: 1, source: snapshot.source, dependencies: snapshot.dependencies, id: hash(JSON.stringify(files)), files };
}

function packagedWeb(root, snapshot, upgrade) {
  const file = receipt(root);
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error("Expected a regular file at deploy/web-build.json.");
  if (info.size > 1024 * 1024) return null;
  try {
    const shipped = JSON.parse(fs.readFileSync(file, "utf8"));
    if (shipped?.version !== 1 || shipped.source !== snapshot.source ||
        shipped.dependencies !== snapshot.dependencies) return null;
    // An archive unpacked over a working install can coexist with the
    // previous tab's chunks and local files. Select from actual directory
    // entries only. Every shipped name and digest must still match exactly.
    const selected = upgrade ? new Set(shipped.files.map(([name]) => name)) : null;
    const verified = bundleInventory(root, snapshot, selected);
    return require("node:util").isDeepStrictEqual(verified, shipped) ? verified : null;
  } catch { return null; }
}

function inspectWeb(root) {
  const state = stateOf(root);
  const snapshot = inputs(root);
  const current = state.current;
  const web = path.join(root, "web");
  const changed = current?.proto !== proto || (current.source !== snapshot.source && state.hold !== snapshot.source);
  let files;
  if (current) {
    try { files = manifest(root, current); }
    catch { /* Neither tree can be trusted without its inventory. Rebuild from source. */ }
  }
  const intact = !!files && webReady(web, null, true) && corresponds(web, files);
  const saved = !!files && corresponds(path.join(release(root, current.id), "web"), files);
  const bundled = !state.pending && changed ? packagedWeb(root, snapshot, !!current) : undefined;
  return { state, snapshot, files, changed, intact, saved, bundled, ready: !state.pending && !changed && intact && saved };
}

// A lockfile can look complete after npm omitted the platform-specific
// compiler or a checkout was moved from another computer. Test the tools
// in a child process only when we are about to run the actual build.
function buildToolsReady(ui, required) {
  const windows = process.platform === "win32";
  for (const [name, bin] of [["vite", "vite"], ["typescript", "tsc"]]) {
    if (!required[name]) continue;
    const file = path.join(ui, "node_modules", ".bin", bin + (windows ? ".cmd" : ""));
    const stat = fs.statSync(file);
    if (!stat.isFile() || !stat.size) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
  }
  const tools = ["vite", "@tailwindcss/vite", "@vitejs/plugin-react"].filter(name => required[name]);
  if (!tools.length) return true;
  const result = spawnSync(process.execPath, [
    "--input-type=module", "--eval", "for (const name of process.argv.slice(1)) await import(name)", ...tools,
  ], { cwd: ui, stdio: "ignore", windowsHide: true, timeout: 20000 });
  return !result.error && result.status === 0;
}

function installed(ui) {
  try {
    const read = name => JSON.parse(fs.readFileSync(path.join(ui, name), "utf8"));
    const pkg = read("package.json");
    const lock = read("package-lock.json").packages;
    const required = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of Object.keys(required)) if (!lock["node_modules/" + name]) return false;
    for (const [key, item] of Object.entries(lock)) {
      if (!key || item.optional || item.peer || item.devOptional) continue;
      if (!key.startsWith("node_modules/") || key.split("/").includes("..")) return false;
      if (item.version !== read(key + "/package.json").version) return false;
    }
    return ["vite/bin/vite.js", "typescript/bin/tsc", "react/index.js"].every(entry =>
      fs.statSync(path.join(ui, "node_modules", entry)).size > 0) && buildToolsReady(ui, required);
  } catch { return false; }
}

function build(root, work, snapshot, last, run, write) {
  const ui = path.join(root, "ui");
  const modules = path.join(ui, "node_modules");
  const fresh = !fs.lstatSync(modules, { throwIfNoEntry: false });
  const different = last && last.dependencies !== snapshot.dependencies;
  function install(cwd) {
    write("Installing locked web dependencies…");
    // The web compilers use native packages marked optional by npm. The
    // flags apply to this install only, without changing any npm settings.
    run(cwd, ["ci", "--include=dev", "--include=optional", "--bin-links=true", "--prefer-offline", "--no-audit", "--no-fund"]);
    if (!installed(cwd)) {
      throw new Error("Web build tools did not load. Check Node.js, the UI lockfile, executable links and the npm cache for this platform. Existing web files were kept.");
    }
  }

  function compile(cwd, output) {
    const result = path.join(work, output);
    write("Building the web app…");
    run(cwd, ["run", "build", "--", "--outDir", result]);
    checkInputs();
    return result;
  }

  function checkInputs() {
    if (inputs(root).source !== snapshot.source) {
      throw new Error("Web sources changed during the build. The active version was kept. Run npm run personal again.");
    }
  }

  if (fresh) {
    install(ui);
    return compile(ui, "web");
  }
  if (!different && installed(ui)) {
    try { return compile(ui, "web"); }
    catch (error) {
      if (error.code !== "WEB_BUILD_FAILED") throw error;
      checkInputs();
      write("The existing tools could not build this version. Retrying once with locked dependencies.");
    }
  }

  // Do not run npm ci in an existing developer installation. Keep any
  // output from a failed compiler separate from the retry's output too.
  write("Using a clean build directory. Existing UI dependencies will be kept.");
  const copy = path.join(work, "ui");
  for (const name of snapshot.names) {
    const dest = path.join(copy, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(ui, name), dest);
  }
  install(copy);
  return compile(copy, "clean-web");
}

function previousInstall(root, dependencies, damaged = false) {
  const web = path.join(root, "web");
  const entry = path.join(web, "index.html");
  if (!fs.lstatSync(entry, { throwIfNoEntry: false })) return null;
  if (!fs.lstatSync(entry).isFile() || !fs.readFileSync(entry, "utf8").includes("Pi-Remote")) {
    throw new Error("Unrecognized web/index.html. Back up and move the custom web app before installing.");
  }
  if (damaged || !webReady(web)) return null;
  // Preserve the original entry and assets for open tabs and failed
  // publication. Its protocol is unknown, so it cannot be selected later.
  const names = ["index.html"];
  for (const name of tree(path.join(web, "assets"))) {
    if (/^[\w.-]+-[\w-]{6,}\.[a-z0-9]+$/.test(name)) names.push("assets/" + name);
  }
  for (const name of tree(path.join(root, "ui", "public"))) {
    if (fs.existsSync(path.join(web, name))) names.push(name);
  }
  const html = fs.readFileSync(path.join(web, "index.html"), "utf8");
  for (const match of html.matchAll(/(?:src|href)=["']\/(assets\/[a-zA-Z0-9_.-]+)["']/g)) names.push(match[1]);
  return saveRelease(root, web, hash("legacy"), dependencies, [...new Set(names)].sort());
}

// Only builds tied to verified sources qualify for a protocol-specific
// rollback. Files recovered from a previous installation have no such proof.
function saveBuild(root, dir, snapshot, names) {
  if (!webReady(dir, null, true)) throw new Error(`The web build is incomplete or incompatible with protocol ${proto}.`);
  return { ...saveRelease(root, dir, snapshot.source, snapshot.dependencies, names), proto };
}

function prepareWeb(root, rebuild, run, write = () => {}) {
  let { state, snapshot, ready, changed, files, intact, saved, bundled } = inspectWeb(root);
  if (state.pending) {
    activate(root, state, state.pending, write);
    write("Recovered a web update interrupted during publication.");
    ({ state, snapshot, ready, changed, files, intact, saved, bundled } = inspectWeb(root));
  }
  if (!rebuild && ready) {
    if (state.hold === snapshot.source) write("Using your restored web version. Pass --rebuild to update.");
    return false;
  }
  if (!rebuild && !changed && files && intact && !saved) {
    saveBuild(root, path.join(root, "web"), snapshot, files.map(([name]) => name));
    write("Repaired the local recovery copy from verified web files.");
    return false;
  }
  if (!rebuild && !changed && saved) {
    // Recover missing or corrupt public files even when npm is offline.
    activate(root, state, { current: state.current, previous: state.previous, hold: state.hold }, write);
    write("Restored the installed web files from the verified local copy.");
    return false;
  }
  if (!rebuild && bundled) {
    const current = saveBuild(root, path.join(root, "web"), snapshot,
      bundled.files.map(([name]) => name));
    if (current.id !== bundled.id || inputs(root).source !== snapshot.source) {
      throw new Error("The packaged web files changed during setup. Check the archive and retry.");
    }
    const previous = saved && state.current.id !== current.id ? state.current : state.previous;
    activate(root, state, { current, previous }, write);
    write("Verified the bundled web app. No UI dependency installation or build was needed.");
    return false;
  }
  if (bundled === null) write("The bundled web app or its sources changed. Rebuilding from the locked sources.");
  // Never offer an unverified or damaged archive as a rollback target.
  const before = state.current || previousInstall(root, snapshot.dependencies, bundled === null);
  const work = fs.mkdtempSync(path.join(root, ".personal-build-"));
  let current;
  try {
    const result = build(root, work, snapshot, before, run, write);
    current = saveBuild(root, result, snapshot);
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
  const previous = before?.id === current.id ? state.previous : before;
  activate(root, { ...state, current: before }, { current, previous }, write);
  return true;
}

function restorePrevious(root, write) {
  // Rolling back a published release does not require a usable build tree.
  let source;
  try { source = inputs(root).source; } catch {}
  rollbackWeb(root, source, write);
}

module.exports = { bundleInventory, inspectWeb, prepareWeb, restorePrevious, webReady };
