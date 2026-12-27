"use strict";

const { check, TeamError } = require("./access");
const { requireAdmin } = require("./members");
const { readUsage } = require("./usage");
const { searchMessages } = require("./message-search");
const { VERSION, id, operationId } = require("./protocol/models.mjs");
const { objectValue } = require("./protocol/schema.mjs");
const { resolve } = require("./routing");

/**
 * @typedef {import("./request.mjs").RequestContext} RequestContext
 * @typedef {import("./protocol/contract.mjs").Operation} Operation
 * @typedef {import("./live").TeamLive} TeamLive
 */

/** @template {{id: string}} T @param {TeamLive} live @param {T} project */
const online = (live, project) => ({ ...project, online: live.online(project.id) });
/**
 * @template {{id: string}} T
 * @template {{items: T[]}} P
 * @param {TeamLive} live
 * @param {P & {items: T[]}} list
 */
const presence = (live, list) => ({ ...list, items: list.items.map(project => online(live, project)) });

// A hint for identifying a login, never an authority. Keep neither the raw
// user-agent nor the network address in the session list.
function platform(agent = "") {
  if (/Android/i.test(agent)) return "android";
  if (/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(agent)) return "ios";
  if (/Windows/i.test(agent)) return "windows";
  if (/Macintosh|Mac OS X/i.test(agent)) return "macos";
  if (/Linux/i.test(agent)) return "linux";
  return "other";
}

/** @type {import("./request.mjs").Handlers} */
const handlers = {
  service({ store }) {
    const { id, name } = store.db.team();
    return { mode: "team", version: VERSION, team: { id, name } };
  },
  login: ({ store, body, outcome, device }) => store.login(body, outcome, device),
  join: ({ store, body }) => store.join(body),
  logout({ store, actor }) { store.logout(actor); return {}; },
  me: ({ store, actor }) => store.self(actor),
  logins: ({ store, actor, live }) => store.logins(actor, live.connectedLogins(actor.id)),
  revokeLogin: ({ store, actor, params, body }) => store.revokeLogin(actor, params.sessionId, body),
  projects: ({ store, actor, query, live }) => presence(live, store.projects(actor, query)),
  project({ store, actor, params, live }) {
    const { project, files } = store.details(actor, params.projectId);
    return { project: online(live, project), files };
  },
  file: ({ store, actor, params }) => store.file(actor, params.projectId, params.fileId),
  threads: ({ store, actor, params, query }) => store.threads(actor, params.projectId, query),
  createThread: ({ store, actor, params, body, outcome }) => store.start(actor, params.projectId, body, outcome),
  messages: ({ store, actor, params, query }) => store.history(actor, params.threadId, query),
  searchMessages: ({ store, actor, params, body }) => searchMessages(store, actor, params.threadId, body),
  deleteThread: ({ store, actor, params, body, outcome }) => store.removeThread(actor, params.threadId, body, outcome),
  summary: ({ store, actor, params }) => store.taskSummary(actor, params.projectId),
  usage: ({ store, actor, params, query }) => readUsage(store, actor, params.projectId, query),
  active: taskList,
  reviews: taskList,
  history: taskList,
  task: ({ store, actor, params }) => store.task(actor, params.taskId),
  taskPrompt: ({ store, actor, params, query }) => store.taskPrompt(actor, params.taskId, Number(query.revision)),
  submitTask: ({ store, actor, params, body, outcome }) => store.submit(actor, params.threadId, body, outcome),
  decideTask: ({ store, actor, params, body, outcome }) => store.decide(actor, params.taskId, body, outcome),

  serviceStatus: ({ live }) => live.status(),
  audit: ({ store, actor, query }) => store.auditPage(actor, query),
  members: ({ store, actor, query }) => store.members(actor, query),
  member: ({ store, actor, params }) => store.memberStatus(actor, params.memberId),
  devices: ({ store, actor, query, live }) => presence(live, store.devices(actor, query)),
  device({ store, actor, params, live }) {
    const data = store.device(actor, params.projectId);
    return { ...data, project: online(live, data.project) };
  },
  projectMembers: ({ store, actor, params, query }) => store.projectMembers(actor, params.projectId, query),
  assignOwner: ({ store, actor, params, body, outcome }) => store.assignOwner(actor, params.projectId, body, outcome),
  grants: ({ store, actor, params, query, live }) => presence(live, store.grants(actor, params.memberId, query)),
  grant({ store, actor, params, live }) {
    const data = store.grant(actor, params.memberId, params.projectId);
    return { ...data, project: online(live, data.project) };
  },
  checkInvitation: ({ store, actor, body }) => store.checkInvitation(actor, body),
  invite: ({ store, actor, body, outcome }) => store.invite(actor, body, outcome),
  editMember: ({ store, actor, params, body, outcome }) => store.edit(actor, params.memberId, body, outcome),
  resetMember: ({ store, actor, params, body, outcome }) => store.reset(actor, params.memberId, body, outcome),
  registerProject: ({ store, actor, body }) => store.propose(actor, body),
  renewProject: ({ store, actor, params, body }) => store.renewProject(actor, params.projectId, body),
  replaceHost: ({ store, actor, params, body, outcome }) => store.resetHost(actor, params.projectId, body, outcome),
  removeProject: ({ store, actor, params, body, outcome }) => store.removeProject(actor, params.projectId, body, outcome),

  inspectHost: ({ store, body }) => store.findRegistration(body.code),
  enrollHost: ({ store, body, outcome }) => store.enroll(body, outcome),
  confirmHost({ store, body }) {
    const host = store.host(body.key);
    check(host.id === body.projectId, "bad_key", 401);
    return { projectId: host.id };
  },
  hostSnapshots: ({ store, host }) => store.hostSnapshots(host),
  publishSnapshots: ({ store, host, body, outcome }) => store.publishSnapshots(host, body, outcome),
};

