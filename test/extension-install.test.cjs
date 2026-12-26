"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { createJiti } = require("jiti");
const { AttachController } = require("../deploy/attach.cjs");
const update = require("../deploy/lib/component-update.cjs");
const { syncProfile, recoverSync, extensionMatches } = require("../deploy/lib/sync-profile.cjs");
const { runtimeName, runtimePath } = require("../deploy/lib/extension-runtime.cjs");

const strip = process.features.typescript !== false && typeof require("node:module").stripTypeScriptTypes === "function";
const generated = path.resolve(__dirname, "../extension/pi-remote-sync.ts");
const sourceName = "extension/pi-remote-sync.ts";
const read = file => fs.readFileSync(file);
const fixtureSource = version => [
  "// AUTO-GENERATED from extension/src/*.ts by scripts/build-extension.mjs",
  'import * as path from "node:path";',
  "const PROTOCOL = { proto: 5 };",
  "export { PROTOCOL };",
  'export const EXT_VERSION = "' + version + '";',
  "export default function (pi: any) {",
  '  pi.registerCommand("pi-remote", { description: path.basename(EXT_VERSION),',
  '    handler: async () => (await import("@earendil-works/pi-coding-agent")).label });',
  "}", "",
].join("\n");

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extension-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, "Pi profile");
  const profileFile = path.join(profile, "pi-remote.json");
  const root = path.join(dir, "release");
  const source = path.join(root, sourceName);
  const entry = path.join(profile, "extensions", "pi-remote-sync.ts");
  const body = runtimePath(entry);
  const env = { HOME: dir, USERPROFILE: dir, TMPDIR: dir, PI_CODING_AGENT_DIR: profile, SystemRoot: process.env.SystemRoot };
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(source, fixtureSource("5.0.0"));
  const sync = () => syncProfile({ root, profileFile, env, write() {} });
  const child = (code, ...flags) => spawnSync(process.execPath, [...flags, "-e", code], {
    cwd: path.resolve(__dirname, ".."), env: { ...env, ROOT: root, PROFILE: profileFile, BODY: body }, timeout: 20000,
  });
  return { dir, root, profile, profileFile, source, entry, body, env, sync, child };
}

test("the release installation is recognized by sync and attach without rewriting files", t => {
  const f = setup(t);
  fs.copyFileSync(generated, f.source);
  const ctl = new AttachController({
    env: f.env, deployRoot: f.root, agentDir: f.profile, extensionSyncFile: f.entry,
  });
  assert.equal(ctl.extensionInSync(), false);
  f.sync();
  assert.equal(ctl.extensionInSync(), true);
  assert.equal(fs.existsSync(f.body), strip);
  const version = ctl.readExtensionVersion();
  assert.match(version, /^\d+\.\d+\.\d+/);
  const stats = () => [f.profileFile, f.entry, ...(strip ? [f.body] : [])].map(file => {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.ino, stat.mtimeNs, stat.size];
  });
  const prior = stats();
  f.sync();
  assert.deepEqual(stats(), prior);
  fs.renameSync(f.source, f.source + ".old");
  assert.equal(ctl.extensionInSync(), false);
  assert.equal(ctl.readExtensionVersion(), version);
});

test("one Pi entry reloads revised code and resolves the host's virtual Pi imports", { skip: !strip }, async t => {
  const f = setup(t);
  const dir = path.dirname(f.entry);
  fs.writeFileSync(path.join(dir, "helper.ts"), "// standalone local helper");
  fs.copyFileSync(f.source, f.entry);
  assert.ok(extensionMatches(f.source, f.entry));
  for (const version of ["5.0.0", "5.0.1", "5.0.2"]) {
    fs.writeFileSync(f.source, fixtureSource(version));
    f.sync();
    assert.ok(extensionMatches(f.source, f.entry));
    assert.deepEqual(fs.readdirSync(dir).sort(), [runtimeName, "helper.ts", path.basename(f.entry)].sort());
    const jiti = createJiti(__filename, { tryNative: false, moduleCache: false, fsCache: false,
      virtualModules: { "@earendil-works/pi-coding-agent": { label: "synthetic Pi host" } } });
    const activate = await jiti.import(f.entry, { default: true });
    const commands = [];
    activate({ registerCommand(name, command) { commands.push({ name, ...command }); } });
    assert.equal(commands.length, 1);
    assert.equal(commands[0].description, version);
    assert.equal(await commands[0].handler(), "synthetic Pi host");
  }
  const prior = [f.entry, f.body, f.profileFile].map(read);
  fs.appendFileSync(f.source, "\nconst unfinished = ;\n");
  assert.throws(f.sync, /compiled/);
  assert.deepEqual([f.entry, f.body, f.profileFile].map(read), prior);
});

test("explicit source links and unrelated sibling files are preserved", t => {
  const f = setup(t);
  fs.linkSync(f.source, f.entry);
  f.sync();
  assert.equal(fs.statSync(f.entry).nlink, 2);
  assert.equal(fs.existsSync(f.body), false);
  fs.unlinkSync(f.entry);
  fs.writeFileSync(f.body, "custom local helper");
  f.sync();
  assert.equal(fs.readFileSync(f.body, "utf8"), "custom local helper");
  assert.deepEqual(read(f.entry), read(f.source));
  assert.ok(extensionMatches(f.source, f.entry));
});

