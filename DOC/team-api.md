# Private team data API v2

Use this contract to build a member client or a local Pi worker for a private team. [Private team setup](90-private-team-mode.md) covers deployment, the administrator screen and recovery. The team service stores readable conversations, pending work and selected file snapshots. Personal rooms use a separate service, identity and protocol.

## Discover the contract

The service exposes one API under `/team/v2/`. Install matching versions of the server, web app, mobile app and workers. The server rejects v1 requests. SQLite schema versions and credential namespaces have separate lifecycles.

Fetch `GET /team/v2/openapi.json` for the public OpenAPI 3.1 document. To export it from a checkout without a running service or a user profile, run

~~~sh
npm --silent run team -- schema > team-v2.json
~~~

Each HTTP operation includes request parameters, JSON schemas, authentication and success and error envelopes. Use `x-replayable` for durable writes and `x-member-proof` for confirmation requirements. Choose at most one of the parameters in each `x-exclusive-query` list. The top-level `x-websockets` maps each channel’s send and receive directions **from the client’s perspective** to schemas in `components.schemas`. The document also defines `x-credentialKinds`, `x-rights`, `x-requiredMasks`, `x-permissionTemplates` and `x-limits`.

Apply `x-maxUtf8Bytes` before JSON encoding. Text must contain Unicode scalar values and exclude NUL. `x-maxUtf16Units` measures UTF-16 code units. Trim and NFC-normalize names and titles. Names use up to 64 units and thread titles up to 120. Control and formatting characters are invalid in these labels.

All HTTP paths below are relative to `/team/v2/`. Use HTTPS and WSS outside loopback. Use an explicit, trusted origin with no path, credentials, query or fragment. Never follow a redirect carrying a credential. Keep credentials out of URLs, browser storage, analytics and logs. The web app uses an in-memory session, no cookies, and stores only recent team addresses.

## HTTP rules

Send exactly the documented fields. Send UTF-8 `application/json` objects with POST, PUT, PATCH and DELETE, even when the object is empty. The request body limit is 200 KiB of encoded JSON, or 2,400 KiB for host enrollment and snapshot publication. A successful operation returns HTTP 200. This example shows a first submission. All IDs here are illustrative.

~~~json
{
  "ok": true,
  "requestId": "00000000000000000000000000000001",
  "data": { "id": "00000000000000000000000000000002", "state": "queued", "revision": 1 },
  "receipt": {
    "operationId": "33a1b833-3301-43e5-978f-eb93da0d0f5c",
    "resourceId": "00000000000000000000000000000002",
    "replayed": false
  }
}
~~~

A fresh `requestId` identifies each HTTP attempt and matches `X-Request-Id`. A client-generated `operationId` names one intended durable action across attempts. Resource IDs and server request IDs are 32 lowercase hexadecimal characters. Timestamps are Unix milliseconds. All integers must be safe JavaScript integers. A failure has this shape.

~~~json
{
  "ok": false,
  "requestId": "00000000000000000000000000000003",
  "error": { "code": "slow_down", "retryable": true, "retryAfterMs": 2400 }
}
~~~

| HTTP status | Client action |
| --- | --- |
| 400, 405, 413, 415 | Check method, query, schema, UTF-8 limits and content type. Unknown or repeated query keys and conflicting directions are invalid. |
| 401 | Check the key or invitation on entry. On an authenticated request, clear the login, sensitive views and drafts and cancel outstanding work on the client. |
| 403 | Check permissions or the acting member’s confirmation key. An origin denial requires a deployment change. |
| 404 | Discard stale data for this resource. A hidden project or an ineligible task can also return `missing`. |
| 409 | Re-read authoritative state and ask for a fresh decision. `review_required` requires the full prompt. `queue_full` requires an active slot to become free. |
| 429 | Wait for `retryAfterMs`. The HTTP `Retry-After` header rounds up to whole seconds. |
| 503 | Use `error.retryable`. Retry transient reads with a bound. For eligible writes keep the original operation ID and inputs. |

Verify the response shape, resource IDs, member and project scope, sequence order and receipt against each request. Retain the last verified page during a transient read error. Remove revoked content immediately and prevent later responses from restoring it.

## Join, authenticate and sign out

1. Read `GET service` without credentials. Require `mode` equal to `team` and `version` equal to `2`. Match `team.id` to the team segment of the selected key or code before sending it.
2. For a first sign-in, send `POST auth/claims` with `name` and `code`. The name must match the invitation after trimming, NFKC normalization and lowercasing. Save the returned candidate `key` privately. The response includes `name` and `expires`. Skip this step when using an activated key.
3. Send `POST auth/sessions` with `key`. The first successful login atomically activates the candidate and retires its invitation. The response includes `session`, `member` and `policy.requireAdminProof`.
4. Send `Authorization: Bearer <session>` on every member and administrator operation. `GET me` returns the current team, member and policy. Use the session token to authenticate the viewer WebSocket.

A code lasts 24 hours. A candidate lasts at most 15 minutes and expires with the invitation if sooner. A repeated claim replaces any unactivated candidate. This lets a member recover from a lost claim response. After a successful first sign-in, reuse the saved key. A reset or a withdrawn invitation invalidates earlier candidates.

Credentials have the form `kind.teamId.secret`. The secret is 32 random bytes encoded as unpadded base64url. Kinds are `ptm1` for a member key, `pti1` for an invitation, `pts1` for a session, `pte1` for enrollment and `pth1` for a host. The server issues these credentials except for the host key, which the worker generates and safely stores before enrollment.

Use `x-privateText.pattern` and `x-privateText.flags` from the OpenAPI document to guard the listed shared fields. Reject a match anywhere in the input, including clipboard text before field length limits apply. The marker includes the credential kind, team ID and following dot. It also catches a truncated secret. Keep the previous draft intact. The server independently rejects these markers in new shared labels, messages, rejection reasons and snapshot names and contents. Search terms containing them are invalid.

Previously stored content is preserved. A queued prompt with a recognized marker fails before dispatch and its author can edit or dismiss it. Such rows are skipped when constructing automatic worker context. This guard cannot identify arbitrary secrets, obfuscated keys or other providers’ credentials. Rotate exposed keys immediately.

