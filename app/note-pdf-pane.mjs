// PaperReader — PDF side pane of the in-app note reader (note-viewer.html).
//
// Derived from translate-viewer.js; extract a shared module in phase 2.
// (pdf.js loading, viewer construction, zoom steps, fit-to-width handling and
// the error wording are the translation reader's; that file is unchanged.)
//
//   createPdfPane({ root, onState }) -> { show(source, { page }), hide(), visible() }
//   zoomKeyAction(keyboardEvent) -> "in" | "out" | "fit" | null
//
// `root` is the pane element of note-viewer.html; its controls are found by
// their data-pdf / data-pdf-source attributes. `source` is "orig", "zh" or
// { asset, name }, read from notes/<token>/paper.pdf, zh.pdf or a/<asset> for
// the token in the page URL. At most two documents stay loaded, so switching
// between 原文 and 译文 keeps both scroll positions.
//
// onState receives { visible, source, status, page, pages, message } with
// status "idle" | "loading" | "ready" | "error" after every change.
//
// Vendored pdf.js: see the header of translate-viewer.js and
// vendor/VENDOR-MANIFEST.json.

const TOKEN_RE = /^[a-f0-9]{32}$/;
const ASSET_RE = /^[a-f0-9]{16}$/;
const MAX_DOCUMENTS = 2;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];
const WHEEL_STEP_PX = 100; // ctrl+wheel distance per zoom step (one mouse notch)
const MIN_FIT_WIDTH = 120; // never fit a collapsed pane (hidden tab, display:none)

let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    // Dynamic imports keep the reader usable (and able to show an error in the
    // pane) if a vendored file is missing; pdf_viewer.mjs reads
    // globalThis.pdfjsLib, so pdf.min.mjs must be evaluated first.
    pdfjsPromise = (async () => {
      const lib = await import("./vendor/pdfjs/pdf.min.mjs");
      const viewer = await import("./vendor/pdfjs/pdf_viewer.mjs");
      lib.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
      return { lib, viewer };
    })();
    pdfjsPromise.catch(() => {
      pdfjsPromise = null; // a later click may retry
    });
  }
  return pdfjsPromise;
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

function cleanName(value) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

// Ctrl/Cmd + this key -> "in" | "out" | "fit" | null. Shared with note-viewer.js,
// which uses the same keys for the article's font size.
export function zoomKeyAction(event) {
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
  if (event.code === "Equal") return "in";
  if (event.code === "Minus") return "out";
  if (event.code === "Digit0") return "fit";
  return null;
}

