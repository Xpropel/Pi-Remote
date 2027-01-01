# Private team setup

[简体中文](90-private-team-mode.zh-CN.md)

One private group can share a set of projects. Everyone uses the same web or mobile app. **Personal** remains the default on a fresh installation. **Team** has its own server, database, login keys and Pi workers. A personal relay can run on its own.

Use this only with a trusted server operator, administrators and device owners. Team messages, queued text and shared file snapshots are readable on the team server. HTTPS protects transport. Personal encrypted rooms remain in the personal service. Keep sensitive or end-to-end encrypted work there.

Put member keys and codes only in the designated fields. The app blocks recognizable team credentials in shared text and keeps the previous message draft if you paste one by mistake. Check the draft before sending. Other secrets can still be shared accidentally. If you exposed a key, ask an administrator to reset it immediately.

## Sign in as a member

1. Open **Team** on the sign-in screen. If already in a personal account, use **Settings → General → Switch server** to return to sign-in. The web page served by the team server opens in Team mode.
2. Enter the team's address, such as `192.168.1.20:8443` or `https://group.example.net`. A bare address uses HTTPS. Check the displayed destination with the administrator.
3. The first time, choose **Claim a key with an invitation**. Enter your invited name and single-use invitation code. Save your member key in a password manager while it is displayed. Choose **I saved my key**, then **Sign in to team**.
4. On later visits enter the address and **Member login key**. The server identifies the account and determines the role. You do not select a user or role. Projects included in the invitation appear after sign-in. If the list is empty, ask an administrator for access.
5. **Sign out** returns to the two sign-in modes. Select a different address or enter another member's key to change accounts. The recent team list saves addresses only. Signing out of one device leaves other devices signed in.

If you paste an invitation code into the member key field or a member key into the invitation form, use the **Move** button to transfer it to the correct field. Check the server address first. This step stays on your device and does not submit the form. Changing the address clears the input. Choose your language before claiming a key. The language selector is disabled while the app is connecting or showing a new key.

Drafts and retry details stay in memory for this sign-in. Save any text you need before leaving or reloading the page. If you choose **Sign out** with drafts or unconfirmed requests, the app shows separate counts. Cancel to review them, or confirm to clear the local copies. Signing out does not cancel work already accepted by the server. Revoking access or ending a sign-in from another device clears local data immediately.

An invitation and the matching name let the holder claim a key. Send these privately and verify who received them. **Sign in with the new key within 15 minutes** and before the 24-hour invitation expires. This first sign-in activates the key and uses up the invitation. If no key appeared, claim again with the same invitation. Only the latest candidate can activate. If you saved the key but sign-in was interrupted, try signing in again with that key. The server may already have activated it. Once activated, the key remains valid until reset or disabled. The server stores credential digests and cannot display a lost key.

**New device or lost key?** Team sign-in has no default password. On a new device, use the same address and saved member key. If the key is lost, ask an administrator to reset it and privately send a new invitation. A reset ends the old sign-ins and keeps the account’s role and project permissions. If no administrator can sign in, follow the administrator recovery steps in the backup section below.

Open **Signed-in devices** in the header to see your own sessions and identify this device. Platform and connection state are hints. One phone can have several logins, including an offline entry if you retried after losing a sign-in response. To end another login, select it and confirm with your current member key. If the key was exposed, ask an administrator to reset it as well. Anyone who still has a valid key can sign in again.

The Team landing page loads its own sign-in screen without restoring a personal login. On that site, switching to **Personal** keeps `?team=0` in the address so reloading stays in the selected mode. Personal invitation and pairing links still open Personal. If an update leaves a page unable to load part of the interface, check the connection and select **Reload**. A Team reload requires signing in again.

## Start a team server

Use a separate OS account and data directory. Use Node.js 24 LTS, or a release supported by both the project and Pi. Use the same code revision for the server, web app and worker. In an extracted **relay release archive**, run `npm run setup:runtime` with Node.js and npm installed. It verifies and installs the bundled dependency offline. The web app is already built. Continue with the `init` and `serve` commands below for a new team. An existing team only needs `serve` after the upgrade checks.

