// Fetch an arXiv e-print (the authors' LaTeX source bundle) and unpack it
// safely into an app-owned directory. Pure Node (zlib + a small tar reader):
// the packaged app ships no runtime npm dependencies.
//
// arXiv serves https://arxiv.org/e-print/<id> as one of
//   - a gzip'd tar (multi-file submission),
//   - a gzip'd single .tex file (single-file submission),
//   - a PDF (PDF-only submission: there is no source to translate),
//   - rarely a plain tar, PostScript, or an HTML error/challenge page.
// The body is sniffed by magic bytes; Content-Type is only a hint.
//
// Everything that comes out of an archive is untrusted: names are normalised
// to safe relative paths (no absolute paths, drive letters, "..", Windows
// device names or alternate data streams), links and device nodes are
// skipped, case-insensitive duplicates are dropped (Windows would silently
// overwrite), and sizes/counts are capped before anything is written.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { promisify } = require("util");

const gunzipAsync = promisify(zlib.gunzip);

const DEFAULT_LIMITS = Object.freeze({
  maxDownloadBytes: 120 * 1024 * 1024,
  maxUnpackedBytes: 700 * 1024 * 1024,
  maxFileBytes: 250 * 1024 * 1024,
  maxFiles: 10000,
  maxPathLength: 400,
});

// Hosts tried in order. arxiv.org first: behind some system proxies (which
// Electron's net.fetch honours) the export host fails with an HTTP/2
// protocol error while the main host works. Only a network-level failure
// moves on to the next host; HTTP statuses are answers.
const ARXIV_ORIGINS = Object.freeze(["https://arxiv.org", "https://export.arxiv.org"]);
const ARXIV_ORIGIN = ARXIV_ORIGINS[0];
const NEW_ID = /^\d{4}\.\d{4,5}(?:v\d+)?$/;
const OLD_ID = /^[a-z][a-z.\-]*\/\d{7}(?:v\d+)?$/i;
// Destinations currently being unpacked (resolved, lower-cased).
const UNPACKING = new Set();
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
// File types the OS can load or run implicitly from a process's working
// directory (DLL search order, bare-name CreateProcess lookups). TeX never
// reads them, and the TeX tools run inside the unpacked tree, so an archive
// that ships one is never allowed to place it there.
const EXECUTABLE_EXT = /\.(?:dll|exe|com|bat|cmd|scr|cpl|ocx|drv|sys|msi|msp|ps1|psm1|vbs|vbe|wsf|wsh|hta|pif|lnk|jse)$/i;

class SourceError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "SourceError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function isArxivId(id) {
  return typeof id === "string" && (NEW_ID.test(id) || OLD_ID.test(id));
}

// ---------------------------------------------------------------------------
// Format sniffing

function startsWithAscii(buf, text, offset = 0) {
  if (!buf || buf.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buf[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function tarHeaderChecksumOk(buf, offset = 0) {
  if (!buf || buf.length < offset + 512) return false;
  const stored = parseOctal(buf, offset + 148, 8);
  if (stored == null) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i];
  }
  return sum === stored;
}

function looksLikeText(buf) {
  const n = Math.min(buf.length, 4096);
  if (!n) return false;
  let control = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return false;
    if (b < 0x09 || (b > 0x0d && b < 0x20)) control++;
  }
  return control / n < 0.01;
}

function detectFormat(buf) {
  if (!buf || !buf.length) return "empty";
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return "gzip";
  if (startsWithAscii(buf, "%PDF-")) return "pdf";
  if (startsWithAscii(buf, "ustar", 257) || tarHeaderChecksumOk(buf, 0)) return "tar";
  if (startsWithAscii(buf, "%!PS")) return "ps";
  if (looksLikeText(buf)) {
    const head = buf.subarray(0, 2048).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
    if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "html";
    return "text";
  }
  return "unknown";
}

// ---------------------------------------------------------------------------
// Tar reader (ustar, GNU long names, pax path/size overrides)

function parseOctal(buf, offset, length) {
  const first = buf[offset];
  if (first & 0x80) {
    // GNU base-256 encoding for large values.
    let value = 0;
    for (let i = 1; i < length; i++) value = value * 256 + buf[offset + i];
    return Number.isSafeInteger(value) ? value : null;
  }
  const text = buf.toString("latin1", offset, offset + length).replace(/[\0 ]+$/g, "").trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) return null;
  return parseInt(text, 8);
}

