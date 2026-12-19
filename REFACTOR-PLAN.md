# REFACTOR-PLAN

Blueprint for elevating Pi-Remote to S-grade engineering quality. **Read the entire repo first -> list issues -> split into blocks -> edit/test/commit block by block**.
Rules of engagement and logging format are in `REFACTOR-LOG.md` (baseline test results are recorded there).

- Pre-work baseline: `npm test` exit code 1, 2537 tests / 2467 passed / 12 failed / 51 cancelled / 7 skipped.
  Eight test files crashed completely because `ui/node_modules` was not installed, running zero cases.
- After baseline fixes: `npm test` exit code 0, 2702 tests / 2695 passed / 0 failed / 0 cancelled / 7 skipped.
  Fixes (executable bits, `unref()` timers, stale assertions) are recorded in `REFACTOR-LOG.md` and committed separately.
- Upstream v2.1.16 merged (`dea18c1`): `relay/rooms.js`, `relay/local.js`, and `relay/viewer.js` overlapped with
  B1.4 / B1.6 / B2.3 / B2.4 / B2.5, so upstream was merged first, leaving conflicts at only 3 call sites.
  Post-merge full suite: 2731 tests / 2724 passed / 0 failed / 0 cancelled.
- **Behavior-affecting changes must be tagged separately**: any change that alters observable timing, exit behavior, or error paths (e.g., removing `unref()` in B0.2) is marked with ⚠️ in `REFACTOR-LOG.md` and never mixed with pure renames/splits.

---

## 0. Repository Profile

| Area | Files | LOC | Role |
|---|---|---|---|
| `relay/` | 24 | 14,620 | Cloud relay service (`npm run relay` -> `relay/server.js`) |
| `extension/` | 1 | 11,025 | In-process pi extension (single-file deployment) |
| `deploy/` | 22 | 13,423 | Device-side attach window / install / release scripts |
| `ui/src/` | ~480 | 112,158 | Browser client (React + TS) |
| `test/` | 166 | 64,763 | Full regression suite |
| `DOC/` `readyUI/` `protocol/` | 20 | 3,875 | Design and protocol docs (source of truth: `protocol/v4.json`) |

Tech stack: `relay` and `deploy` are CommonJS (Node ≥ 22.18); `UI` is TS/React (Vite); tests use native Node
`node --test` importing `.ts` source files directly plus `jiti` to load the extension.

### Boundary Constraints (explicit upfront; every block below obeys these)

| Constraint | Source | Consequence |
|---|---|---|
| `extension/pi-remote-sync.ts` must remain a **single self-contained file** | `deploy/sync-extension.sh` / `.ps1` copy only this file; `test/linux-device.test.cjs`, `test/start-pi*.test.*`, and `test/deploy-scripts.test.js` assert single-file content equality | **Cannot be split**. Only renaming, dead-code removal, internal reordering, comments, and constant consolidation |
| File layout of `deploy/` and `deploy/docker/` is **frozen** | `KIT_FILES` in `test/linux-device.test.cjs` is an exact list; adding/deleting/renaming files turns tests red | **Cannot add new files**. Only in-file refactoring |
| Never hand-edit protocol constant copies | `protocol/sync.cjs` generates `relay/protocol.json` and the `PROTOCOL` block in the extension from `protocol/v4.json`; `test/protocol.test.js` verifies via `--check` | Protocol changes happen only in `protocol/v4.json` followed by `npm run sync:protocol`; untouched by this plan |
| Do not merge cross-process duplicate implementations | Extension / relay / attach / UI are four separate processes; `hashOf`, `remoteEchoMatches`, `keyFingerprint`, `normPath`, and `shrinkImagesDeep` must stay byte-for-byte consistent | Add "same-source" comments and parity tests only; do not extract a shared module |

---

## 1. Issue Inventory

### A. Size & Structure

