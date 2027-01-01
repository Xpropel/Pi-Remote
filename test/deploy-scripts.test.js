// Deploy scripts: Windows .ps1 and macOS/Linux .sh must execute verbatim-identical remote scripts on the server;
// placeholder arguments and unit files containing tokens must be rejected before connecting (proven with fake ssh/scp on PATH).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const DEPLOY = path.join(__dirname, "..", "deploy");
const read = (name) => fs.readFileSync(path.join(DEPLOY, name), "utf8").replace(/\r\n/g, "\n");

function relayBody(name) {
  const text = read("lib/relay-release.sh");
  const start = text.indexOf(name + "() (\n");
  assert.ok(start >= 0);
  const firstLine = text.indexOf("\n", start) + 1;
  const end = text.indexOf("\n)\n", firstLine);
  assert.ok(end > firstLine);
  return text.slice(firstLine, end);
}

function assertPs1Structure(name) {
  const src = read(name);
  assert.equal(src.includes("\r"), false, name + " must not contain CR");
  assert.equal(src.charCodeAt(0), 0xfeff, name + " requires UTF-8 BOM (for Windows PowerShell 5.1 UTF-8 decoding)");
  const stack = [];
  const pairs = { ")": "(", "]": "[", "}": "{" };
  let state = "code";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (state === "lineComment") {
      if (ch === "\n") state = "code";
      continue;
    }
    if (state === "blockComment") {
      if (ch === "#" && src[i + 1] === ">") {
        state = "code";
        i++;
      }
      continue;
    }
    if (state === "single") {
      if (ch === "'") {
        if (src[i + 1] === "'") i++;
        else state = "code";
      }
      continue;
    }
    if (state === "double") {
      if (ch === "`") i++;
      else if (ch === '"') state = "code";
      continue;
    }
    if (state === "hereSingle" || state === "hereDouble") {
      const close = state === "hereSingle" ? "'@" : '"@';
      if (ch === "\n" && src.startsWith(close, i + 1)) {
        state = "code";
        i += 2;
      }
      continue;
    }
    if (ch === "#") {
      state = "lineComment";
      continue;
    }
    if (ch === "<" && src[i + 1] === "#") {
      state = "blockComment";
      i++;
      continue;
    }
    if (ch === "'") {
      state = "single";
      continue;
    }
    if (ch === '"') {
      state = "double";
      continue;
    }
    if (ch === "@" && (src[i + 1] === "'" || src[i + 1] === '"')) {
      const quote = src[i + 1];
      assert.equal(src[i + 2], "\n", `${name}: here-string @${quote} must be followed immediately by a newline (offset ${i})`);
      state = quote === "'" ? "hereSingle" : "hereDouble";
      i += 2;
      continue;
    }
    if ("([{".includes(ch)) stack.push({ ch, at: i });
    else if (")]}".includes(ch)) {
      const open = stack.pop();
      assert.ok(open, `${name}: unmatched ${ch} (offset ${i})`);
      assert.equal(open.ch, pairs[ch], `${name}: ${ch} does not match ${open.ch} (offset ${i})`);
    }
  }
  assert.equal(state, "code", `${name}: unclosed ${state} at EOF`);
  assert.equal(stack.length, 0, `${name}: unclosed brackets ${stack.map((x) => x.ch).join("")}`);
}

const hasPwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8" }).status === 0;

