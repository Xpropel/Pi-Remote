# Private team data API

This guide covers the project, conversation and task endpoints used by the Team screen. For installation, invitations, worker enrollment and backups, see [Private team mode](90-private-team-mode.md).

## Negotiation and access

Use the configured HTTPS origin and the `/team/v1/` prefix. Loopback HTTP is available for local testing. Read `GET info` before submitting a key and match its team ID against the selected credential. Successful `POST login` returns a session token. Use `Authorization: Bearer <session>` on authenticated requests. Keep credentials out of URLs and persistent browser storage.

The protocol version remains `1`. The server advertises these optional booleans in `info.capabilities`.

| Flag | Enables |
| --- | --- |
| `pagedProjects` | Session pages, small task summaries, paged active tasks and bidirectional review and history pages |
| `incrementalHistory` | Conversation tails using `after` and size-limited earlier pages |
| `decisionRequests` | Idempotency keys on job decisions |
| `projectRevision` | A host revision precondition on creating and deleting sessions and submitting messages |

When a flag is absent, use the original v1 call and omit the corresponding new fields. The original `GET projects/{project}` still returns the full session list, visible file names and task data for older clients. The upgraded client avoids that endpoint.

Every page and write checks the current login and project grant. The administrator role permits managing grants and viewing activity. Access to a project's content requires an explicit grant. A missing project grant returns `404 missing`. A missing action within an accessible project returns `403 forbidden`.

## Opening a project

Read `GET self` to obtain the member, projects, grants, host revisions and presence. When opening a project, fetch the following two resources in parallel. The paged API echoes `project` on each list, summary, snapshot and session creation receipt. Check it against the requested ID before displaying any data.

| GET path | Response |
| --- | --- |
| `projects/{project}/sessions` | `threads` containing up to 40 session IDs, titles and update times, plus `files`, `previous` and `next` |
| `projects/{project}/tasks` | `pending` containing the member's active job IDs, thread IDs and states, plus `pendingTotal`, `reviews.total` and `history.total` |

Files are name and ID pairs for members with file access. Fetch a selected file through `projects/{project}/files/{file}`. The server never resolves a model-provided filesystem path.

The summary covers up to 100 active jobs for the current member. Its totals also include other members' requests eligible for review and the current member's own unresolved outcomes. Prompt bodies are loaded when the task panel opens.

| GET path | Visibility |
| --- | --- |
| `projects/{project}/active` | Current member's queued, running and awaiting-approval jobs |
| `projects/{project}/reviews` | Other members' pending requests, with the approve permission |
| `projects/{project}/history` | Current member's interrupted, failed, rejected or missed jobs |

Task pages return `items`, `total`, `previous` and `next`. Each page contains up to 40 rows. Task sequences descend. Sessions sort by descending update time, then descending ID, so equal timestamps have a deterministic order.

### Moving between pages

Pass `next` as `?before=<cursor>` for older rows. Pass `previous` as `?after=<cursor>` for newer rows. A null cursor marks the end. Treat cursors as opaque and keep them with their account, project and section. Both directions exclude the boundary row and return the nearest page in display order. Duplicate cursors, conflicting directions or malformed values return `400 invalid`.

Pages are live. Newly active sessions can move to the front. A removed boundary row remains usable as a cursor. When a page empties after an action, return to its source page or the first page. Keep the selected session and its draft independent of the visible sidebar page. Clear a deleted session on its removal event or an authoritative `404`.

## Reading a conversation

`GET sessions/{session}?after=0` opens the latest window. Keep the last committed message `seq` and request `?after=<seq>` on a relevant change or reconnect. The reply includes `thread`, `messages` in ascending sequence order, `running` and `more`. A change to `running` can arrive with an empty message list.

A tail contains the newest 40 matching messages within a combined 512 KiB UTF-8 message-body budget. The JSON envelope and escaping add bytes. Complete messages are preserved. Sequences are shared across conversations, so arithmetic gaps between sequence numbers are normal.

- With `more=false`, append the returned rows and retain earlier paging state.
- With `more=true`, earlier rows in the requested interval are missing. Surface the gap or an earlier-messages control. Fetch `?before=<first-seq>&compact=1` to fill it. Continue until the previous anchor is reached or there are no earlier messages. Merge by `seq`.
- Apply `stopReason: "length"` as a reply cutoff marker. A resumed turn requires an explicit new submission.

The original `GET sessions/{session}` and `?before=<seq>` preserve their 40-row behavior. The upgraded client limits passive transcript growth to a 40-row page plus one overlap row. Earlier history remains available on demand.

