# REFACTOR-LOG

Engineering quality upgrade (S-grade) audit log. Records only **Issue -> Fix -> Verification**, omitting implementation minutiae.
Each entry is organized as `## <date> <block>`; multi-file edits within a block land in a single commit.

Rules:

- Unchanged behavior: features, protocol, and interface semantics remain intact; run the full `npm test` per block and commit only when green.
- Concrete naming: avoid abbreviations and generic words like `seq`/`idx`/`tmp`/`val`/`cfg`/`msg`/`opts`/`args`/`ctx`/`res`/`req`/`err`/`fn`/`cb`,
  and avoid single-letter names like `r`/`s`/`t`/`p`/`e`/`b` (industry-standard terms like `http`/`json`/`url`/`api`/`ws`/`fs` excepted).
- Never delete tests; tests may only follow renames or update **stale assertions** to match the current contract (not loosening checks — cite evidence in the entry).
- Do not change version numbers; do not alter the file layout of `deploy/` or `deploy/docker/` (no additions, deletions, or renames); do not add dependencies.

---

## Baseline (Before Refactoring)

### Environment

- Node v22.23.4 / npm 10.9.9, tmux 3.4, Linux.
- `ui/node_modules` **did not exist**: React and other dependencies declared in `ui/package.json` had never been installed.
  This is a missing setup step in the repo itself, not a new dependency (`ui/package-lock.json` is untouched; `npm ci` installs strictly from the lockfile).

### `npm test` Baseline Result (Pre-refactor, Verbatim)

```
exit code 1
# tests 2537
# suites 130
# pass 2467
# fail 12
# cancelled 51
# skipped 7
# todo 0
# duration_ms 177787
```

Failures when running each test file individually (`node --test <file>`, aggregated per file):

| Test file | Result | Root cause |
|---|---|---|
| `test/shell.test.mjs` | File-level failure, 0 tests ran | Missing `ui/node_modules`; `ui/src/shell/breakpoints.ts` could not resolve `react` |
| `test/streaming-markdown.test.mjs` | Same as above | Same as above |
| `test/pi-p4pre.test.mjs` | Same as above | Same as above (`ui/src/pi/hooks/usePiShortcuts.ts`) |
| `test/pi-p6-a.test.mjs` | Same as above | Same as above |
| `test/pi-search-surfaces.test.mjs` | Same as above | Same as above |
| `test/ui-usage-robustness.test.mjs` | Same as above | Same as above (`ui/src/pi/usage/useUsage.ts`) |
| `test/ui-perf-stream-chunks.test.mjs` | Same as above | Same as above |
| `test/ui-sync.test.mjs` | 1 failure out of 95 tests | Same as above (async activity threw `Cannot find module 'react'` from `ui/src/chat/composer/faviconBadge.ts`) |
| `test/deploy-scripts.test.js` | 1 failure | `deploy/start-pi.sh` lost its executable bit (mode `100644` in git) |
| `test/start-pi-sh.test.cjs` | 1 failure | Same as above |
| `test/linux-device.test.cjs` | 1 failure | `deploy/linux/push.sh` lost its executable bit |
| `test/cloudflared.test.js` | 3 cancelled | Readiness poll timer in `deploy/cloudflared.cjs` called `unref()` |
| `test/extension.test.mjs` | 41 cancelled | Resolution timer for held dialogs in `extension/pi-remote-sync.ts` called `unref()` |
| `test/extension-ask-select-local.test.mjs` | 7 cancelled | Same `unref()` cascaded; also timeout timer in the ask-select component called `unref()` |
| `test/linux-tmux.test.cjs` | 2 failures | (1) `device.sh full flow` assertion remained in the pre-crypto-stage-1 "token pairing" world; (2) tmux 3.4 drops `#{pane_dead_status}`, turning the same test red ~40% of the time |

> Note: The baseline `# tests 2537` undercounted 8 files that crashed at import time before running a single case. After fixing the install gap, the total rose to 2702.

---

## Baseline Fixes (Not Refactoring, but Required to Turn Green)

Commit: `fix: restore executable bits on deploy shell scripts`
Commit: `fix: keep timers that correctness depends on referenced`

### Issue 1: Three shell scripts lost their executable bit in git

- Symptom: `deploy/start-pi.sh`, `deploy/linux/push.sh`, and `deploy/deploy-relay.sh` had index mode `100644`, while sibling scripts `attach.sh`, `deploy-web.sh`, `device.sh`, and `sync-extension.sh` were `100755`.
- Fix: `git update-index --chmod=+x` + working-tree `chmod +x`. Zero content changes.
- Why this does not alter release layout: file mode bits only; no files added/removed and no content modified; tests explicitly assert the executable bit.

### Issue 2: Correctness-critical timers called `unref()`

> ⚠️ **This item is not pure refactoring — it is a behavior-related change**: it alters when the process exits if nothing else keeps the event loop alive. In production the host process (pi TUI, relay HTTP server) always holds other refs so observable behavior is unchanged, but exit timing under an otherwise empty event loop does change. Marked separately so it is not conflated with pure renames/splits.

- Symptom: Calling `unref()` on three timers let the test process exit as soon as the event loop emptied, leaving `await`s unsettled; Node reported `cancelledByParent: Promise resolution is still pending but the event loop has already resolved`. Hidden in production because the host process holds other refs — a latent bug.
- Fix: Removed `unref()` at these three sites (housekeeping timers kept `unref()`):
  - `extension/pi-remote-sync.ts` `activateHeldDialog`: `entry.timer` must fire to resolve the host's dialog promise;
  - `extension/pi-remote-sync.ts` `askSelectComponentFactory`: `timer` must fire to settle the host prompt (the countdown redraw `tick` in the same function stays `unref()`ed);
  - `deploy/cloudflared.cjs` `startTunnel`: `pollTimer` must fire to settle `ready` or fail on timeout.
- Basis: The repo had already documented this rule — the foreground window timer in `deploy/attach.cjs` says "do not unref: this is a foreground window, the timer must hold the event loop open." This extends the same discipline to the other three sites.
- Behavioral impact: Production hosts hold other refs (pi TUI, relay HTTP server), so observable behavior is unchanged; the only change is that a process will no longer exit before a required timer fires, which is the intended semantics.

### Issue 3: Stale assertions in `test/linux-tmux.test.cjs`

