"use strict";

// This file is also streamed to the Linux host and runs with Node built-ins
// only. The SSH launcher holds the application's directory lock until the
// verification result has been committed or the original tree restored.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");

const digest = value => createHash("sha256").update(value).digest("hex");
const stat = filename => fs.lstatSync(filename, { throwIfNoEntry: false, bigint: true });
const fail = reason => { throw new Error(reason); };
const asset = /^assets\/[a-zA-Z0-9_][\w.+@-]*-[\w-]{6,}\.(?:css|js|woff2?|png|svg)$/;
const rootFiles = /^(?:index\.html|verify\.(?:html|js)|favicon\.svg|favicon\.ico|manifest\.webmanifest|[\w-]+\.(?:png|svg))$/;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const WEEK = 7 * 24 * 60 * 60 * 1000;

function directory(file) {
  const info = stat(file);
  if (!info) return null;
  if (!info.isDirectory()) fail("Expected a directory without links at " + path.basename(file));
  return info.dev + ":" + info.ino;
}

function fileInfo(file) {
  const info = stat(file);
  if (!info?.isFile()) fail("Missing or linked web file at " + path.basename(file));
  return info;
}

// Validate regular files and directories before copying, serving or
// adjusting permissions. The incoming directory cannot contain config,
// source maps, credential files or an unrelated local build artifact.
function inventory(root, strict = true) {
  if (!directory(root)) fail("Missing viewer directory.");
  const files = [];
  function visit(base, prefix) {
    for (const name of fs.readdirSync(base)) {
      const file = path.join(base, name);
      const key = prefix + name;
      const info = stat(file);
      if (info?.isDirectory()) {
        if (strict && key !== "assets") fail("Unexpected directory in the viewer package.");
        visit(file, key + "/");
      } else {
        if (!info?.isFile()) fail("Linked or special file in the viewer tree.");
        if (strict && (!info.size || info.size > MAX_ASSET_BYTES || info.nlink !== 1n ||
            !(rootFiles.test(key) || asset.test(key)))) {
          fail("Unexpected, linked, empty or oversized viewer asset.");
        }
        files.push(key);
      }
    }
  }
  visit(root, "");
  return files.sort();
}

// Read the marker emitted by the production build. A healthy relay alone
// says nothing about the viewer in a previous or manually copied site.
const VIEWER_PROTOCOL = 5;
function hasViewerProtocol(html, expected = VIEWER_PROTOCOL) {
  const tags = html.replace(/<!--[\s\S]*?-->/g, "").match(/<meta name="pi-relay-protocol"[^>]*>/g);
  return tags?.length === 1 && tags[0] === `<meta name="pi-relay-protocol" content="${expected}">`;
}

