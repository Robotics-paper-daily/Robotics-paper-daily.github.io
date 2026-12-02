// PaperReader in-app note reader: Obsidian-flavoured Markdown -> Model.
//
// Pure ES module: no DOM, no fetch, no globals. The reader page imports it as
// app://local/note-render.mjs (note-viewer.js: `import ... from "./note-render.mjs"`),
// Node tests import the same file; the two vendored libraries below are found by
// the same relative specifiers in both places.
//
//   renderNote(text, links, { noteLinks, token? }) -> Model
//   parseFrontmatter(text)  -> { frontmatter, body }
//   preprocessTex(src)      -> KaTeX fix-ups ("_\min" -> "_{\min}")
//   protectTablePipes(text) -> keeps "|" inside $…$, [[…]] and `…` from splitting table cells
//
// Model.html is the article body BEFORE sanitizing. It holds only the tags and
// attributes the reader's sanitizer allows (a blockquote br code del details div
// em h1-h6 hr li ol p pre s small span strong sub summary sup table tbody td th
// thead tr u ul; class id title open start role tabindex data-ref) and never an
// href, src, style or on* attribute. Links, images, math and Mermaid diagrams are
// empty placeholders whose data-ref points into the side maps (refs, tex,
// mermaid); the page fills them in with DOM APIs after sanitizing. Frontmatter is
// returned as data and never enters the HTML.
//
// Link lookups use exactly the keys main resolved (note-links.js):
// targetKey(parseWikiInner(inner, {embed}).path) for [[…]] / ![[…]] and
// parseHref(destination).key for relative Markdown links, with the destination
// taken from the source text by note-links' own mdLinkRe().
//
// Every scanner is bounded and linear in its input: inline math 4,096
// characters on one line, wikilinks 512, comments 64 KB, frontmatter 64 KB.

import MarkdownIt from "./vendor/markdown-it/markdown-it.esm.min.mjs";
import cjkFriendly from "./vendor/markdown-it-cjk-friendly/markdown-it-cjk-friendly.mjs";

const MAX_FRONTMATTER = 64 * 1024;
const MAX_INLINE_MATH = 4096;
const MAX_COMMENT = 64 * 1024;
const MAX_WIKI_INNER = 512;
const MAX_HTML_SCAN = 1024;
const MAX_REFS = 100000; // ids "l<N>", "i<N>", "t<N>", "m<N>": N has at most 5 digits
const MAX_HEADING_IDS = 10000; // "h-0" … "h-9999" (the sanitizer accepts 1-4 digits)
const MAX_URL = 4096;

const TOKEN_RE = /^[a-f0-9]{32}$/;
const ASSET_RE = /^[a-f0-9]{16}$/;

// Obsidian's callout types and aliases -> the families the reader styles.
// A Map, so "__proto__" or "constructor" can never select a prototype member.
const CALLOUT_FAMILIES = new Map([
  ["note", "note"],
  ["abstract", "abstract"], ["summary", "abstract"], ["tldr", "abstract"],
  ["info", "info"],
  ["todo", "todo"],
  ["tip", "tip"], ["hint", "tip"], ["important", "tip"],
  ["success", "success"], ["check", "success"], ["done", "success"],
  ["question", "question"], ["help", "question"], ["faq", "question"],
  ["warning", "warning"], ["caution", "warning"], ["attention", "warning"],
  ["failure", "failure"], ["fail", "failure"], ["missing", "failure"],
  ["danger", "danger"], ["error", "danger"],
  ["bug", "bug"],
  ["example", "example"],
  ["quote", "quote"], ["cite", "quote"],
]);
const CALLOUT_RE = /^\[!([^\]\r\n]{1,64})\]([+-]?)(.*)$/;

// Fences Obsidian plugins would execute; shown as code and counted as unsupported.
const UNSUPPORTED_FENCES = new Set(["dataview", "dataviewjs", "query", "tasks", "base"]);

// The read-status task line (read-status.js READ_RE without the "- " marker).
const READ_BODY_RE = /^\[([ xX])\][ \t]*(?:✅[ \t]*)?已读[ \t]*$/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;

// The exact attribute-free inline tags a note may use (compared ASCII-case-insensitively).
const TAG_FORMS = [
  ["<u>", "u", 1], ["</u>", "u", -1],
  ["<sup>", "sup", 1], ["</sup>", "sup", -1],
  ["<sub>", "sub", 1], ["</sub>", "sub", -1],
  ["<small>", "small", 1], ["</small>", "small", -1],
  ["<br>", "br", 0], ["<br/>", "br", 0], ["<br />", "br", 0],
];

// Linkify must not run a bare URL into full-width punctuation ("（", "，", "～" …).
// (Built from code points: CJK symbols and punctuation, full-width ASCII punctuation.)
const LINK_STOP_RE = new RegExp(
  "[" +
    [[0x3000, 0x303f], [0xff01, 0xff0f], [0xff1a, 0xff20], [0xff3b, 0xff40], [0xff5b, 0xff65]]
      .map(([from, to]) => String.fromCharCode(from) + "-" + String.fromCharCode(to))
      .join("") +
    "]"
);

// KaTeX rejects an unbraced operator as a script ("\sigma_\min"); MathJax accepts it.
const FN_SUB_RE =
  /([_^])\s*(\\(?:min|max|inf|sup|lim|liminf|limsup|arg|argmin|argmax|log|ln|exp|det|dim|ker|deg|gcd|Pr|sin|cos|tan|tanh))(?![A-Za-z])/g;

const TEXT = {
  missingTitle: "未找到：",
  unsupportedTitle: "应用内不显示此类文件，请在 Obsidian 中查看",
  embedMissingTitle: "笔记引用的图片文件不存在（可能是旧笔记的附件文件夹已移动）",
  embedMissing: "图片缺失：",
  pdfEmbed: (name) => "PDF：" + name + "（在右侧打开）",
  noteEmbed: (name) => "嵌入的笔记：" + name + "（点击打开）",
};

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]);

const ALLOWED_ATTRS = new Set(["class", "id", "title", "open", "start", "role", "tabindex", "data-ref"]);

// ---------------------------------------------------------------------------
// Exported helpers
// ---------------------------------------------------------------------------

function normalizeText(text) {
  let source = String(text == null ? "" : text);
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  return source.replace(/\r\n?/g, "\n");
}

export function preprocessTex(src) {
  return String(src == null ? "" : src).replace(FN_SUB_RE, "$1{$2}");
}

// A leading "---" block (at most 64 KB) -> { frontmatter, body }. Tolerant YAML
// subset: JSON-style quoted scalars and flow lists, single-quoted scalars, plain
// scalars with " #" comments, "- item" block lists. Every value stays a string
// (dates included). Anything else is a parse error: { ok: false, raw }.
export function parseFrontmatter(text) {
  const source = normalizeText(text);
  const firstEnd = source.indexOf("\n");
  if (!source.startsWith("---") || firstEnd === -1 || source.slice(3, firstEnd).trim() !== "") {
    return { frontmatter: null, body: source };
  }
  let pos = firstEnd + 1;
  while (pos < source.length && pos <= MAX_FRONTMATTER) {
    const nl = source.indexOf("\n", pos);
    const end = nl === -1 ? source.length : nl;
    if (isFenceLine(source, pos, end)) {
      const raw = pos > firstEnd + 1 ? source.slice(firstEnd + 1, pos - 1) : "";
      const entries = parseYamlBlock(raw);
      return {
        frontmatter: entries ? { ok: true, entries } : { ok: false, raw },
        body: nl === -1 ? "" : source.slice(nl + 1),
      };
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return { frontmatter: null, body: source };
}

function isFenceLine(source, start, end) {
  if (end - start < 3 || !source.startsWith("---", start)) return false;
  for (let i = start + 3; i < end; i++) {
    const c = source.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09) return false;
  }
  return true;
}

const BAD = Symbol("bad");

function parseYamlBlock(block) {
  const entries = [];
  let current = null;
  for (const line of block.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.charCodeAt(0) === 0x23) continue; // blank or "# comment"
    if (trimmed.charCodeAt(0) === 0x2d && (trimmed.length === 1 || isSpaceOrTab(trimmed.charCodeAt(1)))) {
      // "- item" continues the block list of the key above it
      if (!current || (typeof current[1] === "string" && current[1] !== "") || current.flow) return null;
      if (typeof current[1] === "string") current[1] = [];
      const item = trimmed.length === 1 ? "" : parseScalar(trimmed.slice(2));
      if (item === BAD || Array.isArray(item)) return null;
      current[1].push(item);
      continue;
    }
    if (isSpaceOrTab(line.charCodeAt(0))) return null; // nested mapping or folded scalar
    const colon = keyColon(line);
    if (colon <= 0) return null;
    const key = line.slice(0, colon).trim();
    if (!key || "-?:,[]{}#&*!|>'\"%@`".includes(key[0])) return null;
    const value = parseScalar(line.slice(colon + 1));
    if (value === BAD) return null;
    current = [key, value];
    if (Array.isArray(value)) current.flow = true;
    entries.push(current);
  }
  return entries.map(([key, value]) => [key, value]);
}

