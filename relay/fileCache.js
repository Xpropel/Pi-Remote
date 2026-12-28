"use strict";
/**
 * Ephemeral in-memory file cache on the relay (memory-only, never persisted, default TTL 5 minutes).
 *
 * Design goals:
 *   1. When a model references a file in a reply, the host extension pre-uploads small files (<= 512KB) here for 5 minutes;
 *   2. Clicking the file within 5 minutes serves it immediately from memory;
 *   3. After 5 minutes (or for large/archived uncached files), expired entries are removed and the relay fetches live from the host,
 *      backfilling the 5-minute cache for quick re-opens;
 *   4. Never persisted, never caches encrypted (enc) rooms, never caches paths containing `..`, strictly scoped by account + device/room + cwd.
 */

const { normalizePlatform } = require("./devicePaths");
const { projectKey } = require("./sessionAccess");

const DEFAULT_FILE_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_FILE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_FILE_CACHE_MAX_ITEMS = 128;
/** 5 MB for text; 5 MB image encoded as base64 is ~6.67 MB */
const DEFAULT_FILE_CACHE_ITEM_MAX_UTF8 = 5 * 1024 * 1024;
const DEFAULT_FILE_CACHE_ITEM_MAX_B64 = Math.ceil((5 * 1024 * 1024 * 4) / 3) + 4096;

/**
 * @typedef {{accountId?: string, deviceId?: string, roomId?: string, cwd?: string, platform?: string}} FileScope
 * @typedef {{name: string, mimeType: string, size: number, encoding: "base64" | "utf8", data: string,
 *   truncated: boolean, resolvedPath?: string}} FilePayload
 * @typedef {{primaryKey: string, scopeKey: string, canonicalPath: string, canonicalDisplay: string, aliases: Set<string>,
 *   payload: FilePayload, bytes: number, uploadedAt: number, expiresAt: number}} FileEntry
 * @typedef {{ttlMs?: number, maxBytes?: number, maxItems?: number, now?: () => number, sweepIntervalMs?: number}} CacheOptions
 */

/** @param {string} platform @param {string} cwd */
function pathSyntax(platform, cwd) {
  return normalizePlatform(platform) || (/^(?:[a-z]:[\\/]|\\\\)/i.test(cwd) ? "windows" : "linux");
}

// A failed cache check simply leaves validation to the computer. Avoid
// retaining credentials even under a short alias. The host additionally
// checks the actual file behind the requested name before opening it.
/** @param {string} key */
function privateConfig(key) {
  return /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$)[^/]+)?|\.npmrc|\.netrc|\.git-credentials)$/i.test(key) ||
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.pi\/agent)\//i.test(key) ||
    /(?:^|\/)relay\/config\.json$/i.test(key);
}

