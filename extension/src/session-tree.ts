import * as crypto from "node:crypto";
import { RemoteError } from "./constants";
import { activeBranchProof, resolveBranchTurn, validBranchId } from "./branch-history";
import type { BranchProof } from "./branch-history";
import { previewTarget } from "./session-files";

const TREE_HIDDEN = new Set(["label", "context_edit", "custom", "model_change", "thinking_level_change", "session_info"]);
const TREE_MODES = new Set(["default", "no-tools", "user-only", "labeled-only", "all"]);
const TREE_ACTIVE = 1, TREE_EXTRA = 2, TREE_TOOL = 4, TREE_USER = 8, TREE_MARKED = 16, TREE_FORK = 32;
type TreeWindow = { mode: string; activeOnly: boolean; positions: Uint32Array; total: number; focus: number };
type TreeLayout = { ids: string[]; flags: Uint8Array; depths: Uint32Array; window?: TreeWindow };
type TreeVersion = { revision: string; proof: BranchProof; layout?: TreeLayout };
const treeVersions = new WeakMap<BranchProof, TreeVersion>();

function treeVersion(bridge: any, sessionId: string, expected?: string) {
  if (!validBranchId(sessionId) || (expected !== undefined &&
      (typeof expected !== "string" || !/^[0-9a-f]{32}$/.test(expected)))) throw new RemoteError("bad_args");
  previewTarget(bridge, { sessionId });
  const sm = bridge.ctx?.sessionManager;
  const proof = sm && activeBranchProof(bridge, sm, true);
  if (!proof) throw new RemoteError("not_ready");
  let version = treeVersions.get(proof);
  if (expected && version?.revision !== expected) throw new RemoteError("stale_cursor");
  if (!version) {
    version = { revision: crypto.randomBytes(16).toString("hex"), proof };
    treeVersions.set(proof, version);
  }
  return { sm, version, leafId: sm.getLeafEntry()?.id ?? null };
}

export function checkTreeAction(bridge: any, kind: string, args: any) {
  if (kind !== "fork" && kind !== "clone" && kind !== "navigate_tree") return;
  if (args?.sessionId === undefined && args?.ifRevision === undefined) return;
  if (args?.ifRevision === undefined || (kind === "fork" && !validBranchId(args.entryId)) ||
      (kind === "navigate_tree" && !validBranchId(args.targetId))) throw new RemoteError("bad_args");
  treeVersion(bridge, args.sessionId, args.ifRevision);
  if (!bridge.isIdleNow()) throw new RemoteError("busy");
}

/** A preview is never a draft. Read just its prefix, including leading
 * whitespace handling, without joining a multi-megabyte tool result. */
function treePrefix(text: string, limit: number) {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function treePreview(entry: any): string {
  const value = entry.type === "message" ? entry.message : entry;
  if (!value || value.role === "system" || value.display === false) return "";
  let source: any;
  if (entry.type === "branch_summary" || entry.type === "compaction") source = value.summary;
  else if (entry.type === "message" && value.role === "bashExecution") source = value.command;
  else if (entry.type === "message" || entry.type === "custom_message") source = value.content;
  if (typeof source === "string") return treePrefix(source.trimStart(), 120).trimEnd();
  if (!Array.isArray(source)) return "";
  let text = "";
  for (const block of source) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const part = text ? block.text : block.text.trimStart();
    if (text) text += "\n";
    text += treePrefix(part, 121 - text.length);
    if (text.length >= 120) break;
  }
  return treePrefix(text, 120).trimEnd();
}

/** Preserve Pi's oldest-first sibling order, increasing presentation
 * depth at branch points only. The steady-state index contains ids and
 * numbers. It retains neither the Pi nodes, message text nor labels. */
function indexSessionTree(sm: any, version: TreeVersion, leafId: string | null): TreeLayout {
  if (version.layout) return version.layout;
  const all = sm.getEntries?.();
  if (!Array.isArray(all)) throw new RemoteError("not_ready");
  const n = all.length;
  if (n !== version.proof.count) throw new RemoteError("stale_cursor");
  const ids: string[] = [], flags = new Uint8Array(n), depths = new Uint32Array(n);
  const add = (entry: any, depth: number, active: boolean) => {
    if (entry.type === "usage" || entry.type === "custom_message" && entry.display === false ||
        entry.type === "message" && (entry.message?.role === "system" ||
          entry.message?.role === "custom" && entry.message?.display === false)) return;
    const role = entry.type === "message" && entry.message?.role;
    let tag = active ? TREE_ACTIVE : 0;
    if (TREE_HIDDEN.has(entry.type)) tag |= TREE_EXTRA;
    if (role === "toolResult") tag |= TREE_TOOL;
    if (role === "user") {
      tag |= TREE_USER;
      if (active && treePreview(entry)) tag |= TREE_FORK;
    }
    if (typeof sm.getLabel?.(entry.id) === "string") tag |= TREE_MARKED;
    flags[ids.length] = tag;
    depths[ids.length] = depth;
    ids.push(entry.id);
  };
  let linear = true, leaf = -1;
  for (let i = 0; i < n; i++) {
    const e = all[i];
    if (!validBranchId(e?.id) || (e.parentId != null && !validBranchId(e.parentId))) throw new RemoteError("stale_cursor");
    if ((e.parentId ?? null) !== (all[i - 1]?.id ?? null)) linear = false;
    if (e.id === leafId) leaf = i;
  }
  if (leafId && leaf < 0) throw new RemoteError("stale_cursor");
  if (linear) {
    for (let i = 0; i < n; i++) add(all[i], 0, i <= leaf);
  } else {
    const byId = new Map<string, number>();
    for (let i = 0; i < n; i++) byId.set(all[i].id, i);
    if (byId.size !== n) throw new RemoteError("stale_cursor");
    // The common single-child case needs no per-node child arrays.
    const only = new Int32Array(n).fill(-1), active = new Uint8Array(n);
    const forks = new Map<number, number[]>();
    const stack: number[] = [];
    for (let i = 0; i < n; i++) {
      const parent = byId.get(all[i].parentId);
      if (parent === undefined) stack.push(i);
      else if (only[parent] === -1) only[parent] = i;
      else {
        const siblings = forks.get(parent);
        if (siblings) siblings.push(i);
        else forks.set(parent, [only[parent], i]);
      }
    }
    for (let i = leaf; i >= 0; i = byId.get(all[i].parentId) ?? -1) {
      if (active[i]) throw new RemoteError("stale_cursor");
      active[i] = 1;
    }
    const level = new Uint32Array(n);
    const time = (i: number) => typeof all[i].timestamp === "number" ? all[i].timestamp : Date.parse(all[i].timestamp);
    stack.reverse();
    let visited = 0;
    while (stack.length) {
      const i = stack.pop()!;
      add(all[i], level[i], !!active[i]);
      visited++;
      const siblings = forks.get(i);
      if (siblings) {
        siblings.sort((a, b) => time(a) - time(b));
        for (let j = siblings.length - 1; j >= 0; j--) {
          level[siblings[j]] = level[i] + 1;
          stack.push(siblings[j]);
        }
      } else if (only[i] >= 0) {
        level[only[i]] = level[i];
        stack.push(only[i]);
      }
    }
    if (visited !== n) throw new RemoteError("stale_cursor");
  }
  const layout = { ids, flags, depths };
  if (n <= 200000) version.layout = layout;
  return layout;
}

