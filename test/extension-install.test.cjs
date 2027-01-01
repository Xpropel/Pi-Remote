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
const { runtimeName, runtimePath, receiptName, receiptPath } = require("../deploy/lib/extension-runtime.cjs");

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
  const logs = [];
  const sync = (options = {}) => syncProfile({ root, profileFile, env, write(line) { logs.push(line); }, ...options });
  const child = (code, ...flags) => spawnSync(process.execPath, [...flags, "-e", code], {
    cwd: path.resolve(__dirname, ".."), env: { ...env, ROOT: root, PROFILE: profileFile, BODY: body }, timeout: 20000,
  });
  return { dir, root, profile, profileFile, source, entry, body, env, sync, child, receipt: receiptPath(entry), logs };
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
  const stats = () => [f.profileFile, f.receipt, f.entry, ...(strip ? [f.body] : [])].map(file => {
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
  const files = [f.source, f.entry, f.body, f.receipt];
  const before = files.map(read);
  assert.deepEqual(read(path.join(backup, "previous-installed-extension.ts")), before[1]);
  assert.deepEqual(read(path.join(backup, runtimeName)), before[2]);
  assert.deepEqual(read(path.join(backup, receiptName)), before[3]);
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
  const edited = [f.entry, f.body, f.receipt].map(read);
  assert.equal(extensionMatches(f.source, f.entry), false);
  assert.throws(f.sync, /replace-extension/);
  assert.deepEqual([f.entry, f.body, f.receipt].map(read), edited);
});

test("a device interruption restores the runtime before restart and retains committed revisions afterwards", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const incoming = path.join(f.dir, "next");
  const next = path.join(incoming, sourceName);
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(next, fixtureSource("5.0.1"));
  const paths = { root: f.root, installed: f.entry, marker: path.join(f.profile, "restart.json") };
  const files = [f.source, f.entry, f.body, f.receipt];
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

const backups = f => fs.readdirSync(f.profile).filter(name => name.startsWith("pi-remote-extension-backup-"));
const activeFiles = f => [f.entry, f.body, f.receipt, f.profileFile];
const currentBytes = f => activeFiles(f).map(file => fs.existsSync(file) ? read(file) : null);
const replace = { replaceExtension: true };

test("managed upgrades recognize exact pre-receipt installations and track later official revisions", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const original = [f.entry, f.body].map(read);
  fs.unlinkSync(f.receipt);
  f.sync();
  assert.deepEqual([f.entry, f.body].map(read), original);
  assert.ok(fs.existsSync(f.receipt));
  fs.writeFileSync(f.source, fixtureSource("5.0.1"));
  f.sync();
  assert.ok(extensionMatches(f.source, f.entry));
  assert.notDeepEqual(read(f.body), original[1]);
  assert.deepEqual(backups(f), []);
  if (process.platform !== "win32") assert.equal(fs.statSync(f.receipt).mode & 0o777, 0o600);
});

test("a private extension backup contains the original pair and receipt and its instructions restore a working extension", { skip: !strip }, async t => {
  const f = setup(t);
  f.sync();
  fs.appendFileSync(f.entry, "\n// locally customized loader\n");
  const expected = currentBytes(f);
  fs.writeFileSync(f.source, fixtureSource("5.1.0"));
  assert.throws(f.sync, /replace-extension/);
  assert.deepEqual(currentBytes(f), expected);
  assert.deepEqual(backups(f), []);
  f.sync(replace);
  assert.ok(extensionMatches(f.source, f.entry));
  assert.equal(backups(f).length, 1);
  const backup = path.join(f.profile, backups(f)[0]);
  const guide = path.join(backup, "RESTORE.txt");
  assert.ok(f.logs.some(line => line.includes(guide)));
  if (process.platform !== "win32") assert.equal(fs.statSync(backup).mode & 0o777, 0o700);
  const names = ["entry.ts.bak", "runtime.cjs.bak", "receipt.json.bak"];
  assert.deepEqual(fs.readdirSync(backup).sort(), ["RESTORE.txt", ...names].sort());
  for (const name of fs.readdirSync(backup)) {
    assert.doesNotMatch(name, /\.(?:ts|js|cjs)$/);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(backup, name)).mode & 0o777, 0o600);
  }
  f.sync(replace);
  assert.equal(backups(f).length, 1, "repeating a successful replacement does not rotate the backup");
  // Follow the printed RESTORE.txt from the selected profile.
  const lines = fs.readFileSync(guide, "utf8").split("\n").filter(line => line.includes(" -> "));
  assert.equal(lines.length, names.length);
  for (const line of lines) {
    const [from, to] = line.split(" -> ");
    const dest = path.resolve(f.profile, to);
    assert.ok(names.includes(from) && activeFiles(f).includes(dest));
    fs.renameSync(dest, path.join(f.dir, from));
    fs.copyFileSync(path.join(backup, from), dest);
  }
  assert.deepEqual(currentBytes(f), expected);
  const jiti = createJiti(__filename, { tryNative: false, moduleCache: false, fsCache: false });
  const activate = await jiti.import(f.entry, { default: true });
  let version;
  activate({ registerCommand(_name, command) { version = command.description; } });
  assert.equal(version, "5.0.0");
  assert.throws(f.sync, /replace-extension/);
});

