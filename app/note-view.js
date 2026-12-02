// Main-process data plane of the in-app note reader.
//
// The reader page (app://local/note-viewer.html, a sandboxed <webview> with no
// preload) asks for exactly these routes and nothing else:
//   notes/<token>/note.json      the note text plus a table of the targets it links to
//   notes/<token>/paper.pdf      the paper's own PDF (note folder, else the translation store)
//   notes/<token>/zh.pdf         the newest finished Chinese translation
//   notes/<token>/a/<asset id>   an image, PDF or text file the note itself references
// Tokens are 128-bit random handles minted here; asset ids exist only for files
// a note links to. No absolute path ever leaves the main process, and every
// request re-checks the file (vault-files.js) because notes are AI-written from
// untrusted papers.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");

const vaultFiles = require("./vault-files");
const noteLinks = require("./note-links");
const { readStateOfTail, READ_TAIL_BYTES } = require("./read-status");

const fsp = fs.promises;

const NOTE_ROUTE_RE = /^notes\/([a-f0-9]{32})\/(note\.json|paper\.pdf|zh\.pdf|a\/[a-f0-9]{16})$/;
const TOKEN_RE = /^[a-f0-9]{32}$/;
const MODERN_ID = /^\d{4}\.\d{4,5}$/;
const OLD_ID = /^[a-z][a-z0-9.-]*\/\d{7}$/;
// arXiv-named PDFs: "2401.12345v2.pdf", old style "hep-th_9901001v1.pdf".
const PDF_ID_RE = /^(\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*_\d{7})(v\d+)?\.pdf$/i;
const ID_IN_TEXT_RE = /(\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[A-Z]{2})?\/\d{7})(v\d+)?/i;

const MiB = 1024 * 1024;
const DEFAULT_LIMITS = Object.freeze({
  noteBytes: 2 * MiB,
  textServeBytes: 2 * MiB, // larger text files are cut (at a UTF-8 boundary)
  textFileBytes: 64 * MiB,
  textSniffBytes: 8 * 1024,
  imageBytes: 64 * MiB,
  bigImagePixels: 40e6,
  bigImageBytes: 20 * MiB,
  pdfBytes: 200 * MiB,
  assets: 2000,
  tokens: 16384,
  views: 256,
  imageMemo: 4096,
  buildTimeoutMs: 20000,
  parallel: 8,
  vaultTtlMs: 2000,
  imageHeadBytes: 64 * 1024,
  jpegHeadBytes: 512 * 1024,
  frontmatterBytes: 64 * 1024,
});

const STATUS = Object.freeze({
  NOT_FOUND: 404,
  UNSAFE_PATH: 404, // never reveal that a refused file exists
  EXPIRED: 404,
  NO_VAULT: 409,
  VAULT_CHANGED: 409,
  TOO_LARGE: 413,
  UNSUPPORTED: 415,
  UNREADABLE: 503,
  TIMEOUT: 503,
});

const BASE_HEADERS = Object.freeze({
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function sha16(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

// LRU on top of Map insertion order.
function touch(map, key, value, limit, onEvict) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const [oldKey, oldValue] = map.entries().next().value;
    map.delete(oldKey);
    if (onEvict) onEvict(oldKey, oldValue);
  }
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8" },
  });
}

function errorResponse(code) {
  const known = Object.prototype.hasOwnProperty.call(STATUS, code) ? code : "UNREADABLE";
  return jsonResponse(STATUS[known], { error: known === "NO_VAULT" ? "VAULT_CHANGED" : known });
}

// ---------------------------------------------------------------------------
// Image sniffing (pure; exported for tests)

function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG" && buf[4] === 0x0d && buf[5] === 0x0a) return "image/png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  const head6 = buf.toString("latin1", 0, 6);
  if (head6 === "GIF87a" || head6 === "GIF89a") return "image/gif";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// -> { w, h } (0 when the header does not say within the bytes read)
function imageSize(buf, type) {
  try {
    if (type === "image/png" && buf.length >= 24 && buf.toString("latin1", 12, 16) === "IHDR") {
      return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
    }
    if (type === "image/gif" && buf.length >= 10) return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
    if (type === "image/webp" && buf.length >= 30) {
      const chunk = buf.toString("latin1", 12, 16);
      if (chunk === "VP8X") return { w: 1 + buf.readUIntLE(24, 3), h: 1 + buf.readUIntLE(27, 3) };
      if (chunk === "VP8L" && buf[20] === 0x2f) {
        const bits = buf.readUInt32LE(21);
        return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >>> 14) & 0x3fff) };
      }
      if (chunk === "VP8 ") return { w: buf.readUInt16LE(26) & 0x3fff, h: buf.readUInt16LE(28) & 0x3fff };
    }
    if (type === "image/jpeg") {
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) {
          i += 1;
          continue;
        }
        const marker = buf[i + 1];
        if (marker === 0xff) {
          i += 1;
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan
        const length = buf.readUInt16BE(i + 2);
        const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (sof) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
        if (length < 2) break;
        i += 2 + length;
      }
    }
  } catch {}
  return { w: 0, h: 0 };
}