| # | Issue | Location |
|---|---|---|
| A1 | 11,025-line single-file extension: `class Bridge` alone is ~6,600 lines, plus ~120 module-level functions | `extension/pi-remote-sync.ts` |
| A2 | 6,456-line attach CLI: 157 top-level functions + 2,000-line `AttachController` | `deploy/attach.cjs` |
| A3 | `useRelay()` single React hook: 5,400 lines, ~150 `useState`/`useRef` calls | `ui/src/relay/useRelay.ts` |
| A4 | `RoomStore` single class: 125 methods + 60 module-level helpers | `relay/store.js` (3,584 lines) |
| A5 | 2,394-line QR rendering / terminal drawing | `deploy/qrcode.js` |
| A6 | `startLocalServer` ~1,540 lines mixed with 90 `remember*` room-state functions | `relay/local.js` (2,264 lines) |
| A7 | `startViewerServer` ~1,730-line single function | `relay/viewer.js` (1,811 lines) |
| A8 | `Rooms` class mixed with 60 `sendCached*` / view-projection functions | `relay/rooms.js` (1,782 lines) |
| A9 | Transcript reducer, types, grouping, images, bash truncation, and tool rendering all in one file | `ui/src/relay/transcript.ts` (1,733 lines) |
| A10 | Batch of 600-1,000-line components under `ui/src/pi/**` (sidebar, containers, settings pages) | `PiSidebar.tsx`, `ComposerContainer.tsx`, `settings/**`, etc. |

### B. Dependency Structure

| # | Issue | Location |
|---|---|---|
| B1 | **Circular dependency**: `relay/index.js` top-level `require("./devices")`, `relay/devices.js` top-level `require("./index")`. Currently broken by a lazy inside-function `require("./devices")` in `index.js` (`pathUnderRoot`) | `relay/index.js:183`, `relay/devices.js:3` |
| B2 | `DOC/10-relay-backend.md` §1.1 explicitly states "dependencies point only upward in the table, no cycles", but the implementation drifted as store/local/viewer/rooms grew without splitting | — |

### C. Naming (violates Principle 2)

| # | Issue | Scale |
|---|---|---|
| C1 | Abbreviated/generic identifiers: `seq` `idx` `tmp` `val` `cfg` `msg` `opts` `args` `cb` `fn` `err` `res` `req` `ctx` `obj` `arr` `str` `num` `dir` | 209 declarations (extension 43, attach 38, store 15, rooms 7, server 6, local 6 ...) |
| C2 | Single-letter identifiers: `r` `s` `t` `p` `e` `b` ... | ~700 occurrences (extension 212, store 101, qrcode 89, attach 67, transcript 44 ...) |
| C3 | Synonyms for the same concept: `cfg` / `config` / `options` coexist; `dir` / `path` / `root` mixed | Repo-wide |

### D. Duplicate Implementations

| # | Issue | Location |
|---|---|---|
| D1 | `aDeviceRosterParts` clones device-status classification with a comment saying "matching `relay/devices.ts` `deviceAuthState`" | `ui/src/components/pi/shell/PiDevicePairing.tsx:10` |
| D2 | Two divergent TODO tool-name sets (`todoread`/`tasks` appear in only one) | `ui/src/pi/model/toolWeight.ts:15`, `ui/src/components/pi/conversation/tools.ts:14` |
| D3 | Two copies of `capStr`, three of `fsyncFile`, one standalone `numOr` | `relay/inbox.js`, `relay/schedule.js`, `relay/index.js`, `relay/prefs.js` |
| D4 | Multiple copies of "JSONL append + fsync + merge-by-id on read" inside relay | `relay/index.js`, `inbox.js`, `schedule.js`, `prefs.js` |

### E. Dead Code / Dead Exports

| # | Issue | Scale |
|---|---|---|
| E1 | Exported names with zero callers anywhere in the repo (including tests) | 39 items; see `REFACTOR-LOG.md` appendix (`store.js`: `deviceSegment`/`SEGMENT_MAX_BYTES`/`UNCLASSIFIED_SEG`; `rooms.js`: `encReasonOf`/`roomListCapKey`/`inboxViewFor`; `schedule.js`: 9 `SCHEDULE_*` constants ...) — **all are still used internally; only the export surface is dead** |
| E2 | Unused pure-alias exports | `extension/pi-remote-sync.ts:914` `encryptMessageBody = sealBody`, `:932` `decryptMessageBody = openBody` |
| E3 | `PROTOCOL` / `CLIENT_CAPS` etc. exported from `extension/pi-remote-sync.ts` are referenced by tests and are **not** dead code (false-positive hotspot; verify each before touching) | — |

### F. Inconsistent Error Handling

| # | Issue | Scale |
|---|---|---|
| F1 | Silent error-swallowing empty `catch {}` blocks | 331 occurrences (classify by "must swallow": add a brief reason for mandatory swallows, log or report the rest) |
| F2 | Heavy `: any` usage blurring type boundaries | 658 occurrences (concentrated in extension; converting everything is impractical — prioritize public export signatures) |
| F3 | Three coexisting error constructors: `RemoteError` + `remoteErrorCode`, `fileAccessError`, `sessionFileError` | `extension/pi-remote-sync.ts` |
| F4 | Separate wording/fallback paths for "corrupt key file" in `deploy/attach.cjs` and `extension/pi-remote-sync.ts` | — |

