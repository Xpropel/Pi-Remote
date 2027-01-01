// Viewer identity settings surface (design A phase 2): passphrase backup
// package roundtrip + failure modes, identity state shaping branches, and
// the mandatory honesty copy (unrecoverable-history warning, revoke notice).
import test from "node:test"
import assert from "node:assert/strict"
import {
  ackFingerprintOf,
  createIdentityBackup,
  openIdentityBackup,
  parseIdentityBackup,
  serializeIdentityBackup,
  IdentityBackupError,
  BACKUP_PBKDF2_MIN_ITERATIONS,
} from "../ui/src/pi/settings/pages/identityBackup.ts"
import {
  authorizedViewerRowOf,
  authorizedViewerRowsOf,
  backupStatusTextOf,
  formatFingerprintText,
  identityStateViewOf,
  isSelfViewerRow,
  registrationErrorTextOf,
  viewerRosterAdminOnlyOf,
  viewerStatusTextOf,
  IDENTITY_NOT_REGISTERED_TEXT,
  IDENTITY_PHASE_NOTE,
  IDENTITY_UNRECOVERABLE_WARNING,
  IDENTITY_WAITING_ACK_TEXT,
  VIEWER_REVOKE_ACK_NOTICE,
} from "../ui/src/pi/settings/pages/identityLogic.ts"

const FAST = { iterations: BACKUP_PBKDF2_MIN_ITERATIONS }

function randomAck() {
  return globalThis.crypto.getRandomValues(new Uint8Array(32))
}

async function makePackage(passphrase = "correct horse battery") {
  const ack = randomAck()
  const pkg = await createIdentityBackup({
    ack,
    passphrase,
    meta: { accountId: "acct-1", viewerId: "viewer-1" },
    now: 1761715200000,
    ...FAST,
  })
  return { ack, pkg }
}

test("backup package: create -> serialize -> parse -> open roundtrip", async () => {
  const { ack, pkg } = await makePackage()
  assert.equal(pkg.app, "pi-remote")
  assert.equal(pkg.kind, "identity-backup")
  assert.equal(pkg.kdf.iterations, BACKUP_PBKDF2_MIN_ITERATIONS)
  assert.equal(pkg.ackFp, await ackFingerprintOf(ack))
  assert.match(pkg.ackFp, /^[0-9a-f]{16}$/)

  const parsed = parseIdentityBackup(serializeIdentityBackup(pkg))
  assert.deepEqual(parsed, pkg)

  const opened = await openIdentityBackup(parsed, "correct horse battery")
  assert.deepEqual(opened.ack, ack)
  assert.equal(opened.ackFp, pkg.ackFp)
  assert.equal(opened.accountId, "acct-1")
  assert.equal(opened.viewerId, "viewer-1")
})

test("backup package: wrong passphrase fails cleanly with open_failed", async () => {
  const { pkg } = await makePackage()
  await assert.rejects(openIdentityBackup(pkg, "wrong passphrase entirely"), (error) => {
    assert.ok(error instanceof IdentityBackupError)
    assert.equal(error.code, "open_failed")
    return true
  })
})

test("backup package: tampered ciphertext fails with open_failed", async () => {
  const { pkg } = await makePackage()
  const tampered = { ...pkg, ct: (pkg.ct.startsWith("A") ? "B" : "A") + pkg.ct.slice(1) }
  await assert.rejects(openIdentityBackup(tampered, "correct horse battery"), (error) => {
    assert.ok(error instanceof IdentityBackupError)
    assert.equal(error.code, "open_failed")
    return true
  })
})

test("backup package: parse rejects bad files with typed errors", () => {
  assert.throws(() => parseIdentityBackup("not json"), (e) => e instanceof IdentityBackupError && e.code === "bad_format")
  assert.throws(
    () => parseIdentityBackup(JSON.stringify({ app: "pi-remote", kind: "something-else", v: 1 })),
    (e) => e instanceof IdentityBackupError && e.code === "bad_format",
  )
})

test("backup package: parse rejects unsupported version and absurd KDF params", async () => {
  const { pkg } = await makePackage()
  assert.throws(
    () => parseIdentityBackup(serializeIdentityBackup({ ...pkg, v: 99 })),
    (e) => e instanceof IdentityBackupError && e.code === "unsupported_version",
  )
  assert.throws(
    () => parseIdentityBackup(serializeIdentityBackup({ ...pkg, kdf: { ...pkg.kdf, iterations: 10 } })),
    (e) => e instanceof IdentityBackupError && e.code === "bad_params",
  )
})

