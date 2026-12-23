// Inbox ledger relay integration tests (design D §1): real relay and two WebSocket channels —
// cap gating (auth/room_list/inbox_update), dialog lifecycle, ui_prompt fallback yielding to
// dialog, turn settlement with dismiss / subscribe clear, waiting rejecting dismiss, and
// restart recovery with reconciliation (stale sweep).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { startRelay } = require("../relay/server.js");

const LOCAL_TOKEN = ["inbox", "local", "token"].join("-");
const VIEWER_TOKEN = ["inbox", "viewer", "token"].join("-");
const R1 = "room-inbox-1";
const CAPS = ["err.v4", "msg.cid", "dialog.respond", "room.dialogs", "room.attention", "room.inbox"];

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-inbox-relay-"));
}

function boot(overrides = {}) {
  return startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: tmpDir(),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    allowLegacyLocal: true,
    viewerToken: VIEWER_TOKEN,
    flushIntervalMs: 10,
    perMessageDeflate: false,
    persistTranscripts: true,
    inboxResyncGraceMs: 400,
    ...overrides,
  });
}

function client(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
  const frames = [];
  const waiters = [];
  ws.on("message", (data) => {
    const msg = JSON.parse(data.toString());
    frames.push(msg);
    for (const w of [...waiters]) {
      if (!w.pred(msg)) continue;
      msg.__taken = true;
      waiters.splice(waiters.indexOf(w), 1);
      clearTimeout(w.timer);
      w.resolve(msg);
      break;
    }
  });
  const api = {
    ws,
    frames,
    opened: new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    }),
    send(obj) {
      ws.send(JSON.stringify(obj));
    },
    wait(pred, ms = 3000, what = "frame") {
      const hit = frames.find((f) => !f.__taken && pred(f));
      if (hit) {
        hit.__taken = true;
        return Promise.resolve(hit);
      }
      return new Promise((resolve, reject) => {
        const w = { pred, resolve, timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(w), 1);
          reject(new Error(`Timed out waiting for ${what}; received: ${frames.map((f) => f.type).join(",")}`));
        }, ms) };
        waiters.push(w);
      });
    },
    type(type, extra = () => true, ms) {
      return api.wait((f) => f.type === type && extra(f), ms, type);
    },
    close() {
      ws.terminate();
    },
  };
  return api;
}

async function extensionRoom(relay, roomId) {
  const c = client(relay.localPort);
  await c.opened;
  c.send({ type: "auth", role: "local", token: LOCAL_TOKEN });
  await c.type("auth_result");
  c.send({ type: "room_register", room: { id: roomId, label: roomId, cwd: "/tmp", epoch: 1, instance: "inst-" + roomId } });
  await c.type("room_registered");
  return c;
}

async function viewer(relay, caps) {
  const v = client(relay.viewerPort);
  await v.opened;
  const hello = { type: "auth", role: "viewer", token: VIEWER_TOKEN };
  if (Array.isArray(caps)) hello.caps = caps;
  v.send(hello);
  const auth = await v.type("auth_result");
  assert.equal(auth.ok, true);
  return { v, auth };
}

const ev = (room, event) => ({ type: "event", room, event });
const dialogOpen = (dialogId, extra = {}) => ({
  type: "dialog_open",
  dialogId,
  kind: "confirm",
  title: "Allow " + dialogId + "?",
  startedAt: 1000 + dialogId.length,
  timeout: 120000,
  ...extra,
});
const settleTurn = async (ext, room) => {
  ext.send(ev(room, { type: "agent_start" }));
  ext.send(ev(room, { type: "message_end", message: { role: "assistant", stopReason: "stop" } }));
  ext.send(ev(room, { type: "agent_settled" }));
};

const inboxUpdateWith = (pred) => (f) => f.type === "inbox_update" && pred(f);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("cap gating: clients without room.inbox receive no inbox field on auth_result or room_list", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const old = await viewer(relay, ["err.v4", "room.dialogs"]);
  t.after(() => old.v.close());
  assert.equal("inbox" in old.auth, false);
  old.v.send({ type: "list_rooms" });
  const list = await old.v.type("room_list");
  assert.equal("inbox" in list, false);

  const fresh = await viewer(relay, CAPS);
  t.after(() => fresh.v.close());
  assert.deepEqual(fresh.auth.inbox, []);
  fresh.v.send({ type: "list_rooms" });
  const list2 = await fresh.v.type("room_list");
  assert.deepEqual(list2.inbox, []);
});

