"use strict";

const { spawn } = require("node:child_process");
const { objectValue } = require("./protocol/schema.mjs");
const { limits } = require("./protocol/models.mjs");
const { ready } = require("./private-prompt.mjs");
const { reportedUsage } = require("./usage");
const { readPiEvents } = require("./pi-events");
const { turnErrorKindOf } = require("./provider-failure.mjs");

/**
 * @typedef {Extract<import("./protocol/events.mjs").WorkerEvent, {type: "run"}>} Run
 * @typedef {Omit<Extract<import("./protocol/events.mjs").WorkerResult, {state: "done"}>, "taskId" | "type">} Completed
 * @typedef {Extract<import("./protocol/events.mjs").WorkerResult, {state: "failed"}>["issue"]} Issue
 * @typedef {Completed | {state: "interrupted"} |
 *   {state: "failed", issue?: Issue | "bad_message"}} TurnResult
 * @typedef {(job: Run, progress: (text: string) => void, signal: AbortSignal) => TurnResult | Promise<TurnResult>} Execute
 * @typedef {{args: string[], provider: string, model: string}} Invocation
 * @typedef {{env: NodeJS.ProcessEnv, cwd: string, windowsHide: boolean, stdio: ["pipe", "pipe", "ignore"]}} SpawnOptions
 * @typedef {{id: "check", type: "get_state"} | {id: "init", type: "set_auto_retry", enabled: false} |
 *   {id: "turn", type: "prompt", message: string} | {type: "abort"}} Command
 */

// Never return the provider body, URL, account name, or Pi diagnostics.
/** @param {unknown} raw @returns {Issue} */
function providerIssue(raw) {
  const kind = typeof raw === "string" && turnErrorKindOf(raw);
  switch (kind) {
    case "proxy_denied": return "provider_proxy";
    case "network_error":
    case "connect_error":
    case "timeout_error": return "provider_connection";
    case "permission_error":
    case "authentication_error":
    case "not_found_error": return "provider_access";
    case "billing_error": return "provider_quota";
    case "rate_limit_error": return "provider_rate_limit";
    case "overloaded_error":
    case "service_unavailable":
    case "api_error": return "provider_unavailable";
    case "context_length_exceeded": return "provider_context";
    default: return "worker_failed";
  }
}

/** @param {Record<string, unknown>} event */
function promptReady(event) {
  return event.type === "extension_ui_request" && event.method === "notify" && event.message === ready;
}

/**
 * Handle one text-only turn. A catalog check in an earlier process does not
 * establish the current model or indicate a loaded private prompt guard.
 * @param {Invocation} invocation
 * @param {Run} job
 * @param {(text: string) => void} progress
 * @param {(command: Command) => void} send
 * @param {(result: TurnResult) => void} finish
 * @returns {(event: Record<string, unknown>) => void}
 */