- Evidence: This file had not changed since the initial v2.0.0 release. After v2.1.4 "Device Identity (Crypto Stage 1)", `pair` in `deploy/attach.cjs` runs `ensureDeviceKeys` to generate identity keys, register public keys, and have the relay revoke the device's token row (design §3.4, `relay/local.js` "dual-track iron rule: key-registered devices must not fall back to tokens"). `test/attach-pair.test.js:181` and `crypto-stage1/2/3.test.js` all assert `auth === "key"`.
- Fix (not loosening — aligning assertions to the current contract):
  1. `dev.auth` expected `"token"` -> `"key"`, `dev.paired` expected `true` -> `false`.
     See `relay/devices.js` comments for the `paired` contract: "paired = whether a valid token exists" — a key device's token row is revoked, so `false`.
  2. Fake pi now also records `KEY=${PI_REMOTE_DEVICE_KEY_FILE:+set}`; assertion updated from `[DEV, TOK=set, RELAY]` to `[DEV, TOK=, KEY=set, RELAY]`: device token is cleared by design, while the key file path must reach pi.
     **Wider assertion coverage than before** (verifies the key-file path as well).
  3. The tmux 3.4 `#{pane_dead_status}` probe switched to the product's own fallback rule (`attach.cjs tmuxEarlyExit` / `device.cjs piSessions` both prefer pane status and fall back to disk): `pane.status != null ? pane.status : attach.readExitCode(name, box.home)`. Exit code 127 is still required; the line-number field is no longer asserted because the product explicitly treats it as unreliable.

### Issue 4: `test/linux-tmux.test.cjs` failed ~40% of the time under tmux 3.4

- Root cause: tmux 3.4 drops `#{pane_dead_status}` (product comment: "tmux 3.4 drops it ~40% of the time").
- Resolution: Eliminated together with item 3 of Issue 3. Eight consecutive standalone runs passed.

### Full Suite Result After Baseline Fixes

```
exit code 0
# tests 2702
# suites 144
# pass 2695
# fail 0
# cancelled 0
# skipped 7
# todo 0
# duration_ms 206196
```

(All 7 skips are platform-conditional skips: Windows-only / tmux unavailable, matching baseline.)

---

## Refactoring Entries (Appended per Block)

> Each block: Issue -> Fix -> Risk -> Verification. Block breakdown and ordering are in `REFACTOR-PLAN.md`.

---

## B1.1 - Concrete Naming in `relay` Leaf Modules

Commit: `refactor(relay): give the leaf modules self-describing names`

### Scope

`relay/util.js`, `relay/wire.js`, `relay/conn.js`, `relay/acktrack.js`, `relay/web.js`, `relay/notify.js`, `relay/purge.js`, `relay/sessionArchive.js` (8 files, 1,143 lines).

### Issues

- Abbreviations/generic words: `cfg` (config object), `opts`, `msg`, `ctx`, `snap`, `err`, `res`, `req`, `prefs`, `deps`, `extra`, `st`, `sig`, `def`, `pres`, `raw`, `u`, `doFetch`, `on`, `sr`, `exp`, `t`.
- Single letters: `a`/`b`/`ab`/`bb`, `v`, `s`, `c`, `k`, `n`, `d`, `e`, `r`, `p` (`pub` for public key kept).
- Overloaded names: `extra` meant "dialog extra info" in one place and "error frame extra fields" in another; `opts` meant both "message handlers" and "send options".

### Fixes (Pure Identifier Renames, No Logic Changes)

| File | Key renames |
|---|---|
| `util.js` | `safeEqual(a,b)` -> `(left,right)`; `formatFingerprint(fp)` -> `(fingerprintHex)`; `setQuiet(v)` -> `(quiet)`; `log(...a)` -> `(...parts)` |
| `wire.js` | `parseHello(msg)` -> `(hello)`; `helloVersionError(msg)` -> `(hello)`; `helloText(s)` -> `(state)`; `snapshotBodyFrom(snap)` -> `(snapshot)`; `opts` in `send`/`broadcast` -> `sendOptions`; `c`/`def` in `errorFrame` -> `normalizedCode`/`definition`; `list` in `broadcast` -> `recipients` |
| `conn.js` | `attachCommon(ws,cfg,opts)` -> `(ws,config,handlers)`; `msg` -> `parsedMessage`; `s` -> `state`; `t` -> `authTimeoutTimer` / `sweepTimer` |
| `acktrack.js` | `isAckFp(v)` -> `(value)`; `ends` -> `reportedEnds`; `distinct` -> `fingerprints`; `sig` -> `signature`; `ackTrackerOf(ctx)` -> `(relayContext)` |
| `web.js` | `req`/`res` -> `request`/`response`; `err` -> `readError`/`streamError`/`requestError`; `st` -> `fileStat`; `isIndex` -> `isIndexFallback`; `immutable` -> `cacheable`; `rel` -> `relativePath`; `list` in `healthBody` -> `roomList` |
| `notify.js` | `createNotifier(cfg,deps)` -> `(config,dependencies)`; `prefs` -> `eventPreferences`; `extra` -> `dialogInfo`; `pres` -> `presentation`; `doFetch` -> `fetchImplementation`; `st` -> `roomState`; `sr` -> `stopReason`; `msg` -> `assistantMessage`; `exp` -> `expiresAt`; `on` -> `enabledKinds`; `u` -> `parsedUrl`; `raw` -> `rawUrl` |
| `purge.js` | `dropStoredRoom(store,id)` -> `(roomStore,roomId)`; `done` -> `purgedIds`; `dev` -> `deviceRecord`; `raw` -> `rawId`; `forgot` -> `tombstoneWritten`; `v` -> `viewer` |
| `sessionArchive.js` | `storeSessionArchive(dev,...)` -> `(deviceRecord,...)`; `body` -> `sanitized`; `replaySessionArchives(ws,...)` -> `(socket,...)`; `index` -> `frameIndex` |

`cfg` appears 717 times repo-wide; **this block clears only the 22 occurrences in these 8 files**. Remaining `cfg` -> `config` renames are handled locally by B1.2-B1.6 rather than in one huge diff.

### Cross-file Synchronized Renames (Caller Updates Matching Definition)

`purgeSessions` in `relay/purge.js` destructures its config parameter; after renaming `cfg` -> `config`, 3 relay call sites and 3 test call sites were updated to `config:`:

- `relay/viewer.js:600`, `relay/viewer.js:1199`, `relay/local.js:1498` -> `config: cfg`
- `test/pair-qr-link.test.js:352`, `test/relay-runtime-hardening.test.js:167,186` -> `config: {}`

Strictly repo-wide rename consistency across definition, callers, and tests; zero assertion changes.

### Risk & Verification

