"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { WebSocket } = require("ws");
const { check, TeamError, secretHash, opaqueId } = require("./access");
const { privateDir } = require("./database");
const { sharedFiles, FILE_LIMIT } = require("./projects");
const { serverOrigin } = require("./server");
const { preparePi } = require("./pi");
const { RESPONSE_BYTES } = require("./jobs");

function samePath(a, b, platform = process.platform) {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function readPrivate(file, limit = 8192) {
  const stat = fs.lstatSync(file);
  check(stat.isFile() && stat.nlink === 1 && stat.size <= limit && (process.platform === "win32" ||
    (stat.uid === process.getuid() && !(stat.mode & 0o077))), "private_file_required");
  return fs.readFileSync(file, "utf8").trim();
}

function collect(root, selections) {
  check(fs.lstatSync(root).isDirectory(), "invalid_root");
  const folder = fs.realpathSync(root);
  check(selections.length <= 16, "file_limit");
  return sharedFiles(selections.map(file => {
    check(!path.isAbsolute(file) && !file.includes(":"), "file_name");
    const parts = file.split(/[\\/]/);
    let current = folder;
    for (const part of parts) {
      check(part && !part.startsWith("."), "file_name");
      current = path.join(current, part);
      check(!fs.lstatSync(current).isSymbolicLink(), "file_name");
    }
    const name = parts.at(-1);
    check(!/^(?:auth|models|host|credentials|secrets?)\.json$|^id_(rsa|ed25519|dsa|ecdsa)|\.(?:pfx|pem|key|env|sqlite|p12|jks)$/i.test(name), "file_name");
    const stat = fs.lstatSync(current);
    check(stat.isFile() && stat.nlink === 1 && stat.size <= FILE_LIMIT && samePath(fs.realpathSync(current), current), "file_type");
    const bytes = fs.readFileSync(current);
    let content;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new TeamError("file_type"); }
    check(!/-----BEGIN [\w ]*PRIVATE KEY-----|pt[miehs]1\.[a-f0-9]{32}\./.test(content), "private_content");
    return { name, content };
  }));
}

