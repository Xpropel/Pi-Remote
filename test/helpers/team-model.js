"use strict";

// Only used when explicitly testing a locally installed Pi. Keep the entire
// model transport on loopback and configure a disposable profile from scratch.
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");

async function testModel(dir, { firstFailure } = {}) {
  const requests = [];
  const stream = http.createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end(); }
    const data = JSON.parse(input);
    requests.push(data);
    if (firstFailure && requests.length === 1) {
      res.writeHead(firstFailure.status, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: firstFailure.message, code: firstFailure.code } }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    function part(delta, finish_reason = null) {
      res.write("data: " + JSON.stringify({
        id: "local", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "local",
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
    }
    part({ role: "assistant", content: "Team reply " });
    if (input.includes("keep stream open")) return;
    setImmediate(() => {
      part({ content: "confirmed" });
      part({}, "stop");
      res.write("data: " + JSON.stringify({
        id: "local", object: "chat.completion.chunk", model: "local", choices: [],
        usage: { prompt_tokens: 123, completion_tokens: 17, total_tokens: 140, prompt_tokens_details: { cached_tokens: 5 } },
      }) + "\n\n");
      res.end("data: [DONE]\n\n");
    });
  });
  stream.listen(0, "127.0.0.1");
  await once(stream, "listening");
  const agent = path.join(dir, "pi");
  fs.writeFileSync(path.join(agent, "settings.json"), JSON.stringify({
    defaultProvider: "fixture", defaultModel: "local", cacheWarming: "off",
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({
    providers: { fixture: {
      api: "openai-completions", baseUrl: "http://127.0.0.1:" + stream.address().port + "/v1",
      apiKey: "local-only", models: [
        { id: "local", maxTokens: 768, cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 } },
      ],
    } },
  }), { mode: 0o600, flag: "wx" });
  return { requests, close() { stream.closeAllConnections(); stream.close(); } };
}

module.exports = { testModel };