// The first ":" followed by whitespace or the end of the line.
function keyColon(line) {
  for (let i = 0; i < line.length; i++) {
    if (line.charCodeAt(i) !== 0x3a) continue;
    if (i + 1 === line.length || isSpaceOrTab(line.charCodeAt(i + 1))) return i;
  }
  return -1;
}

function parseScalar(raw) {
  const value = raw.trim();
  if (!value || value[0] === "#") return "";
  if (value[0] === '"' || value[0] === "'") {
    const quoted = readQuoted(value, 0);
    return quoted && restIsComment(value, quoted.end) ? quoted.value : BAD;
  }
  if (value[0] === "[") return parseFlowList(value);
  if ("{|>&*!%@`".includes(value[0])) return BAD;
  return stripComment(value);
}

function stripComment(value) {
  for (let i = 1; i < value.length; i++) {
    if (value.charCodeAt(i) === 0x23 && isSpaceOrTab(value.charCodeAt(i - 1))) return value.slice(0, i).trim();
  }
  return value;
}

function restIsComment(value, from) {
  const rest = value.slice(from).trim();
  return !rest || rest[0] === "#";
}

const JSON_ESCAPES = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", " ": " " };

// value[start] is a quote -> { value, end } (end = index after the closing quote) or null.
function readQuoted(value, start) {
  const quote = value[start];
  let out = "";
  for (let i = start + 1; i < value.length; i++) {
    const c = value[i];
    if (quote === "'") {
      if (c !== "'") out += c;
      else if (value[i + 1] === "'") {
        out += "'";
        i++;
      } else return { value: out, end: i + 1 };
      continue;
    }
    if (c === '"') return { value: out, end: i + 1 };
    if (c !== "\\") {
      out += c;
      continue;
    }
    const e = value[i + 1];
    if (e === undefined) return null;
    if (e === "u" || e === "x") {
      const width = e === "u" ? 4 : 2;
      const hex = value.slice(i + 2, i + 2 + width);
      if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) return null;
      out += String.fromCharCode(parseInt(hex, 16));
      i += 1 + width;
      continue;
    }
    out += Object.hasOwn(JSON_ESCAPES, e) ? JSON_ESCAPES[e] : "\\" + e;
    i++;
  }
  return null;
}

function parseFlowList(value) {
  const items = [];
  let i = 1;
  for (;;) {
    while (i < value.length && isSpaceOrTab(value.charCodeAt(i))) i++;
    if (i >= value.length) return BAD;
    if (value[i] === "]") return restIsComment(value, i + 1) ? items : BAD;
    let item;
    if (value[i] === '"' || value[i] === "'") {
      const quoted = readQuoted(value, i);
      if (!quoted) return BAD;
      item = quoted.value;
      i = quoted.end;
    } else {
      const start = i;
      while (i < value.length && value[i] !== "," && value[i] !== "]") {
        if (value[i] === "[" || value[i] === "{") return BAD;
        i++;
      }
      item = value.slice(start, i).trim();
      if (!item) return BAD;
    }
    items.push(item);
    while (i < value.length && isSpaceOrTab(value.charCodeAt(i))) i++;
    if (value[i] === ",") i++;
    else if (value[i] !== "]") return BAD;
  }
}

// Table rows only (outside fences): inside $…$ "\|" -> "\Vert{}" and "|" ->
// "\vert{}"; inside [[…]] and `…` an unescaped "|" -> "\|", which GFM's cell
// splitter turns back into "|". Returns LF-only text.
export function protectTablePipes(text) {
  const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const box = containerOf(line);
    const content = line.slice(box.start);
    if (fence) {
      if (box.depth >= fence.depth) {
        if (closesFence(content, fence)) fence = null;
        continue;
      }
      fence = null; // its blockquote ended
    }
    const opened = openFence(content);
    if (opened) {
      fence = { ...opened, depth: box.depth };
      continue;
    }
    if (i + 1 >= lines.length || content.indexOf("|") === -1) continue;
    const next = containerOf(lines[i + 1]);
    if (next.depth !== box.depth) continue;
    const columns = delimiterColumns(lines[i + 1].slice(next.start));
    if (columns <= 0) continue;
    const full = protectRow(content, true);
    let header;
    if (headerCells(full) === columns) header = full;
    else if (headerCells(content) === columns) header = protectRow(content, false);
    else continue;
    lines[i] = line.slice(0, box.start) + header;
    let j = i + 2;
    for (; j < lines.length; j++) {
      const rowBox = containerOf(lines[j]);
      const row = lines[j].slice(rowBox.start);
      if (rowBox.depth !== box.depth || endsTableBody(row)) break;
      lines[j] = lines[j].slice(0, rowBox.start) + protectRow(row, true);
    }
    i = j - 1;
  }
  return lines.join("\n");
}

function containerOf(line) {
  let i = 0;
  let depth = 0;
  for (;;) {
    while (i < line.length && isSpaceOrTab(line.charCodeAt(i))) i++;
    if (line.charCodeAt(i) !== 0x3e) return { depth, start: i };
    depth++;
    i++;
  }
}

function openFence(content) {
  const ch = content.charCodeAt(0);
  if (ch !== 0x60 && ch !== 0x7e) return null;
  let n = 1;
  while (content.charCodeAt(n) === ch) n++;
  if (n < 3) return null;
  if (ch === 0x60 && content.indexOf("`", n) !== -1) return null;
  return { ch, n };
}

function closesFence(content, fence) {
  let n = 0;
  while (content.charCodeAt(n) === fence.ch) n++;
  return n >= fence.n && content.slice(n).trim() === "";
}

// markdown-it's delimiter-row test -> number of columns, or -1.
function delimiterColumns(content) {
  const s = content.trim();
  if (s.length < 2) return -1;
  const c0 = s.charCodeAt(0);
  const c1 = s.charCodeAt(1);
  if (c0 !== 0x7c && c0 !== 0x2d && c0 !== 0x3a) return -1;
  if (c1 !== 0x7c && c1 !== 0x2d && c1 !== 0x3a && !isSpaceOrTab(c1)) return -1;
  if (c0 === 0x2d && isSpaceOrTab(c1)) return -1;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0x7c && c !== 0x2d && c !== 0x3a && !isSpaceOrTab(c)) return -1;
  }
  const parts = s.split("|");
  let count = 0;
  for (let i = 0; i < parts.length; i++) {
    const cell = parts[i].trim();
    if (!cell) {
      if (i === 0 || i === parts.length - 1) continue;
      return -1;
    }
    if (!/^:?-+:?$/.test(cell)) return -1;
    count++;
  }
  return count;
}

