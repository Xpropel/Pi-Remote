"use strict";

const { after } = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Some store tests intentionally write large multi-segment transcripts.
// Register cleanup at suite scope, after all reopen/verification steps.
// Never discover old paths by prefix. Only own this process's mkdtemps.
function temporaryDirectories(prefix) {
  const created = new Set();
  after(() => {
    for (const directory of created) {
      if (fs.existsSync(directory)) fs.rmSync(directory, { recursive: true, maxRetries: 3 });
    }
    created.clear();
  });
  return () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    created.add(directory);
    return directory;
  };
}

module.exports = { temporaryDirectories };
