"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { AttachController, sealAckText } = require("../deploy/attach.cjs");
const { contentPage, isContentHits } = require("../deploy/lib/contract.generated.mjs");
const { connectCatalog } = require("./helpers/attach-v5.cjs");

const message = (id, content, role = "user") => ({ type: "message", id, message: { role, content } });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "content-search-")));
  const agentDir = path.join(root, "profile");
  const cwd = path.join(root, "workspace");
  const custom = path.join(cwd, ".pi", "settings.json");
  const folder = path.join(agentDir, "sessions", "--project--");
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(path.dirname(custom), { recursive: true });
  const ctl = new AttachController({
    deviceId: "desk", accountId: "admin", projects: [cwd], agentDir,
    env: { HOME: root, PI_CODING_AGENT_DIR: agentDir }, exitHome: root,
    attachFile: path.join(agentDir, "attach.json"), status: false, writeOut() {}, exit() {},
  });
  const frames = [];
  connectCatalog(ctl, frames);
  t.after(() => {
    ctl.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(id, rows, dir = folder, workspace = cwd) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, id + ".jsonl");
    const header = { type: "session", version: 3, id, cwd: workspace };
    fs.writeFileSync(file, [header, ...rows].map(x => typeof x === "string" ? x : JSON.stringify(x)).join("\n"));
    return file;
  }
  function candidates() {
    return [...ctl.publishedSessions.values()].map(record => ({
      id: record.id, fileRevision: record.row.fileRevision, clearedAt: 0,
    }));
  }
  let number = 0;
  function request(query, extra = {}) {
    return {
      type: "content_search", requestId: "search" + ++number, deviceId: ctl.deviceId,
      query, limit: 20, files: candidates(), ...extra,
    };
  }
  async function search(query, extra) {
    const frame = request(query, extra);
    await ctl.handleMessage(frame);
    const matches = frames.filter(x => x.type === "content_result" && x.requestId === frame.requestId);
    assert.equal(matches.length, 1);
    const [response] = matches;
    assert.equal(response.deviceId, frame.deviceId);
    if (response.ok) assert.equal(contentPage.is(response.data), true);
    else assert.deepEqual(Object.keys(response).sort(), ["code", "deviceId", "ok", "requestId", "type"]);
    return response;
  }
  return { ctl, root, cwd, folder, custom, write, frames, candidates, request, search };
}

test("overlapping searches normalize a visible message once and leave non-message rows alone", async t => {
  const { ctl, write, search } = fixture(t);
  const visible = "Workspace-Mark a \t\r\n   \u2009Mixed 文本 İ📍";
  const hidden = "Workspace-Mark private a Mixed";
  write("work", [
    message("seen", visible),
    message("seen2", [{ type: "text", text: "Workspace-Mark a " }, { type: "text", text: "Mixed 文本 İ📍" }], "assistant"),
    message("tool", hidden, "toolResult"),
    message("secret", [{ type: "thinking", text: hidden }], "assistant"),
  ]);
  await ctl.publishLibrary();
  let folded = 0;
  const lower = String.prototype.toLowerCase;
  const observe = t.mock.method(String.prototype, "toLowerCase", function() {
    if (this.startsWith("Workspace-Mark ")) folded++;
    return lower.call(this);
  });
  let first, second;
  try { [first, second] = await Promise.all([search("a \t mixed"), search("İ📍")]); }
  finally { observe.mock.restore(); }
  for (const result of [first, second]) {
    assert.equal(result.data.results.length, 1);
    assert.equal(result.data.results[0].matchCount, 2);
    assert.deepEqual(result.data.results[0].snippets, ["seen", "seen2"].map(entryId =>
      ({ entryId, text: "Workspace-Mark a Mixed 文本 İ📍" })));
  }
  assert.equal(folded, 2);
  assert.equal(ctl.contentReads.size, 0);
  assert.equal((await search("Workspace-Mark")).data.results[0].matchCount, 2);
});

