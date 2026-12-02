// XeLaTeX tooling for translated papers: find a TeX installation, make an
// (English, usually pdfLaTeX-oriented) arXiv source compile under XeLaTeX with
// Chinese support, run the passes with timeouts, and parse the log.
//
// Untrusted sources: always -no-shell-escape, nonstop mode, kpathsea
// openin_any/openout_any = p (no absolute or parent paths), bounded wall time
// per pass, and the whole process tree is killed on timeout/cancel.

const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");

const EXE = process.platform === "win32" ? ".exe" : "";

// ---------------------------------------------------------------------------
// Discovery

function texLiveYears(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => /^\d{4}$/.test(n))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function candidateBinDirs({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const dirs = [];
  const pathVar = env.PATH || env.Path || "";
  for (const p of pathVar.split(platform === "win32" ? ";" : ":")) if (p) dirs.push(p.replace(/^"|"$/g, ""));
  if (platform === "win32") {
    for (const drive of "CDEFGHIJ") {
      const root = `${drive}:\\texlive`;
      if (!exists(root)) continue;
      for (const year of texLiveYears(root)) {
        for (const arch of ["windows", "win64", "win32"]) dirs.push(path.win32.join(root, year, "bin", arch));
      }
    }
    const local = env.LOCALAPPDATA || "";
    if (local) dirs.push(path.win32.join(local, "Programs", "MiKTeX", "miktex", "bin", "x64"));
    for (const pf of [env.ProgramFiles, env["ProgramFiles(x86)"]].filter(Boolean)) {
      dirs.push(path.win32.join(pf, "MiKTeX", "miktex", "bin", "x64"));
      dirs.push(path.win32.join(pf, "MiKTeX", "miktex", "bin"));
    }
  } else if (platform === "darwin") {
    dirs.push("/Library/TeX/texbin");
    for (const year of texLiveYears("/usr/local/texlive")) dirs.push(`/usr/local/texlive/${year}/bin/universal-darwin`);
    dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  } else {
    for (const year of texLiveYears("/usr/local/texlive")) dirs.push(`/usr/local/texlive/${year}/bin/x86_64-linux`);
    dirs.push("/usr/bin", "/usr/local/bin");
  }
  return [...new Set(dirs)];
}

// Returns { binDir, xelatex, xdvipdfmx, bibtex, biber, source } or null.
function findTex(options = {}) {
  const platform = options.platform || process.platform;
  const exists = options.exists || fs.existsSync;
  const exe = platform === "win32" ? ".exe" : "";
  const join = platform === "win32" ? path.win32.join : path.posix.join;
  const tryDir = (dir, source) => {
    if (!dir) return null;
    const xelatex = join(dir, `xelatex${exe}`);
    if (!exists(xelatex)) return null;
    const pick = (name) => {
      const p = join(dir, `${name}${exe}`);
      return exists(p) ? p : null;
    };
    return {
      binDir: dir,
      xelatex,
      xdvipdfmx: pick("xdvipdfmx"),
      bibtex: pick("bibtex"),
      biber: pick("biber"),
      source,
    };
  };
  if (options.configuredDir) {
    const hit = tryDir(options.configuredDir, "configured");
    if (hit) return hit;
  }
  for (const dir of candidateBinDirs({ platform, env: options.env || process.env, exists })) {
    const hit = tryDir(dir, "auto");
    if (hit) return hit;
  }
  return null;
}

function texVersion(xelatex, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(xelatex, ["--version"], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      resolve(String(stdout || "").split(/\r?\n/)[0].trim() || null);
    });
  });
}

// ---------------------------------------------------------------------------
// Source preparation for XeLaTeX + Chinese

// pdfTeX-only lines that break XeTeX (an undefined primitive followed by
// "=5" is even typeset before \documentclass). Each is commented out, never
// deleted, so line numbers stay stable for error mapping.
const PDFTEX_ONLY_LINE = [
  /^\s*\\pdfoutput\s*=?\s*\d+/,
  /^\s*\\pdfminorversion\s*=?\s*\d+/,
  /^\s*\\pdfsuppresswarningpagegroup\s*=?\s*\d+/,
  /^\s*\\pdfobjcompresslevel\s*=?\s*\d+/,
  /^\s*\\pdfcompresslevel\s*=?\s*\d+/,
  /^\s*\\pdfgentounicode\s*=?\s*\d+/,
  /^\s*\\input\s*\{?\s*glyphtounicode(?:\.tex)?\s*\}?/,
  /^\s*\\pdfinterwordspaceon\b/,
  /^\s*\\pdftrailerid\s*\{[^}]*\}/,
];

