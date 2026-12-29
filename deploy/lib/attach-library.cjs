"use strict";

// Attach is the sole writer of the device library. A room can tell us a
// file may have changed. Only our own verified observations can publish it.
const path = require("node:path");
const { sessionContentTag, sessionFileRevision } = require("./read-file.cjs");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { readLibraryMetadata, readLibraryPreview, sessionIdFromFileName } = require("../session-library.cjs");
const history = require("./session-folders.cjs");
const { readSessionHeader } = require("./attach-launch.cjs");
const { previewRead, previewCancel } = require("./contract.generated.mjs");
const { SessionIndexes, LARGE } = require("./session-stream.cjs");
const catalog = require("./attach-catalog.cjs");
const { stamp, version } = require("./attach-rows.cjs");
const { samePinnedDir } = require("./attach-env.cjs");
const { sessionProjectKey } = require("./config-io.cjs");
const fs = require("node:fs");

const validId = id => typeof id === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(id) && id !== "." && id !== "..";
const wireBytes = value => Buffer.byteLength(JSON.stringify(value));

function contentMode(ctl) {
  const key = ctl.archiveAckKey();
  const tag = sessionContentTag(key, ctl.deviceKeys || ctl.authMode === "key");
  const cache = ctl.libraryIndexes;
  if (cache && (cache.tag !== tag || cache.policy !== history.selection(ctl) ||
      cache.sources !== ctl.advertisedSources)) ctl.libraryIndexes = null;
  return { key, tag };
}

// Previews, message search and file changes share the same local revision
// and permission check. Never substitute a similarly named or newer file.
function authorized(ctl, scope, id, expected, mode) {
  const item = ctl.publishedSessions.get(id);
  const conflict = { code: "revision_conflict" };
  if (ctl.uncertainSessions.has(id)) return conflict;
  if (!item || ctl.publishedFiles.get(item.file) !== item) return { code: "not_found" };
  if (item.generation !== ctl.manifestBatch?.generation || item.contentTag !== mode.tag ||
      (expected && item.row.fileRevision !== expected)) return conflict;
  const outside = () => {
    ctl.libraryIndexes?.delete(item.file);
    return { code: "session_outside_root" };
  };
  if (!history.covers(scope, item)) return outside();
  try {
    const st = fs.lstatSync(item.file, { throwIfNoEntry: false, bigint: true });
    if (!st) return conflict;
    if (!st.isFile() || st.nlink !== 1n || !samePinnedDir(path.resolve(item.file), fs.realpathSync.native(item.file), ctl.platform)) return outside();
    if (version(st) !== item.stamp) return conflict;
    return { record: item };
  } catch { return conflict; }
}

function remember(ctl, record) {
  ctl.lockedListing?.delete(record.id);
  if (ctl.libraryIndexes && ctl.libraryIndexes.entries.get(record.file)?.stamp !== record.stamp) {
    ctl.libraryIndexes.delete(record.file);
  }
  record.generation = ctl.manifestBatch.generation;
  const pending = ctl.sessionCommits?.get(record.id);
  if (pending?.wanted === record.stamp) pending.record = record;
  const prior = ctl.publishedSessions.get(record.id);
  if (prior && prior.file !== record.file && ctl.publishedFiles.get(prior.file) === prior) {
    ctl.publishedFiles.delete(prior.file);
    ctl.libraryIndexes?.delete(prior.file);
  }
  ctl.publishedSessions.set(record.id, record);
  ctl.publishedFiles.set(record.file, record);
}

function removed(ctl, id) {
  const pending = ctl.sessionCommits?.get(id);
  if (pending?.wanted === null) pending.record = null;
  forget(ctl, id);
}

function forget(ctl, id) {
  ctl.lockedListing?.delete(id);
  const record = ctl.publishedSessions.get(id);
  if (record && ctl.publishedFiles.get(record.file) === record) {
    ctl.publishedFiles.delete(record.file);
    ctl.libraryIndexes?.delete(record.file);
  }
  ctl.publishedSessions.delete(id);
}

function cancelLibrary(ctl) {
  ctl.libraryIndexes = null;
  catalog.cancel(ctl);
  ctl.libraryScan = null;
  if (ctl.previewTurn) clearImmediate(ctl.previewTurn);
  ctl.previewTurn = null;
  for (const read of ctl.previewReads.values()) read.wake?.();
  ctl.previewReads.clear();
  clearTimeout(ctl.libraryTimer);
  ctl.libraryTimer = null;
  ctl.libraryRequest = null;
  ctl.libraryRetryDelay = 0;
  ctl.manifestBatch = null;
}

function authenticate(ctl, handshake) {
  const policy = catalog.policy(handshake.manifestBatch);
  if (!policy) return false;
  cancelLibrary(ctl);
  ctl.manifestBatch = policy;
  ctl.librarySequence = 1;
  return true;
}

