import * as crypto from "node:crypto";
import { RemoteError } from "./constants";
import { mirrorMessages } from "./event-projection";
import { compactHistoryMessage, fitsHistoryBody, historyMessage } from "./message-view";
import { previewTarget } from "./session-files";

const BRANCH_PAGE_ROWS = 60;
const BRANCH_SOFT_BYTES = 1024 * 1024;
const BRANCH_HARD_BYTES = 4 * BRANCH_SOFT_BYTES;
const BRANCH_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const BRANCH_KINDS = new Set(["user", "assistant", "summary", "bash", "custom"]);
type BranchHint = { kind: string; text: string; timestamp?: number };

export function validBranchId(id: unknown): id is string {
  return typeof id === "string" && BRANCH_ID.test(id);
}

function branchHint(value: any): value is BranchHint {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(k => k === "kind" || k === "text" || k === "timestamp") &&
    BRANCH_KINDS.has(value.kind) && typeof value.text === "string" && value.text.length <= 80 &&
    (value.timestamp === undefined || (Number.isSafeInteger(value.timestamp) && value.timestamp > 0));
}

function branchMessageKind(entry: any): string {
  if (entry.type === "custom_message") return entry.display === false ? "" : "custom";
  if (entry.type === "compaction" || entry.type === "branch_summary" && entry.summary) return "summary";
  const m = entry.type === "message" ? entry.message : !entry.type ? entry : null;
  if (!m || typeof m.role !== "string" || !m.role || m.role === "system" ||
      m.role === "custom" && m.display === false) return "";
  switch (m.role) {
    case "toolResult": return "result";
    case "user": case "assistant": return m.role;
    case "compactionSummary": case "branchSummary": return "summary";
    case "bashExecution": return "bash";
    default: return "custom";
  }
}

/** Use the same projected AgentMessage as live updates. Matching is
 * intentionally strict. Ambiguous starts require a fresh snapshot. */
function branchMatches(entry: any, hint: BranchHint): boolean {
  const value = entry.type === "message" ? entry.message : entry;
  if (hint.timestamp !== undefined) {
    const time = typeof value.timestamp === "string" ? Date.parse(value.timestamp) : value.timestamp;
    if (time !== hint.timestamp) return false;
  }
  const [raw] = mirrorMessages([entry]);
  if (!raw) return false;
  const message = historyMessage(raw);
  let text = "";
  if (hint.kind === "summary") text = message.summary || "";
  else if (hint.kind === "bash") text = message.command || "";
  else {
    const blocks: any[] = Array.isArray(message.content) ? message.content : [];
    text = typeof message.content === "string" ? message.content :
      blocks.filter(b => b?.type === "text" && typeof b.text === "string" && b.text).map(b => b.text).join("\n");
    if (hint.kind === "assistant") {
      text += "\u0001" + blocks.filter(b => b?.type === "toolCall" && typeof b.name === "string" && b.name).map(b => b.name).join(",");
    }
  }
  return typeof text === "string" && text.replace(/\s+/g, " ").trim().slice(0, 80) === hint.text;
}

export type BranchProof = {
  manager: WeakRef<object>;
  leaf?: WeakRef<object>;
  socket?: WeakRef<object>;
  room: string;
  generation: number;
  access: number;
  account?: string;
  device?: string;
  auth?: string;
  ack?: string;
  count: number;
  revision: string;
  positions: Map<string, WeakRef<object>>;
};
const branchProofs = new WeakMap<object, BranchProof>();

/** Pi entries are append-only. Keep only bounded weak identities for
 * validated page starts. A new writer, leaf or permission check invalidates
 * them. A caller's arbitrary entry id never grants access to a side branch. */
export function clearBranchProof(bridge: any) {
  bridge.branchSummaryRequest?.abort();
  branchProofs.delete(bridge);
}

export function activeBranchProof(bridge: any, sm: any, allowEmpty = false): BranchProof | null {
  if (typeof sm.getLeafEntry !== "function" || typeof sm.getEntryCount !== "function" ||
      typeof sm.getEntry !== "function") return null;
  const leaf = sm.getLeafEntry(), count = sm.getEntryCount();
  if ((!allowEmpty && !leaf) || (leaf && !validBranchId(leaf.id)) ||
      !Number.isSafeInteger(count) || count < (leaf ? 1 : 0)) throw new RemoteError("stale_cursor");
  return bindBranchProof(bridge, sm, { count, leaf, get: id => sm.getEntry(id) });
}

