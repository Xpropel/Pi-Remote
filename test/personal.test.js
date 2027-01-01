"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { configure, readyNode, webReady, prepareWeb } = require("../deploy/personal.cjs");
const { parseEnv } = require("../deploy/lib/attach-env.cjs");
const { prepareRuntime, probePi, runtimeReady } = require("../deploy/lib/personal-runtime.cjs");
const { kitProtocol, extension } = require("./helpers/device-kit.cjs");
const inspectPi = () => "1.10.0";

function fixture(t, folder = "") {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi personal 一-")));
  const root = path.join(base, folder);
  if (folder) fs.mkdirSync(root);
  const agent = path.join(root, "profile");
  const env = { PI_REMOTE_PI_BIN: process.execPath, PI_CODING_AGENT_DIR: agent };
  const logs = [], commands = [];
  t.after(() => fs.rmSync(base, { force: true, recursive: true }));
  for (const dir of ["deploy", "relay", "extension", "ui"]) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(path.resolve(__dirname, "../.env.example"), path.join(root, ".env.example"));
  kitProtocol(root, "export default function sample() {}");
  fs.writeFileSync(path.join(root, "deploy/attach.cjs"), "module.exports = { AttachController: class {} }");
  fs.writeFileSync(path.join(root, "relay/server.js"), "module.exports = { startRelay() {} }");
  const spec = { dependencies: { ws: "^8.18.0" } };
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(spec));
  fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ packages: {
    "": spec, "node_modules/ws": { version: "8.22.0" },
  } }));
  const ui = path.join(root, "ui");
  fs.mkdirSync(path.join(ui, "src/relay/data"), { recursive: true });
  fs.writeFileSync(path.join(ui, "src/relay/data/contract.generated.ts"), "export const DATA_PROTOCOL = 5 as const\n");
  fs.writeFileSync(path.join(ui, "index.html"), "<html>Pi-Remote</html>");
  fs.writeFileSync(path.join(ui, "package.json"), "{}");
  fs.writeFileSync(path.join(ui, "package-lock.json"), '{"packages":{}}');
  const run = (dir, args) => {
    commands.push(args.slice(0, 2).join(" "));
    if (args[0] === "run") {
      const dest = args[args.indexOf("--outDir") + 1];
      fs.mkdirSync(path.join(dest, "assets"), { recursive: true });
      fs.writeFileSync(path.join(dest, "assets/app.js"), "ready");
      fs.writeFileSync(path.join(dest, "index.html"), '<meta name="pi-relay-protocol" content="5"><script type="module" src="/assets/app.js"></script>');
      return;
    }
    if (path.basename(dir) === "ui") {
      for (const name of ["vite/bin/vite.js", "typescript/bin/tsc", "react/index.js"]) {
        const f = path.join(dir, "node_modules", name);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, "example");
      }
    }
    for (const name of path.basename(dir) !== "ui" ? ["ws"] : ["typescript", "react", "vite"]) {
      const at = path.join(dir, "node_modules", name);
      fs.mkdirSync(at, { recursive: true });
      fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ name, version: "8.22.0" }));
      if (name === "ws") fs.writeFileSync(path.join(at, "index.js"), "module.exports = { WebSocket: class {}, WebSocketServer: class {} }");
    }
  };
  return { root, env, agent, commands, logs, run, setup: (args = []) => configure({ root, env, args, run, inspectPi, inspect: async () => ({ state: "offline" }), probeTailscale: () => null, probeFirewall: () => null, write: line => logs.push(line) }) };
}

test("personal bootstrap pairs the right files without exposing the three tokens or rebuilding on a second run", t => {
  const { root, env, agent, commands, logs, setup } = fixture(t);
  assert.throws(() => setup(["--check"]), /Incomplete/);
  assert.equal(commands.length, 0);
  setup();
  const count = commands.length;
  const configFile = path.join(root, "relay/config.json");
  const config = JSON.parse(fs.readFileSync(configFile));
  const vars = parseEnv(fs.readFileSync(path.join(root, ".env"), "utf8"));
  assert.ok(vars.PI_REMOTE_DEVICE_ID);
  assert.ok(config.localToken === vars.PI_REMOTE_TOKEN);
  assert.equal(config.localHost, "127.0.0.1");
  assert.equal(config.viewerHost, "127.0.0.1");
  assert.equal(vars.PI_REMOTE_PROJECTS, root);
  const profile = JSON.parse(fs.readFileSync(path.join(agent, "pi-remote.json")));
  assert.equal(profile.envFile, path.join(root, ".env"));
  assert.ok(fs.existsSync(path.join(agent, "extensions/pi-remote-sync.ts")));
  assert.ok(webReady(path.join(root, "web")));
  for (const token of [config.localToken, config.viewerToken, config.adminToken]) assert.ok(!logs.join(" ").includes(token));
  setup(["--check"]);
  setup();
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile)), config);
  assert.equal(commands.length, count);
  assert.equal(env.PI_REMOTE_TOKEN, undefined);
});

test("a failed build does not mutate credentials or displace the working app", t => {
  const { root, env, setup, run } = fixture(t);
  const fail = (dir, args) => { if (args.includes("--outDir")) throw new Error("compile failed"); run(dir, args); };
  assert.throws(() => configure({ root, env, run: fail, inspectPi, write() {} }), /compile failed/);
  for (const p of [".env", "relay/config.json", "profile/pi-remote.json"]) assert.equal(fs.existsSync(path.join(root, p)), false);
  setup();
  assert.throws(() => prepareWeb(root, true, fail), /compile failed/);
  assert.ok(webReady(path.join(root, "web")));
  fs.unlinkSync(path.join(root, "web/assets/app.js"));
  assert.equal(webReady(path.join(root, "web")), false);
  setup();
  assert.ok(webReady(path.join(root, "web")));
  assert.equal(fs.readdirSync(root).some(n => n.startsWith(".personal-build-")), false);
});

test("personal setup validates its CLI before side effects", t => {
  const { root, setup, commands } = fixture(t);
  assert.equal(readyNode("22.17.0"), false);
  assert.equal(readyNode("22.18.0"), true);
  assert.equal(readyNode("24.0.0"), true);
  assert.throws(() => setup(["--force"]), /Unknown/);
  assert.throws(() => setup(["--check", "--rebuild"]), /incompatible/);
  assert.equal(commands.length, 0);
  assert.equal(fs.existsSync(path.join(root, ".env")), false);
});

const { setupLocal } = require("../deploy/setup.cjs");
const noOutput = { writeOut() {}, writeErr() {} };

test("local setup validates the full template before writing either file", t => {
  const { root } = fixture(t);
  const example = path.join(root, ".env.example");
  for (const missing of ["PI_REMOTE_TOKEN", "PI_REMOTE_RELAY", "PI_REMOTE_PROJECTS", null]) {
    if (missing) {
      const text = fs.readFileSync(path.resolve(__dirname, "../.env.example"), "utf8");
      fs.writeFileSync(example, text.replace(new RegExp("^" + missing + "=.*$", "m"), ""));
    } else fs.unlinkSync(example);
    assert.throws(() => setupLocal({ root, ...noOutput }));
    assert.equal(fs.existsSync(path.join(root, "relay/config.json")), false);
    assert.equal(fs.existsSync(path.join(root, ".env")), false);
  }
});

test("personal preview and first install reject damaged templates before preparing dependencies", t => {
  const { root, setup, commands } = fixture(t);
  const file = path.join(root, ".env.example");
  const original = fs.readFileSync(file);
  for (const invalid of [Buffer.concat([original, Buffer.from([0xff])]), original + "\nPI_REMOTE_PROJECTS=another\n", null]) {
    if (invalid === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, invalid);
    for (const args of [["--plan"], []]) {
      assert.throws(() => setup(args), /\.env\.example/);
      assert.deepEqual(commands, []);
      for (const name of ["relay/config.json", ".env", "node_modules", "web"]) assert.ok(!fs.existsSync(path.join(root, name)));
    }
  }
  fs.writeFileSync(file, original);
  setup();
  fs.unlinkSync(file);
  setup(["--plan"]);
  setup(["--check"]);
});

for (const folder of process.platform === "win32" ? ["Pi;Remote"] : ["Pi;Remote", "Pi Remote "]) {
  test("a default project path must round-trip without splitting or trimming " + JSON.stringify(folder), t => {
    const { root, setup, commands } = fixture(t, folder);
    for (const action of [() => setup(["--plan"]), () => setup(), () => setupLocal({ root, ...noOutput })]) {
      assert.throws(action, /--workspace/);
      assert.deepEqual(commands, []);
      for (const name of ["relay/config.json", ".env"]) assert.ok(!fs.existsSync(path.join(root, name)));
    }
    const project = path.join(path.dirname(root), "工作 #1");
    fs.mkdirSync(project);
    const args = ["--workspace=" + project];
    setup(["--plan", ...args]);
    setup(args);
    setup(["--check"]);
    const { loadConfig } = require("../deploy/lib/attach-env.cjs");
    assert.deepEqual(loadConfig(path.join(root, ".env"), {}).projects, [fs.realpathSync.native(project)]);
  });
}

test("a rejected device write leaves the entire prior configuration intact, even with explicit replacement", t => {
  const { root } = fixture(t);
  const file = path.join(root, ".env");
  const config = path.join(root, "relay", "config.json");
  const fail = name => {
    const orig = fs[name];
    return t.mock.method(fs, name, function(...args) {
      if (args[name === "writeFileSync" ? 0 : 1] === file) throw Object.assign(new Error("unavailable"), {code:"EACCES"});
      return orig.apply(fs, args);
    });
  };
  for (const force of [false, true]) {
    if (force) setupLocal({ root, ...noOutput });
    const read = () => [file, config].map(f => fs.existsSync(f) ? fs.readFileSync(f) : null);
    const saved = read();
    const mocks = ["writeFileSync", "renameSync", "linkSync"].map(fail);
    try { assert.throws(() => setupLocal({ root, force, ...noOutput })); }
    finally { for (const mock of mocks) mock.mock.restore(); }
    assert.ok(read().every((b, i) => saved[i] ? saved[i].equals(b) : !b), "both original files must survive");
  }
});

for (const [part, slot] of [["recovery record", 1], ["relay settings", 2], ["device settings", 3]]) {
  test("a short write to the " + part + " preserves both previous configuration files", t => {
    const { root } = fixture(t);
    const { saveChanges } = require("../deploy/lib/local-config.cjs");
    const journal = path.join(root, ".pi-remote-setup.pending");
    const files = [path.join(root, "relay", "config.json"), path.join(root, ".env")];
    const before = [Buffer.from('{"name":"original"}'), Buffer.from("NAME=original\n")];
    const next = ['{"name":"updated"}', "NAME=updated\n"];
    for (let i = 0; i < files.length; i++) fs.writeFileSync(files[i], before[i]);
    const write = fs.writeFileSync;
    let writes = 0;
    const fault = t.mock.method(fs, "writeFileSync", (file, bytes, ...options) => {
      if (typeof file === "number" && ++writes === slot) bytes = Buffer.from(bytes).subarray(0, 4);
      return write(file, bytes, ...options);
    });
    try { assert.throws(() => saveChanges(journal, files, before, next), /incomplete|verif/i); }
    finally { fault.mock.restore(); }
    assert.ok(writes >= slot);
    assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
    assert.equal(fs.existsSync(journal), false);
    saveChanges(journal, files, before, next);
    assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), next);
  });
}

for (const edit of ["changed", "appeared", "disappeared"]) {
  test("setup starts no write if a later file " + edit + " since the review", t => {
    const { root } = fixture(t);
    const { saveChanges } = require("../deploy/lib/local-config.cjs");
    const journal = path.join(root, "recovery.pending");
    const files = [path.join(root, "one.cfg"), path.join(root, "two.cfg")];
    fs.writeFileSync(files[0], "old");
    if (edit !== "disappeared") fs.writeFileSync(files[1], "manual");
    const reviewed = [Buffer.from("old"), edit === "appeared" ? null : Buffer.from("original")];
    const write = t.mock.method(fs, "writeFileSync");
    try {
      assert.throws(() => saveChanges(journal, files, reviewed, ["new", "other"]), /changed|edited/i);
      assert.equal(write.mock.callCount(), 0);
    } finally { write.mock.restore(); }
    assert.equal(fs.readFileSync(files[0], "utf8"), "old");
    if (edit === "disappeared") assert.equal(fs.existsSync(files[1]), false);
    else assert.equal(fs.readFileSync(files[1], "utf8"), "manual");
    assert.equal(fs.existsSync(journal), false);
  });
}

test("a port change can be retried immediately after another editor saved the device file", t => {
  const { root, setup } = fixture(t);
  setup();
  const config = path.join(root, "relay/config.json");
  const file = path.join(root, ".env");
  const before = fs.readFileSync(config);
  const content = fs.readFileSync(file, "utf8") + "\n# user's note\n";
  const read = fs.readFileSync;
  let saved = false;
  const editor = t.mock.method(fs, "readFileSync", (name, ...options) => {
    const result = read(name, ...options);
    if (!saved && name === file) {
      saved = true;
      fs.writeFileSync(file, content);
    }
    return result;
  });
  const update = () => setup(["--ports=8701,8702"]);
  try { assert.throws(update, /changed|edited/i); }
  finally { editor.mock.restore(); }
  assert.equal(saved, true);
  assert.ok(fs.readFileSync(config).equals(before));
  assert.equal(fs.readFileSync(file, "utf8"), content);
  assert.equal(fs.existsSync(path.join(root, ".pi-remote-setup.pending")), false);
  update();
  assert.equal(JSON.parse(fs.readFileSync(config)).localPort, 8701);
  assert.match(fs.readFileSync(file, "utf8"), /# user's note\n$/);
});

test("setup verifies the entire published configuration before clearing the recovery record", t => {
  const { root } = fixture(t);
  const { recoverChanges, saveChanges } = require("../deploy/lib/local-config.cjs");
  const journal = path.join(root, ".pi-remote-setup.pending");
  const files = [path.join(root, "relay", "config.json"), path.join(root, ".env")];
  const next = ['{"name":"new"}', "NAME=new\n"];
  const link = fs.linkSync;
  const fault = t.mock.method(fs, "linkSync", (from, to) => {
    link(from, to);
    if (to === files[1]) fs.writeFileSync(files[0], "manual change");
  });
  try { assert.throws(() => saveChanges(journal, files, [null, null], next), /edited|changed/); }
  finally { fault.mock.restore(); }
  assert.equal(fs.readFileSync(files[0], "utf8"), "manual change");
  assert.ok(fs.existsSync(journal));
  assert.throws(() => recoverChanges(journal, files), /edited|changed/);
  fs.writeFileSync(files[0], next[0]);
  assert.equal(recoverChanges(journal, files), true);
  assert.equal(fs.existsSync(journal), false);
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), next);
});

