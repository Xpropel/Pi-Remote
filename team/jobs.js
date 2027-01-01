"use strict";

const { createHmac } = require("node:crypto");
const { Projects } = require("./projects");
const { check, exact, text, requestId, opaqueId, permits, digest, matches } = require("./access");

const { page, pageQuery, search } = require("./pages");
const { recordUsage } = require("./usage");
const {
  activeStates, hasTeamCredential, historyStates, limits, prompt, reply, retrySource, taskState, taskStatus, taskIssue,
} = require("./protocol/models.mjs");
const { integer, label, optionalInteger, optionalLabel, flag } = require("./rows");

/**
 * @typedef {import("./request.mjs").Actor} Actor
 * @typedef {import("./request.mjs").Host} Host
 * @typedef {import("./request.mjs").Effects} Effects
 * @typedef {ReturnType<typeof import("./database").openTeam>} Database
 * @typedef {import("./rows").Row} Row
 * @typedef {import("./protocol/models.mjs").TaskSection} TaskSection
 * @typedef {import("./protocol/contract.mjs").Result<"submitTask">} Receipt
 * @typedef {import("./protocol/contract.mjs").Result<"messages">["items"][number]} Message
 * @typedef {import("./protocol/contract.mjs").Query<"active" | "history">} TaskFilter
 * @typedef {{section: TaskSection, where: string, args: (string | number)[]}} Criteria
 * @typedef {{state: "done" | "failed" | "interrupted", text?: string, stopReason?: "length",
 *   issue?: NonNullable<import("./protocol/models.mjs").TaskItem["issue"]>, usage?: import("./usage").Metering}} Completion
 * @typedef {{changedJob?: import("./request.mjs").JobChange, member?: string}} Dispatch
 */
const { promptBytes: PROMPT_BYTES, responseBytes: RESPONSE_BYTES, contextBytes: CONTEXT_BYTES } = limits;
const MISSED_AFTER = 15 * 60_000;
/** @param {number | null} due @param {number} now */
const overdue = (due, now) => due != null && due < now - MISSED_AFTER;
const missedWhere = "due IS NOT NULL AND due<? AND state IN ('queued','approval')";

/** @param {string} str @param {number} maxBytes */
function sliceUtf8Start(str, maxBytes) {
  if (maxBytes <= 0) return "";
  if (str.length * 3 <= maxBytes || (str.length <= maxBytes && Buffer.byteLength(str) <= maxBytes)) return str;
  // Buffer.write never writes part of a UTF-8 character. A short prefix
  // should not require a buffer the size of the entire model response.
  const buf = Buffer.allocUnsafe(maxBytes);
  const end = buf.write(str, 0, maxBytes, "utf8");
  return buf.toString("utf8", 0, end);
}

/** @param {string} body @param {number} maxBytes */
function fitContextBody(body, maxBytes) {
  const marker = "\n...[truncated]";
  const markerBytes = Buffer.byteLength(marker);
  if (maxBytes <= markerBytes) return sliceUtf8Start(body, maxBytes);
  return sliceUtf8Start(body, maxBytes - markerBytes) + marker;
}

// The per-task random seed stays in SQLite. A reviewer must retrieve the
// complete prompt under their own current authority. Signing in again can
// recover the same confirmation and decision receipt after a lost response.
/** @param {string} seed @param {Actor} actor @param {string} task @param {number} revision */
function reviewConfirmation(seed, actor, task, revision) {
  return createHmac("sha256", Buffer.from(seed, "hex"))
    .update(JSON.stringify([actor.id, actor.revision, task, revision]))
    .digest("hex").slice(0, 32);
}

/**
 * @param {Database} db
 * @param {string} id
 * @param {number} revision
 * @param {string} project
 * @param {import("./protocol/models.mjs").Right} right
 */
