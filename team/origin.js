"use strict";

const { check, TeamError } = require("./access");
const { hasTeamCredential } = require("./protocol/models.mjs");

/** @param {unknown} host */
const local = host => typeof host === "string" && ["localhost","127.0.0.1","[::1]","::1"].includes(host.toLowerCase());
/** @param {URL} url */
const originOK = url => url.protocol === "https:" || (url.protocol === "http:" && local(url.hostname));

/** @param {unknown} value */
function serverOrigin(value) {
  try {
    if (typeof value !== "string") throw new TeamError("invalid_origin");
    const clean = value.trim().replace(/\/?\?team=1$/, "");
    const url = new URL(clean);
    check(!hasTeamCredential(clean) && !hasTeamCredential(url.origin), "invalid_origin");
    check(originOK(url) && /^https?:\/\/[^/?#@\\\s]+\/?$/i.test(clean), "invalid_origin");
    return url.origin;
  } catch { throw new TeamError("invalid_origin"); }
}

module.exports = { local, originOK, serverOrigin };
