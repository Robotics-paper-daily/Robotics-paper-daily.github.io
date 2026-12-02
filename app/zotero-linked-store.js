// Safely materialise an arXiv PDF in Zotero's Linked Attachment Base Directory.
//
// This module deliberately knows nothing about Zotero's database.  The caller
// supplies the configured attachment root and can use the returned
// `attachments:<filename>` path when creating a linked-file attachment.

const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_STALE_TEMP_AGE_MS = 24 * 60 * 60 * 1000;
const TEMP_FILE_PATTERN = /^\.paperreader-zotero-\d+-[0-9a-f]{24}\.tmp$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PDF_CONTENT_TYPE = /^application\/pdf(?:\s*;|\s*$)/i;
const MODERN_ID = /^\d{4}\.\d{4,5}(?:v[1-9]\d*)?$/i;
const OLD_ID = /^[a-z][a-z0-9.-]*\/\d{7}(?:v[1-9]\d*)?$/i;
// A translation copy is named after the versioned arXiv id (with "/" already
// flattened to "_") plus ".zh.pdf". ".zh" is outside the arXiv id grammar, so
// this can never be the filename of an original.
const TRANSLATION_FILENAME = /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*_\d{7})(?:v[1-9]\d*)?\.zh\.pdf$/i;
const LOCAL_COPY_CHUNK_BYTES = 1024 * 1024;
// A stalled transfer (no bytes for this long) is aborted and, when the caller
// allows retries, started again; a slow but steady download is never cut off.
const DEFAULT_IDLE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_RETRY_DELAY_MS = 2 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 1000;
const MAX_DOWNLOAD_RETRIES = 10;
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

class ZoteroLinkedStoreError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "ZoteroLinkedStoreError";
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new ZoteroLinkedStoreError(code, message, cause ? { cause } : undefined);
}

// Only the canonical HTTPS arxiv.org PDF endpoint is accepted.  In particular,
// look-alike domains and subdomains (including export.arxiv.org) are rejected.
function parseArxivPdfUrl(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch (err) {
    fail("INVALID_URL", "A valid arXiv PDF URL is required", err);
  }

  if (
    url.protocol !== "https:" ||
    url.hostname !== "arxiv.org" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    fail("INVALID_URL", "Only canonical https://arxiv.org/pdf/... URLs are allowed");
  }

  const match = /^\/pdf\/(.+?)(?:\.pdf)?$/.exec(url.pathname);
  const id = match && match[1];
  if (!id || (!MODERN_ID.test(id) && !OLD_ID.test(id))) {
    fail("INVALID_URL", "The URL is not a canonical arXiv PDF URL");
  }

  // URL.pathname retains percent escapes.  Rejecting anything outside the ID
  // grammar also prevents encoded separators and traversal from becoming a
  // filename later.
  const filename = `${id.replace("/", "_")}.pdf`;
  return { url, id, filename };
}

async function resolveAttachmentRoot(root) {
  if (typeof root !== "string" || !root.trim() || !path.isAbsolute(root)) {
    fail("INVALID_ROOT", "The linked-attachment root must be a configured absolute directory");
  }

  let realRoot;
  try {
    realRoot = await fsp.realpath(root);
    const stat = await fsp.stat(realRoot);
    if (!stat.isDirectory()) fail("INVALID_ROOT", "The linked-attachment root is not a directory");
  } catch (err) {
    if (err instanceof ZoteroLinkedStoreError) throw err;
    fail("INVALID_ROOT", "The linked-attachment root is unavailable", err);
  }
  return realRoot;
}

function childPath(realRoot, filename) {
  const target = path.resolve(realRoot, filename);
  const relative = path.relative(realRoot, target);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    fail("PATH_ESCAPE", "The destination would escape the linked-attachment root");
  }
  return target;
}

