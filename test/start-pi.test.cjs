// Windows host script tests.
// Static checks (all platforms): .cmd files are ASCII-only with CRLF endings, attach.cmd does not echo commands, sync-extension.ps1 has UTF-8 BOM.
// start-pi.cmd (Windows only): .env parsing matches attach.cjs parseEnv (quotes, key/value spaces, comments, special chars),
// preserves ! in args, restores caller codepage. Uses a fake pi.cmd shim on PATH under both chcp 936 and chcp 65001.
// attach.cmd / sync-extension.ps1 (Windows only): arg and exit code passthrough; PI_CODING_AGENT_DIR support;
// explicit node discovery; same-file/symlink guard matching .sh.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const attach = require("../deploy/attach.cjs");

const DEPLOY = path.join(__dirname, "..", "deploy");
const SRC = path.join(DEPLOY, "start-pi.cmd");
const ATTACH_CMD = path.join(DEPLOY, "attach.cmd");
const SYNC_PS1 = path.join(DEPLOY, "sync-extension.ps1");
const WINDOWS_ONLY = process.platform !== "win32" && "Windows only";

test("start-pi.cmd and attach.cmd are ASCII-only with CRLF line endings (safe across chcp 65001 byte offsets)", () => {
  for (const file of [SRC, ATTACH_CMD]) {
    const bytes = fs.readFileSync(file);
    const bad = [...bytes].findIndex((b) => b > 0x7f);
    assert.equal(bad, -1, path.basename(file) + " byte " + bad + " is not ASCII");
    const text = bytes.toString("latin1");
    assert.equal((text.match(/(^|[^\r])\n/g) || []).length, 0, path.basename(file) + " has LF without CR (.gitattributes enforces *.cmd eol=crlf)");
  }
});

test("start-pi.cmd checks PI_REMOTE_PI_BIN (executable validation) before PATH / global npm, matching start-pi.sh", () => {
  const text = fs.readFileSync(SRC, "latin1");
  assert.match(text, /if defined PI_REMOTE_PI_BIN call :resolve_pinned_pi/);
  assert.match(text, /if exist "%PI_REMOTE_PI_BIN%\\"/, "directory is not an executable file");
  assert.match(text, /if defined PI_REMOTE_PI_BIN if not defined PI_BIN goto :pi_missing/);
  assert.match(text, /PI_EXT/);
  for (const ext of [".exe", ".cmd", ".bat", ".com"]) assert.ok(text.includes(`"${ext}"`), "accepts " + ext);
  assert.match(text, /where pi\.cmd/);
  assert.match(text, /where pi\.exe/);
  assert.match(text, /%APPDATA%\\npm\\pi\.cmd/);
  assert.match(text, /%LOCALAPPDATA%\\npm\\pi\.cmd/);
  assert.match(text, /%ProgramFiles%\\nodejs\\pi\.cmd/);
  assert.match(text, /call "%PI_BIN%" %\*/);
  assert.match(text, /if "%PI_REMOTE_CLOSE_ON_EXIT%"=="1" endlocal & exit %PI_EXIT%/, "detached console must close automatically on exit");
  assert.match(text, /exit \/b 127/);
  assert.doesNotMatch(text, /^\s*call pi %\*$/m, "must not rely solely on pi in PATH");
});

test("attach.cmd probes node explicitly (PATH / where / common installs / nvm-windows) and exits 127 with actionable error", () => {
  const text = fs.readFileSync(ATTACH_CMD, "latin1");
  assert.doesNotMatch(text, /^\s*@?node\s+"%~dp0attach\.cjs"/m, "must not rely on bare @node line");
  assert.match(text, /where node\.exe/);
  assert.match(text, /%ProgramFiles%\\nodejs\\node\.exe/);
  assert.match(text, /%LOCALAPPDATA%\\Programs\\nodejs\\node\.exe/);
  assert.match(text, /NVM_SYMLINK/);
  assert.match(text, /Node\.js 22\.18/);
  assert.match(text, /exit \/b 127/);
});