For a **full source checkout**, run all five commands on the server for a new team.

```sh
npm ci
npm --prefix ui ci
npm --prefix ui run build
npm run team -- init --name Studio --admin Lin
npm run team -- serve
```

Save the initial administrator's member key when printed in the interactive terminal. For noninteractive initialization, add `--out /private/owner.ptkey` to write a **new** private file. Put secrets and backups outside both the checkout and any served directory. Sign in on the same computer at `http://127.0.0.1:8443`. The default data directory is `~/.pi-remote-team`. Use the same `--data DIR` on each server command if you change it. On Unix, the data directory and database files must be owned by the service account with mode 0700 / 0600 and a single link (`nlink === 1`). On Windows, private file, directory, and database isolation relies on NTFS ACLs.

For `init`, `restore` and `recover` with `--out`, leave the destination in place until the command exits. If it reports `output_changed`, check the directory and choose a new output file. If it reports `output_unconfirmed`, retain both the new file and the previous credentials privately. The database may already have committed. Check the current team's state before repeating the command.

### Phone or another computer

Loopback addresses on a phone point back to the phone. Use a private network address or a private DNS name reachable from that phone. Choose one of the following.

- For direct access, use a certificate trusted by all clients that covers the IP or DNS name. Bind to the intended private interface and limit the firewall to trusted devices.

```sh
npm run team -- serve --listen 192.168.1.20 --port 8443 \
  --cert /private/fullchain.pem --key /private/privkey.pem
```

- With a TLS reverse proxy, run `npm run team -- serve --public-origin https://group.example.net` and proxy that dedicated origin to `http://127.0.0.1:8443`. Forward the original `Origin` and `Authorization` headers. Enable WebSocket upgrades for `/team/v2/events` and `/team/v2/worker`. Preserve paths and JSON bodies, including DELETE. Disable API caching and avoid logging credentials, request bodies or search terms.
- Forwarded IP headers are ignored by default. Login and WebSocket failures have separate rate limits per address. Confirmation key failures count against the acting member. Use `--trust-proxy` only when all requests arrive through a trusted proxy that appends the client address to `X-Forwarded-For` and overwrites or strips untrusted `X-Real-IP`. Block direct connections to the service port in that configuration.

Open the team origin in a browser or enter its address in the app. The server accepts its own web origin and bundled mobile clients. If a separate trusted Pi Remote web app serves the login page, add `--allow-origin https://viewer.example.net` to the team server command. Repeat for each trusted origin. Use the team site directly when no separate origin is needed. Never disable certificate verification. For a private CA, install trust on each client and set `NODE_EXTRA_CA_CERTS` for the Node worker as appropriate.

## Add the first project

1. As an administrator, choose **Set up projects** on an empty home screen. If nothing has been registered, the registration form opens directly. Otherwise use **Manage members → Projects → Register project**. Choose a device label and project name. Confirm using your own member key. Send the one-time **enrollment code** privately to the device owner. It cannot be used for member login.
2. On the device, use a dedicated restricted OS account. In a separate checkout run `npm ci` and install Pi with `npm install -g @earendil-works/pi-coding-agent`. The worker requires Pi 1.10.0 or newer installed by npm on PATH. Pi 1.10.0 requires at least Node 22.19.
3. Use a new private host directory for this project. Run the command below. Check the displayed server address, then paste the code at the hidden prompt and press Enter. Verify the team, requesting administrator, device, project, files and initial permissions. Only then type `yes` and press Enter. Both inputs are hidden.

```sh
npm run team -- enroll --server https://group.example.net \
  --host-dir "$HOME/team-hosts/atlas"
```

