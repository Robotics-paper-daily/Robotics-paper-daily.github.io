// PaperReader — in-app reader for Obsidian paper notes
// (app://local/note-viewer.html?n=<32 hex token>).
//
// Hosting: the shell shows this page in a sandboxed <webview> (no preload, no
// IPC, no postMessage channel). Main's navigation guard lets it move only to
// note-viewer.html?n=<token>[#…] and hands web links to their own app tab.
// Everything shown comes from same-origin routes main serves for the token
// (CONTRACT §2): notes/<t>/note.json, paper.pdf, zh.pdf and a/<asset id>.
//
// Pipeline (final-design §3.2.10, CONTRACT §3-§4):
//   note.json -> renderNote() from note-render.mjs (markdown-it, html:false)
//   -> DOMPurify with NOTE_PURIFY: the only way note content enters the DOM
//   -> links, images, KaTeX, Mermaid, tables and the read line are attached
//      afterwards with DOM APIs and textContent, from the model's tables.
// Privileged actions (已读, 在 Obsidian 中打开, Zotero) live in the shell's nav bar.
//
// Vendored libraries: vendor/VENDOR-MANIFEST.json (markdown-it,
// markdown-it-cjk-friendly, KaTeX, DOMPurify, Mermaid tiny); pdf.js: see the
// header of translate-viewer.js.
//
// Smoke diagnostics on <html>: data-state (loading | ready | error),
// data-csp-violations, data-mermaid-rendered and data-pdf-ready. An image that
// fails to load keeps its <img> (hidden, data-broken="1") next to the notice.

import { createPdfPane, zoomKeyAction } from "./note-pdf-pane.mjs";

// ===== pure helpers (no DOM, no globals) =====
// test/note-viewer-static.test.js runs the lines between this marker and the
// "end of pure helpers" marker in a bare vm context: plain JavaScript only.

const TOKEN_RE = /^[a-f0-9]{32}$/;
const ASSET_RE = /^[a-f0-9]{16}$/;
const DOC_KEY_RE = /^[a-f0-9]{8,64}$/;
const FONT_STEPS = [0.85, 0.9, 0.95, 1, 1.1, 1.2, 1.3, 1.4, 1.5];
const SPLIT_MIN = 0.3;
const SPLIT_MAX = 0.7;
const POSITIONS_LIMIT = 300;
const FRAGMENT_MAX = 512; // main's navigation guard: at most 512 non-space characters after "#"

// note.json status -> the error card (final-design §3.1.4).
const CARDS = Object.freeze({
  NOT_FOUND: Object.freeze({
    title: "找不到这篇笔记",
    detail: "它可能已在 Obsidian 中被移动、重命名或删除；请回到报告卡片或侧栏重新打开。",
  }),
  EXPIRED: Object.freeze({ title: "阅读器链接已失效", detail: "请从报告卡片或侧栏重新打开" }),
  VAULT_CHANGED: Object.freeze({ title: "笔记库已切换", detail: "请从报告重新打开" }),
  TOO_LARGE: Object.freeze({ title: "笔记超过 2 MB", detail: "请用上方「在 Obsidian 中打开」" }),
  UNREADABLE: Object.freeze({
    title: "笔记文件暂时无法读取",
    detail: "可能正在同步或尚未从 OneDrive 下载，稍后点「刷新」",
  }),
});

// status 0 = no usable HTTP answer (network failure, unreadable JSON).
function errorCard(status, code) {
  if (status === 404) return code === "EXPIRED" ? CARDS.EXPIRED : CARDS.NOT_FOUND;
  if (status === 409) return CARDS.VAULT_CHANGED;
  if (status === 413) return CARDS.TOO_LARGE;
  if (status === 503 || status === 0) return CARDS.UNREADABLE;
  return { title: "无法打开这篇笔记", detail: `读取失败（HTTP ${status}）；请用上方「在 Obsidian 中打开」` };
}

function cleanText(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max || 300);
}

// Offset of the character inside the brackets of the note's LAST read line
// ("- [ ] ✅ 已读"; the pattern of read-status.js READ_RE), or -1.
function readLineBox(text) {
  let at = -1;
  for (const match of String(text).matchAll(/^[ \t]*-[ \t]*\[[ xX]\][ \t]*(?:✅[ \t]*)?已读[ \t]*$/gm)) {
    at = match.index + match[0].indexOf("[") + 1;
  }
  return at;
}

// How note text fetched again (focus, visibility) differs from the text on screen:
//   "same"    identical
//   "read"    only the 已读 box of the last read line flipped (the shell's nav
//             toggle rewrites exactly that character): update the line in place
//   "content" anything else: reload, or offer to
function noteChange(shown, next) {
  if (typeof shown !== "string" || typeof next !== "string") return "content";
  if (shown === next) return "same";
  if (shown.length !== next.length) return "content";
  const box = readLineBox(next);
  if (box < 0 || readLineBox(shown) !== box) return "content";
  return shown.slice(0, box) === next.slice(0, box) && shown.slice(box + 1) === next.slice(box + 1)
    ? "read"
    : "content";
}

function readStatusText(read, canToggle) {
  if (read === true) return "☑ 已读";
  return canToggle === false ? "☐ 未读" : "☐ 未读 · 用上方「标为已读」切换";
}

// Heading text as links name it, loosely: NFC, no markup (emphasis, code,
// math "$", brackets, inline tags), collapsed spaces, lower case. Link subs are
// raw link text; model.headings[].text is TOC text (markup stripped, "$src$").
function headingKey(text) {
  let value = String(text == null ? "" : text);
  try {
    value = value.normalize("NFC");
  } catch {
    /* keep the text as it is */
  }
  return value
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/[*_`~=$[\]]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// Index of the heading "#sub" names: exact normalised text, then the last "#"
// segment (Obsidian's nested heading path), then the first heading that starts
// with the target (a long fragment is cut to fit the URL), else -1.
function findHeading(texts, sub) {
  const want = headingKey(sub);
  if (!want) return -1;
  const keys = texts.map(headingKey);
  let index = keys.indexOf(want);
  const raw = String(sub);
  if (index < 0 && raw.includes("#")) {
    const last = headingKey(raw.slice(raw.lastIndexOf("#") + 1));
    if (last) index = keys.indexOf(last);
  }
  if (index < 0) index = keys.findIndex((key) => key.startsWith(want));
  return index;
}

// Same-tab link to another note, optionally at a heading. The fragment is
// percent-encoded (no whitespace) and cut so the guard's 512 limit holds.
function noteHref(token, sub) {
  const base = `note-viewer.html?n=${token}`;
  let chars = Array.from(String(sub == null ? "" : sub).trim());
  while (chars.length) {
    let encoded;
    try {
      encoded = encodeURIComponent(chars.join(""));
    } catch {
      return base; // lone surrogate
    }
    if (encoded.length + 2 <= FRAGMENT_MAX) return `${base}#h=${encoded}`;
    chars = chars.slice(0, -1);
  }
  return base;
}

function hashHeading(hash) {
  const match = /^#h=([^&]*)/.exec(String(hash || ""));
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
}

// Next font scale: direction 1 / -1 steps through FONT_STEPS, 0 resets.
function fontStep(scale, direction) {
  if (!direction) return 1;
  let index = 0;
  for (let i = 1; i < FONT_STEPS.length; i++) {
    if (Math.abs(FONT_STEPS[i] - scale) < Math.abs(FONT_STEPS[index] - scale)) index = i;
  }
  index = Math.min(FONT_STEPS.length - 1, Math.max(0, index + (direction > 0 ? 1 : -1)));
  return FONT_STEPS[index];
}

function clampFontScale(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(FONT_STEPS[FONT_STEPS.length - 1], Math.max(FONT_STEPS[0], Math.round(n * 100) / 100));
}

function clampSplit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0.5;
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, n));
}