test("an interrupted setup rejects a damaged recovery copy before changing any destination", t => {
  const { root } = fixture(t);
  const { recoverChanges, saveChanges } = require("../deploy/lib/local-config.cjs");
  const journal = path.join(root, ".pi-remote-setup.pending");
  const files = [path.join(root, "relay", "config.json"), path.join(root, ".env")];
  const before = [Buffer.from('{"config":true}'), Buffer.from("NAME=old\n")];
  const next = ['{"config":false}', "NAME=new\n"];
  files.forEach((file, i) => fs.writeFileSync(file, before[i]));
  const unlink = fs.unlinkSync;
  const fault = t.mock.method(fs, "unlinkSync", file => {
    if (file === journal) throw new Error("Interrupted cleanup");
    unlink(file);
  });
  try { assert.throws(() => saveChanges(journal, files, before, next), /Interrupted cleanup/); }
  finally { fault.mock.restore(); }
  const record = JSON.parse(fs.readFileSync(journal, "utf8"));
  fs.writeFileSync(files[1], before[1]);
  for (const damaged of [
    record.before[0].slice(0, -1) + "!",
    Buffer.from('{"config":null}').toString("base64"),
    record.before[0].slice(0, -4),
    null,
  ]) {
    fs.writeFileSync(journal, JSON.stringify({ ...record, before: [damaged, record.before[1]] }));
    assert.throws(() => recoverChanges(journal, files), /recovery record/i);
    assert.equal(fs.readFileSync(files[0], "utf8"), next[0]);
    assert.ok(fs.readFileSync(files[1]).equals(before[1]));
    assert.ok(fs.existsSync(journal));
  }
  fs.writeFileSync(journal, JSON.stringify(record));
  assert.equal(recoverChanges(journal, files), true);
  assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
});

test("setup keeps an unrelated recovery record that arrives during publication", t => {
  const { root } = fixture(t);
  const { saveChanges } = require("../deploy/lib/local-config.cjs");
  const journal = path.join(root, "recovery.pending");
  const files = [path.join(root, "one.cfg"), path.join(root, "two.cfg")];
  const link = fs.linkSync;
  const replace = t.mock.method(fs, "linkSync", (from, to) => {
    link(from, to);
    if (to === files[1]) fs.writeFileSync(journal, "replacement");
  });
  try { assert.throws(() => saveChanges(journal, files, [null, null], ["one", "two"]), /record changed/); }
  finally { replace.mock.restore(); }
  assert.equal(fs.readFileSync(journal, "utf8"), "replacement");
  assert.deepEqual(files.map(file => fs.readFileSync(file, "utf8")), ["one", "two"]);
});

test("malformed templates and linked files are not overwritten during recovery", t => {
  const { root } = fixture(t);
  const original = fs.readFileSync(path.join(root, ".env.example"), "utf8");
  for (const bad of [original + "\n PI_REMOTE_TOKEN =wrong\n", original.replace("PI_REMOTE_RELAY=", "PI_REMOTE_RELAY =")]) {
    fs.writeFileSync(path.join(root, ".env.example"), bad);
    assert.throws(() => setupLocal({root,...noOutput}), /template|example/);
    assert.equal(fs.existsSync(path.join(root, "relay/config.json")), false);
  }
  fs.writeFileSync(path.join(root, ".env.example"), original);
  if (process.platform !== "win32") {
    const target = path.join(root, "user-file");
    fs.writeFileSync(target, "user content");
    fs.symlinkSync(target, path.join(root, ".env"));
    assert.throws(() => setupLocal({root,force:true,...noOutput}), /regular file/);
    assert.equal(fs.readFileSync(target, "utf8"), "user content");
    assert.equal(fs.existsSync(path.join(root, "relay/config.json")), false);
  }
});

test("setup preview and read-only inspection do not change launchers, configs or installed dependencies", t => {
  const { root, agent, commands, logs, setup } = fixture(t);
  const snapshot = () => fs.readdirSync(root, { recursive: true }).map(name => [name, fs.statSync(path.join(root, name)).mtimeMs]);
  const before = snapshot();
  setup(["--plan"]);
  assert.deepEqual(snapshot(), before);
  assert.match(logs.join(" "), /Create local credentials/);
  assert.equal(commands.length, 0);
  setup();
  const profile = path.join(agent, "pi-remote.json");
  const settings = { ...JSON.parse(fs.readFileSync(profile)), autoAttach: false, keepFutureSettings: { a: true } };
  fs.writeFileSync(profile, JSON.stringify(settings));
  const after = snapshot();
  logs.length = 0;
  setup(["--check"]);
  setup();
  assert.deepEqual(snapshot(), after);
  assert.match(logs.join(" "), /Manual mode/);
  assert.equal(fs.readFileSync(profile, "utf8"), JSON.stringify(settings));
  const text = fs.readFileSync(path.join(root, ".env"), "utf8");
  assert.equal(text.match(/^PI_REMOTE_DEVICE_ID=/gm).length, 1);
});

test("a damaged runtime is repaired independently of developer packages and user credentials", t => {
  const { root, agent, run, setup } = fixture(t);
  setup();
  const file = path.join(root, "node_modules/ws/index.js");
  const env = path.join(root, ".env");
  const server = path.join(root, "relay/config.json");
  const local = path.join(root, "node_modules/local-work");
  fs.writeFileSync(local, "do not remove");
  const files = [env, server, local, path.join(agent, "pi-remote.json")];
  const prior = files.map(f => fs.readFileSync(f));
  const keep = () => files.forEach((file, i) => assert.ok(fs.readFileSync(file).equals(prior[i])));
  fs.writeFileSync(file, "module.exports = {}");
  assert.equal(runtimeReady(root, "8.22.0"), false);
  assert.throws(() => setup(["--check"]), /dependency/);
  assert.throws(() => prepareRuntime(root, () => { throw new Error("network unavailable"); }, () => {}), /network unavailable/);
  assert.throws(() => prepareRuntime(root, () => {}, () => {}), /load check/);
  assert.equal(fs.readFileSync(file, "utf8"), "module.exports = {}");
  keep();
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, "renameSync", function (from, to) {
    if (from.endsWith(path.join("node_modules", "ws")) && to === path.dirname(file)) throw new Error("rename failed");
    return rename.apply(fs, arguments);
  });
  try { assert.throws(() => prepareRuntime(root, run, () => {}), /rename failed/); }
  finally { stub.mock.restore(); }
  assert.equal(fs.readFileSync(file, "utf8"), "module.exports = {}");
  keep();
  setup();
  setup(["--check"]);
  keep();
  const backup = fs.readdirSync(root).find(f => f.startsWith(".personal-deps-"));
  assert.ok(backup);
  assert.equal(fs.readFileSync(path.join(root, backup, "previous-ws/index.js"), "utf8"), "module.exports = {}");
});

test("Pi probe verifies version and required commands without echoing failing CLI output", () => {
  const env = { PI_REMOTE_PI_BIN: process.execPath };
  const pi = (_, args) => ({ status: 0, stdout: args.includes("--help") ? "--mode --extension --model" : "1.10.0" });
  assert.equal(probePi(env, pi, "linux"), "1.10.0");
  for (const result of [
    { status: 1, stderr: "private-configuration" }, { status: 0, stdout: "private-configuration" },
    { status: 0, stdout: "9.9.9" }, { status: null, error: new Error("private-configuration") },
  ]) {
    assert.throws(() => probePi(env, () => result, "linux"), e => /Pi with extensions/.test(e.message) && !/private-configuration/.test(e.message));
  }
});

test("ambiguous identities, unusable ports and other profiles never cause an implicit reset", t => {
  const { root, agent, setup } = fixture(t);
  setup();
  const device = path.join(root, ".env");
  const server = path.join(root, "relay/config.json");
  const profile = path.join(agent, "pi-remote.json");
  const vars = fs.readFileSync(device, "utf8");
  const cfg = JSON.parse(fs.readFileSync(server));
  const original = JSON.parse(fs.readFileSync(profile));
  for (const [file, value] of [
    [device, vars + "PI_REMOTE_DEVICE_ID=other\n"], [device, vars + "PI_REMOTE_TOKEN=private-configuration\n"],
    [server, JSON.stringify({ ...cfg, localPort: 0 })], [server, JSON.stringify({ ...cfg, viewerPort: cfg.localPort })],
    [server, JSON.stringify({ ...cfg, viewerToken: "" })], [server, JSON.stringify({ ...cfg, localToken: "bad" })],
    [profile, JSON.stringify({ ...original, envFile: path.join(root, "other") })],
    [profile, JSON.stringify({ ...original, rootDir: path.dirname(root) })], [profile, "broken-private-configuration"],
  ]) {
    const before = fs.readFileSync(file);
    fs.writeFileSync(file, value);
    for (const args of [[], ["--check"], ["--plan"]]) {
      assert.throws(() => setup(args), e => !e.message.includes(cfg.localToken) && !/private-configuration/.test(e.message));
      assert.equal(fs.readFileSync(file, "utf8"), value);
    }
    fs.writeFileSync(file, before);
  }
  setup(["--check"]);
});

test("setup rejects incomplete source before issuing credentials or overwriting a Pi extension", t => {
  const { root, agent, setup } = fixture(t);
  const dest = path.join(agent, "extensions/pi-remote-sync.ts");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, "known prior build");
  for (const [target, source] of [
    ["extension/pi-remote-sync.ts", extension("export default )")],
    ["deploy/attach.cjs", "module.exports = {}"],
    ["relay/server.js", 'throw new Error("fixture private marker")'],
  ]) {
    const file = path.join(root, target);
    const previous = fs.readFileSync(file);
    fs.writeFileSync(file, source);
    assert.throws(() => setup(), /replace-extension/);
    assert.throws(() => setup(["--replace-extension"]), error => /does not parse|Cannot load/.test(error.message) && !error.message.includes("private marker"));
    assert.equal(fs.readFileSync(dest, "utf8"), "known prior build");
    assert.equal(fs.existsSync(path.join(root, ".env")), false);
    assert.equal(fs.existsSync(path.join(agent, "pi-remote.json")), false);
    fs.writeFileSync(file, previous);
  }
});

function releaseFixture(t) {
  const group = fixture(t);
  const { root, run, env } = group;
  const web = path.join(root, "web");
  const ui = path.join(root, "ui");
  const index = path.join(web, "index.html");
  const version = name => fs.writeFileSync(path.join(ui, "index.html"), name);
  const builds = [];
  const build = (cwd, args) => {
    if (args[0] !== "run") return run(cwd, args);
    const name = fs.readFileSync(path.join(cwd, "index.html"), "utf8");
    builds.push({ name, cwd });
    const dest = args.at(-1);
    fs.mkdirSync(path.join(dest, "assets"), { recursive: true });
    fs.writeFileSync(path.join(dest, "assets/entry-" + name + ".js"), "entry-" + name);
    fs.writeFileSync(path.join(dest, "assets/late-" + name + ".js"), "late-" + name);
    fs.writeFileSync(path.join(dest, "favicon.svg"), name);
    fs.writeFileSync(path.join(dest, "index.html"), '<title>Pi-Remote</title><meta name="pi-relay-protocol" content="5"><script src="/assets/entry-' + name + '.js"></script>');
  };
  const install = (args = [], runner = build) => configure({ root, env, args, write() {}, run: runner, inspectPi });
  version("first123");
  install();
  return { ...group, ui, web, index, version, builds, build, install, read: file => fs.readFileSync(file, "utf8") };
}

test("web lifecycle: preserve the previous build for an open tab, recover missing chunks offline and bound retained versions", t => {
  const { root, web, index, read, builds, install, version } = releaseFixture(t);
  const local = path.join(web, "mine.txt"), asset = name => path.join(web, "assets/late-" + name + ".js");
  fs.writeFileSync(local, "private customization");
  for (const action of ["deleted", "same-size edit"]) {
    if (action === "deleted") fs.unlinkSync(asset("first123"));
    else fs.writeFileSync(asset("first123"), "Xate-first123");
    assert.throws(() => install(["--check"]), /web/i);
    install([], () => assert.fail("local recovery must work offline"));
    assert.equal(read(asset("first123")), "late-first123");
  }
  version("next2222");
  assert.throws(() => install(["--check"]), /web/i);
  install();
  assert.match(read(index), /next2222/);
  assert.equal(read(asset("first123")), "late-first123");
  install(["--rollback-web"]);
  install();
  assert.match(read(index), /first123/);
  assert.equal(builds.length, 2);
  assert.equal(read(asset("next2222")), "late-next2222");
  install(["--rebuild"]);
  version("third333");
  install();
  assert.equal(fs.existsSync(asset("first123")), false, "retired asset is no longer served");
  assert.equal(read(asset("next2222")), "late-next2222");
  fs.writeFileSync(asset("next2222"), "user modified this");
  version("four4444");
  install();
  assert.equal(read(asset("next2222")), "user modified this");
  assert.equal(read(local), "private customization");
  assert.equal(fs.readdirSync(path.join(root, ".personal-web")).filter(n => /^[0-9a-f]{64}$/.test(n)).length, 2);
});

test("web rollback refuses a pre-installation site of unknown protocol without losing the old files", t => {
  const { root, setup } = fixture(t);
  const web = path.join(root, "web");
  const index = path.join(web, "index.html");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.writeFileSync(index, '<title>Pi-Remote</title><script src="/assets/app-old00000.js"></script>');
  fs.writeFileSync(path.join(web, "assets/app-old00000.js"), "old viewer");
  setup();
  const stateFile = path.join(root, ".personal-web/state.json");
  const before = fs.readFileSync(stateFile);
  const entry = fs.readFileSync(index);
  assert.throws(() => setup(["--rollback-web"]), /protocol 5.*kept/i);
  assert.deepEqual(fs.readFileSync(stateFile), before);
  assert.deepEqual(fs.readFileSync(index), entry);
  assert.equal(fs.readFileSync(path.join(web, "assets/app-old00000.js"), "utf8"), "old viewer");
  setup(["--check"]);
});

test("web rollback checks the target version even without sources and ignores an incompatible hold", t => {
  const { root, ui, read, index, install, version } = releaseFixture(t);
  const stateFile = path.join(root, ".personal-web/state.json");
  version("next2222");
  install();
  const state = JSON.parse(read(stateFile));
  const { source } = state.current;
  fs.renameSync(ui, ui + "-offline");
  for (const proto of [undefined, 4, "5", 6]) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, previous: { ...state.previous, proto } }));
    const before = read(stateFile);
    assert.throws(() => install(["--rollback-web"]), /protocol 5.*kept/i);
    assert.equal(read(stateFile), before);
    assert.match(read(index), /next2222/);
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.renameSync(ui + "-offline", ui);
  install(["--rollback-web"]);
  assert.match(read(index), /first123/);
  const old = JSON.parse(read(stateFile));
  assert.equal(old.hold, source);
  delete old.current.proto;
  fs.writeFileSync(stateFile, JSON.stringify(old));
  assert.throws(() => install(["--check"]), /web app/i);
  install();
  assert.match(read(index), /next2222/);
  install(["--check"]);
});

