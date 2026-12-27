"use strict";

const { createHmac } = require("node:crypto");
const { Projects } = require("./projects");
const { check, exact, text, requestId, opaqueId, permits, digest, matches } = require("./access");

const { page, search } = require("./pages");
const { recordUsage } = require("./usage");
const { hasTeamCredential, historyStates, limits, prompt, reply, retrySource } = require("./protocol/models.mjs");
const { promptBytes: PROMPT_BYTES, responseBytes: RESPONSE_BYTES, contextBytes: CONTEXT_BYTES } = limits;
const MISSED_AFTER = 15 * 60_000;
const overdue = (due, now) => due != null && due < now - MISSED_AFTER;
const missedWhere = "due IS NOT NULL AND due<? AND state IN ('queued','approval')";

function sliceUtf8Start(str, maxBytes) {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function fitContextBody(body, maxBytes) {
  const marker = "\n...[truncated]";
  const markerBytes = Buffer.byteLength(marker);
  if (maxBytes <= markerBytes) return sliceUtf8Start(body, maxBytes);
  return sliceUtf8Start(body, maxBytes - markerBytes) + marker;
}

// The per-task random seed stays in SQLite. A reviewer must retrieve the
// complete prompt under their own current authority. Signing in again can
// recover the same confirmation and decision receipt after a lost response.
function reviewConfirmation(seed, actor, task, revision) {
  return createHmac("sha256", Buffer.from(seed, "hex"))
    .update(JSON.stringify([actor.id, actor.revision, task, revision]))
    .digest("hex").slice(0, 32);
}

function allowed(db, id, revision, project, right) {
  const grant = db.one(`SELECT g.bits FROM members m JOIN grants g ON g.member=m.id
    WHERE m.id=? AND m.revision=? AND m.active=1 AND m.key_hash IS NOT NULL AND g.project=?`, id, revision, project);
  return grant && permits(grant.bits, right);
}
function live(db, job) {
  const workspace = db.one(`SELECT p.approval FROM projects p JOIN threads t ON t.project=p.id
    WHERE p.id=? AND p.revision=? AND p.active=1 AND p.host_hash IS NOT NULL AND t.id=? AND t.deleted IS NULL`,
    job.project, job.project_rev, job.thread);
  if (!workspace || !allowed(db, job.member, job.member_rev, job.project, job.due ? "schedule" : "prompt")) return false;
  if (!workspace.approval) return true;
  return job.approver && job.approver !== job.member && allowed(db, job.approver, job.approver_rev, job.project, "approve");
}

// Many reviews can share an author or conversation. Check each eligible
// name and title once, then share the matching sequence numbers between
// the page and count. Intermediate rows contain no prompts or feedback.
function taskSearch(filter, section, query) {
  if (section === "reviews" && query.q) {
    const author = search(query, ["m.name"]), thread = search(query, ["t.title"]);
    const prefix = `WITH pending AS NOT MATERIALIZED (
        SELECT j.seq,j.member,j.thread FROM jobs j INDEXED BY approval_page WHERE ${filter.where}
      ), matching AS MATERIALIZED (
        SELECT seq FROM pending WHERE member IN (
          SELECT m.id FROM members m WHERE m.id IN (SELECT member FROM pending)${author.sql}
        ) OR thread IN (
          SELECT t.id FROM threads t WHERE t.id IN (SELECT thread FROM pending) AND t.deleted IS NULL${thread.sql}
        )
      ) `;
    return { prefix, where: "j.seq IN matching", args: [...filter.args, ...author.args, ...thread.args] };
  }
  const match = search(query, ["t.title"]);
  return { prefix: "", where: filter.where + match.sql, args: query.q ? [...filter.args, ...match.args] : filter.args };
}

class TeamStore extends Projects {
  history(actor, id, query = {}) {
    const { thread } = this.thread(actor, id);
    const { before, after, since } = query;
    const lower = Number(after ?? since ?? 0);
    const upper = Number(before ?? Number.MAX_SAFE_INTEGER);
    const forward = after !== undefined;
    // HTTP pages contain complete messages. A tail uses the newest part of
    // (since, +inf), while both navigation directions stay nearest the cursor.
    // Size at most one page and its lookahead using SQLite metadata.
    // Do not copy a large body into JS just to discover it cannot fit.
    const range = ` FROM messages WHERE thread=? AND seq>? AND seq<? ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`;
    const sizes = this.db.all("SELECT octet_length(body) AS bytes" + range, id, lower, upper, limits.page + 1);
    let count = 0, remaining = limits.historyBytes;
    for (const row of sizes) {
      if (count === limits.page || row.bytes > remaining) break;
      remaining -= row.bytes;
      count++;
    }
    const more = count < sizes.length;
    const items = count ? this.db.all("SELECT seq,role,author,body,created,job AS taskId,stop_reason AS stopReason" +
      range, id, lower, upper, count) : [];
    for (const row of items) if (row.stopReason == null) delete row.stopReason;
    if (!forward) items.reverse();
    const first = items[0], last = items.at(-1);
    const newer = forward ? more : before && last &&
      this.db.one("SELECT 1 FROM messages WHERE thread=? AND seq>? LIMIT 1", id, last.seq);
    const older = !forward ? more : first &&
      this.db.one("SELECT 1 FROM messages WHERE thread=? AND seq<? LIMIT 1", id, first.seq);
    const running = this.db.one("SELECT id FROM jobs WHERE thread=? AND state='running'", id);
    return {
      thread: { id, projectId: thread.project, title: thread.title }, items, running: running?.id ?? null,
      page: { next: older ? String(first.seq) : null, previous: newer ? String(last.seq) : null },
    };
  }

  submit(actor, threadId, body, outcome = {}) {
    exact(body, ["message","operationId","due","projectRevision","retryOf","replacePending"]);
    const due = body.due ?? null;
    check(due === null || (Number.isSafeInteger(due) && due > 0 && due <= 8640000000000000));
    requestId(body.operationId);
    check(prompt.is(body.message), "bad_message");
    check(!hasTeamCredential(body.message), "private_content");
    const retry = body.retryOf, replacement = body.replacePending;
    check(retry === undefined || retrySource.is(retry));
    check(replacement === undefined || (retry === undefined && retrySource.is(replacement)));
    const original = retry ?? replacement;
    // Leading indentation, Markdown line breaks and a final newline can
    // all change meaning. Validate nonblank text without rewriting it.
    const message = body.message;
    // An explicit revision is a new user intent. A transport retry of that
    // intent must retain the same source, content, schedule and operation ID.
    const intent = [threadId, message, due];
    if (replacement) intent.push("replacePending");
    if (original) intent.push(original.taskId, original.taskRevision);
    const fingerprint = digest(JSON.stringify(intent));
    return this.db.write(() => {
      const { project } = this.thread(actor, threadId, due ? "schedule" : "prompt");
      this.checkRevision(project, body.projectRevision);
      outcome.project = project.id;
      const prior = this.db.one(`SELECT id,state,revision,fingerprint,member_rev,project_rev FROM jobs
        WHERE member=? AND request=?`, actor.id, body.operationId);
      if (prior) {
        check(prior.fingerprint === fingerprint && prior.member_rev === actor.revision && prior.project_rev === project.revision, "conflict", 409);
        outcome.replayed = true;
        return { id: prior.id, state: prior.state, revision: prior.revision };
      }
      const now = Date.now();
      if (original) {
        const source = this.db.one(`SELECT state,revision,dispatched,due FROM jobs WHERE id=? AND thread=? AND project=? AND project_rev=?
          AND member=? AND member_rev=?`, original.taskId, threadId, project.id, project.revision, actor.id, actor.revision);
        check(source, "missing", 404);
        check(source.revision === original.taskRevision, "conflict", 409);
        if (replacement) {
          check((source.state === "queued" || source.state === "approval") && source.dispatched === null &&
            !overdue(source.due, now), "conflict", 409);
          check(source.due === null || permits(project.bits, "schedule"), "forbidden", 403);
        } else check(historyStates.includes(source.state), "conflict", 409);
      }
      check(!due || due > now, "past_due");
      if (replacement) {
        // Release exactly this author's existing slot inside the same write
        // transaction. A failed insert or audit restores the complete task.
        this.db.run("UPDATE jobs SET state='cancelled',prompt='',issue=NULL WHERE id=?", replacement.taskId);
        this.db.audit(actor.id, "cancel", replacement.taskId);
      }
      const count = this.db.one("SELECT count(*) AS n FROM jobs WHERE member=? AND state IN ('queued','approval','running')", actor.id);
      check(count.n < limits.active, "queue_full", 409);
      const state = project.approval ? "approval" : "queued";
      const id = opaqueId();
      // A truncated list item must not be sufficient to approve unseen text.
      // The marker is available only with the full, authorized prompt.
      const reviewId = project.approval && Buffer.byteLength(message) > limits.taskPreviewBytes ? opaqueId() : null;
      this.db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,due,created,state,review_id,updated)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, body.operationId, fingerprint, actor.id, actor.revision,
        project.id, project.revision, threadId, message, due, now, state, reviewId, now);
      if (retry) {
        this.db.run("UPDATE jobs SET state='dismissed',issue=NULL,prompt='',rejection_reason=NULL WHERE id=?", retry.taskId);
        this.db.audit(actor.id, "resubmit", retry.taskId);
      }
      this.db.audit(actor.id, due ? "schedule" : "queue", id);
      return { id, state, revision: 1 };
    });
  }

  taskFilter(actor, project, section) {
    const base = "j.project=? AND j.project_rev=?";
    const args = [project.id, project.revision, actor.id];
    if (section === "reviews") return { where: base + " AND j.member!=? AND j.state='approval'", args };
    const states = section === "active" ? "('queued','approval','running')" : "('interrupted','failed','rejected','missed')";
    return {
      where: base + " AND j.member=? AND j.member_rev=? AND j.state IN " + states,
      args: [...args, actor.revision],
    };
  }

  taskCount({ where, args }, index = "") {
    // Deleting a thread marks every job 'deleted' in the same transaction.
    return this.db.one(`SELECT count(*) AS n FROM jobs j${index} WHERE ${where}`, ...args).n;
  }

  // Status-only projection. The composer never needs the queued text.
  taskSummary(actor, projectId) {
    const project = this.project(actor, projectId);
    const { where, args } = this.taskFilter(actor, project, "active");
    const pending = this.db.all(`SELECT j.id,j.thread AS threadId,j.state,j.revision FROM jobs j WHERE ${where}
      ORDER BY (j.state='running') DESC,j.seq DESC`, ...args);
    const reviews = permits(project.bits, "approve") ? this.taskCount(this.taskFilter(actor, project, "reviews")) : 0;
    const history = this.taskCount(this.taskFilter(actor, project, "history"));
    return { projectId, pending, total: pending.length + reviews + history, reviews, history };
  }

  taskPage(actor, projectId, section, query = {}) {
    check(["active", "reviews", "history"].includes(section));
    const project = this.project(actor, projectId, section === "reviews" ? "approve" : "view");
    const filter = this.taskFilter(actor, project, section);
    const target = [projectId, project.revision, section];
    let index = "";
    if (query.state) {
      // State alone can make SQLite scan this member's matching jobs in
      // every project. Keep both the page and its count in the current grant.
      check(section !== "reviews");
      index = section === "active" ? " INDEXED BY active_page" : " INDEXED BY history_page";
      filter.where += " AND j.state=?";
      filter.args.push(query.state);
      target.push(query.state);
    }
    // Search only metadata already visible in this section. Keep prompts
    // and private rejection reasons out of both filtering and counting.
    const { prefix, args, where } = taskSearch(filter, section, query);
    // Keep jobs first in SQLite's join order and fetch author names only
    // for displayed rows. After ANALYZE, a small directory can otherwise
    // cause a sort of the whole history, including every prompt preview.
    const source = `FROM jobs j${index} CROSS JOIN threads t ON t.id=j.thread
      WHERE t.deleted IS NULL AND ${where}`;
    const result = page(this.db, actor, query, {
      kind: "tasks", target, args, source, prefix,
      fields: `j.seq,j.id,j.member AS memberId,j.thread AS threadId,j.state,j.revision,j.due,j.created,j.updated,j.issue,
        substr(j.prompt,1,${limits.taskPreviewBytes}) AS preview,length(CAST(j.prompt AS BLOB)) AS promptBytes,
        (SELECT name FROM members WHERE id=j.member) AS author,t.title,j.rejection_reason` +
        (prefix ? ",(SELECT count(*) FROM matching) AS matchTotal" : ""),
    });
    let total = result.items.length;
    if (query.before || query.after || result.page.next) {
      // A moved cursor can return no rows while earlier matches still exist.
      if (!query.q) total = this.taskCount(filter, index);
      else total = result.items[0]?.matchTotal ?? this.db.one(prefix + "SELECT count(*) AS n " + source, ...args).n;
    }
    return {
      ...result, projectId, total,
      items: result.items.map(({ rejection_reason, matchTotal, ...row }) => ({
        ...row, own: row.memberId === actor.id, preview: sliceUtf8Start(row.preview, limits.taskPreviewBytes),
        ...(section === "history" && row.state === "rejected" && rejection_reason ? { rejectionReason: rejection_reason } : {}),
      })),
    };
  }

  task(actor, id) {
    const row = this.db.one(`SELECT id,member,member_rev,project_rev,project AS projectId,thread AS threadId,
      state,revision,created,dispatched,due,updated,issue FROM jobs WHERE id=? AND state!='deleted'`, id);
    check(row, "missing", 404);
    const { project } = this.thread(actor, row.threadId);
    const author = row.member === actor.id && row.member_rev === actor.revision;
    const reviewer = row.state === "approval" && row.member !== actor.id && permits(project.bits, "approve");
    check(row.project_rev === project.revision && (author || reviewer), "missing", 404);
    return {
      id, projectId: row.projectId, threadId: row.threadId, state: row.state, revision: row.revision,
      created: row.created, dispatched: row.dispatched, due: row.due, updated: row.updated, issue: row.issue,
    };
  }

  taskPrompt(actor, taskId, revision) {
    const task = this.task(actor, taskId);
    check(task.revision === revision, "conflict", 409);
    const row = this.db.one("SELECT member,prompt,review_id,rejection_reason FROM jobs WHERE id=?", taskId);
    check(row.prompt, "missing", 404);
    return {
      taskId, revision, projectId: task.projectId, threadId: task.threadId, prompt: row.prompt,
      reviewId: row.member === actor.id || !row.review_id ? null : reviewConfirmation(row.review_id, actor, taskId, revision),
      ...(task.state === "rejected" && row.member === actor.id && row.rejection_reason ? { rejectionReason: row.rejection_reason } : {}),
    };
  }

  decide(actor, id, body, outcome = {}) {
    exact(body, ["action","operationId","taskRevision","projectRevision","reviewId","rejectionReason"]);
    requestId(body.operationId);
    const own = body.action === "cancel" || body.action === "dismiss";
    check(own || ["approve","reject"].includes(body.action));
    let rejection = null;
    if (body.rejectionReason !== undefined) {
      check(body.action === "reject");
      rejection = text(body.rejectionReason, limits.rejectionUnits);
    }
    // Only the requester may read the reason. Keep a digest for replay
    // checks after dismissal removes the plaintext.
    const fingerprint = rejection ? digest(rejection) : null;
    return this.db.write(() => {
      // Fresh decisions and lost-receipt retries need the revision and
      // review marker, never another copy of the prompt or feedback.
      const job = this.db.one(`SELECT member,member_rev,project,project_rev,thread,state,due,revision,review_id
        FROM jobs WHERE id=?`, id);
      check(job, "missing", 404);
      if (own) check(job.member === actor.id && job.member_rev === actor.revision, "missing", 404);
      const { project } = this.thread(actor, job.thread, own ? (job.due ? "schedule" : "prompt") : "approve");
      check(project.revision === job.project_rev, "missing", 404);
      if (!own) check(job.member !== actor.id, "self_approval", 403);
      // A lost reply may be retried after dispatch, another action or a
      // restart. Only replay the same decision under the same authority.
      this.checkRevision(project, body.projectRevision);
      const prior = this.db.one("SELECT * FROM decision_requests WHERE member=? AND request=?", actor.id, body.operationId);
      if (prior) {
        check(prior.job === id && prior.action === body.action && prior.member_rev === actor.revision &&
          prior.task_rev === body.taskRevision && prior.rejection_hash === fingerprint, "conflict", 409);
      } else {
        check(job.revision === body.taskRevision && (own || job.state === "approval"), "conflict", 409);
        // A late decision must not win the race with the periodic expiry
        // sweep. Running turns and committed receipts have no such deadline.
        if (job.state === "queued" || job.state === "approval") check(!overdue(job.due, Date.now()), "conflict", 409);
      }
      if (!own && job.review_id) {
        const marker = reviewConfirmation(job.review_id, actor, id, body.taskRevision);
        check(matches(body.reviewId, marker), "review_required", 409);
      } else check(body.reviewId === undefined);
      if (prior) {
        outcome.replayed = true;
        return { id, state: prior.state, revision: prior.task_rev + 1 };
      }
      let state;
      if (own) {
        if (body.action === "dismiss") {
          check(["interrupted","failed","rejected","missed"].includes(job.state), "conflict", 409);
          state = "dismissed";
        } else {
          check(["queued","approval","running"].includes(job.state), "conflict", 409);
          state = job.state === "running" ? "interrupted" : "cancelled";
        }
        this.db.run(`UPDATE jobs SET state=?,issue=?,rejection_reason=NULL,prompt=CASE WHEN ?='interrupted' THEN prompt ELSE '' END
          WHERE id=?`, state, state === "interrupted" ? "cancelled" : null, state, id);
      } else {
        state = body.action === "approve" ? "queued" : "rejected";
        check(live(this.db, { ...job, approver: actor.id, approver_rev: actor.revision }), "conflict", 409);
        this.db.run("UPDATE jobs SET state=?,approver=?,approver_rev=?,rejection_reason=? WHERE id=?",
          state, actor.id, actor.revision, rejection, id);
      }
      this.db.run(`INSERT INTO decision_requests(member,request,member_rev,job,action,state,task_rev,rejection_hash)
        VALUES(?,?,?,?,?,?,?,?)`, actor.id, body.operationId, actor.revision, id, body.action, state, job.revision, fingerprint);
      this.db.audit(actor.id, body.action, id);
      // Only a newly committed transition needs a notification. Keep its
      // original audience separate from the public receipt.
      outcome.changedJob = { project: job.project, thread: job.thread, state: job.state, member: job.member };
      return { id, state, revision: job.revision + 1 };
    });
  }

  reconcile() {
    return this.db.write(() => {
      // Include the partial index predicate so restarting an idle service
      // does not scan every completed job. Interrupt only dispatched work.
      this.db.run(`UPDATE jobs INDEXED BY active_page SET state='interrupted',issue='server_restart'
        WHERE state IN ('queued','approval','running') AND state='running'`);
      this.db.run("DELETE FROM logins");
      this.expire({ collectAffected: false });
    });
  }
  expire({ collectAffected = true } = {}) {
    // An idle tick needs one read and no write reservation. Check the same
    // three deadlines used below. The writer evaluates them again after
    // acquiring SQLite's lock, including during startup reconciliation.
    if (!this.db.db.isTransaction) {
      const now = Date.now();
      const due = this.db.one(`SELECT 1 FROM invitations WHERE expires<=?
        UNION ALL SELECT 1 FROM member_claims WHERE expires<=?
        UNION ALL SELECT 1 FROM jobs INDEXED BY due_jobs WHERE ${missedWhere}
        LIMIT 1`, now, now, now - MISSED_AFTER);
      if (!due) return { invitations: 0, missed: 0, affected: [] };
    }
    // The timer publishes one notification batch. If an audit write fails,
    // retry every transition together, including directory expirations.
    const apply = () => {
      const now = Date.now(), cutoff = now - MISSED_AFTER;
      const invitations = this.db.run("DELETE FROM invitations WHERE expires<=?", now).changes;
      this.db.run("DELETE FROM member_claims WHERE expires<=?", now);
      // Notify once per author and review state in each project. Keep task
      // IDs in SQLite, recording every target before changing its state.
      const source = `FROM jobs INDEXED BY due_jobs WHERE ${missedWhere}`;
      const missed = this.db.run(
        `INSERT INTO audit(created,action,target,version,request_id)
          SELECT ?,'missed',id,(SELECT version FROM team),? ${source} ORDER BY due,seq`,
        now, this.db.requestId ?? null, cutoff,
      ).changes;
      const affected = missed && collectAffected
        ? this.db.all("SELECT DISTINCT project,member,state " + source, cutoff) : [];
      if (missed) this.db.run(`UPDATE jobs SET state='missed' WHERE ${missedWhere}`, cutoff);
      return { invitations, missed, affected };
    };
    return this.db.db.isTransaction ? apply() : this.db.write(apply);
  }

  // Read the head of two ordered indexes. ORDER BY coalesce(due,created)
  // makes SQLite sort every ready task on every poll of an idle worker.
  candidate(host) {
    const immediate = this.db.one(`SELECT id,created AS ready,seq FROM jobs INDEXED BY immediate_queue
      WHERE project=? AND state='queued' AND due IS NULL ORDER BY created,seq LIMIT 1`, host.id);
    // An overdue job awaiting its expiry audit cannot block later work.
    const now = Date.now();
    const scheduled = this.db.one(`SELECT id,due AS ready,seq FROM jobs INDEXED BY job_queue
      WHERE project=? AND state='queued' AND due BETWEEN ? AND ? ORDER BY due,seq LIMIT 1`, host.id, now - MISSED_AFTER, now);
    if (!immediate) return scheduled;
    if (!scheduled) return immediate;
    return immediate.ready < scheduled.ready ||
      (immediate.ready === scheduled.ready && immediate.seq < scheduled.seq) ? immediate : scheduled;
  }

  // Called synchronously on the host's acknowledgement of an offer. The caller
  // forwards the payload in the same turn, without yielding between authorization
  // and handoff. Nothing identifying the conversation is in the offer.
  dispatch(host, jobId, outcome = {}) {
    return this.db.write(() => {
      if (!this.validHost(host)) return null;
      const job = this.db.one("SELECT * FROM jobs WHERE project=? AND id=? AND state='queued'", host.id, jobId);
      const now = Date.now();
      if (!job || (job.due && job.due > now)) return null;
      const expired = overdue(job.due, now);
      if (expired || !live(this.db, job)) {
        const state = expired ? "missed" : "blocked";
        this.db.run("UPDATE jobs SET state=? WHERE id=?", state, jobId);
        this.db.audit(null, state, jobId);
        outcome.changedJob = { project: job.project, member: job.member, state: job.state };
        return null;
      }
      // Pre-upgrade queues may already contain pasted credentials. Keep
      // such a request available for its author to edit or dismiss, and
      // never dispatch it or add it to the shared conversation.
      if (hasTeamCredential(job.prompt)) {
        this.db.run("UPDATE jobs SET state='failed' WHERE id=?", jobId);
        this.db.audit(null, "private_content", jobId);
        outcome.changedJob = { project: job.project, member: job.member, state: job.state };
        return null;
      }
      if (this.db.one("SELECT 1 FROM jobs WHERE project=? AND state='running'", host.id)) return null;
      const author = this.db.one("SELECT name FROM members WHERE id=?", job.member);
      const history = [];
      const answered = new Set();
      let size = 0;
      // A dispatched prompt remains visible in the shared transcript even
      // after cancellation or revocation. Never send that instruction to Pi
      // a second time as context unless its reply was actually committed.
      // Keep unanswered rows in the window, but leave their text in SQLite.
      // The unique (job, role) index answers this without reading a reply.
      // Still require an eligible, credential-free reply in this thread.
      for (const row of this.db.iterate(`SELECT m.job,m.role,
          CASE WHEN m.role='assistant' OR EXISTS (
            SELECT 1 FROM messages r WHERE r.job=m.job AND r.role='assistant'
          ) THEN m.body END AS body
        FROM messages m WHERE m.thread=? ORDER BY m.seq DESC LIMIT 24`, job.thread)) {
        if (row.body === null || hasTeamCredential(row.body)) continue;
        if (row.role === "assistant") answered.add(row.job);
        else if (!answered.has(row.job)) continue;
        const rowBytes = Buffer.byteLength(row.body);
        if (size + rowBytes > CONTEXT_BYTES) {
          if (history.length === 0) {
            history.push({ role: row.role, body: fitContextBody(row.body, CONTEXT_BYTES) });
          }
          break;
        }
        size += rowBytes;
        history.push({ role: row.role, body: row.body });
      }
      this.db.run("UPDATE jobs SET state='running',dispatched=? WHERE id=?", now, jobId);
      this.db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'user',?,?,?)",
        job.thread, jobId, author.name, job.prompt, now);
      this.db.run("UPDATE threads SET updated=? WHERE id=?", now, job.thread);
      this.db.audit(job.member, "dispatch", jobId);
      outcome.member = job.member;
      return { taskId: job.id, threadId: job.thread, message: job.prompt, projectRevision: host.revision, history: history.reverse() };
    });
  }
  running(host, id) {
    const job = this.db.one(`SELECT id,member,member_rev,approver,approver_rev,project,project_rev,thread,due
      FROM jobs WHERE id=? AND project=? AND state='running'`, id, host.id);
    return job && this.validHost(host) && live(this.db, job) ? job : null;
  }

  finish(host, id, { state, text: response, stopReason, issue, usage }) {
    check(["done","failed","interrupted"].includes(state));
    check(stopReason === undefined || (state === "done" && stopReason === "length"));
    return this.db.write(() => {
      const job = this.running(host, id);
      if (!job) return false;
      const now = Date.now();
      if (state === "done") {
        check(reply.is(response) && response.trim(), "bad_message");
        check(!hasTeamCredential(response), "private_content");
        this.db.run("INSERT INTO messages(thread,job,role,author,body,created,stop_reason) VALUES(?,?,'assistant','Pi',?,?,?)",
          job.thread, id, response, now, stopReason ?? null);
        this.db.run("UPDATE threads SET updated=? WHERE id=?", now, job.thread);
        recordUsage(this.db, job, now, usage);
      }
      const reason = state === "done" ? null : issue ?? (state === "failed" ? "worker_failed" : "worker_interrupted");
      this.db.run("UPDATE jobs SET state=?,issue=?,prompt=CASE WHEN ?='done' THEN '' ELSE prompt END WHERE id=?", state, reason, state, id);
      this.db.audit(null, state, id);
      return true;
    });
  }
}

module.exports = { TeamStore, RESPONSE_BYTES, PROMPT_BYTES, CONTEXT_BYTES, fitContextBody };
