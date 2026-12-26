/** getRandomValues is also available on LAN connections without randomUUID. */
export function randomBinding(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}
