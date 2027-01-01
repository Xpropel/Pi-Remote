"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ScheduleStore, scheduleCid, validateScheduleInput } = require("../relay/schedule");
const { ACCT, T0, makeWorld, createOnce } = require("./helpers/schedule");

for (const discovery of ["account", "scan"]) {
  test("schedule discovery retries a transient miss between matching file checks: " + discovery, t => {
    const w = makeWorld();
    w.addRoom("time");
    const timer = createOnce(w, "time", T0 + 60000);
    const file = w.store._file(ACCT);
    const read = fs.readFileSync;
    const missed = t.mock.method(fs, "readFileSync", (name, ...options) => {
      if (name === file) throw Object.assign(Error("temporarily absent"), { code: "ENOENT" });
      return read(name, ...options);
    });
    const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
    if (discovery === "scan") reopened.primeAll();
    else reopened.prime(ACCT);
    missed.mock.restore();
    assert.ok(reopened.readPending);
    reopened.retryWrites();
    assert.equal(reopened.readPending, false);
    assert.equal(reopened.get(ACCT, timer.id)?.text, timer.text);
  });
}

for (const stage of ["before", "during", "after"]) {
  test("a replaced schedule table cannot dispatch a stale group or overwrite the replacement: " + stage, t => {
    const w = makeWorld();
    w.addRoom("time");
    const jobs = ["a", "b"].map(text => createOnce(w, "time", T0 + 100, { text }));
    const file = w.store._file(ACCT);
    const original = fs.readFileSync(file);
    const replacement = JSON.stringify({ v: 1, accountId: ACCT, entries: [] });
    const rename = fs.renameSync;
    let changed = false;
    const publish = () => {
      if (changed) return;
      fs.writeFileSync(file + ".sync", replacement);
      rename(file + ".sync", file);
      changed = true;
    };
    if (stage === "before") publish();
    const sync = fs.fsyncSync;
    const fsync = t.mock.method(fs, "fsyncSync", fd => {
      sync(fd);
      if (stage === "during" && fs.fstatSync(fd).size > 64) publish();
    });
    const swap = t.mock.method(fs, "renameSync", (from, to) => {
      rename(from, to);
      if (stage === "after" && to === file) publish();
    });
    w.advance(100);
    w.engine.tick();
    fsync.mock.restore();
    swap.mock.restore();
    assert.ok(changed);
    assert.equal(w.deliveries.length, 0);
    assert.equal(fs.readFileSync(file, "utf8"), replacement);
    assert.equal(w.store.saved(ACCT), false);
    w.engine.tick();
    assert.equal(w.deliveries.length, 0);
    assert.equal(fs.readFileSync(file, "utf8"), replacement);
    fs.writeFileSync(file, original);
    w.engine.tick();
    assert.deepEqual(w.deliveries.map(item => item.entry.id), jobs.map(job => job.id));
    for (const delivery of w.deliveries) delivery.done({ ok: true, confirmed: true });
    w.engine.tick();
    assert.equal(w.deliveries.length, 2);
    const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
    assert.deepEqual(reopened.listRoom(ACCT, "time").map(row => row.lastDelivery), ["delivered", "delivered"]);
  });
}

test("a short schedule ticket write cannot send any part of the group", t => {
  const w = makeWorld();
  w.addRoom("time");
  const timers = ["a", "b"].map(text => createOnce(w, "time", T0 + 100, { text }));
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file);
  const write = fs.writeFileSync;
  let affected = 0;
  const short = t.mock.method(fs, "writeFileSync", (target, data, ...options) => {
    if (typeof target === "number" && typeof data === "string" && data.length === 64) {
      affected++;
      return write(target, data.slice(0, 16), ...options);
    }
    return write(target, data, ...options);
  });
  w.advance(100);
  w.engine.tick();
  short.mock.restore();
  assert.equal(affected, 1);
  assert.equal(w.deliveries.length, 0);
  assert.ok(fs.readFileSync(file).equals(original));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  w.engine.tick();
  assert.deepEqual(w.deliveries.map(row => row.entry.id), timers.map(timer => timer.id));
  for (const item of w.deliveries) item.done({ ok: true });
  w.engine.tick();
  assert.equal(w.deliveries.length, 2);
});