test("customized standalone, managed and receipt files cannot trigger an automatic download or replacement", { skip: !strip }, async t => {
  const f = setup(t);
  f.sync();
  const approved = currentBytes(f);
  const ctl = new AttachController({
    deployRoot: f.root, extensionSyncFile: f.entry, agentDir: f.profile, env: f.env, supervised: true,
    opsFetchJson: async () => { throw new Error("unexpected download"); }, exit() {}, writeOut() {},
  });
  for (const [index, file] of [f.entry, f.body, f.receipt, f.entry].entries()) {
    if (index === 3) fs.copyFileSync(f.source, f.entry);
    fs.appendFileSync(file, "\n// local customization\n");
    const edited = currentBytes(f);
    assert.equal(extensionMatches(f.source, f.entry), false);
    assert.throws(f.sync, /replace-extension/);
    ctl.beginOperation("update_components");
    await ctl.runUpdateComponents();
    assert.equal(ctl.operationStatus.state, "failed");
    assert.match(ctl.operationStatus.error, /replace-extension/);
    assert.deepEqual(currentBytes(f), edited);
    assert.deepEqual(backups(f), []);
    fs.writeFileSync(file, approved[index === 3 ? 0 : index]);
  }
});

test("profile extension backups do not follow a redirected directory or non-file target", { skip: process.platform === "win32" }, t => {
  const f = setup(t);
  const dir = path.dirname(f.entry), other = path.join(f.dir, "separate");
  fs.mkdirSync(other);
  const privateFile = path.join(other, path.basename(f.entry));
  fs.writeFileSync(privateFile, "other user's extension");
  fs.rmdirSync(dir);
  fs.symlinkSync(other, dir);
  for (const options of [{}, replace]) assert.throws(() => f.sync(options), /extensions path/);
  assert.equal(fs.readFileSync(privateFile, "utf8"), "other user's extension");
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  for (const file of [f.entry, f.body, f.receipt]) {
    fs.symlinkSync(privateFile, file);
    assert.throws(() => f.sync(replace), /link|regular/);
    fs.unlinkSync(file);
  }
  assert.deepEqual(backups(f), []);
  assert.deepEqual(fs.readdirSync(other), [path.basename(privateFile)]);
  assert.equal(fs.readFileSync(privateFile, "utf8"), "other user's extension");
});

test("managed and copied files stay in place if one edited file is read-only", {
  skip: !strip || process.platform === "win32",
}, t => {
  const f = setup(t);
  f.sync();
  fs.appendFileSync(f.entry, "\n// local entry\n");
  fs.appendFileSync(f.body, "\n// local runtime\n");
  const before = currentBytes(f);
  fs.chmodSync(f.entry, 0o400);
  assert.throws(() => f.sync(replace), /read-only/i);
  assert.deepEqual(currentBytes(f), before);
  assert.deepEqual(backups(f), []);
});

