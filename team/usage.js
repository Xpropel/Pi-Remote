"use strict";

const { check } = require("./access");
const { limits, workerUsage, usageDay } = require("./protocol/models.mjs");
const { objectValue } = require("./protocol/schema.mjs");

/** @typedef {import("./protocol/schema.mjs").Infer<typeof workerUsage>} Metering */
/** @typedef {ReturnType<typeof import("./database").openTeam>} Ledger */
/** @typedef {{id: string, revision: number, role: string}} UsageReader */
/** @typedef {Pick<Ledger, "all"> & Partial<Pick<Ledger, "db" | "one">>} UsageDatabase */
/** @typedef {import("./protocol/models.mjs").UsageDay} UsageDay */

const MICROS_PER_USD = 1_000_000;
const UTC_DAY = 86_400_000;
/** @param {number} time */
const dayStart = time => time - (time % UTC_DAY);

// A Pi message may include provider fields, reasoning or model metadata.
// Forward only internally consistent, bounded counters from the final reply.
// Pi supplies zeroes for missing pricing, which cannot establish a free turn.
/** @param {unknown} raw @returns {Metering | undefined} */
function reportedUsage(raw) {
  if (!objectValue(raw)) return;
  const { input, output, cacheRead, cacheWrite } = raw;
  const usage = { input, output, cacheRead, cacheWrite, estimatedUsdMicros: null };
  if (!workerUsage.is(usage)) return;
  if (raw.totalTokens != null && raw.totalTokens !== usage.input + usage.output + usage.cacheRead + usage.cacheWrite) return;
  const usd = objectValue(raw.cost) ? raw.cost.total : undefined;
  // Reject an over-limit estimate before it can round down to the cap.
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 ||
      usd > limits.usdMicrosPerReply / MICROS_PER_USD) return usage;
  const scaled = usd * MICROS_PER_USD;
  const whole = Math.floor(scaled);
  // Multiplication can move a decimal tie below the midpoint (0.0001245)
  // or move a smaller amount onto it. Compare in the original dollar unit.
  const rounded = scaled !== whole && usd >= (whole + 0.5) / MICROS_PER_USD ? whole + 1 : whole;
  return rounded > 0 ? { ...usage, estimatedUsdMicros: rounded } : usage;
}

// Exactly one update inside the completed reply transaction, including
// replies with no provider metering. No stream events touch this table.
/**
 * @param {Pick<Ledger, "run">} db
 * @param {{project: string, project_rev: number, member: string, member_rev: number}} job
 * @param {number} now
 * @param {Metering} [usage]
 */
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

// Retain at most one project window per connection. Personal reports
// already read at most 30 rows from the primary key.
/** @type {WeakMap<UsageDatabase, {stamp: string, from: number, items: UsageDay[]}>} */
const projectWindows = new WeakMap();

/**
 * @param {{db: UsageDatabase,
 *   project: (actor: UsageReader, id: string, permission: "prompt" | "view") => {revision: number}}} store
 * @param {UsageReader} actor
 * @param {string} projectId
 * @param {{days?: "7" | "30", scope?: import("./protocol/models.mjs").UsageScope}} [query]
 * @returns {import("./protocol/contract.mjs").Result<"usage">}
 */
function readUsage(store, actor, projectId, query = {}) {
  const { days = "7", scope = "mine" } = query;
  check(["7", "30"].includes(days) && ["mine", "project"].includes(scope));
  const mine = scope === "mine";
  const project = store.project(actor, projectId, mine ? "prompt" : "view");
  check(mine || actor.role === "admin", "forbidden", 403);
  const asOf = Date.now();
  const today = dayStart(asOf);
  const count = days === "30" ? 30 : 7;
  const from = today - (count - 1) * UTC_DAY;
  const { db } = store;
  /** @param {number} through */
  function aggregate(through) {
    const member = mine ? " AND member=? AND member_rev=?" : "";
    const rows = db.all(
      `SELECT day,sum(replies) AS replies,sum(reported) AS reported,sum(priced) AS priced,
          sum(input) AS input,sum(output) AS output,sum(cache_read) AS cacheRead,sum(cache_write) AS cacheWrite,
          nullif(sum(estimated_usd_micros),0) AS estimatedUsdMicros
        FROM usage_days WHERE project=? AND project_rev=? AND day BETWEEN ? AND ?${member}
        GROUP BY day ORDER BY day DESC`,
      projectId, project.revision, from, through, ...(mine ? [actor.id, actor.revision] : []),
    );
    check(rows.every(usageDay.is), "unavailable", 503);
    return rows;
  }

  function projectDays() {
    // total_changes covers this writer. data_version covers commits on
    // other connections. Read both counters in a single statement.
    const snapshot = () => {
      const version = db.one?.("SELECT total_changes() AS writes, data_version FROM pragma_data_version");
      return version && JSON.stringify([actor.id, actor.revision, projectId, project.revision, today, version]);
    };
    const stamp = snapshot();
    if (!stamp) return aggregate(today);
    const saved = projectWindows.get(db);
    const previous = saved?.stamp === stamp ? saved : undefined;
    if (previous && previous.from <= from) return previous.items.filter(row => row.day >= from);
    // Expand a week by reading just the preceding dates. If a commit
    // raced this read, get the whole window from one SQLite snapshot.
    const rows = aggregate(previous ? previous.from - UTC_DAY : today);
    if (previous && snapshot() !== stamp) return aggregate(today);
    const items = previous ? previous.items.concat(rows) : rows;
    // Each response owns its array and shares only immutable counters.
    projectWindows.set(db, { stamp, from, items: items.map(row => Object.freeze(row)) });
    return items;
  }

  // Never reuse or retain uncommitted totals.
  const items = !mine && db.db?.isTransaction === false ? projectDays() : aggregate(today);
  return { projectId, projectRevision: project.revision, scope, days: count, from, asOf, items };
}

module.exports = { reportedUsage, recordUsage, readUsage };
