// Split a LaTeX document into translatable prose units and verbatim-kept parts.
//
// The preamble (everything before \begin{document}) is kept verbatim except
// for the argument of \title{...}. The body is walked with a small LaTeX
// scanner that understands comments, control sequences and their arguments,
// groups, math, verbatim, and environments. Prose becomes "units": plain text
// in which every piece of LaTeX that must survive untouched is an inline tag
//   <xN/>          atomic — restored to the original snippet (math, \cite,
//                  \ref, \label, unknown macros, ...)
//   <xN>...</xN>   paired — open/close snippets around translatable content
//                  (\textbf{...}, \emph{...}, \footnote{...}, {\bf ...})
// Text escapes (\%, \&, ``quotes'', --, accents, ~) are converted to plain
// Unicode in the unit text, so a translator never handles LaTeX syntax; the
// restore step re-escapes whatever it returns.
//
// assemble() writes translations back. With no translations it reproduces the
// input byte for byte (the round-trip invariant is covered by tests), and any
// unit whose translation is missing or invalid falls back to its exact
// original LaTeX.

const ATOMIC = "atomic";
const PAIR = "pair";
const BLOCK = "block"; // paragraph-breaking; its text argument is its own unit
const BREAK = "break"; // paragraph-breaking; kept verbatim

// Argument specs: s = optional star, o = optional [..], m = mandatory {..},
// v = verbatim mandatory {..} (URLs: no comment/escape processing).
const COMMANDS = Object.create(null);
function def(names, spec) {
  for (const name of names.trim().split(/\s+/)) COMMANDS[name] = spec;
}

def("section subsection subsubsection paragraph subparagraph chapter part", { role: BLOCK, args: "som", kind: "heading" });
def("caption subcaption", { role: BLOCK, args: "som", kind: "caption" });
def("captionof", { role: BLOCK, args: "smom", kind: "caption" });
def("title icmltitle", { role: BLOCK, args: "om", kind: "title" });
def("abstract", { role: BLOCK, args: "m", kind: "paragraph" });
def("keywords", { role: BLOCK, args: "m", kind: "paragraph" });

def("footnote footnotetext", { role: PAIR, args: "om" });
def(
  "textbf textit emph textsl textsc textup textmd textrm textsf textnormal underline uline uwave sout xout mbox " +
    "textbfit bm",
  { role: PAIR, args: "m" }
);
// soul's letter-spacing/highlight commands cannot typeset CJK text: keep
// their argument in the original language.
def("hl ul st so caps", { role: ATOMIC, args: "m" });
def("textcolor colorbox", { role: PAIR, args: "omm" });
def("fcolorbox", { role: PAIR, args: "ommm" });
def("href", { role: PAIR, args: "vm" });
def("hyperref", { role: PAIR, args: "om" });
def("thanks", { role: PAIR, args: "m" });

def(
  "cite citep citet citealt citealp citeauthor citeyear citeyearpar citenum Citep Citet Citealt Citealp Citeauthor " +
    "parencite Parencite textcite Textcite autocite Autocite footcite smartcite supercite citetitle nocite fullcite " +
    "citeA citeN shortcite",
  { role: ATOMIC, args: "soom" }
);
def(
  "ref eqref autoref Autoref cref Cref pageref nameref vref Vref cpageref Cpageref labelcref subref figref tabref secref",
  { role: ATOMIC, args: "sm" }
);
def("crefrange Crefrange cpagerefrange", { role: ATOMIC, args: "smm" });
def("label", { role: ATOMIC, args: "m" });
def("url path nolinkurl", { role: ATOMIC, args: "v" });
def("includegraphics", { role: ATOMIC, args: "soom" });
def("hspace", { role: ATOMIC, args: "sm" });
def("texttt ensuremath textsuperscript textsubscript", { role: ATOMIC, args: "m" });
def(
  "ac acs acl acf acp acsp aclp acfp Ac Acs Acl Acf Acp gls Gls GLS glspl Glspl acrshort acrlong acrfull " +
    "acrshortpl acrlongpl acrfullpl",
  { role: ATOMIC, args: "som" }
);
def("todo", { role: ATOMIC, args: "om" });
def("footnotemark", { role: ATOMIC, args: "o" });
def("newline linebreak nolinebreak", { role: ATOMIC, args: "o" });
def("phantom hphantom vphantom", { role: ATOMIC, args: "m" });
// \raisebox{raise}[height][depth]{box}: the box is the (translatable) argument.
def("raisebox", { role: PAIR, args: "moom" });
// TeX primitives taking unbraced glue/dimensions (\hskip 1em plus 2pt).
def("hskip kern mskip mkern", { role: ATOMIC, args: "g" });
def(
  "tiny scriptsize footnotesize small normalsize large Large LARGE huge Huge bf it rm sf tt sc sl em " +
    "bfseries itshape mdseries upshape scshape slshape rmfamily sffamily ttfamily normalfont boldmath unboldmath " +
    "LaTeX TeX LaTeXe BibTeX hfill hfil vfill quad qquad enspace thinspace negthinspace ignorespaces unskip " +
    "relax protect nobreak allowbreak break today copyright textregistered texttrademark S P dag ddag",
  { role: ATOMIC, args: "" }
);

def(
  "par noindent indent centering raggedright raggedleft bigskip medskip smallskip newpage clearpage " +
    "cleardoublepage maketitle tableofcontents listoffigures listoftables appendix FloatBarrier balance " +
    "IEEEpeerreviewmaketitle IEEEoverridecommandlockouts frontmatter mainmatter backmatter flushbottom " +
    "onecolumn twocolumn nopagebreak",
  { role: BREAK, args: "" }
);
def("pagebreak", { role: BREAK, args: "o" });
def("vspace", { role: BREAK, args: "sm" });
def("vskip", { role: BREAK, args: "g" });
def("bibliography bibliographystyle pagestyle thispagestyle graphicspath hypersetup", { role: BREAK, args: "m" });
def("printbibliography", { role: BREAK, args: "o" });
def("enlargethispage", { role: BREAK, args: "sm" });
def("setlength addtolength setcounter addtocounter markboth", { role: BREAK, args: "mm" });
def("addcontentsline", { role: BREAK, args: "mmm" });
def("addtocontents", { role: BREAK, args: "mm" });
def("captionsetup", { role: BREAK, args: "om" });
def("definecolor", { role: BREAK, args: "ommm" }); // [type]{name}{model}{spec}
def("newcommand renewcommand providecommand", { role: BREAK, args: "smoom" });
def("newenvironment renewenvironment", { role: BREAK, args: "smoomm" });
def("newtheorem", { role: BREAK, args: "smomo" });
// Exact arities: an extra "m" would swallow the next token (an unresolved
// \input{x} followed by \begin{figure} took the \begin as its argument).
def("input include subfile", { role: BREAK, args: "m" });
def("import subimport", { role: BREAK, args: "mm" });
def("bibitem", { role: BREAK, args: "om" });
def("author affil affiliation address email institute date", { role: BREAK, args: "om" });

