"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once, getEventListeners } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { service, cleanup } = require("./helpers/team");
const { enrollHost } = require("../team/host");
const { ready } = require("../team/private-prompt.mjs");

// Run the normal host command against a disposable Pi package. Each turn
// starts a fresh process. Record only case labels, never the prompt or key.
function localPi(marker) {
  const fs = require("node:fs");
  const path = require("node:path");
  const plan = path.join(__dirname, "plan");
  const calls = path.join(__dirname, "calls");
  const model = { provider: "fixture", id: "local" };
  const send = frame => process.stdout.write(JSON.stringify(frame) + "\n");
  const endStdout = chunk => {
    const done = () => {
      if (process.stdout._handle) {
        const h = process.stdout._handle;
        process.stdout._handle = null;
        h.close(() => {
          if (process.platform === "win32") { try { fs.closeSync(1); } catch {} }
        });
      } else if (process.platform === "win32") {
        try { fs.closeSync(1); } catch {}
      }
    };
    if (chunk !== undefined) process.stdout.end(chunk, done);
    else process.stdout.end(done);
  };
  const hello = () => send({ type: "extension_ui_request", method: "notify", message: marker });
  const success = (id, data) => send({ type: "response", id, success: true, data });
  const text = value => ({ type: "text", text: value });
  const complete = content => {
    send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content } });
    send({ type: "agent_settled" });
  };
  let mode;
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { type } = JSON.parse(line);
    if (type === "get_available_models") {
      fs.appendFileSync(path.join(__dirname, "probes"), "1");
      hello();
      const file = path.join(__dirname, "catalog");
      if (fs.existsSync(file)) return send(JSON.parse(fs.readFileSync(file, "utf8")));
      return send({ type: "response", command: type, id: "models", success: true, data: { models: [model] } });
    }
    if (type === "get_state") {
      const modes = JSON.parse(fs.readFileSync(plan, "utf8"));
      mode = modes.shift();
      fs.writeFileSync(plan, JSON.stringify(modes));
      if (mode === "eof-check") return endStdout();
      if (mode === "early-init") return success("init");
      if (mode === "early-progress") {
        send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "startup" } });
        return complete([text("startup")]);
      }
      if (mode === "early-result") return complete([text("unrelated startup text")]);
      hello();
      if (mode === "duplicate") success("check", { model });
      return success("check", { model });
    }
    if (type === "set_auto_retry") {
      if (mode === "eof-init") {
        return endStdout(JSON.stringify({ type: "response", id: "init", success: true }));
      }
      if (mode === "wrong-command") return send({ type: "response", command: "get_state", id: "init", success: true });
      success("init");
      if (mode === "duplicate") success("init");
      return;
    }
    if (type !== "prompt") return;
    fs.appendFileSync(calls, mode + "\n");
    // A lost output channel can leave Pi alive, waiting for another command.
    if (mode === "eof-draft") {
      return endStdout(JSON.stringify({
        type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Unfinished draft" },
      }));
    }
    if (mode === "eof-error") {
      return endStdout(JSON.stringify({ type: "message_end", message: {
        role: "assistant", stopReason: "error", errorMessage: "429 too many requests",
      } }));
    }
    if (mode === "eof-answer" || mode === "eof-settled" || mode === "exit-settled") {
      send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [text("Reply " + mode)] } });
      if (mode === "eof-answer") return endStdout();
      const last = JSON.stringify({ type: "agent_settled" });
      if (mode === "exit-settled") return process.stdout.write(last, () => process.exit(0));
      return endStdout(last);
    }
    if (mode === "late-text" || mode === "second-result") {
      send({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [text("completed")] } });
      if (mode === "second-result") return complete([text("second")]);
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "after end" } });
      return send({ type: "agent_settled" });
    }
    if (mode === "rpc") return send({
      type: "response", id: "turn", command: "prompt", success: false,
      error: "401 invalid_api_key Private request diagnostics",
    });
    const failures = {
      denied: "fetch failed (Proxy response (403) !== 200 when HTTP Tunneling)",
      network: "getaddrinfo ENOTFOUND api.example.invalid",
      access: "401: invalid_api_key",
      rate: "OpenAI API error (429): too many requests",
      quota: '429 {"error":{"code":"insufficient_quota"}}',
      busy: "503 temporarily unavailable",
      context: "400: maximum context length exceeded",
      unknown: "Unrecognized backend response",
    };
    if (Object.hasOwn(failures, mode)) {
      send({ type: "message_end", message: {
        role: "assistant", stopReason: "error", errorMessage: failures[mode] + " Private request diagnostics",
        content: [text("Partial answer that must not be saved")],
      } });
      return send({ type: "agent_settled" });
    }
    if (mode === "large-log") process.stdout.write("log".repeat(5 * 1024 * 1024) + "\n");
    if (mode === "broken-stream") {
      process.stdout.write('{"type":"message_update","partial":"' + "x".repeat(13 * 1024 * 1024) + '"}\n');
    }
    if (mode === "bad-part") return complete([text("partial"), null]);
    if (mode === "bad-text") return complete([text({})]);
    if (mode === "large") return complete([text("x".repeat(100000)), text("y".repeat(100000))]);
    if (mode === "wide") return complete([text("界".repeat(66000))]);
    if (mode === "noise") send(null);
    complete([text("Reply "), { type: "thinking" }, text(mode)]);
  });
}