test("sync-extension.ps1 matches .sh: protects same-file/symlink and writes temp file before rename", () => {
  const ps = fs.readFileSync(SYNC_PS1, "utf8");
  const sh = fs.readFileSync(path.join(DEPLOY, "sync-extension.sh"), "utf8");
  assert.match(sh, /-ef/, ".sh checks same file with -ef");
  assert.match(ps, /LinkType/, "detects symlinks/hardlinks");
  assert.match(ps, /GetFullPath/, "compares resolved canonical paths");
  assert.match(ps, /hardlink list/);
  assert.ok(ps.includes('$tmp = "$dst.tmp.'), "temp file created next to destination");
  assert.ok(ps.includes('[System.IO.File]::Move($tmp, $dst)'), "publication must refuse a concurrent local file");
  assert.doesNotMatch(ps, /Move-Item[^\n]+-Force|Remove-Item -LiteralPath \$dst/);
  assert.ok(ps.includes('-ReplaceExtension') && ps.includes('node $syncModule --replace-extension'));
  assert.ok(ps.includes('Remove-Item -LiteralPath $tmp'), "cleans up temp file on failure");
  assert.doesNotMatch(ps, /Copy-Item -LiteralPath \$src -Destination \$dst -Force/, "must not overwrite destination directly");
});

test("attach.cmd does not echo command line: running deploy\\attach.cmd --pair shows only attach output", () => {
  const lines = fs.readFileSync(ATTACH_CMD, "latin1").split("\r\n").filter((l) => l.trim());
  assert.ok(lines.length >= 1);
  if (!/^@echo off$/i.test(lines[0])) for (const l of lines) assert.match(l, /^@/, "without @echo off every line must start with @: " + l);
});

test("sync-extension.ps1 is UTF-8 with BOM (PowerShell 5.1 reads BOM-less scripts as ANSI)", () => {
  const bytes = fs.readFileSync(SYNC_PS1);
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});