const LATIN_ENCODINGS = new Set(["T1", "OT1", "TS1", "LY1", "QX", "T5"]);

// Never define pdfTeX primitive names (\pdfinfo, \pdfglyphtounicode, ...):
// packages use "\ifx\pdfglyphtounicode\@undefined" to detect pdfTeX, and a
// stub makes them run more pdfTeX-only code (newtxmath then executes
// \pdfgentounicode=1 and "=1" lands on page 1). Instead the paper's own uses
// are renamed to these private gobblers (see normalizeLine).
const COMPAT_LINES = [
  "% --- PaperReader: XeLaTeX compatibility ---",
  "\\long\\def\\PRgobble#1{}",
  "\\long\\def\\PRgobbletwo#1#2{}",
  // Defined by inputenc for pdfTeX only; XeTeX reads UTF-8 natively.
  "\\providecommand{\\DeclareUnicodeCharacter}[2]{}",
];

// pdfTeX-only commands with brace arguments, renamed in place (works for
// multi-line arguments because only the command token changes).
const PDFTEX_ARG_COMMANDS = [
  { re: /\\pdf(?:info|catalog|names|trailer)(?![A-Za-z@])\s*(?=\{)/g, to: "\\PRgobble" },
  { re: /\\pdfglyphtounicode(?![A-Za-z@])\s*(?=\{)/g, to: "\\PRgobbletwo" },
];

// pdfLaTeX papers name PostScript font families (Times = ptm, Helvetica =
// phv, ...) that only exist in 8-bit encodings. Under XeLaTeX + ctex the text
// encoding is TU, so declare TU shapes backed by the TeX Gyre clones shipped
// with TeX Live. Declared before \documentclass so class-time font selection
// already finds them (font selection caches substitutions per size).
const PS_FAMILIES = {
  ptm: "texgyretermes",
  phv: "texgyreheros",
  pcr: "texgyrecursor",
  ppl: "texgyrepagella",
  pbk: "texgyrebonum",
  pnc: "texgyreschola",
  pag: "texgyreadventor",
};

function fontAliasBlock() {
  const lines = ["% --- PaperReader: TU aliases for PostScript font families (TeX Gyre) ---"];
  for (const [fam, file] of Object.entries(PS_FAMILIES)) {
    const f = (style, extra = "") => `"[${file}-${style}.otf]:mapping=tex-text;${extra}"`;
    lines.push(
      `\\DeclareFontFamily{TU}{${fam}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{m}{n}{<->${f("regular")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{b}{n}{<->${f("bold")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{m}{it}{<->${f("italic")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{b}{it}{<->${f("bolditalic")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{m}{sc}{<->${f("regular", "+smcp;")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{b}{sc}{<->${f("bold", "+smcp;")}}{}`,
      `\\DeclareFontShape{TU}{${fam}}{bx}{n}{<->ssub * ${fam}/b/n}{}`,
      `\\DeclareFontShape{TU}{${fam}}{bx}{it}{<->ssub * ${fam}/b/it}{}`,
      `\\DeclareFontShape{TU}{${fam}}{bx}{sc}{<->ssub * ${fam}/b/sc}{}`,
      `\\DeclareFontShape{TU}{${fam}}{m}{sl}{<->ssub * ${fam}/m/it}{}`,
      `\\DeclareFontShape{TU}{${fam}}{b}{sl}{<->ssub * ${fam}/b/it}{}`,
      `\\DeclareFontShape{TU}{${fam}}{bx}{sl}{<->ssub * ${fam}/b/it}{}`
    );
  }
  return lines.join("\n");
}

function chinesePackageLine({ fontset } = {}) {
  const opts = ["UTF8", "scheme=plain"];
  if (fontset) opts.push(`fontset=${fontset}`);
  // fontspec (loaded by ctex) resets the Latin defaults to Latin Modern; keep
  // whatever the class/preamble chose so English text keeps its typeface.
  return [
    "\\let\\PRsavedrm\\rmdefault\\let\\PRsavedsf\\sfdefault\\let\\PRsavedtt\\ttdefault",
    `\\usepackage[${opts.join(",")}]{ctex}`,
    "\\let\\rmdefault\\PRsavedrm\\let\\sfdefault\\PRsavedsf\\let\\ttdefault\\PRsavedtt\\normalfont",
  ].join("\n");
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

// Index of the first \documentclass outside a comment, or -1.
function documentClassIndex(tex) {
  let offset = 0;
  for (const line of tex.split("\n")) {
    const at = splitComment(line)[0].indexOf("\\documentclass");
    if (at !== -1) return offset + at;
    offset += line.length + 1;
  }
  return -1;
}

// Index of the first \begin{document} outside a comment, or -1.
function beginDocumentIndex(tex) {
  let offset = 0;
  for (const line of tex.split("\n")) {
    const m = /\\begin\s*\{document\}/.exec(splitComment(line)[0]);
    if (m) return offset + m.index;
    offset += line.length + 1;
  }
  return -1;
}

function stripDriverOptions(optionList) {
  return optionList
    .split(",")
    .map((s) => s.trim())
    .filter((p) => p && !/^(?:pdftex|dvips|dvipdfm|dvipdfmx|xetex|dvipdf|pdftex=?true)$/i.test(p))
    .join(",");
}

// Strip every pdfTeX-only primitive (and a \relax after it) from the start of
// a line; returns what follows them.
function stripPdftexOnly(line) {
  let rest = line;
  for (;;) {
    const re = PDFTEX_ONLY_LINE.find((r) => r.test(rest));
    if (!re) return rest;
    rest = rest.slice(re.exec(rest)[0].length).replace(/^\s*\\relax(?![A-Za-z@])/, "");
  }
}

// Comment out pdfTeX-only primitives at the start of a line. When code
// follows on the same line ("\pdfoutput=1 \documentclass{article}") it is
// kept and the primitive moves into a trailing comment. Returns null when the
// line has none; `then` post-processes the kept code (preamble normalisation).
function commentPdftexOnly(line, then = null) {
  if (!PDFTEX_ONLY_LINE.some((re) => re.test(line))) return null;
  const eol = line.endsWith("\r") ? "\r" : "";
  const body = eol ? line.slice(0, -1) : line;
  const rest = stripPdftexOnly(body);
  if (!splitComment(rest)[0].trim()) {
    return { line: `% [PaperReader: pdfTeX-only] ${line}`, change: `commented: ${line.trim().slice(0, 60)}` };
  }
  const removed = body.slice(0, body.length - rest.length).trim();
  const inner = then ? then(rest) : { line: rest, change: "" };
  const [code, comment] = splitComment(inner.line);
  return {
    line: `${code.replace(/\s+$/, "")} ${comment || "%"} [PaperReader: pdfTeX-only] ${removed}${eol}`,
    change: [`commented: ${removed.slice(0, 60)}`, inner.change].filter(Boolean).join("; "),
  };
}

// Normalise one preamble/support line for XeLaTeX. Never changes the number
// of lines. Returns { line, change } (change = description or "").
function normalizeLine(line) {
  const pdftex = commentPdftexOnly(line, normalizeLine);
  if (pdftex) return pdftex;
  const [code, comment] = splitComment(line);
  const changes = [];
  let next = code;
  for (const { re, to } of PDFTEX_ARG_COMMANDS) {
    next = next.replace(re, (whole) => {
      changes.push(`renamed: ${whole.trim()}`);
      return to;
    });
  }
  next = next.replace(/\\(usepackage|documentclass|RequirePackage)\s*\[([^\]]*)\]/g, (whole, cmd, opts) => {
    if (!/\b(?:pdftex|dvips|dvipdfm|dvipdfmx|xetex|dvipdf)\b/i.test(opts)) return whole;
    const kept = stripDriverOptions(opts);
    changes.push(`driver option removed: ${cmd}[${opts}]`);
    return kept ? `\\${cmd}[${kept}]` : `\\${cmd}`;
  });
  // XeTeX reads UTF-8 natively; inputenc only warns (utf8) or errors (others).
  next = next.replace(/\\(usepackage|RequirePackage)\s*(\[[^\]]*\])?\s*\{\s*(?:inputenc|inputenx)\s*\}/g, (whole) => {
    changes.push(`inputenc removed: ${whole}`);
    return "\\relax";
  });
  // 8-bit Latin font encodings switch text away from TU and clash with
  // xeCJK (e.g. "Cannot use \XeTeXglyph with ptmr8c" under microtype). Keep
  // other encodings (T2A, LGR, ...) but make TU the default again.
  next = next.replace(/\\(usepackage|RequirePackage)\s*(?:\[([^\]]*)\])?\s*\{\s*fontenc\s*\}/g, (whole, cmd, opts) => {
    const list = (opts || "").split(",").map((s) => s.trim()).filter(Boolean);
    const others = list.filter((enc) => !LATIN_ENCODINGS.has(enc.toUpperCase()));
    changes.push(`fontenc normalised: ${whole}`);
    if (!others.length) return "\\relax";
    return `\\${cmd}[${[...others, "TU"].join(",")}]{fontenc}`;
  });
  // pdfLaTeX CJK packages conflict with ctex/xeCJK (Chinese names, etc.).
  next = next.replace(/\\(usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{\s*(?:CJK|CJKutf8)\s*\}/g, (whole) => {
    changes.push(`CJK package removed: ${whole}`);
    return "\\relax";
  });
  // Packages that run pdfTeX primitives unconditionally and only add PDF
  // metadata: axessibility[accsupp] (CVPR-style templates) executes
  // \pdfcompresslevel=0 and \pdfgentounicode=1 under every engine.
  next = next.replace(/\\(usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{\s*(?:axessibility)\s*\}/g, (whole) => {
    changes.push(`pdfTeX-only package removed: ${whole}`);
    return "\\relax";
  });
  return { line: next === code ? line : next + comment, change: changes.join("; ") };
}

// Normalise a support file (.tex/.sty/.cls from the source tree) line by line.
function normalizeSupportText(text) {
  const changes = [];
  const lines = String(text).split("\n");
  for (let k = 0; k < lines.length; k++) {
    const r = normalizeLine(lines[k]);
    if (r.change) {
      lines[k] = r.line;
      changes.push(r.change);
    }
  }
  return { text: lines.join("\n"), changes };
}

// Apply normalizeSupportText to every .tex/.sty/.cls file under dir, except
// `skipRel` (the main file, which is written separately). Returns change count.
function normalizeSourceTree(dir, skipRel = "") {
  let count = 0;
  const skip = skipRel ? path.resolve(dir, skipRel) : "";
  const walk = (current, depth) => {
    if (depth > 12) return;
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/\.(?:tex|sty|cls|ltx)$/i.test(entry.name) || path.resolve(full) === skip) continue;
      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      if (buf.length > 8 * 1024 * 1024) continue;
      const original = buf.toString("latin1");
      // Work on latin1 so arbitrary bytes round-trip unchanged.
      const result = normalizeSupportText(original);
      if (result.changes.length) {
        fs.writeFileSync(full, Buffer.from(result.text, "latin1"));
        count += result.changes.length;
      }
    }
  };
  walk(dir, 0);
  return count;
}