function checks(root, files = inventory(root)) {
  const names = new Set(files);
  for (const name of ["index.html", "favicon.svg", "verify.html"]) {
    if (!names.has(name)) fail("The viewer package is incomplete.");
  }
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  if (!hasViewerProtocol(html)) fail(`The viewer must be built for protocol ${VIEWER_PROTOCOL}. Deploy a matching build.`);
  const refs = new Set([...html.matchAll(/(?:src|href)=["']\/(assets\/[^"']+)["']/g)].map(m => m[1]));
  if (![...refs].some(n => n.endsWith(".js")) || ![...refs].some(n => n.endsWith(".css")) ||
      [...refs].some(n => !asset.test(n) || !names.has(n))) fail("Missing entry assets in the viewer package.");
  const lazy = files.find(n => asset.test(n) && n.endsWith(".js") && !refs.has(n));
  if (!lazy) fail("Missing an on-demand JavaScript chunk.");
  // Vite emits module workers as separate hashed assets. The constructor
  // can live in a lazy chunk, so index.html does not list these files.
  const samples = new Set(["index.html", "favicon.svg", "verify.html", ...refs, lazy]);
  for (const name of files) {
    if (!asset.test(name) || !name.endsWith(".js")) continue;
    const bytes = fs.readFileSync(path.join(root, name));
    if (!bytes.includes("new Worker")) continue;
    for (const [, worker] of bytes.toString("utf8").matchAll(/new Worker\s*\(\s*new URL\s*\(\s*["'`]\/(assets\/[^"'`]+)["'`]/g)) {
      if (!asset.test(worker) || !worker.endsWith(".js") || !names.has(worker)) fail("Missing viewer worker asset.");
      samples.add(name);
      samples.add(worker);
    }
  }
  // Older sites may still have a standalone verification page.
  if (names.has("verify.js")) samples.add("verify.js");
  else if (fs.readFileSync(path.join(root, "verify.html"), "utf8").includes("./verify.js")) fail("Missing verification script.");
  return [...samples].map(name => {
    const bytes = fs.readFileSync(path.join(root, name));
    return { name, size: bytes.length, hash: digest(bytes) };
  });
}

function safeSamples(samples) {
  return Array.isArray(samples) && samples.length >= 6 && samples.length <= 80 &&
    samples.every(row => typeof row?.name === "string" && (rootFiles.test(row.name) || asset.test(row.name)) &&
      Number.isSafeInteger(row.size) && row.size > 0 && row.size <= MAX_ASSET_BYTES &&
      typeof row.hash === "string" && /^[a-f0-9]{64}$/.test(row.hash)) &&
    new Set(samples.map(row => row.name)).size === samples.length && samples.some(row => row.name === "index.html");
}

// Check the bytes actually served. A stale reverse proxy or an SPA fallback
// can answer 200 for every missing script. Do not follow redirects or send
// a local credential to whichever service happens to answer.
async function verify(base, samples) {
  if (!safeSamples(samples)) fail("Invalid web verification list.");
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 30000);
  async function read(name, limit) {
    const url = base + "/" + (name === "index.html" ? "" : name);
    const response = await fetch(url, { redirect: "error", signal: controller.signal,
      cache: "no-store", headers: { "Accept-Encoding": "identity" } });
    if (response.status !== 200 || !response.body) fail("Unexpected status for " + name);
    const chunks = [];
    let total = 0;
    for await (const part of response.body) {
      total += part.length;
      if (total > limit) fail("Unexpected response size for " + name);
      chunks.push(part);
    }
    return Buffer.concat(chunks, total);
  }
  try {
    const body = await read("healthz", 65536);
    let health;
    try { health = JSON.parse(body.toString("utf8")); }
    catch { fail("The viewer endpoint returned an invalid health response."); }
    if (health?.ok !== true || health.proto !== VIEWER_PROTOCOL) fail(`A protocol ${VIEWER_PROTOCOL} relay is required.`);
    for (let i = 0; i < samples.length; i += 4) {
      await Promise.all(samples.slice(i, i + 4).map(async row => {
        const bytes = await read(row.name, row.size);
        if (bytes.length !== row.size || digest(bytes) !== row.hash) fail("Wrong viewer content for " + row.name);
      }));
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

function loopback(app, env = process.env) {
  let fromFile;
  const envFile = env.PI_REMOTE_ENV_FILE || "/etc/pi-remote.env";
  // A viewer-only deployment account may have an explicit port and no
  // permission to read the service's private environment file.
  if (!env.PI_REMOTE_VIEWER_PORT && stat(envFile)) {
    fileInfo(envFile);
    const values = fs.readFileSync(envFile, "utf8").replace(/^\uFEFF/, "").matchAll(/^[ \t]*PI_REMOTE_VIEWER_PORT[ \t]*=(.*)$/gm);
    for (const match of values) fromFile = match[1].trim().replace(/[ \t]+#.*$/, "").replace(/^(["'])(\d+)\1$/, "$2");
  }
  const config = path.join(app, "relay", "config.json");
  let fromConfig;
  if (!env.PI_REMOTE_VIEWER_PORT && !fromFile && stat(config)) {
    fileInfo(config);
    const text = fs.readFileSync(config, "utf8").replace(/^\uFEFF/, "");
    let settings;
    try { settings = JSON.parse(text); }
    catch { fail("Invalid relay configuration."); }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) fail("Invalid relay configuration.");
    fromConfig = settings.viewerPort;
    if (fromConfig !== undefined && !Number.isSafeInteger(fromConfig)) fail("Invalid viewer port on the server.");
  }
  const value = env.PI_REMOTE_VIEWER_PORT || fromFile || (fromConfig ?? 7002);
  const port = Number(value);
  if (!/^\d+$/.test(String(value).trim()) || port < 1 || port > 65535) fail("Invalid viewer port on the server.");
  return "http://127.0.0.1:" + port;
}

function normalize(site) {
  function walk(dir) {
    fs.chmodSync(dir, 0o755);
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (stat(file).isDirectory()) walk(file);
      else {
        const info = fileInfo(file);
        if (info.nlink !== 1n) fail("Refusing a linked viewer asset.");
        fs.chmodSync(file, 0o644);
      }
    }
  }
  walk(site);
}

function keepRecent(source, site) {
  const dir = path.join(source, "assets");
  if (!directory(dir)) return;
  const minimum = Date.now() - WEEK;
  for (const name of fs.readdirSync(dir)) {
    if (!asset.test("assets/" + name)) continue;
    const file = path.join(dir, name);
    const target = path.join(site, "assets", name);
    if (stat(target)) continue;
    const info = fileInfo(file);
    // A broken asset in the old build cannot help an open tab. Leave it
    // in that copy without preventing a fresh build from repairing the site.
    if (!info.size || info.size > MAX_ASSET_BYTES || info.nlink !== 1n || Number(info.mtimeMs) < minimum) continue;
    fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(target, info.atime, info.mtime);
  }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Keep the last two installation receipts outside the served tree.
// Directory identity alone cannot detect a hand-edited asset or a new
// personal file under web.prev. An unreadable or unknown copy stays put.
function fingerprint(site) {
  const hash = createHash("sha256");
  const names = inventory(site);
  for (const name of ["", "assets", ...names]) {
    const file = path.join(site, name);
    const info = stat(file);
    hash.update(JSON.stringify([name, String(info.mode), String(info.uid), String(info.gid)]));
    if (info.isFile()) hash.update(digest(fs.readFileSync(file)));
  }
  return hash.digest("hex");
}

const receiptFormat = "pi-remote.viewer.v1";
function receipts(file) {
  try {
    const info = stat(file);
    if (!info) return { bytes: null, known: new Map() };
    if (!info.isFile() || info.nlink !== 1n || info.size > 1024) return null;
    const bytes = fs.readFileSync(file);
    const data = JSON.parse(bytes);
    if (data?.format === receiptFormat && Object.keys(data).length === 2 && Array.isArray(data.sites) &&
        data.sites.length >= 1 && data.sites.length <= 2 &&
        data.sites.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(item => typeof item === "string") &&
          /^\d+:\d+$/.test(pair[0]) && /^[a-f0-9]{64}$/.test(pair[1]))) {
      const known = new Map(data.sites);
      if (known.size === data.sites.length) return { bytes, known, previousHash: data.sites[1]?.[1] };
    }
  } catch {}
  return null;
}

function remember(loc, work, state, history) {
  const temp = path.join(work, "receipts");
  const sites = [[state.next, state.fingerprint]];
  const previous = state.before || state.previous;
  if (history?.known.has(previous)) sites.push([previous, history.known.get(previous)]);
  try {
    fs.writeFileSync(temp, JSON.stringify({ format: receiptFormat, sites }), { mode: 0o600, flag: "wx", flush: true });
    if (history?.bytes === null) {
      fs.linkSync(temp, loc.receipts);
      fs.unlinkSync(temp);
    } else {
      const current = receipts(loc.receipts);
      if (!history || !current?.bytes?.equals(history.bytes)) fail("Viewer receipts changed.");
      fs.renameSync(temp, loc.receipts);
    }
  } catch {
    console.log("Could not record the viewer release. Check .pi-remote-web.json and free space. Unrecognized copies will be kept.");
  }
}

// The SSH exit trap deletes only its private work area. Retire a site
// there only if the full recorded site and transaction are untouched.
function finish(loc, work, state, name, id, expected) {
  let clean = false;
  try {
    const entries = fs.readdirSync(loc.root);
    const site = path.join(loc.root, name);
    clean = entries.length === (id ? 2 : 1) && entries.includes("operation.json") &&
      fs.readFileSync(loc.record, "utf8") === JSON.stringify(state) &&
      (!id || (expected && directory(site) === id && fingerprint(site) === expected));
  } catch {}
  const dir = clean ? path.join(work, "finished-" + randomUUID()) :
    path.join(path.dirname(loc.root), "web-saved-" + randomUUID());
  fs.renameSync(loc.root, dir);
  if (!clean) console.log("Kept an unrecognized or modified viewer copy for private review in " + path.basename(dir) + ".");
}

function locations(app) {
  const root = path.join(app, ".web-pending");
  return {
    root, site: path.join(app, "web"), previous: path.join(app, "web.prev"),
    candidate: path.join(root, "candidate"), before: path.join(root, "before"),
    earlier: path.join(root, "earlier"), record: path.join(root, "operation.json"),
    legacy: path.join(app, "web-legacy-backup"), receipts: path.join(app, ".pi-remote-web.json"),
  };
}

// Exchange populated directories in a single operation where GNU mv and
// the filesystem support it. Verify the actual outcome even if mv exited
// before reporting success. A replacement by another operator must stay put.
function exchange(site, current, other, next) {
  const matches = (a, b) => directory(site) === a && directory(other) === b;
  if (!matches(current, next)) fail("Unexpected viewer swap state.");
  spawnSync("mv", ["--exchange", "--no-copy", "-T", other, site], { stdio: "ignore" });
  if (matches(next, current)) return true;
  if (!matches(current, next)) fail("Unexpected viewer swap state.");
  return false;
}

function restoreSite(loc, state, current, saved) {
  const unverified = path.join(loc.root, "unverified");
  if (current) {
    if (stat(unverified)) fail("Unknown viewer copy in the recovery directory.");
    if (saved && saved !== loc.previous) {
      if (exchange(loc.site, current, saved, state.before)) return;
      // Moving a directory between parents needs permission to update
      // its '..' entry. Check before taking the live viewer out of service.
      fs.accessSync(saved, fs.constants.W_OK);
    }
    fs.renameSync(loc.site, unverified);
  }
  if (!saved) return;
  try {
    fs.renameSync(saved, loc.site);
  } catch (error) {
    // On older hosts the second rename can fail for lack of space. Keep
    // the original and the journal, and avoid leaving an empty HTTP root.
    if (current && !stat(loc.site) && directory(unverified) === current) fs.renameSync(unverified, loc.site);
    throw error;
  }
}

// The interrupted tree is only touched when it matches a recorded inode.
// An operator's replacement, or an unknown directory named .web-pending,
// must be preserved for manual inspection.
function recover(app, work) {
  const loc = locations(app);
  if (!directory(loc.root)) return false;
  fileInfo(loc.record);
  const state = JSON.parse(fs.readFileSync(loc.record, "utf8"));
  const valid = id => typeof id === "string" && /^\d+:\d+$/.test(id);
  if (state?.version !== 1 || !valid(state.next) ||
      ![state.before, state.previous].every(id => id === null || valid(id))) fail("Unknown web recovery marker.");
  const current = directory(loc.site);
  if (current && current !== state.next && current !== state.before) fail("The active viewer changed outside this update.");
  if (current !== state.before) {
    const saved = state.before && [loc.before, loc.candidate, loc.previous].find(file => directory(file) === state.before);
    if (state.before && !saved) fail("Cannot locate the recorded previous viewer.");
    restoreSite(loc, state, current, saved);
  }
  if (directory(loc.earlier)) {
    if (directory(loc.earlier) !== state.previous || directory(loc.previous)) fail("Previous release changed during recovery.");
    fs.renameSync(loc.earlier, loc.previous);
  }
  if (directory(loc.site) !== state.before || directory(loc.previous) !== state.previous) fail("Incomplete viewer recovery.");
  const remaining = stat(loc.candidate) ? "candidate" : stat(loc.before) ? "before" : "unverified";
  finish(loc, work, state, remaining, state.next, state.fingerprint);
  syncDir(app);
  return true;
}

function promote(loc, state) {
  if (state.before) {
    if (exchange(loc.site, state.before, loc.candidate, state.next)) return loc.candidate;
    fs.renameSync(loc.site, loc.before);
  }
  fs.renameSync(loc.candidate, loc.site);
  return state.before ? loc.before : null;
}

async function publish(app, work, action, verifyLive) {
  const loc = locations(app);
  if (!directory(app) || !directory(work) || path.dirname(work) !== app) fail("Invalid web staging directory.");
  if (recover(app, work)) console.log("Restored the last unconfirmed viewer release.");
  if (action === "recover") return;
  const before = directory(loc.site);
  const previous = directory(loc.previous);
  const legacy = directory(loc.legacy);
  const history = receipts(loc.receipts);
  const pending = path.join(work, "transaction");
  const candidate = path.join(pending, "candidate");
  fs.mkdirSync(pending, { mode: 0o700 });
  if (before) inventory(loc.site, false);
  if (previous) inventory(loc.previous, false);
  if (action === "rollback") {
    if (!previous) fail("No previous web release is available.");
    // Only an absent file is a legacy installation. An unreadable
    // receipt cannot establish whether the saved build was modified.
    if (!history) fail("Cannot verify the viewer receipt. Restore .pi-remote-web.json before rollback.");
    // A restored copy can have a new directory identity. The second
    // entry still records the expected bytes and modes of web.prev.
    const known = history.known.get(previous) ?? history.previousHash;
    if (known && fingerprint(loc.previous) !== known) {
      fail("The previous viewer was modified or damaged. Both copies were kept. Check web.prev before retrying.");
    }
    fs.cpSync(loc.previous, candidate, { recursive: true, preserveTimestamps: true });
  } else if (action === "install") {
    const extract = spawnSync("tar", ["-xzf", path.join(work, "web.tar.gz"), "--no-same-owner",
      "--no-same-permissions", "-C", work, "web"], { stdio: "ignore" });
    if (extract.status !== 0) fail("Could not extract the web package.");
    fs.renameSync(path.join(work, "web"), candidate);
  } else fail("Invalid web release operation.");
  const samples = checks(candidate);
  if (before) {
    keepRecent(loc.site, candidate);
    if (!legacy) {
      const copy = path.join(work, "legacy");
      fs.cpSync(loc.site, copy, { recursive: true });
      fs.renameSync(copy, loc.legacy);
    }
  }
  normalize(candidate);
  const state = { version: 1, before, previous, next: directory(candidate), fingerprint: fingerprint(candidate) };
  fs.writeFileSync(path.join(pending, "operation.json"), JSON.stringify(state), { mode: 0o600, flag: "wx", flush: true });
  syncDir(pending);
  fs.renameSync(pending, loc.root);
  try {
    syncDir(app);
    const old = promote(loc, state);
    if (directory(loc.site) !== state.next) fail("The viewer did not switch to the prepared build.");
    syncDir(app);
    await verifyLive(samples);
    if (directory(loc.site) !== state.next || directory(loc.previous) !== previous) fail("Another update changed the site.");
    // The network probe only samples files. An in-place edit can
    // preserve both the directory identity and every sampled response.
    if (fingerprint(loc.site) !== state.fingerprint) fail("The viewer changed during verification.");
    if (old) {
      if (previous) fs.renameSync(loc.previous, loc.earlier);
      fs.renameSync(old, loc.previous);
    }
    syncDir(app);
    finish(loc, work, state, "earlier", old && previous, history?.known.get(previous));
  } catch (error) {
    if (recover(app, work)) console.log("Verification failed. The original viewer was restored.");
    throw error;
  }
  remember(loc, work, state, history);
  syncDir(app);
}

// The deployment client keeps stdin open until it has checked an optional
// route from its own network. EOF, a failed check or an abandoned SSH
// session leaves the previous version in place.
async function confirm(samples) {
  const reply = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("No verification confirmation arrived.")), 45000);
    let received = "";
    const finish = () => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve(received);
    };
    process.stdin.setEncoding("utf8");
    process.stdin.once("end", finish);
    process.stdin.on("data", chunk => {
      received += chunk;
      if (received.includes("\n") || received.length > 16) finish();
    });
    process.stdin.once("error", finish);
    console.log("VERIFY " + JSON.stringify(samples));
  });
  if (reply !== "COMMIT\n") fail("Viewer verification was not confirmed.");
}

async function runRemote(action, route) {
  const app = process.cwd();
  const work = __dirname;
  if (path.dirname(work) !== app || !/^\.web-upload\.[A-Za-z0-9]+$/.test(path.basename(work))) {
    fail("Expected a private upload directory under the application root.");
  }
  if (!["loopback", "external"].includes(route)) fail("Unknown verification mode.");
  await publish(app, work, action, async samples => {
    if (route === "loopback") await verify(loopback(app), samples);
    await confirm(samples);
  });
  console.log("OK " + action);
}

if (require.main === module) {
  runRemote(process.argv[2], process.argv[3]).catch(error => {
    const storage = ["ENOSPC", "EDQUOT", "EACCES", "EROFS", "EPERM"].includes(error.code);
    const message = storage ? "Check free space and file access. Keep any .web-pending directory and use --recover before retrying." :
      error instanceof SyntaxError ? "Invalid release or viewer metadata." : error.message;
    console.error("Web publication stopped.", message);
    process.exitCode = 1;
  }).finally(() => process.stdin.destroy());
}
module.exports = { digest, inventory, checks, verify, loopback, recover, publish, hasViewerProtocol };
