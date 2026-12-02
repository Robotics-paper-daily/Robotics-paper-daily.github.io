"use strict";

// Diagnostics log: one JSON line per failure or automatic retry of reading
// jobs, translations and Zotero saves, so that "it was unstable today" can be
// looked into afterwards. It lives in <userData>/logs/diagnostics.log, is
// rotated at 1 MiB (three files are kept) and is never sent anywhere.
// Callers pass event names, codes and short texts; scrub() still removes
// anything that looks like a credential, and long texts are cut.

const fs = require("fs");
const path = require("path");

const EVENT_RE = /^[a-z][a-z0-9.-]{0,63}$/;
// Values that look like credentials are replaced; the label (and an auth
// scheme) is kept:
// - "label: value" / "label=value" for any identifier ending in a credential
//   word: api_key, OPENAI_API_KEY, access_token, ANTHROPIC_AUTH_TOKEN,
//   client_secret, password, Authorization (also "Authorization: Bearer x"),
//   Zotero-API-Key;
// - a bare "Bearer x";
// - URL query values of key/sig/signature/code;
// - user:password@ in URLs (proxies);
// - OpenAI-style "sk-" keys.
const SECRET_PATTERNS = Object.freeze([
  [
    /((?<![A-Za-z0-9])[A-Za-z0-9_-]*(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|credential)s?\s*["']?\s*[:=]\s*["']?(?:bearer\s+|basic\s+)?)[^\s"'&,;]{6,}/gi,
    "$1<redacted>",
  ],
  [/((?<![A-Za-z0-9])bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1<redacted>"],
  [/([?&](?:key|sig|signature|code)=)[^&\s"']+/gi, "$1<redacted>"],
  [/(\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1<redacted>@"],
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g, "sk-<redacted>"],
]);

function scrub(value, max = 500) {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  let clean = text;
  for (const [pattern, replacement] of SECRET_PATTERNS) clean = clean.replace(pattern, replacement);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// Shallow and flat: strings are scrubbed and cut, numbers and booleans kept,
// anything else is serialised, scrubbed and cut.
function sanitize(fields) {
  const out = {};
  if (!fields || typeof fields !== "object") return out;
  for (const [key, value] of Object.entries(fields).slice(0, 24)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(key)) continue;
    if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = scrub(value);
    else if (value != null) {
      let text;
      try {
        text = JSON.stringify(value);
      } catch {
        text = String(value);
      }
      out[key] = scrub(text, 300);
    }
  }
  return out;
}

function createDiagLog({ dir, maxBytes = 1024 * 1024, keep = 3, now = () => new Date() } = {}) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new Error("diagnostics log needs an absolute folder");
  const file = path.join(dir, "diagnostics.log");
  let chain = Promise.resolve();

  async function rotate() {
    for (let i = keep - 1; i >= 1; i -= 1) {
      const from = i === 1 ? file : `${file}.${i - 1}`;
      await fs.promises.rename(from, `${file}.${i}`).catch(() => {});
    }
  }

  // Never throws and never blocks the caller; writes stay in order.
  function write(event, fields) {
    const name = typeof event === "string" && EVENT_RE.test(event) ? event : "invalid-event";
    const line = `${JSON.stringify({ t: now().toISOString(), event: name, ...sanitize(fields) })}\n`;
    chain = chain
      .then(async () => {
        await fs.promises.mkdir(dir, { recursive: true });
        let size = 0;
        try {
          size = (await fs.promises.stat(file)).size;
        } catch {}
        if (size && size + Buffer.byteLength(line) > maxBytes) await rotate();
        await fs.promises.appendFile(file, line, "utf8");
      })
      .catch(() => {});
    return chain;
  }

  return Object.freeze({ write, file, dir });
}

module.exports = { createDiagLog, scrub, sanitize, EVENT_RE };