test("device search agrees with whitespace folding for every ECMAScript whitespace character", async t => {
  const { ctl, write, search } = fixture(t);
  const spaces = [];
  for (let code = 0; code <= 0xffff; code++) {
    const char = String.fromCharCode(code);
    if (/\s/.test(char)) spaces.push(char);
  }
  const rows = spaces.map((space, i) => message("row-" + i, "İa" + space + "β" + space + " \t" + space + "中"));
  write("unicode", [...rows, message("narrow", "İa\u200bβ\u200b中")]);
  await ctl.publishLibrary();
  const [all, only] = await Promise.all([search("İa β 中"), search("İa\u200bβ")]);
  assert.equal(all.data.results[0].matchCount, spaces.length);
  for (const row of all.data.results[0].snippets) assert.equal(row.text, "İa β 中");
  assert.deepEqual(only.data.results[0].snippets, [{ text: "İa\u200bβ\u200b中", entryId: "narrow" }]);
});

test("message excerpts preserve original spelling and include a full hit when lowercasing expands characters", async t => {
  const { ctl, write, search } = fixture(t);
  const original = "İstanbul 📑 Index.ts — ExportReport()";
  const long = "中".repeat(59) + "📑" + "İ".repeat(100) + " — End";
  write("mixed", [message("first", original), message("later", long)]);
  await ctl.publishLibrary();
  const short = await search("index.ts");
  assert.equal(short.data.results[0].snippets[0].text, original);
  const expanded = await search("İ".repeat(100));
  const snippet = expanded.data.results[0].snippets[0].text;
  assert.ok(snippet.length <= 160);
  assert.ok(long.includes(snippet));
  assert.ok(snippet.includes("İ".repeat(100)));
  assert.ok(snippet.isWellFormed());
});