async function sweepStaleTemps(options = {}) {
  const {
    root,
    minAgeMs = DEFAULT_STALE_TEMP_AGE_MS,
    now = Date.now(),
  } = options;
  if (!Number.isFinite(minAgeMs) || minAgeMs < 0 || !Number.isFinite(now)) {
    fail("INVALID_SWEEP_OPTIONS", "The stale-temp age and current time must be valid numbers");
  }

  const realRoot = await resolveAttachmentRoot(root);
  const cutoff = now - minAgeMs;
  let names;
  try {
    names = await fsp.readdir(realRoot);
  } catch (err) {
    fail("TEMP_SWEEP_FAILED", "Could not inspect stale linked-attachment temps", err);
  }

  let removed = 0;
  let skipped = 0;
  for (const name of names) {
    // Unrelated OneDrive/Zotero files are outside the sweep's universe and do
    // not affect either counter.
    if (!TEMP_FILE_PATTERN.test(name)) continue;
    const target = childPath(realRoot, name);
    let first;
    try {
      first = await fsp.lstat(target);
    } catch {
      skipped++;
      continue;
    }
    if (first.isSymbolicLink() || !first.isFile() || !(first.mtimeMs < cutoff)) {
      skipped++;
      continue;
    }

    // Narrow the lstat/unlink race: only unlink if a second lstat still sees
    // the same stale ordinary file. unlink itself never follows a symlink.
    try {
      const second = await fsp.lstat(target);
      if (
        second.isSymbolicLink() ||
        !second.isFile() ||
        !(second.mtimeMs < cutoff) ||
        second.dev !== first.dev ||
        second.ino !== first.ino
      ) {
        skipped++;
        continue;
      }
      await fsp.unlink(target);
      removed++;
    } catch {
      skipped++;
    }
  }
  return { removed, skipped };
}

function headersGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : null;
}

function abortError(signal) {
  const reason = signal && signal.reason;
  return reason instanceof Error ? reason : new Error("aborted");
}

// Settle with `promise`, or reject as soon as `signal` aborts. Keeps a fetch
// or body read that ignores its signal from hanging the download.
function raceAbort(promise, signal) {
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
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

// Retry-After (delta-seconds or HTTP date) in ms, capped; null when absent.
function retryAfterMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) return null;
  return Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS);
}

async function fetchPdfResponse({ url, id, fetchImpl, signal, maxRedirects, onActivity }) {
  let current = url;
  for (let redirects = 0; ; redirects++) {
    let response;
    try {
      response = await raceAbort(
        fetchImpl(current.href, {
          method: "GET",
          redirect: "manual",
          signal,
          headers: { Accept: "application/pdf" },
        }),
        signal
      );
    } catch (err) {
      if (signal && signal.aborted) fail("DOWNLOAD_ABORTED", "The PDF download was aborted", err);
      fail("DOWNLOAD_INTERRUPTED", "The PDF download was interrupted", err);
    }
    if (typeof onActivity === "function") onActivity();

    if (!response || typeof response.status !== "number") {
      fail("INVALID_RESPONSE", "The PDF server returned an invalid response");
    }

    // A fetch implementation may ignore redirect:'manual'.  response.url lets
    // us still validate the effective destination before consuming any bytes.
    if (response.url) {
      const effective = parseArxivPdfUrl(response.url);
      if (effective.id.toLowerCase() !== id.toLowerCase()) {
        fail("REDIRECT_ID_MISMATCH", "The arXiv redirect changed the requested paper");
      }
    }

    if (!REDIRECT_STATUSES.has(response.status)) return response;
    if (redirects >= maxRedirects) fail("TOO_MANY_REDIRECTS", "Too many arXiv redirects");

    const location = headersGet(response.headers, "location");
    if (!location) fail("INVALID_REDIRECT", "The arXiv redirect did not include a destination");
    let next;
    try {
      next = new URL(location, current);
    } catch (err) {
      fail("INVALID_REDIRECT", "The arXiv redirect destination is invalid", err);
    }
    const parsed = parseArxivPdfUrl(next.href);
    if (parsed.id.toLowerCase() !== id.toLowerCase()) {
      fail("REDIRECT_ID_MISMATCH", "The arXiv redirect changed the requested paper");
    }
    current = parsed.url;
  }
}

async function writeAll(handle, chunk) {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
    if (!bytesWritten) fail("WRITE_FAILED", "Could not write the downloaded PDF");
    offset += bytesWritten;
  }
}