| Operation | Effect |
| --- | --- |
| `GET me/sessions` | Up to 32 recent logins, newest first. Each entry has a public ID, platform hint, creation time, `current` and `online`. Online means a viewer socket was connected when read. |
| `DELETE me/sessions/{sessionId}` | Send `proof` with your member key. End one of your other logins immediately. The current login and other members’ logins cannot be targeted. |
| `DELETE auth/session` | Send `{}` to end the current login. Clear local state even if the response is lost. |

A member’s 33rd login displaces the oldest. A service restart ends all logins. Ending a login leaves the member key and server-side tasks intact. Reset an exposed key through an administrator.

## Permissions and projects

Grant masks are integers from 0 to 127. Zero removes access. Every enabled bit must include its prerequisites. Administrator status allows directory management and access to activity. Project content always requires an explicit grant, including for administrators and project contacts.

| Action | Bit | Required mask | Scope |
| --- | ---: | ---: | --- |
| `view` | 1 | 1 | Read shared conversations and committed replies |
| `prompt` | 2 | 3 | Submit, cancel and dismiss your own unscheduled work |
| `launch` | 4 | 7 | Create a shared conversation |
| `files` | 8 | 9 | Read the approved snapshots |
| `schedule` | 16 | 19 | Submit and manage your scheduled work |
| `approve` | 32 | 35 | Decide on another member’s pending request |
| `delete` | 64 | 65 | Remove shared conversations |

The supplied templates are `none=0`, `reader=1`, `contributor=7`, `reviewer=35` and `full=127`. Store the resulting mask. Use the project’s `revision` for writes. Replacing a worker changes the revision and invalidates work addressed to the prior worker.

| GET path | Data |
| --- | --- |
| `projects` | Paged grants, filtered project `total`, overall `reviews` count and worker presence |
| `projects/{projectId}` | The project including `bits`, `owner`, `approval`, `reviewerAvailable` and `online`, plus allowed file IDs and names |
| `projects/{projectId}/files/{fileId}` | The selected snapshot with `projectId`, `id`, `name` and `content` |
| `projects/{projectId}/threads` | Session IDs, titles and update timestamps |
| `projects/{projectId}/tasks/summary` | Active status rows and task counts without prompt text |
| `projects/{projectId}/usage` | Up to 30 daily rows of completed reply counts, reported tokens and estimated cost |

Open the session list and task summary independently. A shared file link may only resolve to a file ID returned by this project. Ambiguous names require explicit selection. Never interpret a model-supplied path as a host filesystem operation.

For a review inbox, read `projects`. Its top-level `reviews` is the number of pending requests **this member can decide**, across all visible projects and independently of search or pagination. A listed project has its own `reviews` only when the count is positive. A member's own requests never contribute. Use `projects?reviews=pending` to find matching projects, then open that project's reviews page. Fetch prompt text only in the authorized review view.

For a member able to send to an approval project, `reviewerAvailable` indicates whether another activated member has approval rights. Otherwise the field is null. Availability concerns permissions and does not require a connected reviewer. A request submitted without an eligible reviewer stays pending. The author can cancel it while an administrator arranges access.

## Page and filter collections

Paged collections return `items` with at most 40 rows and `page` containing nullable `next` and `previous`. Send `?before=<next>` to move forward in display order and `?after=<previous>` to go back. Boundaries are exclusive. Request one direction at a time. Keep each opaque cursor with its authenticated member, collection, parent and exact filter. Every page rechecks current authorization.

Project lists sort by device and name. Threads sort by descending update time and ID. Member lists sort by descending creation time and ID. Task and audit pages sort by descending sequence. Changes can move or remove rows between requests. If a page empties, return to the prior page or restart at the beginning. Keep the selected conversation and its draft independent of the visible list page.

A nonempty `q` up to 120 UTF-16 units filters projects, threads, task lists, administrative members, grants, project members and activity. Search trims the query, normalizes it to NFC and compares literal substrings. Letter case is ignored for ASCII and for terms containing accented or other cased Unicode letters. Accents remain significant. A percent sign is literal. Avoid sending secrets in search queries.

Administrators can search `GET admin/audit` by action identifier, actor, target name or related member name. A 32-digit hexadecimal `q` finds exact request and target IDs, ignoring letter case. Omit `labels` for an ID lookup.

Use `labels` to match visible names for actions in the client's language. The served OpenAPI parameter contains the complete list of accepted labels. Send one comma-separated list of distinct values, using form serialization with `explode: false`. Most labels are exact action identifiers. Two labels cover groups. `system` selects rows with no actor and `denied` selects actions beginning with `deny_`.

- `GET admin/audit?labels=login,revoke_login` finds sign-ins and members signing out another device.
- `GET admin/audit?q=Signed+in&labels=login` finds sign-ins **or** the same words in names or identifiers. Each event appears only once, even when both predicates match.
- Keep both `q` and `labels` in the same order across pages. Changing a label, supplying an unknown or duplicate label, or combining labels with an exact ID returns HTTP 400. Results are ordered by event sequence.

The web client combines automatic activity refreshes during a burst. Scrolling down or selecting a request ID holds the visible page and cancels any pending refresh. Returning to the top resumes updates. The jump button requests the newest page for the current filter. Search, page navigation and manual refresh remain interactive. A change of account or loss of administrator access discards the page.

### Read a conversation

Use `GET threads/{threadId}/messages?since=0` to open the latest window. Messages are displayed in ascending `seq` order. A window contains at most 40 complete messages and 512 KiB of UTF-8 message bodies. JSON escaping and the envelope add bytes. The response includes `thread` with project and thread IDs and `running` with the current task ID or null.

- On a relevant change or reconnect, send `?since=<last-committed-seq>`. It returns the newest part of the interval after that sequence. Update `running` even if `items` is empty.
- A non-null `page.next` means some earlier rows of the requested interval are absent. Mark the gap or offer earlier messages. Fetch `?before=<next>` repeatedly to reach the prior anchor. Merge by `seq`. Sequences are shared across threads, so arithmetic gaps are normal.
- `?after=<previous>` returns the nearest newer window from an older page. Message cursors are decimal sequence strings. `before`, `after` and `since` are mutually exclusive.
- A reply with `stopReason` equal to `length` was cut off. A continuation requires a deliberate new task. Treat only committed rows as the shared record.