// "8.6 KB" (decimal units).
function formatBytes(bytes) {
  const n = Math.max(0, Math.floor(Number(bytes) || 0));
  if (n < 1000) return `${n} B`;
  if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)} KB`;
  return `${(n / 1e6).toFixed(1)} MB`;
}

function arxivIdOf(value) {
  const text = String(value == null ? "" : value).trim().replace(/^arxiv:\s*/i, "");
  return /^\d{4}\.\d{4,5}(v\d+)?$/.test(text) || /^[a-z][a-z.-]*\/\d{7}(v\d+)?$/i.test(text) ? text : "";
}

// Keep the `limit` most recent valid positions (docKey -> {slug, frac, at}).
function prunePositions(map, limit) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : POSITIONS_LIMIT;
  const entries = Object.entries(map && typeof map === "object" && !Array.isArray(map) ? map : {}).filter(
    ([key, value]) =>
      DOC_KEY_RE.test(key) &&
      value &&
      typeof value === "object" &&
      typeof value.slug === "string" &&
      Number.isFinite(value.frac) &&
      Number.isFinite(value.at)
  );
  entries.sort((a, b) => b[1].at - a[1].at);
  return Object.fromEntries(entries.slice(0, max));
}

// Stable section keys: "<occurrence>:<heading key>" (two "领域与问题" headings differ).
function sectionKeys(texts) {
  const seen = new Map();
  return texts.map((text) => {
    const key = headingKey(text);
    const n = seen.get(key) || 0;
    seen.set(key, n + 1);
    return `${n}:${key}`;
  });
}

// Reading position: the last section starting at or above the top edge
// ("" = before the first heading) and the fraction of it scrolled past.
// sections: [{ key, top }] in document order; y: scrollTop; end: content height.
function anchorAt(sections, y, end) {
  let index = -1;
  for (let i = 0; i < sections.length; i++) {
    if (sections[i].top <= y + 1) index = i;
    else break;
  }
  const start = index < 0 ? 0 : sections[index].top;
  const stop = index + 1 < sections.length ? sections[index + 1].top : end;
  const frac = (y - start) / Math.max(1, stop - start);
  return { slug: index < 0 ? "" : sections[index].key, frac: Math.min(1, Math.max(0, frac)) };
}

// The scrollTop for a stored anchor, or null when its heading no longer exists.
function offsetFor(sections, anchor, end) {
  if (!anchor || typeof anchor.slug !== "string") return null;
  let index = -1;
  if (anchor.slug) {
    index = sections.findIndex((section) => section.key === anchor.slug);
    if (index < 0) return null;
  }
  const start = index < 0 ? 0 : sections[index].top;
  const stop = index + 1 < sections.length ? sections[index + 1].top : end;
  const frac = Math.min(1, Math.max(0, Number(anchor.frac) || 0));
  return Math.max(0, start + frac * Math.max(0, stop - start));
}

// ===== end of pure helpers =====

// ---------- sanitizer, KaTeX and Mermaid configuration (final-design §3.2.10) ----------

const NOTE_PURIFY = {
  ALLOWED_TAGS: [
    "a", "blockquote", "br", "code", "del", "details", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol",
    "p", "pre", "s", "small", "span", "strong", "sub", "summary", "sup", "table", "tbody", "td", "th", "thead", "tr", "u",
    "ul",
  ],
  ALLOWED_ATTR: ["class", "id", "title", "open", "start", "role", "tabindex", "data-ref"],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
  KEEP_CONTENT: true,
  RETURN_DOM_FRAGMENT: true,
};

// Values the note's attributes may take; anything else is dropped.
const NOTE_ATTR_VALUES = Object.freeze({
  class: /^[a-z0-9 _-]{1,120}$/,
  id: /^h-\d{1,4}$/, // note-render.mjs caps heading ids at h-9999
  "data-ref": /^[ilmt]\d{1,5}$/,
  tabindex: /^0$/,
  role: /^link$/,
  start: /^\d{1,9}$/,
});

const SVG_PURIFY = {
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ["foreignObject"],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
  FORBID_TAGS: [
    "a", "image", "use", "script", "iframe", "object", "embed", "form", "input", "button", "textarea", "select", "animate",
    "set", "animateMotion", "animateTransform",
  ],
  FORBID_ATTR: ["href", "xlink:href"],
  RETURN_DOM_FRAGMENT: true,
};

const MERMAID_FONT =
  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

const MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: "strict",
  theme: "default",
  look: "classic",
  layout: "dagre",
  htmlLabels: true,
  flowchart: { htmlLabels: true, useMaxWidth: true },
  maxTextSize: 50000,
  maxEdges: 500,
  suppressErrorRendering: true,
  deterministicIds: true,
  fontFamily: MERMAID_FONT,
  secure: [
    "secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering", "layout", "look",
    "theme", "themeCSS", "themeVariables", "fontFamily", "altFontFamily", "htmlLabels", "flowchart", "dompurifyConfig",
    "deterministicIds",
  ],
};

// A new macros object for every formula: \gdef in one formula cannot leak into the next.
function katexOptions(displayMode) {
  return {
    displayMode,
    throwOnError: false,
    trust: false,
    strict: "ignore",
    output: "htmlAndMathml",
    maxSize: 20,
    maxExpand: 1000,
    macros: { "\\*": "{*}" },
  };
}

const MATH_CHUNK = 200; // formulas typeset per animation frame
const CHECK_INTERVAL_MS = 5000; // note.json re-fetch on focus / visibility, at most this often
const TOAST_MS = 5000;
const WHEEL_STEP_PX = 100;
const SIDE_BY_SIDE_PX = 1000; // narrower: the PDF pane overlays the article
const TOC_DEFAULT_PX = 1100; // the outline starts open at this width (no stored choice)
const TOC_DRAWER_PX = 860; // narrower: the outline is a drawer over the article
const AUTHORS_SHOWN = 8;
const FIND_MAX = 5000;
const STORE = Object.freeze({
  fontScale: "paperreader.noteViewer.fontScale",
  toc: "paperreader.noteViewer.toc",
  split: "paperreader.noteViewer.split",
  pane: "paperreader.noteViewer.pane",
  positions: "paperreader.noteViewer.positions",
});

// ---------- page state ----------

const root = document.documentElement;
const $ = (id) => document.getElementById(id);
const els = {
  tocBtn: $("nv-toc-btn"),
  title: $("nv-title"),
  origBtn: $("nv-orig-btn"),
  zhBtn: $("nv-zh-btn"),
  fontDec: $("nv-font-dec"),
  fontInc: $("nv-font-inc"),
  findBtn: $("nv-find-btn"),
  body: $("nv-body"),
  toc: $("nv-toc"),
  tocList: $("nv-toc-list"),
  tocTop: $("nv-toc-top"),
  main: $("nv-main"),
  bannerPlain: $("nv-banner-plain"),
  bannerUpdated: $("nv-banner-updated"),
  bannerUnsupported: $("nv-banner-unsupported"),
  bannerUnsupportedText: $("nv-banner-unsupported-text"),
  bannerUnsupportedClose: $("nv-banner-unsupported-close"),
  scroller: $("nv-scroll"),
  article: $("nv-article"),
  find: $("nv-find"),
  findInput: $("nv-find-input"),
  findCount: $("nv-find-count"),
  findPrev: $("nv-find-prev"),
  findNext: $("nv-find-next"),
  findClose: $("nv-find-close"),
  toast: $("nv-toast"),
  toastText: $("nv-toast-text"),
  toastAction: $("nv-toast-action"),
  splitter: $("nv-splitter"),
  pdf: $("nv-pdf"),
  state: $("nv-state"),
  stateSpinner: $("nv-state-spinner"),
  stateIco: $("nv-state-ico"),
  stateTitle: $("nv-state-title"),
  stateDetail: $("nv-state-detail"),
  lightbox: $("nv-lightbox"),
  lbCount: $("nv-lb-count"),
  lbName: $("nv-lb-name"),
  lbFit: $("nv-lb-fit"),
  lbActual: $("nv-lb-actual"),
  lbClose: $("nv-lb-close"),
  lbStage: $("nv-lb-stage"),
  lbPrev: $("nv-lb-prev"),
  lbNext: $("nv-lb-next"),
  code: $("nv-code"),
  codeName: $("nv-code-name"),
  codeSize: $("nv-code-size"),
  codeCopy: $("nv-code-copy"),
  codeWrap: $("nv-code-wrap"),
  codeClose: $("nv-code-close"),
  codeBanner: $("nv-code-banner"),
  codeBody: $("nv-code-body"),
  codeLines: $("nv-code-lines"),
  codeMsg: $("nv-code-msg"),
};

const token = new URLSearchParams(window.location.search).get("n") || "";
const noteBase = `notes/${token}/`;

const view = {
  note: null, // note.json as shown (text and mtime updated in place by read flips)
  read: null, // true | false | null, as shown on the read line
  model: null,
  plain: false, // render failure: the note is shown as plain text
  ready: false,
  failed: false,
  headings: [], // [{ id, level, text, key, el }] in document order
  tocItems: [], // [{ heading, button }]
  spyCurrent: null,
  images: [], // embedded images in document order (lightbox list): [{ ref }]
  paper: { orig: false, zh: false, zhLabel: "" },
  pane: null,
  paneState: { visible: false, source: null, status: "idle", page: 0, pages: 0, message: "" },
  paneRemembered: undefined, // last value written to STORE.pane (undefined: not read yet)
  fontScale: 1,
  split: 0.5,
  toastTimer: 0,
  toastAction: null,
  scrollFrame: 0,
  saveTimer: 0,
  lastCheckAt: 0,
  checkTimer: 0,
  checking: false,
  wheelAccum: 0,
  wheelAt: -Infinity,
};

const diagnostics = { cspEvents: 0, cspReports: 0, mermaid: 0 };

const purifyNote = typeof window.DOMPurify === "function" ? window.DOMPurify(window) : null;
const purifySvg = typeof window.DOMPurify === "function" ? window.DOMPurify(window) : null;
if (purifyNote) {
  purifyNote.addHook("uponSanitizeAttribute", (_node, data) => {
    const name = String(data.attrName || "");
    if (!Object.prototype.hasOwnProperty.call(NOTE_ATTR_VALUES, name)) return;
    if (!NOTE_ATTR_VALUES[name].test(String(data.attrValue))) data.keepAttr = false;
  });
}

let texPrep = (src) => src;

// ---------- small DOM helpers ----------

const SVG_NS = "http://www.w3.org/2000/svg";

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function icon(paths, className) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", className || "nv-ico");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

const CIRCLE = "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z";
const CALLOUT_ICONS = Object.freeze({
  note: ["M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3z", "M14 8l2.5 2.5"],
  abstract: ["M9 3.5h6v3H9z", "M8 5H6.5A1.5 1.5 0 0 0 5 6.5v13A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5v-13A1.5 1.5 0 0 0 17.5 5H16", "M9 12h6", "M9 16h4"],
  info: [CIRCLE, "M12 11v5", "M12 8h.01"],
  tip: ["M9 18h6", "M10 21h4", "M12 3a6 6 0 0 0-3.6 10.8c.6.5 1.1 1.2 1.1 2V16h5v-.2c0-.8.5-1.5 1.1-2A6 6 0 0 0 12 3z"],
  success: ["M5 12.5l4.5 4.5L19 7.5"],
  question: [CIRCLE, "M9.6 9.4a2.5 2.5 0 0 1 4.9.8c0 1.7-2.5 2.2-2.5 3.9", "M12 17h.01"],
  warning: ["M12 4l9 16H3z", "M12 10v4.5", "M12 17.5v.01"],
  failure: ["M6 6l12 12", "M18 6L6 18"],
  danger: ["M13 3L5 13.5h6L10 21l8-10.5h-6z"],
  bug: ["M8 9.5h8V15a4 4 0 0 1-8 0z", "M12 9.5V19", "M9 6.8a3 3 0 0 1 6 0", "M4 13h4", "M16 13h4", "M5 8.5l3 1.8", "M19 8.5l-3 1.8", "M5 19l3-2", "M19 19l-3-2"],
  example: ["M9 6h11", "M9 12h11", "M9 18h11", "M4.5 6h.01", "M4.5 12h.01", "M4.5 18h.01"],
  quote: ["M5 7h5v5H5z", "M10 12c0 3.5-1.7 5.3-4.5 6", "M14 7h5v5h-5z", "M19 12c0 3.5-1.7 5.3-4.5 6"],
  todo: [CIRCLE, "M8.5 12.5l2.5 2.5 4.5-5"],
});
const CHEVRON = ["M9 6l6 6-6 6"];

function readStore(key) {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key, value) {
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, String(value));
  } catch {
    /* storage unavailable: keep the in-memory value */
  }
}

function webUrl(value) {
  const text = String(value == null ? "" : value).trim();
  if (!/^https?:\/\//i.test(text)) return "";
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

const assetUrl = (asset) => `${noteBase}a/${asset}`;

function isTyping(target) {
  return (
    target instanceof Element && !!target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")
  );
}

function firstLine(error) {
  const text = String((error && (error.message || error.str)) || error || "未知错误");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return "未知错误";
  const first = lines[0];
  const out = first.endsWith(":") && lines.length > 1 ? `${first} ${lines[lines.length - 1]}` : first;
  return out.slice(0, 300);
}

function focusArticle() {
  try {
    els.scroller.focus({ preventScroll: true });
  } catch {
    /* not focusable yet */
  }
}

function nextFrame() {
  return new Promise((resolve) => {
    if (document.visibilityState === "visible") {
      requestAnimationFrame(() => resolve());
      return;
    }
    // Hidden tab: rAF does not run; yield through a message instead.
    const channel = new MessageChannel();
    channel.port1.addEventListener("message", () => resolve(), { once: true });
    channel.port1.start();
    channel.port2.postMessage(0);
  });
}

async function copyText(text, button, label) {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    ok = false;
  }
  if (button) {
    button.textContent = ok ? "已复制" : "复制失败";
    setTimeout(() => {
      button.textContent = label;
    }, 1500);
  }
  return ok;
}

// ---------- diagnostics ----------

function publishCsp() {
  root.dataset.cspViolations = String(Math.max(diagnostics.cspEvents, diagnostics.cspReports));
}

function installDiagnostics() {
  document.addEventListener(
    "securitypolicyviolation",
    () => {
      diagnostics.cspEvents += 1;
      publishCsp();
    },
    true
  );
  // Buffered reports also cover violations raised before this module ran.
  if (typeof ReportingObserver === "function") {
    try {
      const observer = new ReportingObserver(
        (reports) => {
          diagnostics.cspReports += reports.length;
          publishCsp();
        },
        { types: ["csp-violation"], buffered: true }
      );
      observer.observe();
    } catch {
      /* the event listener alone */
    }
  }
}

// ---------- loading, errors ----------

async function fetchNoteJson() {
  let response;
  try {
    response = await fetch(`${noteBase}note.json`, { cache: "no-store", credentials: "same-origin" });
  } catch {
    return { ok: false, status: 0, code: "" };
  }
  if (!response.ok) {
    let code = "";
    try {
      const body = await response.json();
      code = body && typeof body.error === "string" ? body.error : "";
    } catch {
      /* no JSON body */
    }
    return { ok: false, status: response.status, code };
  }
  try {
    const json = await response.json();
    return validNote(json) ? { ok: true, json } : { ok: false, status: 0, code: "" };
  } catch {
    return { ok: false, status: 0, code: "" };
  }
}

function validNote(json) {
  return !!json && typeof json === "object" && json.v === 1 && typeof json.text === "string" && Array.isArray(json.links);
}

function linkMap(links) {
  const map = new Map();
  for (const entry of Array.isArray(links) ? links : []) {
    if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && entry[1] && typeof entry[1] === "object") {
      map.set(entry[0], entry[1]);
    }
  }
  return map;
}

function readFlag(value) {
  return value === true ? true : value === false ? false : null;
}

function failWith(card) {
  view.failed = true;
  root.dataset.state = "error";
  document.body.classList.add("nv-failed");
  els.body.hidden = true;
  els.state.hidden = false;
  els.state.setAttribute("role", "alert");
  els.stateSpinner.hidden = true;
  els.stateIco.removeAttribute("hidden"); // an SVG element: no .hidden property
  els.stateTitle.textContent = card.title;
  els.stateDetail.textContent = card.detail || "";
  els.stateDetail.hidden = !card.detail;
  document.title = card.title;
}

function revealBody() {
  els.body.hidden = false;
  els.body.classList.remove("nv-pending");
  els.state.hidden = true;
}

function showPlainText(text) {
  view.plain = true;
  els.article.replaceChildren(h("pre", "nv-plain", text));
  els.bannerPlain.hidden = false;
  view.headings = [];
  buildToc();
  revealBody();
  root.dataset.state = "error";
  focusArticle();
}

function applyNote(json) {
  view.note = json;
  view.read = readFlag(json.read);
  const title = cleanText(json.title, 300) || "笔记";
  document.title = title;
  els.title.textContent = title;
  const id = arxivIdOf(json.arxivId) || arxivIdOf(json.baseId);
  els.title.title = id ? `arXiv:${id} · ${title}` : title;
  applyPaper(json.paper);
}

function applyPaper(paper) {
  const p = paper && typeof paper === "object" ? paper : {};
  view.paper = { orig: p.orig === true, zh: p.zh === true, zhLabel: cleanText(p.zhLabel, 80) };
  const zhTitle = view.paper.zhLabel ? `中文译文 · ${view.paper.zhLabel}` : "中文译文";
  els.origBtn.disabled = !view.paper.orig;
  els.origBtn.title = view.paper.orig ? "在右侧打开原文 PDF（O）" : "该笔记文件夹中没有 PDF";
  els.zhBtn.disabled = !view.paper.zh;
  els.zhBtn.title = view.paper.zh ? `${zhTitle}（Z）` : "还没有这篇论文的中文译文（在报告卡片点「翻译」生成）";
  for (const seg of els.pdf.querySelectorAll("[data-pdf-source]")) {
    const zh = seg.dataset.pdfSource === "zh";
    const on = zh ? view.paper.zh : view.paper.orig;
    seg.disabled = !on;
    seg.title = zh ? (on ? zhTitle : "还没有这篇论文的中文译文") : on ? "原文 PDF" : "该笔记文件夹中没有 PDF";
  }
}

// ---------- render ----------

function insertSanitized(html) {
  // The only way note content enters the DOM (CONTRACT §4).
  els.article.replaceChildren(purifyNote.sanitize(String(html), NOTE_PURIFY));
}

async function decorate(model) {
  const steps = [
    () => addTitleAndMeta(model),
    () => wireLinks(model),
    () => mountImages(model),
    () => wrapTables(),
    () => decorateCallouts(),
    () => renderReadStatus(),
    () => prepareMermaid(),
    () => showUnsupported(model),
  ];
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      console.error("[note-viewer] decorate step failed:", error);
    }
  }
  try {
    await typesetMath(model);
  } catch (error) {
    console.error("[note-viewer] math failed:", error);
  }
  collectHeadings(model);
  buildToc();
}

// The H1 opens the note; the metadata card sits right under it.
function addTitleAndMeta(model) {
  let heading = null;
  for (let node = els.article.firstElementChild, i = 0; node && i < 3; node = node.nextElementSibling, i++) {
    if (node.tagName === "H1") {
      heading = node;
      break;
    }
  }
  if (!heading) {
    heading = h("h1", "nv-inline-title", cleanText(view.note.title, 300) || cleanText(model.title, 300) || "笔记");
    els.article.prepend(heading);
  }
  const card = buildMetaCard(model.frontmatter);
  if (card) heading.after(card);
}

const META_HIDDEN = new Set(["title", "aliases", "rating", "status"]);
const META_SHOWN = new Set([
  "authors", "venue", "published", "arxiv", "url", "code", "date_read", "field", "topics", "methods", "tags",
]);

function metaText(value) {
  if (Array.isArray(value)) return value.map((item) => cleanText(item, 200)).filter(Boolean).join(", ");
  return cleanText(value, 400);
}

function metaList(value) {
  let items;
  if (Array.isArray(value)) items = value;
  else if (value == null || value === "") items = [];
  else items = String(value).split(",");
  return items.map((item) => cleanText(item, 200)).filter(Boolean);
}

function chip(text, className, title) {
  const node = h("span", className ? `nv-chip ${className}` : "nv-chip", text);
  if (title) node.title = title;
  return node;
}

function linkChip(text, url, className) {
  const link = h("a", className ? `nv-chip nv-chip-link ${className}` : "nv-chip nv-chip-link", text);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.referrerPolicy = "no-referrer";
  link.title = url;
  return link;
}

function metaRow(label) {
  const row = h("div", "nv-meta-row");
  row.append(h("span", "nv-meta-label", label), h("span", "nv-meta-value"));
  return row;
}

function buildMetaCard(frontmatter) {
  if (!frontmatter || typeof frontmatter !== "object") return null;
  const card = h("section", "nv-meta");
  card.setAttribute("aria-label", "笔记属性");
  if (frontmatter.ok === false) {
    card.classList.add("nv-meta-broken");
    card.append(
      h("div", "nv-meta-raw-head", "属性（无法解析，按原文显示）"),
      h("pre", "nv-meta-raw", String(frontmatter.raw == null ? "" : frontmatter.raw))
    );
    return card;
  }
  const values = new Map();
  for (const entry of Array.isArray(frontmatter.entries) ? frontmatter.entries : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
    const key = cleanText(entry[0], 80);
    if (key && !values.has(key.toLowerCase())) values.set(key.toLowerCase(), { key, value: entry[1] });
  }
  const text = (key) => (values.has(key) ? metaText(values.get(key).value) : "");
  const list = (key) => (values.has(key) ? metaList(values.get(key).value) : []);

  const chips = h("div", "nv-meta-chips");
  const arxivId = arxivIdOf(text("arxiv")) || arxivIdOf(view.note.arxivId) || arxivIdOf(view.note.baseId);
  if (arxivId) chips.append(linkChip(`arXiv ${arxivId}`, `https://arxiv.org/abs/${arxivId}`, "nv-chip-arxiv"));
  if (text("venue")) chips.append(chip(text("venue"), "nv-chip-strong", "发表于"));
  if (text("published")) chips.append(chip(text("published"), "", "发布日期"));
  const codeUrl = webUrl(text("code"));
  if (codeUrl) chips.append(linkChip("代码", codeUrl, "nv-chip-code"));
  if (text("field")) chips.append(chip(text("field"), "nv-chip-strong", "领域"));
  if (text("date_read")) chips.append(chip(`阅读于 ${text("date_read")}`, "", ""));

  const rows = h("div", "nv-meta-rows");
  const authors = list("authors");
  if (authors.length) rows.append(authorsRow(authors));
  chipRow(rows, "主题", list("topics"));
  chipRow(rows, "方法", list("methods"));
  chipRow(
    rows,
    "标签",
    list("tags")
      .map((tag) => tag.replace(/^#+/, ""))
      .filter((tag) => tag && tag.toLowerCase() !== "paper")
      .map((tag) => `#${tag}`)
  );

  const other = [];
  if (!arxivId && text("url")) other.push(["url", text("url")]);
  for (const { key, value } of values.values()) {
    const lower = key.toLowerCase();
    if (META_HIDDEN.has(lower) || META_SHOWN.has(lower)) continue;
    other.push([key, metaText(value)]);
  }

  if (chips.childElementCount) card.append(chips);
  if (rows.childElementCount) card.append(rows);
  if (other.length) {
    const details = h("details", "nv-meta-other");
    details.append(h("summary", "", `其他属性（${other.length}）`));
    const dl = h("dl", "nv-meta-dl");
    for (const [key, value] of other) dl.append(h("dt", "", key), h("dd", "", value || "—"));
    details.append(dl);
    card.append(details);
  }
  return card.childElementCount ? card : null;
}

function authorsRow(authors) {
  const row = metaRow("作者");
  const value = row.lastElementChild;
  const names = h("span", "nv-meta-authors", authors.slice(0, AUTHORS_SHOWN).join(", "));
  value.append(names);
  if (authors.length > AUTHORS_SHOWN) {
    const more = h("button", "nv-meta-more", `等 ${authors.length} 人`);
    more.type = "button";
    more.title = "显示全部作者";
    more.addEventListener("click", () => {
      names.textContent = authors.join(", ");
      more.remove();
    });
    value.append(more);
  }
  return row;
}

function chipRow(rows, label, items) {
  if (!items.length) return;
  const row = metaRow(label);
  for (const item of items) row.lastElementChild.append(chip(item, "nv-chip-soft", ""));
  rows.append(row);
}

// href / target / rel on links; tooltips for the in-app kinds.
function wireLinks(model) {
  for (const link of els.article.querySelectorAll("a[data-ref]")) {
    const ref = model.refs.get(link.getAttribute("data-ref"));
    if (!ref || typeof ref !== "object") {
      disarm(link);
      continue;
    }
    switch (ref.kind) {
      case "ext": {
        const url = webUrl(ref.url);
        if (!url) {
          disarm(link);
          break;
        }
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.referrerPolicy = "no-referrer";
        if (!link.title) link.title = url;
        break;
      }
      case "note":
        if (!TOKEN_RE.test(String(ref.token || ""))) {
          disarm(link);
          break;
        }
        if (ref.token !== token) link.href = noteHref(ref.token, ref.sub);
        else if (!link.title) link.title = ref.sub ? `跳到「${cleanText(ref.sub, 80)}」` : "本笔记开头";
        break;
      case "heading":
        if (!link.title) link.title = ref.sub ? `跳到「${cleanText(ref.sub, 80)}」` : "本笔记开头";
        break;
      case "pdf":
        if (!link.title) link.title = pdfLinkTitle(ref);
        break;
      case "text":
        if (!link.title) link.title = `查看代码：${cleanText(ref.name, 120) || "文件"}`;
        break;
      case "img":
        if (!link.title) link.title = "查看图片";
        break;
      default:
        disarm(link);
    }
  }
}

function disarm(link) {
  link.removeAttribute("role");
  link.removeAttribute("tabindex");
  link.classList.add("nv-dead");
}

function pdfPage(ref) {
  return Number.isInteger(ref.page) && ref.page > 0 ? ref.page : 0;
}

function pdfLinkTitle(ref) {
  const page = pdfPage(ref);
  if (ref.own) return page ? `在右侧打开原文第 ${page} 页` : "在右侧打开原文 PDF";
  const name = cleanText(ref.name, 120) || "PDF";
  return page ? `在右侧打开 ${name} 第 ${page} 页` : `在右侧打开 ${name}`;
}

// ---------- images ----------

function imageSize(ref) {
  const w = num(ref.w);
  const hgt = num(ref.h);
  const width = num(ref.width);
  const height = num(ref.height);
  if (width && height) return { width, height };
  if (width) return { width, height: w && hgt ? Math.round((width * hgt) / w) : 0 };
  if (w && hgt) return { width: w, height: hgt };
  return { width: 0, height: 0 };
}

function createImage(ref, index, eager) {
  const img = document.createElement("img");
  img.className = "nv-img";
  img.alt = cleanText(ref.alt, 200);
  img.decoding = "async";
  img.loading = eager ? "eager" : "lazy";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  img.tabIndex = 0;
  img.dataset.index = String(index);
  const size = imageSize(ref);
  if (size.width) img.width = size.width;
  if (size.height) img.height = size.height;
  img.addEventListener("error", () => markBroken(img), { once: true });
  img.src = assetUrl(ref.asset);
  return img;
}

function markBroken(img) {
  img.dataset.broken = "1";
  img.removeAttribute("tabindex");
  img.after(h("span", "nv-img-error", "图片无法显示（格式不支持或文件损坏）"));
}

function bigPlaceholder(ref, index) {
  const w = num(ref.w);
  const hgt = num(ref.h);
  const button = h("button", "nv-img-big", w && hgt ? `超大图片（${w}×${hgt}），点击加载` : "超大图片，点击加载");
  button.type = "button";
  button.dataset.index = String(index);
  return button;
}

function loadBigImage(button) {
  const item = view.images[Number(button.dataset.index)];
  if (!item) return;
  const img = createImage(item.ref, Number(button.dataset.index), true);
  button.replaceWith(img);
  img.focus({ preventScroll: true });
}

function mountImages(model) {
  view.images = [];
  for (const span of els.article.querySelectorAll(".embed-img[data-ref]")) {
    const ref = model.refs.get(span.getAttribute("data-ref"));
    if (!ref || ref.kind !== "img" || !ASSET_RE.test(String(ref.asset || ""))) {
      span.className = "embed-missing";
      span.textContent = "图片缺失";
      continue;
    }
    const index = view.images.length;
    view.images.push({ ref });
    span.append(ref.big ? bigPlaceholder(ref, index) : createImage(ref, index, false));
    markFigure(span);
  }
}

function nextMeaningful(node) {
  let next = node.nextSibling;
  while (next && next.nodeType === Node.TEXT_NODE && !next.textContent.trim()) next = next.nextSibling;
  return next;
}

// An embed alone in its paragraph is a figure; the italic line right after it is its caption.
function markFigure(span) {
  const paragraph = span.parentElement;
  if (!paragraph || paragraph.tagName !== "P") return;
  const br = nextMeaningful(span);
  if (br && br.nodeName === "BR") {
    const caption = nextMeaningful(br);
    if (caption && caption.nodeName === "EM" && !nextMeaningful(caption)) {
      caption.classList.add("nv-caption");
      br.classList.add("nv-caption-br");
    }
  }
  const content = Array.from(paragraph.childNodes).filter((node) => {
    if (node.nodeType === Node.TEXT_NODE) return !!node.textContent.trim();
    if (node.nodeName === "BR") return false;
    return !(node.classList.contains("embed-img") || node.classList.contains("embed-missing") || node.classList.contains("nv-caption"));
  });
  if (!content.length) paragraph.classList.add("nv-figure");
}

// ---------- tables, callouts, read line, banner ----------

function wrapTables() {
  for (const table of els.article.querySelectorAll("table")) {
    if (table.parentElement && table.parentElement.classList.contains("nv-table-scroll")) continue;
    const wrap = h("div", "nv-table-scroll");
    table.before(wrap);
    wrap.append(table);
  }
}

function calloutFamily(callout) {
  for (const name of callout.classList) {
    if (name.startsWith("callout-") && Object.prototype.hasOwnProperty.call(CALLOUT_ICONS, name.slice(8))) return name.slice(8);
  }
  return "note";
}

function decorateCallouts() {
  for (const title of els.article.querySelectorAll(".callout > .callout-title")) {
    const text = h("span", "nv-callout-text");
    text.append(...title.childNodes);
    title.append(icon(CALLOUT_ICONS[calloutFamily(title.parentElement)], "nv-callout-ico"), text);
    if (title.tagName === "SUMMARY") title.append(icon(CHEVRON, "nv-callout-fold"));
  }
}

function currentRead() {
  if (view.read !== null) return view.read;
  return view.model && view.model.readLine ? !!view.model.readLine.checked : null;
}

function renderReadStatus() {
  const read = currentRead();
  const canToggle = !view.note || view.note.canToggleRead !== false;
  const lines = els.article.querySelectorAll(".read-status");
  for (const line of lines) {
    line.textContent = readStatusText(read, canToggle);
    line.classList.toggle("is-read", read === true);
  }
  if (lines.length || read === null) return;
  // The read line was not the note's last block: it is an ordinary task item.
  const items = Array.from(els.article.querySelectorAll("li.task-item")).filter((item) =>
    /^(✅\s*)?已读$/.test(item.textContent.trim())
  );
  const box = items.length ? items[items.length - 1].querySelector(".task-box") : null;
  if (box) box.classList.toggle("task-done", read === true);
}

function showUnsupported(model) {
  const count = model.stats && Number(model.stats.unsupported) > 0 ? Math.floor(Number(model.stats.unsupported)) : 0;
  if (!count) return;
  els.bannerUnsupportedText.textContent = `此笔记含 ${count} 处应用内暂不支持的 Obsidian 语法（已按原文显示），完整效果请在 Obsidian 中查看`;
  els.bannerUnsupported.hidden = false;
}

// ---------- math ----------

async function typesetMath(model) {
  const nodes = Array.from(els.article.querySelectorAll('[data-ref^="t"]'));
  if (!nodes.length) return;
  const katex = window.katex && typeof window.katex.render === "function" ? window.katex : null;
  for (let start = 0; start < nodes.length; start += MATH_CHUNK) {
    if (start) await nextFrame();
    for (const el of nodes.slice(start, start + MATH_CHUNK)) typesetOne(el, model.tex.get(el.getAttribute("data-ref")), katex);
  }
}

function typesetOne(el, tex, katex) {
  if (!tex || typeof tex.src !== "string") return;
  try {
    if (!katex) throw new Error("KaTeX unavailable");
    katex.render(texPrep(tex.src), el, katexOptions(!!tex.display));
  } catch {
    el.textContent = tex.src;
    el.classList.add("math-error");
  }
}

// ---------- Mermaid ----------

const mermaidState = { promise: null, queue: Promise.resolve(), seq: 0, observer: null, stage: null, sheet: null };

function loadMermaid() {
  if (!mermaidState.promise) {
    mermaidState.promise = new Promise((resolve, reject) => {
      if (window.mermaid) {
        resolve(window.mermaid);
        return;
      }
      const script = document.createElement("script");
      script.src = "vendor/mermaid/mermaid.tiny.js";
      script.async = true;
      script.addEventListener(
        "load",
        () => (window.mermaid ? resolve(window.mermaid) : reject(new Error("Mermaid 组件未初始化"))),
        { once: true }
      );
      script.addEventListener("error", () => reject(new Error("Mermaid 组件加载失败")), { once: true });
      document.head.append(script);
    }).then((mermaid) => {
      mermaid.initialize(MERMAID_CONFIG);
      return mermaid;
    });
    mermaidState.promise.catch(() => {
      mermaidState.promise = null; // a later diagram may retry
    });
  }
  return mermaidState.promise;
}

function mermaidSource(source) {
  return String(source == null ? "" : source)
    .split(/\r\n|\r|\n/)
    .filter((line) => !/^\s*%%\{/.test(line))
    .join("\n");
}

function isFlowchart(src) {
  for (const line of src.split("\n")) {
    const text = line.trim();
    if (!text || text.startsWith("%%")) continue;
    return /^(flowchart|graph)\b/.test(text);
  }
  return false;
}

function mermaidStage() {
  if (!mermaidState.stage || !mermaidState.stage.isConnected) {
    mermaidState.stage = h("div", "nv-mmd-stage");
    mermaidState.stage.setAttribute("aria-hidden", "true");
    document.body.append(mermaidState.stage);
  }
  return mermaidState.stage;
}

function mermaidSheet() {
  if (!mermaidState.sheet) {
    mermaidState.sheet = new CSSStyleSheet();
    mermaidState.sheet.replaceSync(":host{display:block}svg{max-width:100%;height:auto}");
  }
  return mermaidState.sheet;
}

function prepareMermaid() {
  const hosts = Array.from(els.article.querySelectorAll(".mermaid-block[data-ref]"));
  if (!hosts.length) return;
  for (const host of hosts) host.dataset.mmd = "wait";
  if (typeof IntersectionObserver === "function") {
    mermaidState.observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) queueMermaid(entry.target);
      },
      { root: els.scroller, rootMargin: "600px 0px" }
    );
    for (const host of hosts) mermaidState.observer.observe(host);
  } else {
    for (const host of hosts) queueMermaid(host);
  }
  // A folded callout renders its diagrams as soon as it is opened.
  els.article.addEventListener(
    "toggle",
    (event) => {
      const details = event.target;
      if (!(details instanceof HTMLDetailsElement) || !details.open) return;
      for (const host of details.querySelectorAll('.mermaid-block[data-mmd="wait"]')) queueMermaid(host);
    },
    true
  );
}

