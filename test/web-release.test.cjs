"use strict";
// These tests run both CLI entry points and the real streamed installer.
// The ssh shim runs its command locally in a private, disposable application.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const { once } = require("node:events");
const { createServer } = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { parse, pack, bootstrap } = require("../deploy/lib/web-deploy.cjs");
const { publish, recover, inventory, loopback, verify } = require("../deploy/lib/web-deploy-host.cjs");
const installer = require.resolve("../deploy/lib/web-deploy-host.cjs");
const linux = { skip: process.platform !== "linux" || spawnSync("flock", ["--version"]).status !== 0 };

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o600 });
}
function build(root, revision = "123456") {
  const site = path.join(root, "web");
  write(path.join(site, "index.html"), `<meta name="pi-relay-protocol" content="5"><script src="/assets/index-${revision}.js"></script><link href="/assets/index-${revision}.css">`);
  write(path.join(site, "favicon.svg"), "<svg/>");
  write(path.join(site, "verify.html"), "Check " + revision);
  for (const file of [`index-${revision}.js`, `index-${revision}.css`, `lazy-${revision}.js`]) {
    write(path.join(site, "assets", file), file);
  }
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, "remote app");
  const rootDir = path.join(root, "my source %folder");
  const bin = path.join(root, "bin");
  const envFile = path.join(root, "remote.env");
  fs.mkdirSync(app);
  const read = file => fs.readFileSync(path.join(app, file), "utf8");
  const home = () => fs.mkdtempSync(path.join(app, ".web-upload."));
  const data = "private data must not change";
  write(path.join(app, "data/accounts/work"), data);
  write(path.join(app, "data/rooms/chat"), data);
  const checkData = () => {
    for (const file of ["data/accounts/work", "data/rooms/chat"]) {
      assert.equal(read(file), data);
      assert.equal(fs.statSync(path.join(app, file)).mode & 0o777, 0o600);
    }
  };
  return { app, bin, root, rootDir, envFile, read, home, checkData };
}

test("web updates validate the SSH target and explicit viewer origin before starting any work", () => {
  assert.deepEqual(parse(["--server", "private-relay"]), { action: "install", server: "private-relay", base: "", plan: false });
  assert.equal(parse(["--server", "root@[::1]"]).server, "root@::1");
  assert.equal(parse(["--server=host", "--viewer-base=https://viewer.example/tenant/"]).base, "https://viewer.example/tenant");
  assert.equal(parse(["--plan"]).plan, true);
  for (const args of [[], ["--server=-oX"], ["--server", "user@bad name"], ["--server", "a", "--rollback", "--recover"],
    ["--server", "a", "--server", "b"], ["--server", "root@<your-server-ip>"], ["--server", "account@server:folder"]]) {
    assert.throws(() => parse(args));
  }
  for (const base of ["https://user@host", "http://user:pass@host:7002/", "https://a/?key=value",
    "http://host/#t=sample", "ftp://host", "http://host?s=aa", "http://a:70000/", "http://<your-server-ip>:7002"]) {
    assert.throws(() => parse(["--server", "host", "--viewer-base", base]), /without credentials/);
  }
});

