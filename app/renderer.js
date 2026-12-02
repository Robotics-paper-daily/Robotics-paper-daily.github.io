// Shell renderer (top frame). Owns the report iframe, the date picker, and the
// progress sidebar. It is the single subscriber to paperBridge.onProgress and
// relays each event into the sandboxed report through a narrow message channel
// so the originating card can reflect its own job.

const bridge = window.paperBridge;
const frame = document.getElementById("report-frame");
const select = document.getElementById("report-select");
const dateLabel = document.getElementById("date-label");
const datePrev = document.getElementById("date-prev");
const dateNext = document.getElementById("date-next");
const jobListEl = document.getElementById("job-list");
const jobEmptyEl = document.getElementById("job-empty");
const envBadge = document.getElementById("env-badge");
const zoteroSetupBtn = document.getElementById("zotero-setup-btn");

// jobId -> { el, data }
const rows = new Map();

// reports.json contents (newest-first); shared with the calendar popover.
let currentReports = [];

// Top-frame toast (refresh / search / Zotero feedback). The report iframe has its
// own showToast; this is the shell's equivalent.
function showShellToast(msg, kind = "info") {
  let tray = document.getElementById("shell-toast-tray");
  if (!tray) {
    tray = document.createElement("div");
    tray.id = "shell-toast-tray";
    document.body.appendChild(tray);
  }
  const t = document.createElement("div");
  t.className = `shell-toast ${kind}`;
  t.textContent = msg;
  tray.appendChild(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => {
    t.classList.remove("show");
    setTimeout(() => t.remove(), 300);
  }, 3500);
}

// ---- report navigation ----
async function fetchReports() {
  try {
    return await (await fetch("site/reports.json", { cache: "no-store" })).json();
  } catch (e) {
    console.error("[renderer] reports.json load failed:", e);
    return [];
  }
}
// (Re)build the hidden <select> index model. `keep` preserves the current date if
// it still exists, else falls back to newest (index 0).
function buildDateOptions(reports, keep) {
  select.innerHTML = "";
  reports.forEach((f) => {
    const o = document.createElement("option");
    o.value = f;
    o.textContent = f.replace(".html", "").replace(/_/g, "-");
    select.appendChild(o);
  });
  if (reports.length) select.value = keep && reports.includes(keep) ? keep : reports[0];
}
async function loadReports() {
  const reports = await fetchReports();
  currentReports = reports;
  buildDateOptions(reports);
  if (reports.length) setReport(select.value);
  updateDateUI();
}
// Manual refresh: re-pull reports.json (pick up newly published days), keep the
// current date, reload its report iframe to fetch the latest content live.
async function refreshAll() {
  const before = currentReports.length;
  const cur = select.value;
  const reports = await fetchReports();
  currentReports = reports;
  buildDateOptions(reports, cur);
  updateDateUI();
  renderCalendar();
  if (reports.length) {
    if (select.value !== cur) {
      setReport(select.value); // current date vanished → jump to nearest available
    } else {
      try {
        frame.contentWindow.location.reload();
      } catch {
        setReport(select.value);
      }
    }
  }
  const grew = reports.length - before;
  showShellToast(grew > 0 ? `发现 ${grew} 个新报告` : "已是最新", grew > 0 ? "success" : "info");
  refreshEnv();
}
function setReport(file) {
  resetReportRpcState();
  const zoteroEnabled = !!getZoteroSaver();
  frame.src = `site/daily_html/${file}?app=1&zotero=${zoteroEnabled ? "1" : "0"}`;
  document.title = `PaperReader · ${file.replace(".html", "").replace(/_/g, "-")}`;
}
// Reflect the current selection in the pill label, and enable/disable ‹ › at the
// ends. reports.json is newest-first (index 0 = newest), so ‹ goes older
// (index+1) and › goes newer (index-1).
function updateDateUI() {
  const opt = select.options[select.selectedIndex];
  if (dateLabel) dateLabel.textContent = opt ? opt.textContent : "—";
  if (datePrev) datePrev.disabled = select.selectedIndex >= select.options.length - 1;
  if (dateNext) dateNext.disabled = select.selectedIndex <= 0;
  // Keep the calendar in sync when it's open (e.g. day-arrow navigation).
  if (datePopover && datePopover.classList.contains("open")) {
    alignDpToSelection();
    renderCalendar();
  }
}
function selectReportByIndex(i) {
  const n = select.options.length;
  if (!n) return;
  select.selectedIndex = Math.max(0, Math.min(n - 1, i));
  setReport(select.value);
  updateDateUI();
  setActiveTab("home");
}
select.addEventListener("change", () => {
  setReport(select.value);
  updateDateUI();
  setActiveTab("home");
});
if (datePrev) datePrev.addEventListener("click", () => selectReportByIndex(select.selectedIndex + 1));
if (dateNext) dateNext.addEventListener("click", () => selectReportByIndex(select.selectedIndex - 1));
document.getElementById("btn-settings").addEventListener("click", () => bridge.openSettings());
if (zoteroSetupBtn) {
  zoteroSetupBtn.addEventListener("click", () => bridge.openSettings());
}

// ---- manual refresh ----
const btnRefresh = document.getElementById("btn-refresh");
let refreshing = false;
async function doRefresh() {
  if (refreshing) return;
  refreshing = true;
  btnRefresh.classList.add("spinning");
  btnRefresh.disabled = true;
  try {
    await refreshAll();
  } finally {
    refreshing = false;
    btnRefresh.classList.remove("spinning");
    btnRefresh.disabled = false;
  }
}
btnRefresh.addEventListener("click", doRefresh);

// ---- calendar popover (the merged 论文列表) ----
const datePillBtn = document.getElementById("date-pill-btn");
const datePopover = document.getElementById("date-popover");
const DP_DOW = ["日", "一", "二", "三", "四", "五", "六"];
const DP_MONTHS = ["1月", "2月", "3月", "4月", "5月", "6月", "7月", "8月", "9月", "10月", "11月", "12月"];
let dpYear = null;
let dpMonth0 = null; // the month currently shown in the popover

function selectedDateKey() {
  const m = (select.value || "").match(/^(\d{4})_(\d{2})_(\d{2})\.html$/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}
function alignDpToSelection() {
  const key = selectedDateKey();
  if (key) {
    const [y, mo] = key.split("-");
    dpYear = +y;
    dpMonth0 = +mo - 1;
    return;
  }
  const latest = window.PRCalendar.latestReport(currentReports);
  const now = new Date();
  dpYear = latest ? latest.year : now.getFullYear();
  dpMonth0 = latest ? latest.month0 : now.getMonth();
}
function renderCalendar() {
  if (!datePopover || !datePopover.classList.contains("open")) return;
  if (dpYear == null) alignDpToSelection();
  const C = window.PRCalendar;
  const dateMap = C.reportDateMap(currentReports);
  const weeks = C.monthMatrix(dpYear, dpMonth0, dateMap);
  const selKey = selectedDateKey();
  const months = C.monthsWithReports(currentReports);
  const cur = dpYear * 12 + dpMonth0;
  const minIdx = months.length ? months[0].year * 12 + months[0].month0 : cur;
  const maxIdx = months.length ? months[months.length - 1].year * 12 + months[months.length - 1].month0 : cur;

  let html = '<div class="dp-head">';
  html += `<button class="dp-nav" id="dp-prev" type="button" ${cur > minIdx ? "" : "disabled"} aria-label="上个月"><svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="15 18 9 12 15 6"></polyline></svg></button>`;
  html += `<span class="dp-title">${dpYear} 年 ${DP_MONTHS[dpMonth0]}</span>`;
  html += `<button class="dp-nav" id="dp-next" type="button" ${cur < maxIdx ? "" : "disabled"} aria-label="下个月"><svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg></button>`;
  html += '</div><div class="dp-grid">';
  for (const d of DP_DOW) html += `<div class="dp-dow">${d}</div>`;
  for (const week of weeks) {
    for (const cell of week) {
      const cls = ["dp-cell"];
      if (cell.inMonth) cls.push("in");
      if (cell.file) cls.push("has");
      if (cell.key === selKey) cls.push("sel");
      html += `<button class="${cls.join(" ")}" type="button" ${cell.file ? `data-file="${cell.file}"` : "disabled"}>${cell.day}</button>`;
    }
  }
  html += '</div><div class="dp-foot"><span class="dp-hint">紫色 = 有报告</span><button class="dp-latest" id="dp-latest" type="button">跳到最新</button></div>';
  datePopover.innerHTML = html;

  const prev = datePopover.querySelector("#dp-prev");
  const next = datePopover.querySelector("#dp-next");
  if (prev) prev.addEventListener("click", () => stepMonth(-1));
  if (next) next.addEventListener("click", () => stepMonth(1));
  const latestBtn = datePopover.querySelector("#dp-latest");
  if (latestBtn)
    latestBtn.addEventListener("click", () => {
      const latest = C.latestReport(currentReports);
      if (latest) pickDate(latest.file);
    });
  datePopover.querySelectorAll(".dp-cell[data-file]").forEach((b) => {
    b.addEventListener("click", () => pickDate(b.getAttribute("data-file")));
  });
}
function stepMonth(delta) {
  if (dpYear == null) alignDpToSelection();
  const idx = dpYear * 12 + dpMonth0 + delta;
  dpYear = Math.floor(idx / 12);
  dpMonth0 = ((idx % 12) + 12) % 12;
  renderCalendar();
}
function pickDate(file) {
  const i = [...select.options].findIndex((o) => o.value === file);
  if (i >= 0) select.selectedIndex = i;
  else select.value = file;
  setReport(select.value);
  updateDateUI();
  setActiveTab("home");
  closeCalendar();
}
function openCalendar() {
  if (!datePopover) return;
  alignDpToSelection();
  datePopover.classList.add("open");
  datePillBtn.setAttribute("aria-expanded", "true");
  renderCalendar();
}
function closeCalendar() {
  if (!datePopover) return;
  datePopover.classList.remove("open");
  datePillBtn.setAttribute("aria-expanded", "false");
}
datePillBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (datePopover.classList.contains("open")) closeCalendar();
  else openCalendar();
});
document.addEventListener("click", (e) => {
  if (
    datePopover.classList.contains("open") &&
    !datePopover.contains(e.target) &&
    !datePillBtn.contains(e.target)
  )
    closeCalendar();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeCalendar();
});

// ---- in-app browser tabs: home = the report iframe; web pages open as tabs ----
const tabbarEl = document.getElementById("tabbar");
const tabHome = document.getElementById("tab-home");
const viewStack = document.getElementById("view-stack");
const navBar = document.getElementById("nav");
const navBack = document.getElementById("nav-back");
const navFwd = document.getElementById("nav-fwd");
const navReload = document.getElementById("nav-reload");
const navUrl = document.getElementById("nav-url");
const navExt = document.getElementById("nav-ext");
const navRead = document.getElementById("nav-read");
const navNote = document.getElementById("nav-note");
const navZotero = document.getElementById("nav-zotero");

const TAB_ICON = {
  globe:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>',
  spinner:
    '<svg class="tab-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.2-8.5"></path></svg>',
  close:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>',
  translate:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h8M8 3v2M10.5 5c-.8 3.6-3 6.4-6.5 8M6 9c1.2 1.8 2.8 3.2 4.8 4.2"></path><path d="M13 21l4-9 4 9M14.5 18h5"></path></svg>',
  note:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>',
};

const webTabs = new Map(); // id -> { id, url, webview, tabEl, titleEl, icoEl }
const MAX_WEB_TABS = 8;
let activeTabId = "home";
let tabSeq = 0;

// The report is a unique-origin sandbox. CSS keeps it mounted (but invisible)
// while a web tab is active, so its own scroll position remains intact without
// granting the shell DOM access.
let reportScrollY = 0;
function readReportScroll() {
  reportScrollY = 0;
}
function restoreReportScroll() {
  reportScrollY = 0;
}