test("a create retry waits for the confirmed table before reporting a schedule back to the viewer", t => {
  const w = makeWorld();
  w.addRoom("one");
  const request = { roomId: "one", text: "accepted", kind: "once", segment: "steer", at: T0 + 60000, creationKey: "same" };
  const entry = w.engine.create(ACCT, request).entry;
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file);
  fs.unlinkSync(file);
  assert.equal(w.engine.create(ACCT, request).code, "result_unknown");
  assert.equal(w.engine.priorCreation(ACCT, request).code, "result_unknown");
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, original);
  assert.equal(w.engine.priorCreation(ACCT, request).entry.id, entry.id);
  w.engine.tick();
  assert.ok(w.store.saved(ACCT));
  assert.equal(w.store.listRoom(ACCT, "one").length, 1);
});

test("a conflict in one table does not delay another account or keep rereading identical conflicts", t => {
  const w = makeWorld();
  w.addRoom("one");
  w.addRoom("two", true, "another");
  const timer = createOnce(w, "one", T0 + 1000, { text: "Early" });
  const other = w.engine.create("another", { roomId: "two", text: "Later", kind: "once", segment: "steer", at: T0 + 1000 }).entry;
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file, "utf8");
  const alternate = original.replace("Early", "Later");
  assert.notEqual(original, alternate);
  fs.writeFileSync(file + ".sync", alternate);
  fs.renameSync(file + ".sync", file);
  const read = fs.readFileSync;
  let reads = 0;
  const tracker = t.mock.method(fs, "readFileSync", (name, ...args) => {
    if (file === name) reads++;
    return read(name, ...args);
  });
  w.advance(1000);
  for (let i = 0; i < 5; i++) w.engine.tick();
  assert.equal(reads, 1);
  assert.deepEqual(w.deliveries.map(d => d.entry.id), [other.id]);
  w.deliveries[0].done({ ok: true, confirmed: true });
  assert.ok(w.store.saved("another"));
  assert.equal(w.store.saved(ACCT), false);
  fs.writeFileSync(file + ".sync", original);
  fs.renameSync(file + ".sync", file);
  w.engine.tick();
  assert.equal(reads, 2);
  tracker.mock.restore();
  assert.deepEqual(w.deliveries.map(d => d.entry.id), [other.id, timer.id]);
  w.deliveries[1].done({ ok: true, confirmed: true });
  assert.ok(w.store.saved(ACCT));
});

test("a new table appearing after an empty account was loaded is left intact", () => {
  const w = makeWorld();
  w.addRoom("one");
  w.store.prime(ACCT);
  const file = w.store._file(ACCT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const arrived = JSON.stringify({ v: 1, accountId: ACCT, entries: [] });
  fs.writeFileSync(file, arrived);
  const request = { roomId: "one", kind: "once", at: T0 + 60000, segment: "steer", text: "later" };
  assert.equal(w.engine.create(ACCT, request).code, "server_error");
  w.engine.tick();
  assert.equal(fs.readFileSync(file, "utf8"), arrived);
  assert.deepEqual(w.store.listRoom(ACCT, "one"), []);
  fs.unlinkSync(file);
  assert.ok(w.engine.create(ACCT, request).entry);
  assert.ok(w.store.saved(ACCT));
});

test("initial discovery rejects partial reads and malformed UTF-8 even if JSON would still parse", t => {
  const w = makeWorld();
  w.addRoom("one");
  const timer = createOnce(w, "one", T0 + 60000);
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file);
  const read = fs.readFileSync;
  const partial = t.mock.method(fs, "readFileSync", (name, ...args) =>
    name === file ? original.subarray(0, -1) : read(name, ...args));
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.prime(ACCT);
  partial.mock.restore();
  assert.ok(store.readPending);
  const broken = Buffer.from(original);
  broken[original.indexOf(timer.text)] = 0xff;
  fs.writeFileSync(file, broken);
  store.retryWrites();
  assert.ok(store.readPending);
  assert.equal(store.armedCount(ACCT), 0);
  fs.writeFileSync(file, original);
  store.retryWrites();
  assert.equal(store.readPending, false);
  assert.equal(store.get(ACCT, timer.id).text, timer.text);
});