function allowed(db, id, revision, project, right) {
  const grant = db.one(`SELECT g.bits FROM members m JOIN grants g ON g.member=m.id
    WHERE m.id=? AND m.revision=? AND m.active=1 AND m.key_hash IS NOT NULL AND g.project=?`, id, revision, project);
  return !!grant && permits(integer(grant.bits), right);
}
/** @param {Row} row */
function jobIdentity(row) {
  return {
    project: label(row.project), project_rev: integer(row.project_rev), member: label(row.member), member_rev: integer(row.member_rev),
    thread: label(row.thread), due: optionalInteger(row.due),
  };
}

/** @param {Row} row */
function dispatchIdentity(row) {
  return { ...jobIdentity(row), approver: optionalLabel(row.approver), approver_rev: optionalInteger(row.approver_rev) };
}

/** @param {Database} db @param {ReturnType<typeof dispatchIdentity>} job */
function live(db, job) {
  const workspace = db.one(`SELECT p.approval FROM projects p JOIN threads t ON t.project=p.id
    WHERE p.id=? AND p.revision=? AND p.active=1 AND p.host_hash IS NOT NULL AND t.id=? AND t.deleted IS NULL`,
    job.project, job.project_rev, job.thread);
  if (!workspace || !allowed(db, job.member, job.member_rev, job.project, job.due ? "schedule" : "prompt")) return false;
  if (!flag(workspace.approval)) return true;
  return job.approver !== null && job.approver_rev !== null && job.approver !== job.member &&
    allowed(db, job.approver, job.approver_rev, job.project, "approve");
}

// A cursor can make SQLite prefer member_queue and sort all remaining
// previews. Keep the scan in sequence order within the current grant.
const taskTables = {
  active: "jobs j INDEXED BY active_page",
  history: "jobs j INDEXED BY history_page",
  reviews: "jobs j INDEXED BY approval_page",
};
const taskFields = `j.seq,j.id,j.member AS memberId,j.thread AS threadId,j.state,j.revision,j.due,j.created,j.updated,j.issue,
  substr(j.prompt,1,${limits.taskPreviewBytes}) AS preview,octet_length(j.prompt) AS promptBytes,
  (SELECT name FROM members WHERE id=j.member) AS author,t.title,j.rejection_reason`;
// Keep ordered jobs first to avoid sorting every prompt preview. If
// ANALYZE saw just one thread, SQLite can scan the growing directory for
// each job. Hint the ID lookups here and in the shared title filter.
/** @param {string} table @param {string} where */
const taskSource = (table, where) => `FROM ${table} CROSS JOIN threads t ON unlikely(t.id=j.thread)
  WHERE t.deleted IS NULL AND ${where}`;

// Keep native title searches on the ordered index. For review authors
// and Unicode case folding, share the matching IDs so each eligible
// label crosses the SQLite/JS boundary at most once per request.
/** @param {Criteria} filter @param {TaskFilter} query */
function taskMatches(filter, query) {
  const table = taskTables[filter.section];
  const title = search(query, ["t.title"]);
  const reviews = filter.section === "reviews";
  if (!reviews && !title.usesTeamLower) {
    return {
      sql: `matching AS NOT MATERIALIZED (SELECT j.seq ${taskSource(table, filter.where)}${title.sql})`,
      args: [...filter.args, ...title.args],
    };
  }
  const author = reviews ? search(query, ["m.name"]) : { sql: "", args: [] };
  const authors = reviews ? `authors AS MATERIALIZED (
      SELECT m.id FROM members m WHERE m.id IN (SELECT member FROM eligible)${author.sql}
    ), ` : "";
  const sql = `eligible AS NOT MATERIALIZED (
      SELECT j.seq,j.thread${reviews ? ",j.member" : ""} FROM ${table} WHERE ${filter.where}
    ), ${authors}titles AS MATERIALIZED (
      SELECT t.id FROM threads t WHERE unlikely(t.id IN (SELECT thread FROM eligible)) AND t.deleted IS NULL${title.sql}
    ), matching AS NOT MATERIALIZED (
      SELECT seq FROM eligible WHERE ${reviews ? "member IN authors OR " : ""}thread IN titles
    )`;
  return { sql, args: [...filter.args, ...author.args, ...title.args] };
}

