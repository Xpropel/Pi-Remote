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
        if (strict && (!info.size || info.nlink !== 1n || !(rootFiles.test(key) || asset.test(key)))) {
          fail("Unexpected, linked or empty viewer asset.");
        }
        files.push(key);
      }
    }
  }
  visit(root, "");
  return files.sort();
}

function checks(root, files = inventory(root)) {
  const names = new Set(files);
  for (const name of ["index.html", "favicon.svg", "verify.html"]) {
    if (!names.has(name)) fail("The viewer package is incomplete.");
  }
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const refs = new Set([...html.matchAll(/(?:src|href)=["']\/(assets\/[^"']+)["']/g)].map(m => m[1]));
  if (![...refs].some(n => n.endsWith(".js")) || ![...refs].some(n => n.endsWith(".css")) ||
      [...refs].some(n => !asset.test(n) || !names.has(n))) fail("Missing entry assets in the viewer package.");
  const lazy = files.find(n => asset.test(n) && n.endsWith(".js") && !refs.has(n));
  if (!lazy) fail("Missing an on-demand JavaScript chunk.");
  const samples = ["index.html", "favicon.svg", "verify.html", ...refs, lazy];
  // Older sites may still have a standalone verification page.
  if (names.has("verify.js")) samples.push("verify.js");
  else if (fs.readFileSync(path.join(root, "verify.html"), "utf8").includes("./verify.js")) fail("Missing verification script.");
  return samples.map(name => {
    const bytes = fs.readFileSync(path.join(root, name));
    return { name, size: bytes.length, hash: digest(bytes) };
  });
}

function safeSamples(samples) {
  return Array.isArray(samples) && samples.length >= 6 && samples.length <= 80 &&
    samples.every(row => typeof row?.name === "string" && (rootFiles.test(row.name) || asset.test(row.name)) &&
      Number.isSafeInteger(row.size) && row.size > 0 && row.size <= 64 * 1024 * 1024 &&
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
    const health = JSON.parse((await read("healthz", 65536)).toString("utf8"));
    if (health?.ok !== true || health.proto !== 5) fail("A protocol 5 relay is required.");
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
  if (stat(envFile)) {
    fileInfo(envFile);
    const values = fs.readFileSync(envFile, "utf8").matchAll(/^\s*PI_REMOTE_VIEWER_PORT\s*=\s*["']?(\d+)["']?\s*(?:#.*)?$/gm);
    for (const match of values) fromFile = match[1];
  }
  const config = path.join(app, "relay", "config.json");
  let fromConfig;
  if (!env.PI_REMOTE_VIEWER_PORT && !fromFile && stat(config)) {
    fileInfo(config);
    fromConfig = JSON.parse(fs.readFileSync(config, "utf8")).viewerPort;
  }
  const port = Number(env.PI_REMOTE_VIEWER_PORT || fromFile || fromConfig || 7002);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) fail("Invalid viewer port on the server.");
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
    if (Number(info.mtimeMs) < minimum) continue;
    fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
    fs.utimesSync(target, info.atime, info.mtime);
  }
}

function syncDir(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function locations(app) {
  const root = path.join(app, ".web-pending");
  return {
    root, site: path.join(app, "web"), previous: path.join(app, "web.prev"),
    candidate: path.join(root, "candidate"), before: path.join(root, "before"),
    earlier: path.join(root, "earlier"), record: path.join(root, "operation.json"),
    legacy: path.join(app, "web-legacy-backup"),
  };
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
    if (current) fs.renameSync(loc.site, path.join(loc.root, "unverified"));
    if (saved) fs.renameSync(saved, loc.site);
  }
  if (directory(loc.earlier)) {
    if (directory(loc.earlier) !== state.previous || directory(loc.previous)) fail("Previous release changed during recovery.");
    fs.renameSync(loc.earlier, loc.previous);
  }
  if (directory(loc.site) !== state.before || directory(loc.previous) !== state.previous) fail("Incomplete viewer recovery.");
  fs.renameSync(loc.root, path.join(work, "recovered-" + randomUUID()));
  syncDir(app);
  return true;
}

function promote(loc, state) {
  if (state.before) {
    // Recent GNU mv can exchange both populated directories in one syscall.
    // Older Linux hosts use two adjacent same-filesystem renames. The
    // on-disk operation record also covers an interruption between them.
    const exchange = spawnSync("mv", ["--exchange", "--no-copy", "-T", loc.candidate, loc.site], { stdio: "ignore" });
    if (exchange.status === 0) return loc.candidate;
    if (directory(loc.site) !== state.before || directory(loc.candidate) !== state.next) fail("Unexpected viewer swap state.");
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
  const pending = path.join(work, "transaction");
  const candidate = path.join(pending, "candidate");
  fs.mkdirSync(pending, { mode: 0o700 });
  if (before) inventory(loc.site, false);
  if (previous) inventory(loc.previous, false);
  if (action === "rollback") {
    if (!previous) fail("No previous web release is available.");
    fs.cpSync(loc.previous, candidate, { recursive: true });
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
  const state = { version: 1, before, previous, next: directory(candidate) };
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
    if (old) {
      if (previous) fs.renameSync(loc.previous, loc.earlier);
      fs.renameSync(old, loc.previous);
    }
    syncDir(app);
    fs.renameSync(loc.root, path.join(work, "committed"));
  } catch (error) {
    if (recover(app, work)) console.log("Verification failed. The original viewer was restored.");
    throw error;
  }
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
    console.error("Web publication stopped.", error instanceof SyntaxError ? "Invalid release or viewer metadata." : error.message);
    process.exitCode = 1;
  }).finally(() => process.stdin.destroy());
}
module.exports = { digest, inventory, checks, verify, loopback, recover, publish };