/** @param {import("./request.mjs").Input<"active" | "history" | "reviews">} request */
function taskList({ store, actor, params, query, operation }) {
  return store.taskPage(actor, params.projectId, operation, query);
}

/**
 * Deliver only validated responses. Each notifier sees the parameters
 * and result of its own operation, and a replay never broadcasts twice.
 * @type {import("./request.mjs").Notifications}
 */
const notifications = /** @satisfies {import("./request.mjs").MutationNotifications} */ ({
  login({ live, outcome }, data) {
    live.coverageChanged(data.member.id, outcome.reviewCoverage);
    live.sessionsChanged(data.member.id, outcome.activated);
  },
  revokeLogin: ({ live, actor }) => live.sessionsChanged(actor.id),
  logout: ({ live, actor }) => live.sessionsChanged(actor.id),
  editMember: ({ live, params, outcome }) => live.memberChanged(params.memberId, outcome),
  resetMember: ({ live, params, outcome }) => live.memberChanged(params.memberId, outcome),
  assignOwner: ({ live, params }) => live.metadata(params.projectId),
  replaceHost: ({ live, params, outcome }) => live.projectChanged(params.projectId, outcome),
  removeProject: ({ live, params, outcome }) => live.projectChanged(params.projectId, outcome),
  enrollHost: ({ live, outcome }, data) => live.projectChanged(data.project.id, outcome),
  publishSnapshots: ({ live, params }) => live.change(params.projectId, "files"),
  join: ({ live }) => live.admin("audit"),
  invite: ({ live }) => live.admin("directory"),
  registerProject: ({ live }) => live.admin("directory"),
  renewProject: ({ live }) => live.admin("directory"),
  createThread: ({ live, params }) => live.change(params.projectId, "threads"),
  deleteThread({ live, params, outcome }) {
    const { project, affected } = outcome;
    check(project && affected, "unavailable", 503);
    const members = new Set(affected.map(item => item.member));
    const review = affected.some(item => item.state === "approval");
    live.change(project, "removed", { thread: params.threadId, members, review });
    live.pump(project);
  },
  submitTask({ live, actor, body, outcome }, data) {
    // Revisions also retire a task. Only a standalone insertion leaves
    // every previously read task intact.
    check(outcome.project, "unavailable", 503);
    live.change(outcome.project, "tasks", {
      member: actor.id, review: data.state === "approval", addedOnly: !("retryOf" in body) && !("replacePending" in body),
    });
    if (data.state === "queued") live.pump(outcome.project);
  },
  decideTask({ live, outcome, body }) {
    const job = outcome.changedJob;
    check(job, "unavailable", 503);
    if (job.state === "running" && body.action === "cancel") {
      live.change(job.project, "messages", { thread: job.thread, member: job.member });
    } else live.change(job.project, "tasks", { member: job.member, review: job.state === "approval" });
    live.pump(job.project);
  },
});