test("both deploy entry points use one installer, the same runtime manifest and one checksummed archive", () => {
  for (const name of ["deploy-relay.sh", "deploy-relay.ps1"]) {
    const src = read(name);
    assert.match(src, /lib\/relay-release\.sh/);
    assert.match(src, /relay-files\.txt/);
    assert.match(src, /sha256/i);
    assert.match(src, /StrictHostKeyChecking=yes/);
    assert.doesNotMatch(src, /\.env\.example|md5sum|\/tmp\/pi-deploy-relay\.sh/);
  }
  const installer = read("lib/relay-release.sh");
  assert.match(installer, /flock -n/);
  assert.match(installer, /require\("\.\/catalogWorker\.js"\)/);
  const update = installer.slice(installer.indexOf("flock -n 9"));
  const rollback = installer.slice(installer.indexOf("restore_release() {"), installer.indexOf("finish() {"));
  assert.match(installer, /save_running_release\(\) \{\s+mv relay relay.cur\s+restore_on_failure=1\s+chmod 700 relay.cur\s+backup_unit\s+\}/);
  assert.ok(update.indexOf('check_release "$3"') >= 0 && update.indexOf("save_running_release") > update.indexOf('check_release "$3"'));
  assert.ok(rollback.indexOf('check_recovery_copy "$src"') >= 0 &&
    rollback.indexOf("save_running_release") > rollback.indexOf('check_recovery_copy "$src"') &&
    rollback.indexOf('install_unit "$candidate/.previous-service"') > rollback.indexOf("save_running_release"));
  assert.ok(installer.indexOf("verify_release 5") < installer.indexOf("mv relay.cur relay.prev"));
  assert.match(installer, /trap finish EXIT/);
  assert.match(installer, /restore_release/);
  assert.match(installer, /install_unit "\$candidate\/\.previous-service"/);
});

test("web deployment uses one shared client and one remote installer on both platforms", () => {
  for (const file of ["deploy-web.ps1", "deploy-web.sh"]) {
    assert.match(read(file), /lib\/web-deploy\.cjs/);
    assert.doesNotMatch(read(file), /pi-web-dist\.tar|web\.next|ssh -G|:7002/);
  }
  const body = read("lib/web-deploy.cjs");
  assert.match(body, /StrictHostKeyChecking=yes/);
  assert.match(body, /UserKnownHostsFile=/);
  assert.match(body, /web-deploy-host\.cjs/);
});

test("PowerShell deploy scripts: BOM, here-strings, balanced brackets/quotes (static check without pwsh)", () => {
  for (const name of ["deploy-relay.ps1", "deploy-web.ps1"]) assertPs1Structure(name);
});

test("PowerShell deploy scripts: validate syntax with ParseFile when pwsh is available", { skip: !hasPwsh }, () => {
  for (const name of ["deploy-relay.ps1", "deploy-web.ps1"]) {
    const file = path.join(DEPLOY, name).replace(/'/g, "''");
    const command =
      "$tokens = $null; $errors = $null; " +
      `[System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$tokens, [ref]$errors) | Out-Null; ` +
      "if ($errors.Count -gt 0) { $errors | ForEach-Object { Write-Error $_.Message }; exit 1 }";
    const r = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8" });
    assert.equal(r.status, 0, name + ": " + r.stdout + r.stderr);
  }
});

test("deployment requires a healthy JSON response matching the exact protocol", { skip: process.platform === "win32" }, t => {
  const dir = makeTemp(t, "pi-verify-");
  fs.mkdirSync(path.join(dir, "data/accounts"), { recursive: true });
  const bin = makeBin(dir, {
    curl: `#!/bin/sh
for arg; do url=$arg; done
printf '%s' "$url" > "$REQUEST_URL"
printf '%s' "$HEALTH"
case "$*" in *--write-out*) printf '\\n%s' "$HTTP_CODE" ;; esac
exit "$TRANSFER_STATUS"
`,
    sleep: "#!/bin/sh\nexit 0\n",
  });
  const request = path.join(dir, "request");
  const envFile = path.join(dir, "service.env");
  const run = (health, wanted = "5", overrides = {}) => runBody(relayBody("verify_release"), {
    ...process.env, PATH: bin + path.delimiter + process.env.PATH, HEALTH: health, REQUEST_URL: request,
    HTTP_CODE: "200", TRANSFER_STATUS: "0", PI_REMOTE_ENV_FILE: envFile, PI_REMOTE_VIEWER_PORT: "",
    app: dir, PI_REMOTE_SERVICE_NODE: process.execPath,
    ...overrides,
  }, [wanted]);
  const ok = run('{"proto":5, "ok": true}');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^HTTP_CODE=200$/m);
  assert.match(ok.stdout, /^OK healthz_proto=5$/m);
  for (const body of ["<html>old index</html>", '{"ok":false,"proto":5}', '{"ok":true,"proto":50}',
    '{"ok":true,"proto":4}', '{"ok":true,"proto":"5"}', '{"ok":true,"details":{"proto":5}}']) {
    const result = run(body);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /^FAIL healthz_proto_not_5$/m);
  }
  assert.equal(run('{"ok":true,"proto":4}', "").status, 0, "an explicit rollback checks the restored service");
  assert.notEqual(run("index", "").status, 0);
  const body = '{"ok":true,"proto":5}';
  for (const overrides of [{ HTTP_CODE: "302" }, { TRANSFER_STATUS: "18" }]) {
    const result = run(body, "5", overrides);
    assert.notEqual(result.status, 0, "only a complete HTTP 200 is a successful probe");
    assert.doesNotMatch(result.stdout, /HTTP_CODE=200/);
  }
  const config = path.join(dir, "relay/config.json");
  fs.mkdirSync(path.dirname(config));
  fs.writeFileSync(config, '\uFEFF{"viewerPort":7200}');
  const check = (port, overrides = {}) => {
    assert.equal(run(body, "5", overrides).status, 0);
    assert.equal(fs.readFileSync(request, "utf8"), "http://127.0.0.1:" + port + "/healthz");
  };
  check(7200);
  fs.writeFileSync(envFile, "PI_REMOTE_VIEWER_PORT=7201\nPI_REMOTE_VIEWER_PORT='7202'\n");
  check(7202);
  check(7203, { PI_REMOTE_VIEWER_PORT: "7203" });
  fs.unlinkSync(request);
  fs.writeFileSync(envFile, "PI_REMOTE_VIEWER_PORT=70000\n");
  assert.notEqual(run(body).status, 0);
  assert.equal(fs.existsSync(request), false);
  fs.unlinkSync(envFile);
  const privateValue = "sensitive-invalid-setting";
  fs.writeFileSync(config, privateValue);
  const invalid = run(body);
  assert.notEqual(invalid.status, 0);
  assert.ok(!(invalid.stdout + invalid.stderr).includes(privateValue));
  assert.equal(fs.existsSync(request), false);
  check(7204, { PI_REMOTE_VIEWER_PORT: "7204" });
});