test("a mismatched viewer contract cannot be built or certified as a compatible rollback", t => {
  const { root, ui, read, index, install, builds } = releaseFixture(t);
  const stateFile = path.join(root, ".personal-web/state.json");
  const before = read(stateFile);
  const file = path.join(ui, "src/relay/data/contract.generated.ts");
  for (const version of [4, 6, null]) {
    if (version) fs.writeFileSync(file, "export const DATA_PROTOCOL = " + version + " as const\r\n");
    else fs.unlinkSync(file);
    assert.throws(() => install(["--rebuild"]), /web.*protocol 5/i);
    assert.equal(read(stateFile), before);
    assert.match(read(index), /first123/);
    assert.equal(builds.length, 1);
  }
});

test("web lifecycle: reject source changes during compilation and roll back a failed index rename", t => {
  const { web, root, index, read, build, install, version } = releaseFixture(t);
  const config = read(path.join(root, ".env"));
  const old = read(index);
  version("next2222");
  assert.throws(() => install([], (cwd, args) => {
    build(cwd, args);
    if (args[0] === "run") version("third333");
  }), /sources changed/);
  assert.equal(read(index), old);
  const original = fs.renameSync;
  const stub = t.mock.method(fs, "renameSync", function (from, to) {
    if (to === index) throw new Error("cannot switch entry");
    return original.apply(fs, arguments);
  });
  try { assert.throws(() => install(), /cannot switch/); }
  finally { stub.mock.restore(); }
  assert.equal(read(index), old);
  assert.equal(read(path.join(web, "favicon.svg")), "first123");
  assert.equal(read(path.join(root, ".env")), config);
  assert.equal(fs.existsSync(path.join(web, "assets/entry-third333.js")), false, "do not leak unpublished assets");
  install();
  assert.match(read(index), /third333/);
});

test("web lifecycle: failed UI dependency replacement cannot erase a developer's local modules", t => {
  const { root, ui, read, index, install, build, builds, version } = releaseFixture(t);
  const custom = path.join(ui, "node_modules/custom-package");
  fs.writeFileSync(custom, "local changes");
  fs.unlinkSync(path.join(ui, "node_modules/vite/bin/vite.js"));
  version("next2222");
  assert.throws(() => install([], (cwd, args) => {
    assert.notEqual(cwd, ui);
    assert.equal(args[0], "ci");
    throw new Error("offline");
  }), /offline/);
  assert.match(read(index), /first123/);
  install([], build);
  assert.notEqual(builds.at(-1).cwd, ui);
  assert.equal(read(custom), "local changes");
  assert.equal(fs.readdirSync(root).some(name => name.startsWith(".personal-build-")), false);
});

test("web lifecycle: previous version can be restored after a checkout loses required UI inputs", t => {
  const { ui, read, index, install, version } = releaseFixture(t);
  version("next2222");
  install();
  fs.unlinkSync(path.join(ui, "package-lock.json"));
  install(["--rollback-web"]);
  assert.match(read(index), /first123/);
  assert.throws(() => install(), /incomplete/);
});

test("web lifecycle: never displace an unrelated index or publish via linked asset trees", t => {
  const { root, setup } = fixture(t);
  const web = path.join(root, "web");
  const other = path.join(root, "unrelated");
  fs.mkdirSync(web);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(web, "index.html"), "personal homepage");
  assert.throws(() => setup(), /Unrecognized/);
  assert.equal(fs.readFileSync(path.join(web, "index.html"), "utf8"), "personal homepage");
  fs.unlinkSync(path.join(web, "index.html"));
  fs.symlinkSync(other, path.join(web, "assets"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => setup(), /link|asset/);
  assert.deepEqual(fs.readdirSync(other), []);
});

test("web lifecycle: restore one damaged copy from the other, rebuild only when both are untrustworthy", t => {
  const { root, web, read, install, builds } = releaseFixture(t);
  const state = JSON.parse(read(path.join(root, ".personal-web/state.json")));
  const cache = path.join(root, ".personal-web", state.current.id);
  const name = "assets/late-first123.js";
  const archive = path.join(cache, "web", name);
  fs.writeFileSync(archive, "broken");
  assert.throws(() => install(["--check"]), /web/i);
  install([], () => assert.fail("can recover from the intact web folder"));
  assert.equal(read(archive), "late-first123");
  fs.writeFileSync(archive, "broken");
  fs.writeFileSync(path.join(web, name), "also broken");
  install();
  assert.equal(read(archive), "late-first123");
  assert.equal(read(path.join(web, name)), "late-first123");
  assert.equal(builds.length, 2);
  fs.writeFileSync(path.join(cache, "files.json"), "damaged");
  assert.throws(() => install(["--check"]), /web/i);
  install(["--rebuild"]);
  install(["--check"]);
  assert.equal(builds.length, 3);
});

test("setup, preview and inspection agree on which profile Pi and the relay will load", t => {
  const { root, env, agent, setup, commands } = fixture(t);
  const alternate = path.join(root, "alternative.env");
  fs.writeFileSync(alternate, "PI_REMOTE_TOKEN=private-value");
  const override = path.join(agent, "pi-remote.env");
  fs.mkdirSync(agent);
  fs.copyFileSync(alternate, override);
  assert.throws(() => setup(), /pi-remote.env/);
  assert.equal(commands.length, 0);
  assert.ok(!fs.existsSync(path.join(root, ".env")));
  fs.unlinkSync(override);
  setup();
  const current = path.join(root, ".env");
  const bytes = fs.readFileSync(current);
  const paired = parseEnv(bytes.toString());
  for (const [key, value] of [
    ["PI_REMOTE_NO_AUTO_ENV", "1"], ["PI_REMOTE_ATTACH_FILE", alternate],
    ["PI_REMOTE_PI_ENV_FILE", alternate], ["PI_REMOTE_ENV", alternate], ["PI_REMOTE_ACCOUNT", "different"],
    ["PI_REMOTE_RELAY", "ws://127.0.0.1:8767"], ["PI_REMOTE_TOKEN", "private-value"], ["PI_REMOTE_DEVICE_ID", "other"],
    ["PI_REMOTE_VIEWER_PORT", "18761"], ["PI_REMOTE_VIEWER_HOST", "127.0.0.5"], ["PI_REMOTE_DATA_DIR", root],
  ]) {
    env[key] = value;
    for (const args of [["--check"], ["--plan"], []]) {
      assert.throws(() => setup(args), e => e.message.includes(key) && !e.message.includes("private-value"));
      assert.ok(fs.readFileSync(current).equals(bytes));
    }
    delete env[key];
  }
  fs.appendFileSync(current, "\nPI_CODING_AGENT_DIR=./other-profile\n");
  assert.throws(() => setup(), /PI_CODING_AGENT_DIR/);
  fs.writeFileSync(current, bytes);
  env.PI_REMOTE_TOKEN = paired.PI_REMOTE_TOKEN;
  env.PI_REMOTE_PI_ENV_FILE = current;
  fs.copyFileSync(alternate, override);
  setup(["--check"]);
});

test("relocation leaves all files untouched if a new path would split or trim a project", t => {
  const { root, setup, env, run } = fixture(t);
  setup();
  const files = ["relay/config.json", ".env", "profile/pi-remote.json"];
  const state = dir => files.map(name => fs.readFileSync(path.join(dir, name)));
  const before = state(root);
  for (const suffix of process.platform === "win32" ? [";new"] : [";new", " new "]) {
    const moved = root + suffix;
    fs.renameSync(root, moved);
    env.PI_CODING_AGENT_DIR = path.join(moved, "profile");
    try {
      assert.throws(() => configure({ root: moved, env, args: ["--relocate"], run, inspectPi, write() {} }), /PI_REMOTE_PROJECTS/);
      assert.ok(state(moved).every((bytes, i) => bytes.equals(before[i])));
    } finally { fs.renameSync(moved, root); }
  }
});

test("relative project entries keep their meaning when a checkout moves", t => {
  const { root, env, setup, run } = fixture(t);
  setup();
  const file = path.join(root, ".env");
  const update = fs.readFileSync(file, "utf8").replace(/^PI_REMOTE_PROJECTS=.*$/m, "PI_REMOTE_PROJECTS=.");
  fs.writeFileSync(file, update);
  const moved = root + ";moved";
  fs.renameSync(root, moved);
  t.after(() => fs.rmSync(moved, { recursive: true, force: true }));
  env.PI_CODING_AGENT_DIR = path.join(moved, "profile");
  const relocate = () => configure({ root: moved, env, args: ["--relocate"], run, inspectPi, write() {} });
  assert.throws(relocate, /PI_REMOTE_PROJECTS/);
  const next = path.join(moved, ".env");
  assert.equal(fs.readFileSync(next, "utf8"), update);
  // A sibling still resolves to a single folder. Disabled browsing is
  // an option, not a project path relative to the installation.
  fs.writeFileSync(next, update.replace(/^PI_REMOTE_PROJECTS=.*$/m, "PI_REMOTE_PROJECTS=..") + "\nPI_REMOTE_BROWSE_ROOTS=off\n");
  relocate();
  assert.equal(parseEnv(fs.readFileSync(next, "utf8")).PI_REMOTE_PROJECTS, "..");
});

test("a whole-install move preserves local identity, opt-outs, external paths and comments", t => {
  const { root, setup, agent, env, run } = fixture(t);
  setup();
  const file = path.join(root, ".env");
  const profile = path.join(agent, "pi-remote.json");
  const cfg = path.join(root, "relay", "config.json");
  const prior = JSON.parse(fs.readFileSync(cfg));
  prior.accountsDir = root + "-external";
  prior.webRoot = path.join(root, "web");
  fs.writeFileSync(cfg, "\uFEFF" + JSON.stringify(prior, null, 2).replace(/\n/g, "\r\n"));
  fs.writeFileSync(profile, JSON.stringify({ ...JSON.parse(fs.readFileSync(profile)), autoAttach: false, prefs: { b: 1 } }));
  fs.appendFileSync(file, "\n# " + root + "\n PI_REMOTE_BROWSE_ROOTS = '" + root + " ; " + root + "-other'  \nPI_REMOTE_LOG=./local.log\n");
  const orig = "\uFEFF" + fs.readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n");
  fs.writeFileSync(file, orig);
  const dest = root + (process.platform === "win32" ? " new $1" : " new $&");
  fs.renameSync(root, dest);
  t.after(() => fs.rmSync(dest, { force: true, recursive: true }));
  env.PI_CODING_AGENT_DIR = path.join(dest, "profile");
  const at = name => path.join(dest, name);
  const action = (...args) => configure({ root: dest, args, env, run, inspectPi, write() {} });
  const snapshot = () => ["relay/config.json", ".env", "profile/pi-remote.json"].map(f => fs.readFileSync(at(f), "utf8"));
  const before = snapshot();
  for (const arg of [[], ["--check"], ["--plan"]]) assert.throws(() => action(...arg), /--relocate/);
  fs.mkdirSync(root);
  assert.throws(() => action("--relocate"), /still exists/);
  fs.rmdirSync(root);
  fs.writeFileSync(at("profile/remote-attach.json"), JSON.stringify({ pid: process.pid }));
  assert.throws(() => action("--relocate"), /Stop the active/);
  fs.unlinkSync(at("profile/remote-attach.json"));
  const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock.js");
  const locks = acquireDataDirLock(at("data/rooms"));
  try { assert.throws(() => action("--relocate"), /already in use|relay is running/); }
  finally { releaseDataDirLock(locks); }
  assert.ok(snapshot().every((text, i) => text === before[i]));
  const original = fs.renameSync;
  let fault = true;
  fs.renameSync = function(from, to) {
    if (to === at(".env") && fault) { fault = false; throw new Error("injected write failure"); }
    return original.apply(this, arguments);
  };
  try { assert.throws(() => action("--relocate"), /injected write failure/); }
  finally { fs.renameSync = original; }
  assert.ok(snapshot().every((text, i) => text === before[i]));
  action("--relocate");
  const fixed = snapshot();
  const server = JSON.parse(fixed[0].slice(1)), installed = JSON.parse(fixed[2]);
  assert.equal(server.dataDir, at("data/rooms"));
  assert.equal(server.accountsDir, prior.accountsDir);
  assert.equal(server.webRoot, at("web"));
  for (const key of ["localToken", "viewerToken", "adminToken"]) assert.ok(prior[key] === server[key]);
  assert.ok(fixed[1] === orig.replace("PI_REMOTE_PROJECTS=" + root, () => "PI_REMOTE_PROJECTS=" + dest)
    .replace("'" + root + " ;", () => "'" + dest + " ;"));
  assert.equal(installed.autoAttach, false);
  assert.deepEqual(installed.prefs, { b: 1 });
  assert.equal(installed.attachScript, at("deploy/attach.cjs"));
  assert.equal(installed.envFile, at(".env"));
  action("--check");
  action("--relocate");
  action();
  assert.ok(snapshot().every((text, i) => text === fixed[i]));
  assert.ok(!fs.existsSync(root));
});

test("a relocated web root can be the only path that moved with the installation", t => {
  const { root, setup, env, run } = fixture(t);
  setup();
  const cfg = path.join(root, "relay/config.json");
  const values = JSON.parse(fs.readFileSync(cfg));
  const external = root + "-elsewhere";
  values.dataDir = path.join(external, "rooms");
  values.accountsDir = path.join(external, "accounts");
  values.webRoot = path.join(root, "web");
  fs.writeFileSync(cfg, JSON.stringify(values));
  const file = path.join(root, ".env");
  const current = fs.readFileSync(file, "utf8").replace("PI_REMOTE_PROJECTS=" + root, () => "PI_REMOTE_PROJECTS=" + external);
  assert.ok(!current.includes("PI_REMOTE_PROJECTS=" + root + "\n"));
  fs.writeFileSync(file, current);
  const dest = root + "-relocated";
  fs.renameSync(root, dest);
  t.after(() => fs.rmSync(dest, { force: true, recursive: true }));
  env.PI_CODING_AGENT_DIR = path.join(dest, "profile");
  const action = () => configure({ root: dest, args: ["--relocate"], env, run, inspectPi, write() {} });
  const moved = path.join(dest, "relay/config.json");
  fs.writeFileSync(moved, JSON.stringify({ ...values, webRoot: path.join(external, "web") }));
  assert.throws(action, /no paths pointing/);
  fs.writeFileSync(moved, JSON.stringify(values));
  action();
  assert.deepEqual(JSON.parse(fs.readFileSync(moved)), { ...values, webRoot: path.join(dest, "web") });
  assert.equal(fs.readFileSync(path.join(dest, ".env"), "utf8"), current);
  assert.equal(JSON.parse(fs.readFileSync(path.join(env.PI_CODING_AGENT_DIR, "pi-remote.json"))).rootDir, dest);
  assert.equal(fs.existsSync(root), false);
});