function treeRow(sm: any, layout: TreeLayout, i: number) {
  const id = layout.ids[i], entry = sm.getEntry(id);
  if (!entry || entry.id !== id) throw new RemoteError("stale_cursor");
  const preview = treePreview(entry), label = sm.getLabel?.(id);
  const type = typeof entry.type === "string" ? treePrefix(entry.type, 64) : "other";
  const role = type === "message" ? entry.message?.role : undefined;
  return {
    id, parentId: entry.parentId ?? null, entryType: type, depth: layout.depths[i],
    onPath: !!(layout.flags[i] & TREE_ACTIVE),
    ...(typeof role === "string" && role && { role: treePrefix(role, 64) }),
    ...(typeof label === "string" && { label: treePrefix(label, 256) }),
    ...(preview && { preview }),
  };
}

function selectTreeRows(sm: any, layout: TreeLayout, mode: string, activeOnly: boolean, query: string) {
  if (!query && layout.window?.mode === mode && layout.window.activeOnly === activeOnly) return layout.window;
  const words = query ? query.toLowerCase().split(/\s+/) : [];
  const positions = new Uint32Array(layout.ids.length);
  let total = 0, focus = -1;
  for (let i = 0; i < layout.ids.length; i++) {
    const tag = layout.flags[i];
    if ((activeOnly && !(tag & TREE_FORK)) ||
        (mode === "user-only" && !(tag & TREE_USER)) ||
        (mode === "labeled-only" && !(tag & TREE_MARKED)) ||
        ((mode === "no-tools" || mode === "default") && tag & TREE_EXTRA) ||
        (mode === "no-tools" && tag & TREE_TOOL)) continue;
    if (words.length) {
      const row = treeRow(sm, layout, i);
      const text = [row.label, row.preview, row.entryType, row.role, row.id].join(" ").toLowerCase();
      if (!words.every(word => text.includes(word))) continue;
    }
    if (tag & TREE_ACTIVE) focus = total;
    positions[total++] = i;
  }
  const result = { positions, mode, activeOnly, total, focus };
  if (!query) layout.window = result;
  return result;
}

export function readSessionTree(bridge: any, request?: any) {
  const args = request && Object.keys(request).length ? request : { view: "page", sessionId: bridge.roomId };
  if (args.view === "turn") {
    if (Object.keys(args).some(k => !["view", "sessionId", "head"].includes(k))) throw new RemoteError("bad_args");
    const { sm, version } = treeVersion(bridge, args.sessionId);
    return { view: "turn", sessionId: args.sessionId, revision: version.revision,
      ...resolveBranchTurn(sm, version.proof, args.head) };
  }
  const { mode = "default", activeOnly = false, query = "", limit = 60, offset } = args;
  if (args.view !== "page" || Object.keys(args).some(k =>
        !["view", "sessionId", "mode", "activeOnly", "query", "limit", "offset", "ifRevision"].includes(k)) ||
      !TREE_MODES.has(mode) || typeof activeOnly !== "boolean" || (activeOnly && mode !== "user-only") ||
      typeof query !== "string" || query.length > 240 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || args.ifRevision === undefined))) {
    throw new RemoteError("bad_args");
  }
  const { sm, version, leafId } = treeVersion(bridge, args.sessionId, args.ifRevision);
  const layout = indexSessionTree(sm, version, leafId);
  const { positions, focus, total } = selectTreeRows(sm, layout, mode, activeOnly, query.trim());
  if (offset && offset >= total) throw new RemoteError("bad_args");
  const start = offset ?? (query.trim() || focus < 0 ? 0 : Math.max(0, Math.min(total - limit, focus - Math.floor(0.75 * limit))));
  const rows: any[] = [];
  for (let i = start; i < Math.min(total, start + limit); i++) rows.push(treeRow(sm, layout, positions[i]));
  return { view: "page", sessionId: args.sessionId, revision: version.revision, leafId,
    total, treeSize: layout.ids.length, offset: start, rows };
}