test("publication defaults to the remote viewer port and reads only the relevant setting", t => {
  const { app, envFile } = fixture(t);
  const env = { PI_REMOTE_ENV_FILE: envFile };
  assert.equal(loopback(app, env), "http://127.0.0.1:7002");
  write(path.join(app, "relay/config.json"), JSON.stringify({ viewerPort: 8100 }));
  assert.equal(loopback(app, env), "http://127.0.0.1:8100");
  write(path.join(app, "relay/config.json"), "\uFEFF" + JSON.stringify({ viewerPort: 8100 }));
  assert.equal(loopback(app, env), "http://127.0.0.1:8100");
  write(envFile, "UNRELATED='never run a command'\nPI_REMOTE_VIEWER_PORT=7101\nPI_REMOTE_VIEWER_PORT='7102'\n");
  assert.equal(loopback(app, env), "http://127.0.0.1:7102");
  assert.equal(loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "7103" }), "http://127.0.0.1:7103");
  assert.throws(() => loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "70000" }), /Invalid viewer port/);
  write(envFile, "\uFEFFPI_REMOTE_VIEWER_PORT=7109\n");
  assert.equal(loopback(app, env), "http://127.0.0.1:7109");
  write(envFile, "PI_REMOTE_VIEWER_PORT=7110\nPI_REMOTE_VIEWER_PORT=invalid\n");
  assert.throws(() => loopback(app, env), /Invalid viewer port/);
  // An explicit port should not require access to the relay's credentials.
  fs.chmodSync(envFile, 0o000);
  assert.equal(loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "7104" }), "http://127.0.0.1:7104");
  fs.chmodSync(envFile, 0o600);
  fs.unlinkSync(envFile);
  fs.mkdirSync(envFile);
  assert.equal(loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "7105" }), "http://127.0.0.1:7105");
  assert.throws(() => loopback(app, env), /Missing or linked/);
});

test("web deployment diagnostics omit private configuration and malformed response bodies", async t => {
  const { app, envFile } = fixture(t);
  const marker = "private-content";
  write(path.join(app, "relay/config.json"), marker);
  assert.throws(() => loopback(app, { PI_REMOTE_ENV_FILE: envFile }), /Invalid relay configuration/);
  const local = createServer((_req, res) => res.end(marker));
  local.listen(0, "127.0.0.1");
  await once(local, "listening");
  t.after(() => local.close());
  const samples = ["index.html", "verify.html", "verify.js", "favicon.svg", "a.png", "b.png"]
    .map(name => ({ name, size: 1, hash: "a".repeat(64) }));
  await assert.rejects(verify("http://127.0.0.1:" + local.address().port, samples),
    error => /health response/.test(error.message) && !error.message.includes(marker));
});

function prepareClient(box) {
  const { app, bin, rootDir, envFile } = box;
  const source = path.resolve(__dirname, "../deploy");
  for (const name of ["deploy-web.sh", "deploy-web.ps1", "lib/web-deploy-host.cjs", "lib/web-deploy.cjs"]) {
    write(path.join(rootDir, "deploy", name), fs.readFileSync(path.join(source, name)));
  }
  write(path.join(rootDir, "deploy", "known_hosts"), "fixture only");
  write(path.join(rootDir, "deploy", "verify.html"), "live verification");
  write(path.join(rootDir, "deploy", "verify.js"), "/* verifier */");
  // Tiny build tools exercise the actual argument handling, generated
  // inventory, tar, transport, deployment and HTTP content verification.
  write(path.join(rootDir, "ui/node_modules/typescript/bin/tsc"), "if(process.argv[2]!=='-b') process.exit(2);");
  write(path.join(rootDir, "ui/node_modules/vite/bin/vite.js"), `
    const fs = require("node:fs"), path = require("node:path");
    ${write}
    ${build}
    const dest = process.argv[process.argv.indexOf("--outDir") + 1];
    build(path.dirname(dest), "654321");
    fs.unlinkSync(path.join(dest, "verify.html"));
  `);
  write(path.join(bin, "ssh"), `#!/bin/sh
set -eu
test "$1" = -T
test "$3" = StrictHostKeyChecking=yes
test "$5" = UserKnownHostsFile=./known_hosts
test "$(cat ./known_hosts)" = "fixture only"
test "$6" = private-relay
test "$#" = 7
printf 'local transport\\n' >> ../calls
exec /bin/sh -c "$7"
`);
  fs.chmodSync(path.join(bin, "ssh"), 0o755);
  return async (args, ps = false, env = {}) => {
    const script = path.join(rootDir, "deploy", "deploy-web." + (ps ? "ps1" : "sh"));
    const command = ps ? ["pwsh", "-NoProfile", "-NonInteractive", "-File"] : ["/bin/bash"];
    return promisify(execFile)(command[0], [...command.slice(1), script, ...args], {
      cwd: rootDir, timeout: 30000,
      env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, PI_REMOTE_APP_DIR: app,
        PI_REMOTE_ENV_FILE: envFile, PI_REMOTE_VIEWER_PORT: "", PI_REMOTE_SERVICE_NODE: process.execPath, ...env },
    });
  };
}

