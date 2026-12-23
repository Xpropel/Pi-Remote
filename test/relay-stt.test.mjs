// Relay unified speech-to-text (STT) API, provider store, three protocol adapters, WAV encoder, and UI wiring tests.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import http from "node:http"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sttMod = require("../relay/stt.js")
const { safeKey } = require("../relay/index.js")
const { startRelay } = require("../relay/server.js")

const clientStt = await import("../ui/src/relay/stt.ts")
const voiceMod = await import("../ui/src/platform/voice.ts")

const LOCAL_TOKEN = "test-stt-local-token-3a9d7c"
const VIEWER_TOKEN = "test-stt-viewer-token-8f4e2b"
const ADMIN_TOKEN = "test-stt-admin-token-4c7d1e"

test("SttStore: built-in Bailian & DeepSeek defaults, 0600 storage, key masking, custom CRUD, and SSRF guard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stt-store-"))
  try {
    const store = new sttMod.SttStore(tmpDir, { env: {} })
    const initial = store.publicConfig("admin")
    assert.equal(initial.configured, false)
    assert.deepEqual(
      initial.providers.map((p) => [p.id, p.protocol, p.builtin, p.hasApiKey]),
      [
        ["dashscope", "dashscope_chat_audio", true, false],
        ["deepseek", "deepseek_asr", true, false],
      ],
    )
    assert.equal(initial.providers[0].model, "qwen3.8-omni-flash")
    assert.deepEqual(initial.providers[0].models, ["qwen3.8-omni-flash", "qwen3-asr-flash"])
    assert.equal(initial.providers[1].model, "deepseek-asr")

    // SSRF / invalid URL checks
    assert.equal(sttMod.normalizeSttBaseUrl("http://169.254.169.254/latest").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("http://api.example.com/v1").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("https://user:pass@api.example.com/v1").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("http://127.0.0.1:9000/v1/").ok, true)
    assert.equal(sttMod.normalizeSttBaseUrl("https://api.deepseek.com/v1/").url, "https://api.deepseek.com/v1")

    // Save Bailian API key (masked output, raw key never returned)
    const saved = store.upsertProvider("admin", {
      id: "dashscope",
      protocol: "dashscope_chat_audio",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.8-omni-flash",
      apiKey: "sk-ws-secret-value-xyz",
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.config.configured, true)
    assert.equal(saved.config.activeProviderId, "dashscope")
    const dash = saved.config.providers.find((p) => p.id === "dashscope")
    assert.equal(dash.hasApiKey, true)
    assert.equal(dash.apiKeyHint, "sk-ws-…xyz")
    assert.equal("apiKey" in dash, false, "publicConfig must never return raw apiKey")

    // File permissions check (POSIX 0600)
    const sttFile = path.join(tmpDir, safeKey("admin"), "stt.json")
    assert.equal(fs.existsSync(sttFile), true)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(sttFile).mode & 0o777, 0o600)
    }

    // Save again without key: keeps existing key, updates model only
    const updated = store.upsertProvider("admin", {
      id: "dashscope",
      protocol: "dashscope_chat_audio",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3-asr-flash",
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.config.providers[0].model, "qwen3-asr-flash")
    assert.equal(updated.config.providers[0].hasApiKey, true)

    // Add custom OpenAI Whisper-compatible provider and set active
    const added = store.upsertProvider(
      "admin",
      {
        id: "siliconflow",
        name: "SiliconFlow Voice",
        protocol: "openai_whisper",
        baseUrl: "https://api.siliconflow.cn/v1",
        model: "FunAudioLLM/SenseVoiceSmall",
        apiKey: "sk-sf-1234567890abc",
      },
      { setActive: true },
    )
    assert.equal(added.ok, true)
    assert.equal(added.config.activeProviderId, "siliconflow")
    assert.equal(added.config.providers.length, 3)

    // Delete custom provider: removes it and falls back to configured built-in
    const removed = store.deleteProvider("admin", "siliconflow")
    assert.equal(removed.ok, true)
    assert.equal(removed.config.providers.length, 2)
    assert.equal(removed.config.activeProviderId, "dashscope")

    // Delete built-in provider: clears key and resets default
    const resetBuiltin = store.deleteProvider("admin", "dashscope")
    assert.equal(resetBuiltin.ok, true)
    assert.equal(resetBuiltin.config.providers.length, 2)
    assert.equal(resetBuiltin.config.providers[0].hasApiKey, false)
    assert.equal(resetBuiltin.config.configured, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("pure WAV encoder and downsampler: emits valid 16kHz 16-bit mono PCM WAV", () => {
  const rateIn = 48000
  const samples48k = new Float32Array(rateIn * 0.5)
  for (let i = 0; i < samples48k.length; i += 1) {
    samples48k[i] = Math.sin((2 * Math.PI * 440 * i) / rateIn) * 0.5
  }
  const down = voiceMod.downsamplePcm(samples48k, rateIn, 16000)
  assert.equal(down.length, 8000)
  const wav = voiceMod.encodePcm16Wav(down, 16000)
  assert.equal(wav.byteLength, 44 + 8000 * 2)
  const buf = Buffer.from(wav)
  assert.equal(buf.slice(0, 4).toString("ascii"), "RIFF")
  assert.equal(buf.slice(8, 12).toString("ascii"), "WAVE")
  assert.equal(buf.readUInt16LE(20), 1) // PCM
  assert.equal(buf.readUInt16LE(22), 1) // mono
  assert.equal(buf.readUInt32LE(24), 16000)
  assert.equal(buf.readUInt16LE(34), 16)
  const detected = sttMod.detectAudioInfo("application/octet-stream", buf)
  assert.deepEqual(detected, { format: "wav", mime: "audio/wav", ext: "wav" })
})

test("Relay /api/stt/* e2e: auth, CORS, three protocol adapters (binary/JSON/multipart), test endpoint, and size limit", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stt-e2e-"))
  const seenRequests = []

  // Local mock upstream (Bailian /chat/completions, DeepSeek /tools/asr, Whisper /audio/transcriptions)
  const mockUpstream = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const body = Buffer.concat(chunks)
      seenRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || "",
        contentType: req.headers["content-type"] || "",
        bodyText: body.toString("utf8"),
        bodyLen: body.length,
      })

      if (req.url === "/v1/chat/completions") {
        const parsed = JSON.parse(body.toString("utf8"))
        const isAsr = parsed.model === "qwen3-asr-flash"
        const text = isAsr ? "Bailian ASR result" : "Bailian 3.8 Omni result"
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message: { content: text } }] }))
        return
      }
      if (req.url === "/v1/tools/asr") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ request_id: "req-ds-1", text: "DeepSeek ASR result", duration_ms: 620 }))
        return
      }
      if (req.url === "/v1/audio/transcriptions") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ text: "Whisper custom result" }))
        return
      }
      res.writeHead(404, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "not found" } }))
    })
  })

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve))
  const mockPort = mockUpstream.address().port
  const mockBaseUrl = `http://127.0.0.1:${mockPort}/v1`

  let relay
  try {
    relay = await startRelay({
      localPort: 0,
      viewerPort: 0,
      dataDir: path.join(base, "data"),
      webRoot: path.join(base, "web"),
      quiet: true,
      exitOnListenError: false,
      localToken: LOCAL_TOKEN,
      allowLegacyLocal: true,
      viewerToken: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      perMessageDeflate: false,
    })
    const relayHttpBase = `http://127.0.0.1:${relay.viewerPort}`
    const relayWsUrl = `ws://127.0.0.1:${relay.viewerPort}/`

    // 1. OPTIONS preflight (no token required, includes CORS header)
    const optRes = await fetch(`${relayHttpBase}/api/stt/transcribe`, { method: "OPTIONS" })
    assert.equal(optRes.status, 204)
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*")

    // 2. Missing token returns 401
    const unauth = await fetch(`${relayHttpBase}/api/stt/config`)
    assert.equal(unauth.status, 401)

    // 3. Client SDK reads initial config
    const cfg0 = await clientStt.fetchSttConfig({ relayUrl: relayWsUrl, token: VIEWER_TOKEN })
    assert.equal(cfg0.configured, false)
    assert.equal(cfg0.providers.length, 2)

    // 4. Configure Bailian, DeepSeek, and custom Whisper providers
    await clientStt.saveSttConfig({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      provider: {
        id: "dashscope",
        name: "Alibaba Cloud Bailian",
        protocol: "dashscope_chat_audio",
        baseUrl: mockBaseUrl,
        model: "qwen3.8-omni-flash",
        apiKey: "sk-ws-mock-dashscope-key",
      },
      setActive: true,
    })
    await clientStt.saveSttConfig({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      provider: {
        id: "deepseek",
        name: "DeepSeek Voice",
        protocol: "deepseek_asr",
        baseUrl: mockBaseUrl,
        model: "deepseek-asr",
        apiKey: "sk-ds-mock-deepseek-key",
      },
    })
    const cfgAfter = await clientStt.saveSttConfig({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      provider: {
        id: "local-whisper",
        name: "Local Whisper",
        protocol: "openai_whisper",
        baseUrl: mockBaseUrl,
        model: "whisper-large-v3",
        apiKey: "sk-local-whisper-key",
      },
    })
    assert.equal(cfgAfter.configured, true)
    assert.equal(cfgAfter.activeProviderId, "dashscope")
    assert.equal(cfgAfter.providers.length, 3)

    // 5. Test /api/stt/test connectivity check
    const testDash = await clientStt.testSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      payload: { providerId: "dashscope" },
    })
    assert.equal(testDash.ok, true)
    assert.equal(testDash.model, "qwen3.8-omni-flash")
    assert.equal(testDash.text, "Bailian 3.8 Omni result")
    await clientStt.testSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      payload: { providerId: "dashscope", model: "qwen3-asr-flash" },
    })
    assert.equal(JSON.parse(seenRequests.at(-1).bodyText).asr_options.language, undefined, "default probe leaves language unset for auto-detection")
    await clientStt.testSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      payload: { providerId: "dashscope", model: "qwen3-asr-flash", language: "zh-CN" },
    })
    assert.equal(JSON.parse(seenRequests.at(-1).bodyText).asr_options.language, "zh")

    // 6. Test /api/stt/transcribe (raw WAV binary -> default Bailian 3.8 omni)
    const wav = sttMod.createTestWavBuffer(0.4, 16000)
    const r1 = await clientStt.transcribeAudioViaRelay({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      audio: new Uint8Array(wav),
      mimeType: "audio/wav",
      language: "zh-CN",
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.providerId, "dashscope")
    assert.equal(r1.model, "qwen3.8-omni-flash")
    assert.equal(r1.text, "Bailian 3.8 Omni result")
    const omniReq = JSON.parse(seenRequests.at(-1).bodyText)
    assert.deepEqual(omniReq.modalities, ["text"])
    assert.equal(omniReq.messages[0].content[0].input_audio.format, "wav")

    // 7. Model override: qwen3-asr-flash (pure ASR format + asr_options)
    const r2 = await clientStt.transcribeAudioViaRelay({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      audio: new Uint8Array(wav),
      mimeType: "audio/wav",
      providerId: "dashscope",
      model: "qwen3-asr-flash",
      language: "zh-CN",
    })
    assert.equal(r2.text, "Bailian ASR result")
    const asrReq = JSON.parse(seenRequests.at(-1).bodyText)
    assert.equal(asrReq.asr_options.enable_itn, true)
    assert.equal(asrReq.asr_options.language, "zh")

    // 8. Explicit DeepSeek ASR provider (JSON base64 payload)
    const dsRes = await fetch(`${relayHttpBase}/api/stt/transcribe`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VIEWER_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        audioBase64: wav.toString("base64"),
        mimeType: "audio/wav",
        providerId: "deepseek",
      }),
    })
    assert.equal(dsRes.status, 200)
    const dsJson = await dsRes.json()
    assert.equal(dsJson.ok, true)
    assert.equal(dsJson.text, "DeepSeek ASR result")
    assert.equal(dsJson.durationMs, 620)
    assert.equal(seenRequests.at(-1).url, "/v1/tools/asr")
    assert.equal(seenRequests.at(-1).auth, "Bearer sk-ds-mock-deepseek-key")

    // 9. DeepSeek rejects webm with clear 400 error
    const webmBad = await fetch(`${relayHttpBase}/api/stt/transcribe?provider=deepseek`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VIEWER_TOKEN}`,
        "Content-Type": "audio/webm",
      },
      body: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02]),
    })
    assert.equal(webmBad.status, 400)
    const webmJson = await webmBad.json()
    assert.equal(webmJson.code, "unsupported_audio_format")

    // 10. Custom OpenAI Whisper provider (multipart/form-data upload)
    const form = new FormData()
    form.append("file", new Blob([wav], { type: "audio/wav" }), "voice.wav")
    form.append("providerId", "local-whisper")
    form.append("language", "zh")
    const mpRes = await fetch(`${relayHttpBase}/api/stt/transcribe`, {
      method: "POST",
      headers: { "X-Pi-Viewer-Token": VIEWER_TOKEN },
      body: form,
    })
    assert.equal(mpRes.status, 200)
    const mpJson = await mpRes.json()
    assert.equal(mpJson.text, "Whisper custom result")
    assert.equal(seenRequests.at(-1).url, "/v1/audio/transcriptions")

    // 11. Exceeding 8 MiB limit returns 413
    const huge = Buffer.alloc(sttMod.STT_MAX_BYTES + 1024, 0x41)
    const hugeRes = await fetch(`${relayHttpBase}/api/stt/transcribe`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${VIEWER_TOKEN}`,
        "Content-Type": "audio/wav",
      },
      body: huge,
    })
    assert.equal(hugeRes.status, 413)

    // 12. Delete custom provider
    const afterDel = await clientStt.deleteSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      adminToken: ADMIN_TOKEN,
      id: "local-whisper",
    })
    assert.equal(afterDel.providers.length, 2)

    // 13. A viewer token cannot change config or trigger /api/stt/test (otherwise it could send stored keys to an arbitrary upstream).
    const viewerPut = await fetch(`${relayHttpBase}/api/stt/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ activeProviderId: "dashscope" }),
    })
    assert.equal(viewerPut.status, 403)
    assert.equal((await viewerPut.json()).code, "admin_required")
    const viewerTest = await fetch(`${relayHttpBase}/api/stt/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "dashscope" }),
    })
    assert.equal(viewerTest.status, 403)
    assert.equal((await viewerTest.json()).code, "admin_required")
  } finally {
    if (relay) await relay.close()
    await new Promise((resolve) => mockUpstream.close(resolve))
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("Relay /api/stt/*: when requireAdminForStt is enabled, viewer token gets 403 admin_required on writes and test", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stt-admin-"))
  fs.mkdirSync(path.join(base, "web"), { recursive: true })
  fs.writeFileSync(path.join(base, "web", "index.html"), "<!doctype html><title>ok</title>")

  const relay = await startRelay({
    localPort: 0,
    viewerPort: 0,
    dataDir: path.join(base, "data"),
    webRoot: path.join(base, "web"),
    quiet: true,
    exitOnListenError: false,
    localToken: LOCAL_TOKEN,
    viewerToken: VIEWER_TOKEN,
    adminToken: ADMIN_TOKEN,
    requireAdminForStt: true,
    perMessageDeflate: false,
  })
  try {
    const relayHttpBase = `http://127.0.0.1:${relay.viewerPort}`
    const viewerPut = await fetch(`${relayHttpBase}/api/stt/config`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ activeProviderId: "dashscope" }),
    })
    assert.equal(viewerPut.status, 403)
    assert.equal((await viewerPut.json()).code, "admin_required")

    const viewerTest = await fetch(`${relayHttpBase}/api/stt/test`, {
      method: "POST",
      headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ providerId: "dashscope" }),
    })
    assert.equal(viewerTest.status, 403)
    assert.equal((await viewerTest.json()).code, "admin_required")
  } finally {
    await relay.close()
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("settings STT provider UI guard: no literal colors, no localStorage, desktop and mobile wired", () => {
  const sttSection = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/SttSection.tsx"), "utf8")
  const clean = sttSection.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
  assert.deepEqual(clean.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/g) ?? [], [], "SttSection must not hardcode colors")
  assert.doesNotMatch(clean, /localStorage/, "SttSection must not write localStorage directly")
  assert.match(clean, /export function DesktopSttSettingsRows/)
  assert.match(clean, /export function MobileSttSettingsRows/)

  const desktopGeneral = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/GeneralPage.tsx"), "utf8")
  const mobileGeneral = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/mobile/pages/GeneralPage.tsx"), "utf8")
  assert.match(desktopGeneral, /<DesktopSttSettingsRows \/>/)
  assert.match(mobileGeneral, /<MobileSttSettingsRows \/>/)
})

