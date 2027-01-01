#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { teamOptions } = require("../team/cli-options");
const { createInterface } = require("node:readline/promises");
const { check, TeamError } = require("../team/access");

const usage = `Pi Remote · private team
  npm --silent run team -- schema
  npm run team -- init    --name NAME --admin NAME [--out NEW_FILE]
  npm run team -- serve   [--config FILE] [--listen 127.0.0.1] [--port 8443] [--cert CERT --key KEY]
                          [--public-origin URL] [--allow-origin URL ...] [--trust-proxy]
  npm run team -- recover --admin NAME [--out NEW_FILE]
  npm run team -- backup  --out NEW_FILE
  npm --silent run team -- inspect --from BACKUP [--compare LATER_BACKUP]
  npm --silent run team -- upgrade --data DIR --out NEW_BACKUP
  npm run team -- restore --from BACKUP --admin NAME --data NEW_DIR [--out NEW_FILE]
  npm run team -- cleanup [--state rejected|missed|failed|interrupted ...] [--before YYYY-MM-DD]
                          [--check | --confirm PLAN]
  npm run team -- enroll  --server URL --host-dir NEW_DIR [--code-file FILE]
                          [--root FOLDER --share RELATIVE_FILE ...] [--require-approval] [--grant-owner]
                          [--confirm PROJECT_ID]
  npm run team -- enroll  --server URL --host-dir DIR --resume
  npm run team -- host    --host-dir DIR [--model PROVIDER/ID] [--check]
  npm run team -- snapshots --host-dir DIR
  npm run team -- snapshots --host-dir DIR --root FOLDER --share RELATIVE_FILE [--share ...]
                             [--check | --confirm CHANGE_ID]
  npm run team -- snapshots --host-dir DIR --clear [--check | --confirm CHANGE_ID]

Use --data DIR to override ~/.pi-remote-team for server commands.
Cleanup previews inaccessible task copies offline. Back up the team, then confirm the exact plan to clear their text.
Paste the enrollment code at the hidden terminal prompt. Automation requires a private --code-file.
--grant-owner grants all project permissions and names the requesting administrator as project owner.
Snapshots replace the whole shared file list. Review --check before using --confirm.
Use a separate host directory and Pi profile for every project. See DOC/90-private-team-mode.md.`;

/** @param {unknown} condition @returns {asserts condition} */
function requireOptions(condition) {
  if (!condition) throw new TeamError("usage");
}

/** @param {string | undefined} out @param {import("../team/private-output").Operation} operation */
async function oneTimeKey(out, operation) {
  if (!out) {
    check(process.stdout.isTTY, "output_required");
    const key = await operation();
    process.stdout.write("Save this member key now. It will not be displayed again.\n" + key + "\n");
    return;
  }
  await require("../team/private-output").writePrivateOutput(out, operation);
  console.log("Member key written to the requested private file. Keep it offline.");
}

// Read the single-use code only from a real terminal. Do not accept a
// command line value or keep a line history, even on errors or cancellation.
/**
 * @template T
 * @param {string} server
 * @param {string | undefined} code
 * @param {string | undefined} confirmed
 * @param {(code: string, confirm: (id: string) => boolean | Promise<boolean>) => Promise<T>} enroll
 * @returns {Promise<T>}
 */