// markdown-it's header cell count (escapedSplit, empty edge cells dropped), or -1.
function headerCells(content) {
  const s = content.trim();
  if (s.indexOf("|") === -1) return -1;
  const unescaped = (k) => s.charCodeAt(k) === 0x7c && (k === 0 || s.charCodeAt(k - 1) !== 0x5c);
  let pipes = 0;
  for (let k = 0; k < s.length; k++) if (unescaped(k)) pipes++;
  let cells = pipes + 1;
  if (unescaped(0)) cells--;
  if (unescaped(s.length - 1)) cells--;
  return cells;
}

function endsTableBody(row) {
  if (row.trim() === "") return true;
  const c = row.charCodeAt(0);
  if ((c === 0x60 || c === 0x7e) && openFence(row)) return true;
  if (c === 0x23 && /^#{1,6}(?:[ \t]|$)/.test(row)) return true;
  if ((c === 0x2d || c === 0x2a || c === 0x2b) && /^[-*+](?:[ \t]|$)/.test(row)) return true;
  if (c >= 0x30 && c <= 0x39 && /^\d{1,9}[.)](?:[ \t]|$)/.test(row)) return true;
  if (isThematicBreak(row)) return true;
  return row.startsWith("$$") || row.startsWith("<!--") || row.startsWith("%%");
}

function isThematicBreak(row) {
  const c = row.charCodeAt(0);
  if (c !== 0x2a && c !== 0x2d && c !== 0x5f) return false;
  let n = 0;
  for (let i = 0; i < row.length; i++) {
    const d = row.charCodeAt(i);
    if (d === c) n++;
    else if (!isSpaceOrTab(d)) return false;
  }
  return n >= 3;
}

function protectRow(row, full) {
  let out = "";
  let i = 0;
  let closers = null;
  while (i < row.length) {
    const c = row.charCodeAt(i);
    if (c === 0x5c) {
      out += row.slice(i, i + 2);
      i += 2;
    } else if (c === 0x60) {
      let n = 1;
      while (row.charCodeAt(i + n) === 0x60) n++;
      if (!closers) closers = backtickCloser(row);
      const close = closers(i + n, n);
      if (close === -1) {
        out += row.slice(i, i + n);
        i += n;
      } else {
        const inner = row.slice(i + n, close);
        out += row.slice(i, i + n) + (full ? escapePipes(inner) : inner) + row.slice(close, close + n);
        i = close + n;
      }
    } else if (c === 0x5b && row.charCodeAt(i + 1) === 0x5b) {
      const close = wikiClose(row, i + 2);
      if (close === -1) {
        out += "[";
        i++;
      } else {
        const inner = row.slice(i + 2, close);
        out += "[[" + (full ? escapePipes(inner) : inner) + "]]";
        i = close + 2;
      }
    } else if (c === 0x24) {
      const end = scanMath(row, i, row.length);
      const width = row.charCodeAt(i + 1) === 0x24 ? 2 : 1;
      if (end === -1) {
        out += row.slice(i, i + width);
        i += width;
      } else {
        out += row.slice(i, i + width) + mathPipes(row.slice(i + width, end - width), full) + row.slice(end - width, end);
        i = end;
      }
    } else {
      out += row[i];
      i++;
    }
  }
  return out;
}

// The next backtick run of exactly `length` at or after `from` (calls come with
// non-decreasing `from`, so each length's list is walked once).
function backtickCloser(row) {
  const byLength = new Map();
  for (let k = 0; k < row.length; ) {
    if (row.charCodeAt(k) !== 0x60) {
      k++;
      continue;
    }
    let e = k;
    while (row.charCodeAt(e) === 0x60) e++;
    const list = byLength.get(e - k) || [];
    list.push(k);
    byLength.set(e - k, list);
    k = e;
  }
  const cursor = new Map();
  return (from, length) => {
    const list = byLength.get(length);
    if (!list) return -1;
    let p = cursor.get(length) || 0;
    while (p < list.length && list[p] < from) p++;
    cursor.set(length, p);
    return p < list.length ? list[p] : -1;
  };
}

// Same inner grammar as note-links' wikilinkRe: 1-512 characters without [ ] CR LF.
function wikiClose(row, from) {
  const limit = Math.min(row.length, from + MAX_WIKI_INNER + 1);
  for (let k = from; k < limit; k++) {
    const c = row.charCodeAt(k);
    if (c === 0x5b || c === 0x0a || c === 0x0d) return -1;
    if (c === 0x5d) return k > from && row.charCodeAt(k + 1) === 0x5d ? k : -1;
  }
  return -1;
}

function escapePipes(inner) {
  let out = "";
  for (let k = 0; k < inner.length; k++) {
    if (inner.charCodeAt(k) === 0x7c && (k === 0 || inner.charCodeAt(k - 1) !== 0x5c)) out += "\\|";
    else out += inner[k];
  }
  return out;
}

function mathPipes(tex, full) {
  let out = "";
  for (let k = 0; k < tex.length; k++) {
    const c = tex.charCodeAt(k);
    if (c === 0x5c) {
      if (tex.charCodeAt(k + 1) === 0x7c) out += "\\Vert{}";
      else out += tex.slice(k, k + 2);
      k++;
    } else if (c === 0x7c && full) out += "\\vert{}";
    else out += tex[k];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Shared scanners
// ---------------------------------------------------------------------------

function isSpaceOrTab(c) {
  return c === 0x20 || c === 0x09;
}

function isMathSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;
}

// src[pos] === "$" -> index just past the closing delimiter, or -1.
// "$…$": one line, no whitespace just inside either delimiter, ends at the first
// unescaped "$"; a closing "$" followed by a digit ends math only when the
// content contains one of \ ^ _ { } ("$\sim$4%" is math, "~$3k … ~$60k" is not).
// "$$…$$" on one line with non-blank content is display math.
function scanMath(src, pos, max) {
  if (src.charCodeAt(pos + 1) === 0x24) {
    const from = pos + 2;
    const limit = Math.min(max, from + MAX_INLINE_MATH);
    for (let i = from; i < limit; i++) {
      const c = src.charCodeAt(i);
      if (c === 0x0a) return -1;
      if (c === 0x5c) {
        i++;
        continue;
      }
      if (c === 0x24 && i + 1 < max && src.charCodeAt(i + 1) === 0x24) {
        return src.slice(from, i).trim() ? i + 2 : -1;
      }
    }
    return -1;
  }
  if (pos + 1 >= max || isMathSpace(src.charCodeAt(pos + 1))) return -1;
  const limit = Math.min(max, pos + 1 + MAX_INLINE_MATH);
  let i = pos + 1;
  for (; i < limit; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x0a) return -1;
    if (c === 0x5c) i++;
    else if (c === 0x24) break;
  }
  if (i >= limit) return -1;
  if (isMathSpace(src.charCodeAt(i - 1))) return -1;
  const after = src.charCodeAt(i + 1);
  if (after >= 0x30 && after <= 0x39) {
    let special = false;
    for (let k = pos + 1; k < i && !special; k++) {
      const c = src.charCodeAt(k);
      special = c === 0x5c || c === 0x5e || c === 0x5f || c === 0x7b || c === 0x7d;
    }
    if (!special) return -1;
  }
  return i + 1;
}

// First unescaped "$$" in [from, to), or -1.
function findDollars(src, from, to) {
  for (let i = from; i + 1 < to; i++) {
    const c = src.charCodeAt(i);
    if (c === 0x5c) i++;
    else if (c === 0x24 && src.charCodeAt(i + 1) === 0x24) return i;
  }
  return -1;
}

