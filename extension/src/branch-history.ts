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

function validBranchId(id: unknown): id is string {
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

type BranchProof = {
  manager: WeakRef<object>;
  leaf: WeakRef<object>;
  socket?: WeakRef<object>;
  room: string;
  generation: number;
  access: number;
  count: number;
  positions: Map<string, WeakRef<object>>;
};
const branchProofs = new WeakMap<object, BranchProof>();

/** Pi entries are append-only. Keep only bounded weak identities for
 * validated page starts. A new writer, leaf or permission check invalidates
 * them. A caller's arbitrary entry id never grants access to a side branch. */
function activeBranchProof(bridge: any, sm: any): BranchProof | null {
  if (typeof sm.getLeafEntry !== "function" || typeof sm.getEntryCount !== "function" ||
      typeof sm.getEntry !== "function") return null;
  const leaf = sm.getLeafEntry(), count = sm.getEntryCount();
  if (!leaf || typeof leaf !== "object" || !Number.isSafeInteger(count) || count < 1) throw new RemoteError("stale_cursor");
  const socket = bridge.ws || undefined;
  const old = branchProofs.get(bridge);
  if (old && old.room === bridge.roomId && old.generation === bridge.gen && old.access === bridge.shareGeneration &&
      old.socket?.deref() === socket && old.count === count && old.manager.deref() === sm && old.leaf.deref() === leaf) return old;
  const next: BranchProof = {
    manager: new WeakRef(sm), leaf: new WeakRef(leaf), generation: bridge.gen, access: bridge.shareGeneration,
    room: bridge.roomId, socket: socket && new WeakRef(socket), count, positions: new Map(),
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
  if (proof) return { count: proof.count, leaf: proof.leaf.deref(), get: id => sm.getEntry(id) };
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
function branchStart(reader: BranchSource, proof: BranchProof | null, args: any) {
  const head: BranchHint[] = args.head || [];
  const known = proof?.positions.get(args.beforeEntryId)?.deref();
  if (known && known === reader.get(args.beforeEntryId)) return known;
  const pivot = Math.max(0, head.findIndex(h => h.timestamp !== undefined));
  const ring: any[] = new Array(head.length);
  let slot = 0, found: any, visible = 0, visited = 0;
  const matches = (n: number) => {
    const candidate = ring[(slot + n) % head.length];
    return branchMessageKind(candidate) === head[n].kind && branchMatches(candidate, head[n]);
  };
  for (let row = reader.leaf; row; row = branchParent(reader, row)) {
    // The count bounds even malformed sessions with circular parent links.
    if (++visited > reader.count || !validBranchId(row.id)) throw new RemoteError("stale_cursor");
    const kind = branchMessageKind(row);
    if (!kind || kind === "result") continue;
    if (!head.length) {
      if (row.id !== args.beforeEntryId) continue;
    } else {
      slot = slot ? slot - 1 : head.length - 1;
      ring[slot] = row;
      if (++visible < head.length || !matches(pivot)) continue;
      let n = 0;
      while (n < head.length && (n === pivot || matches(n))) n++;
      if (n !== head.length) continue;
    }
    if (found) throw new RemoteError("stale_cursor");
    found = row;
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
  const head = args.head;
  const limit = args.limit;
  if (!validBranchId(args.sessionId) ||
      Object.keys(args).some(k => !["view", "sessionId", "head", "beforeEntryId", "limit"].includes(k)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > BRANCH_PAGE_ROWS ||
      (head !== undefined ? !Array.isArray(head) || !head.length || head.length > 10 ||
       !head.every(branchHint) || args.beforeEntryId !== undefined : !validBranchId(args.beforeEntryId))) {
    throw new RemoteError("bad_args");
  }
  previewTarget(bridge, { sessionId: args.sessionId });
  const sm = bridge.ctx?.sessionManager;
  if (!sm) throw new RemoteError("not_ready");
  const proof = activeBranchProof(bridge, sm);
  const reader = openBranch(sm, proof);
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
    view: "history", sessionId: args.sessionId, beforeEntryId: before.id, anchorParentId: before.parentId ?? null,
    oldestEntryId: entries[0]?.id ?? null, reachedRoot, limited: !reachedRoot, entries,
  };
}