- **Nobody gets project access by default.** An administrator can grant access to other people. If there is only one administrator and they should get full access, the device owner can add `--grant-owner` to this command. Verify the requester’s name first. This assigns the **requesting administrator** as contact and grants all seven permissions on this project.
- No workspace directory is needed for text chat. To share a snapshot, add `--root "$HOME/work/atlas" --share README.md`. Repeat `--share` for other approved files relative to the root. Review the contents first. Up to 16 UTF-8 files, 96 KiB each and 384 KiB total are allowed. Names must have distinct basenames. Hidden paths, links and common credential files are rejected. Check files manually for other sensitive information. Local edits stay private until you publish an update.
- Add `--require-approval` to require a different authorized reviewer for every message, including scheduled ones. Have at least two members with the right grants before enabling it.
- For automation, place the code in a private file outside the workspace, with mode 0600 on Unix. Add `--code-file "$HOME/atlas.ptcode" --confirm PROJECT_ID` using the exact verified project ID. Delete the spent file after enrollment. Never put a code in the command line or shell history. If an unused code is lost or expires, choose **New enrollment code**.

**Device setup command** shows a copyable command for a POSIX shell or PowerShell. It uses a new private directory under the device user’s home folder and excludes the code and optional permission flags. If the device is on a different computer, replace a loopback address with the trusted team HTTPS address.

Keep the registration window open to follow the result. If another administrator issues a replacement code or retires the project, the old code disappears. After the device is verified, **Open project** appears only if your current account has access. The worker can still be offline until Pi is configured and started.

### Update shared files on the enrolled device

The device owner can update the shared snapshots while Pi is running. Members keep their permissions and sessions. Running work and scheduled messages continue. The server cannot browse the device or request a local file.

Use the existing host directory. First inspect what is shared. Then preview the complete replacement list, including any files you want to keep.

```sh
npm --silent run team -- snapshots --host-dir "$HOME/team-hosts/atlas"
npm --silent run team -- snapshots --host-dir "$HOME/team-hosts/atlas" \
  --root "$HOME/work/atlas" --share README.md --share docs/plan.txt --check
```

**Omitted files will stop being shared.** Check `added`, `updated`, `removed` and `kept`. To approve, repeat the second command without `--check` and confirm in the terminal. For a noninteractive run, replace `--check` with `--confirm CHANGE_ID`, using the exact `confirmation` value shown in the preview. If anything has changed, review a new preview.

To withdraw all snapshots, use `snapshots --host-dir "$HOME/team-hosts/atlas" --clear --check`, then confirm the removal the same way. The local files stay in place. If the result is uncertain, run the inspection command again. Members with an open file can select **Open updated file** when its contents change. Prior copies cannot be recalled.

### Recover an interrupted enrollment

The worker saves a private `host.pending.json` before asking the server to consume the enrollment code. If the result is uncertain, keep the private directory intact and run the following verification. Use the original server address. No code is required.

```sh
npm run team -- enroll --server https://group.example.net \
  --host-dir "$HOME/team-hosts/atlas" --resume
```

This checks whether the same team and project have already accepted the stored key. On success the worker activates that key locally. The check cannot enroll a new device, grant permissions or publish files. If the server cannot confirm the device, check with the administrator. A never-accepted enrollment can be retried with the original code and settings. Keep the private files confidential and upgrade the worker and server together.

If the host directory has been lost, an administrator can use **Projects → Replace device**, verify their own member key, and give the replacement enrollment code to the device owner privately. This preserves shared conversations, disconnects the old worker, stops unfinished work and clears grants and file snapshots. Verify the new host, then regrant access deliberately. **Revoke project** retires the project instead.

### Configure Pi on that device

Use only the dedicated Pi profile created inside the host directory. From a trusted folder, choose a provider you use. The following POSIX shell example uses a provider's interactive API key prompt. Replace `PROVIDER` and `MODEL_ID` with the provider name and exact model ID. For custom endpoints use Pi's `models.json` in the same dedicated profile. Do not store credentials in the command line or an application screen.