test("private viewer deployment serves old lazy chunks, checks actual HTTP bytes and rolls back under one lock", linux, async t => {
  const box = fixture(t);
  const { app, rootDir, envFile, checkData, read } = box;
  build(app);
  const obsolete = path.join(app, "web/assets/old-000001.js");
  write(obsolete, "obsolete");
  fs.utimesSync(obsolete, 1, 1);
  const run = prepareClient(box);
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const lab = await openDataRelay({ webRoot: path.join(app, "web") });
  t.after(lab.close);
  const server = ["--server", "private-relay"];
  const port = lab.relay.viewerPort;
  const base = "http://127.0.0.1:" + port;
  write(envFile, "PI_REMOTE_VIEWER_PORT=" + port + "\n");
  const local = await run(["--plan"]);
  assert.match(local.stdout, /No connection/);
  assert.equal(fs.existsSync(path.join(rootDir, "calls")), false);
  const installed = await run(server);
  assert.match(installed.stdout, /OK install/);
  assert.equal(read("web/verify.html"), "live verification");
  assert.equal(read("web.prev/verify.html"), "Check 123456");
  assert.equal(read("web-legacy-backup/verify.html"), "Check 123456");
  assert.equal(fs.existsSync(obsolete), false);
  for (const asset of ["lazy-123456.js", "lazy-654321.js"]) {
    assert.equal(await (await fetch(base + "/assets/" + asset)).text(), asset);
    assert.equal(fs.statSync(path.join(app, "web/assets", asset)).mode & 0o777, 0o644);
  }
  assert.equal(fs.statSync(path.join(app, "web")).mode & 0o777, 0o755);
  assert.equal((await run([...server, "--rollback"])).stdout.includes("OK rollback"), true);
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(read("web.prev/verify.html"), "live verification");

  const stale = createServer((req, res) => {
    res.writeHead(200);
    res.end(req.url === "/healthz" ? '{"ok":true,"proto":5}' : "<html>stale site</html>");
  });
  stale.listen(0, "127.0.0.1");
  await once(stale, "listening");
  t.after(() => stale.close());
  const wrong = "http://127.0.0.1:" + stale.address().port;
  await assert.rejects(run([...server, "--viewer-base", wrong]), error => {
    assert.match(error.stdout, /original viewer was restored/);
    return true;
  });
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(read("web.prev/verify.html"), "live verification");
  // An explicit address is checked by the deployment client. The automatic
  // remote listener would have returned the stale site at this point.
  const custom = await run([...server, "--viewer-base", base], false, { PI_REMOTE_VIEWER_PORT: String(stale.address().port) });
  assert.match(custom.stdout, /OK install/);
  assert.equal(read("web/verify.html"), "live verification");
  assert.equal(fs.readdirSync(app).some(name => name.startsWith(".web-")), false);
  checkData();
});

test("PowerShell sends the same checked web release to an SSH alias and supports rollback", {
  skip: linux.skip || spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status !== 0,
}, async t => {
  const box = fixture(t);
  build(box.app);
  const run = prepareClient(box);
  const { openDataRelay } = await import("./helpers/data-relay.mjs");
  const lab = await openDataRelay({ webRoot: path.join(box.app, "web") });
  t.after(lab.close);
  write(box.envFile, "PI_REMOTE_VIEWER_PORT=" + lab.relay.viewerPort);
  await assert.rejects(run(["-Server", "private-relay", "-ViewerBase", "https://viewer.invalid/#t=forbidden"], true));
  assert.equal(fs.existsSync(path.join(box.rootDir, "calls")), false);
  await run(["-Server", "private-relay"], true);
  assert.equal(box.read("web/verify.html"), "live verification");
  await run(["-Server", "private-relay", "-Rollback"], true);
  assert.equal(box.read("web/verify.html"), "Check 123456");
  box.checkData();
});