/**
 * resolve() already checks paths and queries. Requests only reach this
 * point after resolving the principal required by the selected route.
 * @template {Operation} K
 * @param {K} operation
 * @param {RequestContext} context
 * @returns {context is RequestContext & import("./request.mjs").Input<K>}
 */
function validInput(operation, context) {
  return context.operation === operation && context.spec.body.is(context.body);
}

/** @param {RequestContext["spec"]} spec */
function mutation(spec) {
  return spec.method !== "GET" && !("readOnly" in spec && spec.readOnly);
}

/**
 * @template {Operation} K
 * @param {K} operation
 * @param {RequestContext} context
 */
function dispatch(operation, context) {
  check(validInput(operation, context));
  const { spec, requestId, body, outcome, live } = context;
  const data = handlers[operation](context);
  const changed = mutation(spec) && !outcome.replayed && !outcome.unchanged;
  /** @type {{ok: true, requestId: string, data: typeof data, receipt?: import("./protocol/models.mjs").Receipt}} */
  const response = { ok: true, requestId, data };
  if (spec.durable && body && "operationId" in body && operationId.is(body.operationId) &&
    objectValue(data) && "id" in data && id.is(data.id)) {
    response.receipt = { operationId: body.operationId, resourceId: data.id, replayed: !!outcome.replayed };
  }
  if (!spec.success.is(response)) {
    if (changed) live.refreshAfterCommit();
    throw new TeamError("unavailable", 503);
  }
  if (changed) {
    // A transport failure after commit cannot turn a single-use ticket
    // into an apparent failure. Reconnect for an authoritative snapshot.
    try { notifications[operation]?.(context, data); }
    catch { live.refreshAfterCommit(); }
  }
  return response;
}

// The principal is resolved after reading the request. No await separates
// authorization from the transaction, or its commit from event delivery.
/**
 * @param {RequestContext} context
 * @param {import("node:http").IncomingMessage} req
 * @param {import("./rate-limit").Limiter} limiter
 */
function execute(context, req, limiter) {
  const { spec, store, operation, body } = context;
  if (operation === "login") context.device = platform(req.headers["user-agent"]);
  if (spec.surface === "operator" || spec.surface === "host") check(req.headers.origin === undefined, "forbidden", 403);
  if (spec.surface === "host") {
    context.host = store.host(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
    check(context.host.id === context.params.projectId, "bad_key", 401);
  }
  if (spec.surface === "member" || spec.surface === "admin") {
    const actor = store.session(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
    check(actor, "unauthorized", 401);
    context.actor = actor;
    if (spec.surface === "admin") requireAdmin(actor);
    const guarded = operation === "deleteThread" || operation === "revokeLogin" ||
      (spec.surface === "admin" && mutation(spec));
    if (guarded && (store.requireAdminProof || ["replaceHost", "revokeLogin"].includes(operation) || body?.proof !== undefined)) {
      check(typeof body?.proof === "string" && body.proof.trim(), "verify_key", 403);
    }
    if (typeof body?.proof === "string" && body.proof.trim()) {
      check(!limiter.blocked("admin", actor.id), "slow_down", 429);
    }
  }
  return dispatch(operation, context);
}

module.exports = { handlers, resolve, execute };