- Risk: Low. All internal and parameter renames; the only external impact was `purgeSessions`'s destructured key, already updated.
- Verification:
  - All 8 modules loaded cleanly via `require`;
  - Post-rename scan (abbreviation list + single letters + `\bcfg\b`) returned **zero hits** in these 8 files;
  - Targeted tests `pair-qr-link`, `relay-runtime-hardening`, `notify`, `web-static`, `conn-frames`, `conn-heartbeat` (67 cases) all passed;
  - **Full `npm test`: 2702 tests / 2695 passed / 0 failed / 0 cancelled / 7 skipped** (identical to post-baseline-fix).
- Diff size: +317 / -317 lines, equal insertions and deletions mechanically confirming rename-only changes.

---

## B1.2 - Concrete Naming in `relay` Roster/Config/Pairing/Index Layer

Commit: `refactor(relay): self-describing names in config, pairing, devices, index, prefs`

### Scope

`relay/config.js`, `relay/pairing.js`, `relay/devices.js`, `relay/index.js`, `relay/prefs.js` (5 files, 1,997 lines).

### Issues

- `cfg` / `fileCfg` / `cfgPath`: three variants for config objects.
- `mem` (in-memory roster record) / `row` (index row) / `dev` / `d` / `r` / `p` / `s` / `c` / `t` / `n` / `v` / `a` / `b` / `rec` / `prev` / `sig` / `der` / `tmp` / `abc` / `len` / `buf` / `dflt` / `src`.
- `dflt` in `num(value, dflt)`, `v` in `clampPort(v, dflt)`.
- Within the same file, `row` meant both "existing index row" and "new row to persist", and `devices` meant both the in-memory `Map` and the array sent to the frontend.

### Fixes

| File | Key renames |
|---|---|
| `config.js` | `cfg`/`fileCfg`/`cfgPath` -> `config`/`fileConfig`/`configPath`; `clampPort(v,dflt)` -> `(value,fallback)`; `n` in `positiveInt` -> `parsed`; `cleanServerName(raw)` -> `(rawValue)`; `warnRejectedToken(name,raw)` -> `(fieldName,rawValue)` |
| `devices.js` | `normPath(p)` -> `(rawPath)`; `c`/`r` in `cwdAllowed`/`underRoots` -> `normalizedCwd`/`normalizedRoot`; `s` in `cleanProjects` -> `trimmed`; `cfgAccount` in `boundAccount` -> `configAccount`, `dev` -> `deviceRecord`; in `buildDeviceList`, `mem` -> `deviceRecord`, `row` -> `indexRow`, `unreg` -> `unregisteredOnline`, `r` -> `room`; `firstSeenOf(row,mem)` -> `(indexRow,memoryRecord)` |
| `index.js` | `s` in `safeKey`/`legacyKey` -> `sanitized`; `rec`/`prev`/`t` in `readMap` -> `record`/`previous`/`trimmed`; `num(v,dflt)` -> `(value,fallback)`; `sameJson(a,b)` -> `(left,right)`; `p`/`r`/`target` in `pathUnderRoot` -> `candidatePath`/`normalizedRoot`/`normalizedCandidate`; `dir` in `fsyncDir`/`_forgetDir` -> `directoryPath`; `src`/`dst`/`cur` in `_mergeJsonlInto` -> `sourceRows`/`targetRows`/`current`; `_sessionFrom(prev,src)` -> `(previousRow,sourceRow)`, inside body `p.` -> `previous.`, `src.` -> `sourceRow.`; `tmp` in `rewriteFromMap`/`_compactTokensIfLarge` -> `temporaryFile`; `r` in `listSessions` -> `row`, comparator `(a,b)` -> `(left,right)` |
| `pairing.js` | `b64buf(v)` -> `(value)`, `buf` -> `decoded`; `abc`/`len`/`s`/`i` in `newPairCode` -> `pairCodeAlphabet`/`pairCodeLength`/`code`/`position`; `der` in `ed25519PubKey`/`p256PubKey` -> `derBytes`; `sig` in `verifyEd25519`/`verifyP256`/`cleanPairKeys` -> `signature`; `k` in `canonicalJson`/`adminPayload` -> `key`, `src` -> `source`; `normalizePairCode(v)` -> `(value)`, `s`/`abc`/`len` -> `bare`/`pairCodeAlphabet`/`pairCodeLength`; `plainIp(v)` -> `(value)`, `s` -> `address`; `width`/`a`/`b`/`g`/`n` in `ipv6Prefix64` -> `groupWidth`/`headGroups`/`tailGroups`/`group`/`total`; `cfg` in `checkDeviceToken` -> `config` |
| `prefs.js` | `v` in `cleanPrefsSubset` -> `value`; `rec` in `cleanRecord`/`PrefsStore` -> `record`, `cur` -> `current`; `tmp` -> `temporaryFile` |

`der` is kept only in Node's `format: "der"` API value and comments (ASN.1 DER is an industry-standard term); the variable itself is renamed to `derBytes`.

### Cross-file Impact

None. All renamed parameters are positional; no destructured keys changed.

### Risk & Verification

- Risk: Medium. `_sessionFrom` in `relay/index.js` used line-range replacement `p.` -> `previous.`, and `buildDeviceList` in `relay/devices.js` renamed loop variables — both high-risk patterns for "definition renamed, reference missed".
- **Two real bugs of this class caught and fixed** (caught by the full test suite — validating why every block runs it):
  1. `relay/devices.js` `keyFpOf(row)` / `keyAddedAtOf(row)`: loop variable was renamed to `indexRow` while these two lines were missed, throwing `ReferenceError` on entering `buildDeviceList`. Caught by `attach-upgrade` ("waiting for auth_result timed out").
  2. `relay/config.js` `warnRejectedToken`: after renaming parameter `name` -> `fieldName`, the lookup key and two template strings still referenced `name`, throwing `ReferenceError: name is not defined`. Caught by token-strength tests in `relay.test.js`.
- Verification:
  - All 5 modules loaded cleanly via `require`; `node --check` passed;
  - Added a full "stale old-name remnant" scan (grepping every renamed old identifier per file), confirming only legitimate comment/string hits remained;
  - Targeted tests `attach-upgrade`, `attach-pair`, `attach`, `attach-link`, `attach-local`, `devices`, `index`, `pair-qr-link`, `prefs-sync`, `relay`, `relay-runtime-hardening`, `relay-low-fixes`, `store*`, `crypto-stage0..3` (553 cases) all passed;
  - **Full `npm test`: 2702 tests / 2695 passed / 0 failed / 0 cancelled / 7 skipped**.
