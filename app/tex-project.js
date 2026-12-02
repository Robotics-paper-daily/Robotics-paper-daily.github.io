// Locate the main .tex file of an unpacked arXiv source tree and inline the
// body's \input / \include / \subfile files so the translator sees one
// document. Paths never escape the source root; missing or oversized inputs
// are left as-is (TeX will still find them on disk at compile time).

const fs = require("fs");
const path = require("path");

const MAX_INLINE_BYTES = 3 * 1024 * 1024;
const MAX_DEPTH = 12;
const COMMON_MAIN_NAMES = new Set(["main", "ms", "paper", "article", "manuscript", "root", "arxiv", "neurips", "icml", "iclr", "corl", "rss", "iros", "icra", "template"]);
const VERBATIM_BEGIN = /\\begin\s*\{(verbatim\*?|Verbatim\*?|lstlisting|minted|comment|filecontents\*?)\}/;

function decodeTex(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : ArrayBuffer.isView(buf) ? Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength) : Buffer.from(buf);
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, ""), encoding: "utf8" };
  } catch {
    // Old submissions are often Latin-1; XeLaTeX wants UTF-8, so decode once
    // here and write UTF-8 later. A UTF-8 BOM stays a BOM, not "\u00EF\u00BB\u00BF".
    const start = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    return { text: bytes.toString("latin1", start), encoding: "latin1" };
  }
}

function readTexFile(file) {
  return decodeTex(fs.readFileSync(file));
}

// Split a line at its first unescaped % ("\%" is text, "\\%" starts a comment).
function splitComment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i++;
      continue;
    }
    if (line[i] === "%") return [line.slice(0, i), line.slice(i)];
  }
  return [line, ""];
}

// Remove comments — for detection heuristics only.
function stripComments(text) {
  return text
    .split("\n")
    .map((line) => splitComment(line)[0])
    .join("\n");
}

// "\end{<env>}" when `code` opens a verbatim-like environment that does not
// close on the same line, else null.
function openVerbatim(code) {
  const vb = VERBATIM_BEGIN.exec(code);
  if (!vb) return null;
  const end = new RegExp("\\\\end\\s*\\{" + vb[1].replace(/\*/g, "\\*") + "\\}");
  return end.test(code.slice(vb.index)) ? null : `\\end{${vb[1]}}`;
}

// [lineIndex, code before any comment] for the lines outside verbatim blocks.
function codeLines(text) {
  const out = [];
  let verbatimEnd = null;
  text.split("\n").forEach((line, k) => {
    if (verbatimEnd) {
      if (line.includes(verbatimEnd)) verbatimEnd = null;
      return;
    }
    const code = splitComment(line)[0];
    verbatimEnd = openVerbatim(code);
    out.push([k, code]);
  });
  return out;
}

// A complete document (standalone/docmute figure, stray full paper). The
// packages that load such files skip their preamble and stop reading at their
// \end{document} (\endinput): inlined, that would end the MAIN file.
function hasDocumentClass(text) {
  return codeLines(text).some(([, code]) => /\\documentclass(?![A-Za-z@])/.test(code));
}

const balance = (code, open, close) => (code.match(open) || []).length - (code.match(close) || []).length;

// TeX stops reading a file at the end of the line holding \endinput; inlined
// as-is it would stop the main file instead. Returns the text TeX reads, or
// null when \endinput sits in a conditional or a group/definition (it may not
// run) - such files are left for TeX.
function cutAtEndinput(text) {
  const lines = text.split("\n");
  let ifs = 0;
  let groups = 0;
  for (const [k, code] of codeLines(text)) {
    const m = /\\endinput(?![A-Za-z@])/.exec(code);
    const before = m ? code.slice(0, m.index) : code;
    ifs += balance(before.replace(/\\newif\s*\\if[A-Za-z@]*/g, ""), /\\if[A-Za-z@]*(?![A-Za-z@])/g, /\\fi(?![A-Za-z@])/g);
    groups += balance(before.replace(/\\[\\{}]/g, ""), /\{/g, /\}/g);
    if (!m) continue;
    if (ifs > 0 || groups > 0) return null;
    return [...lines.slice(0, k), lines[k].slice(0, m.index) + lines[k].slice(m.index + m[0].length)].join("\n");
  }
  return text;
}