const SH_SCRIPTS = ["lib/relay-release.sh", "start-pi.sh", "attach.sh", "sync-extension.sh", "deploy-relay.sh", "deploy-web.sh", "linux/push.sh", "darwin/supervise-attach.sh"];

test("shell scripts: LF, executable, bash 3.2 syntax passes", { skip: process.platform === "win32" }, () => {
  for (const name of SH_SCRIPTS) {
    const file = path.join(DEPLOY, name);
    assert.equal(fs.readFileSync(file, "utf8").includes("\r"), false, name + " must not contain CR");
    assert.ok(fs.statSync(file).mode & 0o111, name + " must have executable bit");
    const r = spawnSync("/bin/bash", ["-n", file], { encoding: "utf8" });
    assert.equal(r.status, 0, name + ": " + r.stderr);
  }
});

test("POSIX sh scripts: sh -n syntax passes", { skip: process.platform === "win32" }, () => {
  for (const name of ["attach.sh", "linux/device.sh", "darwin/device.sh", "darwin/supervise-attach.sh"]) {
    const r = spawnSync("/bin/sh", ["-n", path.join(DEPLOY, name)], { encoding: "utf8" });
    assert.equal(r.status, 0, name + ": " + r.stderr);
  }
});

/** Copy deploy/ + relay/ to a temp dir and prepend logging fake ssh / scp / npm / curl to PATH */
function sandbox(unitText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deploy-sh-"));
  fs.mkdirSync(path.join(root, "deploy"));
  fs.mkdirSync(path.join(root, "relay"));
  fs.mkdirSync(path.join(root, "bin"));
  for (const name of ["deploy-relay.sh", "deploy-web.sh", "verify.html"]) {
    fs.copyFileSync(path.join(DEPLOY, name), path.join(root, "deploy", name));
    fs.chmodSync(path.join(root, "deploy", name), 0o755);
  }
  fs.writeFileSync(path.join(root, "deploy", "pi-remote.service"), unitText ?? read("pi-remote.service"), "utf8");
  fs.writeFileSync(path.join(root, "deploy", "known_hosts"), "", "utf8");
  fs.mkdirSync(path.join(root, "deploy/lib"));
  for (const name of ["lib/relay-release.sh", "lib/web-deploy.cjs", "lib/web-deploy-host.cjs", "relay-files.txt"]) {
    fs.copyFileSync(path.join(DEPLOY, name), path.join(root, "deploy", name));
  }
  for (const f of read("relay-files.txt").trim().split("\n")) {
    fs.mkdirSync(path.dirname(path.join(root, "relay", f)), { recursive: true });
    fs.copyFileSync(path.join(DEPLOY, "..", "relay", f), path.join(root, "relay", f));
  }
  const calls = path.join(root, "calls.log");
  for (const tool of ["ssh", "scp", "npm", "curl"]) {
    fs.writeFileSync(path.join(root, "bin", tool), `#!/bin/sh\necho "${tool} $*" >> '${calls}'\nexit 1\n`, { mode: 0o755 });
  }
  const run = (script, args) => {
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", script), ...args], {
      env: { ...process.env, PATH: path.join(root, "bin") + path.delimiter + process.env.PATH },
      encoding: "utf8",
    });
    const log = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8") : "";
    return { ...r, calls: log };
  };
  return { root, run };
}

