import test, { describe } from "node:test"
import assert from "node:assert/strict"
import {
  DEVICE_HUB_PICKED_KEY,
  deviceHubCardsOf,
  hasHubDeepLink,
  platformKindOf,
  platformLabelOf,
  readDeviceHubPicked,
  shouldAutoOpenDeviceHub,
  writeDeviceHubPicked,
} from "../ui/src/pi/model/deviceHub.ts"

describe("deviceHub model", () => {
  test("deep link check: non-empty ?session= or ?device= counts as a deep link", () => {
    assert.equal(hasHubDeepLink(""), false)
    assert.equal(hasHubDeepLink("?"), false)
    assert.equal(hasHubDeepLink("?session=%20%20&device="), false)
    assert.equal(hasHubDeepLink("?device=mac-1"), true)
    assert.equal(hasHubDeepLink("?session=room-1"), true)
    assert.equal(hasHubDeepLink("?device=mac-1&session=room-1"), true)
  })

  test("auto-open: opens only in product mode, non-static, authenticated, without deep link or prior pick; respects startView", () => {
    const base = { isProduct: true, isStatic: false, token: "tok", search: "", hubPicked: false }
    assert.equal(shouldAutoOpenDeviceHub(base), true)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, startView: "hub" }), true)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, startView: "last" }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, startView: "list" }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, isProduct: false }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, isStatic: true }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, token: "   " }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, search: "?session=s1" }), false)
    assert.equal(shouldAutoOpenDeviceHub({ ...base, hubPicked: true }), false)
  })

  test("sessionStorage read/write: safe persistence and clearing", () => {
    const mem = new Map()
    const storage = {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => void mem.set(k, v),
      removeItem: (k) => void mem.delete(k),
    }
    assert.equal(readDeviceHubPicked(storage), false)
    writeDeviceHubPicked(true, storage)
    assert.equal(mem.get(DEVICE_HUB_PICKED_KEY), "1")
    assert.equal(readDeviceHubPicked(storage), true)
    writeDeviceHubPicked(false, storage)
    assert.equal(readDeviceHubPicked(storage), false)
  })

  test("platform mapping and card summary: online-first ordering, running counts, folder deduplication, and offline copy", () => {
    assert.equal(platformKindOf("darwin"), "mac")
    assert.equal(platformLabelOf("darwin"), "macOS")
    assert.equal(platformKindOf("win32"), "windows")
    assert.equal(platformLabelOf("win32"), "Windows")
    assert.equal(platformKindOf("linux"), "linux")
    assert.equal(platformLabelOf("linux"), "Linux")

    const devices = [
      {
        id: "d-off",
        accountId: "a",
        name: "Ubuntu Box",
        platform: "linux",
        online: false,
        projects: ["/srv/api"],
        browseRoots: [],
        lastAttachAt: 1000,
        firstSeenAt: 1000,
        windowExpiresAt: null,
        auth: "token",
      },
      {
        id: "d-on",
        accountId: "a",
        name: "MacBook Pro",
        platform: "darwin",
        online: true,
        projects: ["/Users/a/CLI/Pi-Remote", "/Users/a/CLI/Docs"],
        browseRoots: ["/Users/a/CLI/Pi-Remote"],
        lastAttachAt: 2000,
        firstSeenAt: 2000,
        windowExpiresAt: null,
        auth: "token",
      },
    ]
    const rooms = [
      {
        id: "r1",
        label: null,
        name: "Refactor device panel",
        cwd: "/Users/a/CLI/Pi-Remote",
        online: true,
        busy: true,
        viewers: 1,
        lastActivity: 5000,
        deviceId: "d-on",
      },
    ]
    const sessionsByDevice = {
      "d-off": [
        {
          id: "s-off",
          name: "Old task",
          firstMessage: "Debug nginx",
          cwd: "/srv/api",
          updatedAt: 1200,
          path: "/srv/api/s-off.jsonl",
        },
      ],
    }

    const cards = deviceHubCardsOf({
      devices,
      rooms,
      sessionsByDevice,
      selectedDeviceId: "d-on",
    })
    assert.equal(cards.length, 2)
    assert.equal(cards[0].id, "d-on", "online device comes first")
    assert.equal(cards[0].selected, true)
    assert.equal(cards[0].runningCount, 1)
    assert.equal(cards[0].activityLabel, "1 sessions running")
    assert.equal(cards[0].recentTitle, "Refactor device panel")
    assert.deepEqual(cards[0].folders, ["Pi-Remote", "Docs"])

    assert.equal(cards[1].id, "d-off")
    assert.equal(cards[1].online, false)
    assert.equal(cards[1].activityLabel, "Offline · 1 past sessions")
    assert.equal(cards[1].recentTitle, "Old task")
    assert.deepEqual(cards[1].folders, ["api"])
  })
})
