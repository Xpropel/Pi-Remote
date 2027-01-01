"use strict";

// Use Node built-ins only. Release setup runs before npm installs anything.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const archivePath = "deploy/runtime-ws.tgz";

/** @param {string} root */
function archiveSpec(root) {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const packages = lock?.packages;
  const ws = packages?.["node_modules/ws"];
  const version = ws?.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version) ||
      ws.dev || ws.resolved !== `https://registry.npmjs.org/ws/-/ws-${version}.tgz` ||
      typeof ws.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(ws.integrity)) {
    throw new Error("Invalid runtime archive metadata. Restore the matching package-lock.json.");
  }
  // Fail the build when the production dependency set changes. An archive
  // that would need a registry on the destination is incomplete.
  if (Object.keys(packages).some(key => key && key !== "node_modules/ws" && !packages[key].dev)) {
    throw new Error("The runtime archive must include every locked production dependency.");
  }
  return { version, url: String(ws.resolved), integrity: String(ws.integrity) };
}

/**
 * Read once and give npm a private copy of the exact bytes checked here.
 * @param {string} file
 * @param {ReturnType<typeof archiveSpec>} spec
 */
function readArchive(file, spec) {
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Expected a regular runtime archive. Re-extract the release.");
  }
  const data = fs.readFileSync(file);
  if ("sha512-" + createHash("sha512").update(data).digest("base64") !== spec.integrity) {
    throw new Error("The runtime archive does not match package-lock.json. Re-extract the release.");
  }
  return data;
}

/**
 * @param {string} root
 * @param {string} stage
 * @param {(dir: string, args: string[]) => void} run
 * @param {(line: string) => void} write
 */
function installRuntime(root, stage, run, write) {
  const file = path.join(root, archivePath);
  const common = ["--ignore-scripts", "--no-audit", "--no-fund"];
  const ci = ["ci", "--omit=dev", ...common, "--include=prod"];
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
    write("Installing the locked relay dependency…");
    run(stage, [...ci, "--prefer-offline"]);
    return;
  }

  const bytes = readArchive(file, archiveSpec(stage));
  write("Installing the verified relay dependency offline…");
  const offline = ["--offline", "--cache=./.runtime-cache"];
  fs.writeFileSync(path.join(stage, "ws.tgz"), bytes, { flag: "wx", mode: 0o600 });
  run(stage, ["cache", "add", "./ws.tgz", ...offline, ...common]);
  run(stage, [...ci, ...offline]);
  // A repaired installation may retain this stage as a recovery folder.
  fs.unlinkSync(path.join(stage, "ws.tgz"));
  fs.rmSync(path.join(stage, ".runtime-cache"), { recursive: true, force: true });
}

module.exports = { archivePath, archiveSpec, readArchive, installRuntime };