// Text conversions applied to unit text (lossy is fine: a failed translation
// falls back to the exact original LaTeX).
const TEXT_SYMBOLS = {
  "%": "%", "&": "&", "#": "#", _: "_", $: "$", "{": "{", "}": "}",
  " ": " ", ",": " ", ";": " ", ":": " ", ">": " ", "!": "", "-": "", "/": "", "@": "",
};
const TEXT_WORDS = {
  ldots: "…", dots: "…", textellipsis: "…", textendash: "–", textemdash: "—",
  textquotedblleft: "“", textquotedblright: "”", textquoteleft: "‘", textquoteright: "’",
  xspace: "", ss: "ß", aa: "å", AA: "Å", o: "ø", O: "Ø", ae: "æ", AE: "Æ", oe: "œ", OE: "Œ",
  l: "ł", L: "Ł", i: "ı", j: "ȷ", textasciitilde: "~", textbackslash: "\\", textbar: "|",
  textless: "<", textgreater: ">", textdegree: "°", textpm: "±", texttimes: "×",
};
const ACCENTS = {
  "'": "\u0301", "`": "\u0300", "^": "\u0302", '"': "\u0308", "~": "\u0303", "=": "\u0304", ".": "\u0307",
  c: "\u0327", v: "\u030C", u: "\u0306", H: "\u030B", d: "\u0323", b: "\u0331", k: "\u0328", r: "\u030A",
};

const DISPLAY_MATH_ENVS = new Set(
  (
    "equation equation* align align* alignat alignat* flalign flalign* gather gather* multline multline* " +
    "eqnarray eqnarray* math displaymath dmath dmath* dgroup dgroup* subequations split IEEEeqnarray IEEEeqnarray*"
  ).split(" ")
);
const VERBATIM_ENVS = new Set(
  (
    "verbatim verbatim* Verbatim Verbatim* BVerbatim LVerbatim lstlisting minted comment filecontents filecontents* " +
    "spverbatim boxedverbatim alltt pycode pyverbatim sagesilent sageblock luacode luacode*"
  ).split(" ")
);
const FLOAT_ENVS = new Set(
  (
    "figure figure* table table* wrapfigure wraptable sidewaysfigure sidewaystable SCfigure SCtable " +
    "algorithm algorithm* marginfigure margintable listing floatrow"
  ).split(" ")
);
const PROTECTED_ENV_RE =
  /^(?:tabular\*?|tabularx|tabulary|tabu|longtable\*?|supertabular|xtabular|NiceTabular\*?|tblr|longtblr|talltblr|array|tabbing|tikzpicture|tikzcd|pgfpicture|axis|semilogxaxis|semilogyaxis|loglogaxis|groupplot|forest|circuitikz|picture|overpic|algorithmic|algorithmic\*|algorithm2e|thebibliography|bibliography|references|cases|matrix|[bpvBV]matrix|smallmatrix|asy|dot2tex|code|codebox|minted\*?|lstlisting\*?|tcblisting|filecontents\*?|verbatim\S*|equation\S*|align\S*|gather\S*|multline\S*|CJK\*?)$/;

const LETTER = /[A-Za-z]/;

class SegmentError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SegmentError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Low-level scanning helpers. All take (s, i, limit) and return an index.

function controlSequence(s, i) {
  // s[i] === "\\"
  if (i + 1 >= s.length) return { name: "", end: i + 1, word: false };
  if (LETTER.test(s[i + 1])) {
    let j = i + 2;
    while (j < s.length && LETTER.test(s[j])) j++;
    return { name: s.slice(i + 1, j), end: j, word: true };
  }
  return { name: s[i + 1], end: i + 2, word: false };
}

function commentEnd(s, i, limit) {
  // s[i] === "%"; returns the index of the terminating newline (or limit).
  const nl = s.indexOf("\n", i);
  return nl === -1 || nl > limit ? limit : nl;
}

function verbEnd(s, i, limit) {
  // i points just after "\verb" or "\verb*": next char is the delimiter.
  let j = i;
  if (s[j] === "*") j++;
  const delim = s[j];
  if (!delim || /\s/.test(delim) || LETTER.test(delim)) return j;
  const close = s.indexOf(delim, j + 1);
  if (close === -1 || close >= limit) return j + 1;
  return close + 1;
}

// Returns index after the matching close brace, or -1 when unbalanced.
function groupEnd(s, i, limit, verbatim = false) {
  let depth = 0;
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === "\\") {
      if (verbatim) {
        j++;
        continue;
      }
      const cs = controlSequence(s, j);
      if (cs.name === "verb") {
        j = verbEnd(s, cs.end, limit) - 1;
        continue;
      }
      j = cs.end - 1;
      continue;
    }
    if (!verbatim && c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return -1;
}

function optionalEnd(s, i, limit) {
  // s[i] === "["; brackets nest, braces protect.
  let depth = 0;
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === "\\") {
      j = controlSequence(s, j).end - 1;
      continue;
    }
    if (c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c === "{") {
      const e = groupEnd(s, j, limit);
      if (e === -1) return -1;
      j = e - 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return -1;
}

// Skip spaces/tabs and at most one newline (a blank line ends arguments).
function skipArgSpace(s, i, limit) {
  let j = i;
  let newlines = 0;
  while (j < limit) {
    const c = s[j];
    if (c === " " || c === "\t" || c === "\r") j++;
    else if (c === "\n") {
      if (++newlines > 1) return i;
      j++;
    } else if (c === "%") {
      j = commentEnd(s, j, limit);
    } else break;
  }
  return j;
}

// TeX glue/dimension after \vskip, \hskip, \kern: "-0.1in", ".5em",
// "0.5\baselineskip plus 2pt minus 1fil", "\fill". Keywords are case-insensitive.
const GLUE_NUM = String.raw`(?:\d+(?:[.,]\d*)?|[.,]\d+)`;
const GLUE_UNIT = String.raw`(?:true\s*)?(?:pt|pc|in|bp|cm|mm|dd|cc|sp|em|ex|mu|px)(?![A-Za-z])`;
const GLUE_DIMEN = String.raw`(?:[-+]\s*)*(?:${GLUE_NUM}\s*${GLUE_UNIT}|(?:${GLUE_NUM}\s*)?\\[A-Za-z]+)`;
const GLUE_STRETCH = String.raw`(?:[-+]\s*)*(?:(?:${GLUE_NUM}\s*)?fil{1,3}(?![A-Za-z])|${GLUE_NUM}\s*${GLUE_UNIT}|(?:${GLUE_NUM}\s*)?\\[A-Za-z]+)`;
const GLUE_RE = new RegExp(String.raw`${GLUE_DIMEN}(?:\s*plus\s*${GLUE_STRETCH})?(?:\s*minus\s*${GLUE_STRETCH})?`, "iy");