function queueMermaid(host) {
  if (host.dataset.mmd !== "wait") return;
  host.dataset.mmd = "queued";
  if (mermaidState.observer) mermaidState.observer.unobserve(host);
  // One diagram at a time: Mermaid measures in a shared stage element.
  mermaidState.queue = mermaidState.queue
    .then(() => renderMermaid(host))
    .catch((error) => console.error("[note-viewer] mermaid failed:", error));
}

async function renderMermaid(host) {
  const source = view.model && view.model.mermaid ? view.model.mermaid.get(host.getAttribute("data-ref")) : "";
  const src = mermaidSource(source);
  if (!isFlowchart(src)) {
    showMermaidProblem(host, "暂不支持此类图表（仅支持 flowchart）", source);
    return;
  }
  let mermaid;
  try {
    mermaid = await loadMermaid();
  } catch (error) {
    showMermaidProblem(host, `流程图无法渲染：${firstLine(error)}`, source);
    return;
  }
  host.dataset.mmd = "rendering";
  const id = `nv-mmd-${mermaidState.seq++}`;
  const stage = mermaidStage();
  try {
    const { svg } = await mermaid.render(id, src, stage);
    const fragment = purifySvg.sanitize(String(svg), SVG_PURIFY);
    const shadow = host.attachShadow({ mode: "closed" });
    shadow.adoptedStyleSheets = [mermaidSheet()];
    shadow.append(fragment);
    host.dataset.mmd = "done";
    diagnostics.mermaid += 1;
    root.dataset.mermaidRendered = String(diagnostics.mermaid);
  } catch (error) {
    showMermaidProblem(host, `流程图无法渲染：${firstLine(error)}`, source);
  } finally {
    stage.replaceChildren();
  }
}

