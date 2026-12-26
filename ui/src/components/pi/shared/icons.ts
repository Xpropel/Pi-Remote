import { createLucideIcon, LaptopMinimal, Monitor, Server, type IconComponent } from "@/components/kit/icons"

/** Device platform -> icon: darwin / macos -> laptop; win32 / windows -> monitor; linux -> server; other -> monitor */
export function piPlatformIconOf(platform: string | null | undefined): IconComponent {
  const key = (platform || "").trim().toLowerCase()
  if (key === "darwin" || key === "macos" || key === "mac") return LaptopMinimal
  if (key === "linux") return Server
  return Monitor
}

/** Wide terminal icon (geometry matches TerminalWideIcon in ch2/TerminalCard; avoids importing ch2 and ch2.css) */
export const PiTerminalIcon = createLucideIcon("PiTerminalWide", [
  ["rect", { x: "2.8", y: "4.4", width: "18.4", height: "15.2", rx: "2.6", key: "frame" }],
  ["path", { d: "m7.2 9.6 3.6 2.4-3.6 2.4", key: "chevron" }],
  ["path", { d: "M13.1 14.6h4.1", key: "cursor" }],
])
