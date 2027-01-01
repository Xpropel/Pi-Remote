"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { check, TeamError } = require("./access");
const { outsideWeb, syncFolder } = require("./private-paths");

/**
 * Initialization, restore and recovery all call save before publishing
 * their transaction. A failed write must leave the previous state usable.
 * @typedef {(save?: import("./database").SaveKey) => string | Promise<string>} Operation
 * @param {string} out
 * @param {Operation} operation
 */
async function writePrivateOutput(out, operation) {
  const parent = outsideWeb(fs.realpathSync(path.dirname(out)));
  const fd = fs.openSync(out, "wx", 0o600);
  let durable = false, expected = 0n;
  try {
    const original = fs.fstatSync(fd, { bigint: true });
    // A restore can take long enough for the target to have moved. Only
    // write to, and clean up, the file that this invocation reserved.
    const current = () => {
      const file = fs.lstatSync(out, { bigint: true, throwIfNoEntry: false });
      if (file?.isFile() && file.dev === original.dev && file.ino === original.ino && file.nlink === 1n) return file;
    };
    const validate = () => {
      const file = current();
      check(file && file.size === expected && (process.platform === "win32" || !(file.mode & 0o077n)), "output_changed");
    };
    try {
      await operation(key => {
        check(!durable, "output_changed");
        validate();
        const line = key + "\n";
        expected = BigInt(Buffer.byteLength(line));
        fs.writeFileSync(fd, line);
        fs.fsyncSync(fd);
        syncFolder(parent);
        validate();
        durable = true;
      });
      check(durable, "output_required");
      validate();
    } finally {
      if (!durable && current()) fs.unlinkSync(out);
    }
  } catch (error) {
    // A late error may follow a commit. Never discard the only saved copy.
    if (durable) throw new TeamError("output_unconfirmed");
    throw error;
  } finally {
    try { fs.closeSync(fd); }
    catch (error) {
      if (durable) throw new TeamError("output_unconfirmed");
      throw error;
    }
  }
}

module.exports = { writePrivateOutput };