function readCString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString("utf8");
}

function parsePax(data) {
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = parseInt(data.toString("latin1", pos, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = data.toString("utf8", space + 1, Math.min(data.length, pos + len)).replace(/\n$/, "");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}

function isZeroBlock(buf, offset) {
  for (let i = 0; i < 512; i++) if (buf[offset + i] !== 0) return false;
  return true;
}

// Returns [{ name, type: "file"|"dir"|"link"|"other", size, data? }]. Data is a
// zero-copy subarray of `buf` for files.
function parseTar(buf, limits = DEFAULT_LIMITS) {
  const entries = [];
  let offset = 0;
  let longName = null;
  let pax = null;
  let files = 0;
  let total = 0;
  while (offset + 512 <= buf.length) {
    if (isZeroBlock(buf, offset)) break;
    if (!tarHeaderChecksumOk(buf, offset)) {
      throw new SourceError("ARCHIVE_CORRUPT", `tar header checksum mismatch at byte ${offset}`);
    }
    const typeflag = String.fromCharCode(buf[offset + 156] || 0x30);
    let size = parseOctal(buf, offset + 124, 12);
    if (size == null) throw new SourceError("ARCHIVE_CORRUPT", `invalid tar size at byte ${offset}`);
    const isUstar = startsWithAscii(buf, "ustar\0", offset + 257);
    let name = readCString(buf, offset, 100);
    if (isUstar) {
      const prefix = readCString(buf, offset + 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    if (pax && pax.size != null && /^\d+$/.test(pax.size)) size = parseInt(pax.size, 10);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > buf.length) throw new SourceError("ARCHIVE_CORRUPT", "tar entry runs past end of archive");
    const data = buf.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (typeflag === "L") {
      longName = readCString(data, 0, data.length);
      continue;
    }
    if (typeflag === "K") continue; // GNU long link name: links are skipped anyway
    if (typeflag === "x") {
      pax = parsePax(data);
      continue;
    }
    if (typeflag === "g") continue; // pax global header
    if (longName != null) name = longName;
    if (pax && typeof pax.path === "string" && pax.path) name = pax.path;
    longName = null;
    pax = null;

    let type;
    if (typeflag === "0" || typeflag === "\0" || typeflag === "7") type = "file";
    else if (typeflag === "5") type = "dir";
    else if (typeflag === "1" || typeflag === "2") type = "link";
    else type = "other";
    if (type === "file" && typeflag !== "7" && name.endsWith("/")) type = "dir"; // V7 directory

    if (type === "file") {
      files += 1;
      total += size;
      if (files > limits.maxFiles) throw new SourceError("ARCHIVE_TOO_MANY_FILES", `archive has more than ${limits.maxFiles} files`);
      if (size > limits.maxFileBytes) throw new SourceError("ARCHIVE_TOO_LARGE", `archive member too large: ${name}`);
      if (total > limits.maxUnpackedBytes) throw new SourceError("ARCHIVE_TOO_LARGE", "archive expands beyond the size limit");
      entries.push({ name, type, size, data });
    } else {
      entries.push({ name, type, size: 0 });
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Path safety

// Normalise an archive member name to a safe relative POSIX path, or null.
function safeRelativePath(name, maxLength = DEFAULT_LIMITS.maxPathLength) {
  if (typeof name !== "string" || !name) return null;
  if (name.includes("\0")) return null;
  const unified = name.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[a-zA-Z]:/.test(unified)) return null;
  const parts = [];
  for (const part of unified.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") return null;
    if (/[<>:"|?*\u0000-\u001f]/.test(part)) return null;
    if (/[. ]$/.test(part)) return null;
    if (WINDOWS_RESERVED.test(part)) return null;
    parts.push(part);
  }
  if (!parts.length) return null;
  const rel = parts.join("/");
  return rel.length > maxLength ? null : rel;
}

function insideDir(root, target) {
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// Unpacking

async function gunzipLimited(buf, limits) {
  try {
    return await gunzipAsync(buf, { maxOutputLength: limits.maxUnpackedBytes });
  } catch (error) {
    if (error && (error.code === "ERR_BUFFER_TOO_LARGE" || /Cannot create a Buffer larger/.test(error.message))) {
      throw new SourceError("ARCHIVE_TOO_LARGE", "gzip stream expands beyond the size limit");
    }
    throw new SourceError("ARCHIVE_CORRUPT", `gzip decode failed: ${error && error.message}`);
  }
}

function singleFileName(hintName) {
  // arXiv names single-file sources after the id ("2501.01234v1"); keep the
  // basename only and force a .tex extension so the main-file finder sees it.
  const base = safeRelativePath(String(hintName || "").split(/[\\/]/).pop() || "") || "main";
  const stem = base.replace(/\.(?:gz|tgz|tar)$/i, "").replace(/\.tex$/i, "") || "main";
  return `${stem.replace(/[^A-Za-z0-9._-]/g, "_")}.tex`;
}

// Unpack an e-print body into destDir (which must not exist yet, or be an
// empty directory). Returns { kind, files, skipped, bytes }.
//   kind: "source" (LaTeX tree written), "pdf", "ps", "html", "unknown".
async function unpackEprint(body, destDir, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  if (!Buffer.isBuffer(body)) body = Buffer.from(body || []);
  let format = detectFormat(body);
  let inner = body;
  if (format === "gzip") {
    inner = await gunzipLimited(body, limits);
    format = detectFormat(inner);
    if (format === "gzip") throw new SourceError("ARCHIVE_UNSUPPORTED", "nested gzip streams are not supported");
  }
  if (format === "pdf" || format === "ps" || format === "html" || format === "empty" || format === "unknown") {
    return { kind: format === "empty" ? "unknown" : format, files: [], skipped: [], bytes: inner.length, body: inner };
  }

  if (format === "text" && (inner.length > limits.maxFileBytes || inner.length > limits.maxUnpackedBytes)) {
    throw new SourceError("ARCHIVE_TOO_LARGE", "single-file source exceeds the size limit");
  }
  // Writes are async, so claim the destination for the whole unpack: two
  // unpacks into one directory must never interleave.
  const claim = path.resolve(String(destDir || "")).toLowerCase();
  if (UNPACKING.has(claim)) throw new SourceError("BAD_DEST", "destination directory is being written by another unpack");
  UNPACKING.add(claim);
  try {
    return await writeSource(inner, format, destDir, limits, options);
  } finally {
    UNPACKING.delete(claim);
  }
}

async function writeSource(inner, format, destDir, limits, options) {
  prepareEmptyDir(destDir);
  const files = [];
  const skipped = [];
  let bytes = 0;
  if (format === "text") {
    const rel = singleFileName(options.filename);
    fs.writeFileSync(path.join(destDir, rel), inner, { flag: "wx" });
    return { kind: "source", files: [rel], skipped, bytes: inner.length };
  }

  const seen = new Set();
  for (const entry of parseTar(inner, limits)) {
    const rel = safeRelativePath(entry.name, limits.maxPathLength);
    if (!rel) {
      skipped.push({ name: entry.name, reason: "unsafe-path" });
      continue;
    }
    if (entry.type === "dir") continue;
    if (entry.type !== "file") {
      skipped.push({ name: entry.name, reason: entry.type });
      continue;
    }
    if (EXECUTABLE_EXT.test(rel)) {
      skipped.push({ name: entry.name, reason: "executable" });
      continue;
    }
    const key = rel.toLowerCase();
    if (seen.has(key)) {
      skipped.push({ name: entry.name, reason: "duplicate" });
      continue;
    }
    const target = path.join(destDir, ...rel.split("/"));
    if (!insideDir(destDir, target)) {
      skipped.push({ name: entry.name, reason: "unsafe-path" });
      continue;
    }
    try {
      // Async so that a source with thousands of files never blocks the
      // Electron main process (this runs in-process, next to the UI).
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, entry.data, { flag: "wx" });
    } catch (error) {
      skipped.push({ name: entry.name, reason: `write-failed:${error.code || "error"}` });
      continue;
    }
    seen.add(key);
    files.push(rel);
    bytes += entry.size;
  }
  if (!files.length) throw new SourceError("ARCHIVE_EMPTY", "the source archive contains no usable files");
  return { kind: "source", files, skipped, bytes };
}

function prepareEmptyDir(dir) {
  if (!path.isAbsolute(dir)) throw new SourceError("BAD_DEST", "destination must be an absolute path");
  let stat = null;
  try {
    stat = fs.lstatSync(dir);
  } catch {}
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SourceError("BAD_DEST", "destination is not a plain directory");
    if (fs.readdirSync(dir).length) throw new SourceError("BAD_DEST", "destination directory is not empty");
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
}

// ---------------------------------------------------------------------------
// Network

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError(signal));
    const timer = setTimeout(done, Math.max(0, ms));
    function done() {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError(signal));
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError(signal) {
  const reason = signal && signal.reason;
  if (reason instanceof Error && reason.code === "ABORTED") return reason;
  const error = new Error("aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  if (reason !== undefined) error.cause = reason;
  return error;
}

function waitTurn(previous, signal) {
  if (!signal) return previous;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    previous.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

// arXiv's terms: at most one request every 3 s, one connection at a time,
// counted across everything the user runs. One gate instance is shared by
// every arXiv request the app makes: requests are serialised and the next
// one starts >= minIntervalMs after the previous one *finished*.
function createArxivGate(minIntervalMs = 3000, now = () => Date.now()) {
  let lastEnd = 0;
  let chain = Promise.resolve();
  let blockedUntil = 0;
  const gate = {
    async run(task, signal) {
      const previous = chain;
      let release;
      chain = new Promise((resolve) => (release = resolve));
      try {
        await waitTurn(previous, signal);
      } catch (error) {
        previous.then(release);
        throw error;
      }
      try {
        const wait = Math.max(lastEnd + minIntervalMs, blockedUntil) - now();
        if (wait > 0) await sleep(wait, signal);
        else if (signal && signal.aborted) throw abortError(signal);
        try {
          return await task();
        } finally {
          lastEnd = now();
        }
      } finally {
        release();
      }
    },
    // After repeated 403s arXiv may have blocked us: stop all traffic.
    block(ms) {
      blockedUntil = Math.max(blockedUntil, now() + ms);
    },
    get blockedUntil() {
      return blockedUntil;
    },
  };
  return gate;
}

function filenameFromDisposition(value) {
  if (!value) return "";
  const star = /filename\*\s*=\s*(?:UTF-8'')?([^;]+)/i.exec(value);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim().replace(/^"|"$/g, ""));
    } catch {}
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(value);
  return plain ? plain[1].trim() : "";
}

// "arXiv-2610.00904v3.tar.gz" / "arXiv-hep-lat9107002v1.gz" → served version.
function servedVersion(filename) {
  const m = /^arXiv-.+?v(\d+)(?:\.[A-Za-z0-9.]+)?$/.exec(String(filename || ""));
  return m ? Number(m[1]) : null;
}

function retryAfterMs(value, fallbackMs) {
  if (!value) return fallbackMs;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), 120000);
  return fallbackMs;
}

// Resolves/rejects like `promise`, but rejects with abortError(signal) as soon
// as the signal aborts, even if the underlying operation ignores the signal.
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

// hooks.onData(receivedBytes, declaredBytes|null) runs after every chunk;
// hooks.onWholeBody() runs once when the body can only be read in one piece.
async function readBodyLimited(response, maxBytes, signal, hooks = {}) {
  const declaredRaw = Number(response.headers && response.headers.get && response.headers.get("content-length"));
  const declared = Number.isFinite(declaredRaw) && declaredRaw > 0 ? declaredRaw : null;
  if (declared && declared > maxBytes) {
    throw new SourceError("DOWNLOAD_TOO_LARGE", `download is larger than ${Math.round(maxBytes / 1048576)} MB`);
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    if (hooks.onWholeBody) hooks.onWholeBody();
    const buf = Buffer.from(await untilAborted(response.arrayBuffer(), signal));
    if (buf.length > maxBytes) throw new SourceError("DOWNLOAD_TOO_LARGE", "download exceeds the size limit");
    return buf;
  }
  const iterator = response.body[Symbol.asyncIterator]();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const step = await untilAborted(iterator.next(), signal);
      if (step.done) break;
      const chunk = step.value;
      total += chunk.length;
      if (total > maxBytes) throw new SourceError("DOWNLOAD_TOO_LARGE", "download exceeds the size limit");
      chunks.push(Buffer.from(chunk));
      if (hooks.onData) hooks.onData(total, declared);
    }
  } catch (error) {
    // Stop the transfer; never wait for a stream that may be stuck.
    try {
      if (typeof iterator.return === "function") Promise.resolve(iterator.return()).catch(() => {});
    } catch {}
    if (signal && signal.aborted) throw abortError(signal);
    throw error;
  }
  return Buffer.concat(chunks, total);
}

async function readErrorText(response) {
  try {
    const text = await response.text();
    return text.slice(0, 65536);
  } catch {
    return "";
  }
}

// Turn an arXiv error page into a specific error (statuses per arxiv-browse).
function classifyArxivError(status, html) {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html || "") || [])[1] || "";
  const text = `${title} ${String(html || "").slice(0, 4000)}`.replace(/\s+/g, " ");
  if (status === 403) {
    return new SourceError("SOURCE_NOT_PUBLIC", "作者未公开这篇论文的 LaTeX 源码（arXiv 返回 403）", { status });
  }
  if (status === 404 && /withdrawn/i.test(text)) {
    return new SourceError("ARXIV_WITHDRAWN", "这个版本已被作者撤回，可尝试更早的版本", { status });
  }
  if (status === 404 && /(no source|no file for|file unavailable|unavailable for)/i.test(text)) {
    return new SourceError("NO_SOURCE", "arXiv 上没有这篇论文的源码", { status });
  }
  if (status === 404 || status === 410) {
    return new SourceError("ARXIV_NOT_FOUND", `arXiv 上找不到这篇论文（${status}）`, { status });
  }
  return new SourceError("ARXIV_HTTP", `arXiv 请求失败（HTTP ${status}）`, { status });
}