async function workerSetup(t, modes) {
  const f = await service(t);
  const dir = path.join(f.root, "worker");
  const ticket = await f.owner.call("admin/projects", { ...await f.owner.guard(), device: "Box", name: "Test" });
  const { project } = await enrollHost({ dir, server: f.base, code: ticket.code, grantOwner: true, confirm: () => true });
  const pkg = path.join(f.root, "global", "node_modules", "@earendil-works", "pi-coding-agent");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({
    name: "@earendil-works/pi-coding-agent", version: "1.10.0", bin: "cli.cjs",
  }));
  fs.writeFileSync(path.join(pkg, "cli.cjs"), "(" + localPi.toString() + ")(" + JSON.stringify(ready) + ")");
  fs.writeFileSync(path.join(pkg, "plan"), JSON.stringify(modes));
  const args = [path.resolve(__dirname, "../deploy/team.cjs"), "host", "--host-dir", dir, "--model", "fixture/local"];
  const env = {
    HOME: f.root, USERPROFILE: f.root, PATH: f.root, PNPM_HOME: f.root,
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
  };
  return { f, dir, pkg, project, args, env };
}

test("host --check validates the private profile before probing Pi and works with the service offline", async t => {
  const { f, dir, pkg, args, env } = await workerSetup(t, []);
  await f.app.close();
  const file = path.join(dir, "host.json");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  const probe = () => {
    const result = spawnSync(process.execPath, [...args, "--check"], { env, encoding: "utf8", timeout: 12000 });
    const output = result.stdout + result.stderr;
    assert.equal([saved.server, saved.team, saved.project, saved.key, f.owner.key, "private-note", dir]
      .some(value => output.includes(value)), false, "private profile data in diagnostics");
    return { code: result.status, output };
  };
  const valid = probe();
  assert.equal(valid.code, 0);
  assert.match(valid.output, /No test prompt was sent/);
  for (const [content, expected] of [
    ['{"note":"private-note","key":', /invalid_host/],
    [JSON.stringify({ ...saved, project: [saved.project] }), /invalid_host/],
    [JSON.stringify({ ...saved, key: f.owner.key }), /invalid_host/],
    [JSON.stringify({ ...saved, server: saved.server + "/private-note" }), /invalid_origin/],
  ]) {
    fs.writeFileSync(file, content);
    const result = probe();
    assert.equal(result.code, 1);
    assert.match(result.output, expected);
    assert.equal(fs.readFileSync(file, "utf8") === content, true);
  }
  assert.equal(fs.readFileSync(path.join(pkg, "probes"), "utf8"), "1");
  fs.writeFileSync(file, JSON.stringify(saved));
  const catalog = {
    type: "response", command: "get_available_models", id: "models", success: true,
    data: { models: [{ provider: "fixture", id: "local" }] },
  };
  for (const [fields, expected] of [
    [{ type: "message_update" }, /pi_check_failed/],
    [{ success: "false" }, /pi_check_failed/],
    [{ success: false, error: "private-note" }, /pi_check_failed/],
    [{ command: "get_state" }, /pi_check_failed/],
    [{ data: { models: [] } }, /model_unavailable/],
  ]) {
    fs.writeFileSync(path.join(pkg, "catalog"), JSON.stringify({ ...catalog, ...fields }));
    const result = probe();
    assert.equal(result.code, 1);
    assert.match(result.output, expected);
  }
  assert(!fs.existsSync(path.join(pkg, "calls")));
});