// Code only: a commented-out "%\usepackage{ctex}" is not Chinese support.
function stripCommentsKeepLines(text) {
  return String(text || "")
    .split("\n")
    .map((line) => splitComment(line)[0])
    .join("\n");
}

function loadsChinesePackage(preamble) {
  return /\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\b(?:ctex|xeCJK)\b[^}]*\}|\\documentclass\s*(?:\[[^\]]*\])?\s*\{\s*ctex(?:art|rep|book|beamer)\s*\}/.test(
    stripCommentsKeepLines(preamble)
  );
}

// Returns { tex, changes, lineOffset }. options:
//   placement: "after-class" (default) | "before-document" — where ctex goes
//   fontset, noChinese, fontAliases(false to skip)
// wrapfig floats are sized for the English paragraph beside them. The
// Chinese text is much shorter, so the wrap ends early and the figure or
// table runs into what follows (or off the page). Both builds turn them into
// ordinary floats of the same width: one line in, one line out, so line
// numbers stay aligned. An \end is only rewritten when its \begin was (a
// \begin whose arguments span lines is left alone, with its \end).
const WRAP_BEGIN = /\\begin\s*\{(wrapfigure|wraptable)\}\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g;
const WRAP_END = /\\end\s*\{(wrapfigure|wraptable)\}/g;

