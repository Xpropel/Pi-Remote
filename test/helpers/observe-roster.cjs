"use strict";
const assert = require("node:assert/strict");
const { applyRosterUpdate, validRoster } = require("../../ui/src/relay/rosterSync.ts");
const { isResultFrame, isUpdateFrame } = require("../../relay/api/contract.mjs");

let seq = 0;
function rosterQuery(id = "refresh_" + ++seq) {
  return { type: "query", id, op: "roster.get", params: {} };
}
function authRoster(auth) {
  const { rooms, devices, inbox, rosterRev, cleanupPending, transportLimited } = auth;
  return { rooms, devices, inbox, rosterRev, cleanupPending, ...(transportLimited && { transportLimited }) };
}

// Exercise the production projection logic. A roster observation in a
// test is the state *after* this exact wire frame. Preserve the frame as
// received so tests can also check attribution, privacy and payload size.
function observeRoster() {
  let accountId, current;
  return frame => {
    if (frame.type === "auth_result" && frame.ok && frame.rosterRev) {
      accountId = frame.accountId;
      current = authRoster(frame);
      assert.ok(validRoster(current, accountId), "invalid initial roster");
      return frame;
    }
    const previous = current;
    if (frame.type === "result" && frame.op === "roster.get" && frame.ok) {
      assert.ok(isResultFrame(frame));
      current = frame.data;
    } else if (frame.type === "update" && frame.op === "roster") {
      assert.ok(isUpdateFrame(frame));
      current = applyRosterUpdate(current, frame.data);
    } else return frame;
    assert.ok(validRoster(current, accountId), "cannot apply v5 roster update");
    assert.ok(current.rosterRev > previous.rosterRev);
    const old = new Map(previous.inbox.map(entry => [entry.key, entry]));
    const upserts = current.inbox.filter(entry => {
      const prior = old.get(entry.key);
      old.delete(entry.key);
      return !prior || JSON.stringify(prior) !== JSON.stringify(entry);
    });
    return { type: "roster", ...current, id: frame.id, frame, upserts, removed: [...old.keys()] };
  };
}

module.exports = { authRoster, observeRoster, rosterQuery };