test("backup package: weak passphrase and wrong-size ACK are refused at creation", async () => {
  await assert.rejects(createIdentityBackup({ ack: randomAck(), passphrase: "short", ...FAST }), (e) => {
    assert.ok(e instanceof IdentityBackupError)
    assert.equal(e.code, "weak_passphrase")
    return true
  })
  await assert.rejects(createIdentityBackup({ ack: new Uint8Array(16), passphrase: "long enough passphrase", ...FAST }), (e) => {
    assert.ok(e instanceof IdentityBackupError)
    assert.equal(e.code, "bad_ack")
    return true
  })
})

test("identity state shaping: none / waiting-ack / ready branches", () => {
  assert.equal(identityStateViewOf(null).phase, "none")
  assert.equal(identityStateViewOf({}).phase, "none")
  assert.equal(identityStateViewOf("garbage").phase, "none")

  const waiting = identityStateViewOf({ viewerId: "v-1", keyFp: "3f9ac41d77b002e5", registered: true })
  assert.equal(waiting.phase, "waiting-ack")
  assert.equal(waiting.viewerId, "v-1")
  assert.equal(waiting.ackFp, null)
  assert.equal(waiting.registered, true)

  const ready = identityStateViewOf({ viewerId: "v-1", ackFp: "aaaaaaaabbbbbbbb", backedUpAt: 1761715200000, registered: true })
  assert.equal(ready.phase, "ready")
  assert.equal(ready.backedUp, true)
  assert.equal(ready.backedUpAt, 1761715200000)
})

test("identity state shaping: keys without a confirmed registration are the not-registered error state", () => {
  // The live bug: keys persisted by a registration the relay refused
  // (admin_required) were rendered as "registered, just wait for the ACK".
  const refused = identityStateViewOf({ viewerId: "v-1", keyFp: "3f9ac41d77b002e5", registered: false, lastError: "admin_required" })
  assert.equal(refused.phase, "not-registered")
  assert.equal(refused.registered, false)
  assert.equal(refused.lastError, "admin_required")

  // A snapshot that does not state registration must never claim it either.
  const unstated = identityStateViewOf({ viewerId: "v-1", keyFp: "3f9ac41d77b002e5" })
  assert.equal(unstated.phase, "not-registered")
  assert.equal(unstated.registered, false)

  // Holding an ACK does not paper over a missing registration; the ackFp
  // still surfaces so the state stays inspectable and recoverable.
  const withAck = identityStateViewOf({ viewerId: "v-1", ackFp: "aaaaaaaabbbbbbbb", registered: false })
  assert.equal(withAck.phase, "not-registered")
  assert.equal(withAck.ackFp, "aaaaaaaabbbbbbbb")
})

test("not-registered copy: states the refusal reason and the admin-token recovery path", () => {
  const refused = identityStateViewOf({ viewerId: "v-1", registered: false, lastError: "admin_required" })
  assert.match(registrationErrorTextOf(refused), /admin credentials were not accepted/)
  const other = identityStateViewOf({ viewerId: "v-1", registered: false, lastError: "relay_down" })
  assert.match(registrationErrorTextOf(other), /relay_down/)
  const silent = identityStateViewOf({ viewerId: "v-1", registered: false })
  assert.equal(registrationErrorTextOf(silent), "")
  const waiting = identityStateViewOf({ viewerId: "v-1", registered: true })
  assert.equal(registrationErrorTextOf(waiting), "", "the reason line only renders in the not-registered state")
  assert.match(IDENTITY_NOT_REGISTERED_TEXT, /registration with the relay service has not succeeded/)
  assert.match(IDENTITY_NOT_REGISTERED_TEXT, /admin token/)
  assert.match(IDENTITY_NOT_REGISTERED_TEXT, /Enter the admin token here/)
  assert.match(IDENTITY_NOT_REGISTERED_TEXT, /Register again/)
  assert.match(IDENTITY_NOT_REGISTERED_TEXT, /Forget local identity only if/)
})

test("identity state shaping: backup status text follows the phase", () => {
  const notBackedUp = identityStateViewOf({ viewerId: "v-1", ackFp: "aaaaaaaabbbbbbbb", registered: true })
  assert.match(backupStatusTextOf(notBackedUp), /Not backed up/)
  const backedUp = identityStateViewOf({ viewerId: "v-1", ackFp: "aaaaaaaabbbbbbbb", backedUp: true, registered: true })
  assert.match(backupStatusTextOf(backedUp), /Passphrase backup created/)
  const waiting = identityStateViewOf({ viewerId: "v-1", registered: true })
  assert.equal(backupStatusTextOf(waiting), "")
})

const registration = "a".repeat(32)
const enrolled = { viewerId: "v-1", name: "", createdAt: 1, admin: false, online: false, keyFp: null, revokedAt: null, registration }

