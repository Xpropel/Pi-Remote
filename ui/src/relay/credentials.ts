// Reserved credentials must not be interpreted as a hostname, QR token or personal viewer token.
export const hasTeamCredential = (value: string) => /pt[miehs]1\.[a-f0-9]{32}\./i.test(value)

export const LOGIN_KEY = "pi_remote_login_v2"