- Diff size: +401 / -401 lines.

> Lesson (applied to every subsequent block): **always run a stale-name scan after renaming loop variables or parameters**. `node --check` validates syntax only, not undefined variables; both bugs above slipped past it. Added to the checklist from B1.3 onward.

---

## B1.3 - Concrete Naming in `relay` Commands/Inbox/Schedule/Usage Layer

Commit: `refactor(relay): self-describing names in commands, inbox, schedule, usage`

### Scope

`relay/commands.js`, `relay/inbox.js`, `relay/schedule.js`, `relay/usage.js` (4 files, 1,583 lines).

### Issues

- `cfg` (config object), `w` (waiter), `v` (value / validated), `n` (counter), `m` (regex match / model), `t2` (settled timestamp), `e` (error), `tmp`, `fn`, `evt`, `k`, `i`, `d`, `p`, `dev`.
- `capStr` was duplicated in `inbox.js` and `schedule.js` with `n` failing to indicate "max characters".
- `sameWire(a,b)` and sort comparators `(a,b)` used single letters, obscuring left vs. right.
- `entry` overloaded "command waiter entry", "inbox entry", and "schedule entry".

### Fixes

| File | Key renames |
|---|---|
| `commands.js` | in `commandTimeoutMs`, `harnessMs` -> `harnessStartTimeoutMs`, `v` -> `configured`, `t` -> `seconds`; `k` in `stableJson` -> `key`; `finishWaiter(w)` -> `(waiter)`; `e` in `settleEntry` -> `settleError`; `w`/`i`/`cfg` in `armWaiter` -> `waiter`/`waiterIndex`/`config`; `k`/`e`/`cfg` in `pruneDedupe` -> `dedupeKey`/`entry`/`config` |
| `inbox.js` | `capStr(v,n)` -> `(value,maxChars)`; `sameWire(a,b)` -> `(left,right)`; `e`/`tmp` in `fsyncFile`/`_persist` -> `fsyncError`/`writeError`/`temporaryFile`; `_emit(evt)` -> `(transition)`; `onTransition(fn)` -> `(listener)`; `e`/`(a,b)` in `_evictOverflow` -> `entry`/`(left,right)`; `n` in `sweepRestored`/`clearRoomTurns` -> `swept`/`removed`; `e` in `roomEntries`/`restoredWaitingKeys` -> `entry` |
| `schedule.js` | `m` in `parseScheduleCid` -> `match`; `capStr(v,n)` -> `(value,maxChars)`; `numOr(v,fallback)` -> `(value,fallback)`, `n` -> `parsed`; `(id,entry)` in `_persist` -> `(scheduleId,entry)`, `tmp` -> `temporaryFile`; `n` in `armedCount` -> `armed`; `e` in `armedOfRoom` -> `entry`; `e` in `start()` -> `startupError`/`tickError`; `v` in `create` -> `validated`; `e` in `_inboxError` -> `inboxError`; `n` in `retireRoom` -> `retired`; `t2` in `_fire` -> `settledAt`, `e` -> `deliverError` |
| `usage.js` | `v` in `isRecord`/`isNonNegInt`/`isTimezoneOffset`/`isDate`/`keyHash` -> `value`; `[k,v]` in `sensitivePath` -> `[key,nested]`, loop `i` -> `itemIndex`; `d`/`k`/`m`/`p`/`i` in `validateUsageSnapshot` -> `day`/`tokenKey`/`messageKey`/`model`/`peak`/`dayIndex`/`modelIndex`/`peakName`; `UsageBroker` constructor param `cfg` -> `config`, `this.cfg` -> `this.config`; `dev` in `usageConnOf` -> `deviceRecord`; `dev` in `handleGet` -> `deviceRecord`; `tmp`/`e` in `writeCache` -> `temporaryFile`/`writeError` |

`raw.v` / `v: 1` (persisted format version) and `\d` inside `DATE_RE` remain unchanged — the former is a persisted field (renaming invalidates existing caches), the latter is a regex metacharacter.

### Cross-file Synchronized Renames

`UsageBroker`'s destructured constructor parameter changed from `cfg` to `config`; both callers updated:

- `relay/server.js:248` -> `config: cfg`
- `test/relay-low-fixes.test.js:317` -> `config: {}`

### Risk & Verification

- Risk: Medium. All four files combine persistence with state machines, and `cfg` -> `config` crossed files on `UsageBroker`.
- **One bug caught and fixed**: after renaming `w` -> `waiter` in `armWaiter` (`relay/commands.js`), `w.timer.unref()` at the end of the function was missed (`ReferenceError: w is not defined`). Caught by the low-20 reconciliation-window case in `relay-low-fixes`. The stale-name scan introduced in B1.2 missed it because `w` had not been added manually to `commands.js`'s mapping — the mapping must be derived from **identifiers actually deleted in the diff**, never written from memory.
- Verification:
  - All 4 modules loaded cleanly via `require`;
  - Stale-name scan (including `w`) found only the persisted `v: 1` field and `\d` regex;
  - Targeted tests `relay-low-fixes`, `schedule*`, `inbox*`, `usage*`, `relay-waiting`, `relay-runtime-hardening` (121 cases) all passed;
  - **Full `npm test`: 2702 tests / 2695 passed / 0 failed / 0 cancelled / 7 skipped**.
- Diff size: +178 / -178 lines.

> Process patch: old-name maps are now **auto-extracted from deleted lines in `git diff`**, never hand-written.

---

## B1.4 - Concrete Naming in `relay` Room Registry

Commit: `refactor(relay): self-describing names in the room registry`

### Scope

`relay/rooms.js` (1,895 lines, post-upstream v2.1.16 merge). Largest rename surface inside `relay`: ~60 `sendCached*` resend functions plus every method of `class Rooms`.

### Issues

- 137 occurrences of `cfg` (including `this.cfg`), plus `r` (room), `s` (dialog slot), `w` (waiting entry / viewer connection / waiter), `v` (viewer connection / traversal node), `p` (uiPrompt), `d` (device), `e`, `i`, `x`, `n`, `g`, `le`, `inf`, `hit`.
- `ws` was used everywhere as a parameter name — standard abbreviation, yet here it ambiguously represented viewer connections, device window connections, and local bridge connections. Unified to `socket`, with `viewerConnection` / `deviceConnection` where distinction matters.
- `out` in `roomsViewFor` / `devicesViewFor` / `inboxViewFor` meant both the pruned item and the result object.
- `seq` / `rev` in `resendFallbackBody` / `_fallbackSnapshotBody` were **variables** sharing names with wire fields `"seq"` / `"rev"` — variables renamed to `sequence` / `revision`, wire field names untouched.
- `args` in `dispatchSchedulePrompt` was local command args, whereas `cached.args` and frame `args:` are wire fields.

