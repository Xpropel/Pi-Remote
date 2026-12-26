# Private team setup

[简体中文](90-private-team-mode.zh-CN.md)

One private group can share a set of projects. Everyone uses the same web or mobile app. **Personal** remains the default on a fresh installation. **Team** has its own server, database, login keys and Pi workers. A personal relay can run on its own.

Use this only with a trusted server operator, administrators and device owners. Team messages, queued text and shared file snapshots are readable on the team server. HTTPS protects transport. Personal encrypted rooms remain in the personal service. Keep sensitive or end-to-end encrypted work there.

## Sign in as a member

1. Open **Team** on the sign-in screen. If already in a personal account, use **Settings → General → Switch server** to return to sign-in. The web page served by the team server opens in Team mode.
2. Enter the team's address, such as `192.168.1.20:8443` or `https://group.example.net`. A bare address uses HTTPS. Check the displayed destination with the administrator.
3. The first time, choose **Claim a key with an invitation**. Enter your invited name and single-use invitation code. Save your member key in a password manager while it is displayed. Choose **I saved my key**, then **Sign in to team**.
4. On later visits enter the address and **Member login key**. The server identifies the account and determines the role. You do not select a user or role. A new member has no access until an administrator grants it.
5. **Sign out** returns to the two sign-in modes. Select a different address or enter another member's key to change accounts. The recent team list saves addresses only. Signing out of one device leaves other devices signed in.

An invitation and the matching name let the holder claim a key. Send these privately and verify who received them. Codes expire after 24 hours or their first successful use. The administrator can replace a lost invitation or reset a lost key. The server stores high-entropy credential digests. It cannot display the old key.

## Start a team server

Use a separate OS account and data directory. Use Node.js 24 LTS, or a release supported by both the project and Pi. Use the same code revision for the server, web app and worker. Run the following in a full checkout on the server.

```sh
npm ci
npm --prefix ui ci
npm --prefix ui run build
npm run team -- init --name Studio --admin Lin
npm run team -- serve
```

Save the initial administrator's member key when printed in the interactive terminal. For noninteractive initialization, add `--out /private/owner.ptkey` to write a **new** private file. Put secrets and backups outside both the checkout and any served directory. Sign in on the same computer at `http://127.0.0.1:8443`. The default data directory is `~/.pi-remote-team`. Use the same `--data DIR` on each server command if you change it. On Unix, the data directory and database files must be owned by the service account with mode 0700 / 0600 and a single link (`nlink === 1`). On Windows, private file, directory, and database isolation relies on NTFS ACLs.

### Phone or another computer

Loopback addresses on a phone point back to the phone. Use a private network address or a private DNS name reachable from that phone. Choose one of the following.

- For direct access, use a certificate trusted by all clients that covers the IP or DNS name. Bind to the intended private interface and limit the firewall to trusted devices.

```sh
npm run team -- serve --listen 192.168.1.20 --port 8443 \
  --cert /private/fullchain.pem --key /private/privkey.pem
```

- With a TLS reverse proxy, run `npm run team -- serve --public-origin https://group.example.net` and proxy that dedicated origin to `http://127.0.0.1:8443`. Forward the original `Origin` and `Authorization` headers. Enable WebSocket upgrades for `/team/v1/events` and `/team/v1/host`. Preserve paths, disable API caching and avoid logging request bodies or credentials.
- By default, forwarded IP headers (`X-Forwarded-For`, `X-Real-IP`) are **ignored** (`--trust-proxy` is off by default), so clients behind a proxy share a rate-limit budget per surface (login, admin verification, and WebSocket). If every request arrives through a trusted reverse proxy that appends the client address to `X-Forwarded-For` (and overwrites/strips untrusted `X-Real-IP`), pass `--trust-proxy` so the server uses the validated right-most forwarded IP. Never pass `--trust-proxy` when clients can connect directly to the team server port.

Open the team origin in a browser or enter its address in the app. The server accepts its own web origin and bundled mobile clients. If a separate trusted Pi Remote web app serves the login page, add `--allow-origin https://viewer.example.net` to the team server command. Repeat for each trusted origin. Use the team site directly when no separate origin is needed. Never disable certificate verification. For a private CA, install trust on each client and set `NODE_EXTRA_CA_CERTS` for the Node worker as appropriate.

## Add the first project