test("a personal installation with malformed storage paths reports the field before edits", async t => {
  const { root, setup, env } = fixture(t);
  setup();
  const cfg = path.join(root, "relay/config.json");
  const values = JSON.parse(fs.readFileSync(cfg));
  for (const field of ["dataDir", "accountsDir", "webRoot"]) {
    for (const bad of [{ privateName: "private-folder" }, "private-folder\u0000hidden"]) {
      const text = JSON.stringify({ ...values, [field]: bad });
      fs.writeFileSync(cfg, text);
      const report = await offlineDiagnosis(root, env);
      assert.equal(report.checks.find(item => item.id === "configuration").status, "fail");
      assert.equal(report.checks.find(item => item.id === "ports").status, "skip");
      assert.ok(!JSON.stringify(report).includes("private-folder"));
      for (const args of [["--plan"], ["--ports=8701,8702"]]) {
        assert.throws(() => setup(args), error => error.message.includes(field) && !error.message.includes("private-folder"));
        assert.equal(fs.readFileSync(cfg, "utf8"), text);
      }
    }
  }
});

test("extension sync validates the previous profile before replacing any extension", t => {
  const { root, env, agent, setup } = fixture(t);
  const { syncProfile } = require("../deploy/lib/sync-profile.cjs");
  setup();
  const file = path.join(agent, "pi-remote.json");
  const dst = path.join(agent, "extensions/pi-remote-sync.ts");
  fs.writeFileSync(dst, "installed");
  const valid = JSON.parse(fs.readFileSync(file));
  for (const invalid of ["bad-private-value", "null", JSON.stringify({ ...valid, version: 2 }),
    JSON.stringify({ ...valid, rootDir: path.dirname(root) }), JSON.stringify({ ...valid, envFile: path.join(root, "another.env") })]) {
    fs.writeFileSync(file, invalid);
    assert.throws(() => syncProfile({ root, env, write() {} }), e => !e.message.includes("bad-private-value"));
    assert.equal(fs.readFileSync(dst, "utf8"), "installed");
    assert.equal(fs.readFileSync(file, "utf8"), invalid);
  }
  const manual = "\uFEFF" + JSON.stringify({ ...valid, autoAttach: false, metadata: [1, 2, 3] });
  fs.writeFileSync(file, manual);
  assert.throws(() => syncProfile({ root, env, write() {} }), /replace-extension/);
  assert.equal(fs.readFileSync(dst, "utf8"), "installed");
  syncProfile({ root, env, write() {}, replaceExtension: true });
  assert.equal(fs.readFileSync(file, "utf8"), manual);
  setup(["--check"]);
});

test("personal LAN access uses a single explicit private viewer address and never widens the device listener", t => {
  const { root, env, agent, setup, commands } = fixture(t);
  setup();
  const file = path.join(root, "relay/config.json");
  const saved = fs.readFileSync(file);
  const original = JSON.parse(saved);
  assert.equal(original.personalAccess, "local");
  const beforeCommands = commands.length;
  const interfaces = {
    en0: [{ address: "192.168.12.3", family: 4 }],
    tunnel: [{ address: "10.16.0.8", family: "IPv4" }],
    nic: [{ address: "203.0.113.7", family: "IPv4" }, { address: "192.168.12.9", family: "IPv4", internal: true }],
    en1: [{ address: "172.24.0.15", family: "IPv4" }],
  };
  const logs = [];
  const change = arg => configure({ root, env, args: [arg], getInterfaces: () => interfaces, write: line => logs.push(line) });
  for (const address of ["", "127.0.0.1", "0.0.0.0", "10.192.5.1", "192.168.12.9", "172.32.0.7", "203.0.113.7", "::", "1.2.3.4"]) {
    assert.throws(() => change("--lan=" + address), /private|trusted/);
    assert.ok(fs.readFileSync(file).equals(saved));
  }
  assert.throws(() => change("--lan"), /Choose your trusted network/);
  assert.ok(fs.readFileSync(file).equals(saved));
  const marker = path.join(agent, "remote-attach.json");
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  assert.throws(() => change("--lan=172.24.0.15"), /Stop the active/);
  fs.unlinkSync(marker);
  delete interfaces.en1;
  change("--lan");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...original, personalAccess: "192.168.12.3" });
  change("--lan=10.16.0.8");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...original, personalAccess: "10.16.0.8" });
  fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  assert.throws(() => change("--ports=8101,8102"), /Stop the active/);
  change("--local-only");
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
  assert(logs.join().includes("withdrawn"));
  assert(!logs.join().includes(original.viewerToken));
  assert.equal(beforeCommands, commands.length);
});

for (const target of [".env", "relay/config.json", "profile/pi-remote.json"]) {
  test("personal setup preserves a non-UTF-8 " + target + " instead of rewriting it", async t => {
    const { root, setup, env, commands } = fixture(t);
    setup();
    const files = [".env", "relay/config.json", "profile/pi-remote.json"].map(f => path.join(root, f));
    const file = path.join(root, target);
    const field = "keep-this-label";
    const text = target === ".env" ? fs.readFileSync(file, "utf8") + "\n# 手册 " + field + "\n" :
      JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), note: field });
    const bytes = Buffer.from(text);
    bytes[bytes.indexOf(field)] = 0xff;
    fs.writeFileSync(file, bytes);
    const prior = files.map(name => fs.readFileSync(name));
    const count = commands.length;
    for (const args of [["--plan"], ["--check"], ["--ports=8701,8702"], ["--workspace=" + root]]) {
      assert.throws(() => setup(args), error => /UTF-8/.test(error.message) && !error.message.includes(field));
      assert.ok(files.every((name, index) => fs.readFileSync(name).equals(prior[index])));
      assert.equal(fs.existsSync(path.join(root, ".pi-remote-setup.pending")), false);
    }
    assert.equal(commands.length, count);
    const report = await offlineDiagnosis(root, env);
    const pi = report.checks.find(item => item.id === "pi");
    assert.equal(pi.status, target === ".env" ? "skip" : "ok");
    const id = target === "profile/pi-remote.json" ? "profile" : "configuration";
    const check = report.checks.find(item => item.id === id);
    assert.equal(check.status, "fail");
    assert.match(check.message + " " + check.action, /UTF-8/);
    assert.ok(!JSON.stringify(report).includes(field));
  });
}

test("the personal environment reader checks all duplicate assignments during the same parse", t => {
  const { root, setup } = fixture(t);
  setup();
  const file = path.join(root, ".env");
  const text = fs.readFileSync(file, "utf8");
  const actual = parseEnv(text);
  const { readPair } = require("../deploy/lib/personal-config.cjs");
  const key = "PI_REMOTE_DEVICE_ID", id = actual[key];
  const duplicate = value => "    " + key + " = " + value + "\r\n";
  for (const before of ["", duplicate(""), duplicate("'" + id + "'")]) {
    const old = "\uFEFF" + before + text + "\n# 客户端\r\nLABEL=\"x=y\"\n" + duplicate(id);
    fs.writeFileSync(file, old);
    const result = readPair(root, { requireIdentity: true });
    assert.equal(result.vars[key], id);
    assert.equal(result.vars.LABEL, "x=y");
    assert.equal(fs.readFileSync(file, "utf8"), old);
  }
  for (const tail of [duplicate(""), duplicate("different"), duplicate("different") + duplicate(id)]) {
    fs.writeFileSync(file, text + "\n" + tail);
    assert.throws(() => readPair(root), /Conflicting entries for PI_REMOTE_DEVICE_ID/);
  }
});

test("port change updates the device URL and viewer hint atomically without changing paths or secrets", t => {
  const { root, setup } = fixture(t);
  setup();
  const cfg = path.join(root, "relay/config.json");
  const env = path.join(root, ".env");
  const initial = JSON.parse(fs.readFileSync(cfg));
  const text = "\uFEFF" + (fs.readFileSync(env, "utf8").replace(/^PI_REMOTE_RELAY=.*$/m, '  PI_REMOTE_RELAY = "ws://127.0.0.1:7001"  ') +
    "\n# Keep 7002\nPI_REMOTE_LOCAL_PORT=7001\nPI_REMOTE_VIEWER_PORT=7002\n").replace(/\r?\n/g, "\r\n");
  fs.writeFileSync(env, text);
  for (const option of ["--ports=1,1", "--ports=0,88", "--ports=1,65536", "--ports=-1,123", "--ports=example", "--ports=1,02"]) {
    assert.throws(() => setup([option]), /two different ports/);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg)), initial);
  const rename = fs.renameSync;
  fs.renameSync = function(from, to) {
    if (to === env) throw new Error("test interruption");
    return rename.apply(this, arguments);
  };
  try { assert.throws(() => setup(["--ports=8701,8702"]), /test interruption/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg)), initial);
  assert.ok(fs.readFileSync(env, "utf8") === text);
  setup(["--ports=8701,8702"]);
  setup(["--check"]);
  assert.ok(fs.readFileSync(env, "utf8") === text.replace("127.0.0.1:7001", "127.0.0.1:8701")
    .replace("LOCAL_PORT=7001", "LOCAL_PORT=8701").replace("VIEWER_PORT=7002", "VIEWER_PORT=8702"));
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg)), { ...initial, localPort: 8701, viewerPort: 8702 });
});

test("personal diagnostics distinguish a storage backlog, a read delay and a recent recovery", async t => {
  const { root, env, setup } = fixture(t);
  setup();
  const { diagnose } = require("../deploy/lib/personal-diagnostics.cjs");
  const check = async (storage, other = {}) => {
    const report = await diagnose({
      root, env, nodeReady: true, inspectPi, probeTailscale: () => null, probeFirewall: () => null,
      inspect: async () => ({ state: "ready", webReady: true, storage, ...other }),
    });
    return report.checks.filter(item => item.id === "storage");
  };
  const waiting = { state: "pending", reads: 1, writes: 0, transcripts: 0, observedSeconds: 9 };
  const [delay] = await check(waiting, { metadataPending: true });
  assert.equal(delay.status, "warn");
  assert.match(delay.message, /1 read/);
  assert.match(delay.message, /9 s/);
  const [unsaved] = await check({ ...waiting, writes: 2, transcripts: 3 });
  assert.equal(unsaved.code, "storage_writes_pending");
  assert.equal(unsaved.status, "fail");
  assert.match(unsaved.message, /2 metadata writes/);
  assert.match(unsaved.message, /3 transcripts/);
  assert.match(unsaved.action, /before restarting/);
  const [recovered] = await check({ state: "cleared", observedSeconds: 70 });
  assert.equal(recovered.status, "info");
  assert.equal(recovered.code, "storage_cleared");
  assert.match(recovered.message, /70 s/);
  assert.deepEqual(await check(undefined), []);
  const [old] = await check(undefined, { metadataPending: true });
  assert.equal(old.code, "metadata_pending");
  assert.deepEqual(await check(waiting, { state: "conflict" }), []);
});

test("personal diagnostics identify a temporary computer directory failure even when the service is running", async t => {
  const { root, env, setup } = fixture(t);
  setup();
  const { diagnose } = require("../deploy/lib/personal-diagnostics.cjs");
  const probe = async unavailable => diagnose({
    root, env, nodeReady: true, inspectPi, probeTailscale: () => null, probeFirewall: () => null,
    inspect: async () => ({ state: "ready", webReady: true, deviceListUnavailable: unavailable }),
  });
  const report = await probe(true);
  assert.equal(report.checks.find(item => item.id === "ports")?.status, "ok");
  assert.equal(report.checks.find(item => item.code === "device_list_unavailable")?.status, "fail");
  assert.equal(report.ok, false);
  const restored = await probe(false);
  assert.ok(!restored.checks.some(item => item.code === "device_list_unavailable"));
});

test("personal diagnostics collect separate failures without copying user values, writing files or running an installer", async t => {
  const { root, env, agent, run, commands, setup } = fixture(t);
  setup();
  const secret = "private-invalid-value-123";
  fs.writeFileSync(path.join(agent, "settings.json"), secret);
  const ext = path.join(agent, "extensions/pi-remote-sync.ts");
  fs.writeFileSync(ext, "// " + secret);
  fs.writeFileSync(path.join(root, ".env"), "PI_REMOTE_TOKEN=" + secret);
  const snapshot = () => fs.readdirSync(root, { recursive: true }).map(name => {
    const st = fs.statSync(path.join(root, name));
    return [name, st.size, st.mode, st.mtimeMs];
  });
  const before = snapshot();
  const count = commands.length;
  const json = [];
  const report = await configure({
    root, env, run, args: ["--json", "--diagnose"], write: line => json.push(line),
    inspect: async () => ({ state: "offline" }), probeTailscale: () => null, probeFirewall: () => null,
    inspectPi() { throw new Error(secret); },
  });
  assert.deepEqual(JSON.parse(json[0]), report);
  assert.equal(json.length, 1);
  assert.equal(report.ok, false);
  assert.equal(report.format, "pi-remote-personal.v1");
  const failures = new Set(report.checks.filter(c => c.status === "fail").map(c => c.id));
  for (const id of ["pi", "configuration", "settings", "extension"]) assert.ok(failures.has(id), id);
  assert.equal(report.checks.find(c => c.id === "ports").status, "skip");
  assert.equal(report.failures, failures.size);
  assert.ok(!json[0].includes(secret) && !json[0].includes(root) && !json[0].includes("pi personal"));
  assert.equal(commands.length, count);
  assert.deepEqual(snapshot(), before);
  assert.throws(() => setup(["--diagnose", "--lan"]), /Use --diagnose alone/);
  assert.throws(() => setup(["--json"]), /incompatible options/);
});

test("Pi probes cannot initialize the user's auth or model store, including after a failed probe", t => {
  const { agent, env } = fixture(t);
  Object.assign(env, { PI_REMOTE_TOKEN: "personal", EXAMPLE_API_KEY: "key", PI_CODING_AGENT_SESSION_DIR: agent });
  const probes = new Set();
  const inspect = fail => (_cmd, args, options) => {
    for (const key of ["PI_REMOTE_TOKEN", "EXAMPLE_API_KEY", "PI_CODING_AGENT_SESSION_DIR"]) assert.equal(options.env[key], undefined);
    const temp = options.env.PI_CODING_AGENT_DIR;
    assert.notEqual(temp, agent);
    assert.equal(path.dirname(temp), options.cwd);
    probes.add(options.cwd);
    if (!args.includes("--help")) return { status: 0, stdout: "pi v1.10.0-private" };
    fs.mkdirSync(temp, { recursive: true });
    fs.writeFileSync(path.join(temp, "auth.json"), "{}");
    return { status: fail ? 1 : 0, stdout: "--extension --model --mode" };
  };
  assert.equal(probePi(env, inspect(false), "linux"), "1.10.0");
  assert.throws(() => probePi(env, inspect(true), "linux"), /cannot run Pi/);
  assert.equal(probes.size, 2);
  for (const dir of probes) assert.equal(fs.existsSync(dir), false);
  assert.equal(env.PI_CODING_AGENT_DIR, agent);
  assert.equal(fs.existsSync(agent), false);
});

test("diagnostics still print shareable JSON when a required local module is missing", t => {
  const { root, env } = fixture(t);
  const file = path.join(root, "deploy/personal.cjs");
  fs.copyFileSync(path.resolve(__dirname, "../deploy/personal.cjs"), file);
  const res = require("node:child_process").spawnSync(process.execPath, [file, "--diagnose", "--json"], {
    env: { ...process.env, ...env }, cwd: root, encoding: "utf8",
  });
  assert.equal(res.status, 1);
  assert.equal(res.stderr, "");
  assert.equal(JSON.parse(res.stdout).checks[0].code, "incomplete");
  assert.equal(res.stdout.includes("pi personal"), false);
});