## Writes and retries

Use a unique `request` for each intended operation. A UUID is suitable. Valid IDs contain 16–90 ASCII letters, digits, underscores or hyphens. Reuse the same ID and inputs only to recover a lost acknowledgement. For a decision that a member can make only once per job, the app combines the random job ID with the action so retries survive closing the task panel.

| Method and path | Behavior |
| --- | --- |
| `POST projects/{project}/sessions` | Send `title` and optional `request`. Repeating the same request returns the original session. |
| `POST sessions/{session}/messages` | Send `message`, `request` and optional `due` in Unix milliseconds. A replay returns the original job ID and current state. |
| `POST jobs/{job}` | Send `action` with `approve`, `reject`, `cancel` or `dismiss`. With `decisionRequests`, send `request` to recover the original decision result even if the job subsequently changed state. |
| `DELETE sessions/{session}` | The app requires the member's own key as `proof`. Verify the session before confirming a deletion. |

With `projectRevision` support, include `projectRevision` from `self.projects[].revision` when creating a session, submitting a message or deleting a session. Replacing a host increments its revision. A delayed write for the former host fails with `409 conflict` even if access to the same project ID has already been restored.

Each receipt is scoped to the member and operation kind. Reusing it with different inputs or a changed authority can fail with `409 conflict`. Current access and deletion checks take precedence. Replaying a receipt creates no additional audit action, queued work or refresh event. After an uncertain outcome, keep the original request ID outside any disposable task-row rendering until the action is resolved.

Failures retain the v1 `error` string and add `retryable`. Rate limits include `retryAfterMs` and an HTTP `Retry-After` header in seconds. The client retries a transient read once, honoring the advertised delay when it fits the request lifetime. Leaving the page cancels the wait. A write requires a deliberate retry. On `401 unauthorized` or WebSocket close code `4001`, cancel pending requests, erase the in-memory login and drafts, and ask the member to sign in again.

Validate JSON before replacing any visible page. The client rejects malformed bodies, success responses carrying `error`, identity or grant mismatches, invalid totals and repeated or out-of-window sequence numbers. A failed refresh keeps the last verified page and cursor available for retry. An authoritative denial or removal clears the affected data.

## WebSocket updates

Connect to `/team/v1/events`, validate the `hello` team ID, send `auth` with the session token in the first client frame and wait for `ready`. Send `watch` with the current `thread` ID or null. Existing clients can continue treating every `refresh` as a broad invalidation.

| Event | Client behavior |
| --- | --- |
| `refresh` with `scope: "sessions"` | Reload that project's visible session page. |
| `refresh` with `scope: "tasks"` | Reload that project's task summary and visible task pages. |
| `refresh` with `scope: "messages"` | Refresh the session list and the matching open thread. Skip task reads when `tasks` is false. |
| `refresh` with `scope: "removed"` | Discard the removed thread's draft. Recheck the page, task summary and affected open conversation. |
| `refresh` with `scope: "project"` | Revalidate the named project after an authority change affected its jobs. |
| `refresh` with `scope: "presence"` | Refresh the member's project presence. |
| `refresh` or `policy` with `scope: "admin"` | Only the administration view needs an update. The event carries no project content. |
| `policy` with `revoked` | Immediately drop the listed projects, drafts and obsolete reads. Recheck `self` and retain unrelated projects. |
| `delta` | The optional `offset` is the UTF-8 byte count before this chunk. Mark any discontinuity and use the final stored reply as authoritative. |

Ignore project updates outside the selected project except for relevant administration and presence changes. Unscoped v1 events and reconnections require a general recheck. Keep at most one in-flight read per resource and coalesce changes arriving during that read. Cancel obsolete reads on navigation. Clearing an obsolete screen also prevents delayed creation or deletion responses from changing another screen's selection.

## Storage and verification

Keep a private backup before upgrading. Opening a v1 or v2 database migrates it to schema v3 in a single transaction. The upgrade adds decision receipts and paging indexes. Backup preserves the source version. Restore accepts v1–v3 and clears receipts and old access along with the other recovery steps. A rollback to older software requires the pre-upgrade backup.

Run the focused suite locally with `node --test test/team-*.test.*`. The following command compares raw JSON response bytes over loopback against the legacy endpoint using 1,200 sessions, 180 pending tasks and 40 stored messages.

```sh
node --test --test-name-pattern='bounded project' test/team-api.test.js
```

The fixture uses a temporary team, deterministic message sizes and an offline worker result. It also reconstructs the complete transcript from the smaller pages to check for missing or duplicated content.
