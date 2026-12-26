# `usage.activity.v1` (Settings "Usage Activity" Data Protocol, P10)

> Single source of truth: `caps["usage.activity.v1"]` and `limits.usage*` in `protocol/v4.json`.
> After changing the protocol, run `node protocol/sync.cjs` (syncs `relay/protocol.json` and the extension's PROTOCOL block),
> then run `test/usage-contract.test.mjs` / `test/usage-relay.test.mjs`.

## 1. Pipeline

```
pi session jsonl (local on device) -> extension aggregate scan
  -> usage_snapshot (extension -> relay)
  -> relay validation + cache keyed by account+device
  -> usage_get (viewer -> relay) -> usage_refresh (relay -> extension) -> usage_snapshot (relay -> viewer)
  -> rendered by UI useUsageActivity()
```

- Single data source: local `PI_CODING_AGENT_DIR|~/.pi/agent` + `/sessions/<project>/<session>.jsonl` on the device;
  do not mix relay room records (they are a subset of the same data and mixing would double-count).
- Semantics: bucketed by local calendar day; only `role=user` counts toward user messages; `totalTokens` = API processing volume (context re-reported each turn),
  so UI labels must say "Token activity/usage" only; **never read, transmit, or display monetary cost**; send aggregate counts only, with no message bodies, titles, cwds, or paths.
- Snapshot shape is defined in `ui/src/pi/usage/types.ts` (`UsageSnapshotV1`); the extension mirror type is guarded against drift by tests.
- `summary.peaks` semantics: `tokens` = day with max **totalTokens** in the snapshot window; `messages` = day with max **user message count**
  (counting `role=user` only, not assistant -- matches the "most active day" design and the `real-expected.json` ledger).

## 2. Frames

| Direction | Frame | Fields |
|---|---|---|
| viewer -> relay | `usage_get` | `deviceId` (required, device under this account), `requestId` (viewer-generated, echoed verbatim in response), `force?` (`true` = bypass relay cache, Settings refresh button) |
| relay -> extension | `usage_refresh` | `deviceId`, `requestId` (relay-generated) |
| viewer → relay, relay → extension | `usage_cancel` | Negotiated `usage.cancel` only. `deviceId` and the original `requestId` for that link |
| extension -> relay | `usage_snapshot` | `deviceId`, `requestId?`, `snapshot` (`UsageSnapshotV1`) |
| relay -> viewer | `usage_snapshot` | `deviceId`, `requestId?`, `available`, `reason?`, `snapshot?`, `receivedAt?`, `stale?` |

- When `available=false`, `reason` ∈ `no_data | device_offline | unsupported | timeout | stale`; the UI renders an empty state with a short reason instead of throwing an error.
- Relay cache freshness window is 5 min (`USAGE_CACHE_TTL_MS`); the relay only sends `usage_refresh` when expired or `force` is set.
  Concurrent requests for the same device coalesce into a single refresh, and all waiting viewers receive the same snapshot.
- Leaving the usage page withdraws only its own read. Each browser shares its request among remaining consumers. The relay cancels the corresponding device operation only after its last reader leaves or the read expires. A cancellation matches both the socket and the request ID. An older extension can finish its scan, but late results cannot overwrite a newer snapshot.
- An extension that supports `usage.cancel` stops queued work and open file reads on cancellation or socket loss. It leaves the last complete local cache intact. A new connection cannot inherit a response from a previous login. Cancellation has no effect on prompts, model calls or the open conversation.
- **Request ID reconciliation (low-22)**: while the relay has a pending refresh, `usage_snapshot` must echo the matching
  `requestId` (`relayRequestId` sent in `usage_refresh`) to settle it. Snapshots with a missing or mismatched ID
  are treated as late/unsolicited pushes and **neither settle the request nor update the cache** (otherwise an old snapshot could overwrite a freshly triggered `force` refresh).
  When there are no waiters, unsolicited snapshots pushed by the device may still warm the relay cache.
- **Connection basis for `stale` (low-21)**: on a cache hit, `stale` checks the connection capable of refreshing usage
  (the extension room connection declaring `usage.activity.v1`, `usageConnOf`), not the attach window's
  `dev.conn`. If attach is online without usage capability, `stale:true` is still set.
- Relay validation cross-checks `summary` against `days` (low-23): `totals` is the trailing 30-day subset and must be
  <= the full `days` sum; `peaks` dates must exist in `days` and not exceed the single-day maximum (messages peak upper bound uses
  user+assistant combined), and `streaks.current <= longest`. Mismatched snapshots are rejected in full.
- Device offline / roster lost after relay restart: return `available:true + stale:true` if cached; otherwise return `device_offline`/`no_data`.
- Snapshot <= 256KB (`usageSnapshotMaxBytes`); days <= 400; models <= 8; oversized snapshots are rejected/truncated (`coverage.truncated`).

## 3. Auth and Isolation

- Viewers handshake with the existing viewer token; `usage_get` only accepts devices belonging to this account (the relay's configured account).
  Unknown or unauthorized `deviceId` values return an empty `no_data` state (without distinguishing errors or leaking whether the device exists).
- Relay cache files are hashed by `accountId + deviceId` on disk (`data/accounts/usage/`), isolated across accounts, and contain aggregate snapshots only.
- The extension only scans local sessions when it receives `usage_refresh`; it never pushes proactively and never exposes files or message bodies.

## 4. Legacy Compatibility

| Peer | Behavior |
|---|---|
| Legacy extension (no cap) | Relay sends `usage_refresh` -> legacy peer replies `unknown_type`; relay does not retry and returns an `unsupported` empty state |
| Legacy relay (no cap) | New UI sees no `usage.activity.v1` in handshake caps -> `useUsageActivity` immediately enters the `unsupported` empty state (no wasted request) |
| Legacy viewer | Never sends `usage_get`; new relay never proactively sends usage frames to it, leaving existing behavior unchanged |
| Malformed / oversized / cost-bearing snapshot | Relay validation fails -> dropped and logged; waiting viewers hit the 8s timeout and receive cached stale data or a `timeout` empty state |

## 5. Caching and Degradation

- Device side: `<agentDir>/usage-days.json` (per-file mtime+size plus daily aggregate contributions; timezone change, version mismatch, or corruption triggers a full rescan).
- Relay side: `data/accounts/usage/<hash(account)>-<hash(device)>.json` (`{v, accountId, deviceId, receivedAt, snapshot}`),
  written atomically; corrupted files are treated as a cache miss.
- Failure on either side degrades gracefully to an empty state without affecting pi, the relay, or other Settings features.