// "<name attr…>" with at least one attribute (raw HTML the reader does not show).
function htmlWithAttributes(src, pos, max) {
  const limit = Math.min(max, pos + MAX_HTML_SCAN);
  let i = pos + 1;
  if (!isAsciiAlpha(src.charCodeAt(i))) return false;
  while (i < limit && i - pos <= 33 && isTagNameChar(src.charCodeAt(i))) i++;
  let attributes = 0;
  for (;;) {
    const gap = i;
    while (i < limit && isHtmlSpace(src.charCodeAt(i))) i++;
    if (i >= limit) return false;
    const c = src.charCodeAt(i);
    if (c === 0x3e || (c === 0x2f && src.charCodeAt(i + 1) === 0x3e)) return attributes > 0;
    if (i === gap || !isAttrNameStart(c)) return false;
    while (i < limit && isAttrNameChar(src.charCodeAt(i))) i++;
    attributes++;
    let j = i;
    while (j < limit && isHtmlSpace(src.charCodeAt(j))) j++;
    if (src.charCodeAt(j) !== 0x3d) continue;
    i = j + 1;
    while (i < limit && isHtmlSpace(src.charCodeAt(i))) i++;
    const quote = src.charCodeAt(i);
    if (quote === 0x22 || quote === 0x27) {
      i++;
      while (i < limit && src.charCodeAt(i) !== quote) i++;
      if (i >= limit) return false;
      i++;
    } else {
      const start = i;
      while (i < limit && isUnquotedValueChar(src.charCodeAt(i))) i++;
      if (i === start) return false;
    }
  }
}

function isAsciiAlpha(c) {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

function isTagNameChar(c) {
  return isAsciiAlpha(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d;
}

function isAttrNameStart(c) {
  return isAsciiAlpha(c) || c === 0x5f || c === 0x3a || c === 0x40;
}

function isAttrNameChar(c) {
  return isAttrNameStart(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d || c === 0x2e;
}

function isHtmlSpace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

function isUnquotedValueChar(c) {
  if (Number.isNaN(c)) return false;
  return !(isHtmlSpace(c) || c === 0x22 || c === 0x27 || c === 0x3d || c === 0x3c || c === 0x3e || c === 0x60);
}

// ---------------------------------------------------------------------------
// markdown-it rules
// ---------------------------------------------------------------------------

function mathInlineRule(state, silent) {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x24) return false;
  const display = src.charCodeAt(pos + 1) === 0x24;
  const end = scanMath(src, pos, state.posMax);
  if (end === -1) {
    if (!display) return false;
    if (!silent) state.pending += "$$";
    state.pos = pos + 2;
    return true;
  }
  if (!silent) {
    const token = state.push(display ? "pr_math_display" : "pr_math_inline", "", 0);
    token.content = display ? src.slice(pos + 2, end - 2).trim() : src.slice(pos + 1, end - 1);
  }
  state.pos = end;
  return true;
}

function mathBlockRule(state, startLine, endLine, silent) {
  const src = state.src;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const max = state.eMarks[startLine];
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  if (start + 2 > max || src.charCodeAt(start) !== 0x24 || src.charCodeAt(start + 1) !== 0x24) return false;
  const close = findDollars(src, start + 2, max);
  if (close !== -1) {
    // One-line block; with text after the closing "$$" the paragraph keeps it.
    if (src.slice(close + 2, max).trim() !== "" || !src.slice(start + 2, close).trim()) return false;
    if (silent) return true;
    pushMathBlock(state, src.slice(start + 2, close), startLine, startLine + 1);
    state.line = startLine + 1;
    return true;
  }
  // The first later line containing "$$" closes the block, so scans never overlap.
  for (let line = startLine + 1; line < endLine; line++) {
    const lineStart = state.bMarks[line] + state.tShift[line];
    const lineEnd = state.eMarks[line];
    if (lineStart < lineEnd && state.sCount[line] < state.blkIndent) return false;
    const at = findDollars(src, lineStart, lineEnd);
    if (at === -1) continue;
    if (silent) return true;
    const parts = [src.slice(start + 2, max)];
    if (line > startLine + 1) parts.push(state.getLines(startLine + 1, line, state.blkIndent, false));
    parts.push(src.slice(lineStart, at));
    pushMathBlock(state, parts.filter((part) => part.trim() !== "").join("\n"), startLine, line + 1);
    const trailing = src.slice(at + 2, lineEnd).trim();
    if (trailing) {
      const open = state.push("paragraph_open", "p", 1);
      open.map = [line, line + 1];
      const inline = state.push("inline", "", 0);
      inline.content = trailing;
      inline.map = [line, line + 1];
      inline.children = [];
      state.push("paragraph_close", "p", -1);
    }
    state.line = line + 1;
    return true;
  }
  return false;
}

function pushMathBlock(state, content, from, to) {
  const token = state.push("pr_math_block", "div", 0);
  token.block = true;
  token.content = content.trim();
  token.map = [from, to];
}

// Whole-line "<!-- … -->" / "%%…%%" blocks (possibly over several lines) vanish.
function commentBlockRule(state, startLine, endLine, silent) {
  const src = state.src;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  let opener;
  let closer;
  if (src.startsWith("<!--", start)) {
    opener = "<!--";
    closer = "-->";
  } else if (src.startsWith("%%", start)) {
    opener = "%%";
    closer = "%%";
  } else return false;
  let from = start + opener.length;
  for (let line = startLine; line < endLine; line++) {
    const lineStart = state.bMarks[line] + state.tShift[line];
    const lineEnd = state.eMarks[line];
    if (line > startLine) {
      if (lineStart - start > MAX_COMMENT) return false;
      if (lineStart < lineEnd && state.sCount[line] < state.blkIndent) return false;
      from = lineStart;
    }
    const text = src.slice(from, lineEnd);
    const at = text.indexOf(closer);
    if (at === -1) {
      if (line > startLine && closer === "-->" && text.includes(opener)) return false;
      continue;
    }
    if (text.slice(at + closer.length).trim() !== "") return false;
    if (!silent) state.line = line + 1;
    return true;
  }
  return false;
}

// Inline "<!-- … -->" and "%%…%%" are dropped. The next-closer search is
// memoised per inline source, so repeated unclosed openers stay linear.
function commentInlineRule(state) {
  const src = state.src;
  const pos = state.pos;
  let closer;
  let width;
  if (src.charCodeAt(pos) === 0x3c && src.startsWith("<!--", pos)) {
    closer = "-->";
    width = 4;
  } else if (src.charCodeAt(pos) === 0x25 && src.charCodeAt(pos + 1) === 0x25) {
    closer = "%%";
    width = 2;
  } else return false;
  const at = nextCloser(state, closer, pos + width);
  if (at === -1 || at + closer.length > state.posMax || at - pos > MAX_COMMENT) return false;
  state.pos = at + closer.length; // nothing is pushed: the comment just disappears
  return true;
}

function nextCloser(state, closer, from) {
  const memo = state.prCloser || (state.prCloser = new Map());
  const known = memo.get(closer);
  if (known && from >= known.from && (known.at === -1 || from <= known.at)) return known.at;
  const at = state.src.indexOf(closer, from);
  memo.set(closer, { from, at });
  return at;
}

function asciiLower(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += c >= 0x41 && c <= 0x5a ? String.fromCharCode(c + 32) : text[i];
  }
  return out;
}

// Exact attribute-free <u> <sup> <sub> <small> (and their closers) and <br>.
// A closer only closes the innermost tag opened in the same inline at the same
// link level; openers left unclosed become text again (balanceTags).
function htmlTagRule(state, silent) {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x3c) return false;
  const head = asciiLower(src.slice(pos, Math.min(state.posMax, pos + 8)));
  const form = TAG_FORMS.find(([text]) => head.startsWith(text));
  if (!form) {
    if (!silent && state.env && state.env.pr && htmlWithAttributes(src, pos, state.posMax)) {
      state.env.pr.stats.unsupported++;
    }
    return false;
  }
  const [text, tag, nesting] = form;
  const stack = state.prTags || (state.prTags = []);
  if (nesting === -1) {
    const top = stack[stack.length - 1];
    if (!silent && (!top || top.meta.tag !== tag || top.meta.level !== state.linkLevel)) return false;
    if (!silent) {
      stack.pop();
      const token = state.push("pr_tag", "", 0);
      token.meta = { tag, nesting };
      token.markup = src.slice(pos, pos + text.length);
    }
  } else if (!silent) {
    const token = state.push("pr_tag", "", 0);
    token.meta = { tag, nesting, level: state.linkLevel };
    token.markup = src.slice(pos, pos + text.length);
    if (nesting === 1) stack.push(token);
  }
  state.pos = pos + text.length;
  return true;
}