function rewriteWrapFloats(code, open, topLevel = true) {
  let changed = false;
  let out = code.replace(WRAP_BEGIN, (whole, env, width) => {
    // A float inside a list, minipage or box is "Not in outer par mode".
    if (!topLevel) return whole;
    changed = true;
    open[env] = (open[env] || 0) + 1;
    // Width 0pt asks wrapfig for the natural width: use the full line instead.
    const w = /^\s*(?:0+(?:\.0*)?|\.0+)\s*(?:pt|\\[A-Za-z]+)?\s*$/.test(width) ? "\\linewidth" : width.trim();
    return `\\begin{${env === "wraptable" ? "table" : "figure"}}[htbp]\\centering\\begin{minipage}{${w}}`;
  });
  out = out.replace(WRAP_END, (whole, env) => {
    if (!open[env]) return whole;
    open[env]--;
    changed = true;
    return `\\end{minipage}\\end{${env === "wraptable" ? "table" : "figure"}}`;
  });
  return changed ? out : null;
}

// Authors tighten the English layout with negative skips at the end of a
// float body or right after it. A float that the shorter translation lets
// stay "here" in the running text then pulls the next paragraph onto its
// caption. Both builds drop exactly those skips (same line, same width).
const NEG_VSPACE = /\\vspace\*?\s*\{\s*-[^{}]*\}/;
const FLOAT_END = /\\end\s*\{(?:figure|table)\*?\}/;