const MEDIUM = 512 * 1024;

// Leave first discovery, one-off medium edits and short conversations
// uncached. Only repeated live growth promotes a smaller session.
function prepareIndex(ctl, record, tag, version, live) {
  if (!record || record.generation !== ctl.manifestBatch?.generation || record.contentTag !== tag ||
      ctl.uncertainSessions.has(record.id)) return;
  const medium = record.row.sizeBytes <= LARGE;
  if (medium && version === record.stamp) {
    // A sequential preview is cheaper than reopening each short entry
    // in a dense medium file. Never build an index merely for this read.
    if (SessionIndexes.sequentialPreview(record.row.messageCount) ||
        ctl.libraryIndexes?.entries.get(record.file)?.stamp !== version) return;
  } else if (medium && (!live || !record.liveWeight)) return;
  const cache = ctl.libraryIndexes ??= new SessionIndexes(tag, history.selection(ctl), ctl.advertisedSources);
  const batch = live?.hints.size || 0;
  if (batch && (medium || record.liveWeight || SessionIndexes.exceedsBudget(record.row.messageCount))) {
    const cost = record.liveWeight ?? SessionIndexes.estimate(record.row.messageCount);
    if (!cache.canLearn(record.file, cost, batch)) return;
    if (medium && !cache.entries.has(record.file)) {
      // Spread initial indexing over turns when several terminals write at once.
      if (live.promoted) return;
      live.promoted = true;
    }
  }
  const index = cache.begin(record.file, record.stamp, version, batch);
  if (batch && !index.prior && SessionIndexes.sequentialPreview(record.row.messageCount)) index.startLinear = true;
  return index;
}

function observedFile(file) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st?.nlink === 1n && st.isFile() ? st : null;
}

function observedVersion(file) {
  const st = observedFile(file);
  return st ? version(st) : null;
}

// Changing Pi's sessionDir can leave the old log beside all the other
// projects in the default tree. A verified copy outside this project's
// selected directory is not a second candidate for its active session.
// A missing destination or unknown ownership is never sufficient.
function formerLocation(ctl, scope, file, header, prior) {
  if (header?.type !== "session" || !scope.destinations.size ||
      header.id !== sessionIdFromFileName(file)) return false;
  const known = prior || ctl.publishedSessions.get(header.id);
  if (!known || known.id !== header.id) return false;
  const key = sessionProjectKey(header.cwd, scope.platform);
  const selected = key && scope.destinations.get(key);
  return !!selected && (!scope.allowed || scope.allowed.has(key)) &&
    key === sessionProjectKey(known.row.cwd, scope.platform) &&
    !samePinnedDir(selected, path.dirname(file), scope.platform);
}

function unrelated(ctl, op, file, prior, project, refresh) {
  if (refresh) return false;
  // Do not publish unrelated JSONL documents. A previously known
  // file with an unverified header does not prove a removal.
  const id = sessionIdFromFileName(file);
  if (prior || ctl.publishedSessions.has(id)) op.seen.set(prior?.id || id, null);
  if (project === "" && (prior || id)) op.incomplete = true;
}

