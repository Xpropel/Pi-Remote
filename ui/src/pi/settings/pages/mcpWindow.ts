import type { ComputerMcp, McpCommit, McpPage, McpTarget } from "../../../relay/data/computerMcp.ts"
import { DATA_LIMITS } from "../../../relay/data/contract.generated.ts"
import { invalidData } from "../../../relay/data/queryClient.ts"

export const MCP_VISIBLE = 25
export type McpWindow = McpPage & { cursorChanged?: boolean }

/** A settings edit leaves names, order and filters intact. The receipt
 * replaces that one row. Rebuild a stale cursor only if the user actually
 * asks to advance beyond the pages already loaded. */
export function patchMcpWindow(page: McpWindow, commit: McpCommit): McpWindow | undefined {
  const { receipt, from } = commit
  if (!("server" in receipt) || page.revision !== from || page.workspace !== receipt.workspace ||
      page.deviceId !== receipt.deviceId) return
  const position = page.servers.findIndex(row => row.name === receipt.server.name)
  if (position < 0) return
  const servers = page.servers.slice()
  servers[position] = receipt.server
  return { ...page, revision: receipt.revision, servers, cursorChanged: !!page.nextCursor }
}

export async function readMcpWindow(
  client: ComputerMcp, target: McpTarget, query: string, signal: AbortSignal, before?: McpWindow,
): Promise<McpWindow> {
  const wanted = (before?.servers.length ?? 0) + MCP_VISIBLE
  let page: McpWindow | undefined = before?.cursorChanged ? undefined : before
  if (page && (!page.nextCursor || Number(page.nextCursor.slice(17)) !== page.servers.length)) throw invalidData()
  const seen = new Set(page?.servers.map(item => item.name))
  const servers = page?.servers.slice() ?? []
  do {
    const limit = Math.min(wanted - servers.length, DATA_LIMITS.mcpPage)
    const next = await client.read(target, {
      limit, ...(query && { query }), ...(page?.nextCursor && { cursor: page.nextCursor }),
    }, signal)
    if (page && (next.revision !== page.revision || next.total !== page.total || next.invalidCount !== page.invalidCount)) throw invalidData()
    for (const item of next.servers) {
      if (seen.has(item.name)) throw invalidData()
      seen.add(item.name)
      servers.push(item)
    }
    page = next
  } while (page.nextCursor && servers.length < wanted)
  return { ...page, servers }
}