function clampFloatSkips(lines, inBodyFrom) {
  const changes = [];
  const codeOf = (k) => splitComment(lines[k])[0];
  const setCode = (k, code) => {
    lines[k] = code + splitComment(lines[k])[1];
    changes.push("negative float spacing removed");
  };
  const ZERO = "\\vspace{0pt}";
  for (let k = inBodyFrom; k < lines.length; k++) {
    let code = codeOf(k);
    let end = FLOAT_END.exec(code);
    if (!end) continue;
    // 1) The skip that ends the float body: "...\vspace{-x}\end{figure}" (a
    //    \label in between is fine), or a line holding only that skip above
    //    an \end{figure} that starts its line.
    const head = code.slice(0, end.index);
    const last = /\\vspace\*?\s*\{\s*-[^{}]*\}(\s*(?:\\label\s*\{[^{}]*\}\s*)?)$/.exec(head);
    if (last) {
      code = head.slice(0, last.index) + ZERO + last[1] + code.slice(end.index);
      setCode(k, code);
      end = FLOAT_END.exec(code);
    } else if (!head.trim()) {
      for (let j = k - 1; j >= inBodyFrom; j--) {
        const prev = codeOf(j);
        const trimmed = prev.trim();
        if (!trimmed || /^\\label\s*\{[^{}]*\}$/.test(trimmed)) continue;
        const only = /^(\s*)\\vspace\*?\s*\{\s*-[^{}]*\}(\s*)$/.exec(prev);
        if (only) setCode(j, only[1] + ZERO + only[2]);
        break;
      }
    }
    // 2) The skip right after the float: "\end{figure}\vspace{-x}", or a
    //    negative \vspace that starts the next non-blank line.
    const after = code.slice(end.index + end[0].length);
    const lead = /^(\s*)\\vspace\*?\s*\{\s*-[^{}]*\}/.exec(after);
    if (lead) {
      setCode(k, code.slice(0, end.index + end[0].length) + lead[1] + ZERO + after.slice(lead[0].length));
    } else if (!after.trim()) {
      for (let j = k + 1; j < lines.length; j++) {
        const nextCode = codeOf(j);
        if (!nextCode.trim()) continue;
        const m = /^(\s*)\\vspace\*?\s*\{\s*-[^{}]*\}/.exec(nextCode);
        if (m) setCode(j, m[1] + ZERO + nextCode.slice(m[0].length));
        break;
      }
    }
  }
  return changes;
}

// Environments between \begin{document} and a line (a wrap float is only
// rewritten at top level). Counts \begin/\end on the code part of each line.
function trackEnvironments(stack, code) {
  const re = /\\(begin|end)\s*\{([^{}]+)\}/g;
  let m;
  while ((m = re.exec(code))) {
    const name = m[2].trim();
    if (name === "document") continue;
    if (m[1] === "begin") stack.push(name);
    else {
      const at = stack.lastIndexOf(name);
      if (at !== -1) stack.splice(at, 1);
    }
  }
}