async function observe(ctl, op, scope, file, refresh) {
  const prior = ctl.publishedFiles.get(file);
  const stat = observedFile(file);
  if (!stat) throw new Error("Session file disappeared");
  const currentStamp = version(stat);
  const same = currentStamp === prior?.stamp;
  // The exceptional retry for a live hint also needs the original
  // identity and length. Large directory sweeps retain only stamps.
  op.versions.set(file, op.hints ? stat : (same ? prior.stamp : currentStamp));
  const owners = scope.flat.size ? scope.flat.get(path.dirname(file)) : undefined;
  const observed = stat.size <= LARGE ? stat : undefined;
  let project, admit, excluded;
  if (owners !== undefined || scope.allowed || scope.destinations.size) {
    if (same && prior.project && (!scope.allowed || scope.allowed.has(prior.project)) &&
        history.containsSource(scope, file, prior.row.cwd)) project = prior.project;
    else {
      // Authorize the same opened file the parser will consume. Reject
      // other projects before reading any more bytes.
      admit = header => {
        project = history.headerProject(file, scope, header);
        if (project === null && !refresh) excluded = formerLocation(ctl, scope, file, header, prior);
        return !!project && (!owners || owners.has(project));
      };
    }
    if (!admit && (!project || (owners && !owners.has(project)))) {
      return unrelated(ctl, op, file, prior, project, refresh);
    }
  }

  let record;
  if (!admit && same && prior.contentTag === op.content.tag && prior.project === project &&
      !!prior.row.projectFile === !!owners) {
    record = prior;
  } else {
    const append = op.hints && prior && stat.size >= MEDIUM && stat.size > prior.row.sizeBytes;
    const index = op.commit || (observed && !append) ? null :
      prepareIndex(ctl, prior, op.content.tag, currentStamp, append ? op : null);
    if (index) op.indexed = true;
    if (index?.prior) index.reuseExcerpt = !!(prior.row.firstMessage || prior.row.firstMessageEnc || op.content.tag === "locked");
    let previewWindow;
    const remember = !prior && !index && stat.size > LARGE && op.content.tag !== "locked"
      ? range => { previewWindow = range; } : undefined;
    const archive = await readLibraryMetadata(file, () => catalog.current(ctl, op), index, observed, admit, remember);
    if (!archive) {
      if (!excluded) return unrelated(ctl, op, file, prior, project, refresh);
      if (currentStamp !== stamp(file)) throw new Error("Session changed while reading");
      return false;
    }
    // The relay rejects a whole transaction containing a NUL in a
    // workspace path. Isolate the damaged file like an unreadable log
    // and never let this partial observation establish absence.
    if (archive.cwd.includes("\0")) throw new Error("Invalid session workspace");
    // New records on the cold tree walk are still private until the
    // independent membership check below verifies every path and stamp.
    const defer = !prior && !refresh && op.full && op.coverage !== "listed";
    if (!validId(archive.id) || (!defer && currentStamp !== stamp(file))) throw new Error("Session changed while reading");
    if (defer) op.verifyNew = true;
    const row = ctl.manifestWire(archive, op.content.key);
    // The old bytes and first active user entry have both been verified.
    // Keep the published projection, including its original ciphertext.
    if (index?.sameExcerpt) {
      row.firstMessage = prior.row.firstMessage;
      if (prior.row.firstMessageEnc) row.firstMessageEnc = prior.row.firstMessageEnc;
    }
    row.fileRevision = sessionFileRevision(file, currentStamp, op.content.tag);
    if (scope.allowed) {
      const cwd = scope.allowed.get(project);
      if (!cwd || (archive.cwd !== cwd && sessionProjectKey(archive.cwd, ctl.platform) !== project)) {
        throw new Error("Workspace changed");
      }
      row.cwd = cwd;
      // A fork may refer to a parent in another workspace. Never publish
      // that path unless it is a verified sibling from the same project.
      if (row.parentSession) {
        const parent = path.resolve(row.parentSession);
        if (path.dirname(parent) !== path.dirname(file) || history.projectOf(parent, scope) !== project) row.parentSession = null;
      }
    }
    if (owners) row.projectFile = true;
    if (index && catalog.current(ctl, op)) index.commit();
    record = { file, id: row.id, project, contentTag: op.content.tag, stamp: currentStamp, row };
    if (previewWindow) record.previewWindow = previewWindow;
    if (append && (observed || index?.next?.linear || (!index && prior.liveWeight))) {
      record.liveWeight = index?.weight ?? prior.liveWeight ?? SessionIndexes.estimate(row.messageCount);
    }
  }
  const { id } = record;
  const active = op.online.has(id);
  if (record.row.active !== active) record = { ...record, row: { ...record.row, active } };
  if (refresh) {
    if (refresh.id !== id || refresh.row.cwd !== record.row.cwd || refresh.project !== project ||
        op.seen.get(id) !== refresh) return false;
    op.seen.set(id, record);
  } else if (op.seen.has(id)) {
    // Two files claiming the same Pi identity cannot authorize a choice
    // of preview or a destructive operation on either path.
    op.incomplete = true;
    op.seen.set(id, null);
  } else op.seen.set(id, record);
  // The pending identity is for verification only. The receipt remains
  // the sole point at which a row can authorize an operation.
  op.versions.set(file, record);
  return true;
}

// Compare effective directories, including project ownership. Re-reading
// just the old list of filenames misses a settings or permission change.
function sameScope(a, b) {
  const sameSet = (x, y) => x === y || (x && y && x.size === y.size && [...x].every(k => y.has(k)));
  if (a.kind !== b.kind || a.relative !== b.relative || a.unavailable !== b.unavailable ||
      a.destinations.size !== b.destinations.size ||
      a.root !== b.root || a.tree !== b.tree || a.platform !== b.platform || a.incomplete !== b.incomplete ||
      a.allowed?.size !== b.allowed?.size || a.flat.size !== b.flat.size ||
      !sameSet(a.excluded, b.excluded) || !sameSet(a.directories, b.directories)) return false;
  for (const [key, dir] of a.destinations) if (b.destinations.get(key) !== dir) return false;
  if (a.allowed) for (const [key, dir] of a.allowed) if (b.allowed.get(key) !== dir) return false;
  for (const [dir, owners] of a.flat) if (!b.flat.has(dir) || !sameSet(owners, b.flat.get(dir))) return false;
  return true;
}

