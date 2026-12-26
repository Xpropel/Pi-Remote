# 76 · Settings Write Bridge `settings_set` (Extension Side, Additive)

> **Archived.** New clients read and change computer settings with `profile.read` and `profile.update`. See [personal protocol 5](../protocol/relay-sync.md) and [the data API](personal-data-api.md) for current behavior.

> **Status**: Implemented (2026-10-28), including extension command, tests, and settings page wiring.
> **pi baseline**: `@earendil-works/pi-coding-agent` **1.3.0** (installed globally locally; matches `settings.schema.json` / `settings-manager.d.ts`).
> **Summary**: Adds the `settings_set` command to atomically write **allowlisted pi settings** to global `~/.pi/agent/settings.json`; a running pi process does not hot-reload after write, so the command honestly returns `restartRequired:true`.
> **Protocol nature**: **additive** — no new frame names, no `proto` bump, no new capability bit, no relay changes; old relays forward the command verbatim, and old extensions return `unknown_command`. The UI does not gate on a capability bit; it determines writability from command results / error codes.

## 1. Conclusions (Read These Five First)

1. New command: `settings_set`; existing command `get_settings` remains read-only, redacted, and unchanged.
2. Writes **only** the global `agentDir` `settings.json` (`PI_CODING_AGENT_DIR` takes precedence, otherwise `~/.pi/agent`); **never writes** project-local `.pi/settings.json`.
3. Accepts only 14 allowlisted keys (13 table entries; `defaultModel`/`defaultProvider` form a single paired entry); unknown fields / type errors / range errors / unpaired `defaultModel` and `defaultProvider` -> `bad_args`, **leaving the original file untouched**.
4. Atomic write: same-directory `.tmp` (`wx`, `0600`) -> `fsync` -> `chmod 0600` -> `rename`; any failure cleans up the tmp file and leaves the original byte-for-byte intact. Resulting file mode is always `0600`.
5. **Does not take effect immediately in a running pi**: the pi 1.3 extension API exposes only `pi.getSettings()`, with no setter or reload; the command returns `restartRequired:true`. Running `/reload` in the local TUI picks up a subset of settings, but **restarting pi is the only guarantee that all settings apply**.

## 2. Command Contract

### 2.1 Request

```jsonc
// local channel (relay forwards verbatim to extension)
{ "type": "command", "id": "c-1", "command": "settings_set",
  "args": { "settings": {
    "steeringMode": "all",
    "compaction": { "enabled": true, "reserveTokens": 16384 }
  } } }
```

- **Recommended**: `args.settings` object (symmetric with `get_settings` returning `{settings}`).
- Compatible with `args.patch`, and with allowlisted fields **flattened directly** onto `args` (e.g., `{"steeringMode":"all"}`).
- Providing both `settings` and `patch` -> `bad_args` (avoids ambiguity).
- Accepts both nested objects (`compaction` / `images`) and dotted flat keys (`"compaction.enabled"`); providing both forms for the same field -> `bad_args` (duplicate).
- Maximum 32 keys per call; empty patch -> `bad_args`.

### 2.2 Allowlist (Validated Against pi 1.3 `settings.schema.json`)

| Field (key in `applied`) | Type / Range | pi Default | Notes |
|---|---|---|---|
| `steeringMode` | `"one-at-a-time" \| "all"` | `one-at-a-time` | Steer delivery mode for the current session |
| `followUpMode` | `"one-at-a-time" \| "all"` | `one-at-a-time` | Follow-up delivery mode for the current session |
| `compaction.enabled` | boolean | `true` | Auto-compaction toggle |
| `compaction.reserveTokens` | non-negative safe integer (<= `2^53-1`) | `16384` | Schema `integer` + `minimum:0` |
| `compaction.keepRecentTokens` | non-negative safe integer | `20000` | Same as above |
| `hideThinkingBlock` | boolean | `false` | Collapse thinking blocks |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `ask` | Default trust for new projects |
| `enableInstallTelemetry` | boolean | `true` (overridden by `PI_TELEMETRY` env) | Anonymous install telemetry |
| `enableSkillCommands` | boolean | `true` | Master toggle for skill slash commands (top-level field; does not write legacy `skills` object) |
| `images.blockImages` | boolean | `false` | Block sending images |
| `images.autoResize` | boolean | `true` | Auto-resize images before sending |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | unset (model/pi fallback) | Affects default level for new sessions only |
| `defaultModel` + `defaultProvider` | string (trimmed, 1–200 chars, no control chars) | none | **Must be paired**; supplying only one -> `bad_args` |