// Parse arguments following a control sequence according to spec.
// Returns { end, args: [{type, start, end, innerStart, innerEnd}], complete }.
// With tokenArgs, an unbraced control sequence counts as a mandatory argument
// (\setlength\parindent{0pt}, \newcommand\foo{...}).
function readArgs(s, i, limit, spec, allowSpace = true, tokenArgs = false) {
  const args = [];
  let j = i;
  let complete = true;
  for (const kind of spec) {
    const k = allowSpace ? skipArgSpace(s, j, limit) : j;
    if (kind === "s") {
      if (s[k] === "*") {
        args.push({ type: "s", start: k, end: k + 1 });
        j = k + 1;
      }
      continue;
    }
    if (kind === "o") {
      if (s[k] === "[") {
        const e = optionalEnd(s, k, limit);
        if (e === -1) {
          complete = false;
          break;
        }
        args.push({ type: "o", start: k, end: e, innerStart: k + 1, innerEnd: e - 1 });
        j = e;
      }
      continue;
    }
    if (kind === "g") {
      GLUE_RE.lastIndex = k;
      const g = s[k] === "{" ? null : GLUE_RE.exec(s);
      if (g && k + g[0].length <= limit) {
        args.push({ type: "g", start: k, end: k + g[0].length });
        j = k + g[0].length;
        continue;
      }
      if (s[k] !== "{") {
        complete = false;
        break;
      }
      // A braced group (not valid TeX glue, but seen in the wild): as "m".
    }
    if (tokenArgs && kind === "m" && s[k] === "\\") {
      const t = controlSequence(s, k);
      args.push({ type: "m", start: k, end: t.end, innerStart: k, innerEnd: t.end, token: true });
      j = t.end;
      continue;
    }
    // m / v
    if (s[k] !== "{") {
      complete = false;
      break;
    }
    const e = groupEnd(s, k, limit, kind === "v");
    if (e === -1) {
      complete = false;
      break;
    }
    args.push({ type: kind === "g" ? "m" : kind, start: k, end: e, innerStart: k + 1, innerEnd: e - 1 });
    j = e;
  }
  return { end: j, args, complete };
}

// Greedy argument reader for unknown macros: star, then [..]/{..} groups that
// follow immediately (no intervening space).
function readGreedyArgs(s, i, limit) {
  const args = [];
  let j = i;
  if (s[j] === "*") {
    args.push({ type: "s", start: j, end: j + 1 });
    j++;
  }
  for (let n = 0; n < 9 && j < limit; n++) {
    if (s[j] === "[") {
      const e = optionalEnd(s, j, limit);
      if (e === -1) break;
      args.push({ type: "o", start: j, end: e, innerStart: j + 1, innerEnd: e - 1 });
      j = e;
    } else if (s[j] === "{") {
      const e = groupEnd(s, j, limit);
      if (e === -1) break;
      args.push({ type: "m", start: j, end: e, innerStart: j + 1, innerEnd: e - 1 });
      j = e;
    } else break;
  }
  return { end: j, args };
}

function readEnvName(s, i, limit) {
  // i just after \begin or \end; returns { name, end } or null.
  const k = skipArgSpace(s, i, limit);
  if (s[k] !== "{") return null;
  const close = s.indexOf("}", k);
  if (close === -1 || close >= limit) return null;
  const name = s.slice(k + 1, close).trim();
  if (!name || /[{}\\\n]/.test(name)) return null;
  return { name, end: close + 1 };
}

// Given the index just after "\begin{name}", find the matching "\end{name}".
// Returns { contentEnd, end } or null.
function findEnvEnd(s, i, limit, name, verbatimEnvs) {
  if (verbatimEnvs.has(name)) {
    const re = new RegExp("\\\\end\\s*\\{" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\}", "g");
    re.lastIndex = i;
    const m = re.exec(s);
    if (!m || m.index + m[0].length > limit) return null;
    return { contentEnd: m.index, end: m.index + m[0].length };
  }
  let depth = 1;
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c !== "\\") continue;
    const cs = controlSequence(s, j);
    if (cs.name === "verb") {
      j = verbEnd(s, cs.end, limit) - 1;
      continue;
    }
    if (cs.name === "begin" || cs.name === "end") {
      const env = readEnvName(s, cs.end, limit);
      if (!env) {
        j = cs.end - 1;
        continue;
      }
      if (cs.name === "begin" && verbatimEnvs.has(env.name) && env.name !== name) {
        const inner = findEnvEnd(s, env.end, limit, env.name, verbatimEnvs);
        j = (inner ? inner.end : env.end) - 1;
        continue;
      }
      if (env.name === name) {
        depth += cs.name === "begin" ? 1 : -1;
        if (depth === 0) return { contentEnd: j, end: env.end };
      }
      j = env.end - 1;
      continue;
    }
    j = cs.end - 1;
  }
  return null;
}

function mathEnd(s, i, limit) {
  // s[i] === "$" (inline or $$ display). Returns index after closing delimiter or -1.
  const display = s[i + 1] === "$";
  let depth = 0;
  for (let j = i + (display ? 2 : 1); j < limit; j++) {
    const c = s[j];
    if (c === "\\") {
      j = controlSequence(s, j).end - 1;
      continue;
    }
    if (c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth = Math.max(0, depth - 1);
    else if (c === "$" && depth === 0) {
      if (display) {
        if (s[j + 1] === "$") return j + 2;
        continue;
      }
      return j + 1;
    }
    else if (c === "\n" && !display) {
      // A blank line cannot occur inside inline math.
      let k = j + 1;
      while (k < limit && (s[k] === " " || s[k] === "\t" || s[k] === "\r")) k++;
      if (s[k] === "\n") return -1;
    }
  }
  return -1;
}

function delimitedMathEnd(s, i, limit, close) {
  // i just after "\(" or "\["; returns index after "\)" / "\]" or -1.
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c === "\\") {
      if (s[j + 1] === close) return j + 2;
      j = controlSequence(s, j).end - 1;
    }
  }
  return -1;
}

// Macros (ifthen, etoolbox, babel) whose names start with "if" but which are
// not TeX conditionals and have no matching \fi. Real ones (\ifx, \ifnum,
// \ifdefined, \ifcsname, \newif switches, ...) still nest.
const IF_MACRO_RE = /^if(?:thenelse|toggle|bool(?:expr|expe)?|blank|undef|def(?!ined$)[a-z]*|cs(?!name$)[a-z]+|str[a-z]*|num[a-z]+|dim[a-z]+|inlist(?:cs)?|rmnum|ltx[a-z]+|patchable|language)$/;

