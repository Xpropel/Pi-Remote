#!/usr/bin/env node
// Only this step receives signing credentials. Run after build:android -- --release.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const originalSigner = "e356b8c342f9537a9f2d4792f3284d7429aabb10190d41799958ea807dfd2a10";
const v253Signer = "4e722cb05e9e06d196ff283f82c436d9edf22e8f744f62d46323f888fda3e6c7";
const app = "com.piremote.app";

export function expectedSigner(parallel, configured = "") {
  const pin = configured.trim().replace(/:/g, "").toLowerCase() || (parallel ? "" : originalSigner);
  if (!/^[0-9a-f]{64}$/.test(pin)) throw new Error("Set ANDROID_CERT_SHA256 to a SHA-256 certificate fingerprint.");
  if (!parallel && ![originalSigner, v253Signer].includes(pin)) {
    throw new Error("Unknown signer for com.piremote.app. Use the parallel channel for an independent key.");
  }
  return pin;
}

export function checkPackage(metadata, version, parallel) {
  const fields = metadata.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m);
  const [major, minor, patch] = version.split(/[.-]/).map(Number);
  if (!fields || fields[1] !== (parallel ? app + ".parallel" : app) ||
      fields[3] !== [major, minor, patch].join(".") || Number(fields[2]) !== major * 10000 + minor * 100 + patch ||
      /^application-debuggable/m.test(metadata)) {
    throw new Error("Package ID, release mode or version does not match the intended Android release.");
  }
}

export function checkSigner(output, expected) {
  const signers = [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-f0-9]+)\s*$/gim)];
  if (signers.length !== 1 || signers[0][1].toLowerCase() !== expected) {
    throw new Error("APK certificate mismatch. Keep the old installation and check the selected keystore and channel.");
  }
}

function run(tool, args, env) {
  const result = spawnSync(tool, args, { encoding: "utf8", env, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0 || result.error) {
    // Do not echo tool command lines, credential details or passwords.
    throw new Error(path.basename(tool) + " failed. Check Android build tools, signing inputs and Java.");
  }
  return result.stdout;
}

function main() {
  const env = process.env;
  const parallel = process.argv.includes("--parallel");
  const channel = parallel ? "parallel" : "release";
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!sdk) throw new Error("Set ANDROID_HOME or ANDROID_SDK_ROOT.");
  const versions = fs.readdirSync(path.join(sdk, "build-tools"))
    .filter(v => /^\d+\.\d+\.\d+$/.test(v)).sort((a,b) => b.localeCompare(a,"en",{numeric:true}));
  if (!versions.length) throw new Error("Install Android SDK build-tools.");
  const tools = path.join(sdk, "build-tools", versions[0]);
  const exe = process.platform === "win32" ? ".exe" : "";
  const java = env.JAVA_HOME ? path.join(env.JAVA_HOME, "bin", "java" + exe) : "java" + exe;
  const signer = path.join(tools, "lib/apksigner.jar");
  const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const dist = path.join(root, "dist");
  const base = `Pi-Remote-v${version}-android-${channel}`;
  const unsigned = path.join(dist, base + "-unsigned.apk");
  const { ANDROID_KEYSTORE_BASE64: encoded, ANDROID_KEYSTORE_PATH: local,
    ANDROID_KEY_ALIAS: alias, ANDROID_KEYSTORE_PASSWORD: password, ANDROID_KEY_PASSWORD: keyPassword, ...clean } = env;
  const metadata = run(path.join(tools, "aapt2" + exe), ["dump", "badging", unsigned], clean);
  checkPackage(metadata, version, parallel);
  if (process.argv.includes("--check-unsigned")) {
    console.log("Verified unsigned package metadata for " + base);
    return;
  }
  const expected = expectedSigner(parallel, env.ANDROID_CERT_SHA256);
  if ((!local && !encoded) || (local && encoded) || !alias || !password) {
    throw new Error("Supply one Android keystore, its password and a key alias. No debug fallback is allowed for release.");
  }
  const temp = fs.mkdtempSync(path.join(dist, ".android-sign-"));
  try {
    const store = local || path.join(temp, "release.keystore");
    if (encoded) fs.writeFileSync(store, Buffer.from(encoded, "base64"), { flag: "wx", mode: 0o600 });
    const aligned = path.join(temp, "aligned.apk");
    const signed = path.join(temp, "signed.apk");
    run(path.join(tools, "zipalign" + exe), ["-p", "4", unsigned, aligned], clean);
    run(java, ["-jar", signer, "sign", "--ks", store, "--ks-key-alias", alias,
      "--ks-pass", "env:ANDROID_KEYSTORE_PASSWORD", "--key-pass", "env:ANDROID_KEY_PASSWORD",
      "--out", signed, aligned], { ...clean, ANDROID_KEYSTORE_PASSWORD: password, ANDROID_KEY_PASSWORD: keyPassword || password });
    checkSigner(run(java, ["-jar", signer, "verify", "--print-certs", signed], clean), expected);
    checkPackage(run(path.join(tools, "aapt2" + exe), ["dump", "badging", signed], clean), version, parallel);
    fs.renameSync(signed, path.join(dist, base + ".apk"));
    console.log("Verified " + base + ".apk with certificate SHA-256 " + expected);
  } finally {
    fs.rmSync(temp, {recursive:true,force:true});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