// Only cache unambiguous project-relative paths. A request using an
// absolute path must name a file inside this exact workspace.
/** @param {unknown} rawPath @param {FileScope} [scope] */
function normalizeCachePath(rawPath, { cwd = "", platform = "" } = {}) {
  if (typeof rawPath !== "string" || !rawPath || rawPath.trim() !== rawPath ||
      rawPath.length > 4096 || /[\x00-\x1f\x7f]/.test(rawPath)) return null;
  const win = pathSyntax(platform, cwd) === "windows";
  /** @param {string} value */
  const slash = value => win ? value.replace(/\\/g, "/").replace(/^\/\/\?\//, "").toLowerCase() : value;
  const raw = slash(rawPath);
  if ((!win && raw.includes("\\")) || raw.endsWith("/") || raw.split("/").includes("..")) return null;
  let relative = raw;
  if (raw.startsWith("/") || (win && /^[a-z]:/.test(raw))) {
    if (!cwd) return null;
    const prefix = slash(cwd).replace(/\/+$/, "") + "/";
    if (!raw.startsWith(prefix)) return null;
    relative = raw.slice(prefix.length);
  }
  const parts = relative.split("/").filter(part => part && part !== ".");
  if (!parts.length || (win && parts.some(seg => /[:*?"<>|]|[ .]$/.test(seg)))) return null;
  const path = parts.join("/");
  return privateConfig(path) ? null : path;
}

/** Preserve native case and use length-independent components without delimiter ambiguity.
 * @param {FileScope} [scope] */
function scopeKeyOf({ accountId = "", deviceId = "", roomId = "", cwd = "", platform = "" } = {}) {
  const acct = String(accountId || "").trim() || "admin";
  const dev = String(deviceId || "").trim();
  const room = String(roomId || "").trim();
  if (!dev && !room) return "";
  const prefix = JSON.stringify([acct, dev ? "device" : "room", dev || room]);
  if (!cwd) return prefix;
  const syntax = pathSyntax(platform, cwd);
  const project = projectKey(cwd, syntax);
  return project ? prefix + "|c:" + JSON.stringify([syntax, project]) : "";
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Preserve the displayed file size separately from the cache's memory cost.
 * @param {unknown} raw @param {number} [maxUtf8] @param {number} [maxB64] */
function cleanCachedFilePayload(raw, maxUtf8 = DEFAULT_FILE_CACHE_ITEM_MAX_UTF8, maxB64 = DEFAULT_FILE_CACHE_ITEM_MAX_B64) {
  if (!isRecord(raw)) return null;
  const encoding = raw.encoding === "utf8" || raw.encoding === "base64" ? raw.encoding : null;
  if (!encoding || typeof raw.data !== "string") return null;
  const bytes = Buffer.byteLength(raw.data, "utf8");
  const limit = encoding === "base64" ? maxB64 : maxUtf8;
  const oversized = bytes > limit;
  const name = typeof raw.name === "string" ? raw.name.slice(0, 255) : "";
  const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.slice(0, 128) : "";
  const size = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? Math.trunc(raw.size)
    : encoding === "base64" && !oversized ? Math.floor(raw.data.replace(/[=\s]/g, "").length * 3 / 4) : bytes;
  const resolvedPath = typeof raw.resolvedPath === "string" && raw.resolvedPath.trim() ? raw.resolvedPath.trim().slice(0, 4096) : undefined;
  /** @type {FilePayload} */
  const payload = {
    name,
    mimeType,
    size,
    encoding,
    data: raw.data,
    truncated: raw.truncated === true,
    ...(resolvedPath ? { resolvedPath } : {}),
  };
  return { payload, bytes, oversized };
}

class EphemeralFileCache {
  /** @param {CacheOptions} [options] */
  constructor(options = {}) {
    const rawTtl = Number(options.ttlMs);
    this.ttlMs = Number.isFinite(rawTtl) && rawTtl >= 10 ? Math.trunc(rawTtl) : DEFAULT_FILE_CACHE_TTL_MS;
    const rawMaxBytes = Number(options.maxBytes);
    this.maxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? Math.trunc(rawMaxBytes) : DEFAULT_FILE_CACHE_MAX_BYTES;
    const rawMaxItems = Number(options.maxItems);
    this.maxItems = Number.isFinite(rawMaxItems) && rawMaxItems > 0 ? Math.trunc(rawMaxItems) : DEFAULT_FILE_CACHE_MAX_ITEMS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    /** @type {Map<string, FileEntry>} */
    this.entries = new Map();
    /** @type {Map<string, string>} */
    this.aliases = new Map();
    this.totalBytes = 0;
    this._nextExpiry = Infinity;
    // Results can arrive out of order on different sockets. Order reads by
    // dispatch, and host invalidations/prefetches by receipt on the relay.
    this._revision = 0;
    this._discardedThrough = 0;
    /** @type {Map<string, {revision: number, expiresAt: number}>} */
    this._changes = new Map();

    const sweepInterval = options.sweepIntervalMs === 0
      ? 0
      : (Number.isFinite(Number(options.sweepIntervalMs)) && Number(options.sweepIntervalMs) > 0
          ? Math.trunc(Number(options.sweepIntervalMs))
          : Math.min(Math.max(Math.floor(this.ttlMs / 2), 1000), 30 * 1000));
    /** @type {NodeJS.Timeout | null} */
    this._timer = null;
    if (sweepInterval > 0) {
      this._timer = setInterval(() => {
        this.sweep();
      }, sweepInterval);
      if (typeof this._timer.unref === "function") this._timer.unref();
    }
  }

  /** @param {string} scopeKey @param {string} pathKey */
  _fullKey(scopeKey, pathKey) {
    return `${scopeKey}\0${pathKey}`;
  }

  /** A read may discover its canonical path only in the host's response.
   * @param {FileScope} scope @param {string} path @returns {(file: unknown) => boolean} */
  beginRead(scope, path) {
    const revision = ++this._revision;
    // An explicit miss can retire a preview. Network or storage errors
    // convey no such evidence, so callers leave the cache alone on those.
    return (file) => file === null
      ? this._invalidate(scope, [path], revision) > 0
      : this.put(scope, { path, file }, revision);
  }

  /** @param {FileScope} scope @param {string} scopeKey @param {number} revision */
  _current(scope, scopeKey, revision) {
    if (revision <= this._discardedThrough || (this._changes.get(scopeKey)?.revision ?? 0) >= revision) return false;
    if (!scope.deviceId) return true;
    const device = scopeKeyOf({ accountId: scope.accountId, deviceId: scope.deviceId });
    return (this._changes.get(device)?.revision ?? 0) < revision;
  }

  /** @param {string} key @param {number} revision */
  _recordChange(key, revision) {
    this._changes.delete(key);
    this._changes.set(key, { revision, expiresAt: this.now() + this.ttlMs });
    this._pruneChanges();
  }

  _pruneChanges() {
    // Bound metadata even for invalidations of uncached files. Once we forget
    // a path, skip older backfills rather than risk reviving a stale file.
    const now = this.now();
    for (const [key, change] of this._changes) {
      if (this._changes.size <= 4 * this.maxItems && change.expiresAt > now) break;
      this._discardedThrough = Math.max(this._discardedThrough, change.revision);
      this._changes.delete(key);
    }
  }

  /** @param {FileEntry} entry */
  _deleteEntry(entry) {
    if (!entry) return false;
    if (!this.entries.delete(entry.primaryKey)) return false;
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    for (const aliasKey of entry.aliases) {
      if (this.aliases.get(aliasKey) === entry.primaryKey) this.aliases.delete(aliasKey);
    }
    return true;
  }

  /** Remove expired entries (free memory once past the 5-minute TTL). */
  sweep() {
    this._pruneChanges();
    const now = this.now();
    let removed = 0;
    // This minimum can be early when an entry is replaced, never late.
    // Do not assume insertion order follows a laptop clock after sleep.
    if (now < this._nextExpiry) return 0;
    this._nextExpiry = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.expiresAt <= now) {
        if (this._deleteEntry(entry)) removed += 1;
      } else {
        this._nextExpiry = Math.min(this._nextExpiry, entry.expiresAt);
      }
    }
    return removed;
  }

  /**
   * Write a temporary cache entry with fixed TTL ttlMs (default 5 minutes).
   * Returns true on success; false when oversized, invalid, or missing scope.
   * @param {FileScope} scope @param {{path?: unknown, resolvedPath?: unknown, file?: unknown}} [input] @param {number} [revision] */
  put(scope, { path: requestedPath, resolvedPath, file } = {}, revision = ++this._revision) {
    const scopeKey = scopeKeyOf(scope);
    if (!scopeKey) return false;
    const cleaned = cleanCachedFilePayload(file);
    if (!cleaned) return false;

    const resolved = cleaned.payload.resolvedPath;
    const canonicalRaw = (typeof resolvedPath === "string" && resolvedPath.trim()) || resolved || requestedPath;
    const canonicalKey = normalizeCachePath(canonicalRaw, scope);
    if (!canonicalKey) return false;
    const reqKey = requestedPath === canonicalRaw ? canonicalKey : normalizeCachePath(requestedPath, scope);
    if (!reqKey || (resolved && resolved !== canonicalRaw && !normalizeCachePath(resolved, scope))) return false;

    const primaryKey = this._fullKey(scopeKey, canonicalKey);
    const aliases = new Set([primaryKey]);
    if (reqKey !== canonicalKey) aliases.add(this._fullKey(scopeKey, reqKey));
    if (!this._current(scope, scopeKey, revision)) return false;
    for (const key of aliases) {
      if ((this._changes.get(key)?.revision ?? 0) >= revision) return false;
    }
    // Remove a previous exact-name entry when rebinding a short path.
    // Otherwise it reappears on the next edit or eviction of the alias.
    // A previous folder match remains available by its own full path.
    for (const key of aliases) {
      const previous = this.aliases.get(key);
      if (previous && previous !== key) {
        this.entries.get(previous)?.aliases.delete(key);
        this.aliases.delete(key);
      }
      this._retire(key, revision);
    }

    // The new bytes supersede the old copy even when there is no room
    // to retain them. Do not evict an unrelated file just to learn that.
    if (cleaned.oversized || cleaned.bytes > this.maxBytes) return false;
    this.sweep();
    while (this.entries.size >= this.maxItems || this.totalBytes + cleaned.bytes > this.maxBytes) {
      const oldest = this.entries.values().next().value;
      if (!oldest) break;
      this._deleteEntry(oldest);
    }
    if (this.totalBytes + cleaned.bytes > this.maxBytes) return false;

    const now = this.now();
    const entry = {
      primaryKey,
      scopeKey,
      canonicalPath: canonicalKey,
      canonicalDisplay: typeof canonicalRaw === "string" ? canonicalRaw : canonicalKey,
      aliases,
      payload: cleaned.payload,
      bytes: cleaned.bytes,
      uploadedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(primaryKey, entry);
    this._nextExpiry = Math.min(this._nextExpiry, entry.expiresAt);
    this.totalBytes += cleaned.bytes;
    for (const aliasKey of aliases) this.aliases.set(aliasKey, primaryKey);
    return true;
  }

  /**
   * Read an unexpired cached copy; entries past the 5-minute TTL are deleted and return null (no sliding renewal).
   * @param {FileScope} scope @param {unknown} requestedPath */
  get(scope, requestedPath) {
    const scopeKey = scopeKeyOf(scope);
    if (!scopeKey) return null;
    const pathKey = normalizeCachePath(requestedPath, scope);
    if (!pathKey) return null;
    const lookupKey = this._fullKey(scopeKey, pathKey);
    const primaryKey = this.aliases.get(lookupKey) || lookupKey;
    const entry = this.entries.get(primaryKey);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this._deleteEntry(entry);
      return null;
    }
    // Keep the get_file response contract intact: include resolvedPath when matched via alias
    // (e.g., short filename resolving to a nested file), and omit it on direct relative-path hits.
    /** @type {FilePayload} */
    const out = {
      name: entry.payload.name,
      mimeType: entry.payload.mimeType,
      size: entry.payload.size,
      encoding: entry.payload.encoding,
      data: entry.payload.data,
      truncated: entry.payload.truncated,
    };
    if (pathKey !== entry.canonicalPath && entry.canonicalDisplay) {
      out.resolvedPath = entry.canonicalDisplay.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    } else if (entry.payload.resolvedPath && pathKey !== entry.canonicalPath) {
      out.resolvedPath = entry.payload.resolvedPath;
    }
    return out;
  }

  // Also fence a response still in flight for this device. No file
  // from the previous grant can refill the cache after a scope change.
  /** @param {string} accountId @param {string} deviceId */
  withdraw(accountId, deviceId) {
    const prefix = scopeKeyOf({ accountId, deviceId });
    if (!prefix) return;
    this._recordChange(prefix, ++this._revision);
    for (const entry of this.entries.values()) {
      if (entry.scopeKey === prefix || entry.scopeKey.startsWith(prefix + "|c:")) this._deleteEntry(entry);
    }
  }

  // Retire all current names of the same snapshot, including the revision
  // barrier for names discovered only after an earlier read returns.
  /** @param {string} lookupKey @param {number} revision */
  _retire(lookupKey, revision) {
    const primaryKey = this.aliases.get(lookupKey) || lookupKey;
    const entry = this.entries.get(primaryKey);
    if (entry) {
      for (const key of entry.aliases) this._recordChange(key, revision);
      return this._deleteEntry(entry);
    }
    this._recordChange(lookupKey, revision);
    return false;
  }

  /** Invalidate specific paths (or an entire scope) immediately (e.g., after write/edit modifies a file).
   * @param {FileScope} scope @param {unknown} [paths] */
  invalidate(scope, paths) {
    return this._invalidate(scope, paths, ++this._revision);
  }

  /** @param {FileScope} scope @param {unknown} paths @param {number} revision */
  _invalidate(scope, paths, revision) {
    const scopeKey = scopeKeyOf(scope);
    if (!scopeKey || !this._current(scope, scopeKey, revision)) return 0;
    let removed = 0;
    if (!Array.isArray(paths) || paths.length === 0) {
      this._recordChange(scopeKey, revision);
      for (const entry of this.entries.values()) {
        if (entry.scopeKey === scopeKey && this._deleteEntry(entry)) removed += 1;
      }
      return removed;
    }
    for (const rawPath of paths) {
      const pathKey = normalizeCachePath(rawPath, scope);
      if (!pathKey) continue;
      const lookupKey = this._fullKey(scopeKey, pathKey);
      if ((this._changes.get(lookupKey)?.revision ?? 0) >= revision) continue;
      if (this._retire(lookupKey, revision)) removed++;
    }
    return removed;
  }

  stats() {
    this.sweep();
    return {
      count: this.entries.size,
      totalBytes: this.totalBytes,
      ttlMs: this.ttlMs,
    };
  }

  dispose() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.entries.clear();
    this.aliases.clear();
    this._changes.clear();
    this._discardedThrough = this._revision;
    this.totalBytes = 0;
    this._nextExpiry = Infinity;
  }
}

module.exports = {
  DEFAULT_FILE_CACHE_TTL_MS,
  DEFAULT_FILE_CACHE_MAX_BYTES,
  DEFAULT_FILE_CACHE_MAX_ITEMS,
  normalizeCachePath,
  scopeKeyOf,
  EphemeralFileCache,
};