function offlineDiagnosis(root, env) {
  return require("../deploy/lib/personal-diagnostics.cjs").diagnose({
    root, env, nodeReady: true, inspectPi,
    inspect: async () => ({ state: "offline" }), probeTailscale: () => null, probeFirewall: () => null,
  });
}

test("personal diagnostics retain independent checks when a Pi directory URL cannot be resolved", async t => {
  const { root, env } = fixture(t);
  const report = await offlineDiagnosis(root, { ...env, PI_CODING_AGENT_DIR: "file:///private-folder%ZZ" });
  const get = id => report.checks.find(item => item.id === id);
  assert.equal(get("profile").status, "fail");
  assert.match(get("profile").action, /PI_CODING_AGENT_DIR/);
  assert.equal(get("settings").status, "skip");
  assert.equal(get("extension").status, "skip");
  for (const id of ["source", "pi", "runtime", "web"]) assert.ok(get(id));
  assert.ok(!JSON.stringify(report).includes("private-folder"));
});

test("diagnostics agree with the computer settings reader on empty, damaged and oversize files", async t => {
  const { root, agent, env } = fixture(t);
  fs.mkdirSync(agent);
  const file = path.join(agent, "settings.json");
  const { attachReadJsonObjectFile } = require("../deploy/lib/config-bridge.cjs");
  const valid = '{"defaultProvider":"local","defaultModel":"sample"}';
  const damaged = Buffer.concat([Buffer.from('{"defaultProvider":"local","defaultModel":"'), Buffer.from([255]), Buffer.from('"}')]);
  for (const [body, expected] of [
    ["", "choose_model"], ["\uFEFF" + valid, "configured"], [damaged, "invalid"], [valid + " ".repeat(1024 * 1024), "invalid"],
  ]) {
    fs.writeFileSync(file, body);
    const read = () => attachReadJsonObjectFile(file, "settings.json");
    if (expected === "invalid") assert.throws(read);
    else assert.doesNotThrow(read);
    const report = await offlineDiagnosis(root, env);
    assert.equal(report.checks.find(item => item.id === "settings").code, expected);
    assert.ok(fs.readFileSync(file).equals(Buffer.from(body)));
  }
});

test("offline diagnostics respect Pi history overrides without reading or creating session files", async t => {
  const { root, agent, env } = fixture(t);
  fs.mkdirSync(agent);
  const settings = { defaultProvider: "local", defaultModel: "ready" };
  const file = path.join(agent, "settings.json");
  const missing = path.join(agent, "never-created");
  const issue = async (sessionDir, override) => {
    fs.writeFileSync(file, JSON.stringify({ ...settings, sessionDir }));
    const report = await offlineDiagnosis(root, { ...env, PI_CODING_AGENT_SESSION_DIR: override });
    assert.equal(report.checks.find(item => item.id === "settings").status, "ok");
    assert.doesNotMatch(JSON.stringify(report), /private-history|never-created/);
    return report.checks.find(item => item.id === "history_folder");
  };
  assert.equal((await issue(123)).status, "fail");
  assert.equal((await issue("file:///private-history%ZZ")).status, "fail");
  assert.equal((await issue("local-history", "file:///private-history%ZZ")).status, "fail");
  assert.equal((await issue(file)).code, "unavailable", "a regular file cannot hold session history");
  assert.equal(await issue(123, missing), undefined, "a valid environment override takes precedence");
  assert.equal(await issue("local-history"), undefined, "relative sessionDir belongs to each project");
  assert.equal(await issue(missing), undefined, "the first Pi session may create the directory");
  assert.ok(!fs.existsSync(missing));
});

test("equivalent home, file URL and absolute Pi paths agree across preview, check and diagnosis", async t => {
  const { pathToFileURL } = require("node:url");
  const { root, env, agent, setup } = fixture(t);
  setup();
  const history = path.join(root, "saved history");
  t.mock.method(os, "homedir", () => root);
  const envFile = path.join(root, ".env");
  fs.appendFileSync(envFile, "\nPI_CODING_AGENT_DIR=" + agent + "\nPI_CODING_AGENT_SESSION_DIR=" + history + "\n");
  const before = fs.readFileSync(envFile);
  env.PI_CODING_AGENT_DIR = pathToFileURL(agent).href;
  env.PI_CODING_AGENT_SESSION_DIR = "~/saved history";
  setup(["--plan"]);
  setup(["--check"]);
  const report = await offlineDiagnosis(root, env);
  assert.equal(report.checks.find(item => item.id === "environment").code, "matched");
  env.PI_CODING_AGENT_SESSION_DIR = pathToFileURL(history + "-other").href;
  assert.throws(() => setup(["--plan"]), /PI_CODING_AGENT_SESSION_DIR/);
  assert.deepEqual(fs.readFileSync(envFile), before);
});

test("folder reports detect a directory that still exists but can no longer be opened", t => {
  const { root, env } = fixture(t);
  const { describeFolders, folderOptions } = require("../deploy/lib/personal-folders.cjs");
  const folder = fs.realpathSync.native(root);
  const pick = ["--workspace=" + folder];
  const selected = folderOptions(pick, folder);
  const access = fs.accessSync;
  const modes = [];
  let available = false;
  const check = t.mock.method(fs, "accessSync", (directory, mode) => {
    if (directory !== folder) return access(directory, mode);
    modes.push(mode);
    if (!available) throw Object.assign(new Error("Unavailable folder"), { code: "EACCES" });
  });
  assert.throws(() => folderOptions(pick, folder), /unreadable/);
  const launch = describeFolders(folder, { ...selected, PI_REMOTE_BROWSE_ROOTS: "off" }, env);
  const browse = describeFolders(folder, { PI_REMOTE_BROWSE_ROOTS: folder }, env);
  assert.equal(launch.code, "unavailable");
  assert.equal(browse.code, "unavailable");
  assert.equal(modes.length, 3);
  assert.ok(modes.every(mode => mode === modes[0]));
  available = true;
  assert.equal(describeFolders(folder, selected, env).status, "info");
  assert.equal(modes.length, 4, "one check for a folder used for both launch and browsing");
  check.mock.restore();
});


test("folder summaries distinguish one listed project from an empty list without printing private paths", t => {
  const { root, env } = fixture(t);
  const { describeFolders } = require("../deploy/lib/personal-folders.cjs");
  const exact = PI_REMOTE_PROJECTS => describeFolders(root, {
    PI_REMOTE_PROJECTS, PI_REMOTE_SESSION_ACCESS: "projects", PI_REMOTE_BROWSE_ROOTS: "off",
  }, env).message;
  const one = exact(root);
  assert.match(one, /1 launch folder is configured/);
  assert.match(one, /limited to 1 exact project folder\./);
  assert.match(one, /Subfolders require their own entries/);
  assert.ok(!one.includes(root));
  assert.match(exact(""), /No sessions or usage are shared/);
  const ordinary = describeFolders(root, { PI_REMOTE_PROJECTS: root, PI_REMOTE_BROWSE_ROOTS: root }, env);
  assert.match(ordinary.message, /1 folder and its subfolders/);
  assert.match(ordinary.message, /shared from all projects/);
  assert.ok(!ordinary.message.includes(root));
});

test("personal workspace selection validates before install, preserves credentials and supports exact folders", async t => {
  const { root, setup, commands, logs } = fixture(t);
  const first = path.join(root, "Folder 一"), second = path.join(root, "Folder two");
  for (const folder of [first, second]) fs.mkdirSync(folder);
  const args = ["--workspace=Folder 一", "--workspace", "Folder two", "--workspace=" + first];
  const envFile = path.join(root, ".env");
  const relayFile = path.join(root, "relay/config.json");
  setup(["--plan", ...args]);
  assert.equal(commands.length, 0);
  assert.equal(fs.existsSync(envFile), false);
  assert.equal(fs.existsSync(relayFile), false);
  assert.ok(logs.some(line => line.includes("2 folders and their subfolders")));
  for (const bad of [["--workspace=missing"], ["--workspace="], ["--workspace=a;b"], ["--workspace", "--projects-only"], ["--check", ...args]]) {
    assert.throws(() => setup(bad));
  }
  assert.equal(commands.length, 0);
  setup(args);
  const expected = [first, second].map(f => fs.realpathSync.native(f)).join(";");
  const current = () => parseEnv(fs.readFileSync(envFile, "utf8"));
  assert.equal(current().PI_REMOTE_PROJECTS, expected);
  assert.equal(current().PI_REMOTE_BROWSE_ROOTS, expected);
  const previous = fs.readFileSync(relayFile);
  const token = current().PI_REMOTE_TOKEN;
  const device = current().PI_REMOTE_DEVICE_ID;
  const n = commands.length;
  const before = "\uFEFF# keep me\r\n" + fs.readFileSync(envFile, "utf8").replace(/\r?\n/g,"\r\n");
  fs.writeFileSync(envFile, before);
  setup(["--projects-only"]);
  assert.equal(commands.length,n);
  assert.equal(current().PI_REMOTE_BROWSE_ROOTS,"off");
  assert.equal(current().PI_REMOTE_SESSION_ACCESS,"projects");
  assert.equal(current().PI_REMOTE_PROJECTS, expected);
  assert.ok(logs.some(line => line.includes("limited to 2 exact project folders")));
  const restricted = fs.readFileSync(envFile);
  for (const bad of [["--projects-only","--session-access=all"], ["--session-access="],
    ["--session-access=others"], ["--session-access=projects", "--session-access=all"]]) {
    assert.throws(() => setup(bad));
    assert.ok(fs.readFileSync(envFile).equals(restricted));
  }
  setup(["--plan", "--session-access=all"]);
  assert.ok(fs.readFileSync(envFile).equals(restricted));
  assert.equal(token, current().PI_REMOTE_TOKEN);
  assert.equal(device, current().PI_REMOTE_DEVICE_ID);
  assert.ok(fs.readFileSync(envFile, "utf8").startsWith("\uFEFF# keep me\r\n"));
  setup(["--workspace=" + second]);
  assert.equal(current().PI_REMOTE_SESSION_ACCESS, "projects");
  assert.equal(current().PI_REMOTE_BROWSE_ROOTS, "off");
  setup(args);
  assert.ok(fs.readFileSync(relayFile).equals(previous));
  assert.ok(fs.readFileSync(envFile).equals(restricted));
  setup(["--session-access=all"]);
  assert.equal(current().PI_REMOTE_SESSION_ACCESS, "all");
  assert.equal(current().PI_REMOTE_BROWSE_ROOTS, "off");
  assert.equal(current().PI_REMOTE_PROJECTS, expected);
  assert.equal(token, current().PI_REMOTE_TOKEN);
  assert.equal(device, current().PI_REMOTE_DEVICE_ID);
  const beforeDiagnosis = fs.readFileSync(envFile, "utf8");
  assert.ok(!logs.join("\n").includes(token));
  if (process.platform !== "win32") assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  fs.rmdirSync(first);
  const report = await setup(["--diagnose", "--json"]);
  assert.equal(report.checks.find(c => c.id === "folders").code, "unavailable");
  assert.ok(!JSON.stringify(report).includes("Folder 一"));
  assert.equal(fs.readFileSync(envFile,"utf8"),beforeDiagnosis);
});

test("personal preview and first install inspect the Pi selected by the template, then keep the installed choice", t => {
  const { root, env, run, commands } = fixture(t);
  const template = path.join(root, ".env.example");
  const file = path.join(root, ".env");
  const original = fs.readFileSync(template, "utf8");
  const selected = path.resolve(root, "tools/Pi 一/pi");
  fs.writeFileSync(template, original + '\nPI_REMOTE_PI_BIN="./tools/Pi 一/pi"\n');
  const seen = [];
  const inspect = actual => {
    seen.push(actual.PI_REMOTE_PI_BIN);
    assert.equal(actual.PI_REMOTE_LABEL, undefined);
    return "1.10.0";
  };
  const install = args => configure({ root, env, run, args, inspectPi: inspect, write() {} });
  install(["--plan"]);
  assert.deepEqual(seen, [selected]);
  assert.deepEqual(commands, []);
  assert.ok(!fs.existsSync(file));
  install([]);
  assert.deepEqual(seen, [selected, selected]);
  const { loadConfig } = require("../deploy/lib/attach-env.cjs");
  assert.equal(loadConfig(file, env).piBin, selected);

  fs.writeFileSync(template, original + "\nPI_REMOTE_PI_BIN=./other/pi\n");
  for (const args of [["--plan"], [], ["--check"]]) install(args);
  assert.deepEqual(seen, Array(5).fill(selected));
  assert.equal(loadConfig(file, env).piBin, selected);
  assert.equal(env.PI_REMOTE_PI_BIN, process.execPath);
});

test("first install stops if the template changes after inspecting Pi", t => {
  const { root, env, run } = fixture(t);
  const template = path.join(root, ".env.example");
  const inspect = () => {
    fs.appendFileSync(template, "\nPI_REMOTE_PI_BIN=./other/pi\n");
    return "1.10.0";
  };
  assert.throws(() => configure({ root, env, run, inspectPi: inspect, write() {} }), /\.env\.example.*changed/i);
  for (const name of [".env", "relay/config.json", "profile/pi-remote.json"]) {
    assert.ok(!fs.existsSync(path.join(root, name)));
  }
});

test("all checks use the same file-selected Pi, without forwarding project secrets to the probe", async t => {
  const { root, env, run, setup } = fixture(t);
  setup();
  const file = path.join(root, ".env");
  fs.appendFileSync(file, '\nPI_REMOTE_PI_BIN="../private copy/pi"\n');
  const selected = path.resolve(root, "../private copy/pi");
  const { loadConfig, piChildEnv, resolvePiBinary } = require("../deploy/lib/attach-env.cjs");
  assert.equal(loadConfig(file, env).piBin, selected);
  assert.equal(piChildEnv(file, env).PI_REMOTE_PI_BIN, selected);
  assert.equal(resolvePiBinary(file, { PI_REMOTE_PI_BIN: "./other" }), path.resolve("./other"));
  assert.equal(resolvePiBinary(file, { HOME: root }, { PI_REMOTE_PI_BIN: "~/bin/pi" }), path.join(root, "bin/pi"));
  let count = 0;
  const inspect = actual => {
    ++count;
    assert.equal(actual.PI_REMOTE_PI_BIN, selected);
    assert.equal(actual.PI_REMOTE_TOKEN, undefined);
    return "1.9.1";
  };
  for (const args of [["--plan"], ["--check"], ["--diagnose", "--json"]]) {
    const result = await configure({ root, env, run, inspectPi: inspect, inspect: async () => ({ state: "offline" }), probeTailscale: () => null, probeFirewall: () => null, args, write: () => {} });
    if (result) assert.equal(result.checks.find(c => c.id === "pi").status, "ok");
  }
  assert.equal(count, 3);
  assert.equal(env.PI_REMOTE_PI_BIN, process.execPath);
  fs.writeFileSync(path.join(root, ".pi-remote-device.pending"), "{}");
  const report = await setup(["--diagnose", "--json"]);
  assert.equal(report.checks.find(c => c.id === "setup").code, "interrupted");
  assert.equal(fs.readFileSync(path.join(root, ".pi-remote-device.pending"), "utf8"), "{}");
});

