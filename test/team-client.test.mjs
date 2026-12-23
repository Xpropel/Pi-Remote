import { test } from "node:test"
import assert from "node:assert/strict"
import { LoginSession } from "../ui/src/relay/loginSession.ts"
import { adminTokenReady } from "../ui/src/relay/devices.ts"
import { parseRelayInput, saveServerProfile } from "../ui/src/relay/relayEndpoint.ts"
import { changeRelayAddress } from "../ui/src/relay/loginForm.ts"
import { adjust, has, rights, TeamClient, teamOrigin } from "../ui/src/pi/team/api.ts"
import access from "../team/access.js"

test("the private team address uses HTTPS except for explicit local HTTP, and accepts the team landing link", () => {
  for (const [input, expected] of [
    ["192.168.1.20:8443", "https://192.168.1.20:8443"],
    ["  https://Team.Example:443/?team=1 ", "https://team.example"],
    ["http://127.0.0.1:8443", "http://127.0.0.1:8443"],
    ["http://[::1]:8443", "http://[::1]:8443"],
    ["[fd00::10]:9443", "https://[fd00::10]:9443"],
    ["team.example", "https://team.example"],
  ]) assert.equal(teamOrigin(input), expected)
  for (const input of [
    "http://192.168.1.20:8443","https://name@team.example","https://team.example/anything",
    "http://localhost.example","team.example:0","team.example:65536","ws://example.net",
    "https://team.example/?team=1&t=untrusted","https://team.example/#t=untrusted","a\\b", "a b",
    "//team.example","https://team.example:","ptm1." + "0".repeat(32) + "." + "x".repeat(43),
  ]) assert.equal(teamOrigin(input), "")
})

test("the client and server apply exactly the same dependencies for every permission combination", () => {
  assert.deepEqual(rights, access.rights)
  for (let bits = 0; bits < 128; bits++) {
    for (const right of Object.keys(rights)) {
      assert.equal(has(bits, right), access.permits(bits, right))
      if (!Object.keys(rights).every(k => !(bits & rights[k]) || has(bits, k))) continue
      const granted = adjust(bits, right, true)
      const revoked = adjust(bits, right, false)
      assert.equal(access.checkedMask(granted), granted)
      assert.equal(access.checkedMask(revoked), revoked)
      assert.equal(has(granted, right), true)
      assert.equal(has(revoked, right), false)
    }
  }
})

test("all team credential kinds are refused by personal addresses, viewer profiles and administrator settings", () => {
  const data = new Map()
  const storage = { getItem: k => data.get(k) || null, setItem: (k,v) => data.set(k,v), removeItem: k => data.delete(k) }
  const url = "wss://private.example/"
  const session = new LoginSession(storage, url)
  for (const kind of ["member","invite","host","enrollment","session"]) {
    const secret = access.issue(kind, access.opaqueId())
    assert("error" in parseRelayInput(secret))
    assert.equal(changeRelayAddress(url, "earlier", secret).address, "")
    assert.equal(adminTokenReady(secret), false)
    assert.equal(saveServerProfile({ url, token: secret }, storage).length, 0)
    session.begin("", url)
    session.accept(url, secret)
    session.setAdmin(secret)
    assert(!session.admin && !session.viewer)
    assert(!JSON.stringify([...data]).includes(secret))
  }
})

test("drafts follow one in-memory login, cannot settle a newer request and do not survive access removal", () => {
  const a = new TeamClient("https://team.example", "one", "session-a")
  const b = new TeamClient("https://team.example", "one", "session-b")
  const draft = { scheduled: false, due: "", message: "unsent", request: "new" }
  a.drafts.put("primary", "sessions/1", draft)
  a.drafts.put("secondary", "sessions/2", draft)
  assert.equal(b.drafts.get("sessions/1").message, "")
  a.drafts.settle("sessions/1", "old", true)
  assert.equal(a.drafts.get("sessions/1").message, "unsent")
  a.drafts.prune(project => project === "primary")
  assert.equal(a.drafts.get("sessions/2").message, "")
  a.close(false)
  assert.equal(a.drafts.get("sessions/1").message, "")
  b.close(false)
})