The web client retains one recent window and one overlap row while following the latest messages. The upper bound is 704 KiB of committed message bodies. Scrolling back holds the page being read separately. Loading additional pages extends that reading window up to 160 rows or 1 MiB. At the limit the rows farthest from the newly loaded page leave the viewport and can be requested again. New arrivals update the recent window independently.

When the windows lose contact, show a gap and request `?after=<last-held-seq>` to load the next part in reading order. To go back, use `?before=<first-held-seq>`. Retain a common boundary row across each page load and keep it in place while deferred content settles. Rows can arrive in another thread between two consecutive local messages. Use known overlaps and observed neighbors to distinguish a missing interval from a normal jump in sequence numbers. Returning to the latest view cancels any pending historical read.

### Search committed messages

Only begin a search after the person asks for it. Send `POST threads/{threadId}/messages/search` with a JSON body. The OpenAPI operation is `searchMessages` and has `x-read-only` set to true. It does not submit work, call Pi or create a write receipt. Keep search terms and excerpts out of URLs, referrers, analytics and application logs.

~~~json
{
  "projectRevision": 3,
  "term": "Delivery estimate"
}
~~~

Each request checks the current login, project revision and view grant. An administrator also needs a grant. The search covers only committed user and assistant messages in the selected conversation. It skips drafts, pending requests, review feedback, streaming previews and historical rows containing a team credential marker. No separate index or copy of message text is maintained.

The term must contain a non-whitespace character and fit within 120 UTF-16 units. It is a literal, case-insensitive Unicode match against the original source. Spaces, punctuation and Markdown syntax matter. The client and service both reject a team credential marker. The service returns the first match per message, starting with the newest message.

| Response field | Meaning |
| --- | --- |
| `threadId`, `projectId`, `projectRevision` | Check against the active view before displaying anything. |
| `upper` | Highest message sequence at the start of this search. New commits are visible after a fresh search. |
| `scan.first`, `scan.last` | Newest and oldest sequence examined on this page, both inclusive. These and `upper` are null for an empty conversation. |
| `scan.count`, `scan.bytes` | Number of messages checked and UTF-8 bytes of message bodies examined. |
| `items` | Descending `seq`, with `newer` giving the adjacent newer sequence or null, plus task ID, role, author, creation time and an excerpt. |
| `page.next` | Opaque continuation or null when finished. `page.previous` is always null. |

An empty `items` list can have a continuation. Resend the same body with `cursor` set to `page.next`. Verify the same `upper` and a strictly lower `scan.first` than the preceding `scan.last`. The cursor is bound to the service instance, login, authority revision, project, thread, term and scan boundary. Restart the search after a service restart or a new login. If the project changes, refresh access before searching again.

One request examines at most 256 rows or 1 MiB of message bodies and returns at most 12 matches. The service also checks an 8 ms processing budget between messages after the first. Scheduling, I/O and the current message can take longer. The web client stops on the first matching page, after 12 requests, at a cumulative 8 MiB budget or after two seconds. Further scanning requires another explicit action. Cancel pending requests and clear results when the term, login, thread or worker revision changes.

Excerpt fields `prefix` and `suffix` contain at most 96 UTF-16 units each. `offset` is the zero-based UTF-16 offset of `match` in the original message of length `units`. Render all excerpt fields as text. To open a result, request `GET threads/{threadId}/messages?before=<seq+1>`. Verify that the last message has the selected sequence, task ID, role, author, time and length, and verify the original excerpt at the returned offset. Keep the live tail separate, as with ordinary history paging.

The web client initially renders up to 4,096 UTF-16 units of nearby source plus the match. Longer messages can be expanded without another request. Switching back to the formatted message tries to keep the match in view. Some Markdown syntax and link destinations are visible only in the source.

## Durable writes and tasks

Generate a unique `operationId` of 16 to 90 ASCII letters, digits, underscores or hyphens for each intent. A UUID works. Submit `projectRevision` on all four writes. Retry only with the same operation ID and original inputs. Each successful durable write returns `receipt.operationId`, `receipt.resourceId` and `receipt.replayed`. Receipt lookup is scoped to the member and operation kind. The server rechecks current authority before replay. A replay produces no additional work, audit action or refresh notification.

| Operation | Additional inputs and result |
| --- | --- |
| `POST projects/{projectId}/threads` | Send `title`. Returns the original `id`, `projectId` and `title`. |
| `POST threads/{threadId}/tasks` | Send `message` and optional `due`. For edits, supply either `replacePending` or `retryOf`. Returns task `id`, current `state` and `revision`, including on replay. |
| `POST tasks/{taskId}/decisions` | Send `action` and `taskRevision`, plus `reviewId` when required. Returns the state and revision immediately after that decision, even if later transitions occurred. |
| `DELETE threads/{threadId}` | Include `proof` when required by policy. Deletes shared messages and pending work for everyone. A replay under the same authority confirms the same deleted ID. |

A member may have 100 active tasks across projects. The prompt must contain a non-whitespace character. Its 32 KiB limit includes indentation, trailing spaces and line breaks. Preserve all of them in the submitted message and any retry. A changed message under the same operation ID conflicts. `due` is a future UTC instant expressed as Unix milliseconds. Resolve local clock gaps and repeated times before submission. A scheduled task more than 15 minutes late becomes `missed`. Dispatch commits the user message. Completion commits the assistant reply, up to 192 KiB.

| GET path | Visibility |
| --- | --- |
| `projects/{projectId}/tasks/active` | Your `approval`, `queued` and `running` tasks |
| `projects/{projectId}/tasks/reviews` | Other members’ `approval` tasks if you can approve |
| `projects/{projectId}/tasks/history` | Your `interrupted`, `failed`, `rejected` and `missed` tasks available to edit or dismiss |
| `tasks/{taskId}` | Current state, revision, timestamps and optional cause for the author or an eligible pending reviewer |
| `tasks/{taskId}/prompt?revision=<taskRevision>` | The retained full prompt at that revision, if still authorized |

Each task list accepts an optional `q` for session titles. In `reviews` it also matches the requester's name. The service excludes prompt text and rejection reasons from the search. Only `active` and `history` accept `state`, with one value from that section's row above. For example, `GET projects/{projectId}/tasks/history?state=missed&q=Release` finds missed requests in sessions whose titles contain “Release”.