function balanceTags(state) {
  if (!state.prTags) return;
  for (const token of state.prTags) {
    token.type = "text";
    token.content = token.markup;
    token.meta = null;
  }
  state.prTags.length = 0;
}

// [[…]] and ![[…]] with note-links' own grammar (sticky copy of wikilinkRe()).
function wikilinkRule(state, silent) {
  const pr = state.env && state.env.pr;
  if (!pr) return false;
  const src = state.src;
  const pos = state.pos;
  const c0 = src.charCodeAt(pos);
  const embed = c0 === 0x21;
  if (!embed && c0 !== 0x5b) return false;
  const at = embed ? pos + 1 : pos;
  if (src.charCodeAt(at) !== 0x5b || src.charCodeAt(at + 1) !== 0x5b) return false;
  pr.wikiRe.lastIndex = pos;
  const match = pr.wikiRe.exec(src);
  if (!match || match.index !== pos || (match[1] === "!") !== embed || pos + match[0].length > state.posMax) {
    return false;
  }
  if (!silent) {
    const token = state.push("pr_wikilink", "", 0);
    const parsed = pr.noteLinks.parseWikiInner(match[2], { embed });
    token.meta = { embed, inner: match[2], inLink: state.linkLevel > 0, text: embed ? "" : wikiLabel(parsed) };
  }
  state.pos = pos + match[0].length;
  return true;
}

// Remember the source text of each Markdown link / image so that relative
// destinations can be keyed exactly as main keyed them.
function keepRawSource(ruler, name, tokenType) {
  const rule = ruler.__rules__.find((entry) => entry.name === name);
  const original = rule.fn;
  ruler.at(
    name,
    function prKeepRaw(state, silent) {
      const start = state.pos;
      const before = state.tokens.length;
      const ok = original(state, silent);
      if (ok && !silent) {
        for (let k = before; k < state.tokens.length; k++) {
          if (state.tokens[k].type === tokenType) {
            state.tokens[k].meta = { ...(state.tokens[k].meta || {}), raw: state.src.slice(start, state.pos) };
            break;
          }
        }
      }
      return ok;
    },
    { alt: rule.alt }
  );
}

// > [!type][+-] title  ->  callout tokens (one pass; no splicing).
function calloutRule(state) {
  const pr = state.env && state.env.pr;
  const tokens = state.tokens;
  const closeOf = new Map();
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "blockquote_open") stack.push(i);
    else if (tokens[i].type === "blockquote_close" && stack.length) closeOf.set(stack.pop(), i);
  }
  const plans = new Map(); // open index -> plan
  const closes = new Map(); // close index -> meta
  for (const [open, close] of closeOf) {
    const paragraph = tokens[open + 1];
    const inline = tokens[open + 2];
    if (!paragraph || paragraph.type !== "paragraph_open" || !inline || inline.type !== "inline") continue;
    const nl = inline.content.indexOf("\n");
    const match = CALLOUT_RE.exec(nl === -1 ? inline.content : inline.content.slice(0, nl));
    if (!match) continue;
    const type = match[1].trim();
    if (!type) continue;
    const meta = { family: CALLOUT_FAMILIES.get(type.toLowerCase()) || "note", fold: match[2] };
    const title = match[3].trim() || type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
    plans.set(open, { meta, title, rest: nl === -1 ? "" : inline.content.slice(nl + 1) });
    closes.set(close, meta);
  }
  if (!plans.size) return;
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const plan = plans.get(i);
    if (plan) {
      const open = tokens[i];
      open.type = "callout_open";
      open.meta = plan.meta;
      out.push(open);
      const titleOpen = new state.Token("callout_title_open", "", 1);
      titleOpen.meta = plan.meta;
      const titleInline = new state.Token("inline", "", 0);
      titleInline.content = plan.title;
      titleInline.children = [];
      titleInline.map = tokens[i + 2].map;
      const titleClose = new state.Token("callout_title_close", "", -1);
      titleClose.meta = plan.meta;
      out.push(titleOpen, titleInline, titleClose, new state.Token("callout_body_open", "", 1));
      if (plan.rest.trim()) tokens[i + 2].content = plan.rest;
      else i += 3; // the first paragraph was only the header line
      if (pr) pr.stats.callouts++;
      continue;
    }
    const meta = closes.get(i);
    if (meta) {
      out.push(new state.Token("callout_body_close", "", -1));
      tokens[i].type = "callout_close";
      tokens[i].meta = meta;
    }
    out.push(tokens[i]);
  }
  state.tokens = out;
}

// ---------------------------------------------------------------------------
// Post-processing (core, after text_join)
// ---------------------------------------------------------------------------

function postProcess(state) {
  const pr = state.env && state.env.pr;
  if (!pr) return;
  for (const token of state.tokens) {
    if (token.type === "inline" && token.children) token.children = convertLinks(state, pr, token.children);
    else if (token.type === "th_open" || token.type === "td_open") alignCell(token);
    else if (token.type === "table_open") pr.stats.tables++;
  }
  markTasks(state, pr);
  collectHeadings(state.tokens, pr);
  state.tokens = splitDisplayMath(state, dropEmptyParagraphs(state.tokens));
}

function alignCell(token) {
  const style = token.attrGet("style") || "";
  const match = /^text-align:(left|right|center)$/.exec(style);
  token.attrs = match ? [["class", "ta-" + match[1]]] : null;
}

function convertLinks(state, pr, children) {
  const out = [];
  let linkEnd = -1; // index of the current link's closer (links never nest)
  let rest = null; // text cut off a bare URL, emitted after its closer
  for (let i = 0; i < children.length; i++) {
    const token = children[i];
    if (token.type === "link_open") {
      let close = i + 1;
      while (close < children.length && children[close].type !== "link_close") close++;
      if (token.markup === "linkify" && close === i + 2 && children[i + 1].type === "text") {
        rest = cutBareUrl(state, token, children[i + 1]);
      }
      convertLink(pr, token, children[close], plainText(children.slice(i + 1, close)));
      linkEnd = close;
    } else if (token.type === "image") {
      for (const part of convertImage(state, pr, token, i < linkEnd)) out.push(part);
      continue;
    }
    out.push(token);
    if (rest && i === linkEnd) {
      out.push(rest);
      rest = null;
    }
  }
  return out;
}

// A bare URL ends at full-width punctuation ("（", "，", "～" …): linkify-it
// stops at most of them itself; the remainder is put back as text. One cut
// per link, so this stays linear however long the run without spaces is.
function cutBareUrl(state, open, text) {
  const cut = text.content.search(LINK_STOP_RE);
  if (cut === -1) return null;
  const tail = new state.Token("text", "", 0);
  tail.content = text.content.slice(cut);
  const head = text.content.slice(0, cut);
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]/i.test(head)) {
    text.content = head;
    open.attrSet("href", state.md.normalizeLink(head));
  } else {
    open.attrSet("href", ""); // nothing left that is a URL: the whole run is text
  }
  return tail;
}

