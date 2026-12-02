// PaperReader — side-by-side translation reader (app://local/translate-viewer.html).
//
// The shell opens this page in a <webview> tab (no preload, contextIsolation,
// no node) as translate-viewer.html?zh=<32 hex token>&orig=<1|0>&id=<arXiv id>
// &title=<title>. The page fetches app://local/translations/<token>/zh.pdf (and
// original.pdf when orig=1) itself and hands the bytes to one pdf.js PDFViewer
// per pane. Layouts: 译文 / 原文 / 对照; 同步滚动 mirrors scroll deltas.
//
// Vendored pdf.js in vendor/pdfjs/ (Apache-2.0, vendor/pdfjs/LICENSE):
//   pdfjs-dist 6.5.438 (build 0a4153349) from `npm pack pdfjs-dist@6.5.438`
//   (tarball shasum e7f8986ec4ea04057b5d9d2f0e5b63ea94d2303f), copied unmodified:
//     pdf.min.mjs        <- build/pdf.min.mjs
//     pdf.worker.min.mjs <- build/pdf.worker.min.mjs
//     pdf_viewer.mjs     <- web/pdf_viewer.mjs
//     pdf_viewer.css     <- web/pdf_viewer.css
//     images/*           <- the 32 web/images files pdf_viewer.css references
//     LICENSE            <- LICENSE
//   Not vendored: cmaps/, standard_fonts/, wasm/, iccs/, legacy/, image_decoders/,
//   build/pdf.sandbox.*, build/pdf.renderer.* (optional OffscreenCanvas render
//   worker, unused while GlobalWorkerOptions.rendererSrc is unset), *.map, types/.

const TOKEN_RE = /^[a-f0-9]{32}$/;
const SPLIT_MIN_WIDTH = 1080; // viewport px; narrower windows open in 译文
const JUMP_VIEWPORTS = 1.5; // a bigger single-event Δ is a jump (link, drag): not mirrored
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const WHEEL_STEP_PX = 100; // ctrl+wheel distance per zoom step (one mouse notch)
const MIN_FIT_WIDTH = 120; // never fit a collapsed pane (hidden tab, display:none)
const STORE_SWAP = "paperreader.translateViewer.swap";
const STORE_SYNC = "paperreader.translateViewer.sync";
// The last layout the user picked (译文 or 对照; 原文 is a peek, not a default).
const STORE_LAYOUT = "paperreader.translateViewer.layout";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const els = {
  title: $("tv-title"),
  panes: $("tv-panes"),
  layoutGroup: $("tv-layout"),
  layoutButtons: Array.from(document.querySelectorAll("#tv-layout .tv-seg")),
  swap: $("tv-swap"),
  sync: $("tv-sync"),
  note: $("tv-note"),
  zoomOut: $("tv-zoom-out"),
  zoomIn: $("tv-zoom-in"),
  zoomValue: $("tv-zoom-value"),
  fit: $("tv-fit"),
  error: $("tv-error"),
  errorTitle: $("tv-error-title"),
  errorDetail: $("tv-error-detail"),
  errorHint: $("tv-error-hint"),
};

function paneState(key) {
  return {
    key,
    section: $(`tv-pane-${key}`),
    scroller: $(`tv-scroll-${key}`),
    pageLabel: $(`tv-page-${key}`),
    eventBus: null,
    linkService: null,
    viewer: null,
    task: null,
    doc: null,
    ready: false, // page views exist ("pagesinit")
    lastTop: 0, // scrollTop last seen by onPaneScroll
    location: null, // latest pdf.js view location ("updateviewarea")
    savedLocation: null, // location when the pane was last hidden
    savedAtTop: false, // ...or it was hidden while at the very top
  };
}

const zh = paneState("zh");
const orig = paneState("orig");
const PANES = [zh, orig];
const peerOf = (pane) => (pane === zh ? orig : zh);

const state = {
  layout: "zh", // "zh" | "orig" | "split"
  origAvailable: false,
  swap: false,
  sync: true,
  zoom: { fit: true, scale: 1 },
  failed: false,
};

const params = new URLSearchParams(window.location.search);
const token = params.get("zh") || "";
const wantOriginal = params.get("orig") === "1";
const arxivId = cleanText(params.get("id"), 64);
const paperTitle = cleanText(params.get("title"), 300);

function cleanText(value, max) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function readFlag(key, fallback) {
  try {
    const value = window.localStorage.getItem(key);
    return value === "1" ? true : value === "0" ? false : fallback;
  } catch {
    return fallback;
  }
}