test("an interrupted activation restores the original site on a fresh process, with or without exchange support", linux, async t => {
  for (const fallback of [false, true]) {
    const box = fixture(t);
    const { app, home, rootDir, bin, read, checkData } = box;
    build(app);
    build(rootDir, "654321");
    const staging = home();
    write(path.join(staging, "web.tar.gz"), pack(rootDir).archive);
    if (fallback) {
      write(path.join(bin, "mv"), "#!/bin/sh\nexit 1\n");
      fs.chmodSync(path.join(bin, "mv"), 0o755);
    }
    const stop = spawnSync(process.execPath, ["-e", `
      const {publish}=require(process.argv[1]);
      publish(process.argv[2],process.argv[3],"install",async () => {
        process.kill(process.pid,"SIGKILL");
      }).catch(error => { console.error(error.message); process.exitCode=1; });
    `, installer, app, staging], { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH }, encoding: "utf8" });
    assert.equal(stop.signal, "SIGKILL", stop.stderr);
    assert.equal(read("web/verify.html"), "Check 654321");
    assert.equal(fs.existsSync(path.join(app, ".web-pending/operation.json")), true);
    const retry = home();
    await publish(app, retry, "recover", assert.fail);
    assert.equal(read("web/verify.html"), "Check 123456");
    assert.equal(recover(app, retry), false);
    assert.equal(fs.existsSync(path.join(app, "web.prev")), false);
    checkData();
  }
});

test("recovery refuses an operator's newer web directory and never promotes arbitrary private files", linux, async t => {
  const box = fixture(t);
  const { app, home, rootDir, read, checkData } = box;
  build(app);
  build(rootDir, "654321");
  const staging = home();
  write(path.join(staging, "web.tar.gz"), pack(rootDir).archive);
  await assert.rejects(publish(app, staging, "install", async () => {
    fs.renameSync(path.join(app, "web"), path.join(app, "inspected"));
    build(app, "777777");
    throw new Error("swap by operator");
  }), /changed outside this update/);
  assert.equal(read("web/verify.html"), "Check 777777");
  assert.throws(() => recover(app, home()), /changed outside this update/);
  write(path.join(rootDir, "web/.env"), "private");
  assert.throws(() => pack(rootDir), /Unexpected/);
  fs.unlinkSync(path.join(rootDir, "web/.env"));
  fs.symlinkSync(path.join(app, "data/accounts"), path.join(rootDir, "web/assets/external"));
  assert.throws(() => inventory(path.join(rootDir, "web")), /Linked/);
  checkData();
});

test("first-install verification failure leaves no web target, and a damaged archive never replaces a working site", linux, async t => {
  const box = fixture(t);
  const { app, home, rootDir, read, checkData } = box;
  build(rootDir);
  const staging = home();
  const bundle = pack(rootDir);
  write(path.join(staging, "web.tar.gz"), bundle.archive);
  await assert.rejects(publish(app, staging, "install", async () => { throw new Error("failed verification"); }), /failed verification/);
  assert.equal(fs.existsSync(path.join(app, "web")), false);
  build(app, "234567");
  const bad = home();
  write(path.join(bad, "web.tar.gz"), bundle.archive.subarray(0, 25));
  await assert.rejects(publish(app, bad, "install", assert.fail), /extract/);
  assert.equal(read("web/verify.html"), "Check 234567");
  assert.equal(fs.existsSync(path.join(app, "web.prev")), false);
  assert.equal(fs.existsSync(path.join(app, ".web-pending")), false);
  checkData();
});

