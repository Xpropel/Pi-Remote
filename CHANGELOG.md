# Changelog

All notable changes to this project are documented here in reverse chronological order. Version numbers follow Semantic Versioning.

## 3.0.1 — 2027-01-01

### Upgrade to 3.0

- **Breaking change.** Personal clients and computers use [WebSocket protocol 5](protocol/relay-sync.md). Private teams use the separate [HTTP and WebSocket API v2](DOC/team-api.md). Back up the installation and update all components together. Older network clients cannot connect.
- **Personal access.** New browser and phone identities start with ordinary access. Review the named device and fingerprint before granting administrator rights. Removing those rights also withdraws unused pairing codes issued by that identity.
- **Private teams.** Each member signs in with an individual key. Administrators grant access per project. Opening a team database upgrades schema versions 1 through 4 to version 5 in one transaction. An ordinary upgrade preserves permissions. A [restore](DOC/90-private-team-mode.md#storage-and-recovery) rotates credentials and requires a fresh access review.
- **Team worker privacy.** Each Pi process confirms the bundled prompt extension is loaded before receiving a task. The prompt omits the computer’s working directory.
- **Recovery.** Personal backups restore into a separate directory. Restored scheduled messages wait for review. Local and SSH web updates check the viewer protocol before switching builds.
- **Large histories.** Session lists, search, viewer registrations and team activity load in pages. Large file previews keep a window of rendered lines while searching the full text.

### Other changes

- **Personal connections** — Endpoint probes survive fast disconnects. Speech settings and diagnostics follow the authenticated address. QR and setup checks share the relay’s effective network settings and report missing device pairing.
- **Mobile navigation and citations** — The phone honors the drawer preference. A file reference uses the paths available when its reply was written and offers a choice for ambiguous names.
- **Private teams** — Resume split connections and interrupted enrollment, replace a lost device while preserving history, paginate approvals, refresh permission changes, and retry session creation safely. Truncated replies and local clock changes now have explicit UI feedback.
- **Android packaging** — Release signing checks the certificate, application ID and version. Parallel builds support side-by-side migration. See [Android upgrades](DOC/android-signing.md).

- **Encryption state is visible** — The session title shows a lock when the conversation is encrypted and an open lock when it is not. Session info names the reason. README and settings copy now state that end-to-end encryption depends on device keys, relay support and content-key delivery.
- **Safer defaults for new setups** — `node deploy/setup.cjs --local` now listens on this computer only. `--lan` opens the viewer port, with remote bash and shell disabled unless `--allow-remote-exec` is also given. `relay/config.example.json` uses a loopback `viewerHost`. Existing `relay/config.json` files and relay runtime defaults are unchanged.
- **LAN warning** — `npm run personal -- --lan` keeps the current remote bash and shell settings and now warns when either is enabled.
- **Quality gates** — CI type-checks `extension/src`. The release workflow runs the full test suite before packaging. Dependabot checks npm packages and GitHub Actions weekly.
- **Dependencies** — Removed the unused `shadcn` package from the UI and updated Vite and transitive packages with published advisories.

## 2.5.3 — 2026-12-24

- **Speech-to-text key protection** — Stored and environment API keys are no longer sent to a changed `baseUrl`. Changing the URL of a provider that has a key requires a new key or `clearApiKey`. Environment keys only apply to built-in endpoints, upstream redirects are disabled and secrets are redacted from upstream errors. Reported by Ugur Celik (@ucsurf).
- **Security policy** — Added `SECURITY.md` with private vulnerability reporting.
- **Release automation** — Added a GitHub Actions workflow that builds release assets.

## 2.5.2 — 2026-12-23

- **Multiple relay endpoints (PR #6)** — The UI can race several relay addresses and fall back between them.
- **LAN policy** — Added `lanPolicy` (`off`, `pinned`, `private-subnet`), `allowLanLocal` and opt-in IPv6 LAN access through `allowIpv6Lan`.
- **Documentation** — Documented Tailscale mode, the server-side config templates and the 2.5.1 security options.

## 2.5.1 — 2026-12-23

- **Server-side configuration** — Added config templates for the personal relay and team service. Clients cannot override these settings.
- **Tailscale mode** — `deploymentMode: "tailscale"` keeps the listeners on loopback for use with `tailscale serve`.
- **Security headers** — Added a content security policy and common HTTP security headers.
- **Optional restrictions** — Operators can require admin authorization for host-changing commands and speech settings, and disable remote bash or shell at the relay.

## 2.5.0 — 2026-12-23

- **Private team mode** — Added a separate team service with per-member key login and scoped Pi projects.
- **Personal setup** — Added `npm run personal` for guided installation, network access and diagnostics.
- **Account isolation** — The relay enforces isolation between accounts.
- **Unloaded sessions (PR #4)** — Session history loads on demand.
- **Mobile** — iOS adopts the UIScene lifecycle. Android live updates, speech teardown and backup rules were hardened.
- **Relay restarts** — The relay records a short-lived message ID digest before forwarding, requests fresh session metadata after storage errors and protects each personal profile's timers and transcript directory. Shutdown reports unsaved changes. Retention yields between batches and preserves records with uncertain file status.
- **Message review** — Queues count a pending device copy once. A missing acknowledgement now prompts a review before a new send. Late receipts and actions in other tabs close obsolete retry controls.
- **Default interface language** — Pi-Remote and the deployment verification page open in English when no valid language preference is saved. Existing language choices are preserved.
- **Message delivery** — Reconnecting viewers can look up a pending write without submitting it again. Short-lived receipts reconcile sends after a restart. The offline queue handles reordered replies across tabs and retries receipt storage after temporary failures.
- **Scheduled messages** — Repeating the same creation request after a lost reply returns the original task. Recurring tasks pause while a run awaits delivery. The relay checks device identity and the current plaintext policy before forwarding.
- **Session changes** — Drafts, attachments and queued edits stay with their original target. Late replies from a previous session no longer replace a newer selection or redirect a stop request. Stopping Pi also settles pending queue items.
- **Recovery** — The relay preserves unreadable preferences, schedule and inbox files, reports unavailable data, and retries after storage recovers.

## 2.4.0 — 2026-12-19

- **Tablets and foldables** — Added layouts for tablet and foldable devices.
- **Automatic connection** — Running `pi` directly loads the saved configuration and starts the background connection. Set `PI_REMOTE_AUTO_ATTACH=0` to turn this off.
- **Hidden launch and retry** — Added hidden launch settings and live retry status. Removed the default 12-hour connection limit.
- **Mobile design** — Added an iOS glass theme, Android system bar sync and a new mobile home page.
- **English source language** — UI copy and documentation use English as the source, with Simplified Chinese as a catalog.
- **Windows** — Fixed file sync, truncation and extension-check problems.

## 2.3.0 — 2026-12-03

- **Cloud speech-to-text** — The relay offers one speech API with built-in and custom providers. API keys are stored with mode 0600 and audio stays in memory.
- **Model picker** — Redesigned the picker with context and thinking levels, and an inline edit panel.

## 2.2.2 — 2026-12-01

- **Devices page** — Split into Pi hosts and remote controllers, with a live list of online controllers and a QR share panel.

## 2.2.1 — 2026-12-01

- **Mobile apps** — Added Android and iOS apps with live updates, native file export and QR join, including scanning from the photo album.
- **Remote file viewer** — Files open through a five-minute in-memory relay cache.
- **Questions** — `ask_user` accepts custom text inline.
- **Window cleanup** — Idle shell windows on Windows and macOS close automatically, and background helper consoles stay hidden.

## 2.2.0 — 2026-11-30

- **Modular code** — Split the relay store, device launcher, extension and UI relay hook into smaller modules.
- **Model discovery** — The host can fetch provider model lists and import them in batches. API requests always leave from the host.
- **New session model** — The model and thinking level can be chosen before the first message.
- **Restart Pi** — Added restart support for Pi started in Windows console and macOS Terminal windows.
- **Encrypted shell** — Added an end-to-end encrypted interactive shell for encrypted sessions, and a touch key bar on mobile.
- **macOS and Android** — Added launchd install commands and the first Android shell with multi-server QR login.

## 2.1.29 — 2026-11-23

Repo-wide latent defect audit and consolidated fixes (security boundaries, storage integrity, E2E encryption loop, terminal & cross-platform, frontend & six-language i18n):

- **Entry-point security & cross-device boundary hardening** — Fixed unauthenticated `pair_request` + `pair` bypass on port 7001 (`handlePair` now rejects pending QR entries and promptly cleans up expired/abnormal connections); blocked cross-device `room_register` takeover of active rooms and fixed re-registration offline races; prohibited keyless token connections from replaying `adminSig` and added `adminTs` + `adminNonce` anti-replay checks; fixed static-server symlink escape and `normPath` `..` traversal.
- **Unified trust model (signed-in = local machine access)** — Remote bash (`!command`) and interactive PTY terminal are both enabled by default and can be explicitly disabled via `PI_REMOTE_ALLOW_BASH=0` or `PI_REMOTE_DISABLE_SHELL=1`.
- **Storage & history integrity** — Fixed `relay/store.js` sealing segments as `.0NaN.jsonl` after restart (history loss), async index `ReferenceError`, and corrupted `[0-9a-segmentFile]` regex; fixed retention `sweep()` to support grouped and segmented directories; fixed `deploy/session-library.cjs` hiding messages after renaming legacy flat sessions and ISO timestamp parsing.
- **End-to-end encryption closure** — Fixed extension failing to decrypt encrypted `message` frames, plaintext event leaks in encrypted rooms, duplicate `echoH` echoes in encrypted rooms, hash mismatches in `alignTail` with large-image budgets, and ACK rotation conflicts; added relay-side `enc: 1` and `cryptoPlaintextRooms` policy enforcement, per-connection `ackTracker` keys, and late-joiner `key_mismatch` warnings.
- **Interactive PTY terminal & device/deployment fixes** — Switched PTY proxy to non-blocking `master` + write buffer to resolve macOS large-paste deadlocks; added `shell_*` to `IMMEDIATE_COMMANDS` so long commands don't block it; cleaned up the full child process tree on close to prevent orphaned processes; added output `seq` deduplication; fixed `device.sh up` (macOS / Linux) always failing against remote relays without `--allow-remote`, missing Homebrew/nvm `PATH` in `darwin/device.sh`, `--` crash in `linux/device.cjs`, restart races and dead-pane remnants in `attach.cjs`, macOS cache loop and startup races in `cloudflared.cjs`, Docker two-stage build & secret isolation, and JSON lock parsing in `pre-upgrade-check.cjs`.
- **Frontend UX, six-language i18n & initial bundle size** — Fixed cross-room message leaks when switching rooms during lazy-session send, retry errors on failed bubbles, voice dictation failing to stop on room switch/send and missing recognition in four languages, `ProviderConfigModal` unconditionally setting `authHeader: true` (breaking `auth.json`), piling-up restart/upgrade pollers in Settings, Device Hub back-navigation state and keep-awake optimistic masking; fixed approval card titles and missing regex rules for `ja`/`ko`/`es`/`fr`; switched locale packs and Settings to on-demand dynamic imports, cutting entry bundle from 2.46 MB to a 4.8 KB bootstrap + 611 KB `PiApp`; included all 193 test files in `npm test` and fixed all 7 baseline failures plus `i18n.test.mjs` failures under non-English locales.

## 2.1.28 — 2026-11-22

- **Six interface languages & language switcher (English framework contributed by @siviae, PR #2)** — UI language can be switched on the login page and in Settings: Simplified Chinese / English / Japanese / Korean / Spanish / French, persisted in local preferences; defaults to browser language when unset. Implemented via build-time source-level translation (keyed by original Chinese strings, with a 2,583-entry catalog per language); Chinese mode returns strings verbatim with zero behavior change. Message bodies, code, device names, and raw server errors are never translated. Missing translations fall back to English first so languages do not mix. Local terminal option labels and block reasons for device-side approvals were also aligned to English without changing wire values.
- **i18n coverage guard in default test suite** — Added `test/i18n.test.mjs` to `npm test`: fails immediately when new UI copy lacks a translation in any language catalog.

## 2.1.27 — 2026-11-19

Merged a batch of updates completed locally on macOS:

- **macOS device tooling parity** — Added `deploy/darwin/` device kit (`device.cjs` / `device.sh` / `supervise-attach.sh`): connection windows run supervised inside tmux, enabling "Restart device" and "Update device components" on Mac devices (previously Linux-only); adapted Pi lookup paths and doctor hints for macOS (Homebrew prefix, `brew install tmux`).
- **Keep awake** — Added device-side keep-awake control (`caffeinate` on macOS, `systemd-inhibit` on Linux), inspectable and toggleable from the web UI; command routes directly to the device without requiring an open session.
- **Device Hub** — Added device overview screen to inspect device statuses and switch quickly.
- **Terminal pane** — Added terminal pane (`xterm.js`) to the conversation page with custom scrollbar.
- **Settings page expansion** — Settings, model providers, and MCP server configuration commands now execute directly against the device even with no open session; completed Pi update/restart flows and result feedback inside Settings; refined default model selection.
- **Lazy session loading & workspace actions** — Refined on-demand session loading and restore presentation; completed session fork / clone and workspace actions.
- **Voice input** — Added voice dictation to the composer.
- **Visual polish** — Refined squircle corners, tray and pane rails, usage page, and other details.

## 2.1.26 — 2026-11-14

Two UI cleanups:

- **Dropped device name from mobile session menu subtitle** — When opening the session action menu from the current device's list, the subtitle shows only "<folder> · N messages"; cross-device entry points such as Pending and Search keep the device name so it's clear which device owns the session (same rule for delete confirmation).
- **Removed dead "Device filter" preference** — Display options previously included a device filter that never actually affected any list (the sidebar always filtered by the selected device). Removed entirely; saved values from older versions are silently ignored without affecting other preferences.

## 2.1.25 — 2026-11-14

Fixed two result-display details in "Update device components" (found during post-v2.1.24 verification; the feature itself was unaffected):

- **Write full result line atomically** — Previously the device wrote the success status first and appended "Pi restarted with new extension" afterward; the UI stopped polling once the status settled, showing only the first half. The device now writes the complete result in one step after restarting Pi.
- **Reopening panel restores last result** — Previously, when a device had an active session, reopening "System operations" could not read back the last operation's result line; the panel now queries the device's operation state directly on open and merges it with diagnostics by freshness.

## 2.1.24 — 2026-11-14

Fixed two defects in v2.1.23 "Update device components" (caught in live post-release acceptance testing):

- **Merged file replacement instead of full directory swap** — Updates previously replaced all of `deploy/`, wiping files omitted from the release bundle on repo-installed devices (including `start-pi.sh`, required by attach to launch Pi, leaving Pi unable to start). Updates now overwrite/add only files present in the release bundle and keep all extra files untouched; rollback likewise restores by merging and removes files newly added by the update. Automatic backups remain unchanged.
- **Pi always restarts after component update** — Previously, standalone attach-window daemons did not restart Pi after updating components (leaving rooms offline until manual restart); the device now triggers the restart as soon as registration finishes regardless of launch mode.
- **Added `deploy/start-pi.sh` to Linux device bundle** — The Linux bundle previously lacked this required launch script (present in macOS / Windows bundles), preventing Linux release-bundle installs from starting Pi from the web UI; added in this release.

Upgrade note from v2.1.23: upgrading via "Update device components" in the web UI works, though the older updater still runs and trims `deploy/` to the release bundle file set (automatic backup is preserved under `~/.pi/agent/component-backup` for restoring extra files). Alternatively, manually download and extract this release's device bundle over your installation.

## 2.1.23 — 2026-11-14

Added "System operations" to Settings -> Devices: expand any device to view versions (Pi / Extension / Attach / Node / Platform) and run remote system operations.

- **Update Pi** — Automatically checks for new versions and updates to latest in one click (supports both default global npm and custom `--prefix` installs), then restarts Pi and verifies the version; non-npm installs note that in-app updates are unavailable.
- **Restart Pi** — Restarts Pi processes launched via Pi-Remote on this device and automatically returns to the previous session; if generating or awaiting answers, the confirmation dialog explains what will be interrupted.
- **Restart device** — Available when the device runs in daemon mode (via the new supervisor script on Linux); automatically reconnects after restart.
- **Update device components** — Downloads this platform's release bundle from GitHub, verifies SHA256, replaces extension and attach files (with backup and automatic rollback on failure), then restarts both device daemon and Pi to load the new components; also requires daemon mode.
- Operation state persists on the device: displays phase and elapsed time while running, and shows the final outcome even if you close and reopen the page; only one operation runs per device at a time.

## 2.1.22 — 2026-11-13

Three UI adjustments requested after daily use:

- **Removed device-name prefix from sidebar folders** — Inside a device view, folder groups show only the folder name and list only that device's folders (no mixing across devices); cross-device views such as global search and the command palette keep the device name for disambiguation.
- **Composer footer now shows This Mac / This PC / This Linux** — Shown by platform instead of specific device name, shifted right to align with where the composer pill's left corner arc meets its straight bottom edge.
- **Removed Auto from model menu** — Dropped the Auto row and "device default" caption; the model button displays the actual active model directly. The menu continues to list only configured models, with hover info cards and parameter panels unchanged.

## 2.1.21 — 2026-11-13

UI consolidation: kept only the Cursor style (light / dark / follow system themes unchanged):

- **Removed Claude and Codex UI skins** — Desktop and mobile web clients now keep only the Cursor style; removed the UI style picker from Settings -> Appearance while keeping theme and accent color options.
- **Automatic migration for existing users** — Browsers previously set to Claude or Codex open directly in Cursor style: the stored style setting is silently ignored with no error and no flash of the old background color on first paint; theme, accent color, and all other preferences remain intact (including when importing older settings backups).

Fixes in the same batch:

- **Stopped turns no longer misreported** — After stopping a generation mid-turn, web UI and push notifications no longer report it as "completed" or "errored": stopped state propagates end-to-end from the device extension through the relay and is included in snapshots replayed on reconnect; sidebar turn-completion records also log it as stopped.
- **Unified Windows path normalization** — Fixed duplicate entries caused by differing drive-letter case or slash direction between device and relay: registration, session manifests, and outbound lists all use canonical paths, normalizing mixed entries in existing indexes on read.
- **Live reporting of session name and pi version** — Renames on the device immediately reflect in the web roster (no longer shadowed by stale labels); deprecated `PI_REMOTE_LABEL` env var; session titles fall back in order: session name -> first message -> workspace name.

## 2.1.20 — 2026-11-09

Redesigned the model picker around a Cursor-style layout: configured models only, hover reveals Edit and an info card, clicking Edit opens parameters, plus an Auto (device default) row.

- **Unconfigured models hidden** — Previously the menu dumped over a thousand catalog models, mostly labeled "unconfigured", making usable ones hard to find. Now only models with configured credentials on this device appear, with unconfigured rows and the "N more unconfigured" footer removed; add models under Settings -> Models & Sessions.
- **Rows show model name only** — Dropped trailing context-window numbers from each row; the fixed rightmost column shows ✓ for the active model and switches to Edit on hover.
- **Hover displays a single info card** — Hovering a row floats a compact card to the right with context window, image input support, thinking support, and tiered pricing — strictly facts from the catalog (the catalog carries no descriptions, and none are invented). No parameters appear on hover, preventing accidental changes.
- **Click Edit to open parameter panel** — Replaces the info card with a "Thinking level" section (showing levels supported by that model rather than one global list) and, when a model name has multiple context tiers, a "Context" selector (only one such group exists in the pi catalog). Picking a level inside another model's panel switches model and level atomically; cards and panels flip left automatically when near the right edge.
- **Auto row = device default model** — Added an Auto toggle at the top: switches to the device's default pi model, dims the list, and displays Auto on the composer button. The bridge's model-list response now includes the default model and each model's supported thinking levels. Hidden for devices without default-model metadata.
- **Two-level sheet on mobile** — Tapping the model button opens a bottom sheet: level 1 shows persistent Edit on each row (✓ on current); tapping Edit opens that model's parameter page (facts + thinking levels), applying immediately on selection. Consistent across all three desktop skins (Standard / Claude / Codex).
- **Empty states** — When no models are configured on a device, displays "No models configured on this device yet" plus a button jumping to Settings -> Models; empty search shows "No matching models" while retaining the Auto row.

## 2.1.19 — 2026-11-09

Four fixes uncovered in live device testing: colliding pending-dialog IDs, broken relay shutdown/cleanup hooks, missing schedule creation in Claude shell, and plaintext rooms misclassified as encrypted.

- **Simultaneous dialogs on two devices no longer clobber each other** — Each device numbers dialogs independently from the start, yet the relay pending-answer ledger keyed globally by dialog number: identical numbers across devices overwrote each other, and closing the first dialog wiped the other device's still-open dialog from the web pending list (even though its terminal remained blocked). Ledger keys are now scoped by room ID, frontend derivation aligned, and a dual-room colliding-ID regression test added.
- **Restored relay startup tail: shutdown flush and expiry sweep** — An internal rename in 2.1.17 missed trailing references to the config variable in `main`, causing an `unhandledRejection` at the very end of startup every time; graceful shutdown flushing and daily expired-room sweeping had never run since. All four references are aligned: startup logs "startup complete" again, exit signals flush before quitting, and expiry sweeping runs daily.
- **Claude shell can create scheduled messages** — The Claude shell's queue popover previously lacked a schedule section and entry point (it wouldn't even open when the queue was empty), and busy-delivery mode showed only text pointing to a nonexistent setting. The popover now always includes a "Schedule" entry (view room schedules with 60-char preview + status line, cancel, create with the same form as Standard shell), and busy delivery is now a real live toggle (auto / steer into current turn / queue).
- **Plaintext rooms no longer misclassified as encrypted when no identity is enabled** — When a plaintext room contained a dialog with a sealed title, relay replay forwarded the sealed title verbatim to viewers that had not declared decryption support; the frontend misread that as "encrypted room body" and parked plaintext history indefinitely in the waiting-for-key queue (leaving an empty start screen). Replay now downgrades by connection capability, and the frontend marks encryption only on body envelopes — plaintext rooms show history immediately while encrypted-room gating stays intact.

## 2.1.18 — 2026-11-09

Batch of fixes from design review: idle-room reclamation, scheduled message text scoping, preference-sync flood control, unnamed-session disambiguation, and message terminal-state reconciliation.

- **Fixed false idle-room reclamation after relay restart** — Idle reclamation previously checked only in-memory room registrations: after a relay restart, recently active rooms on disk lacked in-memory timestamps and were prematurely indexed out (files stayed intact, forcing a rebuild on reopen). Reclamation now falls back to the room's last disk write time using the same 6-hour threshold as online rooms; prewarming into memory no longer counts as activity.
- **Scheduled message bodies no longer broadcast in room lists** — Full schedule bodies previously rode along in room-list broadcasts to every viewer. Lists now carry only a 60-character preview and a `hasText` flag; clients needing full text request it per item directly from the relay. Persistence and scheduled delivery still use full text. Added an explicit security-model note: schedule text is stored in plaintext in the relay schedule file (mode 0600) because the relay itself must send it at trigger time, accepted under the single-user self-hosted assumption.
- **Preference sync stops spinning and resists floods** — Resubmitting unchanged UI preferences previously bumped the version and broadcast to all viewers every time. Identical submissions now short-circuit without bumping, persisting, or broadcasting (still returning an aligned ack to the submitter). Added per-connection rate limiting at 5/s (burst 10), returning an explicit "too frequent" error rather than dropping silently.
- **Same-folder unnamed sessions are distinguishable** — Multiple unnamed live sessions in the same folder on the same device previously looked identical. Only when duplicates collide, creation time (`· HH:MM`) is appended, plus a short room code if collisions share the same minute; creation time is display-only and never affects reclamation or sorting. Saved sessions are unchanged.
- **Message delivery outcomes are no longer guesswork** — Live "delivered / injection failed" receipts previously went out only as transient broadcasts: missing one during reconnect or room switch left bubbles stuck on "Sending..." forever. The relay now keeps a 10-minute terminal-outcome ledger per room (max 200 entries) included in snapshots on reconnect/resubscribe so viewers settle bubbles cleanly; direct sends (bypassing outbox) join the same 10-minute confirmation sweep and explicitly fail with text preserved on timeout.
- **Three settings switches no longer falsely locked outside a room** — Remote answer / ask / approval switches previously locked whenever sync status was pending, even before entering any room. They now disable only while inside a room currently syncing; toggling outside a room stores local intent only and still follows the "push only when diverging from device truth" rule on entry.
- **Device-adopted switch values persisted on both stores** — When adopting switch truth reported by a device, viewers previously wrote only the legacy storage key, leaving variant settings pages reading stale values. Adopted values now write to the new preference store too through the unified state channel without fighting user toggles.
- **Closed two inherent protocol boundaries** — Confirm dialogs popping within the sub-second bridge-reconnect window still land in the local terminal, and dialogs already displayed locally are not hijacked by later-joining viewers: both reflect the established "device is owner" model and are documented as closed in the protocol spec rather than tracked as bugs.

## 2.1.17 — 2026-11-08

Internal code quality overhaul: concrete naming across relay and deploy scripts plus baseline fixes, and one bugfix for unanswerable web prompt cards (listed first).

- **Fixed web prompt cards being unanswerable in some rooms** — The three switches ("Answer confirm dialogs on web" / "Allow agent questions" / "Tool approval gate") were previously stored per room on the relay, so toggling in Settings affected only the addressed room: prompt cards in other rooms received no switch value and fell back to "Answer on computer". The three switches are now account-scoped: toggles fan out to all rooms, and newly registered device bridges automatically adopt current values. Re-verified on real hardware: prompts triggered in rooms never addressed by a toggle render as web-answerable and deliver answers back to the device.
- **Concrete naming refactor** — Replaced abbreviated identifiers like `cfg` and `idx` with self-describing words across all relay modules and deploy scripts. Verified file-by-file with normalized comparison (comments stripped, identifiers tokenized) confirming logical equivalence; full test suite matches pre-refactor baseline (2,731 tests: 2,724 passed, 0 failed, 7 skipped on US host).
- **Fixed premature timer unreferencing** — Three timers in the cloudflared script and device extension were previously `unref()`ed, allowing scheduled sync/keepalive work to be lost if the process exited along certain paths; now held normally with dependency comments.
- **Restored executable bits on three deploy scripts** — `deploy-relay.sh`, `linux/push.sh`, and `start-pi.sh` lacked executable mode in git, requiring manual `chmod` after clone; restored to match sibling scripts.
- **Fixed attach startup crashes** — Two trailing old variable names were missed during renaming in `attach.cjs`: one in child-process env construction (crashing immediately when starting attach with custom env vars) and one latent in the Windows cleanup branch. Fixed both; attach and `linux-tmux` suites returned green.
- **Aligned test with shipped contract** — Updated identity-key assertions in `linux-tmux` to match shipped device-identity behavior (stale test, not a product bug).
- Included the refactor plan and block-by-block log (`REFACTOR-PLAN.md` / `REFACTOR-LOG.md`) as audit records.

## 2.1.16 — 2026-11-05

Fixes after extreme-load acceptance testing (large-room rendering, streaming bursts, roster pressure, stored-session recovery paths):

- **No more misleading fake states without viewer identity** — Settings switches for approval gate / web answer / ask previously showed local preference values as if they were device state when no identity was set (even when the device had them off). Without identity, the switch group now explicitly reads "Enable identity first" with a direct link and never masquerades as device truth; encrypted-room notices always include the "Enable viewer identity" link rather than only when a dialog is pending. With identity enabled, existing rules hold: waiting state until device report arrives, then real device truth.
- **Sending to encrypted stored sessions no longer fails silently** — Opening a stored encrypted session without viewer identity and sending a message previously sat for the 75s generic timeout and wrongly reported "session not online yet" because nothing handled relay subscription rejections. Rejection now fails immediately with the real cause (this session is encrypted; enable viewer identity and resend). With identity enabled, the claim flow is unchanged (message persisted, session resumes).
- **Saved session rows are now distinguishable** — Saved session rows previously showed only workspace name and relative time, making a dozen rows from the same folder indistinguishable. Titles now share the live-row fallback chain (session name -> first message -> workspace name); rows older than 1 hour show date and hour:minute, with full timestamps in hover tooltips, long-press cards, and aria labels; default skin and mobile groups gain "More N / Collapse" toggles instead of truncating at 5 rows.
- **Relay room registry stops growing unboundedly** — Every attach re-registration left behind stale empty shells for the same device/folder (nearly ten overnight). Re-registration now reaps stale shells, along with long-offline empty shells having no transcript, pending dialogs, schedules, or online viewers; rooms with transcripts, schedules, or active conversations are always preserved (three consecutive restarts held room count flat).
- **Seal-key health is now visible** — Unusable seal keys previously produced no alert surface beyond per-entry failure logs (leaving silent empty dialogs). The extension now validates keys individually on load: bad keys report once at startup and appear in device diagnostics (`get_host_diag` `seal` section: key state, invalid-entry metadata, failure count, last error) until fixed. Failure semantics remain unchanged (never sends plaintext; rejects undecryptable replies).
- **Added touch long-press to mobile drawer** — Drawer session rows previously supported only right-click and Shift+F10 to open action cards, leaving touch users unable to pin/archive. Drawer rows now support touch/pen long-press (480ms, cancelled on >10px movement to avoid scroll conflicts), matching list mode.

Live re-verification (US testbed, V1-V8 all passed): no-identity Settings and room guidance, claim flow with/without identity (fails clearly in <8s without identity; persists with identity), 20 distinct saved session rows with full timestamps, flat room count across 3 attach restarts, healthy seal diagnostics with real dialog body text, real touch long-press on drawer, 791 saved session rows rendered scrolling to top without blank gaps, full approval regression. Full suite: 2,731 tests; only pre-existing sandbox-environment items and full-load timing flakes failed (related test files passed standalone).

## 2.1.15 — 2026-11-05

Reliability fixes after deep real-world testing (multi-device long conversations, offline/reconnect, keyless encrypted-room viewing, multiple viewers on one device):

- **Terminal typing no longer swallowed during pending dialogs** — The prompt selector previously grabbed the keyboard exclusively: typing at the computer was silently dropped, and Enter immediately submitted the highlighted first option. Pending dialogs now use a safe selector: typing enters a visible input line, submission requires explicit selection, and multi-line paste never triggers early submission; remote web answering is unchanged.
- **Pop-up cards no longer yank the web UI into other rooms** — Any room opening a prompt/approval bumped relay activity time, causing web reconnects to jump into that room and interrupt active drafting. Login landing now pins to the first online room in roster order.
- **Full-text search wired into every UI** — The search pipeline existed, yet Claude and Codex sidebar search overlays were unwired; all three skins and mobile now search message bodies (local plaintext readable on the selected device only, labeled by device). Encrypted rooms explicitly state they are encrypted instead of claiming "extension version unsupported".
- **Clear escape hatch for keyless encrypted rooms** — Without viewer identity, the in-room banner shows an "Enable viewer identity" link whenever a dialog is pending, jumping straight to Settings; mobile Settings adds the full viewer-identity section matching desktop (enable, backup export/import, authorized viewer roster and revoke), so new phones are no longer locked out of encrypted sessions.
- **No more cross-device shadow rows** — When two devices reported the same session, opening the wrong row yielded an empty shadow view and risked routing messages to the wrong device. Ownership now resolves by session file path, showing the session only under the owning device.
- **Honest send states** — Message bubbles previously advanced only when pi echoed consumption, showing fake "Sending..." while pi was busy. Status now tracks device acknowledgments: queued receipt displays "Reached device · waiting for pi", settling separately on delivery or failure; resent offline-queued messages await true delivery receipts (10-minute cap, explicit failure preserving text). Sending in a keyless encrypted room reaches the same terminal state instead of spinning forever.
- **Attach restarts no longer spawn duplicate pi instances** — On restart, attach now adopts still-running pi processes (dual-signal tmux pane check) rather than spawning an extra empty pi; active-session counts include adopted live sessions.
- **Saved-session selection survives skin switch / reload** — Saved sessions opened from the list (including unsent drafts) were previously lost on skin change or refresh; selection is now persisted and restored on reload, cleared on logout.
- **Devices own approval gate and ask switches** — Fixed late-joining viewers flipping device switches via local preferences: device reports are authoritative, connecting sends zero mutations, and Settings shows waiting state until a report arrives. Device truth frames resend proactively after extension registration and can be requested by the relay when uncached. Unsettled approval notices distinguish causes: only explicit rejection says "User rejected tool call"; timeouts and cancellations use distinct wording.

## 2.1.14 — 2026-11-04

Frame-by-frame UI audit against real accumulated data (long sessions, multi-device archives, multi-week history):

- **No more twin rows in session lists** — Running sessions previously appeared both as live rows and as their own archived rows (frozen at older counts and times). Merge logic now pairs live rooms with device index entries via the session ID embedded in the file path (exact, unique match only); Claude sidebar shares the same merge helper as other skins. Offline index entries remain standalone.
- **Titles never leak raw IDs** — When titles failed to decrypt, Claude skin and mobile previously fell back to truncated session IDs (like `01a19c2d-9f44...`); all three skins and the mobile top bar now share the fallback chain: session name -> first message -> workspace name.
- **No wall of "Cannot decrypt" while waiting for room key** — When a new viewer opened an encrypted room before the content-key grant arrived, frames were settled as keyless errors and cached as error cards without retrying once the key landed. Frames are now staged per room while grants are in flight and decrypted in order once the key arrives; missing keys say "This message is encrypted and this device lacks its content key", reserving "Corrupt ciphertext" for genuine decryption failures with a key present. Opening a keyless room re-triggers a content-key request.
- **Single lock notice** — Encrypted-room lock notices previously appeared simultaneously as floating cards and inline rows, covering the first transcript line or room title. Removed duplicate stacked alerts, keeping one inline notice in the transcript area across all three skins.
- **"Reduce motion" wired to the entire app** — Previously stilled only the Settings page; now OR'd with system preference across the whole app (master CSS switch plus JS animation gates, immediate effect with no reload), including the two smooth-scroll jumps on Devices.
- **Unified motion language** — Added shared app-wide motion tokens (160ms enter, 120ms exit, unified easing): added enter animations for desktop/Claude menus and dialogs, fade-out exit on menu close, slide-out exit on mobile bottom sheets, and bidirectional slide on mobile drawers. Three toggle thumbs moved from layout properties to transforms (same position, zero per-frame layout thrash), as did the Codex dictation waveform; both Claude spinners unified to 0.8s; Codex history no longer fades in wholesale on room switch/pagination (fade reserved for live arrivals).

## 2.1.13 — 2026-11-03

UI polish after full live-device audit (3 skins x desktop/mobile, all Settings pages, live prompt and approval cards):

- **Distinct approval cards with full command visibility** — Tool approval cards no longer resemble ordinary questions: header uses shield icon + "Approval required", with a "Tool approval" badge in Claude skin; approved commands display wrapped in a monospace block scrolling internally when long. Bridge framing updated to send full command text (up to 500 chars) rather than only the first line.
- **Session-list deduplication** — When live room and device manifest IDs differed (e.g., bridge falling back to file path), lists now merge matching rows by file and active flag (preferring the live row) instead of displaying confusing duplicates.
- **Named pending entries** — Completed-unread and errored entries previously always displayed "Session"; they now resolve session titles via the same rule as awaiting entries (room title -> manifest title -> device name fallback).
- **Reduced noise on Models page** — Removed repeated "Bridge required" badges on each model row (kept only on provider headers) and removed the "N more unconfigured models" footer from the in-session model picker.
- **Quieter Claude right sidebar** — Unwired capabilities (artifacts, connected extensions) now show a muted "Not connected" line instead of internal notes and doc anchors.
- **Codex sidebar footer no longer clips text** — Removed a redundant scope note duplicating the mode hint and summary line, keeping the final line fully visible.
- **Consistency tweaks** — Unified Settings radio selected state to dot + brighter text; replaced leftover English "Add content" in Claude composer with localized copy.

Added one-command Docker deployment for the relay (deployment option only; no runtime behavior changes):

- **One-command Docker Compose startup** — Added `deploy/docker/`: Dockerfile (`node:22-bookworm-slim`, production dependencies only, non-root user, containing only the relay and prebuilt web assets), `docker-compose.yml` (data stored in a named volume, `restart: unless-stopped`, `/healthz` health check; port 7001 published to host loopback only by default), and `.env.example` (tokens injected via `.env`; compose refuses to start when required tokens are missing). See `deploy/docker/README.md`, indexed in Section 3.1 of the ops manual.
- **Read-only pre-upgrade self-check** — Added `deploy/docker/pre-upgrade-check.cjs`: before swapping images during an upgrade, verifies account index and room files are readable, JSONL index lines parse cleanly, and directories are writable. Read-only (modifies nothing); exits 1 so upgrades stop when failing. Individual corrupt lines emit warnings only, matching the relay's skip-bad-line load behavior.

## 2.1.12 — 2026-11-02

Per-session storage cap handling: cap value and hit semantics unchanged, adding configurability, early warning, and user visibility (based on measurements showing existing rooms nowhere near any limit; 8MB segment seal threshold and 256MB cap remain unchanged).

- **Configurable cap** — Added `persistMaxRoomBytes` (`relay/config.json`, default 256MB; invalid values fall back to default with a log warning; `0` = unlimited). Effective only when `persistTranscripts` is enabled.
- **80% warning** — Logs once when a session first reaches 80% of the cap and flags the room list; persistence continues uninterrupted.
- **User-visible cap state** — Once a session stops persisting at cap, room list and snapshots carry dedicated flags (persistence halted + dropped-record count), and the web UI shows a specific notice explaining that new messages are no longer saved to the relay while live chat continues and saved history remains readable, distinct from other truncation causes.
- **Unchanged semantics** — At cap, whole batches are refused with no partial writes, no deletion of older data, and no automatic rotation; live chat continues and saved history remains readable across restarts.

## 2.1.11 — 2026-11-02

Encryption completion: interactive-text encryption (Crypto Phase 4 slice (b+)). Encrypted rooms previously protected only message bodies, leaving dialog text (questions, tool approvals, extension dialogs, extension notices) in plaintext over the relay; this release moves those into E2E encryption too.

- **Dialog text encrypted end-to-end** — In encrypted rooms, titles, options, descriptions, and defaults of prompt / approval / extension dialogs are sealed on the device before sending; relay transports ciphertext only. Pending lists and inbox titles store ciphertext only, decrypted in the browser with the account content key. Extension notice bodies use the same path.
- **Replies encrypted too** — Web replies (selected options, free text, rejection reasons) are encrypted in the browser and decrypted on the device before reaching pi; sealed questions accept only encrypted replies, plaintext questions accept only plaintext replies; mismatches are rejected.
- **Seal-first, never downgrade on failure** — When a frame carries encrypted fields, plaintext siblings on the same frame are dropped so corrupted envelopes never fall back to plaintext; if encryption fails on the device, a structure-only card without text is sent instead of plaintext.
- **Degraded cards for keyless viewers** — Viewers lacking the content key or capability see a read-only degraded card (encrypted, waiting for key) with neither garbage ciphertext nor question text.
- **Unchanged compatibility** — Plaintext rooms, old devices, and old relays behave byte-for-byte identically; in mixed setups, old viewers see degraded cards for dialogs in encrypted rooms (body reading unaffected).
- Note: scheduled message bodies remain plaintext in the relay schedule table (metadata tier, evaluated separately later); extension status text is out of scope for this release.

Accepted in live deployment: real question in an encrypted room yielded zero plaintext hits for question/option text in relay data and logs; inbox stored ciphertext title only; keyed web client decrypted and answered normally.

## 2.1.10 — 2026-10-31

Consolidated fixes for 8 issues found in the full-UI layout audit (2026-10-31), each re-verified on live deployment:

- **Restored styling for "Recent sessions" on Claude new-session page** — CSS rules had never been added, collapsing sessions into unstyled plain text; styled as a card grid matching suggestion cards (single-line name, truncated path).
- **Removed duplicate hero header on Claude new-session page** — Stacked two greeting sections vertically (left-aligned greeting + centered starter); merged into one centered greeting line (greeting + current device) with a single starter section below.
- **Codex environment card labels no longer break mid-word** — Narrow cards wrapped labels like "Current device" mid-word; labels now stay intact with overflowing values dropping cleanly to the next right-aligned line; progress ring given breathing room from the right edge.
- **Mobile session rows no longer reveal swipe actions at rest** — Translucent glass row surfaces let underlying "Pin / Archive" labels bleed through timestamps; action layer now stays completely hidden at rest and appears only once swiping begins (gestures and thresholds unchanged).
- **Claude preview opening no longer clips the first line** — Listed session previews forced scroll-to-bottom, cutting off the first prompt line; previews now open at the top, resuming bottom-follow once the first sent message loads transcript content.
- **Identity card dot separator no longer orphans at line end** — Trailing `·` after content-key fingerprint could wrap alone; separator now groups with backup status.
- **Encrypted-room notice no longer sticks across pages** — "Cannot read" notice scoped to the room and clears on leaving the conversation view (new session / Settings / Inbox), including late notices from background restores; manual dismiss and global notices (e.g., ACK received) unchanged.
- **Localized leftover English labels in Codex UI** — Top bar Open / Commit and reply actions Good / Bad / Fork localized, along with commit-dialog and PR-creation prompts.

## 2.1.9 — 2026-10-31

### Fix

- **Claude composer toolbar floated above card bottom**: A permanently rendered status row at the bottom of the composer card stayed empty at 16px height plus gap, pushing the model-picker row upward and leaving a ~22px blank band. The status row now renders only when non-empty (awaiting auth / sending / suggestion ack / busy spinner), keeping the toolbar flush at idle (~30px down to 9px matching padding).

## 2.1.8 — 2026-10-30

Focused on three areas: resolving full-test acceptance follow-ups, laying Crypto Phase 4 foundations (rotation safety gates, dual-key storage, honest plaintext-cause labels, productized key-mode upgrade for older devices), and aligning all toggle visuals with final design.

### Fixes

- **Clicking old session rows threw errors**: Clicking certain manifest-only legacy sessions threw a `TypeError` (room still opened, leaving console errors). Claude sidebar passed bare session IDs to an entry expecting full row objects, and selection checks misbehaved on null values. Unified on the shared row-opening path: stale entries cleanly show the existing "Device offline" notice without throwing.
- **Relay deployed from macOS failed to start**: `deploy-relay.sh` previously stripped only group/other write bits, uploading mode-600 files from macOS that the service account could not read, causing crash loops. Deploy script now normalizes permissions before restart (dirs 755, scripts 755, regular files 644, skipping `node_modules`), failing loudly and rolling back on error; `deploy/linux/push.sh` applies the same normalization during packaging.
- **Inconsistent toggle ON colors**: Five toggle implementations filled ON state with the accent color contrary to final design. Unified to neutral styling: near-black on light theme, warm white on dark theme (matching body text).

### Settings

- **Moved Q&A trio of switches into Settings**: "Allow agent to ask me questions", "Answer computer confirm dialogs on web", and "Tool execution approval gate" (with level radios) moved from the composer popover into Settings -> General -> Conversation, sharing the same store so both stay synchronized; defaults unchanged (ask on, web-answer off, approval gate off).

### Encryption - Phase 4 Foundations

- **Rotation safety gates (prevent history loss)**: Two gates laid ahead of content-key rotation. Device side: if an encrypted room's key wrap exists with provenance but fails to open, the extension enters an explicit key-expired state, halts sending body plaintext for that room, and requests the key from holders — never overwriting the old wrap with a freshly minted key (which previously risked locking old history forever). Relay side: once a room records an account-key fingerprint, claims attempting to swap in a different key are rejected (legitimate legacy migration unaffected).
- **Dual-key transition storage**: Both device key files and viewer identity storage gain a "previous key" slot: unwraps pick between current and previous keys by fingerprint; replacing a key demotes the old key into the previous slot instead of discarding it; rotation-marked grants switch only when naming the expected replacement matching the locally held key. Full rotation ceremony (initiate, re-wrap, wizard UI) ships in a later release; this version guarantees neither upgrade order loses keys.
- **Honest labeling of unencrypted sessions**: Sidebars no longer label every unencrypted session "Unencrypted (legacy device)". Relay derives and sends the reason from known facts: device keys not enabled / waiting for content key (pending migration) / device offline (absent from roster or offline >30 days, configurable); unclassifiable cases fall back to the old label. Settings -> Devices adds an "Unencrypted sessions" list grouped by cause with action links (upgrade device / view migration backlog / handle as orphan).
- **Productized key-mode upgrade for older devices**: `attach --doctor` adds an auth-posture section (how the relay recognizes this device: key / token / legacy auth; whether residual tokens are revoked; eligibility for one-command upgrade, with next steps). New command `attach --upgrade-to-key <code>` presents the old device token to register identity keys, revoke the token, and run a live self-check in one pass; relays too old abort cleanly with "upgrade incomplete" (keeping the new token on disk so the device stays online). Tokenless (shared-token-only) installs are rejected clearly and directed to standard `--pair` — validated live on a token-only device (same device ID, key registered, token disabled, doctor switched to key auth).

## 2.1.7 — 2026-10-30

Consolidated fixes after full real-user testing of 2.1.6 (all skins x light/dark, every Settings page, real device end-to-end); no new feature surface.

### Fixes: Device Startup & Config Propagation

- **`--env`-launched devices failed silently**: When attach started with `--env <file>`, config inside that file was not forwarded to spawned pi sessions — attach connected fine, while sessions lacked relay config, the extension stayed silent with no logs, and the device looked "fake online". Unified child-process environment resolution: `--env` config and attach file paths pass into every spawn path; divergent resolution fails attach startup immediately instead of creating dead devices. Added real tmux E2E regression (deliberately planting a different device's config as root config to confirm sessions see only `--env`).
- **Silent bridge death when multiple devices share one HOME**: When the attach file path lived only in attach's own env, the session extension read another device's window file and refused to connect while the UI kept showing "Online". Beyond fixing propagation, the relay now separates "remote window online" from "bridge connected": devices without a live bridge display a degraded state (amber dot + "Remote window online only").

### Fixes: Sessions & Queues

- **New session misrouted into existing session**: Clicking "New session" in a workspace with an active session sometimes silently routed the prompt into the existing session (create-vs-check race fixed across all three skins); folder picker no longer defaults to deleted workspaces (excluded only when the device explicitly confirms absence; offline/no-permission never prunes them).
- **Queued bubbles lacked action controls**: Clicking/hovering/right-clicking queued message bubbles did nothing — all controls hid inside the count pill. Bubbles now expose "Send now / Edit / Cancel" (Send now / Cancel in Claude and Codex skins), sharing the composer's send lock to prevent double sends.

### Fixes: Settings & Usage

- **Switching UI style bounced back to General tab**: Settings now remembers the active tab across style/theme switches.
- **Delivery mode displayed blank**: With no explicit device value, both delivery-mode radio groups appeared unchecked; they now display pi's effective default (display-only, persisted only after explicit user selection).
- **Flat cluttered default-model dropdown**: Hundreds of flat models with near-duplicate names made selecting unconfigured models too easy; now grouped by provider with unconfigured providers clearly labeled, while still retaining saved models absent from the catalog.
- **Removed cost figures from usage views**: Session usage dialog and session info card dropped cost amounts (matching product-wide rule); dialog renamed "Usage" and replaced cost with cache-hit ratio.

### Fixes: Devices, Identity & Narrow Screens

- **Roster falsely reported disconnected right after enabling identity**: Fetching the authorized-viewer roster within the same session after enabling identity repeatedly reported "Not connected to relay" (fresh launch worked); reads now wait for identity reconnect to settle and report real failure reasons.
- **Content-key delivery depended on luck**: Content-key requests now resend whenever the online paired-device set changes and retry periodically while waiting; Devices page refreshes live with identity state; wording switched from "just wait connected" to honest guidance (delivery timing varies; suggests returning to a room and verifying a key-holding device is online).
- **No actions in "Ready" identity state**: "Re-register / Forget local identity" previously appeared only while unregistered or waiting; now available in Ready too (forget keeps the irreversible warning confirmation).
- **390px notice card blocked back button**: On narrow screens, the encrypted-room notice overlapped the back button and swallowed taps; returned to normal document flow.

### Ask User (`ask_user`) Enabled by Default

- Prompt tool switched to **on by default**: device gate defaults open (`PI_REMOTE_ASK_USER=0` disables it) and UI preference defaults align — previously the UI overwrote the device default on every room entry; explicit user disable still works. Tool approval gate remains unchanged (default off, fail-closed).
- **Added Pending entry to all three skins**: Claude and Codex skins previously lacked the Pending sidebar entry (only Cursor had it); all three now show counted Pending entries and pages with normal in-room answering.
- **Usage note (honest)**: Answering question cards on the web still requires turning on "Answer computer confirm dialogs on web" in session settings — intentional caution: while off, questions answer at the computer and the web displays read-only cards counted under Pending without hijacking local input.

### Tests

- Full suite 2,460 tests: 2,447 passed, 9 skipped, 4 pre-existing sandbox-environment failures (real tmux tests, 2 fewer than 2.1.6 baseline — both attach-doctor items turned green via the config-propagation fix). Added/updated regressions for attach env propagation E2E, bridge online status, ask default alignment, new-session race & folder existence, queued-bubble actions, and ready-state identity controls.
- Pre-release live acceptance (mandatory gate): deployed all three components + real pi session on US testbed with screenshots covering encrypted-room full decryption for keyed viewer, explicit unreadable notice with unblocked nav on narrow screen for unkeyed viewer, identity enable -> roster -> ready controls, ask card from read-only to web-answerable continuation, queued-bubble hover actions, style-switch tab persistence, and cost-free usage views.

## 2.1.6 — 2026-10-29

### New Feature: Body Encryption (Crypto Stage 3, Tier b)

Conversation bodies are end-to-end encrypted starting with this release: the relay stores ciphertext only, and decryption runs solely on devices and viewers.

- **Body envelopes**: Message bodies are sealed with a per-room content key (RCK, AES-256-GCM) before leaving the device; RCK itself is wrapped with the account content key (ACK) and stored in room metadata. The relay persists only envelopes (ciphertext + integrity anchors) and cannot read body text. Images shrink to budget before encryption (per-image and batch caps, replacing oversized images with placeholders recording original byte size). Session-list previews and `session_archive` likewise moved to ACK-level envelopes.
- **New rooms encrypted by default; legacy rooms auto-migrate**: New sessions created on key-holding devices encrypt by default; existing plaintext sessions migrate when that device's pi next connects — a new ciphertext generation is persisted and verified (count and anchor alignment) before the relay removes the plaintext generation, preventing data loss on mid-migration failure. Rooms whose key-holding device is gone remain plaintext and are clearly labeled "Unencrypted (legacy device)".
- **Version gate & honest status**: Old viewers lacking body-encryption support are explicitly rejected (`crypto_required`) when opening encrypted rooms — never receiving snapshots or garbled ciphertext. Relay-side body search is impossible on encrypted rooms, so the UI explicitly says "This room is encrypted and cannot be searched on the relay". Key anomalies (waiting / mismatch / decrypt failure) display honestly; single undecryptable messages show inline placeholders rather than blanking the entire room.
- **Plaintext surface of Tier b (honest disclosure)**: This stage encrypts message bodies only. Session metadata (titles, timestamps, device and session manifests) and dialog text (`dialog` / `ext_notify`) still pass through and persist on the relay in plaintext — an explicit staged tradeoff, not an oversight. Users sensitive to metadata exposure should await later stages.

### Fixes: Real-path Defects in Key Mode & Content-Key Flow

These defects existed during 2.1.3-2.1.5: unit and integration tests were green, yet live usage paths were unreliable. Each was fixed and re-accepted against real deployments (real pi session + full browser walkthrough + live plaintext-room migration).

- **Three failures on key-mode devices**: attach's credential gate rejected devices with "key only, no device token" (key devices intentionally have no token); the extension's startup gate silently skipped starting key-mode installs with zero logs; during the key-auth challenge-response window, business frames sent before `auth_result` killed and locked the connection — live mirroring had never succeeded. All three fixed; relay now parks/drops business frames while challenge verification is pending (defense in depth).
- **Viewer identity onboarding dead-ends**: Registering without a stored admin token was rejected by the relay while the UI claimed success; stuck states lacked re-register/forget controls; reading the authorized-viewer roster always timed out; enabling identity failed to switch the active connection to key auth or start content-key delivery. All fixed; registration now trusts only real relay acknowledgments.
- **Admin signatures broken by transport fields**: `adminSig` canonical digests failed to exclude transport-added correlation IDs, breaking signature verification for every signed admin frame (roster reads, viewer revokes, etc.), while signed frames could not fall back to token auth. Unified exclusion sets on both sides with regression tests.
- **Encrypted rooms opened undecryptable**: Once the roster pre-marked a room encrypted, gating logic skipped recording room-key wraps carried in snapshots, preventing even keyed viewers from decrypting any messages and emitting no status hint. Snapshot key metadata now records unconditionally, covered by behavioral regression tests.
- **Web echo entries failed to decrypt**: Echo records for web-sent messages stored prompt plaintext rather than a JSON message object inside the envelope; JSON-only snapshot decryption always failed and rendered placeholders. Consumers now restore echo shapes as standard user messages.
- **Two content-key delivery failures**: Browser-constructed grant frames did not match the relay's sanitizer shape, rejecting all browser-originated grants (device-built flat frames worked); delivery routing targeted only the first connection for a fingerprint, silently dropping grants whenever the device's attach connection came up first. Unified grant frames to flat canonical shape and routed to all live connections matching the target fingerprint (delivery is idempotent).

### Tests

- Full suite 2,450 tests: 2,435 passed, 9 skipped, 6 pre-existing sandbox-environment failures (identical names and count to v2.1.5 baseline). Added regressions for key-auth startup races (with token control), unregistered identity state & roster channel, `adminSig` surviving transport IDs, snapshot key capture on roster-premarked rooms, echo-envelope decryption, grant frames passing real relay sanitization, and multi-connection same-fingerprint delivery.
- Pre-release live acceptance (mandatory gate from this release onward): clean independent deployment producing an encrypted room from a real pi session; fresh browser identity completing registration -> grant -> decryption with screenshot verification and full-text relay disk grep confirming zero plaintext; plus a real plaintext room from the prior release verified to migrate to envelopes matching offline decryption of the original text.

## 2.1.5 — 2026-10-29

### New Feature: Viewer Identity (Crypto Stage 2)

Browser viewers can now hold identity keys and sign in with signatures instead of tokens; account content keys (ACK) begin flowing between devices and viewers. **Note: this stage covers identity and content-key distribution only — conversation bodies still transit and persist on the relay in plaintext until the next stage.**

- **Viewer identity keys**: Settings -> Devices adds "Viewer identity" and "Authorized viewers". Enabling generates signing and key-agreement keys whose private parts are stored non-extractably in IndexedDB (never `localStorage`, never plaintext on disk). The enable dialog explicitly states recovery limits: without a passphrase backup, losing all key-holding devices and clearing browser data permanently loses history — neither the server nor admin tokens can recover it.
- **Challenge-signature login**: Registered viewers authenticate with the same challenge-signature handshake as devices (single-use nonce, two-sided binding); key-login failures never auto-downgrade to token login or wipe stored tokens, showing explicit errors with retry; revoked viewers receive `device_revoked`.
- **Dual-track admin signatures**: Pairing approval, device revocation, and viewer registration/revocation may be authorized by a signed admin viewer (`adminSig` over canonical frame digest, signer identified via `adminBy`) as well as admin tokens; admin tokens remain as fallback for access recovery only (not content recovery).
- **Complete content-key flow**: When approving a key-bearing device pairing, keyed viewers may attach the wrapped content key directly so the new device boots keyed; both devices and viewers can answer content-key requests (rate-limited per fingerprint; relay routes stamped frames by fingerprint without parsing or persisting). Each side reports its content-key fingerprint after key login; mismatches within an account trigger `key_mismatch` warnings to affected endpoints (relay sees fingerprints only, never the key).
- **Passphrase backup bundles**: Viewers can export content keys encrypted with a user-chosen passphrase (PBKDF2 + AES-256-GCM) for restoring in another browser; wrong passphrases and corrupt files fail cleanly without persisting or logging passphrases or key material. Revoke confirmation honestly notes that revoking cuts access only and does not invalidate the target's copy of the content key — true cryptographic removal requires future key rotation.

### Tests

- Full suite 2,354 tests: 2,339 passed, 9 skipped, 6 pre-existing sandbox-environment failures (identical to v2.1.4 baseline). Added coverage for viewer registration & E2E key login (forged signature rejection, revoke rejection, anti-downgrade), dual-track `adminSig` authorization (incl. cross-device revoke signer labeling), cross-device content-key grant roundtrip & answer rate limiting, key-fingerprint divergence alerts, and passphrase backup roundtrip / wrong-passphrase rejection.

## 2.1.4 — 2026-10-29

### New Feature: Device Identity (Crypto Stage 1)

New devices can now use **identity keys** instead of device tokens; legacy devices and older relays remain completely unchanged.

- **Device key file**: New attach auto-generates device identity keys (Ed25519 signing + P-256 key agreement) on first run, stored in standalone `pi-remote-device.key.json` (mode 0600). `.env` records only the file path, never key material; `attach --doctor` shows key fingerprints and possession state, never printing private keys.
- **Pairing v2**: During pairing, devices present public keys plus a proof-of-possession signature (relay registers only after verifying, blocking impersonation); verification words upgraded to SAS bound to the handshake transcript. For key-registered devices, **the relay stops issuing device tokens** and revokes existing token rows.
- **Challenge-signature login**: On connect, the relay issues a random challenge signed by the device's private key (single-use nonce, two-sided binding, immune to replay); key-registered devices attempting token login are rejected explicitly (no auto-downgrade); revoked keys return `device_revoked`, mismatched device/pubkey returns `device_mismatch`.
- **Key rotation & revocation integration**: Added `key_update` (old key signs authorization for new key; old fingerprint archived); revoking a device revokes its key simultaneously.
- **Self-custodied account content key (ACK) scaffolding**: An account's first key device generates the ACK in its key file; pairing results carry `hasKeyHolder` so later key devices do not regenerate it and instead request it from holders via the relay passthrough channel (stamped fingerprint routing only; never parsed or persisted). **Note: bodies are not encrypted yet** — the content key is simply staged for later encryption.

### Tests

- Full suite 2,301 tests: 2,286 passed, 9 skipped, 6 pre-existing sandbox-environment failures (identical to v2.1.3 baseline). Added coverage for key lifecycle & pairing v2, full challenge-signature chain E2E (forged rejection, anti-downgrade, rotation, revocation), and content-key request / grant unwrap roundtrip.

## 2.1.3 — 2026-10-29

### New Feature

- **`ask_user` multi-select prompts**: Added `multi` mode with `minSelect`/`maxSelect` bounds; all three web approval cards render checkboxes (selection counter, submit disabled below min, remaining options disabled at max). Replies return `values` arrays validated on the bridge (forged values filtered, deduplicated, range enforced). Falls back to sequential per-item confirmation when no remote receiver exists. Added protocol capability `dialog.multiselect`; endpoints without it hide multi-select cards with zero behavior change.

### Internal (Foundations for Encryption; Zero Behavior Change)

- Registered crypto foundations in protocol: capabilities `crypto.auth` / `crypto.content` (registered only in Stage 0, unimplemented and unadvertised during handshake), error codes `crypto_required` / `key_mismatch`, and related limits.
- Relay device and viewer roster rows preserve `keys` public-key fields (stored unused); room store meta preserves unknown fields verbatim (for future `enc` envelopes), leaving legacy device rows and ordinary rooms byte-for-byte identical; added public-key fingerprint helper (first 8 bytes of SHA-256).

### Tests

- Full suite 2,263 tests: 2,248 passed, 9 skipped, 6 pre-existing sandbox-environment failures (identical to v2.1.2 baseline). Added 9 crypto-foundation tests and 16 multi-select tests.

## 2.1.2 — 2026-10-29

### New Features

- **Agent questioning (`ask_user` tool)**: pi can proactively ask the user questions — single-select, confirm, and free-text render as interactive web cards and resume automatically once answered; timeouts and unanswered cases return normalized outcomes without throwing or blocking. Strict validation on questions/options (oversized inputs error back to the model instead of silently truncating). Toggle added under Settings -> Conversation (default off); automatically yields if a conflicting third-party tool (e.g., `pi-ask`) exists.
- **Tool execution approval gate**: When enabled, pi prompts before running tools (Allow once / Allow for session / Deny) under three policies: high-risk only (default, via tool annotations) / all non-read-only / allowlisted tools; titles include tool name and arg summary. Denials, timeouts, and nobody-to-ask all fail closed. Same Settings -> Conversation group, default off.
- **Pending inbox**: Added "Pending" sidebar entry consolidating items needing attention across all devices and sessions: questions/approvals, confirm items approvable inline, and completed/errored turn results. Badge count has a single UI source of truth; ledger stores metadata only (no body text), persists across relay restarts, and uses tombstones so dismissed items never resurrect.
- **Session status lines & title cleanup**: Session lists, hover tooltips, info cards, and mobile rows show real-time status lines (waiting for reply / running · ... / errored / completed unread, via metadata-only `room.activity` summaries); unified title derivation (clean/collapse first text message, truncate by code points, skip image-only messages).
- **Scheduled & heartbeat messages**: Schedule one-shot messages or periodic heartbeats every N minutes (≥60s; default 24h expiry, optional max triggers). At trigger time the relay queues the message as a normal prompt (never interrupting an active turn); delivery failure or full queue stops the schedule and surfaces an error in Pending. Persisted to disk and restored across relay restarts. Queue popover adds a "Schedule" section and creation form; session menu shows room schedules.

### Protocol

- Added capabilities: `room.activity` (recent event summary), `room.inbox` (pending ledger), `room.schedule` (scheduled prompts); registered `ask_user_switch` / `approval_gate_switch` frames under `dialog.respond` (matching existing remote-answer switch). Zero change for older endpoints that do not advertise them.

### Tests

- Full suite 2,238 tests: 2,223 passed, 9 skipped, 6 pre-existing sandbox-environment failures (real tmux / doctor / `device.sh` full flow, matching v2.1.1 baseline). Added coverage: ask/approval gate (21), inbox (28), status line/title (12), full switch chain, and schedules (25).

## 2.1.1 — 2026-10-29

Storage and open-performance release; no new features or protocol changes. On first start after upgrading, the relay automatically migrates existing conversation logs into the new directory layout (lossless, re-entrant).

### Fixes

- **Opening large sessions froze the entire relay (R-4)**: First open previously parsed the entire log synchronously — hundred-MB rooms froze the event loop for hundreds of milliseconds, stalling both channels and heartbeats. Switched to async chunked indexing: open returns in milliseconds while chunks index in the background yielding to the event loop; incoming messages queue in order and replay against real anchors once ready, preventing drops or reordering. Fixed checkpoint tail scanning and prewarmed-index retention likewise (adopted indexes are no longer evicted by TTL).
- **Single huge file replaced with segmented storage**: Logs remain logically one conversation per file, sealing at 8MB into numbered segments (`.0001.jsonl` ascending) before rolling to a new segment without splitting records. The 256MB per-room cap sums across all segments with unchanged cap behavior.

### Improvements

- **Directory grouping**: Logs moved from flat `data/rooms/` to two-level `data/rooms/<device>/<workspace>/<session>` (workspace segment reuses existing cwd encoding), making inspection, backup, and cleanup folder-scoped. Startup automatically migrates legacy files; rooms whose device or workspace cannot be determined land in the unclassified bucket without data loss.
- **Manifest index**: Each conversation keeps an `.index.json` manifest caching sealed-segment indexes on disk. Cold open scans only the live tail segment — 110MB / 14-segment rooms cold-index in ~30ms (down from ~0.7s freezing the event loop); missing or mismatched manifests rebuild automatically without errors.

### Tests

- Added `test/store-segments.test.js` (15 cases: segment sealing & cross-segment snapshots, manifest hit/corrupt paths, checkpoint inside sealed segment, 3-way flat-file migration, whole-room cleanup, cross-segment cap sum) to `npm test`. Full suite 2,148 tests: 2,133 passed, 9 skipped, 6 pre-existing sandbox-environment failures (identical to pre-change baseline).
- Benchmark: 108-110MB room cold open — old sync path blocked event loop 509-669ms; manifest-hit path reads 0 bytes from sealed segments and indexes tail segment in ~30-46ms with exact snapshot counts.

## 2.1.0 — 2026-10-29

### New Features

- **Serverless mode (local relay + LAN direct + Cloudflare tunnel)**: Use Pi-Remote without renting a server — run the relay on your own machine, connect directly over LAN on your phone, and expose the page via a tunnel when away.
  - **One-step setup**: `node deploy/setup.cjs --local` generates relay config (three distinct random tokens, mode 0600, never echoed) and device `.env` (pointing at `ws://127.0.0.1:7001`); refuses to overwrite existing config unless `--force` is passed (warning about token rotation).
  - **attach as supervisor**: In local mode, attach launches and monitors the relay — releasing the extension connection only after readiness, restarting crashes with 2s->30s backoff, and shutting everything down when attach closes; already-running healthy relays are never taken over or killed. Auto-picks the LAN IP from the default route, falling back to multi-NIC candidates.
  - **On-demand Cloudflare quick tunnel**: Pass `--tunnel` (or `attach --share` to print the URL only); on first use, `cloudflared` downloads from official Releases and verifies SHA256 (pinned to 2026.10.4; prefers system binary if installed). Tunnels only viewer port 7002 targeting loopback — local port 7001 never enters the tunnel (enforced by both assembly assertions and doctor arg checks). Displays public URL and QR code once ready; **URL changes on every restart**, and `--link` refreshes the displayed QR with the new URL using the same pairing code if the tunnel finishes while waiting.
  - **Web client**: Pages opened through a tunnel show a "Connected via Cloudflare Tunnel" badge (hostname-suffix check, zero backend change); relay logs an explicit warning at startup if `web/` assets are missing instead of leaving phones debugging a silent 404.
  - Security note: existing viewer login defenses (failure lockouts, unauthenticated limits, etc.) protect the public gate; Cloudflare edge terminates TLS — the URL is an address, tokens are the keys. See "Serverless mode" in `deploy/README.md`.
- **Release bundles**: Device bundles now include the relay runtime and `web/` assets so serverless mode works out of the box (live pre-release check caught missing relay code in device bundles; fixed and re-verified from the built archive); relay bundles likewise include `web/`.

### Tests

- Added `test/cloudflared.test.js` and `test/attach-local.test.js` to `npm test`. Full suite 2,127 tests: 2,112 passed, 9 skipped, 6 pre-existing real-tmux/doctor failures under sandbox root (identical to original code).
- Live network E2E acceptance (independent test host): `setup --local` -> `attach --share --tunnel` passed end-to-end — relay supervised, `cloudflared` downloaded & verified, public `/` (200) and `/healthz` fetched over internet, all processes and ports cleaned up on close.

## 2.0.2 — 2026-10-28

Bugfix-only release; no new features or protocol changes.

### Fixes

- **Command timeout broke serial execution (extension)**: Timeouts originally raced only the reply — commands kept running in the background while queued commands started early, interleaving supposedly serial work (remote bash caps at 120s while channel budget is ~58.5s). Replies still time out on schedule, while the serial queue now waits until execution actually finishes.
- **Missing auth deadline caused permanent hang (extension)**: If `auth_result` never arrived after connecting, the extension hung forever without reconnecting or erroring. Added a 15-second auth deadline closing the socket to trigger existing reconnect logic.
- **Single-frame errors bubbled out (extension)**: Message handling lacked a top-level catch, letting one malformed frame bubble into WebSocket event dispatch. Now drops the frame and logs.
- **Logout left admin token behind (web)**: Logout cleared the viewer token but missed the admin token stored in `localStorage`, silently reloading it on the next visit. Logout now clears it too.
- **Unbounded room-state caches (relay)**: Several room caches (active tools, tasks, agent state, queues) lacked entry and byte caps, risking unbounded memory growth on misbehaving extensions. Applied matching caps (120 items / 256KB; oversized frames are ignored while preserving prior cache).
- **`get_sessions` trusted client-supplied account (relay)**: Previously trusted viewer-supplied `accountId`, contradicting the "never trust client claims" rule elsewhere in the file. Now uses only the connection's authenticated account.

### Maintenance

- Added 7 previously unregistered test files (38 cases) to `npm test` alongside 11 new regression cases.
- Removed unused `dotenv` dependency (zero references; `.env` parsing has always been hand-rolled).
- Fixed a mismatched anonymous example path encoding in a `deploy/attach.cjs` comment.

### Tests

- Full suite 2,093 tests: 2,078 passed, 9 skipped, 6 pre-existing real-tmux/doctor failures under sandbox root (identical failure set to v2.0.0).
- UI type check and build passed; relay changes verified against US test host (pairing, link, session query).

## 2.0.1 — 2026-10-28

### New Feature

- **QR-code device linking (`device.qr-link`)**: Run `attach --link` on the machine running pi to link it without generating a pairing code on the web first and retyping it.
  - attach requests a single-use, 10-minute pairing code from the same relay table as manual codes, prints a terminal QR code, full URL, and `XXXX-XXXX` comparison code, and opens a local browser window showing the same code (waiting / processing / success / expired states).
  - Scanning on a phone opens the web confirmation page displaying device name, platform, remaining TTL, and a **2-character verification code** (derived uniformly by the relay and displayed on both sides to match before approving); approval requires the admin token gate.
  - Codes bind to the waiting connection that requested them: disconnect deletes the code, so screenshots or forwards can link only that waiting device. Upon approval, the relay sends the device token over the waiting connection and attach writes `.env` (mode 0600) via the same persistence path as `--pair`.
  - Added protocol frames `pair_request` / `pair_request_result` / `pair_lookup` / `pair_lookup_result` / `pair_approve` / `pair_claimed` (reusing `pair_result`), synced from `protocol/v4.json` to all three generated copies.
  - Bundled single-file QR encoder (`qrcode-generator` 1.4.4, MIT, at `deploy/qrcode.js`) with **zero new npm dependencies**. Falls back to URL + comparison code when terminal is narrow, URL is long, or encoder is missing; relays too old for the new frames explicitly suggest `--pair`.
  - Existing manual pairing flow (web code + `attach --pair`) remains intact for long-term coexistence.

### Fixes

- **Missing empty-token guard in viewer auth**: Viewer token comparison omitted a non-empty check, allowing an empty client token to pass if `viewerToken` was unconfigured (blocked by normal startup checks, reachable via programmatic startup). Aligned with local/admin non-empty guards.
- **Session purge could broadcast falsely**: `purge` caught exceptions from `forgetSession` without checking its boolean return value (`false` on failure without throwing), broadcasting `session_removed` even when index deletion failed and leaving empty ghosts. Failed deletes now skip counting and broadcasting so the next sweep retries.
- **Broadcast serialization lacked error handling**: `wire.broadcast` ran unguarded `JSON.stringify`, throwing non-serializable frame errors into timer / `setImmediate` paths. Aligned with single-send `send`: log and skip.

### Packaging Fixes

- **v2.0.0 device bundles could not start attach after extraction**: All three device bundles omitted `protocol/v4.json` (imported at top level by attach); Linux also omitted `deploy/session-library.cjs`, and none shipped `package.json` (leaving documented `npm install` unusable). Fixed all missing files and added `deploy/qrcode.js`; verified every bundle by clean extraction and execution.

### Tests

- Added and registered in `npm test`: `test/pair-qr-link.test.js` (full flow, admin gate, expiry, disconnect cleanup, re-pair old-token check, rate limits, and regressions for all 3 fixes), `test/attach-link.test.js`, `test/qrcode.test.js`, `test/pi-pair-link.test.mjs`.
- Full suite: 2,044 tests passed; 6 real-tmux/doctor failures under sandbox root matched original v2.0.0 verbatim (pre-existing environment failures).
- Completed live smoke test on independent host: real relay + real `attach --link` (QR generation, 4-state page, matching verification words, wrong admin token rejected, token persisted mode 0600) plus `attach --pair` regression (18/18 checks passed).

## 2.0.0 — 2026-10-28

- First public release: relay server (dual ports, device pairing, session mirroring & command channel), pi extension, desktop and mobile web clients (six skins), and Windows / macOS / Linux device bundles and deploy scripts.