function convertLink(pr, open, close, label) {
  const href = open.attrGet("href") || "";
  const share = (type, meta) => {
    open.type = type + "_open";
    open.meta = meta;
    if (close) {
      close.type = type + "_close";
      close.meta = meta;
    }
  };
  if (/^https?:\/\//i.test(href)) {
    if (href.length <= MAX_URL) share("pr_ext", { url: href });
    else share("pr_drop", {});
    return;
  }
  if (href.startsWith("#")) {
    share("pr_il", { kind: "heading", ref: { kind: "heading", sub: decodePart(href.slice(1)).trim() } });
    return;
  }
  const parsed = relativeTarget(pr, open.meta && open.meta.raw, href);
  if (!parsed) {
    share("pr_drop", {});
    return;
  }
  const target = parsed.seen ? classify(pr, parsed.key, parsed.sub, pageOf(parsed.sub)) : { kind: "missing" };
  if (target.kind === "missing") share("pr_span", { html: missingOpen(parsed.key) });
  else if (target.kind === "unsupported") share("pr_span", { html: unsupportedOpen() });
  else share("pr_il", { kind: target.kind, ref: target.ref || imageRef(target.info, null, null, label) });
}

function convertImage(state, pr, image, inLink) {
  const src = image.attrGet("src") || "";
  const alt = plainText(image.children) || image.content || "";
  const text = (content) => {
    const token = new state.Token("text", "", 0);
    token.content = content;
    return token;
  };
  const wrap = (type, meta, content) => {
    if (inLink && (type === "pr_ext" || type === "pr_il")) return content ? [text(content)] : []; // no <a> inside <a>
    const open = new state.Token(type + "_open", "", 1);
    const close = new state.Token(type + "_close", "", -1);
    open.meta = meta;
    close.meta = meta;
    return [open, text(content), close];
  };
  if (/^https?:\/\//i.test(src)) return src.length <= MAX_URL ? wrap("pr_ext", { url: src }, alt || src) : [text(alt)];
  const parsed = relativeTarget(pr, image.meta && image.meta.raw, src);
  if (!parsed) return alt ? [text(alt)] : [];
  const target = parsed.seen ? classify(pr, parsed.key, parsed.sub, pageOf(parsed.sub)) : { kind: "missing" };
  const name = fileName(parsed.key);
  if (target.kind === "img") {
    const token = new state.Token("pr_embed_img", "", 0);
    token.meta = { ref: imageRef(target.info, null, null, alt || name), text: alt };
    return [token];
  }
  if (target.kind === "missing") {
    if (pr.noteLinks.classifyKey(parsed.key) === "image") {
      const token = new state.Token("pr_raw", "", 0);
      token.content = embedMissing(name);
      return [token];
    }
    return wrap("pr_span", { html: missingOpen(parsed.key) }, alt || name);
  }
  if (target.kind === "unsupported") return wrap("pr_span", { html: unsupportedOpen() }, alt || name);
  return wrap("pr_il", { kind: target.kind, ref: target.ref }, alt || name);
}

// The relative destination of a Markdown link -> { key, sub, seen }, or null when
// it is not a relative file link (then the link is plain text). The key comes
// from the destination as main's mdLinkRe() reads it in the source; `seen` is
// false when that grammar does not see this destination at all (a title,
// spaces, unbalanced or nested parentheses): main never resolved it, so it is
// shown as missing.
function relativeTarget(pr, raw, href) {
  const noteLinks = pr.noteLinks;
  const fromHref = noteLinks.parseHref(href);
  if (!fromHref || typeof fromHref.key !== "string") return null;
  let destination = null;
  if (raw && typeof noteLinks.mdLinkRe === "function") {
    let last = null;
    for (const match of raw.matchAll(noteLinks.mdLinkRe())) last = match;
    if (last && last.index + last[0].length === raw.length) destination = last[1];
  }
  const parsed = destination === null ? null : noteLinks.parseHref(destination);
  if (parsed && typeof parsed.key === "string") return { key: parsed.key, sub: String(parsed.sub || ""), seen: true };
  return { key: fromHref.key, sub: String(fromHref.sub || ""), seen: false };
}

function decodePart(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function pageOf(sub) {
  const match = /^page=([1-9]\d{0,4})$/.exec(sub || "");
  return match ? Number(match[1]) : null;
}

function fileName(key) {
  const parts = String(key).split("/");
  return parts[parts.length - 1] || String(key);
}

// A link target -> { kind, ref?, info?, name? }. kind: missing | unsupported |
// heading | note | img | pdf | text. LinkInfo that does not have the contract's
// shape counts as missing.
function classify(pr, key, sub, page) {
  if (key === "") return { kind: "heading", ref: { kind: "heading", sub } };
  const info = pr.links.get(key);
  if (!info || typeof info !== "object") return { kind: "missing" };
  const name = typeof info.n === "string" ? info.n.slice(0, 200) : "";
  switch (info.k) {
    case "note":
      if (!TOKEN_RE.test(info.t)) return { kind: "missing" };
      if (pr.ownToken && info.t === pr.ownToken) return { kind: "heading", ref: { kind: "heading", sub } };
      return { kind: "note", ref: { kind: "note", token: info.t, sub } };
    case "img":
      if (!ASSET_RE.test(info.a)) return { kind: "missing" };
      return { kind: "img", info: { asset: info.a, w: dimension(info.w), h: dimension(info.h), big: info.big === true } };
    case "pdf":
      if (!ASSET_RE.test(info.a)) return { kind: "missing" };
      return { kind: "pdf", ref: { kind: "pdf", asset: info.a, own: info.own === true, page, name } };
    case "text":
      if (!ASSET_RE.test(info.a)) return { kind: "missing" };
      return {
        kind: "text",
        ref: {
          kind: "text",
          asset: info.a,
          name,
          bytes: Number.isFinite(info.b) && info.b >= 0 ? info.b : 0,
          trunc: info.trunc === true,
        },
      };
    case "unsupported":
      return { kind: "unsupported", name };
    default:
      return { kind: "missing" };
  }
}

function dimension(value) {
  return Number.isInteger(value) && value >= 0 && value <= 1000000 ? value : 0;
}

function imageRef(info, width, height, alt) {
  return { kind: "img", asset: info.asset, w: info.w, h: info.h, big: info.big, width, height, alt };
}

function wikiLabel(parsed) {
  if (parsed.alias) return parsed.alias;
  if (!parsed.path) return parsed.sub;
  return parsed.sub ? parsed.path + " › " + parsed.sub : parsed.path;
}

function missingOpen(target) {
  return '<span class="il-missing" title="' + esc(TEXT.missingTitle + target) + '">';
}

function unsupportedOpen() {
  return '<span class="il-missing il-unsupported" title="' + esc(TEXT.unsupportedTitle) + '">';
}

function embedMissing(name) {
  return '<span class="embed-missing" title="' + esc(TEXT.embedMissingTitle) + '">' + esc(TEXT.embedMissing + name) + "</span>";
}

function markTasks(state, pr) {
  const tokens = state.tokens;
  let quoteDepth = 0;
  let readAt = -1;
  let readChecked = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "blockquote_open" || token.type === "callout_open") quoteDepth++;
    else if (token.type === "blockquote_close" || token.type === "callout_close") quoteDepth--;
    if (token.type !== "list_item_open") continue;
    const inline = tokens[i + 2];
    if (!tokens[i + 1] || tokens[i + 1].type !== "paragraph_open" || !inline || inline.type !== "inline") continue;
    const first = inline.children && inline.children[0];
    const match = first && first.type === "text" ? TASK_RE.exec(first.content) : null;
    if (!match) continue;
    if (
      quoteDepth === 0 &&
      token.markup === "-" &&
      tokens[i + 3] && tokens[i + 3].type === "paragraph_close" &&
      tokens[i + 4] && tokens[i + 4].type === "list_item_close" &&
      READ_BODY_RE.test(inline.content.trim())
    ) {
      readAt = i;
      readChecked = match[1] !== " ";
    }
    first.content = first.content.slice(match[0].length);
    const box = new state.Token("pr_task_box", "", 0);
    box.meta = { done: match[1] !== " " };
    inline.children.unshift(box);
    token.attrJoin("class", "task-item");
  }
  if (readAt === -1) return;
  pr.readLine = { checked: readChecked };
  replaceReadLine(state, readAt);
}