function setActiveTab(id) {
  const leavingHome = activeTabId === "home" && id !== "home";
  const enteringHome = activeTabId !== "home" && id === "home";
  if (leavingHome) readReportScroll(); // snapshot before display:none tears it down
  activeTabId = id;
  frame.classList.toggle("view-hidden", id !== "home");
  tabHome.classList.toggle("active", id === "home");
  webTabs.forEach((t) => {
    const on = t.id === id;
    t.webview.classList.toggle("view-hidden", !on);
    t.tabEl.classList.toggle("active", on);
    if (on) t.tabEl.classList.remove("has-new");
  });
  const web = id !== "home" ? webTabs.get(id) : null;
  navBar.classList.toggle("view-hidden", !web);
  if (web) updateNav(web);
  if (web && web.kind === "note") {
    // Keys (Space, PgDn, Ctrl+F) must reach the reader page, not the shell.
    try { web.webview.focus(); } catch {}
    void syncNoteTab(web);
  }
  if (enteringHome) restoreReportScroll(); // reapply once visible (self-schedules across frames)
}

function updateNav(t) {
  let url = t.url;
  try { url = t.webview.getURL() || t.url; } catch {}
  const viewer = t.kind === "translation";
  const noteTab = t.kind === "note";
  navUrl.textContent = viewer
    ? `arXiv:${t.arxivId || ""} · 本地中文译文`
    : noteTab
      ? `笔记 · ${(t.note && t.note.title) || "（无标题）"}`
      : url;
  const extLabel = navExt.querySelector("span");
  if (extLabel) extLabel.textContent = viewer ? "用系统阅读器打开" : noteTab ? "在 Obsidian 中打开" : "用浏览器打开";
  navExt.title = viewer ? "用系统默认 PDF 阅读器打开译文" : noteTab ? "在 Obsidian 中打开这篇笔记" : "在系统浏览器打开";
  try {
    navBack.disabled = !t.webview.canGoBack();
    navFwd.disabled = !t.webview.canGoForward();
  } catch {
    navBack.disabled = true;
    navFwd.disabled = true;
  }
  updateNavExtras(t);
}

// Extra nav buttons: 已读 on note tabs, 笔记 and 存入 Zotero on translation
// tabs. They act from the shell; the guest pages have no privileged channel.
function updateNavExtras(t) {
  noteNavExtras(t);
  zoteroNavExtras(t);
}

