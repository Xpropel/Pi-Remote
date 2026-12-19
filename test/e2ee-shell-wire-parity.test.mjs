/**
 * Cross-end wire interoperability test between the extension host's Node crypto
 * (`extension/src/crypto.ts` / generated `extension/pi-remote-sync.ts`) and the
 * browser UI's WebCrypto helpers (`ui/src/relay/shellCrypto.ts`).
 *
 * Proves that a shared 32-byte RCK produces byte-compatible AES-256-GCM
 * ciphertexts in BOTH directions for E2EE interactive PTY shells:
 *   1. Host `shell_open.bufferEnc`  -> UI `decryptShellOpenBuffer`
 *   2. Host `shell_output.ct`       -> UI `decryptShellOutputEvent`
 *   3. UI   `shell_input.ct`        -> Host `decryptTextCt`
 *   4. Wrong RCK / tampered bytes   -> fail closed on both sides
 */
import test from "node:test";
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  decryptShellOpenBuffer,
  decryptShellOutputEvent,
  sealShellInputArgs,
} from "../ui/src/relay/shellCrypto.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { createJiti } = require("jiti");
const jiti = createJiti(path.join(ROOT, "package.json"), { interopDefault: true });
const extCrypto = jiti(path.join(ROOT, "extension", "src", "crypto.ts"));

async function importWebRck(rckBuf) {
  return globalThis.crypto.subtle.importKey(
    "raw",
    rckBuf,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

test("Host encryptTextCt <-> UI WebCrypto shellCrypto interoperate bidirectionally", async () => {
  const rck = nodeCrypto.randomBytes(32);
  const wrongRck = nodeCrypto.randomBytes(32);
  const webKey = await importWebRck(rck);
  const wrongWebKey = await importWebRck(wrongRck);

  // 1. Host shell_open bufferEnc -> UI decryptShellOpenBuffer
  const scrollback = "\x1b[32muser@host\x1b[0m:~/proj$ echo \u4f60\u597d\u{1F680}\r\n\u4f60\u597d\u{1F680}\r\n";
  const bufferEnc = extCrypto.encryptTextCt(rck, scrollback);
  assert.equal(typeof bufferEnc, "string");
  assert.ok(!bufferEnc.includes("\u4f60\u597d"), "ciphertext must not contain plaintext");

  const opened = await decryptShellOpenBuffer(webKey, { enc: 1, buffer: "", bufferEnc });
  assert.deepEqual(opened, { ok: true, text: scrollback });

  const openedWrong = await decryptShellOpenBuffer(wrongWebKey, { enc: 1, buffer: "", bufferEnc });
  assert.deepEqual(openedWrong, { ok: false, text: "" });

  // 2. Host shell_output { enc: 1, ct } -> UI decryptShellOutputEvent
  const chunk = "\x1b[1;34msrc/\x1b[0m  README.md  \u4e2d\u6587\u6587\u4ef6.txt\r\n";
  const outCt = extCrypto.encryptTextCt(rck, chunk);
  const decOut = await decryptShellOutputEvent(webKey, {
    type: "shell_output",
    shellId: "sh_abc123",
    seq: 7,
    enc: 1,
    ct: outCt,
  });
  assert.equal(decOut.drop, false);
  assert.equal(decOut.failures, 0);
  assert.equal(decOut.event.data, chunk);
  assert.equal(decOut.event.shellId, "sh_abc123");
  assert.equal(decOut.event.seq, 7);
  assert.equal("enc" in decOut.event, false);
  assert.equal("ct" in decOut.event, false);

  const badOut = await decryptShellOutputEvent(wrongWebKey, {
    type: "shell_output",
    shellId: "sh_abc123",
    seq: 8,
    enc: 1,
    ct: outCt,
  });
  assert.equal(badOut.drop, true);
  assert.equal(badOut.failures, 1);

  // 3. UI sealShellInputArgs -> Host decryptTextCt (control keys, arrows, UTF-8 paste)
  const inputs = ["ls -la\r", "\x03", "\x1b[A", "\t", "echo '\u52a0\u5bc6\u7ec8\u7aef \u{1F510}'\n"];
  for (const text of inputs) {
    const sealed = await sealShellInputArgs(webKey, "sh_abc123", text);
    assert.ok(sealed, "UI must seal shell_input");
    assert.equal(sealed.shellId, "sh_abc123");
    assert.equal(sealed.enc, 1);
    assert.equal("data" in sealed, false, "sealed shell_input must not carry plaintext data");
    assert.equal(extCrypto.decryptTextCt(rck, sealed.ct), text);
    assert.equal(extCrypto.decryptTextCt(wrongRck, sealed.ct), null, "wrong RCK must fail closed");
  }
});