Filters apply before pagination. A task page's `total` counts all matches in that section. Repeat both filters with each cursor and restart at the first page after a filter change. The summary keeps its unfiltered counts. Its `total` equals the length of `pending` plus `reviews` and `history`.

Load only the selected section’s previews. A list item carries the prompt’s UTF-8 byte count and a preview up to 512 bytes. Before approving **or rejecting** a larger request, fetch and display the complete prompt. Verify its project, thread, revision, preview and byte count. Include its returned `reviewId` in the decision. The marker binds the full read to this reviewer, authority revision, task and task revision. A human still needs to review the text.

Keep an open review attached to its task ID even if new requests push it off the current page. On task changes, hide old previews and full text while checking the individual task’s status. Keep an unchanged task at its previous reading position. Drop the full prompt if it disappears, changes state or is no longer authorized. Re-fetch the body only on a deliberate new read.

On approval projects a different authorized member decides `approve` or `reject`. Approval moves the task to `queued`. The author can `cancel` active work or `dismiss` an unresolved outcome. Cancellation while running records `interrupted` with cause `cancelled`. A stale revision fails if the task started, ended or otherwise changed. Review the latest state before acting again.

Only `reject` accepts an optional `rejectionReason`. Use a single, nonempty line of at most 280 UTF-16 units with no control, formatting or team credential text. The server trims and NFC-normalizes it. A retry must have the same normalized reason. Only the requester can read it through their history page or the retained full prompt. It stays out of receipts, audit records, events, shared messages and model context. Dismissal, a change to the requester's authority, session deletion or worker replacement clears it. A decision receipt retains the digest needed to identify a replay.

The service checks author, approver, project and worker revisions at dispatch and before committing output. Credential and permission changes stop affected work. Running tasks interrupted by a worker disconnect or server restart are never dispatched automatically a second time. A cancellation cannot retract a prompt already sent to a provider.

### Replace a pending request

In the original thread, submit the full edited message with a fresh operation ID and the observed `replacePending` reference. Only the author can replace a request still in `queued` or `approval` that has never been dispatched. Loading the editor leaves the original task active.

~~~json
{
  "operationId": "787586dd-2971-4c22-ad31-d853fd8d93d4",
  "projectRevision": 1,
  "message": "Please use the updated delivery dates.",
  "replacePending": {
    "taskId": "00000000000000000000000000000001",
    "taskRevision": 1
  }
}
~~~

The example requests immediate processing. For scheduled work, send the exact future `due` in Unix milliseconds to keep the original instant or choose a new one. Omitting `due` or sending null removes the schedule. The browser preserves the existing instant until the author changes it. The server checks scheduling rights for both the original and the replacement.

The server checks the author, thread, project, current revisions and task state in one transaction. It cancels the original, clears the old private prompt and inserts a new task with a new ID. The single existing slot can be reused at the 100-task limit. A failed transaction restores the original. The new task follows normal dispatch ordering. An approval project requires a new approval even if the original had already been approved. Read the new task and obtain its own confirmation for long requests. The cancellation and submission activity entries share the request ID.

A competing edit, decision or dispatch can change the revision and return 409. Keep the local edits and reload the task. If a receipt is lost, retry all original inputs, including `replacePending` and the operation ID, unchanged. Never fall back to a new submission automatically. The service rejects requests that include both `replacePending` and `retryOf`.

### Edit and submit a previous request

For an entry in your task history, load the complete text before editing. Keep any unsent draft separate. Explain that an interrupted or failed prompt may already have reached the worker. Clear the prior schedule and let the member explicitly choose whether and when to send. Submit to the original thread ID with a fresh operation ID. The following request asks for immediate processing.

~~~json
{
  "operationId": "e1ab4329-0a4e-4013-bb55-5a56ac32f948",
  "projectRevision": 1,
  "message": "Please check the revised dates.",
  "retryOf": {
    "taskId": "00000000000000000000000000000002",
    "taskRevision": 2
  }
}
~~~

The server checks the author, original thread and project, current authorization, worker and source task revisions. It applies the current queue, permission and approval rules. On success it creates one new task and dismisses the source in the same transaction. This clears the source’s retained prompt and rejection reason. Activity records for both tasks share the request ID. Shared conversation entries remain visible.

If delivery of the receipt is uncertain, repeat **all** inputs unchanged, including `operationId`, `retryOf` and the exact scheduled instant. The original successful receipt remains retrievable after dismissal. A competing edit or dismissal returns 409 if the source is already resolved. An inaccessible source returns 404. Refresh the task before continuing. Never silently remove `retryOf` or submit the draft to a similarly named thread.

In a client that restores an earlier draft, protect it from a second tap or keystroke intended for the previous submission. Require a deliberate edit or resume action before sending that draft. Discarding a local draft does not cancel any request accepted by the server.

Associate delivery state with the thread, project revision and operation ID. A response can arrive while the author is reading another conversation. Keep the error and request ID with the original draft. Distinguish unsent text, an in-flight request and an uncertain receipt. A voluntary sign-out can warn about these separately. Access revocation and forced logout must clear affected local state without waiting for confirmation.

The supplied browser retains local text for up to 256 conversations per sign-in, at most 65,536 UTF-16 units per editor and 4,194,304 units overall including temporarily held drafts. These are editing limits. Sending still requires a valid 32 KiB prompt. An edit beyond the local budget is rejected without evicting another draft or changing a pending operation. No draft text or status is sent for the list badges.

If a deletion event was missed, the browser can reconcile local counts when the member next opens a complete, unfiltered directory. Filtered results and partial pages never establish absence. A delayed response cannot clear drafts created after its request started. A project badge can retain a stale count until the corresponding session list refreshes.

## Completed reply usage

`GET projects/{projectId}/usage?scope=mine&days=7` returns a report for one project revision. The defaults are `mine` and `7`. Use `days=30` for the longer window. The only scopes are

- `mine` requires permission to send and covers the signed-in member's current authority revision. Key resets and permission changes start a fresh personal total. Signing out and back in with unchanged access preserves it.
- `project` requires both the administrator role and access to read that project. It aggregates across members and their prior account revisions. A project contact receives no extra rights. Worker replacement starts a new project revision.