const TRANSLATION_VIEWER_RE = /^app:\/\/local\/translate-viewer\.html\?zh=[a-f0-9]{32}&/;
// In-app note reader: a random per-note token is all the URL carries.
const NOTE_VIEWER_RE = /^app:\/\/local\/note-viewer\.html\?n=[a-f0-9]{32}$/;
const NOTE_VIEWER_NAV_RE = /^app:\/\/local\/note-viewer\.html\?n=([a-f0-9]{32})(?:#[^\s]{0,512})?$/;

function openTab(url, opts = {}) {
  const viewer = opts.kind === "translation" && TRANSLATION_VIEWER_RE.test(url || "");
  const noteTab = opts.kind === "note" && NOTE_VIEWER_RE.test(url || "") && !!opts.note;
  if (!viewer && !noteTab && !/^https?:\/\//i.test(url || "")) return null;
  for (const t of webTabs.values()) {
    if (t.url === url) { setActiveTab(t.id); return t; } // dedup: focus existing
  }
  if (webTabs.size >= MAX_WEB_TABS) {
    showShellToast(`最多同时打开 ${MAX_WEB_TABS} 个网页标签`, "info");
    return null;
  }
  const id = "tab" + ++tabSeq;
  const webview = document.createElement("webview");
  webview.setAttribute("src", url);
  webview.setAttribute("allowpopups", ""); // let in-page window.open reach the main-process handler → new tab
  webview.classList.add("view-hidden");
  viewStack.appendChild(webview);

  const tabEl = document.createElement("div");
  tabEl.className = "tab";
  tabEl.innerHTML =
    '<span class="tab-ico">' + TAB_ICON.spinner + "</span>" +
    '<span class="tab-title">加载中…</span>' +
    '<span class="tab-dot"></span>' +
    '<button class="tab-close" type="button" title="关闭" aria-label="关闭">' + TAB_ICON.close + "</button>";
  tabbarEl.appendChild(tabEl);

  const t = {
    id, url, webview, tabEl,
    titleEl: tabEl.querySelector(".tab-title"),
    icoEl: tabEl.querySelector(".tab-ico"),
    kind: viewer ? "translation" : noteTab ? "note" : "web",
    arxivId: viewer ? cleanString(opts.arxivId, 100) : "",
    note: noteTab ? opts.note : null,
  };
  webTabs.set(id, t);

  tabEl.addEventListener("click", (e) => { if (!e.target.closest(".tab-close")) setActiveTab(id); });
  tabEl.querySelector(".tab-close").addEventListener("click", (e) => { e.stopPropagation(); closeTab(id); });

  webview.addEventListener("page-title-updated", (e) => {
    const ti = e.title || t.url;
    t.titleEl.textContent = ti;
    tabEl.title = ti;
  });
  webview.addEventListener("did-start-loading", () => { t.icoEl.innerHTML = TAB_ICON.spinner; });
  webview.addEventListener("did-stop-loading", () => {
    t.icoEl.innerHTML = viewer ? TAB_ICON.translate : noteTab ? TAB_ICON.note : TAB_ICON.globe;
    if (activeTabId === id) updateNav(t);
    if (noteTab && activeTabId === id) {
      try { webview.focus(); } catch {}
    }
  });
  webview.addEventListener("did-navigate", () => {
    try { t.url = webview.getURL(); } catch {}
    if (activeTabId === id) updateNav(t);
    if (noteTab) void syncNoteTab(t, { force: true });
  });
  webview.addEventListener("did-navigate-in-page", () => { if (activeTabId === id) updateNav(t); });

  if (opts.background) tabEl.classList.add("has-new");
  else setActiveTab(id);
  return t;
}

function closeTab(id) {
  const t = webTabs.get(id);
  if (!t) return;
  const wasActive = activeTabId === id;
  try { t.webview.remove(); } catch {}
  t.tabEl.remove();
  webTabs.delete(id);
  if (wasActive) {
    const ids = [...webTabs.keys()];
    setActiveTab(ids.length ? ids[ids.length - 1] : "home");
  }
}

tabHome.addEventListener("click", () => setActiveTab("home"));
navBack.addEventListener("click", () => { const t = webTabs.get(activeTabId); if (t) { try { t.webview.goBack(); } catch {} } });
navFwd.addEventListener("click", () => { const t = webTabs.get(activeTabId); if (t) { try { t.webview.goForward(); } catch {} } });
navReload.addEventListener("click", () => { const t = webTabs.get(activeTabId); if (t) { try { t.webview.reload(); } catch {} } });
navExt.addEventListener("click", () => {
  const t = webTabs.get(activeTabId);
  if (!t) return;
  if (t.kind === "note") {
    void openNoteInObsidian(t);
    return;
  }
  if (t.kind === "translation") {
    if (bridge.translateOpenFile) {
      Promise.resolve(bridge.translateOpenFile(t.arxivId, "zh.pdf")).then((r) => {
        if (!r || !r.ok) showShellToast((r && r.reason) || "无法打开译文 PDF", "error");
      });
    }
    return;
  }
  if (!bridge.openExternal) return;
  let url = t.url;
  try { url = t.webview.getURL() || t.url; } catch {}
  bridge.openExternal(url);
});

// ---- in-app note reader (app://local/note-viewer.html?n=<token>) ----
// The guest page knows only a random per-note token: no path, no preload, no
// IPC. Everything privileged (已读, Obsidian, Zotero) is a button in this nav.
function noteInfo(view) {
  const v = view && typeof view === "object" ? view : {};
  return {
    token: typeof v.token === "string" && /^[a-f0-9]{32}$/.test(v.token) ? v.token : "",
    rel: cleanString(v.rel, 1000),
    baseId: cleanBaseArxivId(v.baseId),
    arxivId: cleanString(v.arxivId, 100),
    title: cleanString(v.title, 300),
    read: v.read === true,
    canToggleRead: v.canToggleRead === true,
    mtimeMs: Number.isFinite(v.mtimeMs) ? v.mtimeMs : 0,
    hasPdf: v.hasPdf === true,
    hasTranslation: v.hasTranslation === true,
    pending: false,
    syncedAt: Date.now(),
  };
}

function baseIdOfArxiv(arxivId) {
  return cleanBaseArxivId(String(arxivId || "").replace(/v\d+$/i, ""));
}

// The token of the note a tab shows right now ("" when it is not a note URL).
function noteTokenOf(t) {
  let url = "";
  try { url = t.webview.getURL() || ""; } catch {}
  if (!url || url === "about:blank") url = t.url || ""; // guest not attached yet
  const match = NOTE_VIEWER_NAV_RE.exec(url);
  return match ? match[1] : "";
}

async function openNoteViewer(selector) {
  const view = await bridge.viewNote(selector);
  if (!view || view.ok !== true || typeof view.token !== "string" || !/^[a-f0-9]{32}$/.test(view.token)) {
    throw new Error(cleanString(view && view.reason, 200) || "找不到这篇笔记");
  }
  const note = noteInfo(view);
  for (const t of webTabs.values()) {
    if (t.kind !== "note" || !t.note || t.note.token !== note.token) continue;
    const changed = t.note.mtimeMs !== note.mtimeMs;
    t.note = note;
    setActiveTab(t.id);
    if (changed) {
      try { t.webview.reload(); } catch {}
    }
    return { ok: true };
  }
  openTab(`app://local/note-viewer.html?n=${note.token}`, { kind: "note", note });
  return { ok: true };
}

async function openNoteFromShell(selector) {
  try {
    return await openNoteViewer(selector);
  } catch (error) {
    showShellToast((error && error.message) || "找不到这篇笔记", "error");
    return { ok: false };
  }
}

// Re-read a note tab's state (title, 已读, mtime) from main. The guest is
// reloaded only when the same note changed on disk.
// Returns true when t.note now describes the note in the guest's current URL.
async function syncNoteTab(t, { force = false, noReload = false } = {}) {
  if (!t || t.kind !== "note" || !webTabs.has(t.id)) return false;
  const token = noteTokenOf(t);
  if (!token) {
    closeTab(t.id); // defence in depth: main keeps note guests on note URLs
    return false;
  }
  if (!force && t.note && t.note.token === token && Date.now() - (t.note.syncedAt || 0) < 2000) {
    return !!(t.note.rel && !t.note.pending);
  }
  if (t.note) t.note.pending = true;
  if (activeTabId === t.id) updateNav(t);
  let view = null;
  try {
    view = await bridge.viewNote({ token });
  } catch {}
  if (!webTabs.has(t.id)) return false;
  if (noteTokenOf(t) !== token) {
    // Already on another note: that navigation runs its own sync.
    if (t.note && t.note.token === token) t.note.pending = false;
    return false;
  }
  let fresh = false;
  if (view && view.ok === true && view.token === token) {
    const before = t.note;
    t.note = noteInfo(view);
    fresh = !!t.note.rel;
    const changed = !!(before && before.token === token && before.mtimeMs && t.note.mtimeMs !== before.mtimeMs);
    if (changed && !noReload) {
      try { t.webview.reload(); } catch {}
    }
  } else {
    // Main no longer resolves the note this tab shows (deleted, moved, vault
    // switched, link expired): never act on the note the tab showed before.
    // A note too large to show can still be opened in Obsidian.
    const tooLarge = !!(view && view.code === "TOO_LARGE" && typeof view.rel === "string");
    t.note = {
      ...noteInfo({ token, rel: tooLarge ? view.rel : "" }),
      title: tooLarge ? "笔记超过 2 MB" : "无法打开这篇笔记",
    };
  }
  if (activeTabId === t.id) updateNav(t);
  return fresh;
}

// The vault's { baseId: { rel, read } } map, cached for 30 s and shared by
// the report RPC, the search panel and the translation-tab nav.
function readPapersMap() {
  if (readPapersCache && Date.now() - readPapersCache.at <= 30_000) {
    return Promise.resolve(readPapersCache.value || {});
  }
  if (readPapersPending) return readPapersPending;
  const generation = readPapersGeneration;
  const pending = Promise.resolve()
    .then(() => bridge.readPapers())
    .then(
      (value) => {
        if (readPapersPending === pending) readPapersPending = null;
        if (generation === readPapersGeneration) readPapersCache = { at: Date.now(), value };
        return value || {};
      },
      (error) => {
        if (readPapersPending === pending) readPapersPending = null;
        throw error;
      }
    );
  readPapersPending = pending;
  return pending;
}

function invalidateReadPapers() {
  readPapersCache = null;
  readPapersPending = null;
  readPapersGeneration += 1;
}

function noteNavExtras(t) {
  const note = t && t.kind === "note" ? t.note : null;
  if (navRead) {
    const show = !!(note && note.canToggleRead);
    navRead.hidden = !show;
    if (show) {
      const label = navRead.querySelector("span");
      if (label) label.textContent = t.noteWriting ? "保存中…" : note.read ? "已读" : "标为已读";
      navRead.disabled = t.noteWriting === true || note.pending === true;
      navRead.classList.toggle("on", note.read === true);
      navRead.title = note.read
        ? "已读；点击改回未读（改写笔记末尾的「已读」复选框）"
        : "勾选笔记末尾的「已读」复选框（Obsidian 中同步可见）";
    }
  }
  if (navNote) {
    const baseId = t && t.kind === "translation" ? baseIdOfArxiv(t.arxivId) : "";
    const fresh = !!(readPapersCache && Date.now() - readPapersCache.at <= 30_000);
    const map = fresh ? readPapersCache.value || {} : null;
    navNote.hidden = !(baseId && map && map[baseId] && map[baseId].rel);
    if (baseId && !fresh) {
      readPapersMap().then(
        () => {
          if (webTabs.get(activeTabId) === t && readPapersCache) noteNavExtras(t);
        },
        () => {}
      );
    }
  }
}

// 存入 Zotero on translation tabs (only with Zotero configured).
function zoteroNavExtras(t) {
  if (!navZotero) return;
  const baseId = t && t.kind === "translation" ? baseIdOfArxiv(t.arxivId) : "";
  if (!baseId || !zoteroTranslationSync || !getZoteroSaver()) {
    navZotero.hidden = true;
    return;
  }
  const z = zoteroTranslationButton(baseId);
  navZotero.hidden = false;
  navZotero.disabled = z.disabled;
  navZotero.title = z.title;
  const label = navZotero.querySelector("span");
  if (label) label.textContent = z.label;
}

async function toggleNoteRead(t) {
  if (!t || t.kind !== "note" || !t.note || t.noteWriting) return;
  t.noteWriting = true;
  if (activeTabId === t.id) updateNav(t);
  try {
    const fresh = await syncNoteTab(t, { force: true, noReload: true });
    const note = t.note;
    // Write only to the note the tab shows right now, as main just resolved it.
    if (!fresh || !webTabs.has(t.id) || !note || note.token !== noteTokenOf(t) || !note.canToggleRead || !note.rel) return;
    const target = note.read !== true;
    let r;
    try {
      r = await bridge.setReadStatus(note.rel, target);
    } catch (error) {
      r = { ok: false, reason: error && error.message };
    }
    if (!r || !r.ok) {
      showShellToast(`无法写入已读标记：${cleanString(r && r.reason, 120) || "未知错误"}`, "error");
      return;
    }
    afterNoteReadChanged(note.rel, note.baseId, typeof r.read === "boolean" ? r.read : target);
  } finally {
    t.noteWriting = false;
    if (webTabs.has(t.id) && activeTabId === t.id) {
      updateNav(t);
      // Back to the page, so Space scrolls the note instead of pressing 已读 again.
      try { t.webview.focus(); } catch {}
    }
  }
}

// One note's 已读 checkbox changed (nav, report card): refresh every view of
// it. Hidden tabs reload; the visible one re-checks note.json itself when it
// next gets focus.
function afterNoteReadChanged(rel, baseId, read) {
  invalidateReadPapers();
  const key = String(rel || "").toLowerCase();
  for (const t of webTabs.values()) {
    if (t.kind !== "note" || !t.note || !key || String(t.note.rel || "").toLowerCase() !== key) continue;
    t.note.read = read === true;
    if (t.id !== activeTabId) {
      try { t.webview.reload(); } catch {}
    }
    void syncNoteTab(t, { force: true, noReload: true });
  }
  postNoteStatus(baseId, rel, read === true);
  const active = webTabs.get(activeTabId);
  if (active) updateNav(active);
}

// A finished 帮我读 job wrote (or rewrote) a note: the vault map is stale, the
// report card can offer 已读 at once, and open tabs of that paper re-sync.
function onReadJobDone(evt) {
  if (!evt || evt.kind === "translate") return;
  invalidateReadPapers();
  const baseId = baseIdOfArxiv(evt.arxivId);
  const rel = cleanString(evt.noteRel, 1000);
  if (!baseId || !rel) return;
  if (evt.reportFile === reportFileName()) postNoteStatus(baseId, rel, false);
  for (const t of webTabs.values()) {
    if (t.kind === "note" && t.note && t.note.baseId === baseId) void syncNoteTab(t, { force: true });
  }
}

async function openNoteInObsidian(t) {
  const fail = () => showShellToast("无法在 Obsidian 中打开：找不到这篇笔记", "error");
  if (!t || t.kind !== "note") return;
  // Act only on the note the tab shows now (a navigation may still be syncing).
  if (!t.note || t.note.token !== noteTokenOf(t) || t.note.pending) await syncNoteTab(t, { force: true, noReload: true });
  const rel = t.note && t.note.token === noteTokenOf(t) ? t.note.rel : "";
  if (!rel) {
    fail();
    return;
  }
  let r = null;
  try {
    r = await bridge.openNote(rel);
  } catch {}
  if (!r || !r.ok) fail();
}

function openJobInObsidian(jobId) {
  const fail = () => showShellToast("无法在 Obsidian 中打开：找不到这篇笔记", "error");
  Promise.resolve(bridge.openInObsidian(jobId)).then((r) => {
    if (!r || !r.ok) fail();
  }, fail);
}

if (navRead) {
  navRead.addEventListener("click", () => {
    const t = webTabs.get(activeTabId);
    if (t && t.kind === "note") void toggleNoteRead(t);
  });
}
if (navNote) {
  navNote.addEventListener("click", async () => {
    const t = webTabs.get(activeTabId);
    const baseId = t && t.kind === "translation" ? baseIdOfArxiv(t.arxivId) : "";
    if (!baseId) return;
    let entry = null;
    try {
      entry = (await readPapersMap())[baseId];
    } catch {}
    if (!entry || !entry.rel) {
      showShellToast("找不到这篇论文的笔记", "error");
      return;
    }
    await openNoteFromShell({ rel: entry.rel, baseId });
  });
}
if (navZotero) {
  navZotero.addEventListener("click", () => {
    const t = webTabs.get(activeTabId);
    const baseId = t && t.kind === "translation" ? baseIdOfArxiv(t.arxivId) : "";
    if (baseId) triggerZoteroTranslation(baseId, "manual");
  });
}
// Coming back from Obsidian: re-check the visible note (best effort).
window.addEventListener("focus", () => {
  const t = webTabs.get(activeTabId);
  if (t && t.kind === "note") void syncNoteTab(t);
});

if (bridge && bridge.onOpenTab) bridge.onOpenTab((url) => openTab(url, { background: true }));

// ---- shell-side Zotero saver (read modal + search panel; null until set up) ----
// Each user owns a local API key encrypted by Electron safeStorage (Keychain on
// macOS). Main returns it only to this immutable shell; the sandboxed report
// never sees credentials and receives only opaque Zotero references.
let _zoteroCredentials = null;
let _zoteroSaver = null;
let _zoteroSaverTried = false;
let _zoteroCredentialGeneration = 0;
async function reloadZoteroCredentials() {
  const generation = ++_zoteroCredentialGeneration;
  let credentials = null;
  try {
    credentials = await bridge.getZoteroSession();
  } catch (error) {
    console.warn("[renderer] local Zotero credentials unavailable:", error);
  }
  if (generation !== _zoteroCredentialGeneration) return !!_zoteroCredentials;
  _zoteroCredentials = credentials && credentials.apiKey && credentials.userId
    ? credentials
    : null;
  _zoteroSaver = null;
  _zoteroSaverTried = false;
  if (zoteroSetupBtn) zoteroSetupBtn.hidden = !!_zoteroCredentials;
  return !!_zoteroCredentials;
}
const getZoteroSaver = () => {
  if (_zoteroSaverTried) return _zoteroSaver;
  _zoteroSaverTried = true;
  try {
    if (_zoteroCredentials && window.ZoteroSave) {
      _zoteroSaver = window.ZoteroSave.fromSession(_zoteroCredentials, bridge);
      // Every failed add or remove, from any entry point (cards, search,
      // read modal), lands in the diagnostics log, and so do the client's
      // automatic retries and rate-limit pauses (at most one line per kind
      // every 10 s).
      if (_zoteroSaver && _zoteroSaver.client) {
        const lastLogged = new Map();
        _zoteroSaver.client.onEvent = (ev) => {
          if (!ev || (ev.type !== "retry" && ev.type !== "pause")) return;
          const key = `${ev.type}:${ev.status || ev.cause || ""}`;
          const now = Date.now();
          if (now - (lastLogged.get(key) || 0) < 10_000) return;
          lastLogged.set(key, now);
          logDiag(`zotero.${ev.type}`, {
            code: ev.type === "pause" ? cleanString(ev.cause, 40) : `${cleanString(ev.method, 10)} ${cleanString(ev.endpoint, 80)}`,
            status: Number.isFinite(ev.status) ? ev.status : undefined,
            message: ev.type === "pause" ? `wait ${ev.ms} ms` : `attempt ${ev.attempt}, wait ${ev.waitMs} ms`,
          });
        };
      }
      if (_zoteroSaver) {
        for (const method of ["add", "remove"]) {
          if (typeof _zoteroSaver[method] !== "function") continue;
          const original = _zoteroSaver[method].bind(_zoteroSaver);
          _zoteroSaver[method] = (...args) =>
            original(...args).catch((error) => {
              logDiag(`zotero.${method}.failed`, { code: error && error.code, message: error && error.message });
              throw error;
            });
        }
      }
      // Saving a paper (card, search panel or read modal) also attaches its
      // finished Chinese translation to the same Zotero item.
      _zoteroSaver.onAdded = (r, baseId) => {
        if (r && r.ok && r.managed !== false && ["complete", "repaired", "already-added"].includes(r.status)) {
          triggerZoteroTranslation(baseId, "after-add");
        }
      };
    }
  } catch (e) {
    console.warn("[renderer] zotero saver init failed:", e);
  }
  return _zoteroSaver;
};

// Diagnostics log (main writes <userData>/logs/diagnostics.log): an event name
// plus a few short fields, never credentials. Fire and forget.
function logDiag(event, fields = {}) {
  if (!bridge || typeof bridge.diagLog !== "function") return;
  const entry = { event };
  for (const key of ["baseId", "code", "message", "reason"]) {
    if (typeof fields[key] === "string" && fields[key]) entry[key] = fields[key].slice(0, 500);
  }
  if (Number.isFinite(fields.status)) entry.status = fields.status;
  try {
    Promise.resolve(bridge.diagLog(entry)).catch(() => {});
  } catch {}
}

// Second Zotero attachment: a paper's finished Chinese translation, in the same
// item as the original (app/zotero-translation-sync.js decides and reports).
const loggedTranslationFailures = new Map(); // baseId -> reason last logged
function onZoteroTranslationChange(baseId, snapshot) {
  const id = cleanBaseArxivId(baseId);
  if (id && snapshot && snapshot.state === "failed") {
    const reason = cleanString(snapshot.reason, 300);
    if (loggedTranslationFailures.get(id) !== reason) {
      loggedTranslationFailures.set(id, reason);
      logDiag("zotero.translation.failed", { baseId: id, message: reason });
    }
  } else if (id) {
    loggedTranslationFailures.delete(id);
  }
  rows.forEach((rec) => {
    if (rec.data.kind === "translate" && (!id || rec.data.baseId === id)) renderActions(rec);
  });
  const active = webTabs.get(activeTabId);
  if (active) updateNavExtras(active);
}
const zoteroTranslationSync =
  window.ZoteroTranslationSync && typeof window.ZoteroTranslationSync.create === "function"
    ? window.ZoteroTranslationSync.create({
        getSaver: () => getZoteroSaver(),
        getSettings: () => bridge.getSettings(),
        translateOutputs: (ids) => bridge.translateOutputs(ids),
        toast: showShellToast,
        onChange: onZoteroTranslationChange,
      })
    : null;

function triggerZoteroTranslation(baseId, reason) {
  if (!zoteroTranslationSync) return;
  try {
    Promise.resolve(zoteroTranslationSync.trigger(baseId, reason)).catch((error) => {
      console.warn("[renderer] Zotero translation sync failed:", error);
    });
  } catch (error) {
    console.warn("[renderer] Zotero translation sync failed:", error);
  }
}

// Label, disabled flag and tooltip of the 存入 Zotero button family (the
// strings live in zotero-translation-sync.js).
function zoteroTranslationButton(baseId) {
  const b = zoteroTranslationSync && typeof zoteroTranslationSync.button === "function"
    ? zoteroTranslationSync.button(baseId)
    : null;
  if (!b) return { label: "存入 Zotero", disabled: false, title: "" };
  const title = cleanString(b.title, 200) || (b.disabled ? "" : "把本地中文译文 PDF 作为第二个附件存入同一个 Zotero 条目");
  return { label: cleanString(b.label, 40) || "存入 Zotero", disabled: !!b.disabled, title };
}

function zoteroLibraryBaseId(value) {
  const id =
    typeof window.extractArxivId === "function"
      ? window.extractArxivId(String(value || ""))
      : null;
  const base =
    id && typeof window.baseArxivId === "function" ? window.baseArxivId(id) : id;
  return base ? String(base).toLowerCase() : null;
}

// The report iframe is a unique-origin sandbox and cannot reach this facade
// directly. The schema-checked parent RPC below is its only Zotero path.
window.paperReaderZotero = Object.freeze({
  isUnlocked() {
    return !!getZoteroSaver();
  },
  add(paper) {
    const saver = getZoteroSaver();
    if (!saver) return Promise.reject(new Error("请先在设置中配置自己的 Zotero API key"));
    return saver.add(paper);
  },
  remove(itemKey, expectedBaseId) {
    const saver = getZoteroSaver();
    if (!saver) return Promise.reject(new Error("请先在设置中配置自己的 Zotero API key"));
    return saver.remove(itemKey, expectedBaseId);
  },
  listDailyPaperArxivMap(rootName) {
    const saver = getZoteroSaver();
    if (!saver) return Promise.reject(new Error("请先在设置中配置自己的 Zotero API key"));
    return saver.listAddedMap(rootName);
  },
});

// ---- sandboxed report RPC -------------------------------------------------
// The live daily HTML is deliberately a unique-origin sandbox. It can request
// only these paper-scoped operations; it cannot see paperBridge, settings,
// decrypted credentials, or arbitrary filesystem/network IPC.
const REPORT_RPC_CHANNEL = "paperreader-report-v1";
const reportZoteroRefs = new Map(); // opaque ref -> { itemKey, baseId, title }
const reportZoteroKeyRefs = new Map(); // real key -> opaque ref
const reportNoteRefs = new Map(); // opaque ref -> { relNoExt, baseId }
const reportNotePathRefs = new Map(); // real relative path -> opaque ref
// Base ids the current report asked about: note-status events go only to these.
const reportKnownBaseIds = new Set();
let readPapersCache = null;
let readPapersPending = null;
let readPapersGeneration = 0;
let reportRpcRateStartedAt = 0;
let reportRpcRateCount = 0;

function resetReportRpcState() {
  reportZoteroRefs.clear();
  reportZoteroKeyRefs.clear();
  reportNoteRefs.clear();
  reportNotePathRefs.clear();
  reportKnownBaseIds.clear();
  delete frame.dataset.reportReady;
}

// Tell the report that one of its papers now has a note, or that a note's 已读
// checkbox changed. Only for papers this report asked about.
function postNoteStatus(baseId, rel, read) {
  const id = cleanBaseArxivId(baseId);
  if (!id || !reportKnownBaseIds.has(id) || !rel) return;
  let noteRef;
  try {
    noteRef = reportNoteRef(rel, id);
  } catch {
    return;
  }
  try {
    const w = frame.contentWindow;
    if (!w) return;
    w.postMessage(
      {
        channel: REPORT_RPC_CHANNEL,
        type: "event",
        event: "note-status",
        payload: { baseId: id, noteRef, read: read === true },
      },
      "*"
    );
  } catch {}
}

function reportNoteRef(relNoExt, baseId) {
  const safePath = cleanRelativeNotePath(relNoExt);
  const current = reportNotePathRefs.get(safePath);
  if (current) return current;
  const suffix =
    window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const ref = `nr_${suffix}`;
  reportNoteRefs.set(ref, { relNoExt: safePath, baseId });
  reportNotePathRefs.set(safePath, ref);
  return ref;
}

function reportItemRef(itemKey, metadata = {}) {
  if (!/^[A-Z0-9]{8}$/i.test(itemKey || "")) {
    throw new Error("Zotero 返回了无效的 item key");
  }
  const normalizedKey = String(itemKey).toUpperCase();
  const current = reportZoteroKeyRefs.get(normalizedKey);
  if (current) {
    const record = reportZoteroRefs.get(current);
    if (record) Object.assign(record, metadata);
    return current;
  }
  const suffix =
    window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const ref = `zr_${suffix}`;
  reportZoteroRefs.set(ref, { itemKey: normalizedKey, ...metadata });
  reportZoteroKeyRefs.set(normalizedKey, ref);
  return ref;
}

function requireCurrentReport(payload) {
  const requested = cleanString(payload && payload.reportFile, 100);
  if (!requested || requested !== reportFileName()) {
    throw new Error("报告来源不匹配，请刷新后重试");
  }
}

function cleanBaseArxivId(value) {
  const id = cleanString(value, 100).trim().toLowerCase();
  if (!/^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})$/.test(id)) return "";
  return id;
}