// \iffalse ... \fi (common way to disable text). Returns index after \fi.
function iffalseEnd(s, i, limit) {
  let depth = 1;
  for (let j = i; j < limit; j++) {
    const c = s[j];
    if (c === "%") {
      j = commentEnd(s, j, limit);
      continue;
    }
    if (c !== "\\") continue;
    const cs = controlSequence(s, j);
    if (cs.word && /^if/.test(cs.name) && !IF_MACRO_RE.test(cs.name)) depth++;
    else if (cs.name === "fi") {
      depth--;
      if (depth === 0) return cs.end;
    }
    j = cs.end - 1;
  }
  return limit;
}

// \def\name#1#2{...} / \let\a\b (in the body). Returns end index.
function definitionEnd(s, cs, limit) {
  let j = skipArgSpace(s, cs.end, limit);
  if (s[j] !== "\\") return cs.end;
  const target = controlSequence(s, j);
  j = target.end;
  if (cs.name === "let") {
    j = skipArgSpace(s, j, limit);
    if (s[j] === "=") j = skipArgSpace(s, j + 1, limit);
    if (s[j] === "\\") return controlSequence(s, j).end;
    return Math.min(limit, j + 1);
  }
  const brace = s.indexOf("{", j);
  if (brace === -1 || brace >= limit) return j;
  const e = groupEnd(s, brace, limit);
  return e === -1 ? limit : e;
}

// ---------------------------------------------------------------------------
// Unit text helpers

function countLetters(text) {
  const m = text.match(/[A-Za-z]/g);
  return m ? m.length : 0;
}

function normalizeTextRun(text) {
  return text
    .replace(/---/g, "—")
    .replace(/--/g, "–")
    .replace(/``/g, "“")
    .replace(/''/g, "”");
}

function hasProse(src) {
  const plain = src.replace(/<\/?x\d+\/?>/g, " ");
  return countLetters(plain) >= 3 && /[A-Za-z]{2,}/.test(plain);
}

// ---------------------------------------------------------------------------
// Paragraph accumulator: one unit's text + tags, tied to a contiguous span of
// the input.

class Para {
  constructor(walker, kind) {
    this.w = walker;
    this.kind = kind;
    this.start = -1;
    this.end = -1;
    this.src = "";
    this.tags = [];
    this.pendingSpace = false;
    this.openPairs = 0;
  }

  begin(i) {
    if (this.start < 0) this.start = i;
    if (this.pendingSpace) {
      if (this.src && !/\s$/.test(this.src)) this.src += " ";
      this.pendingSpace = false;
    }
  }

  started() {
    return this.start >= 0;
  }

  space() {
    if (this.start >= 0) this.pendingSpace = true;
  }

  text(i, j, text) {
    if (!text) {
      if (this.start >= 0) this.end = Math.max(this.end, j);
      return;
    }
    this.begin(i);
    this.src += text;
    this.end = j;
  }

  atomic(i, j, snippet = this.w.s.slice(i, j)) {
    this.begin(i);
    this.tags.push({ kind: ATOMIC, text: snippet });
    this.src += `<x${this.tags.length}/>`;
    this.end = j;
  }

  open(i, j, snippet) {
    this.begin(i);
    this.tags.push({ kind: PAIR, open: snippet, close: null });
    const n = this.tags.length;
    this.src += `<x${n}>`;
    this.end = j;
    this.openPairs++;
    return n;
  }

  close(n, i, j, snippet) {
    this.tags[n - 1].close = snippet;
    this.src += `</x${n}>`;
    this.end = j;
    this.openPairs--;
  }
}

// ---------------------------------------------------------------------------
// Walker

class Walker {
  constructor(s, options = {}) {
    this.s = s;
    this.parts = [];
    this.units = [];
    this.cursor = 0;
    this.verbatimEnvs = new Set([...VERBATIM_ENVS, ...(options.verbatimEnvs || [])]);
    this.mathEnvs = new Set([...DISPLAY_MATH_ENVS, ...(options.mathEnvs || [])]);
    this.textMacros = options.textMacros || Object.create(null);
    this.maxUnitChars = options.maxUnitChars || 12000;
  }

  keepTo(j) {
    if (j > this.cursor) {
      const text = this.s.slice(this.cursor, j);
      const last = this.parts[this.parts.length - 1];
      if (last && last.type === "keep") last.text += text;
      else this.parts.push({ type: "keep", text });
      this.cursor = j;
    }
  }

  emit(para) {
    if (!para.started()) return;
    const raw = this.s.slice(para.start, para.end);
    const src = para.src.replace(/[ \t]*\n[ \t]*/g, " ").replace(/ {2,}/g, " ").trim();
    if (para.openPairs !== 0 || !hasProse(src) || src.length > this.maxUnitChars) {
      return; // stays inside a keep part
    }
    this.keepTo(para.start);
    const unit = { id: this.units.length + 1, kind: para.kind, src, raw, tags: para.tags };
    this.units.push(unit);
    this.parts.push({ type: "unit", unit });
    this.cursor = para.end;
  }

  // Emit the argument region [a, b) of a block command as its own unit.
  unitFromRegion(a, b, kind) {
    const para = new Para(this, kind);
    this.scan(a, b, para, "inline");
    this.emit(para);
  }

  // ---- block-level walking ------------------------------------------------

  walkBlock(a, b, kind = "paragraph") {
    let para = new Para(this, kind);
    const flush = () => {
      this.emit(para);
      para = new Para(this, kind);
    };
    this.scan(a, b, null, "block", {
      para: () => para,
      flush,
    });
    flush();
  }