function readLayoutChoice() {
  try {
    const value = window.localStorage.getItem(STORE_LAYOUT);
    return value === "zh" || value === "split" ? value : "";
  } catch {
    return "";
  }
}

// Explicit user choices only (buttons, arrow keys), never the automatic default.
function chooseLayout(next) {
  setLayout(next);
  if (state.layout === "zh" || state.layout === "split") {
    try {
      window.localStorage.setItem(STORE_LAYOUT, state.layout);
    } catch {
      /* storage unavailable: keep the in-memory choice */
    }
  }
}

function writeFlag(key, value) {
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    /* storage unavailable: keep the in-memory choice */
  }
}

// ---------- view state ----------

const isShown = (pane, layout = state.layout) => layout === "split" || layout === pane.key;
const shownReadyPanes = () => PANES.filter((pane) => pane.ready && isShown(pane));
const referencePane = () => shownReadyPanes()[0] || null;

function rebaseline() {
  for (const pane of PANES) pane.lastTop = pane.scroller.scrollTop;
}

// Run a programmatic re-layout (zoom, fit, layout switch, restore). Afterwards
// every pane's baseline equals its new scrollTop, so the scroll events those
// changes queue compute Δ = 0 and are never mirrored to the other pane.
function rebaselineAfter(fn) {
  try {
    fn();
  } finally {
    rebaseline();
  }
}

function applyZoom(pane) {
  if (!pane.ready || pane.scroller.clientWidth < MIN_FIT_WIDTH) return;
  const atTop = pane.scroller.scrollTop < 1;
  if (state.zoom.fit) pane.viewer.currentScaleValue = "page-width";
  else pane.viewer.currentScale = state.zoom.scale;
  // pdf.js re-anchors on its page location, which snaps page 1's edge to the
  // top (first fit) or turns the unscaled top padding into a few px of drift.
  // A pane that was at the very top stays exactly there.
  if (atTop) pane.scroller.scrollTop = 0;
}

function restoreLocation(pane, location) {
  if (!location || !Number.isInteger(location.pageNumber)) return;
  pane.viewer.scrollPageIntoView({
    pageNumber: location.pageNumber,
    destArray: [null, { name: "XYZ" }, location.left, location.top, null],
    allowNegativeOffset: true,
    ignoreDestinationZoom: true,
  });
}

// A pane that has never been on screen has no position of its own; in 对照 with
// 同步滚动 it starts where the peer is (as if it had followed from the top).
function joinPeer(pane) {
  const peer = peerOf(pane);
  if (state.layout === "split" && state.sync && peer.ready && isShown(peer)) {
    pane.scroller.scrollTop = peer.scroller.scrollTop;
  }
}

function setLayout(next) {
  if (!state.origAvailable || !["zh", "orig", "split"].includes(next)) next = "zh";
  const prev = state.layout;
  if (next === prev) {
    syncControls();
    return;
  }
  for (const pane of PANES) {
    if (pane.ready && isShown(pane, prev) && !isShown(pane, next)) {
      pane.savedAtTop = pane.scroller.scrollTop < 1;
      pane.savedLocation = pane.location;
    }
  }
  state.layout = next;
  syncControls();
  rebaselineAfter(() => {
    for (const pane of shownReadyPanes()) {
      applyZoom(pane); // the pane width changed: re-fit (pdf.js keeps its location)
      if (!isShown(pane, prev)) {
        // display:none dropped the scroll offset; put the pane back where it
        // was, or (first appearance) start it where the peer is.
        if (pane.savedAtTop) pane.scroller.scrollTop = 0;
        else if (pane.savedLocation) restoreLocation(pane, pane.savedLocation);
        else joinPeer(pane);
      }
      pane.viewer.update();
    }
  });
  refreshLabels();
}

function setZoom(zoom) {
  state.zoom = zoom;
  rebaselineAfter(() => {
    for (const pane of shownReadyPanes()) applyZoom(pane);
  });
  syncControls();
  refreshLabels();
}

function stepZoom(direction) {
  const ref = referencePane();
  if (!ref) return;
  const current = ref.viewer.currentScale;
  let next =
    direction > 0
      ? ZOOM_STEPS.find((step) => step > current * 1.04)
      : ZOOM_STEPS.findLast((step) => step < current / 1.04);
  if (next === undefined) next = direction > 0 ? ZOOM_STEPS.at(-1) : ZOOM_STEPS[0];
  if (Math.abs(next - current) < 0.001 && !state.zoom.fit) return;
  setZoom({ fit: false, scale: next });
}