function arxivIdentity(url) {
  const match = String(url || "").match(
    /arxiv\.org\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)/i
  );
  return match ? match[1] : "";
}

async function requireReportGesture(action, details = {}) {
  if (!bridge || typeof bridge.consumeReportGesture !== "function") {
    const error = new Error("当前 App 不支持安全单击授权，请升级或重启 App");
    error.code = "GESTURE_GATE_UNAVAILABLE";
    throw error;
  }
  // A real interaction in a child navigable activates its ancestors. This
  // renderer check is paired with a browser-process input sequence that can be
  // consumed only once; a boolean supplied by the report is never trusted.
  if (!navigator.userActivation || navigator.userActivation.isActive !== true) {
    const error = new Error("请直接点击操作按钮后重试");
    error.code = "USER_GESTURE_REQUIRED";
    throw error;
  }
  const result = await bridge.consumeReportGesture({
    action,
    reportFile: reportFileName(),
    identity: cleanString(details.identity, 200),
  });
  if (!result || result.allowed !== true) {
    const error = new Error(
      result && result.code === "USER_GESTURE_CONSUMED"
        ? "这次点击已执行过一个操作，请重新点击"
        : "请直接点击操作按钮后重试"
    );
    error.code = (result && result.code) || "USER_GESTURE_REQUIRED";
    throw error;
  }
}

function reportFileName() {
  try {
    return new URL(frame.src).pathname.split("/").pop() || "";
  } catch {
    return "";
  }
}

