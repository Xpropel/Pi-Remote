# Private teams

**Design proposal.** This release runs in personal mode. It has no team listener, team account database, role editor or shared project switch. The interfaces below describe a future deployment.

## 1. Preserve the personal installation

The current relay binds sessions to the configured account in `relay/config.js` and `relay/local.js`. A viewer signs in through the existing v4 channel. Administration of that installation has its own credentials in `relay/viewer.js`. The account name `admin` is a data namespace. It confers no team role.

Keep one client application for web and mobile. A saved server profile selects either the existing personal adapter or a future team adapter on a separate origin. Both feed the same conversation list, composer, history and settings screens. Each adapter owns its login, connection, feature flags and local data. A mode mismatch closes the connection before the client sends a credential. A failed team login never tries personal tokens.

Run the team relay under its own OS account with separate listeners, storage, Pi profiles, host enrollment and recovery credentials. Leave the personal installation, LAN settings, English default and unlimited personal connection duration unchanged. A personal setup runs without a team service.

## 2. Who can do what

The intended deployment is one invitation-only group on a private network. The operator creates the first administrator at the local console. Every person has an individual account. An administrator may invite or disable members, revoke their logins, assign roles, enroll devices with local confirmation and change project grants. A new member sees no projects until granted access.

Administration alone does not include reading conversations, opening files or running Pi. An administrator uses the same explicit project grants as any other member. The member editor cannot elevate its own caller. On a single-admin installation the device owner can grant that administrator project access during local enrollment. Log this action. Preserve a confirmed recovery option at the console.

A grant names one active member, one enrolled device and one workspace on that device. Choose permissions using the following controls. Each row lists the entire required set, so removing a prerequisite disables dependent actions too.

| UI control | Required grants | Allowed operations |
| --- | --- | --- |
| View conversations | `view` | Project label, listed sessions, messages, updates and visible results |
| Send prompts | `view`, `prompt` | Send a prompt or steer a turn, inspect and cancel one's own pending prompts |
| Start sessions | `view`, `prompt`, `launch` | Start Pi in this registered workspace |
| Open files | `view`, `files` | Read an explicitly shared file within the workspace, including cached previews |
| Schedule prompts | `view`, `prompt`, `schedule` | Create, inspect or cancel one's own scheduled prompts |
| Answer approvals | `view`, `prompt`, `approve` | Resolve an eligible pending prompt belonging to this project and turn |
| Delete a session | `view`, `delete` | Delete the selected team session after fresh authentication and confirmation |

Keep shell access, edits to provider credentials, global host settings, full device directory browsing, arbitrary command passthrough and user-defined notification destinations unavailable in the first team version. Deny unrecognized actions. An approval grant cannot override local tool policy or authorize the requester's own high-risk action. Restrict each worker to the approved root and credentials using an OS-level isolation boundary. A prompt can cause tool use, and conversation text can contain source code or tool output. Explain this when granting access. Only place content suitable for all authorized project readers in that project.

**Example.** A member with view access on laptop A can read a shared project there. Giving that member prompt access on laptop B does not let them send messages on A. To allow scheduled prompts on B, include view, prompt and schedule for that specific device and workspace.

## 3. Shared screens and separate services

Use the same rendering components after sign-in. The team adapter has an explicit account and team selector. Show the active mode, server, team and signed-in member before any message can be sent. Filter the project list at the server. For a visible read-only project, replace the send button with a short explanation. Only administrators see the member editor. It should show effective permissions and affected running or scheduled work before saving.

| Proposed team interface | Contract |
| --- | --- |
| `GET /team/v1/self` | Current authenticated member, team, role, policy revision, visible projects and effective actions |
| `POST /team/v1/invites` | Single-use invitation bound to an intended identity and the issuing team |
| `GET /team/v1/members` | Administrator-only list of member status, roles and grants, with a revision |
| `PATCH /team/v1/members/{member}` | Change role, status or explicit grants atomically, requiring a matching revision |
| `POST /team/v1/devices` | Begin enrollment, requiring confirmation on the destination host |
| `GET /team/v1/audit` | Administrator-only paginated, filtered records of changes and denials |
| `/team/v1/events` | Authenticated WebSocket for scoped subscriptions, commands, receipts and invalidations |