test("host --check explains the dedicated model key without exposing it or sending a prompt", async t => {
  const { f, dir, pkg, args, env } = await workerSetup(t, []);
  await f.app.close();
  const key = "PI_REMOTE_TEAM_MODEL_API_KEY";
  const config = { providers: { fixture: { apiKey: "$" + key } } };
  fs.writeFileSync(path.join(dir, "pi", "models.json"), JSON.stringify(config));
  const run = more => {
    const probe = spawnSync(process.execPath, [...args, "--check"], {
      env: { ...env, ...more }, encoding: "utf8", timeout: 12000,
    });
    const output = probe.stdout + probe.stderr;
    assert.doesNotMatch(output, /test-only-value/);
    return { status: probe.status, output };
  };
  const missing = run({ OPENAI_API_KEY: "test-only-value" });
  assert.equal(missing.status, 1);
  assert.match(missing.output, /model_key_required/);
  assert.match(missing.output, /PI_REMOTE_TEAM_MODEL_API_KEY/);
  assert.equal(fs.existsSync(path.join(pkg, "probes")), false);
  assert.equal(run({ [key]: "test-only-value" }).status, 0);
  assert.equal(fs.readFileSync(path.join(pkg, "probes"), "utf8"), "1");
  assert.equal(fs.existsSync(path.join(pkg, "calls")), false);
});

test("host --check distinguishes missing defaults, invalid settings and a configured offline model", async t => {
  const { f, dir, pkg, args, env } = await workerSetup(t, []);
  await f.app.close();
  const file = path.join(dir, "pi", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const run = (settings, expected, pattern) => {
    fs.writeFileSync(file, settings);
    const check = spawnSync(process.execPath, [...args.slice(0, -2), "--check"], { env, encoding: "utf8", timeout: 12000 });
    const text = check.stdout + check.stderr;
    assert.equal(check.status, expected);
    assert.match(text, pattern);
    assert.equal(text.includes("private-marker") || text.includes(f.root), false);
    assert.equal(fs.readFileSync(file, "utf8"), settings);
  };
  run('{"private-marker":', 1, /model_settings_invalid/);
  run('{"defaultProvider":"fixture","defaultModel":["local"]}', 1, /model_settings_invalid/);
  run('{}', 1, /model_required/);
  assert.equal(fs.existsSync(path.join(pkg, "probes")), false);
  run('\uFEFF{"defaultProvider":"fixture","defaultModel":"local"}', 0, /No test prompt/);
  assert.equal(fs.readFileSync(path.join(pkg, "probes"), "utf8"), "1");
  assert.equal(fs.existsSync(path.join(pkg, "calls")), false);
});

async function runWorker(t, modes) {
  const { f, project, env, args, pkg } = await workerSetup(t, modes);
  const thread = await f.owner.start(project, { title: "Operations" });
  const viewer = await f.connect(f.owner.session);
  await viewer.watch(project, thread.id);
  const jobs = [];
  for (const mode of modes) jobs.push(await f.owner.submit(thread.id, { message: "Private request " + mode }));
  const worker = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const exit = once(worker, "close");
  cleanup(t, async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await exit;
  });
  let output = "";
  worker.stdout.on("data", data => { output += data; });
  worker.stderr.on("data", data => { output += data; });
  // Listen to the actual delivery stream. A bad result must leave the
  // worker connected and able to accept the final healthy request.
  const delivered = async () => {
    for (;;) {
      await viewer.wait("change", frame => frame.resource === "messages" && frame.threadId === thread.id);
      const last = await f.owner.call("tasks/" + jobs.at(-1).id);
      if (last.state === "done") return;
    }
  };
  const stopped = await Promise.race([delivered().then(() => false), exit.then(() => true)]);
  assert.equal(stopped, false, "worker stopped before delivering the next request");
  assert.equal(/Private request|pt[miehs]1\.[a-f0-9]{32}\./i.test(output), false);
  const states = [];
  for (const job of jobs) {
    const task = await f.owner.call("tasks/" + job.id);
    states.push([task.state, task.issue]);
  }
  const replies = (await f.owner.history(thread.id)).items.filter(row => row.role === "assistant").map(row => row.body);
  const calls = fs.readFileSync(path.join(pkg, "calls"), "utf8").trim().split("\n");
  return { states, calls, replies, output };
}