test("dialog lifecycle: open records entry (snapshot + delta), close{reason:answered} removes and backfills tombstone", async (t) => {
  const dataDir = tmpDir();
  const relay = await boot({ dataDir });
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  ext.send(ev(R1, dialogOpen("dlg-1", { answerable: true })));
  const upd = await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.key === "dialog:room-inbox-1:dlg-1")));
  const entry = upd.upserts.find((e) => e.key === "dialog:room-inbox-1:dlg-1");
  assert.equal(entry.kind, "waiting");
  assert.equal(entry.subkind, "dialog");
  assert.equal(entry.dialogKind, "confirm");
  assert.equal(entry.answerable, true);
  assert.equal("options" in entry, false, "ledger must omit body fields");

  v.send({ type: "list_rooms" });
  const list = await v.type("room_list", (f) => Array.isArray(f.inbox) && f.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-1"));
  assert.ok(list);

  ext.send(ev(R1, { type: "dialog_close", dialogId: "dlg-1", outcome: "resolved", reason: "answered" }));
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes("dialog:room-inbox-1:dlg-1")));
  // Tombstone reason: close reason is backfilled to answered by observeRoomTurnEvent (not resolved)
  const accountsDir = path.join(dataDir, "accounts");
  const sub = fs.readdirSync(accountsDir).find((n) => fs.existsSync(path.join(accountsDir, n, "inbox.json")));
  const raw = JSON.parse(fs.readFileSync(path.join(accountsDir, sub, "inbox.json"), "utf8"));
  assert.equal(raw.tombs["dialog:room-inbox-1:dlg-1"].goneReason, "answered");
  assert.deepEqual(raw.entries, []);
});

test("same dialogId across two rooms does not collide: closing one leaves the other intact", async (t) => {
  const R2 = "room-inbox-2";
  const relay = await boot();
  t.after(() => relay.close());
  const ext1 = await extensionRoom(relay, R1);
  t.after(() => ext1.close());
  const ext2 = await extensionRoom(relay, R2);
  t.after(() => ext2.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  ext1.send(ev(R1, dialogOpen("dlg-1")));
  await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.key === "dialog:room-inbox-1:dlg-1")));
  ext2.send(ev(R2, dialogOpen("dlg-1")));
  await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.key === "dialog:room-inbox-2:dlg-1")));

  ext1.send(ev(R1, { type: "dialog_close", dialogId: "dlg-1", outcome: "resolved", reason: "answered" }));
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes("dialog:room-inbox-1:dlg-1")));

  v.send({ type: "list_rooms" });
  const list = await v.type("room_list", (f) => Array.isArray(f.inbox)
    && !f.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-1")
    && f.inbox.some((e) => e.key === "dialog:room-inbox-2:dlg-1"));
  assert.ok(list, "R1 entry removed while R2 entry stays");
});

test("ui_prompt fallback: enters ledger without dialog, yields when dialog opens, clears on end", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  ext.send(ev(R1, { type: "ui_prompt_start", kind: "confirm", title: "Legacy dialog" }));
  const upd = await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.subkind === "prompt")));
  const promptKey = upd.upserts.find((e) => e.subkind === "prompt").key;
  assert.ok(promptKey.startsWith(`prompt:${R1}:`));

  // Dialog opens: prompt entry is reconciled away (matches attention dedup discipline at ledger layer)
  ext.send(ev(R1, dialogOpen("dlg-9", { answerable: true })));
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes(promptKey) && f.upserts.some((e) => e.key === "dialog:room-inbox-1:dlg-9")));
  // While dialog stays present, prompt must not resurrect on another reconciliation (opening a second dialog)
  ext.send(ev(R1, dialogOpen("dlg-10", { answerable: true })));
  await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.key === "dialog:room-inbox-1:dlg-10")));
  v.send({ type: "list_rooms" });
  const list = await v.type("room_list", (f) => Array.isArray(f.inbox) && f.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-10"));
  assert.deepEqual(list.inbox.filter((e) => e.subkind === "prompt"), []);
});

test("turn settlement enters ledger; waiting rejects dismiss, done allows dismiss, subscribe clears turn", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());

  ext.send(ev(R1, dialogOpen("dlg-2", { answerable: true })));
  await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.key === "dialog:room-inbox-1:dlg-2")));
  // waiting rejects dismiss: no removed delta emitted and entry remains in snapshot
  v.send({ type: "inbox_dismiss", key: "dialog:room-inbox-1:dlg-2" });
  await sleep(250);
  assert.equal(v.frames.some((f) => f.type === "inbox_update" && Array.isArray(f.removed) && f.removed.includes("dialog:room-inbox-1:dlg-2")), false);
  v.send({ type: "list_rooms" });
  const still = await v.type("room_list", (f) => Array.isArray(f.inbox));
  assert.ok(still.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-2"), "waiting entry remains in ledger");

  await settleTurn(ext, R1);
  const upd = await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.subkind === "turn" && e.kind === "done")));
  const turnKey = upd.upserts.find((e) => e.subkind === "turn").key;
  assert.ok(turnKey.startsWith(`turn:${R1}:`));

  v.send({ type: "inbox_dismiss", key: turnKey });
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes(turnKey)));

  // Settle another turn, then clear via subscribing to the room
  await settleTurn(ext, R1);
  const upd2 = await v.type("inbox_update", inboxUpdateWith((f) => f.upserts.some((e) => e.subkind === "turn")));
  const turnKey2 = upd2.upserts.find((e) => e.subkind === "turn").key;
  v.send({ type: "subscribe", room: R1 });
  await v.type("subscribed");
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes(turnKey2)));
});

