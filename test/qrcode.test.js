"use strict";
/**
 * Encoding sanity checks for deploy/qrcode.js (vendored qrcode-generator 1.4.4 + Pi-Remote facade):
 * stable version/size for known strings, valid finder/timing patterns, deterministic repeated encodes;
 * SVG / terminal half-block output shapes (viewBox, quiet zone, line width) match window and terminal expectations.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const qr = require("../deploy/qrcode.js");

const SAMPLE = "https://example.com/#pair=K7Q4MX2P"; // 34 bytes; Byte mode + ECC M lands on version 3 (capacity 42)

test("createQrMatrix: known string version/size are stable and finder patterns are valid", () => {
  const m = qr.createQrMatrix(SAMPLE);
  assert.equal(m.version, 3);
  assert.equal(m.size, 29); // 17 + 4 * 3
  assert.equal(m.modules.length, 29);
  assert.ok(m.modules.every((row) => row.length === 29 && row.every((v) => typeof v === "boolean")));
  // Top-left finder pattern: dark outer ring, light inner ring, dark center; light separator
  assert.equal(m.modules[0][0], true);
  assert.equal(m.modules[0][6], true);
  assert.equal(m.modules[6][0], true);
  assert.equal(m.modules[1][1], false);
  assert.equal(m.modules[3][3], true);
  assert.equal(m.modules[7][0], false);
  assert.equal(m.modules[0][7], false);
  // Top-right / bottom-left finder outer corners are also dark
  assert.equal(m.modules[0][m.size - 1], true);
  assert.equal(m.modules[m.size - 1][0], true);
  // Timing patterns: row/col 6 alternate starting at (8,6)
  assert.equal(m.modules[6][8], true);
  assert.equal(m.modules[6][9], false);
  assert.equal(m.modules[8][6], true);
});

test("createQrMatrix: identical input encodes deterministically; different input differs", () => {
  const a = qr.createQrMatrix(SAMPLE);
  const b = qr.createQrMatrix(SAMPLE);
  assert.deepEqual(a.modules, b.modules);
  const c = qr.createQrMatrix(SAMPLE.replace("K7Q4", "K7Q5"));
  assert.notDeepEqual(c.modules, a.modules);
});

test("createQrMatrix: UTF-8 text encodes by byte length (multi-byte chars are not truncated to low 8 bits)", () => {
  // 35 ASCII bytes + three 3-byte UTF-8 chars ("é"x3 would be 6 bytes; use 3x 3-byte Unicode ellipsis/CJK-free multi-byte U+2603 snowman):
  // 35 + 3*3 = 44 UTF-8 bytes -> version 4 (V3-M capacity 42);
  // if truncated to low charCode byte it would be only 38 bytes (wrongly version 3).
  const m = qr.createQrMatrix("https://example.com/x#pair=K7Q4MX2P\u2603\u2603\u2603");
  assert.equal(m.version, 4);
});

test("matrixToSvg: viewBox includes 4-module quiet zone; dark modules merge into one path", () => {
  const m = qr.createQrMatrix(SAMPLE);
  const svg = qr.matrixToSvg(m.modules);
  assert.match(svg, /viewBox="0 0 37 37"/); // 29 + 4*2
  assert.match(svg, /<rect width="37" height="37"/);
  assert.match(svg, /<path d="M/);
  const custom = qr.matrixToSvg(m.modules, { quiet: 2, dark: "#000000", light: "#ffffff" });
  assert.match(custom, /viewBox="0 0 33 33"/);
  assert.match(custom, /fill="#ffffff"/);
});

test("matrixToTerminalLines: half-block rendering line count/width correct with blank quiet zone", () => {
  const m = qr.createQrMatrix(SAMPLE);
  const lines = qr.matrixToTerminalLines(m.modules);
  assert.equal(lines.length, 19); // ceil((29 + 8) / 2)
  assert.ok(lines.every((line) => line.length === 37)); // 29 + 4*2
  assert.equal(lines[0].trim(), "", "first line should be pure quiet zone");
  assert.equal(lines[1].trim(), "", "second line stays inside quiet zone (4 modules top = 2 char rows)");
  assert.match(lines[2], /^ {4}█/, "third line enters QR matrix with 4-space left quiet zone");
  assert.ok(lines.some((line) => line.includes("▀") || line.includes("▄")), "half-block chars should appear");
});