/**
 * @param {Database} db
 * @param {Actor} actor
 * @param {TaskFilter} query
 * @param {(string | number)[]} target
 * @param {Criteria} filter
 */
function searchTasks(db, actor, query, target, filter) {
  const matches = taskMatches(filter, query);
  const { sql, bindings, cursor } = pageQuery(actor, query, {
    kind: "tasks", target, fields: "j.seq", args: matches.args,
    source: "FROM matching j WHERE (SELECT total FROM bounds)>0",
  });
  // Select one page of job IDs before reading any prompts or feedback.
  // Keep the aggregate row even if a decision emptied the requested page.
  // Repeat the scope so the preview lookup can use the same partial
  // index. With early statistics a bare seq IN can scan every project.
  const source = taskSource(taskTables[filter.section], `j.seq IN (${sql}) AND ${filter.where}`);
  const rows = db.all(`WITH ${matches.sql}, bounds AS MATERIALIZED (
      SELECT count(*) AS total,min(seq) AS oldest,max(seq) AS newest FROM matching
    )
    SELECT * FROM bounds LEFT JOIN (SELECT ${taskFields} ${source}) ON TRUE ORDER BY seq DESC`,
    ...bindings, limits.page, ...filter.args);
  const bounds = rows[0];
  const total = integer(bounds?.total);
  if (bounds.seq === null) rows.pop();
  const first = rows[0], last = rows.at(-1);
  return { items: rows, total, page: {
    previous: first && integer(first.seq) < integer(bounds.newest) ? cursor(first) : null,
    next: last && integer(last.seq) > integer(bounds.oldest) ? cursor(last) : null,
  } };
}

/** @param {Row} row @returns {Message} */
function messageRow(row) {
  const { role, stopReason } = row;
  check(role === "assistant" || role === "user", "unavailable", 503);
  check(stopReason === null || stopReason === "length", "unavailable", 503);
  return {
    seq: integer(row.seq), role, author: label(row.author), body: label(row.body),
    created: integer(row.created), taskId: label(row.taskId),
    ...(stopReason ? { stopReason } : {}),
  };
}

/**
 * Select the fields returned by a task list explicitly. A count or
 * private feedback column in the SQL projection never passes through.
 * @param {Row} row
 * @param {string} member
 * @param {TaskSection} section
 * @returns {import("./protocol/models.mjs").TaskItem}
 */
function listedTask(row, member, section) {
  const { state, issue } = row;
  check(listedState(state) && taskIssue.is(issue), "unavailable", 503);
  const memberId = label(row.memberId);
  return {
    seq: integer(row.seq), id: label(row.id), memberId, threadId: label(row.threadId), state,
    revision: integer(row.revision), due: optionalInteger(row.due), created: integer(row.created),
    updated: optionalInteger(row.updated), issue, preview: sliceUtf8Start(label(row.preview), limits.taskPreviewBytes),
    promptBytes: integer(row.promptBytes), author: label(row.author), title: label(row.title), own: memberId === member,
    ...(section === "history" && memberId === member && state === "rejected" && row.rejection_reason
      ? { rejectionReason: label(row.rejection_reason) } : {}),
  };
}

/** @type {ReadonlySet<string>} */
const listed = new Set([...activeStates, ...historyStates]);
/** @param {unknown} value @returns {value is import("./protocol/models.mjs").TaskItem["state"]} */
function listedState(value) {
  return typeof value === "string" && listed.has(value);
}

/** @param {unknown} value */
function stateOf(value) {
  check(taskState.is(value), "unavailable", 503);
  return value;
}