test("setup warns only about a matching Pi package's declared minimum Node.js version", t => {
  const { inspectRuntime } = require("../deploy/lib/personal-runtime.cjs");
  const { root } = fixture(t);
  const bin = path.join(root, "pi");
  const entry = path.join(bin, "pi");
  fs.mkdirSync(bin);
  fs.writeFileSync(entry, "", { mode: 0o700 });
  const env = { PATH: bin, PI_REMOTE_PI_BIN: entry };
  const invoke = (_, args) => ({ status: 0, stdout: args.includes("--help") ? "--extension --model --mode" : "1.10.0" });
  const write = (node, version = "1.10.0") => {
    fs.writeFileSync(path.join(bin, "package.json"), JSON.stringify({
      name: "@earendil-works/pi-coding-agent", version, engines: { node },
    }));
  };
  const probe = () => inspectRuntime(env, invoke, "linux").warning;
  assert.equal(probe(), null);
  write(">=99.9.9");
  assert.ok(probe()?.includes("Node.js 99.9.9"));
  assert.equal(probePi(env, invoke, "linux"), "1.10.0");
  delete env.PI_REMOTE_PI_BIN;
  assert.ok(probe()?.includes("Node.js 99.9.9"));
  write(">=99.9.9", "0.1.1");
  assert.equal(probe(), null);
  write(">=" + process.versions.node);
  assert.equal(probe(), null);
  for (const constraint of [">=18.0.0", ">=99.9.9 || >=22", ">=99.9.9\nprivate data", { value: ">=99.9.9" }]) {
    write(constraint);
    assert.equal(probe(), null);
  }
});

test("personal web builds recover from missing compiler links and native loaders without changing a developer install", t => {
  const { root, env, run } = fixture(t);
  const ui = path.join(root, "ui");
  const modules = path.join(ui, "node_modules");
  const npmrc = path.join(ui, ".npmrc");
  const marker = path.join(root, "imported");
  const version = "8.22.0";
  const spec = { devDependencies: { typescript: version, vite: version } };
  const packages = { "": spec, "node_modules/vite": { version }, "node_modules/typescript": { version } };
  fs.writeFileSync(path.join(ui, "package.json"), JSON.stringify(spec));
  fs.writeFileSync(path.join(ui, "package-lock.json"), JSON.stringify({ packages }));
  fs.writeFileSync(npmrc, "omit=optional\nbin-links=false\n");
  const installed = [];
  let broken = false;
  const link = name => name + (process.platform === "win32" ? ".cmd" : "");
  const runner = (cwd, args) => {
    run(cwd, args);
    if (args[0] !== "ci" || path.basename(cwd) !== "ui") return;
    assert.ok(args.includes("--include=dev") && args.includes("--include=optional"));
    assert.ok(args.includes("--bin-links=true"));
    installed.push(cwd);
    const deps = path.join(cwd, "node_modules");
    fs.mkdirSync(path.join(deps, ".bin"), { recursive: true });
    for (const name of ["tsc", "vite"]) fs.writeFileSync(path.join(deps, ".bin", link(name)), "tool", { mode: 0o700 });
    fs.writeFileSync(path.join(deps, "vite", "index.js"), broken ? 'throw new Error("no native binding")' : "module.exports = {}");
  };
  const setup = (...args) => configure({ root, env, args, run: runner, inspectPi, write() {} });
  setup();
  assert.deepEqual(installed, [ui]);
  setup("--rebuild");
  assert.deepEqual(installed, [ui], "reuse a working locked install");
  const entry = path.join(modules, "vite/index.js");
  const bad = 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "checked"); throw new Error("incompatible binding")';
  fs.writeFileSync(entry, bad);
  const original = fs.readFileSync(path.join(root, "web/index.html"));
  setup("--plan");
  setup("--check");
  setup();
  assert(!fs.existsSync(marker), "read-only and unchanged installs never execute the web toolchain");
  broken = true;
  assert.throws(() => setup("--rebuild"), /Web build tools did not load/);
  assert(fs.existsSync(marker));
  assert.deepEqual(fs.readFileSync(path.join(root, "web/index.html")), original);
  broken = false;
  setup("--rebuild");
  assert.equal(fs.readFileSync(entry, "utf8"), bad);
  fs.writeFileSync(entry, "module.exports = {}");
  fs.unlinkSync(path.join(modules, ".bin", link("tsc")));
  setup("--rebuild");
  assert.equal(installed.length, 4);
  assert(installed.slice(1).every(dir => dir !== ui && !fs.existsSync(dir)));
  assert.equal(fs.readFileSync(npmrc, "utf8"), "omit=optional\nbin-links=false\n");
  assert(!fs.existsSync(path.join(modules, ".bin", link("tsc"))));
});

test("web compilation retries one installed tool failure with a separate output, but never retries interrupted or changing sources", t => {
  const { ui, web, read, index, version, build, install } = releaseFixture(t);
  const broken = () => Object.assign(new Error("compiler failed"), { code: "WEB_BUILD_FAILED" });
  version("retry222");
  const calls = [];
  install([], (cwd, args) => {
    calls.push([cwd, args[0]]);
    if (args[0] === "run" && cwd === ui) {
      const out = args.at(-1);
      fs.mkdirSync(out);
      fs.writeFileSync(path.join(out, "partial.js"), "partial");
      throw broken();
    }
    build(cwd, args);
  });
  assert.deepEqual(calls.map(([, cmd]) => cmd), ["run", "ci", "run"]);
  assert.notEqual(calls[1][0], ui);
  assert.equal(calls[1][0], calls[2][0]);
  assert(!fs.existsSync(path.join(web, "partial.js")));
  assert.match(read(index), /retry222/);

  version("retry333");
  const published = read(index);
  const tries = [];
  assert.throws(() => install([], (_cwd, args) => {
    tries.push(args[0]);
    throw new Error("interrupted");
  }), /interrupted/);
  assert.deepEqual(tries, ["run"]);
  assert.throws(() => install([], (_cwd, args) => {
    tries.push(args[0]);
    version("retry444");
    throw broken();
  }), /sources changed/);
  assert.deepEqual(tries, ["run", "run"]);
  assert.throws(() => install([], (cwd, args) => {
    tries.push(args[0]);
    if (args[0] === "run") throw broken();
    build(cwd, args);
  }), /compiler failed/);
  assert.deepEqual(tries, ["run", "run", "run", "ci", "run"]);
  assert.equal(read(index), published);
});

test("findPiPackageDir walks host paths even when caller passes another platform label", t => {
  const { findPiPackageDir } = require("../deploy/lib/attach-sysops.cjs");
  const { root } = fixture(t);
  const pkgDir = path.join(root, "pi-pkg");
  const bin = path.join(pkgDir, "dist", "cli.js");
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, "");
  fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent",
    version: "1.10.0",
    engines: { node: ">=99.9.9" },
  }));
  const other = process.platform === "win32" ? "linux" : "win32";
  const found = findPiPackageDir(bin, other);
  assert.equal(found?.version, "1.10.0");
  assert.equal(found?.minimumNode, "99.9.9");
});

test("paired-only setup distinguishes a reachable service from a configured device", async t => {
  const { root, env, setup, logs } = fixture(t);
  setup();
  const file = path.join(root, "relay/config.json");
  const original = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...original, deploymentMode:"tailscale", allowLegacyLocal:false }));
  logs.length = 0;
  setup();
  assert.match(logs.join("\n"), /attach\.cjs --link/);
  assert.doesNotMatch(logs.join("\n"), /Run pi in your project/);
  assert.throws(() => setup(["--check"]), /requires a paired device/);
  const report = await setup(["--diagnose", "--json"]);
  assert.equal(report.ok, false);
  const row = report.checks.find(c=>c.id==="pairing");
  assert.equal(row.status,"fail");
  assert.match(row.action,/--link/);
  assert(!JSON.stringify(report).includes(original.localToken));
  env.PI_REMOTE_ALLOW_LEGACY_LOCAL="true";
  setup(["--check"]);
  delete env.PI_REMOTE_ALLOW_LEGACY_LOCAL;
  fs.appendFileSync(path.join(root,".env"),"\nPI_REMOTE_DEVICE_TOKEN=synthetic-device-token\n");
  setup(["--check"]);
  const after = await setup(["--diagnose", "--json"]);
  assert.equal(after.checks.find(c=>c.id==="pairing").code, "configured");
  assert(!JSON.stringify(after).includes("synthetic-device-token"));
});

function bundledFixture(t) {
  const group = fixture(t);
  const { root } = group;
  const lib = require("../deploy/lib/personal-web.cjs");
  const web = path.join(root, "web");
  const receipt = path.join(root, "deploy", "web-build.json");
  const late = path.join(web, "assets/secondary-12345678.js");
  fs.mkdirSync(path.join(web, "assets"), { recursive: true });
  fs.writeFileSync(path.join(web, "index.html"), '<title>Pi-Remote</title><meta name="pi-relay-protocol" content="5"><script src="/assets/entry-bundle123.js"></script>');
  fs.writeFileSync(path.join(web, "assets/entry-bundle123.js"), "bundle");
  fs.writeFileSync(late, "secondary");
  fs.mkdirSync(path.join(root, "ui", "public"));
  for (const dir of [web, path.join(root, "ui/public")]) fs.writeFileSync(path.join(dir, "favicon.svg"), "mark");
  fs.writeFileSync(receipt, JSON.stringify(lib.bundleInventory(root)));
  return { ...group, web, late, receipt, lib };
}

test("the device archive avoids UI downloads on first run, preserves read-only plans and restores late chunks offline", t => {
  const { setup, commands, logs, root, late, lib } = bundledFixture(t);
  setup(["--plan"]);
  assert.match(logs.join("\n"), /Use the verified bundled web app/);
  assert.deepEqual(commands, []);
  assert.equal(fs.existsSync(path.join(root, ".personal-web")), false);
  setup();
  assert.equal(commands.filter(c => c.startsWith("ci ")).length, 1, "only the relay needs npm");
  assert.equal(fs.existsSync(path.join(root, "ui/node_modules")), false);
  assert.equal(lib.inspectWeb(root).ready, true);
  assert.throws(() => setup(["--rollback-web"]), /no previous web release/);
  fs.unlinkSync(late);
  const before = [...commands];
  setup();
  setup(["--check"]);
  assert.deepEqual(commands, before);
  assert.equal(fs.readFileSync(late, "utf8"), "secondary");
  setup(["--rebuild"]);
  assert.equal(commands.filter(c => c === "run build").length, 1);
  setup(["--rollback-web"]);
  assert.equal(fs.readFileSync(late, "utf8"), "secondary");
});

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTree(from, to);
    else fs.copyFileSync(from, to);
  }
}

function overlayDeviceArchive(t) {
  const group = bundledFixture(t);
  const { root, web, setup, receipt, lib } = group;
  setup();
  const original = lib.inspectWeb(root).state.current;
  const incoming = path.join(root, "incoming");
  copyTree(path.join(root, "ui"), path.join(incoming, "ui"));
  fs.writeFileSync(path.join(incoming, "ui/index.html"), "updated source");
  const next = path.join(incoming, "web");
  fs.mkdirSync(path.join(next, "assets"), { recursive: true });
  fs.writeFileSync(path.join(next, "index.html"), '<title>Pi-Remote</title><meta name="pi-relay-protocol" content="5"><script src="/assets/entry-second123.js"></script>');
  fs.writeFileSync(path.join(next, "assets/entry-second123.js"), "second entry");
  fs.writeFileSync(path.join(next, "assets/worker-second123.js"), "new worker");
  fs.writeFileSync(path.join(next, "favicon.svg"), "mark");
  const shipped = lib.bundleInventory(incoming);
  fs.writeFileSync(receipt, JSON.stringify(shipped));
  fs.writeFileSync(path.join(web, "operator-note.txt"), "keep this");
  // Extract over the existing directory, retaining old chunks and local files.
  for (const name of ["ui", "web"]) {
    copyTree(path.join(incoming, name), path.join(root, name));
  }
  return { ...group, original, shipped };
}

test("a verified device archive upgrades offline and retains the previous bundle without adopting local files", t => {
  const { root, web, setup, commands, logs, original, shipped, lib } = overlayDeviceArchive(t);
  const prior = commands.slice();
  const credentials = fs.readFileSync(path.join(root, ".env"));
  logs.length = 0;
  setup(["--plan"]);
  assert.match(logs.join("\n"), /verified bundled web app/);
  assert.equal(lib.inspectWeb(root).state.current.id, original.id);
  setup();
  setup(["--check"]);
  const active = lib.inspectWeb(root);
  assert.equal(active.state.current.id, shipped.id);
  assert.equal(active.state.previous.id, original.id);
  assert.deepEqual(active.files, shipped.files);
  assert.equal(fs.existsSync(path.join(root, "ui/node_modules")), false);
  setup(["--rollback-web"]);
  setup();
  setup(["--check"]);
  assert.equal(lib.inspectWeb(root).state.current.id, original.id);
  setup(["--rollback-web"]);
  assert.equal(lib.inspectWeb(root).state.current.id, shipped.id);
  assert.equal(fs.readFileSync(path.join(web, "operator-note.txt"), "utf8"), "keep this");
  assert.deepEqual(fs.readFileSync(path.join(root, ".env")), credentials);
  assert.deepEqual(commands, prior, "no further npm invocation for installation, rollback or repair");
});

test("an overlaid device bundle must identify the whole entry and match every shipped chunk", t => {
  const { root, web, setup, receipt, commands, shipped, original, lib } = overlayDeviceArchive(t);
  const { hash } = require("../deploy/lib/web-releases.cjs");
  for (const absent of ["index.html", "assets/entry-second123.js"]) {
    const files = shipped.files.filter(([name]) => name !== absent);
    fs.writeFileSync(receipt, JSON.stringify({ ...shipped, files, id: hash(JSON.stringify(files)) }));
    assert.equal(lib.inspectWeb(root).bundled, null);
  }
  fs.writeFileSync(receipt, JSON.stringify(shipped));
  fs.writeFileSync(path.join(web, "assets/worker-second123.js"), "bad worker");
  assert.equal(lib.inspectWeb(root).bundled, null);
  setup();
  assert.equal(commands.filter(command => command === "run build").length, 1);
  assert.equal(lib.inspectWeb(root).state.previous.id, original.id);
  setup(["--rollback-web"]);
  assert.equal(lib.inspectWeb(root).state.current.id, original.id);
  assert.equal(fs.readFileSync(path.join(web, "operator-note.txt"), "utf8"), "keep this");
});

