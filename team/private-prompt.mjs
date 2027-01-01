// Pi appends a <cwd> section even to --system-prompt. Use the public
// per-turn override to keep the worker's local path out of the request.
// This is the only extension loaded. It has no tools or commands.
export const ready = "pi-remote.team.private-prompt.v1"

/**
 * Only these two Pi callbacks are needed by the isolated worker extension.
 * @typedef {{ ui: { notify: (message: string, kind: "info") => void } }} Session
 * @param {{
 *   on(event: "before_agent_start", handler: () => { systemPrompt: string }): void,
 *   on(event: "session_start", handler: (event: unknown, ctx: Session) => void): void
 * }} pi
 */
export default function privatePrompt(pi) {
  pi.on("before_agent_start", () => ({
    systemPrompt: "You are Pi, a text-only assistant in a private team conversation. No tools or files are available. Use the supplied conversation for context and answer the latest message.",
  }))
  pi.on("session_start", (_event, ctx) => ctx.ui.notify(ready, "info"))
}