test("placeholder arguments: fail immediately without building or connecting", { skip: process.platform === "win32" }, (t) => {
  const box = sandbox();
  t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
  for (const [script, args] of [
    ["deploy-relay.sh", []],
    ["deploy-relay.sh", ["--server", "root@<your-server-ip>"]],
    ["deploy-relay.sh", ["--server", "root@<your-server-ip>", "--rollback"]],
    ["deploy-relay.sh", ["--server", "has space@host"]],
    ["deploy-web.sh", []],
    ["deploy-web.sh", ["--server", "root@1.2.3.4", "--viewer-base", "http://1.2.3.4:7002/?token=x"]],
  ]) {
    const r = box.run(script, args);
    assert.notEqual(r.status, 0, script + " " + args.join(" "));
    assert.equal(r.calls, "", "must not call ssh/scp/npm/curl: " + r.calls);
  }
});

test("unit file containing token or transcript persistence: rejected before upload without connecting", { skip: process.platform === "win32" }, (t) => {
  const base = read("pi-remote.service");
  for (const extra of [
    'Environment="PI_REMOTE_LOCAL_TOKEN=abc"',
    "Environment=PI_REMOTE_VIEWER_TOKEN=abc",
    "Environment=PI_REMOTE_PERSIST_TRANSCRIPTS=1",
  ]) {
    const box = sandbox(base.replace("[Install]", extra + "\n\n[Install]"));
    t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
    const r = box.run("deploy-relay.sh", ["--server", "root@1.2.3.4"]);
    assert.notEqual(r.status, 0, extra);
    assert.match(r.stderr, /Refusing to upload/, extra);
    assert.equal(r.calls, "", extra);
  }
  const ok = sandbox(base);
  t.after(() => fs.rmSync(ok.root, { recursive: true, force: true }));
  const r = ok.run("deploy-relay.sh", ["--server", "root@1.2.3.4"]);
  assert.match(r.calls, /^ssh /m, "clean unit proceeds to connect (fake ssh fails and script stops)");
  assert.notEqual(r.status, 0);
});

function makeTemp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeExec(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { encoding: "utf8", mode: 0o755 });
  fs.chmodSync(file, 0o755);
}

function makeBin(dir, scripts) {
  const bin = path.join(dir, "bin");
  for (const [name, text] of Object.entries(scripts)) writeExec(path.join(bin, name), text);
  return bin;
}

function runBody(body, env, args = []) {
  return spawnSync("/bin/bash", ["-c", body, "--", ...args], { env, encoding: "utf8" });
}

