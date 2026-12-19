// Tests for the three macOS / Linux .sh wrappers. start-pi.sh: .env parsing aligned with start-pi.cmd and attach.cjs
// (quotes, spaces around keys, trimmed value edges, comments, BOM, CRLF, special characters); values are never shell-expanded;
// args are passed verbatim to pi; exit code is forwarded; works even when node is missing from PATH or the script is symlinked.
// attach.sh / sync-extension.sh: symlinks, locating node, and extension sync.
// Uses fake pi / fake node on PATH; runs via /bin/bash to cover macOS bundled bash 3.2.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const attach = require("../deploy/attach.cjs");

const SRC = path.join(__dirname, "..", "deploy", "start-pi.sh");
const KEYS = ["PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_LABEL", "PI_REMOTE_DEVICE_NAME", "PI_REMOTE_DEVICE_ID", "PI_SPACED", "PI_EQ", "PI_REMOTE_EMPTY", "PI_DOLLAR", "PI_SQ", "PI_LAST"];
const DEVICE_NAME_UTF8 = "\u6211\u7684\u7535\u8111";

const ENV_LINES = [
  "\uFEFF# comment line",
  "PI_REMOTE_RELAY=ws://127.0.0.1:7001",
  'PI_REMOTE_TOKEN="tok-123!"',
  "PI_REMOTE_LABEL = a&b|c>d!e ",
  `PI_REMOTE_DEVICE_NAME="${DEVICE_NAME_UTF8}"`,
  "PI_REMOTE_DEVICE_ID = dev-9 ",
  "PI_SPACED = a b c ",
  "PI_EQ=x=y",
  "PI_REMOTE_EMPTY=",
  "PI_DOLLAR=$HOME `id` $(id) ${PATH}",
  "PI_SQ=' single q '",
  "BAD KEY=1",
  "   # indented comment",
  "PI_LAST=no-newline",
];

function setup(lineEnd) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-"));
  fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.sh"));
  const out = path.join(root, "pi-seen.json");
  const fakePi = path.join(root, "bin", "pi");
  fs.writeFileSync(
    fakePi,
    [
      "#!/usr/bin/env node",
      `const keys = ${JSON.stringify(KEYS)};`,
      "const env = {}; for (const k of keys) env[k] = process.env[k] === undefined ? null : process.env[k];",
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ env, argv: process.argv.slice(2), cwd: process.cwd() }), 'utf8');`,
      "process.exit(3);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  fs.writeFileSync(path.join(root, ".env"), ENV_LINES.join(lineEnd), "utf8");
  return { root, out };
}

function run(lineEnd) {
  const { root, out } = setup(lineEnd);
  fs.mkdirSync(path.join(root, "work dir"));
  const work = fs.realpathSync(path.join(root, "work dir"));
  try {
    const env = { ...process.env, PATH: path.join(root, "bin") + path.delimiter + process.env.PATH };
    for (const k of Object.keys(env)) if (/^PI_REMOTE_|^PI_SPACED$|^PI_EQ$|^PI_DOLLAR$|^PI_SQ$|^PI_LAST$/.test(k)) delete env[k];
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", "start-pi.sh"), "--flag", "fix it!", "x", "p&q", "$HOME"], { cwd: work, env, encoding: "utf8" });
    const seen = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
    return { r, seen, work };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const [name, lineEnd] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`start-pi.sh (.env with ${name}): unquotes/trims, never expands values, skips empty values, preserves args and exit code`, { skip: process.platform === "win32" && "start-pi.sh only runs on macOS / Linux" }, () => {
    const { r, seen, work } = run(lineEnd);
    assert.ok(seen, "fake pi must be invoked\n" + r.stdout + r.stderr);
    assert.equal(r.stderr.trim(), "", "stderr must be clean\n" + r.stderr);
    assert.equal(seen.env.PI_REMOTE_RELAY, "ws://127.0.0.1:7001");
    assert.equal(seen.env.PI_REMOTE_TOKEN, "tok-123!", "quotes stripped, ! preserved");
    assert.equal(seen.env.PI_REMOTE_LABEL, "a&b|c>d!e", "trailing space trimmed from key, edges trimmed from value, & | > ! neither executed nor dropped");
    assert.equal(seen.env.PI_REMOTE_DEVICE_NAME, DEVICE_NAME_UTF8, "UTF-8 CJK value passed through verbatim");
    assert.equal(seen.env.PI_REMOTE_DEVICE_ID, "dev-9", "spaces on both sides still parse");
    assert.equal(seen.env.PI_SPACED, "a b c", "internal spaces in value preserved");
    assert.equal(seen.env.PI_EQ, "x=y", "= inside value preserved");
    assert.equal(seen.env.PI_REMOTE_EMPTY, null, "empty key in .env is not set");
    assert.equal(seen.env.PI_DOLLAR, "$HOME `id` $(id) ${PATH}", "value is never expanded or executed by the shell");
    assert.equal(seen.env.PI_SQ, "single q", "a single pair of single quotes is stripped");
    assert.equal(seen.env.PI_LAST, "no-newline", "last line without trailing newline is still read");
    assert.deepEqual(seen.argv, ["--flag", "fix it!", "x", "p&q", "$HOME"], "args forwarded verbatim to pi");
    assert.equal(seen.cwd, work, "pi starts in the caller's cwd");
    assert.match(r.stdout, /relay=ws:\/\/127\.0\.0\.1:7001/);
    assert.equal(r.status, 3, "pi exit code is forwarded");
  });
}

test("start-pi.sh and attach.cjs parse the same .env identically", { skip: process.platform === "win32" }, () => {
  const { r, seen } = run("\r\n");
  assert.ok(seen, r.stderr);
  const parsed = attach.parseEnv(ENV_LINES.join("\n"));
  for (const key of KEYS) {
    const want = parsed[key] === undefined || parsed[key] === "" ? null : parsed[key];
    assert.equal(seen.env[key], want, key);
  }
});

test("start-pi.sh uses LF endings and is executable; exits 127 when PI_REMOTE_PI_BIN points to a missing file", { skip: process.platform === "win32" }, () => {
  const text = fs.readFileSync(SRC, "utf8");
  assert.equal(text.includes("\r"), false, "CRLF causes bash to report $'\\r': command not found");
  assert.ok(fs.statSync(SRC).mode & 0o111, "must have executable bit");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-nopi-"));
  try {
    fs.mkdirSync(path.join(root, "deploy"));
    fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.sh"));
    fs.writeFileSync(path.join(root, ".env"), `PI_REMOTE_PI_BIN=${path.join(root, "no-such-pi")}\n`, "utf8");
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", "start-pi.sh")], {
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(r.status, 127);
    assert.match(r.stderr, /pi not found/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Fake node: records received PATH and args. pi uses #!/usr/bin/env node, matching npm / Homebrew installs. */
function fakeNodePair(dir, out) {
  fs.mkdirSync(dir, { recursive: true });
  const node = path.join(dir, "node");
  fs.writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' "$PATH" "$@" > ${JSON.stringify(out)}\nexit 5\n`, { mode: 0o755 });
  const pi = path.join(dir, "pi");
  fs.writeFileSync(pi, "#!/usr/bin/env node\n", { mode: 0o755 });
  return { node, pi };
}