### G. Magic Constants

| # | Issue | Location |
|---|---|---|
| G1 | Fallback `120000` for `dialogAnswerTimeoutMs` hardcoded in extension even though the protocol already defines the key | `extension/pi-remote-sync.ts:5199` |
| G2 | Command timeout `120000` hardcoded in two places | `relay/commands.js:19,21` |
| G3 | Character/byte cap constants scattered without noting whether they originate from `limits` in `protocol/v4.json` | Repo-wide (`IMAGE_MAX_CHARS`, `PARTIAL_TAIL_CHARS`, `HEAVY_FIELD_CHARS` ...) |

### H. Known but **Left Untouched** (changing them would alter interface semantics; recorded only)

| # | Issue | Why unchanged |
|---|---|---|
| H1 | `deviceAuthState({auth:"key", paired:false})` displays "Unpaired" even though key devices are paired | `paired` contract is pinned in `relay/devices.js` comments as "has a valid device token"; changing relay output changes the protocol, changing UI alters display semantics. Recorded pending product decision |
| H2 | Single-file extension contract | See boundary constraints |
| H3 | `deploy/` file layout | See boundary constraints |

---

## 2. Block Plan

Ordering principle: **leaves before branches, low risk before high risk, independently verifiable first**. One commit per block; run full `npm test` before committing.

Legend: Risk = likelihood of breakage x regression surface; Verification = block-specific checks (full `npm test` runs on every block).

### Phase 0 - Baseline Fixes (complete; see REFACTOR-LOG.md)

| Block | Scope | Risk | Verification |
|---|---|---|---|
| B0.1 | Restore executable bits on `deploy/start-pi.sh`, `deploy/linux/push.sh`, and `deploy/deploy-relay.sh` | None | `deploy-scripts`, `start-pi-sh`, `linux-device` |
| B0.2 | Remove `unref()` from three correctness-critical timers | Low | `cloudflared`, `extension`, `extension-ask-select-local` |
| B0.3 | Update stale assertions in `linux-tmux` + tmux 3.4 probe handling | Low | `linux-tmux` 8 consecutive runs |

### Phase 1 - Concrete Naming (C1/C2/C3)

Pure mechanical renaming, file by file; full test suite after every block. **Start with the most-depended-upon leaf modules** so downstream blocks benefit.

| Block | Scope | Risk | Verification |
|---|---|---|---|
| B1.1 | ✅ `relay/util.js`, `relay/wire.js`, `relay/conn.js`, `relay/acktrack.js`, `relay/web.js`, `relay/notify.js`, `relay/purge.js`, `relay/sessionArchive.js` | Low | `conn-frames`, `conn-heartbeat`, `web-static`, `notify`, `relay-runtime-hardening` |
| B1.2 | ✅ `relay/config.js`, `relay/pairing.js`, `relay/devices.js`, `relay/index.js`, `relay/prefs.js` | Medium | `devices`, `index`, `preauth-local`, `prefs-sync`, `pair-qr-link`, `protocol` |
| B1.3 | ✅ `relay/commands.js`, `relay/inbox.js`, `relay/schedule.js`, `relay/usage.js` | Medium | `inbox*`, `schedule*`, `usage*`, `relay-waiting` |
| B1.4 | ✅ `relay/rooms.js` | Medium-High | `relay`, `relay-waiting`, `crypto-phase4-t1`, `attention*` |
| B1.5 | ✅ `relay/store.js` (101 single-letter sites, densest) | Medium-High | `store`, `store-*`, `crypto-stage3*`, `relay-image-budget` |
| B1.6 | ✅ `relay/local.js`, `relay/viewer.js`, `relay/server.js` | Medium-High | `relay`, `attach*`, `local-device`, `integration-v4` |
| B1.7 | ✅ `deploy/cloudflared.cjs`, `deploy/setup.cjs`, `deploy/session-library.cjs`, `deploy/linux/device.cjs` | Medium | `cloudflared`, `start-pi*`, `linux-*`, `deploy-scripts` |
| B1.8 | `deploy/attach.cjs` (105 sites) | Medium-High | `attach*`, `qrcode`, `deploy-scripts`, `linux-*` |
| B1.9 | `deploy/qrcode.js` (89 sites) | Medium | `qrcode`, `pair-qr-link` |
| B1.10 | `extension/pi-remote-sync.ts` (255 sites, densest) | High | `extension*`, `usage*`, `keyauth*`, `integration-v4`, `ui-*` |
| B1.11 | `ui/src/relay/*.ts` | Medium | `ui-sync`, `ui-*` |
| B1.12 | `ui/src/chat/**`, `ui/src/conversation/**`, `ui/src/shell/**` | Medium | `chapter5-*`, `conversation`, `shell`, `streaming-markdown` |
| B1.13 | `ui/src/pi/**`, `ui/src/components/**` | Medium | all `pi-*` |

