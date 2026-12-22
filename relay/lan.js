"use strict";
const fs = require("node:fs");
const http = require("node:http");
const { ACCESS_FILE, privateAddress, viewerAddress } = require("./access");
const { log } = require("./util");

// A second HTTP listener shares the same viewer WebSocket server, roster,
// authentication, session store and rate limits. The device port stays local.
// Approval is for a single IP. Never follow a change of network automatically.
function createLanListener(config, handleRequest, wss, onChange) {
  let server = null;
  let timer = null;
  let active = "";
  let closed = false;
  let complete;
  const connections = new Set();
  const file = config[ACCESS_FILE];
  const address = config.personalAccess;
  let pendingClose;

  function approved() {
    if (closed || viewerAddress(config) !== address) return false;
    if (!file) return true;
    try {
      const current = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      return current.personalAccess === address && current.viewerHost === "127.0.0.1" &&
        current.localHost === "127.0.0.1" && current.viewerPort === config.viewerPort &&
        current.viewerToken === config.viewerToken;
    } catch { return false; }
  }

  function close(reason) {
    if (closed) return pendingClose || Promise.resolve();
    closed = true;
    clearInterval(timer);
    const previous = active;
    active = "";
    if (reason) log("LAN viewer disabled. " + reason + " Local access is unchanged.");
    if (previous) onChange("");
    pendingClose = new Promise(resolve => {
      if (server) {
        server.close(() => resolve());
        for (const socket of connections) socket.destroy();
      } else resolve();
    });
    complete?.();
    return pendingClose;
  }

  function start(port, done) {
    if (closed || !privateAddress(address)) return done();
    complete = () => { complete = null; done(); };
    if (!approved()) return close("Check the selected address and run npm run personal -- --lan.");
    server = http.createServer(handleRequest);
    server.on("connection", socket => {
      if (closed) return socket.destroy();
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    server.on("upgrade", (req, socket, head) => {
      if (closed) return socket.destroy();
      wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
    });
    server.on("error", error => {
      close(error.code === "EADDRINUSE" ? "The chosen address and port are busy." : "Check the selected network interface.");
    });
    server.listen({ host: address, port }, () => {
      if (closed) { server.close(); return; }
      active = address;
      onChange(active);
      timer = setInterval(() => {
        if (!approved()) close("The address or configuration changed.");
      }, 1000);
      timer.unref?.();
      log("LAN viewer listening on the selected private IPv4 address.");
      complete?.();
    });
  }
  return { start, close, ready: () => !!active };
}

module.exports = { createLanListener };