test("a session with a UTF-8 BOM is searchable under the same validated header as its catalog row", async t => {
  const { ctl, write, search } = fixture(t);
  const file = write("unicode", [message("hello", "田园 notes")]);
  fs.writeFileSync(file, "\uFEFF" + fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
  await ctl.publishLibrary();
  assert.equal(ctl.publishedSessions.get("unicode")?.row.messageCount, 1);
  const { data } = await search("田园");
  assert.equal(data.skippedFiles + data.partialFiles, 0);
  assert.deepEqual(data.results.map(row => row.id), ["unicode"]);
  assert.deepEqual(data.results[0].snippets, [{ entryId: "hello", text: "田园 notes" }]);
});

test("a pinned workspace keeps its search results when a Pi header uses a trailing separator", async t => {
  const { encodeCwdDir } = require("../deploy/lib/attach-launch.cjs");
  const { ctl, folder, cwd, write, search, candidates } = fixture(t);
  ctl.sessionAccess = "projects";
  const project = path.join(path.dirname(folder), encodeCwdDir(cwd, ctl.platform));
  write("wanted", [message("one", "Search target")], project, cwd + path.sep);
  write("outside", [message("two", "Search outside-secret-marker")], project, cwd + "-other" + path.sep);
  await ctl.publishLibrary();
  assert.deepEqual(candidates().map(f => f.id), ["wanted"]);
  assert.equal(ctl.publishedSessions.get("wanted").row.cwd, cwd);
  const { data } = await search("Search");
  assert.equal(data.skippedFiles + data.partialFiles, 0);
  assert.deepEqual(data.results.map(row => row.id), ["wanted"]);
  assert.equal(data.results[0].cwd, cwd);
  assert.ok(!JSON.stringify(data).includes("outside-secret-marker"));
});

test("one device search finds messages without an online room and ignores titles, tools, attachments and private fields", async t => {
  const { ctl, write, cwd, search } = fixture(t);
  const file = write("session", [
    message("a", "Leading AMETHYST\nline"), message("b", [{ type: "text", text: "second amethyst" }], "assistant"),
    { type: "session_info", name: "My project" },
  ]);
  write("another", [
    { type: "session_info", name: "amethyst" },
    message("thinking", [
      { type: "thinking", thinking: "amethyst" }, { type: "image", data: "amethyst" },
      { type: "toolCall", arguments: { value: "amethyst" } },
    ], "assistant"),
    message("tool", [{ type: "text", text: "amethyst" }], "toolResult"),
    message("system", "amethyst", "system"),
    { type: "custom_message", content: "amethyst" },
  ]);
  await ctl.publishLibrary();
  assert.equal(ctl.onlineRooms.length, 0);
  const upper = await search("AMETHYST");
  const lower = await search("amethyst");
  assert.equal(lower.ok, true);
  assert.deepEqual(upper.data, lower.data);
  assert.equal(lower.data.scannedFiles, 2);
  assert.equal(lower.data.skippedFiles + lower.data.partialFiles, 0);
  assert.deepEqual(lower.data.results, [{
    id: "session", fileRevision: ctl.publishedSessions.get("session").row.fileRevision, clearedAt: 0, session: file, title: "My project", cwd,
    mtime: Math.trunc(fs.statSync(file).mtimeMs), matchCount: 2,
    snippets: [{ entryId: "a", text: "Leading AMETHYST line" }, { entryId: "b", text: "second amethyst" }],
  }]);
  assert.deepEqual((await search(".*")).data.results, [], "query is a literal substring");
});

test("the ordered candidate prefix and cleared generation survive result limits", async t => {
  const { ctl, write, candidates, search } = fixture(t);
  for (const id of ["a", "b", "c"]) write(id, [message("q", id === "a" ? "nothing" : "needle")]);
  await ctl.publishLibrary();
  const files = candidates().sort((a, b) => a.id.localeCompare(b.id));
  files[1].clearedAt = 888;
  const first = await search("needle", { files, limit: 1 });
  assert.equal(first.data.scannedFiles, 2);
  assert.equal(first.data.results[0].clearedAt, 888);
  assert.equal(first.data.results[0].id, "b");
  const last = await search("needle", { files: files.slice(2) });
  assert.equal(last.data.scannedFiles, 1);
  assert.equal(last.data.results[0].id, "c");
  assert.deepEqual((await search("needle", { files: [] })).data, {
    results: [], scannedFiles: 0, skippedFiles: 0, partialFiles: 0,
  });
});

test("a new file at the same path and old mtime does not answer an older revision", async t => {
  const { ctl, write, candidates, search } = fixture(t);
  const old = write("one", [message("q", "needle-old")]);
  await ctl.publishLibrary();
  const files = candidates();
  const prior = fs.statSync(old);
  fs.renameSync(old, old + ".old");
  write("one", [message("q", "needle-new")]);
  fs.utimesSync(old, prior.atime, prior.mtime);
  const obsolete = await search("needle", { files });
  assert.equal(obsolete.data.skippedFiles, 1);
  assert.deepEqual(obsolete.data.results, []);
  await ctl.rescanOnce();
  assert.notEqual(files[0].fileRevision, candidates()[0].fileRevision);
  assert.equal((await search("needle", { files })).data.skippedFiles, 1);
  const current = await search("needle");
  assert.equal(current.data.results[0].snippets[0].text, "needle-new");
});

test("workspace folder overrides and their revocation are checked at search time", async t => {
  const { ctl, cwd, write, search, custom, candidates } = fixture(t);
  const logs = path.join(cwd, "history");
  fs.writeFileSync(custom, '{"sessionDir":"history"}');
  write("valid", [message("q", "needle visible")], logs);
  write("outside", [message("q", "needle hidden")], logs, path.dirname(cwd));
  fs.writeFileSync(path.join(logs, "other.jsonl"), JSON.stringify(message("q", "needle unrelated")));
  await ctl.publishLibrary();
  assert.deepEqual(candidates().map(x => x.id), ["valid"]);
  assert.equal((await search("needle")).data.results.length, 1);
  fs.unlinkSync(custom);
  const stale = await search("needle");
  assert.equal(stale.data.skippedFiles, 1);
  assert.deepEqual(stale.data.results, []);
});

test("query validation rejects malformed selectors and never follows a supplied path", async t => {
  const { ctl, write, candidates, search, frames } = fixture(t);
  const file = write("one", [message("q", "needle")]);
  await ctl.publishLibrary();
  const [one] = candidates();
  for (const query of ["", "n", "n".repeat(101), " bad", "no\n", 1, null, { enc: 1, ct: "" }]) {
    assert.equal((await search(query)).code, "bad_args");
  }
  for (const extra of [
    { path: file }, { limit: 0 }, { limit: 21 }, { limit: 1.1 }, { files: [one, one] },
    { files: [{ ...one, file }] }, { files: [{ ...one, clearedAt: -1 }] },
    { files: [{ ...one, fileRevision: " " }] }, { files: [{ ...one, id: "../one" }] },
    { files: Array.from({ length: 201 }, (_, i) => ({ ...one, id: "session" + i })) },
  ]) assert.equal((await search("needle", extra)).code, "bad_args");
  const missing = await search("needle", { files: [{ ...one, id: "unpublished" }] });
  assert.equal(missing.data.skippedFiles, 1);
  const count = frames.length;
  await ctl.handleMessage({ type: "content_search", requestId: "unbound", deviceId: "other" });
  assert.equal(frames.length, count);
});

test("one large or corrupt line cannot hide subsequent messages or mark the file complete", async t => {
  const { ctl, write, search, candidates } = fixture(t);
  const giant = "X".repeat(4 * 1024 * 1024 + 10);
  write("huge", [message("a", "needle before"), message("b", "needle " + giant), message("c", "needle after")]);
  write("bad", ["{broken", message("q", "needle retained")]);
  write("long", [message("q", "needle early " + "x".repeat(40000)), message("q2", "x".repeat(40000) + "needle late")]);
  write("enough", Array.from({ length: 61 }, (_, i) => message("entry" + i, "needle " + i)));
  await ctl.publishLibrary();
  assert.equal(candidates().length, 4);
  const result = (await search("needle")).data;
  assert.equal(result.partialFiles, 4);
  assert.equal(result.scannedFiles + result.skippedFiles, 0);
  const rows = Object.fromEntries(result.results.map(row => [row.id, row]));
  assert.equal(rows.enough.matchCount, 50);
  assert.equal(rows.enough.snippets.length, 3);
  assert.equal(rows.long.matchCount, 1);
  assert.equal(rows.long.snippets[0].text.length, 160);
  assert.equal(rows.bad.matchCount, 1);
  assert.deepEqual(rows.huge.snippets.map(x => x.entryId), ["a", "c"]);
});

test("an exact 64 KiB UTF-8 boundary and a large legal entry retain intact non-ASCII snippets", async t => {
  const { cwd, ctl, write, search } = fixture(t);
  const header = JSON.stringify({ type: "session", version: 3, id: "unicode", cwd }) + "\n";
  const prefix = JSON.stringify(message("q", "")).split('"content":"')[0] + '"content":"';
  const filler = JSON.stringify({ type: "ignored", value: "" }) + "\n";
  const length = 65535 - Buffer.byteLength(header + filler + prefix);
  write("unicode", [{ type: "ignored", value: "x".repeat(length) }, message("q", "蓝莓🍑")]);
  write("below", [{ ...message("yes", "蓝莓🍑"), filler: "b".repeat(1024 * 1024) }]);
  await ctl.publishLibrary();
  const result = (await search("蓝莓")).data;
  assert.equal(result.scannedFiles, 2);
  assert.equal(result.partialFiles, 0);
  for (const hit of result.results) assert.equal(hit.snippets[0].text, "蓝莓🍑");
});

function seal(key, body) {
  return { enc: 1, ct: sealAckText(key, JSON.stringify(body)) };
}

function open(key, value) {
  const binary = Buffer.from(value.ct, "base64");
  const cipher = crypto.createDecipheriv("aes-256-gcm", key, binary.subarray(0, 12));
  cipher.setAuthTag(binary.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(binary.subarray(12, -16)), cipher.final()]));
}

