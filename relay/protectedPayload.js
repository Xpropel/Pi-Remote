"use strict";

function validBinding(value) {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

// AES-GCM nonce and authentication tag alone occupy 28 bytes. Validate
// base64 in place so an image reply needs no second multi-megabyte copy.
function validCiphertext(value, maximum) {
  if (typeof value !== "string" || value.length < 40 || value.length > maximum || value.length % 4 !== 0) return false;
  const end = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  return !/[^A-Za-z0-9+/]/.test(value.slice(0, end));
}

module.exports = { validBinding, validCiphertext };