// Longest prefix of `buf` that does not end inside a UTF-8 sequence.
function utf8Prefix(buf) {
  let end = buf.length;
  let back = 0;
  while (end - back - 1 >= 0 && back < 3 && (buf[end - back - 1] & 0xc0) === 0x80) back += 1;
  const leadAt = end - back - 1;
  if (leadAt < 0) return buf.subarray(0, end);
  const lead = buf[leadAt];
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > back + 1 ? buf.subarray(0, leadAt) : buf.subarray(0, end);
}

function looksLikeText(buf) {
  if (buf.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf, { stream: true });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Note metadata (pure; exported for tests)

function unquoteYaml(value) {
  const v = String(value || "").trim();
  if (v.startsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.replace(/^"|"$/g, "");
    }
  }
  if (v.startsWith("'")) return v.replace(/^'|'$/g, "").replace(/''/g, "'");
  // A plain scalar ends at " #" (a comment). A fixed two-character search:
  // a backtracking pattern here is quadratic on long runs of spaces.
  const comment = v.search(/\s#/);
  return comment >= 0 ? v.slice(0, comment).trimEnd() : v;
}

// The few frontmatter scalars main needs: title and arxiv.
function frontmatterFields(text) {
  const out = {};
  const head = String(text || "").slice(0, DEFAULT_LIMITS.frontmatterBytes);
  const lines = head.split(/\r\n|\n|\r/);
  if (!lines.length || lines[0].trim() !== "---") return out;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) break;
    const match = /^(title|arxiv|arxiv_id|arxivId)\s*:\s*(.*)$/.exec(lines[i]);
    if (match && !(match[1].toLowerCase().startsWith("arxiv") && out.arxiv) && !(match[1] === "title" && out.title)) {
      out[match[1] === "title" ? "title" : "arxiv"] = unquoteYaml(match[2]);
    }
  }
  return out;
}