```sh
PI_CODING_AGENT_DIR="$HOME/team-hosts/atlas/pi" pi auth login PROVIDER --api-key
npm run team -- host --host-dir "$HOME/team-hosts/atlas" --model PROVIDER/MODEL_ID --check
npm run team -- host --host-dir "$HOME/team-hosts/atlas" --model PROVIDER/MODEL_ID
```

On PowerShell set `$env:PI_CODING_AGENT_DIR` in a dedicated shell for the login command and close that shell afterward. The host command also accepts the dedicated profile's `defaultProvider` and `defaultModel` when `--model` is omitted. Its offline check verifies the configured model ID without sending a message. It cannot verify a provider's balance or availability.

For a custom provider managed by a secret manager, set `"apiKey": "$PI_REMOTE_TEAM_MODEL_API_KEY"` on that provider in the worker's `pi/models.json`. Inject `PI_REMOTE_TEAM_MODEL_API_KEY` into the **worker** process for both `--check` and normal use. The worker forwards that variable to Pi only when the selected provider requests that exact reference. A missing value stops setup with `model_key_required`. Keep the value out of the team server, the app and the command line.

Leave the team server and worker running. The worker starts a fresh, text-only Pi process per turn with an empty working directory. It forwards the current prompt and up to 24 recent messages within a 96 KiB history budget (truncating the latest message on a UTF-8 boundary when that single message exceeds 96 KiB). It does not automatically send file snapshots to Pi. The bundled `team/private-prompt.mjs` extension sets the complete system prompt so Pi does not append the local working directory. The worker checks that this extension started before sending a message, including after an offline model check. Apart from the optional dedicated model key, only `NODE_EXTRA_CA_CERTS`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and their lowercase variants), and on Windows `SystemRoot`, `WINDIR`, `ComSpec`, and `PATHEXT` are forwarded alongside the isolated `PATH` and profile paths. Tools, user-installed extensions, MCP, skills, context files, terminal access, `HOME`, and personal `PI_*` or provider credentials are disabled or excluded. Use a dedicated OS account for filesystem isolation (and NTFS ACLs on Windows).

The worker skips ordinary log lines. It rejects a single Pi event larger than 12 MiB or a text reply larger than 192 KiB. The affected task fails and the worker can accept the next one. These byte limits do not set a time limit on a running model.

The first real prompt may consume model credit. In **Shared projects** check the device and project names, create a session and send a short message. If the project is absent, check the grant and enrollment. If it is offline, check the worker's connection and certificate. If a turn fails, open **Tasks → History** and check the [reported cause](team-api.md#run-a-turn). A connection error can occur after the provider received your message. Review the task and resolve the problem before using **Edit request → Send again**.

## Invite and manage members

Use **Manage members → Invite member**. Enter the name, then use **Choose projects** to assign permission templates across enrolled workspaces. Choose **Done**, review each project and its exact permissions, and confirm the invitation with your own member key. Leaving the selection empty creates a member with no project access. For one project, use **Project access → Grant access → Invite member** and choose a template. Privately share only the server address, invited name and invitation code. The member can open the assigned projects on first sign-in.

An unclaimed invitation expires after 24 hours. If you change access after a member claims a key but before their first sign-in, they must claim again. Before using **New invitation** or **Reset login key**, review the retained role and grants. To withdraw all access, disable the account. Other administrators can invite different people at the same time. A change to an unrelated account keeps your draft and project choices. If a selected workspace changes owner or computer, remove it or select it again before submitting.

If the reply was lost, retry the same invitation in the open form. The server can confirm an existing member without creating a duplicate. It cannot show the original invitation code twice. Check whether the member has already signed in. If they still need a code, review their access and explicitly choose **New invitation**. This retires the earlier code.

To change an existing account, select a member, edit the role and permissions for each enrolled project, then choose **Review changes → Apply changes**. Compare **Current permissions** with **Proposed permissions**. Check the count of affected work, including approvals.

Two administrators can update project access for different people at the same time. If the member, affected work, device or project contact changes during review, reopen the member and check the latest details. The server applies all selected changes together. Role changes and account activation or suspension require an up-to-date directory.