// A continuously growing file may never stay unchanged long enough
// for a full read. Its small, stable header can still prove which id to
// exclude. Never publish a row, an excerpt or a removal from this proof.
function deferMoving(op, file, prior) {
  const before = observedVersion(file);
  const header = before && readSessionHeader(file);
  if (header?.type !== "session" || !validId(header.id) || typeof header.cwd !== "string" ||
      (prior && (header.id !== prior.id || header.cwd !== prior.row.cwd)) ||
      observedVersion(file) !== before) return false;
  op.versions.set(file, { id: header.id, row: { cwd: header.cwd }, stamp: before, moving: true });
  op.seen.set(header.id, null);
  op.incomplete = op.moving = op.recheck = true;
  return true;
}

// A file can be restored under a different name while an earlier page
// waits for confirmation. Comparing only the old path would delete it.
// Recheck the observed set, including the identities of in-place edits,
// before treating a multipart observation as evidence of absence.
async function unchanged(ctl, op, scope, refresh = false) {
  try {
    let partial = false;
    const files = history.files(scope, () => { partial = true; });
    let count = 0;
    let slice = performance.now();
    for (const file of files) {
      if (performance.now() - slice >= 4) {
        await yieldTurn();
        if (!catalog.current(ctl, op)) return false;
        slice = performance.now();
      }
      const record = op.versions.get(file);
      if (!record) return false;
      const actual = stamp(file);
      if (actual !== (typeof record === "string" ? record : record.stamp)) {
        // Only the pre-publication pass can refresh a record. Deletion
        // checks require the exact versions that were committed.
        if (!refresh || !actual || typeof record === "string") return false;
        if (record.moving) {
          if (!deferMoving(op, file, record)) return false;
        } else {
          if (op.seen.get(record.id) !== record) return false;
          try {
            if (!await observe(ctl, op, scope, file, record)) return false;
          } catch {
            if (!deferMoving(op, file, record)) return false;
          }
        }
        if (!catalog.current(ctl, op)) return false;
      }
      count++;
    }
    if (partial || count !== op.versions.size) return false;
    const pending = ctl.libraryRequest;
    if (pending?.all || (pending?.hints && [...pending.hints].some(id => !op.seen.get(id)))) {
      if (!refresh) return false;
      // An unknown room might still be creating its file. The scheduled
      // discovery must confirm membership before inferring absence.
      op.listed = true;
      schedule(ctl);
    }
    return true;
  } catch { return false; }
}

// The relay can have committed locked metadata before this computer
// finished indexing it. Use that listing only to check for removals.
// It cannot authorize previews, content searches or file commands.
function* withLockedListing(ctl) {
  yield* ctl.publishedSessions;
  for (const entry of ctl.lockedListing) {
    if (entry[1] && !ctl.publishedSessions.has(entry[0])) yield entry;
  }
}

function verifiedMissing(ctl, scope, id) {
  const prior = ctl.publishedSessions.get(id) ?? ctl.lockedListing?.get(id);
  if (!prior || !history.covers(scope, prior) || ctl.onlineRooms.some(room => room.id === id)) return false;
  try {
    const version = stamp(prior.file);
    if (version === null) return true;
    // Same path, different verified Pi identity. Do not retire the old
    // identity until its replacement was committed and is still current.
    const next = ctl.publishedFiles.get(prior.file);
    return next?.id !== id && next?.stamp === version;
  } catch { return false; }
}

function hintScope(ctl, op) {
  return history.forRecords(ctl, Array.from(op.hints, id => ctl.publishedSessions.get(id)));
}

