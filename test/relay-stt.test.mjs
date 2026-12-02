// 中转端统一语音转文字（STT）接口、供应商配置存储、三协议适配、WAV 编码与 UI 接线测试。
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

test("SttStore：默认内置阿里云百炼与 DeepSeek、0600 落盘、密钥脱敏、自定义增删与 SSRF 防护", () => {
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

    // SSRF / 非法地址拦截
    assert.equal(sttMod.normalizeSttBaseUrl("http://169.254.169.254/latest").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("http://api.example.com/v1").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("https://user:pass@api.example.com/v1").ok, false)
    assert.equal(sttMod.normalizeSttBaseUrl("http://127.0.0.1:9000/v1/").ok, true)
    assert.equal(sttMod.normalizeSttBaseUrl("https://api.deepseek.com/v1/").url, "https://api.deepseek.com/v1")

    // 保存阿里云百炼密钥（脱敏输出，原始密钥不回传）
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
    assert.equal("apiKey" in dash, false, "publicConfig 绝不能回传原始 apiKey")

    // 文件权限检查（POSIX 0600）
    const sttFile = path.join(tmpDir, safeKey("admin"), "stt.json")
    assert.equal(fs.existsSync(sttFile), true)
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(sttFile).mode & 0o777, 0o600)
    }

    // 二次保存留空密钥：保持原密钥不变，只改模型
    const updated = store.upsertProvider("admin", {
      id: "dashscope",
      protocol: "dashscope_chat_audio",
      baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3-asr-flash",
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.config.providers[0].model, "qwen3-asr-flash")
    assert.equal(updated.config.providers[0].hasApiKey, true)

    // 新增自定义 OpenAI Whisper 兼容供应商并设为默认
    const added = store.upsertProvider(
      "admin",
      {
        id: "siliconflow",
        name: "SiliconFlow 语音",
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

    // 删除自定义供应商：完整移除并回落到已配置的内置供应商
    const removed = store.deleteProvider("admin", "siliconflow")
    assert.equal(removed.ok, true)
    assert.equal(removed.config.providers.length, 2)
    assert.equal(removed.config.activeProviderId, "dashscope")

    // 删除内置供应商 = 清除其密钥并恢复默认
    const resetBuiltin = store.deleteProvider("admin", "dashscope")
    assert.equal(resetBuiltin.ok, true)
    assert.equal(resetBuiltin.config.providers.length, 2)
    assert.equal(resetBuiltin.config.providers[0].hasApiKey, false)
    assert.equal(resetBuiltin.config.configured, false)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test("纯 WAV 编码器与降采样：输出合法 16kHz 16-bit mono PCM WAV", () => {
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

test("Relay /api/stt/* 端到端：鉴权、CORS、三协议转写（binary/JSON/multipart）、测试接口与体积限制", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stt-e2e-"))
  const seenRequests = []

  // 本地 Mock 上游服务（模拟阿里云百炼 /chat/completions、DeepSeek /tools/asr、Whisper /audio/transcriptions）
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
        const text = isAsr ? "百炼ASR识别结果" : "百炼3.8Omni识别结果"
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ choices: [{ message: { content: text } }] }))
        return
      }
      if (req.url === "/v1/tools/asr") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ request_id: "req-ds-1", text: "DeepSeek语音识别结果", duration_ms: 620 }))
        return
      }
      if (req.url === "/v1/audio/transcriptions") {
        res.writeHead(200, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ text: "Whisper自定义识别结果" }))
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
      viewerToken: VIEWER_TOKEN,
      perMessageDeflate: false,
    })
    const relayHttpBase = `http://127.0.0.1:${relay.viewerPort}`
    const relayWsUrl = `ws://127.0.0.1:${relay.viewerPort}/`

    // 1. OPTIONS 预检（无需 token，带 CORS 头）
    const optRes = await fetch(`${relayHttpBase}/api/stt/transcribe`, { method: "OPTIONS" })
    assert.equal(optRes.status, 204)
    assert.equal(optRes.headers.get("access-control-allow-origin"), "*")

    // 2. 未带 token 必须 401
    const unauth = await fetch(`${relayHttpBase}/api/stt/config`)
    assert.equal(unauth.status, 401)

    // 3. 客户端 SDK 读取初始配置
    const cfg0 = await clientStt.fetchSttConfig({ relayUrl: relayWsUrl, token: VIEWER_TOKEN })
    assert.equal(cfg0.configured, false)
    assert.equal(cfg0.providers.length, 2)

    // 4. 配置阿里云百炼 + DeepSeek + 自定义 Whisper 供应商
    await clientStt.saveSttConfig({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      provider: {
        id: "dashscope",
        name: "阿里云百炼",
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
      provider: {
        id: "deepseek",
        name: "DeepSeek 语音",
        protocol: "deepseek_asr",
        baseUrl: mockBaseUrl,
        model: "deepseek-asr",
        apiKey: "sk-ds-mock-deepseek-key",
      },
    })
    const cfgAfter = await clientStt.saveSttConfig({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      provider: {
        id: "local-whisper",
        name: "本地 Whisper",
        protocol: "openai_whisper",
        baseUrl: mockBaseUrl,
        model: "whisper-large-v3",
        apiKey: "sk-local-whisper-key",
      },
    })
    assert.equal(cfgAfter.configured, true)
    assert.equal(cfgAfter.activeProviderId, "dashscope")
    assert.equal(cfgAfter.providers.length, 3)

    // 5. 测试 /api/stt/test 连通性探活
    const testDash = await clientStt.testSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      payload: { providerId: "dashscope" },
    })
    assert.equal(testDash.ok, true)
    assert.equal(testDash.model, "qwen3.8-omni-flash")
    assert.equal(testDash.text, "百炼3.8Omni识别结果")

    // 6. 测试 /api/stt/transcribe（raw WAV binary → 默认阿里云百炼 3.8 omni）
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
    assert.equal(r1.text, "百炼3.8Omni识别结果")
    const omniReq = JSON.parse(seenRequests.at(-1).bodyText)
    assert.deepEqual(omniReq.modalities, ["text"])
    assert.equal(omniReq.messages[0].content[0].input_audio.format, "wav")

    // 7. 指定模型覆盖：qwen3-asr-flash（走 pure ASR 格式 + asr_options）
    const r2 = await clientStt.transcribeAudioViaRelay({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      audio: new Uint8Array(wav),
      mimeType: "audio/wav",
      providerId: "dashscope",
      model: "qwen3-asr-flash",
      language: "zh-CN",
    })
    assert.equal(r2.text, "百炼ASR识别结果")
    const asrReq = JSON.parse(seenRequests.at(-1).bodyText)
    assert.equal(asrReq.asr_options.enable_itn, true)
    assert.equal(asrReq.asr_options.language, "zh")

    // 8. 指定供应商 DeepSeek ASR（JSON base64 形态）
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
    assert.equal(dsJson.text, "DeepSeek语音识别结果")
    assert.equal(dsJson.durationMs, 620)
    assert.equal(seenRequests.at(-1).url, "/v1/tools/asr")
    assert.equal(seenRequests.at(-1).auth, "Bearer sk-ds-mock-deepseek-key")

    // 9. DeepSeek 拒收 webm 并给出清晰 400 提示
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

    // 10. 自定义 OpenAI Whisper 供应商（multipart/form-data 上传形态）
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
    assert.equal(mpJson.text, "Whisper自定义识别结果")
    assert.equal(seenRequests.at(-1).url, "/v1/audio/transcriptions")

    // 11. 超过 8 MiB 上限返回 413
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

    // 12. 删除自定义供应商
    const afterDel = await clientStt.deleteSttProvider({
      relayUrl: relayWsUrl,
      token: VIEWER_TOKEN,
      id: "local-whisper",
    })
    assert.equal(afterDel.providers.length, 2)
  } finally {
    if (relay) await relay.close()
    await new Promise((resolve) => mockUpstream.close(resolve))
    fs.rmSync(base, { recursive: true, force: true })
  }
})

test("设置页语音供应商 UI 守卫：无字面色值、无 localStorage、桌面与手机双端接线", () => {
  const sttSection = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/SttSection.tsx"), "utf8")
  const clean = sttSection.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
  assert.deepEqual(clean.match(/#[0-9a-fA-F]{3,8}\b|\brgba?\(/g) ?? [], [], "SttSection 不得写死颜色")
  assert.doesNotMatch(clean, /localStorage/, "SttSection 不得直写 localStorage")
  assert.match(clean, /export function DesktopSttSettingsRows/)
  assert.match(clean, /export function MobileSttSettingsRows/)

  const desktopGeneral = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/pages/GeneralPage.tsx"), "utf8")
  const mobileGeneral = fs.readFileSync(path.join(ROOT, "ui/src/pi/settings/mobile/pages/GeneralPage.tsx"), "utf8")
  assert.match(desktopGeneral, /<DesktopSttSettingsRows \/>/)
  assert.match(mobileGeneral, /<MobileSttSettingsRows \/>/)
})