The response includes `projectId`, `projectRevision`, `scope`, numeric `days`, `from`, `asOf` and `items`. The interval runs from 00:00 UTC on the first date through the server's current time. It includes today. Each nonempty date appears once, newest first, with `day` set to 00:00 UTC in Unix milliseconds. No cursor is needed. Keep dates in UTC when formatting on a phone or across daylight-saving changes.

| Daily fields | Interpretation |
| --- | --- |
| `replies` | Completed, committed replies, including replies that reached the output limit |
| `reported` | Replies that supplied a valid token breakdown |
| `priced` | Reported replies with an available positive estimate |
| `input`, `output`, `cacheRead`, `cacheWrite` | Disjoint token counters. Sum the four for reported tokens. With no reports, show usage as unavailable. |
| `estimatedUsdMicros` | Sum of reported estimates in millionths of a US dollar. Null if no price was available. |

Show both coverage counts alongside totals. The worker supplies these estimates. Pricing can be absent, incomplete or out of date. Only the provider can confirm charges. Failed, interrupted and discarded results can still incur charges. The server records one daily update in the same transaction as each committed assistant message. Preview frames, duplicate receipts and delayed worker results do not add usage. Deleting a conversation retains its contribution to daily totals. Reports contain no model name, per-member breakdown, prompt, result, session ID or task ID. Read on demand and refresh explicitly.

## Administrative workflows

All `admin/` operations require a current administrator login. Role, activation and other directory-wide edits require the current `version`. An invitation checks its unique operation and chosen projects. A member PATCH that changes only project permissions checks the member, affected work and selected grants. Send `proof` containing the acting member’s own key when `policy.requireAdminProof` is true, the default. This policy also covers shared session deletion. Worker replacement and remote sign-out always require proof. A supplied key is always checked.

| Operation | Workflow |
| --- | --- |
| `GET admin/status` | Read connection counts, forced viewer resets and the latest maintenance results for this server instance. |
| `GET admin/members` | Read `version`, activated administrator count and a page of entries including activation, grant count, invitation expiry and affected work. |
| `GET admin/members/{memberId}` | Read `version`, `asOf` and one `member`. The result includes activation state and current expiry, without an invitation code. |
| `POST admin/invitations/check` | Recheck a nonempty `initialGrants` selection. The read returns `version`, the administrator’s `memberId` and a list of `invalid` project IDs. Do not include a name, proof or operation ID in this read. |
| `POST admin/invitations` | Send a new `operationId`, the invited `name`, optional `initialGrants` and the required proof. Check `receipt.replayed` before displaying a code. |
| `GET admin/members/{memberId}/grants` | Fetch member details and one page of enrolled projects, including zero masks. Use `?access=granted` to list only current grants. Restart pagination when toggling this filter. |
| `GET admin/members/{memberId}/grants/{projectId}` | Read one enrolled project with its current mask, including zero, the member's impact and the directory version. Use the ordinary member PATCH with one changed project. |
| `PATCH admin/members/{memberId}` | Send the observed `memberRevision` and exact `impact`. Include `grants`, `account`, or both. Submit up to 512 explicit project changes. Unseen grants remain intact on active accounts. |
| `POST admin/members/{memberId}/invitations` | Send `impact` to replace a pending invitation or reset an activated member’s key. The account retains its role and grants. |
| `GET admin/projects` | View enrollment, expiry, revision, contact and presence. Use `?enrolled=true` to select eligible workspaces. On enrolled approval projects, `reviewers` counts activated members with approval rights. Otherwise it is null. |
| `GET admin/projects/{projectId}` | Read the device status, server timestamp `asOf`, directory version, latest enrollment version and the authenticated administrator’s own member ID and permission mask. Retired projects return 404. |
| `GET admin/projects/{projectId}/members` | List activated grant holders and the assigned owner. |
| `PATCH admin/projects/{projectId}` | Add `projectRevision` and `ownerId`. Choose a current grant holder or null. Ownership identifies a contact and adds no grant. |
| `POST admin/projects` | Add `device` and `name` to register a project and receive a 24-hour enrollment code. |
| `POST admin/projects/{projectId}/enrollments` | Add `projectRevision` to replace the registration code of an unenrolled project. |
| `POST admin/projects/{projectId}/replacements` | Add `projectRevision` and mandatory `proof`. Disconnect the old worker, stop pending work, clear grants, contact and snapshots and issue a new code. Conversations remain. |
| `DELETE admin/projects/{projectId}` | Add `projectRevision` to retire the project. Reusing the labels creates a different project. |
| `GET admin/audit` | Inspect ordered activity with actor, action, target, related member, directory version and request ID where available. |

The `impact` object includes `queued`, `running` and a work `revision`. Compare all three. A replaced task can leave both counts unchanged. On a conflict, reload before confirming again. Keep at least one active administrator with an activated key. An administrator cannot self-grant or reset their own key here. Disable an account to withdraw its invitation and clear its grants, administrator role, key and logins. Re-enabling issues a new invitation. Role and grant edits end all of that member’s logins. These changes apply to tasks authored or approved by the affected member.

### Read service status

`GET admin/status` is an on-demand snapshot. A valid administrator session is required even when the server is recovering. Public `/healthz` only confirms that the service can answer a request. The status operation reads the authenticated connections and the two existing maintenance checks. It does not scan task history, trigger a write or start a check.

- `asOf` is the server clock at sampling. `uptimeMs` and all elapsed times use the monotonic clock. Counters restart with the service.
- `viewers` counts open authenticated pages, including separate tabs for the same login. `workers` counts available worker connections, including busy ones. `running` counts turns that have started and are not stopping. A replacement waiting for a previous dispatch to be marked interrupted stays offline.
- `pendingInterruptions` counts projects awaiting that transition. The service retries the database change without sending the old prompt again.
- `viewerResets` counts service-wide requests to refresh subscriptions after an uncertain notification. A single reset can affect several pages. `lastResetAgoMs` is null until the first reset.
- `expiry` tracks the cleanup of expired invitations and missed work. `recovery` tracks the disconnect sweep. Both start in `starting`. A `ready` result includes `lastSuccessAgoMs` and `recoveredAgoMs`, which is null until a retry succeeds. A `delayed` result includes the number of consecutive `failures`, `delayMs` since the first failure and `lastSuccessAgoMs`, which can be null. Durations describe the instant the sample was taken.

### Follow device enrollment

