// Safe access to files inside the Obsidian vault for the in-app note reader.
//
// Note text is written by an AI CLI from untrusted papers, so every path that
// comes out of a note (links, embeds) and every path the renderer names is
// treated as hostile. A file is only ever read or written when all of these
// hold, checked again on every request:
//   - the vault-relative path is lexically clean (no "..", no dot folders, no
//     drive letters, no Windows device names or alternate data streams);
//   - no component below the vault root is a symlink or junction;
//   - its real path is still inside the vault's real path and has no dot
//     segment (which also rules out 8.3 short-name aliases of dot folders);
//   - it is a regular file with a single hard link, within the size limit.
// Bytes are read through the handle those checks were made on.

const fs = require("fs");
const path = require("path");
const { lastReadMatch, READ_TAIL_BYTES } = require("./read-status");

const fsp = fs.promises;

const MAX_REL_LENGTH = 1024;
const MAX_SEGMENTS = 32;
const MAX_SEGMENT_LENGTH = 255;
const MAX_NOTE_BYTES = 2 * 1024 * 1024;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;

function fail(code, message, cause) {
  const error = new Error(message || code);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

// Lexical check only. Returns the path with "/" separators, or null.
function cleanVaultRel(input, platform = process.platform) {
  if (typeof input !== "string" || !input || input.length > MAX_REL_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(input)) return null;
  if (input.startsWith("/") || /^[a-zA-Z]:/.test(input)) return null;
  const segments = input.split("/");
  if (segments.length > MAX_SEGMENTS) return null;
  for (const segment of segments) {
    if (!segment || segment.startsWith(".") || segment.length > MAX_SEGMENT_LENGTH) return null;
    if (platform === "win32") {
      if (/[<>:"|?*]/.test(segment)) return null; // ":" also covers alternate data streams
      if (/[. ]$/.test(segment)) return null; // Windows drops trailing dots and spaces
      if (WINDOWS_DEVICE.test(segment)) return null;
    }
  }
  return segments.join("/");
}

// Windows and macOS volumes are case-insensitive by default: one file must map
// to one key there.
function caseKey(value, platform = process.platform) {
  const text = String(value == null ? "" : value);
  return platform === "win32" || platform === "darwin" ? text.toLowerCase() : text;
}

async function vaultRealpath(vaultPath) {
  if (typeof vaultPath !== "string" || !vaultPath.trim() || !path.isAbsolute(vaultPath)) throw fail("NO_VAULT");
  let real;
  try {
    real = await fsp.realpath(vaultPath);
    if (!(await fsp.stat(real)).isDirectory()) throw fail("NO_VAULT");
  } catch (error) {
    throw error && error.code === "NO_VAULT" ? error : fail("NO_VAULT", "vault is unavailable", error);
  }
  return real;
}

function fsFailure(error) {
  const code = error && error.code;
  if (code === "ENOENT" || code === "ENOTDIR") return fail("NOT_FOUND", "not found", error);
  if (code === "ELOOP") return fail("UNSAFE_PATH", "link in path", error);
  return fail("UNREADABLE", "file is unavailable", error);
}

// `rel` must already be clean (cleanVaultRel). `dirCache` (optional Map) lets
// one request skip repeated lstat calls for folders it has already walked.
async function resolveInsideVault(vaultReal, rel, options = {}) {
  const clean = cleanVaultRel(rel);
  if (!clean) throw fail("UNSAFE_PATH", "unsafe vault path");
  const dirCache = options.dirCache || null;
  const segments = clean.split("/");
  let current = vaultReal;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const last = i === segments.length - 1;
    // Exact path: in a case-sensitive folder "Dir" and "dir" are different
    // entries (one could be a link), so one must not vouch for the other.
    const key = current;
    if (!last && dirCache && dirCache.has(key)) continue;
    let st;
    try {
      st = await fsp.lstat(current);
    } catch (error) {
      throw fsFailure(error);
    }
    // Node reports Windows junctions as symbolic links too.
    if (st.isSymbolicLink()) throw fail("UNSAFE_PATH", "link in path");
    if (!last) {
      if (!st.isDirectory()) throw fail("NOT_FOUND", "not a folder");
      if (dirCache) dirCache.set(key, true);
    }
  }
  let real;
  try {
    // The native realpath returns the canonical spelling (letter case, long
    // names); fs.realpathSync would keep the caller's spelling.
    real = await fsp.realpath(current);
  } catch (error) {
    throw fsFailure(error);
  }
  const realRel = path.relative(vaultReal, real);
  if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) throw fail("UNSAFE_PATH", "outside the vault");
  const realSegments = realRel.split(path.sep);
  if (realSegments.some((segment) => !segment || segment.startsWith("."))) throw fail("UNSAFE_PATH", "hidden folder");
  return { real, rel: realSegments.join("/") };
}

// Opens a checked path and verifies what was opened. The caller closes the handle.
async function openRegular(real, maxBytes, options = {}) {
  let handle;
  try {
    handle = await fsp.open(real, options.write ? "r+" : "r");
  } catch (error) {
    throw fsFailure(error);
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink > 1) throw fail("UNSAFE_PATH", "not a plain file");
    if (st.size > maxBytes) throw fail("TOO_LARGE", "file exceeds the size limit");
    return { handle, st };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error && ["UNSAFE_PATH", "TOO_LARGE"].includes(error.code) ? error : fsFailure(error);
  }
}