// ---------- 同步滚动 ----------

function onPaneScroll(src) {
  const top = src.scroller.scrollTop;
  const delta = top - src.lastTop;
  src.lastTop = top;
  if (!delta || !state.sync || state.layout !== "split" || state.failed) return;
  const dst = peerOf(src);
  if (!src.ready || !dst.ready) return;
  // Link jumps, page jumps and fast scrollbar drags move the source only.
  if (Math.abs(delta) > src.scroller.clientHeight * JUMP_VIEWPORTS) return;
  dst.scroller.scrollTop += delta;
  // Record the (clamped) result now: the scroll event this assignment queues
  // on dst then sees Δ = 0, so the follow never echoes back to src.
  dst.lastTop = dst.scroller.scrollTop;
}

// ---------- DOM sync ----------

function syncControls() {
  els.panes.dataset.layout = state.layout;
  els.panes.dataset.swap = state.swap ? "1" : "0";
  for (const button of els.layoutButtons) {
    const on = button.dataset.layout === state.layout;
    button.setAttribute("aria-checked", String(on));
    button.tabIndex = on ? 0 : -1;
  }
  const split = state.layout === "split";
  els.layoutGroup.hidden = !state.origAvailable;
  els.swap.hidden = !state.origAvailable;
  els.sync.hidden = !state.origAvailable;
  els.swap.disabled = !split;
  els.sync.disabled = !split;
  els.swap.setAttribute("aria-pressed", String(state.swap));
  els.sync.setAttribute("aria-pressed", String(state.sync));
  els.fit.setAttribute("aria-pressed", String(state.zoom.fit));
}

function pageText(pane) {
  if (!pane.ready || !pane.doc) return "";
  return `第 ${pane.viewer.currentPageNumber} / ${pane.doc.numPages} 页`;
}

function refreshLabels() {
  for (const pane of PANES) pane.pageLabel.textContent = pageText(pane);
  const ref = referencePane();
  const scale = ref ? ref.viewer.currentScale : null;
  els.zoomValue.textContent = scale ? `${Math.round(scale * 100)}%` : "—";
  els.zoomOut.disabled = !ref || scale <= ZOOM_STEPS[0] + 0.001;
  els.zoomIn.disabled = !ref || scale >= ZOOM_STEPS.at(-1) - 0.001;
  els.fit.disabled = !ref;
}

function renderTitle() {
  const label = paperTitle || arxivId;
  document.title = label ? `译文 · ${label}` : "译文";
  els.title.textContent = label || "译文";
  els.title.title = [arxivId && `arXiv:${arxivId}`, paperTitle].filter(Boolean).join(" · ");
}

function showNoOriginal(reason) {
  els.note.hidden = false;
  els.note.title = reason
    ? `原文 PDF 无法加载：${reason}。当前只显示中文译文。`
    : "这篇译文没有保存原文 PDF，只显示中文译文。";
}

function markNoOriginal(reason) {
  state.origAvailable = false;
  orig.ready = false;
  orig.section.dataset.status = "error";
  if (orig.task) orig.task.destroy().catch(() => {});
  orig.task = null;
  orig.doc = null;
  showNoOriginal(reason);
  setLayout("zh");
  syncControls();
  refreshLabels();
}

function fail(title, detail, hint) {
  if (state.failed) return;
  state.failed = true;
  root.dataset.state = "error";
  els.errorTitle.textContent = title;
  els.errorDetail.textContent = detail || "";
  els.errorHint.textContent = hint || "";
  els.error.hidden = false;
  for (const pane of PANES) {
    pane.ready = false;
    if (pane.task) pane.task.destroy().catch(() => {});
    pane.task = null;
    pane.doc = null;
  }
}

function describeError(error) {
  if (error && Number.isInteger(error.status)) {
    return error.status === 404 ? "文件不存在（HTTP 404）" : `读取失败（HTTP ${error.status}）`;
  }
  switch (error && error.name) {
    case "InvalidPDFException":
      return "文件不是有效的 PDF";
    case "PasswordException":
      return "PDF 已加密，无法打开";
    case "MissingPDFException":
    case "ResponseException":
      return "文件不存在";
    default:
      break;
  }
  const message = error && error.message ? String(error.message) : String(error || "");
  return (message || "未知错误").slice(0, 200);
}