  // The scanner. In "block" mode `ctx` supplies the current paragraph and a
  // flush callback; in "inline" mode everything is appended to `para`.
  scan(a, b, para, mode, ctx = null) {
    const s = this.s;
    const P = () => (mode === "block" ? ctx.para() : para);
    let i = a;
    while (i < b) {
      const c = s[i];
      if (c === "\n") {
        let j = i + 1;
        while (j < b && (s[j] === " " || s[j] === "\t" || s[j] === "\r")) j++;
        if (j < b && s[j] === "\n") {
          if (mode === "block") ctx.flush();
          else P().space();
          i = j + 1;
          continue;
        }
        P().space();
        i++;
        continue;
      }
      if (c === " " || c === "\t" || c === "\r") {
        P().space();
        i++;
        continue;
      }
      if (c === "%") {
        i = commentEnd(s, i, b);
        continue;
      }
      if (c === "~") {
        const p = P();
        if (p.started()) p.text(i, i + 1, " ");
        i++;
        continue;
      }
      if (c === "$") {
        const e = mathEnd(s, i, b);
        if (e === -1) {
          P().atomic(i, i + 1);
          i++;
        } else {
          P().atomic(i, e);
          i = e;
        }
        continue;
      }
      if (c === "{") {
        i = this.group(i, b, P());
        continue;
      }
      if (c === "}" || c === "&" || c === "#" || c === "^" || c === "_") {
        P().atomic(i, i + 1);
        i++;
        continue;
      }
      if (c === "\\") {
        i = this.command(i, b, mode, ctx, P());
        continue;
      }
      let j = i + 1;
      while (j < b && !/[\\{}$%~&#^_\s]/.test(s[j])) j++;
      P().text(i, j, normalizeTextRun(s.slice(i, j)));
      i = j;
    }
  }

  group(i, b, p) {
    const e = groupEnd(this.s, i, b);
    if (e === -1) {
      p.atomic(i, i + 1);
      return i + 1;
    }
    const inner = this.s.slice(i + 1, e - 1);
    if (!/[A-Za-z]{2,}/.test(inner.replace(/\\[A-Za-z]+/g, ""))) {
      p.atomic(i, e);
      return e;
    }
    const n = p.open(i, i + 1, "{");
    this.scan(i + 1, e - 1, p, "inline");
    p.close(n, e - 1, e, "}");
    return e;
  }

  command(i, b, mode, ctx, p) {
    const s = this.s;
    const cs = controlSequence(s, i);
    const name = cs.name;

    if (!cs.word) {
      if (name === "\\") {
        // LaTeX's \\ looks past spaces (and one newline) for * and [<dimen>].
        const r = readArgs(s, cs.end, b, "so", true);
        p.atomic(i, r.end);
        return r.end;
      }
      if (name === "(" || name === "[") {
        const e = delimitedMathEnd(s, cs.end, b, name === "(" ? ")" : "]");
        if (e === -1) {
          p.atomic(i, cs.end);
          return cs.end;
        }
        p.atomic(i, e);
        return e;
      }
      if (Object.prototype.hasOwnProperty.call(ACCENTS, name)) return this.accent(i, cs, b, p);
      if (Object.prototype.hasOwnProperty.call(TEXT_SYMBOLS, name)) {
        const t = TEXT_SYMBOLS[name];
        if (t === " ") p.space();
        else if (t) p.text(i, cs.end, t);
        else if (p.started()) p.text(i, cs.end, "");
        return cs.end;
      }
      p.atomic(i, cs.end);
      return cs.end;
    }

    if (name === "begin") return this.environment(i, cs, b, mode, ctx, p);
    if (name === "end") {
      const env = readEnvName(s, cs.end, b);
      const e = env ? env.end : cs.end;
      if (mode === "block") ctx.flush();
      else p.atomic(i, e);
      return e;
    }
    if (name === "verb") {
      const e = verbEnd(s, cs.end, b);
      p.atomic(i, e);
      return e;
    }
    if (name === "lstinline" || name === "mintinline") {
      let j = cs.end;
      if (s[j] === "[") j = Math.max(j, optionalEnd(s, j, b));
      if (name === "mintinline" && s[j] === "{") {
        const g = groupEnd(s, j, b);
        if (g !== -1) j = g;
      }
      const e = s[j] === "{" ? groupEnd(s, j, b, true) : verbEnd(s, j, b);
      const end = e === -1 ? j : e;
      p.atomic(i, end);
      return end;
    }
    if (name === "iffalse") {
      const e = iffalseEnd(s, cs.end, b);
      if (mode === "block") ctx.flush();
      else p.atomic(i, e);
      return e;
    }
    if (name === "def" || name === "gdef" || name === "edef" || name === "xdef" || name === "let") {
      const e = definitionEnd(s, cs, b);
      if (mode === "block") ctx.flush();
      else p.atomic(i, e);
      return e;
    }
    if (name === "IEEEPARstart") {
      // Drop cap: \IEEEPARstart{T}{his} -> plain "This" in the unit text.
      const r = readArgs(s, cs.end, b, "mm", true);
      if (!r.complete) {
        p.atomic(i, r.end);
        return r.end;
      }
      const word = r.args.map((x) => s.slice(x.innerStart, x.innerEnd)).join("");
      if (/^[A-Za-z]+$/.test(word)) p.text(i, r.end, word);
      else p.atomic(i, r.end);
      return r.end;
    }
    if (name === "twocolumn" && mode === "block") {
      // ICML-style \twocolumn[ \icmltitle{...} ... ]: walk the bracket body.
      const k = skipArgSpace(s, cs.end, b);
      if (s[k] === "[") {
        const e = optionalEnd(s, k, b);
        if (e !== -1) {
          ctx.flush();
          this.walkBlock(k + 1, e - 1);
          return e;
        }
      }
      ctx.flush();
      return cs.end;
    }
    if (name === "item" || name === "appendix") {
      // \item[label] and IEEEtran's \appendix[Title]: the label is its own unit.
      const r = readArgs(s, cs.end, b, "o", true);
      if (mode !== "block") {
        p.atomic(i, r.end);
        return r.end;
      }
      ctx.flush();
      const label = r.args.find((x) => x.type === "o");
      if (label) this.unitFromRegion(label.innerStart, label.innerEnd, "heading");
      return r.end;
    }
    if (Object.prototype.hasOwnProperty.call(TEXT_WORDS, name)) {
      const t = TEXT_WORDS[name];
      let e = cs.end;
      if (s[e] === "{" && s[e + 1] === "}") e += 2;
      if (t) p.text(i, e, t);
      else if (p.started()) p.text(i, e, "");
      return e;
    }
    if (Object.prototype.hasOwnProperty.call(ACCENTS, name)) return this.accent(i, cs, b, p);
    if (Object.prototype.hasOwnProperty.call(this.textMacros, name)) {
      let e = cs.end;
      if (s[e] === "{" && s[e + 1] === "}") e += 2;
      p.text(i, e, this.textMacros[name]);
      return e;
    }

    const spec = COMMANDS[name];
    if (!spec) return this.unknownCommand(i, cs, b, p, mode, ctx);

    // url.sty also accepts \verb-style delimiters: \url|...|, \path+...+.
    if (spec.args === "v" && cs.end < b && !/[\s*A-Za-z\\%{}]/.test(s[cs.end])) {
      const e = verbEnd(s, cs.end, b);
      p.atomic(i, e);
      return e;
    }

    const r = readArgs(s, cs.end, b, spec.args, true, spec.role === BREAK);
    const end = r.end;
    const lastMandatory = [...r.args].reverse().find((x) => x.type === "m");

    if (spec.role === BREAK) {
      if (mode === "block") ctx.flush();
      else p.atomic(i, end);
      return end;
    }
    if (spec.role === BLOCK) {
      if (mode !== "block" || !r.complete || !lastMandatory) {
        p.atomic(i, end);
        return end;
      }
      ctx.flush();
      this.keepTo(i);
      this.unitFromRegion(lastMandatory.innerStart, lastMandatory.innerEnd, spec.kind);
      return end;
    }
    if (spec.role === PAIR && r.complete && lastMandatory && lastMandatory === r.args[r.args.length - 1]) {
      const n = p.open(i, lastMandatory.innerStart, s.slice(i, lastMandatory.innerStart));
      this.scan(lastMandatory.innerStart, lastMandatory.innerEnd, p, "inline");
      p.close(n, lastMandatory.innerEnd, end, s.slice(lastMandatory.innerEnd, end));
      return end;
    }
    // ATOMIC (or an incomplete PAIR/BLOCK)
    let e = end;
    if (spec.args === "" && s[e] === "{" && s[e + 1] === "}") e += 2;
    p.atomic(i, e);
    return e;
  }

  unknownCommand(i, cs, b, p, mode, ctx) {
    const s = this.s;
    const r = readGreedyArgs(s, cs.end, b);
    const mandatory = r.args.filter((x) => x.type === "m");
    const last = r.args[r.args.length - 1];
    // A macro wrapping block content (IEEEtran's \IEEEtitleabstractindextext{
    // \begin{abstract}...}) is no inline text argument: walk it at block level
    // so the environments inside it are translated like everywhere else. Only
    // at the start of a block, so inline boxes do not split a paragraph.
    if (
      mode === "block" &&
      !p.started() &&
      last &&
      last.type === "m" &&
      /\\begin\s*\{|\n[ \t\r]*\n/.test(s.slice(last.innerStart, last.innerEnd))
    ) {
      ctx.flush();
      this.walkBlock(last.innerStart, last.innerEnd);
      return r.end;
    }
    if (mandatory.length === 1 && last === mandatory[0] && r.args.length === 1) {
      const inner = s.slice(last.innerStart, last.innerEnd);
      const plain = inner.replace(/\\[A-Za-z]+/g, " ").replace(/\$[^$]*\$/g, " ");
      if (countLetters(plain) >= 8 && /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(plain)) {
        const n = p.open(i, last.innerStart, s.slice(i, last.innerStart));
        this.scan(last.innerStart, last.innerEnd, p, "inline");
        p.close(n, last.innerEnd, r.end, "}");
        return r.end;
      }
    }
    p.atomic(i, r.end);
    return r.end;
  }

  accent(i, cs, b, p) {
    const s = this.s;
    const mark = ACCENTS[cs.name];
    let j = cs.end;
    let base = "";
    if (cs.word) j = skipArgSpace(s, j, b);
    if (s[j] === "{") {
      const e = groupEnd(s, j, b);
      if (e === -1) {
        p.atomic(i, cs.end);
        return cs.end;
      }
      base = s.slice(j + 1, e - 1).trim();
      j = e;
    } else if (s[j] && LETTER.test(s[j])) {
      base = s[j];
      j += 1;
    } else if (s[j] === "\\" && (s[j + 1] === "i" || s[j + 1] === "j") && !LETTER.test(s[j + 2] || "")) {
      base = s[j + 1] === "i" ? "i" : "j";
      j += 2;
    }
    if (base === "\\i") base = "i";
    if (base === "\\j") base = "j";
    if (base.length !== 1 || !LETTER.test(base)) {
      p.atomic(i, j);
      return j;
    }
    p.text(i, j, (base + mark).normalize("NFC"));
    return j;
  }

  environment(i, cs, b, mode, ctx, p) {
    const s = this.s;
    const env = readEnvName(s, cs.end, b);
    if (!env) {
      p.atomic(i, cs.end);
      return cs.end;
    }
    const name = env.name;
    const found = findEnvEnd(s, env.end, b, name, this.verbatimEnvs);
    if (!found) {
      // Unbalanced: keep the rest of the region untouched.
      if (mode === "block") ctx.flush();
      else p.atomic(i, b);
      return b;
    }
    const { contentEnd, end } = found;

    if (this.mathEnvs.has(name)) {
      p.atomic(i, end);
      return end;
    }
    if (mode !== "block") {
      p.atomic(i, end);
      return end;
    }
    ctx.flush();
    if (this.verbatimEnvs.has(name) || PROTECTED_ENV_RE.test(name)) {
      return end;
    }
    // Arguments directly after \begin{name} belong to the opening.
    const args = readGreedyArgs(s, env.end, contentEnd);
    const contentStart = args.end;
    if (FLOAT_ENVS.has(name)) {
      this.floatContent(contentStart, contentEnd);
      return end;
    }
    // Lists, abstract, theorem-like, quote, center, minipage, unknown text
    // containers: recurse at block level (protected structures inside are
    // still detected individually).
    this.walkBlock(contentStart, contentEnd, name === "abstract" ? "abstract" : "paragraph");
    return end;
  }

  // Inside floats only captions are translated.
  floatContent(a, b) {
    const s = this.s;
    let i = a;
    while (i < b) {
      const c = s[i];
      if (c === "%") {
        i = commentEnd(s, i, b);
        continue;
      }
      if (c !== "\\") {
        i++;
        continue;
      }
      const cs = controlSequence(s, i);
      if (cs.name === "verb") {
        i = verbEnd(s, cs.end, b);
        continue;
      }
      if (cs.name === "begin") {
        const env = readEnvName(s, cs.end, b);
        if (env && (this.verbatimEnvs.has(env.name) || this.mathEnvs.has(env.name))) {
          const found = findEnvEnd(s, env.end, b, env.name, this.verbatimEnvs);
          i = found ? found.end : env.end;
          continue;
        }
        i = env ? env.end : cs.end;
        continue;
      }
      if (cs.name === "caption" || cs.name === "subcaption" || cs.name === "captionof") {
        const r = readArgs(s, cs.end, b, COMMANDS[cs.name].args, true);
        const last = [...r.args].reverse().find((x) => x.type === "m");
        if (r.complete && last) {
          this.keepTo(i);
          this.unitFromRegion(last.innerStart, last.innerEnd, "caption");
        }
        i = r.end;
        continue;
      }
      i = cs.end;
    }
  }
}

// ---------------------------------------------------------------------------
// Document-level API

function findBeginDocument(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "%") {
      i = commentEnd(s, i, s.length);
      continue;
    }
    if (c !== "\\") continue;
    const cs = controlSequence(s, i);
    if (cs.name === "begin") {
      const env = readEnvName(s, cs.end, s.length);
      if (env && env.name === "document") return { start: i, end: env.end };
    }
    i = cs.end - 1;
  }
  return null;
}

// First \end{document} that TeX would see: comments, \verb and verbatim-like
// environments (which may show LaTeX code) are skipped.
function findEndDocument(s, from, verbatimEnvs = VERBATIM_ENVS) {
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "%") {
      i = commentEnd(s, i, s.length);
      continue;
    }
    if (c !== "\\") continue;
    const cs = controlSequence(s, i);
    if (cs.name === "verb") {
      i = verbEnd(s, cs.end, s.length) - 1;
      continue;
    }
    if (cs.name === "begin" || cs.name === "end") {
      const env = readEnvName(s, cs.end, s.length);
      if (env && cs.name === "end" && env.name === "document") return i;
      if (env && cs.name === "begin" && verbatimEnvs.has(env.name)) {
        const found = findEnvEnd(s, env.end, s.length, env.name, verbatimEnvs);
        if (found) {
          i = found.end - 1;
          continue;
        }
      }
      if (env) {
        i = env.end - 1;
        continue;
      }
    }
    i = cs.end - 1;
  }
  return s.length;
}

