import type { CapacitorConfig } from "@capacitor/cli"

/**
 * Capacitor v7 configuration for the Pi-Remote Android app.
 *
 * Key design choices:
 *   - `webDir: "../web"` reuses the exact Vite production build produced by
 *     `cd ui && npm run build` (zero separate UI fork).
 *   - `server.androidScheme: "http"` + `hostname: "localhost"`:
 *     In Chromium / Android System WebView, `http://localhost` is a W3C Secure
 *     Context (`window.isSecureContext === true`), so WebCrypto E2EE (including
 *     encrypted PTY shells), IndexedDB identity keys, and Clipboard all work
 *     100%, while also permitting direct LAN `ws://192.168.x.x:7002` WebSockets
 *     AND public `wss://` relays without Mixed Content blocks.
 */
const config: CapacitorConfig = {
  appId: "com.piremote.app",
  appName: "Pi-Remote",
  webDir: "../web",
  android: {
    path: "../android",
    allowMixedContent: true,
    webContentsDebuggingEnabled: false,
  },
  ios: {
    path: "../ios",
    contentInset: "never",
    allowsLinkPreview: false,
    scrollEnabled: false,
    backgroundColor: "#141416",
    webContentsDebuggingEnabled: false,
  },
  server: {
    androidScheme: "http",
    iosScheme: "capacitor",
    hostname: "localhost",
    cleartext: true,
  },
  plugins: {
    Keyboard: {
      resize: "body",
      resizeOnFullScreen: true,
    },
    StatusBar: {
      overlaysWebView: false,
    },
  },
}

export default config