function prepareForXelatex(tex, options = {}) {
  const changes = [];
  const lines = String(tex).split("\n");
  let removedCjk = false;
  let inBody = false;
  let bodyFrom = -1;
  const wrapOpen = {};
  const envStack = [];
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (!inBody && /\\begin\s*\{document\}/.test(splitComment(line)[0])) {
      inBody = true;
      bodyFrom = k;
    }
    if (inBody) {
      // Inlined body files can still carry a stray \pdfoutput=1 line.
      const pdftex = commentPdftexOnly(line);
      if (pdftex) {
        lines[k] = pdftex.line;
        changes.push(pdftex.change);
      }
      const [code, comment] = splitComment(lines[k]);
      if (/\\(?:begin|end)\s*\{wrap(?:figure|table)\}/.test(code)) {
        // Top level = nothing open but the wrap floats themselves.
        const topLevel = envStack.every((name) => name === "wrapfigure" || name === "wraptable");
        const wrapped = rewriteWrapFloats(code, wrapOpen, topLevel);
        if (wrapped !== null) {
          lines[k] = wrapped + comment;
          changes.push("wrap float turned into a regular float");
        }
      }
      trackEnvironments(envStack, code);
      continue;
    }
    const r = normalizeLine(line);
    if (r.change) {
      lines[k] = r.line;
      changes.push(r.change);
      if (/CJK package removed/.test(r.change)) removedCjk = true;
    }
  }
  if (bodyFrom !== -1) changes.push(...clampFloatSkips(lines, bodyFrom));
  let out = lines.join("\n");
  const classAt = documentClassIndex(out);
  const m = classAt === -1 ? null : /^\\documentclass\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/.exec(out.slice(classAt));
  if (!m) throw Object.assign(new Error("no \\documentclass found"), { code: "NO_DOCUMENTCLASS" });
  const classEnd = classAt + m[0].length;
  const preamble = out.slice(0, Math.max(classEnd, beginDocumentIndex(out)));
  const chinese = options.noChinese || loadsChinesePackage(preamble) ? "" : chinesePackageLine(options);
  if (!chinese && !options.noChinese) changes.push("document already loads ctex/xeCJK");
  const compat = [...COMPAT_LINES];
  if (removedCjk) compat.push("\\newenvironment{CJK}[2]{}{}", "\\newenvironment{CJK*}[2]{}{}");
  const placement = options.placement === "before-document" ? "before-document" : "after-class";
  // Compat definitions go before \documentclass so a local .cls that uses
  // \pdfinfo{...} (renamed to \PRgobble) already finds them.
  const before = `${compat.join("\n")}\n${options.fontAliases === false ? "" : `${fontAliasBlock()}\n`}`;
  const afterClass = placement === "after-class" && chinese ? `\n${chinese}\n` : "";
  out = out.slice(0, classAt) + before + out.slice(classAt, classEnd) + afterClass + out.slice(classEnd);
  let beforeDocument = "";
  if (placement === "before-document" && chinese) {
    const at = beginDocumentIndex(out);
    if (at === -1) throw Object.assign(new Error("no \\begin{document} found"), { code: "NO_DOCUMENT" });
    beforeDocument = `% --- PaperReader: Chinese support (late) ---\n${chinese}\n`;
    out = out.slice(0, at) + beforeDocument + out.slice(at);
  }
  if (chinese) changes.push(`ctex injected (${placement})`);
  const newlines = (t) => (t.match(/\n/g) || []).length;
  return { tex: out, changes, lineOffset: newlines(before) + newlines(afterClass) + newlines(beforeDocument), placement };
}

// ---------------------------------------------------------------------------
// Running TeX

function killTree(child) {
  if (!child || child.exitCode != null) return;
  if (process.platform === "win32") {
    try {
      const k = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      k.on("error", () => {});
    } catch {}
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  }
}

function run(cmd, args, options = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: options.cwd,
        env: {
          ...process.env,
          max_print_line: "10000",
          error_line: "254",
          half_error_line: "238",
          // Untrusted sources: no shell escape, no reading/writing outside the
          // build directory via absolute or parent paths (TeX Live kpathsea).
          shell_escape: "f",
          openin_any: "p",
          openout_any: "p",
          // cmd.exe-style lookups must not pick up executables from the
          // (untrusted) working directory.
          NoDefaultCurrentDirectoryInExePath: "1",
          ...(options.env || {}),
        },
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ code: null, error, timedOut: false, aborted: false, ms: 0, stdout: "" });
      return;
    }
    let stdout = "";
    const cap = (chunk) => {
      if (stdout.length < 400000) stdout += chunk.toString("utf8");
    };
    child.stdout.on("data", cap);
    child.stderr.on("data", cap);
    let timedOut = false;
    let aborted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, options.timeoutMs || 240000);
    const onAbort = () => {
      aborted = true;
      killTree(child);
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", (error) => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      resolve({ code: null, error, timedOut, aborted, ms: Date.now() - started, stdout });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      resolve({ code, timedOut, aborted, ms: Date.now() - started, stdout });
    });
  });
}

// ---------------------------------------------------------------------------
// Log parsing

const FILE_LINE_ERROR = /^(.*?\.(?:tex|ltx|sty|cls|bbl|aux|toc|lof|lot|out|clo|def|cfg|fd|nav|snm|tikz|pgf)):(\d+): (.*)$/gm;