// Names of verbatim-like environments defined in the preamble
// (\lstnewenvironment, \DefineVerbatimEnvironment, \newminted, \newtcblisting).
function preambleVerbatimEnvs(preamble) {
  const names = new Set();
  const add = (re, fn = (m) => m[1]) => {
    for (const m of preamble.matchAll(re)) names.add(fn(m));
  };
  add(/\\lstnewenvironment\s*\{([^}]+)\}/g);
  add(/\\DefineVerbatimEnvironment\s*\{([^}]+)\}/g);
  add(/\\newtcblisting\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g);
  add(/\\newminted\s*(?:\[([^\]]+)\])?\s*\{([^}]+)\}/g, (m) => m[1] || `${m[2]}code`);
  return [...names].map((n) => n.trim()).filter(Boolean);
}

// Arg-less macros whose body is plain prose (e.g. \newcommand{\eg}{e.g.\xspace})
// are expanded inside unit text so the translator sees real words.
function preambleTextMacros(preamble) {
  const out = Object.create(null);
  const re = /\\(?:newcommand|renewcommand|providecommand|def)\*?\s*\{?\\([A-Za-z]+)\}?\s*\{((?:[^{}\\]|\\(?:xspace|@|\s|,)(?![A-Za-z]))*)\}/g;
  for (const m of preamble.matchAll(re)) {
    const body = m[2].replace(/\\xspace/g, "").replace(/\\@/g, "").replace(/\\[\s,]/g, " ").trim();
    if (!body || body.length > 40 || !/[A-Za-z]/.test(body) || /[$&#^_~%]/.test(body)) continue;
    if (COMMANDS[m[1]] || TEXT_WORDS[m[1]] !== undefined) continue;
    out[m[1]] = body;
  }
  return out;
}

function preambleTheoremEnvs(preamble) {
  const names = [];
  for (const m of preamble.matchAll(/\\(?:newtheorem|declaretheorem|spnewtheorem|newmdtheoremenv)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)) {
    names.push(m[1].trim());
  }
  return names;
}

// Scan the preamble for \title{...} only.
function walkPreamble(walker, a, b) {
  const s = walker.s;
  for (let i = a; i < b; i++) {
    const c = s[i];
    if (c === "%") {
      i = commentEnd(s, i, b);
      continue;
    }
    if (c !== "\\") continue;
    const cs = controlSequence(s, i);
    if (cs.name === "verb") {
      i = verbEnd(s, cs.end, b) - 1;
      continue;
    }
    if (cs.name === "def" || cs.name === "gdef" || cs.name === "edef" || cs.name === "xdef" || cs.name === "let") {
      i = definitionEnd(s, cs, b) - 1;
      continue;
    }
    if (cs.name === "newcommand" || cs.name === "renewcommand" || cs.name === "providecommand" ||
      cs.name === "newenvironment" || cs.name === "renewenvironment" || cs.name === "DeclareRobustCommand") {
      const r = readArgs(s, cs.end, b, cs.name.includes("environment") ? "smoomm" : "smoom", true);
      i = r.end - 1;
      continue;
    }
    if (cs.name === "title" || cs.name === "icmltitle" || cs.name === "twocolumn") {
      if (cs.name === "twocolumn") {
        i = cs.end - 1;
        continue;
      }
      const r = readArgs(s, cs.end, b, "om", true);
      const last = [...r.args].reverse().find((x) => x.type === "m");
      if (r.complete && last) {
        walker.keepTo(i);
        walker.unitFromRegion(last.innerStart, last.innerEnd, "title");
      }
      i = r.end - 1;
      continue;
    }
    i = cs.end - 1;
  }
}

// segment(tex) → { preambleEnd, bodyStart, bodyEnd, parts, units }
function segment(tex, options = {}) {
  if (typeof tex !== "string") throw new SegmentError("BAD_INPUT", "tex must be a string");
  const begin = findBeginDocument(tex);
  if (!begin) throw new SegmentError("NO_DOCUMENT", "no \\begin{document} found");
  const preamble = tex.slice(0, begin.start);
  const verbatimEnvs = [...preambleVerbatimEnvs(preamble), ...(options.verbatimEnvs || [])];
  const textMacros = { ...preambleTextMacros(preamble), ...(options.textMacros || {}) };
  const walker = new Walker(tex, { ...options, verbatimEnvs, textMacros });
  walkPreamble(walker, 0, begin.start);
  const bodyEnd = findEndDocument(tex, begin.end, walker.verbatimEnvs);
  walker.keepTo(begin.end);
  walker.walkBlock(begin.end, bodyEnd);
  walker.keepTo(tex.length);
  return {
    bodyStart: begin.end,
    bodyEnd,
    parts: walker.parts,
    units: walker.units,
    theoremEnvs: preambleTheoremEnvs(preamble),
  };
}

// ---------------------------------------------------------------------------
// Restoring translations

const TAG_RE = /<(\/?)x(\d+)(\/?)>/g;

// Canonicalise tag spellings translators sometimes produce (<x1 />, < /x2>,
// full-width brackets) so validation compares like with like.
function normalizeTags(text) {
  return String(text)
    .replace(/[<＜]\s*(\/?)\s*[xX]\s*(\d+)\s*(\/?)\s*[>＞]/g, (_, a, n, b) => `<${a}x${n}${b}>`);
}

function escapeLatexText(text) {
  return text
    .replace(/[\\{}%&#_$^~]/g, (ch) => ({
      "\\": "\\textbackslash{}",
      "{": "\\{",
      "}": "\\}",
      "%": "\\%",
      "&": "\\&",
      "#": "\\#",
      _: "\\_",
      $: "\\$",
      "^": "\\^{}",
      "~": "\\textasciitilde{}",
    })[ch])
    .replace(/–/g, "--");
}

// Validate a translated unit text against its unit. Returns null when valid,
// otherwise a short reason string.
function validateTranslation(unit, text) {
  if (typeof text !== "string") return "missing";
  const out = normalizeTags(text).trim();
  if (!out) return "empty";
  const atomic = new Map();
  const opens = new Map();
  const closes = new Map();
  const stack = [];
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(out))) {
    const n = Number(m[2]);
    const tag = unit.tags[n - 1];
    if (!tag) return `unknown tag x${n}`;
    if (m[3] === "/") {
      if (tag.kind !== ATOMIC) return `tag x${n} used as atomic`;
      atomic.set(n, (atomic.get(n) || 0) + 1);
    } else if (m[1] === "/") {
      if (tag.kind !== PAIR) return `tag x${n} used as pair`;
      if (stack.pop() !== n) return `tag x${n} closed out of order`;
      closes.set(n, (closes.get(n) || 0) + 1);
    } else {
      if (tag.kind !== PAIR) return `tag x${n} used as pair`;
      stack.push(n);
      opens.set(n, (opens.get(n) || 0) + 1);
    }
  }
  if (stack.length) return "unclosed tag";
  for (let n = 1; n <= unit.tags.length; n++) {
    const tag = unit.tags[n - 1];
    if (tag.kind === ATOMIC && atomic.get(n) !== 1) return `tag x${n} count ${atomic.get(n) || 0}`;
    if (tag.kind === PAIR && (opens.get(n) !== 1 || closes.get(n) !== 1)) return `tag x${n} pair count`;
  }
  const plain = out.replace(TAG_RE, "");
  const srcPlain = unit.src.replace(TAG_RE, "");
  const count = (str, ch) => str.split(ch).length - 1;
  if (count(plain, "\\") > count(srcPlain, "\\")) return "introduces backslashes";
  if (count(plain, "$") > count(srcPlain, "$")) return "introduces dollar signs";
  if (plain.length > Math.max(200, srcPlain.length * 4)) return "too long";
  return null;
}