test("checksum errors, lost confirmation and the relay deployment lock all protect the live tree", linux, t => {
  const box = fixture(t);
  const { app, rootDir, read, checkData } = box;
  build(rootDir, "555555");
  build(app);
  const { archive } = pack(rootDir);
  const runner = fs.readFileSync(installer);
  const action = bootstrap("install", "external", runner, archive);
  const run = (data, locked = false) => spawnSync(locked ? "flock" : "/bin/sh", [
    ...(locked ? ["-n", app, "/bin/sh"] : []), "-c", action,
  ], { input: Buffer.concat([runner, data]), encoding: "utf8", timeout: 10000,
    env: { ...process.env, PI_REMOTE_APP_DIR: app, PI_REMOTE_SERVICE_NODE: process.execPath } });
  const damaged = run(archive.subarray(0, archive.length - 10));
  assert.notEqual(damaged.status, 0);
  assert.match(damaged.stderr, /Upload verification failed/);
  const locked = run(archive, true);
  assert.notEqual(locked.status, 0);
  assert.match(locked.stderr, /Another deployment/);
  const interrupted = run(archive);
  assert.notEqual(interrupted.status, 0);
  assert.match(interrupted.stdout, /original viewer was restored/);
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(fs.readdirSync(app).some(name => name.startsWith(".web-")), false);
  checkData();
});

// Exercise the SSH exit trap as well as the installer. In particular,
// moving an old tree into the temporary upload is equivalent to deleting it.
function localRelease(box, action = "install") {
  const runner = fs.readFileSync(installer);
  const archive = action === "install" ? pack(box.rootDir).archive : Buffer.alloc(0);
  return spawnSync("/bin/sh", ["-c", bootstrap(action, "external", runner, archive)], {
    input: Buffer.concat([runner, archive, Buffer.from("COMMIT\n")]), encoding: "utf8", timeout: 10000,
    env: { ...process.env, PI_REMOTE_APP_DIR: box.app, PI_REMOTE_SERVICE_NODE: process.execPath },
  });
}