export function createPdfPane({ root, onState }) {
  const token = new URLSearchParams(window.location.search).get("n") || "";
  const find = (name) => root.querySelector(`[data-pdf="${name}"]`);
  const els = {
    body: find("body"),
    status: find("status"),
    statusText: find("status-text"),
    spinner: find("spinner"),
    name: find("name"),
    page: find("page"),
    zoomOut: find("zoom-out"),
    zoomIn: find("zoom-in"),
    fit: find("fit"),
    close: find("close"),
    sources: Array.from(root.querySelectorAll("[data-pdf-source]")),
  };

  const slots = new Map(); // key -> slot, at most MAX_DOCUMENTS
  const zoom = { fit: true, scale: 1 };
  let current = null;
  let shown = false;
  let clock = 0;
  let lastWidth = 0;
  let resizeFrame = 0;
  let wheelAccum = 0;
  let wheelAt = -Infinity;

  // ---------- sources ----------

  function describeSource(source) {
    if (!TOKEN_RE.test(token)) return null;
    const base = `notes/${token}/`;
    if (source === "orig") return { key: "orig", url: `${base}paper.pdf`, source: "orig", name: "" };
    if (source === "zh") return { key: "zh", url: `${base}zh.pdf`, source: "zh", name: "" };
    if (source && typeof source === "object" && ASSET_RE.test(String(source.asset || ""))) {
      const name = cleanName(source.name);
      return {
        key: `a:${source.asset}`,
        url: `${base}a/${source.asset}`,
        source: name ? { asset: source.asset, name } : { asset: source.asset },
        name,
      };
    }
    return null;
  }

  function loadingText(slot) {
    if (slot.key === "orig") return "正在加载原文…";
    if (slot.key === "zh") return "正在加载译文…";
    return "正在加载 PDF…";
  }

  // ---------- state ----------

  const isShown = (slot) => shown && slot === current;

  function snapshot() {
    const slot = current;
    const ready = !!slot && slot.status === "ready" && !!slot.doc;
    return {
      visible: shown,
      source: slot ? slot.source : null,
      status: slot ? slot.status : "idle",
      page: ready ? slot.viewer.currentPageNumber : 0,
      pages: ready ? slot.doc.numPages : 0,
      message: slot && slot.status === "error" ? slot.message : "",
    };
  }

  function emit() {
    if (typeof onState !== "function") return;
    try {
      onState(snapshot());
    } catch (error) {
      console.error("[note-pdf-pane] onState failed:", error);
    }
  }

  function syncHeader() {
    const slot = current;
    const ready = !!slot && slot.status === "ready" && !!slot.doc;
    for (const button of els.sources) {
      const on = !!slot && button.dataset.pdfSource === slot.key;
      button.setAttribute("aria-checked", String(on));
      button.tabIndex = on || (!slot && button === els.sources[0]) ? 0 : -1;
    }
    if (els.name) {
      const name = slot && slot.key.startsWith("a:") ? slot.name || "PDF" : "";
      els.name.textContent = name;
      els.name.title = name;
      els.name.hidden = !name;
    }
    if (els.page) els.page.textContent = ready ? `第 ${slot.viewer.currentPageNumber} / ${slot.doc.numPages} 页` : "";
    const scale = ready ? slot.viewer.currentScale : null;
    if (els.zoomOut) els.zoomOut.disabled = !ready || scale <= ZOOM_STEPS[0] + 0.001;
    if (els.zoomIn) els.zoomIn.disabled = !ready || scale >= ZOOM_STEPS.at(-1) - 0.001;
    if (els.fit) {
      els.fit.disabled = !ready;
      els.fit.setAttribute("aria-pressed", String(zoom.fit));
    }
    if (els.status) {
      const busy = !!slot && slot.status === "loading";
      const failed = !!slot && slot.status === "error";
      els.status.hidden = !(busy || failed);
      els.status.dataset.kind = failed ? "error" : "loading";
      if (els.spinner) els.spinner.hidden = !busy;
      if (els.statusText) {
        els.statusText.textContent = failed ? `无法打开 PDF：${slot.message}` : busy ? loadingText(slot) : "";
      }
    }
  }

  // ---------- zoom ----------

  function applyZoom(slot) {
    if (slot.status !== "ready" || slot.scroller.clientWidth < MIN_FIT_WIDTH) return false;
    const atTop = slot.scroller.scrollTop < 1;
    if (zoom.fit) slot.viewer.currentScaleValue = "page-width";
    else slot.viewer.currentScale = zoom.scale;
    // pdf.js re-anchors on its page location, which snaps page 1's edge to the
    // top (first fit) or turns the unscaled top padding into a few px of drift.
    // A pane that was at the very top stays exactly there.
    if (atTop) slot.scroller.scrollTop = 0;
    return true;
  }

  function setZoom(next) {
    zoom.fit = next.fit;
    zoom.scale = next.scale;
    if (current && isShown(current)) applyZoom(current);
    syncHeader();
  }

  function stepZoom(direction) {
    const slot = current;
    if (!slot || slot.status !== "ready" || !isShown(slot)) return;
    const scale = slot.viewer.currentScale;
    let next =
      direction > 0
        ? ZOOM_STEPS.find((step) => step > scale * 1.04)
        : ZOOM_STEPS.findLast((step) => step < scale / 1.04);
    if (next === undefined) next = direction > 0 ? ZOOM_STEPS.at(-1) : ZOOM_STEPS[0];
    if (Math.abs(next - scale) < 0.001 && !zoom.fit) return;
    setZoom({ fit: false, scale: next });
  }

  // ---------- positions ----------

  function goToPage(slot, page) {
    if (slot.status !== "ready" || !slot.doc) return;
    slot.viewer.currentPageNumber = Math.min(Math.max(1, page), slot.doc.numPages);
  }

  function restoreLocation(slot, location) {
    if (!location || !Number.isInteger(location.pageNumber)) return;
    slot.viewer.scrollPageIntoView({
      pageNumber: location.pageNumber,
      destArray: [null, { name: "XYZ" }, location.left, location.top, null],
      allowNegativeOffset: true,
      ignoreDestinationZoom: true,
    });
  }

  // display:none drops the scroll offset: remember where the document was.
  function remember(slot) {
    if (!slot || slot.status !== "ready" || !slot.laidOut) return;
    slot.savedAtTop = slot.scroller.scrollTop < 1;
    slot.savedLocation = slot.location;
  }

  // Bring a ready document on screen: fit it to the pane as it is now, then go
  // to the requested page or back to where it was.
  function present(slot) {
    if (!isShown(slot) || slot.status !== "ready") return;
    if (!applyZoom(slot)) return; // pane has no width yet: the resize pass retries
    const first = !slot.laidOut;
    slot.laidOut = true;
    if (slot.pendingPage) {
      goToPage(slot, slot.pendingPage);
      slot.pendingPage = null;
    } else if (!first) {
      if (slot.savedAtTop) slot.scroller.scrollTop = 0;
      else restoreLocation(slot, slot.savedLocation);
    }
    slot.viewer.update();
  }

  // ---------- documents ----------

  function createSlot(spec) {
    const scroller = document.createElement("div");
    scroller.className = "nv-pdf-scroll";
    scroller.tabIndex = 0;
    scroller.hidden = true;
    const pages = document.createElement("div");
    pages.className = "pdfViewer";
    scroller.append(pages);
    els.body.insertBefore(scroller, els.status || null);
    return {
      key: spec.key,
      url: spec.url,
      source: spec.source,
      name: spec.name,
      scroller,
      eventBus: null,
      linkService: null,
      viewer: null,
      task: null,
      doc: null,
      status: "loading",
      message: "",
      pendingPage: null,
      laidOut: false, // zoom and first position applied while on screen
      location: null, // latest pdf.js view location ("updateviewarea")
      savedLocation: null,
      savedAtTop: true,
      usedAt: 0,
      dead: false,
    };
  }

  function destroySlot(slot) {
    slot.dead = true;
    slots.delete(slot.key);
    if (current === slot) current = null;
    try {
      if (slot.viewer) slot.viewer.setDocument(null);
      if (slot.linkService) slot.linkService.setDocument(null, null);
    } catch {
      /* the viewer is going away anyway */
    }
    if (slot.task) slot.task.destroy().catch(() => {});
    slot.task = null;
    slot.doc = null;
    slot.scroller.remove();
  }

  function evict() {
    while (slots.size > MAX_DOCUMENTS) {
      let oldest = null;
      for (const slot of slots.values()) {
        if (slot === current) continue;
        if (!oldest || slot.usedAt < oldest.usedAt) oldest = slot;
      }
      if (!oldest) return;
      destroySlot(oldest);
    }
  }

  function createViewer(slot, { lib, viewer: pdfjsViewer }) {
    const eventBus = new pdfjsViewer.EventBus();
    const linkService = new pdfjsViewer.PDFLinkService({
      eventBus,
      externalLinkTarget: pdfjsViewer.LinkTarget.BLANK, // the host turns window.open into an app tab
      externalLinkRel: "noopener noreferrer nofollow",
      ignoreDestinationZoom: true, // links never change the pane's zoom
    });
    const viewer = new pdfjsViewer.PDFViewer({
      container: slot.scroller,
      viewer: slot.scroller.firstElementChild,
      eventBus,
      linkService,
      annotationMode: lib.AnnotationMode.ENABLE,
      annotationEditorMode: lib.AnnotationEditorType.DISABLE,
      enablePermissions: false,
    });
    linkService.setViewer(viewer);
    Object.assign(slot, { eventBus, linkService, viewer });

    eventBus.on("pagesinit", () => {
      if (slot.dead) return;
      slot.status = "ready";
      present(slot);
      syncHeader();
      emit();
    });
    eventBus.on("pagechanging", () => {
      if (slot.dead || slot !== current) return;
      syncHeader();
      emit();
    });
    eventBus.on("scalechanging", () => {
      if (!slot.dead && slot === current) syncHeader();
    });
    eventBus.on("updateviewarea", ({ location }) => {
      slot.location = location;
    });
  }

  async function load(slot) {
    try {
      const bytes = fetchPdf(slot.url);
      bytes.catch(() => {});
      const pdfjs = await loadPdfjs();
      const data = await bytes;
      if (slot.dead) return;
      createViewer(slot, pdfjs);
      const task = pdfjs.lib.getDocument({
        data,
        isEvalSupported: false, // pdf.js 6 has no eval paths left; kept as an explicit guard
        enableXfa: false,
      });
      slot.task = task;
      const doc = await task.promise;
      if (slot.dead || slot.task !== task) {
        task.destroy().catch(() => {});
        return;
      }
      slot.doc = doc;
      slot.linkService.setDocument(doc, null);
      slot.viewer.setDocument(doc);
    } catch (error) {
      if (slot.dead) return;
      slot.status = "error";
      slot.message = describeError(error);
      if (slot.task) slot.task.destroy().catch(() => {});
      slot.task = null;
      slot.doc = null;
      syncHeader();
      emit();
    }
  }

  // ---------- public ----------

  function show(source, options) {
    const spec = describeSource(source);
    if (!spec || !els.body) return false;
    const page = options && Number.isInteger(options.page) && options.page > 0 ? options.page : null;

    let slot = slots.get(spec.key);
    if (slot && slot.status === "error") {
      destroySlot(slot); // a second click retries
      slot = null;
    }
    const previous = current;
    if (previous && previous !== slot) {
      if (shown) remember(previous);
      previous.scroller.hidden = true;
    }
    const fresh = !slot;
    if (fresh) {
      slot = createSlot(spec);
      slots.set(spec.key, slot);
    }
    slot.source = spec.source;
    slot.name = spec.name || slot.name;
    slot.usedAt = ++clock;
    if (page) slot.pendingPage = page;

    const wasShown = shown;
    shown = true;
    root.hidden = false;
    current = slot;
    slot.scroller.hidden = false;
    evict();

    if (fresh) load(slot);
    else if (previous !== slot || !wasShown) present(slot);
    else if (slot.pendingPage && slot.status === "ready" && slot.laidOut) {
      goToPage(slot, slot.pendingPage);
      slot.pendingPage = null;
    }
    syncHeader();
    emit();
    return true;
  }

  function hide() {
    if (!shown) return;
    remember(current);
    shown = false;
    root.hidden = true;
    emit();
  }

  function visible() {
    return shown;
  }

  // ---------- wiring ----------

  for (const button of els.sources) {
    button.addEventListener("click", () => {
      if (!button.disabled) show(button.dataset.pdfSource);
    });
  }
  if (els.zoomIn) els.zoomIn.addEventListener("click", () => stepZoom(1));
  if (els.zoomOut) els.zoomOut.addEventListener("click", () => stepZoom(-1));
  if (els.fit) els.fit.addEventListener("click", () => setZoom({ fit: true, scale: zoom.scale }));
  if (els.close) els.close.addEventListener("click", () => hide());

  // Ctrl/Cmd +/−/0 with the focus inside the pane zoom the PDF, never the
  // page: handled (and prevented) before the default accelerators see them.
  root.addEventListener(
    "keydown",
    (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const action = zoomKeyAction(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (action === "in") stepZoom(1);
      else if (action === "out") stepZoom(-1);
      else setZoom({ fit: true, scale: zoom.scale });
    },
    true
  );

  // Ctrl+wheel / trackpad pinch over the pane: step the PDF zoom.
  root.addEventListener(
    "wheel",
    (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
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

  // The pane width changes with the window, the splitter and the overlay
  // layout. Re-fit on the next frame rather than inside the observer callback,
  // so pdf.js's own observer sees one final size.
  if (els.body && typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      if (resizeFrame) return;
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = 0;
        const width = els.body.clientWidth;
        if (width < MIN_FIT_WIDTH) return;
        const changed = Math.abs(width - lastWidth) >= 1;
        lastWidth = width;
        const slot = current;
        if (!slot || !isShown(slot) || slot.status !== "ready") return;
        if (!slot.laidOut) present(slot);
        else if (changed && zoom.fit) applyZoom(slot);
        else return;
        syncHeader();
      });
    }).observe(els.body);
  }

  syncHeader();
  return { show, hide, visible };
}