test("restart reconciliation: unread turn survives, waiting restores; confirmed waiting stays, unconfirmed becomes stale", async (t) => {
  const dataDir = tmpDir();
  const relay1 = await boot({ dataDir });
  const ext1 = await extensionRoom(relay1, R1);
  ext1.send(ev(R1, dialogOpen("dlg-keep", { answerable: true })));
  ext1.send(ev(R1, dialogOpen("dlg-lost", { answerable: true })));
  await settleTurn(ext1, R1);
  await sleep(150); // allow ledger flush to disk
  ext1.close();
  await relay1.close();

  const relay2 = await boot({ dataDir });
  t.after(() => relay2.close());
  const { v, auth } = await viewer(relay2, CAPS);
  t.after(() => v.close());
  const keys = auth.inbox.map((e) => e.key);
  assert.ok(keys.includes("dialog:room-inbox-1:dlg-keep"), "waiting restored after restart");
  assert.ok(keys.includes("dialog:room-inbox-1:dlg-lost"));
  assert.ok(keys.some((k) => k.startsWith(`turn:${R1}:`)), "unread turn survives restart");

  // Room returns and re-reports only dlg-keep (dlg-lost was handled locally)
  const ext2 = await extensionRoom(relay2, R1);
  t.after(() => ext2.close());
  ext2.send(ev(R1, dialogOpen("dlg-keep", { answerable: true })));
  // Grace period (400ms) expires: dlg-lost becomes stale and leaves; dlg-keep and turn remain
  await v.type("inbox_update", inboxUpdateWith((f) => f.removed.includes("dialog:room-inbox-1:dlg-lost")), 5000);
  v.send({ type: "list_rooms" });
  // Negative predicate skips any broadcast room_list emitted before the sweep
  const list = await v.type("room_list", (f) => Array.isArray(f.inbox) && !f.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-lost") && f.inbox.some((e) => e.key === "dialog:room-inbox-1:dlg-keep"));
  const after = list.inbox.map((e) => e.key);
  assert.ok(after.includes("dialog:room-inbox-1:dlg-keep"), "confirmed waiting entry remains");
  assert.equal(after.includes("dialog:room-inbox-1:dlg-lost"), false);
  assert.ok(after.some((k) => k.startsWith(`turn:${R1}:`)), "turn is untouched by sweep");
});

test("a full inbox keeps live deltas consistent with a reconnect snapshot after a completed turn", async (t) => {
  const { INBOX_PENDING_MAX } = require("../relay/inbox.js");
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const accountId = relay.rooms.peek(R1).accountId;
  for (let i = 0; i < INBOX_PENDING_MAX; i++) {
    relay.inbox.upsertScheduleError({ accountId, key: "sched:" + i, roomId: R1, at: 1000 + i });
  }
  relay.inbox.drainChanges();
  const { v, auth } = await viewer(relay, CAPS);
  t.after(() => v.close());
  assert.equal(auth.inbox.length, INBOX_PENDING_MAX);
  await settleTurn(ext, R1);
  await v.type("room_attention", (f) => f.room === R1 && f.lastTurnEnd?.kind === "done");
  // A higher-priority entry must still be sent and provides a barrier for all earlier deltas.
  ext.send(ev(R1, dialogOpen("next")));
  await v.type("inbox_update", (f) => f.upserts.some((entry) => entry.kind === "waiting"));
  const live = new Map(auth.inbox.map((entry) => [entry.key, entry]));
  for (const delta of v.frames.filter((f) => f.type === "inbox_update")) {
    for (const key of delta.removed) live.delete(key);
    for (const entry of delta.upserts) live.set(entry.key, entry);
  }
  const fresh = await viewer(relay, CAPS);
  t.after(() => fresh.v.close());
  assert.equal(live.size, INBOX_PENDING_MAX);
  assert.equal(live.has("sched:0"), false);
  assert.deepEqual([...live.values()].sort((a, b) => a.at - b.at), fresh.auth.inbox);
});

test("dismissing a turn clears matching attention on peers and on a new login without hiding newer turns", async (t) => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, CAPS);
  t.after(() => v.close());
  const { v: peer } = await viewer(relay, ["room.attention"]);
  t.after(() => peer.close());
  await settleTurn(ext, R1);
  const update = await v.type("inbox_update", f => f.upserts.some(e => e.subkind === "turn"));
  const entry = update.upserts.find(e => e.subkind === "turn");
  await peer.type("room_attention", f => f.room === R1 && f.lastTurnEnd?.at === entry.at);
  v.send({ type: "inbox_dismiss", key: entry.key });
  await v.type("inbox_update", f => f.removed.includes(entry.key));
  const fresh = await viewer(relay, CAPS);
  t.after(() => fresh.v.close());
  assert.deepEqual(fresh.auth.inbox, []);
  assert.equal(fresh.auth.rooms.find(room => room.id === R1).lastTurnEnd, null);
  await peer.type("room_attention", f => f.room === R1 && f.lastTurnEnd === null);
  await settleTurn(ext, R1);
  const next = await v.type("inbox_update", f => f.upserts.some(e => e.subkind === "turn"));
  const current = next.upserts.find(e => e.subkind === "turn");
  v.send({ type: "inbox_dismiss", key: entry.key });
  const later = await viewer(relay, CAPS);
  t.after(() => later.v.close());
  assert.equal(later.auth.rooms.find(room => room.id === R1).lastTurnEnd.at, current.at);
  assert.equal(later.auth.inbox[0].key, current.key);
});