| Permission | Required permissions | Scope |
| --- | --- | --- |
| View conversations | View | See shared sessions, messages and results on one project |
| Send messages | View, send | Submit text and cancel one's own pending work |
| Start sessions | View, send, start | Create a new shared conversation |
| Open shared files | View, files | Read only the snapshots shared at enrollment |
| Schedule messages | View, send, schedule | Schedule a single message using the client's local time |
| Approve requests | View, send, approve | Approve or reject another member's request |
| Delete sessions | View, delete | Confirm deletion of shared history with a fresh key check |

Use **Permission template** for common combinations. The editor adds prerequisites and removes dependent actions automatically. Filter projects by device or name, or select **Granted projects only** to inspect current access. Review changes across pages before saving. Only the grants you edit are submitted. The server independently checks every action. Administrator privileges cover membership, registration and **Activity**. Project access always requires a grant. Keep at least one enabled administrator with an activated key.

Open **Projects → Project access** to see active members with a grant and assign a **Project owner**. This identifies a contact. Changing the contact leaves everyone’s permissions intact. Removing the contact’s access, resetting their key or replacing the worker clears the assignment.

In **Activity**, search by member, project or the action as shown on screen. Try **Signed in**, **Shared files updated** or **Access denied** in your interface language. A name that matches an action can return both kinds of results. Each event appears once. If the server rejects a change, paste the complete request ID shown with the error to look up the reason. Each ID identifies one HTTP attempt. Older activity may lack this field.

On the first page, scroll down or select a request ID to hold the events you are reading. Scroll back to the top to resume updates. **Older** pages stay in place even at the top. When new events arrive, **Jump to latest** returns to the first page with your current search intact.

In **Manage members → Activity → Service status**, administrators can check online workers, running tasks, open pages and pending recoveries. Use **Refresh** to update the snapshot. Separate tabs count separately. One viewer reset tells all open pages to reconnect after a missed notification. Counts and recovery times apply to the current service instance.

If task expiry or worker recovery is delayed, check free disk space and database write access. The service retries automatically. A replacement worker can stay offline until the previous task is marked interrupted. Check the task history before sending the same prompt again.

To manage access from the project, choose **Grant access**, find the member and pick a permission template. Use **Edit access** beside an existing member to adjust just this project. The confirmation also shows any queued or running work in other projects that the account change would stop. Finish or cancel a pending owner change before editing permissions. On approval projects check the **Active reviewers** count. One reviewer can decide other members’ requests but cannot approve their own.

The server asks for the acting member’s own key to confirm administrative writes and shared session deletion. An explicit `requireAdminProof: false` in the [server configuration](../team/config.example.json) relaxes these prompts. Server-side role, grant and version checks still apply. Replacing a worker or signing another device out always requires your key.

- **Permission or role change** signs the affected member out on all devices. An activated member can sign in again with the same key. The server stops queued and running tasks authored or approved by this member, requests cancellation at the worker and rejects late results. A later grant cannot revive these requests.
- **Reset login key** revokes the previous key, open logins and outstanding invitations issued by that member. The account keeps its role and grants. Send the replacement invitation privately. To withdraw a pending invitation or retire a member, disable the account. Disabling clears its grants, administrator role and key. Re-enabling issues a new invitation. Choose access explicitly.
- **Revoke project** disconnects the worker, removes grants and snapshots and blocks outstanding work. Reusing its old labels creates a separate project. Previously viewed content and work that reached Pi cannot be taken back.
- **Tasks** shows pending messages, approval requests and failed or interrupted work. The server checks access at dispatch and before delivering output. A scheduled message over 15 minutes late is marked missed. If a dispatched turn loses its worker, review the outcome before retrying. It will not be automatically dispatched again.

### During a conversation