### Key Renames

| Category | Rename |
|---|---|
| Config | `cfg` -> `config`; `this.cfg` -> `this.config` (internal only; verified zero external readers via grep) |
| Connections | `ws` -> `socket`; `viewerConnection` / `deviceConnection` where roles differ |
| Rooms | `r` -> `room` / `roomEntry` (list entry) |
| Slots | `s` -> `slot`; `w` (waiting entry) -> `waitingEntry`; `p` -> `uiPrompt` |
| Devices | `d` / `dev` -> `device` / `deviceRecord` |
| Stores | `store` (local alias for `this.inbox`) -> `inboxStore`, distinct from `room.store` (transcript store) |
| Errors | `e` -> scenario-specific names: `serializeError` / `readError` / `buildError` / `anchorError` / `rosterError` / `snapshotError`, etc. |
| Loops | `i` -> `blockIndex` / `capIndex` / `index`; `x` -> `child`; `v` (traversal node) -> `node` |
| Counters | `n` -> `reaped` / `swept` / `omittedCount`; `hit` -> `omittedCount` |
| Anchors | `rev` / `seq` (variables) -> `revision` / `sequence`; `inf` -> `storeInfo` |
| Other | `le` -> `lastEvent`; `live` -> `liveKeys`; `ref` -> `inboxRef`; `end` -> `turnEnd`; `has` -> `hasViewers`; `g` -> `group`; `inboxSnap` -> `cachedInboxSnapshot`; `res` -> `outcome`; `cmdEntry` -> `commandEntry`; `w` (placeholder waiter) -> `placeholderWaiter`; `lo`/`hi`/`mid`/`best` -> `low`/`high`/`middleIndex`/`batchEnd`; `out` (pruned result) -> `prunedEntry` / `prunedDevice` |

Kept untouched: wire field names (`args`, `id`, `seq`, `rev`, `key`, `enc`, `titleEnc`, `answerable`...), `id` in `RoomMap.delete(id)` (Map key), `list()` method name, and `ws` as an **object literal property** (`{ ws: null }`, read by `armWaiter`/`finishWaiter`).

### Risk & Verification

- Risk: Medium-High. 1,895 lines, ~60 functions, internal `this.cfg` usage, and upstream v2.1.16 had just edited this file (D-4 shell reaping, `encReason`, cap masking in `roomsViewFor`); clean auto-merge of both edits was a prerequisite.
- **Four bugs caught and fixed** (all "definition renamed, reference missed", caught by full test suite):
  1. `Rooms.bindStore`: after renaming `store` -> `transcriptStore`, `store.setLocator` / `store.onCapState` were missed -> `ReferenceError: store is not defined`, preventing `startRelay` from starting.
  2. `Rooms.listFor` / `roomsViewFor`: after renaming `ws` -> `socket`, bodies still referenced `ws` -> `server_error` on auth, blocking all viewer connections.
  3. `Rooms.get`: after renaming `id` -> `roomId`, the new-room object literal still wrote `id,` -> `room_register` threw `ReferenceError: id is not defined`.
  4. `Rooms.reapShell`: after renaming `id` -> `roomId`, `this.map.delete(id)` / `_disarmInboxGrace(id)` / `sweepRestored(id)` / `retireRoom(id)` were missed -> D-4 shell reaping broke completely.
- Verification:
  - Stale-name scan (auto-extracted from deleted diff lines, **now also covering `id`, `store`, `key`, `list`**) showed only wire field names and Map key properties;
  - Targeted tests `relay`, `relay-waiting`, `relay-low-fixes`, `relay-runtime-hardening`, `relay-room-registry`, `relay-image-budget`, `conn-frames`, `conn-heartbeat` (180 cases) all passed;
  - **Full `npm test`: 2731 tests / 2724 passed / 0 failed / 0 cancelled / 7 skipped**.
- Diff size: +547 / -547 lines.

> Process patch 2: B1.3's stale-name map missed `w` because it wasn't hand-listed for `commands.js`. Starting here, the map is generated solely from deleted `git diff` lines **and includes common generic names (`id`/`store`/`key`/`list`/`args`)**, then each hit is manually judged as "missed rename" vs. "wire field". Two of the 4 bugs in this block were missed `id` renames — visible only because `id` was added to the scan.

---

## B1.5 - Concrete Naming in `relay` Session Store

Commit: `refactor(relay): self-describing names in the session store`

### Scope

`relay/store.js` (3,584 lines, `class RoomStore` with 125 methods + ~60 module-level pure functions). Largest and densest rename surface in the repo.

### Issues

- `r` (room record) appeared 776 times — the first parameter of nearly every method.
- `ctx` (index context, 73 occurrences), `rec` (persisted record, 175 occurrences), single-letter fields/vars `v`/`j`/`o`/`f`/`ts`/`op`/`seg`/`ck`/`q`/`h`/`k`, `e` (both error and cache entry), `m` (message / regex match / tool metadata), `s` (sequence / segment), `p` (pending-replace echo / pointer), `i`/`n`/`x`/`a`/`b`/`t`, `tmp`, `pos`, `got`, `cnt`, `ptr`, `inf`, `hit`, `le`, `devs`, `wss`, `seqs`, `msgs`, `fp`, `metaObj`.
- `store` overloaded transcript store and inbox store; `record` overloaded persisted line and method name.

### Key Renames