async function readAll(handle, size) {
  const buffer = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return offset === size ? buffer : buffer.subarray(0, offset);
}

// ---------------------------------------------------------------------------
// The 已读 checkbox: the only write the reader ever makes to a note.

const readWrites = new Map(); // caseKey(real) -> tail of that file's write chain

// What to write for the current bytes of the note, or null when nothing changes.
function planReadWrite(buffer, read) {
  const text = buffer.toString("utf8");
  let match = lastReadMatch(text);
  let lineAt = 0;
  if (match) {
    lineAt = Buffer.byteLength(text.slice(0, match.index), "utf8");
    // Only the line the readers see counts (read-status.readStateOfTail): one
    // that starts within the last READ_TAIL_BYTES bytes. A line further up is
    // left alone and a new one is appended instead.
    if (lineAt < buffer.length - READ_TAIL_BYTES) match = null;
  }
  if (match) {
    if (match.checked === read) return null;
    const lineBytes = Buffer.from(match.line, "utf8");
    // Invalid UTF-8 earlier in the file would shift the offset: refuse.
    if (!buffer.subarray(lineAt, lineAt + lineBytes.length).equals(lineBytes)) throw fail("WRITE_CONFLICT");
    const bracketAt = lineAt + Buffer.byteLength(match.line.slice(0, match.line.indexOf("[") + 1), "utf8");
    return { at: bracketAt, bytes: Buffer.from(read ? "x" : " "), guardAt: lineAt, guard: lineBytes };
  }
  if (!read) return null; // nothing to uncheck
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const endsWithEol = /(?:\r\n|\n)$/.test(text);
  // The blank line keeps "---" from turning the last paragraph into a heading.
  const tail = `${endsWithEol ? eol : eol + eol}---${eol}- [x] ✅ 已读${eol}`;
  return { at: buffer.length, bytes: Buffer.from(tail, "utf8"), guardAt: buffer.length, guard: null };
}

async function writeReadFlag(real, read, hooks) {
  const { handle, st } = await openRegular(real, MAX_NOTE_BYTES, { write: true });
  try {
    let size = st.size;
    for (let attempt = 0; attempt < 2; attempt++) {
      const buffer = await readAll(handle, size);
      const plan = planReadWrite(buffer, read);
      if (!plan) return { ok: true, read, changed: false };
      if (hooks && hooks.beforeWrite) await hooks.beforeWrite(attempt);
      // Check right before writing that the bytes we are about to patch are
      // still the ones we read (Obsidian or OneDrive may write the note too).
      const now = await handle.stat();
      let unchanged = now.size === buffer.length;
      if (unchanged && plan.guard) {
        const probe = Buffer.alloc(plan.guard.length);
        const { bytesRead } = await handle.read(probe, 0, probe.length, plan.guardAt);
        unchanged = bytesRead === probe.length && probe.equals(plan.guard);
      }
      if (unchanged) {
        await handle.write(plan.bytes, 0, plan.bytes.length, plan.at);
        await handle.sync();
        return { ok: true, read, changed: true };
      }
      if (now.size > MAX_NOTE_BYTES) throw fail("TOO_LARGE");
      size = now.size;
    }
    throw fail("WRITE_CONFLICT");
  } catch (error) {
    if (error && ["WRITE_CONFLICT", "TOO_LARGE", "UNSAFE_PATH"].includes(error.code)) throw error;
    throw fail("WRITE_FAILED", "could not write the read flag", error);
  } finally {
    await handle.close().catch(() => {});
  }
}

// Sets or clears the trailing "- [ ] ✅ 已读" checkbox. Flips one byte in
// place (BOM, line endings and every other byte stay as they are) or, when the
// note has no such line and is being marked read, appends one.
async function setReadInFile(vaultReal, relNoExt, read, hooks) {
  const rel = cleanVaultRel(`${typeof relNoExt === "string" ? relNoExt : ""}.md`);
  if (!rel) throw fail("UNSAFE_PATH", "unsafe vault path");
  // Queue before the first await, so toggles apply in the order they were
  // requested (the path check itself is asynchronous).
  const key = caseKey(`${vaultReal}\u0000${rel}`);
  const previous = readWrites.get(key) || Promise.resolve();
  const run = previous.then(async () => {
    const { real } = await resolveInsideVault(vaultReal, rel);
    return writeReadFlag(real, !!read, hooks);
  });
  const tail = run.catch(() => {});
  readWrites.set(key, tail);
  tail.then(() => {
    if (readWrites.get(key) === tail) readWrites.delete(key);
  });
  return run;
}

module.exports = {
  MAX_NOTE_BYTES,
  caseKey,
  cleanVaultRel,
  openRegular,
  readAll,
  resolveInsideVault,
  setReadInFile,
  vaultRealpath,
};