function parseLog(log, mainName = "main.tex") {
  const text = String(log || "");
  const errors = [];
  let m;
  FILE_LINE_ERROR.lastIndex = 0;
  while ((m = FILE_LINE_ERROR.exec(text))) {
    const file = m[1].replace(/^\.[\\/]/, "").replace(/\\/g, "/");
    errors.push({ file, line: Number(m[2]), message: m[3].trim(), main: path.posix.basename(file) === mainName });
  }
  // Classic "! message ... l.N" errors (when -file-line-error was not active).
  // The l.N must belong to this error: never scan past the next "! " line.
  const classic = /^! (.*)$(?:(?:(?!^! )[\s\S])*?^l\.(\d+))?/gm;
  if (!errors.length) {
    while ((m = classic.exec(text))) {
      errors.push({ file: null, line: m[2] ? Number(m[2]) : null, message: m[1].trim(), main: true });
    }
  }
  const missingChars = [];
  for (const mm of text.matchAll(/Missing character: There is no (.+?) \((U\+[0-9A-F]+)\) in font ([^!\n]+)!/g)) {
    missingChars.push({ char: mm[1], code: mm[2], font: mm[3].trim() });
  }
  const pagesMatch = /Output written on .*?\((\d+) pages?/.exec(text);
  const fatal = /Emergency stop|Fatal error occurred|no output PDF file produced|TeX capacity exceeded/.test(text);
  // (rerunfilecheck's real warning says "Rerun to get ..."; its package banner
  // and "has not changed" info lines appear in every hyperref log.)
  const rerun = /Rerun to get|Label\(s\) may have changed|Citation\(s\) may have changed|Rerun LaTeX/.test(text);
  const undefinedRefs = /There were undefined (?:references|citations)/.test(text);
  return { errors, missingChars, pages: pagesMatch ? Number(pagesMatch[1]) : 0, fatal, rerun, undefinedRefs };
}

function errorKey(e) {
  return `${e.message.replace(/\s+/g, " ").slice(0, 80)}`;
}

// ---------------------------------------------------------------------------
// Bibliography + build artifacts

function bibliographyPlan(workDir, jobname, tex) {
  const has = (f) => fs.existsSync(path.join(workDir, f));
  if (has(`${jobname}.bbl`)) return { tool: null, reason: "bbl shipped" };
  const code = stripCommentsKeepLines(tex);
  const biblatex = /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{biblatex\}/.exec(code);
  if (biblatex) {
    if (/\bbackend\s*=\s*bibtex/.test(biblatex[1] || "")) return { tool: "bibtex", reason: "biblatex (backend=bibtex)" };
    return { tool: "biber", reason: "biblatex" };
  }
  if (/\\bibliography\s*\{/.test(code)) return { tool: "bibtex", reason: "bibtex" };
  return { tool: null, reason: "no bibliography" };
}

const ARTIFACT_EXTS = [".aux", ".toc", ".lof", ".lot", ".out", ".nav", ".snm", ".vrb", ".bcf", ".run.xml", ".blg", ".xdv", ".log", ".loa", ".brf", ".thm"];

// Remove stale auxiliary files of a previous attempt (a broken .aux from a
// failed attempt would otherwise fail the next one at \begin{document}). A
// .bbl is only removed when it was generated, never when the source shipped
// it.
function cleanBuildArtifacts(workDir, jobname, { removeBbl = false } = {}) {
  let removed = 0;
  const targets = ARTIFACT_EXTS.map((ext) => `${jobname}${ext}`);
  if (removeBbl) targets.push(`${jobname}.bbl`);
  targets.push(`${jobname}.pdf`);
  for (const name of targets) {
    try {
      fs.unlinkSync(path.join(workDir, name));
      removed++;
    } catch {}
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Compile driver

// compile({ tex, workDir, jobname, signal, timeoutMs, onPass, startedAt }) → {
//   ok, pdfPath, log, parsed, passes: [{engine, label, ms, code}], bibliography }
// All TeX passes run with -no-pdf; one xdvipdfmx run then writes the PDF with
// fast compression (-z 1: image-heavy papers otherwise spend minutes in
// zlib level 9).
async function compile(options) {
  const { tex: texInfo, workDir, jobname } = options;
  if (!texInfo || !texInfo.xelatex) throw Object.assign(new Error("XeLaTeX not found"), { code: "TEX_NOT_FOUND" });
  const mainFile = `${jobname}.tex`;
  const timeoutMs = options.timeoutMs || 240000;
  const passes = [];
  const useDriver = !!texInfo.xdvipdfmx && options.separateDriver !== false;
  const engineArgs = (final) => [
    "-interaction=nonstopmode",
    "-no-shell-escape",
    "-file-line-error",
    "-synctex=0",
    ...(final && !useDriver ? [] : ["-no-pdf"]),
    mainFile,
  ];
  const texPass = async (final, label) => {
    if (options.signal && options.signal.aborted) throw abortError();
    if (options.onPass) options.onPass(label);
    const r = await run(texInfo.xelatex, engineArgs(final), { cwd: workDir, timeoutMs, signal: options.signal });
    passes.push({ engine: "xelatex", label, ms: r.ms, code: r.code, timedOut: r.timedOut });
    if (r.aborted) throw abortError();
    if (r.error) throw Object.assign(new Error(`could not start XeLaTeX: ${r.error.message}`), { code: "TEX_SPAWN" });
    if (r.timedOut) throw Object.assign(new Error(`XeLaTeX timed out after ${Math.round(timeoutMs / 1000)} s`), { code: "TEX_TIMEOUT" });
    return readLog(workDir, jobname);
  };
  const source = fs.readFileSync(path.join(workDir, mainFile), "utf8");
  const bib = bibliographyPlan(workDir, jobname, source);
  let log = await texPass(false, "pass1");
  let parsed = parseLog(log, mainFile);
  if (!parsed.fatal && bib.tool) {
    const tool = bib.tool === "biber" ? texInfo.biber : texInfo.bibtex;
    if (tool) {
      if (options.onPass) options.onPass(bib.tool);
      const r = await run(tool, [jobname], { cwd: workDir, timeoutMs: 120000, signal: options.signal });
      passes.push({ engine: bib.tool, label: bib.tool, ms: r.ms, code: r.code, timedOut: r.timedOut });
      if (r.aborted) throw abortError();
      // A failed BibTeX run (e.g. the .bib was not shipped) leaves an empty
      // .bbl whose "missing \item" error would only add noise.
      const bbl = path.join(workDir, `${jobname}.bbl`);
      try {
        if (r.code !== 0 && !/\\bibitem|\\entry\b/.test(fs.readFileSync(bbl, "utf8"))) fs.unlinkSync(bbl);
      } catch {}
      log = await texPass(false, "pass2");
      parsed = parseLog(log, mainFile);
    }
  }
  let driver = null;
  if (!parsed.fatal) {
    log = await texPass(true, "final");
    parsed = parseLog(log, mainFile);
    if (!parsed.fatal && parsed.rerun && options.allowExtraPass !== false) {
      log = await texPass(true, "final-rerun");
      parsed = parseLog(log, mainFile);
    }
    // Only an .xdv written by this compile: a stale one (the final pass wrote
    // no pages) would otherwise become a fresh-looking PDF of old content.
    if (useDriver && !parsed.fatal && isFresh(path.join(workDir, `${jobname}.xdv`), options.startedAt)) {
      if (options.signal && options.signal.aborted) throw abortError();
      if (options.onPass) options.onPass("pdf");
      const r = await run(texInfo.xdvipdfmx, ["-q", "-E", "-z", "1", "-o", `${jobname}.pdf`, `${jobname}.xdv`], {
        cwd: workDir,
        timeoutMs,
        signal: options.signal,
      });
      passes.push({ engine: "xdvipdfmx", label: "pdf", ms: r.ms, code: r.code, timedOut: r.timedOut });
      if (r.aborted) throw abortError();
      if (r.timedOut) throw Object.assign(new Error(`xdvipdfmx timed out after ${Math.round(timeoutMs / 1000)} s`), { code: "TEX_TIMEOUT" });
      driver = { code: r.code, output: String(r.stdout || "").slice(-4000) };
    }
  }
  const pdfPath = path.join(workDir, `${jobname}.pdf`);
  let pdfOk = false;
  try {
    const stat = fs.statSync(pdfPath);
    pdfOk = stat.isFile() && stat.size > 1000 && stat.mtimeMs >= (options.startedAt || 0);
  } catch {}
  return { ok: pdfOk && !parsed.fatal, pdfPath: pdfOk ? pdfPath : null, log, parsed, passes, bibliography: bib, driver };
}

function isFresh(file, startedAt) {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.mtimeMs >= (startedAt || 0);
  } catch {
    return false;
  }
}

function readLog(workDir, jobname) {
  try {
    return fs.readFileSync(path.join(workDir, `${jobname}.log`)).toString("utf8");
  } catch {
    return "";
  }
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

module.exports = {
  EXE,
  beginDocumentIndex,
  bibliographyPlan,
  candidateBinDirs,
  chinesePackageLine,
  cleanBuildArtifacts,
  compile,
  documentClassIndex,
  errorKey,
  findTex,
  fontAliasBlock,
  killTree,
  loadsChinesePackage,
  normalizeLine,
  normalizeSourceTree,
  normalizeSupportText,
  parseLog,
  prepareForXelatex,
  run,
  splitComment,
  stripCommentsKeepLines,
  texVersion,
};