async function scan(ctl, op) {
  const scope = op.hints?.size ? hintScope(ctl, op) : history.folders(ctl);
  // A full workspace observation may change the effective history
  // locations. Notify the relay before the first replacement page, even
  // if every session in one project became unavailable. A hint covers
  // only the named rooms and cannot describe all other source locations.
  if (!op.hints && ctl.advertisedSources && ctl.advertisedSources !== JSON.stringify(history.sources(scope))) {
    if (!ctl.send(ctl.registerFrame(scope))) {
      ctl.advertisedSources = "retry";
      op.recheck = true;
      return;
    }
    ctl.catalogBaseline = null;
    op.full = true;
  }
  op.root = scope.root;
  op.coverage = history.coverage(scope);
  op.content = contentMode(ctl);
  op.policy = history.selection(ctl);
  op.access = () => {
    if (op.policy !== history.selection(ctl)) return "changed";
    const mode = contentMode(ctl);
    if (mode.tag === op.content.tag) return "current";
    if (op.content.key && mode.key) return "rotated";
    return op.content.tag === "locked" && mode.key ? "unlocked" : "changed";
  };
  op.online = new Set(ctl.onlineRooms.map(room => String(room.id)));
  op.seen = new Map();
  op.versions = new Map();
  if (op.commit) return confirmFile(ctl, op, scope);
  if (op.hints) return scanHints(ctl, op, scope);
  const files = history.files(scope, () => { op.incomplete = true; });
  let slice = performance.now();
  for (const file of files) {
    if (performance.now() - slice >= 4) {
      await yieldTurn();
      slice = performance.now();
    }
    if (!catalog.current(ctl, op)) return;
    try { await observe(ctl, op, scope, file); }
    catch {
      op.incomplete = true;
      const prior = ctl.publishedFiles.get(file);
      const id = prior?.id || sessionIdFromFileName(file);
      if (id) op.seen.set(id, null);
      // A write can race the very first parse, before there is a known
      // room or even a change hint. Arrange one coalesced retry.
      const started = op.versions.get(file);
      if (typeof started === "string") {
        try {
          if (stamp(file) !== started && !deferMoving(op, file, prior)) { op.recheck = true; return; }
        } catch { op.recheck = true; return; }
      }
    }
  }
  if (!catalog.current(ctl, op)) return;
  if (contentMode(ctl).tag !== op.content.tag) { op.recheck = true; return; }

  if (!op.incomplete && ctl.reconcileAfterPartial) op.full = true;
  const missing = [];
  const previous = ctl.lockedListing?.size ? withLockedListing(ctl) : ctl.publishedSessions;
  for (const [id, prior] of previous) {
    if (performance.now() - slice >= 4) {
      await yieldTurn();
      if (!catalog.current(ctl, op)) return;
      slice = performance.now();
    }
    if (!history.covers(scope, prior)) {
      // Do not serve a path that left the configured scope. Changing the
      // selected folder does not authorize deletion of a relay record.
      forget(ctl, id);
    } else if (!op.seen.has(id) && !op.incomplete && !op.online.has(id)) missing.push(id);
  }
  // Keep a known missing file out of implicit reconciliation. It can
  // return before the commit succeeds. Verify absence again afterwards.
  op.hasMissing = !!missing.length;
  if (op.hasMissing) op.coverage = "listed";
  const verifyAll = op.full && (!op.incomplete || op.moving) && op.coverage !== "listed";
  if (verifyAll && !await unchanged(ctl, op, scope, true)) {
    op.recheck = true;
    return;
  }
  const records = [];
  const uncertain = new Set();
  for (const [id, record] of op.seen) {
    if (performance.now() - slice >= 4) {
      await yieldTurn();
      if (!catalog.current(ctl, op)) return;
      slice = performance.now();
    }
    // A partial observation cannot use the independent full walk. Still
    // check every new record before publishing any of the stable subset.
    if (record && !verifyAll && op.verifyNew && !ctl.publishedFiles.has(record.file)) {
      try {
        if (stamp(record.file) !== record.stamp) { op.recheck = true; return; }
      } catch { op.recheck = true; return; }
    }
    if (!record) uncertain.add(id);
    else if ((op.full && !op.moving) || ctl.publishedSessions.get(id) !== record) records.push(record);
  }
  if (!catalog.current(ctl, op)) return;
  if ((op.full || records.length || missing.length) &&
      (op.access() !== "current" || !sameScope(scope, history.folders(ctl)))) {
    ctl.libraryIndexes = null;
    op.recheck = true;
    return;
  }
  ctl.uncertainSessions = uncertain;
  if (op.incomplete || op.hasMissing || op.listed || uncertain.size) ctl.catalogBaseline = null;
  if (op.moving || op.listed) op.coverage = "listed";
  op.updatedAt = Date.now();
  if (((op.full && !op.moving) || records.length) &&
      !await catalog.upsert(ctl, op, records, record => remember(ctl, record))) {
    if (op.activated && op.seen.size && catalog.current(ctl, op)) ctl.lockedListing = op.seen;
    return;
  }
  if (!catalog.current(ctl, op)) return;
  if (op.full) ctl.reconcileAfterPartial = !!(op.incomplete || op.listed);
  if (!op.incomplete && missing.length) {
    let latest;
    await catalog.remove(ctl, op, missing, async () => {
      latest = history.folders(ctl);
      return !latest.incomplete && await unchanged(ctl, op, latest);
    }, id => verifiedMissing(ctl, latest, id), id => removed(ctl, id));
  }
  if (!catalog.current(ctl, op)) return;
  if (ctl.lockedListing && !ctl.lockedListing.size) ctl.lockedListing = null;
  if (op.moving) {
    ctl.libraryRetryDelay = Math.min(1500, Math.max(100, ctl.libraryRetryDelay * 2));
    return;
  }
  if (op.incomplete && !ctl.libraryIncomplete) {
    ctl.writeOut("Some session files could not be verified. Keeping earlier entries until a complete scan succeeds.");
  }
  ctl.libraryIncomplete = op.incomplete;
  ctl.libraryRetryDelay = 0;
}