test("web rotation keeps unknown and edited copies privately and retires only unchanged managed sites", linux, t => {
  const box = fixture(t);
  const { app, rootDir, read, checkData } = box;
  build(rootDir);
  const install = () => {
    const result = localRelease(box);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  const saved = () => fs.readdirSync(app).filter(name => name.startsWith("web-saved-"));
  install();
  const receipt = path.join(app, ".pi-remote-web.json");
  assert.equal(fs.statSync(receipt).mode & 0o777, 0o600);
  write(path.join(app, "web.prev/notes.txt"), "private note");
  const out = install();
  assert.equal(saved().length, 1);
  const first = saved()[0];
  assert.ok(out.includes(first));
  assert.equal(fs.statSync(path.join(app, first)).mode & 0o777, 0o700);
  assert.equal(read(first + "/earlier/notes.txt"), "private note");
  write(path.join(app, "web/personal.svg"), "local design");
  install();
  install();
  assert.equal(saved().length, 2);
  const second = saved().find(name => name !== first);
  assert.equal(read(second + "/earlier/personal.svg"), "local design");
  assert.equal(fs.existsSync(path.join(app, "web/personal.svg")), false);
  install();
  install();
  assert.equal(saved().length, 2, "clean rotations do not accumulate extra copies");
  assert.equal(JSON.parse(read(".pi-remote-web.json")).sites.length, 2);
  write(receipt, "operator file");
  assert.match(install(), /could not record/i);
  assert.equal(read(".pi-remote-web.json"), "operator file");
  assert.equal(saved().length, 3);
  checkData();
});

test("a protocol 5 relay cannot justify installing or rolling back to an incompatible viewer", linux, async t => {
  const { app, rootDir, home, read, checkData } = fixture(t);
  build(app);
  build(rootDir, "654321");
  const stamp = '<meta name="pi-relay-protocol" content="5">';
  const prior = path.join(app, "web.prev");
  fs.renameSync(path.join(rootDir, "web"), prior);
  const entry = path.join(prior, "index.html");
  const saved = read("web.prev/index.html");
  const current = read("web/index.html");
  for (const value of ["", stamp.replace('"5"', '"4"'), stamp + stamp, "<!-- " + stamp + " -->"]) {
    const html = saved.replace(stamp, value);
    fs.writeFileSync(entry, html);
    await assert.rejects(publish(app, home(), "rollback", assert.fail), /viewer.*protocol 5/i);
    assert.equal(read("web/index.html"), current);
    assert.equal(read("web.prev/index.html"), html);
    assert.equal(fs.existsSync(path.join(app, ".web-pending")), false);
    checkData();
  }
  fs.renameSync(prior, path.join(rootDir, "web"));
  assert.throws(() => pack(rootDir), /viewer.*protocol 5/i);
});

test("rollback declines a changed lazy chunk even if the previous site still has a valid entry", linux, t => {
  const box = fixture(t);
  const { app, rootDir, read, checkData } = box;
  build(rootDir);
  assert.equal(localRelease(box).status, 0);
  fs.rmSync(path.join(rootDir, "web"), { recursive: true });
  build(rootDir, "654321");
  assert.equal(localRelease(box).status, 0);
  const previous = path.join(app, "web.prev/assets/lazy-123456.js");
  const original = fs.readFileSync(previous);
  fs.writeFileSync(previous, "X".repeat(original.length));
  function rejectDamagedBuild() {
    const failed = localRelease(box, "rollback");
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /modified or damaged/);
    assert.equal(read("web/verify.html"), "Check 654321");
    assert.equal(read("web.prev/assets/lazy-123456.js"), "X".repeat(original.length));
  }
  rejectDamagedBuild();
  // Restoring the backup from a copy changes its directory identity.
  // The recorded build must still match before the site can go live.
  const prior = path.join(app, "web.prev");
  const saved = path.join(app, "saved");
  fs.renameSync(prior, saved);
  fs.cpSync(saved, prior, { recursive: true, preserveTimestamps: true });
  // Node 22 can create copied directories with a more restrictive mode.
  for (const name of ["", "assets"]) {
    fs.chmodSync(path.join(prior, name), fs.statSync(path.join(saved, name)).mode & 0o777);
  }
  rejectDamagedBuild();
  fs.unlinkSync(previous);
  fs.writeFileSync(previous, original, { mode: 0o644 });
  fs.chmodSync(previous, 0o644);
  const retry = localRelease(box, "rollback");
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(read("web.prev/verify.html"), "Check 654321");
  checkData();
});

test("an unreadable deployment receipt cannot silently turn a recorded rollback into a legacy rollback", linux, t => {
  const box = fixture(t);
  const { app, rootDir, read, checkData } = box;
  build(rootDir);
  assert.equal(localRelease(box).status, 0);
  fs.rmSync(path.join(rootDir, "web"), { recursive: true });
  build(rootDir, "654321");
  assert.equal(localRelease(box).status, 0);
  const receipt = path.join(app, ".pi-remote-web.json");
  const saved = fs.readFileSync(receipt);
  const partial = saved.subarray(0, saved.length - 1);
  const duplicate = JSON.parse(saved);
  duplicate.sites[1] = duplicate.sites[0];
  const empty = { ...JSON.parse(saved), sites: [] };
  for (const damaged of [partial, Buffer.from(JSON.stringify(duplicate)), Buffer.from(JSON.stringify(empty))]) {
    fs.writeFileSync(receipt, damaged);
    const result = localRelease(box, "rollback");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /receipt/i);
    assert.deepEqual(fs.readFileSync(receipt), damaged);
    assert.equal(read("web/verify.html"), "Check 654321");
    assert.equal(read("web.prev/verify.html"), "Check 123456");
  }
  fs.writeFileSync(receipt, saved);
  assert.equal(localRelease(box, "rollback").status, 0);
  assert.equal(read("web/verify.html"), "Check 123456");
  checkData();
});