test("sealed queries and results use the same ACK, device and fresh binding even on an empty page", async t => {
  const { ctl, write, search, frames } = fixture(t);
  const key = crypto.randomBytes(32);
  ctl.authMode = "key";
  ctl.archiveAckKey = () => key;
  write("one", [message("q", "needle private content")]);
  await ctl.publishLibrary();
  const body = { type: "search.query", deviceId: ctl.deviceId, binding: "a0".repeat(16), text: "needle" };
  const query = seal(key, body);
  const reply = await search(query);
  assert.equal(reply.ok, true);
  assert.equal(reply.data.results.enc, 1);
  const hits = open(key, reply.data.results);
  assert.equal(hits.type, "search.results");
  assert.equal(hits.deviceId, "desk");
  assert.equal(hits.binding, body.binding);
  assert.equal(isContentHits(hits.results), true);
  assert.equal(hits.results[0].snippets[0].text, "needle private content");
  const empty = await search(query, { files: [] });
  assert.deepEqual(open(key, empty.data.results), { ...hits, results: [] });
  assert.equal((await search("needle")).code, "crypto_required");
  assert.equal((await search(seal(crypto.randomBytes(32), body))).code, "key_mismatch");
  assert.equal((await search(seal(key, { ...body, deviceId: "other" }))).code, "bad_args");
  assert.equal((await search(seal(key, hits))).code, "bad_args");
  assert.equal((await search(seal(key, { ...body, binding: "short" }))).code, "bad_args");
  ctl.archiveAckKey = () => null;
  assert.equal((await search(query)).code, "crypto_required");
  assert.equal((await search("needle")).code, "crypto_required");
  assert.equal(JSON.stringify(frames).includes("needle"), false);
  assert.equal(JSON.stringify(frames).includes(body.binding), false);
});