// GET an arXiv URL politely: shared gate (serialised, >= 3 s apart),
// descriptive User-Agent, size-capped streaming body, and the retry policy
// arXiv asks for: 429/503 honour Retry-After (else 30 s, 60 s) with at most
// two retries; other 5xx one retry after 30 s; 403/404 never retried.
async function arxivGet(url, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new SourceError("NO_FETCH", "fetch is unavailable");
  const gate = options.gate || { run: (task) => task() };
  const maxBytes = options.maxBytes || DEFAULT_LIMITS.maxDownloadBytes;
  const signal = options.signal;
  const delays = options.retryDelays || [30000, 60000];
  const headers = { "User-Agent": options.userAgent || "PaperReader (personal desktop reader)", Accept: "*/*" };
  // A transfer that stalls (no response headers, or no body bytes for a while)
  // must not hold the shared arXiv gate until the job's watchdog fires: it is
  // aborted and treated as a network error, so the retry/next-origin logic
  // applies. Neither Electron's net.fetch nor Node's fetch time out by default.
  const headersTimeoutMs = options.headersTimeoutMs == null ? 45000 : options.headersTimeoutMs;
  const idleTimeoutMs = options.idleTimeoutMs == null ? 60000 : options.idleTimeoutMs;
  const wholeBodyTimeoutMs = Math.max(idleTimeoutMs, options.wholeBodyTimeoutMs == null ? 600000 : options.wholeBodyTimeoutMs);
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  let retries = 0;
  for (;;) {
    const outcome = await gate.run(async () => {
      if (signal && signal.aborted) throw abortError(signal);
      const attempt = new AbortController();
      let stalled = "";
      let timer = null;
      const arm = (ms, kind) => {
        clearTimeout(timer);
        timer = ms > 0 ? setTimeout(() => {
          stalled = kind;
          attempt.abort();
        }, ms) : null;
      };
      const forward = () => attempt.abort(signal.reason);
      if (signal) signal.addEventListener("abort", forward, { once: true });
      // Job cancel wins; then a stall becomes a (retryable) network error.
      const stallOrAbort = () => {
        if (signal && signal.aborted) throw abortError(signal);
        if (!stalled) return null;
        const seconds = Math.round((stalled === "headers" ? headersTimeoutMs : stalled === "body" ? wholeBodyTimeoutMs : idleTimeoutMs) / 1000);
        return {
          networkError: Object.assign(
            new Error(stalled === "headers" ? `arXiv ${seconds} 秒内没有响应` : `arXiv 传输停滞（${seconds} 秒没有收到数据）`),
            { code: "STALLED" }
          ),
        };
      };
      try {
        let response;
        arm(headersTimeoutMs, "headers");
        try {
          response = await untilAborted(fetchImpl(url, { headers, redirect: "follow", signal: attempt.signal }), attempt.signal);
        } catch (error) {
          return stallOrAbort() || { networkError: error };
        }
        arm(idleTimeoutMs, "idle");
        if (response.ok) {
          let body;
          try {
            body = await readBodyLimited(response, maxBytes, attempt.signal, {
              onData: (received, declared) => {
                arm(idleTimeoutMs, "idle");
                if (onProgress) {
                  try {
                    onProgress(received, declared);
                  } catch {}
                }
              },
              onWholeBody: () => arm(wholeBodyTimeoutMs, "body"),
            });
          } catch (error) {
            const stall = stallOrAbort();
            if (stall) return stall;
            // A connection dropped mid-body is a network failure (retried once),
            // not a programming error; size limits and aborts stay as they are.
            if (error instanceof SourceError || (error && error.code === "ABORTED")) throw error;
            return { networkError: error };
          }
          const filename = filenameFromDisposition(response.headers.get("content-disposition"));
          return {
            ok: {
              body,
              status: response.status,
              url: response.url || url,
              contentType: (response.headers.get("content-type") || "").toLowerCase(),
              filename,
              version: servedVersion(filename),
            },
          };
        }
        const status = response.status;
        const retryAfter = response.headers.get("retry-after");
        const html = status === 403 || status === 404 || status === 410
          ? await untilAborted(readErrorText(response), attempt.signal).catch(() => "")
          : "";
        if (signal && signal.aborted) throw abortError(signal);
        if (!html) {
          try {
            if (response.body && typeof response.body.cancel === "function") response.body.cancel().catch(() => {});
          } catch {}
        }
        return { status, retryAfter, html };
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", forward);
      }
    }, signal);

    if (outcome.ok) return outcome.ok;
    if (outcome.networkError) {
      if (retries >= (options.networkRetries == null ? 1 : options.networkRetries)) {
        throw new SourceError("NETWORK", `无法连接 arXiv：${outcome.networkError.message || outcome.networkError}`, { cause: outcome.networkError });
      }
      retries++;
      await sleep(options.networkRetryMs == null ? 10000 : options.networkRetryMs, signal);
      continue;
    }
    const { status } = outcome;
    if (status === 403 && options.gate && typeof options.gate.block === "function" && options.onForbidden) {
      options.onForbidden();
    }
    // The server's Retry-After travels with the error, for callers that retry themselves.
    const retryAfter = outcome.retryAfter ? { retryAfterMs: retryAfterMs(outcome.retryAfter, 0) } : {};
    if (status === 429 || status === 503) {
      if (retries >= delays.length) throw new SourceError("ARXIV_RATE_LIMITED", `arXiv 暂时限流（HTTP ${status}），请稍后再试`, { status, ...retryAfter });
      const wait = retryAfterMs(outcome.retryAfter, delays[retries]);
      retries++;
      await sleep(wait, signal);
      continue;
    }
    if (status >= 500 && retries < 1 && delays.length) {
      retries++;
      await sleep(delays[0], signal);
      continue;
    }
    throw Object.assign(classifyArxivError(status, outcome.html), retryAfter);
  }
}