function cleanString(value, max) {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function cleanArxivUrl(value) {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new Error("无效的 arXiv URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.hostname !== "arxiv.org" ||
    url.port ||
    !/^\/(?:abs|pdf)\/(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?(?:\.pdf)?$/i.test(
      url.pathname
    )
  ) {
    throw new Error("只允许 arXiv 论文链接");
  }
  return url.href;
}

function cleanRelativeNotePath(value) {
  const rel = cleanString(value, 1000).trim();
  if (
    !rel ||
    /^[\\/]/.test(rel) ||
    /^[a-z]:/i.test(rel) ||
    /(^|[\\/])\.\.([\\/]|$)/.test(rel) ||
    /\0/.test(rel)
  ) {
    throw new Error("无效的笔记路径");
  }
  return rel;
}

function cleanPaper(value) {
  const paper = value && typeof value === "object" ? value : {};
  return {
    title: cleanString(paper.title, 4000),
    summary: cleanString(paper.summary, 100000),
    url: cleanArxivUrl(paper.url),
    authors: Array.isArray(paper.authors)
      ? paper.authors.slice(0, 100).map((name) => cleanString(name, 500))
      : [],
    keywords: Array.isArray(paper.keywords)
      ? paper.keywords.slice(0, 100).map((tag) => cleanString(tag, 200))
      : [],
    date: /^\d{4}-\d{2}-\d{2}$/.test(paper.date || "") ? paper.date : "",
  };
}

// ---- local full-text translation (shell side) ----
// The report only ever sees per-paper state; output tokens and paths stay in
// the shell/main process.

// Card wording for failures the user cannot fix by clicking again (or can,
// after fixing their TeX). Fixed shell-side text only: error messages quote
// LaTeX logs and local paths and never reach the report.
const TRANSLATE_FAILURES = Object.freeze({
  NO_SOURCE: { reason: "无源码", retryable: false, hint: "这篇论文在 arXiv 上只有 PDF，没有 LaTeX 源码，无法本地翻译" },
  SOURCE_NOT_PUBLIC: { reason: "源码未公开", retryable: false, hint: "作者没有公开这篇论文的 LaTeX 源码，无法本地翻译" },
  ARXIV_WITHDRAWN: { reason: "已撤回", retryable: false, hint: "这个版本已被作者在 arXiv 上撤回" },
  ARXIV_NOT_FOUND: { reason: "未找到", retryable: false, hint: "arXiv 上找不到这篇论文" },
  NO_MAIN_TEX: { reason: "无法解析", retryable: false, hint: "源码中找不到主 .tex 文件，无法本地翻译" },
  SEGMENT_FAILED: { reason: "无法解析", retryable: false, hint: "无法解析这篇论文的 LaTeX 源码" },
  NOTHING_TO_TRANSLATE: { reason: "无正文", retryable: false, hint: "源码中没有找到可翻译的正文" },
  ORIGINAL_DOES_NOT_COMPILE: {
    reason: "无法编译·重试",
    retryable: true,
    hint: "原始 LaTeX 在本机 XeLaTeX 下无法编译（原因见右侧「阅读任务」）；补装缺失的宏包后可点击重试",
  },
  COMPILE_FAILED: { reason: "编译失败·重试", retryable: true, hint: "中文 PDF 编译失败（原因见右侧「阅读任务」），点击重试" },
  API_UNAVAILABLE: { reason: "接口不可用·重试", retryable: true, hint: "大模型接口连续请求失败；确认网关在运行后点击重试（已译段落会复用）" },
  FLATTEN_BREAKS_COMPILE: {
    reason: "无法合并源码",
    retryable: false,
    hint: "论文源码本身可以编译，但把 \\input 文件合并进主文件后无法编译（PaperReader 暂时处理不了这种写法，原因见右侧「阅读任务」）",
  },
});

function translateFailure(code) {
  return Object.prototype.hasOwnProperty.call(TRANSLATE_FAILURES, code) ? TRANSLATE_FAILURES[code] : null;
}

function untranslatedCount(value) {
  return Number.isInteger(value) && value > 0 ? Math.min(value, 99999) : 0;
}

function translationJobView(job) {
  const failure = job.state === "error" ? translateFailure(job.errorCode) : null;
  return {
    state: cleanString(job.state, 30),
    jobId: cleanString(job.jobId, 128),
    phase: cleanString(job.phase, 40),
    label: job.state === "error" ? "翻译失败" : cleanString(job.label, 120),
    percent: Number.isFinite(job.percent) ? Math.max(0, Math.min(100, Math.round(job.percent))) : null,
    retryable: !failure || failure.retryable,
    reason: failure ? failure.reason : "",
    hint: failure ? failure.hint : "",
    untranslated: job.state === "done" ? untranslatedCount(job.untranslated) : 0,
  };
}

function outputView(output) {
  return {
    state: "done",
    jobId: "",
    phase: "done",
    label: "译文",
    percent: 100,
    retryable: true,
    reason: "",
    hint: "",
    untranslated: untranslatedCount(output && output.stats && output.stats.untranslated),
  };
}

// Papers known to have a finished translation (any version), so stale sidebar
// rows of the same paper offer 打开译文 instead of re-running it.
const translatedBaseIds = new Set();

async function translationStatusFor(baseIds) {
  const [jobs, outputs] = await Promise.all([
    bridge.translateList ? bridge.translateList() : [],
    bridge.translateOutputs ? bridge.translateOutputs(baseIds) : {},
  ]);
  const status = {};
  for (const baseId of baseIds) {
    const mine = (Array.isArray(jobs) ? jobs : []).filter((job) => job && job.baseId === baseId);
    const latest = mine[mine.length - 1];
    if (outputs && outputs[baseId]) translatedBaseIds.add(baseId);
    else translatedBaseIds.delete(baseId);
    if (latest && (latest.state === "queued" || latest.state === "running")) {
      status[baseId] = translationJobView(latest);
    } else if (outputs && outputs[baseId]) {
      status[baseId] = outputView(outputs[baseId]);
    } else if (latest && latest.state === "error") {
      status[baseId] = translationJobView(latest);
    }
  }
  return status;
}

function translationViewerUrl(output) {
  const params = new URLSearchParams({
    zh: output.token,
    orig: output.hasOriginal ? "1" : "0",
    id: output.arxivId || "",
    title: (output.title || "").slice(0, 300),
    // A re-run keeps the token; the version makes the reopened tab load the new PDF.
    v: String(output.finishedAt || "").replace(/[^0-9A-Za-z:.-]/g, "").slice(0, 40),
  });
  return `app://local/translate-viewer.html?${params.toString()}`;
}

async function openTranslationViewer(baseId) {
  const outputs = await bridge.translateOutputs([baseId]);
  const output = outputs && outputs[baseId];
  if (!output || !/^[a-f0-9]{32}$/.test(output.token || "")) {
    throw new Error("还没有这篇论文的译文");
  }
  const url = translationViewerUrl(output);
  const sameOutput = `app://local/translate-viewer.html?zh=${output.token}&`;
  for (const t of [...webTabs.values()]) {
    if (t.url !== url && typeof t.url === "string" && t.url.startsWith(sameOutput)) closeTab(t.id); // an older build of this PDF
  }
  openTab(url, { kind: "translation", arxivId: output.arxivId });
  return { ok: true };
}

async function openTranslationForArxiv(arxivId) {
  const baseId = cleanBaseArxivId(String(arxivId || "").replace(/v\d+$/i, ""));
  if (!baseId) return;
  try {
    await openTranslationViewer(baseId);
  } catch (error) {
    showShellToast(error.message || "无法打开译文", "error");
  }
}

async function startTranslationFromSidebar(d) {
  try {
    const result = await bridge.translateStart({
      arxivId: d.arxivId,
      title: d.title,
      reportFile: d.reportFile,
      paperIndex: d.paperIndex,
    });
    if (!result || !result.ok) showShellToast(`无法开始翻译：${(result && result.reason) || "未知错误"}`, "error");
  } catch (error) {
    showShellToast(`无法开始翻译：${error.message}`, "error");
  }
}

async function openTranslationFolder(d) {
  try {
    const r = await bridge.translateOpenFolder(d.arxivId);
    if (!r || !r.ok) showShellToast((r && r.reason) || "找不到这篇论文的译文", "error");
  } catch (error) {
    showShellToast(error.message || "无法打开文件夹", "error");
  }
}

async function removeTranslation(d) {
  const name = (d.title || d.arxivId || "").slice(0, 80);
  if (!window.confirm(`删除这篇论文的本地译文？\n${name}\n\n中文 PDF、原文 PDF 和翻译缓存都会被删除。\n已存入 Zotero 的译文副本不受影响。`)) return;
  let result;
  try {
    result = await bridge.translateRemove(d.arxivId);
  } catch (error) {
    result = { ok: false, reason: error.message };
  }
  if (!result || !result.ok) {
    showShellToast(`删除失败：${(result && result.reason) || "未知错误"}`, "error");
    return;
  }
  rows.forEach((rec) => {
    if (rec.data.kind === "translate" && rec.data.arxivId === d.arxivId && rec.data.state === "done") {
      upsertJob({ ...rec.data, state: "removed", phase: "removed", label: "译文已删除", percent: 0, untranslated: 0 });
    }
  });
  await refreshTranslationCards(d.baseId);
  showShellToast("已删除译文", "info");
}

// Re-derive one paper's card state (same precedence as a report load) and
// push it to the report; rows of that paper re-render their actions.
async function refreshTranslationCards(baseIdRaw, fallbackEvt) {
  const baseId = cleanBaseArxivId(baseIdRaw);
  if (!baseId) return;
  let view = null;
  try {
    view = (await translationStatusFor([baseId]))[baseId] || null;
  } catch {}
  if (!view) view = fallbackEvt ? translationJobView(fallbackEvt) : { ...translationJobView({ state: "idle" }), state: "idle" };
  postTranslateView(baseId, view);
  rows.forEach((rec) => {
    if (rec.data.kind === "translate" && rec.data.baseId === baseId) renderActions(rec);
  });
}

async function handleReportRequest(method, payload) {
  switch (method) {
    case "paper:read": {
      const p = payload && typeof payload === "object" ? payload : {};
      const reportFile = cleanString(p.reportFile, 100);
      if (reportFile !== reportFileName()) throw new Error("报告来源不匹配");
      const url = cleanArxivUrl(p.url);
      const derivedArxivId = arxivIdentity(url);
      if (!derivedArxivId) throw new Error("无法从论文 URL 派生 arXiv ID");
      const request = {
        url,
        title: cleanString(p.title, 4000),
        // Never trust a separately supplied ID: the gesture scope and the CLI
        // request must describe the exact same validated URL.
        arxivId: derivedArxivId,
        paperIndex: /^\d{1,5}$/.test(String(p.paperIndex)) ? String(p.paperIndex) : "",
        reportFile,
      };
      await requireReportGesture("paper-read", { identity: request.arxivId });
      return bridge.read(request);
    }
    case "job:list": {
      requireCurrentReport(payload);
      const currentFile = reportFileName();
      const jobs = await bridge.listJobs();
      return (Array.isArray(jobs) ? jobs : [])
        .filter((job) => job && job.reportFile === currentFile)
        .map((job) => ({
          id: cleanString(job.id, 128),
          reportFile: currentFile,
          paperIndex: cleanString(job.paperIndex, 10),
          state: cleanString(job.state, 30),
          phase: cleanString(job.phase, 40),
          label: cleanString(job.label, 300),
        }));
    }
    case "vault:readPapers": {
      requireCurrentReport(payload);
      const requested = Array.isArray(payload && payload.baseIds)
        ? payload.baseIds.slice(0, 250).map(cleanBaseArxivId).filter(Boolean)
        : [];
      if (!requested.length) return {};
      for (const baseId of requested) {
        if (reportKnownBaseIds.size >= 2000) break;
        reportKnownBaseIds.add(baseId);
      }
      const source = await readPapersMap();
      const scoped = {};
      for (const baseId of new Set(requested)) {
        const entry = source && source[baseId];
        if (!entry || !entry.rel) continue;
        scoped[baseId] = {
          rel: reportNoteRef(entry.rel, baseId),
          read: entry.read === true,
        };
      }
      return scoped;
    }
    case "vault:openNote": {
      requireCurrentReport(payload);
      const record = reportNoteRefs.get(cleanString(payload && payload.noteRef, 100));
      if (!record) throw new Error("笔记引用已失效，请刷新后重试");
      await requireReportGesture("vault-open", { identity: record.baseId });
      const r = await bridge.openNote(record.relNoExt);
      return { ok: !!(r && r.ok) };
    }
    case "vault:setReadStatus": {
      requireCurrentReport(payload);
      const record = reportNoteRefs.get(cleanString(payload && payload.noteRef, 100));
      if (!record) throw new Error("笔记引用已失效，请刷新后重试");
      const wanted = !!(payload && payload.read);
      await requireReportGesture("vault-update", {
        identity: `${record.baseId}:${wanted ? "read" : "unread"}`,
      });
      const r = await bridge.setReadStatus(record.relNoExt, wanted);
      const ok = !!(r && r.ok);
      const read = ok && typeof r.read === "boolean" ? r.read : wanted;
      if (ok) afterNoteReadChanged(record.relNoExt, record.baseId, read);
      return { ok, read, ...(r && !r.ok ? { reason: cleanString(r.reason, 120) } : {}) };
    }
    case "job:openInObsidian": {
      requireCurrentReport(payload);
      const jobId = cleanString(payload && payload.jobId, 128);
      if (!/^[a-z0-9_-]+$/i.test(jobId)) throw new Error("无效的任务 ID");
      const jobs = await bridge.listJobs();
      if (!(jobs || []).some((job) => job && job.id === jobId && job.reportFile === reportFileName())) {
        throw new Error("任务不属于当前报告");
      }
      await requireReportGesture("vault-open", { identity: jobId });
      const r = await bridge.openInObsidian(jobId);
      return { ok: !!(r && r.ok) };
    }
    case "vault:viewNote": {
      requireCurrentReport(payload);
      const record = reportNoteRefs.get(cleanString(payload && payload.noteRef, 100));
      if (!record) throw new Error("笔记引用已失效，请刷新后重试");
      await requireReportGesture("vault-open", { identity: record.baseId });
      await openNoteViewer({ rel: record.relNoExt, baseId: record.baseId });
      return { ok: true };
    }
    case "job:viewNote": {
      requireCurrentReport(payload);
      const jobId = cleanString(payload && payload.jobId, 128);
      if (!/^[a-z0-9_-]+$/i.test(jobId)) throw new Error("无效的任务 ID");
      const jobs = await bridge.listJobs();
      if (!(jobs || []).some((job) => job && job.id === jobId && job.reportFile === reportFileName())) {
        throw new Error("任务不属于当前报告");
      }
      await requireReportGesture("vault-open", { identity: jobId });
      await openNoteViewer({ jobId });
      return { ok: true };
    }
    case "translate:start": {
      requireCurrentReport(payload);
      const p = payload && typeof payload === "object" ? payload : {};
      const paper = p.paper && typeof p.paper === "object" ? p.paper : {};
      const url = cleanArxivUrl(paper.url);
      // The job translates exactly the version named by the validated URL.
      const arxivId = arxivIdentity(url);
      if (!arxivId) throw new Error("无法从论文 URL 派生 arXiv ID");
      await requireReportGesture("paper-translate", { identity: arxivId });
      const result = await bridge.translateStart({
        arxivId,
        title: cleanString(paper.title, 400),
        reportFile: reportFileName(),
        paperIndex: /^\d{1,5}$/.test(String(p.paperIndex)) ? Number(p.paperIndex) : -1,
      });
      return {
        ok: !!(result && result.ok),
        jobId: cleanString(result && result.jobId, 128),
        state: cleanString(result && result.state, 30),
        code: cleanString(result && result.code, 40),
        reason: cleanString(result && result.reason, 300),
      };
    }
    case "translate:status": {
      requireCurrentReport(payload);
      const requested = Array.isArray(payload && payload.baseIds)
        ? payload.baseIds.slice(0, 250).map(cleanBaseArxivId).filter(Boolean)
        : [];
      if (!requested.length) return {};
      return translationStatusFor(requested);
    }
    case "translate:open": {
      requireCurrentReport(payload);
      const baseId = cleanBaseArxivId(payload && payload.baseId);
      if (!baseId) throw new Error("无效的论文编号");
      await requireReportGesture("translation-open", { identity: baseId });
      return openTranslationViewer(baseId);
    }
    case "zotero:add": {
      requireCurrentReport(payload);
      const paper = cleanPaper(payload && payload.paper);
      const identity = arxivIdentity(paper.url);
      await requireReportGesture("zotero-add", { identity });
      const result = await window.paperReaderZotero.add(paper);
      if (!result || result.ok !== true) throw new Error("Zotero 未返回有效结果");
      const baseId = cleanBaseArxivId(identity.replace(/v\d+$/i, ""));
      const managed =
        result.managed !== false && result.status !== "already-in-library";
      if (managed && !result.itemKey) throw new Error("Zotero 未返回已创建条目");
      const itemRef = managed
        ? reportItemRef(result.itemKey, { baseId, title: paper.title })
        : null;
      const pdf = result.pdf
        ? {
            storage: cleanString(result.pdf.storage, 40),
            state: cleanString(result.pdf.state, 40),
            cloudConfirmed: result.pdf.cloudConfirmed === true,
          }
        : undefined;
      return {
        ok: result.ok === true,
        status: cleanString(result.status, 40),
        state: managed ? "managed" : "existing",
        ...(itemRef ? { itemKey: itemRef } : {}),
        ...(pdf ? { pdf } : {}),
      };
    }
    case "zotero:remove": {
      requireCurrentReport(payload);
      const itemRef = cleanString(payload && payload.itemRef, 100);
      const record = reportZoteroRefs.get(itemRef);
      if (!record) throw new Error("Zotero 条目引用已失效，请刷新后重试");
      await requireReportGesture("zotero-remove", { identity: record.baseId });
      const result = await window.paperReaderZotero.remove(record.itemKey, record.baseId);
      reportZoteroRefs.delete(itemRef);
      reportZoteroKeyRefs.delete(record.itemKey);
      let remainingItemKey = null;
      if (result && result.remainingItemKey) {
        remainingItemKey = reportItemRef(result.remainingItemKey, {
          baseId: record.baseId,
          title: record.title,
        });
      }
      return {
        ok: !!(result && result.ok),
        linkedFilePreserved: !!(result && result.linkedFilePreserved),
        remainingItemKey,
        remainingDuplicates: Number(result && result.remainingDuplicates) || 0,
        libraryMatchRemaining: !!(result && result.libraryMatchRemaining),
      };
    }
    case "zotero:list": {
      requireCurrentReport(payload);
      const requested = Array.isArray(payload && payload.baseIds)
        ? payload.baseIds.slice(0, 250).map(cleanBaseArxivId).filter(Boolean)
        : [];
      if (!requested.length) return {};
      const source = await window.paperReaderZotero.listDailyPaperArxivMap("Daily Paper");
      const scoped = {};
      for (const baseId of new Set(requested)) {
        const match = source && source[baseId];
        if (!match) continue;
        if (typeof match === "string") {
          scoped[baseId] = {
            state: "managed",
            itemKey: reportItemRef(match, { baseId }),
          };
          continue;
        }
        if (match.state === "managed" && match.itemKey) {
          scoped[baseId] = {
            state: "managed",
            itemKey: reportItemRef(match.itemKey, { baseId }),
          };
        } else {
          scoped[baseId] = { state: "existing" };
        }
      }
      return scoped;
    }
    default:
      throw new Error("不允许的 report RPC 方法");
  }
}

window.addEventListener("message", (event) => {
  if (event.source !== frame.contentWindow || event.origin !== "null") return;
  const message = event.data;
  if (!message || message.channel !== REPORT_RPC_CHANNEL) return;
  if (message.type === "event" && message.event === "ready") {
    frame.dataset.reportReady = "true";
    return;
  }
  if (message.type !== "request" || typeof message.id !== "string") return;
  const id = message.id.slice(0, 100);
  const now = Date.now();
  if (now - reportRpcRateStartedAt >= 1000) {
    reportRpcRateStartedAt = now;
    reportRpcRateCount = 0;
  }
  reportRpcRateCount += 1;
  if (reportRpcRateCount > 40) {
    try {
      event.source.postMessage(
        {
          channel: REPORT_RPC_CHANNEL,
          type: "response",
          id,
          ok: false,
          error: { message: "报告请求过于频繁", code: "RPC_RATE_LIMIT" },
        },
        "*"
      );
    } catch {}
    return;
  }
  Promise.resolve()
    .then(() => handleReportRequest(message.method, message.payload))
    .then(
      (result) => ({ ok: true, result }),
      (error) => ({
        ok: false,
        error: {
          message: (error && error.message) || String(error),
          code: (error && error.code) || "REPORT_REQUEST_FAILED",
        },
      })
    )
    .then((response) => {
      try {
        event.source.postMessage(
          { channel: REPORT_RPC_CHANNEL, type: "response", id, ...response },
          "*"
        );
      } catch {}
    });
});
function looksLikeArxiv(raw) {
  const v = (raw || "").trim();
  if (!v) return false;
  return (
    /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?(?:\.pdf)?(?:[/?#].*)?$/i.test(v) ||
    /^(?:arxiv:\s*)?(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?$/i.test(v)
  );
}

// ---- "read any paper" modal (topbar 读论文 button) ----
const readOverlay = document.getElementById("read-overlay");
const readInput = document.getElementById("read-input");
const readErr = document.getElementById("read-err");
const readGo = document.getElementById("read-go");
const readZoteroBtn = document.getElementById("read-zotero");
let readZoteroLookupSequence = 0;

// The 加入 Zotero action only applies to an arXiv link/ID (a name has no ID until
// the read resolves it) and is shown only after the user configures Zotero.
function updateReadZoteroBtn() {
  if (!readZoteroBtn) return;
  const saver = getZoteroSaver();
  if (!saver) {
    readZoteroBtn.style.display = "none";
    return;
  }
  readZoteroBtn.style.display = "inline-flex";
  const ok = looksLikeArxiv(readInput.value);
  readZoteroBtn.disabled = !ok;
  readZoteroBtn.textContent = "加入 Zotero";
  readZoteroBtn.title = ok ? "把这篇加入 Zotero（PDF）" : "仅支持 arXiv 链接 / ID（论文名请直接开读）";
  const match = String(readInput.value || "").match(
    /((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7}))(?:v\d+)?/i
  );
  const baseId = match ? match[1].toLowerCase() : null;
  const sequence = ++readZoteroLookupSequence;
  const credentialGeneration = _zoteroCredentialGeneration;
  if (!ok || !baseId) return;
  saver
    .listAddedMap("Daily Paper")
    .then((map) => {
      if (
        sequence !== readZoteroLookupSequence ||
        credentialGeneration !== _zoteroCredentialGeneration ||
        !map ||
        !map[baseId]
      ) return;
      readZoteroBtn.disabled = true;
      readZoteroBtn.textContent = "已在 Zotero";
      readZoteroBtn.title = "你的 Zotero 库中已有此论文";
    })
    .catch(() => {
      // A transient reconcile failure must not disable the explicit Add path;
      // Saver.add performs the same duplicate check before any write.
    });
}

function openReadModal() {
  readErr.textContent = "";
  readInput.value = "";
  readOverlay.style.display = "flex";
  updateReadZoteroBtn();
  setTimeout(() => readInput.focus(), 50);
}
function closeReadModal() {
  readOverlay.style.display = "none";
}
// arxiv link / bare id → a canonical URL; anything else → treat as a name query.
function toArxivUrl(s) {
  const v = (s || "").trim();
  if (!v) return null;
  if (/^https?:\/\//i.test(v)) return looksLikeArxiv(v) ? v : null;
  const m = v.match(
    /^(?:arxiv:\s*)?((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)$/i
  );
  if (m) return `https://arxiv.org/abs/${m[1]}`;
  return null;
}
async function submitRead() {
  const raw = readInput.value.trim();
  if (!raw) return;
  readErr.textContent = "";
  readGo.disabled = true;
  const url = toArxivUrl(raw);
  const payload = url ? { url, title: url } : { query: raw, title: raw };
  try {
    const r = await bridge.read(payload);
    if (r && (r.ok || r.reason === "already-running")) {
      closeReadModal();
    } else {
      readErr.textContent = "启动失败：" + ((r && r.reason) || "未知错误");
    }
  } catch (e) {
    readErr.textContent = "启动失败：" + e.message;
  } finally {
    readGo.disabled = false;
  }
}
async function submitReadZotero() {
  const raw = readInput.value.trim();
  const saver = getZoteroSaver();
  if (!saver || !looksLikeArxiv(raw)) return;
  readErr.textContent = "";
  readZoteroBtn.disabled = true;
  const orig = readZoteroBtn.textContent;
  readZoteroBtn.textContent = "加入中…";
  try {
    const r = await bridge.arxivMeta(raw);
    if (!r || !r.ok) throw new Error((r && r.reason) || "获取论文信息失败");
    const m = r.meta;
    const res = await saver.add({
      title: m.title,
      summary: m.summary,
      url: m.url,
      authors: m.authors,
      keywords: m.categories,
      published: m.published,
    });
    showShellToast(
      res.status === "already-in-library"
        ? "已在你的 Zotero 库中（未重复创建或改动原条目）"
        : res.status === "already-added"
        ? "已在 Zotero 中（未重复创建）"
        : "已加入 Zotero（OneDrive 云端已确认）",
      "success"
    );
    closeReadModal();
  } catch (e) {
    readErr.textContent = "加入 Zotero 失败：" + e.message;
  } finally {
    readZoteroBtn.disabled = false;
    readZoteroBtn.textContent = orig;
  }
}
document.getElementById("btn-read-any").addEventListener("click", openReadModal);
document.getElementById("read-cancel").addEventListener("click", closeReadModal);
readGo.addEventListener("click", submitRead);
readZoteroBtn.addEventListener("click", submitReadZotero);
readInput.addEventListener("input", updateReadZoteroBtn);
readInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitRead();
  else if (e.key === "Escape") closeReadModal();
});
readOverlay.addEventListener("click", (e) => {
  if (e.target === readOverlay) closeReadModal();
});

// ---- search panel (查找文献) ----
const searchOverlay = document.getElementById("search-overlay");
const searchInput = document.getElementById("search-input");
const searchStatus = document.getElementById("search-status");
const searchResults = document.getElementById("search-results");
const SEARCH_EXAMPLES = [
  "vision-language-action",
  "world model",
  "autonomous driving",
  "humanoid",
  "manipulation",
  "diffusion policy",
];
const SR_READ_LABELS = { idle: "帮我读", busy: "读取中", done: "阅读笔记", note: "笔记", error: "重试" };
let searchNoteReconcileSequence = 0;

let miniSearch = null;
let indexState = "none"; // none | loading | ready | error
let searchTotal = 0;
let searchDateRange = "";
let searchIndexIsLegacy = false;
const searchReadByJob = new Map(); // jobId -> the search result's read button
let searchZoteroReconcileSequence = 0;

function escHtml(s) {
  const d = document.createElement("div");
  d.textContent = s == null ? "" : String(s);
  return d.innerHTML;
}

function openSearch() {
  searchOverlay.style.display = "flex";
  setTimeout(() => searchInput.focus(), 50);
  if (indexState === "none") loadSearchIndex();
  else if (indexState === "ready") renderSearch();
}
function closeSearch() {
  searchOverlay.style.display = "none";
}

async function loadSearchIndex() {
  indexState = "loading";
  searchStatus.textContent = "正在加载检索索引（首次较慢，需联网拉取）…";
  searchResults.innerHTML = "";
  try {
    const { papers: data, legacy } = await SearchIndexLoader.loadSearchIndex({
      baseUrl: "site/search_index",
      legacyUrl: "site/search_index.json",
      onProgress: ({ loadedShards, totalShards, loadedPapers, totalPapers }) => {
        searchStatus.textContent = `正在加载检索索引 ${loadedShards}/${totalShards}（${loadedPapers}/${totalPapers} 篇）…`;
      },
      onFallback: (err) => {
        console.warn("Sharded search index unavailable; using compatibility index:", err);
        searchStatus.textContent = "完整索引不可用，正在加载兼容索引…";
      },
    });
    searchIndexIsLegacy = legacy;
    data.forEach((p, i) => {
      p.id = i;
      p.authorsText = (p.authors || []).join(", ");
    });
    searchTotal = data.length;
    const dates = data.map((p) => p.date).filter(Boolean).sort();
    if (dates.length) searchDateRange = `${dates[0]} → ${dates[dates.length - 1]}`;
    miniSearch = new MiniSearch({
      fields: ["title", "summary", "summary_zh", "tldr", "tldr_zh", "authorsText"],
      storeFields: ["title", "summary", "summary_zh", "tldr", "tldr_zh", "url", "date", "authors", "authorsText", "categories", "score", "topic"],
      searchOptions: {
        boost: { title: 5, authorsText: 3, tldr: 2, tldr_zh: 2, summary: 1, summary_zh: 1 },
        combineWith: "AND",
        fuzzy: (t) => (t.length > 5 ? 0.2 : false),
        prefix: (t) => t.length >= 3,
      },
    });
    // Building ~50k documents synchronously freezes the shell for several
    // seconds, which makes every visible control look broken while Search is
    // opened for the first time. MiniSearch's async path indexes in small
    // timer-yielding chunks so Close, Settings, date navigation, etc. keep
    // receiving input throughout the build.
    searchStatus.textContent = `正在构建检索索引（${data.length} 篇，期间仍可继续操作）…`;
    await miniSearch.addAllAsync(data, { chunkSize: 100 });
    indexState = "ready";
    renderSearch();
  } catch (e) {
    indexState = "none"; // allow a retry on next open
    searchStatus.textContent = "";
    searchResults.innerHTML = `<div class="search-empty">索引加载失败：${escHtml(e.message)}<br/>请检查网络后重新打开搜索（首次需联网拉取索引分片）。</div>`;
  }
}

function renderIdleHint() {
  const scope = searchIndexIsLegacy
    ? "（兼容模式，仅高相关论文）"
    : searchDateRange
      ? `（${escHtml(searchDateRange)}）`
      : "";
  searchStatus.innerHTML = `索引中共 <span class="count">${searchTotal}</span> 篇论文${scope}`;
  const chips = SEARCH_EXAMPLES.map(
    (e) => `<button class="search-ex" type="button" data-q="${escHtml(e)}">${escHtml(e)}</button>`
  ).join("");
  searchResults.innerHTML = `<div class="search-empty">试试这些方向，或输入任意中英文关键词（≥3 字符开始匹配）<div class="search-examples">${chips}</div></div>`;
  searchResults.querySelectorAll(".search-ex").forEach((c) =>
    c.addEventListener("click", () => {
      searchInput.value = c.dataset.q;
      searchInput.focus();
      renderSearch();
    })
  );
}

function renderSearch() {
  if (indexState !== "ready") return;
  const q = searchInput.value.trim();
  if (!q) return renderIdleHint();
  const results = miniSearch.search(q);
  searchStatus.innerHTML = `找到 <span class="count">${results.length}</span> 篇匹配 "${escHtml(q)}"`;
  if (!results.length) {
    searchResults.innerHTML = `<div class="search-empty">没找到匹配，换个更宽泛的关键词试试。</div>`;
    return;
  }
  searchResults.innerHTML = "";
  const saver = getZoteroSaver();
  results.slice(0, 100).forEach((r) => searchResults.appendChild(buildResultCard(r, saver)));
  if (saver) void reconcileSearchZoteroButtons(saver);
  void reconcileSearchNoteButtons();
  if (results.length > 100) {
    const more = document.createElement("div");
    more.className = "search-empty";
    more.textContent = `仅显示前 100 条（共 ${results.length} 条），请缩小范围。`;
    searchResults.appendChild(more);
  }
}

function buildResultCard(r, saver) {
  const desc = r.tldr_zh || r.tldr || (r.summary_zh || r.summary || "").slice(0, 200);
  const cats = (r.categories || []).slice(0, 1).join(", ");
  const card = document.createElement("div");
  card.className = "sr-card";
  card.innerHTML =
    `<div class="sr-top"><span class="sr-title">${escHtml(r.title)}</span>${r.date ? `<span class="sr-date">${escHtml(r.date)}</span>` : ""}</div>` +
    (r.authorsText ? `<div class="sr-authors">${escHtml(r.authorsText)}</div>` : "") +
    `<div class="sr-tldr">${escHtml(desc)}</div>` +
    `<div class="sr-foot">` +
    (r.topic ? `<span class="sr-chip">${escHtml(r.topic)}</span>` : "") +
    (r.score ? `<span class="sr-chip">★ ${escHtml(r.score)}</span>` : "") +
    (cats ? `<span class="sr-chip">${escHtml(cats)}</span>` : "") +
    `<span class="sr-spacer"></span>` +
    `<button class="sr-btn sr-read" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg><span class="lbl">帮我读</span></button>` +
    (saver
      ? `<button class="sr-btn sr-zotero" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg><span class="lbl">加入 Zotero</span></button>`
      : "") +
    `</div>`;

  card.querySelector(".sr-title").addEventListener("click", () => {
    if (r.url) {
      openTab(r.url, { background: false });
      closeSearch();
    }
  });
  const readButton = card.querySelector(".sr-read");
  readButton.dataset.baseId = zoteroLibraryBaseId(r.url) || "";
  readButton.addEventListener("click", (e) => startSearchRead(e.currentTarget, r));
  if (saver) {
    const zoteroButton = card.querySelector(".sr-zotero");
    zoteroButton.dataset.baseId = zoteroLibraryBaseId(r.url) || "";
    zoteroButton.addEventListener("click", (e) => {
      const liveSaver = getZoteroSaver();
      if (!liveSaver) {
        showShellToast("请先在设置中配置自己的 Zotero API key", "info");
        return;
      }
      addSearchZotero(e.currentTarget, r, liveSaver);
    });
  }
  return card;
}

async function reconcileSearchZoteroButtons(saver) {
  if (!saver) return;
  const sequence = ++searchZoteroReconcileSequence;
  const credentialGeneration = _zoteroCredentialGeneration;
  try {
    const map = await saver.listAddedMap("Daily Paper");
    if (
      sequence !== searchZoteroReconcileSequence ||
      credentialGeneration !== _zoteroCredentialGeneration
    ) return;
    for (const btn of searchResults.querySelectorAll(".sr-zotero")) {
      const baseId = btn.dataset.baseId;
      if (!baseId || !map || !map[baseId]) continue;
      btn.classList.add("saved");
      btn.title = "你的 Zotero 库中已有此论文";
      const label = btn.querySelector(".lbl");
      if (label) label.textContent = "已在库中";
    }
  } catch (error) {
    console.warn("[renderer] search Zotero reconcile failed:", error);
  }
}

function setSearchReadBtn(btn, state, label) {
  btn.classList.toggle("busy", state === "busy");
  btn.classList.toggle("done", state === "done");
  btn.classList.toggle("note", state === "note");
  btn.title =
    state === "done" || state === "note"
      ? "在 PaperReader 中阅读这篇论文的笔记"
      : state === "busy"
        ? "正在精读，进度见右侧「阅读任务」"
        : "用本地 AI CLI 精读这篇并生成 Obsidian 笔记";
  const l = btn.querySelector(".lbl");
  if (l) l.textContent = label || SR_READ_LABELS[state] || SR_READ_LABELS.idle;
}

// Results whose paper already has a note in the vault offer 笔记 instead of a
// second read.
async function reconcileSearchNoteButtons() {
  const sequence = ++searchNoteReconcileSequence;
  let map;
  try {
    map = await readPapersMap();
  } catch {
    return;
  }
  if (sequence !== searchNoteReconcileSequence) return;
  for (const btn of searchResults.querySelectorAll(".sr-read")) {
    const entry = btn.dataset.baseId && map && map[btn.dataset.baseId];
    if (!entry || !entry.rel) continue;
    btn.dataset.noteRel = entry.rel;
    if (!btn.classList.contains("busy") && !btn.classList.contains("done")) setSearchReadBtn(btn, "note");
  }
}

function startSearchRead(btn, r) {
  if (btn.classList.contains("busy")) return;
  if (btn.classList.contains("done") && btn.dataset.jobId) {
    void openNoteFromShell({ jobId: btn.dataset.jobId });
    closeSearch();
    return;
  }
  if (btn.dataset.noteRel) {
    void openNoteFromShell({ rel: btn.dataset.noteRel, baseId: btn.dataset.baseId || "" });
    closeSearch();
    return;
  }
  setSearchReadBtn(btn, "busy");
  bridge
    .read({ url: r.url, title: r.title, arxivId: window.extractArxivId ? window.extractArxivId(r.url) : null })
    .then((res) => {
      if (res && (res.ok || res.reason === "already-running")) {
        if (res.jobId) {
          searchReadByJob.set(res.jobId, btn);
          btn.dataset.jobId = res.jobId;
        }
        setSearchReadBtn(btn, "busy", "读取中");
        showShellToast("已加入阅读任务，进度见右侧", "info");
      } else {
        setSearchReadBtn(btn, "error");
        showShellToast(`启动失败：${(res && res.reason) || "未知错误"}`, "error");
      }
    })
    .catch((e) => {
      setSearchReadBtn(btn, "error");
      showShellToast(`启动失败：${e.message}`, "error");
    });
}

async function addSearchZotero(btn, r, saver) {
  if (btn.disabled) return;
  if (btn.classList.contains("saved")) {
    showShellToast("这篇论文已在你的 Zotero 库中，PaperReader 不会重复创建", "info");
    return;
  }
  btn.disabled = true;
  const l = btn.querySelector(".lbl");
  const orig = l ? l.textContent : "";
  if (l) l.textContent = "加入中…";
  try {
    const res = await saver.add({
      title: r.title,
      summary: r.summary || r.summary_zh,
      url: r.url,
      authors: r.authors,
      keywords: r.categories,
      date: r.date,
    });
    btn.classList.add("saved");
    if (l) {
      l.textContent = res.status === "already-in-library" ? "已在库中" : "已加入";
    }
    showShellToast(
      res.status === "already-in-library"
        ? "已在你的 Zotero 库中（未重复创建或改动原条目）"
        : res.status === "already-added"
        ? "已在 Zotero 中（未重复创建）"
        : "已加入 Zotero（OneDrive 云端已确认）",
      "success"
    );
  } catch (e) {
    if (l) l.textContent = orig;
    showShellToast(`加入 Zotero 失败：${e.message}`, "error");
  } finally {
    btn.disabled = false;
  }
}

// Reflect a read job's progress on its originating search-result button.
function applySearchProgress(evt) {
  if (!evt || !evt.jobId) return;
  const btn = searchReadByJob.get(evt.jobId);
  if (!btn) return;
  if (evt.state === "done") setSearchReadBtn(btn, "done");
  else if (evt.state === "error") setSearchReadBtn(btn, "error");
  else if (evt.state === "canceled") setSearchReadBtn(btn, "idle");
  else setSearchReadBtn(btn, "busy", "读取中");
}

let searchDebounce;
searchInput.addEventListener("input", () => {
  clearTimeout(searchDebounce);
  searchDebounce = setTimeout(renderSearch, 200);
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeSearch();
});
document.getElementById("btn-search").addEventListener("click", openSearch);
document.getElementById("search-close").addEventListener("click", closeSearch);
searchOverlay.addEventListener("click", (e) => {
  if (e.target === searchOverlay) closeSearch();
});

envBadge.addEventListener("click", () => bridge.openSettings());

// ---- env badge ----
async function refreshEnv() {
  try {
    const p = await bridge.probeEnv();
    const providerName = p.provider === "codex" ? "Codex" : p.provider === "trae" ? "Trae" : "Claude";
    if (p.ready) {
      envBadge.textContent = `${providerName} 就绪`;
      envBadge.className = "ok";
    } else {
      envBadge.textContent = !p.vault.ok
        ? "vault 未就绪"
        : !p.cli.ok
          ? `${providerName} 未就绪`
          : p.python && !p.python.ok
            ? "Python 未就绪"
            : "环境未就绪";
      envBadge.className = "warn";
    }
  } catch {}
}

// ---- progress → sidebar + relay to iframe ----
function relayToFrame(evt) {
  try {
    const w = frame.contentWindow;
    if (w && evt && evt.reportFile === reportFileName()) {
      w.postMessage(
        {
          channel: REPORT_RPC_CHANNEL,
          type: "event",
          event: "progress",
          payload: {
            jobId: cleanString(evt.jobId || evt.id, 128),
            reportFile: reportFileName(),
            paperIndex: cleanString(evt.paperIndex, 10),
            state: cleanString(evt.state, 30),
            phase: cleanString(evt.phase, 40),
            label: cleanString(evt.label, 300),
          },
        },
        "*"
      );
    }
  } catch {}
}

const PHASE_PCT = { init: 6, fetch: 16, text: 32, figures: 56, code: 68, read_image: 60, write: 86, done: 100, warn: null, error: 100 };

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

function fmtTokens(n) {
  n = n || 0;
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + "k";
  return (n / 1e6).toFixed(2) + "M";
}
// One compact line: ↑input ↓output · cache · $cost. "" when no usage yet.
function tokensLine(u, cost) {
  if (!u) return "";
  const parts = [`↑ ${fmtTokens(u.input)}`, `↓ ${fmtTokens(u.output)}`];
  const cache = (u.cacheRead || 0) + (u.cacheCreate || 0);
  if (cache) parts.push(`缓存 ${fmtTokens(cache)}`);
  if (typeof cost === "number") parts.push(`$${cost.toFixed(2)}`);
  return parts.join("  ·  ");
}

function makeRow(evt) {
  const el = document.createElement("div");
  el.className = "job" + (evt.kind === "translate" ? " job-translate" : "");
  el.innerHTML = `
    <div class="job-title"></div>
    <div class="job-meta"><span class="job-phase"></span><span class="job-elapsed"></span></div>
    <div class="job-bar"><i></i></div>
    <div class="job-tokens" style="display:none"></div>
    <div class="job-detail" style="display:none"></div>
    <div class="job-actions"></div>`;
  const titleEl = el.querySelector(".job-title");
  if (evt.kind === "translate") {
    const tag = document.createElement("span");
    tag.className = "job-kind";
    tag.textContent = "译";
    titleEl.appendChild(tag);
  }
  titleEl.appendChild(document.createTextNode(evt.title || evt.url || (evt.arxivId ? `arXiv:${evt.arxivId}` : "(paper)")));
  jobListEl.insertBefore(el, jobListEl.firstChild);
  return el;
}

function renderTranslateActions(d, add) {
  if (d.state === "running" || d.state === "queued") {
    add("取消", "danger", () => bridge.translateCancel(d.jobId));
  } else if (d.state === "done") {
    add("打开译文", "primary", () => openTranslationForArxiv(d.arxivId));
    // Failed segments are re-requested; finished ones come from the cache.
    if (untranslatedCount(d.untranslated)) add("补译", "", () => startTranslationFromSidebar(d));
    if (zoteroTranslationSync && getZoteroSaver()) {
      const z = zoteroTranslationButton(d.baseId);
      add(z.label, "", () => triggerZoteroTranslation(d.baseId, "manual"), { disabled: z.disabled, title: z.title });
    }
    add("文件夹", "", () => openTranslationFolder(d));
    add("删除", "danger", () => removeTranslation(d));
  } else if (d.state === "error" || d.state === "canceled") {
    if (translatedBaseIds.has(d.baseId)) {
      add("打开译文", "primary", () => openTranslationForArxiv(d.arxivId));
    } else if (d.state === "canceled" || !translateFailure(d.errorCode) || translateFailure(d.errorCode).retryable) {
      add("重试", "primary", () => startTranslationFromSidebar(d));
    }
  }
}

function renderActions(rec) {
  const wrap = rec.el.querySelector(".job-actions");
  wrap.innerHTML = "";
  const add = (label, cls, fn, opts = {}) => {
    const b = document.createElement("button");
    b.textContent = label;
    if (cls) b.className = cls;
    if (opts.disabled) b.disabled = true;
    if (opts.title) b.title = opts.title;
    b.addEventListener("click", fn);
    wrap.appendChild(b);
    return b;
  };
  const d = rec.data;
  if (d.kind === "translate") {
    renderTranslateActions(d, add);
    return;
  }
  if (d.state === "running" || d.state === "queued") {
    add("取消", "danger", () => bridge.cancel(d.jobId));
  } else if (d.state === "done") {
    add("阅读笔记", "primary", () => openNoteFromShell({ jobId: d.jobId }), { title: "在 PaperReader 中阅读这篇笔记" });
    add("Obsidian", "", () => openJobInObsidian(d.jobId), { title: "在 Obsidian 中打开这篇笔记" });
    add("文件夹", "", () => bridge.openFolder(d.jobId));
  } else if (d.state === "error") {
    add("重试", "primary", () => {
      bridge.read({
        url: d.url,
        title: d.title,
        arxivId: d.arxivId,
        paperIndex: d.paperIndex,
        reportFile: d.reportFile,
      });
    });
  }
}

function upsertJob(evt) {
  if (!evt || !evt.jobId) return;
  jobEmptyEl.style.display = "none";
  let rec = rows.get(evt.jobId);
  if (!rec) {
    rec = { el: makeRow(evt), data: {} };
    rows.set(evt.jobId, rec);
  }
  // merge (later events may omit fields like url on phase updates)
  rec.data = { ...rec.data, ...evt };
  const d = rec.data;
  const el = rec.el;

  el.classList.remove("running", "done", "error", "canceled");
  if (d.state === "running" || d.state === "queued") el.classList.add("running");
  else if (d.state) el.classList.add(d.state);

  el.querySelector(".job-phase").textContent =
    d.label || { queued: "排队中", running: "读取中", done: "已生成", error: "失败", canceled: "已取消" }[d.state] || "";

  const translating = d.kind === "translate";
  const pct = d.state === "done"
    ? 100
    : d.state === "queued"
      ? 4
      : translating
        ? (Number.isFinite(d.percent) ? d.percent : null)
        : PHASE_PCT[d.phase];
  if (pct != null) el.querySelector(".job-bar > i").style.width = pct + "%";

  const detailEl = el.querySelector(".job-detail");
  if (!translating && d.detail && (d.state === "running" || d.state === "queued")) {
    detailEl.style.display = "";
    detailEl.textContent = d.detail;
  } else if (d.state === "error") {
    detailEl.style.display = "";
    detailEl.textContent = d.errorText || d.label || "";
  } else {
    detailEl.style.display = "none";
  }

  // Frozen total time on terminal states (the live ticker handles running/queued).
  if (d.state === "done" || d.state === "error" || d.state === "canceled") {
    const ms = d.durationMs != null ? d.durationMs : d.startedAt ? Date.now() - d.startedAt : 0;
    el.querySelector(".job-elapsed").textContent = fmtElapsed(ms);
  }
  // Per-read token usage (present once the result event arrives, i.e. when done).
  const tokEl = el.querySelector(".job-tokens");
  if (tokEl) {
    const line = tokensLine(d.usage, d.costUsd);
    tokEl.textContent = line;
    tokEl.style.display = line ? "" : "none";
  }

  renderActions(rec);
}

// elapsed ticker for active rows
setInterval(() => {
  const now = Date.now();
  rows.forEach((rec) => {
    const d = rec.data;
    const elapsedEl = rec.el.querySelector(".job-elapsed");
    if (d.state === "running" || d.state === "queued") {
      // Translation jobs report run time (durationMs excludes the queue wait),
      // so a running row counts from when it left the queue.
      const since = d.kind === "translate" && d.state === "running" && d.runStartedAt ? d.runStartedAt : d.startedAt;
      elapsedEl.textContent = fmtElapsed(now - (since || now));
    }
  });
}, 1000);

// restore any jobs already in flight (e.g. settings re-opened the shell)
async function restoreJobs() {
  try {
    const jobs = await bridge.listJobs();
    (jobs || []).forEach((j) => upsertJob({ ...j, jobId: j.id }));
  } catch {}
  try {
    const translations = bridge.translateList ? await bridge.translateList() : [];
    (translations || []).forEach((j) => upsertJob(j));
  } catch {}
}

if (bridge && bridge.onProgress) {
  bridge.onProgress((evt) => {
    upsertJob(evt);
    relayToFrame(evt);
    applySearchProgress(evt);
    if (evt && evt.state === "done") onReadJobDone(evt);
  });
}

// Translation progress: sidebar + the report's 翻译 buttons. Reports match by
// paper (baseId), so the button reflects the job from any report; only
// per-paper state is relayed, never output tokens or error details.
function postTranslateView(baseId, view) {
  try {
    const w = frame.contentWindow;
    if (!w || !baseId) return;
    w.postMessage(
      {
        channel: REPORT_RPC_CHANNEL,
        type: "event",
        event: "translate-progress",
        payload: { ...view, baseId },
      },
      "*"
    );
  } catch {}
}

function relayTranslateToFrame(evt) {
  const baseId = cleanBaseArxivId(evt && evt.baseId);
  if (baseId) postTranslateView(baseId, translationJobView(evt));
}

if (bridge && bridge.onTranslateProgress) {
  bridge.onTranslateProgress((evt) => {
    if (!evt || evt.kind !== "translate") return;
    const baseId = cleanBaseArxivId(evt.baseId);
    if (evt.state === "done" && baseId) translatedBaseIds.add(baseId);
    // A managed Zotero item of this paper gets (or replaces) its translation copy.
    if (evt.state === "done" && baseId) triggerZoteroTranslation(baseId, "translation-done");
    upsertJob(evt);
    if (evt.state === "canceled" || evt.state === "error" || evt.state === "done") {
      // A failed or canceled re-run must not hide an existing translation, and
      // older rows of this paper switch from 重试 to 打开译文.
      refreshTranslationCards(baseId, evt);
    } else {
      relayTranslateToFrame(evt);
    }
    if (evt.state === "done") {
      const missing = untranslatedCount(evt.untranslated);
      if (missing) {
        showShellToast(`译文已生成，但有 ${missing} 段未能翻译（保留英文）；可在右侧「阅读任务」点「补译」`, "info");
      } else {
        showShellToast(`译文已生成：${(evt.title || evt.arxivId || "").slice(0, 60)}`, "success");
      }
    } else if (evt.state === "error") {
      showShellToast(`翻译失败：${(evt.errorText || "").slice(0, 120)}`, "error");
    }
  });
}

let appStarted = false;
function startApp() {
  if (appStarted) return;
  appStarted = true;
  loadReports();
  refreshEnv();
  restoreJobs();
  setInterval(refreshEnv, 30000);
}

if (bridge && typeof bridge.onZoteroCredentialsChanged === "function") {
  bridge.onZoteroCredentialsChanged(async (status) => {
    const configured = await reloadZoteroCredentials();
    if (configured) scheduleZoteroReconcile();
    if (select.value) setReport(select.value);
    updateReadZoteroBtn();
    if (indexState === "ready") renderSearch();
    showShellToast(
      configured && status && status.configured !== false
        ? "Zotero 已连接；Add to Zotero 现在可用"
        : "Zotero 已断开；可在设置中重新配置",
      configured ? "success" : "info"
    );
  });
}

// Translation copies that never reached Zotero (the app was closed, or every
// automatic retry failed): check the last two weeks' translations once, in the
// background, a little after startup. Silent unless a paper keeps failing.
let zoteroReconcileTimer = null;
function scheduleZoteroReconcile(delayMs = 30_000) {
  if (!zoteroTranslationSync || typeof zoteroTranslationSync.reconcile !== "function") return;
  if (!bridge || typeof bridge.translateRecent !== "function") return;
  clearTimeout(zoteroReconcileTimer);
  zoteroReconcileTimer = setTimeout(async () => {
    if (!getZoteroSaver()) return;
    let ids = [];
    try {
      ids = await bridge.translateRecent();
    } catch {}
    if (!Array.isArray(ids) || !ids.length) return;
    try {
      const summary = await zoteroTranslationSync.reconcile(ids);
      if (summary && (summary.done || summary.failed || summary.retrying || summary.unavailable || summary.outdated)) {
        logDiag("zotero.reconcile", {
          message: `checked ${summary.eligible}, attached ${summary.done}, retrying ${summary.retrying}, failed ${summary.failed}, outdated ${summary.outdated || 0}, Zotero unavailable for ${summary.unavailable || 0}`,
        });
      }
    } catch (error) {
      logDiag("zotero.reconcile.failed", { message: error && error.message });
    }
  }, delayMs);
}

(async function bootstrapApp() {
  const configured = await reloadZoteroCredentials();
  startApp();
  if (!configured) {
    showShellToast("Zotero 尚未配置；需要时可在设置中粘贴自己的 API key", "info");
  } else {
    scheduleZoteroReconcile();
  }
})();