test("a cancelled, superseded or overloaded request cannot publish to a different reader", async t => {
  const { ctl, write, request, frames } = fixture(t);
  write("one", [message("q", "needle")]);
  await ctl.publishLibrary();
  const a = request("needle");
  const b = request("needle");
  const c = request("needle");
  const first = ctl.handleMessage(a);
  const stale = ctl.handleMessage(b);
  await ctl.handleMessage(c);
  assert.equal(frames.at(-1).code, "busy");
  ctl.handleMessage({ type: "content_cancel", deviceId: "other", requestId: a.requestId });
  assert.equal(ctl.contentReads.size, 2);
  ctl.handleMessage({ type: "content_cancel", deviceId: ctl.deviceId, requestId: a.requestId });
  assert.equal(ctl.contentReads.size, 1);
  connectCatalog(ctl, frames);
  await Promise.all([first, stale]);
  assert.equal(ctl.contentReads.size, 0);
  assert.deepEqual(frames.filter(x => x.type === "content_result").map(x => x.requestId), [c.requestId]);
});

test("cancellation during a real file read closes the descriptor and sends no result", async t => {
  const { ctl, write, request, frames } = fixture(t);
  const file = write("one", [message("q", "needle " + "a".repeat(120000))]);
  await ctl.publishLibrary();
  const frame = request("needle");
  let closed = false;
  const original = fs.promises.open;
  t.mock.method(fs.promises, "open", async (...args) => {
    const fd = await original(...args);
    if (args[0] === file) {
      const read = fd.read.bind(fd);
      fd.read = async (...input) => {
        const bytes = await read(...input);
        ctl.handleMessage({ type: "content_cancel", deviceId: ctl.deviceId, requestId: frame.requestId });
        return bytes;
      };
      fd.once("close", () => { closed = true; });
    }
    return fd;
  });
  await ctl.handleMessage(frame);
  assert.equal(closed, true);
  assert.equal(ctl.contentReads.size, 0);
  assert.equal(frames.some(x => x.type === "content_result"), false);
});

test("small file searches preserve the offered order and stop at the requested prefix", async t => {
  const { ctl, write, search, candidates } = fixture(t);
  for (let i = 0; i < 9; i++) write("row-" + i, [message("q", i ? "needle " + i : "unrelated")]);
  await ctl.publishLibrary();
  const files = candidates().sort((a, b) => a.id.localeCompare(b.id));
  const calls = [];
  let released = false;
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    calls.push(path.basename(file));
    if (calls.length === 1) {
      await new Promise(resolve => setImmediate(resolve));
      released = true;
    }
    return open(file, ...args);
  });
  const first = search("needle", { files, limit: 2 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, false);
  assert.deepEqual(calls, ["row-0.jsonl", "row-1.jsonl"]);
  const { data } = await first;
  assert.equal(data.scannedFiles, 3);
  assert.deepEqual(data.results.map(hit => hit.id), ["row-1", "row-2"]);
  assert.deepEqual(calls, ["row-0.jsonl", "row-1.jsonl", "row-2.jsonl"]);
  const next = await search("needle", { files: files.slice(3), limit: 1 });
  assert.deepEqual(next.data.results.map(hit => hit.id), ["row-3"]);
  assert.equal(calls.length, 4);
});