// First match of `re` outside comments at or after offset `from`.
function findCode(text, re, from = 0) {
  let offset = 0;
  for (const line of text.split("\n")) {
    const lineEnd = offset + line.length;
    if (lineEnd >= from) {
      const skip = Math.max(0, from - offset);
      const m = re.exec(splitComment(line)[0].slice(skip));
      if (m) return { start: offset + skip + m.index, end: offset + skip + m.index + m[0].length };
    }
    offset = lineEnd + 1;
  }
  return null;
}

function listFiles(root, limit = 20000) {
  const out = [];
  const walk = (dir, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), childRel);
      else if (entry.isFile()) out.push(childRel);
    }
  };
  walk(root, "");
  return out;
}

function readmeToplevel(root, files) {
  const readme = files.find((f) => /^00README\.json$/i.test(f));
  if (!readme) return null;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, readme), "utf8"));
    const sources = Array.isArray(data && data.sources) ? data.sources : [];
    const top = sources.find((s) => s && s.usage === "toplevel" && typeof s.filename === "string");
    if (top && files.includes(top.filename) && /\.tex$/i.test(top.filename)) return top.filename;
  } catch {}
  return null;
}

// Returns { main: relPath|null, candidates: [{file, score, reasons}] }.
function findMainTex(root, files = listFiles(root)) {
  const texFiles = files.filter((f) => /\.(?:tex|ltx|latex)$/i.test(f));
  const fromReadme = readmeToplevel(root, files);
  if (fromReadme) return { main: fromReadme, candidates: [{ file: fromReadme, score: 1000, reasons: ["00README.json"] }] };
  const lowerFiles = new Set(files.map((f) => f.toLowerCase()));
  const bodies = new Map();
  for (const f of texFiles) {
    try {
      const stat = fs.statSync(path.join(root, f));
      if (stat.size > MAX_INLINE_BYTES * 2) continue;
      bodies.set(f, stripComments(readTexFile(path.join(root, f)).text));
    } catch {}
  }
  // Which files are pulled in by others?
  const referenced = new Set();
  for (const text of bodies.values()) {
    for (const m of text.matchAll(/\\(?:input|include|subfile)\s*\{([^}]+)\}/g)) {
      const name = m[1].trim().replace(/^\.\//, "");
      referenced.add(name.toLowerCase());
      referenced.add(`${name}.tex`.toLowerCase());
    }
  }
  const candidates = [];
  for (const [file, text] of bodies) {
    if (!/\\documentclass/.test(text) || !/\\begin\s*\{document\}/.test(text)) continue;
    const reasons = [];
    let score = 0;
    const stem = file.replace(/\.[^.\/]+$/, "");
    const base = path.posix.basename(stem).toLowerCase();
    if (lowerFiles.has(`${stem}.bbl`.toLowerCase())) {
      score += 40;
      reasons.push("bbl");
    }
    if (COMMON_MAIN_NAMES.has(base)) {
      score += 10;
      reasons.push("name");
    }
    if (/\\documentclass\s*(\[[^\]]*\])?\s*\{\s*standalone\s*\}/.test(text)) {
      score -= 60;
      reasons.push("standalone");
    }
    if (/\\documentclass\s*(\[[^\]]*\])?\s*\{\s*subfiles\s*\}/.test(text)) {
      score -= 60;
      reasons.push("subfile");
    }
    if (referenced.has(file.toLowerCase()) || referenced.has(stem.toLowerCase())) {
      score -= 30;
      reasons.push("referenced");
    }
    if (!file.includes("/")) {
      score += 5;
      reasons.push("top-level");
    }
    const inputs = (text.match(/\\(?:input|include)\b/g) || []).length;
    score += Math.min(inputs, 20);
    if (/\\section\b/.test(text)) score += 5;
    if (/\\(?:bibliography|printbibliography)\b|\\begin\s*\{thebibliography\}/.test(text)) {
      score += 8;
      reasons.push("bibliography");
    }
    score += Math.min(10, Math.round(text.length / 20000));
    candidates.push({ file, score, reasons });
  }
  candidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return { main: candidates.length ? candidates[0].file : null, candidates };
}