test("a matching directory identity cannot confirm a build edited during live verification", linux, async t => {
  const { app, rootDir, home, read, checkData } = fixture(t);
  build(app);
  build(rootDir, "654321");
  const staging = home();
  write(path.join(staging, "web.tar.gz"), pack(rootDir).archive);
  const item = "assets/lazy-654321.js";
  await assert.rejects(publish(app, staging, "install", async () => {
    const file = path.join(app, "web", item);
    fs.writeFileSync(file, "X".repeat(fs.statSync(file).size));
  }), /changed during verification/);
  fs.rmSync(staging, { recursive: true });
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(fs.existsSync(path.join(app, ".web-pending")), false);
  const saved = fs.readdirSync(app).find(name => name.startsWith("web-saved-"));
  const copy = fs.readdirSync(path.join(app, saved)).find(name => ["candidate", "unverified", "before"].includes(name));
  assert.match(read(path.join(saved, copy, item)), /^X+$/);
  assert.equal(fs.statSync(path.join(app, saved)).mode & 0o777, 0o700);
  checkData();
});

test("restoring a failed publication preserves edits inside the unconfirmed site", linux, async t => {
  const { app, rootDir, home, read } = fixture(t);
  build(app);
  build(rootDir, "654321");
  const staging = home();
  write(path.join(staging, "web.tar.gz"), pack(rootDir).archive);
  await assert.rejects(publish(app, staging, "install", async () => {
    write(path.join(app, "web/notes.txt"), "private change");
    throw new Error("confirmation lost");
  }), /confirmation lost/);
  fs.rmSync(staging, { recursive: true });
  assert.equal(read("web/verify.html"), "Check 123456");
  const saved = fs.readdirSync(app).find(name => name.startsWith("web-saved-"));
  const copy = fs.readdirSync(path.join(app, saved)).find(name => ["candidate", "unverified", "before"].includes(name));
  assert.equal(read(path.join(saved, copy, "notes.txt")), "private change");
  assert.equal(fs.statSync(path.join(app, saved)).mode & 0o777, 0o700);
});