| Category | Rename |
|---|---|
| Room | `r` -> `room` (776 occurrences) |
| Index context | `ctx` -> `indexContext` (73 occurrences, incl. `job.ctx` -> `job.indexContext`) |
| Persisted record | `rec` -> `record` |
| Messages | `m` -> `message`; regex matches -> `match` / `encPrefixMatch` / `prefixMatch` / `seqMatch` / `segmentNameRe` |
| Tool metadata | `meta` -> `toolMetadata`; `metaObj` -> `metadataRecord` |
| Segments | `seg` -> `segment`; `segs` property name kept; `segIdx` kept |
| Checkpoints | `ck` -> `checkpoint`; `ckpt*` property names kept |
| Pointers | `ptr`/`p` -> `pointer`; `inf` -> `storeInfo` |
| Buffers/reads | `buf` kept (Buffer); `pos` -> `position`; `got` -> `bytesRead`; `cnt` -> `byteCount` |
| Segment files | `f` -> `segmentFile`; `devs`/`wss` -> `deviceSegments`/`workspaceEntries` |
| Sequences | `seqs` -> `sequenceNumbers`; `msgs` -> `messageCount`; `hit` -> `omittedCount` |
| Fingerprints | `fp` -> `fingerprint` |
| Errors | `e` -> scenario-specific names: `readError`/`writeError`/`serializeError`/`scanError`/`restoreError`/`repairError`/`renameError`/`resetError`/`checkpointError`/`pointerError`/`dirFsyncError`/`fsyncError`/`cleanupError`/`prewarmError`/`migrationError`/`settleError`/`replayError`/`snapshotError`/`buildError`/`anchorError`/`deliverError`, etc. |
| Loops | `i` -> `blockIndex`/`capIndex`/`segmentIndex`/`byteIndex`/`lineIndex`/`entryIndex`/`rangeIndex`/`bufferIndex`/`messageIndex`/`tailIndex`/`snapshotIndex`/`dayIndex`; `x` -> `child`; `n` -> `newlineCount`/`nextSegmentNumber`/`bytesWritten`/`chunkBytes`/`wanted`/`reaped`/`evicted`/`swept`/`omittedCount` |
| Other | `q` -> `pendingRemote`; `le` -> `lastEvent`; `live` -> `liveKeys`; `ref` -> `inboxRef`; `end` -> `turnEnd`; `has` -> `hasViewers`; `g` -> `group`; `inboxSnap` -> `cachedInboxSnapshot`; `res` -> `outcome`; `cmdEntry` -> `commandEntry`; `w` (placeholder waiter) -> `placeholderWaiter`; `lo`/`hi`/`mid`/`best` -> `low`/`high`/`middleIndex`/`batchEnd`; `out` (pruned result) -> `prunedEntry`/`prunedDevice`; `t` -> `trimmed` |

Kept untouched: **persisted field names** (`k`/`v`/`seq`/`h`/`ct`/`j`/`op`/`at`/`ref`/`enc`), property names like `room.id`/`room.seq`, `dir` (standard Node fs API term for directory path), `buf` (Buffer), `store` (`[store]` log prefix and `bindStore` param).

### Risk & Verification

- Risk: **High**. 3,584 lines; `RoomStore` persistence formats and cross-object contracts (`job.ctx`, `job.ck`, `base.ck`, `pre.fp`, `op` in `_journalIfIndexing`) are classic "write-side renamed, read-side missed" traps.
- **Eight bugs caught and fixed** (caught by the full test suite):
  1. Global `\br\b` -> `room` corrupted **file-open flag strings** `"r"` / `"r+"` into `"room"` / `"room+"`; `fs.openSync` threw `invalid flags`, breaking all store I/O.
  2. Global `\bv\b` -> `value` renamed three **persisted field names** `v:` (state payload / manifest doc / pointer file) to `value:`.
  3. Global `\bj\b` -> `serializedJson` renamed `j:` written by `_packRecent`, while `_applyStateRec` still read `.j`.
  4. Global `\bop\b` -> `operation` renamed 5 of 6 `op:` sites in `_journalIfIndexing`, missing `remote_message`, while `_replayJournalOp` read `.op`.
  5. `_settleIndexJob` wrote `prewarmed.fingerprint` while `_room` read `prewarmed.fp` (global `\bfp\b` updated write side only).
  6. `_readCheckpoint` returned `.record` while `_applyCheckpointState` read `.rec`.
  7. `_startIndexJob` missed `this._indexJobs.set(id, job)` (param already renamed to `roomId`).
  8. `_cancelIndexJob`'s `this._indexJobs.delete(id)`, `prev` in `setEncMeta`, and `base.ck` in `_applyBase` were similarly missed.
- Verification:
  - `node --check` + full module `require` passed;
  - Targeted tests `store`, `store-data-integrity`, `store-segments`, `store-rooms-lowrisk`, `crypto-stage3`, `crypto-stage3-relay`, `crypto-stage3-archive` (122 cases) all passed;
  - **Full `npm test`: 2731 tests / 2724 passed / 0 failed / 0 cancelled / 7 skipped**.
- Diff size: +1316 / -1316 lines.

> Process patch 3 (**most important rule**): the deleted-diff-line scan from B1.4 cannot catch **"object key renamed on write side, property read missed on read side"**, because property accesses (`.fp`) do not appear as `fp` in deleted lines. Added a **write/read pairing audit**: for every global rename, count "new name as object key", "new name property read", "old name property read", and "old name as object key", alerting on any "write-new / read-old" or "write-old / read-new" mismatch. Five of the 8 bugs here were caught by this audit.
> Also: **always exclude string literals before running global single-letter regex replacements** — bug 1 (`"r"` -> `"room"`) was purely string collateral damage that slipped past both `node --check` and stale-name scans.

---

## Appendix: `relay/` Dead Export List (39 items)

Criterion: `module.exports` names with zero references across all `relay/*.js` and `test/*` files.
All of these are **still used internally inside their own file** (`refs_in_file ≥ 3`: definition + export + at least one call), so only the export surface is dead; the fix is "remove from `module.exports`, keep the definition", not deleting code.

| File | Dead exports |
|---|---|
| `relay/acktrack.js` | `createAckTracker` |
| `relay/commands.js` | `armReconcileCleanup`, `stableJson`, `argsDigest` |
| `relay/config.js` | `NUMERIC_CONFIG_FIELDS`, `STRING_CONFIG_FIELDS`, `BOOLEAN_CONFIG_FIELDS` |
| `relay/inbox.js` | `INBOX_TOMB_RETENTION_MS`, `INBOX_TITLE_MAX` |
| `relay/pairing.js` | `PAIR_FAIL_MAX`, `PAIR_FAIL_SOURCES_MAX`, `ed25519PubKey` |
| `relay/prefs.js` | `PREFS_FIELDS` |
| `relay/rooms.js` | `requestExtStatus`, `EXT_STATUS_REQUEST_MIN_MS`, `toolEndMetaEntry`, `roomListCapKey`, `encReasonOf`, `inboxViewFor` |
| `relay/schedule.js` | `INBOX_TITLES`, `SCHEDULE_TICK_MS`, `SCHEDULE_MIN_INTERVAL_MS`, `SCHEDULE_DEFAULT_EXPIRE_MS`, `SCHEDULE_ONCE_GRACE_MS`, `SCHEDULE_RETAIN_MS`, `SCHEDULE_ROOM_ARMED_MAX`, `SCHEDULE_ACCOUNT_ARMED_MAX`, `SCHEDULE_TEXT_MAX_BYTES` |
| `relay/sessionArchive.js` | `isSealedArchive` |
| `relay/store.js` | `contentText`, `remoteEchoMatches`, `deviceSegment`, `SEGMENT_MAX_BYTES`, `UNCLASSIFIED_SEG` |
| `relay/usage.js` | `usageUnavailable`, `USAGE_VERSION`, `USAGE_CACHE_VERSION`, `TZ_OFFSET_MIN`, `TZ_OFFSET_MAX`, `isTimezoneOffset` |

