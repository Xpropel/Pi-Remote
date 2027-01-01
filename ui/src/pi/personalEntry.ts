import { LOGIN_KEY } from "@/relay/credentials"
import { personalLink, preloadAllowed } from "./team/mode"

export const loadPersonalRelay = () => import("./PersonalRelay")

// Loading the module does not open a socket. The mounted controller owns
// authentication, including URL validation and the exact login it restores.
export function preparePersonalRelay() {
  if (preloadAllowed()) void loadPersonalRelay().catch(() => {})
}

export function prepareReturningLogin() {
  if (personalLink()) return preparePersonalRelay()
  try {
    // A marker is just a loading hint. Never pass its contents to an import.
    if (localStorage.getItem(LOGIN_KEY)) preparePersonalRelay()
  } catch {
    // Restricted storage can still use the manual sign-in form.
  }
}