function insideRoot(root, target) {
  const rel = path.relative(root, target);
  return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function resolveInput(root, fromDir, name, cwd = root) {
  const clean = String(name).trim().replace(/^"(.*)"$/, "$1");
  if (!clean || clean.startsWith("|") || path.isAbsolute(clean) || /^[a-zA-Z]:/.test(clean)) return null;
  const tries = [];
  // TeX resolves relative to its working directory (the main file's folder);
  // the including file's folder and the source root are fallbacks.
  for (const base of new Set([cwd, fromDir, root])) {
    // Like TeX (kpathsea): name.tex first, then the name as given.
    if (!/\.tex$/i.test(clean)) tries.push(path.resolve(base, `${clean}.tex`));
    tries.push(path.resolve(base, clean));
  }
  let realRoot = null;
  for (const candidate of tries) {
    if (!insideRoot(root, candidate)) continue;
    try {
      const stat = fs.lstatSync(candidate);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      // lstat only checks the last component; a linked directory on the way
      // (symlink, junction) could still lead out of the root.
      if (realRoot === null) realRoot = fs.realpathSync(root);
      if (!insideRoot(realRoot, fs.realpathSync(candidate))) continue;
      return { file: candidate, size: stat.size };
    } catch {}
  }
  return null;
}

// Pull the body out of a \documentclass[main]{subfiles} file. Commented-out
// \begin{document} / \end{document} do not count.
function subfileBody(text) {
  const begin = findCode(text, /\\begin\s*\{document\}/);
  const end = begin && findCode(text, /\\end\s*\{document\}/, begin.end);
  if (!begin || !end) return text;
  // The newline ending the \begin{document} line is not an empty line.
  return text.slice(begin.end, end.start).replace(/^[ \t]*\r?\n/, "");
}

// ---------------------------------------------------------------------------
// Where an \input sits. TeX reads an \input file only when \input runs: inside
// a macro argument that is after the whole argument was read. Inlined there,
// the file's text becomes part of the argument: its first top-level "]" ends
// an enclosing optional argument (\twocolumn[ ... ]), and catcode changes
// (\makeatletter, verbatim) come too late for the text that follows them.

// Constructs that only work when TeX reads the file itself.
const CATCODE_SENSITIVE =
  /\\(?:makeatletter|makeatother|catcode|ExplSyntaxOn|ExplSyntaxOff|verb|Verb|lstinline|mintinline|obeylines|obeyspaces)(?![A-Za-z@])|\\begin\s*\{\s*(?:verbatim|Verbatim|BVerbatim|LVerbatim|SaveVerbatim|lstlisting|minted|comment|filecontents|alltt|spverbatim|verbatimtab|boxedverbatim)\*?\s*\}/;
// url/hyperref read their argument with % and # as plain characters.
const URL_COMMAND = /\\(?:url|path|href|nolinkurl)(?![A-Za-z@])\s*\{/;
const URL_SPECIAL = /\\(?:url|path|href|nolinkurl)\s*\{[^{}\n]*[%#]/;
const VERBATIM_ENV = /^(?:verbatim\*?|Verbatim\*?|lstlisting|minted|comment|filecontents\*?)$/;
const MATH_ENVS = new Set(
  "equation equation* align align* alignat alignat* flalign flalign* gather gather* multline multline* eqnarray eqnarray* math displaymath dmath dmath* dgroup dgroup*".split(" ")
);
// After these a "[" is a delimiter, not an optional argument.
const DELIMITER_COMMANDS = new Set("left right middle big Big bigg Bigg bigl bigr Bigl Bigr biggl biggr Biggl Biggr bigm Bigm biggm Biggm".split(" "));
// Optional arguments known to span lines and paragraphs; any other "[...]"
// is closed at the end of the line it opened on.
const LONG_OPTIONAL = new Set(["twocolumn"]);
// Catcode changes in the text around an \input: run inside an argument, they
// come after the argument (and an inlined file in it) was read.
const CATCODE_COMMANDS = new Set(["makeatletter", "makeatother", "catcode", "ExplSyntaxOn", "ExplSyntaxOff", "obeylines", "obeyspaces", "shorthandon", "shorthandoff"]);

function catcodeSensitive(text) {
  return text.split("\n").some((line) => {
    const code = splitComment(line)[0];
    return CATCODE_SENSITIVE.test(code) || (URL_COMMAND.test(code) && URL_SPECIAL.test(line));
  });
}

// An empty line or \par: not allowed in a short argument (LaTeX's \item[...]).
function hasParagraphBreak(text) {
  const lines = text.split("\n");
  if (lines.slice(0, -1).some((line) => /^[ \t\r]*$/.test(line))) return true;
  return codeLines(text).some(([, code]) => /\\par(?![A-Za-z@])/.test(code));
}

// Would `text` end an enclosing [...] argument: a "]" at its own brace depth 0?
function closesBracket(text) {
  let depth = 0;
  for (const [, code] of codeLines(text)) {
    for (let i = 0; i < code.length; i++) {
      const c = code[i];
      if (c === "\\") i++;
      else if (c === "{") depth++;
      else if (c === "}") depth = Math.max(0, depth - 1);
      else if (c === "]" && depth === 0) return true;
    }
  }
  return false;
}

// Reading context: brace depth, open optional arguments (TeX reads one up to
// the first "]" at the depth it was opened at), open environments, math mode,
// a catcode change made inside the current argument, and what precedes the
// next character (an optional argument only opens right after a control
// word, a closing "]" or the name of \begin{...}). Approximate by design: in
// doubt a "[" opens nothing, and math, the end of a line (a blank line for
// \twocolumn[...]), the end of a group or of an environment closes what it
// cannot contain. Brackets open around an \input stay open for the whole file.
const newContext = () => ({ depth: 0, brackets: [], envs: [], math: null, after: null, afterLong: false, catcode: false });
const cloneContext = (st) => ({
  depth: st.depth,
  brackets: st.brackets.map((b) => ({ ...b, inherited: true })),
  envs: st.envs.map((e) => ({ ...e })),
  math: st.math,
  after: null,
  afterLong: false,
  catcode: st.catcode,
});

// Back at top level, earlier catcode changes no longer matter: the text that
// follows is read after them, like an \input there.
function settle(st) {
  if (st.depth === 0 && !st.brackets.length) st.catcode = false;
}

function paragraphBreak(st) {
  st.math = null;
  st.brackets = st.brackets.filter((b) => b.long || b.inherited);
  st.after = null;
  settle(st);
}

// "\ldots [0, 1)" reads like an optional argument that never closes; real ones
// (but \twocolumn[...]) close on the line they open on.
function endOfLine(st) {
  if (!st.brackets.some((b) => !b.long && !b.inherited)) return;
  st.brackets = st.brackets.filter((b) => b.long || b.inherited);
  settle(st);
}

const isLetter = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "@";

// Index after a \verb-style argument whose delimiter is s[i] (or `end`).
function skipDelimited(s, i, end) {
  if (i >= end) return end;
  const close = s.indexOf(s[i], i + 1);
  return close === -1 || close >= end ? end : close + 1;
}

// Index after the brace group opening at s[i] (or `end`); % is not special.
function skipGroup(s, i, end) {
  let depth = 0;
  for (let j = i; j < end; j++) {
    if (s[j] === "\\") j++;
    else if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return j + 1;
  }
  return end;
}

function controlWord(st, name, s, j, end) {
  st.after = null;
  if (name === "verb" || name === "Verb") return skipDelimited(s, s[j] === "*" ? j + 1 : j, end);
  if (name === "lstinline" || name === "mintinline") {
    let k = j;
    if (s[k] === "[") {
      const close = s.indexOf("]", k);
      k = close === -1 || close >= end ? end : close + 1;
    }
    if (name === "mintinline" && s[k] === "{") k = skipGroup(s, k, end);
    return s[k] === "{" ? skipGroup(s, k, end) : skipDelimited(s, k, end);
  }
  if (name === "url" || name === "path" || name === "nolinkurl" || name === "href") {
    const k = /^\s*/.exec(s.slice(j, end))[0].length + j;
    return s[k] === "{" ? skipGroup(s, k, end) : name === "href" ? k : skipDelimited(s, k, end);
  }
  if (name === "par") {
    paragraphBreak(st);
    return j;
  }
  if (CATCODE_COMMANDS.has(name) && (st.depth > 0 || st.brackets.length > 0)) st.catcode = true;
  if (name === "begin" || name === "end") {
    const m = /^\s*\{([^{}]*)\}/.exec(s.slice(j, end));
    if (!m) return j;
    const env = m[1].trim();
    const k = j + m[0].length;
    if (name === "end") {
      // Valid LaTeX ends an environment at the brace depth it began at: a
      // deeper one means a body read verbatim (a custom listing) that only
      // looked unbalanced, so restore what \begin saw.
      const at = st.envs.map((e) => e.name).lastIndexOf(env);
      if (at !== -1) {
        const open = st.envs[at];
        st.envs.length = at;
        if (st.depth > open.depth) st.depth = open.depth;
        if (st.brackets.length > open.brackets) st.brackets.length = open.brackets;
        st.math = open.math;
        settle(st);
      } else if (st.math === `env:${env}`) st.math = null;
      return k;
    }
    if (VERBATIM_ENV.test(env)) {
      // Its body is not TeX; a block that goes on past this line is skipped line by line.
      const close = new RegExp(`\\\\end\\s*\\{${env.replace(/\*/g, "\\*")}\\}`).exec(s.slice(k, end));
      return close ? k + close.index + close[0].length : end;
    }
    st.envs.push({ name: env, depth: st.depth, brackets: st.brackets.length, math: st.math });
    if (MATH_ENVS.has(env) && !st.math) st.math = `env:${env}`;
    st.after = "begin";
    st.afterLong = false;
    return k;
  }
  if (!DELIMITER_COMMANDS.has(name)) {
    st.after = "cw";
    st.afterLong = LONG_OPTIONAL.has(name);
  }
  return j;
}

function controlSymbol(st, sym) {
  if (sym === "(" && !st.math) st.math = "\\(";
  else if (sym === ")" && st.math === "\\(") st.math = null;
  else if (sym === "[" && !st.math) st.math = "\\[";
  else if (sym === "]" && st.math === "\\[") st.math = null;
  st.after = null;
}

// Advance `st` over s[i, end): one line of TeX (an unescaped % ends it).
function scanContext(st, s, i = 0, end = s.length) {
  while (i < end) {
    const c = s[i];
    if (c === "\\") {
      let j = i + 1;
      if (j < end && isLetter(s[j])) {
        while (j < end && isLetter(s[j])) j++;
        i = controlWord(st, s.slice(i + 1, j), s, j, end);
      } else {
        controlSymbol(st, j < end ? s[j] : "");
        i = Math.min(end, j + 1);
      }
      continue;
    }
    if (c === "%") return;
    if (c === "{") {
      st.depth++;
      st.after = null;
    } else if (c === "}") {
      if (st.depth > 0) {
        st.depth--;
        // A group cannot end inside an optional argument opened in it.
        while (st.brackets.length && st.brackets[st.brackets.length - 1].depth > st.depth) st.brackets.pop();
        settle(st);
      }
      st.after = null;
    } else if (c === "[") {
      if (!st.math && (st.after === "cw" || st.after === "]" || st.after === "begin")) st.brackets.push({ depth: st.depth, long: st.afterLong });
      st.after = null;
    } else if (c === "]") {
      const top = st.brackets[st.brackets.length - 1];
      if (!st.math && top && top.depth === st.depth) {
        st.brackets.pop();
        st.after = "]";
        st.afterLong = top.long;
        settle(st);
      } else st.after = null;
    } else if (c === "$") {
      const double = i + 1 < end && s[i + 1] === "$";
      if (!st.math) {
        st.math = double ? "$$" : "$";
        if (double) i++;
      } else if (st.math === "$$") {
        if (double) {
          st.math = null;
          i++;
        }
      } else if (st.math === "$") st.math = null;
      st.after = null;
    } else if (c === "*") {
      if (st.after !== "cw") st.after = null;
    } else if (c !== " " && c !== "\t" && c !== "\r") {
      st.after = null;
    }
    i++;
  }
}

// Inline \input/\include/\subfile occurring after \begin{document} (in the main
// file) and anywhere inside inlined files. Returns { text, inlined, missing,
// deferred, encoding }. An input inside an argument or group stays an \input
// (listed in `deferred`) when its file changes catcodes or the argument did so
// before it; one inside an open optional argument is wrapped in braces when
// its text holds a top-level "]".
// options.conservative: inline only at brace depth 0 outside any [...].
function flattenInputs(root, mainRel, options = {}) {
  const inlined = [];
  const missing = [];
  const deferred = [];
  const maxBytes = options.maxInlineBytes || MAX_INLINE_BYTES;
  const conservative = !!options.conservative;
  const mainFile = path.join(root, ...mainRel.split("/"));
  // The pipeline compiles in the main file's folder, so TeX looks there.
  const mainDir = path.dirname(mainFile);
  const { text: mainText, encoding } = readTexFile(mainFile);

  const expand = (text, fromDir, depth, stack, bodyOnly, st) => {
    const lines = text.split("\n");
    let inBody = !bodyOnly;
    let verbatimEnd = null;
    for (let k = 0; k < lines.length; k++) {
      const line = lines[k];
      if (verbatimEnd) {
        const at = line.indexOf(verbatimEnd);
        if (at !== -1) {
          // TeX goes on after the end marker (inputs there stay as they are).
          if (inBody) {
            scanContext(st, line, at + verbatimEnd.length);
            endOfLine(st);
          }
          verbatimEnd = null;
        }
        continue;
      }
      // Code before an unescaped % only.
      let [code, rest] = splitComment(line);
      verbatimEnd = openVerbatim(code);
      let head = "";
      if (!inBody) {
        const begin = /\\begin\s*\{document\}/.exec(code);
        if (!begin) continue;
        inBody = true;
        // The rest of the \begin{document} line is body text too.
        head = code.slice(0, begin.index + begin[0].length);
        code = code.slice(head.length);
      }
      if (/^[ \t\r]*$/.test(line)) {
        paragraphBreak(st);
        continue;
      }
      const raw = head ? line.slice(head.length) : line;
      if (!/\\(?:input|include|subfile)\b/.test(code)) {
        scanContext(st, raw);
        endOfLine(st);
        continue;
      }
      let pos = 0;
      const replaced = code.replace(
        /\\(input|include|subfile)\s*(?:\{([^{}]+)\}|\s+([^\s{}%\\]+))/g,
        (whole, cmd, braced, bare, offset) => {
          scanContext(st, raw, pos, offset);
          pos = offset + whole.length;
          st.after = null;
          const name = (braced || bare || "").trim();
          if (cmd === "input" && bare && /^[{\\]/.test(bare)) return whole;
          if (depth >= MAX_DEPTH) return whole;
          const hit = resolveInput(root, fromDir, name, mainDir);
          if (!hit) {
            missing.push(name);
            return whole;
          }
          if (hit.size > maxBytes || stack.includes(hit.file)) return whole;
          const rel = path.relative(root, hit.file).split(path.sep).join("/");
          if (!/\.(?:tex|ltx|latex|txt|sty?)$/i.test(rel) && /\.(?:pdf|png|jpe?g|eps|pgf|tikz)$/i.test(rel)) return whole;
          let child = readTexFile(hit.file).text;
          if (cmd === "subfile") child = subfileBody(child);
          else if (hasDocumentClass(child)) return whole;
          child = cutAtEndinput(child);
          if (child === null) return whole;
          const top = st.brackets[st.brackets.length - 1];
          const inBracket = !!top && top.depth === st.depth;
          // In an argument the file is read too early when inlined: keep it an
          // \input if it changes catcodes, if the text before it in the
          // argument did, or if it ends a paragraph inside a short [...].
          if (
            (st.depth > 0 || st.brackets.length > 0) &&
            (conservative || st.catcode || catcodeSensitive(child) || (inBracket && !top.long && hasParagraphBreak(child)))
          ) {
            deferred.push(rel);
            return whole;
          }
          inlined.push(rel);
          // Nested inputs are read in this input's context.
          const expanded = expand(child, path.dirname(hit.file), depth + 1, [...stack, hit.file], false, cloneContext(st));
          let body = expanded.endsWith("\n") ? expanded : `${expanded}\n`;
          if (inBracket && closesBracket(body)) body = `{${body}}`;
          return cmd === "include" ? `\\clearpage\n${body}\\clearpage\n` : body;
        }
      );
      scanContext(st, raw, pos);
      endOfLine(st);
      if (replaced === code) continue;
      let next = head + replaced + rest;
      if (!rest) {
        // A line-final \input: the line's own newline already ends the file's
        // last line, so the body's newline would leave an empty line (a \par
        // TeX never sees). An empty file must not blank the line either.
        const cr = code.endsWith("\r") ? "\r" : "";
        const trimmed = next.replace(/\r?\n[ \t\r]*$/, "");
        if (trimmed !== next) next = (trimmed.trim() ? trimmed : "%") + cr;
      }
      lines[k] = next;
    }
    return lines.join("\n");
  };

  const text = expand(mainText, path.dirname(mainFile), 0, [mainFile], true, newContext());
  return { text, inlined, missing, deferred, encoding };
}

module.exports = {
  decodeTex,
  findMainTex,
  flattenInputs,
  listFiles,
  readTexFile,
  resolveInput,
  stripComments,
};