const sync = 'require("./deploy/lib/sync-profile.cjs").syncProfile({root:process.env.ROOT, profileFile:process.env.PROFILE})';

test("a Node runtime with type stripping disabled installs the original standalone source", t => {
  const f = setup(t);
  const child = f.child(sync, "--no-experimental-strip-types");
  assert.equal(child.status, 0);
  assert.deepEqual(read(f.entry), read(f.source));
  assert.equal(fs.existsSync(f.body), false);
  assert.ok(extensionMatches(f.source, f.entry));
});

test("an interrupted profile sync restores the standalone entry and removes the uncommitted runtime", { skip: !strip }, t => {
  const f = setup(t);
  fs.copyFileSync(f.source, f.entry);
  const child = f.child([
    'const fs = require("node:fs"), link = fs.linkSync;',
    'fs.linkSync = (src, dest) => { link(src, dest); if (dest === process.env.BODY) process.exit(73); };',
    sync,
  ].join("\n"));
  assert.equal(child.status, 73);
  assert.ok(fs.existsSync(f.body));
  assert.throws(() => recoverSync(f.profileFile, true), /interrupted/);
  assert.ok(recoverSync(f.profileFile));
  assert.deepEqual(read(f.entry), read(f.source));
  assert.equal(fs.existsSync(f.body), false);
  assert.equal(fs.existsSync(f.profileFile), false);
  f.sync();
  assert.ok(extensionMatches(f.source, f.entry));
});

test("a component update backs up, rolls back and commits the active runtime with the source", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const backup = update.copyBackup(f.root, f.profile, f.entry);
  const files = [f.source, f.entry, f.body];
  const before = files.map(read);
  assert.deepEqual(read(path.join(backup, "previous-installed-extension.ts")), before[1]);
  assert.deepEqual(read(path.join(backup, runtimeName)), before[2]);
  const incoming = path.join(f.dir, "incoming");
  const next = path.join(incoming, sourceName);
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(next, fixtureSource("5.0.1"));
  const paths = { root: f.root, installed: f.entry, marker: path.join(f.profile, "restart.json") };
  const staged = () => {
    const txn = update.prepare(paths, incoming, update.filesUnder(incoming, true), { kind: "update_components" });
    txn.begin();
    txn.apply("source");
    assert.equal(extensionMatches(f.source, f.entry), false);
    txn.apply("@installed");
    assert.ok(extensionMatches(f.source, f.entry));
    return txn;
  };
  staged().restore();
  assert.deepEqual(files.map(read), before);
  const txn = staged();
  txn.apply("@restart");
  txn.commit();
  assert.deepEqual(read(f.source), read(next));
  assert.ok(extensionMatches(next, f.entry));
  assert.notDeepEqual(read(f.body), before[2]);
  assert.deepEqual(fs.readdirSync(path.dirname(f.entry)).sort(), [runtimeName, path.basename(f.entry)].sort());
});

test("an incomplete managed runtime is detected and repaired without touching a local sibling", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  fs.unlinkSync(f.body);
  assert.equal(extensionMatches(f.source, f.entry), false);
  f.sync();
  assert.ok(extensionMatches(f.source, f.entry));
  fs.appendFileSync(f.body, "\n// local edits\n");
  const edited = read(f.body);
  assert.equal(extensionMatches(f.source, f.entry), false);
  f.sync();
  assert.ok(extensionMatches(f.source, f.entry));
  assert.deepEqual(read(f.entry), read(f.source));
  assert.deepEqual(read(f.body), edited);
});

test("a device interruption restores the runtime before restart and retains committed revisions afterwards", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const incoming = path.join(f.dir, "next");
  const next = path.join(incoming, sourceName);
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(next, fixtureSource("5.0.1"));
  const paths = { root: f.root, installed: f.entry, marker: path.join(f.profile, "restart.json") };
  const files = [f.source, f.entry, f.body];
  const before = files.map(read);
  for (const withRestart of [false, true]) {
    const result = f.child([
      'const update = require("./deploy/lib/component-update.cjs");',
      "const paths = " + JSON.stringify(paths) + ";",
      "const incoming = " + JSON.stringify(incoming) + ";",
      'const plan = update.prepare(paths, incoming, update.filesUnder(incoming, true), {kind:"update_components"});',
      'plan.begin(); plan.apply("source"); plan.apply("@installed");',
      withRestart ? 'plan.apply("@restart");' : "",
      "process.exit(73);",
    ].join("\n"));
    assert.equal(result.status, 73);
    assert.ok(extensionMatches(next, f.entry));
    assert.throws(() => update.recover(paths, true), /interrupted/);
    assert.ok(update.recover(paths));
    assert.equal(update.recover(paths), false);
    assert.equal(fs.existsSync(paths.marker), withRestart);
    assert.ok(extensionMatches(f.source, f.entry));
    if (withRestart) assert.deepEqual(read(f.source), read(next));
    else assert.deepEqual(files.map(read), before);
  }
});