// A completed file operation already knows its exact target. Publish a
// single explicit delta through the same serialized receipt channel. Missing
// or corrupt logs elsewhere cannot turn a verified edit into a full scan.
async function confirmFile(ctl, op, scope) {
  const { id, file, wanted } = op.commit;
  op.coverage = "listed";
  op.updatedAt = Date.now();
  if (scope.incomplete || ctl.sessionCommits.get(id) !== op.commit) return;
  if (wanted === null) {
    await catalog.remove(ctl, op, [id], async () => true, () => {
      if (!verifiedMissing(ctl, scope, id)) return false;
      const found = history.locate(scope, id, null, true);
      return found.ok && !found.file;
    }, item => removed(ctl, item));
    return;
  }
  if (stamp(file) !== wanted) return;
  await observe(ctl, op, scope, file);
  const entry = op.seen.get(id);
  if (!entry || entry.stamp !== wanted || !catalog.current(ctl, op) ||
      op.content.tag !== contentMode(ctl).tag || !history.covers(history.folders(ctl), entry)) return;
  const located = history.locate(scope, id, file);
  if (!located.ok || !located.file || !samePinnedDir(file, located.file, ctl.platform)) return;
  await catalog.upsert(ctl, op, [entry], record => remember(ctl, record));
}

// A known file may have grown between the first stat and the final
// identity check. Retry that hint once through the normal queue, which
// resolves the workspace again. No bytes or offsets from the failed read
// are reusable. Replacements and repeated races still use discovery.
function retryAppend(ctl, op, prior) {
  const before = op.versions.get(prior.file);
  if (typeof before?.size !== "bigint") return false;
  let after;
  try { after = observedFile(prior.file); } catch { return false; }
  if (!after || after.dev !== before.dev || after.ino !== before.ino ||
      after.birthtimeNs !== before.birthtimeNs || after.size <= before.size) return false;
  if (ctl.libraryRequest?.all || ctl.libraryRequest?.hints?.has(prior.id)) return true;
  if (op.retryHints?.has(prior.id)) return false;
  changed(ctl, prior.id);
  const request = ctl.libraryRequest;
  if (!request) return false;
  if (!request.all) (request.retryHints ??= new Set()).add(prior.id);
  return true;
}

// A Pi event names one room. Known sessions use their previously verified
// path. This is an upsert-only observation and grants no deletion authority.
// An unknown, moved or ambiguous file goes through ordinary discovery.
async function scanHints(ctl, op, scope) {
  const updates = [];
  let slice = performance.now();
  for (const id of op.hints) {
    if (performance.now() - slice >= 4) {
      await yieldTurn();
      slice = performance.now();
    }
    if (!catalog.current(ctl, op)) return;
    const prior = ctl.publishedSessions.get(id);
    if (!prior || prior.generation !== op.generation || prior.contentTag !== op.content.tag ||
        ctl.uncertainSessions.has(id) || !history.covers(scope, prior)) {
      schedule(ctl);
      continue;
    }
    try {
      await observe(ctl, op, scope, prior.file);
      const seen = op.seen.get(id);
      if (!seen || seen.file !== prior.file || seen.row.cwd !== prior.row.cwd) schedule(ctl);
      else if (seen !== prior) updates.push(seen);
    } catch {
      if (!catalog.current(ctl, op)) return;
      if (!retryAppend(ctl, op, prior)) schedule(ctl);
    }
  }
  if (!catalog.current(ctl, op) || (!updates.length && !op.indexed)) return;
  if (contentMode(ctl).tag !== op.content.tag) return schedule(ctl, true);
  if (op.indexed && !sameScope(scope, hintScope(ctl, op))) {
    ctl.libraryIndexes = null;
    return schedule(ctl, true);
  }
  if (!updates.length) return;
  op.coverage = "listed";
  op.updatedAt = Date.now();
  await catalog.upsert(ctl, op, updates, record => remember(ctl, record));
}

function arm(ctl, delay) {
  if (ctl.libraryTimer || ctl.libraryScan || !ctl.libraryRequest) return;
  ctl.libraryTimer = setTimeout(() => {
    ctl.libraryTimer = null;
    void runScan(ctl, false, null, null, true);
  }, delay);
  ctl.libraryTimer.unref?.();
}