function turnEvents({ provider, model }, job, progress, send, finish) {
  let guarded = false, streamedBytes = 0;
  /** @type {"check" | "init" | "turn" | "settling"} */
  let phase = "check";
  /** @type {Completed | undefined} */
  let answer;
  const failed = () => finish({ state: "failed" });
  const invalid = () => finish({ state: "failed", issue: "invalid_result" });
  const tooLarge = () => finish({ state: "failed", issue: "response_too_large" });

  return event => {
    if (promptReady(event)) {
      guarded = true;
      return;
    }
    if (event.type === "response") {
      const expected = event.id === "check" ? "get_state" : event.id === "init" ? "set_auto_retry" :
        event.id === "turn" ? "prompt" : undefined;
      if (expected && event.command !== undefined && event.command !== expected) return invalid();
      const data = objectValue(event.data) ? event.data : null;
      if (event.id === "turn" && phase === "turn" && event.success === false) {
        return finish({ state: "failed", issue: providerIssue(event.error) });
      }
      if (event.success !== true || data?.disposition === "handled") return failed();
      if (event.id === "check") {
        if (!guarded || !objectValue(data?.model) || data.model.provider !== provider || data.model.id !== model) return failed();
        if (phase !== "check") return;
        phase = "init";
        return send({ id: "init", type: "set_auto_retry", enabled: false });
      }
      if (event.id === "init") {
        if (phase === "check") return invalid();
        if (phase !== "init") return;
        phase = "turn";
        // One constant prefix also keeps a leading slash or shell syntax in
        // the user's text from being treated as an interactive command.
        const message = "Recent conversation (JSON)\n" + JSON.stringify(job.history) + "\n\nLatest message\n" + job.message;
        return send({ id: "turn", type: "prompt", message });
      }
      return;
    }

    const update = event.assistantMessageEvent;
    if (event.type === "message_update" && objectValue(update) && update.type === "text_delta") {
      if (phase !== "turn" || typeof update.delta !== "string") return invalid();
      if (!update.delta) return;
      streamedBytes += Buffer.byteLength(update.delta);
      if (streamedBytes > limits.responseBytes) return tooLarge();
      return progress(update.delta);
    }
    const message = event.message;
    if (event.type === "message_end" && objectValue(message) && message.role === "assistant") {
      if (phase !== "turn") return invalid();
      const { stopReason, content } = message;
      if (stopReason === "error") return finish({ state: "failed", issue: providerIssue(message.errorMessage) });
      if (stopReason !== "stop" && stopReason !== "length") return failed();
      if (!Array.isArray(content)) return invalid();
      const parts = [];
      let units = 0;
      for (const part of content) {
        if (!objectValue(part) || typeof part.type !== "string") return invalid();
        if (part.type !== "text") continue;
        if (typeof part.text !== "string") return invalid();
        if (!part.text) continue;
        units += part.text.length;
        if (units > limits.responseBytes) return tooLarge();
        parts.push(part.text);
      }
      const text = parts.join("");
      if (Buffer.byteLength(text) > limits.responseBytes) return tooLarge();
      const usage = reportedUsage(message.usage);
      answer = { state: "done", text, ...(stopReason === "length" ? { stopReason } : {}), ...(usage ? { usage } : {}) };
      phase = "settling";
      return;
    }
    if (event.type === "agent_settled") {
      if (phase !== "turn" && phase !== "settling") return invalid();
      if (event.aborted || !answer?.text.trim()) return failed();
      finish(answer);
    }
  };
}

/**
 * Resolve only when the child has released its pipes. The teardown timer
 * runs after a terminal outcome and never limits model generation.
 * @param {Invocation} invocation
 * @param {SpawnOptions} options
 * @param {Run} job
 * @param {(text: string) => void} onText
 * @param {AbortSignal} signal
 * @returns {Promise<TurnResult>}
 */
function runPi(invocation, options, job, onText, signal) {
  if (signal.aborted) return Promise.resolve({ state: "interrupted" });
  return new Promise(resolve => {
    const proc = spawn(process.execPath, invocation.args, options);
    /** @type {TurnResult | undefined} */
    let result;
    /** @type {NodeJS.Timeout | undefined} */
    let stopTimer;
    let stopReading = () => {};

    /** @param {Command} command */
    function send(command) {
      // An unterminated initialization response can arrive during EOF.
      // Do not start a prompt once the result channel has already ended.
      if (command.type !== "abort" && !proc.stdout.readable) return;
      proc.stdin.write(JSON.stringify(command) + "\n");
    }

    /** @param {TurnResult} outcome */
    function finish(outcome) {
      if (result) return;
      result = outcome;
      stopReading();
      if (outcome.state !== "done") {
        if (proc.stdin.writable) send({ type: "abort" });
        proc.kill("SIGTERM");
      }
      proc.stdin.end();
      stopTimer = setTimeout(() => proc.kill("SIGKILL"), 3000);
      stopTimer.unref();
    }

    const abort = () => finish({ state: "interrupted" });
    const failed = () => finish({ state: "failed" });
    proc.stdin.on("error", failed);
    proc.on("error", failed);
    proc.once("close", () => {
      // Child close can run inside the output stream's close dispatch.
      result ??= { state: "failed" };
      stopReading();
      proc.stdout.off("end", failed);
      proc.stdout.off("close", failed);
      signal.removeEventListener("abort", abort);
      clearTimeout(stopTimer);
      resolve(result);
    });
    signal.addEventListener("abort", abort, { once: true });
    const handle = turnEvents(invocation, job, onText, send, finish);
    stopReading = readPiEvents(proc.stdout, handle, issue => finish({ state: "failed", issue }));
    // Let the reader deliver a final unterminated event first. Without
    // a terminal result, a child still waiting on stdin would block the
    // next task indefinitely after losing its output pipe.
    proc.stdout.once("end", failed);
    proc.stdout.once("close", failed);
    if (signal.aborted) return abort();
    send({ id: "check", type: "get_state" });
  });
}

module.exports = { runPi, promptReady };