- Use **Older** and **Newer** to browse the project's sessions. Your selected conversation and unsent draft stay open as you page through the list. Returning to the list restores your previous position when possible. **Earlier messages** loads older parts of a long conversation.
- Reading an earlier reply holds your place as new messages arrive. The browser keeps nearby pages and live output in memory. Select **Earlier messages** to go back, **Load** between pages to continue in order, or **Jump to latest** to return to live output. Browser search covers the loaded messages. You can load other pages again.
- To find text across this conversation, select the magnifying glass beside its title. Type a phrase and choose **Search**. Typing stays local until you submit the search. The team server checks sent messages and replies you can read. Choose **Search earlier messages** to continue. **Newer** returns through the results from the same search, even if someone has replied in the meantime. Choose **Search again** to include new replies. Opening a result highlights the original text, including any Markdown. Choose **Expand** for the complete source or **Show formatted message** for the rendered reply. The search leaves your draft intact. While reading the highlighted source, choose **Search results** to return to the selected row. Closing search, showing the formatted message, jumping to the latest reply or switching sessions clears the search.
- If the live reply is interrupted, the app marks the gap and checks the saved conversation again. A missing fragment can change the meaning of a sentence. Check the completed reply before acting on it.
- If the connection to the team service drops, keep editing your message or session title. Submit it yourself after reconnection. A pending deletion confirmation closes and clears its key. If only the worker is offline, the team service can still queue your messages.
- If the app cannot confirm a submission, choose **Retry** to send the exact same request. The server creates the message or session only if it hasn't already done so. For session creation, stay in the same dialog. A fresh dialog can create a separate session with the same title. **Discard** removes only the local draft. Check **Tasks** to cancel any accepted work.
- Project and session lists mark local drafts and deliveries. **Sending** means a request is in progress. **Unconfirmed** means you still need to check the receipt. **Not sent** means the service rejected the request. Open the original conversation for its error and any request ID. An attempted edit beyond the local draft limit leaves the previous text in place. Shorten the message or clear another draft before trying again.
- If you edit a rejected request while waiting for another receipt, the earlier request stays separate. After sending the revised message, choose **Review unconfirmed request** to recover the earlier receipt.
- In **Tasks**, switch between **My tasks**, **Reviews** and **History** when several sections have work. Each has its own total and **Older** and **Newer** controls. Use **View full request** before deciding on a long prompt. **Open session** shows the shared context. Changing an approver's permissions refreshes affected team members' open task lists.
- On **Shared projects**, choose **Reviews** to find requests you can decide across all project pages. Select a project to open its review queue. If nobody else can approve your messages, ask an administrator to assign another reviewer. You can cancel a waiting message from **My tasks**.
- Use **Add a reason** before rejecting a request to explain what needs to change. Only the requester can read the saved reason in **History**. Dismissing the task clears the reason and the retained prompt. A key or permission change for the requester also clears the reason.
- To change a request that is queued or awaiting approval, open **My tasks** and choose **Edit request**. For a long message, open **View full request** first. The original can still run while you edit. Review the message and time, then choose **Replace request**. A replacement keeps the scheduled instant unless you change or remove it. Projects that require approval send the new version back for review.
- If the original starts running or changes on another device, your edits stay in the editor and replacement is disabled. Use **Select edited text** to copy your changes before you **Cancel editing**. Your earlier draft returns when you cancel or successfully replace the request. Cancelling the edit leaves the original task alone.
- In **History**, choose **Edit request** to revise a rejected, missed, interrupted or failed request in its original session. For a long request, choose **View full request** first. Check the conversation before resending. The worker may already have received the earlier prompt. Dispatched messages stay visible, but Pi skips unanswered requests when it reads the conversation for a later turn.
- For requests from **History**, choose **Send again** or set a new time. The earlier schedule is cleared. Current permissions and approval rules apply. The previous draft returns when you send successfully or **Cancel editing**. After a successful submission, edit that draft or choose **Resume draft** before sending it. The earlier task leaves your history. **Dismiss** also clears a saved request and any rejection reason after confirmation.
- Skipped local clock times are rejected. When a time occurs twice, select a UTC offset. Replies that reach the model output limit keep their partial text. **Continue** prepares an editable follow-up and waits for you to send it.
- A reconnecting worker can replace its own half-open connection. A separate process using the same host directory is refused. Interrupted jobs are never automatically replayed.