function httpError(response) {
  const err = new ZoteroLinkedStoreError("HTTP_ERROR", `arXiv returned HTTP ${response.status}`);
  err.status = response.status;
  err.retryAfterMs = retryAfterMs(headersGet(response.headers, "retry-after"));
  return err;
}

async function downloadToTemp({ response, tempPath, maxBytes, controller, onActivity }) {
  if (response.status < 200 || response.status >= 300) throw httpError(response);
  const contentType = headersGet(response.headers, "content-type") || "";
  if (!PDF_CONTENT_TYPE.test(contentType)) {
    fail("NOT_PDF", "arXiv did not return a PDF content type");
  }
  const rawLength = headersGet(response.headers, "content-length");
  if (rawLength !== null && rawLength !== undefined && rawLength !== "") {
    const contentLength = Number(rawLength);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      controller.abort();
      fail("TOO_LARGE", "The PDF exceeds the configured size limit");
    }
  }
  if (!response.body || typeof response.body[Symbol.asyncIterator] !== "function") {
    fail("INVALID_RESPONSE", "The PDF response has no readable body");
  }

  let handle;
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  let finished = false;
  const hash = crypto.createHash("sha256");
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    handle = await fsp.open(tempPath, "wx", 0o600);
    for (;;) {
      const step = await raceAbort(iterator.next(), controller.signal);
      if (step.done) break;
      if (typeof onActivity === "function") onActivity();
      const value = step.value;
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      if (!chunk.length) continue;
      if (bytes + chunk.length > maxBytes) {
        controller.abort();
        fail("TOO_LARGE", "The PDF exceeds the configured size limit");
      }
      if (prefix.length < 5) prefix = Buffer.concat([prefix, chunk.subarray(0, 5 - prefix.length)]);
      await writeAll(handle, chunk);
      hash.update(chunk);
      bytes += chunk.length;
    }
    finished = true;
    if (prefix.length < 5 || !prefix.equals(Buffer.from("%PDF-"))) {
      fail("NOT_PDF", "The downloaded file does not have a PDF header");
    }
    await handle.sync();
    await handle.close();
    handle = null;
    return { bytes, sha256: hash.digest("hex") };
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {}
    }
    if (!finished && typeof iterator.return === "function") {
      // Release the body without waiting on it: a stalled source may never settle.
      try {
        Promise.resolve(iterator.return()).catch(() => {});
      } catch {}
    }
    if (err instanceof ZoteroLinkedStoreError) throw err;
    if (controller.signal.aborted) fail("DOWNLOAD_ABORTED", "The PDF download was aborted", err);
    fail("DOWNLOAD_INTERRUPTED", "The PDF download was interrupted", err);
  }
}

async function inspectExisting(filePath, expected) {
  let lstat;
  try {
    lstat = await fsp.lstat(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return { state: "missing" };
    fail("DESTINATION_UNAVAILABLE", "Could not inspect an existing attachment", err);
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    fail("UNSAFE_EXISTING_FILE", "The attachment destination is not a regular non-symlink file");
  }
  if (lstat.size !== expected.bytes) return { state: "different" };

  const noFollow = fs.constants.O_NOFOLLOW || 0;
  let handle;
  try {
    handle = await fsp.open(filePath, fs.constants.O_RDONLY | noFollow);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== expected.bytes) return { state: "different" };
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (position < stat.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - position), position);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    if (position !== stat.size) return { state: "different" };
    return { state: hash.digest("hex") === expected.sha256 ? "same" : "different" };
  } catch (err) {
    fail("DESTINATION_UNAVAILABLE", "Could not verify an existing attachment", err);
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {}
    }
  }
}

function validateSavedFilename(filename) {
  if (
    typeof filename !== "string" ||
    !filename ||
    !filename.trim() ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    /[\0-\x1f\x7f]/.test(filename) ||
    path.basename(filename) !== filename ||
    path.win32.basename(filename) !== filename
  ) {
    fail("INVALID_FILENAME", "The saved PDF filename must be a safe flat filename");
  }
  return filename;
}