> Renaming method: no `git mv` on whole files (identifiers only), dictionary-driven + compile/import checks.
> On the UI side, also run `tsc -b` in `ui` (step 1 of `ui/package.json`'s `build`) to confirm no misspelled references.

### Phase 2 - Large File Splits (A1-A10)

Only split areas **where new files are allowed**: `relay/` and `ui/src/`. `extension/` and `deploy/` are constrained against adding files and receive only Phase 3 internal cleanup.

| Block | Split | New modules | Risk | Verification |
|---|---|---|---|---|
| B2.1 | Break cycle: extract `normPath` / `underRoots` / `cwdAllowed` / `normalizePlatform` / `POSIX_PLATFORMS` into `relay/paths.js` (leaf, zero internal deps) | `relay/paths.js` | Medium | `devices`, `index`, `attach*`, `relay`; plus assertion that `index` no longer lazy-requires `devices` |
| B2.2 | Extract pure-function layer from `relay/store.js`: seq-range packing, record/envelope shapes, `hashOf`, `remoteEchoMatches`, `cleanCid`, `toolMeta*`, path-segment encoding, store constants | `relay/store/seqRanges.js`, `relay/store/recordShape.js`, `relay/store/constants.js`; `relay/store.js` keeps `RoomStore` and re-exports existing API | Medium-High | `store`, `store-*`, `crypto-stage3*`, `relay-image-budget` |
| B2.3 | Split `relay/local.js` into "room-state tracking" and "7001 channel wiring" | `relay/local/roomState.js` (90 `remember*`/`clean*`), `relay/local/server.js` (`startLocalServer`); `relay/local.js` re-exports only | Medium-High | `relay`, `local-device`, `integration-v4`, `attach*` |
| B2.4 | Split `relay/viewer.js` into auth / pairing / command routing / frame handlers | `relay/viewer/auth.js`, `relay/viewer/commands.js`, `relay/viewer/frames.js`, `relay/viewer/server.js` | High | `relay`, `viewer-*`, `crypto-*`, `usage-*`, `pi-pair-link` |
| B2.5 | Split `relay/rooms.js` into "resend cache senders" and "roster/inbox/schedule views" | `relay/rooms/resend.js`, `relay/rooms/views.js`, `relay/rooms/inboxSync.js`, `relay/rooms/scheduleDispatch.js` | Medium-High | `relay`, `relay-waiting`, `inbox*`, `schedule*`, `crypto-phase4-t1` |
| B2.6 | Split `ui/src/relay/transcript.ts` by responsibility | `transcript/types.ts`, `transcript/reducer.ts`, `transcript/grouping.ts`, `transcript/images.ts`, `transcript/bashTail.ts`, `transcript/toolDisplay.ts`; original file re-exports | Medium | `ui-sync`, `ui-perf-*`, `conversation`, `streaming-markdown`, `pi-*` |
| B2.7 | Split `ui/src/relay/devices.ts` and `viewerIdentity.ts` | `devices/roster.ts`, `devices/pairLink.ts`, `viewerIdentity/core.ts`, `viewerIdentity/backup.ts` | Medium | `ui-viewer-identity*`, `identity-backup-ui`, `pi-pair-link`, `ui-sync` |
| B2.8 | Extract sub-hooks from `ui/src/relay/useRelay.ts` (**highest risk, do last**) | `useRelay/connection.ts`, `useRelay/rooms.ts`, `useRelay/dialogs.ts`, `useRelay/roomCrypto.ts`, `useRelay/history.ts`, `useRelay/outbox.ts`, `useRelay/notices.ts`, `useRelay/index.ts` | High | `ui-sync`, `ui-*`, `pi-*`, `mobile`, `chapter5-*` |
| B2.9 | Large `ui/src/pi/**` components: move pure model/logic into sibling `model/` or `*.model.ts`, leaving rendering only in components | Per file | Medium | Corresponding `pi-*` tests |

> Split method: **move line-for-line with unchanged behavior** (same method used previously in DOC/10 §1.1). Original files remain and re-export all existing names so `require`/`import` paths stay unchanged; no cycles allowed among new modules (run a cycle detector after each split).

### Phase 3 - Design Corrections (D/E/F/G)

| Block | Scope | Risk | Verification |
|---|---|---|---|
| B3.1 | Consolidate D1/D2: reuse shared pure function in `aDeviceRosterParts`; merge the two TODO tool-name sets into one exported constant | Medium | `pi-fixtures`, `ui-sync`, `pi-ui-variants` |
| B3.2 | Consolidate D3/D4: extract `capStr`/`fsyncFile`/JSONL read-write helpers into `relay/jsonl.js`, shared by all four callers | Medium | `index`, `inbox`, `schedule`, `prefs-sync` |
| B3.3 | Remove dead exports from E1 (keep definitions still used internally; only remove from `module.exports`); remove the two E2 aliases | Low | Full suite (focus on `store`, `rooms`, `schedule`, `usage`, `config`) |
| B3.4 | G1/G2/G3: convert magic constants to named constants; annotate protocol-sourced ones with `PROTOCOL.limits.<key>` and product-decision ones with source comments | Low | Full suite |
| B3.5 | F1: triage 331 empty `catch` blocks — add a one-line justification for mandatory swallows (cleanup paths, best-effort notifications); log or count the rest | Medium | Full suite + manual diff review |
| B3.6 | F3: unify extension-side error constructors (`RemoteError` + code table); turn `fileAccessError`/`sessionFileError` into thin wrappers | Medium | `extension*`, `integration-v4` |
| B3.7 | Doc sync: update the module table in `DOC/10-relay-backend.md` §1.1 to match the post-split layout; leave the component table in `README` unchanged | None | `deploy-scripts` (scripts untouched) |

#### B3.3 Pre-work Gate (mandatory, Review Note #2)

Before deleting dead exports, run a **repo-wide re-search**, not just `relay/` + `test/`:

1. Corpus must cover `relay/`, `extension/`, `deploy/`, `ui/src/`, `ui/vendor/`, `test/`, `DOC/`, `readyUI/`, and `protocol/` (excluding `node_modules` / `.git` / `dist` / `.registry` / `public`).
2. Strip line and block comments before matching — prose like "matching `relay/devices.js` `deviceAuthState`" is not a reference, nor are prose mentions in `DOC/*.md` or `protocol/*.md`.
3. Inspect each hit individually to verify whether it is a **real reference** (`require`/`import`/destructuring); for same-named independent constants, document which distinct file each side writes (e.g., `USAGE_CACHE_VERSION` has its own local definition in the extension).
4. Record re-search findings in the `REFACTOR-LOG.md` appendix; **land the deletion as a standalone commit** for easy full revert.

Completed re-search results are in `REFACTOR-LOG.md` "Appendix: Re-search Record" — all 39 remain dead, list unchanged.

### Wrap-up

- Full `npm test` green + `npm run sync:protocol -- --check` green + `cd ui && npx tsc -b` green.
- Append a summary entry to `REFACTOR-LOG.md`: files touched, line-count delta, test count progression from 2537 -> ?.
- Local git commit only; do not push to remote.

---

## 3. Standard Verification per Block

1. **Full suite**: `npm test`, requiring `# fail 0` and `# cancelled 0` (7 platform skips allowed).
2. **Protocol copy consistency**: `npm run sync:protocol -- --check` (already covered by `test/protocol.test.js`; run directly for fast diagnosis).
3. **UI types**: `cd ui && npx tsc -b --noEmit` style type check (step 1 of `ui/package.json`'s `build` is `tsc -b`).
4. **Cycle detection**: run a `require` cycle scan across `relay/` on every split block (mandatory from B2.1 onward).
5. **Targeted**: run the relevant tests from the "Verification" column first, then the full suite.
6. **Rollback line**: if any block leaves the full suite red and cannot be fixed within 30 minutes, `git reset --hard` that block, record the finding in `REFACTOR-LOG.md`, and try another approach.

## 4. Explicit Non-Goals

- Do not change versions or dependencies in `package.json` / `ui/package.json` (`ui/node_modules` merely installs packages already locked, untracked).
- Do not change the file layout of `deploy/`, `deploy/docker/`, or `extension/`.
- Do not change protocol semantics, frame fields, command names/arguments, or error code tables.
- Do not push to remote.
- Do not change H1/H2/H3 (recorded as pending).