for (const part of ["backup", "entry", "receipt"]) {
  test("a failed extension " + part + " write keeps all customized bytes on disk", { skip: !strip }, t => {
    const f = setup(t);
    f.sync();
    fs.appendFileSync(f.entry, "\n// local loader\n");
    fs.appendFileSync(f.body, "\n// local payload\n");
    fs.writeFileSync(f.source, fixtureSource("5.0.2"));
    const before = currentBytes(f);
    const open = fs.openSync, write = fs.writeFileSync;
    const targets = new Map();
    let failed = false;
    t.mock.method(fs, "openSync", (file, ...args) => {
      const fd = open(file, ...args);
      targets.set(fd, path.basename(file));
      return fd;
    });
    t.mock.method(fs, "writeFileSync", (file, bytes, ...args) => {
      const name = targets.get(file) || "";
      const stage = name.startsWith(".pi-remote-setup-");
      const fail = part === "backup" ? name === "runtime.cjs.bak"
        : stage && String(bytes).startsWith(part === "receipt" ? '{"format":"pi-remote.extension.v1"' : "// Pi-Remote managed entry");
      if (fail && !failed) {
        failed = true;
        fs.writeSync(file, Buffer.from("interrupted"));
        throw Object.assign(new Error("No space"), { code: "ENOSPC" });
      }
      return write(file, bytes, ...args);
    });
    assert.throws(() => f.sync(replace), { code: "ENOSPC" });
    assert.ok(failed);
    assert.deepEqual(currentBytes(f), before);
    assert.equal(fs.existsSync(path.join(f.profile, ".pi-remote-extension.pending")), false);
    assert.equal(backups(f).length, part === "backup" ? 0 : 1);
    f.sync(replace);
    assert.ok(extensionMatches(f.source, f.entry));
  });
}

test("component updates retain a recoverable installer when writing the extension receipt", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const paths = { root: f.root, installed: f.entry, marker: path.join(f.profile, "restart.json") };
  const incoming = path.join(f.dir, "package");
  const recovery = path.join(incoming, "deploy/lib/component-update.cjs");
  const next = path.join(incoming, sourceName);
  fs.mkdirSync(path.dirname(recovery), { recursive: true });
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(recovery, "// previous recovery handler\n");
  fs.copyFileSync(f.source, next);
  const names = update.filesUnder(incoming, true);
  const prepare = () => update.prepare(paths, incoming, names, { kind: "update_components" });
  assert.doesNotThrow(prepare, "the same receipt does not change the journal format");
  fs.writeFileSync(next, fixtureSource("5.0.3"));
  const before = currentBytes(f);
  assert.throws(prepare, /cannot recover an extension receipt/);
  assert.deepEqual(currentBytes(f), before);
  assert.equal(fs.existsSync(path.join(f.root, ".pi-remote-device.pending")), false);
  fs.copyFileSync(require.resolve("../deploy/lib/component-update.cjs"), recovery);
  assert.doesNotThrow(prepare);
});

test("sync and backups wait for an interrupted operation in the other installer", t => {
  const f = setup(t);
  f.sync();
  const before = currentBytes(f);
  const device = path.join(f.root, ".pi-remote-device.pending");
  const pending = path.join(f.profile, ".pi-remote-extension.pending");
  fs.writeFileSync(device, "unfinished");
  assert.throws(f.sync, /device update is pending/);
  fs.unlinkSync(device);
  fs.writeFileSync(pending, "unfinished");
  assert.throws(() => update.copyBackup(f.root, f.profile, f.entry), /extension sync is pending/);
  assert.equal(fs.existsSync(path.join(f.profile, "component-backup")), false);
  assert.deepEqual(currentBytes(f), before);
});

test("the installed receipt follows an explicit switch to standalone Node mode and back", { skip: !strip }, t => {
  const f = setup(t);
  f.sync();
  const original = read(f.body);
  const disabled = f.child(sync, "--no-experimental-strip-types");
  assert.equal(disabled.status, 0);
  assert.deepEqual(read(f.entry), read(f.source));
  assert.deepEqual(read(f.body), original);
  assert.ok(extensionMatches(f.source, f.entry));
  f.sync();
  assert.notDeepEqual(read(f.entry), read(f.source));
  assert.deepEqual(read(f.body), original);
  assert.ok(extensionMatches(f.source, f.entry));
  assert.deepEqual(backups(f), []);
});