for (const problem of ["late chunk", "missing icon", "changed source", "changed lock", "altered manifest", "broken receipt"]) {
  test("device bundle mismatch builds from source without offering a damaged rollback: " + problem, t => {
    const { root, setup, web, late, receipt, commands, lib } = bundledFixture(t);
    if (problem === "late chunk") fs.writeFileSync(late, "partial");
    if (problem === "missing icon") fs.unlinkSync(path.join(web, "favicon.svg"));
    if (problem === "changed source") fs.appendFileSync(path.join(root, "ui/index.html"), " ");
    if (problem === "changed lock") fs.appendFileSync(path.join(root, "ui/package-lock.json"), " ");
    if (problem === "broken receipt") fs.writeFileSync(receipt, "{");
    if (problem === "altered manifest") {
      const inventory = JSON.parse(fs.readFileSync(receipt, "utf8"));
      inventory.files[0][0] = "../.env";
      fs.writeFileSync(receipt, JSON.stringify(inventory));
    }
    assert.equal(lib.inspectWeb(root).bundled, null);
    setup();
    assert.equal(commands.filter(c => c === "run build").length, 1);
    const result = lib.inspectWeb(root);
    assert.equal(result.ready, true);
    assert.equal(result.state.previous, null);
    assert.ok(!result.files.some(([name]) => name.startsWith("assets/secondary")));
  });
}

test("a damaged local web manifest can be recovered from a matching device archive offline", t => {
  const { root, lib, setup, logs, web, late } = bundledFixture(t);
  setup();
  const { current } = lib.inspectWeb(root).state;
  const saved = path.join(root, ".personal-web", current.id);
  const manifestFile = path.join(saved, "files.json");
  const file = fs.readFileSync(manifestFile, "utf8");
  fs.writeFileSync(path.join(web, "operator-note.txt"), "keep this");
  fs.writeFileSync(manifestFile, "{");
  assert.throws(() => setup(["--check"]), /web/i);
  logs.length = 0;
  setup(["--plan"]);
  assert.equal(fs.readFileSync(manifestFile, "utf8"), "{", "the preview must not repair anything");
  assert.match(logs.join("\n"), /repair|verified bundled/i);
  lib.prepareWeb(root, false, assert.fail);
  assert.equal(lib.inspectWeb(root).ready, true);
  assert.deepEqual(lib.inspectWeb(root).state.current, current);
  assert.deepEqual(JSON.parse(fs.readFileSync(manifestFile)), JSON.parse(file));
  fs.unlinkSync(manifestFile);
  fs.unlinkSync(late);
  lib.prepareWeb(root, false, assert.fail);
  assert.equal(lib.inspectWeb(root).ready, true);
  assert.equal(fs.readFileSync(late, "utf8"), "secondary");
  assert.equal(fs.readFileSync(path.join(web, "operator-note.txt"), "utf8"), "keep this");
});

test("switching back to a source checkout with its own saved web build works offline", async t => {
  const { root, read, index, version, builds, install, ui, setup, logs, env } = releaseFixture(t);
  const lib = require("../deploy/lib/personal-web.cjs");
  version("second22");
  install();
  assert.match(read(index), /second22/);
  fs.rmSync(path.join(ui, "node_modules"), { recursive: true, force: true });
  version("first123");
  const offline = () => assert.fail("build and dependency download unavailable");
  const local = path.join(root, "web", "operator-note.txt");
  fs.writeFileSync(local, "leave this alone");
  const state = path.join(root, ".personal-web", "state.json");
  const before = read(state);
  setup(["--plan"]);
  assert.match(logs.join("\n"), /Restore the verified web build matching this checkout/);
  const report = await require("../deploy/lib/personal-diagnostics.cjs").diagnose({
    root, env, nodeReady: true, inspectPi, probeTailscale: () => null, probeFirewall: () => null,
    inspect: async () => ({ state: "offline" }),
  });
  assert.match(report.checks.find(item => item.id === "web").message, /ready to restore/);
  assert.equal(read(state), before);
  assert.match(read(index), /second22/);
  install([], offline);
  install(["--check"], offline);
  assert.match(read(index), /first123/);
  assert.equal(builds.length, 2);
  assert.equal(lib.inspectWeb(root).ready, true);
  version("second22");
  install([], offline);
  assert.match(read(index), /second22/);
  assert.equal(builds.length, 2);
  assert.equal(read(local), "leave this alone");
});

test("a rollback remains selected across identical restarts but expires after visiting the original source", t => {
  const { root, read, index, version, builds, build } = releaseFixture(t);
  const lib = require("../deploy/lib/personal-web.cjs");
  const rerun = () => lib.prepareWeb(root, false, assert.fail);
  version("second22");
  lib.prepareWeb(root, false, build);
  lib.restorePrevious(root, () => {});
  for (let attempt = 0; attempt < 2; attempt++) {
    rerun();
    assert.match(read(index), /first123/);
  }
  version("first123");
  rerun();
  assert.match(read(index), /first123/);
  version("second22");
  rerun();
  assert.match(read(index), /second22/);
  assert.equal(builds.length, 2);
  assert.equal(lib.inspectWeb(root).state.hold, undefined);
});

test("a lost manifest for a locally built web app recovers from the exact saved directory", t => {
  const { root, read, index, web, builds } = releaseFixture(t);
  const lib = require("../deploy/lib/personal-web.cjs");
  const { state } = lib.inspectWeb(root);
  const manifest = path.join(root, ".personal-web", state.current.id, "files.json");
  const names = JSON.parse(read(manifest));
  fs.writeFileSync(manifest, "broken");
  fs.unlinkSync(path.join(web, "assets/late-first123.js"));
  lib.prepareWeb(root, false, assert.fail);
  assert.deepEqual(JSON.parse(read(manifest)), names);
  assert.match(read(index), /first123/);
  assert.equal(read(path.join(web, "assets/late-first123.js")), "late-first123");
  assert.equal(builds.length, 1);
});

test("an archive without its private cached build can restore that exact release from matching public files", t => {
  const { root, web, lib } = bundledFixture(t);
  lib.prepareWeb(root, false, assert.fail);
  const { state } = lib.inspectWeb(root);
  fs.rmSync(path.join(root, ".personal-web", state.current.id), { recursive: true });
  fs.writeFileSync(path.join(web, "note.txt"), "operator");
  lib.prepareWeb(root, false, assert.fail);
  assert.equal(lib.inspectWeb(root).ready, true);
  assert.deepEqual(lib.inspectWeb(root).state, state);
  assert.equal(fs.readFileSync(path.join(web, "note.txt"), "utf8"), "operator");
});

test("a source build can replace a missing recovery directory from its exact live output offline", t => {
  const { root, web, run, receipt, lib } = bundledFixture(t);
  fs.unlinkSync(receipt);
  const build = path.join(root, "compiled");
  fs.renameSync(web, build);
  lib.prepareWeb(root, false, (dir, args) => {
    if (args[0] === "run") copyTree(build, args.at(-1));
    else run(dir, args);
  });
  const { state } = lib.inspectWeb(root);
  fs.rmSync(path.join(root, ".personal-web", state.current.id), { recursive: true });
  lib.prepareWeb(root, false, assert.fail);
  assert.equal(lib.inspectWeb(root).ready, true);
  assert.deepEqual(lib.inspectWeb(root).state, state);
});

test("automatic web reuse requires an exact verified checkout and respects a forced rebuild", t => {
  const { root, read, index, version, builds, build } = releaseFixture(t);
  const lib = require("../deploy/lib/personal-web.cjs");
  version("second22");
  lib.prepareWeb(root, false, build);
  version("first123");
  const stateFile = path.join(root, ".personal-web", "state.json");
  const state = JSON.parse(read(stateFile));
  const before = read(index);
  const prior = path.join(root, ".personal-web", state.previous.id, "web/assets/late-first123.js");
  const verifyFallback = () => {
    assert.equal(lib.inspectWeb(root).reusePrevious, false);
    assert.throws(() => lib.prepareWeb(root, false, () => { throw new Error("build required"); }), /build required/);
    assert.equal(read(index), before);
  };
  for (const field of [{ proto: 4 }, { source: "a".repeat(64) }, { dependencies: "b".repeat(64) }]) {
    fs.writeFileSync(stateFile, JSON.stringify({ ...state, previous: { ...state.previous, ...field } }));
    verifyFallback();
  }
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(prior, "wrong bytes");
  verifyFallback();
  fs.writeFileSync(prior, "late-first123");
  assert.equal(lib.inspectWeb(root).reusePrevious, true);
  const rename = fs.renameSync;
  const interrupted = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === index) throw new Error("entry busy");
    return rename(from, to);
  });
  try { assert.throws(() => lib.prepareWeb(root, false, assert.fail), /entry busy/); }
  finally { interrupted.mock.restore(); }
  assert.equal(read(index), before);
  assert.deepEqual(lib.inspectWeb(root).state, state);
  assert.equal(lib.inspectWeb(root).reusePrevious, true);
  lib.prepareWeb(root, true, build);
  assert.equal(builds.length, 3);
  assert.match(read(index), /first123/);
});

test("a recreated local manifest must match the exact release recorded before damage", t => {
  const { root, lib, web, late, receipt } = bundledFixture(t);
  lib.prepareWeb(root, false, assert.fail);
  const { state } = lib.inspectWeb(root);
  const saved = path.join(root, ".personal-web", state.current.id);
  fs.unlinkSync(path.join(saved, "files.json"));
  fs.writeFileSync(late, "changed");
  fs.copyFileSync(late, path.join(saved, "web", path.relative(web, late)));
  fs.writeFileSync(receipt, JSON.stringify(lib.bundleInventory(root)));
  assert.equal(lib.inspectWeb(root).repairInventory, false);
  assert.throws(() => lib.prepareWeb(root, false, () => { throw new Error("build required"); }), /build required/);
  assert.equal(fs.readFileSync(late, "utf8"), "changed");
  assert.ok(!fs.existsSync(path.join(saved, "files.json")));
});

test("Finder metadata cannot force a device archive to reinstall web dependencies or enter a published build", t => {
  const { root, web, lib, run } = bundledFixture(t);
  const metadata = ["ui/src", "ui/public", "web", "web/assets"].map(dir => path.join(root, dir, ".DS_Store"));
  for (const file of metadata) fs.writeFileSync(file, "Finder");
  assert.ok(lib.inspectWeb(root).bundled);
  lib.prepareWeb(root, false, assert.fail);
  for (const file of metadata) fs.appendFileSync(file, " changed");
  assert.equal(lib.inspectWeb(root).ready, true);
  lib.prepareWeb(root, true, (cwd, args) => {
    run(cwd, args);
    if (args[0] === "run") fs.writeFileSync(path.join(args.at(-1), "assets", ".DS_Store"), "staged");
  });
  assert.ok(!lib.inspectWeb(root).files.some(([name]) => name.endsWith(".DS_Store")));
  for (const file of metadata) assert.equal(fs.readFileSync(file, "utf8"), "Finder changed");
});

test("an incomplete bundle never overwrites a custom index or follows a receipt symlink", t => {
  const { root, web, receipt, lib } = bundledFixture(t);
  const custom = path.join(web, "index.html");
  fs.writeFileSync(custom, "personal site");
  assert.throws(() => lib.prepareWeb(root, false, () => assert.fail("unexpected build")), /Unrecognized web/);
  assert.equal(fs.readFileSync(custom, "utf8"), "personal site");
  if (process.platform === "win32") return;
  fs.unlinkSync(receipt);
  fs.symlinkSync(custom, receipt);
  assert.throws(() => lib.inspectWeb(root), /regular file/);
});

test("offline diagnosis reports only pending cleanup counts and never attempts recovery", async t => {
  const { root, env, setup } = fixture(t);
  const { SessionCleanup } = require("../relay/sessionCleanup.js");
  setup();
  const config = path.join(root, "relay/config.json");
  const account = "private-sample-owner";
  const file = path.join(root, ".env");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^PI_REMOTE_ACCOUNT=.*$/m, "PI_REMOTE_ACCOUNT=" + account));
  fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config)), accountsDir: "./storage elsewhere", accountId: account }));
  const base = path.join(root, "storage elsewhere");
  const queue = new SessionCleanup(base, account);
  const inspect = async () => {
    const report = await offlineDiagnosis(root, env);
    assert.equal(report.checks.find(c => c.id === "configuration").status, "ok");
    assert.equal(report.checks.find(c => c.id === "ports").code, "stopped");
    for (const label of [root, "storage elsewhere", account, "private-device", "private-session"]) assert.ok(!JSON.stringify(report).includes(label));
    return report.checks.find(c => c.id === "cleanup");
  };
  assert.equal(await inspect(), undefined);
  assert.equal(fs.existsSync(base), false);
  const other = new SessionCleanup(base, "different");
  assert.ok(other.begin("different", "other", ["other"]));
  assert.equal(await inspect(), undefined);
  assert.ok(queue.begin(account, "private-device", ["private-session", "second"]));
  const saved = fs.readFileSync(queue.file);
  const info = fs.statSync(queue.file);
  const pending = await inspect();
  assert.equal(pending?.status, "warn");
  assert.equal(pending?.code, "cleanup_pending");
  assert.match(pending.message, /2 sessions/);
  assert.match(pending.action, /restart|start/i);
  assert.match(pending.action, /do not delete/i);
  assert.deepEqual(fs.readFileSync(queue.file), saved);
  assert.equal(fs.statSync(queue.file).mtimeMs, info.mtimeMs);
  const doc = JSON.parse(saved);
  for (const bytes of [saved.subarray(0, 20), Buffer.from(JSON.stringify({ ...doc, accountId: "other" }))]) {
    fs.writeFileSync(queue.file, bytes);
    const damaged = await inspect();
    assert.equal(damaged?.status, "fail");
    assert.equal(damaged?.code, "cleanup_unreadable");
    assert.match(damaged.action, /preserve|keep/i);
    assert.deepEqual(fs.readFileSync(queue.file), bytes);
  }
  fs.writeFileSync(queue.file, JSON.stringify({ ...doc, entries: [] }));
  assert.equal(await inspect(), undefined);
  fs.writeFileSync(queue.file, JSON.stringify({ ...doc, entries: doc.entries.slice(0, 1) }));
  assert.match((await inspect()).message, /1 session\b/);
});

test("diagnosis does not read an active relay's cleanup journal", async t => {
  const { root, env, setup } = fixture(t);
  setup();
  const { SessionCleanup } = require("../relay/sessionCleanup.js");
  const queue = new SessionCleanup(path.join(root, "data/accounts"), "admin");
  assert.ok(queue.begin("admin", "desk", ["notes"]));
  const read = fs.readFileSync;
  let reads = 0;
  const observer = t.mock.method(fs, "readFileSync", (file, ...options) => {
    if (file === queue.file) reads++;
    return read(file, ...options);
  });
  try {
    for (const state of ["ready", "conflict"]) {
      const report = await require("../deploy/lib/personal-diagnostics.cjs").diagnose({
        root, env, nodeReady: true, inspectPi,
        inspect: async () => ({ state, webReady: true }), probeTailscale: () => null, probeFirewall: () => null,
      });
      assert.ok(!report.checks.some(c => c.id === "cleanup"));
    }
  } finally { observer.mock.restore(); }
  assert.equal(reads, 0);
});

