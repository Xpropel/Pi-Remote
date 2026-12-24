"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createAuthThrottle } = require("../relay/viewerAuth");

const config = { viewerAuthFailMax: 2, viewerAuthFailWindowMs: 1000, viewerAuthLockMs: 5000 };

test("login throttle locks only the failing source and releases it after the lock period", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const throttle = createAuthThrottle(config);
  throttle.noteAuthFailure("a");
  assert.equal(throttle.authLockLeft("a"), 0);
  throttle.noteAuthFailure("a");
  assert.equal(throttle.authLockLeft("a"), 5000);
  assert.equal(throttle.authLockLeft("b"), 0);
  t.mock.timers.tick(5000);
  assert.equal(throttle.authLockLeft("a"), 0);
});

test("login throttle forgets failures after success or outside the window", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const throttle = createAuthThrottle(config);
  throttle.noteAuthFailure("a");
  throttle.noteAuthSuccess("a");
  throttle.noteAuthFailure("a");
  assert.equal(throttle.authLockLeft("a"), 0);
  t.mock.timers.tick(1001);
  throttle.noteAuthFailure("a");
  assert.equal(throttle.authLockLeft("a"), 0);
});
