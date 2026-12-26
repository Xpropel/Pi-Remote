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
const { publish, recover, inventory, loopback } = require("../deploy/lib/web-deploy-host.cjs");
const installer = require.resolve("../deploy/lib/web-deploy-host.cjs");
const linux = { skip: process.platform !== "linux" || spawnSync("flock", ["--version"]).status !== 0 };

function write(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o600 });
}
function build(root, revision = "123456") {
  const site = path.join(root, "web");
  write(path.join(site, "index.html"), `<script src="/assets/index-${revision}.js"></script><link href="/assets/index-${revision}.css">`);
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
  write(envFile, "UNRELATED='never run a command'\nPI_REMOTE_VIEWER_PORT=7101\nPI_REMOTE_VIEWER_PORT='7102'\n");
  assert.equal(loopback(app, env), "http://127.0.0.1:7102");
  assert.equal(loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "7103" }), "http://127.0.0.1:7103");
  assert.throws(() => loopback(app, { ...env, PI_REMOTE_VIEWER_PORT: "70000" }), /Invalid viewer port/);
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
