#!/usr/bin/env node
"use strict";

// The certificate chain and matching private key are supplied on stdin,
// never as an image layer, command-line argument or environment variable.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const https = require("node:https");
const tls = require("node:tls");
const { privateDir, syncFolder } = require("../../team/database");

const limit = 256 * 1024;
const validTarget = file => {
  const s = fs.lstatSync(file, { throwIfNoEntry: false });
  if (s && (!s.isFile() || s.nlink !== 1 || s.size > limit ||
      (process.platform !== "win32" && (s.uid !== process.getuid() || (s.mode & 0o077))))) {
    throw new Error("Unsafe TLS file");
  }
};

async function install(dir, file) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Limit");
    chunks.push(chunk);
  }
  const pem = Buffer.concat(chunks);
  const leaf = new crypto.X509Certificate(pem);
  const privateKey = crypto.createPrivateKey(pem);
  if (!leaf.checkPrivateKey(privateKey) ||
      Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) throw new Error("Pair");
  tls.createSecureContext({ cert: pem, key: pem });
  validTarget(file);
  const tmp = path.join(dir, ".tls-" + crypto.randomUUID() + ".tmp");
  try {
    fs.writeFileSync(tmp, pem, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
    syncFolder(dir);
  } finally {
    pem.fill(0);
    for (const chunk of chunks) chunk.fill(0);
    fs.rmSync(tmp, { force: true });
  }
  console.log("Installed the TLS certificate. Restart the team service to use it.");
}

function check(file) {
  validTarget(file);
  const leaf = new crypto.X509Certificate(fs.readFileSync(file));
  // The internal probe connects over loopback. Pin the actual leaf from
  // this volume without trusting other certificates for the same name.
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: "127.0.0.1", port: Number(process.env.PI_REMOTE_TEAM_PORT || 8443),
      path: "/healthz", ca: leaf.toString(), allowPartialTrustChain: true,
      checkServerIdentity: (_, cert) => cert.raw?.equals(leaf.raw) ? undefined : new Error("Certificate mismatch"),
      signal: AbortSignal.timeout(4000),
    }, res => {
      let result = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", text => {
        result += text;
        if (result.length > 4096) req.destroy(new Error("Invalid response"));
      });
      res.on("end", () => {
        try {
          const value = JSON.parse(result);
          if (res.statusCode === 200 && value.ok && value.mode === "team") return resolve();
        } catch {}
        reject(new Error("Team service unavailable"));
      });
    });
    req.on("error", reject);
  });
}

async function main() {
  const dir = privateDir(path.join(os.homedir(), ".pi-remote-team"));
  const file = path.join(dir, "tls.pem");
  if (process.argv.length === 3 && process.argv[2] === "--check") return check(file);
  if (process.argv.length === 3 && process.argv[2] === "--install") return install(dir, file);
  throw new Error("Usage");
}

main().catch(() => {
  console.error(process.argv[2] === "--check" ? "Team HTTPS health check failed." :
    "TLS setup failed. Pipe a current PEM chain and its matching unencrypted private key to --install. Check private volume permissions.");
  process.exitCode = 1;
});