class TeamStore extends Projects {
  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Query<"messages">} [query]
   */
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
    // When ANALYZE sees one busy thread, opening an empty thread can
    // otherwise scan every message. Keep both reads on the thread index.
    const range = ` FROM messages INDEXED BY thread_messages
      WHERE thread=? AND seq>? AND seq<? ORDER BY seq ${forward ? "ASC" : "DESC"} LIMIT ?`;
    const sizes = this.db.all("SELECT octet_length(body) AS bytes" + range, id, lower, upper, limits.page + 1);
    let count = 0, remaining = limits.historyBytes;
    for (const row of sizes) {
      const bytes = integer(row.bytes);
      check(bytes > 0 && bytes <= RESPONSE_BYTES, "unavailable", 503);
      if (count === limits.page || bytes > remaining) break;
      remaining -= bytes;
      count++;
    }
    const more = count < sizes.length;
    const items = count ? this.db.all("SELECT seq,role,author,body,created,job AS taskId,stop_reason AS stopReason" +
      range, id, lower, upper, count).map(messageRow) : [];
    if (!forward) items.reverse();
    const first = items[0], last = items.at(-1);
    const newer = forward ? more : before && last &&
      this.db.one("SELECT 1 FROM messages WHERE thread=? AND seq>? LIMIT 1", id, last.seq);
    const older = !forward ? more : first &&
      this.db.one("SELECT 1 FROM messages WHERE thread=? AND seq<? LIMIT 1", id, first.seq);
    // The same statistics can trigger a scan of every completed job
    // just to check the running task on an unchanged tail.
    const running = this.db.one("SELECT id FROM jobs INDEXED BY thread_queue WHERE thread=? AND state='running'", id);
    return {
      thread: { id, projectId: thread.project, title: thread.title }, items, running: running ? label(running.id) : null,
      page: { next: older && first ? String(first.seq) : null, previous: newer && last ? String(last.seq) : null },
    };
  }

  /**
   * @param {Actor} actor
   * @param {string} threadId
   * @param {import("./protocol/contract.mjs").Body<"submitTask">} body
   * @param {Effects} [outcome]
   */
  submit(actor, threadId, body, outcome = {}) {
    exact(body, ["message","operationId","due","projectRevision","retryOf","replacePending"]);
    const due = body.due ?? null;
    check(due === null || (Number.isSafeInteger(due) && due > 0 && due <= 8640000000000000));
    requestId(body.operationId);
    check(prompt.is(body.message), "bad_message");
    check(!hasTeamCredential(body.message), "private_content");
    const retry = "retryOf" in body ? body.retryOf : undefined;
    const replacement = "replacePending" in body ? body.replacePending : undefined;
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
        return { id: label(prior.id), state: stateOf(prior.state), revision: integer(prior.revision) };
      }
      const now = Date.now();
      if (original) {
        const source = this.db.one(`SELECT state,revision,dispatched,due FROM jobs WHERE id=? AND thread=? AND project=? AND project_rev=?
          AND member=? AND member_rev=?`, original.taskId, threadId, project.id, project.revision, actor.id, actor.revision);
        check(source, "missing", 404);
        check(source.revision === original.taskRevision, "conflict", 409);
        if (replacement) {
          check((source.state === "queued" || source.state === "approval") && source.dispatched === null &&
            !overdue(optionalInteger(source.due), now), "conflict", 409);
          check(source.due === null || permits(project.bits, "schedule"), "forbidden", 403);
        } else check(historyStates.some(state => state === source.state), "conflict", 409);
      }
      check(!due || due > now, "past_due");
      if (replacement) {
        // Release exactly this author's existing slot inside the same write
        // transaction. A failed insert or audit restores the complete task.
        this.db.run("UPDATE jobs SET state='cancelled',prompt='',issue=NULL WHERE id=?", replacement.taskId);
        this.db.audit(actor.id, "cancel", replacement.taskId);
      }
      const count = this.db.one("SELECT count(*) AS n FROM jobs WHERE member=? AND state IN ('queued','approval','running')", actor.id);
      check(integer(count?.n) < limits.active, "queue_full", 409);
      /** @type {Receipt["state"]} */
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

  /** @param {Actor} actor @param {Pick<Host, "id" | "revision">} project @param {TaskSection} section */
  taskFilter(actor, project, section) {
    const base = "j.project=? AND j.project_rev=?";
    const args = [project.id, project.revision, actor.id];
    if (section === "reviews") return { section, where: base + " AND j.member!=? AND j.state='approval'", args };
    const states = section === "active" ? "('queued','approval','running')" : "('interrupted','failed','rejected','missed')";
    return {
      section, where: base + " AND j.member=? AND j.member_rev=? AND j.state IN " + states,
      args: [...args, actor.revision],
    };
  }

  /** @param {Criteria} filter */
  taskCount({ section, where, args }) {
    // Deleting a thread marks every job 'deleted' in the same transaction.
    const table = section === "reviews" ? "jobs j INDEXED BY approval_counts" : taskTables[section];
    return integer(this.db.one(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, ...args)?.n);
  }

  // Status-only projection. The composer never needs the queued text.
  /** @param {Actor} actor @param {string} projectId */
  taskSummary(actor, projectId) {
    const project = this.project(actor, projectId);
    const { where, args } = this.taskFilter(actor, project, "active");
    const pending = this.db.all(`SELECT j.id,j.thread AS threadId,j.state,j.revision FROM ${taskTables.active} WHERE ${where}
      ORDER BY (j.state='running') DESC,j.seq DESC`, ...args);
    check(pending.every(taskStatus.is), "unavailable", 503);
    const reviews = permits(project.bits, "approve") ? this.taskCount(this.taskFilter(actor, project, "reviews")) : 0;
    const history = this.taskCount(this.taskFilter(actor, project, "history"));
    return { projectId, pending, total: pending.length + reviews + history, reviews, history };
  }

  /**
   * @param {Actor} actor
   * @param {string} projectId
   * @param {TaskSection} section
   * @param {TaskFilter} [query]
   */
  taskPage(actor, projectId, section, query = {}) {
    check(["active", "reviews", "history"].includes(section));
    const project = this.project(actor, projectId, section === "reviews" ? "approve" : "view");
    const filter = this.taskFilter(actor, project, section);
    const target = [projectId, project.revision, section];
    if (query.state) {
      check(section !== "reviews");
      filter.where += " AND j.state=?";
      filter.args.push(query.state);
      target.push(query.state);
    }
    let result, total;
    if (query.q) {
      result = searchTasks(this.db, actor, query, target, filter);
      total = result.total;
    } else {
      result = page(this.db, actor, query, {
        kind: "tasks", target, fields: taskFields, source: taskSource(taskTables[section], filter.where), args: filter.args,
      });
      total = query.before || query.after || result.page.next ? this.taskCount(filter) : result.items.length;
    }
    const items = result.items.map(row => listedTask(row, actor.id, section));
    return { page: result.page, projectId, total, items };
  }

  /** @param {Actor} actor @param {string} id */
  task(actor, id) {
    const row = this.db.one(`SELECT id,member,member_rev,project_rev,project AS projectId,thread AS threadId,
      state,revision,created,dispatched,due,updated,issue FROM jobs WHERE id=? AND state!='deleted'`, id);
    check(row, "missing", 404);
    const threadId = label(row.threadId);
    const { project } = this.thread(actor, threadId);
    const author = row.member === actor.id && row.member_rev === actor.revision;
    const reviewer = row.state === "approval" && row.member !== actor.id && permits(project.bits, "approve");
    check(row.projectId === project.id && row.project_rev === project.revision && (author || reviewer), "missing", 404);
    check(taskIssue.is(row.issue), "unavailable", 503);
    return {
      id, projectId: project.id, threadId, state: stateOf(row.state), revision: integer(row.revision),
      created: integer(row.created), dispatched: optionalInteger(row.dispatched), due: optionalInteger(row.due),
      updated: optionalInteger(row.updated), issue: row.issue,
    };
  }

  /** @param {Actor} actor @param {string} taskId @param {number} revision */
  taskPrompt(actor, taskId, revision) {
    const task = this.task(actor, taskId);
    check(task.revision === revision, "conflict", 409);
    const row = this.db.one("SELECT member,prompt,review_id,rejection_reason FROM jobs WHERE id=?", taskId);
    check(row && row.prompt, "missing", 404);
    return {
      taskId, revision, projectId: task.projectId, threadId: task.threadId, prompt: label(row.prompt),
      reviewId: row.member === actor.id || !row.review_id ? null : reviewConfirmation(label(row.review_id), actor, taskId, revision),
      ...(task.state === "rejected" && row.member === actor.id && row.rejection_reason ? { rejectionReason: label(row.rejection_reason) } : {}),
    };
  }

  /**
   * @param {Actor} actor
   * @param {string} id
   * @param {import("./protocol/contract.mjs").Body<"decideTask">} body
   * @param {Effects} [outcome]
   */
  decide(actor, id, body, outcome = {}) {
    exact(body, ["action","operationId","taskRevision","projectRevision","reviewId","rejectionReason"]);
    requestId(body.operationId);
    const own = body.action === "cancel" || body.action === "dismiss";
    check(own || ["approve","reject"].includes(body.action));
    let rejection = null;
    if ("rejectionReason" in body && body.rejectionReason !== undefined) {
      check(body.action === "reject");
      rejection = text(body.rejectionReason, limits.rejectionUnits);
    }
    // Only the requester may read the reason. Keep a digest for replay
    // checks after dismissal removes the plaintext.
    const fingerprint = rejection ? digest(rejection) : null;
    return this.db.write(() => {
      // Fresh decisions and lost-receipt retries need the revision and
      // review marker, never another copy of the prompt or feedback.
      const row = this.db.one(`SELECT member,member_rev,project,project_rev,thread,state,due,revision,review_id
        FROM jobs WHERE id=?`, id);
      check(row, "missing", 404);
      const job = { ...jobIdentity(row), state: label(row.state), revision: integer(row.revision), review_id: optionalLabel(row.review_id) };
      if (own) check(job.member === actor.id && job.member_rev === actor.revision, "missing", 404);
      const { project } = this.thread(actor, job.thread, own ? (job.due ? "schedule" : "prompt") : "approve");
      check(project.id === job.project && project.revision === job.project_rev, "missing", 404);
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
      const reviewId = "reviewId" in body ? body.reviewId : undefined;
      if (!own && job.review_id) {
        const marker = reviewConfirmation(job.review_id, actor, id, body.taskRevision);
        check(matches(reviewId, marker), "review_required", 409);
      } else check(reviewId === undefined);
      if (prior) {
        outcome.replayed = true;
        return { id, state: stateOf(prior.state), revision: integer(prior.task_rev) + 1 };
      }
      /** @type {Receipt["state"]} */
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
      // If restart maintenance fails, the previous service must still be
      // able to open the original schema and retry the same work.
      this.db.migrateSchema();
      // Include the partial index predicate so restarting an idle service
      // does not scan every completed job. Interrupt only dispatched work.
      this.db.run(`UPDATE jobs INDEXED BY active_page SET state='interrupted',issue='server_restart'
        WHERE state IN ('queued','approval','running') AND state='running'`);
      this.db.run("DELETE FROM logins");
      this.expire({ collectAffected: false });
    });
  }
  /** @param {{collectAffected?: boolean}} [options] */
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
        ? this.db.all("SELECT DISTINCT project,member,state " + source, cutoff)
          .map(row => ({ project: label(row.project), member: label(row.member), state: label(row.state) })) : [];
      // Early ANALYZE statistics can otherwise select a full history scan
      // under the write lock even when just one scheduled task expired.
      if (missed) this.db.run(`UPDATE jobs INDEXED BY due_jobs SET state='missed' WHERE ${missedWhere}`, cutoff);
      return { invitations, missed, affected };
    };
    return this.db.db.isTransaction ? apply() : this.db.write(apply);
  }

  // Merge two index-ordered queues in one read. The same sequence key
  // breaks ties across immediate and scheduled tasks. Leave overdue work
  // to expiry even if its last audit attempt rolled back.
  /** @param {Host} host */
  candidate(host) {
    const now = Date.now();
    const row = this.db.one(`SELECT id,created AS ready,seq FROM jobs INDEXED BY immediate_queue
      WHERE project=? AND state='queued' AND due IS NULL
      UNION ALL
      SELECT id,due AS ready,seq FROM jobs INDEXED BY job_queue
      WHERE project=? AND state='queued' AND due BETWEEN ? AND ?
      ORDER BY ready,seq LIMIT 1`, host.id, host.id, now - MISSED_AFTER, now);
    if (row) return { id: label(row.id), seq: integer(row.seq), ready: integer(row.ready) };
  }

  // Called synchronously on the host's acknowledgement of an offer. The caller
  // forwards the payload in the same turn, without yielding between authorization
  // and handoff. Nothing identifying the conversation is in the offer.
  /** @param {Host} host @param {string} jobId @param {Dispatch} [outcome] */
  dispatch(host, jobId, outcome = {}) {
    return this.db.write(() => {
      if (!this.validHost(host)) return null;
      const queued = this.db.one(`SELECT member,member_rev,approver,approver_rev,project,project_rev,thread,due,prompt
        FROM jobs WHERE project=? AND id=? AND state='queued'`, host.id, jobId);
      if (!queued) return null;
      const job = dispatchIdentity(queued);
      const now = Date.now();
      if (job.due !== null && job.due > now) return null;
      const expired = overdue(job.due, now);
      if (expired || !live(this.db, job)) {
        const state = expired ? "missed" : "blocked";
        this.db.run("UPDATE jobs SET state=? WHERE id=?", state, jobId);
        this.db.audit(null, state, jobId);
        outcome.changedJob = { project: job.project, member: job.member, state: "queued" };
        return null;
      }
      // Pre-upgrade queues may already contain pasted credentials. Keep
      // such a request available for its author to edit or dismiss, and
      // never dispatch it or add it to the shared conversation.
      const message = label(queued.prompt);
      if (hasTeamCredential(message)) {
        this.db.run("UPDATE jobs SET state='failed' WHERE id=?", jobId);
        this.db.audit(null, "private_content", jobId);
        outcome.changedJob = { project: job.project, member: job.member, state: "queued" };
        return null;
      }
      if (this.db.one("SELECT 1 FROM jobs WHERE project=? AND state='running'", host.id)) return null;
      const author = this.db.one("SELECT name FROM members WHERE id=?", job.member);
      /** @type {import("./pi-turn").Run["history"]} */
      const history = [];
      /** @type {Set<string>} */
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
        if (row.body === null) continue;
        const body = label(row.body), task = label(row.job);
        if (hasTeamCredential(body)) continue;
        const { role } = row;
        if (role === "assistant") answered.add(task);
        else if (role !== "user" || !answered.has(task)) continue;
        const rowBytes = Buffer.byteLength(body);
        if (size + rowBytes > CONTEXT_BYTES) {
          if (!history.length) history.push({ role, body: fitContextBody(body, CONTEXT_BYTES) });
          break;
        }
        size += rowBytes;
        history.push({ role, body });
      }
      this.db.run("UPDATE jobs SET state='running',dispatched=? WHERE id=?", now, jobId);
      this.db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'user',?,?,?)",
        job.thread, jobId, label(author?.name), message, now);
      this.db.run("UPDATE threads SET updated=? WHERE id=?", now, job.thread);
      this.db.audit(job.member, "dispatch", jobId);
      outcome.member = job.member;
      return { taskId: jobId, threadId: job.thread, message, projectRevision: host.revision, history: history.reverse() };
    });
  }
  /** @param {Host} host @param {string} id */
  running(host, id) {
    const row = this.db.one(`SELECT member,member_rev,approver,approver_rev,project,project_rev,thread,due
      FROM jobs WHERE id=? AND project=? AND state='running'`, id, host.id);
    if (!row || !this.validHost(host)) return null;
    const job = dispatchIdentity(row);
    return live(this.db, job) ? { id, ...job } : null;
  }

  /** @param {Host} host @param {string} id @param {Completion} result */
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