Search by session title across all pages of a task list. In **Reviews** you can also enter the requester's name. To recover a missed scheduled request, open **History**, choose **Missed** under **Status** and enter part of the session title. The search excludes prompts and rejection reasons. Use **Clear search** and choose **All** to see the whole list again.

Turning a page keeps your filters. When you return from a full request, the app restores the selected task if it is still on that page.

### Check usage

Choose **Usage details** to expand the daily token breakdown. Dates use UTC, including the year when the range crosses New Year.

On the project's session list, select **Usage** and choose **7 days** or **30 days**. Members who can send messages can view their own totals. An administrator with permission to read the project can also view combined totals for the project. The report contains no per-member ranking or conversation text. Select **Refresh** for a newer reading.

The report covers completed replies, including replies that reached the output limit. Progress updates and retries of a saved receipt add nothing. Each date starts at 00:00 UTC. Deleting a session preserves daily totals. Permission changes and key resets start a new personal total. Replacing a worker starts a new project total. After an upgrade, earlier retained replies count as completed with no usage report.

Check **Token reports** and **Priced replies** for coverage. Input, output and cache counts come from the worker. A missing or zero price leaves the estimate unavailable for that reply. Estimates use the worker's pricing in USD, rounded per reply to the nearest millionth of a dollar. Failed or interrupted work may still incur charges. Consult the provider for billing.

## Storage and recovery

**Save a private backup before upgrading.** Team HTTP and WebSocket clients use only v2. Upgrade the server, web app, mobile app, workers and proxy routes together. Opening a v1 through v4 SQLite database upgrades it to schema v5 in one transaction. The upgrade preserves team identity, activated keys, permissions, projects, conversations and previous receipts. Projects without a contact remain unassigned. The backup command preserves the source schema. Restore accepts schema versions 1 through 5.

Older services cannot open schema v5. Keep the pre-upgrade database and its matching software together if you need to roll back. A rollback loses changes made since that backup. See the [team data API](team-api.md) for the wire contract and recovery behavior.

Server state lives in a private SQLite database with a write-ahead log. Keep the whole directory and backups on protected storage. Client session credentials and drafts remain in memory only. Temporary reconnection rechecks access. Explicit sign-out, reload and key revocation clear that login. A server restart requires a new sign-in. Old logins are limited to the 32 most recent per member. Team mode does not import personal history or queue files.

### Upgrade an existing team

Stop the service and workers. Use the **new** software for this command, before starting the new server. Choose a fresh backup path on private storage with space for a database copy and SQLite's journal.

```sh
npm --silent run team -- upgrade --data /private/studio --out /private/before.sqlite
```

The command locks the server directory and saves a verified backup in the original schema. In one transaction it upgrades the live copy, checks database integrity and foreign keys, matches all original columns by primary key, and verifies the daily reply counts. A mismatch rolls back the transaction. Preserve the original and the backup if the command fails. Check disk space and the reported issue before retrying with a new output path.

An `upgraded` or `current` result with `backupVerified: true` confirms a backup was created. A current installation keeps its schema. The command leaves workers stopped. Review queued tasks before resuming them. Starting the new server directly still performs the normal schema migration without this extra backup and comparison.

### Back up or restore a team

```sh
npm run team -- backup --out /private/studio-backup.sqlite
npm run team -- restore --from /private/studio-backup.sqlite \
  --data /private/restored --admin Lin --out /private/restored-owner.ptkey
npm run team -- serve --data /private/restored
```

An online backup uses SQLite’s built-in backup operation, verifies integrity and foreign keys and publishes the completed file under a new name. Choose private local storage with hard-link support and a fresh path. Existing files and SQLite sidecars are protected. Keep server settings, worker credentials and provider profiles separate.