function srcUrl(arxivId, origin = ARXIV_ORIGIN) {
  if (!isArxivId(arxivId)) throw new SourceError("BAD_ID", `not an arXiv id: ${arxivId}`);
  return `${origin}/src/${arxivId}`;
}

function pdfUrl(arxivId, origin = ARXIV_ORIGIN) {
  if (!isArxivId(arxivId)) throw new SourceError("BAD_ID", `not an arXiv id: ${arxivId}`);
  return `${origin}/pdf/${arxivId}`;
}

// GET the same path from each arXiv host in turn (see ARXIV_ORIGINS). Earlier
// hosts get no network retry of their own: a failure moves straight on.
async function arxivGetFromOrigins(urlFor, options = {}) {
  const origins = Array.isArray(options.origins) && options.origins.length ? options.origins : ARXIV_ORIGINS;
  let lastError = null;
  for (let i = 0; i < origins.length; i++) {
    const last = i === origins.length - 1;
    try {
      return await arxivGet(urlFor(origins[i]), { ...options, networkRetries: last ? options.networkRetries : 0 });
    } catch (error) {
      if (!last && error && error.code === "NETWORK") {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

async function fetchEprint(arxivId, options = {}) {
  srcUrl(arxivId); // validates the id before any request
  return arxivGetFromOrigins((origin) => srcUrl(arxivId, origin), options);
}

async function fetchPdf(arxivId, options = {}) {
  pdfUrl(arxivId);
  const result = await arxivGetFromOrigins((origin) => pdfUrl(arxivId, origin), options);
  if (detectFormat(result.body) !== "pdf") {
    throw new SourceError("ARXIV_NOT_PDF", "arXiv did not return a PDF");
  }
  return result;
}

// Why a PDF download failed, as a short stable word (stored in meta.json).
function pdfFailureReason(error) {
  switch (error && error.code) {
    case "NETWORK":
      return "network";
    case "ARXIV_RATE_LIMITED":
      return "rate-limited";
    case "ARXIV_HTTP":
      return error.status >= 500 ? "server-error" : "http-error";
    case "ARXIV_NOT_FOUND":
    case "ARXIV_WITHDRAWN":
    case "NO_SOURCE":
      return "not-found";
    case "SOURCE_NOT_PUBLIC":
      return "forbidden";
    case "ARXIV_NOT_PDF":
      return "not-pdf";
    case "DOWNLOAD_TOO_LARGE":
      return "too-large";
    default:
      return "error";
  }
}

const TRANSIENT_PDF_FAILURES = new Set(["network", "rate-limited", "server-error"]);
// A 403 or an HTML page instead of the PDF can also be a CDN or proxy block of
// the exit IP during a burst: tried again, but at most this many times.
const LIMITED_PDF_FAILURES = new Set(["forbidden", "not-pdf"]);
const LIMITED_PDF_RETRIES = 2;
const PDF_RETRY_BACKOFF_MS = Object.freeze([10000, 30000, 60000, 120000]);

// arXiv's PDF as an optional extra: transient failures (network errors and
// stalls, 429, 5xx) are retried with backoff (a longer Retry-After wins) for
// as long as `budgetMs` allows, waiting at the shared gate included; a 403 or
// a non-PDF answer at most LIMITED_PDF_RETRIES times. Resolves
// { ok: true, body, attempts, ... } or { ok: false, reason, status, message,
// attempts } (reason: see pdfFailureReason, or "timeout" when the budget ran
// out mid-request); rejects only when `signal` aborts (ABORTED). The e-print
// download keeps its own policy (arxivGet): a 403 there means no source.
async function fetchPdfWithRetries(arxivId, options = {}) {
  pdfUrl(arxivId);
  const signal = options.signal;
  if (signal && signal.aborted) throw abortError(signal);
  const budgetMs = Math.max(0, options.budgetMs == null ? 10 * 60 * 1000 : options.budgetMs);
  const backoff = Array.isArray(options.backoffMs) && options.backoffMs.length ? options.backoffMs : PDF_RETRY_BACKOFF_MS;
  const deadline = Date.now() + budgetMs;
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), budgetMs);
  const forward = () => budget.abort();
  if (signal) signal.addEventListener("abort", forward, { once: true });
  let attempts = 0;
  let limited = 0;
  let last = null;
  const failed = (reason) => ({
    ok: false,
    reason,
    status: (last && last.status) || 0,
    message: String((last && last.message) || "").slice(0, 300),
    attempts,
  });
  try {
    for (;;) {
      attempts++;
      try {
        // No retries inside: this loop owns them (and their budget).
        const pdf = await fetchPdf(arxivId, { ...options, signal: budget.signal, networkRetries: 0, retryDelays: [] });
        return { ok: true, attempts, ...pdf };
      } catch (error) {
        if (signal && signal.aborted) throw abortError(signal);
        if (budget.signal.aborted) return failed("timeout");
        last = error;
      }
      const reason = pdfFailureReason(last);
      if (LIMITED_PDF_FAILURES.has(reason)) {
        if (++limited > LIMITED_PDF_RETRIES) return failed(reason);
      } else if (!TRANSIENT_PDF_FAILURES.has(reason)) return failed(reason);
      const wait = Math.max(backoff[Math.min(attempts - 1, backoff.length - 1)], Number(last.retryAfterMs) || 0);
      if (Date.now() + wait >= deadline) return failed(reason);
      try {
        await sleep(wait, budget.signal);
      } catch {
        if (signal && signal.aborted) throw abortError(signal);
        return failed(reason);
      }
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", forward);
  }
}

module.exports = {
  ARXIV_ORIGIN,
  ARXIV_ORIGINS,
  arxivGetFromOrigins,
  DEFAULT_LIMITS,
  SourceError,
  arxivGet,
  classifyArxivError,
  createArxivGate,
  detectFormat,
  fetchEprint,
  fetchPdf,
  fetchPdfWithRetries,
  filenameFromDisposition,
  isArxivId,
  parseOctal,
  parseTar,
  pdfFailureReason,
  pdfUrl,
  readBodyLimited,
  retryAfterMs,
  safeRelativePath,
  servedVersion,
  sleep,
  srcUrl,
  unpackEprint,
};