test("Pi provider failures expose only fixed task reasons and the next turn runs once", async t => {
  const modes = ["denied", "network", "access", "rate", "quota", "busy", "context", "unknown", "rpc", "next"];
  const result = await runWorker(t, modes);
  assert.deepEqual(result.calls, modes);
  assert.deepEqual(result.states, [
    ["failed", "provider_proxy"], ["failed", "provider_connection"], ["failed", "provider_access"],
    ["failed", "provider_rate_limit"], ["failed", "provider_quota"], ["failed", "provider_unavailable"],
    ["failed", "provider_context"], ["failed", "worker_failed"], ["failed", "provider_access"], ["done", null],
  ]);
  assert.deepEqual(result.replies, ["Reply next"]);
  assert.match(result.output, /turn_failed: provider_proxy/);
  assert.doesNotMatch(result.output, /api\.example|invalid_api_key|Private request|Partial answer|Tunneling/);
});

test("a repeated Pi initialization acknowledgement sends each authorized prompt once", async t => {
  const result = await runWorker(t, ["duplicate", "next"]);
  assert.deepEqual(result.calls, ["duplicate", "next"]);
  assert.deepEqual(result.replies, ["Reply duplicate", "Reply next"]);
});

test("a premature Pi acknowledgement or startup result cannot release a prompt or create an answer", async t => {
  const result = await runWorker(t, ["early-init", "early-progress", "early-result", "next"]);
  assert.deepEqual(result.calls, ["next"]);
  assert.deepEqual(result.replies, ["Reply next"]);
  assert.deepEqual(result.states, [
    ["failed", "invalid_result"], ["failed", "invalid_result"], ["failed", "invalid_result"], ["done", null],
  ]);
});

test("malformed Pi content fails only its own job and non-event output cannot stop the host", async t => {
  const result = await runWorker(t, ["bad-text", "bad-part", "large", "wide", "noise", "next"]);
  assert.deepEqual(result.calls, ["bad-text", "bad-part", "large", "wide", "noise", "next"]);
  assert.deepEqual(result.replies, ["Reply noise", "Reply next"]);
  assert.deepEqual(result.states, [
    ["failed", "invalid_result"], ["failed", "invalid_result"],
    ["failed", "response_too_large"], ["failed", "response_too_large"], ["done", null], ["done", null],
  ]);
});

test("the worker cannot replace a finished reply with text or a second answer before settlement", async t => {
  const result = await runWorker(t, ["late-text", "second-result", "next"]);
  assert.deepEqual(result.states, [
    ["failed", "invalid_result"], ["failed", "invalid_result"], ["done", null],
  ]);
  assert.deepEqual(result.replies, ["Reply next"]);
});

test("Pi output EOF releases the task queue after processing any unterminated final event", async t => {
  const prompts = ["eof-draft", "eof-answer", "eof-error", "eof-settled", "exit-settled", "next"];
  const result = await runWorker(t, ["eof-check", "eof-init", ...prompts]);
  assert.deepEqual(result.calls, prompts);
  assert.deepEqual(result.states, [
    ["failed", "worker_failed"], ["failed", "worker_failed"],
    ["failed", "worker_failed"], ["failed", "worker_failed"],
    ["failed", "provider_rate_limit"], ["done", null], ["done", null], ["done", null],
  ]);
  assert.deepEqual(result.replies, ["Reply eof-settled", "Reply exit-settled", "Reply next"]);
});