Registering a project, renewing its code or replacing a worker returns an enrollment ticket with the directory `version` at issuance and the selected `projectRevision`. Keep the code in memory only. Before showing it, read `GET admin/projects/{projectId}` with the same administrator login. An earlier response can arrive after a code has been replaced or consumed.

Compare `enrollmentVersion` with the ticket’s `version` and `project.revision` with `projectRevision`. The current top-level `version` can already be higher due to unrelated administration. The service derives `enrollmentVersion` from the latest registration, renewal or replacement in activity. A missing historical entry produces null. A pending code is usable only when both versions match, the project is unenrolled, and `project.expires` matches the ticket's expiry. Discard superseded, expired or consumed codes. Stop showing them if authority is lost or status cannot be verified.

The member and device detail responses use server time in milliseconds. Start a local monotonic clock when requesting status. For a current, pending code, add `expires - asOf` to that start time. If the resulting deadline has already passed, discard the code before rendering it. Hide setup commands at the same deadline, even if no directory event arrives. A later refresh cannot extend the display of the same code. An expired or missing code has a null expiry in the directory and detail responses. The server checks expiry again on every redemption.

After enrollment, `memberId` and `bits` describe the requesting viewer. Other administrators may see different masks. Only offer to open the project when the viewer has the view grant. The ordinary project endpoint checks current access again. The administrative read contains no code, member keys, host keys, file contents or conversation data. Refresh an open enrollment on `directory` changes or reconnection. Progress and workload changes do not require this read.

### Edit one member

Read the target’s grants and preserve the original masks. Each selected project must supply the observed project revision, contact ID or null, previous mask and desired mask. The following grant-only PATCH changes a reader to a contributor. Replace the proof placeholder with the acting administrator’s own key.

```json
{
  "proof": "<member key>",
  "memberRevision": 3,
  "impact": { "queued": 1, "running": 0, "revision": 2 },
  "grants": {
    "00112233445566778899aabbccddeeff": {
      "projectRevision": 1, "ownerId": null, "before": 1, "bits": 7
    }
  }
}
```

Omit `account` to keep the role and enabled state. A different member's enrollment or unrelated administrative edit cannot invalidate that grant-only change. The service checks the login again inside the transaction. A changed recipient, workload, selected mask, device revision or contact rejects the entire write with HTTP 409. Refetch the affected resources and review the new state. Never substitute a newer version into an old confirmation.

To change the role or enable an account, include `"account": { "version": 18, "active": true, "role": "member" }` with the current directory version. To disable it, set `active` to false and omit `grants`. Account changes also check the entire directory version, including the set of active administrators.

Success returns `data.id`, the resulting `memberRevision`, directory `version`, `changed` and `invitation`. Only reactivation returns a new invitation. Identical settings return `changed=false` without revoking sessions or stopping tasks. If the response was lost, read the directory before taking further action.

### Invite with access

Read `GET admin/projects?enrolled=true`. Keep the project revision, current owner ID or `null` and intended permission mask for each selected project. Present these choices for review. An invitation can include up to 512 projects. An example granting read access to one and contributor rights to another follows.

