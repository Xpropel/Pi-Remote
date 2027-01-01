// Both layouts must retire reads on the same login, room and device changes.
export { settingsCommandsReady as hostCommandsReady } from "../pages/settingsWrite.ts"
export {
  useSettingsCommand as useHostCommand,
  type SettingsCommandState as HostCommandState,
  type SettingsDocumentPhase as HostCommandPhase,
} from "../pages/settingsWriteHooks.ts"
