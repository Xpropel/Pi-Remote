"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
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
      hello();
      return success("models", { models: [model] });
    }
    if (type === "get_state") {
      const modes = JSON.parse(fs.readFileSync(plan, "utf8"));
      mode = modes.shift();
      fs.writeFileSync(plan, JSON.stringify(modes));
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
      success("init");
      if (mode === "duplicate") success("init");
      return;
    }
    if (type !== "prompt") return;
    fs.appendFileSync(calls, mode + "\n");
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
  const env = { HOME: f.root, USERPROFILE: f.root, PATH: f.root, PNPM_HOME: f.root, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
  return { f, dir, pkg, project, args, env };
}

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
  return { states, calls, replies };
}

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
