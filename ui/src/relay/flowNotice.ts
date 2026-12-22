import { t } from "../i18n/index.ts"

export function rosterLimitText(): string {
  return t("The session list exceeds the relay limit. Increase viewerMaxBufferBytes and reconnect.")
}

export function incompleteHistoryText(frame: Record<string, unknown>, count: number): string {
  if (frame.transportLimited !== true) {
    return t("This session is long, so only the most recent part of its history was loaded (the server did not deliver earlier messages).")
  }
  return count === 0
    ? t("The latest message exceeds the connection limit. Open the session in Pi to read it.")
    : t("Only recent messages fit this connection. Open the session in Pi for earlier history.")
}