1. As an administrator, open **Manage members → Projects → Register project**. Choose a device label and project name. Confirm using your own member key. Send the one-time **enrollment code** to the device owner. It cannot be used for member login.
2. On the device, use a dedicated restricted OS account. In a separate checkout run `npm ci` and install Pi with `npm install -g @earendil-works/pi-coding-agent`. The worker requires Pi 1.10.0 or newer installed by npm on PATH. Pi 1.10.0 requires at least Node 22.19. Save the enrollment code in a private file outside the project. On Unix use mode 0600.
3. Register the directory. Check the team, requester, device, project and snapshots shown on the local terminal before typing `yes`. Use a fresh host directory per project. Keep this directory private. The example uses the requesting administrator as the initial project owner.

```sh
npm run team -- enroll --server https://group.example.net \
  --root "$HOME/work/atlas" --host-dir "$HOME/team-hosts/atlas" \
  --code-file "$HOME/atlas.ptcode" --grant-owner
```

- `--grant-owner` gives the **requesting administrator** all seven rights on this project. Omit it to start with no grants. If you are the only administrator you cannot grant yourself access in the editor. The local device owner can grant it at enrollment.
- `--share README.md` optionally shares that text file as a snapshot. Repeat for other approved files relative to the root. Review the contents first. Up to 16 UTF-8 files, 96 KiB each and 384 KiB total are allowed. Names must have distinct basenames. Hidden paths, links and common credential files are rejected. This is not a secret scanner. Changes after enrollment do not update the snapshots.
- Add `--require-approval` to require a different authorized reviewer for every message, including scheduled ones. Have at least two members with the right grants before enabling it.
- If a code is lost or expires, choose **New enrollment code**. In a noninteractive setup `--confirm PROJECT_ID` must match the verified registration. Delete the spent code file after enrollment.

### Recover an interrupted enrollment

On matching new versions the worker saves a private `host.pending.json` before asking the server to consume the enrollment code. If confirmation fails, keep that directory and repeat the same enroll command with the same server and code file. A successful check activates the original key. Do not share the pending file. The worker and server should be upgraded together.

If the host directory has been lost, an administrator can use **Projects → Replace device**, verify their own member key, and give the replacement enrollment code to the device owner privately. This preserves shared conversations, disconnects the old worker, stops unfinished work and clears grants and file snapshots. Verify the new host, then regrant access deliberately. **Revoke project** retires the project instead.

### Configure Pi on that device

Use only the dedicated Pi profile created inside the host directory. From a trusted folder, choose a provider you use. The following POSIX shell example uses a provider's interactive API key prompt. Replace `PROVIDER` and `MODEL_ID` with the provider name and exact model ID. For custom endpoints use Pi's `models.json` in the same dedicated profile. Do not store credentials in the command line or an application screen.

```sh
PI_CODING_AGENT_DIR="$HOME/team-hosts/atlas/pi" pi auth login PROVIDER --api-key
npm run team -- host --host-dir "$HOME/team-hosts/atlas" --model PROVIDER/MODEL_ID --check
npm run team -- host --host-dir "$HOME/team-hosts/atlas" --model PROVIDER/MODEL_ID
```

On PowerShell set `$env:PI_CODING_AGENT_DIR` in a dedicated shell for the login command and close that shell afterward. The host command also accepts the dedicated profile's `defaultProvider` and `defaultModel` when `--model` is omitted. Its offline check verifies the configured model ID without sending a message. It cannot verify a provider's balance or availability.

Leave the team server and worker running. The worker starts a fresh, text-only Pi process per turn with an empty working directory. It forwards the current prompt and up to 24 recent messages within a 96 KiB history budget (truncating the latest message on a UTF-8 boundary when that single message exceeds 96 KiB). It does not automatically send file snapshots to Pi. Only `NODE_EXTRA_CA_CERTS`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and their lowercase variants), and on Windows `SystemRoot`, `WINDIR`, `ComSpec`, and `PATHEXT` are forwarded alongside the isolated `PATH` and profile paths. Tools, extensions, MCP, skills, context files, terminal access, `HOME`, and personal `PI_*` or provider credentials are disabled or excluded. Use a dedicated OS account for filesystem isolation (and NTFS ACLs on Windows).

The first real prompt may consume model credit. In **Shared projects** check the device and project names, create a session and send a short message. If the project is absent, check the grant and enrollment. If it is offline, check the worker's connection and certificate. If a turn fails, verify the dedicated provider account and exact model, then review the task before sending again.

## Invite and manage members

Use **Manage members → Invite member** and privately share the server address, invited name and code. Confirm administrative changes with your own member key. Select a member, edit the role and permissions for each enrolled project, then choose **Review changes → Apply changes**. Check the count of affected work, including approvals. If another administrator made changes, close and reopen the updated entry before confirming again.