test("authorized viewers keep the validated page order, registration and fingerprint", () => {
  const rows = authorizedViewerRowsOf([
    { ...enrolled, viewerId: "v-admin", name: "Primary browser", admin: true, createdAt: 3000, keyFp: "3f9ac41d77b002e5" },
    { ...enrolled, viewerId: "v-plain", createdAt: 3000 },
    { ...enrolled, viewerId: "v-old", name: "Old browser", createdAt: 1000, revokedAt: 2000 },
  ])
  assert.equal(rows.length, 3)
  assert.equal(rows[0].viewerId, "v-admin")
  assert.equal(rows[0].admin, true)
  assert.equal(rows[0].keyFp, "3f9ac41d77b002e5")
  assert.equal(rows[0].registration, registration)
  assert.equal(rows[1].displayName, "v-plain")
  assert.equal(rows[1].name, "", "a fallback ID must not overwrite the user label")
  assert.equal(rows[2].revoked, true)
  assert.deepEqual(authorizedViewerRowsOf([]), [])
})

test("authorized viewers: status text and self detection", () => {
  const now = 1761715200000
  const admin = authorizedViewerRowOf({ ...enrolled, admin: true, online: true, createdAt: now - 60_000 })
  assert.match(viewerStatusTextOf(admin, now), /Online/)
  assert.match(viewerStatusTextOf(admin, now), /Administrator/)
  assert.match(viewerStatusTextOf(admin, now), /Registered/)
  const revoked = authorizedViewerRowOf({ ...enrolled, viewerId: "v-2", revokedAt: now - 1000 })
  assert.match(viewerStatusTextOf(revoked, now), /Revoked/)

  const view = identityStateViewOf({ viewerId: "v-1", registered: true })
  assert.equal(isSelfViewerRow(admin, view), true)
  assert.equal(isSelfViewerRow(revoked, view), false)
})

test("authorized viewers: a non-admin refusal is a permission note, not a read failure", () => {
  assert.equal(viewerRosterAdminOnlyOf(new Error("Admin token required")), false, "display text cannot select an authentication path")
  assert.equal(viewerRosterAdminOnlyOf(Object.assign(new Error("x"), { code: "admin_required" })), true)
  assert.equal(viewerRosterAdminOnlyOf(new Error("Timed out reading viewer roster")), false)
  assert.equal(viewerRosterAdminOnlyOf(null), false)
})

test("fingerprint display groups hex in fours and dashes when missing", () => {
  assert.equal(formatFingerprintText("3F9AC41D77B002E5"), "3f9a c41d 77b0 02e5")
  assert.equal(formatFingerprintText(null), "—")
  assert.equal(formatFingerprintText(""), "—")
  assert.equal(formatFingerprintText("not-hex"), "not-hex")
})

test("mandatory honesty copy: unrecoverable-history warning is not softened", () => {
  assert.match(IDENTITY_UNRECOVERABLE_WARNING, /permanently unrecoverable/)
  assert.match(IDENTITY_UNRECOVERABLE_WARNING, /admin token can't restore it/)
  assert.match(IDENTITY_UNRECOVERABLE_WARNING, /cannot unlock the content key/)
  assert.match(IDENTITY_UNRECOVERABLE_WARNING, /passphrase backup/)
})

test("mandatory honesty copy: revoke notice admits the ACK copy stays valid", () => {
  assert.match(VIEWER_REVOKE_ACK_NOTICE, /keeps any messages and keys/)
  assert.match(VIEWER_REVOKE_ACK_NOTICE, /rotate/)
  assert.match(VIEWER_REVOKE_ACK_NOTICE, /only with trusted devices/)
})

test("mandatory honesty copy: waiting state and phase note stay truthful", () => {
  assert.match(IDENTITY_WAITING_ACK_TEXT, /identity is registered/)
  assert.match(IDENTITY_WAITING_ACK_TEXT, /content key \(ACK\)/)
  // Phase 3 ships body encryption: the note must say bodies are encrypted
  // end to end, and stay honest about tier-b (metadata and dialog text
  // still cross the relay in plaintext). The stale Phase-2 claim that
  // bodies are not encrypted yet must never come back.
  assert.match(IDENTITY_PHASE_NOTE, /end-to-end encrypted/)
  assert.match(IDENTITY_PHASE_NOTE, /ciphertext/)
  assert.match(IDENTITY_PHASE_NOTE, /metadata/)
  assert.match(IDENTITY_PHASE_NOTE, /plaintext/)
  assert.doesNotMatch(IDENTITY_PHASE_NOTE, /not encrypted yet/)
})