// Re-check the exact bytes after an external cloud-confirmation step. This is
// intentionally a fresh realpath/lstat/open/hash pass: callers must not assume
// that the path verified during the initial write is still the same object.
async function verifySavedPdf(options = {}) {
  const { root, filename: rawFilename, bytes, sha256 } = options;
  const filename = validateSavedFilename(rawFilename);
  if (!Number.isSafeInteger(bytes) || bytes < 0 || !/^[0-9a-f]{64}$/i.test(String(sha256 || ""))) {
    fail("INVALID_SAVED_FILE", "Valid saved PDF size and SHA-256 metadata are required");
  }

  const realRoot = await resolveAttachmentRoot(root);
  const target = childPath(realRoot, filename);
  const result = await inspectExisting(target, {
    bytes,
    sha256: String(sha256).toLowerCase(),
  });
  if (result.state === "missing") {
    fail("SAVED_FILE_MISSING", "The saved PDF is no longer present");
  }
  if (result.state !== "same") {
    fail("SAVED_FILE_CHANGED", "The saved PDF changed after it was written");
  }
  return { ok: true };
}

async function commitWithoutOverwrite(tempPath, destination) {
  try {
    // A hard-link is an atomic no-replace commit on the same filesystem.  The
    // temporary name is removed only after the final name is visible.
    await fsp.link(tempPath, destination);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    // Some cloud-backed filesystems do not support hard links. COPYFILE_EXCL
    // preserves the essential no-overwrite guarantee in that case.
    if (err && ["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "EMLINK"].includes(err.code)) {
      try {
        await fsp.copyFile(tempPath, destination, fs.constants.COPYFILE_EXCL);
        const handle = await fsp.open(destination, "r");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        return true;
      } catch (copyErr) {
        if (copyErr && copyErr.code === "EEXIST") return false;
        fail("COMMIT_FAILED", "Could not commit the linked attachment", copyErr);
      }
    }
    fail("COMMIT_FAILED", "Could not commit the linked attachment", err);
  }
}

async function syncDirectory(directory) {
  let handle;
  try {
    handle = await fsp.open(directory, "r");
    await handle.sync();
  } catch {
    // Directory fsync is unavailable on some platforms. The file itself has
    // already been fsynced, so this is a best-effort durability enhancement.
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {}
    }
  }
}

async function placeDownloadedFile({ realRoot, requestedFilename, tempPath, bytes, sha256 }) {
  const expected = { bytes, sha256 };
  const primary = childPath(realRoot, requestedFilename);

  for (;;) {
    const current = await inspectExisting(primary, expected);
    if (current.state === "same") return { state: "reused", filename: requestedFilename };
    if (current.state === "missing") {
      if (await commitWithoutOverwrite(tempPath, primary)) {
        await syncDirectory(realRoot);
        return { state: "stored", filename: requestedFilename };
      }
      continue; // Lost a race; verify the winner instead of overwriting it.
    }
    break;
  }

  const extension = path.extname(requestedFilename);
  const stem = requestedFilename.slice(0, -extension.length);
  const hashedFilename = `${stem}.${sha256}${extension}`;
  const hashed = childPath(realRoot, hashedFilename);
  for (;;) {
    const current = await inspectExisting(hashed, expected);
    if (current.state === "same") return { state: "reused", filename: hashedFilename };
    if (current.state === "different") {
      fail("HASH_CONFLICT", "A different file already occupies the content-addressed attachment path");
    }
    if (await commitWithoutOverwrite(tempPath, hashed)) {
      await syncDirectory(realRoot);
      return { state: "stored-with-hash", filename: hashedFilename };
    }
  }
}

function newTempPath(realRoot) {
  const tempName = `.paperreader-zotero-${process.pid}-${crypto.randomBytes(12).toString("hex")}.tmp`;
  return childPath(realRoot, tempName);
}

async function removeTemp(tempPath) {
  try {
    await fsp.unlink(tempPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      // A stale private temp is safer than risking removal of anything else.
    }
  }
}

function isRetryableDownloadError(err) {
  if (!(err instanceof ZoteroLinkedStoreError)) return false;
  if (err.code === "DOWNLOAD_INTERRUPTED") return true;
  if (err.code === "DOWNLOAD_ABORTED") return err.stalled === true;
  if (err.code === "HTTP_ERROR") return RETRYABLE_HTTP_STATUSES.has(err.status);
  return false;
}