test("deploy-relay RESTART (same body in .sh and .ps1): no || true in permission normalization, fails non-zero without false OK", { skip: process.platform === "win32" }, (t) => {
  const body = relayBody("restart_release");
  assert.doesNotMatch(body, /\|\| true/, "permission/ownership normalization must not swallow failures with || true");
  for (const name of [
    "FAIL perms_env_mode",
    "FAIL perms_unit_mode",
    "FAIL perms_app_owner",
    "FAIL perms_package_owner",
    "FAIL perms_package_mode",
    "FAIL perms_data_owner",
    "FAIL perms_config_mode",
  ]) {
    assert.match(body, new RegExp(name), name);
  }
  const okAt = body.indexOf('echo "OK code_owned_by_root"');
  assert.ok(okAt > 0);
  assert.ok(body.lastIndexOf("FAIL perms_") < okAt, "OK must only appear after all permission checks");

  const dir = makeTemp(t, "pi-restart-");
  const app = path.join(dir, "app");
  fs.mkdirSync(path.join(app, "data", "accounts"), { recursive: true });
  fs.mkdirSync(path.join(app, "data", "rooms"), { recursive: true });
  fs.mkdirSync(path.join(app, "logs"), { recursive: true });
  fs.mkdirSync(path.join(app, "relay"), { recursive: true });
  fs.writeFileSync(path.join(app, "relay", "config.json"), '{"localToken":"x","viewerToken":"y"}\n');
  const envFile = path.join(dir, "pi-remote.env");
  fs.writeFileSync(envFile, "PI_REMOTE_LOCAL_TOKEN=x\nPI_REMOTE_VIEWER_TOKEN=y\n");
  fs.chmodSync(envFile, 0o644);
  const unit = path.join(dir, "pi-remote.service");
  fs.writeFileSync(unit, "[Unit]\nDescription=test\n");
  const bin = makeBin(dir, {
    chown: '#!/bin/sh\nif [ "${FAIL_CHOWN:-0}" = 1 ]; then echo "chown: simulated failure" >&2; exit 1; fi\nexit 0\n',
    useradd: "#!/bin/sh\nexit 0\n",
    "id": '#!/bin/sh\ncase "$1" in -u|-g) printf "1000\\n";; *) exit 1;; esac\n',
    stat: '#!/bin/sh\nif [ "$1" = "-c" ]; then printf "600\\n"; exit 0; fi\nexec /usr/bin/stat "$@"\n',
    systemctl: '#!/bin/sh\n[ "$1" = "is-active" ] && echo active\nexit 0\n',
    sleep: "#!/bin/sh\nexit 0\n",
    find: "#!/bin/sh\nexit 0\n",
  });
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    PI_REMOTE_APP_DIR: app,
    PI_REMOTE_ENV_FILE: envFile,
    PI_REMOTE_UNIT_FILE: unit,
    PI_REMOTE_DROPIN_FILE: path.join(dir, "no-dropin.conf"),
    FAIL_CHOWN: "0",
  };
  let r = runBody(body, env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK code_owned_by_root$/m);
  assert.equal((fs.statSync(envFile).mode & 0o777).toString(8), "600", "env file must be tightened to 600");
  assert.equal((fs.statSync(unit).mode & 0o777).toString(8), "644");

  r = runBody(body, { ...env, FAIL_CHOWN: "1" });
  assert.notEqual(r.status, 0, "chown failure must exit non-zero");
  assert.match(r.stdout, /^FAIL perms_app_owner /m, "must keep diagnostic output");
  assert.doesNotMatch(r.stdout, /OK code_owned_by_root/, "must not print false OK on failure");
  assert.doesNotMatch(r.stdout, /OK service_user/);
});

