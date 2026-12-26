#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { createInterface } = require("node:readline/promises");
const { check, TeamError } = require("../team/access");

const usage = `Pi Remote · private team
  npm --silent run team -- schema
  npm run team -- init    --name NAME --admin NAME [--out NEW_FILE]
  npm run team -- serve   [--config FILE] [--listen 127.0.0.1] [--port 8443] [--cert CERT --key KEY]
                          [--public-origin URL] [--allow-origin URL ...] [--trust-proxy]
  npm run team -- recover --admin NAME [--out NEW_FILE]
  npm run team -- backup  --out NEW_FILE
  npm run team -- restore --from BACKUP --admin NAME --data NEW_DIR [--out NEW_FILE]
  npm run team -- enroll  --server URL --code-file FILE --root FOLDER --host-dir NEW_DIR
                          [--share RELATIVE_FILE ...] [--require-approval] [--grant-owner]
                          [--confirm PROJECT_ID]
  npm run team -- host    --host-dir DIR [--model PROVIDER/ID] [--check]
  npm run team -- snapshots --host-dir DIR
  npm run team -- snapshots --host-dir DIR --root FOLDER --share RELATIVE_FILE [--share ...]
                             [--check | --confirm CHANGE_ID]
  npm run team -- snapshots --host-dir DIR --clear [--check | --confirm CHANGE_ID]

Use --data DIR to override ~/.pi-remote-team for server commands.
--grant-owner grants all project permissions and names the requesting administrator as project owner.
Snapshots replace the whole shared file list. Review --check before using --confirm.
Use a separate host directory and Pi profile for every project. See DOC/90-private-team-mode.md.`;

const allowed = {
  init: "data name admin out",
  serve: "data config listen port cert key public-origin allow-origin trust-proxy",
  recover: "data admin out",
  backup: "data out",
  restore: "data admin out from",
  enroll: "server code-file root host-dir share require-approval grant-owner confirm",
  host: "host-dir model check",
  snapshots: "host-dir root share clear check confirm",
};

function options(command, args) {
  check(Object.hasOwn(allowed, command), "usage");
  const names = allowed[command].split(" ");
  try {
    const { values } = parseArgs({ args, allowNegative: true, options: Object.fromEntries(names.map(name => [name, {
      type: ["require-approval","grant-owner","check","trust-proxy","clear"].includes(name) ? "boolean" : "string",
      multiple: ["share","allow-origin"].includes(name),
    }])) });
    check(Object.values(values).every(v => v !== ""), "usage");
    return values;
  } catch { throw new TeamError("usage"); }
}

async function oneTimeKey(out, operation) {
  if (!out) {
    check(process.stdout.isTTY, "output_required");
    const key = await operation();
    process.stdout.write("Save this member key now. It will not be displayed again.\n" + key + "\n");
    return;
  }
  const { outsideWeb, syncFolder } = require("../team/database");
  const parent = outsideWeb(fs.realpathSync(path.dirname(out)));
  const fd = fs.openSync(out, "wx", 0o600);
  let durable = false;
  try {
    // The store calls this before publishing a new database or committing
    // a credential rotation. A failed write leaves the prior state usable.
    await operation(key => {
      fs.writeFileSync(fd, key + "\n");
      fs.fsyncSync(fd);
      syncFolder(parent);
      durable = true;
    });
    check(durable, "output_required");
  } finally {
    fs.closeSync(fd);
    if (!durable) fs.unlinkSync(out);
  }
  console.log("Member key written to the requested private file. Keep it offline.");
}

