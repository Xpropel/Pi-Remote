#!/usr/bin/env node
"use strict";

const path = require("node:path");
const { withProcessLock } = require("../relay/dirLock.js");
const { prepareRuntime } = require("./lib/personal-runtime.cjs");
const { readyNode, runNpm } = require("./personal.cjs");

/** @param {string} root @param {(line: string) => void} [write] */
function setupRuntime(root, write = console.log) {
  if (!readyNode(process.versions.node)) throw new Error("Install Node.js 22.18 or newer, then retry.");
  // Share the lock and replacement logic with personal setup. This path
  // needs no Pi profile, service credentials or UI build tools.
  const changed = withProcessLock(path.join(root, ".personal-setup.lock"),
    () => prepareRuntime(root, runNpm, write));
  write(changed ? "Relay dependency installed and verified." : "The locked relay dependency is ready.");
}

if (require.main === module) {
  try {
    if (process.argv.length !== 2) throw new Error("Usage: npm run setup:runtime");
    setupRuntime(path.resolve(__dirname, ".."));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "LOCK_BUSY") {
      console.error("Setup is already running. Retry after it finishes.");
    } else {
      console.error(error instanceof Error ? error.message : "Runtime setup failed.");
    }
    process.exitCode = 1;
  }
}

module.exports = { setupRuntime };