function showMermaidProblem(host, message, source) {
  host.dataset.mmd = "error";
  const text = String(source == null ? "" : source);
  const head = h("div", "nv-mmd-error");
  head.append(icon(CALLOUT_ICONS.warning, "nv-ico"), h("span", "nv-mmd-error-text", message));
  const copy = h("button", "nv-btn nv-mmd-copy", "复制源码");
  copy.type = "button";
  copy.addEventListener("click", () => copyText(text, copy, "复制源码"));
  head.append(copy);
  host.replaceChildren(head, h("pre", "nv-mmd-source", text));
}

// ---------- headings, outline, scroll spy ----------

function collectHeadings(model) {
  const list = Array.isArray(model.headings) ? model.headings : [];
  const found = [];
  for (const heading of list) {
    if (!heading || !/^h-\d{1,4}$/.test(String(heading.id))) continue;
    const el = document.getElementById(heading.id);
    if (!el || !els.article.contains(el)) continue;
    found.push({ id: heading.id, level: Math.min(6, Math.max(1, Number(heading.level) || 2)), text: cleanText(heading.text, 300), el });
  }
  const keys = sectionKeys(found.map((heading) => heading.text));
  view.headings = found.map((heading, i) => ({ ...heading, key: keys[i] }));
}

function tocHeadings() {
  let items = view.headings.filter((heading) => heading.level >= 2 && heading.level <= 4);
  if (!items.length) items = view.headings.filter((heading, i) => !(i === 0 && heading.level === 1));
  return items;
}