function changed(ctl, id) {
  if (!ctl.authed || !ctl.manifestBatch || !validId(id)) return;
  const next = ctl.libraryRequest ??= {};
  if (!next.all) {
    next.hints ??= new Set();
    // A first discovery can already be verifying this id even though
    // there is no receipt yet. Keep its hint in the *next* observation:
    // an append after verification must survive the in-flight commit.
    const scanning = ctl.libraryScan && !ctl.libraryScan.hints && !ctl.libraryScan.commit;
    if ((!scanning && !ctl.publishedSessions.has(id)) ||
        (next.hints.size >= 64 && !next.hints.has(id))) return schedule(ctl, false, 50);
    next.hints.add(id);
  }
  arm(ctl, 40);
}

// One queued observation covers every write that raced a scan or receipt.
function schedule(ctl, full = false, delay = 100, resyncId) {
  if (!ctl.authed || !ctl.manifestBatch) return;
  const next = ctl.libraryRequest ??= {};
  next.all = true;
  next.full ||= full;
  if (resyncId) next.resyncId = resyncId;
  arm(ctl, delay);
}

function runScan(ctl, full, resyncId, commit = null, scheduled = false) {
  if (!ctl.authed || !ctl.deviceId || !ctl.manifestBatch) return;
  if (ctl.libraryScan) {
    if (full && (!resyncId || ctl.libraryScan.resyncId !== resyncId)) schedule(ctl, true, 0, resyncId);
    else if (!scheduled && (ctl.libraryScan.hints || ctl.libraryScan.commit)) schedule(ctl);
    return ctl.libraryScan.promise;
  }
  clearTimeout(ctl.libraryTimer);
  ctl.libraryTimer = null;
  const next = commit ? null : ctl.libraryRequest;
  if (!commit) ctl.libraryRequest = null;
  const op = ctl.libraryScan = {
    commit, hints: scheduled && !next?.all ? next?.hints : null, retryHints: next?.retryHints,
    socket: ctl.ws, generation: ctl.manifestBatch.generation,
    full: !!(full || next?.full), resyncId: resyncId || next?.resyncId,
    incomplete: false, recheck: false,
  };
  op.promise = scan(ctl, op).catch(error => {
    if (!catalog.current(ctl, op)) return;
    if (!ctl.libraryIncomplete) ctl.writeOut("Waiting to verify the session index. Keeping earlier entries.");
    ctl.libraryIncomplete = true;
    if (error.code === "rejected") {
      const wait = Number.isSafeInteger(error.retryAfterMs) ? error.retryAfterMs : 0;
      ctl.libraryRetryDelay = Math.min(60000, Math.max(wait, 500, 2 * ctl.libraryRetryDelay));
      schedule(ctl, true, 0, ctl.libraryRequest?.resyncId || op.resyncId);
    }
  }).finally(() => {
    if (ctl.libraryScan !== op) return;
    ctl.libraryScan = null;
    if (op.recheck) schedule(ctl, op.full, ctl.libraryRetryDelay || 100, ctl.libraryRequest?.resyncId || op.resyncId);
    else arm(ctl, ctl.libraryRetryDelay || (ctl.libraryRequest?.all ? 100 : 40));
  });
  return op.promise;
}

function sendArchiveBody(ctl, archive, read, key) {
  const frame = {
    type: "session_archive", deviceId: ctl.deviceId, previewId: read.previewId,
    fileRevision: read.fileRevision, session: null,
  };
  const limit = ctl.manifestBatch.pageBytes - wireBytes(frame) + 4;
  const body = ctl.archiveWire(archive, limit, key);
  if (read.requireSealed && body.enc !== 1) return "crypto_required";
  if (wireBytes(body) > limit || (archive.messages?.length && body.omitted >= archive.messages.length + (archive.omitted || 0))) {
    return "payload_too_large";
  }
  frame.session = body;
  return ctl.send(frame) ? null : "server_error";
}

// Parse at most one long file at once. Reserve one slot for a short
// selection, so another window's long history cannot block a quick read.
const SHORT_PREVIEW_BYTES = 256 * 1024;

function takePreviews(ctl, deadline) {
  const slots = ctl.previewSlots ??= { short: null, long: null };
  for (const read of ctl.previewReads.values()) {
    if (!read.slot || slots[read.slot] || (deadline && read.slot !== "short")) continue;
    slots[read.slot] = read;
    read.deadline = deadline;
    read.wake();
    if (deadline || (slots.short && slots.long)) return true;
  }
  return false;
}

function nextPreview(ctl) {
  if (ctl.previewTurn || !ctl.previewReads.size || (ctl.previewSlots?.short && ctl.previewSlots.long)) return;
  ctl.previewTurn = setImmediate(() => {
    ctl.previewTurn = null;
    takePreviews(ctl);
  });
}