test("a table replaced while spending a batch ticket stops only the unsent suffix", t => {
  const w = makeWorld();
  w.addRoom("group");
  const jobs = ["alpha", "beta", "gamma"].map(text => createOnce(w, "group", T0 + 10, { text }));
  const table = w.store._file(ACCT);
  const foreign = JSON.stringify({ v: 1, accountId: ACCT, entries: [] });
  const write = fs.writeSync;
  let marker, spends = 0;
  const interrupted = t.mock.method(fs, "writeSync", (fd, data, offset, size, position) => {
    const n = write(fd, data, offset, size, position);
    if (size === 32 && Buffer.isBuffer(data) && ++spends === 2) {
      marker = fs.readFileSync(table);
      fs.writeFileSync(table + ".incoming", foreign);
      fs.renameSync(table + ".incoming", table);
    }
    return n;
  });
  w.advance(10);
  w.engine.tick();
  interrupted.mock.restore();
  assert.equal(spends, 2);
  assert.ok(marker);
  assert.deepEqual(w.deliveries.map(d => d.entry.id), [jobs[0].id]);
  w.deliveries[0].done({ ok: true, confirmed: true });
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(fs.readFileSync(table, "utf8"), foreign);
  assert.ok(w.store.writePending);
  fs.writeFileSync(table, marker);
  w.engine.tick();
  assert.deepEqual(w.deliveries.map(d => d.entry.id), jobs.map(job => job.id));
  w.deliveries[1].done({ ok: true, confirmed: true });
  w.deliveries[2].done({ ok: true, confirmed: true });
  assert.ok(w.store.saved(ACCT));
  const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
  reopened.primeAll();
  assert.deepEqual(reopened.listRoom(ACCT, "group").map(row => row.lastDelivery), jobs.map(() => "delivered"));
});

test("a transient stat failure just after installing the dispatch marker allows a verified rollback", t => {
  const w = makeWorld();
  w.addRoom("one");
  const job = createOnce(w, "one", T0 + 50);
  const table = w.store._file(ACCT);
  let installed = false, failed = false;
  const rename = fs.renameSync;
  const stat = fs.lstatSync;
  const swap = t.mock.method(fs, "renameSync", (from, to) => {
    rename(from, to);
    if (to === table) installed = true;
  });
  const transient = t.mock.method(fs, "lstatSync", (file, ...args) => {
    if (file === table && installed && !failed) {
      failed = true;
      throw Object.assign(Error("Unavailable"), { code: "EIO" });
    }
    return stat(file, ...args);
  });
  w.advance(50);
  w.engine.tick();
  swap.mock.restore();
  transient.mock.restore();
  assert.equal(failed, true);
  assert.equal(w.deliveries.length, 0);
  assert.ok(w.store.saved(ACCT));
  const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.equal(reopened.get(ACCT, job.id).state, "armed");
  w.engine.tick();
  assert.deepEqual(w.deliveries.map(d => d.entry.id), [job.id]);
  w.deliveries[0].done({ ok: true, confirmed: true });
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
});

test("a saved timer must have lossless integer timestamps accepted by the schedule protocol", () => {
  const { scheduleItem } = require("../relay/api/contract.mjs");
  const w = makeWorld();
  w.addRoom("clock");
  const timer = createOnce(w, "clock", T0 + 100);
  const table = w.store._file(ACCT);
  const initial = fs.readFileSync(table, "utf8");
  for (const field of ["createdAt", "stateAt", "lastFiredAt", "nextAt", "expireAt"]) {
    for (const value of [0, T0 + 0.125]) {
      const raw = JSON.parse(initial);
      raw.entries[0][field] = value;
      if (field === "nextAt") raw.entries[0].at = value;
      fs.writeFileSync(table, JSON.stringify(raw));
      const store = new ScheduleStore(w.accountsDir, { now: w.now });
      store.prime(ACCT);
      assert.ok(store.readPending, field + " " + value);
      assert.deepEqual(store.armedEntries(true, true), []);
      fs.writeFileSync(table, initial);
      store.retryWrites();
      assert.equal(store.get(ACCT, timer.id).text, timer.text);
      assert.ok(scheduleItem.is(store.listRoom(ACCT, timer.roomId)[0]));
    }
  }
});