/** A read cursor survives an append if all new entries descend directly
 * from the preceding leaf. A tree operation still sees a fresh proof
 * object after every append, so its write revision always changes. */
function bindBranchProof(bridge: any, sm: any, reader: BranchSource): BranchProof {
  const { count, leaf } = reader;
  const socket = bridge.ws || undefined;
  const old = branchProofs.get(bridge);
  const account = bridge.keyState?.accountId, device = bridge.deviceKey?.deviceId;
  const auth = bridge.relayAuth, ack = bridge.ackReportedFp;
  let extended: BranchProof | undefined;
  if (old && old.room === bridge.roomId && old.generation === bridge.gen && old.access === bridge.shareGeneration &&
      old.account === account && old.device === device && old.auth === auth && old.ack === ack &&
      old.socket?.deref() === socket && old.manager.deref() === sm) {
    const previous = old.leaf?.deref();
    if (old.count === count && (leaf ? previous === leaf : !old.leaf)) return old;
    if (previous && leaf && count > old.count) {
      let row = leaf;
      for (let remaining = count - old.count; row && remaining > 0; remaining--) row = branchParent(reader, row);
      if (row === previous) extended = old;
    }
  }
  const next: BranchProof = {
    manager: new WeakRef(sm), leaf: leaf ? new WeakRef(leaf) : undefined, generation: bridge.gen, access: bridge.shareGeneration,
    room: bridge.roomId, socket: socket && new WeakRef(socket), count, account, device, auth, ack,
    revision: extended?.revision ?? crypto.randomBytes(16).toString("hex"),
    positions: extended?.positions ?? new Map(),
  };
  branchProofs.set(bridge, next);
  return next;
}

function rememberBranchStart(proof: BranchProof | null, entry: any) {
  if (!proof || !entry) return;
  proof.positions.delete(entry.id);
  if (proof.positions.size >= 32) proof.positions.delete(proof.positions.keys().next().value!);
  proof.positions.set(entry.id, new WeakRef(entry));
}

type BranchSource = { count: number; leaf: any; get: (id: string) => any };

function openBranch(sm: any, proof: BranchProof | null): BranchSource {
  if (proof) return { count: proof.count, leaf: proof.leaf?.deref(), get: id => sm.getEntry(id) };
  const entries = sm.getBranch?.();
  if (!Array.isArray(entries)) throw new RemoteError("not_ready");
  const byId = new Map<string, any>();
  let previous: any;
  for (const e of entries) {
    if (!validBranchId(e?.id) || byId.has(e.id) || (e.parentId ?? null) !== (previous?.id ?? null)) {
      throw new RemoteError("stale_cursor");
    }
    byId.set(e.id, e);
    previous = e;
  }
  return { count: byId.size, leaf: previous, get: id => byId.get(id) };
}

function branchParent(reader: BranchSource, current: any) {
  const id = current.parentId;
  if (id == null) return null;
  if (!validBranchId(id)) throw new RemoteError("stale_cursor");
  const parent = reader.get(id);
  if (parent?.id !== id) throw new RemoteError("stale_cursor");
  return parent;
}

/** Look for exactly one contiguous match on the live path. The ring
 * holds at most ten entry references regardless of the size of the
 * session. Check a timestamp before considering any message text. */
function branchStart(reader: BranchSource, proof: BranchProof | null, args: any, atEnd = false) {
  const head: BranchHint[] = args.head || [];
  const known = proof?.positions.get(args.beforeEntryId)?.deref();
  if (known && known === reader.get(args.beforeEntryId)) return known;
  const pivot = Math.max(0, head.findIndex(h => h.timestamp !== undefined));
  const ring: any[] = new Array(head.length);
  const ends: any[] | null = atEnd ? new Array(head.length) : null;
  let end: any;
  let slot = 0, found: any, visible = 0, visited = 0;
  const matches = (n: number) => {
    const candidate = ring[(slot + n) % head.length];
    return branchMessageKind(candidate) === head[n].kind && branchMatches(candidate, head[n]);
  };
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    // The count bounds even malformed sessions with circular parent links.
    if (++visited > reader.count || !validBranchId(row.id)) throw new RemoteError("stale_cursor");
    if (ends && !end) end = row;
    const kind = branchMessageKind(row);
    if (!kind || kind === "result") continue;
    if (!head.length) {
      if (row.id !== args.beforeEntryId) continue;
    } else {
      slot = slot ? slot - 1 : head.length - 1;
      ring[slot] = row;
      if (ends) { ends[slot] = end; end = undefined; }
      if (++visible < head.length || !matches(pivot)) continue;
      let n = 0;
      while (n < head.length && (n === pivot || matches(n))) n++;
      if (n !== head.length) continue;
    }
    if (found) throw new RemoteError("stale_cursor");
    found = ends ? ends[(slot + head.length - 1) % head.length] : row;
  }
  if (!found) throw new RemoteError("stale_cursor");
  return found;
}