test("deploy-relay normalizes only staged code and leaves dependencies and other files untouched", { skip: process.platform === "win32" }, (t) => {
  const prepare = relayBody("prepare_code");
  const body = relayBody("restart_release");
  assert.match(prepare, /FAIL perms_tree_owner/);
  assert.match(prepare, /FAIL perms_norm_dir/);
  assert.match(prepare, /FAIL perms_norm_file/);
  assert.doesNotMatch(body, /find "\$app" /, "must never widen permissions across the installation");

  const mode = (p) => fs.statSync(p).mode & 0o777;
  const dir = makeTemp(t, "pi-restart-norm-");
  const app = path.join(dir, "app");
  fs.mkdirSync(path.join(app, "data", "accounts"), { recursive: true });
  fs.mkdirSync(path.join(app, "data", "rooms"), { recursive: true });
  fs.mkdirSync(path.join(app, "logs"), { recursive: true });
  fs.mkdirSync(path.join(app, "relay", "sub"), { recursive: true });
  fs.mkdirSync(path.join(app, "node_modules", "ws"), { recursive: true });
  fs.mkdirSync(path.join(app, "node_modules", ".bin"), { recursive: true });
  // Simulate a tree copied from a macOS working copy: files 600, dirs 700.
  const put = (rel, m) => {
    const p = path.join(app, rel);
    fs.writeFileSync(p, "x\n");
    fs.chmodSync(p, m);
    return p;
  };
  const serverJs = put(path.join("relay", "server.js"), 0o600);
  const subDir = path.join(app, "relay", "sub");
  const storeJs = put(path.join("relay", "sub", "store.js"), 0o600);
  fs.chmodSync(subDir, 0o700);
  const startSh = put("start.sh", 0o600);
  const toolBin = put("toolbin", 0o700);
  const pkgJson = put("package.json", 0o600);
  const nmFile = put(path.join("node_modules", "ws", "index.js"), 0o600);
  const nmShim = put(path.join("node_modules", ".bin", "shim"), 0o755);
  const dataFile = put(path.join("data", "rooms", "index.json"), 0o644);
  const cfg = path.join(app, "relay", "config.json");
  fs.writeFileSync(cfg, '{"localToken":"x","viewerToken":"y"}\n');
  fs.chmodSync(cfg, 0o600);
  const envFile = path.join(dir, "pi-remote.env");
  fs.writeFileSync(envFile, "PI_REMOTE_LOCAL_TOKEN=x\nPI_REMOTE_VIEWER_TOKEN=y\n");
  fs.chmodSync(envFile, 0o644);
  const unit = path.join(dir, "pi-remote.service");
  fs.writeFileSync(unit, "[Unit]\nDescription=test\n");
  // Fake only the account/service tools; find and chmod stay real so the
  // normalization itself is what gets measured.
  const bin = makeBin(dir, {
    chown: "#!/bin/sh\nexit 0\n",
    useradd: "#!/bin/sh\nexit 0\n",
    id: '#!/bin/sh\ncase "$1" in -u|-g) printf "1000\\n";; *) exit 1;; esac\n',
    stat: '#!/bin/sh\nif [ "$1" = "-c" ]; then printf "600\\n"; exit 0; fi\nexec /usr/bin/stat "$@"\n',
    systemctl: '#!/bin/sh\n[ "$1" = "is-active" ] && echo active\nexit 0\n',
    sleep: "#!/bin/sh\nexit 0\n",
  });
  const env = {
    ...process.env,
    PATH: bin + path.delimiter + process.env.PATH,
    PI_REMOTE_APP_DIR: app,
    PI_REMOTE_ENV_FILE: envFile,
    PI_REMOTE_UNIT_FILE: unit,
    PI_REMOTE_DROPIN_FILE: path.join(dir, "no-dropin.conf"),
  };
  // Run exactly the staged-code operation before adding private settings.
  fs.renameSync(cfg, path.join(dir, "private.json"));
  const staged = runBody(`prepare_code() (\n${prepare}\n)\nprepare_code "$1"`, env, [path.join(app, "relay")]);
  assert.equal(staged.status, 0, staged.stderr + staged.stdout);
  fs.renameSync(path.join(dir, "private.json"), cfg);
  const r = runBody(body, env);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^OK code_owned_by_root$/m);
  assert.equal(mode(serverJs), 0o644, "600 code file must become readable (644)");
  assert.equal(mode(storeJs), 0o644);
  assert.equal(mode(subDir), 0o755, "700 dir must become traversable (755)");
  assert.equal(mode(startSh), 0o600, "a private operator script must keep its original permissions");
  assert.equal(mode(toolBin), 0o700, "keep an unrelated executable private");
  assert.equal(mode(pkgJson), 0o640, "the service can read the runtime package manifest");
  assert.equal(mode(nmFile), 0o600, "node_modules is excluded: its files keep their modes");
  assert.equal(mode(nmShim), 0o755, "node_modules .bin shims keep their exec bits");
  assert.equal(mode(dataFile) & 0o077, 0, "data/ stays locked down (no group/other access)");
  assert.equal(mode(cfg), 0o640, "config.json is still re-tightened to 640 by its dedicated step");
  assert.equal(mode(envFile), 0o600, "env file still ends at 600");
});
