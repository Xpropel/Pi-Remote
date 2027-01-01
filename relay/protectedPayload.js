"use strict";

function validBinding(value) {
  return typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
}

const BASE64 = new Uint8Array(128);
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") {
  BASE64[char.charCodeAt(0)] = 1;
}

// AES-GCM nonce and authentication tag alone occupy 28 bytes. Validate
// base64 in place so an image reply needs no second multi-megabyte copy.
function validCiphertext(value, maximum) {
  if (typeof value !== "string" || value.length < 40 || value.length > maximum || value.length % 4 !== 0) return false;
  const end = value.length - (value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0);
  // Check each quartet in place. An out-of-range (non-ASCII) lookup is
  // undefined, which contributes zero to the bitwise intersection.
  let i = 0;
  for (; i + 3 < end; i += 4) {
    if (!(BASE64[value.charCodeAt(i)] & BASE64[value.charCodeAt(i + 1)] &
        BASE64[value.charCodeAt(i + 2)] & BASE64[value.charCodeAt(i + 3)])) return false;
  }
  for (; i < end; i++) if (!BASE64[value.charCodeAt(i)]) return false;
  return true;
}

module.exports = { validBinding, validCiphertext };
