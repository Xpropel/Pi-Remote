"use strict";
const fs = require("node:fs");
const path = require("node:path");

const contract = version => JSON.stringify({ proto: version, minProto: version });
function extension(body, version = 5) {
  return "// @@PROTOCOL_BEGIN\nconst PROTOCOL = " + contract(version) +
    " as const;\n// @@PROTOCOL_END\n" + body;
}

function kitProtocol(root, body = "export default function newExtension() {}\n", version = 5) {
  const put = (name, data) => {
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  };
  put("extension/pi-remote-sync.ts", extension(body, version));
  put("protocol/v5.json", contract(version));
  put("relay/protocol.json", contract(version));
  put("deploy/lib/contract.generated.mjs", "export const DATA_PROTOCOL = " + version + "\n");
}

module.exports = { kitProtocol, extension };