function buildToc() {
  const items = tocHeadings();
  view.tocItems = [];
  view.spyCurrent = null;
  if (!items.length) {
    els.tocList.replaceChildren(h("div", "nv-toc-empty", view.plain ? "纯文本显示时没有目录" : "这篇笔记没有小标题"));
    return;
  }
  const minLevel = Math.min(...items.map((heading) => heading.level));
  const fragment = document.createDocumentFragment();
  for (const heading of items) {
    const button = h("button", "nv-toc-item", heading.text || "（无标题）");
    button.type = "button";
    button.dataset.depth = String(Math.min(3, heading.level - minLevel));
    button.title = heading.text;
    button.addEventListener("click", () => {
      scrollToElement(heading.el, true);
      if (tocIsDrawer()) setToc(false, false);
    });
    fragment.append(button);
    view.tocItems.push({ heading, button });
  }
  els.tocList.replaceChildren(fragment);
}

function tocIsDrawer() {
  return window.innerWidth < TOC_DRAWER_PX;
}

function setToc(open, persist) {
  els.toc.hidden = !open;
  els.body.dataset.toc = open ? "open" : "closed";
  els.tocBtn.setAttribute("aria-pressed", String(open));
  if (persist) writeStore(STORE.toc, open ? "1" : "0");
  if (open) {
    view.spyCurrent = null;
    updateSpy();
  }
}

function updateSpy() {
  if (!view.tocItems.length || els.toc.hidden) return;
  const scroller = els.scroller;
  const line = scroller.getBoundingClientRect().top + 80;
  let current = null;
  for (const item of view.tocItems) {
    const el = item.heading.el;
    if (!el.getClientRects().length) continue;
    if (el.getBoundingClientRect().top <= line) current = item;
    else break;
  }
  // At the very end the last sections can never reach the line.
  if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    for (let i = view.tocItems.length - 1; i >= 0; i--) {
      const el = view.tocItems[i].heading.el;
      if (el.getClientRects().length && el.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom) {
        current = view.tocItems[i];
        break;
      }
    }
  }
  if (!current) current = view.tocItems[0];
  if (current === view.spyCurrent) return;
  if (view.spyCurrent) view.spyCurrent.button.removeAttribute("aria-current");
  view.spyCurrent = current;
  current.button.setAttribute("aria-current", "true");
  const list = els.tocList;
  const top = current.button.offsetTop;
  const bottom = top + current.button.offsetHeight;
  if (top < list.scrollTop + 8) list.scrollTop = Math.max(0, top - 8);
  else if (bottom > list.scrollTop + list.clientHeight - 8) list.scrollTop = bottom - list.clientHeight + 8;
}

function openAncestors(el) {
  for (let node = el.parentElement; node && node !== els.article; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement && !node.open) node.open = true;
  }
}

function scrollToElement(el, smooth) {
  openAncestors(el);
  el.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
}

// "" scrolls to the top. Returns false when no heading matches.
function scrollToSub(sub, smooth) {
  if (!sub) {
    els.scroller.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" });
    return true;
  }
  const index = findHeading(
    view.headings.map((heading) => heading.text),
    sub
  );
  if (index < 0) {
    showToast(`笔记中没有标题「${cleanText(sub, 60)}」`);
    return false;
  }
  scrollToElement(view.headings[index].el, smooth);
  return true;
}

// ---------- reading position ----------

function sectionTops() {
  const base = els.scroller.getBoundingClientRect().top - els.scroller.scrollTop;
  const out = [];
  for (const heading of view.headings) {
    if (!heading.el.getClientRects().length) continue;
    out.push({ key: heading.key, top: heading.el.getBoundingClientRect().top - base });
  }
  return out;
}

function currentAnchor() {
  return anchorAt(sectionTops(), els.scroller.scrollTop, els.scroller.scrollHeight);
}