// Chinese output sometimes carries ASCII double quotes, which LaTeX would set
// as two closing quotes; alternate them into “ ” (CJK punctuation for xeCJK).
function smartenQuotes(text) {
  if (!/[\u3400-\u9FFF]/.test(text) || !text.includes('"')) return text;
  let open = true;
  return text.replace(/"/g, () => {
    const q = open ? "\u201C" : "\u201D";
    open = !open;
    return q;
  });
}

// Convert a validated translation back to LaTeX.
function restoreTranslation(unit, text, options = {}) {
  let out = smartenQuotes(normalizeTags(text).trim());
  if (unit.kind !== "paragraph" && unit.kind !== "abstract") out = out.replace(/\s*\n\s*/g, " ");
  else out = out.replace(/\n\s*\n+/g, "\n");
  let result = "";
  let last = 0;
  TAG_RE.lastIndex = 0;
  let m;
  const pieces = [];
  // Atomic tags that follow a space (or ~) in the source: "PlaNet~\citep{x}".
  const spacedBefore = new Set();
  for (const sm of String(unit.src || "").matchAll(/\s<x(\d+)\/>/g)) spacedBefore.add(Number(sm[1]));
  while ((m = TAG_RE.exec(out))) {
    pieces.push({ text: out.slice(last, m.index) });
    const tag = unit.tags[Number(m[2]) - 1];
    pieces.push({
      snippet: m[3] === "/" ? tag.text : m[1] === "/" ? tag.close : tag.open,
      spaceBefore: m[3] === "/" && spacedBefore.has(Number(m[2])),
    });
    last = m.index + m[0].length;
  }
  pieces.push({ text: out.slice(last) });
  // True when `str` ends with the control symbol \\ (an even run of backslashes).
  const endsWithNewline = (str) => {
    const run = /\\+$/.exec(str);
    return !!run && run[0].length % 2 === 0;
  };
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k];
    if (piece.text != null) {
      let t = escapeLatexText(piece.text);
      // A control word directly followed by a letter (Latin or CJK — XeTeX
      // gives CJK characters catcode 11) would merge into one undefined
      // control sequence, and a following space would be swallowed: end the
      // control word with an empty group. \\, \item, \footnotemark, ... also
      // look past spaces for * and [..], which translated text must not feed.
      const word = /\\[A-Za-z]+$/.test(result);
      if ((word && /^[\p{L}\p{N}\s]/u.test(t)) || ((word || endsWithNewline(result)) && /^\s*[[*]/.test(t))) t = "{}" + t;
      result += t;
    } else {
      let snippet = piece.snippet;
      if (/\\[A-Za-z]+$/.test(result) && /^[\p{L}]/u.test(snippet)) snippet = " " + snippet;
      else if (piece.spaceBefore && /[A-Za-z0-9)\]]$/.test(result)) {
        // The model glued the tag to a Latin word ("PlaNet<x1/>"); xeCJK only
        // spaces CJK–Latin pairs. Citations and references get a tie.
        snippet = (/^\\[A-Za-z]*(?:cite|ref)[A-Za-z]*\b/.test(snippet) ? "~" : " ") + snippet;
      }
      result += snippet;
    }
  }
  if (options.keepTrailingControlSpace !== false && /\\[A-Za-z]+$/.test(result)) result += "{}";
  return result;
}