function cleanTitle(text) {
  return String(text || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
}

// The text of the first non-empty "# " heading, without a closing run of "#".
// A plain line scan: the note controls this text, and a regex with a lazy
// group and optional tails backtracks badly on long runs of spaces (the main
// process would freeze).
function firstH1(text) {
  const s = String(text || "");
  for (let at = 0; at < s.length; ) {
    let end = s.indexOf("\n", at);
    if (end < 0) end = s.length;
    if (s.startsWith("# ", at)) {
      let line = s.slice(at + 2, end).trim();
      let cut = line.length;
      while (cut > 0 && line[cut - 1] === "#") cut -= 1;
      if (cut < line.length && (cut === 0 || /\s/.test(line[cut - 1]))) line = line.slice(0, cut).trimEnd();
      if (line) return line;
    }
    at = end + 1;
  }
  return "";
}

function noteTitle(text, fields, stem) {
  if (fields.title) {
    const title = cleanTitle(fields.title);
    if (title) return title;
  }
  const h1 = cleanTitle(firstH1(text));
  if (h1) return h1;
  return cleanTitle(stem) || "笔记";
}

// "arXiv:2401.12345v2", "https://arxiv.org/abs/hep-th/9901001" -> { base, versioned }
function parseArxivRef(value) {
  // Real values are short; the cap keeps the id search linear on long ones.
  const match = ID_IN_TEXT_RE.exec(String(value || "").slice(0, 256));
  if (!match) return null;
  const base = match[1].toLowerCase();
  if (!MODERN_ID.test(base) && !OLD_ID.test(base)) return null;
  return { base, versioned: match[2] ? `${base}${match[2].toLowerCase()}` : "" };
}

function pdfIdOf(name) {
  const match = PDF_ID_RE.exec(name);
  if (!match) return null;
  const base = match[1].toLowerCase().replace("_", "/");
  return { base, version: match[2] ? Number(match[2].slice(1)) : 0, versioned: match[2] ? base + match[2].toLowerCase() : base };
}

// ---------------------------------------------------------------------------

function createNoteView(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
  const getVaultPath = typeof options.getVaultPath === "function" ? options.getVaultPath : () => "";
  const getScan = typeof options.getScan === "function" ? options.getScan : async () => ({});
  const translations = options.translations || {};
  const randomHex = typeof options.randomHex === "function" ? options.randomHex : (n) => crypto.randomBytes(n).toString("hex");
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  const tokens = new Map(); // token -> { real, rel, vaultReal }
  const byKey = new Map(); // caseKey(real) -> token
  const views = new Map(); // token -> View
  const building = new Map(); // token -> Promise<View>
  const imageMemo = new Map(); // real|mtime|size -> { type, w, h }
  const scanIndexes = new WeakMap(); // scan result -> { byName, rels }
  let vaultCache = null; // { path, real, at }
  let generation = 0;

  async function currentVault() {
    const vaultPath = getVaultPath();
    if (vaultCache && vaultCache.path === vaultPath && now() - vaultCache.at < limits.vaultTtlMs) return vaultCache.real;
    const real = await vaultFiles.vaultRealpath(vaultPath);
    vaultCache = { path: vaultPath, real, at: now() };
    return real;
  }

  // Tokens and asset ids are keyed by the exact real path: on case-insensitive
  // volumes realpath already gives the one canonical spelling, and in a
  // case-sensitive folder "Note.md" and "note.md" are different files.
  function mintToken(entry) {
    const key = entry.real;
    const existing = byKey.get(key);
    if (existing && tokens.has(existing)) {
      touch(tokens, existing, entry, limits.tokens, evictToken);
      return existing;
    }
    let token;
    do token = randomHex(16);
    while (!TOKEN_RE.test(token) || tokens.has(token));
    touch(tokens, token, entry, limits.tokens, evictToken);
    byKey.set(key, token);
    return token;
  }

  function evictToken(token, entry) {
    const key = entry.real;
    if (byKey.get(key) === token) byKey.delete(key);
    views.delete(token);
  }

  async function safeScan(force) {
    try {
      const scan = await getScan(!!force);
      return scan && typeof scan === "object" ? scan : {};
    } catch {
      return {};
    }
  }

  // Checks that a token still names a note inside the current vault.
  async function checkedEntry(token) {
    const entry = tokens.get(token);
    if (!entry) throw fail("EXPIRED");
    let vaultReal;
    try {
      vaultReal = await currentVault();
    } catch {
      throw fail("VAULT_CHANGED");
    }
    if (vaultFiles.caseKey(vaultReal) !== vaultFiles.caseKey(entry.vaultReal)) throw fail("VAULT_CHANGED");
    const hit = await vaultFiles.resolveInsideVault(vaultReal, `${entry.rel}.md`);
    // In use: a token is evicted by last use, not by when it was made.
    if (tokens.get(token) === entry) touch(tokens, token, entry, limits.tokens, evictToken);
    return { entry, vaultReal, real: hit.real, rel: hit.rel.replace(/\.md$/i, "") };
  }

  async function readNote(real) {
    const { handle, st } = await vaultFiles.openRegular(real, limits.noteBytes);
    try {
      const buffer = await vaultFiles.readAll(handle, st.size);
      return { text: buffer.toString("utf8").replace(/^\uFEFF/, ""), st };
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function listFolder(real) {
    try {
      return await fsp.readdir(real, { withFileTypes: true });
    } catch {
      return [];
    }
  }

  // Paper context of a note: which arXiv paper it belongs to and its PDF.
  async function paperContext(vaultReal, noteRel, text, hintBaseId) {
    const fields = frontmatterFields(text);
    const noteDirRel = noteRel.includes("/") ? noteRel.slice(0, noteRel.lastIndexOf("/")) : "";
    const pdfs = [];
    if (noteDirRel) {
      const dirReal = path.join(vaultReal, ...noteDirRel.split("/"));
      for (const dirent of await listFolder(dirReal)) {
        if (dirent.isFile() && /\.pdf$/i.test(dirent.name) && !dirent.name.startsWith(".")) pdfs.push(dirent.name);
      }
    }
    const fromFront = parseArxivRef(fields.arxiv);
    const idPdfs = pdfs.map((name) => ({ name, id: pdfIdOf(name) })).filter((p) => p.id);
    const baseId = hintBaseId || (fromFront && fromFront.base) || (idPdfs[0] && idPdfs[0].id.base) || "";
    let paperPdf = null;
    if (baseId) {
      const own = idPdfs.filter((p) => p.id.base === baseId).sort((a, b) => b.id.version - a.id.version);
      if (own.length) paperPdf = own[0];
    }
    if (!paperPdf && pdfs.length === 1) paperPdf = { name: pdfs[0], id: pdfIdOf(pdfs[0]) };
    const meta = baseId && typeof translations.meta === "function" ? safeCall(() => translations.meta(baseId)) : null;
    const arxivId =
      (paperPdf && paperPdf.id && paperPdf.id.base === baseId && /v\d+$/.test(paperPdf.id.versioned) ? paperPdf.id.versioned : "") ||
      (fromFront && fromFront.base === baseId && fromFront.versioned) ||
      (meta && typeof meta.arxivId === "string" ? meta.arxivId : "") ||
      baseId;
    return {
      fields,
      baseId,
      arxivId,
      paperPdfRel: paperPdf ? `${noteDirRel}/${paperPdf.name}` : null,
      meta,
    };
  }

  function safeCall(fn) {
    try {
      return fn() || null;
    } catch {
      return null;
    }
  }

  function storeFile(kind, baseId) {
    const fn = kind === "zh" ? translations.zhFile : translations.origFile;
    if (!baseId || typeof fn !== "function") return null;
    const file = safeCall(() => fn(baseId));
    return typeof file === "string" && path.isAbsolute(file) ? file : null;
  }

  // The 已读 state by the App-wide rule (read-status.readStateOfTail).
  function readFlag(text) {
    const bytes = Buffer.from(String(text), "utf8");
    return readStateOfTail(bytes.subarray(Math.max(0, bytes.length - READ_TAIL_BYTES - 1)));
  }

  function zhLabel(meta) {
    if (!meta) return "";
    const version = /v(\d+)$/.exec(String(meta.arxivId || ""));
    const parts = [];
    if (version) parts.push(`v${version[1]}`);
    const untranslated = Number(meta.untranslated) || 0;
    if (untranslated > 0) parts.push(`${untranslated} 段未译`);
    return parts.join(" · ");
  }

  function infoFor(token, rel, text, st, ctx) {
    const read = readFlag(text);
    return {
      ok: true,
      token,
      title: noteTitle(text, ctx.fields, rel.split("/").pop()),
      baseId: ctx.baseId,
      arxivId: ctx.arxivId,
      rel,
      read,
      canToggleRead: read !== null || !!ctx.baseId,
      mtimeMs: Math.floor(st.mtimeMs),
      hasPdf: !!(ctx.paperPdfRel || storeFile("orig", ctx.baseId)),
      hasTranslation: !!storeFile("zh", ctx.baseId),
    };
  }

  // ---- view(selector) -----------------------------------------------------

  async function viewByRel(relNoExt, baseIdHint) {
    const vaultReal = await currentVault();
    const clean = vaultFiles.cleanVaultRel(`${relNoExt}.md`);
    if (!clean) throw fail("UNSAFE_PATH");
    const hit = await vaultFiles.resolveInsideVault(vaultReal, clean);
    if (!/\.md$/i.test(hit.real)) throw fail("NOT_FOUND");
    const rel = hit.rel.replace(/\.md$/i, "");
    const { text, st } = await readNote(hit.real);
    const token = mintToken({ real: hit.real, rel, vaultReal });
    const ctx = await paperContext(vaultReal, rel, text, baseIdHint);
    return infoFor(token, rel, text, st, ctx);
  }

  async function viewSelector(selector) {
    const s = selector && typeof selector === "object" ? selector : {};
    const baseId = typeof s.baseId === "string" && (MODERN_ID.test(s.baseId) || OLD_ID.test(s.baseId)) ? s.baseId : "";
    if (typeof s.token === "string") {
      if (!TOKEN_RE.test(s.token)) throw fail("INVALID_SELECTOR");
      const checked = await checkedEntry(s.token);
      let note;
      try {
        note = await readNote(checked.real);
      } catch (error) {
        // Too large to show: the shell can still open this note in Obsidian.
        if (error && error.code === "TOO_LARGE") return { ok: false, code: "TOO_LARGE", token: s.token, rel: checked.rel };
        throw error;
      }
      const ctx = await paperContext(checked.vaultReal, checked.rel, note.text, "");
      return infoFor(s.token, checked.rel, note.text, note.st, ctx);
    }
    if (typeof s.abs === "string") {
      const vaultReal = await currentVault();
      let real;
      try {
        real = await fsp.realpath(s.abs);
      } catch {
        throw fail("NOT_FOUND");
      }
      const rel = path.relative(vaultReal, real);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || !/\.md$/i.test(rel)) throw fail("UNSAFE_PATH");
      return viewByRel(rel.split(path.sep).join("/").replace(/\.md$/i, ""), baseId);
    }
    if (typeof s.rel === "string") {
      try {
        return await viewByRel(s.rel, baseId);
      } catch (error) {
        if (!(error && error.code === "NOT_FOUND" && baseId)) throw error;
        // The note may have been renamed or moved in Obsidian: rescan once.
        const scan = await safeScan(true);
        const moved = scan[baseId] && scan[baseId].rel;
        if (!moved || moved === s.rel) throw error;
        return viewByRel(moved, baseId);
      }
    }
    if (baseId) {
      let scan = await safeScan(false);
      if (!scan[baseId]) scan = await safeScan(true);
      if (!scan[baseId] || typeof scan[baseId].rel !== "string") throw fail("NOT_FOUND");
      return viewByRel(scan[baseId].rel, baseId);
    }
    throw fail("INVALID_SELECTOR");
  }

  async function view(selector) {
    try {
      return await viewSelector(selector);
    } catch (error) {
      const code = error && typeof error.code === "string" ? error.code : "UNREADABLE";
      const known = ["INVALID_SELECTOR", "NO_VAULT", "NOT_FOUND", "UNSAFE_PATH", "TOO_LARGE", "UNREADABLE", "EXPIRED", "VAULT_CHANGED"];
      return { ok: false, code: known.includes(code) ? code : "UNREADABLE" };
    }
  }

  // ---- link resolution ----------------------------------------------------

  function scanIndex(scan) {
    if (scanIndexes.has(scan)) return scanIndexes.get(scan);
    const byName = new Map();
    const rels = [];
    for (const entry of Object.values(scan)) {
      if (!entry || typeof entry.rel !== "string") continue;
      rels.push(entry.rel);
      const name = entry.rel.split("/").pop().toLowerCase();
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(entry.rel);
    }
    const index = { byName, rels };
    scanIndexes.set(scan, index);
    return index;
  }

  function noteCandidates(key, noteDirRel, scan) {
    const withExt = /\.md$/i.test(key) ? key : `${key}.md`;
    const out = [withExt];
    if (noteDirRel) out.push(`${noteDirRel}/${withExt}`);
    const stem = withExt.replace(/\.md$/i, "");
    const index = scanIndex(scan);
    if (!stem.includes("/")) {
      const dateDir = noteDirRel.split("/")[0] || "";
      const hits = (index.byName.get(stem.toLowerCase()) || []).slice().sort((a, b) => {
        const sameA = a.split("/")[0] === dateDir ? 0 : 1;
        const sameB = b.split("/")[0] === dateDir ? 0 : 1;
        if (sameA !== sameB) return sameA - sameB;
        const da = a.split("/")[0];
        const db = b.split("/")[0];
        if (da !== db) return da < db ? 1 : -1; // newest date folder first
        return a < b ? -1 : a > b ? 1 : 0;
      });
      for (const rel of hits) out.push(`${rel}.md`);
    } else {
      const suffix = `/${stem.toLowerCase()}`;
      const hits = index.rels.filter((rel) => rel.toLowerCase().endsWith(suffix)).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
      for (const rel of hits) out.push(`${rel}.md`);
    }
    return out;
  }

  async function attachmentFolders(vaultReal, noteDirRel) {
    if (!noteDirRel) return [];
    const real = path.join(vaultReal, ...noteDirRel.split("/"), "attachments");
    const out = [];
    for (const dirent of await listFolder(real)) {
      if (dirent.isDirectory() && !dirent.name.startsWith(".")) out.push(dirent.name);
      if (out.length >= 20) break;
    }
    return out;
  }

  async function fileCandidates(kind, key, noteDirRel, vaultReal) {
    const out = [key];
    if (noteDirRel) out.push(`${noteDirRel}/${key}`);
    const parts = key.split("/");
    const name = parts[parts.length - 1];
    if (kind === "image" && noteDirRel) {
      const at = parts.lastIndexOf("attachments");
      if (at !== -1 && at < parts.length - 1) out.push(`${noteDirRel}/${parts.slice(at).join("/")}`);
      if (parts.length >= 2 && parseArxivRef(parts[parts.length - 2])) out.push(`${noteDirRel}/${parts.slice(-2).join("/")}`);
      if (parts.length === 1) {
        for (const folder of await attachmentFolders(vaultReal, noteDirRel)) out.push(`${noteDirRel}/attachments/${folder}/${name}`);
      }
    }
    if (kind === "pdf" && noteDirRel && parts.length === 1) out.push(`${noteDirRel}/${name}`);
    if (kind === "text" && noteDirRel && parts.length === 1) out.push(`${noteDirRel}/code/${name}`);
    return Array.from(new Set(out));
  }

  async function firstHit(vaultReal, candidates, maxBytes, dirCache) {
    for (const candidate of candidates) {
      const clean = vaultFiles.cleanVaultRel(candidate);
      if (!clean) continue;
      let hit;
      try {
        hit = await vaultFiles.resolveInsideVault(vaultReal, clean, { dirCache });
      } catch {
        continue;
      }
      try {
        const opened = await vaultFiles.openRegular(hit.real, maxBytes);
        return { ...hit, handle: opened.handle, st: opened.st };
      } catch (error) {
        if (error && error.code === "TOO_LARGE") return { ...hit, tooLarge: true };
      }
    }
    return null;
  }

  async function readHead(handle, bytes) {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  }

  function assetId(kind, real) {
    return sha16(`${kind}\u0000${real}`);
  }

  async function imageInfo(handle, st, real) {
    const memoKey = `${real}|${st.mtimeMs}|${st.size}`;
    const memo = imageMemo.get(memoKey);
    if (memo) {
      touch(imageMemo, memoKey, memo, limits.imageMemo);
      return memo;
    }
    let head = await readHead(handle, Math.min(st.size, limits.imageHeadBytes));
    const type = sniffImage(head);
    let size = { w: 0, h: 0 };
    if (type) {
      size = imageSize(head, type);
      if (type === "image/jpeg" && !size.w && st.size > head.length) {
        head = await readHead(handle, Math.min(st.size, limits.jpegHeadBytes));
        size = imageSize(head, type);
      }
    }
    const info = { type, w: size.w, h: size.h };
    touch(imageMemo, memoKey, info, limits.imageMemo);
    return info;
  }

  async function resolveTarget(key, ctx, assets) {
    const kind = noteLinks.classifyKey(key);
    if (kind === "unsupported") return { k: "unsupported", n: key.split("/").pop().slice(0, 200) };
    const { vaultReal, noteDirRel, scan, dirCache, paperPdfKey } = ctx;
    if (kind === "note") {
      const hit = await firstHit(vaultReal, noteCandidates(key, noteDirRel, scan), limits.noteBytes, dirCache);
      if (!hit) return { k: "missing" };
      if (hit.handle) await hit.handle.close().catch(() => {});
      if (!/\.md$/i.test(hit.real)) return { k: "missing" };
      const token = mintToken({ real: hit.real, rel: hit.rel.replace(/\.md$/i, ""), vaultReal });
      return { k: "note", t: token };
    }
    const maxBytes = kind === "image" ? limits.imageBytes : kind === "pdf" ? limits.pdfBytes : limits.textFileBytes;
    const hit = await firstHit(vaultReal, await fileCandidates(kind, key, noteDirRel, vaultReal), maxBytes, dirCache);
    if (!hit) return { k: "missing" };
    const name = path.basename(hit.real).slice(0, 200);
    if (hit.tooLarge) return { k: "unsupported", n: name };
    try {
      if (kind === "image") {
        const info = await imageInfo(hit.handle, hit.st, hit.real);
        if (!info.type) return { k: "unsupported", n: name };
        const a = assetId("img", hit.real);
        if (!registerAsset(assets, a, { kind: "img", rel: hit.rel })) return { k: "missing" };
        const big = info.w * info.h > limits.bigImagePixels || hit.st.size > limits.bigImageBytes;
        return { k: "img", a, w: info.w, h: info.h, big };
      }
      if (kind === "pdf") {
        const head = await readHead(hit.handle, 5);
        if (head.toString("latin1") !== "%PDF-") return { k: "unsupported", n: name };
        const a = assetId("pdf", hit.real);
        if (!registerAsset(assets, a, { kind: "pdf", rel: hit.rel })) return { k: "missing" };
        return { k: "pdf", a, own: !!paperPdfKey && vaultFiles.caseKey(hit.rel) === paperPdfKey, n: name };
      }
      const head = await readHead(hit.handle, Math.min(hit.st.size, limits.textSniffBytes));
      if (!looksLikeText(head)) return { k: "unsupported", n: name };
      const a = assetId("text", hit.real);
      if (!registerAsset(assets, a, { kind: "text", rel: hit.rel })) return { k: "missing" };
      return { k: "text", a, n: name, b: hit.st.size, trunc: hit.st.size > limits.textServeBytes };
    } finally {
      await hit.handle.close().catch(() => {});
    }
  }

  function registerAsset(assets, id, asset) {
    if (assets.has(id)) return true;
    if (assets.size >= limits.assets) return false;
    assets.set(id, asset);
    return true;
  }

  async function mapLimit(items, parallel, fn) {
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(parallel, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        try {
          results[index] = await fn(items[index]);
        } catch {
          results[index] = { k: "missing" };
        }
      }
    });
    await Promise.all(workers);
    return results;
  }

  // ---- note.json ------------------------------------------------------------

  async function buildView(token, gen) {
    const checked = await checkedEntry(token);
    const { text, st } = await readNote(checked.real);
    const ctx = await paperContext(checked.vaultReal, checked.rel, text, "");
    const scan = await safeScan(false);
    const noteDirRel = checked.rel.includes("/") ? checked.rel.slice(0, checked.rel.lastIndexOf("/")) : "";
    const assets = new Map();
    const { keys, truncated } = noteLinks.collectTargets(text);
    const resolveCtx = {
      vaultReal: checked.vaultReal,
      noteDirRel,
      scan,
      dirCache: new Map(),
      paperPdfKey: ctx.paperPdfRel ? vaultFiles.caseKey(ctx.paperPdfRel) : "",
    };
    const resolved = await mapLimit(keys, limits.parallel, (key) => resolveTarget(key, resolveCtx, assets));
    const info = infoFor(token, checked.rel, text, st, ctx);
    const view = {
      gen,
      vaultReal: checked.vaultReal,
      rel: checked.rel,
      baseId: ctx.baseId,
      paperPdfRel: ctx.paperPdfRel,
      assets,
      json: {
        v: 1,
        title: info.title,
        baseId: ctx.baseId,
        arxivId: ctx.arxivId,
        docKey: sha16(`${vaultFiles.caseKey(checked.vaultReal)}\u0000${vaultFiles.caseKey(checked.rel)}`),
        read: info.read,
        canToggleRead: info.canToggleRead,
        mtimeMs: info.mtimeMs,
        bytes: st.size,
        text,
        paper: { orig: info.hasPdf, zh: info.hasTranslation, zhLabel: info.hasTranslation ? zhLabel(ctx.meta) : "" },
        links: keys.map((key, i) => [key, resolved[i]]),
        linksTruncated: truncated,
      },
    };
    // A build that started before an invalidate() never replaces a newer one.
    const current = views.get(token);
    if (!current || current.gen <= gen) touch(views, token, view, limits.views);
    return view;
  }

  function withTimeout(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(fail("TIMEOUT")), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function viewFor(token, { fresh }) {
    const cached = views.get(token);
    if (!fresh && cached && cached.gen === generation) return Promise.resolve(cached);
    // Join a build in flight only if it started after the last invalidate():
    // an older one may have read the note before it changed.
    const inflight = building.get(token);
    if (inflight && inflight.gen === generation) return inflight.promise;
    const entry = { gen: generation, promise: null };
    entry.promise = withTimeout(buildView(token, entry.gen), limits.buildTimeoutMs).finally(() => {
      if (building.get(token) === entry) building.delete(token);
    });
    building.set(token, entry);
    return entry.promise;
  }

  // ---- file responses ---------------------------------------------------------

  async function openForServe(real, maxBytes) {
    const opened = await vaultFiles.openRegular(real, maxBytes);
    return opened;
  }

  function streamResponse(handle, st, contentType, extraHeaders) {
    const stream = handle.createReadStream({ start: 0, end: Math.max(0, st.size - 1), autoClose: true });
    if (!st.size) {
      stream.destroy();
      return new Response(new Uint8Array(0), { status: 200, headers: { ...BASE_HEADERS, "content-type": contentType, ...extraHeaders } });
    }
    return new Response(Readable.toWeb(stream), {
      status: 200,
      headers: { ...BASE_HEADERS, "content-type": contentType, "content-length": String(st.size), ...extraHeaders },
    });
  }

  async function servePdf(real, inVault) {
    let opened;
    try {
      opened = inVault ? await openForServe(real, limits.pdfBytes) : await openStoreFile(real, limits.pdfBytes);
    } catch (error) {
      return errorResponse(error && error.code);
    }
    let head;
    try {
      head = await readHead(opened.handle, 5);
    } catch {
      // e.g. a OneDrive placeholder that fails to download: retry later
      await opened.handle.close().catch(() => {});
      return errorResponse("UNREADABLE");
    }
    if (head.toString("latin1") !== "%PDF-") {
      await opened.handle.close().catch(() => {});
      return errorResponse("UNSUPPORTED");
    }
    return streamResponse(opened.handle, opened.st, "application/pdf");
  }

  // Files of the translation store (outside the vault, owned by the app).
  async function openStoreFile(file, maxBytes) {
    let st;
    try {
      st = await fsp.lstat(file);
    } catch {
      throw fail("NOT_FOUND");
    }
    if (st.isSymbolicLink() || !st.isFile()) throw fail("NOT_FOUND");
    let handle;
    try {
      handle = await fsp.open(file, "r");
    } catch {
      throw fail("UNREADABLE");
    }
    const live = await handle.stat();
    if (!live.isFile() || live.size > maxBytes) {
      await handle.close().catch(() => {});
      throw fail(live.isFile() ? "TOO_LARGE" : "NOT_FOUND");
    }
    return { handle, st: live };
  }

  async function serveAsset(view, id) {
    const asset = view.assets.get(id);
    if (!asset) return errorResponse("NOT_FOUND");
    let hit;
    try {
      hit = await vaultFiles.resolveInsideVault(view.vaultReal, asset.rel);
    } catch (error) {
      return errorResponse(error && error.code);
    }
    if (asset.kind === "pdf") return servePdf(hit.real, true);
    const maxBytes = asset.kind === "img" ? limits.imageBytes : limits.textFileBytes;
    let opened;
    try {
      opened = await openForServe(hit.real, maxBytes);
    } catch (error) {
      return errorResponse(error && error.code);
    }
    const { handle, st } = opened;
    if (asset.kind === "img") {
      let head;
      try {
        head = await readHead(handle, Math.min(st.size, 64));
      } catch {
        await handle.close().catch(() => {});
        return errorResponse("UNREADABLE");
      }
      const type = sniffImage(head);
      if (!type) {
        await handle.close().catch(() => {});
        return errorResponse("UNSUPPORTED");
      }
      return streamResponse(handle, st, type);
    }
    try {
      const cut = Math.min(st.size, limits.textServeBytes);
      const buffer = await readHead(handle, cut);
      if (!looksLikeText(buffer.subarray(0, Math.min(buffer.length, limits.textSniffBytes)))) return errorResponse("UNSUPPORTED");
      const body = st.size > limits.textServeBytes ? utf8Prefix(buffer) : buffer;
      const extra = st.size > limits.textServeBytes ? { "x-paperreader-truncated": "1" } : {};
      return new Response(body, { status: 200, headers: { ...BASE_HEADERS, "content-type": "text/plain; charset=utf-8", ...extra } });
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function handle(rel, method) {
    const match = NOTE_ROUTE_RE.exec(typeof rel === "string" ? rel : "");
    if (!match) return errorResponse("NOT_FOUND");
    if (String(method || "GET").toUpperCase() !== "GET") {
      return new Response(JSON.stringify({ error: "METHOD_NOT_ALLOWED" }), {
        status: 405,
        headers: { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", allow: "GET" },
      });
    }
    const [, token, route] = match;
    try {
      if (route === "note.json") {
        const fresh = await viewFor(token, { fresh: true });
        return jsonResponse(200, fresh.json);
      }
      const current = await viewFor(token, { fresh: false });
      // The note itself must still be valid (and in the same vault).
      await checkedEntry(token);
      // `return await` keeps read errors inside this try, so they become the
      // JSON error responses instead of a failed fetch.
      if (route === "paper.pdf") {
        let fromVault = null;
        if (current.paperPdfRel) {
          try {
            const hit = await vaultFiles.resolveInsideVault(current.vaultReal, current.paperPdfRel);
            fromVault = await servePdf(hit.real, true);
            if (fromVault.ok) return fromVault;
          } catch {}
        }
        // The note folder's PDF is gone or unreadable: arXiv's copy in the
        // translation store, if there is one.
        const stored = storeFile("orig", current.baseId);
        if (stored) return await servePdf(stored, false);
        return fromVault || errorResponse("NOT_FOUND");
      }
      if (route === "zh.pdf") {
        const stored = storeFile("zh", current.baseId);
        return stored ? await servePdf(stored, false) : errorResponse("NOT_FOUND");
      }
      return await serveAsset(current, route.slice(2));
    } catch (error) {
      return errorResponse(error && error.code);
    }
  }

  // Cached views are rebuilt on their next request (tokens stay valid).
  function invalidate() {
    generation += 1;
    vaultCache = null;
  }

  return Object.freeze({ view, handle, invalidate });
}

module.exports = {
  DEFAULT_LIMITS,
  NOTE_ROUTE_RE,
  createNoteView,
  frontmatterFields,
  imageSize,
  noteTitle,
  parseArxivRef,
  pdfIdOf,
  sniffImage,
  utf8Prefix,
};
