"use strict";

const { Projects } = require("./projects");
const { check, exact, opaqueId, permits, digest } = require("./access");

const PROMPT_BYTES = 32 * 1024;
const RESPONSE_BYTES = 192 * 1024;
const CONTEXT_BYTES = 96 * 1024;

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

class TeamStore extends Projects {
  history(actor, id, before = Number.MAX_SAFE_INTEGER) {
    const { thread } = this.thread(actor, id);
    const rows = this.db.all(`SELECT seq,role,author,body,created,job,stop_reason AS stopReason FROM messages
      WHERE thread=? AND seq<? ORDER BY seq DESC LIMIT 41`, id, before);
    for (const row of rows) if (row.stopReason == null) delete row.stopReason;
    const more = rows.length > 40;
    if (more) rows.pop();
    const running = this.db.one("SELECT id FROM jobs WHERE thread=? AND state='running'", id);
    return { thread: { id, project: thread.project, title: thread.title }, messages: rows.reverse(), more, running: running?.id ?? null };
  }

  submit(actor, threadId, body) {
    exact(body, ["message","request","due"]);
    const due = body.due ?? null;
    check(due === null || (Number.isSafeInteger(due) && due > 0 && due <= 8640000000000000));
    check(typeof body.request === "string" && /^[a-zA-Z0-9_-]{16,90}$/.test(body.request));
    check(typeof body.message === "string" && body.message.trim() && Buffer.byteLength(body.message) <= PROMPT_BYTES && !body.message.includes("\0"), "bad_message");
    const message = body.message.trim();
    const fingerprint = digest(JSON.stringify([threadId, message, due]));
    return this.db.write(() => {
      const { project } = this.thread(actor, threadId, due ? "schedule" : "prompt");
      const prior = this.db.one("SELECT * FROM jobs WHERE member=? AND request=?", actor.id, body.request);
      if (prior) {
        check(prior.fingerprint === fingerprint && prior.member_rev === actor.revision && prior.project_rev === project.revision, "conflict", 409);
        return { id: prior.id, state: prior.state };
      }
      const now = Date.now();
      check(!due || due > now, "past_due");
      const count = this.db.one("SELECT count(*) AS n FROM jobs WHERE member=? AND state IN ('queued','approval','running')", actor.id);
      check(count.n < 100, "queue_full", 409);
      const state = project.approval ? "approval" : "queued";
      const id = opaqueId();
      this.db.run(`INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,due,created,state)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, id, body.request, fingerprint, actor.id, actor.revision, project.id, project.revision, threadId, message, due, now, state);
      this.db.audit(actor.id, due ? "schedule" : "queue", id);
      return { id, state };
    });
  }

  // A member can have at most 100 live jobs across the team. Always include
  // all of theirs, independent of approval volume and undismissed failures.
  taskOverview(actor, projectId) {
    const project = this.project(actor, projectId);
    const own = this.taskRows(actor, project,
      "j.member=? AND j.member_rev=? AND j.state IN ('queued','approval','running')",
      [actor.id, actor.revision]);
    const reviews = permits(project.bits, "approve") ? this.pageFor(actor, project, "reviews")
      : { items: [], total: 0, next: null };
    const history = this.pageFor(actor, project, "history");
    return {
      pending: [...own, ...reviews.items, ...history.items],
      pendingTotal: own.length + reviews.total + history.total,
      reviews: { total: reviews.total, next: reviews.next },
      history: { total: history.total, next: history.next },
    };
  }

  taskPage(actor, projectId, section, before) {
    check(section === "reviews" || section === "history");
    const project = this.project(actor, projectId, section === "reviews" ? "approve" : "view");
    return this.pageFor(actor, project, section, before);
  }

  pageFor(actor, project, section, before = Number.MAX_SAFE_INTEGER) {
    const review = section === "reviews";
    const where = review ? "j.member!=? AND j.state='approval'" :
      "j.member=? AND j.member_rev=? AND j.state IN ('interrupted','failed','rejected','missed')";
    const args = review ? [actor.id] : [actor.id, actor.revision];
    const items = this.taskRows(actor, project, where, args, before);
    const more = items.length > 40;
    if (more) items.pop();
    const next = more ? items.at(-1).seq : null;
    const total = next === null && before === Number.MAX_SAFE_INTEGER ? items.length :
      this.db.one(`SELECT count(*) AS n FROM jobs j JOIN threads t ON t.id=j.thread
        WHERE j.project=? AND j.project_rev=? AND t.deleted IS NULL AND ${where}`,
        project.id, project.revision, ...args).n;
    return { items, total, next };
  }

  taskRows(actor, project, where, args, before = null) {
    // Only static predicates from the two callers above can enter the SQL.
    const tail = before === null ? "ORDER BY (j.state='running') DESC,j.seq DESC" :
      "AND j.seq<? ORDER BY j.seq DESC LIMIT 41";
    return this.db.all(`SELECT j.seq,j.id,j.member,j.thread,j.state,j.due,j.created,j.prompt,m.name AS author,t.title
      FROM jobs j JOIN members m ON j.member=m.id JOIN threads t ON t.id=j.thread
      WHERE j.project=? AND j.project_rev=? AND t.deleted IS NULL AND ${where} ${tail}`,
      project.id, project.revision, ...args, ...(before === null ? [] : [before])).map(row => ({
        ...row, own: row.member === actor.id,
      }));
  }

  decide(actor, id, body) {
    exact(body, ["action"]);
    return this.db.write(() => {
      const job = this.db.one("SELECT * FROM jobs WHERE id=?", id);
      check(job, "missing", 404);
      let state;
      if (body.action === "cancel" || body.action === "dismiss") {
        check(job.member === actor.id && job.member_rev === actor.revision, "missing", 404);
        this.thread(actor, job.thread, job.due ? "schedule" : "prompt");
        if (body.action === "dismiss") {
          check(["interrupted","failed","rejected","missed"].includes(job.state), "conflict", 409);
          state = "dismissed";
        } else {
          check(["queued","approval","running"].includes(job.state), "conflict", 409);
          state = job.state === "running" ? "interrupted" : "cancelled";
        }
        this.db.run("UPDATE jobs SET state=?,prompt=CASE WHEN ?='interrupted' THEN prompt ELSE '' END WHERE id=?", state, state, id);
      } else {
        check(["approve","reject"].includes(body.action));
        this.thread(actor, job.thread, "approve");
        check(job.member !== actor.id, "self_approval", 403);
        check(job.state === "approval", "conflict", 409);
        state = body.action === "approve" ? "queued" : "rejected";
        check(live(this.db, { ...job, approver: actor.id, approver_rev: actor.revision }), "conflict", 409);
        this.db.run("UPDATE jobs SET state=?,approver=?,approver_rev=? WHERE id=?", state, actor.id, actor.revision, id);
      }
      this.db.audit(actor.id, body.action, id);
      return { state };
    });
  }

  reconcile() {
    return this.db.write(() => {
      // After a relay restart do not repeat requests which could already have run.
      this.db.run("UPDATE jobs SET state='interrupted' WHERE state='running'");
      this.db.run("DELETE FROM logins");
      this.expire();
    });
  }
  expire() {
    const now = Date.now();
    this.db.run("DELETE FROM invitations WHERE expires<=?", now);
    return this.db.run("UPDATE jobs SET state='missed' WHERE due IS NOT NULL AND due<? AND state IN ('queued','approval')", now - 15 * 60_000).changes;
  }
  candidate(host) {
    return this.db.one(`SELECT id FROM jobs WHERE project=? AND state='queued' AND (due IS NULL OR due<=?)
      ORDER BY coalesce(due,created),seq LIMIT 1`, host.id, Date.now());
  }

  // Called synchronously on the host's acknowledgement of an offer. The caller
  // forwards the payload in the same turn, without yielding between authorization
  // and handoff. Nothing identifying the conversation is in the offer.
  dispatch(host, jobId) {
    return this.db.write(() => {
      if (!this.validHost(host)) return null;
      const job = this.db.one("SELECT * FROM jobs WHERE project=? AND id=? AND state='queued'", host.id, jobId);
      const now = Date.now();
      if (!job || (job.due && job.due > now)) return null;
      if (!live(this.db, job) || (job.due && job.due < now - 15 * 60_000)) {
        this.db.run("UPDATE jobs SET state=? WHERE id=?", job.due && job.due < now - 15 * 60_000 ? "missed" : "blocked", jobId);
        return null;
      }
      if (this.db.one("SELECT 1 FROM jobs WHERE project=? AND state='running'", host.id)) return null;
      const author = this.db.one("SELECT name FROM members WHERE id=?", job.member);
      const history = [];
      let size = 0;
      for (const row of this.db.all("SELECT role,body FROM messages WHERE thread=? ORDER BY seq DESC LIMIT 24", job.thread)) {
        const rowBytes = Buffer.byteLength(row.body);
        if (size + rowBytes > CONTEXT_BYTES) {
          if (history.length === 0) {
            history.push({ role: row.role, body: fitContextBody(row.body, CONTEXT_BYTES) });
          }
          break;
        }
        size += rowBytes;
        history.push(row);
      }
      this.db.run("UPDATE jobs SET state='running',dispatched=? WHERE id=?", now, jobId);
      this.db.run("INSERT INTO messages(thread,job,role,author,body,created) VALUES(?,?,'user',?,?,?)",
        job.thread, jobId, author.name, job.prompt, now);
      this.db.run("UPDATE threads SET updated=? WHERE id=?", now, job.thread);
      this.db.audit(job.member, "dispatch", jobId);
      return { id: job.id, thread: job.thread, message: job.prompt, revision: host.revision, history: history.reverse() };
    });
  }
  running(host, id) {
    const job = this.db.one("SELECT * FROM jobs WHERE id=? AND project=? AND state='running'", id, host.id);
    return job && this.validHost(host) && live(this.db, job) ? job : null;
  }

  finish(host, id, state, response, stopReason) {
    check(["done","failed","interrupted"].includes(state));
    check(stopReason === undefined || (state === "done" && stopReason === "length"));
    return this.db.write(() => {
      const job = this.running(host, id);
      if (!job) return false;
      const now = Date.now();
      if (state === "done") {
        check(typeof response === "string" && response.trim() && Buffer.byteLength(response) <= RESPONSE_BYTES, "bad_message");
        this.db.run("INSERT INTO messages(thread,job,role,author,body,created,stop_reason) VALUES(?,?,'assistant','Pi',?,?,?)",
          job.thread, id, response, now, stopReason ?? null);
        this.db.run("UPDATE threads SET updated=? WHERE id=?", now, job.thread);
      }
      this.db.run("UPDATE jobs SET state=?,prompt=CASE WHEN ?='done' THEN '' ELSE prompt END WHERE id=?", state, state, id);
      this.db.audit(null, state, id);
      return true;
    });
  }
}

module.exports = { TeamStore, RESPONSE_BYTES, PROMPT_BYTES, CONTEXT_BYTES, fitContextBody };