Use an established identity provider or passkey library with revocable server sessions. Require a fresh proof of identity for administrator actions, sensitive deletion and recovery. Bind the member and team from the authenticated server session. Ignore client-supplied authority claims. Keep enrollment credentials separate from member sign-in. Use authenticated transport, same-origin checks and the framework's request forgery protection. Do not put credentials in links, logs or client cache keys.

## 4. Enforce access at delivery

1. Resolve an opaque workspace identifier to a registered device and root. A path, a label or a session ID alone cannot select a project. Validate the host's membership in that project and the session's owning workspace. Deny a missing or ambiguous binding.
2. Evaluate an allowlist of operations against active membership, the exact resource, effective grants and the host's own restrictions. Apply it to history, search, counts, notifications, cached responses, file previews, live subscriptions and attachment downloads. Return the same absence result for missing and inaccessible resources.
3. Record the initiating member, team incarnation, membership revision, workspace revision, exact target, operation and idempotency ID with queued work. Record an independently authenticated device principal for host traffic. Reject reuse of the same ID for a different payload. Check authorization before returning an earlier result.
4. Revalidate immediately before each dispatch, scheduled occurrence, approval and recipient delivery. Serialize the final dispatch decision with policy changes. The host checks the same revisions before starting work. If current policy cannot be confirmed, block the operation. A stale revision requires review. An old queued item cannot become valid again after regrant.
5. When membership or a grant changes, atomically update the roster and affected revisions. Maintain at least one enabled administrator, including under concurrent edits. Reject stale edits and show the current state to the second administrator. Persist an invalidation alongside the change, close affected subscriptions, invalidate downloads and stop unstarted work. For a disabled member, revoke all sessions.
6. Work already sent to Pi can have irreversible effects. Request a safe stop where supported, record its actual outcome or uncertainty, and prevent automatic retries. Never claim that a revocation erased data already read or rolled back an action already taken.

Only a logged-in member may recover their own work in the original project. Key browser storage by mode, relay identity, team incarnation, member, device, workspace, session and generation. On account or mode change, close pending operations and clear the old view before showing the next one. Offline drafts remain separated. Require fresh authorization and user review after a policy change. Keep team history out of the offline cache by default. Clear revoked local data on the next contact.

## 5. Storage, recovery and rollout

For a small group, use a dedicated local transactional database with separate tables for principals, memberships, invitations, sessions, devices, workspaces, grants, pending jobs, receipts, invalidations and audit events. Store the team and resource identifiers explicitly in every scoped record. Make the last-admin check, revision check, affected-work transition and audit insert one transaction. Deny sensitive changes if that transaction cannot commit. Keep message bodies, prompts, passwords, bearer credentials, raw file paths and access keys out of the audit log.

Start with an empty team store. Do not reuse personal identity files or infer a project grant from a personal device name. A future import requires the owner's explicit selection, local review, a backup, new IDs and new permissions. Never carry over pending commands, schedules, tokens or personal encryption keys. Keep existing encrypted personal rooms in their original installation. A team deployment requiring end-to-end encryption must keep shared content disabled until an independently reviewed group-key and revocation design is available.

Back up the team database and associated files from a consistent snapshot. A restore must rotate the team incarnation, invalidate old sessions, rebind devices and keep pending work quarantined until reviewed. To roll back, stop team ingress and workers, retain the isolated backup and reconnect the untouched personal profile. Never merge queue files or reuse a credential across modes.

Before activation, verify both adapters against identical UI workflows. Include two accounts with the same session label, two devices with the same folder name, competing administrator edits, mid-stream revocation, a stale phone after regrant, a pending approval, a due schedule, a retry after restart, restoration from backup and a new personal installation with no team dependency. The policy examples alone cannot prove production authentication, storage isolation or network enforcement.
