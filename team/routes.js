"use strict";

const { check, TeamError } = require("./access");
const { requireAdmin } = require("./members");
const { readUsage } = require("./usage");
const { searchMessages } = require("./message-search");
const { BASE, VERSION, id } = require("./protocol/models.mjs");
const { operations, parseQuery } = require("./protocol/contract.mjs");

// Routes contain literal segments and named opaque IDs. HTTP methods, paths,
// access levels, request schemas and replies all come from the public contract.
const routes = Object.entries(operations).map(([operation, spec]) => ({
  operation, spec, segments: spec.path.split("/"),
}));

function resolve(method, url) {
  const parts = url.pathname.slice(BASE.length).split("/");
  let known = false;
  for (const { operation, spec, segments } of routes) {
    if (segments.length !== parts.length) continue;
    const params = {};
    if (!segments.every((segment, i) => {
      if (!segment.startsWith("{")) return segment === parts[i];
      if (!id.is(parts[i])) return false;
      params[segment.slice(1, -1)] = parts[i];
      return true;
    })) continue;
    known = true;
    if (method !== spec.method) continue;
    const query = parseQuery(operation, url.searchParams);
    check(query);
    return { operation, spec, params, query };
  }
  throw known ? new TeamError("method", 405) : new TeamError("missing", 404);
}

const online = (live, project) => ({ ...project, online: live.online(project.id) });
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

function taskList({ store, actor, params, query, operation }) {
  return store.taskPage(actor, params.projectId, operation, query);
}

function notify({ live, operation, outcome, actor, params, body }, data) {
  switch (operation) {
    case "login":
      live.coverageChanged(data.member.id, outcome.reviewCoverage);
      return live.sessionsChanged(data.member.id, outcome.activated);
    case "revokeLogin":
    case "logout": return live.sessionsChanged(actor.id);
    case "editMember":
    case "resetMember": return live.memberChanged(params.memberId, outcome);
    case "assignOwner": return live.metadata(params.projectId);
    case "replaceHost":
    case "removeProject": return live.projectChanged(params.projectId, outcome);
    case "enrollHost": return live.projectChanged(data.project.id, outcome);
    case "publishSnapshots": return live.change(params.projectId, "files");
    case "join": return live.admin("audit");
    case "invite":
    case "registerProject":
    case "renewProject": return live.admin("directory");
    case "createThread": return live.change(params.projectId, "threads");
    case "deleteThread": {
      const members = new Set(outcome.affected.map(item => item.member));
      const review = outcome.affected.some(item => item.state === "approval");
      live.change(outcome.project, "removed", { thread: params.threadId, members, review });
      return live.pump(outcome.project);
    }
    case "submitTask": {
      // Revisions and resubmissions also retire an existing task. Only
      // a standalone insertion leaves every previously read task intact.
      live.change(outcome.project, "tasks", {
        member: actor.id, review: data.state === "approval", addedOnly: !body.retryOf && !body.replacePending,
      });
      if (data.state === "queued") live.pump(outcome.project);
      return;
    }
    case "decideTask": {
      const job = outcome.changedJob;
      if (job.state === "running" && body.action === "cancel") {
        live.change(job.project, "messages", { thread: job.thread, member: job.member });
      } else live.change(job.project, "tasks", { member: job.member, review: job.state === "approval" });
      return live.pump(job.project);
    }
  }
}

// The principal is resolved after reading the request. No await separates
// authorization from the transaction, or its commit from event delivery.
function execute(context, req, limiter) {
  const { spec, store, operation, body, requestId, outcome } = context;
  if (operation === "login") context.device = platform(req.headers["user-agent"]);
  if (spec.surface === "operator" || spec.surface === "host") check(req.headers.origin === undefined, "forbidden", 403);
  if (spec.surface === "host") {
    context.host = store.host(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
    check(context.host.id === context.params.projectId, "bad_key", 401);
  }
  if (spec.surface === "member" || spec.surface === "admin") {
    const actor = context.actor = store.session(/^Bearer (\S+)$/.exec(req.headers.authorization || "")?.[1]);
    check(actor, "unauthorized", 401);
    if (spec.surface === "admin") requireAdmin(actor);
    const guarded = operation === "deleteThread" || operation === "revokeLogin" ||
      (spec.surface === "admin" && spec.method !== "GET" && !spec.readOnly);
    if (guarded && (store.requireAdminProof || ["replaceHost", "revokeLogin"].includes(operation) || body?.proof !== undefined)) {
      check(typeof body?.proof === "string" && body.proof.trim(), "verify_key", 403);
    }
    if (typeof body?.proof === "string" && body.proof.trim()) {
      check(!limiter.blocked("admin", actor.id), "slow_down", 429);
    }
  }
  check(spec.body.is(body));
  const data = handlers[operation](context);
  const response = { ok: true, requestId, data };
  if (spec.durable) {
    response.receipt = { operationId: body.operationId, resourceId: data.id, replayed: !!outcome.replayed };
  }
  if (spec.method !== "GET" && !spec.readOnly && !outcome.replayed && !outcome.unchanged) {
    // A transport failure after commit must never turn a single-use ticket
    // into an apparent failure. Reconnect for an authoritative snapshot.
    try { notify(context, data); }
    catch { context.live.disconnectAll(); }
  }
  check(spec.success.is(response), "unavailable", 503);
  return response;
}

module.exports = { handlers, resolve, execute };