/** Only materialize the requested window. One extra visible entry
 * distinguishes the final page from one with earlier messages. */
function branchWindow(reader: BranchSource, before: any, limit: number) {
  const entries = [before], positions = [0];
  const seen = new Set([before.id]);
  let earlier = false;
  for (let row = branchParent(reader, before); row; row = branchParent(reader, row)) {
    if (seen.has(row.id)) throw new RemoteError("stale_cursor");
    seen.add(row.id);
    if (entries.length >= 65536) {
      if (positions.length === 1) throw new RemoteError("payload_too_large");
      earlier = true;
      break;
    }
    const kind = branchMessageKind(row);
    if (kind && kind !== "result") {
      if (positions.length > limit) { earlier = true; break; }
      positions.push(entries.length);
    }
    entries.push(row);
  }
  const last = entries.length - 1;
  return {
    branch: entries.reverse(), positions: positions.reverse().map(i => last - i),
    anchor: positions.length - 1, earlier,
  };
}

function branchGroup(entries: any[], start: number, stop: number, budget: number, compact = false) {
  const items: any[] = [];
  let bytes = 0;
  const perMessage = Math.min(256 * 1024, Math.max(128, Math.floor(BRANCH_SOFT_BYTES / (6 * (stop - start)))));
  for (let i = start; i < stop; i++) {
    const entry = entries[i];
    const row: any = { id: entry.id, parentId: entry.parentId ?? null, type: "meta" };
    if (branchMessageKind(entry)) {
      const [raw] = mirrorMessages([entry]);
      if (!raw) throw new RemoteError("stale_cursor");
      row.type = "message";
      row.message = compact && !fitsHistoryBody(raw, perMessage) ? compactHistoryMessage(raw, perMessage) : historyMessage(raw);
    }
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > budget) return null;
    items.push(row);
  }
  return { bytes, items };
}

/** The cursor is an exclusive visible entry. A page never splits an
 * assistant call from its results. Only a single oversized group may go
 * beyond the soft budget, still below the sealed command response limit. */
export function readBranchHistory(bridge: any, args: any) {
  const newer = args.view === "newer", limit = args.limit;
  const position = newer ? "afterEntryId" : "beforeEntryId", hints = newer ? "tail" : "head";
  const revision = args.branchRevision, head = args[hints];
  if (!validBranchId(args.sessionId) || (!newer && args.view !== "history") ||
      Object.keys(args).some(k => !["view", "sessionId", hints, position, "limit", "branchRevision"].includes(k)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > BRANCH_PAGE_ROWS ||
      (revision !== undefined && (typeof revision !== "string" || !/^[0-9a-f]{32}$/.test(revision))) ||
      (head !== undefined ? !Array.isArray(head) || !head.length || head.length > 10 ||
       !head.every(branchHint) || args[position] !== undefined : !validBranchId(args[position]) || revision === undefined)) {
    throw new RemoteError("bad_args");
  }
  previewTarget(bridge, { sessionId: args.sessionId });
  const sm = bridge.ctx?.sessionManager;
  if (!sm) throw new RemoteError("not_ready");
  const indexed = activeBranchProof(bridge, sm);
  const reader = openBranch(sm, indexed);
  if (!reader.leaf) throw new RemoteError("stale_cursor");
  const proof = indexed ?? bindBranchProof(bridge, sm, reader);
  if (revision !== undefined && proof.revision !== revision) throw new RemoteError("stale_cursor");
  if (newer) return newerBranchPage(reader, proof, args);
  const before = branchStart(reader, proof, args);
  const { branch, positions, anchor, earlier } = branchWindow(reader, before, limit);
  const groups: any[][] = [];
  let bytes = 1024; // page header and JSON brackets
  let start = anchor;
  for (; start && anchor - start < limit; start--) {
    const first = positions[start - 1], stop = positions[start];
    const room = (groups.length ? BRANCH_SOFT_BYTES : BRANCH_HARD_BYTES) - bytes;
    if (room < 64) break;
    let group = branchGroup(branch, first, stop, room);
    if (!group && !groups.length) group = branchGroup(branch, first, stop, room, true);
    if (!group) {
      if (!groups.length) throw new RemoteError("payload_too_large");
      break;
    }
    groups.push(group.items);
    bytes += group.bytes;
  }
  const entries = groups.reverse().flat();
  if (entries.length) rememberBranchStart(proof, branch[positions[start]]);
  const reachedRoot = start === 0 && !earlier;
  return {
    view: "history", sessionId: args.sessionId, branchRevision: proof.revision,
    beforeEntryId: before.id, anchorParentId: before.parentId ?? null,
    oldestEntryId: entries[0]?.id ?? null, reachedRoot, limited: !reachedRoot, entries,
  };
}

/** Find the end of the selected committed turn on the live path. An
 * offset from the end of a trimmed browser window is not a stable turn. */
export function resolveBranchTurn(sm: any, proof: BranchProof, head: any[]) {
  if (!Array.isArray(head) || !head.length || head.length > 10 || !head.every(branchHint)) throw new RemoteError("bad_args");
  const reader = openBranch(sm, proof);
  const target = branchStart(reader, proof, { head });
  let latest = true, entryId = "", fallback = "";
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    const role = row.type === "message" && row.message?.role;
    if (!fallback) fallback = row.id;
    if (!entryId && (role === "user" || role === "assistant" || role === "toolResult" || role === "bashExecution")) entryId = row.id;
    if (row.id === target.id) return { entryId: entryId || fallback, isLatest: latest };
    if (role === "user") { latest = false; entryId = ""; fallback = ""; }
  }
  throw new RemoteError("stale_cursor");
}

