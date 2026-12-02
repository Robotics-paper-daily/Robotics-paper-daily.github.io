// Persistent store for finished translations.
//
//   <root>/<dirName>/
//     meta.json          status, model, timings, stats, view token
//     zh.pdf             the translated paper
//     original.pdf       arXiv's PDF (for side-by-side reading; optional)
//     build.log          tail of the last XeLaTeX log
//     segments.json      translation cache (content-hash → tagged text)
//
// <root> is <userData>/translations (NOT paper-cache, which is swept at start).
// dirName is the versioned arXiv id with "/" → "_" (old-style ids).
// Each output gets an unguessable token used by the app:// route, so pages in
// the shared session cannot enumerate translations by arXiv id.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const META = "meta.json";
const SAFE_DIR = /^[A-Za-z0-9._-]{1,80}$/;
const FILE_NAMES = new Set(["zh.pdf", "original.pdf"]);
const TOKEN_RE = /^[a-f0-9]{32}$/;

function isToken(token) {
  return typeof token === "string" && TOKEN_RE.test(token);
}

function dirNameFor(arxivId) {
  const name = String(arxivId || "").replace(/\//g, "_");
  if (!SAFE_DIR.test(name) || name.startsWith(".")) throw Object.assign(new Error(`bad arXiv id: ${arxivId}`), { code: "BAD_ID" });
  return name;
}

function baseIdOf(arxivId) {
  return String(arxivId || "").replace(/v\d+$/i, "");
}

function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    // "wx" only fails with EEXIST when the temp name is taken: never delete a file we did not create.
    if (!error || error.code !== "EEXIST") {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    throw error;
  }
}

function copyFileAtomic(src, dest) {
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.copyFileSync(src, tmp);
  try {
    fs.renameSync(tmp, dest);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

// Deletes a tree without ever following a link. fs.rmSync's link handling
// differs between Node builds: on Windows, Electron 43.3.0 (Node 24.18.1)
// recurses into directory junctions and deletes the target's files.
function removeTree(target) {
  let stat;
  try {
    stat = fs.lstatSync(target);
  } catch (error) {
    if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return;
    throw error;
  }
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) removeTree(path.join(target, name));
    fs.rmdirSync(target);
    return;
  }
  try {
    fs.unlinkSync(target); // files, symlinks and junctions: removes the link, not its target
  } catch (error) {
    if (!stat.isSymbolicLink()) throw error;
    fs.rmdirSync(target); // a directory symlink that unlink refuses
  }
}

class TranslationStore {
  constructor(root) {
    if (!root || !path.isAbsolute(root)) throw new Error("translation store root must be absolute");
    this.root = root;
    this._tokens = new Map(); // token -> dirName
    this._indexed = false;
  }

  ensureRoot() {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("translation store root is not a plain directory");
    return this.root;
  }

  dirFor(arxivId) {
    return path.join(this.root, dirNameFor(arxivId));
  }

  ensureDir(arxivId) {
    this.ensureRoot();
    const dir = this.dirFor(arxivId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("translation directory is not a plain directory");
    return dir;
  }

  readMeta(arxivId) {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(this.dirFor(arxivId), META), "utf8"));
      return meta && typeof meta === "object" ? meta : null;
    } catch {
      return null;
    }
  }

  writeMeta(arxivId, meta) {
    const dir = this.ensureDir(arxivId);
    const previous = this.readMeta(arxivId) || {};
    // The store owns tokens: keep a well-formed stored one, otherwise mint a new one.
    const token = isToken(previous.token) ? previous.token : crypto.randomBytes(16).toString("hex");
    const next = { ...previous, ...meta, token, arxivId, baseId: baseIdOf(arxivId), updatedAt: new Date().toISOString() };
    writeFileAtomic(path.join(dir, META), JSON.stringify(next, null, 2));
    this._tokens.set(token, dirNameFor(arxivId));
    return next;
  }

  installFile(arxivId, name, srcPath) {
    if (!FILE_NAMES.has(name)) throw new Error(`unexpected output name: ${name}`);
    const dir = this.ensureDir(arxivId);
    copyFileAtomic(srcPath, path.join(dir, name));
    return path.join(dir, name);
  }

  writeText(arxivId, name, text) {
    if (!/^(?:build\.log|segments\.json)$/.test(name)) throw new Error(`unexpected store file: ${name}`);
    const dir = this.ensureDir(arxivId);
    writeFileAtomic(path.join(dir, name), text);
  }

  readJson(arxivId, name) {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dirFor(arxivId), name), "utf8"));
    } catch {
      return null;
    }
  }

  // All finished translations (status "done" with a zh.pdf on disk).
  list() {
    let names = [];
    try {
      names = fs.readdirSync(this.root, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink()).map((d) => d.name);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!SAFE_DIR.test(name)) continue;
      let meta;
      try {
        meta = JSON.parse(fs.readFileSync(path.join(this.root, name, META), "utf8"));
      } catch {
        continue;
      }
      if (!meta || meta.status !== "done" || !isToken(meta.token)) continue;
      let expected = null;
      try {
        expected = dirNameFor(meta.arxivId || "x");
      } catch {}
      if (expected !== name) continue;
      if (!fs.existsSync(path.join(this.root, name, "zh.pdf"))) continue;
      this._tokens.set(meta.token, name);
      out.push(meta);
    }
    this._indexed = true;
    return out;
  }

  // Latest finished translation per base id (newest version first).
  byBaseIds(baseIds) {
    const wanted = new Set((baseIds || []).map((b) => String(b)));
    const best = new Map();
    for (const meta of this.list()) {
      if (!wanted.has(meta.baseId)) continue;
      const v = Number((/v(\d+)$/.exec(meta.arxivId) || [0, 0])[1]);
      const prev = best.get(meta.baseId);
      const pv = prev ? Number((/v(\d+)$/.exec(prev.arxivId) || [0, 0])[1]) : -1;
      if (!prev || v > pv) best.set(meta.baseId, meta);
    }
    return best;
  }

  // Resolve app://local/translations/<token>/<name> to a file path, or null.
  resolveToken(token, name) {
    if (!isToken(token) || !FILE_NAMES.has(name)) return null;
    if (!this._tokens.has(token) && !this._indexed) this.list();
    let dirName = this._tokens.get(token);
    if (!dirName) {
      this.list();
      dirName = this._tokens.get(token);
    }
    if (!dirName) return null;
    const file = path.join(this.root, dirName, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
    } catch {
      return null;
    }
    return file;
  }

  remove(arxivId) {
    const dir = this.dirFor(arxivId);
    const meta = this.readMeta(arxivId);
    if (meta && meta.token) this._tokens.delete(meta.token);
    removeTree(dir);
  }
}

module.exports = { TranslationStore, baseIdOf, dirNameFor, writeFileAtomic };