function restoreAnchor(anchor) {
  const y = offsetFor(sectionTops(), anchor, els.scroller.scrollHeight);
  if (y !== null) els.scroller.scrollTop = y;
  return y;
}

function readPositions() {
  try {
    const value = JSON.parse(readStore(STORE.positions) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function docKey() {
  const key = view.note ? String(view.note.docKey || "") : "";
  return DOC_KEY_RE.test(key) ? key : "";
}

function savePosition() {
  clearTimeout(view.saveTimer);
  view.saveTimer = 0;
  const key = docKey();
  if (!view.ready || view.plain || !key) return;
  const anchor = currentAnchor();
  const all = readPositions();
  all[key] = { slug: anchor.slug, frac: Math.round(anchor.frac * 10000) / 10000, at: Date.now() };
  writeStore(STORE.positions, JSON.stringify(prunePositions(all, POSITIONS_LIMIT)));
}

function schedulePositionSave() {
  if (!view.ready || view.plain) return;
  clearTimeout(view.saveTimer);
  view.saveTimer = setTimeout(savePosition, 800);
}

function navigationType() {
  try {
    const entry = performance.getEntriesByType("navigation")[0];
    return entry && entry.type ? entry.type : "navigate";
  } catch {
    return "navigate";
  }
}

// Fresh open: a #h= heading wins, else the stored position with a toast.
// Reload and back/forward: the stored position, silently.
function restorePosition() {
  const type = navigationType();
  const sub = hashHeading(window.location.hash);
  if (type === "navigate" && sub && scrollToSub(sub, false)) return;
  const key = docKey();
  const stored = key ? readPositions()[key] : null;
  if (stored && typeof stored === "object") {
    const y = restoreAnchor(stored);
    if (y !== null && y > 2) {
      if (type === "navigate" && y > els.scroller.clientHeight * 0.5) {
        showToast("已回到上次阅读位置", {
          action: "回到开头",
          ms: TOAST_MS,
          onAction: () => els.scroller.scrollTo({ top: 0 }),
        });
      }
      return;
    }
  }
  if (sub && type !== "navigate") scrollToSub(sub, false);
}

// ---------- toast ----------

function showToast(text, options) {
  const opts = options || {};
  clearTimeout(view.toastTimer);
  els.toastText.textContent = text;
  els.toastAction.textContent = opts.action || "";
  els.toastAction.hidden = !opts.action;
  view.toastAction = typeof opts.onAction === "function" ? opts.onAction : null;
  els.toast.hidden = false;
  view.toastTimer = setTimeout(hideToast, opts.ms || 2200);
}

function hideToast() {
  clearTimeout(view.toastTimer);
  els.toast.hidden = true;
  view.toastAction = null;
}

// ---------- font scale ----------

function applyFontScale(scale, keepPosition) {
  const anchor = keepPosition && view.ready && !view.plain ? currentAnchor() : null;
  view.fontScale = clampFontScale(scale);
  els.body.style.setProperty("--nv-scale", String(view.fontScale));
  const percent = Math.round(view.fontScale * 100);
  els.fontDec.disabled = view.fontScale <= FONT_STEPS[0];
  els.fontInc.disabled = view.fontScale >= FONT_STEPS[FONT_STEPS.length - 1];
  els.fontDec.title = `减小字号（Ctrl −）· 当前 ${percent}%`;
  els.fontInc.title = `增大字号（Ctrl +）· 当前 ${percent}%`;
  if (anchor) restoreAnchor(anchor);
}

function stepFont(direction) {
  const next = fontStep(view.fontScale, direction);
  if (next === view.fontScale) return;
  applyFontScale(next, true);
  writeStore(STORE.fontScale, next === 1 ? null : next);
  showToast(`字号 ${Math.round(next * 100)}%`, { ms: 1200 });
}

// ---------- PDF pane ----------

function onPaneState(state) {
  view.paneState = state;
  const open = !!state.visible;
  els.body.dataset.pdf = open ? "open" : "closed";
  els.splitter.hidden = !open;
  els.origBtn.setAttribute("aria-pressed", String(open && state.source === "orig"));
  els.zhBtn.setAttribute("aria-pressed", String(open && state.source === "zh"));
  if (state.status === "ready" && state.pages > 0) root.dataset.pdfReady = "1";
  // Remember which pane was open (not an asset PDF); written only when it changes.
  const remembered = !open ? null : state.source === "orig" || state.source === "zh" ? state.source : undefined;
  if (remembered !== undefined && remembered !== view.paneRemembered) {
    view.paneRemembered = remembered;
    writeStore(STORE.pane, remembered);
  }
}

function togglePane(source) {
  if (!view.pane || !view.paper[source]) return;
  if (view.paneState.visible && view.paneState.source === source) {
    view.pane.hide();
    focusArticle();
  } else {
    view.pane.show(source);
  }
}

function openPdfRef(ref) {
  if (!view.pane) return;
  const page = pdfPage(ref) || undefined;
  if (ref.own && view.paper.orig) view.pane.show("orig", { page });
  else if (ASSET_RE.test(String(ref.asset || ""))) view.pane.show({ asset: ref.asset, name: cleanText(ref.name, 200) }, { page });
}

function maybeReopenPane() {
  const stored = readStore(STORE.pane);
  view.paneRemembered = stored === "orig" || stored === "zh" ? stored : null;
  if (view.paneRemembered && view.paper[view.paneRemembered] && window.innerWidth >= SIDE_BY_SIDE_PX) {
    view.pane.show(view.paneRemembered);
  }
}

function applySplit(value) {
  view.split = Math.round(clampSplit(value) * 1000) / 1000;
  els.body.style.setProperty("--nv-split", String(view.split));
  els.splitter.setAttribute("aria-valuenow", String(Math.round(view.split * 100)));
}

function wireSplitter() {
  els.splitter.setAttribute("aria-valuemin", String(SPLIT_MIN * 100));
  els.splitter.setAttribute("aria-valuemax", String(SPLIT_MAX * 100));
  els.splitter.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const splitter = els.splitter;
    splitter.setPointerCapture(event.pointerId);
    els.body.classList.add("nv-dragging");
    const rect = els.body.getBoundingClientRect();
    const toc = els.toc.hidden || tocIsDrawer() ? 0 : els.toc.getBoundingClientRect().width;
    const move = (ev) => applySplit((rect.right - ev.clientX) / Math.max(1, rect.width - toc));
    const done = () => {
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", done);
      splitter.removeEventListener("pointercancel", done);
      els.body.classList.remove("nv-dragging");
      writeStore(STORE.split, view.split);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", done);
    splitter.addEventListener("pointercancel", done);
  });
  els.splitter.addEventListener("dblclick", () => {
    applySplit(0.5);
    writeStore(STORE.split, null);
  });
  els.splitter.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    applySplit(view.split + (event.key === "ArrowLeft" ? 0.02 : -0.02));
    writeStore(STORE.split, view.split);
  });
}

// ---------- lightbox ----------

const lightbox = { open: false, items: [], index: 0, returnFocus: null };

function openLightboxAt(index) {
  if (!view.images[index]) return;
  openLightbox(
    view.images.map((item) => item.ref),
    index,
    document.activeElement
  );
}

function openLightboxForRef(ref, opener) {
  const index = view.images.findIndex((item) => item.ref.asset === ref.asset);
  if (index >= 0) openLightbox(view.images.map((item) => item.ref), index, opener);
  else if (ASSET_RE.test(String(ref.asset || ""))) openLightbox([ref], 0, opener);
}

function openLightbox(items, index, opener) {
  lightbox.items = items;
  lightbox.index = index;
  lightbox.returnFocus = opener instanceof HTMLElement ? opener : null;
  lightbox.open = true;
  els.lightbox.hidden = false;
  setLightboxMode("fit");
  showLightboxImage();
  els.lbStage.focus({ preventScroll: true });
}

function setLightboxMode(mode) {
  els.lightbox.dataset.mode = mode;
  els.lbFit.setAttribute("aria-checked", String(mode === "fit"));
  els.lbActual.setAttribute("aria-checked", String(mode === "actual"));
}

function showLightboxImage() {
  const ref = lightbox.items[lightbox.index];
  if (!ref) return;
  const img = document.createElement("img");
  img.className = "nv-lb-img";
  img.alt = cleanText(ref.alt, 200);
  img.decoding = "async";
  img.referrerPolicy = "no-referrer";
  img.draggable = false;
  const w = num(ref.w);
  const hgt = num(ref.h);
  if (w && hgt) {
    img.width = w;
    img.height = hgt;
  }
  img.addEventListener(
    "error",
    () => {
      if (img.isConnected) els.lbStage.replaceChildren(h("div", "nv-lb-error", "图片无法显示（格式不支持或文件损坏）"));
    },
    { once: true }
  );
  img.src = assetUrl(ref.asset);
  els.lbStage.replaceChildren(img);
  els.lbStage.scrollTo(0, 0);
  const total = lightbox.items.length;
  els.lbCount.textContent = total > 1 ? `${lightbox.index + 1} / ${total}` : "";
  els.lbName.textContent = img.alt;
  els.lbName.title = img.alt;
  els.lbPrev.hidden = total <= 1;
  els.lbNext.hidden = total <= 1;
  els.lbPrev.disabled = lightbox.index <= 0;
  els.lbNext.disabled = lightbox.index >= total - 1;
}

function stepLightbox(direction) {
  const next = lightbox.index + direction;
  if (next < 0 || next >= lightbox.items.length) return;
  lightbox.index = next;
  showLightboxImage();
}

function closeLightbox() {
  lightbox.open = false;
  els.lightbox.hidden = true;
  els.lbStage.replaceChildren();
  const target = lightbox.returnFocus;
  lightbox.returnFocus = null;
  if (target && target.isConnected) target.focus({ preventScroll: true });
  else focusArticle();
}

// ---------- code view ----------

const codeView = { open: false, seq: 0, text: "", returnFocus: null };

function setCodeMessage(text) {
  els.codeMsg.textContent = text;
  els.codeMsg.hidden = !text;
}

