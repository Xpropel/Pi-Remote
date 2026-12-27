"use strict";
// No files or credentials are required to export the public contract.
const { operations, directions } = require("./contract.mjs");
const { BASE, failure, id, limits, rights, required, permissionTemplates, credentialKinds, credentialMarker, sharedTextFields } = require("./models.mjs");
const { components } = require("./schema.mjs");
const { sockets } = require("./events.mjs");

const paths = {}
const content = schema => ({ "application/json": { schema } })
const requestHeaders = {
  "X-Request-Id": { required: true, schema: id.json, description: "Matches the JSON requestId" },
}
for (const [operationId, route] of Object.entries(operations)) {
  const parameters = [...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
    in: "path", name, required: true, schema: id.json,
  }))
  for (const [name, schema] of Object.entries(route.query.json.properties)) {
    parameters.push({ in: "query", name, required: route.query.json.required.includes(name), schema,
      ...(schema.type === "array" ? { style: "form", explode: false } : {}) })
  }
  const path = BASE + route.path
  const exclusive = directions.filter(name => Object.hasOwn(route.query.json.properties, name))
  const resource = paths[path] ??= {}
  resource[route.method.toLowerCase()] = {
    operationId, parameters,
    tags: [route.surface],
    security: ["member", "admin"].includes(route.surface) ? [{ session: [] }] : route.surface === "host" ? [{ host: [] }] : [],
    ...(route.method === "GET" ? {} : { requestBody: { required: true, content: content(route.body.json) } }),
    responses: {
      200: { description: "Success", headers: requestHeaders, content: content(route.success.json) },
      default: {
        description: "Rejected request", content: content(failure.json),
        headers: {
          ...requestHeaders,
          "Retry-After": { schema: { type: "integer", minimum: 1 }, description: "Delay in seconds on HTTP 429" },
        },
      },
    },
    "x-replayable": route.durable,
    ...(operationId === "member" ? {
      description: "Read one member as an administrator. asOf is server time. The expiry is null for an absent, used or expired invitation. The response excludes all credentials.",
    } : {}),
    ...(operationId === "device" ? {
      description: "Read one registered project as an administrator. Compare enrollmentVersion to the version of the displayed enrollment code. Use the server time asOf to interpret project.expires. The returned bits apply only to the authenticated member. No credential or project contents are returned.",
    } : {}),
    ...(operationId === "submitTask" ? {
      description: "Submit a new task, revise a history entry with retryOf, or atomically replace your own unsent queued or approval request with replacePending. Use only one source, include its current revision and choose the due time explicitly. A replacement needs fresh approval on approval projects. Repeat identical inputs with the same operationId to recover a receipt.",
    } : {}),
    ...(operationId === "editMember" ? {
      description: "Submit the observed memberRevision and impact. Each grant binds the projectRevision, ownerId and prior mask (before) to the desired mask (bits). Account changes also require the directory version. Any stale input rejects the whole edit. Read again before retrying.",
    } : {}),
    ...(operationId === "invite" ? {
      description: "Create one ordinary member by name. Use a fresh operationId. A retry with unchanged grants can recover the original account receipt but never returns the original secret again. Read the current member before replacing an unclaimed code.",
    } : {}),
    ...(route.readOnly ? {
      "x-read-only": true,
      description: operationId === "checkInvitation"
        ? "Check selected grants under the administrator login. The body includes only initialGrants. The response identifies the acting member and lists changed or missing projects. Invitation creation verifies the grants again."
        : "Search committed messages in one authorized thread. Submit text in the body. Continue with the same term and project revision, even when a page contains no matches. The cursor binds the original upper sequence and last scanned row.",
    } : {}),
    ...(route.method === "PUT" ? { "x-idempotent": true } : {}),
    ...(exclusive.length > 1 ? { "x-exclusive-query": exclusive } : {}),
    ...(route.surface === "admin" && route.method !== "GET" && !route.readOnly || ["deleteThread", "revokeLogin"].includes(operationId)
      ? { "x-member-proof": ["replaceHost", "revokeLogin"].includes(operationId) ? "always" : "policy" } : {}),
  }
}

const openapi = {
  openapi: "3.1.0",
  info: {
    title: "Pi Remote private team",
    version: "2.0.0",
    description: "Use the team origin over HTTPS. Sequence numbers, timestamps and byte offsets are safe integers. See DOC/team-api.md for authorization, paging and delivery semantics.",
  },
  paths,
  components: {
    securitySchemes: {
      session: { type: "http", scheme: "bearer" },
      host: { type: "http", scheme: "bearer", description: "Current local host key for the named project" },
    },
    schemas: components,
  },
  "x-limits": limits,
  "x-credentialKinds": credentialKinds,
  "x-privateText": {
    pattern: credentialMarker.source, flags: credentialMarker.flags,
    query: ["q"], body: sharedTextFields, snapshot: ["name", "content"],
  },
  "x-rights": rights,
  "x-requiredMasks": required,
  "x-permissionTemplates": permissionTemplates,
  "x-websockets": {
    [sockets.viewer]: {
      receive: ["ViewerHello", "ViewerReady", "ViewerEvent"],
      send: ["ViewerAuth", "Subscribe"],
    },
    [sockets.worker]: {
      receive: ["WorkerHello", "WorkerReady", "WorkerEvent"],
      send: ["WorkerAuth", "Claim", "WorkerProgress", "WorkerResult"],
    },
  },
}

module.exports = { openapi };
if (require.main === module) process.stdout.write(JSON.stringify(openapi, null, 2) + "\n")
