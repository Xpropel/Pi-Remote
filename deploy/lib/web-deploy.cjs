"use strict";
// One build and upload path for both shell entry points. This client never
// sends an .env file, credentials, an SSH target or a verification URL as
// arguments to a remote script.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { isIP } = require("node:net");
const { spawn, spawnSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const { once } = require("node:events");
const { digest, inventory, checks, verify } = require("./web-deploy-host.cjs");
const root = path.resolve(__dirname, "..", "..");

const usage = [
  "Deploy the Pi Remote viewer to a private Linux server.",
  "  deploy-web.sh --server user@host [--viewer-base https://viewer.example/]",
  "  deploy-web.sh --server ssh-alias --rollback",
  "  deploy-web.sh --server ssh-alias --recover",
  "  deploy-web.sh --plan",
  "PowerShell accepts -Server, -ViewerBase, -Rollback, -Recover and -Plan.",
  "Default verification uses the remote loopback listener. Only an explicit",
  "viewer base is checked from this computer. Do not put credentials in a URL.",
].join("\n");

function parse(args) {
  const seen = new Set();
  const options = { action: "install", server: "", base: "", plan: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (["-h", "--help", "-Help"].includes(arg)) return { help: true };
    const [field, ...rest] = arg.split("=");
    const name = ({ "--server": "server", "-Server": "server", "--viewer-base": "base", "-ViewerBase": "base",
      "--rollback": "rollback", "-Rollback": "rollback", "--recover": "recover", "-Recover": "recover",
      "--plan": "plan", "-Plan": "plan" })[field];
    if (typeof name !== "string" || seen.has(name)) throw new Error("Unknown or repeated deployment option.");
    seen.add(name);
    if (name === "server" || name === "base") {
      const value = rest.length ? rest.join("=") : args[++i];
      if (!value || value.startsWith("-")) throw new Error("Missing or invalid deployment argument.");
      options[name] = value;
    } else {
      if (rest.length) throw new Error("A switch does not take an argument.");
      if (name === "plan") options.plan = true;
      else options.action = name;
    }
  }
  if ((seen.has("rollback") && seen.has("recover")) || (options.plan && options.action !== "install") ||
      (options.base && options.action === "recover")) throw new Error("Choose one deployment action.");
  const server = options.server;
  const alias = /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
  const ipv6 = server.match(/^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?(?:\[([a-f0-9:]+)\]|([a-f0-9:]+))$/i);
  if (ipv6 && isIP(ipv6[2] || ipv6[3]) === 6) options.server = (ipv6[1] || "") + (ipv6[2] || ipv6[3]);
  else if (!(options.plan && !server) && (!alias.test(server) || /your-server-ip/i.test(server))) {
    throw new Error("Provide --server user@host or a configured SSH alias.");
  }
  if (options.base) {
    let url;
    try { url = new URL(options.base); } catch {}
    if (!url || !/^https?:\/\//i.test(options.base) || url.username || url.password || !url.host ||
        /[<>\s\\?#]|your-server-ip|token=/i.test(options.base)) {
      throw new Error("Use an HTTP(S) viewer URL without credentials, query parameters or fragments.");
    }
    options.base = url.href.replace(/\/+$/, "");
  }
  return options;
}

function build(work) {
  const ui = path.join(root, "ui");
  const output = path.join(work, "web");
  for (const [name, ...args] of [["typescript/bin/tsc", "-b"], ["vite/bin/vite.js", "build", "--outDir", output]]) {
    const file = path.join(ui, "node_modules", ...name.split("/"));
    if (!fs.existsSync(file)) throw new Error("Install the web build tools with npm --prefix ui ci first.");
    const result = spawnSync(process.execPath, [file, ...args], { cwd: ui, stdio: "inherit" });
    if (result.status !== 0) throw new Error("The web build failed. No files were sent.");
  }
  for (const name of ["verify.html", "verify.js"]) {
    const verifier = path.join(root, "deploy", name);
    if (!fs.lstatSync(verifier).isFile()) throw new Error("A regular " + name + " is required.");
    fs.copyFileSync(verifier, path.join(output, name), fs.constants.COPYFILE_EXCL);
  }
  return pack(work);
}

function pack(work) {
  const dir = path.join(work, "web");
  const files = inventory(dir);
  const samples = checks(dir, files);
  const file = path.join(work, "web.tar.gz");
  const result = spawnSync("tar", ["-czf", file, "-C", work, "web"], {
    env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: "inherit",
  });
  if (result.status !== 0 || !fs.statSync(file).size) throw new Error("Packing the web build failed.");
  return { archive: fs.readFileSync(file), samples, count: files.length };
}

// A single SSH channel carries the checked runner, the archive and the
// final decision. All interpolated values in the remote command are enums,
// byte lengths or locally computed digests. No public /tmp upload names.
function bootstrap(action, route, runner, archive) {
  if (!["install", "recover", "rollback"].includes(action) || !["external", "loopback"].includes(route)) {
    throw new Error("Invalid web action.");
  }
  const receive = (name, bytes) => [
    `head -c ${bytes.length} > "$work/${name}"`,
    `printf '%s  %s\\n' ${digest(bytes)} "$work/${name}" | sha256sum --status -c - || { echo 'Upload verification failed.' >&2; exit 1; }`,
  ];
  return [
    "set -eu", "umask 077", 'app="${PI_REMOTE_APP_DIR:-/opt/pi-remote/app}"',
    'test -d "$app" && test ! -L "$app" || { echo "Check the remote application directory." >&2; exit 1; }',
    'cd "$app"', 'work=$(mktemp -d .web-upload.XXXXXXXXXX)',
    'trap \'rm -rf -- "$work"\' EXIT',
    ...receive("web-deploy-host.cjs", runner), ...receive("web.tar.gz", archive),
    'exec 9<.', 'flock -n 9 || { echo "Another deployment is in progress." >&2; exit 1; }',
    `"\${PI_REMOTE_SERVICE_NODE:-node}" "$work/web-deploy-host.cjs" ${action} ${route}`,
  ].join("; ");
}

async function transfer(options, bundle = { archive: Buffer.alloc(0) }) {
  const runner = fs.readFileSync(path.join(__dirname, "web-deploy-host.cjs"));
  const route = options.base ? "external" : "loopback";
  const command = bootstrap(options.action, route, runner, bundle.archive);
  // OpenSSH parses this option again and treats spaces as separators
  // between host files. Pass a constant relative to the deployment folder.
  const ssh = spawn("ssh", ["-T", "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=./known_hosts",
    options.server, command], { cwd: path.resolve(__dirname, ".."), stdio: ["pipe", "pipe", "inherit"] });
  const finished = once(ssh, "close").catch(() => [1]);
  const lines = createInterface({ input: ssh.stdout, crlfDelay: Infinity });
  let error, confirmed = false, ok = false;
  ssh.stdin.on("error", () => { error ??= new Error("The upload channel closed unexpectedly."); });
  ssh.stdin.write(runner);
  ssh.stdin.write(bundle.archive);
  if (options.action === "recover") ssh.stdin.end();
  for await (const line of lines) {
    if (line.startsWith("VERIFY ")) {
      try {
        if (confirmed || options.action === "recover") throw new Error("Unexpected verification request.");
        const samples = JSON.parse(line.slice(7));
        if (bundle.samples && JSON.stringify(samples) !== JSON.stringify(bundle.samples)) {
          throw new Error("The server did not stage the expected build.");
        }
        if (options.base) await verify(options.base, samples);
        confirmed = true;
        ssh.stdin.end("COMMIT\n");
      } catch (failure) {
        error = failure;
        ssh.stdin.end("ABORT\n");
      }
    } else {
      if (line === "OK " + options.action) ok = true;
      console.log(line);
    }
  }
  const [code] = await finished;
  if (error) throw error;
  if (code !== 0 || !ok || (options.action !== "recover" && !confirmed)) {
    throw new Error("The deployment was not confirmed. Use --recover to resolve an interrupted update.");
  }
}

async function main(args) {
  const options = parse(args);
  if (options.help) return console.log(usage);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-viewer-"));
  try {
    const bundle = options.action === "install" ? build(work) : undefined;
    if (bundle) console.log("Checked", bundle.count, "viewer files.", bundle.archive.length, "bytes to upload.");
    if (options.plan) {
      console.log("Build check complete. No connection or upload was made.");
      return;
    }
    console.log(options.action === "recover" ? "Checking the interrupted update." :
      options.base ? "Checking the supplied viewer URL from this computer." : "Checking the viewer on the server's loopback listener.");
    await transfer(options, bundle);
    console.log("Viewer operation completed.");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { parse, build, pack, bootstrap, transfer };