> Note: `hashOf`, `cleanCid`, and `encodeCwdSegment` in `relay/store.js`, and `roomsViewFor` and `shrinkImagesDeep` in `relay/rooms.js`, are **not** dead exports — tests or other relay modules import them; removing them breaks builds/tests.

### Re-search Record (B3.3 Pre-work Gate, Review Note #2)

The initial list scanned only `relay/*.js` + `test/*`. Before starting B3.3, a **repo-wide re-search** was run per review note:

- Corpus: 2,030 files covering `relay/`, `extension/`, `deploy/`, `ui/src/`, `ui/vendor/`, `test/`, `DOC/`, `readyUI/`, and `protocol/` (excluding `node_modules`, `.git`, `dist`, `.registry`, `public`).
- Method: strip line and block comments before matching identifiers (so prose like "matching `relay/devices.js` `deviceAuthState`" is not counted as a reference), and exclude the owning file itself.
- Result: **all 39 remain used solely inside their owning file**; list unchanged.
- Only hit needing explanation: `USAGE_CACHE_VERSION` from `relay/usage.js` appears 6 times in `extension/pi-remote-sync.ts`. Verified: the extension is a single-file module that cannot `require` relay, and defines its own `const USAGE_CACHE_VERSION = 1` at line 10701; the two sides write different cache files at different paths (relay writes `data/accounts/usage/<hash>.json`, extension writes its own `usageCachePath`). Name collision only, not a reference.
- Two other "hits" were docs/comments: `protocol/relay-sync.md:90` mentions `stableJson` in prose, and `REFACTOR-LOG.md` / `REFACTOR-PLAN.md` list the names themselves.

**Conclusion: B3.3 is cleared for execution on exactly these 39 exports, in a standalone commit for easy full revert.**

---

## Upstream Merge (Review Note #1)

Commit: `dea18c1 Merge remote-tracking branch 'origin/main' (upstream v2.1.16)`

- Upstream `main` had reached v2.1.16 (`8c93c6e`), touching `relay/rooms.js`, `relay/local.js`, and `relay/viewer.js` — directly overlapping planned blocks B1.4 / B1.6 / B2.3 / B2.4 / B2.5. Merged first per review note.
- `git merge --no-edit origin/main` merged cleanly **with zero conflicts**. The only overlap with prior refactoring was the 3 `purgeSessions` call sites in `relay/local.js` / `relay/viewer.js`, where the `config: cfg` key introduced by B1.1 was preserved properly.
- Verification: full `npm test` on the merged tree passed: **2731 tests / 2724 passed / 0 failed / 0 cancelled / 7 skipped** (upstream added 29 new tests: baseline 2702 -> 2731).
- Version bump to 2.1.16 came from upstream, not this refactor.

---

## B1.6 - Concrete Naming in `relay` Dual Channels and Startup Layer

Commit: `refactor(relay): self-describing names in the local/viewer channels and the startup layer`

### Scope

- `relay/local.js` (2,300 lines, local channel: auth, pairing, room registration, event egress, snapshot persistence)
- `relay/viewer.js` (1,800 lines, viewer channel: HTTP page serving + full web command surface)
- `relay/server.js` (startup orchestration: single-instance lock, ports, sweep, `main`)

### Key Renames

| Category | Rename |
|---|---|
| Config | `cfg` -> `config` (all params and reads in both channels) |
| Cross-channel context | `ctx` -> `relayContext` (carrier for `viewerKeyEndpoints`/`localKeyEndpoints`/`routeContentKeyGrant`/`cleanKeyGrant`/`issuePairEntry`/`dropDevice`/`pairCodes`/`pairFailures`) |
| Entry signature | `startLocalServer(cfg, rooms, store, ctx, ...)` -> `startLocalServer(config, rooms, store, relayContext, ...)` |
| Request frame | `msg` -> `frame` (`onMessage` param on both channels plus `runCommand`/`routeHarness`/`routeDeviceCommand`/`routeDeleteSession`/`forwardToLocal`/`adminAuthorized`/`adminSigAuthorized`/`rejectAdminAny`, etc.) |
| Connection state | `s` -> `state` (local alias for `socket._state`) |
| HTTP callbacks | `(req, res)` -> `(request, response)` |
| Loop/callback single letters | `c` -> `clientSocket`/`connection`, `v` -> `viewerSocket`/`option`, `w` -> `waiter`, `k` -> `code`/`field`, `n` -> `closed`, `e` (error) -> scenario-specific, `i` -> `index`/`blockIndex`, `tc` -> `toolCall`, `ame` -> `assistantEvent`, `idx` -> `blockIndex`, `L` -> `limits` |
| Outbound frames (avoid shadowing request frame) | `const frame = {...}` -> `outboundFrame`/`answerFrame`/`requestFrame`/`grantFrame`/`roomEventFrame`/`viewerListFrame`/`encFrame` |
| Other | `res` (`auth_result` / `migrateRoom` result) -> `authResult`/`migration`, `r` (`rooms.map` scan) -> `candidate`/`staleRoom`, `seq` (persisted sequence) -> `assignedSeq`, `args` (local tool args) -> `toolArguments`/`commandArgs` |

### Anchor Shapes (Pinned by Tests; Kept Verbatim)

- `relay/viewer.js`: `targetRoom = onlineRoomByCwd(deviceId, row.cwd, dev.platform || "")`, `const active = dev.activeRoomId ? rooms.peek(dev.activeRoomId) : null`, `runCommand(ws, msg, targetRoom, local, extra)` — preserved verbatim via file-local aliases `const dev = deviceRecord` / `const ws = socket` / `const msg = frame`.
- `relay/server.js`: `let cfg` + `warnMissingWebRoot(cfg)` inside `main()`, and `{ cfg: config, ... }` key returned by `startRelay()` (`test/relay-low-fixes.test.js`, `test/devices.test.js`, etc. read `relay.cfg` directly).
- `relay/server.js` sweep body: `const r = rooms.peek(id)` / `cancelResend(r)` (source anchor).