test("the build and the live check include workers referenced from lazy viewer chunks", linux, async t => {
  const { verify } = require("../deploy/lib/web-deploy-host.cjs");
  const { rootDir } = fixture(t);
  build(rootDir);
  const web = path.join(rootDir, "web");
  const worker = "assets/highlightWorker-DN1geEpf.js";
  const body = 'new Worker(new URL(`/' + worker + '`,``+import.meta.url),{type:`module`})';
  write(path.join(web, "assets/Another-735739.js"), "first lazy chunk");
  write(path.join(web, "assets/PiReply-654321.js"), body);
  assert.throws(() => pack(rootDir), /worker asset/);
  write(path.join(web, worker), "/* current worker */");
  const { samples } = pack(rootDir);
  assert.equal(samples.filter(item => item.name === worker).length, 1);
  assert.equal(samples.filter(item => item.name === "assets/PiReply-654321.js").length, 1);
  const server = createServer((req, res) => {
    if (req.url === "/healthz") return res.end('{"ok":true,"proto":5}');
    if (req.url === "/" + worker) return res.end("/* earlier worker */");
    res.end(fs.readFileSync(path.join(web, req.url === "/" ? "index.html" : req.url.slice(1))));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  await assert.rejects(verify("http://127.0.0.1:" + server.address().port, samples), /highlightWorker/);
});

test("rollback preserves asset age and reinstall skips damaged leftovers from an older site", linux, t => {
  const box = fixture(t);
  const { app, rootDir } = box;
  const release = action => {
    const result = localRelease(box, action);
    assert.equal(result.status, 0, result.stderr);
  };
  const asset = "web/assets/lazy-123456.js";
  build(rootDir);
  fs.utimesSync(path.join(rootDir, asset), 1, 1);
  release("install");
  fs.rmSync(path.join(rootDir, "web"), { recursive: true });
  build(rootDir, "654321");
  release("install");
  assert.equal(fs.existsSync(path.join(app, asset)), false);
  release("rollback");
  assert.equal(fs.statSync(path.join(app, asset)).mtimeMs, 1000);
  write(path.join(app, "web/assets/damaged-123456.js"), "");
  release("install");
  assert.equal(fs.existsSync(path.join(app, asset)), false);
  assert.equal(fs.existsSync(path.join(app, "web/assets/damaged-123456.js")), false);
  assert.equal(fs.statSync(path.join(app, "web.prev/assets/damaged-123456.js")).size, 0);
});

test("a read-only directory cannot strand the viewer during a failed rollback", {
  skip: linux.skip || process.getuid?.() === 0,
}, async t => {
  const box = fixture(t);
  const { app, rootDir, home, read, checkData } = box;
  build(app);
  build(rootDir, "555555");
  fs.renameSync(path.join(rootDir, "web"), path.join(app, "web.prev"));
  fs.chmodSync(app, 0o555);
  try {
    assert.notEqual(localRelease(box, "rollback").status, 0);
    assert.equal(read("web/verify.html"), "Check 123456");
    assert.equal(read("web.prev/verify.html"), "Check 555555");
  } finally { fs.chmodSync(app, 0o700); }
  let original;
  try {
    await assert.rejects(publish(app, home(), "rollback", async () => {
      const pending = path.join(app, ".web-pending");
      original = path.join(pending, fs.existsSync(path.join(pending, "before")) ? "before" : "candidate");
      write(path.join(original, "manual-note"), "preserve");
      fs.chmodSync(original, 0o555);
      throw new Error("lost verification");
    }), { code: "EACCES" });
    assert.equal(read("web/verify.html"), "Check 555555", "the HTTP root remains available");
    assert.equal(fs.statSync(original).mode & 0o777, 0o555, "do not override local permissions");
    assert.ok(fs.existsSync(path.join(app, ".web-pending/operation.json")));
  } finally {
    if (original && fs.existsSync(original)) fs.chmodSync(original, 0o755);
  }
  await publish(app, home(), "recover", assert.fail);
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(read("web/manual-note"), "preserve");
  assert.equal(read("web.prev/verify.html"), "Check 555555");
  checkData();
});

test("without exchange support a full disk during restoration leaves a live viewer and a retryable journal", linux, async t => {
  const { app, rootDir, home, bin, read, checkData } = fixture(t);
  build(app);
  build(rootDir, "555555");
  fs.renameSync(path.join(rootDir, "web"), path.join(app, "web.prev"));
  write(path.join(bin, "mv"), "#!/bin/sh\nexit 1\n");
  fs.chmodSync(path.join(bin, "mv"), 0o755);
  const original = path.join(app, ".web-pending/before");
  const site = path.join(app, "web");
  const prior = process.env.PATH;
  const rename = fs.renameSync;
  process.env.PATH = bin + path.delimiter + prior;
  try {
    t.mock.method(fs, "renameSync", (from, to) => {
      if (from === original && to === site) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return rename(from, to);
    });
    await assert.rejects(publish(app, home(), "rollback", async () => {
      throw new Error("failed verification");
    }), { code: "ENOSPC" });
    assert.equal(read("web/verify.html"), "Check 555555");
    assert.equal(read(".web-pending/before/verify.html"), "Check 123456");
    assert.ok(fs.existsSync(path.join(app, ".web-pending/operation.json")));
    t.mock.restoreAll();
    await publish(app, home(), "recover", assert.fail);
  } finally {
    t.mock.restoreAll();
    process.env.PATH = prior;
  }
  assert.equal(read("web/verify.html"), "Check 123456");
  assert.equal(read("web.prev/verify.html"), "Check 555555");
  assert.equal(fs.existsSync(path.join(app, ".web-pending")), false);
  checkData();
});