test("attachment-heavy rows use the original byte limit and preserve visible Unicode beside images", async t => {
  const { ctl, write, search } = fixture(t);
  const row = bytes => message("picture", [
    { type: "image", data: "A".repeat(bytes), mimeType: "image/png" },
    { type: "text", text: "蓝莓笔记 🍑" },
  ]);
  write("inside", [row(1024 * 1024)]);
  write("large", [row(4 * 1024 * 1024), message("later", "蓝莓笔记 on the next line")]);
  await ctl.publishLibrary();
  const { data } = await search("蓝莓");
  assert.equal(data.scannedFiles, 1);
  assert.equal(data.partialFiles, 1);
  const results = new Map(data.results.map(r => [r.id, r.snippets]));
  assert.deepEqual(results.get("inside"), [{ entryId: "picture", text: "蓝莓笔记 🍑" }]);
  assert.deepEqual(results.get("large"), [{ entryId: "later", text: "蓝莓笔记 on the next line" }]);
});

test("concurrent searches open small common histories once with independent order, matches and cursors", async t => {
  const { ctl, write, search, candidates } = fixture(t);
  for (let i = 0; i < 12; i++) write("pair-" + String(i).padStart(2, "0"), [
    message("head", i === 0 ? "amber" : "other"),
    message("end", i === 11 ? "sapphire" : "other"),
  ]);
  await ctl.publishLibrary();
  const files = candidates().sort((a, b) => a.id.localeCompare(b.id));
  const opens = [];
  const openFile = fs.promises.open;
  t.mock.method(fs.promises, "open", (name, ...args) => {
    opens.push(path.basename(name));
    return openFile(name, ...args);
  });
  const [first, other] = await Promise.all([
    search("amber", { files, limit: 1 }),
    search("sapphire", { files }),
  ]);
  assert.equal(first.data.scannedFiles, 1);
  assert.equal(other.data.scannedFiles, files.length);
  assert.deepEqual(first.data.results.map(hit => hit.id), ["pair-00"]);
  assert.deepEqual(other.data.results.map(hit => hit.id), ["pair-11"]);
  assert.equal(opens.length, 12, "the first candidate overlapped");
  assert.equal(ctl.contentReads.size, 0);

  opens.length = 0;
  const both = await Promise.all(["amber", "sapphire"].map(term => search(term, { files })));
  for (const result of both) assert.equal(result.data.scannedFiles, files.length);
  assert.equal(opens.length, 12, "matching windows read each small file once");
  assert.equal(new Set(opens).size, 12);
  await search("amber", { files });
  assert.equal(opens.length, 24, "a later query must reopen all current files");
});

