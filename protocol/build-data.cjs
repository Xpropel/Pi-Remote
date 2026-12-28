#!/usr/bin/env node
"use strict";

// Publish identical standalone validators. Both deployments copy only
// their own source tree, including during a repair or Docker image build.
const fs = require("node:fs");
const path = require("node:path");
const { dataSchema, DATA_PROTOCOL, DATA_LIMITS } = require("./personal.mts");

const { commands, sealedRoomCommands, limits } = require("./v5.json");
// The standalone host reads its deployment's v5 limits directly.
for (const [key, value] of Object.entries(DATA_LIMITS)) {
  if (key.startsWith("bodySearch") && limits[key] !== value) throw new Error("Mismatched search limit: " + key);
}
const lists = {
  SEALED_ROOM_COMMANDS: sealedRoomCommands,
  ADMIN_ROOM_COMMANDS: commands.room.admin,
  ADMIN_DEVICE_COMMANDS: commands.device.admin,
};
const source = fs.readFileSync(path.join(__dirname, "personal.mts"), "utf8").replaceAll("\r\n", "\n") + "\n" +
  Object.entries(lists).map(([name, values]) =>
    "export const " + name + " = " + JSON.stringify(values, null, name === "SEALED_ROOM_COMMANDS" ? 2 : 0) + " as const\n"
  ).join("");
const banner = "// Generated from protocol/personal.mts and v5.json by protocol/build-data.cjs.\n";
const generated = banner + source;
// Preserve narrowing from the canonical predicates for checkJs callers.
// This declaration is for development only. Both deployments still run standalone.
const declaration = banner + 'export * from "../../protocol/personal.mjs"\n' +
  Object.entries(lists).map(([name, values]) =>
    "export declare const " + name + ": readonly " + JSON.stringify(values) + "\n"
  ).join("");
// Load the TypeScript parser once at build time. Starting a local relay,
// worker or attach process must never pay for a TypeScript compiler.
const { stripTypeScriptTypes } = require("node:module");
const runtime = banner + stripTypeScriptTypes(source).replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n");

const files = new Map([
  ["../relay/api/contract.mjs", runtime],
  ["../relay/api/contract.d.mts", declaration],
  ["../deploy/lib/contract.generated.mjs", runtime],
  ["../deploy/lib/contract.generated.d.mts", declaration],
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