// ---------- input ----------

function zoomKeyAction(event) {
  switch (event.code) {
    case "NumpadAdd":
      return "in";
    case "NumpadSubtract":
      return "out";
    case "Numpad0":
      return "fit";
    default:
      break;
  }
  switch (event.key) {
    case "+":
    case "=":
      return "in";
    case "-":
    case "_":
      return "out";
    case "0":
      return "fit";
    default:
      break;
  }
  // Layout-independent fallback for the physical keys the app menu binds.
  if (event.code === "Equal") return "in";
  if (event.code === "Minus") return "out";
  if (event.code === "Digit0") return "fit";
  return null;
}

let wheelAccum = 0;
let wheelAt = -Infinity;

function wireUi() {
  for (const button of els.layoutButtons) {
    button.addEventListener("click", () => chooseLayout(button.dataset.layout));
  }
  els.layoutGroup.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const order = els.layoutButtons.map((button) => button.dataset.layout);
    const index = order.indexOf(state.layout) + (event.key === "ArrowRight" ? 1 : -1);
    const next = order[(index + order.length) % order.length];
    chooseLayout(next);
    const button = els.layoutButtons.find((candidate) => candidate.dataset.layout === state.layout);
    if (button) button.focus();
  });
  els.swap.addEventListener("click", () => {
    state.swap = !state.swap;
    writeFlag(STORE_SWAP, state.swap);
    syncControls();
  });
  els.sync.addEventListener("click", () => {
    state.sync = !state.sync;
    writeFlag(STORE_SYNC, state.sync);
    rebaseline();
    syncControls();
  });
  els.zoomIn.addEventListener("click", () => stepZoom(1));
  els.zoomOut.addEventListener("click", () => stepZoom(-1));
  els.fit.addEventListener("click", () => setZoom({ fit: true, scale: state.zoom.scale }));

  for (const pane of PANES) {
    pane.scroller.addEventListener("scroll", () => onPaneScroll(pane), { passive: true });
  }

  // Ctrl/Cmd +/−/0 zoom the PDFs, never the webview: handled (and prevented)
  // before the default menu accelerators can see them.
  window.addEventListener(
    "keydown",
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const action = zoomKeyAction(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (state.failed) return;
      if (action === "in") stepZoom(1);
      else if (action === "out") stepZoom(-1);
      else setZoom({ fit: true, scale: state.zoom.scale });
    },
    true
  );

  // Ctrl+wheel / trackpad pinch: step the PDF zoom instead of page zoom.
  window.addEventListener(
    "wheel",
    (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      if (state.failed) return;
      if (event.timeStamp - wheelAt > 400) wheelAccum = 0;
      wheelAt = event.timeStamp;
      const unit = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      wheelAccum += event.deltaY * unit;
      for (let steps = 0; Math.abs(wheelAccum) >= WHEEL_STEP_PX && steps < 3; steps++) {
        const direction = wheelAccum < 0 ? 1 : -1;
        wheelAccum += direction * WHEEL_STEP_PX;
        stepZoom(direction);
      }
      if (Math.abs(wheelAccum) >= WHEEL_STEP_PX) wheelAccum = 0;
    },
    { capture: true, passive: false }
  );

  // Viewport width changes (window resize, the shell resizing the webview):
  // re-fit in 适合宽度 mode and swallow the scroll offsets layout moved. This
  // runs in the resize event, before the frame's layout and ResizeObserver
  // pass, so pdf.js's observer sees one final size; re-fitting inside a
  // ResizeObserver callback would toggle a transient horizontal scrollbar and
  // raise "ResizeObserver loop completed with undelivered notifications".
  // Layout switches re-fit synchronously in setLayout().
  window.addEventListener("resize", () => {
    rebaselineAfter(() => {
      if (state.zoom.fit) for (const pane of shownReadyPanes()) applyZoom(pane);
    });
    refreshLabels();
  });
}

// ---------- pdf.js ----------

async function loadPdfjs() {
  // Dynamic imports keep this module running (and able to show an error) if
  // a vendored file is missing; pdf_viewer.mjs reads globalThis.pdfjsLib, so
  // pdf.min.mjs must be evaluated first.
  const lib = await import("./vendor/pdfjs/pdf.min.mjs");
  const viewer = await import("./vendor/pdfjs/pdf_viewer.mjs");
  lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  return { lib, viewer };
}