// Wait between attempts; the caller's signal cuts the wait short.
function waitBeforeRetry(ms, signal) {
  return new Promise((resolve, reject) => {
    const aborted = () =>
      new ZoteroLinkedStoreError("DOWNLOAD_ABORTED", "The PDF download was aborted");
    if (signal && signal.aborted) {
      reject(aborted());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

// One download attempt into `tempPath`. The idle timer restarts whenever a
// response or a body chunk arrives; when it fires, the attempt is aborted and
// reported as a stalled DOWNLOAD_ABORTED (retryable), unlike a caller abort.
async function downloadAttempt({ parsed, tempPath, fetchImpl, maxBytes, maxRedirects, signal, idleTimeoutMs }) {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal && signal.reason);
  if (signal) {
    if (signal.aborted) forwardAbort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }
  let stalled = false;
  let idleTimer = null;
  let completed = false;
  const activity = () => {
    if (!idleTimeoutMs) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      stalled = true;
      controller.abort(new Error(`no data for ${idleTimeoutMs} ms`));
    }, idleTimeoutMs);
  };
  try {
    if (controller.signal.aborted) fail("DOWNLOAD_ABORTED", "The PDF download was aborted");
    activity();
    const response = await fetchPdfResponse({
      url: parsed.url,
      id: parsed.id,
      fetchImpl,
      signal: controller.signal,
      maxRedirects,
      onActivity: activity,
    });
    if (response.status < 200 || response.status >= 300) throw httpError(response);
    const downloaded = await downloadToTemp({
      response,
      tempPath,
      maxBytes,
      controller,
      onActivity: activity,
    });
    completed = true;
    return downloaded;
  } catch (err) {
    if (stalled && !(signal && signal.aborted)) {
      const stall = new ZoteroLinkedStoreError(
        "DOWNLOAD_ABORTED",
        `The PDF download stalled (no data for ${Math.round(idleTimeoutMs / 1000)} s)`,
        { cause: err }
      );
      stall.stalled = true;
      throw stall;
    }
    throw err;
  } finally {
    clearTimeout(idleTimer);
    if (signal) signal.removeEventListener("abort", forwardAbort);
    // Release a response that was not read to the end (HTTP error, size
    // limit, stall, broken stream).
    if (!completed && !controller.signal.aborted) controller.abort();
  }
}

/**
 * Download a canonical arXiv PDF into the linked-attachment root.
 *
 * options:
 *   root, url, fetchImpl, maxBytes, maxRedirects - as before;
 *   signal        - caller cancellation (never retried);
 *   idleTimeoutMs - abort an attempt that receives nothing for this long
 *                   (default 60 s; 0 disables). Replaces a total timeout, so a
 *                   large PDF on a slow link is not cut off;
 *   retries       - extra attempts after a network failure, a stall or an HTTP
 *                   408/425/429/5xx (default 0, at most 10). Each waits
 *                   Retry-After or a jittered exponential delay;
 *   retryDelayMs  - base of that delay (default 2 s; each wait is capped at 60 s);
 *   onRetry       - optional ({ attempt, code, status, waitMs }) => void before
 *                   each wait, for diagnostics; it cannot change the download.
 * Every attempt writes its own private temp file, removed on every path.
 */
async function saveArxivPdf(options = {}) {
  const {
    root,
    url: rawUrl,
    fetchImpl = globalThis.fetch,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = 5,
    signal,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    retries = 0,
    retryDelayMs = DEFAULT_RETRY_DELAY_MS,
    onRetry,
  } = options;
  if (typeof fetchImpl !== "function") fail("FETCH_UNAVAILABLE", "No PDF fetch implementation is available");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 5) {
    fail("INVALID_LIMIT", "The PDF size limit must be an integer of at least five bytes");
  }
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    fail("INVALID_LIMIT", "The redirect limit must be a non-negative integer");
  }
  if (idleTimeoutMs !== null && (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0)) {
    fail("INVALID_LIMIT", "The idle timeout must be a non-negative integer number of milliseconds");
  }
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > MAX_DOWNLOAD_RETRIES) {
    fail("INVALID_LIMIT", `The retry count must be an integer from 0 to ${MAX_DOWNLOAD_RETRIES}`);
  }
  if (typeof retryDelayMs !== "number" || !Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    fail("INVALID_LIMIT", "The retry delay must be a non-negative number of milliseconds");
  }

  const parsed = parseArxivPdfUrl(rawUrl);
  const realRoot = await resolveAttachmentRoot(root);
  await sweepStaleTemps({ root: realRoot });

  for (let attempt = 0; ; attempt++) {
    if (signal && signal.aborted) fail("DOWNLOAD_ABORTED", "The PDF download was aborted");
    const tempPath = newTempPath(realRoot);
    let wait = null;
    try {
      const downloaded = await downloadAttempt({
        parsed,
        tempPath,
        fetchImpl,
        maxBytes,
        maxRedirects,
        signal,
        idleTimeoutMs: idleTimeoutMs || 0,
      });
      const placed = await placeDownloadedFile({
        realRoot,
        requestedFilename: parsed.filename,
        tempPath,
        ...downloaded,
      });
      return {
        ok: true,
        state: placed.state,
        filename: placed.filename,
        zoteroPath: `attachments:${placed.filename}`,
        bytes: downloaded.bytes,
        sha256: downloaded.sha256,
      };
    } catch (err) {
      if (attempt >= retries || !isRetryableDownloadError(err) || (signal && signal.aborted)) {
        throw err;
      }
      const exponential = Math.min(MAX_RETRY_DELAY_MS, retryDelayMs * 2 ** attempt);
      wait = err.retryAfterMs != null
        ? err.retryAfterMs
        : Math.round(exponential / 2 + (exponential / 2) * Math.random());
      if (typeof onRetry === "function") {
        try {
          onRetry({ attempt: attempt + 1, code: err.code, status: err.status || null, waitMs: wait });
        } catch {}
      }
    } finally {
      await removeTemp(tempPath);
    }
    await waitBeforeRetry(wait, signal);
  }
}