async function contact(base, route, body) {
  const res = await fetch(base + "/team/v1/" + route, {
    redirect: "error", signal: AbortSignal.timeout(15000),
    ...(body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const result = await res.json();
  check(res.ok, ["bad_invite","slow_down"].includes(result.error) ? result.error : "registration_failed");
  return result;
}

async function enrollHost({ server, dir, code, root, share = [], approval = false, grantOwner = false, confirm }) {
  const base = serverOrigin(server);
  const info = await contact(base, "info");
  check(info.mode === "team" && info.version === 1 && /^[a-f0-9]{32}$/.test(info.id) &&
    secretHash("enrollment", info.id, code), "wrong_team");
  const project = await contact(base, "host/inspect", { code });
  check(/^[a-f0-9]{32}$/.test(project.id), "wrong_team");
  const files = collect(root, share);
  check(await confirm({ team: info.name, server: base, project, files: files.map(f => f.name), approval, grantOwner }), "not_confirmed");
  const folder = privateDir(dir);
  check(!fs.readdirSync(folder).length, "host_dir_in_use");
  const config = path.join(folder, "host.json");
  const fd = fs.openSync(config, "wx", 0o600);
  try {
    const result = await contact(base, "host/enroll", {
      project: project.id, code, approval, files,
      grant: grantOwner ? { name: project.operator, bits: 127 } : undefined,
    });
    check(result.project?.id === project.id && secretHash("host", info.id, result.key), "wrong_team");
    fs.writeFileSync(fd, JSON.stringify({ server: base, team: info.id, project: project.id, key: result.key }));
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    fs.unlinkSync(config);
    throw err;
  }
  fs.closeSync(fd);
  const agent = privateDir(path.join(folder, "pi"));
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", retry: { enabled: false } }) + "\n", { mode: 0o600, flag: "wx" });
  return { agent, project: project.id };
}

function startHost({ dir, model, log = () => {}, execute, onStop = () => {} }) {
  const folder = privateDir(dir);
  const config = JSON.parse(readPrivate(path.join(folder, "host.json")));
  const base = serverOrigin(config.server);
  check(/^[a-f0-9]{32}$/.test(config.team) && /^[a-f0-9]{32}$/.test(config.project) &&
    secretHash("host", config.team, config.key), "invalid_host");
  const run = execute || preparePi(folder, model);
  // Never persist this ID. A second process using the same host.json must
  // not be able to displace this one merely by starting up.
  const instance = opaqueId();
  let closed = false, timer, connection, turn, backoff = 500;
  function connect() {
    const socket = connection = new WebSocket(base.replace(/^http/, "ws") + "/team/v1/host", {
      handshakeTimeout: 10_000, perMessageDeflate: false, maxPayload: 1024 * 1024, followRedirects: false,
    });
    let phase = "hello", revision, offered, lastPing = Date.now();
    const heartbeat = setInterval(() => {
      if (Date.now() - lastPing > 70_000) socket.terminate();
    }, 20_000);
    socket.on("ping", () => { lastPing = Date.now(); });
    socket.on("error", () => socket.terminate());
    const send = frame => {
      if (socket.readyState === WebSocket.OPEN && !closed) socket.send(JSON.stringify(frame));
    };
    socket.on("message", (raw, binary) => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      try {
        check(!binary);
        const frame = JSON.parse(raw.toString());
        if (phase === "hello") {
          if (frame.type !== "hello" || frame.mode !== "team" || frame.id !== config.team) return socket.close(4001);
          phase = "auth";
          return send({ type: "auth", token: config.key, ...(frame.hostResume === true ? { instance } : {}) });
        }
        if (phase === "auth") {
          check(frame.type === "ready" && frame.project === config.project && Number.isSafeInteger(frame.revision));
          revision = frame.revision;
          phase = "idle";
          backoff = 500;
          log("online");
        } else if (phase === "idle") {
          if (frame.type === "abort" && frame.id === offered) return;
          if (frame.type === "turn_error" && frame.id === offered) {
            log("turn_failed" + (typeof frame.error === "string" && frame.error ? ": " + frame.error : ""));
            return;
          }
          check(frame.type === "offer" && frame.revision === revision && /^[a-f0-9]{32}$/.test(frame.id));
          offered = frame.id;
          phase = "claim";
          send({ type: "claim", id: offered });
        } else if (phase === "claim") {
          check(frame.id === offered);
          if (frame.type === "skip") { phase = "idle"; return; }
          check(frame.type === "run" && frame.revision === revision && typeof frame.message === "string" && Array.isArray(frame.history));
          phase = "running";
          let bytes = 0;
          let failedLocal = false;
          const controller = new AbortController();
          const work = Promise.resolve().then(() => run(frame, text => {
            if (controller.signal.aborted || typeof text !== "string" || !text) return;
            bytes += Buffer.byteLength(text);
            if (bytes > RESPONSE_BYTES) {
              failedLocal = true;
              controller.abort();
              return;
            }
            send({ type: "delta", id: frame.id, text });
          }, controller.signal)).catch(() => ({ state: "failed" })).then(rawResult => {
            const result = failedLocal
              ? { state: "failed" }
              : (rawResult && ["done","failed","interrupted"].includes(rawResult.state) ? rawResult : { state: "failed" });
            if (result.state === "done" && (typeof result.text !== "string" || !result.text.trim() || Buffer.byteLength(result.text) > RESPONSE_BYTES)) {
              log("turn_failed: bad_message");
              phase = "idle";
              send({ type: "result", id: frame.id, state: "failed" });
              return;
            }
            phase = "idle";
            if (result.state === "failed") log(failedLocal ? "turn_failed: response_too_large" : "turn_failed");
            send({ type: "result", id: frame.id, state: result.state, text: result.text });
          });
          turn = { controller, work };
        } else {
          check(frame.type === "abort" && frame.id === offered);
          if (typeof frame.reason === "string" && frame.reason) log("turn_failed: " + frame.reason);
          turn.controller.abort();
        }
      } catch { socket.close(4002); }
    });
    socket.on("close", async code => {
      clearInterval(heartbeat);
      turn?.controller.abort();
      await turn?.work;
      if (closed) return;
      if ([4001,4002,4009].includes(code)) {
        closed = true;
        return onStop(code === 4009 ? "host_in_use" : "host_rejected");
      }
      log("reconnecting");
      timer = setTimeout(connect, backoff + Math.floor(Math.random() * 250));
      backoff = Math.min(backoff * 2, 20_000);
    });
  }
  connect();
  return {
    async close() {
      closed = true;
      clearTimeout(timer);
      turn?.controller.abort();
      connection.terminate();
      await turn?.work;
    },
  };
}

module.exports = { startHost, enrollHost, readPrivate, collect, samePath };