Use the completed file from `team backup`. Restore opens it read-only and creates no SQLite sidecars next to it. If a write-ahead log or rollback journal contains data, keep all files together. Make a fresh backup from the original service. Never delete the journal to force a restore.

Restore a trusted backup into a fresh directory, naming an activated administrator from the backup. Stop the previous service and workers before switching over. Restore rotates the team ID, clears outstanding invitations, credentials, grants, owners and file snapshots, disables other members, and quarantines pending work. Review the restored project names, generate new enrollment codes and register workers in fresh host directories. Re-enable members, reissue invitations and explicitly grant access. Historical conversations in active projects remain available after authorization.

If the administrator loses the key, stop the team service and run `npm run team -- recover --admin Lin` with the original data directory. Restart the same service. To return to personal use, stop the worker and team service, and choose **Personal** in the existing app.

### Check the impact of a rollback

Keep a backup from just before the upgrade. Before any rollback, also save the current state to a second file. Inspect the completed backups locally, with the earlier one first.

```sh
npm --silent run team -- inspect --from /private/before.sqlite
npm --silent run team -- inspect --from /private/before.sqlite --compare /private/current.sqlite
```

The JSON report contains counts and usage totals. It omits names, paths, IDs, keys, prompts and replies. It checks SQLite integrity and foreign keys, then matches records by identity inside SQLite. Large histories can take time to compare. The comparison does not start workers or migrate either file.

- `changes` shows additions, removals and edits since the first snapshot. It compares member and project settings, grant bits, session labels and deletion state, message bodies and task states. File contents and private prompts are excluded. Token and price fields are `null` when unreported.
- `rollback.missingNewMessages` counts messages absent from the earlier backup. `pendingNowClosed` counts former pending tasks that have since left the queue, including `pendingNowCancelled`. `pendingNowMissing` counts those no longer present. `oldGrantsWithExtraRights` counts grants that were removed or reduced. Replacing the live database with the older file can bring these tasks and withdrawn access back.
- Use `restore` with a fresh directory. The report estimates how many tasks will be blocked and grants cleared. A restored installation has a new team identity, so it cannot be compared as a later snapshot of the old team. Keep the current backup for any work that needs to be reconciled manually.

### Inspect or clear inaccessible task copies

Old private requests can remain in the database after a member’s authority changes or a device is replaced. No automatic cleanup runs. On a server with schema v5, stop the team service cleanly and make a private backup. Run the following preview with the same data directory you use for the service.

```sh
npm run team -- backup --data /private/studio --out /private/before-cleanup.sqlite
npm --silent run team -- cleanup --data /private/studio --check
```

The default is a read-only database inspection. It reports task counts and UTF-8 text bytes, without showing requests or member identities. Only rejected, missed, failed or interrupted tasks tied to an older member or project revision qualify. Review the scope and the backup before clearing anything. The following example selects rejected requests last updated before 00:00 UTC on 1 January 2026. A date filter preserves records whose update time is unknown.

```sh
npm --silent run team -- cleanup --data /private/studio --state rejected --before 2026-01-01 --check
npm --silent run team -- cleanup --data /private/studio --state rejected --before 2026-01-01 --confirm PLAN
```

Replace `PLAN` with the exact `confirmation` from the filtered preview. Repeat `--state` to include other eligible states. A null confirmation means there is nothing to clear. If the database or filters changed, review a new preview. If SQLite still has an unfinished journal, keep all files intact and shut down the matching service cleanly before checking again.

Confirmation permanently clears only the selected task text and any retained feedback. The operation preserves shared messages, current history, pending work, usage, receipts, and previous activity. It adds one activity entry. SQLite may reuse space without shrinking the file. Backups and previously viewed copies still contain their original data.

## Verification

Run `node --test test/team-*.test.*` for the contract, client, service, persistence, worker and CLI tests. After installing Playwright Chromium, run `npm --prefix ui run test:team`. Set `PI_TEAM_TEST_LOCAL_PI=1` to exercise an installed Pi using a disposable profile and a loopback model fixture. These tests do not require a personal model account.