async function openCode(ref, opener) {
  const seq = ++codeView.seq;
  codeView.open = true;
  codeView.text = "";
  codeView.returnFocus = opener instanceof HTMLElement ? opener : null;
  els.code.hidden = false;
  // The note's own label ("pkg/model/net.py") reads better than the stored
  // file name ("pkg__model__net.py"), which stays in the tooltip.
  const fileName = cleanText(ref.name, 200) || "文件";
  const label = opener instanceof HTMLElement ? cleanText(opener.textContent, 200) : "";
  els.codeName.textContent = label || fileName;
  els.codeName.title = fileName;
  els.codeSize.textContent = num(ref.bytes) ? formatBytes(ref.bytes) : "";
  els.codeBanner.hidden = true;
  els.codeLines.replaceChildren();
  els.codeCopy.disabled = true;
  setCodeMessage("正在读取…");
  els.codeBody.focus({ preventScroll: true });
  if (!ASSET_RE.test(String(ref.asset || ""))) {
    setCodeMessage("无法读取文件");
    return;
  }
  let response;
  try {
    response = await fetch(assetUrl(ref.asset), { cache: "no-store", credentials: "same-origin" });
  } catch {
    if (seq === codeView.seq) setCodeMessage("无法读取文件");
    return;
  }
  if (seq !== codeView.seq || !codeView.open) return;
  if (!response.ok) {
    setCodeMessage(
      response.status === 415
        ? "文件为二进制或编码不是 UTF-8，请在 Obsidian 中查看"
        : response.status === 404
          ? "找不到这个文件：它可能已被移动或删除"
          : `无法读取文件（HTTP ${response.status}）`
    );
    return;
  }
  let text;
  try {
    text = await response.text();
  } catch {
    if (seq === codeView.seq) setCodeMessage("无法读取文件");
    return;
  }
  if (seq !== codeView.seq || !codeView.open) return;
  codeView.text = text;
  els.codeBanner.hidden = !(response.headers.get("x-paperreader-truncated") === "1" || ref.trunc === true);
  renderCodeLines(text);
  setCodeMessage(text ? "" : "（空文件）");
  els.codeCopy.disabled = !text;
}

function renderCodeLines(text) {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const fragment = document.createDocumentFragment();
  for (const line of lines) fragment.append(h("div", "nv-cl", line));
  els.codeLines.style.setProperty("--nv-gutter", `${String(lines.length).length + 2}ch`);
  els.codeLines.replaceChildren(fragment);
}

function closeCode() {
  codeView.open = false;
  codeView.seq += 1;
  codeView.text = "";
  els.code.hidden = true;
  els.codeLines.replaceChildren();
  const target = codeView.returnFocus;
  codeView.returnFocus = null;
  if (target && target.isConnected) target.focus({ preventScroll: true });
  else focusArticle();
}

// ---------- find (CSS Custom Highlight API: the DOM is never changed) ----------

const finder = { open: false, query: "", ranges: [], index: -1, timer: 0 };
const HIGHLIGHT_ALL = "nv-find";
const HIGHLIGHT_CURRENT = "nv-find-current";
const highlights = typeof Highlight === "function" && typeof CSS !== "undefined" && CSS.highlights ? CSS.highlights : null;
const FIND_BLOCKS = "p, li, td, th, h1, h2, h3, h4, h5, h6, pre, summary, dt, dd, blockquote, div, section";

function lowerSameLength(text) {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return Array.from(text, (ch) => {
    const low = ch.toLowerCase();
    return low.length === ch.length ? low : ch;
  }).join("");
}

function searchRanges(query) {
  const nodes = [];
  const starts = [];
  let flat = "";
  let lastBlock = null;
  const walker = document.createTreeWalker(els.article, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(".katex-mathml, .mermaid-block, [hidden]")) return NodeFilter.FILTER_REJECT;
      return node.data ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const block = node.parentElement.closest(FIND_BLOCKS);
    if (lastBlock && block !== lastBlock) flat += "\n"; // never match across blocks
    lastBlock = block;
    starts.push(flat.length);
    nodes.push(node);
    flat += node.data;
  }
  const needle = lowerSameLength(query);
  if (!needle || !nodes.length) return [];
  const hay = lowerSameLength(flat);
  const locate = (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { node: nodes[lo], offset: offset - starts[lo] };
  };
  const ranges = [];
  for (let at = hay.indexOf(needle); at >= 0 && ranges.length < FIND_MAX; at = hay.indexOf(needle, at + needle.length)) {
    const start = locate(at);
    const end = locate(at + needle.length - 1);
    const range = document.createRange();
    range.setStart(start.node, Math.min(start.offset, start.node.data.length));
    range.setEnd(end.node, Math.min(end.offset + 1, end.node.data.length));
    ranges.push(range);
  }
  return ranges;
}

function openFind() {
  finder.open = true;
  els.find.hidden = false;
  els.findBtn.setAttribute("aria-pressed", "true");
  els.findInput.focus();
  els.findInput.select();
  if (els.findInput.value) runFind();
}

function closeFind() {
  finder.open = false;
  clearTimeout(finder.timer);
  els.find.hidden = true;
  els.findBtn.setAttribute("aria-pressed", "false");
  if (highlights) {
    highlights.delete(HIGHLIGHT_ALL);
    highlights.delete(HIGHLIGHT_CURRENT);
  }
  finder.ranges = [];
  finder.index = -1;
  focusArticle();
}

function firstRangeBelowTop() {
  const top = els.scroller.getBoundingClientRect().top;
  for (let i = 0; i < finder.ranges.length; i++) {
    const rect = finder.ranges[i].getBoundingClientRect();
    if ((rect.width || rect.height) && rect.top >= top) return i;
  }
  return 0;
}

function runFind() {
  clearTimeout(finder.timer);
  finder.timer = 0;
  finder.query = els.findInput.value;
  finder.ranges = finder.query ? searchRanges(finder.query) : [];
  finder.index = finder.ranges.length ? firstRangeBelowTop() : -1;
  paintFind(true);
}

function paintFind(reveal) {
  const total = finder.ranges.length;
  els.findCount.textContent = !finder.query ? "" : total ? `${finder.index + 1} / ${total}` : "无结果";
  els.findCount.classList.toggle("nv-find-none", !!finder.query && !total);
  els.findPrev.disabled = total < 1;
  els.findNext.disabled = total < 1;
  if (highlights) {
    if (total) highlights.set(HIGHLIGHT_ALL, new Highlight(...finder.ranges));
    else highlights.delete(HIGHLIGHT_ALL);
    if (finder.index >= 0) highlights.set(HIGHLIGHT_CURRENT, new Highlight(finder.ranges[finder.index]));
    else highlights.delete(HIGHLIGHT_CURRENT);
  }
  if (reveal && finder.index >= 0) revealRange(finder.ranges[finder.index]);
}

function stepFind(direction) {
  if (finder.timer || finder.query !== els.findInput.value) runFind();
  const total = finder.ranges.length;
  if (!total) return;
  finder.index = (finder.index + direction + total) % total;
  paintFind(true);
}

function revealRange(range) {
  const holder = range.startContainer.parentElement;
  if (holder) openAncestors(holder);
  let rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    if (holder) holder.scrollIntoView({ block: "center" });
    return;
  }
  const box = els.scroller.getBoundingClientRect();
  if (rect.top < box.top + 56 || rect.bottom > box.bottom - 24) {
    els.scroller.scrollTop += rect.top - box.top - els.scroller.clientHeight / 2 + rect.height / 2;
    rect = range.getBoundingClientRect();
  }
  const side = holder && holder.closest(".nv-table-scroll, pre, .math-display");
  if (side && side.scrollWidth > side.clientWidth) {
    const area = side.getBoundingClientRect();
    if (rect.left < area.left || rect.right > area.right) side.scrollLeft += rect.left - area.left - area.width / 2;
  }
}

// ---------- refresh on focus (§3.2.10 step 8) ----------

function hasSelection() {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed && !!selection.anchorNode && els.article.contains(selection.anchorNode);
}

function requestCheck() {
  if (!view.ready || view.failed || document.visibilityState !== "visible") return;
  const wait = view.lastCheckAt + CHECK_INTERVAL_MS - Date.now();
  if (wait > 0) {
    // Throttled: run once at the end of the window, so a 已读 toggle made
    // right after the last check is still picked up.
    if (!view.checkTimer) {
      view.checkTimer = setTimeout(() => {
        view.checkTimer = 0;
        requestCheck();
      }, wait);
    }
    return;
  }
  checkForUpdate();
}

async function checkForUpdate() {
  if (view.checking) return;
  view.checking = true;
  view.lastCheckAt = Date.now();
  try {
    const loaded = await fetchNoteJson();
    if (!loaded.ok) return; // keep what is on screen
    const json = loaded.json;
    applyPaper(json.paper);
    view.note.canToggleRead = json.canToggleRead;
    if (json.mtimeMs === view.note.mtimeMs && json.text === view.note.text) {
      if (readFlag(json.read) !== view.read) {
        view.read = readFlag(json.read);
        renderReadStatus();
      }
      return;
    }
    if (noteChange(view.note.text, json.text) !== "content") {
      // Only the 已读 box flipped (or nothing visible changed): no reload, no banner.
      view.note.text = json.text;
      view.note.mtimeMs = json.mtimeMs;
      view.note.read = json.read;
      view.read = readFlag(json.read);
      renderReadStatus();
      return;
    }
    if (finder.open || hasSelection()) {
      els.bannerUpdated.hidden = false;
      return;
    }
    reloadKeepingPosition();
  } finally {
    view.checking = false;
    view.lastCheckAt = Date.now();
  }
}

function reloadKeepingPosition() {
  savePosition();
  window.location.reload();
}

// ---------- events ----------

function activateRef(ref, link, event) {
  switch (ref.kind) {
    case "ext":
      return; // a real link: the browser opens it (window.open -> main -> web tab)
    case "note":
      if (ref.token === token) {
        event.preventDefault();
        scrollToSub(String(ref.sub || ""), true);
      } else if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        event.preventDefault(); // modified clicks also stay in this tab
        if (link.href) window.location.assign(link.href);
      }
      return; // plain click: same-tab navigation through the href
    case "heading":
      event.preventDefault();
      scrollToSub(String(ref.sub || ""), true);
      return;
    case "pdf":
      event.preventDefault();
      openPdfRef(ref);
      return;
    case "text":
      event.preventDefault();
      openCode(ref, link);
      return;
    case "img":
      event.preventDefault();
      openLightboxForRef(ref, link);
      return;
    default:
      event.preventDefault();
  }
}

