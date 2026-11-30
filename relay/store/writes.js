"use strict";
/**
 * relay/store/writes.js — Live event recording, tool-end metadata, remote
 * echo supersede/failure, write batching & fsync durability, segment sealing,
 * cap enforcement, reset/reseed/migration, lifecycle cleanup, and snapshot reads.
 *
 * Methods exported here are installed onto `RoomStore.prototype` by `relay/store.js`.
 */
const fs = require("node:fs");
const path = require("node:path");
const {
  FLUSH_BUF_MAX_BYTES,
  FLUSH_BUF_MAX_COUNT,
  FLUSH_BATCH,
  INDEX_REMOTE_WINDOW,
  HMAC_HEX_RE,
  TOOLMETA_FIELDS,
  DIR_FSYNC_RETRY_MIN_MS,
  DIR_FSYNC_RETRY_MAX_MS,
  ROOM_FILE_WARN_RATIO,
  SUPERSEDED_TRIM_SLACK,
  TRUNC_FALLBACK_MIN_OVERLAP,
  cleanCid,
  cleanToolMeta,
  toolMetaSame,
  safeRoomId,
  contentText,
  hashOf,
  hashPinsTimestamp,
  isEnvelope,
  cleanEchoH,
  envelopeFrameJson,
  remoteEnvelopeJson,
  remoteEnvelopeOf,
  cleanEncMeta,
  encMetaOf,
  anchorOf,
  newRev,
  remoteJson,
  remoteEchoMatches,
} = require("./codec");

