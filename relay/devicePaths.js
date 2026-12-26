"use strict";
// Path rules are also used in the background catalog writer. Keep them
// independent of the relay roster, server configuration and discovery.
/** Normalize device platform to windows / macos / linux: Node reports "darwin" on macOS. */
const PLATFORM_ALIASES = {
  windows: "windows", win32: "windows", win: "windows",
  macos: "macos", darwin: "macos", mac: "macos", osx: "macos",
  linux: "linux",
};
const POSIX_PLATFORMS = new Set(["macos", "linux", "freebsd", "openbsd", "netbsd", "sunos", "aix", "android"]);

function normalizePlatform(value) {
  const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!raw) return "";
  return Object.hasOwn(PLATFORM_ALIASES, raw) ? PLATFORM_ALIASES[raw] : raw.replace(/[^a-z0-9_-]/g, "").slice(0, 32);
}

/**
 * Compare paths using the device platform's rules (matching host attach): Windows uses backslash
 * separators and is case-insensitive; macOS (default APFS) is case-insensitive; Linux etc. are
 * case-sensitive. Unspecified platforms accept either kind of separator.
 */
function normPath(rawPath, platform = "") {
  const plat = normalizePlatform(platform);
  const posix = POSIX_PLATFORMS.has(plat);
  let normalized = String(rawPath || "");
  if (!normalized) return "";
  if (!posix) normalized = normalized.replace(/\\/g, "/");
  // Resolve . and .. segments to stop `cwd: "/allowed/../../etc"` from bypassing prefix checks (M-3),
  // while keeping Windows drive roots ("D:\" -> "d:"), UNC ("\\server\share\x\" -> "//server/share/x"),
  // and POSIX root ("/" -> "/") comparison keys identical.
  const resolveSegments = (parts, clampRoot) => {
    const stack = [];
    for (const part of parts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
        else if (!clampRoot) stack.push("..");
      } else {
        stack.push(part);
      }
    }
    return stack;
  };
  let out;
  if (!posix && /^\/\/[^/]/.test(normalized)) {
    const parts = normalized.slice(2).split("/");
    const host = parts[0] || "";
    const share = parts.length > 1 && parts[1] ? parts[1] : "";
    if (share) {
      const rest = resolveSegments(parts.slice(2), true);
      out = "//" + host + "/" + share + (rest.length ? "/" + rest.join("/") : "");
    } else {
      out = "//" + host;
    }
  } else if (!posix && /^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const rest = resolveSegments(normalized.slice(2).split("/"), true);
    out = rest.length ? drive + "/" + rest.join("/") : drive;
  } else if (normalized.startsWith("/")) {
    const rest = resolveSegments(normalized.split("/"), true);
    out = "/" + rest.join("/");
  } else {
    const rest = resolveSegments(normalized.split("/"), false);
    out = rest.length ? rest.join("/") : ".";
  }
  return !posix || plat === "macos" ? out.toLowerCase() : out;
}

/**
 * Canonical display form for session cwd (used on room registration, manifest ingest, and session listing;
 * comparisons still go through normPath). Windows paths (drive letter or UNC prefix on non-POSIX platforms)
 * normalize slashes to backslashes, uppercase the drive letter, and strip trailing separators (keeping "D:\").
 * Others (macOS/Linux) only strip trailing "/" (keeping "/") and leave backslashes untouched. Non-strings pass through.
 */
function canonicalCwd(rawPath, platform = "") {
  if (typeof rawPath !== "string" || !rawPath) return rawPath;
  const posix = POSIX_PLATFORMS.has(normalizePlatform(platform));
  if (!posix && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(rawPath)) {
    const windows = rawPath.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return rawPath.replace(/\/+$/, "") || "/";
}

/** cwd must exactly match a project entry (ignoring trailing slashes, case per platform). Subdirectories do not match, keeping attach and UI rules aligned. */
function cwdAllowed(projects, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd) return false;
  return (Array.isArray(projects) ? projects : []).some((project) => normPath(project, platform) === normalizedCwd);
}

/** Browse root check (P9 C): same normPath basis as cwdAllowed; requires exact match or a separator boundary
 *  so `/Users/user2` does not match `/Users/user`, while `/Users/user/x` does. */
function underRoots(roots, cwd, platform = "") {
  const normalizedCwd = normPath(cwd, platform);
  if (!normalizedCwd || !Array.isArray(roots)) return false;
  for (const root of roots) {
    const normalizedRoot = normPath(root, platform);
    if (!normalizedRoot) continue;
    if (normalizedRoot === normalizedCwd) return true;
    const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : normalizedRoot + "/";
    if (normalizedCwd.startsWith(prefix)) return true;
  }
  return false;
}

module.exports = { normalizePlatform, normPath, canonicalCwd, cwdAllowed, underRoots };