// Open a local PDF for copying. lstat runs first so a symlink (or a Windows
// junction) is refused without being followed. O_NOFOLLOW does not exist on
// Windows, so the opened handle must also prove that it is the very file
// lstat saw: a path swapped in between is reported instead of being copied.
// File ids exceed 2^53 on NTFS, hence the exact BigInt comparison.
async function openLocalSource(sourcePath, maxBytes) {
  if (typeof sourcePath !== "string" || !sourcePath || !path.isAbsolute(sourcePath)) {
    fail("SOURCE_UNAVAILABLE", "The local PDF must be given as an absolute file path");
  }
  let before;
  try {
    before = await fsp.lstat(sourcePath, { bigint: true });
  } catch (err) {
    fail("SOURCE_UNAVAILABLE", "The local PDF is missing or cannot be inspected", err);
  }
  if (before.isSymbolicLink() || !before.isFile()) {
    fail("SOURCE_UNAVAILABLE", "The local PDF is not a regular non-symlink file");
  }

  let handle;
  try {
    handle = await fsp.open(sourcePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    fail("SOURCE_UNAVAILABLE", "The local PDF cannot be opened", err);
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (
      !opened.isFile() ||
      (before.ino !== 0n && opened.ino !== before.ino) ||
      (before.dev !== 0n && opened.dev !== before.dev)
    ) {
      fail("SOURCE_CHANGED", "The local PDF was replaced while it was being opened");
    }
    if (opened.size > BigInt(maxBytes)) {
      fail("TOO_LARGE", "The PDF exceeds the configured size limit");
    }
    return { handle, size: Number(opened.size) };
  } catch (err) {
    try {
      await handle.close();
    } catch {}
    if (err instanceof ZoteroLinkedStoreError) throw err;
    fail("SOURCE_UNAVAILABLE", "The local PDF cannot be inspected", err);
  }
}

// Byte-for-byte copy of an opened source into a private temp, hashing and
// checking the PDF header on the way. `size` is the length fstat reported:
// reading more or fewer bytes means the file changed under the copy.
async function copyLocalSourceToTemp({ source, size, tempPath }) {
  const commitFailed = (err) =>
    fail("COMMIT_FAILED", "Could not write the temporary copy of the local PDF", err);
  let temp;
  try {
    try {
      temp = await fsp.open(tempPath, "wx", 0o600);
    } catch (err) {
      commitFailed(err);
    }
    const hash = crypto.createHash("sha256");
    const buffer = Buffer.allocUnsafe(LOCAL_COPY_CHUNK_BYTES);
    const header = Buffer.from("%PDF-");
    let bytes = 0;
    let prefix = Buffer.alloc(0);
    for (;;) {
      let bytesRead;
      try {
        ({ bytesRead } = await source.read(buffer, 0, buffer.length, bytes));
      } catch (err) {
        fail("SOURCE_UNAVAILABLE", "The local PDF cannot be read", err);
      }
      if (!bytesRead) break;
      if (bytes + bytesRead > size) {
        fail("SOURCE_CHANGED", "The local PDF grew while it was being copied");
      }
      const chunk = buffer.subarray(0, bytesRead);
      if (prefix.length < header.length) {
        prefix = Buffer.concat([prefix, chunk.subarray(0, header.length - prefix.length)]);
        if (prefix.length === header.length && !prefix.equals(header)) {
          fail("SOURCE_NOT_PDF", "The local file does not have a PDF header");
        }
      }
      try {
        await writeAll(temp, chunk);
      } catch (err) {
        commitFailed(err);
      }
      hash.update(chunk);
      bytes += bytesRead;
    }
    if (bytes !== size) {
      fail("SOURCE_CHANGED", "The local PDF changed size while it was being copied");
    }
    if (!prefix.equals(header)) {
      fail("SOURCE_NOT_PDF", "The local file does not have a PDF header");
    }
    try {
      await temp.sync();
      await temp.close();
    } catch (err) {
      commitFailed(err);
    }
    temp = null;
    return { bytes, sha256: hash.digest("hex") };
  } finally {
    if (temp) {
      try {
        await temp.close();
      } catch {}
    }
  }
}

// Store a finished local PDF (the Chinese translation kept in the App's own
// translation store) next to the originals. The bytes are always copied
// through a private temp and committed with the same no-overwrite rules as a
// download: reuse identical bytes, fall back to a content-addressed name, or
// stop. The source is never hard-linked into the root, so OneDrive's
// placeholder conversion cannot reach back into the translation store.
async function saveLocalPdf(options = {}) {
  const { root, sourcePath, filename: rawFilename, maxBytes = DEFAULT_MAX_BYTES } = options;
  const filename = validateSavedFilename(rawFilename);
  if (!TRANSLATION_FILENAME.test(filename)) {
    fail("INVALID_FILENAME", "A translation attachment must be named <arXiv id>.zh.pdf");
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 5) {
    fail("INVALID_LIMIT", "The PDF size limit must be an integer of at least five bytes");
  }

  const realRoot = await resolveAttachmentRoot(root);
  await sweepStaleTemps({ root: realRoot });
  const tempName = `.paperreader-zotero-${process.pid}-${crypto.randomBytes(12).toString("hex")}.tmp`;
  const tempPath = childPath(realRoot, tempName);

  let source = null;
  try {
    const opened = await openLocalSource(sourcePath, maxBytes);
    source = opened.handle;
    const copied = await copyLocalSourceToTemp({ source, size: opened.size, tempPath });
    // Release the translation store's file before the commit and before the
    // caller's potentially long cloud-confirmation wait.
    const finished = source;
    source = null;
    try {
      await finished.close();
    } catch {}
    const placed = await placeDownloadedFile({
      realRoot,
      requestedFilename: filename,
      tempPath,
      ...copied,
    });
    return {
      ok: true,
      state: placed.state,
      filename: placed.filename,
      zoteroPath: `attachments:${placed.filename}`,
      bytes: copied.bytes,
      sha256: copied.sha256,
    };
  } finally {
    if (source) {
      try {
        await source.close();
      } catch {}
    }
    try {
      await fsp.unlink(tempPath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        // A stale private temp is safer than risking removal of anything else.
      }
    }
  }
}

module.exports = {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_STALE_TEMP_AGE_MS,
  MAX_DOWNLOAD_RETRIES,
  ZoteroLinkedStoreError,
  parseArxivPdfUrl,
  saveArxivPdf,
  saveLocalPdf,
  sweepStaleTemps,
  verifySavedPdf,
};