test("cancelling one small-file page during its first read does not cancel the second", async t => {
  const { ctl, write, request, frames, candidates } = fixture(t);
  for (let i = 0; i < 9; i++) write("file-" + i, [message("line", "two separate words")]);
  await ctl.publishLibrary();
  const cancel = request("separate", { files: candidates() });
  const keep = request("words", { files: candidates() });
  const openFile = fs.promises.open;
  let opens = 0, closes = 0;
  t.mock.method(fs.promises, "open", async (name, ...args) => {
    const first = ++opens === 1;
    const handle = await openFile(name, ...args);
    const close = handle.close.bind(handle);
    handle.close = async () => { closes++; await close(); };
    if (first) ctl.handleMessage({ type: "content_cancel", deviceId: ctl.deviceId, requestId: cancel.requestId });
    return handle;
  });
  await Promise.all([ctl.handleMessage(cancel), ctl.handleMessage(keep)]);
  assert.equal(opens, 9);
  assert.equal(closes, opens);
  assert.equal(ctl.contentReads.size, 0);
  const results = frames.filter(frame => frame.type === "content_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].requestId, keep.requestId);
  assert.equal(results[0].data.results.length, 9);
});

test("overlapping sealed searches share the attachment read and keep their own stop positions and bindings", async t => {
  const { ctl, write, search, frames } = fixture(t);
  const key = crypto.randomBytes(32);
  ctl.authMode = "key";
  ctl.archiveAckKey = () => key;
  const file = write("group", [
    ...Array.from({ length: 60 }, (_, i) => message("item-" + i, "early " + i)),
    message("image", [{ type: "image", data: "A".repeat(200000) }]),
    message("end", "late reply"),
  ]);
  await ctl.publishLibrary();
  let opens = 0;
  const openFile = fs.promises.open;
  t.mock.method(fs.promises, "open", async (name, ...args) => {
    if (name === file) { opens++; await new Promise(resolve => setImmediate(resolve)); }
    return openFile(name, ...args);
  });
  const queries = ["early", "late"].map((text, i) => ({
    type: "search.query", deviceId: ctl.deviceId, text, binding: String(i + 1).repeat(32),
  }));
  const replies = await Promise.all(queries.map(body => search(seal(key, body))));
  assert.equal(opens, 1);
  assert.equal(ctl.contentReads.size, 0);
  assert.equal(replies[0].data.partialFiles, 1);
  assert.equal(replies[1].data.scannedFiles, 1);
  for (let i = 0; i < replies.length; i++) {
    const body = open(key, replies[i].data.results);
    assert.equal(body.binding, queries[i].binding);
    assert.equal(body.results[0].matchCount, i ? 1 : 50);
    assert.equal(body.results[0].snippets[0].entryId, i ? "end" : "item-0");
  }
  assert.equal(JSON.stringify(frames.filter(f => f.type === "content_result")).includes("late reply"), false);
});

test("closing one or both searches during the same attachment read releases the descriptor", async t => {
  const { ctl, write, request, frames } = fixture(t);
  const file = write("overlap", [
    message("image", [{ type: "image", data: "A".repeat(260000) }]),
    message("last", "visible note"),
  ]);
  await ctl.publishLibrary();
  let opens = 0, closed = 0, leave;
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", async (name, ...args) => {
    if (name === file) await new Promise(resolve => setImmediate(resolve));
    const fd = await open(name, ...args);
    if (name === file) {
      opens++;
      fd.once("close", () => { closed++; });
      const read = fd.read.bind(fd);
      fd.read = async (...input) => {
        const data = await read(...input);
        if (leave) { const fn = leave; leave = undefined; fn(); }
        return data;
      };
    }
    return fd;
  });
  for (const count of [1, 2]) {
    const pair = [request("photo"), request("visible")];
    leave = () => {
      for (const { deviceId, requestId } of pair.slice(0, count)) {
        ctl.handleMessage({ type: "content_cancel", deviceId, requestId });
      }
    };
    const before = frames.length;
    await Promise.all(pair.map(input => ctl.handleMessage(input)));
    assert.equal(ctl.contentReads.size, 0);
    assert.equal(opens, count);
    assert.equal(closed, opens);
    const results = frames.slice(before).filter(row => row.type === "content_result");
    assert.equal(results.length, 2 - count);
    if (results.length) {
      assert.equal(results[0].requestId, pair[1].requestId);
      assert.equal(results[0].data.results[0].snippets[0].entryId, "last");
    }
  }
});

test("leaving a page of small histories closes every in-flight search without starting the next batch", async t => {
  const { ctl, write, request, frames } = fixture(t);
  for (let i = 0; i < 16; i++) write("short-" + i, [message("user", "ordinary text")]);
  await ctl.publishLibrary();
  const frame = request("no matching text");
  const open = fs.promises.open;
  let started = 0, closed = 0;
  t.mock.method(fs.promises, "open", async (...args) => {
    started++;
    const fd = await open(...args);
    fd.once("close", () => { closed++; });
    ctl.handleMessage({ type: "content_cancel", deviceId: ctl.deviceId, requestId: frame.requestId });
    return fd;
  });
  await ctl.handleMessage(frame);
  assert.equal(started, 4);
  assert.equal(closed, started);
  assert.equal(ctl.contentReads.size, 0);
  assert.equal(frames.some(m => m.requestId === frame.requestId), false);
});

test("a normal project history move during search is checked before returning excerpts", async t => {
  const { ctl, cwd, custom, write, search } = fixture(t);
  const file = write("moving", [message("q", "search term")]);
  await ctl.publishLibrary();
  fs.mkdirSync(path.join(cwd, "recent"));
  const open = fs.promises.open;
  t.mock.method(fs.promises, "open", async (name, ...args) => {
    const fd = await open(name, ...args);
    if (name === file) fs.writeFileSync(custom, JSON.stringify({ sessionDir: "recent" }));
    return fd;
  });
  const result = await search("term");
  assert.deepEqual(result.data, { results: [], scannedFiles: 0, partialFiles: 0, skippedFiles: 1 });
  assert.equal(ctl.contentReads.size, 0);
});
