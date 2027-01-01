import { useMemo, useState } from "react"
import { buildControllerJoinPayload, type ControllerQrMode } from "./controllers.ts"

type Choice = { mode: "app" | "join"; scope: string; includeToken: boolean }

/** A secret-bearing code requires an explicit choice for this address and
 * connection. Never carry that choice into a reopened panel or a new URL. */
export function useControllerShare(open: boolean, origin: string, connection: string | undefined,
  viewerToken: string, serverName: string) {
  const [choice, select] = useState<Choice | null>(null)
  const hasToken = !!connection && Boolean(viewerToken.trim())
  const scope = JSON.stringify([origin, connection, hasToken])
  const active = open && choice?.scope === scope ? choice : null
  if (choice && !active) select(null)
  const mode: ControllerQrMode = active?.mode ?? "url"
  const setMode = (next: ControllerQrMode) => {
    if (next === "url" || (next === "join" && !hasToken)) select(null)
    else select({ mode: next, scope, includeToken: next === "join" })
  }
  const includeToken = hasToken && !!active?.includeToken
  const setIncludeToken = (value: boolean) => {
    if (active?.mode === "app") select({ ...active, includeToken: hasToken && value })
  }
  const token = includeToken ? viewerToken : ""
  const qrPayload = useMemo(() => open ? buildControllerJoinPayload(origin, {
    mode, viewerToken: token, serverName,
  }) : "", [open, origin, mode, token, serverName])
  return { mode, setMode, hasToken, includeToken, setIncludeToken, qrPayload }
}