async function enrollmentInput(server, code, confirmed, enroll) {
  const { isatty } = require("node:tty");
  const { stdin, stdout } = process;
  const terminal = stdin.isTTY && stdout.isTTY && isatty(stdin.fd) && isatty(stdout.fd) && typeof stdin.setRawMode === "function";
  if (code !== undefined && (!terminal || confirmed)) return enroll(code, id => {
    check(confirmed, "confirmation_required");
    return confirmed === id;
  });
  check(terminal, "private_code_required");
  const prior = stdin.isRaw;
  const bytes = Buffer.alloc(256);
  let length = 0, invalid = false, canceled = false;
  /** @type {((line: string | null) => void) | null} */
  let answer = null;
  const stop = () => {
    canceled = true;
    answer?.(null);
  };
  /** @param {string} prompt */
  const ask = async prompt => {
    check(!canceled, "not_confirmed");
    /** @type {PromiseWithResolvers<string | null>} */
    const { promise, resolve } = Promise.withResolvers();
    answer = resolve;
    stdout.write(prompt);
    const line = await promise;
    bytes.fill(0);
    length = 0;
    invalid = false;
    stdout.write("\n");
    check(line !== null && !canceled, "not_confirmed");
    return line;
  };
  /** @param {Buffer} chunk */
  const read = chunk => {
    // Keep the input hidden while inspecting the project. A queued paste
    // must not answer a confirmation the operator has not yet seen.
    if (!answer) return chunk.some(c => c !== 10 && c !== 13) ? stop() : undefined;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (c === 3 || c === 4) return stop();
      if (c === 13 || c === 10) {
        // A second pasted line must never answer the confirmation.
        if (chunk.subarray(i + 1).some(b => b !== 10 && b !== 13)) return stop();
        answer(invalid ? "" : bytes.toString("ascii", 0, length).trim());
        answer = null;
        return;
      }
      if (c === 21) { length = 0; invalid = false; }
      else if (c === 8 || c === 127) length = Math.max(0, length - 1);
      else if (c < 32 || c > 126 || length === bytes.length) invalid = true;
      else bytes[length++] = c;
    }
  };
  try {
    stdin.setRawMode(true);
    check(stdin.isRaw, "private_code_required");
    stdin.once("end", stop).once("error", stop).on("data", read);
    process.once("SIGINT", stop).once("SIGTERM", stop);
    code ??= await ask("Paste the enrollment code for " + JSON.stringify(server) + " (hidden), then press Enter. ");
    check(code, "wrong_team");
    return await enroll(code, async id => {
      check(!canceled, "not_confirmed");
      if (confirmed) return confirmed === id;
      return await ask("Enroll exactly this project? Type yes to confirm (hidden). ") === "yes";
    });
  } finally {
    bytes.fill(0);
    process.off("SIGINT", stop).off("SIGTERM", stop);
    stdin.off("data", read).off("end", stop).off("error", stop).pause();
    stdin.setRawMode(prior);
    if (answer) stdout.write("\n");
  }
}