**Explicitly rejected** (`bad_args`, including nested and dotted variants): `theme`, `transport`, `sessionShareDestination`, `retry.*`, `terminal.*`, `tuiMode`, `fullscreen*`, `packages`, `extensions`, `skills`, `prompts`, `themes`, `enabledModels`, `defaultTools`, `modelThinkingLevels`, `queueMode` (legacy field), `compaction.modelOverrides`, etc. Expand the allowlist explicitly if needed; never open the whole object.

### 2.3 Success Reply

```jsonc
{ "ok": true,
  "applied": { "steeringMode": "all", "compaction.enabled": true, "compaction.reserveTokens": 16384 },
  "restartRequired": true,
  "restartReason": "Running pi reads settings from memory (SettingsManager cache); writing settings.json does not hot-reload",
  "reloadHint": "Restart pi for changes to take effect. Running /reload in the local TUI reloads settings and extensions, but startup settings (theme/TUI mode, etc.) still require a restart" }
```

- `applied` contains the **dotted flat** written keys (only the patch applied in this call, not full settings).
- **Never returns**: settings file path, full `settings`, other keys in the file, or any secret/credential; `get_settings` redaction rules are unchanged.
- `restartRequired` is **always `true`** on pi 1.3 (reasons in §4). The UI should treat `applied` as optimistic "persisted on disk, active after restart" state and must not immediately overwrite it with stale values from `get_settings`.

### 2.4 Failure Codes

| Scenario | `code` | Behavior |
|---|---|---|
| Unknown field / invalid type or range / empty patch / duplicate / unpaired model-provider / non-object args | `bad_args` | File is neither read nor written |
| Existing `settings.json` has invalid JSON / non-object root / non-object `compaction` or `images` / symlink / non-regular file / larger than 1MB | `internal` | Refuse write; original file untouched |
| Disk write failure / rename failure / permission denied | `internal` | Clean up tmp; original file untouched |
| Old extension lacks `settings_set` | `unknown_command` | Relay returns verbatim; UI stays read-only |

## 3. Write Semantics and Security

### 3.1 Path

- `settingsFilePath()` matches pi's `getAgentDir()`:
  - If `PI_CODING_AGENT_DIR` is non-empty -> use it (supports `~` / `~/…`, `file://` URLs, and relative paths resolved against cwd);
  - Otherwise `~/.pi/agent`.
- Writes only `<agentDir>/settings.json`; **never** writes `<cwd>/.pi/settings.json` (project-local settings require an explicit design and are out of scope).
- Symlinks: refuses to write when `settings.json` is a symlink (`internal`) so `rename` cannot replace a symlink with a regular file; regular files and missing files proceed normally.

### 3.2 Merge Instead of Full Overwrite

1. Read existing file (missing / empty file = `{}`; UTF-8 BOM is stripped).
2. Validate patch (validate first so invalid values never touch disk).
3. Merge only allowlisted keys into the existing object: **preserve** untouched keys such as `apiKey`, `packages`, and `compaction.modelOverrides`; unknown keys are never deleted or "sanitized".
4. Atomically write back.

