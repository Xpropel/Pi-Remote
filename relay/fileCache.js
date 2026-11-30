"use strict";
/**
 * 中转端临时文件内存缓存（仅驻留内存、永不落盘、默认保留 5 分钟）。
 *
 * 设计目标：
 *   1. 模型在回复里引用文件时，本机扩展自动将小文件（≤512KB）预上传到这里，保留 5 分钟；
 *   2. 5 分钟内用户点击该文件，中转直接命中内存缓存秒开；
 *   3. 超过 5 分钟（或未预上传的大文件 / 归档会话文件），缓存过期清除，用户点击时由中转立即向本机实时拉取，
 *      拉取成功后回填 5 分钟临时缓存供短时复看；
 *   4. 绝不落盘、绝不缓存加密房间（enc）、绝不缓存包含 `..` 的路径，按 account + device/room + cwd 严格隔离。
 */

const { normPath } = require("./devices");

const DEFAULT_FILE_CACHE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_FILE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const DEFAULT_FILE_CACHE_MAX_ITEMS = 128;
/** 文本 5 MB，图片 5 MB 转 base64 约 6.67 MB */
const DEFAULT_FILE_CACHE_ITEM_MAX_UTF8 = 5 * 1024 * 1024;
const DEFAULT_FILE_CACHE_ITEM_MAX_B64 = Math.ceil((5 * 1024 * 1024 * 4) / 3) + 4096;

function isWindowsPlatform(platform) {
  const p = String(platform || "").toLowerCase();
  return p === "win32" || p === "windows";
}

function normalizePosixSlashes(raw) {
  return String(raw || "").trim().replace(/\\/g, "/");
}

/**
 * 规范化缓存内的文件路径键：
 *   - 拒绝空串、空字节、超长路径和含 `..` 段的路径（返回 null → 强制走本机路径监狱）
 *   - 绝对路径落在 cwd 内时折叠成相对 cwd 的路径，使 `D:/proj/a.md`、`./a.md`、`a.md` 命中同一条目
 */
function normalizeCachePath(rawPath, { cwd = "", platform = "" } = {}) {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096 || trimmed.indexOf("\0") >= 0) return null;
  const win = isWindowsPlatform(platform);
  let p = normalizePosixSlashes(trimmed);
  if (win) p = p.replace(/^\/\/\?\//, "");
  // 先拒绝任何 `..` 路径段，避免绕过本机路径监狱
  const rawSegs = p.split("/");
  if (rawSegs.some((seg) => seg === "..")) return null;

  // 若给了 cwd 且传入了绝对路径，落在 cwd 内则折成相对路径
  if (cwd) {
    let base = normalizePosixSlashes(cwd);
    if (win) base = base.replace(/^\/\/\?\//, "");
    base = base.replace(/\/+$/, "");
    if (base) {
      const pCmp = win ? p.toLowerCase() : p;
      const bCmp = win ? base.toLowerCase() : base;
      if (pCmp === bCmp) return null; // 目录本身不是文件
      if (pCmp.startsWith(bCmp + "/")) {
        p = p.slice(base.length + 1);
      }
    }
  }

  // 去掉相对路径前导 ./
  p = p.replace(/^(?:\.\/)+/, "").replace(/\/{2,}/g, "/");
  if (!p || p.endsWith("/")) return null;
  return win ? p.toLowerCase() : p;
}

/** 构造作用域键：严格隔离账号、设备/房间与工作目录。 */
function scopeKeyOf({ accountId = "", deviceId = "", roomId = "", cwd = "", platform = "" } = {}) {
  const acct = String(accountId || "").trim() || "admin";
  const dev = String(deviceId || "").trim();
  const room = String(roomId || "").trim();
  const cwdNorm = cwd ? normPath(String(cwd), platform || "") : "";
  if (dev && cwdNorm) return `a:${acct}|d:${dev}|c:${cwdNorm}`;
  if (room && cwdNorm) return `a:${acct}|r:${room}|c:${cwdNorm}`;
  if (room) return `a:${acct}|r:${room}`;
  if (dev) return `a:${acct}|d:${dev}`;
  return "";
}

/** 校验并拷贝 get_file 载荷；返回 { payload, bytes } 或 null。 */
function cleanCachedFilePayload(raw, maxUtf8 = DEFAULT_FILE_CACHE_ITEM_MAX_UTF8, maxB64 = DEFAULT_FILE_CACHE_ITEM_MAX_B64) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const encoding = raw.encoding === "utf8" || raw.encoding === "base64" ? raw.encoding : null;
  if (!encoding || typeof raw.data !== "string") return null;
  const bytes = Buffer.byteLength(raw.data, "utf8");
  const limit = encoding === "base64" ? maxB64 : maxUtf8;
  if (bytes > limit) return null;
  const name = typeof raw.name === "string" ? raw.name.slice(0, 255) : "";
  const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.slice(0, 128) : "";
  const size = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size >= 0 ? Math.trunc(raw.size) : bytes;
  const resolvedPath = typeof raw.resolvedPath === "string" && raw.resolvedPath.trim() ? raw.resolvedPath.trim().slice(0, 4096) : undefined;
  const payload = {
    name,
    mimeType,
    size,
    encoding,
    data: raw.data,
    truncated: raw.truncated === true,
    ...(resolvedPath ? { resolvedPath } : {}),
  };
  return { payload, bytes };
}