async function fetchPdf(url) {
  let response;
  try {
    response = await fetch(url, { cache: "no-store", credentials: "same-origin" });
  } catch {
    throw new Error("无法读取文件"); // network-level failure (no HTTP status)
  }
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  const buffer = await response.arrayBuffer();
  if (!buffer.byteLength) throw new Error("文件为空");
  return new Uint8Array(buffer);
}

function createViewer(pane, { lib, viewer: pdfjsViewer }) {
  const eventBus = new pdfjsViewer.EventBus();
  const linkService = new pdfjsViewer.PDFLinkService({
    eventBus,
    externalLinkTarget: pdfjsViewer.LinkTarget.BLANK, // the host turns window.open into an app tab
    externalLinkRel: "noopener noreferrer nofollow",
    ignoreDestinationZoom: true, // links never change one pane's zoom
  });
  const viewer = new pdfjsViewer.PDFViewer({
    container: pane.scroller,
    viewer: pane.scroller.firstElementChild,
    eventBus,
    linkService,
    annotationMode: lib.AnnotationMode.ENABLE,
    annotationEditorMode: lib.AnnotationEditorType.DISABLE,
    enablePermissions: false,
  });
  linkService.setViewer(viewer);
  Object.assign(pane, { eventBus, linkService, viewer });

  eventBus.on("pagesinit", () => {
    if (state.failed) return;
    pane.ready = true;
    pane.section.dataset.status = "ready";
    if (pane === zh) root.dataset.state = "ready";
    rebaselineAfter(() => {
      if (isShown(pane)) {
        applyZoom(pane);
        joinPeer(pane);
      }
    });
    refreshLabels();
  });
  eventBus.on("pagechanging", () => {
    pane.pageLabel.textContent = pageText(pane);
  });
  eventBus.on("scalechanging", () => refreshLabels());
  eventBus.on("updateviewarea", ({ location }) => {
    pane.location = location;
  });
  eventBus.on("pagerendered", () => {
    pane.section.dataset.rendered = "1";
  });
}

async function openPane(pane, bytes, lib) {
  const data = await bytes;
  if (state.failed) return;
  const task = lib.getDocument({
    data,
    isEvalSupported: false, // pdf.js 6 has no eval paths left; kept as an explicit guard
    enableXfa: false,
  });
  pane.task = task;
  const doc = await task.promise;
  if (state.failed || pane.task !== task) {
    task.destroy().catch(() => {});
    return;
  }
  pane.doc = doc;
  pane.linkService.setDocument(doc, null);
  pane.viewer.setDocument(doc);
}

async function main() {
  renderTitle();
  if (!TOKEN_RE.test(token)) {
    fail(
      "无法打开译文",
      "链接中没有有效的译文标识。",
      "请回到论文卡片，重新点击「译文」打开。"
    );
    return;
  }

  state.swap = readFlag(STORE_SWAP, false);
  state.sync = readFlag(STORE_SYNC, true);
  state.origAvailable = wantOriginal;
  if (!wantOriginal) showNoOriginal("");
  syncControls();
  // The user's last choice wins; otherwise side by side when the window is wide enough.
  const remembered = readLayoutChoice();
  setLayout(wantOriginal ? remembered || (window.innerWidth > SPLIT_MIN_WIDTH ? "split" : "zh") : "zh");
  refreshLabels();
  wireUi();
  zh.scroller.focus({ preventScroll: true });

  const base = `translations/${token}/`;
  const zhBytes = fetchPdf(`${base}zh.pdf`);
  const origBytes = wantOriginal ? fetchPdf(`${base}original.pdf`) : null;
  zhBytes.catch(() => {});
  if (origBytes) origBytes.catch(() => {});

  let pdfjs;
  try {
    pdfjs = await loadPdfjs();
  } catch (error) {
    fail("阅读器组件加载失败", describeError(error), "请关闭此标签页后重新打开译文。");
    return;
  }

  createViewer(zh, pdfjs);
  if (wantOriginal) createViewer(orig, pdfjs);

  openPane(zh, zhBytes, pdfjs.lib).catch((error) => {
    fail(
      "无法打开译文 PDF",
      describeError(error),
      "译文文件可能已被删除或损坏，请在论文卡片上重新点击「翻译」生成。"
    );
  });
  if (origBytes) {
    openPane(orig, origBytes, pdfjs.lib).catch((error) => {
      if (!state.failed) markNoOriginal(describeError(error));
    });
  }
}

main();
