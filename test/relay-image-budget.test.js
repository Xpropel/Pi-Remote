"use strict";
/**
 * relay med-10 regression test: image degradation must enforce a per-call total budget,
 * and deeply nested images must not bypass degradation via early depth bailout.
 * Tests pure functions in relay/rooms.js directly (no relay startup, disk I/O, or UI).
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const {
  shrinkImagesDeep,
  IMAGE_MAX_CHARS,
  IMAGE_TOTAL_MAX_CHARS,
} = require("../relay/rooms.js");

function image(chars, extra = {}) {
  return { type: "image", mimeType: "image/png", data: "A".repeat(chars), ...extra };
}

/** Placeholder shape matches existing single-image degradation: empty data, omitted: true, omittedBytes records original size. */
function assertOmitted(img, originalChars) {
  assert.equal(img.data, "", "placeholder image data must be cleared");
  assert.equal(img.omitted, true, "placeholder image must set omitted");
  assert.equal(img.omittedBytes, Math.floor((originalChars * 3) / 4), "omittedBytes must record original byte size");
}

test("relay med-10: dozens of borderline images degrade within total budget", () => {
  const perImage = 20 * 1024;
  const count = 40;
  const content = Array.from({ length: count }, (_, i) =>
    image(perImage, { entryId: `e${i}`, blockIndex: i, note: "non-image field must stay intact" }),
  );
  const event = { type: "message_end", message: { role: "toolResult", content } };

  const hit = shrinkImagesDeep(event);
  const kept = content.filter((x) => !x.omitted);
  const omitted = content.filter((x) => x.omitted);

  assert.equal(hit, omitted.length, "return value is the count of degraded images");
  assert.equal(kept.length, Math.floor(IMAGE_TOTAL_MAX_CHARS / perImage), "keeps as many images as fit inside the total budget");
  assert.ok(omitted.length > 0, "dozens of images must not pass through untouched");
  const keptChars = kept.reduce((n, x) => n + x.data.length, 0);
  assert.ok(keptChars <= IMAGE_TOTAL_MAX_CHARS, "total chars of kept images must not exceed budget");
  assert.ok(Buffer.byteLength(JSON.stringify(event)) < 256 * 1024, "degraded frame should fit viewer default single-frame budget");

  for (const [i, img] of content.entries()) {
    if (img.omitted) {
      assertOmitted(img, perImage);
      assert.equal(img.entryId, `e${i}`, "placeholder preserves entryId");
      assert.equal(img.blockIndex, i, "placeholder preserves blockIndex");
      assert.equal(img.note, "non-image field must stay intact", "placeholder preserves other metadata");
    } else {
      assert.equal(img.data.length, perImage);
    }
  }

  // Budget resets on every call and must not accumulate across events.
  const fresh = { content: [image(96 * 1024), image(96 * 1024)] };
  assert.equal(shrinkImagesDeep(fresh), 0);
  assert.equal(fresh.content[0].data.length, 96 * 1024);
  assert.equal(fresh.content[1].data.length, 96 * 1024);
});

test("relay med-10: images nested deeper than 12 levels still degrade and count against total budget", () => {
  // Single oversized image: early depth exit used to let it slip through past level 12.
  const deepBig = image(IMAGE_MAX_CHARS + 1, { entryId: "deep-big" });
  let oversized = { type: "message_end", message: { role: "toolResult", content: [deepBig] } };
  for (let i = 0; i < 40; i++) oversized = { type: "wrapper", level: i, child: oversized };

  assert.equal(shrinkImagesDeep(oversized), 1);
  assertOmitted(deepBig, IMAGE_MAX_CHARS + 1);
  assert.equal(deepBig.entryId, "deep-big");

  // Neither exceeds the per-image cap alone, but combined they exceed the total budget.
  const shallow = image(100 * 1024);
  const deep = image(100 * 1024, { entryId: "deep-budget" });
  let nested = { type: "message_end", message: { role: "toolResult", content: [shallow, { nested: [deep] }] } };
  for (let i = 0; i < 40; i++) nested = { type: "wrapper", level: i, child: nested };

  assert.equal(shrinkImagesDeep(nested), 1);
  assert.equal(shallow.data.length, 100 * 1024, "earlier shallow image consumes budget");
  assert.equal(shallow.omitted, undefined);
  assertOmitted(deep, 100 * 1024);
  assert.equal(deep.entryId, "deep-budget");
});

test("relay med-10: single-image size boundary unchanged (exact cap kept, +1 degraded)", () => {
  const atLimit = image(IMAGE_MAX_CHARS, { entryId: "at-limit" });
  const overLimit = image(IMAGE_MAX_CHARS + 1, { entryId: "over-limit" });
  const after = image(8 * 1024);

  assert.equal(shrinkImagesDeep({ content: [atLimit, overLimit, after] }), 1);
  assert.equal(atLimit.data.length, IMAGE_MAX_CHARS, "exact single-image cap is kept");
  assert.equal(atLimit.omitted, undefined);
  assertOmitted(overLimit, IMAGE_MAX_CHARS + 1);
  assert.equal(after.data.length, 8 * 1024, "small image after an oversized one still uses total budget");
  assert.equal(after.omitted, undefined);
});

test("relay med-10: deeply nested non-image nodes remain untouched", () => {
  const content = [
    { type: "text", text: "normal text" },
    { type: "text", text: "B".repeat(IMAGE_TOTAL_MAX_CHARS * 2) },
    { type: "toolCall", arguments: { nested: { list: [1, 2, { deep: "value" }], flag: false } } },
  ];
  let root = { type: "message_end", message: { role: "assistant", content } };
  for (let i = 0; i < 50; i++) root = { type: "wrapper", level: i, child: root };
  const before = JSON.stringify(root);

  assert.equal(shrinkImagesDeep(root), 0, "no images means no placeholders");
  assert.equal(JSON.stringify(root), before, "deep non-image structure must remain byte-for-byte identical");
});