test("receipts from a visible chat protect pending turns over hidden subscriptions and ignore stale reads", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const ext = await extensionRoom(relay, R1);
  t.after(() => ext.close());
  const { v } = await viewer(relay, [...CAPS, "inbox.dismiss", "inbox.read"]);
  t.after(() => v.close());
  const turn = async () => {
    await settleTurn(ext, R1);
    const update = await v.type("inbox_update", f => f.upserts.some(e => e.subkind === "turn"));
    return update.upserts.find(e => e.subkind === "turn");
  };
  const seen = async (id, row, room = R1) => {
    v.send({ type: "inbox_dismiss", id, key: row.key, expectedAt: row.at, seenIn: room });
    return v.type("ack", f => f.id === id);
  };
  const first = await turn();
  assert.equal((await seen("before", first)).ok, false);
  for (let i = 0; i < 2; i++) {
    v.send({ type: "subscribe", room: R1 });
    await v.type("subscribed");
    assert.equal(relay.inbox.snapshot()[0].key, first.key);
  }
  assert.equal((await seen("wrong", first, "other")).ok, false);
  const second = await turn();
  assert.notEqual(second.key, first.key);
  assert.equal((await seen("old", first)).ok, true);
  assert.equal(relay.inbox.snapshot()[0].key, second.key);
  assert.equal((await seen("current", second)).ok, true);
  assert.deepEqual(relay.inbox.snapshot(), []);
  assert.equal(relay.rooms.peek(R1).lastTurnEnd, null);
  assert.equal((await seen("again", second)).ok, true);
});

test("manual clear is scoped to the displayed reminder and publishes only after successful persistence", async t => {
  const relay = await boot();
  t.after(() => relay.close());
  const { v } = await viewer(relay, [...CAPS, "inbox.dismiss"]);
  t.after(() => v.close());
  const key = "sched:sch_inboxcheck";
  const alert = { key, roomId: R1, accountId: "admin", at: Date.now() };
  relay.inbox.upsertScheduleError(alert);
  relay.inbox.drainChanges();
  const request = async (id, expectedAt) => {
    v.send({ type: "inbox_dismiss", id, key, expectedAt });
    return v.type("ack", frame => frame.id === id);
  };
  assert.equal((await request("old", alert.at - 1)).code, "queue_conflict");
  const original = fs.renameSync;
  const badDisk = t.mock.method(fs, "renameSync", (src, dest) => {
    if (path.basename(dest) === "inbox.json") throw Object.assign(new Error("temporary failure"), { code: "EROFS" });
    return original(src, dest);
  });
  assert.equal((await request("failed", alert.at)).code, "server_error");
  assert.equal(relay.inbox.snapshot()[0].key, key);
  assert.equal(relay.inbox.drainChanges(), null);
  badDisk.mock.restore();
  assert.equal((await request("ok", alert.at)).ok, true);
  await v.type("inbox_update", frame => frame.removed.includes(key));
  assert.deepEqual(relay.inbox.snapshot(), []);
});
