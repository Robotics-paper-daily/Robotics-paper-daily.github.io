// Scan the LOCAL vault for already-read papers. A note folder is
// <vault>/<date>/<title>/ containing <title>.md (+ usually <id>.pdf). We map
// each note's base arxiv id → { rel: vault-relative path (no extension), read:
// bool } so the app can open the existing note AND show the manual 已读 state
// (the checkbox at the note's end). readdir + a small tail-read per note (the
// checkbox line), plus a small head-read when the folder has no arXiv-named PDF.
// Cross-device is the user's own Obsidian sync — we only ever read this machine.

const fs = require("fs");
const path = require("path");
const { readStateOfTail, READ_TAIL_BYTES } = require("./read-status");

// "2401.12345v2.pdf", old style "hep-th_9901001v1.pdf" (the "/" of the id
// cannot appear in a file name).
const PDF_ID_RE = /^(\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*_\d{7})(?:v\d+)?\.pdf$/i;
const FRONT_ID_RE = /(\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[A-Za-z]{2})?\/\d{7})(?:v\d+)?/i;

function baseArxivId(id) {
  return id ? String(id).replace(/v\d+$/i, "") : null;
}

function readBytes(p, n, fromEnd, raw) {
  let fd;
  try {
    fd = fs.openSync(p, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(n, size);
    const buf = Buffer.alloc(len);
    if (len) fs.readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
    return raw ? buf : buf.toString("utf8");
  } catch {
    return raw ? Buffer.alloc(0) : "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

// Read the last `n` bytes of a file (the 已读 checkbox is the note's last line),
// so we don't slurp whole 30KB notes just to check one line.
function readTailBytes(p, n) {
  return readBytes(p, n, true, true);
}

function readHead(p, n) {
  return readBytes(p, n, false);
}

// The `arxiv:` value of the note's frontmatter, as a lower-case base id.
function frontmatterArxivId(head) {
  const lines = String(head || "").replace(/^\uFEFF/, "").split(/\r\n|\n|\r/);
  if ((lines[0] || "").trim() !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)\s*$/.test(lines[i])) break;
    const field = /^(?:arxiv|arxiv_id|arxivId)\s*:\s*(.*)$/.exec(lines[i]);
    if (field) {
      const id = FRONT_ID_RE.exec(field[1]);
      return id ? id[1].toLowerCase() : null;
    }
  }
  return null;
}

// Which paper a note folder belongs to: an arXiv-named PDF first, then the
// note's frontmatter, then (as before) the stem of any PDF in the folder.
function folderPaperId(files, notePath) {
  for (const file of files) {
    const match = PDF_ID_RE.exec(file);
    if (match) return match[1].toLowerCase().replace("_", "/");
  }
  const fromFront = frontmatterArxivId(readHead(notePath, 2048));
  if (fromFront) return fromFront;
  const pdf = files.find((f) => /\.pdf$/i.test(f));
  return pdf ? baseArxivId(pdf.replace(/\.pdf$/i, "")) : null;
}

function scanReadPapers(vaultPath) {
  const out = {};
  if (!vaultPath) return out;
  let top;
  try {
    top = fs.readdirSync(vaultPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of top) {
    if (!d.isDirectory() || d.name.startsWith(".")) continue; // skip .obsidian/.claude/.cache/.trash
    const dateDir = path.join(vaultPath, d.name);
    let titles;
    try {
      titles = fs.readdirSync(dateDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const t of titles) {
      if (!t.isDirectory() || t.name.startsWith(".")) continue;
      const noteDir = path.join(dateDir, t.name);
      let files;
      try {
        files = fs.readdirSync(noteDir);
      } catch {
        continue;
      }
      if (!files.includes(t.name + ".md")) continue; // need the matching note
      const notePath = path.join(noteDir, t.name + ".md");
      const id = folderPaperId(files, notePath);
      if (!id) continue;
      // keep the newest if the same id was read on multiple days (last wins by name order)
      out[id] = {
        rel: `${d.name}/${t.name}/${t.name}`, // vault-relative, no extension
        read: readStateOfTail(readTailBytes(notePath, READ_TAIL_BYTES + 1)) === true,
      };
    }
  }
  return out;
}

module.exports = { scanReadPapers, baseArxivId, folderPaperId, frontmatterArxivId };
