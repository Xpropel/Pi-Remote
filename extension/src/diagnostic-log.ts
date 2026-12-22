import * as fs from "node:fs";

// Shared by the standalone Pi extension and the background attach process.
// Keep this file valid JavaScript for the dependency-free CLI build.
export const LOCAL_LOG_FLAGS = (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);

export function regularPrivateLog(file = "") {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  return !st || (st.isFile() && st.nlink === 1);
}

/** Open for append and restrict access before deciding whether to rotate.
 * Recheck the observed file identity at rotation time. Another Pi instance
 * may have renamed it already. Never truncate or reopen a linked file. */
export function appendPrivateLog(file = "", line = "", limit = 0) {
  for (let pass = 0; pass < 2; pass++) {
    if (!regularPrivateLog(file)) return;
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | LOCAL_LOG_FLAGS;
    const fd = fs.openSync(file, flags, 0o600);
    let st;
    try {
      st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return;
      if (process.platform !== "win32" && (st.mode & 0o077)) fs.fchmodSync(fd, 0o600);
      if (st.size + Buffer.byteLength(line) <= limit) {
        fs.writeFileSync(fd, line, "utf8");
        return;
      }
    } finally { fs.closeSync(fd); }
    if (pass || !regularPrivateLog(file + ".old")) return;
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!current || current.dev !== st.dev || current.ino !== st.ino) continue;
    if (!current.isFile() || current.nlink !== 1) return;
    fs.renameSync(file, file + ".old");
  }
}