/** @param {{close: () => Promise<void>}} instance */
function stopOnSignal(instance) {
  const stop = () => {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    instance.close().catch(() => { process.exitCode = 1; });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

/** @param {string[]} argv */
async function main([command, ...args]) {
  if (!command || ["help","--help","-h"].includes(command)) return console.log(usage);
  if (command === "schema") {
    requireOptions(args.length === 0);
    const { openapi } = require("../team/protocol/openapi.cjs");
    process.stdout.write(JSON.stringify(openapi, null, 2) + "\n");
    return;
  }
  const o = teamOptions(command, args);
  const dir = o.data || path.join(os.homedir(), ".pi-remote-team");
  if (command === "enroll") {
    const hostDir = o["host-dir"];
    requireOptions(o.server && hostDir && (!o.share?.length || o.root));
    const { enrollHost, readPrivate, resumeEnrollment } = require("../team/host");
    const server = require("../team/origin").serverOrigin(o.server);
    check(!require("../team/protocol/models.mjs").hasTeamCredential(path.resolve(hostDir)), "private_content");
    if (o.resume) {
      requireOptions(Object.keys(o).every(name => ["server","host-dir","resume"].includes(name)));
      const result = await resumeEnrollment({ server, dir: hostDir });
      console.log("Existing enrollment verified for project " + result.project + ". No access or files were changed.");
      return;
    }
    const stored = o["code-file"] ? readPrivate(o["code-file"]) : undefined;
    const details = await enrollmentInput(server, stored, o.confirm, (code, confirm) => enrollHost({
      server, code, dir: hostDir, root: o.root, share: o.share,
      approval: o["require-approval"], grantOwner: o["grant-owner"],
      async confirm({ team, server, files, project, approval, grantOwner }) {
        console.log(JSON.stringify({
          team, server, device: project.device, project: project.name, id: project.id, administrator: project.operator,
          sharedSnapshots: files, requireApproval: approval, grantAdministratorFullAccess: grantOwner,
          projectOwner: grantOwner ? project.operator : null,
        }, null, 2));
        console.log(grantOwner
          ? "The requesting administrator receives all seven permissions and becomes the project contact."
          : "Members have no initial access. Another administrator must grant access to the requester. " +
            "To grant the requester full access now, cancel and repeat with --grant-owner.");
        return confirm(project.id);
      },
    }));
    console.log("Enrolled. Configure the dedicated Pi profile in " + JSON.stringify(details.agent) + " before starting the host.");
    return;
  }
  if (command === "snapshots") {
    requireOptions(o["host-dir"] && !(o.confirm && o.check) && (!o.confirm || o.clear || o.share?.length));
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
    requireOptions(o["host-dir"]);
    const worker = require("../team/host");
    if (o.check) {
      worker.checkHost({ dir: o["host-dir"], model: o.model });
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
  if (command === "upgrade") {
    requireOptions(o.out && o.data);
    const { upgradeTeam } = require("../team/upgrade");
    console.log(JSON.stringify(await upgradeTeam(dir, o.out), null, 2));
    return;
  }
  if (command === "inspect") {
    requireOptions(o.from);
    const { inspectTeamBackup } = require("../team/backup-report");
    console.log(JSON.stringify(inspectTeamBackup(o.from, o.compare), null, 2));
    return;
  }
  if (command === "backup") {
    requireOptions(o.out);
    const { backupTeam } = require("../team/database");
    await backupTeam(dir, o.out);
    console.log("Team database backed up. Keep this file private.");
    return;
  }
  if (command === "cleanup") {
    requireOptions(!(o.check && o.confirm));
    const { cleanupTeam } = require("../team/cleanup");
    const result = cleanupTeam(dir, { before: o.before, states: o.state, confirm: o.confirm });
    console.log(JSON.stringify(result, null, 2));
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
    requireOptions(Number.isInteger(port) && port >= 1 && port <= 65535 && !!certPath === !!keyPath);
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
  const { admin, name, from } = o;
  requireOptions(admin);
  const { createTeam, openTeam, restoreTeam, privateDir } = require("../team/database");
  if (command === "init") {
    requireOptions(name);
    return oneTimeKey(o.out, save => createTeam(dir, name, admin, save).key);
  }
  if (command === "restore") {
    requireOptions(from && o.data);
    return oneTimeKey(o.out, async save => (await restoreTeam(dir, from, admin, save)).key);
  }
  if (command === "recover") {
    const { acquireDataDirLock, releaseDataDirLock } = require("../relay/dirLock");
    const { TeamStore } = require("../team/jobs");
    return oneTimeKey(o.out, save => {
      const lock = acquireDataDirLock(privateDir(dir));
      try {
        const db = openTeam(dir);
        try { return new TeamStore(db).recover(admin, save); }
        finally { db.close(); }
      } finally { releaseDataDirLock(lock); }
    });
  }
}

if (require.main === module) {
  process.umask(0o077);
  main(process.argv.slice(2)).catch(/** @param {unknown} error */ error => {
    const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
      (error instanceof TeamError || /^(?:E[A-Z]+|LOCK_BUSY)$/.test(error.code)) ? error.code : "operation_failed";
    /** @type {Record<string, string>} */
    const help = {
      output_changed: "The new output file moved or changed. Check the destination and retry with a new file.",
      output_unconfirmed: "Keep the output file private. Check the team database before retrying. The last change may have committed.",
      usage,
      team_config_missing: "Check the --config path or omit it to use the default settings.",
      team_config_unreadable: "Check that the team configuration is a readable file with the correct permissions.",
      team_config_invalid: "Use a valid JSON object in the team configuration file.",
      duplicate_option: "Choose one value per option. Only --allow-origin, --share and --state accept multiple values.",
      output_required: "Use an interactive terminal or --out NEW_FILE.",
      private_code_required: "Paste the code at a terminal or provide a private --code-file. Never pass the code as an argument.",
      not_confirmed: "Canceled without applying changes.",
      tls_required: "Use --cert and --key off loopback, or reverse proxy the loopback port with HTTPS.",
      confirmation_required: "Use an interactive terminal or --confirm PROJECT_ID.",
      private_directory_required: "Use a private directory owned by this user with mode 0700.",
      private_file_required: "Use a private file owned by this user with mode 0600.",
      model_required: "Set --model PROVIDER/ID or select a model in the dedicated Pi profile.",
      model_settings_invalid: "Check read access and JSON syntax in the dedicated Pi settings.json. Use strings for defaultProvider and defaultModel.",
      model_key_required: "Set PI_REMOTE_TEAM_MODEL_API_KEY for this worker through a secret manager, or update the selected provider in the dedicated models.json.",
      model_unavailable: "Check the model ID and credentials in the host's pi directory. Personal credentials are not inherited.",
      private_prompt_unavailable: "The private team prompt could not be loaded. Check the Pi version and restore the complete worker package.",
      pi_check_failed: "Could not read Pi's offline model catalog. Check the team Pi profile.",
      pi_required: "Install Pi 1.10.0 or newer via npm on the host.",
      node_upgrade: "Use a Node.js release supported by the installed Pi version.",
      LOCK_BUSY: "Stop the team service before offline maintenance.",
      cleanup_filter: "Select eligible task states once each and use a valid UTC date in YYYY-MM-DD format.",
      stale_cleanup: "The selection changed or the plan does not match. Check again before clearing any text.",
      pending_journal: "Keep the SQLite journal intact. Use team backup on the original service or stop it cleanly before offline maintenance.",
      backup_missing: "Choose a completed team backup file.",
      reserved_backup_name: "Use a different backup filename. SQLite reserves that name next to the team database.",
      upgrade_failed: "The migration could not finish. Keep the pre-upgrade backup. Check disk access and the original schema before retrying.",
      upgrade_mismatch: "Data changed during migration. The upgrade was rolled back. Keep the backup and investigate before starting the new service.",
      upgrade_changed: "The original changed during backup. Stop all writers and repeat with a new backup path.",
      invalid_backup: "Check the backup file and take a fresh snapshot from the original service.",
      unsafe_database: "Use a private, complete SQLite file owned by this account and check its integrity and permissions.",
      different_backup_team: "Compare two backups from the same team. A restored copy has a new team identity.",
      backup_counts_too_large: "A total is too large to represent accurately. No estimate was made.",
      backup_changed: "The backup changed during the operation. Keep the original and use a fresh, completed backup.",
      unsupported_database: "Use the matching service version and take a backup before upgrading. Cleanup requires schema v5.",
      not_initialized: "Run npm run team -- init with your team and administrator names.",
      wrong_team: "Check the team address and project enrollment code.",
      enrollment_pending: "Keep the private host directory. Run enroll --server URL --host-dir DIR --resume to confirm the result.",
      enrollment_not_accepted: "The server did not confirm this device. Check its status with the administrator before retrying enrollment.",
      enrollment_changed: "The private enrollment files changed. Check the host directory before trying again.",
      unsafe_directory: "Choose a private directory outside the served web folder. Do not use a symbolic link.",
      invalid_origin: "Use the original HTTPS team address, or HTTP only on localhost.",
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