// The read line becomes <div class="read-status"></div>, splitting its list.
function replaceReadLine(state, item) {
  const tokens = state.tokens;
  const level = tokens[item].level - 1;
  let open = item - 1;
  while (open >= 0 && !(tokens[open].type === "bullet_list_open" && tokens[open].level === level)) open--;
  let close = item + 5;
  while (close < tokens.length && !(tokens[close].type === "bullet_list_close" && tokens[close].level === level)) close++;
  if (open < 0 || close >= tokens.length) return;
  const status = new state.Token("pr_read_status", "div", 0);
  status.block = true;
  status.level = level;
  let middle = [];
  if (item > open + 1) {
    const end = new state.Token("bullet_list_close", "ul", -1);
    end.block = true;
    end.level = level;
    middle = middle.concat(tokens.slice(open, item), [end]);
  }
  middle.push(status);
  if (close > item + 5) {
    const begin = new state.Token("bullet_list_open", "ul", 1);
    begin.block = true;
    begin.level = level;
    begin.markup = tokens[open].markup;
    middle = middle.concat([begin], tokens.slice(item + 5, close + 1));
  }
  state.tokens = tokens.slice(0, open).concat(middle, tokens.slice(close + 1));
}

function collectHeadings(tokens, pr) {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== "heading_open") continue;
    const level = Number(token.tag.slice(1));
    const inline = tokens[i + 1];
    const text = plainText(inline && inline.children).replace(/\s+/g, " ").trim();
    if (level === 1 && !pr.titleSet) {
      pr.title = text;
      pr.titleSet = true;
    }
    if (pr.headings.length >= MAX_HEADING_IDS) {
      token.attrs = null;
      continue;
    }
    const id = "h-" + pr.headings.length;
    token.attrs = [["id", id]];
    pr.headings.push({ id, level, text });
  }
}

function plainText(children) {
  let text = "";
  for (const token of children || []) {
    switch (token.type) {
      case "text":
      case "code_inline":
        text += token.content;
        break;
      case "softbreak":
      case "hardbreak":
        text += " ";
        break;
      case "pr_math_inline":
        text += "$" + token.content + "$";
        break;
      case "pr_math_display":
        text += "$$" + token.content + "$$";
        break;
      case "pr_tag":
        if (token.meta && token.meta.tag === "br") text += " ";
        break;
      case "image":
        text += plainText(token.children);
        break;
      default:
        if (token.meta && typeof token.meta.text === "string") text += token.meta.text;
    }
  }
  return text;
}

function isBlank(children) {
  return (children || []).every(
    (token) => token.type === "softbreak" || token.type === "hardbreak" || (token.type === "text" && /^[ \t\n]*$/.test(token.content))
  );
}

// Paragraphs left empty by removed comments disappear.
function dropEmptyParagraphs(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (
      tokens[i].type === "paragraph_open" &&
      tokens[i + 1] && tokens[i + 1].type === "inline" && isBlank(tokens[i + 1].children) &&
      tokens[i + 2] && tokens[i + 2].type === "paragraph_close"
    ) {
      i += 2;
      continue;
    }
    out.push(tokens[i]);
  }
  return out;
}

