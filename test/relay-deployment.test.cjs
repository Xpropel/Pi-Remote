"use strict";
// Local-only transports exercise the real Bash/PowerShell launchers,
// archive, staging and recovery without a network login or system changes.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join, dirname, resolve } = require("node:path");
const { spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const root = resolve(__dirname, "..");
const manifest = fs.readFileSync(join(root, "deploy/relay-files.txt"), "utf8").trim().split(/\r?\n/);
const linux = process.platform === "linux";
const powershell = linux &&
  spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0;

function lab(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "relay transaction-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "app"), home = join(dir, "home"), bin = join(dir, "bin"), source = join(dir, "local");
  const unit = join(dir, "pi-remote.service");
  const calls = join(dir, "calls");
  const canary = randomUUID();
  const write = (file, text, mode = 0o600) => {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  const tool = (name, program) => write(join(bin, name), "#!/bin/bash\nset -eu\n" + program + "\n", 0o755);
  const read = file => fs.readFileSync(file, "utf8");
  for (const file of ["deploy/relay-files.txt", "deploy/pi-remote.service", "deploy/lib/relay-release.sh",
    "deploy/deploy-relay.ps1", "deploy/deploy-relay.sh", ...manifest.map(f => "relay/" + f)]) {
    write(join(source, file), fs.readFileSync(join(root, file)));
  }
  write(join(source, "relay/config.json"), canary);
  write(join(source, "relay/extra.js"), canary);
  write(join(source, ".env"), canary);
  write(join(source, "deploy/known_hosts"), "test fixture");
  fs.mkdirSync(home);
  fs.cpSync(join(root, "node_modules/ws"), join(app, "node_modules/ws"), { recursive: true });
  write(join(app, "package.json"), '{"type":"commonjs"}\n');
  write(join(app, "relay/server.js"), "previous");
  write(join(app, "relay/api/obsolete.js"), "previous");
  write(join(app, "relay/config.json"), JSON.stringify({ serverName: "existing" }));
  write(join(app, "data/accounts/sentinel"), "unrelated");
  write(join(app, "logs/sentinel"), "log");
  write(join(dir, "private.env"), "PI_REMOTE_LOCAL_TOKEN=" + canary + "\nPI_REMOTE_VIEWER_TOKEN=" + randomUUID() + "\n");
  write(unit, "[Service]\nDescription=previous\n");
  write(calls, "");
  tool("ssh", `
[ "$2" = StrictHostKeyChecking=yes ]
[ "$4" = UserKnownHostsFile=./known_hosts ]
[ "$(cat ./known_hosts)" = "test fixture" ]
while [ "$1" = -o ]; do shift 2; done
[ "$1" = relaybox ]
shift
printf 'ssh %s\\n' "$*" >>"$CALLS"
export HOME="$REMOTE_HOME"
exec bash -c "$*"`);
  tool("scp", `
[ "$3" = StrictHostKeyChecking=yes ]
[ "$5" = UserKnownHostsFile=./known_hosts ]
[ "$(cat ./known_hosts)" = "test fixture" ]
archive=\${@: -2:1}
dest=\${!#}
[ "\${dest%%:*}" = relaybox ]
echo scp >>"$CALLS"
if [ "$FAULT" = interrupted ]; then
  printf 'partial' >"$REMOTE_HOME/\${dest#*:}"
  exit 1
fi
cp "$archive" "$REMOTE_HOME/\${dest#*:}"
if [ "\${FAULT:-}" = upload ]; then printf bad >>"$REMOTE_HOME/\${dest#*:}"; fi`);
  tool("id", 'case "\${1:-}" in -u|-g) echo 1000;; *) echo pi-remote;; esac');
  tool("chown", 'exit 0');
  tool("cp", `
if [ "$FAULT" = unit-copy ] && [ "$1" = -p ] && [ "$2" = "$PI_REMOTE_UNIT_FILE" ]; then
  printf incomplete >"$3"
  exit 1
fi
if [ "$FAULT" = restore-copy ] && [ "$1" = -a ] && [ "$2" = relay.cur/. ]; then
  printf incomplete >"$3/partial"
  exit 1
fi
exec /bin/cp "$@"`);
  tool("install", `
if [ "$FAULT" = restore-unit ] && [ "\${3##*/}" = .previous-service ]; then
  printf incomplete >"$4"
  exit 1
fi
exec /usr/bin/install "$@"`);
  tool("sleep", 'exit 0');
  tool("systemctl", `
echo "systemctl $*" >>"$CALLS"
case "$1" in
  is-active) echo active ;;
  restart)
    if grep -qx previous "$PI_REMOTE_APP_DIR/relay/server.js"; then
      if [ "\${FAULT:-}" = rollback-restart ]; then exit 1
      elif [ "\${FAULT:-}" = rollback-verify ]; then printf '{"ok":false,"proto":4}' >"$HEALTH"
      else printf '{"ok":true,"proto":4}' >"$HEALTH"
      fi
    elif [ "\${FAULT:-}" = restart ] || [[ "$FAULT" = restore-* ]]; then exit 1
    elif [ "\${FAULT:-}" = verify ]; then printf '{"ok":true,"proto":4}' >"$HEALTH"
    else
      cd "$PI_REMOTE_APP_DIR"
      "$PI_REMOTE_SERVICE_NODE" "$PROBE"
    fi
    ;;
esac`);
  tool("curl", `
[ "\${!#}" = "http://127.0.0.1:\${EXPECTED_PORT:-7002}/healthz" ]
cat "$HEALTH"
case "$*" in *--write-out*) printf '\\n200' ;; esac`);
  // Exercise both actual listeners in the newly installed tree using
  // separate ephemeral data and ports, and save its real health reply.
  write(join(dir, "probe.cjs"), `
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const { writeFileSync } = require("node:fs");
const { startRelay } = require(join(process.cwd(), "relay/server.js"));
(async () => {
  const relay = await startRelay({ localPort: 0, viewerPort: 0, localHost: "127.0.0.1", viewerHost: "127.0.0.1",
    accountId: "admin", localToken: randomUUID(), viewerToken: randomUUID(), quiet: true, exitOnListenError: false,
    accountsDir: join(__dirname, "isolated/accounts"), dataDir: join(__dirname, "isolated/rooms") });
  try {
    const health = await fetch("http://127.0.0.1:" + relay.viewerPort + "/healthz");
    if (!health.ok || !relay.localPort) throw new Error("Staged service did not start");
    writeFileSync(process.env.HEALTH, await health.text());
  } finally { await relay.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });`);
  const run = (ps, opts = {}) => {
    const script = join(source, "deploy/deploy-relay." + (ps ? "ps1" : "sh"));
    const archives = () => fs.readdirSync(home).filter(x => x.endsWith(".tgz")).sort();
    const before = archives();
    const result = spawnSync(ps ? "pwsh" : "/bin/bash", ps ?
      ["-NoProfile", "-NonInteractive", "-File", script, "-Server", "relaybox", ...(opts.rollback ? ["-Rollback"] : [])] :
      [script, "--server", "relaybox", ...(opts.rollback ? ["--rollback"] : [])], {
      // Start outside the release, like a caller invoking an absolute
      // script path. PowerShell can otherwise scan a busy temp parent
      // both at startup and when restoring the caller's directory.
      cwd: __dirname, encoding: "utf8", timeout: 20000, env: {
        HOME: dir, TMPDIR: dir, PATH: bin + ":" + process.env.PATH, LANG: "C.UTF-8", REMOTE_HOME: home, CALLS: calls,
        POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off",
        PI_REMOTE_APP_DIR: app, PI_REMOTE_UNIT_FILE: unit, PI_REMOTE_ENV_FILE: join(dir, "private.env"),
        PI_REMOTE_DROPIN_FILE: join(dir, "no-dropin"), PI_REMOTE_SERVICE_NODE: process.execPath,
        EXPECTED_PORT: opts.port || "7002",
        HEALTH: join(dir, "health"), PROBE: join(dir, "probe.cjs"), FAULT: opts.fault || "",
      },
    });
    if (result.error) throw result.error;
    const output = result.stdout + result.stderr;
    assert.ok(!output.includes(canary), "service credentials or an unlisted source leaked into diagnostics");
    assert.equal(read(join(app, "data/accounts/sentinel")), "unrelated");
    assert.equal(read(join(app, "logs/sentinel")), "log");
    assert.deepEqual(archives(), before, output);
    assert.deepEqual(fs.readdirSync(dir).filter(x => /^pi-relay[.-]/.test(x)), [], "local staging files left behind");
    return { status: result.status, output };
  };
  function original() {
    assert.equal(read(join(app, "relay/server.js")), "previous");
    assert.equal(read(join(app, "relay/config.json")), JSON.stringify({ serverName: "existing" }));
    assert.equal(read(unit), "[Service]\nDescription=previous\n");
  }
  return { run, read, source, app, home, calls, unit, original };
}

test("the deployment manifest accounts for every executable source file and no local settings", () => {
  const check = spawnSync(process.execPath, ["scripts/relay-files.mjs", "--check"], { cwd: root, encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
  assert.ok(manifest.includes("api/contract.mjs") && manifest.includes("store/codec.js"));
  assert.ok(!manifest.includes("config.json"));
  assert.equal(new Set(manifest).size, manifest.length);
});

test("deploy and rollback preserve unrelated files and the privacy of recovery copies", { skip: !linux }, t => {
  const h = lab(t);
  const paths = [
    "saved-data/accounts/registrations.jsonl", "before-move/rooms/history.jsonl", "operator/sharing.json",
    "relay/recovery/schedules.json", "relay/user-data/cache.db", "logs.previous/trace.log", ".local/notes.sh",
  ];
  for (const file of paths) {
    const target = join(h.app, file);
    fs.mkdirSync(dirname(target), { mode: 0o700, recursive: true });
    fs.writeFileSync(target, "protected fixture", { mode: 0o600 });
  }
  for (const rollback of [false, true]) {
    const result = h.run(false, { rollback });
    assert.equal(result.status, 0, result.output);
    for (const file of paths) {
      const target = join(h.app, file);
      assert.equal(h.read(target), "protected fixture");
      assert.equal(fs.statSync(dirname(target)).mode & 0o777, 0o700, dirname(file));
      assert.equal(fs.statSync(target).mode & 0o777, 0o600, file);
    }
    if (!rollback) {
      for (const file of manifest) assert.equal(fs.statSync(join(h.app, "relay", file)).mode & 0o777, 0o644, file);
    }
  }
});

for (const ps of [false, true]) {
  const name = ps ? "PowerShell" : "Bash";
  test(name + " installs a clean runnable relay and recovers the prior unit and code", { skip: ps ? !powershell : !linux }, t => {
    const h = lab(t);
    fs.chmodSync(join(h.source, "relay/api/models.js"), 0o400);
    const port = ps ? "7210" : "7211";
    fs.appendFileSync(join(dirname(h.app), "private.env"), "PI_REMOTE_VIEWER_PORT=" + port + "\n");
    const r = h.run(ps, { port });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /OK checksum_and_runtime/);
    assert.match(r.output, /OK healthz_proto=5/);
    assert.match(r.output, /DONE/);
    assert.equal(h.read(h.calls).match(/^scp$/gm)?.length, 1);
    assert.equal(h.read(join(h.app, "relay/config.json")), JSON.stringify({ serverName: "existing" }));
    assert.equal(fs.statSync(join(h.app, "relay/config.json")).mode & 0o777, 0o640);
    assert.equal(fs.statSync(join(h.app, "relay.prev")).mode & 0o077, 0);
    for (const file of manifest) {
      assert.equal(h.read(join(h.app, "relay", file)), h.read(join(h.source, "relay", file)), file);
    }
    for (const file of ["extra.js", ".env", "api/obsolete.js"]) assert.equal(fs.existsSync(join(h.app, "relay", file)), false);
    const previous = h.run(ps, { rollback: true, port });
    assert.equal(previous.status, 0, previous.output);
    h.original();
  });

  test(name + " rejects empty or linked release sources before contacting the server", { skip: ps ? !powershell : !linux }, t => {
    const h = lab(t);
    const dir = join(h.source, "relay/api");
    const file = join(dir, "models.js");
    const original = h.read(file);
    const rejected = () => {
      const result = h.run(ps);
      assert.notEqual(result.status, 0);
      assert.equal(h.read(h.calls), "");
      h.original();
    };
    const list = join(h.source, "deploy/relay-files.txt");
    fs.writeFileSync(list, [manifest[0], ...manifest].join("\n") + "\n");
    rejected();
    fs.writeFileSync(list, manifest.join("\n") + "\n");
    fs.writeFileSync(file, "");
    rejected();
    fs.unlinkSync(file);
    fs.symlinkSync(join(h.source, "relay/extra.js"), file);
    rejected();
    fs.unlinkSync(file);
    fs.writeFileSync(file, original);
    fs.renameSync(dir, dir + "-copy");
    fs.symlinkSync(dir + "-copy", dir, "dir");
    rejected();
  });

  test(name + " removes only its own partial upload after a transfer failure", { skip: ps ? !powershell : !linux }, t => {
    const h = lab(t);
    const other = join(h.home, ".pi-remote-another123.tgz");
    fs.writeFileSync(other, "unrelated");
    const result = h.run(ps, { fault: "interrupted" });
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Upload failed/);
    assert.doesNotMatch(result.output, /DONE/);
    assert.doesNotMatch(h.read(h.calls), /-- install|systemctl/);
    assert.equal(h.read(other), "unrelated");
    h.original();
  });
}

test("upload cleanup refuses unrecognized names and linked files", { skip: !linux }, t => {
  const h = lab(t);
  const target = join(h.home, "operator");
  fs.writeFileSync(target, "unchanged");
  const name = ".pi-remote-abcd1234.tgz";
  fs.symlinkSync(target, join(h.home, name));
  for (const file of ["operator", "../operator", name]) {
    const result = spawnSync("/bin/bash", [join(h.source, "deploy/lib/relay-release.sh"), "discard", file], {
      env: { HOME: h.home, PATH: process.env.PATH, PI_REMOTE_APP_DIR: h.app }, encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid_package|unexpected_upload/);
  }
  assert.equal(h.read(target), "unchanged");
  assert.ok(fs.lstatSync(join(h.home, name)).isSymbolicLink());
});

test("incomplete, mispackaged and corrupted releases leave the current service untouched", { skip: !linux }, t => {
  const h = lab(t);
  const entry = join(h.source, "relay/api/models.js");
  const code = h.read(entry);
  const badUpload = h.run(false, { fault: "upload" });
  assert.notEqual(badUpload.status, 0);
  assert.match(badUpload.output, /checksum_mismatch/);
  h.original();
  fs.writeFileSync(entry, "throw Error('fixture cannot load')");
  const broken = h.run(false);
  assert.notEqual(broken.status, 0);
  assert.match(broken.output, /release_load_failed/);
  assert.ok(!broken.output.includes("fixture cannot load"));
  assert.ok(!h.read(h.calls).includes("systemctl"));
  h.original();
  fs.writeFileSync(h.calls, "");
  for (const bad of ["../.env", "api/nested.json", "/etc/config", "api/models.js", "-P.js"]) {
    const list = join(h.source, "deploy/relay-files.txt");
    fs.writeFileSync(list, [...manifest, bad].join("\n") + "\n");
    assert.notEqual(h.run(false).status, 0);
    assert.equal(h.read(h.calls), "");
    fs.writeFileSync(list, manifest.join("\n") + "\n");
  }
  fs.unlinkSync(entry);
  assert.notEqual(h.run(false).status, 0);
  assert.equal(h.read(h.calls), "");
  fs.writeFileSync(entry, code);
  h.original();
});

for (const fault of ["restart", "verify"]) {
  test("a " + fault + " failure restores code and systemd unit before returning failure", { skip: !linux }, t => {
    const h = lab(t);
    for (const ps of powershell ? [false, true] : [false]) {
      fs.writeFileSync(h.calls, "");
      const r = h.run(ps, { fault });
      assert.notEqual(r.status, 0, r.output);
      assert.match(r.output, /Automatically rolled back/);
      assert.doesNotMatch(r.output, /DONE/);
      assert.equal(h.read(h.calls).match(/^systemctl restart pi-remote.service$/gm)?.length, 2);
      assert.equal(fs.existsSync(join(h.app, "relay.cur")), false);
      assert.equal(fs.existsSync(join(h.app, "relay.prev")), false);
      assert.equal(fs.statSync(join(h.app, "relay.failed")).mode & 0o077, 0);
      h.original();
    }
  });
}

for (const unitSaved of [false, true]) {
  test("retrying an interrupted relay swap retains private settings and the original unit, saved " + unitSaved, { skip: !linux }, t => {
    const h = lab(t);
    const previous = join(h.app, "relay.cur");
    fs.renameSync(join(h.app, "relay"), previous);
    fs.chmodSync(previous, 0o700);
    if (unitSaved) {
      fs.copyFileSync(h.unit, join(previous, ".previous-service"));
      fs.writeFileSync(h.unit, "[Service]\nDescription=unconfirmed\n");
    }
    const updated = h.run(false);
    assert.equal(updated.status, 0, updated.output);
    assert.equal(h.read(join(h.app, "relay/config.json")), JSON.stringify({ serverName: "existing" }));
    assert.equal(fs.existsSync(join(h.app, "relay/.previous-service")), false);
    assert.equal(fs.existsSync(join(h.app, "relay/api/obsolete.js")), false);
    const rollback = h.run(false, { rollback: true });
    assert.equal(rollback.status, 0, rollback.output);
    h.original();
  });
}

for (const fault of ["restore-copy", "restore-unit"]) {
  test("a failed automatic recovery preserves its source and clears partial staging files: " + fault, { skip: !linux }, t => {
    const h = lab(t);
    const result = h.run(false, { fault });
    assert.notEqual(result.status, 0);
    assert.match(result.output, /Automatic rollback needs attention/);
    assert.doesNotMatch(result.output, /DONE/);
    assert.equal(h.read(join(h.app, "relay.cur/server.js")), "previous");
    assert.equal(h.read(join(h.app, "relay.cur/.previous-service")), "[Service]\nDescription=previous\n");
    assert.deepEqual(fs.readdirSync(h.app).filter(name => /^\.relay-(stage|restore)\./.test(name)), []);
    assert.deepEqual(fs.readdirSync(dirname(h.unit)).filter(name => name.startsWith("pi-remote.service.")), []);
    const retry = h.run(false, { rollback: true });
    assert.equal(retry.status, 0, retry.output);
    h.original();
  });
}

test("a partial unit backup cannot replace the last working service on rollback", { skip: !linux }, t => {
  const h = lab(t);
  const result = h.run(false, { fault: "unit-copy" });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.output, /DONE/);
  h.original();
});

test("recovery never follows a linked configuration from an interrupted relay swap", { skip: !linux }, t => {
  const h = lab(t);
  const previous = join(h.app, "relay.cur");
  fs.renameSync(join(h.app, "relay"), previous);
  fs.unlinkSync(join(previous, "config.json"));
  fs.symlinkSync(join(h.source, "relay/extra.js"), join(previous, "config.json"));
  const result = h.run(false);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /linked_configuration/);
  assert.doesNotMatch(h.read(h.calls), /scp|systemctl/);
  assert.equal(h.read(join(previous, "server.js")), "previous");
});

test("an incomplete recovery directory cannot displace the last working relay", { skip: !linux }, t => {
  const h = lab(t);
  const dir = join(h.app, "relay.cur");
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, "operator-note"), "keep");
  const result = h.run(false);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /no_recovery_copy/);
  assert.doesNotMatch(h.read(h.calls), /scp|systemctl/);
  assert.equal(h.read(join(dir, "operator-note")), "keep");
  h.original();
});