class EphemeralFileCache {
  constructor(options = {}) {
    const rawTtl = Number(options.ttlMs);
    this.ttlMs = Number.isFinite(rawTtl) && rawTtl >= 10 ? Math.trunc(rawTtl) : DEFAULT_FILE_CACHE_TTL_MS;
    const rawMaxBytes = Number(options.maxBytes);
    this.maxBytes = Number.isFinite(rawMaxBytes) && rawMaxBytes > 0 ? Math.trunc(rawMaxBytes) : DEFAULT_FILE_CACHE_MAX_BYTES;
    const rawMaxItems = Number(options.maxItems);
    this.maxItems = Number.isFinite(rawMaxItems) && rawMaxItems > 0 ? Math.trunc(rawMaxItems) : DEFAULT_FILE_CACHE_MAX_ITEMS;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    /** primaryKey -> { primaryKey, scopeKey, canonicalPath, aliases: Set<string>, payload, bytes, uploadedAt, expiresAt } */
    this.entries = new Map();
    /** aliasFullKey -> primaryKey */
    this.aliases = new Map();
    this.totalBytes = 0;

    const sweepInterval = options.sweepIntervalMs === 0
      ? 0
      : (Number.isFinite(Number(options.sweepIntervalMs)) && Number(options.sweepIntervalMs) > 0
          ? Math.trunc(Number(options.sweepIntervalMs))
          : Math.min(Math.max(Math.floor(this.ttlMs / 2), 1000), 30 * 1000));
    this._timer = null;
    if (sweepInterval > 0) {
      this._timer = setInterval(() => {
        this.sweep();
      }, sweepInterval);
      if (typeof this._timer.unref === "function") this._timer.unref();
    }
  }

  _fullKey(scopeKey, pathKey) {
    return `${scopeKey}\0${pathKey}`;
  }

  _deleteEntry(entry) {
    if (!entry) return false;
    if (!this.entries.delete(entry.primaryKey)) return false;
    this.totalBytes = Math.max(0, this.totalBytes - entry.bytes);
    for (const aliasKey of entry.aliases) {
      if (this.aliases.get(aliasKey) === entry.primaryKey) this.aliases.delete(aliasKey);
    }
    return true;
  }

  /** 清理已过期条目（超过 5 分钟立即释放内存）。 */
  sweep() {
    const now = this.now();
    let removed = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.expiresAt <= now) {
        if (this._deleteEntry(entry)) removed += 1;
      }
    }
    return removed;
  }

  /**
   * 写入一份临时缓存，固定保留 ttlMs（默认 5 分钟）。
   * 返回 true 表示写入成功；超限/非法/缺作用域返回 false。
   */
  put(scope, { path: requestedPath, resolvedPath, file } = {}) {
    const scopeKey = scopeKeyOf(scope);
    if (!scopeKey) return false;
    const cleaned = cleanCachedFilePayload(file);
    if (!cleaned) return false;
    if (cleaned.bytes > this.maxBytes) return false;

    const canonicalRaw = (typeof resolvedPath === "string" && resolvedPath.trim())
      || cleaned.payload.resolvedPath
      || requestedPath;
    const canonicalKey = normalizeCachePath(canonicalRaw, scope);
    if (!canonicalKey) return false;
    const reqKey = normalizeCachePath(requestedPath, scope);

    const primaryKey = this._fullKey(scopeKey, canonicalKey);
    // 覆盖旧条目（保留刷新后的最新 5 分钟 TTL）
    const existing = this.entries.get(primaryKey);
    if (existing) this._deleteEntry(existing);

    this.sweep();
    while (this.entries.size >= this.maxItems || this.totalBytes + cleaned.bytes > this.maxBytes) {
      const oldest = this.entries.values().next().value;
      if (!oldest) break;
      this._deleteEntry(oldest);
    }
    if (this.totalBytes + cleaned.bytes > this.maxBytes) return false;

    const now = this.now();
    const aliases = new Set([primaryKey]);
    if (reqKey && reqKey !== canonicalKey) {
      aliases.add(this._fullKey(scopeKey, reqKey));
    }
    const entry = {
      primaryKey,
      scopeKey,
      canonicalPath: canonicalKey,
      canonicalDisplay: (typeof resolvedPath === "string" && resolvedPath.trim()) || cleaned.payload.resolvedPath || (typeof requestedPath === "string" ? requestedPath.trim() : ""),
      aliases,
      payload: cleaned.payload,
      bytes: cleaned.bytes,
      uploadedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(primaryKey, entry);
    this.totalBytes += cleaned.bytes;
    for (const aliasKey of aliases) {
      this.aliases.set(aliasKey, primaryKey);
    }
    return true;
  }

  /**
   * 读取未过期的缓存副本；超过 5 分钟自动失效删除并返回 null（不续期）。
   */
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
    // 保持 get_file 响应契约一致：如果用户按别名（如短文件名）查到深层文件，带上 resolvedPath；
    // 如果用户直接按完整相对路径查询，不凭空附加 resolvedPath。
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

  /** 使指定作用域里的某些路径（或整组作用域）立即失效（例如文件被 write/edit 修改后）。 */
  invalidate(scope, paths) {
    const scopeKey = scopeKeyOf(scope);
    if (!scopeKey) return 0;
    let removed = 0;
    if (!Array.isArray(paths) || paths.length === 0) {
      for (const entry of [...this.entries.values()]) {
        if (entry.scopeKey === scopeKey && this._deleteEntry(entry)) removed += 1;
      }
      return removed;
    }
    for (const rawPath of paths) {
      const pathKey = normalizeCachePath(rawPath, scope);
      if (!pathKey) continue;
      const lookupKey = this._fullKey(scopeKey, pathKey);
      const primaryKey = this.aliases.get(lookupKey) || lookupKey;
      const entry = this.entries.get(primaryKey);
      if (entry && this._deleteEntry(entry)) removed += 1;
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
    this.totalBytes = 0;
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
