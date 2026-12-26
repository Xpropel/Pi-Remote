"use strict";

const { check } = require("./access");
const { limits, workerUsage } = require("./protocol/models.mjs");

const UTC_DAY = 86_400_000;
const dayStart = time => time - (time % UTC_DAY);

// A Pi message may include provider fields, reasoning or model metadata.
// Forward only internally consistent, bounded counters from the final reply.
// Pi supplies zeroes for missing pricing, which cannot establish a free turn.
function reportedUsage(raw) {
  if (!raw || typeof raw !== "object") return;
  const { input, output, cacheRead, cacheWrite } = raw;
  const usage = { input, output, cacheRead, cacheWrite, estimatedUsdMicros: null };
  if (!workerUsage.is(usage)) return;
  if (raw.totalTokens != null && raw.totalTokens !== input + output + cacheRead + cacheWrite) return;
  const usd = raw.cost?.total;
  const rounded = Number.isFinite(usd) ? Math.round(usd * 1_000_000) : 0;
  if (rounded > 0 && rounded <= limits.usdMicrosPerReply) usage.estimatedUsdMicros = rounded;
  return usage;
}

// Exactly one update inside the completed reply transaction, including
// replies with no provider metering. No stream events touch this table.
function recordUsage(db, job, now, usage) {
  check(usage === undefined || workerUsage.is(usage), "invalid_result");
  db.run(
    `INSERT INTO usage_days(project,project_rev,member,member_rev,day,replies,reported,priced,
        input,output,cache_read,cache_write,estimated_usd_micros)
      VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?)
      ON CONFLICT(project,project_rev,member,member_rev,day) DO UPDATE SET
        replies=replies+1,reported=reported+excluded.reported,priced=priced+excluded.priced,
        input=input+excluded.input,output=output+excluded.output,
        cache_read=cache_read+excluded.cache_read,cache_write=cache_write+excluded.cache_write,
        estimated_usd_micros=estimated_usd_micros+excluded.estimated_usd_micros`,
    job.project, job.project_rev, job.member, job.member_rev, dayStart(now),
    usage ? 1 : 0, usage?.estimatedUsdMicros ? 1 : 0,
    usage?.input ?? 0, usage?.output ?? 0, usage?.cacheRead ?? 0,
    usage?.cacheWrite ?? 0, usage?.estimatedUsdMicros ?? 0,
  );
}

function readUsage(store, actor, projectId, query = {}) {
  const { days = "7", scope = "mine" } = query;
  check(["7", "30"].includes(days) && ["mine", "project"].includes(scope));
  const mine = scope === "mine";
  const project = store.project(actor, projectId, mine ? "prompt" : "view");
  check(mine || actor.role === "admin", "forbidden", 403);
  const asOf = Date.now();
  const today = dayStart(asOf);
  const from = today - (Number(days) - 1) * UTC_DAY;
  const member = mine ? " AND member=? AND member_rev=?" : "";
  const items = store.db.all(
    `SELECT day,sum(replies) AS replies,sum(reported) AS reported,sum(priced) AS priced,
        sum(input) AS input,sum(output) AS output,sum(cache_read) AS cacheRead,sum(cache_write) AS cacheWrite,
        nullif(sum(estimated_usd_micros),0) AS estimatedUsdMicros
      FROM usage_days WHERE project=? AND project_rev=? AND day BETWEEN ? AND ?${member}` +
      " GROUP BY day ORDER BY day DESC",
    projectId, project.revision, from, today, ...(mine ? [actor.id, actor.revision] : []),
  );
  return { projectId, projectRevision: project.revision, scope, days: Number(days), from, asOf, items };
}

module.exports = { reportedUsage, recordUsage, readUsage };