| Permission | Required permissions | Scope |
| --- | --- | --- |
| View conversations | View | See shared sessions, messages and results on one project |
| Send messages | View, send | Submit text and cancel one's own pending work |
| Start sessions | View, send, start | Create a new shared conversation |
| Open shared files | View, files | Read only the snapshots shared at enrollment |
| Schedule messages | View, send, schedule | Schedule a single message using the client's local time |
| Approve requests | View, send, approve | Approve or reject another member's request |
| Delete sessions | View, delete | Confirm deletion of shared history with a fresh key check |

The editor includes prerequisites and removes dependent actions automatically. The server enforces them independently. The administrator role allows membership changes, registration and access to **Activity**. It gives no automatic project grant. Keep at least one enabled administrator with an activated key.

- **Permission or role change** signs the affected member out on all devices. They can use the same key to sign in again. Their queued tasks and approvals stop. A later grant cannot revive an earlier request.
- **Reset login key** revokes the previous key, open logins and outstanding invitations issued by that member. Send the replacement invitation privately. Disabling an account also revokes its key. Re-enabling requires a new invitation.
- **Revoke project** disconnects the worker, removes grants and snapshots and blocks outstanding work. Reusing its old labels creates a separate project. Previously viewed content and work that reached Pi cannot be taken back.
- **Tasks** shows pending messages, approval requests and failed or interrupted work. The server checks access at dispatch and before delivering output. A scheduled message over 15 minutes late is marked missed. If a dispatched turn loses its worker, review the outcome before retrying. It will not be automatically dispatched again.

### During a conversation

- Use **Older** and **Newer** to browse the project's sessions. Your selected conversation and unsent draft stay open as you page through the list. **Earlier messages** loads older parts of a long conversation.
- If the live reply is interrupted, the app marks the gap and checks the saved conversation again. A missing fragment can change the meaning of a sentence. Check the completed reply before acting on it.
- After a connection error, retry creation in the same dialog with the original title. The server returns the original session. Opening a fresh dialog can still create a separate session with the same title.
- Your active jobs stay visible in **Tasks**. Review requests and history have separate totals and **Older** and **Newer** controls. Changing an approver's permissions refreshes affected team members' open task lists.
- Skipped local clock times are rejected. When a time occurs twice, select a UTC offset. Replies that reach the model output limit keep their partial text. **Continue** prepares an editable follow-up and waits for you to send it.
- A reconnecting worker can replace its own half-open connection. A separate process using the same host directory is refused. Interrupted jobs are never automatically replayed.

## Storage and recovery

**Save a private backup with the old version before upgrading.** The first time the new service opens a v1 or v2 database, it upgrades the database to v3 in a single transaction. This adds decision receipts and indexes for paging. The v1 upgrade also adds session creation receipts and reply cutoff markers. The backup command leaves the source schema unchanged. The new restore command accepts v1, v2 and v3 backups.

Older services cannot open v3. For rollback, keep your pre-upgrade backup and the matching old program separately. Changes made after that backup will be missing from a rollback. See the [team data API](team-api.md) for compatibility, request formats and recovery behavior.

Server state lives in a private SQLite database with a write-ahead log. Keep the whole directory and backups on protected storage. Client session credentials and drafts remain in memory only. Temporary reconnection rechecks access. Explicit sign-out, reload and key revocation clear that login. A server restart requires a new sign-in. Old logins are limited to the 32 most recent per member. Team mode does not import personal history or queue files.

```sh
npm run team -- backup --out /private/studio-backup.sqlite
npm run team -- restore --from /private/studio-backup.sqlite \
  --data /private/restored --admin Lin --out /private/restored-owner.ptkey
npm run team -- serve --data /private/restored
```

An online backup is a consistent snapshot of the database. Protect worker credentials and provider profiles separately. Restore a trusted backup into a fresh directory, naming an activated administrator from the backup. Stop the previous service and workers before switching over. Recovery rotates the team ID, clears outstanding invitations, credentials, grants and file snapshots, disables other members, and quarantines pending work. Review the restored project names, generate new enrollment codes and register workers in fresh host directories. Re-enable members, reissue invitations and explicitly grant access. Historical conversations in active projects remain available after authorization.

If the administrator loses the key, stop the team service and run `npm run team -- recover --admin Lin` with the original data directory. Restart the same service. To return to personal use, stop the worker and team service, and choose **Personal** in the existing app.

## Verification

Run `node --test test/team-server.test.js test/team-storage.test.js test/team-host.test.js test/team-cli.test.js` for the service, persistence, worker and CLI tests. After installing Playwright Chromium, run `npm --prefix ui run test:team`. Set `PI_TEAM_TEST_LOCAL_PI=1` to exercise an installed Pi using a disposable profile and a loopback model fixture. These tests do not require a personal model account.