for (const route of ["acknowledgement", "reconnect", "late receipt"]) {
  test("the next run cannot push a recurring timer beyond the calendar on " + route, () => {
    const w = makeWorld();
    const room = w.addRoom("clock", route !== "reconnect");
    const end = 8640000000000000;
    // Miss the second tick by 1 ms while still inside the confirmation window.
    if (route === "late receipt") w.setNow(end - 2 - 120_000);
    const intervalMs = route === "late receipt" ? 60_000 : end - 2 - T0;
    const timer = w.engine.create(ACCT, { roomId: "clock", text: "last tick", segment: "steer",
      kind: "every", intervalMs, expireAt: end }).entry;
    w.setNow(timer.nextAt);
    w.engine.tick();
    const sent = route === "reconnect" ? 0 : 1;
    assert.equal(w.deliveries.length, sent);
    if (sent) w.deliveries[0].done({ ok: true, pending: route === "late receipt", confirmed: route === "acknowledgement" });
    w.setNow(end - 1);
    room.online = true;
    if (route === "late receipt") w.engine.noteRemoteDelivered(scheduleCid(timer, 1), w.now(), room);
    if (route === "reconnect") w.engine.tick();
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.prime(ACCT);
    assert.equal(store.readPending, false);
    assert.equal(store.get(ACCT, timer.id).nextAt, end);
    w.advance(1);
    w.engine.tick();
    assert.equal(timer.retireReason, "expired");
    assert.equal(w.deliveries.length, sent);
  });
}

test("schedule validation cannot acknowledge fractional milliseconds or an invalid default expiry", () => {
  const fields = { roomId: "clock", text: "time", segment: "steer" };
  for (const timing of [
    { kind: "once", at: T0 + 0.25 }, { kind: "every", intervalMs: 60001.5 },
    { kind: "once", at: T0 + 1, expireAt: T0 + 2.25 },
  ]) assert.equal(validateScheduleInput({ ...fields, ...timing }, T0).code, "bad_args");
  const end = 8640000000000000;
  const result = validateScheduleInput({ ...fields, kind: "once", at: end - 1 }, end - 2);
  assert.equal(result.fields.expireAt, end);
});

test("a recovery copy cannot truncate a table when a short read still parses as valid JSON", t => {
  const { holdAfterRestore, inspectSchedules } = require("../relay/scheduleRecovery");
  const w = makeWorld();
  w.addRoom("copy");
  createOnce(w, "copy", T0 + 100);
  const table = w.store._file(ACCT);
  const before = fs.readFileSync(table);
  const read = fs.readFileSync;
  const partial = t.mock.method(fs, "readFileSync", (file, ...args) =>
    file === table ? before.subarray(0, -1) : read(file, ...args));
  assert.throws(() => inspectSchedules(table), { code: "INVALID_SCHEDULES" });
  assert.throws(() => holdAfterRestore(w.accountsDir), { code: "INVALID_SCHEDULES" });
  partial.mock.restore();
  assert.deepEqual(fs.readFileSync(table), before);
  assert.equal(holdAfterRestore(w.accountsDir), 1);
  assert.deepEqual(inspectSchedules(table), { armed: 0, held: 1 });
});

test("only the persisted schedule includes body, retry information and handoff markers", () => {
  const { scheduleItem } = require("../relay/api/contract.mjs");
  const w = makeWorld();
  w.addRoom("preview");
  const body = "📄".repeat(80) + "full message";
  const key = "unique-creation-key";
  const first = createOnce(w, "preview", T0 + 10, { text: body, creationKey: key });
  createOnce(w, "preview", T0 + 10);
  w.advance(10);
  w.engine.tick();
  const disk = JSON.parse(fs.readFileSync(w.store._file(ACCT), "utf8")).entries[0];
  assert.equal(disk.text, body);
  assert.equal(disk.id, first.id);
  assert.equal(disk.creationKey, key);
  assert.ok(disk.inFlight);
  assert.ok(disk.handoff);
  const [row] = w.store.listRoom(ACCT, "preview");
  assert.ok(scheduleItem.is(row));
  assert.equal(row.textPreview, "📄".repeat(60));
  assert.equal(row.dispatching, true);
  for (const field of ["text", "creationKey", "handoff", "inFlight", "accessRevision"]) {
    assert.equal(Object.hasOwn(row, field), false);
  }
  assert.equal(w.engine.textOf(ACCT, first.id).text, body);
});
