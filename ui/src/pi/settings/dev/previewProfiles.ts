import { ComputerProfiles, profileOwner } from "../../../relay/data/computerProfiles.ts"
import { isProfileUpdate, type ProfileSettings } from "../../../relay/data/contract.generated.ts"
import { flattenSettingsPatch } from "../pages/settingsWrite.ts"

export function previewProfiles(deviceId: string, initial: ProfileSettings) {
  const loginId = "preview"
  const sidebarOwner = { relayId: "preview", accountId: "preview" }
  let settings = initial, version = 0
  const revision = () => version.toString(16).padStart(32, "0")
  const profile = () => ({ settings, deviceId, workspace: null, projectOverride: null, revision: revision() })
  const profiles = new ComputerProfiles(async (_, target) => {
    if (target.deviceId !== deviceId || target.workspace !== undefined) throw new Error("Unavailable preview profile")
    return profile()
  }, async (_, edit) => {
    if ("workspace" in edit || edit.ifRevision !== revision()) throw new Error("Unexpected edit in preview")
    const next: Record<string, unknown> = { ...settings }
    for (const [name, value] of Object.entries(edit.patch)) {
      if (value === null) delete next[name]
      else if (name === "piRemote" || name === "compaction" || name === "images") {
        next[name] = { ...settings[name], ...Object(value) }
      } else next[name] = value
    }
    const result = { ...profile(), settings: next, applied: flattenSettingsPatch(edit.patch), restartRequired: false }
    if (!isProfileUpdate(result)) throw new Error("Invalid preview update")
    settings = result.settings
    version++
    return { ...result, revision: revision() }
  })
  profiles.connect(profileOwner(sidebarOwner.relayId, sidebarOwner.accountId, loginId))
  profiles.roster([{ id: deviceId, online: true }])
  return { profiles, sidebarOwner, settingsSession: { id: loginId, current: () => true } }
}
