#!/usr/bin/env node
"use strict";

// Publish identical standalone validators. Both deployments copy only
// their own source tree, including during a repair or Docker image build.
const fs = require("node:fs");
const path = require("node:path");
const { dataSchema, DATA_PROTOCOL } = require("./personal.mts");

const { commands, sealedRoomCommands } = require("./v5.json");
const source = fs.readFileSync(path.join(__dirname, "personal.mts"), "utf8").replaceAll("\r\n", "\n") +
  "\nexport const SEALED_ROOM_COMMANDS = " + JSON.stringify(sealedRoomCommands, null, 2) + " as const\n" +
  "export const ADMIN_ROOM_COMMANDS = " + JSON.stringify(commands.room.admin) + " as const\n" +
  "export const ADMIN_DEVICE_COMMANDS = " + JSON.stringify(commands.device.admin) + " as const\n";
const banner = "// Generated from protocol/personal.mts and v5.json by protocol/build-data.cjs.\n";
const generated = banner + source;
// Load the TypeScript parser once at build time. Starting a local relay,
// worker or attach process must never pay for a TypeScript compiler.
const { stripTypeScriptTypes } = require("node:module");
const runtime = banner + stripTypeScriptTypes(source).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");

const files = new Map([
  ["../relay/api/contract.mjs", runtime],
  ["../deploy/lib/contract.generated.mjs", runtime],
  ["../ui/src/relay/data/contract.generated.ts", generated],
  ["personal-v" + DATA_PROTOCOL + ".schema.json", JSON.stringify(dataSchema(), null, 2) + "\n"],
]);

if (require.main === module) {
  const check = process.argv.includes("--check");
  for (const [output, content] of files) {
    const file = path.join(__dirname, output);
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") === content) continue;
    if (check) {
      console.error("Stale personal API file:", output);
      process.exitCode = 1;
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      console.log("Updated", output);
    }
  }
}
module.exports = { files };