// assemble(seg, translations: Map<unitId, string>) → { tex, unitLines, applied }
// `translations` holds raw translator output (tagged text); invalid entries
// fall back to the original LaTeX and are reported in `rejected`.
// The kept text before a unit can end in a control word (\noindent, \item,
// \appendix ...) with no space after it. A translation that starts with a
// letter (CJK included: XeTeX gives CJK characters catcode 11) would merge
// into that control word, and a leading [ or * would become its argument.
function guardUnitStart(before, text) {
  const word = /(\\+)[A-Za-z]+$/.exec(before);
  const controlWord = !!word && word[1].length % 2 === 1;
  const run = /\\+$/.exec(before);
  const lineBreak = !!run && run[0].length % 2 === 0;
  if ((controlWord && /^\p{L}/u.test(text)) || ((controlWord || lineBreak) && /^\s*[[*]/.test(text))) return "{}" + text;
  return text;
}

function assemble(seg, translations = new Map(), options = {}) {
  const reverted = options.reverted || new Set();
  let tex = "";
  let line = 1;
  const unitLines = [];
  const rejected = [];
  let applied = 0;
  const newlines = (t) => {
    let n = 0;
    for (let k = 0; k < t.length; k++) if (t.charCodeAt(k) === 10) n++;
    return n;
  };
  for (const part of seg.parts) {
    if (part.type === "keep") {
      tex += part.text;
      line += newlines(part.text);
      continue;
    }
    const unit = part.unit;
    let text = unit.raw;
    const translated = translations.get(unit.id);
    if (translated != null && !reverted.has(unit.id)) {
      const problem = validateTranslation(unit, translated);
      if (problem) rejected.push({ id: unit.id, reason: problem });
      else {
        // A bounded tail is enough to see a trailing control word.
        text = guardUnitStart(tex.slice(-64), restoreTranslation(unit, translated));
        applied++;
      }
    }
    const startLine = line;
    tex += text;
    line += newlines(text);
    unitLines.push({ id: unit.id, startLine, endLine: line, translated: text !== unit.raw });
  }
  return { tex, unitLines, rejected, applied };
}

module.exports = {
  ATOMIC,
  PAIR,
  COMMANDS,
  SegmentError,
  assemble,
  escapeLatexText,
  findBeginDocument,
  findEnvEnd,
  groupEnd,
  hasProse,
  normalizeTags,
  preambleTextMacros,
  preambleVerbatimEnvs,
  restoreTranslation,
  segment,
  validateTranslation,
};