async function readPreview(ctl, id, read, current) {
  // A new index revision and its preview request can arrive in the same
  // network turn as the commit receipt. Wait for that local baseline.
  const prior = ctl.publishedSessions.get(id);
  // A committed matching selection is independent of an unrelated scan.
  if (ctl.libraryScan && (!prior || prior.generation !== ctl.manifestBatch?.generation ||
      (read.fileRevision && read.fileRevision !== prior.row.fileRevision))) {
    await Promise.race([ctl.libraryScan.promise, new Promise(resolve => { read.wake = resolve; })]);
    if (!current()) return null;
  }
  // A pending catalog receipt consumes no read slot. A replacement
  // or disconnect wakes both the receipt wait and this queue wait.
  await new Promise(resolve => {
    read.slot = ctl.publishedSessions.get(id)?.row.sizeBytes <= SHORT_PREVIEW_BYTES ? "short" : "long";
    read.wake = resolve;
    nextPreview(ctl);
  });
  read.wake = null;
  if (!current()) return null;
  if (read.slot === "short") read.deadline ??= performance.now() + 3;
  const mode = contentMode(ctl);
  if (mode.tag === "locked" || (read.requireSealed && !mode.key)) return "crypto_required";
  const { record, code } = authorized(ctl, history.forRecord(ctl, ctl.publishedSessions.get(id)), id, read.fileRevision, mode);
  if (code) return code === "revision_conflict" ? "session_switched" : "not_found";
  const index = prepareIndex(ctl, record, mode.tag, record.stamp);
  if (index && !index.prior && record.previewWindow) index.window = { ...record.previewWindow, row: record.row };
  const selection = history.selection(ctl);
  const sources = ctl.advertisedSources;
  const keyFile = ctl.keyFilePath;
  let keyObservation = ctl.keyObservation;
  const archive = await readLibraryPreview(record.file, () => {
    if (!current()) return false;
    // Observe live changes between chunks without rereading an unchanged
    // identity file for every piece of a large image. Both boundaries
    // still perform the complete on-disk authorization check.
    const observed = keyFile && keyObservation && keyObservation === ctl.keyObservation;
    if (selection !== history.selection(ctl) || sources !== ctl.advertisedSources ||
        keyFile !== ctl.keyFilePath || (!observed && mode.tag !== contentMode(ctl).tag)) {
      ctl.libraryIndexes = null;
      throw Object.assign(new Error("The session selection changed"), { code: "session_switched" });
    }
    keyObservation = ctl.keyObservation;
    return true;
  }, index);
  if (!current()) return null;
  if (archive.id !== id || authorized(ctl, history.forRecord(ctl, record), id, record.row.fileRevision, contentMode(ctl)).code) return "session_switched";
  index?.commit();
  return sendArchiveBody(ctl, archive, read, mode.key);
}

// A viewer never supplies a path and a preview never starts Pi.
async function preview(ctl, frame) {
  if (!ctl.authed || !previewRead.is(frame) || frame.deviceId !== ctl.deviceId) return;
  const { deviceId, sessionId: id, previewId, fileRevision, requireSealed } = frame;
  const reads = ctl.previewReads;
  const read = { previewId, fileRevision, requireSealed, socket: ctl.ws };
  reads.get(id)?.wake?.();
  reads.delete(id);
  reads.set(id, read);
  const current = () => reads.get(id) === read && ctl.authed && read.socket === ctl.ws;
  try {
    const code = await readPreview(ctl, id, read, current).catch(error =>
      error?.code === "session_switched" ? "session_switched" : "server_error");
    if (code && current()) {
      ctl.send({ type: "session_preview_result", deviceId, sessionId: id, previewId, fileRevision, ok: false, code });
      if (code === "session_switched") changed(ctl, id);
    }
  } finally {
    if (reads.get(id) === read) reads.delete(id);
    if (read.slot && ctl.previewSlots?.[read.slot] === read) {
      ctl.previewSlots[read.slot] = null;
      // Drain tiny reads in order within a short slice. A full loop turn
      // per item would put every short file behind another long chunk.
      const more = read.deadline && read.socket === ctl.ws && performance.now() < read.deadline;
      if (!more || !takePreviews(ctl, read.deadline)) nextPreview(ctl);
    }
  }
}

function cancelPreview(ctl, frame) {
  if (!previewCancel.is(frame) || frame.deviceId !== ctl.deviceId) return;
  const read = ctl.previewReads.get(frame.sessionId);
  if (read?.socket === ctl.ws && read?.previewId === frame.previewId) {
    ctl.previewReads.delete(frame.sessionId);
    read.wake?.();
  }
}

module.exports = { authenticate, validId, contentMode, authorized, runScan, changed, schedule, cancelLibrary, confirmed: catalog.confirmed, preview, cancelPreview };