function onArticleClick(event) {
  if (event.defaultPrevented || event.button !== 0) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target || !view.model) return;
  const big = target.closest(".nv-img-big");
  if (big && els.article.contains(big)) {
    event.preventDefault();
    loadBigImage(big);
    return;
  }
  const img = target.closest("img.nv-img");
  if (img && !target.closest("a") && img.dataset.broken !== "1") {
    event.preventDefault();
    openLightboxAt(Number(img.dataset.index));
    return;
  }
  const link = target.closest("a[data-ref]");
  if (!link || !els.article.contains(link) || link.classList.contains("nv-dead")) return;
  const ref = view.model.refs.get(link.getAttribute("data-ref"));
  if (ref) activateRef(ref, link, event);
}

function onArticleKeydown(event) {
  if (event.key !== "Enter" && event.key !== " ") return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target || !els.article.contains(target)) return;
  if (target.matches("img.nv-img")) {
    event.preventDefault();
    openLightboxAt(Number(target.dataset.index));
    return;
  }
  if (!target.matches("a[data-ref][role=link]")) return;
  if (event.key === "Enter" && target.hasAttribute("href")) return; // native activation
  event.preventDefault();
  target.click();
}

function closeTopLayer() {
  if (lightbox.open) {
    closeLightbox();
    return true;
  }
  if (codeView.open) {
    closeCode();
    return true;
  }
  if (finder.open) {
    closeFind();
    return true;
  }
  if (view.paneState.visible) {
    view.pane.hide();
    focusArticle();
    return true;
  }
  if (!els.toc.hidden && tocIsDrawer()) {
    setToc(false, false);
    return true;
  }
  return false;
}

function onKeydown(event) {
  if (event.isComposing) return;
  const key = event.key;
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && !event.shiftKey && (key === "f" || key === "F")) {
    event.preventDefault();
    if ((view.ready || view.plain) && !lightbox.open && !codeView.open) openFind();
    return;
  }
  if (mod && !event.altKey) {
    const action = zoomKeyAction(event);
    if (action) {
      if (view.paneState.visible && els.pdf.contains(event.target)) return; // the pane zooms its PDF
      event.preventDefault(); // never zoom the page itself
      if (!lightbox.open && !codeView.open && (view.ready || view.plain)) {
        stepFont(action === "in" ? 1 : action === "out" ? -1 : 0);
      }
      return;
    }
  }
  if (event.altKey && !mod && !event.shiftKey && (key === "ArrowLeft" || key === "ArrowRight")) {
    event.preventDefault();
    if (key === "ArrowLeft") window.history.back();
    else window.history.forward();
    return;
  }
  if (key === "Escape") {
    if (closeTopLayer()) {
      event.preventDefault();
      event.stopPropagation();
    }
    return;
  }
  if (lightbox.open) {
    if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      stepLightbox(key === "ArrowLeft" ? -1 : 1);
    }
    return;
  }
  if (codeView.open || mod || event.altKey || isTyping(event.target)) return;
  if (!view.ready && !view.plain) return;
  const letter = key.length === 1 ? key.toLowerCase() : "";
  if (letter === "t") {
    event.preventDefault();
    setToc(els.toc.hidden, true);
  } else if (letter === "o") {
    event.preventDefault();
    togglePane("orig");
  } else if (letter === "z") {
    event.preventDefault();
    togglePane("zh");
  }
}

function onWheel(event) {
  if (!(event.ctrlKey || event.metaKey)) return;
  if (view.paneState.visible && els.pdf.contains(event.target)) return; // the pane zooms its PDF
  event.preventDefault(); // never zoom the page itself
  if (!els.scroller.contains(event.target) || lightbox.open || codeView.open) return;
  if (event.timeStamp - view.wheelAt > 400) view.wheelAccum = 0;
  view.wheelAt = event.timeStamp;
  const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
  view.wheelAccum += event.deltaY * unit;
  if (Math.abs(view.wheelAccum) >= WHEEL_STEP_PX) {
    const direction = view.wheelAccum < 0 ? 1 : -1;
    view.wheelAccum = 0;
    stepFont(direction);
  }
}

function wireChrome() {
  window.addEventListener("keydown", onKeydown, true);
  window.addEventListener("wheel", onWheel, { capture: true, passive: false });
  window.addEventListener("mouseup", (event) => {
    if (event.button === 3) {
      event.preventDefault();
      window.history.back();
    } else if (event.button === 4) {
      event.preventDefault();
      window.history.forward();
    }
  });

  els.tocBtn.addEventListener("click", () => setToc(els.toc.hidden, true));
  els.tocTop.addEventListener("click", () => {
    els.scroller.scrollTo({ top: 0, behavior: "smooth" });
    if (tocIsDrawer()) setToc(false, false);
  });
  els.origBtn.addEventListener("click", () => togglePane("orig"));
  els.zhBtn.addEventListener("click", () => togglePane("zh"));
  els.fontDec.addEventListener("click", () => stepFont(-1));
  els.fontInc.addEventListener("click", () => stepFont(1));
  els.findBtn.addEventListener("click", () => {
    if (finder.open) closeFind();
    else if (view.ready || view.plain) openFind();
  });

  els.findInput.addEventListener("input", () => {
    clearTimeout(finder.timer);
    finder.timer = setTimeout(runFind, 150);
  });
  els.findInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    stepFind(event.shiftKey ? -1 : 1);
  });
  els.findPrev.addEventListener("click", () => stepFind(-1));
  els.findNext.addEventListener("click", () => stepFind(1));
  els.findClose.addEventListener("click", () => closeFind());

  els.toastAction.addEventListener("click", () => {
    const action = view.toastAction;
    hideToast();
    if (action) action();
  });
  els.bannerUpdated.addEventListener("click", () => reloadKeepingPosition());
  els.bannerUnsupportedClose.addEventListener("click", () => {
    els.bannerUnsupported.hidden = true;
  });

  els.article.addEventListener("click", onArticleClick);
  els.article.addEventListener("keydown", onArticleKeydown);
  els.article.addEventListener("auxclick", (event) => {
    // Middle-click on an in-app link would try a new window, which the app refuses.
    const link = event.target instanceof Element ? event.target.closest("a[data-ref]") : null;
    if (event.button === 1 && link && !link.classList.contains("ext")) event.preventDefault();
  });
  els.scroller.addEventListener(
    "scroll",
    () => {
      if (!view.scrollFrame) {
        view.scrollFrame = requestAnimationFrame(() => {
          view.scrollFrame = 0;
          updateSpy();
        });
      }
      schedulePositionSave();
    },
    { passive: true }
  );

  els.lbClose.addEventListener("click", () => closeLightbox());
  els.lbPrev.addEventListener("click", () => stepLightbox(-1));
  els.lbNext.addEventListener("click", () => stepLightbox(1));
  els.lbFit.addEventListener("click", () => setLightboxMode("fit"));
  els.lbActual.addEventListener("click", () => setLightboxMode("actual"));
  els.lbStage.addEventListener("click", (event) => {
    if (event.target === els.lbStage) closeLightbox();
  });

  els.codeClose.addEventListener("click", () => closeCode());
  els.codeCopy.addEventListener("click", () => {
    if (codeView.text) copyText(codeView.text, els.codeCopy, "复制");
  });
  els.codeWrap.addEventListener("click", () => {
    const on = !els.code.classList.contains("nv-wrap");
    els.code.classList.toggle("nv-wrap", on);
    els.codeWrap.setAttribute("aria-pressed", String(on));
  });
  els.code.addEventListener("click", (event) => {
    if (event.target === els.code) closeCode();
  });

  window.addEventListener("focus", requestCheck);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) requestCheck();
  });
  window.addEventListener("pagehide", () => savePosition());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") requestCheck();
    else savePosition();
  });
  window.addEventListener("resize", () => updateSpy());

  wireSplitter();
}

// ---------- boot ----------

function initPreferences() {
  applyFontScale(readStore(STORE.fontScale) || 1, false);
  applySplit(readStore(STORE.split) || 0.5);
  const toc = readStore(STORE.toc);
  setToc(toc === "1" ? true : toc === "0" ? false : window.innerWidth >= TOC_DEFAULT_PX, false);
}

async function main() {
  installDiagnostics();
  try {
    window.history.scrollRestoration = "manual";
  } catch {
    /* not supported */
  }
  wireChrome();
  view.pane = createPdfPane({ root: els.pdf, onState: onPaneState });
  if (!TOKEN_RE.test(token)) {
    failWith(CARDS.EXPIRED);
    return;
  }
  const renderer = import("./note-render.mjs");
  renderer.catch(() => {}); // handled below
  const loaded = await fetchNoteJson();
  if (!loaded.ok) {
    failWith(errorCard(loaded.status, loaded.code));
    return;
  }
  const json = loaded.json;
  applyNote(json);
  initPreferences();
  // Laid out but invisible until the position is restored (no visible jump).
  els.body.classList.add("nv-pending");
  els.body.hidden = false;

  let model;
  try {
    const mod = await renderer;
    if (!purifyNote || !purifySvg) throw new Error("DOMPurify unavailable");
    if (!window.PRNoteLinks) throw new Error("note-links.js unavailable");
    // token: links back to this note come out as heading refs (note-render.mjs option).
    model = mod.renderNote(json.text, linkMap(json.links), { noteLinks: window.PRNoteLinks, token });
    if (!model || typeof model.html !== "string" || !(model.refs instanceof Map) || !(model.tex instanceof Map)) {
      throw new Error("renderNote returned no model");
    }
    if (typeof mod.preprocessTex === "function") texPrep = mod.preprocessTex;
    insertSanitized(model.html);
  } catch (error) {
    console.error("[note-viewer] render failed:", error);
    showPlainText(json.text);
    return;
  }
  view.model = model;
  await decorate(model);
  restorePosition();
  revealBody();
  view.ready = true;
  view.lastCheckAt = Date.now();
  root.dataset.state = "ready";
  focusArticle();
  updateSpy();
  maybeReopenPane();
}

main().catch((error) => {
  console.error("[note-viewer] boot failed:", error);
  if (!view.ready && !view.plain && !view.failed) failWith(errorCard(0, ""));
});