for (const fault of ["rollback-restart", "rollback-verify"]) {
  test("a failed manual rollback restores the running release and leaves the backup available: " + fault, { skip: !linux }, t => {
    const h = lab(t);
    assert.equal(h.run(false).status, 0);
    const entry = join(h.app, "relay/server.js");
    const active = h.read(entry), service = h.read(h.unit);
    const result = h.run(false, { rollback: true, fault });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.output, /DONE/);
    assert.equal(h.read(entry) === active, true, "a failed rollback must not strand the stopped code");
    assert.equal(h.read(h.unit), service);
    assert.equal(h.read(join(h.app, "relay.prev/server.js")), "previous");
    assert.equal(fs.existsSync(join(h.app, "relay.cur")), false);
    assert.equal(h.run(false, { rollback: true }).status, 0);
    h.original();
  });
}

for (const change of ["updated", "removed"]) {
  test("rolling back code preserves the operator's " + change + " relay configuration", { skip: !linux }, t => {
    const h = lab(t);
    assert.equal(h.run(false).status, 0);
    const config = join(h.app, "relay/config.json");
    const updated = JSON.stringify({ serverName: "new local settings" });
    if (change === "removed") fs.unlinkSync(config);
    else fs.writeFileSync(config, updated);
    const result = h.run(false, { rollback: true });
    assert.equal(result.status, 0, result.output);
    assert.equal(h.read(join(h.app, "relay/server.js")), "previous");
    assert.equal(h.read(h.unit), "[Service]\nDescription=previous\n");
    if (change === "removed") assert.equal(fs.existsSync(config), false);
    else assert.equal(h.read(config), updated);
  });
}