test("cancellation during a final Pi progress event takes precedence over output EOF", async t => {
  const { runPi } = require("../team/pi-turn");
  const { pkg, env } = await workerSetup(t, ["eof-draft"]);
  const controller = new AbortController();
  const updates = [];
  const result = await runPi(
    { args: [path.join(pkg, "cli.cjs")], provider: "fixture", model: "local" },
    { env, cwd: pkg, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    { history: [], message: "Example" },
    text => { updates.push(text); controller.abort(); },
    controller.signal,
  );
  assert.deepEqual(updates, ["Unfinished draft"]);
  assert.deepEqual(result, { state: "interrupted" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("worker discards huge log lines, bounds a single RPC event and remains usable after rejecting malformed work", async t => {
  const result = await runWorker(t, ["wrong-command", "large-log", "broken-stream", "next"]);
  assert.deepEqual(result.calls, ["large-log", "broken-stream", "next"]);
  assert.deepEqual(result.replies, ["Reply large-log", "Reply next"]);
  assert.deepEqual(result.states, [
    ["failed", "invalid_result"], ["done", null], ["failed", "response_too_large"], ["done", null],
  ]);
});

test("the Pi stream reader preserves split Unicode, CRLF, a final unterminated event and the exact byte budget", async () => {
  const { readPiEvents } = require("../team/pi-events.js");
  const { PassThrough } = require("node:stream");
  const entry = { type: "message_update", text: "🙂 文" };
  const one = Buffer.from(JSON.stringify(entry));
  const input = Buffer.concat([Buffer.from("  \t\n\r\nnoise\nnull\n{not-json}\n "), one, Buffer.from("\r\n"), one]);
  for (const width of [1, 2, 7, 128]) {
    const events = [], errors = [];
    const stream = new PassThrough();
    readPiEvents(stream, event => events.push(event), error => errors.push(error), one.length);
    const closed = once(stream, "close");
    for (let start = 0; start < input.length; start += width) stream.write(input.subarray(start, start + width));
    stream.end();
    await closed;
    assert.deepEqual(events, [entry, entry]);
    assert.deepEqual(errors, []);
    assert.equal(stream.listenerCount("data"), 0);
  }
  const stream = new PassThrough();
  const events = [], errors = [];
  readPiEvents(stream, event => events.push(event), error => errors.push(error), one.length - 1);
  for (const byte of one) stream.write(Buffer.from([byte]));
  assert.deepEqual(errors, ["response_too_large"], "notice overflow before a newline or EOF");
  stream.end("\n{}\n");
  assert.deepEqual(events, []);
});

test("Pi event assembly reuses memory across large, small and split multi-byte records", async () => {
  const { readPiEvents } = require("../team/pi-events.js");
  const { PassThrough } = require("node:stream");
  const lines = [
    { text: "a".repeat(65525) + "🙂" + "z".repeat(180000) },
    { text: "界" }, { text: "q".repeat(65525) }, { text: "" }, { text: "x".repeat(130000) },
  ];
  const stream = new PassThrough();
  const events = [], errors = [];
  readPiEvents(stream, event => events.push(event), error => errors.push(error));
  const closed = once(stream, "close");
  const bytes = Buffer.from(lines.map(line => JSON.stringify(line)).join("\n"));
  for (let start = 0; start < bytes.length; start += 8191) stream.write(bytes.subarray(start, start + 8191));
  stream.end();
  await closed;
  assert.equal(errors.length, 0);
  assert.deepEqual(events, lines);
  assert.equal(stream.listenerCount("error"), 0);
});

test("a Pi stream failure stops delivery once even if another fragment is queued", () => {
  const { readPiEvents } = require("../team/pi-events.js");
  const { PassThrough } = require("node:stream");
  for (const mode of ["consumer", "pipe", "stop"]) {
    const stream = new PassThrough();
    const errors = [];
    let seen = 0;
    const stop = readPiEvents(stream, () => {
      seen++;
      if (mode === "consumer") throw new Error("private payload");
      stop();
    }, issue => errors.push(issue));
    if (mode === "pipe") stream.emit("error", new Error("unavailable"));
    stream.end("{}\n{}\n");
    assert.equal(seen, mode === "pipe" ? 0 : 1);
    assert.deepEqual(errors, mode === "stop" ? [] : ["invalid_result"]);
  }
});