test("start-pi.sh: starts pi even when node is missing from PATH (tmux / launchd) by prepending pi's dir", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-node-")));
  try {
    fs.mkdirSync(path.join(root, "deploy"));
    fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.sh"));
    const out = path.join(root, "node-seen.txt");
    const { pi } = fakeNodePair(path.join(root, "brew bin"), out);
    fs.writeFileSync(path.join(root, ".env"), `PI_REMOTE_PI_BIN=${pi}\n`, "utf8");
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", "start-pi.sh"), "--version"], {
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(r.status, 5, "exit code comes from the node sibling next to pi\n" + r.stderr);
    const [seenPath, script, arg] = fs.readFileSync(out, "utf8").split("\n");
    assert.equal(seenPath, `${path.join(root, "brew bin")}:/usr/bin:/bin`);
    assert.deepEqual([script, arg], [pi, "--version"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("start-pi.sh: reads PI_REMOTE_PI_ENV_FILE instead of mixing in repo root .env (F2)", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-alt-")));
  try {
    fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
    fs.mkdirSync(path.join(root, "bin"), { recursive: true });
    fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.sh"));
    const out = path.join(root, "pi-seen.json");
    fs.writeFileSync(
      path.join(root, "bin", "pi"),
      [
        "#!/usr/bin/env node",
        "const env = {}; for (const k of ['PI_REMOTE_RELAY', 'PI_REMOTE_DEVICE_ID']) env[k] = process.env[k] === undefined ? null : process.env[k];",
        `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(env), 'utf8');`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    // Root .env belongs to another device; the --env file is the live one.
    fs.writeFileSync(path.join(root, ".env"), "PI_REMOTE_RELAY=ws://127.0.0.1:7001\nPI_REMOTE_DEVICE_ID=dev-root\n", "utf8");
    const alt = path.join(root, "kit-b", ".env");
    fs.mkdirSync(path.dirname(alt), { recursive: true });
    fs.writeFileSync(alt, "PI_REMOTE_RELAY=ws://127.0.0.1:7111\nPI_REMOTE_DEVICE_ID=dev-b\n", "utf8");
    const env = { HOME: root, PATH: path.join(root, "bin") + path.delimiter + process.env.PATH, PI_REMOTE_PI_ENV_FILE: alt };
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", "start-pi.sh")], { cwd: root, env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const seen = JSON.parse(fs.readFileSync(out, "utf8"));
    assert.equal(seen.PI_REMOTE_RELAY, "ws://127.0.0.1:7111");
    assert.equal(seen.PI_REMOTE_DEVICE_ID, "dev-b");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("start-pi.sh finds its own .env when invoked via a symlink", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-link-")));
  try {
    fs.mkdirSync(path.join(root, "repo", "deploy"), { recursive: true });
    fs.copyFileSync(SRC, path.join(root, "repo", "deploy", "start-pi.sh"));
    const out = path.join(root, "node-seen.txt");
    const { pi } = fakeNodePair(path.join(root, "bin"), out);
    fs.writeFileSync(path.join(root, "repo", ".env"), `PI_REMOTE_PI_BIN=${pi}\nPI_REMOTE_RELAY=ws://linked:7001\n`, "utf8");
    fs.mkdirSync(path.join(root, "home", "bin"), { recursive: true });
    fs.symlinkSync("../../repo/deploy/start-pi.sh", path.join(root, "home", "bin", "pi-remote"));
    const r = spawnSync("/bin/bash", [path.join(root, "home", "bin", "pi-remote")], { cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
    assert.equal(r.status, 5, r.stderr);
    assert.match(r.stdout, /relay=ws:\/\/linked:7001/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("start-pi.sh: with PI_REMOTE_EXIT_FILE set, writes exit code for normal exit, missing pi, and signal termination", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-exit-")));
  const deploy = path.join(root, "deploy");
  const exitFile = path.join(root, "agent", "pi-remote-exit", "s.code");
  const run = (extraEnv = {}) =>
    spawnSync("/bin/bash", [path.join(deploy, "start-pi.sh")], {
      cwd: root,
      env: { HOME: root, PATH: "/usr/bin:/bin", PI_REMOTE_EXIT_FILE: exitFile, ...extraEnv },
      encoding: "utf8",
    });
  try {
    fs.mkdirSync(deploy, { recursive: true });
    fs.copyFileSync(SRC, path.join(deploy, "start-pi.sh"));
    const pi = path.join(root, "bin", "pi");
    fs.mkdirSync(path.dirname(pi), { recursive: true });
    fs.writeFileSync(pi, "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, ".env"), `PI_REMOTE_PI_BIN=${pi}\n`, "utf8");

    let r = run();
    assert.equal(r.status, 42, r.stderr);
    assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "42", "normal exit code persisted");

    fs.writeFileSync(path.join(root, ".env"), `PI_REMOTE_PI_BIN=${path.join(root, "no-such-pi")}\n`, "utf8");
    fs.rmSync(exitFile);
    r = run();
    assert.equal(r.status, 127);
    assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "127", "missing pi exit code persisted");

    fs.writeFileSync(pi, "#!/bin/bash\nkill -TERM $$\n", { mode: 0o755 });
    fs.writeFileSync(path.join(root, ".env"), `PI_REMOTE_PI_BIN=${pi}\n`, "utf8");
    fs.rmSync(exitFile);
    r = run();
    assert.equal(r.status, 143, "shell status when pi exits on SIGTERM");
    assert.equal(fs.readFileSync(exitFile, "utf8").trim(), "143", "signal exit code persisted");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("start-pi.sh: picks latest ~/.nvm/versions/node/*/bin by semver when pi is absent from PATH", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-startsh-nvm-")));
  const home = path.join(root, "home");
  const out = path.join(root, "nvm-seen.txt");
  try {
    fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
    fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.sh"));
    const mk = (version, label) => {
      const dir = path.join(home, ".nvm", "versions", "node", version, "bin");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "pi"), `#!/bin/sh\nprintf '%s\\n' ${label} > ${JSON.stringify(out)}\nexit 0\n`, { mode: 0o755 });
    };
    mk("v9.1.0", "old");
    mk("v22.23.4", "new");
    fs.writeFileSync(path.join(root, ".env"), "PI_REMOTE_RELAY=ws://nvm:7001\n", "utf8");
    const r = spawnSync("/bin/bash", [path.join(root, "deploy", "start-pi.sh")], {
      cwd: root,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(out, "utf8").trim(), "new", "picks highest version number rather than lexicographical order");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const ATTACH_SH = path.join(__dirname, "..", "deploy", "attach.sh");

test("attach.sh: locates attach.cjs via symlink and passes args verbatim to node", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-attachsh-")));
  try {
    const out = path.join(root, "node-seen.txt");
    fakeNodePair(path.join(root, "nodebin"), out);
    fs.mkdirSync(path.join(root, "bin"));
    fs.symlinkSync(ATTACH_SH, path.join(root, "bin", "pi-attach"));
    const r = spawnSync("/bin/sh", [path.join(root, "bin", "pi-attach"), "--pair", "ABCD-EFGH", "a b"], {
      env: { HOME: root, PATH: `${path.join(root, "nodebin")}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    assert.equal(r.status, 5, r.stderr);
    const seen = fs.readFileSync(out, "utf8").split("\n");
    assert.deepEqual(seen.slice(1, 5), [fs.realpathSync(path.join(__dirname, "..", "deploy", "attach.cjs")), "--pair", "ABCD-EFGH", "a b"]);
    assert.equal(fs.readFileSync(ATTACH_SH, "utf8").includes("\r"), false);
    assert.ok(fs.statSync(ATTACH_SH).mode & 0o111, "must have executable bit");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("attach.sh: picks latest ~/.nvm/versions/node/*/bin by semver when node is absent from PATH", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-attachsh-nvm-")));
  try {
    const home = path.join(root, "home");
    const out = path.join(root, "node-seen.txt");
    const mk = (version, label) => {
      const dir = path.join(home, ".nvm", "versions", "node", version, "bin");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "node"), `#!/bin/sh\nprintf '%s\\n' ${label} "$@" > ${JSON.stringify(out)}\nexit 5\n`, { mode: 0o755 });
    };
    mk("v9.1.0", "old");
    mk("v22.23.4", "new");
    // Keep only the tools the shell script itself uses, with no node on PATH (simulates launchd / cron).
    const tools = path.join(root, "tools");
    fs.mkdirSync(tools);
    for (const name of ["readlink", "dirname", "awk", "sort", "tail"]) {
      const src = [`/usr/bin/${name}`, `/bin/${name}`].find((p) => fs.existsSync(p));
      assert.ok(src, "test machine missing " + name);
      fs.symlinkSync(src, path.join(tools, name));
    }
    const r = spawnSync("/bin/sh", [ATTACH_SH, "--pair", "ABCD-EFGH"], {
      env: { HOME: home, PATH: tools },
      encoding: "utf8",
    });
    assert.equal(r.status, 5, r.stderr);
    const seen = fs.readFileSync(out, "utf8").trim().split("\n");
    assert.equal(seen[0], "new", "picks highest version number rather than lexicographical order");
    assert.equal(seen[1], path.join(__dirname, "..", "deploy", "attach.cjs"));
    assert.deepEqual(seen.slice(2), ["--pair", "ABCD-EFGH"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

const SYNC_SH = path.join(__dirname, "..", "deploy", "sync-extension.sh");
const EXT_SRC = path.join(__dirname, "..", "extension", "pi-remote-sync.ts");

test("sync-extension.sh: copies to PI_CODING_AGENT_DIR/extensions and verifies; preserves symlink to source; leaves no temp file on failure", { skip: process.platform === "win32" }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-syncsh-")));
  const run = () => spawnSync("/bin/bash", [SYNC_SH], { env: { ...process.env, PI_CODING_AGENT_DIR: path.join(root, "agent") }, encoding: "utf8" });
  const extDir = path.join(root, "agent", "extensions");
  const dst = path.join(extDir, "pi-remote-sync.ts");
  try {
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /OK extension synced/);
    assert.equal(fs.readFileSync(dst, "utf8"), fs.readFileSync(EXT_SRC, "utf8"));

    fs.rmSync(dst);
    fs.symlinkSync(EXT_SRC, dst);
    const linked = run();
    assert.equal(linked.status, 0, linked.stderr);
    assert.match(linked.stdout, /already linked to source/);
    assert.equal(fs.lstatSync(dst).isSymbolicLink(), true, "dev symlink must not be replaced by a copy");

    fs.rmSync(dst);
    fs.chmodSync(extDir, 0o555);
    const denied = run();
    fs.chmodSync(extDir, 0o755);
    if (process.getuid && process.getuid() !== 0) {
      assert.notEqual(denied.status, 0);
      assert.deepEqual(fs.readdirSync(extDir), [], "no partial temp files left after failure");
    }
  } finally {
    try { fs.chmodSync(extDir, 0o755); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