test("concurrent installs cannot change a running deployment or rotate its rollback copy", { skip: !linux }, t => {
  const h = lab(t);
  const entry = join(h.source, "deploy/lib/relay-release.sh");
  const before = h.read(entry);
  // Hold the real directory lock around a second independent invocation.
  const lock = spawnSync("flock", [h.app, "bash", entry, "rollback"], {
    cwd: h.app, encoding: "utf8", env: { ...process.env, PI_REMOTE_APP_DIR: h.app,
      PI_REMOTE_UNIT_FILE: h.unit, PI_REMOTE_ENV_FILE: join(h.home, "none"), PI_REMOTE_DROPIN_FILE: join(h.home, "absent") },
  });
  assert.equal(lock.status, 1);
  assert.match(lock.stderr, /deploy_in_progress/);
  h.original();
  assert.equal(h.read(entry), before);
});

test("a continued systemd assignment never uploads a private setting", { skip: !linux }, t => {
  const h = lab(t);
  const file = join(h.source, "deploy/pi-remote.service");
  const clean = h.read(file);
  const marker = randomUUID();
  const line = "\\\n";
  for (const setting of ["ADMIN_TOKEN", "PERSIST_TRANSCRIPTS"]) {
    fs.writeFileSync(file, clean.replace("[Service]", '[Service]\nEnvironment=SAFE=1 ' + line + '  "PI_REMOTE_' + setting + '=' + marker + '"'));
    for (const ps of powershell ? [false, true] : [false]) {
      const result = h.run(ps);
      assert.notEqual(result.status, 0);
      assert.match(result.output, /Refusing to upload/);
      assert.ok(!result.output.includes(marker));
      assert.equal(h.read(h.calls), "");
    }
  }
});

test("a continued assignment in the installed unit blocks replacement before upload", { skip: !linux }, t => {
  const h = lab(t);
  const marker = randomUUID();
  const unit = '[Service]\nEnvironment=SAFE=1 \\\n  "PI_REMOTE_VIEWER_TOKEN=' + marker + '"\n';
  fs.writeFileSync(h.unit, unit);
  const result = h.run(false);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unit_contains_token/);
  assert.ok(!result.output.includes(marker));
  assert.doesNotMatch(h.read(h.calls), /^scp/m);
  assert.equal(h.read(h.unit), unit);
});

test("a server unit with embedded credentials is rejected before uploading", { skip: !linux }, t => {
  const h = lab(t);
  const bad = randomUUID();
  fs.writeFileSync(h.unit, "Environment=\"PI_REMOTE_ADMIN_TOKEN=" + bad + "\"\n");
  for (const ps of powershell ? [false, true] : [false]) {
    const r = h.run(ps);
    assert.notEqual(r.status, 0);
    assert.match(r.output, /unit_contains_token/);
    assert.ok(!r.output.includes(bad));
    assert.doesNotMatch(h.read(h.calls), /^scp/m);
  }
});
