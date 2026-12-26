import { t } from "../../i18n/index.ts"
import { openSealed } from "../contentDecrypt.ts"
import { RelayError, type Device, type RoomInfo } from "../devices.ts"
import { randomBinding } from "./mutationClient.ts"
import { invalidData } from "./queryClient.ts"

type FileRequest = { command: "get_file"; path: string; forceRefresh?: boolean }
type ImageRequest = { command: "get_image"; entryId: string; blockIndex: number }
type Locator = FileRequest | ImageRequest
type Context = {
  sessionId: string
  deviceId: string
  cwd: string
  sealed: boolean
  key: CryptoKey | null
  current: () => boolean
}
type Source = Pick<RoomInfo, "enc" | "firstMessageEnc" | "requiresSealedContent">

const MAX_CT = 10 * 1024 * 1024
const MAX_BODY = 7 * 1024 * 1024
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)

export function protectedPreview(device: Pick<Device, "auth" | "requiresSealedContent">, session: Source, live: boolean) {
  return device.auth === "key" || device.requiresSealedContent === true || session.requiresSealedContent === true ||
    !!session.enc || !!session.firstMessageEnc || (!live && device.requiresSealedContent !== false)
}

function locked() {
  return new RelayError("crypto_required", t("A matching content key is required to preview this file."))
}

function check(scope: Context) {
  if (!scope.current()) throw new RelayError("session_switched", t("Target session changed; operation was not executed"))
}

async function unpack(response: unknown, scope: Context, request: Locator, binding: string) {
  if (!scope.key || !record(response) || response.enc !== 1 || Object.keys(response).length !== 2 ||
      typeof response.ct !== "string" || !response.ct || response.ct.length > MAX_CT) throw locked()
  const bytes = await openSealed(scope.key, response.ct)
  check(scope)
  if (!bytes) throw locked()
  if (bytes.length > MAX_BODY) throw invalidData()
  let body: unknown
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) }
  catch { throw invalidData() }
  if (!record(body) || body.type !== "file.preview" || body.command !== request.command || body.binding !== binding ||
      body.deviceId !== scope.deviceId || body.sessionId !== scope.sessionId || body.cwd !== scope.cwd) throw invalidData()
  if (request.command === "get_file") {
    if (Object.keys(body).length !== 8 || body.path !== request.path) throw invalidData()
  } else if (Object.keys(body).length !== 9 || body.entryId !== request.entryId || body.blockIndex !== request.blockIndex) {
    throw invalidData()
  }
  return body.data
}

/** The locator and the one-use binding must match before a result can
 * enter the file pane or lightbox. A bad sealed reply never retries in
 * plaintext, even if the connection changes during decryption. */
export async function readFilePreview(
  scope: Context, request: Locator, execute: (args: Record<string, unknown>) => Promise<unknown>,
) {
  check(scope)
  if (scope.sealed && !scope.key) throw locked()
  const binding = scope.sealed ? randomBinding() : undefined
  const { sessionId, cwd } = scope
  const fields = request.command === "get_file"
    ? { path: request.path, ...(request.forceRefresh && { forceRefresh: true }) }
    : { entryId: request.entryId, blockIndex: request.blockIndex }
  const response = await execute({ sessionId, cwd, ...fields, ...(binding && { binding }) })
  check(scope)
  const data = binding ? await unpack(response, scope, request, binding) : response
  check(scope)
  if (!record(data) || "ct" in data || "enc" in data || typeof data.data !== "string") throw invalidData()
  if (request.command === "get_file") {
    if (data.encoding !== "utf8" && data.encoding !== "base64") throw invalidData()
  } else if (data.entryId !== request.entryId || data.blockIndex !== request.blockIndex ||
      typeof data.mimeType !== "string" || !/^image\/[a-z0-9.+-]+$/i.test(data.mimeType)) {
    throw invalidData()
  }
  return data
}