const writeMethods = {
  // ---------- Tool-end 元数据 ----------

  /** 合并一条 ended-tool 元数据：同 toolCallId 只留一份。
   *  - 只有新字段才覆盖旧值（重复帧缺字段不抹掉已有退出码）；
   *  - endedAt 不回退（乱序的旧 end 不能把结束时刻改早）；
   *  - 新 id 才增长，超过 toolMetaMax 从最旧（Map 头部）丢。
   *  返回 {changed, meta}：changed=false 表示重复帧，调用方不必再写盘/补发。 */
  _applyToolMeta(room, toolMetadata) {
    const previous = room.toolMetas.get(toolMetadata.toolCallId);
    let merged;
    if (!previous) {
      merged = { ...toolMetadata };
    } else {
      merged = { ...previous };
      for (const field of TOOLMETA_FIELDS) {
        if (toolMetadata[field] === undefined) continue;
        if (field === "endedAt" && previous.endedAt != null && toolMetadata.endedAt < previous.endedAt) continue;
        merged[field] = toolMetadata[field];
      }
    }
    const changed = !previous || !toolMetaSame(previous, merged);
    if (changed) {
      room.toolMetas.set(toolMetadata.toolCallId, merged);
      this._trimToolMetas(room);
    }
    return { changed, meta: merged };
  },

  /** 每房上限：旧的可丢。Map 删除头元素是 O(1)，热路径正常只淘汰 0~1 条。 */
  _trimToolMetas(room) {
    while (room.toolMetas.size > this.toolMetaMax) {
      const oldest = room.toolMetas.keys().next().value;
      if (oldest === undefined) break;
      room.toolMetas.delete(oldest);
    }
  },

  /** 记一条 tool_execution_end 的结束元数据并落盘（不占 seq）。
   *  没有显式 endedAt 时用 relay 收到 end 的时刻；重复 end 沿用第一次的时刻，保证幂等。
   *  返回 {changed, meta}；没有合法 toolCallId 时返回 {changed:false, meta:null}。 */
  recordToolEnd(roomId, event) {
    const toolMetadata = cleanToolMeta(event);
    if (!toolMetadata) return { changed: false, meta: null };
    const room = this._room(roomId, { create: true });
    if (!room) return { changed: false, meta: null };
    // 索引在飞：先排队，落地后按序重放（此刻报未变化，调用方不会误发实时 meta 广播）。
    if (this._journalIfIndexing(room, { op: "toolEnd", event })) return { changed: false, meta: null };
    const previous = room.toolMetas.get(toolMetadata.toolCallId);
    if (toolMetadata.endedAt === undefined) {
      toolMetadata.endedAt = previous && previous.endedAt != null ? previous.endedAt : Date.now();
    }
    const applied = this._applyToolMeta(room, toolMetadata);
    if (applied.changed) {
      const line = { k: "toolmeta", seq: 0 };
      for (const field of ["toolCallId", ...TOOLMETA_FIELDS]) {
        if (applied.meta[field] !== undefined) line[field] = applied.meta[field];
      }
      // toolmeta 不进消息历史、频率低；检查点要等很久才可能带上它，掉电不能丢最后一条结束元数据。
      // 立即 flush（连同缓冲里的消息一起）并 fsync，不额外制造重复写。
      this._writeLine(room, JSON.stringify(line), { flush: true });
    }
    return applied;
  },

  /** 一条 ended-tool 元数据的只读拷贝；房间/条目不存在返回 null。 */
  toolEnd(roomId, toolCallId) {
    const room = this.rooms.get(roomId);
    if (!room || !room.toolMetas) return null;
    const toolMetadata = room.toolMetas.get(toolCallId);
    return toolMetadata ? { ...toolMetadata } : null;
  },

  /** 全部 ended-tool 元数据（旧→新，已按每房上限裁剪）。viewer 补发用。 */
  toolEnds(roomId) {
    const room = this._room(roomId);
    if (!room || !room.toolMetas) return [];
    return [...room.toolMetas.values()].map((toolMetadata) => ({ ...toolMetadata }));
  },

  // ---------- Remote 取代与集合裁剪 ----------

  /** superseded 只增不减会线性膨胀：超过上限（带容差）就按 seq 保最新的一批，
   *  覆盖默认快照窗口（maxSnapshotRecords=10000）两倍以上；更旧的记录单体快照已经取不到。
   *  容差避免全量索引时每一条 drop 行都排序一次。 */
  _trimSuperseded(room, force = false) {
    const max = this.supersededMax;
    const slack = Math.min(SUPERSEDED_TRIM_SLACK, Math.max(1, max >> 2));
    if (!force && room.superseded.size <= max + slack) return;
    if (room.superseded.size <= max) return;
    const sequenceNumbers = [...room.superseded].sort((left, right) => left - right);
    room.superseded = new Set(sequenceNumbers.slice(sequenceNumbers.length - max));
  },

  /** 一条 user 消息只取代最早一条还没被取代的同文本回显（索引路径，不写 drop 行） */
  _supersedePending(room, text) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => !room.superseded.has(pendingRemote.seq) && typeof pendingRemote.text === "string" && remoteEchoMatches(pendingRemote.text, text));
    if (pendingIndex < 0) return false;
    room.superseded.add(room.pendingRemotes[pendingIndex].seq);
    room.pendingRemotes.splice(pendingIndex, 1);
    this._trimSuperseded(room);
    return true;
  },

  /** Enc rooms (index path): a user envelope supersedes the earliest pending
   *  remote envelope with the same keyed h (design section 4.1 — the HMAC
   *  equality check replaces the text comparison; same FIFO order). */
  _supersedePendingByH(room, contentHash) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => !room.superseded.has(pendingRemote.seq) && pendingRemote.enc === 1 && pendingRemote.h === contentHash);
    if (pendingIndex < 0) return false;
    room.superseded.add(room.pendingRemotes[pendingIndex].seq);
    room.pendingRemotes.splice(pendingIndex, 1);
    this._trimSuperseded(room);
    return true;
  },

  // ---------- 缓冲、刷盘、fsync、封存与上限控制 ----------

  /** 追加一行到房间缓冲。flush=true 用于低频、必须尽快耐久的通用记录（如 toolmeta）：
   *  立即走一次批量 flush（连同缓冲里的其它记录）并 fsync，不等 200ms 定时器。
   *  房文件到顶（fileCapped）后不再缓冲新记录：重试没有意义，只会把缓冲撑到硬顶再狂丢。 */
  _writeLine(room, line, { flush = false } = {}) {
    if (!this.persist) return;
    if (room.fileCapped) {
      room.dropped = (room.dropped || 0) + 1;
      return;
    }
    if (!room.metaWritten) {
      room.metaWritten = true;
      // metaExtra 为空时与旧写法逐字节一致；有未知字段（如 enc 世代）才追加在标准字段之后。
      // reset() 换代不清 metaExtra：新世代的 meta 行继续带这些字段（设计 §5：不许借 reset 洗掉 enc）。
      const metadataRecord = { k: "meta", seq: 0, rev: room.rev, headTruncated: room.headTruncated || undefined };
      if (room.metaExtra) Object.assign(metadataRecord, room.metaExtra);
      const metaLine = JSON.stringify(metadataRecord);
      room.metaLine = metaLine;
      room.buf.push(metaLine);
    }
    room.buf.push(line);
    if (flush) this._flush(room, { sync: true });
    else this._scheduleFlush(room);
  },

  /** Store one encrypted message record (design section 4.1): the envelope is
   *  written verbatim — nonce/ct are never re-generated relay-side — the room
   *  anchors track its keyed h, and a user envelope supersedes the earliest
   *  pending remote with the same h. */
  _pushEnvelope(room, envelope) {
    room.seq += 1;
    const entry = { k: "msg", seq: room.seq, h: envelope.h, json: envelopeFrameJson(envelope) };
    this._cachePush(room, entry);
    room.lastMsgHash = envelope.h;
    if (!room.firstMsgHash) room.firstMsgHash = envelope.h;
    room.msgCount += 1;
    const echoH = cleanEchoH(envelope.echoH);
    const record = { k: "msg", seq: room.seq, enc: 1, role: envelope.role, h: envelope.h, ct: envelope.ct };
    if (echoH) record.echoH = echoH;
    this._writeLine(room, JSON.stringify(record));
    if (envelope.role === "user") this._supersedeRemoteByH(room, echoH || envelope.h);
    return entry;
  },

  /** Seed/append dispatch: snapshot items are envelopes for enc rooms and
   *  plaintext messages otherwise; each keeps its own storage form. */
  _pushItem(room, item) {
    return isEnvelope(item) ? this._pushEnvelope(room, item) : this._pushMsg(room, item);
  },

  _pushMsg(room, message, json) {
    room.seq += 1;
    const serializedJson = json || JSON.stringify(message);
    const entry = { k: "msg", seq: room.seq, json: serializedJson };
    this._cachePush(room, entry);
    const messageHash = hashOf(message);
    room.lastMsgHash = messageHash;
    if (!room.firstMsgHash) room.firstMsgHash = messageHash;
    room.msgCount += 1;
    this._writeLine(room, `{"k":"msg","seq":${room.seq},"m":${serializedJson}}`);
    // 快照追加进来的 user 消息同样要盖掉 remote 回显：message_end 丢了时，只靠 record() 会留下一条永远在的回显
    if (message && message.role === "user") this._supersedeRemote(room, contentText(message));
    return entry;
  },

  _scheduleFlush(room) {
    // 批量满 200 条立即落盘并 fsync；否则 200ms 定时 flush（同样 fsync）。不是每个 delta。
    if (room.buf.length >= FLUSH_BATCH) this._flush(room, { sync: true });
    else if (!room.timer) {
      room.timer = setTimeout(() => {
        room.timer = null;
        this._flush(room, { sync: true });
      }, this.flushIntervalMs);
      if (room.timer.unref) room.timer.unref();
    }
  },

  /** fsync 一个已写过的房间文件。失败只告警：记录已经在页缓存里（进程崩溃不丢），
   *  不能因为 fsync 失败把缓冲当成未落盘而重写一遍——那会产生重复记录。 */
  _fsyncFile(file) {
    let fd;
    try {
      fd = fs.openSync(file, "r+");
      fs.fsyncSync(fd);
      return true;
    } catch (fsyncError) {
      console.warn("[store] fsync 失败（已写入页缓存；进程崩溃不丢，断电可能丢）:", file, fsyncError.message);
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** fsync 数据目录（目录项耐久）：文件内容 fsync 只保证数据块落盘，新建/删除/rename 产生的
   *  目录项还要同步父目录，否则掉电可能出现"内容在、文件名不在"（丢整个新房文件/刚写的索引）。
   *  尽力而为：Windows 与部分文件系统不允许 fsync 目录，失败只告警一次并降级，不阻断写入
   *  ——检查点指针本身有 sha1/rev 校验，真丢了最多回退一次全量扫描。 */
  _fsyncDir(dir = this.dir) {
    let fd;
    try {
      fd = fs.openSync(dir, "r");
      fs.fsyncSync(fd);
      return true;
    } catch (dirFsyncError) {
      if (!this._dirFsyncWarned) {
        this._dirFsyncWarned = true;
        console.warn("[store] 目录 fsync 失败（目录项耐久降级为尽力而为）:", dir, dirFsyncError.message);
      }
      return false;
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** 目录项耐久的重试入口：成功一次就标 dirSynced；失败按退避重试，**绝不再"一次失败就永久算已同步"**。
   *  force=true 用于刚完成 rename 的指针写：即使这个房间此前目录项已同步过，这次 rename 的目录项
   *  也要单独落盘（否则掉电后指针可能"复活"成上一代）。 */
  _syncRoomDir(room, { force = false } = {}) {
    const now = this._now();
    if (!force && room.dirSynced) return true;
    if (!force && room._dirSyncRetryAt && now < room._dirSyncRetryAt) return false;
    if (this._fsyncDir(room.dir || path.dirname(room.file))) {
      room.dirSynced = true;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      return true;
    }
    room.dirSynced = false;
    room._dirSyncTries = (room._dirSyncTries || 0) + 1;
    const delay = Math.min(
      DIR_FSYNC_RETRY_MAX_MS,
      DIR_FSYNC_RETRY_MIN_MS * 2 ** Math.min(room._dirSyncTries - 1, 6),
    );
    room._dirSyncRetryAt = now + delay;
    return false;
  },

  /** 记一笔刚落盘成功的行（清单条目统计）：行数 + 首尾 seq（msg/remote 才有真 seq）。
   *  只许在 _appendBatch 确认整行写完后调用；部分落盘按 writtenLines 切片调用。 */
  _noteAppended(room, batchLines) {
    if (!batchLines || !batchLines.length) return;
    if (room._segLines >= 0) room._segLines += batchLines.length;
    for (const line of batchLines) {
      const seqMatch = /^\{"k":"(?:msg|remote)","seq":(\d+)/.exec(line);
      if (!seqMatch) continue;
      const sequenceNumber = Number(seqMatch[1]);
      if (!room._segFirstSeq) room._segFirstSeq = sequenceNumber;
      if (sequenceNumber > room._segLastSeq) room._segLastSeq = sequenceNumber;
    }
  },

  /** 捕获"盘面末尾状态"：在一次 flush 完整落盘后调用，此刻内存聚合状态与盘面记录
   *  恰好一一对应（缓冲已排空）。封存时这份快照就是被封存前缀的状态，直接进清单，
   *  冷打开不必重扫封存段。出现过部分落盘/缓冲残留时内存与盘面不再对齐（_diskStateStale），
   *  封存改走 _rebuildSegState 重扫兜底，绝不用过期状态冒充。 */
  _captureDiskState(room) {
    // 索引不完整的房间内存状态缺尾巴：捕获了会在封存时把缺失记录冒充成盘面状态，绝不许。
    if (!this.persist || this.segmentMaxBytes <= 0 || room.fileCapped || room._indexFailed || room.indexPartial) return;
    room._diskState = this._statePayload(room);
    room._diskStateStale = false;
  },

  /** 封存兜底：没有可信的 _diskState 时（重启后第一次封存、或出现过部分落盘），
   *  把全部封存段 + 当前现役段按序重扫进暂存房间，取其聚合状态。慢但罕见且有界（≤总量上限）。 */
  _rebuildSegState(room) {
    const scratch = this._newRoom(room.id, room.file);
    scratch.dir = room.dir;
    scratch.segs = room.segs.map((sealedSegment) => ({ ...sealedSegment }));
    scratch.sealedBytes = room.sealedBytes;
    let indexContext = this._newIndexCtx();
    indexContext = this._scanVirtual(scratch, 0, indexContext);
    this._finishIndex(scratch, indexContext);
    if (!scratch.rev) scratch.rev = room.rev;
    return this._statePayload(scratch);
  },

  /** 数一个文件里的换行数（= 完整行数）。只数原始字节不解析，封存时给继承来的
   *  现役段补 events 用。 */
  _countLines(file) {
    let fd;
    let newlineCount = 0;
    try {
      fd = fs.openSync(file, "r");
      const buf = Buffer.alloc(1024 * 1024);
      let bytesRead;
      while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        for (let byteIndex = 0; byteIndex < bytesRead; byteIndex++) if (buf[byteIndex] === 0x0a) newlineCount++;
      }
    } catch {}
    finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
    return newlineCount;
  },

  /** 封存现役段：现役文件改名为 <room>.<NNNN>.jsonl，清单追加该段条目并原子落盘，
   *  后续追加自然在新现役文件上继续。前置条件：调用点保证盘面状态与 _diskState
   *  （或重扫结果）严格对齐——_appendBatch 写新批之前调用，待写批次还在缓冲里，
   *  不属于被封存前缀。顺序：先 fsync 现役文件（内容耐久）→ rename → fsync 目录
   *  （改名耐久）→ 写清单（temporaryFile+rename）。崩溃在 rename 后、清单前：清单缺这一段条目，
   *  冷打开时该段按"无 state"重扫，不丢数据。 */
  _sealSegment(room) {
    let size = 0;
    try { size = fs.statSync(room.file).size; } catch { return false; }
    if (size <= 0) return false;
    const prevSeg = room.segs[room.segs.length - 1];
    const prevNum = prevSeg ? (typeof prevSeg.segmentNumber === "number" ? prevSeg.segmentNumber : prevSeg.n) : 0;
    const nextSegmentNumber = (Number.isInteger(prevNum) && prevNum >= 0 ? prevNum : room.segs.length) + 1;
    const name = `${room.id}.${String(nextSegmentNumber).padStart(4, "0")}.jsonl`;
    const dest = path.join(room.dir, name);
    const state = !room._diskStateStale && room._diskState ? room._diskState : this._rebuildSegState(room);
    const entry = {
      file: name,
      bytes: size,
      events: room._segLines >= 0 ? room._segLines : this._countLines(room.file),
      firstSeq: room._segFirstSeq || 0,
      lastSeq: room._segLastSeq || state.maxSeq || 0,
      state,
    };
    this._fsyncFile(room.file);
    fs.renameSync(room.file, dest);
    this._fsyncDir(room.dir);
    room.segs.push({ segmentNumber: nextSegmentNumber, n: nextSegmentNumber, name, file: dest, bytes: size });
    room.sealedBytes += size;
    room._manifestEntries[room.segs.length - 1] = entry;
    room._segLines = 0;
    room._segFirstSeq = 0;
    room._segLastSeq = 0;
    this._writeManifest(room);
    return true;
  },

  /**
   * 追加一批已序列化字节，返回 {ok, off, size, error, writtenLines, partial, tooLarge}。
   *  - 追加前确认文件尾是换行：残行先截掉（崩溃残留/上次半截写入），否则重试会与残行粘成一行；
   *  - 用 writeSync 自己记录实际写入字节；失败时已完整写入的行算已落盘（writtenLines），
   *    写了一半的行截掉，调用方只重试没写完的行——绝不整批重写（否则重复记录 + 粘行）；
   *  - 这一批会越过 maxRoomFileBytes 时整批拒写（tooLarge）：房文件本体的硬上限（分段后按
   *    全段总和判），不写出半条记录；
   *  - 现役段写满 segmentMaxBytes 时先封存再写（整批不越过段界，一条记录不跨段）；
   *    返回的 off/size 恒为现役段内的局部偏移，检查点的虚拟偏移由调用方加 room.sealedBytes。
   */
  _appendBatch(room, data, lineCount) {
    if (fs.existsSync(room.file) && !this._repairTail(room)) {
      return { ok: false, off: 0, error: new Error("文件末尾没有完整换行，拒绝追加（防粘行）"), writtenLines: 0, partial: false };
    }
    let fd;
    let off = 0;
    let haveOff = false;
    let written = 0;
    try {
      fd = fs.openSync(room.file, "a+");
      off = fs.fstatSync(fd).size;
      haveOff = true;
      if (this.maxRoomFileBytes > 0 && room.sealedBytes + off + data.length > this.maxRoomFileBytes) {
        return {
          ok: false,
          off,
          tooLarge: true,
          error: new Error(`房文件将超过上限 ${this.maxRoomFileBytes} 字节（当前 ${room.sealedBytes + off} + ${data.length}）`),
          writtenLines: 0,
          partial: false,
        };
      }
      // 分段封存：现役段已有内容、且这一批写完会越过段界 → 先封存再写进新现役段。
      // 现役段为空时不封（封出空段没有意义；单个超大批次整批落进一段，下批再封）。
      if (this.segmentMaxBytes > 0 && off > 0 && off + data.length > this.segmentMaxBytes) {
        try { fs.closeSync(fd); } catch {}
        fd = undefined;
        haveOff = false;
        let sealed = false;
        try { sealed = this._sealSegment(room); } catch {}
        // 封存失败（rename 异常等）：不丢数据优先，继续往现役段写，下一批再试封存。
        fd = fs.openSync(room.file, "a+");
        off = sealed ? 0 : fs.fstatSync(fd).size;
        haveOff = true;
      }
      while (written < data.length) {
        const bytesWritten = fs.writeSync(fd, data, written, data.length - written);
        if (!(bytesWritten > 0)) throw new Error("writeSync 未写入任何字节");
        written += bytesWritten;
      }
      return { ok: true, off, size: off + data.length, writtenLines: lineCount, partial: false };
    } catch (writeError) {
      // 已完整写入的行保留（调用方从缓冲里丢掉，避免重写重复）；写了一半的行截掉。
      let complete = 0;
      for (let byteIndex = 0; byteIndex < written; byteIndex++) if (data[byteIndex] === 0x0a) complete++;
      let partial = false;
      // 只有拿到起始偏移后才允许截断：fstat 本身失败时 off 不可信，绝不能把文件截到 0。
      if (fd !== undefined && haveOff) {
        let cut = off;
        for (let byteIndex = written - 1; byteIndex >= 0; byteIndex--) {
          if (data[byteIndex] === 0x0a) { cut = off + byteIndex + 1; break; }
        }
        try {
          // 失败的系统调用可能留下未计入 written 的字节：一律截回最后一个完整行边界。
          if (fs.fstatSync(fd).size > cut) fs.ftruncateSync(fd, cut);
        } catch {
          partial = true;
        }
      }
      return { ok: false, off, error: writeError, writtenLines: complete, partial };
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  },

  /** 落盘失败后的缓冲硬顶：保留最新一端，丢最旧一端；但钉在缓冲里的 meta 行永不丢
   *  （丢了 metaWritten 仍是 true，重启后 rev 对不上、被删回显复活）。 */
  _trimBuffer(room, drop) {
    let removed = 0;
    while (removed < drop && room.buf.length > 1) {
      const dropIndex = room.buf[0] === room.metaLine ? 1 : 0;
      if (dropIndex >= room.buf.length) break;
      room.buf.splice(dropIndex, 1);
      removed++;
    }
    if (removed) {
      room.dropped = (room.dropped || 0) + removed;
      console.error(`[store] 房间 ${room.id} 落盘持续失败，丢弃最旧 ${removed} 条缓冲（累计 ${room.dropped}）`);
    }
  },

  /** Tell the optional cap-state observer that a room crossed a cap
   *  threshold (soft warning or hard cap). Observer errors never break the
   *  write path: this is a presentation hook, not part of persistence. */
  _notifyCapState(room) {
    if (typeof this.onCapState !== "function") return;
    try { this.onCapState(room.id); } catch {}
  },

  /** Soft warning at ROOM_FILE_WARN_RATIO of the cap: after a successful
   *  append, the first time a room's persisted bytes (all segments) reach
   *  the warning point, latch capWarned, log once, and notify the observer.
   *  Writing continues; only the hard cap stops persistence. A room loaded
   *  from disk already past the warning point warns on its next append --
   *  the latch is per generation, same discipline as _capWarned. */
  _noteCapWarn(room) {
    if (!this.persist || this.maxRoomFileBytes <= 0 || room.fileCapped || room.capWarned) return;
    let total = room.sealedBytes || 0;
    try { total += fs.statSync(room.file).size; } catch { return; }
    if (total < Math.floor(this.maxRoomFileBytes * ROOM_FILE_WARN_RATIO)) return;
    room.capWarned = true;
    console.error(
      `[store] 房间 ${room.id} 房文件已达上限的 ${Math.round(ROOM_FILE_WARN_RATIO * 100)}%` +
        `（${total} / ${this.maxRoomFileBytes} 字节）：继续落盘，达到上限后将停止保存新记录`,
    );
    this._notifyCapState(room);
  },

  /** 房文件到达上限：停止落盘。缓冲里的这一批不再写（内存热缓存已有一份），只计数并告警一次。
   *  之后 _writeLine 直接丢弃新记录（seq 照常递增），快照靠 distinct seq 缺口/热缓存标记 truncated。 */
  _markFileCapped(room) {
    const dropped = room.buf.length;
    room.buf = [];
    room.metaLine = null;
    room.fileCapped = true;
    if (dropped) room.dropped = (room.dropped || 0) + dropped;
    if (!room._capWarned) {
      room._capWarned = true;
      console.error(
        `[store] 房间 ${room.id} 房文件达到上限 ${this.maxRoomFileBytes} 字节，停止落盘` +
          `（内存热缓存继续服务；快照会按缺口标记 truncated，重启后旧历史仍可读）`,
      );
    }
    this._notifyCapState(room);
  },

  /**
   * 批量追加落盘。sync 默认 true：每次 flush（200ms 定时、满 200 条、seed/尾部补传、
   * 空闲淘汰前、快照前、flushAll 关闭）都在追加后 fsync；store 只在 message_end /
   * remote_message 这类非流式事件上写，delta 根本不进这里，所以不是"每个 delta fsync"。
   * 代价：硬断电唯一可能丢的是还在 room.buf 里、尚未 flush 的尾部（≤200ms / ≤200 条）；
   * 进程崩溃/重启不丢（writeSync 已交给内核页缓存）。sync=false 只用于测试/调试。
   */
  _flush(room, { sync = true, allowCheckpoint = true } = {}) {
    if (!room.buf.length) return;
    const batchLines = room.buf;
    const data = Buffer.from(batchLines.join("\n") + "\n", "utf8");
    const appendResult = this._appendBatch(room, data, batchLines.length);
    if (appendResult.ok) {
      room.buf = [];
      room.metaLine = null;
      // 清单统计记账 + 盘面状态捕获（此刻内存与盘面严格对齐，见 _captureDiskState）。
      this._noteAppended(room, batchLines);
      this._captureDiskState(room);
      // 80% soft warning: check the new on-disk total against the cap.
      this._noteCapWarn(room);
      const fsyncSucceeded = !sync || this._fsyncFile(room.file);
      // 新建文件首次成功落盘后同步目录项：内容 fsync 不能保证文件名本身抗掉电。
      // 失败不再是"一次性放弃"：_syncRoomDir 保持 dirSynced=false 并按退避在后续 flush 重试。
      if (fsyncSucceeded && sync && !room.dirSynced) this._syncRoomDir(room);
      if (allowCheckpoint && fsyncSucceeded) this._maybeCheckpoint(room);
      return;
    }
    if (appendResult.tooLarge) {
      // 房文件到顶不是临时写失败：重试永远不会成功，重试只会让缓冲涨到硬顶再狂丢。
      this._markFileCapped(room);
      return;
    }
    // 落盘失败不能影响实时流；保留没写完的缓冲稍后重试。
    // 已经完整写入的行从缓冲前面移除（不能整批重写，否则文件里出现重复记录）。
    console.warn("[store] 落盘失败（稍后重试）:", room.id, appendResult.error && appendResult.error.message);
    // 部分落盘/缓冲残留：内存与盘面不再严格对齐，封存时不许用 _diskState 冒充（走重扫兜底）。
    room._diskStateStale = true;
    if (appendResult.writtenLines) {
      const done = room.buf.splice(0, appendResult.writtenLines);
      this._noteAppended(room, done);
      if (room.metaLine && done.includes(room.metaLine)) room.metaLine = null;
    }
    // 缓冲必须有硬顶（条数 + 字节），磁盘满/权限异常时持续失败不能把 relay 拖到 OOM。
    let keep = room.buf.length;
    if (keep > FLUSH_BUF_MAX_COUNT) keep = FLUSH_BUF_MAX_COUNT;
    let bytes = 0;
    for (let bufferIndex = room.buf.length - 1, keptFromTail = 0; bufferIndex >= 0; bufferIndex--, keptFromTail++) {
      bytes += room.buf[bufferIndex].length + 1;
      if (bytes > FLUSH_BUF_MAX_BYTES || keptFromTail + 1 > FLUSH_BUF_MAX_COUNT) { keep = Math.min(keep, keptFromTail); break; }
    }
    if (keep < room.buf.length) this._trimBuffer(room, room.buf.length - keep);
    if (!room.timer) {
      room.timer = setTimeout(() => {
        room.timer = null;
        this._flush(room);
      }, 1000);
      if (room.timer.unref) room.timer.unref();
    }
  },

  // ---------- 换代 / 重置 / 写入 / 加密声明 / 迁移 ----------

  /** 重置房间存储（会话换代/分支跳转后由 relay 调用）：内存与磁盘都清空，换新 rev，等待重新 seed。
   *  返回是否成功：落盘模式下截断旧文件失败时返回 false，且**不动内存状态**（内存与磁盘继续
   *  保持同一旧世代），调用方绝不能继续把新世代 seed 进去——否则新旧两代混写一个文件，
   *  重启后旧分支消息全部"复活"。 */
  reset(roomId) {
    // 预热好但还没打开的索引也必须作废，否则 reset 后第一次打开会把旧历史装回来。
    this._dropPrewarmed(roomId);
    // 在飞的异步索引同样作废：否则它落地时会把旧世代的状态移植进新房间/记进 _prewarmed。
    this._cancelIndexJob(roomId);
    const room = this.rooms.get(roomId);
    // 指针先删：即使随后截断失败，旧指针也不能再把这代历史装回来。
    this._removeCheckpointPointer(roomId);
    const dir = this._roomDir(roomId);
    const layout = this._layoutIn(roomId, dir);
    const file = layout.active.file;
    // 先清磁盘，成功后才清内存：失败时保持内存/磁盘同一旧世代，绝不能让内存先行换代。
    try {
      if (this.persist) {
        // 封存段与清单整房作废（换代后旧段绝不能被拼回新世代）；现役段截断为 0 而不是删除：
        // rmSync 失败（EACCES/EBUSY）时旧文件还在，新的 seed 会追加到旧文件尾部，
        // 重启后旧分支消息全部"复活"。删段失败同样进 catch，整次 reset 判失败。
        for (const segment of layout.sealed) fs.unlinkSync(segment.file);
        try { fs.unlinkSync(this._manifestFile(roomId, dir)); } catch {}
        fs.closeSync(fs.openSync(file, "w"));
        // 换代是可确认的状态转换：fsync 一下，别让断电把截断前的旧分支带回来
        this._fsyncFile(file);
        this._fsyncDir(dir);
      } else if (fs.existsSync(file)) {
        // 默认不落盘：没有文件就别创建空文件；旧文件若还在，截断以免换代后被装配回来。
        fs.truncateSync(file, 0);
        for (const segment of layout.sealed) { try { fs.unlinkSync(segment.file); } catch {} }
        try { fs.unlinkSync(this._manifestFile(roomId, dir)); } catch {}
      }
    } catch (resetError) {
      console.error("[store] 房间重置失败（旧文件可能残留，禁止继续 seed）:", roomId, resetError.message);
      if (room) room.resetFailed = true;
      return false;
    }
    if (room) {
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      room.buf = [];
      room.metaLine = null;
      room.dropped = 0;
      room.seq = 0;
      room.recent = [];
      room.recentBytes = 0;
      room.superseded = new Set();
      room.pendingRemotes = [];
      room.toolMetas = new Map();
      room.lastMsgHash = null;
      room.firstMsgHash = null;
      room.msgCount = 0;
      room.rev = newRev();
      room.metaWritten = false;
      room.headTruncated = false;
      room.ckpt = null;
      room._ckptWriting = false;
      room._ckptReject = null;
      room._ckptRejectWarnAt = 0;
      room.resetFailed = false;
      // 换了个新（或刚截断的）文件：目录项要重新同步。失败时 _syncRoomDir 会保持 false 并稍后重试，
      // 不能像旧写法那样直接把 dirSynced 置成"已同步"（一次失败就永久放弃）。
      room.dirSynced = false;
      room._dirSyncRetryAt = 0;
      room._dirSyncTries = 0;
      room.fileCapped = false;
      room._capWarned = false;
      room.capWarned = false;
      room.indexPartial = false;
      room._indexFailed = false;
      room._indexing = false;
      room._indexJob = null;
      room._journal = null; // 索引期间排队的操作属于旧世代，随换代一并丢弃
      // 分段状态随换代清零：旧封存段已删，新世代从空现役段重新长。
      room.segs = [];
      room.sealedBytes = 0;
      room._manifestEntries = [];
      room._segLines = 0;
      room._segFirstSeq = 0;
      room._segLastSeq = 0;
      room._diskState = null;
      room._diskStateStale = false;
      room._captureNeed = null;
      room._captureFilled = false;
    }
    if (this.persist) {
      // 文件可能是刚创建的：目录项同样要落盘，否则换代后的空文件/新 seed 可能随掉电消失。
      if (room) this._syncRoomDir(room, { force: true });
      else this._fsyncDir(dir);
    }
    return true;
  },

  /** 记录一条 pi 事件（message_end / remote_message / tool_execution_end，其余忽略；system 不落盘）。
   *  返回本条记录的 seq（未记录/元数据返回 0）——relay 把它放进 room_event，UI 据此去重/发现缺口。 */
  record(roomId, event) {
    if (!event || typeof event.type !== "string") return 0;
    if (event.type === "message_end" && event.message && typeof event.message.role === "string") {
      if (event.message.role === "system") return 0;
      const room = this._room(roomId, { create: true });
      if (!room) return 0;
      if (this._journalIfIndexing(room, { op: "record", event })) return 0; // 索引落地后重放时才分配 seq
      if (isEnvelope(event.message)) {
        // Safety net: an envelope record marks the room enc even without a prior
        // declaration, so the version gates engage instead of leaking ciphertext
        // to incapable viewers as if it were a message.
        if (!encMetaOf(room.metaExtra)) this._markEncUnknown(room);
        this._pushEnvelope(room, event.message);
      } else {
        this._pushMsg(room, event.message);
      }
      return room.seq;
    }
    if (event.type === "tool_execution_end") {
      this.recordToolEnd(roomId, event);
      return 0; // 元数据不是 transcript 记录，不占 seq
    }
    if (event.type === "remote_message" && (typeof event.text === "string" || remoteEnvelopeOf(event))) {
      const room = this._room(roomId, { create: true });
      if (!room) return 0;
      if (this._journalIfIndexing(room, { op: "record", event })) return 0;
      room.seq += 1;
      const at = event.at || Date.now();
      const cid = cleanCid(event.cid);
      const envelope = remoteEnvelopeOf(event);
      if (envelope) {
        if (!encMetaOf(room.metaExtra)) this._markEncUnknown(room);
        const line = { k: "remote", seq: room.seq, enc: 1, at };
        if (cid) line.cid = cid;
        line.h = envelope.h;
        line.ct = envelope.ct;
        this._cachePush(room, { k: "remote", seq: room.seq, h: envelope.h, json: remoteEnvelopeJson(line) });
        this._writeLine(room, JSON.stringify(line));
        this._rememberRemote(room, { seq: room.seq, h: envelope.h, ct: envelope.ct, cid });
      } else {
        this._cachePush(room, { k: "remote", seq: room.seq, text: event.text, json: remoteJson(event.text, at, cid) });
        const line = { k: "remote", seq: room.seq, text: event.text, at };
        if (cid) line.cid = cid;
        this._writeLine(room, JSON.stringify(line));
        this._rememberRemote(room, { seq: room.seq, text: event.text, cid });
      }
      return room.seq;
    }
    if (event.type === "remote_message_failed") {
      this.markRemoteFailed(roomId, typeof event.text === "string" ? event.text : null, event.cid, event.enc === 1 ? event.h : null);
    }
    return 0;
  },

  /** Declare (or replace) a room's enc meta (design section 5: the meta record
   *  gains enc/ackFp/rckWrap). Takes effect in memory immediately; on disk it
   *  rides the generation's next meta line — appended right away when the
   *  current generation already has one (the scanner honors the latest meta
   *  line), otherwise the first write of the generation carries it. rckWrap is
   *  stored verbatim and never parsed or logged (opaque to the relay).
   *  Phase 4 gate B (ACK-rotation design section 1.2): an ackFp TRANSITION
   *  through this declaration path is refused — the stored wrap is the
   *  room's only key pointer, and re-pointing it at another ACK orphans
   *  the room's whole encrypted history. Legitimate transitions never come
   *  through here: migration assigns metaExtra itself inside migrateRoom,
   *  and the future room_key_rewrap channel must land its own store entry
   *  point rather than weaken this guard. A stored meta without an ackFp
   *  (the _markEncUnknown safety net) may still be completed by a
   *  declaration, and same-ackFp re-declarations keep working as before. */
  setEncMeta(roomId, declaration) {
    const cleaned = cleanEncMeta(declaration);
    if (!cleaned) return false;
    const room = this._room(roomId, { create: true });
    if (!room) return false;
    const stored = encMetaOf(room.metaExtra);
    if (stored && stored.ackFp && stored.ackFp !== cleaned.ackFp) {
      console.warn(`[store] refused enc meta ackFp transition (gate B): room=${roomId} ${stored.ackFp} -> ${cleaned.ackFp}`);
      return false;
    }
    room.metaExtra = { ...(room.metaExtra || {}), ...cleaned };
    this._encProbeCache.delete(roomId);
    if (stored && stored.ackFp === cleaned.ackFp && stored.rckWrap === cleaned.rckWrap) return true;
    if (room.metaWritten && this.persist && !room._indexing) {
      const metadataRecord = { k: "meta", seq: 0, rev: room.rev, headTruncated: room.headTruncated || undefined };
      Object.assign(metadataRecord, room.metaExtra);
      this._writeLine(room, JSON.stringify(metadataRecord), { flush: true });
    }
    return true;
  },

  /** Mark a room enc without key material (safety net for envelope records that
   *  arrive without a prior declaration): the version gates engage and snapshot
   *  keyInfo simply lacks rckWrap, so capable viewers fail loudly on decrypt
   *  instead of rendering ciphertext as text. */
  _markEncUnknown(room) {
    if (encMetaOf(room.metaExtra)) return;
    room.metaExtra = { ...(room.metaExtra || {}), enc: 1 };
    this._encProbeCache.delete(room.id);
    console.warn(`[store] 房间 ${room.id} 收到信封记录但未声明 enc 元数据：已按 enc 房处理（keyInfo 缺 rckWrap）`);
  },

  /** Encrypted-generation migration (design section 5). The candidate history
   *  is verified BEFORE anything on disk changes: it is counted and anchored in
   *  memory and compared with the declared trailer {msgCount, lastHash} (the
   *  last record's h). Only on a match — and only with no other live writer —
   *  is the plaintext generation destroyed (reset: active file truncated,
   *  sealed segments, manifest and checkpoint removed) and replaced by the
   *  encrypted generation carrying the enc meta. On any mismatch both
   *  generations survive untouched and the device may retry. */
  migrateRoom(roomId, messages, trailer, meta, { hasLiveWriter = false } = {}) {
    const fail = (reason, extra) => ({ ok: false, reason, ...(extra || {}) });
    const room = this._room(roomId, { create: true });
    if (!room) return fail("bad_room");
    if (room._indexing) return fail("indexing");
    if (hasLiveWriter) return fail("live_writer");
    const cleaned = cleanEncMeta(meta);
    if (!cleaned) return fail("bad_enc_meta");
    if (!trailer || !Number.isInteger(trailer.msgCount) || trailer.msgCount < 0 ||
        typeof trailer.lastHash !== "string" || !trailer.lastHash) {
      return fail("bad_trailer");
    }
    const raw = Array.isArray(messages) ? messages : [];
    const candidates = raw.filter((message) => message && typeof message.role === "string" && message.role !== "system");
    if (!candidates.length || candidates.some((message) => !isEnvelope(message))) return fail("not_envelopes");
    const lastHash = candidates[candidates.length - 1].h;
    if (candidates.length !== trailer.msgCount || lastHash !== trailer.lastHash) {
      return fail("trailer_mismatch", { landed: { msgCount: candidates.length, lastHash } });
    }
    if (!this.reset(roomId)) return fail("reset_failed");
    // reset() deliberately keeps metaExtra (the enc inheritance rule); replace
    // it wholesale with the migration's declared meta before seeding, so the
    // new generation's meta line carries exactly this declaration.
    room.metaExtra = { ...cleaned };
    this._encProbeCache.delete(roomId);
    this._seedAll(room, candidates, false);
    return { ok: true, msgCount: candidates.length, lastHash };
  },

  // ---------- 锚点查询、seed/append、pending remote ----------

  /** 对齐锚点（扩展重连时据此决定只传尾部还是全量）。
   *  indexFailed=true 表示这个房间的索引没装全（扫描失败/病态文件）：调用方/诊断能看到"不完整"，
   *  而不是把半份历史当正常房。 */
  info(roomId) {
    const room = this._room(roomId);
    if (!room) {
      return { exists: false, rev: null, seq: 0, msgCount: 0, firstHash: null, lastHash: null, dropped: 0, fileCapped: false, fileWarned: false, indexFailed: false, indexing: false, enc: 0 };
    }
    return {
      exists: true,
      rev: room.rev,
      seq: room.seq,
      msgCount: room.msgCount,
      firstHash: room.firstMsgHash,
      lastHash: room.lastMsgHash,
      enc: encMetaOf(room.metaExtra) ? 1 : 0,
      dropped: room.dropped || 0,
      // Cap state (persist + cap enabled only; both latches live on the room).
      fileCapped: !!room.fileCapped,
      fileWarned: !!room.capWarned,
      indexFailed: !!(room._indexFailed || room.indexPartial),
      // 异步索引在飞（R-4）：锚点（rev/seq/hash）此刻都是占位空值，调用方据此知道要等落地后重问。
      indexing: !!room._indexing,
    };
  },

  /** 最近 max 条消息的 hash（旧→新），给扩展对齐用。
   *  检查点只带有限热缓存：不够时从磁盘尾部倒扫补齐，保证重启后的尾哈希与全量扫描一致。 */
  _tailHashes(room, max = 8) {
    const wanted = Math.max(0, max);
    const newestFirst = [];
    for (let entryIndex = room.recent.length - 1; entryIndex >= 0 && newestFirst.length < wanted; entryIndex--) {
      const cacheEntry = room.recent[entryIndex];
      if (!cacheEntry || cacheEntry.k !== "msg") continue;
      if (typeof cacheEntry.h === "string") {
        newestFirst.push(cacheEntry.h);
        continue;
      }
      try {
        newestFirst.push(hashOf(JSON.parse(cacheEntry.json)));
      } catch {
        return [];
      }
    }
    if (newestFirst.length < wanted && this.persist) {
      let before = room.recent.length ? room.recent[0].seq : Number.MAX_SAFE_INTEGER;
      let budget = 8 * 1024 * 1024; // 兜底补读最多 8MB：appendMessages 的 k 很大时不能把整个文件倒扫一遍
      while (newestFirst.length < wanted && budget > 0) {
        const want = Math.max((wanted - newestFirst.length) * 8, 64);
        const disk = this._scanBackSegs(room, before, want, budget, 0);
        if (!disk.records.length) break;
        for (const record of disk.records) {
          if (record.k !== "msg") continue;
          newestFirst.push(record.enc === 1 && typeof record.h === "string" ? record.h : hashOf(record.m));
          if (newestFirst.length >= wanted) break;
        }
        budget -= disk.scanned || 0;
        if (budget <= 0) break; // 8MB 用尽，不再无限倒扫
        const oldest = disk.records[disk.records.length - 1].seq;
        if (oldest >= before) break;
        before = oldest;
      }
    }
    newestFirst.reverse();
    return newestFirst;
  },

  tailHashes(roomId, max = 8) {
    const room = this._room(roomId);
    if (!room) return [];
    return this._tailHashes(room, max);
  },

  _seedAll(room, incoming, headTruncated) {
    room.headTruncated = !!headTruncated;
    if (!encMetaOf(room.metaExtra) && incoming.some((message) => isEnvelope(message))) this._markEncUnknown(room);
    for (const message of incoming) this._pushItem(room, message);
    this._flush(room, { sync: true });
  },

  /** 用扩展快照同步镜像。
   *  规则（完整镜像 = 本机当前分支）：
   *   - 存储空 → seed
   *   - 快照是已有历史的延续（头/尾锚点对齐）→ 只按位置追加第 N 条之后的新消息（重连补洞）
   *   - 快照被扩展从头部截断过（truncated）→ 用内存消息尾窗在快照里定位，只追加其后的消息。
   *     整段尾窗对不上时，内存后缀等于快照前缀仍算对齐（头部还在内存里，不换代）；对不上才换代
   *   - 否则（跳到另一分支 / 切回旧会话）→ reset 后重新 seed。**绝不合并**：合并会得到新旧并集。
   *  返回 {seeded, merged, reset, baseSeq, items}：items 是追加部分的消息 JSON（供 relay 广播增量）。 */
  seedOrMerge(roomId, messages, { truncated = false } = {}) {
    const none = { seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    if (!Array.isArray(messages) || !messages.length) return none;
    const room = this._room(roomId, { create: true });
    if (!room) return none;
    // 索引在飞：锚点还不存在，任何对齐决定都不可信——整份排队，落地后按真实锚点重放。
    if (this._journalIfIndexing(room, { op: "seed", messages, truncated })) return none;
    const incoming = messages.filter((message) => message && typeof message.role === "string" && message.role !== "system");
    if (!incoming.length) return none;

    if (room.msgCount === 0 && room.seq === 0) {
      // 上一次 reset 截断旧文件失败：内存是空的，但磁盘上还有旧世代。直接 seed 会把新历史
      // 追加在旧文件后面（重启后新旧混写），必须先重试 reset，失败就中止本次 seed。
      if (room.resetFailed && !this.reset(roomId)) {
        console.error(`[store] 房间 ${roomId} 旧文件截断失败，拒绝 seed（避免新旧历史混写）`);
        return { seeded: 0, merged: 0, reset: false, resetFailed: true, baseSeq: 0, items: [] };
      }
      this._seedAll(room, incoming, truncated);
      return { seeded: incoming.length, merged: 0, reset: false, baseSeq: 0, items: [] };
    }

    const N = room.msgCount || 0;
    const M = incoming.length;
    let appendFrom = -1;
    if (truncated) {
      // 快照从头部截过，位置对不齐。用热缓存里的消息尾窗（remote 不在快照里，跳过）定位。
      // 不能只拿最后一条 hash：custom/摘要的 hash 不含时间戳，同内容的后一条会先被命中，中间消息被跳过。
      const tail = [];
      for (const cacheEntry of room.recent) {
        if (cacheEntry.k !== "msg") continue;
        if (typeof cacheEntry.h === "string") { tail.push(cacheEntry.h); continue; }
        try { tail.push(hashOf(JSON.parse(cacheEntry.json))); } catch { tail.length = 0; break; }
      }
      if (tail.length) {
        const incomingHash = incoming.map((message) => anchorOf(message));
        const tailLength = tail.length;
        if (M >= tailLength) {
          // 从右往左：整段尾窗在快照里重复时取最近一次（存储里的就是最新尾部），避免把已有消息再追加一遍
          for (let snapshotIndex = M - tailLength; snapshotIndex >= 0; snapshotIndex--) {
            let matched = true;
            for (let tailIndex = 0; tailIndex < tailLength; tailIndex++) if (incomingHash[snapshotIndex + tailIndex] !== tail[tailIndex]) { matched = false; break; }
            if (matched) { appendFrom = snapshotIndex + tailLength; break; }
          }
        }
        // 整段对不上（常见于不落盘时内存比截断快照长）：快照是内存历史去掉头部后的后缀。
        // 只接受「内存后缀 == 快照前缀」。对上就不换代，被丢掉的头部留在内存里；前缀之后才是新消息。
        // **兜底门槛**：只重叠 1~2 条时，摘要/工具结果的 hash 不含时间戳，同内容必然同 hash，
        // 会把异分支历史误判成已对齐（主路径明令禁止的单条误判）。低于门槛一律 reset 重新种入。
        if (appendFrom < 0) {
          const maxOverlap = Math.min(tailLength, M);
          for (let overlap = maxOverlap; overlap >= 1; overlap--) {
            let matched = true;
            for (let tailIndex = 0; tailIndex < overlap; tailIndex++) if (incomingHash[tailIndex] !== tail[tailLength - overlap + tailIndex]) { matched = false; break; }
            if (!matched) continue;
            // 最大的一段重叠已经找到：满足门槛才对齐，不满足就换代，不能退到更短的重叠。
            let pinned = false;
            for (let messageIndex = 0; messageIndex < overlap; messageIndex++) if (hashPinsTimestamp(incoming[messageIndex])) { pinned = true; break; }
            if (overlap >= TRUNC_FALLBACK_MIN_OVERLAP && pinned) {
              appendFrom = overlap;
            } else {
              console.warn(
                `[store] 房间 ${roomId} 截断快照兜底对齐重叠不足（重叠 ${overlap} 条，` +
                  `带时间戳锚点=${pinned ? "有" : "无"}）：reset 后重新 seed`,
              );
            }
            break;
          }
        }
      }
    } else {
      // 位置对齐：只看 数量 / 头 hash / 尾 hash 三个锚点（不用 hash 集合：连发同文本"继续"会被误判已存在）
      const headOk = !!room.firstMsgHash && anchorOf(incoming[0]) === room.firstMsgHash;
      const tailOk = !!room.lastMsgHash && N > 0 && M >= N && anchorOf(incoming[N - 1]) === room.lastMsgHash;
      if (headOk && tailOk) appendFrom = N;
      else console.warn(`[store] 房间 ${roomId} 镜像换代：reset 后重新 seed（快照 ${M} 条，原存储 ${N} 条，headOk=${headOk} tailOk=${tailOk}）`);
    }

    if (appendFrom < 0) {
      if (truncated) console.warn(`[store] 房间 ${roomId} 截断快照无法对齐尾锚点：reset 后按截断快照 seed`);
      if (!this.reset(roomId)) {
        // 旧文件截断失败：绝不能把新世代追加进旧文件（重启后新旧分支混成一房）。
        console.error(`[store] 房间 ${roomId} reset 失败，已中止 seed`);
        return { seeded: 0, merged: 0, reset: false, resetFailed: true, baseSeq: 0, items: [] };
      }
      this._seedAll(room, incoming, truncated);
      return { seeded: incoming.length, merged: 0, reset: true, baseSeq: 0, items: [] };
    }
    return this._appendFrom(room, incoming, appendFrom);
  },

  _appendFrom(room, incoming, from) {
    if (!encMetaOf(room.metaExtra) && incoming.some((message) => isEnvelope(message))) this._markEncUnknown(room);
    const baseSeq = room.seq;
    const items = [];
    // 按位置追加，绝不做 hash 判重——同文本的连续消息是真实新增
    for (let messageIndex = from; messageIndex < incoming.length; messageIndex++) items.push(this._pushItem(room, incoming[messageIndex]).json);
    if (items.length) this._flush(room, { sync: true });
    return { seeded: 0, merged: items.length, reset: false, baseSeq, items };
  },

  /** 扩展 append 模式：base = 扩展问询时 relay 已有的 {count, hash}，messages = 本机在其后的消息。
   *  问询到上传之间可能又有实时 message_end 落进来（relay 多了 k 条）：这 k 条必然就是 messages 的前 k 条，
   *  用第 k 条对上 lastMsgHash 确认后跳过。锚点不符返回 ok:false（扩展改发全量） */
  appendMessages(roomId, base, messages) {
    const room = this._room(roomId, { create: true });
    if (!room) return { ok: false, reason: "bad_room" };
    // 换代时旧文件没截断成功：任何追加都会把新世代写进旧文件，必须让扩展改发全量
    // （全量走 seedOrMerge → 先重试 reset，失败则中止）。
    if (room.resetFailed) return { ok: false, reason: "reset_failed" };
    // 索引在飞：排队等落地后按真实锚点重放；此刻报 ok 且零合并，
    // 调用方不会因为假"锚点不符"误发全量快照请求（真锚点校验在重放时做）。
    if (this._journalIfIndexing(room, { op: "append", base, messages })) {
      return { ok: true, seeded: 0, merged: 0, reset: false, baseSeq: 0, items: [] };
    }
    const count = Number(base && base.count);
    const hash = base && base.hash ? String(base.hash) : null;
    const incoming = (Array.isArray(messages) ? messages : []).filter((message) => message && typeof message.role === "string" && message.role !== "system");
    const fail = () => ({ ok: false, reason: `锚点不符（relay ${room.msgCount}/${room.lastMsgHash}，扩展 ${count}/${hash}）` });
    if (!Number.isInteger(count) || count < 0 || count > room.msgCount) return fail();
    if (count === room.msgCount) {
      if (count > 0 && hash !== room.lastMsgHash) return fail();
      return { ok: true, ...this._appendFrom(room, incoming, 0) };
    }
    const landedSinceAsk = room.msgCount - count;
    if (incoming.length < landedSinceAsk) return fail();
    // 只核对最后一条会误伤同内容 custom：问询之后多落的 k 条必须整段都在上传的前 k 条里
    const tail = this._tailHashes(room, landedSinceAsk);
    if (tail.length !== landedSinceAsk) return fail();
    for (let tailIndex = 0; tailIndex < landedSinceAsk; tailIndex++) if (anchorOf(incoming[tailIndex]) !== tail[tailIndex]) return fail();
    return { ok: true, ...this._appendFrom(room, incoming, landedSinceAsk) };
  },

  /** Pending remote bookkeeping. Plaintext entries carry {seq, text, cid};
   *  enc entries carry {seq, enc:1, h, ct, cid} (ct is kept so checkpoint state
   *  can carry the envelope, per design section 4.1 pending rule). */
  _rememberRemote(room, entry) {
    const pendingRemote = { seq: entry.seq, cid: entry.cid || null };
    if (entry.h) {
      pendingRemote.enc = 1;
      pendingRemote.h = entry.h;
      if (entry.ct) pendingRemote.ct = entry.ct;
    } else {
      pendingRemote.text = entry.text || "";
    }
    room.pendingRemotes.push(pendingRemote);
    if (room.pendingRemotes.length > INDEX_REMOTE_WINDOW) room.pendingRemotes.shift();
  },

  /** 第 i 条待取代回显从回放摘掉，并写 drop 行（重启后仍然生效） */
  _dropRemote(room, pendingIndex) {
    const sequenceNumber = room.pendingRemotes[pendingIndex].seq;
    room.pendingRemotes.splice(pendingIndex, 1);
    if (room.superseded.has(sequenceNumber)) return true;
    room.superseded.add(sequenceNumber);
    this._trimSuperseded(room);
    this._writeLine(room, JSON.stringify({ k: "drop", seq: 0, ref: sequenceNumber }));
    return true;
  },

  /** pi 的 user 消息取代 remote 回显：同文本有多条时先进先出取最早一条（后发的还在排队） */
  _supersedeRemote(room, text) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => typeof pendingRemote.text === "string" && remoteEchoMatches(pendingRemote.text, text));
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  /** Enc rooms (live path): same FIFO supersede as _supersedeRemote, keyed on h. */
  _supersedeRemoteByH(room, contentHash) {
    const pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => pendingRemote.enc === 1 && pendingRemote.h === contentHash);
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  /**
   * 远程消息注入失败：把对应的 remote 回显从回放里摘掉（否则重订阅后失败的消息像发成功了一样）。
   * 带 cid 只认 cid（对不上就什么都不摘，不能误伤同文本的另一条）；没有 cid 的旧扩展退回按文本摘最近一条。
   */
  markRemoteFailed(roomId, text, cid, h) {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    if (this._journalIfIndexing(room, { op: "remoteFailed", text, cid, h })) return false;
    const id = cleanCid(cid);
    const cleanH = typeof h === "string" && HMAC_HEX_RE.test(h) ? h : null;
    let pendingIndex = -1;
    if (id) pendingIndex = room.pendingRemotes.findIndex((pendingRemote) => pendingRemote.cid === id);
    else if (cleanH) {
      for (pendingIndex = room.pendingRemotes.length - 1; pendingIndex >= 0; pendingIndex--) {
        if (room.pendingRemotes[pendingIndex].enc === 1 && room.pendingRemotes[pendingIndex].h === cleanH) break;
      }
    } else if (typeof text === "string") {
      for (pendingIndex = room.pendingRemotes.length - 1; pendingIndex >= 0; pendingIndex--) {
        if (typeof room.pendingRemotes[pendingIndex].text === "string" && remoteEchoMatches(room.pendingRemotes[pendingIndex].text, text)) break;
      }
    }
    return pendingIndex >= 0 ? this._dropRemote(room, pendingIndex) : false;
  },

  // ---------- 清理 / 淘汰 / 关机刷盘 ----------

  drop(roomId) {
    const room = this.rooms.get(roomId);
    if (room) {
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      this.rooms.delete(roomId);
    }
    this._dropPrewarmed(roomId);
    this._cancelIndexJob(roomId); // 在飞索引作废，别让它的落地把已删房间的状态记回 _prewarmed
    this._removeCheckpointPointer(roomId);
    // 整场对话删除：现役段 + 全部封存段 + 清单，一个不留（purge/保留清理的语义）。
    const dir = this._roomDir(roomId);
    const layout = this._layoutIn(roomId, dir);
    let removed = false;
    try { fs.unlinkSync(layout.active.file); removed = true; } catch {}
    for (const segment of layout.sealed) {
      try { fs.unlinkSync(segment.file); removed = true; } catch {}
    }
    try { fs.unlinkSync(this._manifestFile(roomId, dir)); removed = true; } catch {}
    this._roomDirs.delete(roomId);
    this._encProbeCache.delete(roomId);
    this._capProbeCache.delete(roomId);
    // 删除房文件的目录项也同步：掉电后不能把已 drop 的历史文件"复活"。
    if (removed) this._fsyncDir(dir);
  },

  /** 房文件（任一段/清单）是否还在盘上——purge 删完后用它验真（drop 吞异常，调用方要确认）。 */
  roomFileExists(roomId) {
    if (!safeRoomId(roomId)) return false;
    const layout = this._layoutIn(roomId, this._roomDir(roomId));
    return layout.exists || layout.hasMeta;
  },

  flushAll({ sync = true } = {}) {
    for (const room of this.rooms.values()) this._flush(room, { sync });
  },

  /** 内存淘汰：空闲超过 maxIdleMs 且 keep(id) 为假的房间刷盘后移出内存（文件保留，下次访问重建索引） */
  evictIdle(maxIdleMs, keep = () => false) {
    const cutoff = Date.now() - maxIdleMs;
    let evicted = 0;
    for (const [roomId, room] of this.rooms) {
      if (room.lastActivity > cutoff || keep(roomId)) continue;
      if (room._indexing) continue; // 索引在飞：占位房间的索引还没落地，淘汰会把在飞任务的家拆掉
      this._flush(room, { sync: true });
      if (room.buf.length) continue; // 落盘失败的房间不能淘汰（缓冲里是唯一副本）
      if (room.timer) { clearTimeout(room.timer); room.timer = null; }
      this.rooms.delete(roomId);
      evicted++;
    }
    return evicted;
  },

  // ---------- 快照与读取 ----------

  _deliverable(room, entry) {
    return entry.k === "msg" || (entry.k === "remote" && !room.superseded.has(entry.seq));
  },

  /** Snapshot enc header fields (design section 7): present only for enc rooms.
   *  snapshotBodyFrom renders them as the frame's enc/keyInfo header; the relay
   *  only ever forwards ackFp + the opaque rckWrap, never key material. */
  _snapEncFields(room) {
    const encMeta = room ? encMetaOf(room.metaExtra) : null;
    if (!encMeta) return null;
    return { enc: 1, keyInfo: { ackFp: encMeta.ackFp || null, rckWrap: encMeta.rckWrap || null } };
  },

  /**
   * 快照装配。返回 {rev, seq, truncated, delta, baseSeq, items}，items 是 old→new 的消息 JSON 串
   * （relay 直接拼进帧里，不再 parse/stringify）。
   *  - since = {rev, seq} 且 rev 一致、seq 有效 → 增量：只交付 seq 之后的记录（delta:true, baseSeq=since.seq）
   *  - 否则全量：热缓存 + 磁盘补齐；limit 条数、maxBytes 字节两道安全阀，触发即 truncated:true
   *  - 索引没装全（扫描失败/病态文件）→ 一律 truncated:true，不把半份历史当完整快照交付
   *  **永不抛错**：调用方（快照发布/重发兜底）拿到异常就发不出帧，订阅者会一直等首帧。
   *  真出 I/O 异常时退化为"带真实锚点 + truncated:true"的空快照，至少让 UI 明确收到不完整而不是干等。
   */
  snapshot(roomId, opts = {}) {
    try {
      return this._snapshot(roomId, opts);
    } catch (snapshotError) {
      console.error("[store] 快照装配失败（退回截断空快照，避免订阅者干等）:", roomId, snapshotError && snapshotError.message);
      const room = this.rooms.get(roomId);
      return {
        rev: room ? room.rev : null,
        seq: room ? room.seq : 0,
        truncated: true,
        delta: false,
        baseSeq: 0,
        items: [],
        ...(room ? this._snapEncFields(room) || {} : {}),
      };
    }
  },

  _snapshot(roomId, { limit = 10000, maxBytes = 24 * 1024 * 1024, since = null } = {}) {
    const room = this._room(roomId);
    if (!room) return null;
    this._flush(room);
    // 索引不完整时连增量都不能信（baseSeq 可能落在没扫到的区间），只能按全量路径交付并标 truncated。
    // 异步索引在飞同理（R-4）：占位房间还没有任何可信锚点，一律走全量路径并标 truncated，
    // 订阅方靠既有补发/重订阅在索引落地后收敛，绝不能把空占位当"已同步到 seq=0"。
    const indexPartial = !!(room._indexFailed || room.indexPartial);
    const indexing = !!room._indexing;
    const encFields = this._snapEncFields(room);
    const capFields = this._snapCapFields(room);
    if (!indexPartial && !indexing && since && since.rev === room.rev && Number.isInteger(since.seq) && since.seq >= 0 && since.seq <= room.seq) {
      const delta = this._collect(room, { after: since.seq, limit, maxBytes });
      if (!delta.truncated) return { rev: room.rev, seq: room.seq, truncated: false, delta: true, baseSeq: since.seq, items: delta.items, ...(encFields || {}), ...(capFields || {}) };
      // 增量本身超安全阀（离线太久）：退回全量，由全量路径给出 truncated 语义
    }
    const full = this._collect(room, { after: 0, limit, maxBytes });
    const truncated = full.truncated || room.headTruncated || indexPartial || indexing;
    if (full.truncated) {
      console.warn(`[store] 房间 ${room.id} 快照截断：交付 ${full.items.length} 条（触及 ${limit} 条 / ${Math.round(maxBytes / 1048576)}MB 安全阀）`);
    }
    return { rev: room.rev, seq: room.seq, truncated, delta: false, baseSeq: 0, items: full.items, ...(encFields || {}), ...(capFields || {}) };
  },

  /** Cap fields for snapshot results: sparse, present only when there is
   *  something to report (fileCapped / fileWarned latched, or records were
   *  dropped). snapshotBodyFrom serializes them next to truncated so the UI
   *  can tell "history stops being saved at the cap" apart from a generic
   *  truncated snapshot. */
  _snapCapFields(room) {
    if (!this.persist || this.maxRoomFileBytes <= 0) return null;
    const out = {};
    if (room.fileCapped) out.fileCapped = true;
    if (room.capWarned) out.fileWarned = true;
    if (room.dropped > 0) out.dropped = room.dropped;
    return Object.keys(out).length ? out : null;
  },

  /** 收集 seq > after 的可交付记录（old→new）；先热缓存，不够再磁盘尾扫描 */
  _collect(room, { after, limit, maxBytes }) {
    const picked = []; // new→old
    let bytes = 0;
    let truncated = false;
    // 缺口判定必须数 distinct seq：重复记录（旧的落盘重试 bug 等）能把条数凑满，
    // 缺一条 + 重一条照样报“完整”，UI 就不会把这段增量当成不完整。
    const covered = new Set();
    const cache = room.recent;
    let cacheIndex = cache.length - 1;
    for (; cacheIndex >= 0; cacheIndex--) {
      const cacheEntry = cache[cacheIndex];
      if (cacheEntry.seq <= after) break;
      covered.add(cacheEntry.seq);
      if (!this._deliverable(room, cacheEntry)) continue;
      if (picked.length >= limit || bytes + cacheEntry.json.length > maxBytes) { truncated = true; break; }
      picked.push(cacheEntry.json);
      bytes += cacheEntry.json.length + 1;
    }
    const needDisk = this.persist && !truncated && cacheIndex < 0 && (cache.length ? cache[0].seq : room.seq + 1) > after + 1;
    if (needDisk) {
      const before = cache.length ? cache[0].seq : Number.MAX_SAFE_INTEGER;
      const disk = this._scanBackSegs(room, before, Math.max(limit - picked.length, 0), Math.max(maxBytes - bytes, 0), after);
      for (const record of disk.records) {
        covered.add(record.seq);
        if (record.k === "remote" && room.superseded.has(record.seq)) continue;
        if (record.k !== "msg" && record.k !== "remote") continue;
        if (record.k === "msg" && record.m && record.m.role === "system") continue;
        const json = this._entryFromRecord(record, record._line).json;
        if (picked.length >= limit || bytes + json.length > maxBytes) { truncated = true; break; }
        picked.push(json);
        bytes += json.length + 1;
      }
      if (disk.hasMore || disk.more) truncated = true;
    }
    // 兜底：distinct seq 覆盖数少于 seq 区间长度 = 有缺口（落盘失败丢批次等），必须让 UI 看见
    if (!truncated && covered.size < room.seq - after) truncated = true;
    picked.reverse();
    return { items: picked, truncated };
  },

  /** 兼容旧接口：返回解析后的 messages（测试与调试用；relay 主路径用 snapshot()） */
  recent(roomId, limit = 10000) {
    const snapshot = this.snapshot(roomId, { limit });
    if (!snapshot) return { messages: [], truncated: false };
    return { messages: JSON.parse("[" + snapshot.items.join(",") + "]"), truncated: snapshot.truncated };
  },
};

module.exports = writeMethods;