// "$$…$$" inside a visible paragraph: the paragraph is split around it so the
// display placeholder (a div) is never nested in a <p>.
function splitDisplayMath(state, tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const open = tokens[i];
    const inline = tokens[i + 1];
    if (
      open.type !== "paragraph_open" || open.hidden || !inline || inline.type !== "inline" ||
      !inline.children || !inline.children.some((token) => token.type === "pr_math_display")
    ) {
      out.push(open);
      continue;
    }
    let segment = [];
    const flush = () => {
      let a = 0;
      let b = segment.length;
      const edge = (token) => token.type === "softbreak" || token.type === "hardbreak" || (token.type === "text" && !token.content.trim());
      while (a < b && edge(segment[a])) a++;
      while (b > a && edge(segment[b - 1])) b--;
      if (b > a) {
        if (segment[a].type === "text") segment[a].content = segment[a].content.replace(/^[ \t]+/, "");
        if (segment[b - 1].type === "text") segment[b - 1].content = segment[b - 1].content.replace(/[ \t]+$/, "");
        const p = new state.Token("paragraph_open", "p", 1);
        p.block = true;
        p.level = open.level;
        const body = new state.Token("inline", "", 0);
        body.children = segment.slice(a, b);
        body.level = open.level + 1;
        const end = new state.Token("paragraph_close", "p", -1);
        end.block = true;
        end.level = open.level;
        out.push(p, body, end);
      }
      segment = [];
    };
    for (const child of inline.children) {
      if (child.type !== "pr_math_display") {
        segment.push(child);
        continue;
      }
      flush();
      const block = new state.Token("pr_math_block", "div", 0);
      block.block = true;
      block.content = child.content;
      out.push(block);
    }
    flush();
    i += 2; // skip the original inline and paragraph_close
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function allocate(pr, prefix) {
  const n = pr.counters[prefix];
  if (n >= MAX_REFS) return null;
  pr.counters[prefix] = n + 1;
  return prefix + n;
}

function addRef(pr, prefix, ref) {
  const id = allocate(pr, prefix);
  if (id) pr.refs.set(id, ref);
  return id;
}

function anchor(pr, kind, ref, text, embed) {
  const id = addRef(pr, "l", ref);
  if (!id) return esc(text);
  return (
    '<a class="il il-' + kind + (embed ? " il-embed" : "") + '" role="link" tabindex="0" data-ref="' + id + '">' +
    esc(text) + "</a>"
  );
}

function renderWikilink(tokens, idx, _options, env) {
  const pr = env.pr;
  const meta = tokens[idx].meta;
  const parsed = pr.noteLinks.parseWikiInner(meta.inner, { embed: meta.embed });
  const key = pr.noteLinks.targetKey(parsed.path);
  const target = classify(pr, key, parsed.sub, parsed.page);
  const name = fileName(key);
  const label = meta.embed ? parsed.alias || name : wikiLabel(parsed);
  if (meta.embed) {
    if (target.kind === "img") {
      const id = addRef(pr, "i", imageRef(target.info, parsed.width, parsed.height, parsed.alias || name));
      return id ? '<span class="embed-img" data-ref="' + id + '"></span>' : esc(name);
    }
    if (target.kind === "missing" && pr.noteLinks.classifyKey(key) === "image") return embedMissing(name);
    if (target.kind === "note" || target.kind === "heading") {
      pr.stats.unsupported++;
      const shown = key ? name.replace(/\.md$/i, "") : parsed.sub;
      return meta.inLink ? esc(TEXT.noteEmbed(shown)) : anchor(pr, target.kind, target.ref, TEXT.noteEmbed(shown), true);
    }
    if (target.kind === "pdf") {
      const text = TEXT.pdfEmbed(target.ref.name || name);
      return meta.inLink ? esc(text) : anchor(pr, "pdf", target.ref, text, true);
    }
  }
  if (target.kind === "missing") {
    return missingOpen(parsed.path + (parsed.sub ? "#" + parsed.sub : "")) + esc(label) + "</span>";
  }
  if (target.kind === "unsupported") return unsupportedOpen() + esc(label) + "</span>";
  if (meta.inLink) return esc(label);
  const ref = target.kind === "img" ? imageRef(target.info, null, null, label) : target.ref;
  return anchor(pr, target.kind, ref, label, false);
}

function renderTex(env, content, display) {
  const pr = env.pr;
  const id = allocate(pr, "t");
  if (!id) return esc(display ? "$$" + content + "$$" : "$" + content + "$");
  pr.tex.set(id, { src: content, display });
  return display ? '<div class="math-display" data-ref="' + id + '"></div>' : '<span class="math-inline" data-ref="' + id + '"></span>';
}

function codeBlock(content) {
  return '<pre class="code"><code>' + esc(content) + "</code></pre>\n";
}

function installRenderer(md) {
  const rules = md.renderer.rules;
  md.renderer.renderAttrs = function renderAttrs(token) {
    if (!token.attrs) return "";
    let out = "";
    for (const [name, value] of token.attrs) {
      if (ALLOWED_ATTRS.has(name)) out += " " + name + '="' + esc(value) + '"';
    }
    return out;
  };
  rules.html_block = (tokens, idx) => esc(tokens[idx].content);
  rules.html_inline = (tokens, idx) => esc(tokens[idx].content);
  rules.image = (tokens, idx) => esc(plainText(tokens[idx].children));
  rules.link_open = () => "";
  rules.link_close = () => "";
  rules.code_block = (tokens, idx) => codeBlock(tokens[idx].content);
  rules.fence = (tokens, idx, _options, env) => {
    const token = tokens[idx];
    const lang = /^\S*/.exec(String(token.info || "").trim())[0].toLowerCase();
    if (lang === "mermaid") {
      const id = allocate(env.pr, "m");
      if (id) {
        env.pr.mermaid.set(id, token.content);
        return '<div class="mermaid-block" data-ref="' + id + '"></div>\n';
      }
    }
    if (UNSUPPORTED_FENCES.has(lang)) env.pr.stats.unsupported++;
    return codeBlock(token.content);
  };
  rules.pr_raw = (tokens, idx) => tokens[idx].content;
  rules.pr_wikilink = renderWikilink;
  rules.pr_math_inline = (tokens, idx, _options, env) => renderTex(env, tokens[idx].content, false);
  rules.pr_math_display = (tokens, idx, _options, env) => renderTex(env, tokens[idx].content, true);
  rules.pr_math_block = (tokens, idx, _options, env) => renderTex(env, tokens[idx].content, true) + "\n";
  rules.pr_tag = (tokens, idx) => {
    const { tag, nesting } = tokens[idx].meta;
    return nesting === -1 ? "</" + tag + ">" : "<" + tag + ">";
  };
  rules.pr_embed_img = (tokens, idx, _options, env) => {
    const id = addRef(env.pr, "i", tokens[idx].meta.ref);
    return id ? '<span class="embed-img" data-ref="' + id + '"></span>' : esc(tokens[idx].meta.ref.alt);
  };
  rules.pr_ext_open = (tokens, idx, _options, env) => {
    const meta = tokens[idx].meta;
    meta.id = addRef(env.pr, "l", { kind: "ext", url: meta.url });
    return meta.id ? '<a class="ext" role="link" tabindex="0" data-ref="' + meta.id + '" title="' + esc(meta.url) + '">' : "";
  };
  rules.pr_ext_close = (tokens, idx) => (tokens[idx].meta.id ? "</a>" : "");
  rules.pr_il_open = (tokens, idx, _options, env) => {
    const meta = tokens[idx].meta;
    meta.id = addRef(env.pr, "l", meta.ref);
    return meta.id ? '<a class="il il-' + meta.kind + '" role="link" tabindex="0" data-ref="' + meta.id + '">' : "";
  };
  rules.pr_il_close = (tokens, idx) => (tokens[idx].meta.id ? "</a>" : "");
  rules.pr_span_open = (tokens, idx) => tokens[idx].meta.html;
  rules.pr_span_close = () => "</span>";
  rules.pr_drop_open = () => "";
  rules.pr_drop_close = () => "";
  rules.pr_task_box = (tokens, idx) => '<span class="task-box' + (tokens[idx].meta.done ? " task-done" : "") + '"></span> ';
  rules.pr_read_status = () => '<div class="read-status"></div>\n';
  rules.callout_open = (tokens, idx) => {
    const { family, fold } = tokens[idx].meta;
    return fold
      ? '<details class="callout callout-' + family + '"' + (fold === "+" ? " open" : "") + ">\n"
      : '<div class="callout callout-' + family + '">\n';
  };
  rules.callout_close = (tokens, idx) => (tokens[idx].meta.fold ? "</details>\n" : "</div>\n");
  rules.callout_title_open = (tokens, idx) => (tokens[idx].meta.fold ? '<summary class="callout-title">' : '<div class="callout-title">');
  rules.callout_title_close = (tokens, idx) => (tokens[idx].meta.fold ? "</summary>\n" : "</div>\n");
  rules.callout_body_open = () => '<div class="callout-body">\n';
  rules.callout_body_close = () => "</div>\n";
}

function createMarkdown() {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
  md.use(cjkFriendly);
  // No link reference definitions (the vault has none): without a footnote
  // plugin "[^1]: text" would otherwise become a definition and "[^1]" a link.
  md.disable("reference");
  // Only scheme URLs: fuzzy links would turn "README.md" or "net.py" into links.
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });
  md.block.ruler.before("table", "pr_comment_block", commentBlockRule, { alt: ["paragraph", "reference", "blockquote"] });
  md.block.ruler.before("fence", "pr_math_block", mathBlockRule, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.inline.ruler.before("escape", "pr_math", mathInlineRule);
  md.inline.ruler.before("link", "pr_wikilink", wikilinkRule);
  md.inline.ruler.before("autolink", "pr_comment", commentInlineRule);
  md.inline.ruler.before("html_inline", "pr_html", htmlTagRule);
  md.inline.ruler2.before("fragments_join", "pr_html_balance", balanceTags);
  keepRawSource(md.inline.ruler, "link", "link_open");
  keepRawSource(md.inline.ruler, "image", "image");
  md.core.ruler.after("block", "pr_callouts", calloutRule);
  md.core.ruler.push("pr_post", postProcess);
  installRenderer(md);
  return md;
}

const md = createMarkdown();

// ---------------------------------------------------------------------------
// renderNote
// ---------------------------------------------------------------------------

export function renderNote(text, links, options) {
  const noteLinks = options && options.noteLinks;
  if (
    !noteLinks ||
    typeof noteLinks.parseWikiInner !== "function" ||
    typeof noteLinks.targetKey !== "function" ||
    typeof noteLinks.parseHref !== "function" ||
    typeof noteLinks.classifyKey !== "function" ||
    typeof noteLinks.wikilinkRe !== "function"
  ) {
    throw new TypeError("renderNote: options.noteLinks must be the PRNoteLinks API");
  }
  const wiki = noteLinks.wikilinkRe();
  const pr = {
    noteLinks,
    links: links && typeof links.get === "function" ? links : new Map(Array.isArray(links) ? links : []),
    ownToken: typeof options.token === "string" && TOKEN_RE.test(options.token) ? options.token : "",
    wikiRe: new RegExp(wiki.source, wiki.flags.replace(/[gy]/g, "") + "y"),
    refs: new Map(),
    tex: new Map(),
    mermaid: new Map(),
    counters: { l: 0, i: 0, t: 0, m: 0 },
    headings: [],
    title: "",
    titleSet: false,
    readLine: null,
    stats: { unsupported: 0, callouts: 0, tables: 0 },
  };
  const { frontmatter, body } = parseFrontmatter(text);
  const env = { pr };
  const tokens = md.parse(protectTablePipes(body), env);
  const html = md.renderer.render(tokens, md.options, env);
  return {
    html,
    refs: pr.refs,
    tex: pr.tex,
    mermaid: pr.mermaid,
    headings: pr.headings,
    frontmatter,
    title: pr.title,
    readLine: pr.readLine,
    stats: {
      unsupported: pr.stats.unsupported,
      callouts: pr.stats.callouts,
      tables: pr.stats.tables,
      math: pr.tex.size,
      mermaid: pr.mermaid.size,
      images: pr.counters.i,
      links: pr.counters.l,
    },
  };
}
