"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

// Only used for simultaneous sends from one account. The main table
// conservatively treats every prepared prompt as in flight. An exact
// unspent ticket is the only evidence that this particular command did
// not reach the socket. The file carries no session IDs or prompt text.
const WIDTH = 32;
const SPENT = Buffer.alloc(WIDTH, 45);
/** @param {string} table */
const fileOf = table => path.join(path.dirname(table), "schedules.handoff");

/** @param {string | null | undefined} table @param {number} max */
function unspentTickets(table, max) {
  /** @type {Set<string>} */
  const tickets = new Set();
  if (!table) return tickets;
  try {
    const file = fileOf(table);
    const size = fs.statSync(file).size;
    if (!size || size % WIDTH || size > WIDTH * max) return tickets;
    const data = fs.readFileSync(file, "latin1");
    if (data.length !== size) return tickets;
    for (let i = 0; i < size; i += WIDTH) {
      const token = data.slice(i, i + WIDTH);
      if (/^[a-f0-9]{32}$/.test(token)) tickets.add(token);
    }
  } catch { /* Without complete evidence, wait for an actual receipt. */ }
  return tickets;
}

/** @param {string} table @param {number} count */
function prepareHandoff(table, count) {
  const tickets = Array.from({ length: count }, () => crypto.randomBytes(WIDTH / 2).toString("hex"));
  const file = fileOf(table);
  const temp = file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, tickets.join(""));
    if (fs.fstatSync(fd).size !== count * WIDTH) throw new Error("Incomplete handoff");
    fs.fsyncSync(fd);
    fs.renameSync(temp, file);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(temp); } catch {}
    }
    throw error;
  }
  return {
    tickets,
    /** @param {number} index */
    spend(index) {
      // Durable before handing control to a possibly synchronous host.
      // A torn overwrite can only invalidate a ticket, never create one.
      if (fs.writeSync(fd, SPENT, 0, WIDTH, index * WIDTH) !== WIDTH) throw new Error("short write");
      fs.fsyncSync(fd);
    },
    /** @param {boolean} keep */
    close(keep) {
      try { fs.closeSync(fd); } catch {}
      if (!keep) try { fs.unlinkSync(file); } catch {}
    },
  };
}

module.exports = { prepareHandoff, unspentTickets };