function stopOnSignal(instance) {
  const stop = () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    instance.close().catch(() => { process.exitCode = 1; });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

async function main([command, ...args]) {
  if (!command || ["help","--help","-h"].includes(command)) return console.log(usage);
  if (command === "schema") {
    check(args.length === 0, "usage");
    const { openapi } = require("../team/protocol/openapi.cjs");
    process.stdout.write(JSON.stringify(openapi, null, 2) + "\n");
    return;
  }
  const o = options(command, args);
  const dir = o.data || path.join(os.homedir(), ".pi-remote-team");
  const { createTeam, openTeam, backupTeam, restoreTeam, privateDir } = require("../team/database");
  if (command === "enroll") {
    check(o.server && o["code-file"] && o.root && o["host-dir"], "usage");
    const { enrollHost, readPrivate } = require("../team/host");
    const details = await enrollHost({
      server: o.server, dir: o["host-dir"], root: o.root, share: o.share,
      code: readPrivate(o["code-file"]), approval: o["require-approval"], grantOwner: o["grant-owner"],
      async confirm({ team, server, files, project, approval, grantOwner }) {
        console.log(JSON.stringify({
          team, server, device: project.device, project: project.name, id: project.id, administrator: project.operator,
          sharedSnapshots: files, requireApproval: approval, grantAdministratorFullAccess: grantOwner,
          projectOwner: grantOwner ? project.operator : null,
        }, null, 2));
        if (o.confirm) return o.confirm === project.id;
        check(process.stdin.isTTY && process.stdout.isTTY, "confirmation_required");
        const consoleInput = createInterface({ input: process.stdin, output: process.stdout });
        try { return (await consoleInput.question("Enroll exactly this project? Type yes to confirm. ")).trim() === "yes"; }
        finally { consoleInput.close(); }
      },
    });
    console.log("Enrolled. Configure the dedicated Pi profile in " + JSON.stringify(details.agent) + " before starting the host.");
    return;
  }
  if (command === "snapshots") {
    check(o["host-dir"] && !(o.confirm && o.check) && (!o.confirm || o.clear || o.share?.length), "usage");
    const { updateSnapshots } = require("../team/host");
    const result = await updateSnapshots({
      dir: o["host-dir"], root: o.root, share: o.share, clear: o.clear, checkOnly: o.check,
      async confirm(plan) {
        if (o.confirm) {
          check(o.confirm === plan.confirmation, "stale_snapshot_plan");
          return true;
        }
        check(process.stdin.isTTY && process.stdout.isTTY, "snapshot_confirmation_required");
        console.log(JSON.stringify(plan, null, 2));
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try { return (await prompt.question("Replace the entire shared file list as shown? Type yes to confirm. ")).trim() === "yes"; }
        finally { prompt.close(); }
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "host") {
    check(o["host-dir"], "usage");
    const worker = require("../team/host");
    if (o.check) {
      worker.readPrivate(path.join(o["host-dir"], "host.json"));
      require("../team/pi").preparePi(privateDir(o["host-dir"]), o.model);
      console.log("Pi found the configured team model locally. No test prompt was sent.");
      return;
    }
    stopOnSignal(worker.startHost({
      dir: o["host-dir"], model: o.model,
      log: state => console.log("Team host " + state),
      onStop: reason => { console.error("Team host stopped · " + reason); process.exitCode = 1; },
    }));
    return;
  }
  if (command === "backup") {
    check(o.out, "usage");
    await backupTeam(dir, o.out);
    console.log("Team database backed up. Keep this file private.");
    return;
  }
  if (command === "serve") {
    const { startTeamServer } = require("../team/server");
    const { loadTeamConfig } = require("../team/config");
    const fileCfg = loadTeamConfig({ dataDir: dir, configPath: o.config });
    const port = o.port ? Number(o.port) : fileCfg.port;
    const host = o.listen || fileCfg.host;
    const certPath = o.cert || fileCfg.tlsCert;
    const keyPath = o.key || fileCfg.tlsKey;
    check(Number.isInteger(port) && port >= 1 && port <= 65535 && !!certPath === !!keyPath, "usage");
    const tls = certPath ? { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) } : undefined;
    const publicOrigin = o["public-origin"] || fileCfg.publicOrigin || undefined;
    const allowedOrigins = o["allow-origin"] || fileCfg.allowedOrigins;
    const trustProxy = o["trust-proxy"] !== undefined ? Boolean(o["trust-proxy"]) : fileCfg.trustProxy;
    const app = await startTeamServer({
      dir, host, port, tls,
      publicOrigin,
      allowedOrigins,
      trustProxy,
      securityHeaders: fileCfg.securityHeaders,
      requireAdminProof: fileCfg.requireAdminProof,
      rateLimitMax: fileCfg.rateLimitMax,
      rateLimitWindowMs: fileCfg.rateLimitWindowMs,
    });
    stopOnSignal(app);
    console.log("Team service listening on " + (tls ? "https://" : "http://") + (host.includes(":") ? "[" + host + "]" : host) + ":" + app.port);
    if (fileCfg.deploymentMode === "tailscale" && !tls) {
      console.log("Tailscale mode: expose HTTPS privately with `tailscale serve --bg https / http://127.0.0.1:" + app.port + "`");
    }
    if (!fs.existsSync(path.join(__dirname, "../web/index.html"))) {
      console.warn("Web assets missing. Run npm --prefix ui ci and npm --prefix ui run build.");
    }
    return;
  }
  check(o.admin, "usage");
  if (command === "init") {
    check(o.name, "usage");
    return oneTimeKey(o.out, save => createTeam(dir, o.name, o.admin, save).key);
  }
  if (command === "restore") {
    check(o.from && o.data, "usage");
    return oneTimeKey(o.out, async save => (await restoreTeam(dir, o.from, o.admin, save)).key);
  }
  if (command === "recover") {
    const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
    const { TeamStore } = require("../team/jobs");
    return oneTimeKey(o.out, save => {
      const lock = acquireDataDirLock(privateDir(dir));
      try {
        const db = openTeam(dir);
        try { return new TeamStore(db).recover(o.admin, save); }
        finally { db.close(); }
      } finally { releaseDataDirLock(lock); }
    });
  }
}

if (require.main === module) {
  process.umask(0o077);
  main(process.argv.slice(2)).catch(error => {
    const code = error instanceof TeamError || /^(?:E[A-Z]+|LOCK_BUSY)$/.test(error.code) ? error.code : "operation_failed";
    const help = {
      usage, output_required: "Use an interactive terminal or --out NEW_FILE.",
      tls_required: "Use --cert and --key off loopback, or reverse proxy the loopback port with HTTPS.",
      confirmation_required: "Use an interactive terminal or --confirm PROJECT_ID.",
      private_directory_required: "Use a private directory owned by this user with mode 0700.",
      private_file_required: "Use a private file owned by this user with mode 0600.",
      model_required: "Set --model PROVIDER/ID or select a model in the dedicated Pi profile.",
      model_unavailable: "Check the model ID and credentials in the host's pi directory. Personal credentials are not inherited.",
      pi_check_failed: "Could not read Pi's offline model catalog. Check the team Pi profile.",
      pi_required: "Install Pi 1.10.0 or newer via npm on the host.",
      node_upgrade: "Use a Node.js release supported by the installed Pi version.",
      LOCK_BUSY: "Stop the team service before offline recovery.",
      not_initialized: "Run npm run team -- init with your team and administrator names.",
      wrong_team: "Check the team address and project enrollment code.",
      enrollment_pending: "Keep the private host directory. Run the same enroll command again to confirm the result.",
      host_dir_in_use: "Use the original enrollment settings to resume, or choose a new empty host directory.",
      bad_invite: "Check the code. If this device lost its credentials, ask the administrator to replace the host.",
      private_content: "Remove team credentials and private key material from shared text, labels and files.",
      snapshot_confirmation_required: "Use --check to review the list, then pass its confirmation value with --confirm.",
      stale_snapshot_plan: "The selection changed or the confirmation is wrong. Review a new --check before publishing.",
      snapshot_uncertain: "The server may have saved the update. Inspect the current snapshots before retrying.",
      conflict: "The shared files changed. Review a new --check before publishing.",
      file_changed: "A selected file changed. Review the current contents and repeat the operation.",
      file_type: "Select a regular UTF-8 file up to 96 KiB without links.",
      file_name: "Use unique relative filenames without hidden files, links or credential filenames.",
      file_limit: "Share up to 16 files of 96 KiB each and 384 KiB in total.",
      invalid_host: "Check the private host directory and the identity of the selected project.",
      bad_key: "This host is no longer authorized. Check its enrollment with the administrator.",
    };
    console.error("Team setup failed · " + code + (help[code] ? "\n" + help[code] : ""));
    process.exitCode = 1;
  });
}