> If project-local `.pi/settings.json` overrides the same key, the project layer still wins (pi's global + project merge rule); the write bridge touches only the global layer.

Example: existing `{"compaction":{"reserveTokens":1000,"modelOverrides":{...}}}`, patch `{"compaction":{"enabled":false}}` -> writes `enabled:false` while preserving `reserveTokens` and `modelOverrides`.

### 3.3 Atomic Write Steps

```text
mkdir agentDir (0700, recursive; no-op if present)
open  .settings.json.tmp-<pid>-<random>  wx  0600
write JSON (2-space indent + trailing newline)
fsync(fd)
close(fd)
chmod(tmp, 0600)          // umask safeguard; final mode always 0600
rename(tmp, settings.json) // same directory; atomic replace on POSIX/Windows
fsync(dir)                // best-effort; ignore failures on Windows
```

The extension and attach share the writer in `extension/src/config-io.ts`. Run `npm run build:extension` to regenerate both the single-file extension and `deploy/lib/config-io.cjs`. Newly created directories use mode `0700` and files use `0600` on POSIX.

- Acquire the same `<file>.lock` directory used by Pi before reading. For a provider edit, take the authentication and model locks in stable order. An occupied lock produces a retryable message. Only stale empty lock directories are eligible for recovery.
- Refuse malformed UTF-8, incompatible containers, symlinks and output larger than 1 MiB. Prepare all outputs, then verify lock ownership and original bytes again before replacement. Editors that ignore the lock can still race the final rename.
- Each replacement is atomic. Two separate files do not form one atomic filesystem operation. If the second replacement fails, restore the first only while its content still matches this writer. An uncertain rollback or directory flush returns `result_unknown`. A power loss between two renames can still require checking both files.
- For a provider already using an API key from `auth.json`, an explicit replacement updates that entry and removes the shadowed key from `models.json`. Clearing an API key cannot clear an OAuth login. Configure command-based credentials locally. Model discovery uses the configured origin, supports environment references, and rejects cross-origin redirects.
- The web viewer addresses the selected computer or the active room on that computer. It never falls back to another computer when the selection is unavailable. Confirmed changes are scoped by relay, account and device. A reply with `restartRequired: false` shows the saved value without a restart prompt until the next valid read.

### 3.4 Security Boundaries

- Accepts only allowlisted keys; `__proto__` / `constructor` / `prototype` are rejected outright, and normalized objects use a `null` prototype to prevent prototype pollution.
- Returns no settings body beyond written keys, no paths, and no file listings.
- Never touches `auth.json` / `models.json` / `.env` / secrets; `defaultModel` / `defaultProvider` are not secrets.
- `defaultProjectTrust` is security-sensitive: it affects default trust for **future new projects only** and never auto-trusts the current project; callers are still authenticated viewers.
- No shell, no network, no arbitrary path parameters; the path comes solely from local env.

## 4. Why `restartRequired` Is Always `true` (Research Evidence)

### 4.1 Extension API Exposes Only Read-Only `getSettings`

In pi 1.3.0 `dist/core/extensions/types.d.ts`:

- `ExtensionAPI` / `ExtensionContext` expose only `getSettings(): Settings` ("Get a copy of the effective settings"), with **no** `setSettings`.
- `ExtensionContext` (event ctx, `this.ctx` in this extension) contains only `ui / mode / hasUI / cwd / sessionManager / modelRegistry / model / scopedModels / ...` — **no** `settingsManager` and **no** `reload`.
- `reload(): Promise<void>` exists only on `ExtensionCommandContext` (the ctx for extension slash commands), not on event ctx.
- The runtime in `dist/core/extensions/loader.js` wires only `runtime.getSettings` to host actions; there is no setter action.

### 4.2 Running `SettingsManager` Is an In-Memory Cache

- `SettingsManager.getSettings()` returns `structuredClone(this.settings)`; mutating the returned copy has no effect.
- The host entry point for reloading settings is `SettingsManager.reload()` (`dist/core/settings-manager.js`), which re-reads the file into `this.settings`.
- Paths that invoke `SettingsManager.reload()`:
  - `AgentSession.reload()` (`dist/core/agent-session.js`) -> `await this.settingsManager.reload()` + `syncQueueModesFromSettings()` + resource reload;
  - `AgentSession.reload()` is called by **command ctx `reload()`** or the **RPC mode `reload` command** (`dist/modes/rpc/rpc-mode.js`);
  - This extension is an event-driven bridge with no command ctx; self-invoking via `pi.sendUserMessage("/reload", {expandPromptTemplates:true})` calls `invalidate()` on the extension runtime (killing the old bridge socket and command reply handles), which is a dangerous hack and was rejected.
- Therefore, the write bridge can guarantee only that **the file was written**, not that **the running process reloaded it**; it honestly returns `restartRequired:true`.

### 4.3 Can `SettingsManager` Be Imported from Inside an Extension?

- `SettingsManager` is a **public export** of pi (`dist/index.js` has `export { SettingsManager }`), with `create()`, setters, and `reload()`.
- Plain Node `createRequire("~/.pi/agent/extensions/…")` cannot resolve the package (the global install is not on the extension's `node_modules` chain -> `MODULE_NOT_FOUND`).
- However, pi loads extensions through `jiti` and provides an `@earendil-works/pi-coding-agent` alias / virtual module (`getAliases()` in `dist/core/extensions/loader.js`; `virtual-modules.js` explicitly comments "Extensions can therefore import from @earendil-works/pi-coding-agent").
  So **importing the package inside an extension does work**; testing with the jiti alias confirms `const { SettingsManager } = require("@earendil-works/pi-coding-agent")` returns `function`.
- Key limitation: importing gives you only the `SettingsManager` **class**, not the host's live instance. Neither `ExtensionContext` nor `ExtensionAPI` exposes `settingsManager`, and there is no static registry; `SettingsManager.create(cwd, agentDir)` constructs a **second instance** whose `reload()` updates only itself.
- Verified on the second instance: `setSteeringMode("all")` + `flush()` writes via `proper-lockfile` (**non-atomic**, observed mode `0644`); a fresh instance reads the new value, but the host process's `getSettings()` does not change.
- Therefore: **it is importable, but cannot hot-reload and should not replace the write bridge**. The write bridge keeps its custom atomic write (`0600`, never corrupts on failure), and the import probe remains a research conclusion without adding runtime coupling to pi internals or bundling.

### 4.4 What `/reload` Picks Up

pi TUI `/reload` is user-initiated: `AgentSession.reload()` calls `settingsManager.reload()`, syncs steering/followUp, reloads resources, and then `InteractiveMode` runs `applyRuntimeSettings()` (re-reading `hideThinkingBlock`, etc.). Thus `/reload` picks up a subset of settings, except:

- The write bridge **cannot trigger** `/reload`;
- Startup / read-once settings (such as install telemetry and certain terminal/TUI options) still require a restart;
- `defaultModel` / `defaultProvider` affect **new sessions only**; the current session keeps its model.

The command reply therefore always asks for a restart; `/reload` appears only as a secondary hint in `reloadHint`, never as a guarantee.

## 5. Effect Matrix (After Write)

| Setting | Current Process | After `/reload` | After Restart |
|---|---|---|---|
| `steeringMode` / `followUpMode` | Unchanged | Applied via `syncQueueModesFromSettings()` | Applied |
| `compaction.enabled` / `reserveTokens` / `keepRecentTokens` | Unchanged | Read on next compaction | Applied |
| `hideThinkingBlock` | Unchanged | Re-read via `applyRuntimeSettings()` (TUI) | Applied |
| `images.autoResize` | Unchanged | Read on next tool build/run | Applied |
| `enableSkillCommands` | Unchanged | May re-register skill commands on resource reload | Applied |
| `defaultThinkingLevel` | Unchanged | Default for new sessions | Applied |
| `defaultModel` / `defaultProvider` | Unchanged (current session model stays) | Default model for new sessions | Applied |
| `defaultProjectTrust` | Unchanged | Depends on trust check timing | Applied |
| `images.blockImages` | Unchanged (current UI/session already built) | Not guaranteed | Applied |
| `enableInstallTelemetry` | Unchanged | Not guaranteed (read at startup) | Applied |

> **Guarantee**: only "restart pi" guarantees all fields; `/reload` is a convenience for a subset. UI copy should say "Restart pi for changes to take effect", never "Applied immediately".
> Environment variable overrides take precedence over `settings.json` (e.g., `PI_TELEMETRY` overrides `enableInstallTelemetry`); the write bridge modifies only the file and never env vars, so in those cases even a restart will not change the effective setting.

## 6. Tests

Added `test/extension-settings-write.test.mjs` (registered in `npm test`), all 17 tests passing:

```bash
node --test test/extension-settings-write.test.mjs
# 17 pass / 0 fail
```

Coverage:

- Path resolution (env / `~` / default) and writing global file only;
- All allowlisted fields (nested + dotted) and all seven `defaultThinkingLevel` values;
- Unknown fields, unknown nested fields, prototype keys, empty patch, duplicates, unpaired model/provider;
- Enum / boolean / non-negative safe integer / string length and control characters;
- Valid writes: merge preserving unknown keys, `0600` mode, directory/file permissions, BOM / empty file, tmp cleanup;
- No leakage of path / full settings / secrets; `get_settings` redaction unchanged; never pretends to hot-reload;
- Invalid JSON, non-object root, non-object nested object, oversized file, symlink: rejected with original file byte-for-byte intact;
- Atomicity: rename/fsync/chmod/partial-write failures -> original file intact, tmp cleaned up; real read-only directory failure;
- Write ordering: `open(wx, 0600)` -> `write` -> `fsync` -> `close` -> `chmod` -> `rename`;
- `unsupported` messages for `set_steering_mode` / `set_follow_up_mode` / `set_auto_compaction` point to `settings_set`; `set_auto_retry` remains explicitly unsupported.

## 7. Still Read-Only / Explicitly Out of Scope

- **Not in allowlist**: theme (`theme`), transport (`transport`), share destination, retry (`retry.*`), terminal and TUI (`terminal.*`, `tuiMode`, `fullscreen*`), package/extension/skill/prompt/theme paths, `enabledModels`, `defaultTools`, `modelThinkingLevels`, `compaction.modelOverrides`.
- **Out of scope**: project-local settings writes (requires explicit product trust semantics for "writing project files"), `auth.json`/secret writes, arbitrary path writes, shell execution, MCP/package installation writes.
- **No false claims**: never report a file write as live in the running process; never return paths or full settings; never return partial success on write failure.

## 8. Files Touched

- `extension/pi-remote-sync.ts`: allowlist / validation / merge / atomic write / `cmdSettingsSet` / command dispatch / `RPC_UNSUPPORTED` messages / exports.
- `test/extension-settings-write.test.mjs`: new test suite.
- `package.json`: registers the test file in `npm test`.
- `DOC/71-protocol-v4.md` §9.4: additive note and link.
- `DOC/71-protocol-v4.md` §5.6: note appended to legacy read-only settings section.
- `readyUI/data-interface.md` §4.11.2 B: `settings_set` row.
- This document.

## Appendix A: Local Probes (2026-10-28, pi 1.3.0)

Plain Node resolution from extension path (fails):

```text
$ node -e "const r=require('module').createRequire(process.env.HOME+'/.pi/agent/extensions/pi-remote-sync.ts'); ..."
@earendil-works/pi-coding-agent -> MODULE_NOT_FOUND
@earendil-works/pi-coding-agent/dist/core/settings-manager.js -> MODULE_NOT_FOUND
```

Under pi's jiti alias (succeeds, class only):

```text
$ # Load a temporary extension using the same alias as loader.js:
$ const { SettingsManager } = require("@earendil-works/pi-coding-agent"); export default typeof SettingsManager
import via alias: { default: 'function' }
```

Second instance (not the host instance):

```text
$ node --input-type=module -e "const {SettingsManager}=await import('file://<pi-package>/dist/index.js'); ..."
second instance settings keys 0 steering one-at-a-time
has reload function has setter function
# After setSteeringMode('all') + flush():
file: { "steeringMode": "all" }
mode: 644
lock exists: false
new instance reads: all
```

Note: under the jiti alias you **can** import the public `SettingsManager`, but you only get the class; `create()`/setters write to disk (observed mode `0644`, `proper-lockfile`, non-atomic), and a new instance reads the updated value while the host `AgentSession.settingsManager.getSettings()` stays unchanged. This probe did not touch the real settings file (used a temporary `agentDir`).

Source references (pi 1.3.0):

- `dist/core/extensions/types.d.ts`: `ExtensionContext` lacks `settingsManager` / `reload`; `ExtensionAPI.getSettings()` is read-only; `ExtensionCommandContext.reload()` is the command-ctx reload.
- `dist/core/extensions/loader.js`: extension runtime exposes only the `getSettings` action.
- `dist/core/settings-manager.js`: `getSettings()` returns `structuredClone(this.settings)`; only `reload()` re-reads disk.
- `dist/core/agent-session.js`: `AgentSession.reload()` -> `settingsManager.reload()` + `syncQueueModesFromSettings()`.
- `dist/modes/rpc/rpc-mode.js`: RPC mode exposes a `reload` command (`session.reload()`); this extension is not in RPC mode and has no command ctx.
- `dist/modes/interactive/interactive-mode.js`: TUI `/reload` runs `applyRuntimeSettings()` to re-read `hideThinkingBlock`, etc., but `/reload` is triggered locally by the user and cannot be invoked by the write bridge.