### Cross-module Object Shapes (Read-side Keys Must Not Change)

- `relay/local.js` writes `pending = { ws: socket, ... }`; `relay/viewer.js` reads `entry.pending.ws`;
- `relay/viewer.js` writes `waiter = { ws: socket, ... }`; `relay/local.js` reads `waiter.ws`;
- Endpoint tables on both channels write `{ ws, ... }` (`send(endpoint.ws, ...)`).

### Risk & Verification

- Risk: **High**. Both channels share `relayContext` for function passing, and many objects are written on one side and read on the other.
- Full test suite caught and fixed **7** rename/missed-reference defects:
  1. `handlePair`/`handlePairRequest` params renamed to `frame` while bodies still read `msg.code`/`msg.device`/`msg.keys`/`msg.deviceToken` -> `server_error` across pairing;
  2. Unauthenticated branch of `onMessage` was inverted to `frame.*` while that section's param was `msg` -> `frame is not defined`, rejecting all handshakes;
  3. In the same section `s` (connection state) was renamed to `state`, while `const s = socket._state` was lost in a rollback -> `state is not defined`;
  4. Over 20 missed sites like `const index = ctx.index` / `ctx.dropDevice = ...` after renaming `startLocalServer`'s param;
  5. `content_key_request` forwarding loop in `relay/viewer.js` used `e.ws` (`for (const endpoint of ...)`);
  6. Outbound `const frame = { type: "viewer_list", ... }` in `list_viewers` was declared **after** reading `frame.id` -> TDZ `ReferenceError`, breaking admin viewer list;
  7. Two `{ ...msg, args }` sites in `routeDeleteSession` missed -> device-level delete stopped forwarding;
  8. One `{ ...msg, roomId }` site in `schedule_create` missed -> schedule creation returned `error`.
  Four similar shadowing cases (`message`, `dialog_answer`, `content_key_*`) were proactively disambiguated before tests turned red.
- Operational incident (recorded for audit): B1.6 renames in `relay/local.js` were partially lost after a `cp` backup overwrite + `git checkout --` revert, discovered via stale-name scanning and redone.
- Verification:
  - All 3 files load via `node -e 'require(...)'`;
  - Targeted tests `relay`, `integration-v4`, `crypto-stage2`, `crypto-stage3-relay`, `schedule-relay`, `pair-qr-link`, `attach-link`, `pi-pair-link`, `ui-sync`, `index`, etc. (394 cases) all passed;
  - **Full `npm test`: 2731 tests / 2724 passed / 0 failed / 0 cancelled / 7 skipped** (matches baseline).
- Diff size: +936 / -934 lines (3 files).

---

## B1.7 - Concrete Naming in `deploy` Scripts

Commit: `refactor(deploy): self-describing names in the deploy scripts`

### Scope

- `deploy/session-library.cjs` (134 lines): `opts` -> `options`, `i` -> `index`.
- `deploy/setup.cjs` (193 lines): `opts` -> `options`, `err` (`writeErr` callback) -> `writeError`, `args` (argv in `main`) -> `cliArgs`, `t`/`m`/`e` -> `text`/`match`/named errors.
- `deploy/cloudflared.cjs` (576 lines): `opts` -> `options`, `args` -> `tunnelArgs` (external `handle.args` field kept), `req`/`res` -> `request`/`response`, `tmp` -> `tempPath`, `vp`/`lp`/`mp` -> `viewerPortNumber`/`localPortNumber`/`metricsPortNumber`, `u` -> `parsed`, `r` -> `probeResult`/`tarResult`, `m` -> `match`, `n` -> `port`, `v` -> `pathVersion`.
- `deploy/linux/device.cjs` (1,146 lines, largest piece): `ctx` -> `context` (282 sites), `cfg` -> `config` (incl. `cfg` key returned by `settings()`), `opts`/`o` -> `options`, `msg` -> `frame`, `res` -> `response`, `tv` -> `tmuxInfo`, `rc` -> `exitCode`, `st` -> `stateDoc`, and all single letters: `p` -> `targetPath`, `s` -> `sessionRow`, `w` -> `windowState`, `r` -> `result`, `e` -> `error`, `m` -> `match`, `l` -> `line`, `u` -> `parsedUrl`, `h` -> `health`, `t` -> `text`, `i` -> `index`, `d`/`n`/`v`/`a`/`b` -> `dateValue`/`countValue`/`valueText`/`tokenText`/`rightRow` (later refined contextually to `dir`/`lineCount`/`versionProbe`/`authProbe`/`token`/`pane`/`healthData`, etc.), `args` -> `argv`/`tmuxArgs`.

### Preserved Names (External Contracts / Test Anchors)

- Field names of the object injected into `makeContext` (`out`, `err`, `tmux`, `sleep`, `now`, `upWaitMs`, `piFallbacks`, `localeSpawn`, `utf8Locale`, `nodeBin`, `WebSocketImpl`, `pairTimeoutMs`) — `ctxFor` in `test/linux-device.test.cjs` injects by these exact keys.
- `handle.args` (`test/cloudflared.test.js` inspects assembled tunnel flags).
- Protocol / persisted field names: `args`, `seq`, `msgCount`, `cfg` (`startRelay()` return key).

### Risk & Verification

- Risk: **Medium-High**. Over 200 single-letter sites in `device.cjs`, with `p`/`s`/`d`/`n` referring to different things across functions (path / session row / date / count), so naive global replacement creates semantic bugs.
- **Methodology patch**: mechanical renaming in this block used a scanner that touches real code only and skips strings, comments, and regex literals (treating `${...` inside template literals as code). Its first version treated whole template literals as strings and regex literals as code, corrupting files twice (swallowed `${` marker, turned `r` in `/\r?\n/` into `result`) — both reverted and redone. This also explains the root cause of the similar incident in `relay/local.js` during B1.6.
- Caught and fixed 2 semantic bugs from mechanical renaming: the zero-pad helper in `fmtTime` was renamed to `targetPath`, and the comparator in `sort((tokenText, rightRow))`; plus 1 missed `...ctx.env` due to a scanner misclassification (caught by stale-name scan after `node --check`).
- Verification:
  - All 4 files load cleanly via `require`;
  - Targeted tests `linux-device`, `linux-attach`, `linux-tmux`, `cloudflared`, `attach`, `attach-local` (213 cases) all passed;
  - **Full `npm test`: 2731 tests / 2724 passed / 0 failed / 0 cancelled / 7 skipped**.