// Variables reported by fake pi: keys from .env, possible malformed parses, and start-pi.cmd temps
const KEYS = [
  "PI_REMOTE_RELAY", "PI_REMOTE_TOKEN", "PI_REMOTE_LABEL", "PI_REMOTE_DEVICE_NAME", "PI_REMOTE_DEVICE_ID",
  "PI_SPACED", "PI_EQ", "PI_REMOTE_EMPTY", "PI_SQ", "PI_SQ_ONE", "PI_PCT", "PI_INDENTED", "PI_DQ_INNER",
  "BAD", "BAD KEY", "#", "_K", "_V", "_KEY", "_KREST",
];
const ENV_LINES = [
  "# comment line",
  "PI_REMOTE_RELAY=ws://127.0.0.1:7001",
  'PI_REMOTE_TOKEN="tok-123!"',
  "PI_REMOTE_LABEL = a&b|c>d!e ",
  'PI_REMOTE_DEVICE_NAME="\u6211\u7684\u7535\u8111"', // intentional UTF-8 CJK test value for chcp 936/65001 round-trip
  "PI_REMOTE_DEVICE_ID = dev-9 ",
  "PI_SPACED = a b c ",
  "PI_EQ=x=y",
  "PI_REMOTE_EMPTY=",
  "PI_SQ=' single q '",
  "PI_SQ_ONE='",
  "PI_PCT=50%off %PATH%",
  "BAD KEY=1",
  "   # PI_INDENTED=1",
  'PI_DQ_INNER=say "hi" now',
  "",
];
// Intentional difference from parseEnv (documented in start-pi.cmd header): strips all double quotes from values
const KNOWN_DIFF = { PI_DQ_INNER: "say hi now" };

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-startpi-"));
  fs.mkdirSync(path.join(root, "deploy"), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.cmd"));
  const out = path.join(root, "pi-seen.json");
  // Fake pi: writes received env and argv as UTF-8 JSON and exits with code 3
  fs.writeFileSync(
    path.join(root, "bin", "fakepi.js"),
    [
      `const keys = ${JSON.stringify(KEYS)};`,
      "const env = {}; for (const k of keys) env[k] = process.env[k] === undefined ? null : process.env[k];",
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify({ env, argv: process.argv.slice(2) }), 'utf8');`,
      "process.exit(3);",
      "",
    ].join("\n"),
    "utf8",
  );
  fs.writeFileSync(path.join(root, "bin", "pi.cmd"), '@node "%~dp0fakepi.js" %*\r\n', "utf8");
  fs.writeFileSync(path.join(root, ".env"), ENV_LINES.join("\r\n"), "utf8");
  return { root, out };
}

function runUnder(cp) {
  const { root, out } = setup();
  try {
    const driver = path.join(root, "drive.cmd");
    fs.writeFileSync(
      driver,
      [
        "@echo off",
        `chcp ${cp} >nul`,
        `call "${path.join(root, "deploy", "start-pi.cmd")}" --flag "fix it!" x "p&q"`,
        "echo EXIT=%ERRORLEVEL%",
        "chcp",
        "",
      ].join("\r\n"),
      "ascii",
    );
    const env = { ...process.env, PATH: path.join(root, "bin") + path.delimiter + process.env.PATH };
    for (const k of Object.keys(env)) if (/^PI_|^BAD$|^_K|^_V$/i.test(k)) delete env[k];
    const run = spawnSync("cmd.exe", ["/d", "/c", driver], { env, encoding: "latin1" });
    const seen = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
    return { run, seen, stdout: run.stdout || "", stderr: run.stderr || "" };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const cp of [936, 65001]) {
  test(`start-pi.cmd (console chcp ${cp}): matches parseEnv, preserves special chars and !, clean stderr, exit code, restores codepage`, { skip: WINDOWS_ONLY }, () => {
    const { run, seen, stdout, stderr } = runUnder(cp);
    assert.equal(stderr.trim(), "", "stderr must be clean: any line executed as a command is a regression\n" + stderr);
    assert.doesNotMatch(stdout, /not recognized|is not recognized/i, "no command parse errors");
    assert.ok(seen, "fake pi must be invoked\n" + stdout);
    // parseEnv accepts "BAD KEY" too (attach only reads fixed names); compare valid env var identifiers
    const parsed = attach.parseEnv(ENV_LINES.join("\r\n"));
    for (const k of KEYS) {
      const want = k in KNOWN_DIFF ? KNOWN_DIFF[k] : /^[A-Za-z_]\w*$/.test(k) && parsed[k] ? parsed[k] : null;
      assert.equal(seen.env[k], want, `${k}: start-pi.cmd disagrees with parseEnv`);
    }
    // Pin key behaviors explicitly so changes to parseEnv cannot mask regressions
    assert.equal(seen.env.PI_REMOTE_TOKEN, "tok-123!", "strips quotes and keeps !");
    assert.equal(seen.env.PI_REMOTE_LABEL, "a&b|c>d!e", "trims key/value spaces and keeps & | > !");
    assert.equal(seen.env.PI_REMOTE_DEVICE_NAME, "\u6211\u7684\u7535\u8111", "preserves UTF-8 CJK value");
    assert.equal(seen.env.PI_SQ, "single q", "strips matching single quotes and trims inner spaces");
    assert.equal(seen.env.PI_SQ_ONE, "'", "single unmatched quote preserved");
    assert.equal(seen.env.PI_PCT, "50%off %PATH%", "% is not expanded");
    assert.equal(seen.env.PI_REMOTE_EMPTY, null, "empty .env value is unset");
    assert.equal(seen.env.BAD, null, "key with spaces skipped completely");
    assert.equal(seen.env.PI_INDENTED, null, "indented comment ignored");
    assert.equal(seen.env._KEY, null, "temp vars do not leak into pi env");
    assert.deepEqual(seen.argv, ["--flag", "fix it!", "x", "p&q"], "! and & in args passed verbatim");
    assert.match(stdout, /relay=ws:\/\/127\.0\.0\.1:7001/);
    assert.match(stdout, /EXIT=3/, "pi exit code forwarded");
    const m = stdout.match(/(\d+)\s*\.?\s*$/);
    assert.ok(m, "could not read restored codepage\n" + stdout);
    assert.equal(Number(m[1]), cp, "caller codepage must be restored on exit");
    assert.equal(run.status, 0);
  });
}

test("start-pi.cmd: uses file-relative PI_REMOTE_PI_BIN and rejects a broken pin before npm fallback", { skip: WINDOWS_ONLY }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-startpi-bin-"));
  try {
    fs.mkdirSync(path.join(root, "deploy"));
    fs.copyFileSync(SRC, path.join(root, "deploy", "start-pi.cmd"));
    fs.writeFileSync(path.join(root, ".env"), "PI_REMOTE_RELAY=ws://127.0.0.1:7001\r\n", "ascii");
    const pinnedDir = path.join(root, "pinned dir");
    fs.mkdirSync(pinnedDir);
    const pinned = path.join(pinnedDir, "my pi.cmd");
    fs.writeFileSync(pinned, "@echo off\r\necho PINNED\r\nexit /b 7\r\n", "ascii");
    const driver = path.join(root, "drive.cmd");
    fs.writeFileSync(
      driver,
      ["@echo off", `call "${path.join(root, "deploy", "start-pi.cmd")}" --flag`, "echo EXIT=%ERRORLEVEL%", ""].join("\r\n"),
      "ascii",
    );
    const env = { ...process.env, PATH: path.join(process.env.SystemRoot || "C:\\Windows", "system32"), APPDATA: path.join(root, "appdata") };
    for (const k of Object.keys(env)) if (/^PI_/i.test(k)) delete env[k];
    env.PI_REMOTE_PI_BIN = pinned;
    let run = spawnSync("cmd.exe", ["/d", "/c", driver], { env, encoding: "latin1" });
    assert.match(run.stdout, /PINNED/, run.stdout + run.stderr);
    assert.match(run.stdout, /EXIT=7/, "PI_REMOTE_PI_BIN exit code forwarded");
    assert.doesNotMatch(run.stdout, /not an executable file/);

    fs.mkdirSync(path.join(env.APPDATA, "npm"), { recursive: true });
    fs.writeFileSync(path.join(env.APPDATA, "npm", "pi.cmd"), "@echo off\r\necho FALLBACK\r\nexit /b 8\r\n", "ascii");
    env.PI_REMOTE_PI_BIN = path.join(root, "missing.cmd");
    run = spawnSync("cmd.exe", ["/d", "/c", driver], { env, encoding: "latin1" });
    assert.match(run.stdout, /not an executable file/);
    assert.doesNotMatch(run.stdout, /FALLBACK/);
    assert.match(run.stdout, /EXIT=127/);
    fs.writeFileSync(path.join(root, ".env"), 'PI_REMOTE_PI_BIN="pinned dir\\my pi.cmd"\r\n', "ascii");
    run = spawnSync("cmd.exe", ["/d", "/c", driver], { cwd: env.APPDATA, env, encoding: "latin1" });
    assert.match(run.stdout, /PINNED/);
    assert.match(run.stdout, /EXIT=7/);
    delete env.PI_REMOTE_PI_BIN;
    fs.writeFileSync(path.join(root, ".env"), "", "ascii");
    run = spawnSync("cmd.exe", ["/d", "/c", driver], { env, encoding: "latin1" });
    assert.match(run.stdout, /FALLBACK/);
    assert.match(run.stdout, /EXIT=8/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("attach.cmd: suppresses command echo, forwards args verbatim to attach.cjs, and propagates exit code", { skip: WINDOWS_ONLY }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attachcmd-"));
  try {
    fs.mkdirSync(path.join(root, "deploy"));
    fs.copyFileSync(ATTACH_CMD, path.join(root, "deploy", "attach.cmd"));
    const out = path.join(root, "argv.json");
    fs.writeFileSync(
      path.join(root, "deploy", "attach.cjs"),
      `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(5);\n`,
    );
    // Run attach.cmd directly (without @echo off driver) so echo suppression is truly tested
    const line = `""${path.join(root, "deploy", "attach.cmd")}" --pair "AB CD-2345" x!y"`;
    const run = spawnSync("cmd.exe", ["/d", "/s", "/c", line], { encoding: "latin1", windowsVerbatimArguments: true });
    assert.equal(run.status, 5, "attach.cjs exit code forwarded\n" + run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), ["--pair", "AB CD-2345", "x!y"]);
    assert.doesNotMatch(run.stdout || "", /attach\.cjs/, "command line must not be echoed\n" + run.stdout);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("sync-extension.ps1: honors PI_CODING_AGENT_DIR; defaults to %USERPROFILE%\\.pi\\agent\\extensions", { skip: WINDOWS_ONLY }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-syncps1-"));
  try {
    fs.mkdirSync(path.join(root, "deploy"));
    fs.mkdirSync(path.join(root, "extension"));
    fs.copyFileSync(SYNC_PS1, path.join(root, "deploy", "sync-extension.ps1"));
    const body = "// extension " + Date.now() + "\n";
    fs.writeFileSync(path.join(root, "extension", "pi-remote-sync.ts"), body, "utf8");
    const home = path.join(root, "home");
    const run = (extra) => {
      const env = { ...process.env };
      for (const k of Object.keys(env)) if (/^PI_CODING_AGENT_DIR$/i.test(k)) delete env[k];
      Object.assign(env, { USERPROFILE: home }, extra);
      return spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "deploy", "sync-extension.ps1")], { env, encoding: "utf8" });
    };

    const agent = path.join(root, "agent dir");
    let r = run({ PI_CODING_AGENT_DIR: agent });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(agent, "extensions", "pi-remote-sync.ts"), "utf8"), body);
    assert.equal(fs.existsSync(path.join(home, ".pi")), false, "setting PI_CODING_AGENT_DIR must skip default dir");

    const target = path.join(agent, "extensions", "pi-remote-sync.ts");
    fs.writeFileSync(target, "local edits");
    r = run({ PI_CODING_AGENT_DIR: agent });
    assert.notEqual(r.status, 0);
    assert.equal(fs.readFileSync(target, "utf8"), "local edits");
    r = run({});
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(home, ".pi", "agent", "extensions", "pi-remote-sync.ts"), "utf8"), body);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