test("personal diagnostics identify damaged local registrations without creating, repairing or revealing files", async t => {
  const { root, setup } = fixture(t);
  setup();
  const { safeKey } = require("../relay/index.js");
  const dir = path.join(root, "data", "accounts", safeKey("admin"));
  const verify = () => setup(["--diagnose", "--json"]);
  await verify();
  assert.ok(!fs.existsSync(dir), "diagnosis cannot create an account or start migration");
  fs.mkdirSync(dir, { recursive: true });
  const token = path.join(dir, "device-tokens.jsonl");
  const viewers = path.join(dir, "viewers.jsonl");
  const marker = "PRIVATE_DIAGNOSTIC_MARKER_12";
  fs.writeFileSync(token, '{"hash":"' + marker);
  fs.writeFileSync(viewers, JSON.stringify({ kind: "viewer", id: marker, viewerId: "different" }));
  const snapshot = file => [fs.readFileSync(file, "hex"), fs.statSync(file).mtimeMs];
  const computers = path.join(dir, "devices.jsonl");
  const accounts = path.join(dir, "..", "index.jsonl");
  fs.writeFileSync(computers, JSON.stringify({ kind: "device", id: marker, pairedAt: false }) + "\n");
  fs.writeFileSync(accounts, JSON.stringify({ kind: "account", id: "admin", contentKeyEstablished: marker }));
  const roster = [token, viewers, computers, accounts];
  const before = roster.map(snapshot);
  const result = await verify();
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.filter(c => c.code === "registration_invalid").map(c => c.id).sort(),
    ["account_records", "device_records", "token_records", "viewer_records"]);
  assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.deepEqual(roster.map(snapshot), before);
});

test("customized same-name entry appears in the plan and diagnostics before setup and requires a local replacement option", async t => {
  const { setup, root, agent, commands, logs } = fixture(t);
  const installed = path.join(agent, "extensions/pi-remote-sync.ts");
  const helper = path.join(agent, "extensions/local.ts");
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  fs.writeFileSync(installed, "// hand-maintained extension");
  fs.writeFileSync(helper, "// independent extension");
  const existing = () => {
    assert.equal(fs.readFileSync(installed, "utf8"), "// hand-maintained extension");
    assert.deepEqual(fs.readdirSync(agent), ["extensions"]);
    assert.equal(fs.existsSync(path.join(root, ".env")), false);
    assert.equal(fs.existsSync(path.join(root, "relay/config.json")), false);
    assert.equal(commands.length, 0);
  };
  setup(["--plan"]);
  assert.match(logs.at(-1), /would stop.*--replace-extension/);
  existing();
  const report = await setup(["--diagnose", "--json"]);
  const info = report.checks.find(check => check.id === "extension");
  assert.equal(info.code, "conflict");
  assert.match(info.action, /--replace-extension/);
  assert.ok(!JSON.stringify(info).includes(root));
  assert.throws(() => setup(), /--replace-extension/);
  assert.throws(() => setup(["--replace-extension", "--check"]), /alone or with --plan/);
  setup(["--replace-extension", "--plan"]);
  assert.ok(logs.some(line => line.includes("Back up the customized extension")));
  existing();

  setup(["--replace-extension"]);
  setup(["--check"]);
  const backup = fs.readdirSync(agent).filter(name => name.startsWith("pi-remote-extension-backup-"));
  assert.equal(backup.length, 1);
  assert.equal(fs.readFileSync(path.join(agent, backup[0], "entry.ts.bak"), "utf8"), "// hand-maintained extension");
  assert.equal(fs.readFileSync(helper, "utf8"), "// independent extension");
  assert.ok(logs.some(line => line.includes(path.join(agent, backup[0], "RESTORE.txt"))));
  assert.ok(!logs.some(line => line.includes("hand-maintained extension")));
});

test("a clean personal setup installs only locked production dependencies", t => {
  const { root, run } = fixture(t);
  const calls = [];
  prepareRuntime(root, (cwd, args) => { calls.push(args); run(cwd, args); }, () => {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "ci");
  assert(calls[0].includes("--ignore-scripts"));
  assert(calls[0].includes("--omit=dev"));
  assert(!calls[0].includes("--include=dev"));
  assert(runtimeReady(root, "8.22.0"));
});

function runtimeBundleFixture(t) {
  const setup = fixture(t);
  const archive = path.join(setup.root, "deploy", "runtime-ws.tgz");
  const lockPath = path.join(setup.root, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  const content = Buffer.from("a locked package for an isolated installer test");
  const integrity = "sha512-" + require("node:crypto").createHash("sha512").update(content).digest("base64");
  Object.assign(lock.packages["node_modules/ws"], {
    resolved: "https://registry.npmjs.org/ws/-/ws-8.22.0.tgz", integrity,
  });
  fs.writeFileSync(lockPath, JSON.stringify(lock));
  fs.writeFileSync(archive, content);
  return { ...setup, archive, content, lockPath, lock };
}

test("a packaged runtime seeds an isolated cache, never contacts the registry and reuses a checked install", t => {
  const { root, archive, content, run } = runtimeBundleFixture(t);
  const calls = [];
  const npm = (stage, args) => {
    calls.push(args[0]);
    assert.equal(path.dirname(stage), root);
    assert(args.includes("--offline") && args.includes("--ignore-scripts") && args.includes("--cache=./.runtime-cache"));
    if (args[0] === "cache") {
      assert.equal(args[1], "add");
      assert.deepEqual(fs.readFileSync(path.join(stage, args[2])), content);
      fs.writeFileSync(archive, "updated during install");
    } else {
      assert(args.includes("--omit=dev"));
      run(stage, args);
    }
  };
  assert.equal(prepareRuntime(root, npm, () => {}), true);
  assert.equal(prepareRuntime(root, assert.fail, () => {}), false);
  assert.deepEqual(calls, ["cache", "ci"]);
  assert(!fs.readdirSync(root).some(name => name.startsWith(".personal-deps-")));
});

for (const fault of ["wrong bytes", "unexpected URL", "wrong integrity", "directory", "link", "additional dependency"]) {
  test("a bundled runtime with " + fault + " stops before npm and leaves installed files unchanged", t => {
    const { root, archive, lockPath, lock } = runtimeBundleFixture(t);
    const bad = lock.packages["node_modules/ws"];
    const ws = path.join(root, "node_modules", "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "package.json"), "{}");
    if (fault === "additional dependency") lock.packages["node_modules/extra"] = { version: "1.0.0" };
    if (fault === "wrong bytes") fs.writeFileSync(archive, "truncated");
    if (fault === "unexpected URL") bad.resolved = "https://example.invalid/another-file";
    if (fault === "wrong integrity") bad.integrity = "sha512-invalid";
    if (fault === "directory" || fault === "link") {
      fs.unlinkSync(archive);
      if (fault === "directory") fs.mkdirSync(archive);
      else {
        try { fs.symlinkSync(lockPath, archive); }
        catch (error) { if (error.code === "EPERM") return t.skip("Symlink permissions unavailable"); throw error; }
      }
    }
    fs.writeFileSync(lockPath, JSON.stringify(lock));
    assert.throws(() => prepareRuntime(root, assert.fail, () => {}), /runtime archive/i);
    assert.equal(fs.readFileSync(path.join(ws, "package.json"), "utf8"), "{}");
    assert(!fs.readdirSync(root).some(name => name.startsWith(".personal-deps-")));
  });
}

test("failed offline installs preserve previous files, and a repair keeps only the recovery data", t => {
  const { root, run } = runtimeBundleFixture(t);
  const ws = path.join(root, "node_modules/ws");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "package.json"), "{}");
  const stages = () => fs.readdirSync(root).filter(name => name.startsWith(".personal-deps-"));
  let fault;
  const npm = (stage, args) => {
    if (args[0] === "cache") fs.mkdirSync(path.join(stage, ".runtime-cache"));
    if (args[0] === fault) throw new Error("interrupted");
    if (args[0] === "ci") run(stage, args);
  };
  for (fault of ["cache", "ci"]) {
    assert.throws(() => prepareRuntime(root, npm, () => {}), /interrupted/);
    assert.equal(fs.readFileSync(path.join(ws, "package.json"), "utf8"), "{}");
    assert.deepEqual(stages(), []);
  }
  fault = null;
  prepareRuntime(root, npm, () => {});
  assert(runtimeReady(root, "8.22.0"));
  assert.equal(stages().length, 1);
  const backup = path.join(root, stages()[0]);
  assert.equal(fs.readFileSync(path.join(backup, "previous-ws/package.json"), "utf8"), "{}");
  for (const file of [".runtime-cache", "ws.tgz", "verified-ws"]) assert(!fs.existsSync(path.join(backup, file)));
});

test("server-only runtime setup shares the personal installer lock and never configures a Pi profile", t => {
  const { setupRuntime } = require("../deploy/setup-runtime.cjs");
  const { withProcessLock } = require("../relay/dirLock.js");
  const { root, agent, run } = fixture(t);
  const lock = path.join(root, ".personal-setup.lock");
  withProcessLock(lock, () => {
    assert.throws(() => setupRuntime(root, assert.fail), { code: "LOCK_BUSY" });
  });
  assert.equal(fs.existsSync(lock), false);
  prepareRuntime(root, run, () => {});
  const messages = [];
  setupRuntime(root, line => messages.push(line));
  assert.match(messages.join("\n"), /ready/);
  for (const file of [agent, lock, path.join(root, ".env"), path.join(root, "relay/config.json")]) assert(!fs.existsSync(file));
});

for (const repair of [false, true]) {
  test("personal " + (repair ? "repair" : "first install") + " retries the verified runtime after a failed rename without npm", t => {
    const { root, run, logs } = fixture(t);
    const modules = path.join(root, "node_modules");
    const target = repair ? path.join(modules, "ws") : modules;
    if (repair) {
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "package.json"), "{}");
      fs.writeFileSync(path.join(modules, "other"), "untouched");
    }
    const write = text => logs.push(text);
    const rename = fs.renameSync;
    let interrupted = false;
    const stub = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === target && !interrupted) {
        interrupted = true;
        throw Object.assign(Error("interrupted publication"), { code: "EIO" });
      }
      return rename(from, to);
    });
    try { assert.throws(() => prepareRuntime(root, run, write), /interrupted publication/); }
    finally { stub.mock.restore(); }
    assert.ok(interrupted);
    if (repair) assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{}");
    else assert.ok(!fs.existsSync(modules));
    const offline = () => assert.fail("already verified, npm is offline");
    assert.equal(prepareRuntime(root, offline, write), true);
    assert.ok(runtimeReady(root, "8.22.0"));
    assert.equal(prepareRuntime(root, offline, write), false);
    assert.equal(logs.filter(text => /Recovered the verified relay dependency/.test(text)).length, 1);
    const saved = fs.readdirSync(root).filter(name => name.startsWith(".personal-deps-"));
    if (repair) {
      assert.equal(saved.length, 1);
      assert.equal(fs.readFileSync(path.join(modules, "other"), "utf8"), "untouched");
      assert.equal(fs.readFileSync(path.join(root, saved[0], "previous-ws/package.json"), "utf8"), "{}");
      assert.ok(!fs.existsSync(path.join(root, saved[0], "verified-ws")));
    } else assert.deepEqual(saved, []);
  });
}

test("runtime publication rechecks the exact package inputs before changing an installation", t => {
  const { root, run } = fixture(t);
  const target = path.join(root, "node_modules", "ws");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "package.json"), "{}");
  const lock = path.join(root, "package-lock.json");
  const update = (stage, args) => {
    run(stage, args);
    const current = JSON.parse(fs.readFileSync(lock, "utf8"));
    current.packages["node_modules/ws"].version = "8.23.0";
    fs.writeFileSync(lock, JSON.stringify(current));
  };
  assert.throws(() => prepareRuntime(root, update, () => {}), /changed/i);
  assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{}");
  assert.ok(!fs.readdirSync(root).some(name => name.startsWith(".personal-deps-")));
});

test("a resumed runtime cannot replace a dependency if the checkout changes during the load probe", t => {
  const { root, run } = fixture(t);
  const stage = fs.mkdtempSync(path.join(root, ".personal-deps-"));
  const target = path.join(root, "node_modules", "ws");
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "package.json"), "{}");
  const lock = path.join(root, "package-lock.json");
  const initial = fs.readFileSync(lock, "utf8");
  for (const file of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(root, file), path.join(stage, file));
  run(stage, ["ci"]);
  fs.writeFileSync(path.join(stage, "verified-ws"), "8.22.0");
  const offline = () => assert.fail("no dependency downloads");
  const active = path.join(stage, "node_modules", "ws", "package.json");
  const read = fs.readFileSync;
  const probe = t.mock.method(fs, "readFileSync", (file, ...args) => {
    if (file === active) fs.writeFileSync(lock, initial + "\n");
    return read(file, ...args);
  });
  try { assert.throws(() => prepareRuntime(root, offline, () => {}), /changed/i); }
  finally { probe.mock.restore(); }
  assert.equal(fs.readFileSync(path.join(target, "package.json"), "utf8"), "{}");
  assert.ok(fs.existsSync(active), "keep the verified candidate for a matching checkout");
  fs.writeFileSync(lock, initial);
  assert.equal(prepareRuntime(root, offline, () => {}), true);
  assert.ok(runtimeReady(root, "8.22.0"));
});

test("retry skips incomplete or outdated stages, restores a previous package and keeps unrelated files", t => {
  const { root, run } = fixture(t);
  const stage = fs.mkdtempSync(path.join(root, ".personal-deps-"));
  const old = path.join(stage, "previous-ws");
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, "private-note"), "keep");
  fs.mkdirSync(path.join(root, "node_modules"));
  for (const file of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(root, file), path.join(stage, file));
  run(stage, ["ci"]);
  const publish = () => prepareRuntime(root, () => { throw new Error("no connection"); }, () => {});
  assert.throws(publish, /no connection/, "a partial stage is not a verified install");
  const marker = path.join(stage, "verified-ws");
  fs.writeFileSync(marker, "8.22.0");
  const lock = path.join(stage, "package-lock.json");
  fs.appendFileSync(lock, "\n");
  assert.throws(publish, /no connection/, "even an equal version needs matching package inputs");
  fs.copyFileSync(path.join(root, "package-lock.json"), lock);
  const pkg = path.join(stage, "node_modules", "ws", "index.js");
  const saved = fs.readFileSync(pkg);
  fs.writeFileSync(pkg, "module.exports={}");
  assert.throws(publish, /no connection/, "the candidate must still pass its runtime check");
  fs.writeFileSync(pkg, saved);
  fs.writeFileSync(path.join(stage, "other"), "saved outside the installation");
  assert.equal(publish(), true);
  assert.equal(fs.readFileSync(path.join(stage, "other"), "utf8"), "saved outside the installation");
  assert.equal(fs.readFileSync(path.join(old, "private-note"), "utf8"), "keep");
  assert.ok(!fs.existsSync(marker));
  assert.ok(runtimeReady(root, "8.22.0"));
});