type NewerGroup = { end: any; length: number };

/** Walk back from the selected leaf, keeping only the last physical
 * entry and length of the nearest requested groups. No whole-branch
 * materialization, no side-tree traversal and no textual projection of
 * entries outside the requested page. */
function newerBranchPage(reader: BranchSource, proof: BranchProof, args: any) {
  const { limit, tail } = args;
  const after = tail ? branchStart(reader, null, { head: tail }, true).id : args.afterEntryId;
  const ring: NewerGroup[] = [];
  let visible = 0, visited = 0, length = 0, found = false, end: any;
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    if (++visited > reader.count || !validBranchId(row.id)) throw new RemoteError("stale_cursor");
    if (row.id === after) { found = true; break; }
    if (!length) end = row;
    length++;
    const kind = branchMessageKind(row);
    if (!kind || kind === "result") continue;
    const group = ring[visible % limit] ??= { length: 0, end: null };
    group.length = length;
    group.end = end;
    length = 0;
    visible++;
  }
  if (!found || (tail && length)) throw new RemoteError("stale_cursor");
  const entries: any[] = [];
  const seen = new Set([after]);
  let bytes = 1024;
  const append = (group: NewerGroup) => {
    if (entries.length + group.length > 65535) return false;
    const remaining = (entries.length ? BRANCH_SOFT_BYTES : BRANCH_HARD_BYTES) - bytes;
    if (remaining < 64) return false;
    const block: any[] = new Array(group.length);
    let row = group.end;
    for (let i = group.length - 1; i >= 0; i--) {
      if (!row || seen.has(row.id)) throw new RemoteError("stale_cursor");
      seen.add(row.id);
      block[i] = row;
      if (i) row = branchParent(reader, row);
    }
    if (block[0].parentId !== (entries.at(-1)?.id ?? after)) throw new RemoteError("stale_cursor");
    let next = branchGroup(block, 0, block.length, remaining);
    if (!next && !entries.length) next = branchGroup(block, 0, block.length, remaining, true);
    if (!next) return false;
    for (const item of next.items) entries.push(item);
    bytes += next.bytes;
    return true;
  };
  // New tool results or hidden metadata may have landed since a prior
  // page ended at the then-current leaf. Keep these links with their
  // previous owner. An initial tail match already includes those links.
  if (length && !append({ end, length })) throw new RemoteError("payload_too_large");
  for (let n = 0; n < Math.min(visible, limit); n++) {
    if (!append(ring[(visible - 1 - n) % limit])) {
      if (!entries.length) throw new RemoteError("payload_too_large");
      break;
    }
  }
  const newestEntryId = entries.at(-1)?.id ?? null;
  const leafId = reader.leaf.id;
  const reachedLeaf = (newestEntryId ?? after) === leafId;
  return {
    view: "newer", sessionId: args.sessionId, branchRevision: proof.revision, afterEntryId: after,
    leafId, newestEntryId, reachedLeaf, limited: !reachedLeaf, entries,
  };
}