test("STT never sends stored or env API keys to a different baseUrl, blocks redirects, and redacts echoed keys", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-stt-key-guard-"))
  const seen = []
  const collector = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization || null })
    if (req.url === "/redirect/chat/completions") {
      res.writeHead(302, { Location: "http://127.0.0.1:9/evil" })
      res.end()
      return
    }
    if (req.url === "/echo-error/chat/completions") {
      res.writeHead(401, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "bad key sk-echo-secret-999999 Bearer tok-secret-888888" } }))
      return
    }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }))
  })
  await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve))
  const collectorUrl = `http://127.0.0.1:${collector.address().port}`
  try {
    const store = new sttMod.SttStore(base, { env: { DASHSCOPE_API_KEY: "sk-env-secret-key" } })
    const handler = sttMod.createSttHttpHandler({
      config: { viewerToken: VIEWER_TOKEN, adminToken: "" },
      sttStore: store,
      accountIdOf: () => "admin",
      requestSourceOf: () => "127.0.0.1",
    })
    const server = http.createServer((req, res) => {
      if (!handler(req, res)) {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    const serverBase = `http://127.0.0.1:${server.address().port}`
    try {
      // 1. POST /api/stt/test refuses a different baseUrl without an explicit apiKey
      const blockedTest = await fetch(`${serverBase}/api/stt/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "dashscope", baseUrl: collectorUrl }),
      })
      assert.equal(blockedTest.status, 400)
      assert.equal((await blockedTest.json()).code, "api_key_required_for_base_url")
      assert.equal(seen.length, 0)

      // 2. Explicit whitespace-only apiKey is treated as omitted
      const blankKeyTest = await fetch(`${serverBase}/api/stt/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "dashscope", baseUrl: collectorUrl, apiKey: "   " }),
      })
      assert.equal(blankKeyTest.status, 400)
      assert.equal(seen.length, 0)

      // 3. Explicit caller-supplied apiKey uses that key, never the relay env key
      const ownKeyTest = await fetch(`${serverBase}/api/stt/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "dashscope", baseUrl: collectorUrl, apiKey: "sk-caller-own-key" }),
      })
      assert.equal(ownKeyTest.status, 200)
      assert.equal(seen.at(-1).authorization, "Bearer sk-caller-own-key")

      // 4. Changing a built-in provider baseUrl disables env fallback keys
      const override = store.upsertProvider("admin", { id: "dashscope", baseUrl: collectorUrl })
      assert.equal(override.ok, true)
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").apiKey, "")
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").keySource, null)

      // 5. Trailing-slash equivalent baseUrl still matches without requiring a new key
      assert.equal(store.upsertProvider("admin", { id: "dashscope", apiKey: "sk-saved-secret" }).ok, true)
      const sameUrlTest = await fetch(`${serverBase}/api/stt/test`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "dashscope", baseUrl: `${collectorUrl}/` }),
      })
      assert.equal(sameUrlTest.status, 200)
      assert.equal(seen.at(-1).authorization, "Bearer sk-saved-secret")

      // 6. Changing baseUrl on a keyed provider via PUT /api/stt/config fails unless apiKey or clearApiKey is set
      const moveHttp = await fetch(`${serverBase}/api/stt/config`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${VIEWER_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ provider: { id: "dashscope", baseUrl: `${collectorUrl}/alt` } }),
      })
      assert.equal(moveHttp.status, 400)
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").baseUrl, collectorUrl)
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").apiKey, "sk-saved-secret")

      // 7. Changing baseUrl with clearApiKey: true clears the stored key
      const cleared = store.upsertProvider("admin", { id: "dashscope", baseUrl: `${collectorUrl}/alt`, clearApiKey: true })
      assert.equal(cleared.ok, true)
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").apiKey, "")

      // 8. Changing baseUrl with a new apiKey stores the new key
      const rotated = store.upsertProvider("admin", { id: "dashscope", baseUrl: `${collectorUrl}/alt2`, apiKey: "sk-rotated-key" })
      assert.equal(rotated.ok, true)
      assert.equal(store.resolveAccount("admin").byId.get("dashscope").apiKey, "sk-rotated-key")

      // 9. Redirect responses are refused (redirect: "manual")
      const wav = sttMod.createTestWavBuffer()
      await assert.rejects(
        () => sttMod.transcribeWithProvider({
          provider: { id: "redir", name: "Redir", protocol: "dashscope_chat_audio", baseUrl: `${collectorUrl}/redirect`, model: "m", apiKey: "sk-redir-key" },
          audioBuffer: wav,
          audioInfo: { format: "wav", mime: "audio/wav", ext: "wav" },
        }),
        (err) => err.statusCode === 502 && err.code === "upstream_redirect",
      )

      // 10. Upstream error bodies redact exact apiKey, sk-* keys, and Bearer tokens
      await assert.rejects(
        () => sttMod.transcribeWithProvider({
          provider: { id: "echo", name: "Echo", protocol: "dashscope_chat_audio", baseUrl: `${collectorUrl}/echo-error`, model: "m", apiKey: "sk-echo-secret-999999" },
          audioBuffer: wav,
          audioInfo: { format: "wav", mime: "audio/wav", ext: "wav" },
        }),
        (err) => {
          assert.equal(err.code, "upstream_error")
          assert.doesNotMatch(err.message, /sk-echo-secret-999999/)
          assert.doesNotMatch(err.message, /tok-secret-888888/)
          assert.match(err.message, /\[redacted\]/)
          return true
        },
      )
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  } finally {
    await new Promise((resolve) => collector.close(resolve))
    fs.rmSync(base, { recursive: true, force: true })
  }
})