~~~json
{
  "operationId": "new-member-2026-12-26-001",
  "proof": "<acting member key>",
  "name": "Rin",
  "initialGrants": {
    "11111111111111111111111111111111": { "projectRevision": 1, "ownerId": null, "bits": 1 },
    "22222222222222222222222222222222": { "projectRevision": 3, "ownerId": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bits": 7 }
  }
}
~~~

Omit `initialGrants` for a member with no project access. Each mask must be positive and satisfy its prerequisites. Invitations create ordinary members. A role field is invalid. After a directory change, recheck only the selected grants. Ask the operator to reselect or remove any projects reported as invalid. Unrelated activations and invitations do not require re-entering the form.

The write checks the current administrator, the name and every selected project inside a transaction. An ownership change, revocation, invalid mask or replacement worker prevents the whole write. The same transaction records the member, grants and audit entries. Each `invite_grant` entry identifies the workspace and recipient and shares the invitation's request ID.

Generate a fresh operation ID for each intended member. On a lost response, retry only the same operation with the same administrator, name and grants. A new invitation returns `receipt.replayed: false` with `id`, `name`, `memberRevision`, `version`, `grantCount`, `code` and `expires` in `data`. Disclose the single-use code privately. A valid retry returns the original receipt with `replayed: true`, `code: null` and `expires: null`. It cannot reveal or replace the original code. Read the current member before explicitly issuing a replacement invitation. A conflicting request requires a fresh review.

Access becomes effective on first successful sign-in. An expired or disabled account cannot use a prepared key. Changing permissions before activation invalidates the prepared key, and the member must claim again while the invitation is valid. Issuing a replacement invitation retires the earlier code and key while preserving the current role and grants. Review those grants before renewal. Removing or replacing a project clears its assignments even for members awaiting activation. A future workspace with the same name receives no access from the invitation.

Invitation creation, enrollment and administrative changes do not have durable operation receipts. If a response is lost, re-read current state. Replace an unreceived ticket as needed. The server cannot retrieve previously issued secrets.

## Viewer events

Connect to `/team/v2/events` without a query or WebSocket subprotocol. Read and write UTF-8 JSON text messages. A large preview can span multiple WebSocket frames. Parse the assembled message once. Verify the server’s `hello` fields `mode=team`, `channel=viewer`, `version=2` and `teamId`. Send `authenticate` with `token` set to the session token. Wait for `ready` with `seq=0`.

Subscribe after authentication and each selection change. Use a strictly increasing `watchId` on this connection. For the home screen use null IDs and `administration=false`. The administration screen requires an administrator and both IDs null. A thread requires its project. Include `devices=true` while displaying signed-in devices and wait for acknowledgement before reading `me/sessions`. The first and last viewer connections on another login of this account then refresh `logins`. Omit the flag when the panel closes. This example resumes a retained prefix.

~~~json
{
  "type": "subscribe",
  "watchId": 4,
  "projectId": "00000000000000000000000000000004",
  "threadId": "00000000000000000000000000000005",
  "administration": false,
  "resume": { "taskId": "00000000000000000000000000000002", "offset": 128 }
}
~~~

Every subsequent server message advances `seq` by exactly one, including `pulse` and obsolete acknowledgements. Verify sequence before ignoring an old watch. A gap, invalid position or unexpected target requires a new subscription on a new connection. Subscribe before reading the selected resource. Coalesce changes during a read into one follow-up. On reconnect re-read current state because event sequences restart.

| Event | Client action |
| --- | --- |
| `subscribed` | Match the latest watch and selection. Check `available`. A null `preview` removes the old preview. A preview at offset zero replaces it. Otherwise append only to the same task’s exact UTF-8 byte offset. |
| `progress` | Append `text` only for the selected project, thread, watch, task and offset. Render against the matching `running` task. The server coalesces fragments. Never count JavaScript characters as bytes. |
| `change` | Refresh the named resource. `messages` also invalidates the thread list. Refresh the task summary and visible task pages when `tasks` is true. `removed` clears that thread and its drafts. |
| `access` | On `revoked=true` clear that project’s views, requests, preview and drafts immediately. Refresh the project list. |
| `pulse` | Record liveness. It carries no project data. |

The remaining `change.resource` values are `projects`, `project`, `files`, `threads`, `tasks`, `logins`, `directory`, `workers`, `workload` and `audit`. Administrative notices carry no project content. A `workers` notice refreshes online indicators in the administrator’s project list and enrolled device view. Pending codes, invitations and permission reviews remain valid. A `workload` notice tells administrators to refresh visible work counts, permission reviews and activity. It does not invalidate device listings or registration codes. A `directory` notice invalidates all of those views. The service resolves current access before fanout. A viewer may resume one bounded preview. The authoritative result arrives through the committed conversation.

A `files` change goes to viewers subscribed to this project with file access. It includes only the project ID alongside the event metadata. Immediately hide stale file text and cancel pending file and project reads. Fetch `GET projects/{projectId}` again. Reject responses from before the change, including when multiple changes arrive during a slow read. An unchanged file keeps its ID. If the name now points to another ID, offer a fresh read. Do the same access check after reconnection.

For `resource: "tasks"`, the optional flag `addedOnly: true` means a new submission left all existing tasks unchanged. Refresh the summary and visible lists. An open task can keep its verified status. Without this flag, recheck the open task as well. A replacement, resubmission or decision always requires that check. When grouping notifications, keep any pending status check. A reconnect still requires a fresh read. This hint carries no task, member or session identifier and grants no permission to act.

A new or withdrawn review can trigger `projects` for eligible home subscriptions. This event carries no project or task identifiers. A change in whether an author has another reviewer triggers `project` for affected open projects.

## Enroll and operate a worker

Only a local, non-browser worker can call `hosts/` operations or open the worker channel. Requests with an Origin header are rejected. Verify the team via `GET service`, then call `POST hosts/inspections` with `code`. Show the returned `operator`, project, device, team, snapshot names, approval policy and proposed initial grant to the device owner.

Both `POST hosts/inspections` and `POST hosts/confirmations` have `x-read-only` set to `true`. Their request bodies keep private inputs out of URLs. Repeating either lookup does not consume a code or change enrollment.

After local confirmation, generate a `pth1` host key and persist it in a private staging file. Send `POST hosts/enrollments` with `projectId`, `code`, `hostKey`, `approval`, `grantOwner` and `files`. A true `grantOwner` grants all rights and assigns the requesting administrator as contact. The local operator can decline that initial grant. If the response is lost, verify the staged key via `POST hosts/confirmations` with `projectId` and `key` before retrying enrollment.

The CLI’s `enroll --resume` checks the private record and original origin before connecting. It checks `GET service` for the expected team before sending the host key. A successful confirmation must return the original project ID. Revalidate the local directory and staged record before activation. A confirmation alone cannot grant access, consume a code, submit snapshots or rebind a project.

A snapshot contains a unique approved basename and UTF-8 text. The limits are 16 files, 96 KiB each and 384 KiB total. Select and inspect them locally. Hidden paths, links, common credential filenames and recognizable private key material are rejected. Manually review all content. Files are static snapshots and are excluded from automatic Pi context.

### Publish an updated set of snapshots

Only the currently enrolled worker can publish. Verify the team via `GET service` before supplying the host key. The two operations below use the OpenAPI `host` security scheme. Send `Authorization: Bearer <host-key>` from the local operator client. A member session, an administrator key, another host's key or a browser Origin cannot be used.

1. Read `GET hosts/{projectId}/snapshots`. The response contains the project, an opaque `snapshotRevision` and the file list. Each file has an ID, basename, UTF-8 byte count and lowercase `sha256` of the UTF-8 content. No file bodies or local paths are returned. Never resolve server-provided names against local disk.
2. Build the full desired set from locally selected files. Show the device owner the additions, changes, removals and retained names. Obtain explicit approval for the exact project, versions and contents. An empty list removes every shared snapshot.
3. Send `PUT hosts/{projectId}/snapshots` with the project's current `projectRevision`, the inspected `snapshotRevision` and all desired `files` as name and content pairs. The response returns the resulting inventory and `changed`. Compare the names, sizes and hashes with the approved set.

~~~json
{
  "projectRevision": 1,
  "snapshotRevision": "00000000000000000000000000000012",
  "files": [{ "name": "README.md", "content": "Current project notes\n" }]
}
~~~

This PUT is state-based and marked `x-idempotent`. When the content already matches, it returns `changed: false` under the current host and project revision, even if the previous response was lost. It does not take a member operation ID. A different set with an obsolete revision returns 409. Re-read the inventory and obtain fresh approval. After an uncertain response, compare the inventory before any new publication.

One transaction changes the selected files and records `publish_files` in activity. Changed files get new IDs. A removed or superseded ID returns 404. No local files are deleted. The project revision, grants, worker connection, approval policy, ongoing tasks and usage remain intact. Keep the activity records with the database because their publication order distinguishes successive versions, including repeated empty sets.

### Run a turn

Connect to `/team/v2/worker`. Verify `hello` as above with `channel=worker`. Authenticate with the host key in `token` and a fresh 32-hex `instanceId` per worker process. Keep that ID for reconnects by the same process. Verify the project ID and revision in `ready`.

1. The server sends an `offer` with `taskId` and `projectRevision`. Send `claim` with the task ID. Wait for `run` or `skip`. Only `run` authorizes execution. It contains the message, thread and up to 96 KiB of context from the last 24 shared rows. User messages without a committed reply are skipped, including cancelled, interrupted and failed requests.
2. Run at most one task per project. Send `progress` with `taskId`, `offset` and nonempty `text`. Start at zero and advance by each fragment’s UTF-8 bytes. Keep the complete preview within 192 KiB.
3. On `abort` stop execution and return a terminal `result`. Send a `done` result with the complete `text` and optional `stopReason` of `length`, an `interrupted` result, or a `failed` result with the documented issue. Never include raw provider errors.
4. Wait for `settled`. A disposition of `committed` means the supplied terminal state was recorded. `failed` reports a rejected output and `discarded` reports an obsolete result. Never retry a dispatched provider call because its connection failed.

For a `failed` result, send only the task ID and a fixed `issue` alongside `type` and `state`. The worker maps Pi failures locally. Keep provider messages, credentials, request bodies, and endpoint details off this channel.

| Issue | What to check |
| --- | --- |
| `provider_proxy` | The worker's proxy denied the connection. Check outbound network policy. |
| `provider_connection` | Check the worker's connection to the model service, DNS and timeouts. |
| `provider_access` | Check the worker's model ID and account permissions. |
| `provider_rate_limit` | The service is limiting requests. Wait before sending again. |
| `provider_quota` | Check the model account's quota and balance. |
| `provider_unavailable` | Check model service availability. |
| `provider_context` | Shorten the message or start a new conversation. |
| `response_too_large` | Ask for a shorter reply. |
| `invalid_result` | Check worker output and protocol compatibility. |
| `worker_failed` | No more specific classification was available. Check the worker locally. |

These codes describe the observed failure. They do not authorize automatic resubmission. A provider can have processed a request even if the worker lost its connection before receiving a reply.

Only a `done` result may contain `usage`. Include all four disjoint nonnegative integer counters and `estimatedUsdMicros`. At least one counter must be positive. Omit `usage` if counters are absent, all zero or inconsistent. If pricing is missing, nonpositive or outside the supported range, set `estimatedUsdMicros` to null. The included worker rounds positive estimates to the nearest millionth of a US dollar. A rounded zero is unpriced. The limits per counter and per reply are `x-limits.tokensPerComponent` and `x-limits.usdMicrosPerReply`. Example usage object

~~~json
{"input":118,"output":17,"cacheRead":5,"cacheWrite":0,"estimatedUsdMicros":309}
~~~

Authenticate within eight seconds. Claim and abort handshakes have 15-second deadlines. Healthy running work has no model timeout. The server sends heartbeats every 25 seconds and terminates slow sockets when a pending message would take their send backlog over 1.5 MiB. Close code 4001 requires new authentication, 4002 denotes invalid protocol and 4009 indicates a conflicting worker. Use bounded backoff on transient failures.

## Storage and verification

Schema v5 migrates versions 1 through 4 transactionally. Existing completed replies with a retained assistant message count as unreported. Take a private backup before upgrading. Restore rotates identity and clears authority, including old logins, grants and worker keys. Follow the [recovery procedure](90-private-team-mode.md#storage-and-recovery) to re-enroll workers and members.

The server operator can [preview and explicitly clear inaccessible task copies offline](90-private-team-mode.md#inspect-or-clear-inaccessible-task-copies). This operation has no network endpoint. It preserves the request fingerprints, approval records and revision guards needed for receipt replays. A successful cleanup adds a `clear_private_tasks` activity entry without including any prompt or recipient name. Existing backups and messages are unchanged.

Developers edit [the route table](../team/protocol/contract.mts), [models](../team/protocol/models.mts), [socket frames](../team/protocol/events.mts) and [schema helpers](../team/protocol/schema.mts). Run `node team/protocol/sync.mjs` to regenerate the standalone service JavaScript and browser TypeScript. Check that the exported wire contract, generated copies and handlers agree.

~~~sh
node team/protocol/sync.mjs --check
node --test test/team-*.test.*
node test/labs/team-scale.mjs --rounds 3
node test/labs/team-audit.mjs --records 55000 --rounds 6
~~~

The scale lab creates a disposable database with synthetic members, grants and 55,000 tasks. It checks streamed text with 12 simultaneous loopback viewers, then delivers a 192 KiB update to 64 viewers with different subscription sequences. The `sequences` field counts distinct pairs of watch and event numbers. The `copies` and `encodedBytes` fields count distinct outgoing body buffers for that update. They exclude short per-viewer JSON tails, protocol headers and transport buffers. Every viewer receives the full message, and the server checks the complete size against that viewer’s backlog before sending any part. The lab also reports directory, queue, task-list and delivery measurements. It uses no existing team profile or model account.

The audit lab runs sparse activity searches while another member opens the project list. It measures both HTTP requests. Add `--browser` to check that an event stays in place as new activity arrives.

Run browser measurements from a disposable checkout after building the matching production `ui/`. Provide Playwright Chromium or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to a local Chromium binary. The browser lab uses a 390 × 844 viewport with optional emulated CPU and network limits. Try `markdown`, `code`, `plain` and `unicode` replies. Input and frame observations include automation overhead. Compressed asset sizes are local gzip estimates.

~~~sh
node test/labs/team-browser.mjs --rounds 2 --cpu 4 --latency 35 --kib 160 --shape markdown
node test/labs/team-workload.mjs --rounds 3 --cpu 4
node test/labs/team-history.mjs --mode reader --turns 120 --kib 64 --cpu 4
node test/labs/team-history.mjs --mode paging --turns 120 --kib 64 --cpu 4
node test/labs/team-history.mjs --mode search --turns 120 --kib 64 --cpu 4
node test/labs/team-audit.mjs --browser --cpu 4 --writes 48
~~~

The workload lab runs six independent synthetic workers and members while a foreground phone types and reads. It checks accepted reply counts and reports latency percentiles. Use `--usage-reads` to include repeated project report requests. These are measurements on the current machine, with no external models or profiles.

The history lab measures a phone kept on an earlier question as new replies arrive. It checks reading position, visible gaps, bounded message counts and draft retention. Reports include browser heap after garbage collection, long tasks, submission through rendering and text input through two animation frames. Use `--mode following` for a phone that stays at the end. Use `--mode paging` to navigate from the newest page to the oldest and back, checking every boundary and every message sequence. Use `--mode search` to locate a sentence in the second reply and verify the highlighted source, request count and transferred bytes.
