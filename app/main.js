// PaperReader — Electron main process.
//
// Serves the bundled static site (app/site) and the app shell over a custom
// `app://` scheme. Live reports run in a unique-origin sandbox and reach the
// shell only through a narrow postMessage RPC. Spawns the selected local AI CLI
// per "帮我读" click via the JobQueue and streams progress to the renderer.

const { app, BrowserWindow, ipcMain, dialog, protocol, net, safeStorage, shell, Menu, clipboard, session } = require("electron");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");

const settings = require("./settings");
const { JobQueue, obsidianNoteUri } = require("./job-queue");
const { readUserCodexProvider, readUserCodexDefaults, resolveCodexHome } = require("./spawn-codex");
const codexModels = require("./codex-models");
const { syncSite } = require("./sync-site");
const { runBackgroundTask } = require("./background-task");
const { arxivIdFromInput, parseArxivAtom } = require("./arxiv-meta");
const { saveArxivPdf, verifySavedPdf, saveLocalPdf } = require("./zotero-linked-store");
const { verifyOneDriveCloudFile } = require("./onedrive-cloud-verify");
const { readZoteroBaseAttachmentPath } = require("./zotero-profile");
const { classifyOpenUrl, isAllowedWebviewSrc, classifyGuestNavigation, NOTE_VIEWER_NAV_RE } = require("./url-routing");
const { windowsOneDriveRoots, isWithinRoot } = require("./onedrive-root");
const { isAllowedReportFrameUrl, prepareAppReportHtml } = require("./report-sandbox");
const { ReportGestureGate, wireReportGestureInput } = require("./report-gesture");
const { createZoteroCredentialStore } = require("./zotero-credentials");
const { verifyZoteroApiKey } = require("./zotero-key-verify");
const { ZoteroPdfQueue } = require("./zotero-pdf-queue");
const { createTranslateService } = require("./translate-service");
const { dirNameFor } = require("./translation-store");
const { isArxivId } = require("./arxiv-source");
const { createNoteView } = require("./note-view");
const vaultFiles = require("./vault-files");
const { createDiagLog, EVENT_RE: DIAG_EVENT_RE } = require("./diag-log");

// Pin the app name so userData (config.json, site-cache) is deterministic —
// otherwise packaged vs `electron .` runs can resolve to different folders
// (PaperReader vs paperreader) and settings appear to "reset".
app.setName("PaperReader");

// One running PaperReader per profile. A second process would share userData
// (settings, Codex jobs, the translation store), and its startup cache sweep
// deletes paper-cache entries, including a running translation's work files.
// The lock is keyed on the userData directory (so after setName), and runs
// with their own --user-data-dir are unaffected.
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

const APP_DIR = __dirname;
const SITE_DIR = path.join(APP_DIR, "site");

let mainWindow = null;
let settingsWindow = null;
let queue = null;
let zoteroCredentialStore = null;
let searchLiveRetryAfter = 0;
let initialSettingsReady = Promise.resolve();
let startupMaintenanceReady = Promise.resolve();
let envProbeCache = null;
let vaultScanCache = null;
let paperCacheDir = null;
let translateService = null;
let noteView = null;
// <userData>/logs/diagnostics.log: failures and automatic retries only.
let diagLog = null;
function diag(event, fields) {
  try {
    if (diagLog) diagLog.write(event, fields);
  } catch {}
}
const zoteroPdfWrites = new ZoteroPdfQueue();
const reportGestureGate = new ReportGestureGate();

// Pages that may call privileged IPC (checked with trustedAppPage).
const SHELL_PAGES = Object.freeze(["app://local/shell.html"]);
const APP_PAGES = Object.freeze(["app://local/shell.html", "app://local/settings.html"]);

const SEARCH_LIVE_RETRY_DELAY_MS = 15000;
const ENV_PROBE_TTL_MS = 60_000;
const VAULT_SCAN_TTL_MS = 30_000;

function cachedBackgroundTask(cacheName, key, task, payload, ttlMs, force = false) {
  const current = cacheName === "env" ? envProbeCache : vaultScanCache;
  if (current && current.key === key) {
    if (current.promise) return current.promise;
    if (!force && Date.now() - current.at < ttlMs) return Promise.resolve(current.value);
  }

  const entry = { key, at: 0, value: null, promise: null };
  const pending = runBackgroundTask(task, payload)
    .then((value) => {
      entry.at = Date.now();
      entry.value = value;
      entry.promise = null;
      return value;
    })
    .catch((error) => {
      if (cacheName === "env" && envProbeCache === entry) envProbeCache = null;
      if (cacheName === "vault" && vaultScanCache === entry) vaultScanCache = null;
      throw error;
    });
  entry.promise = pending;
  if (cacheName === "env") envProbeCache = entry;
  else vaultScanCache = entry;
  return pending;
}

const LIVE_CATALOG_TTL_MS = 2 * 60 * 1000;
const liveCatalogCache = new Map(); // "<kind> <base_url>" -> { at, value }

async function liveCatalog(kind, baseUrl, fetchList, refresh) {
  const key = `${kind} ${baseUrl}`;
  const hit = liveCatalogCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < LIVE_CATALOG_TTL_MS) return hit.value;
  const value = await fetchList();
  if (value) liveCatalogCache.set(key, { at: Date.now(), value });
  else liveCatalogCache.delete(key);
  return value;
}

const netFetch = (url, init) => net.fetch(url, init);

// The upstream a Codex job talks to, as the user's own config.toml selects it
// (a relay table, an `openai_base_url` gateway such as magpie, else the
// signed-in account), and the catalog of models that upstream offers Codex.
async function loadCodexCatalog({ refresh = false } = {}) {
  const codexHome = resolveCodexHome(process.env);
  const provider = readUserCodexProvider(codexHome);
  const defaults = readUserCodexDefaults(codexHome);
  const cache = codexModels.readCodexModelsCache(codexHome);
  const catalog = {
    defaults,
    models: cache ? cache.models : null,
    source: cache ? "codex-cache" : "none",
    cache,
    upstream: { kind: "official", name: "OpenAI（Codex 登录账号）" },
    reachable: true,
  };
  if (provider) {
    const baseUrl = (provider.table && provider.table.base_url) || "";
    catalog.upstream = { kind: "relay", name: (provider.table && provider.table.name) || provider.id, baseUrl };
    if (baseUrl) {
      const relay = await liveCatalog(
        "relay",
        baseUrl,
        () => codexModels.fetchRelayModels(baseUrl, provider.bearerToken || "", { fetchImpl: netFetch }),
        refresh
      );
      if (relay) {
        catalog.models = codexModels.mergeCatalogs(relay.models, cache ? cache.models : []);
        catalog.source = "relay";
      }
    }
  } else if (defaults.openaiBaseUrl) {
    const baseUrl = defaults.openaiBaseUrl;
    const gateway = await liveCatalog(
      "gateway",
      baseUrl,
      () =>
        codexModels.fetchGatewayModels(baseUrl, {
          fetchImpl: netFetch,
          clientVersion: cache ? cache.clientVersion : "",
        }),
      refresh
    );
    const host = new URL(baseUrl).host;
    catalog.upstream = {
      kind: "gateway",
      name: gateway && gateway.vendor === "magpie" ? `magpie（${host}）` : `网关 ${host}`,
      baseUrl,
    };
    if (gateway) {
      catalog.models = codexModels.mergeCatalogs(gateway.models, cache ? cache.models : []);
      catalog.source = "gateway";
    } else {
      catalog.reachable = false;
    }
  }
  return catalog;
}

function chooseCodexModel(s, catalog, excludeModels = []) {
  return codexModels.resolveModelChoice({
    preferredModel: s.codexModel,
    preferredEffort: s.codexReasoningEffort,
    defaultModel: catalog.defaults.model,
    defaultEffort: catalog.defaults.reasoningEffort,
    catalogModels: catalog.models,
    catalogSource: catalog.source,
    // Only a live relay/gateway list proves a model is unavailable; Codex's
    // cache file may have been written by an older CLI that cannot see newer
    // models. After a rejection the catalog is the only sensible source of a
    // fallback.
    trustMissing: catalog.source === "relay" || catalog.source === "gateway" || excludeModels.length > 0,
    excludeModels,
  });
}

function catalogSummary(catalog) {
  return {
    source: catalog.source,
    count: catalog.models ? catalog.models.length : 0,
    fetchedAt: catalog.source === "codex-cache" ? catalog.cache.fetchedAt : "",
    clientVersion: catalog.source === "codex-cache" ? catalog.cache.clientVersion : "",
    reachable: catalog.reachable,
  };
}

// The model/effort a Codex job runs with: the user's preference checked
// against the catalog of whichever upstream Codex is configured for right now.
async function resolveJobModel(s, job = null) {
  const excludeModels = job && Array.isArray(job.excludedModels) ? job.excludedModels : [];
  const catalog = await loadCodexCatalog();
  return {
    ...chooseCodexModel(s, catalog, excludeModels),
    catalog: catalogSummary(catalog),
    upstream: catalog.upstream,
  };
}

function probeEnvironment(current, options = {}) {
  // The cache path is derived by the trusted main process, never by a report or
  // settings payload. Include it only in the worker snapshot so environment
  // preflight can reject a vault that overlaps App userData before a job starts.
  const snapshot = { ...(current || {}), __paperCacheDir: paperCacheDir || "" };
  return cachedBackgroundTask(
    "env",
    JSON.stringify(snapshot),
    "probeEnv",
    snapshot,
    ENV_PROBE_TTL_MS,
    options.force === true
  );
}

function readPapersInBackground(vaultPath, options = {}) {
  const key = typeof vaultPath === "string" ? vaultPath : "";
  return cachedBackgroundTask(
    "vault",
    key,
    "scanReadPapers",
    { vaultPath: key },
    VAULT_SCAN_TTL_MS,
    options.force === true
  );
}

function invalidateEnvironmentCaches() {
  envProbeCache = null;
  vaultScanCache = null;
  if (noteView) noteView.invalidate();
}

function preparePaperCacheDir() {
  const cacheDir = path.join(app.getPath("userData"), "paper-cache");
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(cacheDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("paper-cache is not a safe directory");
  }
  return cacheDir;
}

function linkedPdfErrorReason(error) {
  const code = error && error.code;
  const messages = {
    INVALID_ROOT: "请先在设置中选择与 Zotero 完全一致的链接附件基准目录",
    ZOTERO_PROFILE_UNAVAILABLE: "无法读取 Zotero 当前配置，请确认 Zotero 已安装并配置链接附件基准目录",
    ZOTERO_BASE_UNAVAILABLE: "Zotero 尚未配置 Linked Attachment Base Directory",
    ZOTERO_ROOT_MISMATCH: "PaperReader 目录与 Zotero 的 Linked Attachment Base Directory 不一致，已停止写入",
    INVALID_URL: "仅支持标准的 arXiv PDF 链接",
    HTTP_ERROR: "arXiv PDF 下载失败",
    NOT_PDF: "arXiv 返回的内容不是有效 PDF",
    TOO_LARGE: "PDF 超过 100 MiB 安全上限",
    DOWNLOAD_ABORTED: "PDF 下载超时或已取消",
    DOWNLOAD_INTERRUPTED: "PDF 下载中断，请检查网络后重试",
    UNSAFE_EXISTING_FILE: "目标文件是链接或非普通文件，为避免覆盖已停止",
    DESTINATION_UNAVAILABLE: "无法检查 OneDrive 中的现有附件",
    COMMIT_FAILED: "无法安全写入 OneDrive 链接附件目录",
    CONFIRMATION_TIMEOUT: "等待 OneDrive 云端上传确认超时，请检查同步状态后重试",
    FILE_PROVIDER_COMMAND_FAILED: "无法读取 OneDrive 同步状态",
    FILE_NOT_ACCESSIBLE: "OneDrive 中的附件文件不可访问",
    SYMLINK_NOT_ALLOWED: "OneDrive 附件不能是符号链接",
    NOT_REGULAR_FILE: "OneDrive 附件不是普通文件",
    ABORTED: "等待 OneDrive 云端确认时已取消",
    SAVED_FILE_MISSING: "OneDrive 云端确认后，本地附件已不存在",
    SAVED_FILE_CHANGED: "OneDrive 云端确认后，附件内容发生变化",
    CLOUD_CONFIRM_UNAVAILABLE: "当前系统无法可靠确认 OneDrive 云端提交，已停止创建 Zotero 元数据",
    HASH_CONFLICT: "OneDrive 中已有同名但内容不同的文件，已停止写入",
    NO_TRANSLATION: "还没有这篇论文的本地中文译文",
    TRANSLATION_BUSY: "译文正在生成或补译，完成后会自动存入 Zotero",
    SOURCE_UNAVAILABLE: "本地译文文件无法读取",
    SOURCE_CHANGED: "复制期间本地译文发生变化，请重试",
    SOURCE_NOT_PDF: "本地译文文件不是有效 PDF",
    INVALID_ID: "无效的论文编号",
    INVALID_FILENAME: "译文附件文件名无效",
    UNSUPPORTED_BUILD: "当前 App 版本不支持存入译文，请重启 App",
  };
  return messages[code] || ((error && error.message) || String(error));
}

function realConfiguredRoot(configuredRoot) {
  try {
    return fs.realpathSync(configuredRoot || "");
  } catch (cause) {
    const error = new Error("The configured OneDrive root is unavailable", { cause });
    error.code = "INVALID_ROOT";
    throw error;
  }
}

function resolveMacOneDriveRoot(configuredRoot) {
  const realRoot = realConfiguredRoot(configuredRoot);
  const cloudStorage = path.join(app.getPath("home"), "Library", "CloudStorage");
  const relative = path.relative(cloudStorage, realRoot);
  const provider = relative.split(path.sep)[0];
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    !/^OneDrive(?:-|$)/i.test(provider)
  ) {
    const error = new Error("The configured root is not inside a macOS OneDrive File Provider domain");
    error.code = "INVALID_ROOT";
    throw error;
  }
  return realRoot;
}

function resolveWindowsOneDriveRoot(configuredRoot) {
  const realRoot = realConfiguredRoot(configuredRoot);
  for (const candidate of windowsOneDriveRoots()) {
    let realCandidate;
    try {
      realCandidate = fs.realpathSync(candidate);
    } catch {
      continue; // stale env var for a removed account
    }
    if (isWithinRoot(realCandidate, realRoot)) return realRoot;
  }
  const error = new Error("The configured root is not inside this account's OneDrive sync folder");
  error.code = "INVALID_ROOT";
  throw error;
}

// The single funnel every Zotero linked-attachment path goes through. Only
// platforms with a trusted cloud-state confirmation adapter may resolve a
// root; everything else fails closed before any write is attempted.
function resolveOneDriveRoot(configuredRoot) {
  if (process.platform === "darwin") return resolveMacOneDriveRoot(configuredRoot);
  if (process.platform === "win32") return resolveWindowsOneDriveRoot(configuredRoot);
  const error = new Error("OneDrive cloud confirmation is unavailable on this platform");
  error.code = "CLOUD_CONFIRM_UNAVAILABLE";
  throw error;
}

function zoteroProfileLookupOptions() {
  return {
    homeDir: app.getPath("home"),
    appDataDir: process.platform === "win32" ? app.getPath("appData") : undefined,
  };
}

function samePlatformPath(left, right) {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function resolveVerifiedZoteroRoot(configuredRoot) {
  const appRoot = resolveOneDriveRoot(configuredRoot);
  const zoteroConfigured = readZoteroBaseAttachmentPath(zoteroProfileLookupOptions());
  const zoteroRoot = resolveOneDriveRoot(zoteroConfigured);
  if (!samePlatformPath(appRoot, zoteroRoot)) {
    const error = new Error("PaperReader and Zotero attachment roots do not match");
    error.code = "ZOTERO_ROOT_MISMATCH";
    throw error;
  }
  return appRoot;
}

// ----- custom app:// scheme -----
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

const LIVE_DEFAULT = "https://robotics-paper-daily.github.io";

function liveBase() {
  const s = settings.load();
  const b = s.liveBase !== undefined ? s.liveBase : LIVE_DEFAULT;
  return (b || "").replace(/\/$/, "");
}

// Only the daily *data* is pulled live (so the app always shows the latest
// papers without a git pull). App code stays local/bundled and each user's
// Zotero key lives in the OS-protected local credential store.
function isLiveData(rel) {
  return (
    rel === "site/reports.json" ||
    rel === "site/search_index.json" ||
    /^site\/search_index\/(?:manifest|\d{4}-\d{2}(?:-\d{3})?)\.json$/.test(rel) ||
    /^site\/daily_html\/[^/]+\.html$/.test(rel)
  );
}

function guessType(p) {
  if (/\.html?$/i.test(p)) return "text/html; charset=utf-8";
  if (/\.json$/i.test(p)) return "application/json; charset=utf-8";
  if (/\.js$/i.test(p)) return "text/javascript; charset=utf-8";
  if (/\.css$/i.test(p)) return "text/css; charset=utf-8";
  return "application/octet-stream";
}

function preparedReportResponse(raw, sub) {
  const prepared = prepareAppReportHtml(raw);
  return new Response(prepared.body, {
    headers: {
      "content-type": guessType(sub),
      "content-security-policy": prepared.csp,
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

// Live-first for daily data: fetch GitHub Pages, cache to userData, fall back to
// that cache then the bundled snapshot when offline.
async function serveSiteLive(rel, requestSearch = "") {
  const sub = rel.slice("site/".length); // reports.json | daily_html/x.html
  const isHtml = /\.html?$/i.test(sub);
  const isSearchData = sub === "search_index.json" || sub.startsWith("search_index/");
  const isLegacySearch = sub === "search_index.json";
  const base = liveBase();
  const cacheFile = path.join(app.getPath("userData"), "site-cache", sub);
  const bundled = path.join(APP_DIR, rel);

  const canTryLive = base && (!isSearchData || isLegacySearch || Date.now() >= searchLiveRetryAfter);
  if (canTryLive) {
    try {
      // Search data can be tens of MB; give both legacy and sharded files more time.
      const timeoutMs = sub === "search_index/manifest.json"
        ? 10000
        : isSearchData && Date.now() < searchLiveRetryAfter
          ? 10000
          : isSearchData
            ? 120000
            : 6000;
      const res = await net.fetch(base + "/" + sub + requestSearch, {
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        if (isSearchData) searchLiveRetryAfter = 0;
        const body = Buffer.from(await res.arrayBuffer());
        // Validate and harden before replacing a known-good cache entry. The
        // cache stores raw data; every response receives a fresh CSP nonce.
        const reportResponse = isHtml ? preparedReportResponse(body, sub) : null;
        try {
          fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
          fs.writeFileSync(cacheFile, body);
        } catch {}
        return reportResponse || new Response(body, { headers: { "content-type": guessType(sub) } });
      }
      if (isSearchData) searchLiveRetryAfter = Date.now() + SEARCH_LIVE_RETRY_DELAY_MS;
    } catch {
      if (isSearchData) searchLiveRetryAfter = Date.now() + SEARCH_LIVE_RETRY_DELAY_MS;
      /* offline / error → fall through to cache/bundle */
    }
  }
  for (const f of [cacheFile, bundled]) {
    try {
      if (fs.existsSync(f)) {
        const body = fs.readFileSync(f);
        return isHtml
          ? preparedReportResponse(body, sub)
          : new Response(body, { headers: { "content-type": guessType(sub) } });
      }
    } catch {}
  }
  return new Response("not found", { status: 404 });
}

// app://local/translations/<token>/<zh.pdf|original.pdf>: finished local
// translations under <userData>/translations. Each output is addressed by an
// unguessable per-translation token, never by arXiv id or path.
const TRANSLATION_FILE_RE = /^translations\/([a-f0-9]{32})\/(zh\.pdf|original\.pdf)$/;

async function serveTranslationFile(rel) {
  const match = TRANSLATION_FILE_RE.exec(rel);
  const file = match && translateService ? translateService.resolveFile(match[1], match[2]) : null;
  if (!file) return new Response("not found", { status: 404 });
  const res = await net.fetch(pathToFileURL(file).toString());
  return new Response(res.body, {
    status: res.status,
    headers: {
      "content-type": "application/pdf",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function registerAppProtocol() {
  protocol.handle("app", (request) => {
    let rel;
    let requestUrl;
    try {
      requestUrl = new URL(request.url);
      rel = decodeURIComponent(requestUrl.pathname);
    } catch {
      return new Response("bad url", { status: 400 });
    }
    rel = rel.replace(/^\/+/, "");
    const filePath = path.normalize(path.join(APP_DIR, rel));
    const appRelative = path.relative(APP_DIR, filePath);
    if (
      !appRelative ||
      appRelative === ".." ||
      appRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(appRelative)
    ) {
      return new Response("forbidden", { status: 403 });
    }
    if (rel.startsWith("site/") && isLiveData(rel)) return serveSiteLive(rel, requestUrl.search);
    if (rel.startsWith("translations/")) return serveTranslationFile(rel);
    // In-app note reader: vault files only through per-note tokens (note-view.js).
    if (rel.startsWith("notes/")) return noteView ? noteView.handle(rel, request.method) : new Response("not found", { status: 404 });
    return net.fetch(pathToFileURL(filePath).toString());
  });
}

// In dev (unpacked), make sure app/site exists by snapshotting the sibling repo.
// In a packaged build the snapshot is bundled, so this is a no-op.
function ensureSite() {
  const requiredSnapshotFiles = [
    path.join(SITE_DIR, "reports.json"),
    path.join(SITE_DIR, "js", "search-index.js"),
  ];
  if (app.isPackaged && requiredSnapshotFiles.every((file) => fs.existsSync(file))) return;
  try {
    syncSite(path.join(APP_DIR, ".."), SITE_DIR);
  } catch (e) {
    console.error("[main] site sync failed:", e);
  }
}

// Fill empty vault/CLI paths from detected defaults on first run. Discovery can
// invoke login shells, so it runs in a worker while the main window is already
// free to paint and process input.
async function firstRunInit() {
  let s = settings.load();
  let d = {};
  const chooseFreshProvider = !settings.providerConfigured();
  const selectedCliMissing = s.provider === "codex"
    ? !s.codexPath
    : s.provider === "claude"
      ? !s.claudePath
      : !s.traePath;
  if (!s.vaultPath || selectedCliMissing || chooseFreshProvider) {
    try {
      d = await runBackgroundTask("detectDefaults");
    } catch (error) {
      console.error("[main] default environment detection failed:", error && error.message);
    }
  }
  const patch = {};
  if (chooseFreshProvider) {
    // Prefer the public Codex path, then Claude, and use Trae only when it is
    // the sole detected provider. With none installed, keep Codex as the
    // documented onboarding default. Explicit existing choices are untouched.
    patch.provider = d.codexPath
      ? "codex"
      : d.claudePath
        ? "claude"
        : d.traePath
          ? "trae"
          : "codex";
  }
  if (!s.vaultPath && d.vaultPath) patch.vaultPath = d.vaultPath;
  if (!s.codexPath && d.codexPath) patch.codexPath = d.codexPath;
  if (!s.claudePath && d.claudePath) patch.claudePath = d.claudePath;
  if (!s.traePath && d.traePath) patch.traePath = d.traePath;
  if (
    !s.zoteroLinkedAttachmentRoot &&
    (process.platform === "darwin" || process.platform === "win32")
  ) {
    try {
      const detected = readZoteroBaseAttachmentPath(zoteroProfileLookupOptions());
      patch.zoteroLinkedAttachmentRoot = resolveOneDriveRoot(detected);
    } catch {
      // Zotero/OneDrive is optional; Settings will show an actionable status.
    }
  }
  if (!Object.keys(patch).length) return s;
  try {
    const merged = settings.merge(patch);
    invalidateEnvironmentCaches();
    return merged;
  } catch (e) {
    console.error("[main] first-run settings init failed:", e);
    return s;
  }
}

// http(s) URLs (links / window.open from the report iframe or a webview) go to
// an in-app tab. Custom/file schemes fail closed: an untrusted report must not
// launch or write through OS protocol handlers. Trusted Obsidian actions use
// their dedicated, validated IPC paths instead.
function routeOpenUrl(url) {
  if (classifyOpenUrl(url) === "web") {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("open-tab", url);
  }
  return { action: "deny" };
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: "PaperReader",
    backgroundColor: "#f8fafc",
    webPreferences: {
      preload: path.join(APP_DIR, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true, // external links open as in-app <webview> tabs
    },
  });
  mainWindow.loadURL("app://local/shell.html");

  // A preload remains attached if a top-level page navigates. Keep the
  // privileged bridge confined to our immutable shell and route external
  // navigation through the existing in-app browser path.
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url === "app://local/shell.html") return;
    event.preventDefault();
    routeOpenUrl(url);
  });

  // A direct report WindowProxy is part of the RPC caller check. Do not let
  // that browsing context navigate to an arbitrary opaque-origin page and
  // retain the same identity. Date changes are the only allowed subframe
  // navigation and invalidate any pending physical-input grant.
  mainWindow.webContents.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) return;
    const parent = details.frame && details.frame.parent;
    if (parent && parent.url === "app://local/shell.html" && isAllowedReportFrameUrl(details.url)) {
      reportGestureGate.reset();
      return;
    }
    details.preventDefault();
  });

  // These events originate below the renderer's JavaScript event-dispatch
  // layer. Programmatic `.click()` therefore cannot mint a gesture, and the
  // gate consumes at most one privileged report action per physical input.
  wireReportGestureInput(mainWindow.webContents, reportGestureGate);

  // Route window.open / target=_blank (from the report iframe) to in-app tabs
  // instead of native windows.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => routeOpenUrl(url));
  // Harden the <webview> guests: no preload, no node integration, renderer
  // sandbox on, and only web pages or the two in-app reader pages may load.
  mainWindow.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    if (!isAllowedWebviewSrc(String((params && params.src) || ""))) event.preventDefault();
  });
  mainWindow.on("closed", () => {
    reportGestureGate.reset();
    mainWindow = null;
  });

  // Headless smoke test: PAPERREADER_SMOKE=<png path> captures the rendered
  // window (shell + report iframe + read buttons) after load, then quits.
  if (process.env.PAPERREADER_SMOKE) {
    mainWindow.webContents.once("did-finish-load", () => {
      (async () => {
        const wc = mainWindow.webContents;
        let reportFrame = null;
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        const PROBE = `(() => {
            const f = document.getElementById('report-frame');
            const sb = document.querySelector('#job-list .job');
            return {
              iframeSrc: f ? (f.getAttribute('src')||'').split('/').pop() : null,
              sandbox: f ? f.getAttribute('sandbox') : null,
              reportReady: !!(f && f.dataset.reportReady === 'true'),
              sidebarPhase: sb ? (sb.querySelector('.job-phase')||{}).textContent : null,
              privilegedBridgeInMainFrame: typeof window.paperBridge,
            };
          })()`;
        try {
          await delay(2500);
          await delay(4500);
          console.log("[smoke] probe:", JSON.stringify(await wc.executeJavaScript(PROBE)));
          reportFrame = wc.mainFrame.frames.find((candidate) =>
            /\/site\/daily_html\/[^/]+\.html(?:\?|$)/.test(candidate.url || "")
          );
          if (reportFrame) {
            const sandboxProbe = await reportFrame.executeJavaScript(`(() => {
                const blocked = (read) => {
                  try { return read(); } catch (error) { return 'blocked:' + error.name; }
                };
                return {
                  serializedOrigin: location.origin,
                  preloadBridge: typeof window.paperBridge,
                  rpcReady: !!window.PaperReaderReportBridge,
                  remoteCode: {
                    tailwind: typeof window.tailwind,
                    framerMotion: typeof window.Motion,
                    sparkMd5: typeof window.SparkMD5,
                    jsZip: typeof window.JSZip,
                  },
                  parentBridge: blocked(() => typeof window.parent.paperBridge),
                  parentDocument: blocked(() => typeof window.parent.document.body),
                };
              })()`);
            console.log("[smoke] sandbox:", JSON.stringify(sandboxProbe));
            const rpcProbe = await reportFrame.executeJavaScript(`(async () => {
                const bridge = window.PaperReaderReportBridge;
                const jobs = await bridge.listJobs();
                let forbidden = null;
                let noGesture = null;
                try {
                  await bridge.request('settings:get', {});
                } catch (error) {
                  forbidden = error && error.message;
                }
                try {
                  await bridge.request('zotero:add', {
                    reportFile: location.pathname.split('/').pop(),
                    paper: {
                      title: 'Gesture smoke probe',
                      summary: '',
                      url: 'https://arxiv.org/abs/2608.01201v1',
                      authors: [],
                      keywords: [],
                      date: '2026-08-10',
                    },
                  });
                } catch (error) {
                  noGesture = { code: error && error.code, message: error && error.message };
                }
                return { jobCount: Array.isArray(jobs) ? jobs.length : null, forbidden, noGesture };
              })()`);
            console.log("[smoke] report-rpc:", JSON.stringify(rpcProbe));
            const beforeNavigationUrl = reportFrame.url;
            await reportFrame.executeJavaScript(
              `location.href = 'https://example.com/paperreader-report-escape-probe'`
            );
            await delay(250);
            console.log(
              "[smoke] report-navigation:",
              JSON.stringify({
                locked: reportFrame.url === beforeNavigationUrl,
                url: reportFrame.url,
              })
            );
          }
          // New chrome (refresh / calendar popover / search panel) sanity probe.
          if (process.env.PAPERREADER_SMOKE_UI) {
            const ui = await wc.executeJavaScript(`(() => {
                const out = {};
                out.calendarLoaded = typeof window.PRCalendar !== 'undefined';
                out.miniSearchLoaded = typeof window.MiniSearch !== 'undefined';
                out.zoteroSaveLoaded = typeof window.ZoteroSave !== 'undefined';
                out.hasSearchBtn = !!document.getElementById('btn-search');
                out.hasRefreshBtn = !!document.getElementById('btn-refresh');
                const pill = document.getElementById('date-pill-btn'); if (pill) pill.click();
                const pop = document.getElementById('date-popover');
                out.calOpen = !!pop && pop.classList.contains('open');
                out.calReportDays = document.querySelectorAll('#date-popover .dp-cell.has, #date-popover .dp-cell.sel').length;
                out.calTitle = (document.querySelector('#date-popover .dp-title')||{}).textContent || null;
                if (pill) pill.click();
                const sb = document.getElementById('btn-search'); if (sb) sb.click();
                const so = document.getElementById('search-overlay');
                out.searchOpen = !!so && getComputedStyle(so).display !== 'none';
                out.hasSearchInput = !!document.getElementById('search-input');
                const sc = document.getElementById('search-close'); if (sc) sc.click();
                return out;
              })()`);
            console.log("[smoke] ui:", JSON.stringify(ui));
          }
          // Optional linked-file IPC probe. Point this at an arXiv version that
          // already exists to exercise preload -> IPC -> Electron net.fetch ->
          // OneDrive verification without creating or overwriting a file.
          if (process.env.PAPERREADER_SMOKE_ZOTERO) {
            const source = JSON.stringify(process.env.PAPERREADER_SMOKE_ZOTERO);
            const linked = await wc.executeJavaScript(
              `window.paperBridge.zoteroWriteLinkedPdf({ sourceUrl: ${source} })`
            );
            console.log(
              "[smoke] zotero-linked:",
              JSON.stringify({
                ok: !!(linked && linked.ok),
                state: linked && linked.state,
                filename: linked && linked.filename,
                zoteroPath: linked && linked.zoteroPath,
                cloudConfirmed: linked && linked.cloudConfirmed,
                code: linked && linked.code,
              })
            );
          }
          // Render a synthetic finished job through the real IPC path to verify
          // the frozen total time + per-read token line render.
          if (process.env.PAPERREADER_SMOKE_TOKENS) {
            const fake = {
              jobId: "job_smoke",
              title: "SMOKE token render test",
              state: "done",
              phase: "done",
              label: "已生成",
              startedAt: Date.now() - 154000,
              durationMs: 154000,
              usage: { input: 2100, output: 48000, cacheRead: 1200000, cacheCreate: 30000 },
              costUsd: 3.4,
            };
            mainWindow.webContents.send("paper:progress", fake);
            await delay(600);
            const row = await wc.executeJavaScript(`(() => {
                const j = document.querySelector('#job-list .job');
                if (!j) return { found: false };
                const tk = j.querySelector('.job-tokens');
                return {
                  found: true,
                  phase: (j.querySelector('.job-phase')||{}).textContent,
                  elapsed: (j.querySelector('.job-elapsed')||{}).textContent,
                  tokens: tk ? tk.textContent : null,
                  tokensShown: !!(tk && getComputedStyle(tk).display !== 'none'),
                };
              })()`);
            console.log("[smoke] tokens:", JSON.stringify(row));
          }
          // Click the FIRST IDLE 帮我读 (skip 已读/已生成/读取中/失败) so we actually
          // spawn a read — clicking a 已读 button would only open its note.
          const PICK_IDLE = `(() => ({ ok: false, reason: 'sandboxed-report-use-manual-click' }))()`;
          if (process.env.PAPERREADER_SMOKE_CLICK) {
            console.log("[smoke] clicked idle read button:", JSON.stringify(await wc.executeJavaScript(PICK_IDLE)));
            await delay(22000); // let init + a phase or two stream in
            console.log("[smoke] after-click:", JSON.stringify(await wc.executeJavaScript(PROBE)));
          }
          // Full end-to-end: spawn a real read, poll the JobQueue (main process)
          // to completion, then exercise openInObsidian — automated e2e check.
          if (process.env.PAPERREADER_SMOKE_FULL) {
            console.log("[smoke] full-read clicked:", JSON.stringify(await wc.executeJavaScript(PICK_IDLE)));
            const deadline = Date.now() + 18 * 60 * 1000; // under the 20-min watchdog
            let job = null, lastKey = "";
            while (Date.now() < deadline) {
              await delay(5000);
              const snap = queue.snapshot();
              job = snap.length ? snap[snap.length - 1] : null;
              if (job) {
                const key = `${job.state}/${job.phase}/${job.label}`;
                if (key !== lastKey) {
                  console.log("[smoke] job:", JSON.stringify({ state: job.state, phase: job.phase, label: job.label }));
                  lastKey = key;
                }
                if (job.state === "done" || job.state === "error") break;
              }
            }
            console.log("[smoke] final job:", JSON.stringify(job));
            if (job && job.state === "done") {
              console.log("[smoke] folderPath:", job.folderPath);
              console.log("[smoke] openInObsidian:", JSON.stringify(queue.openInObsidian(job.id)));
            }
          }
          // Verify report scroll is preserved across a tab switch: scroll the
          // report, open a background tab, switch to it and back home, then check
          // the report's inner scrollY was restored (regression guard for the
          // display:none scroll reset).
          if (process.env.PAPERREADER_SMOKE_SCROLL) {
            if (!reportFrame) throw new Error("report frame unavailable for scroll smoke");
            const before = await reportFrame.executeJavaScript(`(async () => {
                scrollTo(0, 600);
                await new Promise((resolve) => setTimeout(resolve, 150));
                return scrollY;
              })()`);
            // Exercise the report's real popup route without crossing the
            // unique-origin boundary from shell JavaScript.
            await reportFrame.executeJavaScript(
              `window.open('https://example.com/', '_blank'); true`
            );
            await delay(1500);
            await wc.executeJavaScript(`(() => {
                const firstTab = document.querySelector('#tabbar .tab:not(.home)');
                if (firstTab) firstTab.click();
                return !!firstTab;
              })()`);
            await delay(600);
            await wc.executeJavaScript(
              `document.getElementById('tab-home').click(); true`
            );
            await delay(600);
            const after = await reportFrame.executeJavaScript("scrollY");
            const res = { before, after, preserved: Math.abs(before - after) <= 2 };
            console.log("[smoke] scroll-preserve:", JSON.stringify(res));
          }
          // Verify in-app tabs: a window.open from the report must create a
          // background tab, NOT a native window.
          if (process.env.PAPERREADER_SMOKE_TAB) {
            await wc.executeJavaScript(
              `(() => { const f = document.getElementById('report-frame'); (f.contentWindow || window).open('https://example.com/','_blank'); return true; })()`
            );
            await delay(2000);
            const tabInfo = await wc.executeJavaScript(
              `(() => ({ tabs: document.querySelectorAll('#tabbar .tab').length, hasNew: !!document.querySelector('#tabbar .tab.has-new'), navHidden: document.getElementById('nav').classList.contains('view-hidden'), dateLabel: (document.getElementById('date-label')||{}).textContent, reportHidden: document.getElementById('report-frame').classList.contains('view-hidden') }))()`
            );
            console.log("[smoke] tabs:", JSON.stringify(tabInfo), "windows:", BrowserWindow.getAllWindows().length);
            console.log("[smoke] report-after-tab:", JSON.stringify(await wc.executeJavaScript(PROBE)));
          }
          // Real-app local translation: click a report 翻译 button with genuine
          // input events (so the one-shot gesture gate applies), follow the job
          // to completion, then click 译文 to open the side-by-side reader tab.
          // PAPERREADER_SMOKE_TRANSLATE=<YYYY_MM_DD.html>#<paper index>
          if (process.env.PAPERREADER_SMOKE_TRANSLATE) {
            const [reportName, indexText] = String(process.env.PAPERREADER_SMOKE_TRANSLATE).split("#");
            const paperIndex = Math.max(0, parseInt(indexText || "0", 10) || 0);
            if (/^\d{4}_\d{2}_\d{2}\.html$/.test(reportName || "")) {
              await wc.executeJavaScript(`setReport(${JSON.stringify(reportName)}); true`);
              await delay(7000);
            }
            const reportTarget = () =>
              wc.mainFrame.frames.find((candidate) => /\/site\/daily_html\/[^/]+\.html(?:\?|$)/.test(candidate.url || ""));
            const BUTTON_PROBE = `(() => {
                const btn = document.querySelector('.translate-btn[data-paper-index="${paperIndex}"]');
                if (!btn) return null;
                btn.scrollIntoView({ block: "center" });
                const r = btn.getBoundingClientRect();
                let url = "";
                try { url = (JSON.parse(document.getElementById("papers-data").textContent)[${paperIndex}] || {}).url || ""; } catch {}
                return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: btn.textContent.trim(), state: btn.dataset.trState || "", url };
              })()`;
            const clickTranslateButton = async (label) => {
              const target = reportTarget();
              if (!target) throw new Error("report frame unavailable for translate smoke");
              await target.executeJavaScript(BUTTON_PROBE);
              await delay(500);
              const inner = await target.executeJavaScript(BUTTON_PROBE);
              if (!inner) throw new Error("translate button not found");
              const outer = await wc.executeJavaScript(
                `(() => { const r = document.getElementById('report-frame').getBoundingClientRect(); return { x: r.left, y: r.top }; })()`
              );
              const x = Math.round(outer.x + inner.x);
              const y = Math.round(outer.y + inner.y);
              mainWindow.focus();
              wc.focus();
              // The report is a cross-process (sandboxed) iframe: sendInputEvent
              // reaches only the top frame, so click through the DevTools
              // protocol, which routes input like a real mouse.
              let via = "cdp";
              try {
                if (!wc.debugger.isAttached()) wc.debugger.attach("1.3");
                await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
                await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
                await wc.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
              } catch (error) {
                via = `sendInputEvent (cdp failed: ${error && error.message})`;
                wc.sendInputEvent({ type: "mouseMove", x, y });
                wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
                wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
              }
              console.log(`[smoke] ${label}:`, JSON.stringify({ ...inner, x, y, via, focused: mainWindow.isFocused() }));
              await delay(1500);
              const after = await target.executeJavaScript(`(() => {
                  const btn = document.querySelector('.translate-btn[data-paper-index="${paperIndex}"]');
                  const tray = document.getElementById("toast-tray");
                  return { state: btn ? btn.dataset.trState || "" : null, text: btn ? btn.textContent.trim() : null, toast: tray ? tray.innerText.trim().slice(0, 200) : "" };
                })()`);
              const activation = await wc.executeJavaScript(
                `({ hasBeenActive: navigator.userActivation.hasBeenActive, isActive: navigator.userActivation.isActive })`
              );
              console.log(`[smoke] ${label} result:`, JSON.stringify({ ...after, shellActivation: activation }));
              return inner;
            };
            const clicked = await clickTranslateButton("translate-click");
            await delay(4000);
            if (!translateService || !translateService.list().length) {
              const arxivId = arxivIdFromInput(clicked.url || "");
              console.log("[smoke] gesture click did not start a job; starting directly:", arxivId);
              console.log("[smoke] direct start:", JSON.stringify(await translateService.start({ arxivId, title: "smoke" })));
            }
            const deadline = Date.now() + 25 * 60 * 1000;
            let job = null;
            let lastKey = "";
            while (Date.now() < deadline) {
              await delay(3000);
              const snap = translateService ? translateService.list() : [];
              job = snap.length ? snap[snap.length - 1] : null;
              if (!job) continue;
              const key = `${job.state}/${job.phase}/${job.label}`;
              if (key !== lastKey) {
                console.log("[smoke] translate job:", JSON.stringify({ state: job.state, phase: job.phase, label: job.label, percent: job.percent }));
                lastKey = key;
              }
              if (["done", "error", "canceled"].includes(job.state)) break;
            }
            console.log("[smoke] translate final:", JSON.stringify(job && { ...job, token: job.token ? "<redacted>" : "" }));
            if (job && job.state === "done") {
              await delay(2000);
              const doneButton = await clickTranslateButton("open-click");
              await delay(8000);
              let tabs = await wc.executeJavaScript(
                `(() => [...document.querySelectorAll('#tabbar .tab')].map((t) => t.textContent.trim()))()`
              );
              if (tabs.length < 2) {
                // The gesture gate needs a focused window; Windows may refuse a
                // background test process the foreground. Open the reader the
                // way the sidebar's 打开译文 does, then check it the same way.
                await wc.executeJavaScript(`openTranslationForArxiv(${JSON.stringify(job.arxivId)}); true`);
                await delay(8000);
                tabs = await wc.executeJavaScript(
                  `(() => [...document.querySelectorAll('#tabbar .tab')].map((t) => t.textContent.trim()))()`
                );
                console.log("[smoke] open fallback (window not focused): opened from the shell");
              }
              console.log("[smoke] tabs after open:", JSON.stringify({ button: doneButton.text, tabs }));
              // Exercise the reader inside the real shell: side-by-side layout,
              // then a scroll of the translation pane (sync scroll follows).
              const { webContents: allContents } = require("electron");
              const viewer = allContents
                .getAllWebContents()
                .find((c) => /^app:\/\/local\/translate-viewer\.html\?/.test(c.getURL() || ""));
              if (viewer) {
                const state = await viewer.executeJavaScript(`(async () => {
                    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
                    const split = document.querySelector('[data-layout="split"]');
                    if (split) split.click();
                    await pause(2500);
                    const zh = document.getElementById("tv-scroll-zh");
                    const orig = document.getElementById("tv-scroll-orig");
                    const before = { zh: zh ? zh.scrollTop : null, orig: orig ? orig.scrollTop : null };
                    if (zh) zh.scrollTop += 600;
                    await pause(800);
                    return {
                      title: document.title,
                      layout: document.querySelector('[data-layout].active, [data-layout][aria-pressed="true"]')?.dataset.layout || null,
                      zhStatus: document.getElementById("tv-status-zh")?.dataset.status || null,
                      origStatus: document.getElementById("tv-status-orig")?.dataset.status || null,
                      pages: [document.getElementById("tv-page-zh")?.textContent, document.getElementById("tv-page-orig")?.textContent],
                      before,
                      after: { zh: zh ? zh.scrollTop : null, orig: orig ? orig.scrollTop : null },
                    };
                  })()`);
                console.log("[smoke] viewer:", JSON.stringify(state));
              } else {
                console.log("[smoke] viewer: webContents not found");
              }
            }
          }
          // In-app note reader. PAPERREADER_SMOKE_NOTE="<date>/<title>/<title>"
          // (vault-relative, no .md). Read-only unless PAPERREADER_SMOKE_NOTE_WRITE=1,
          // which toggles 已读 twice and checks the file is byte-identical after.
          if (process.env.PAPERREADER_SMOKE_NOTE) {
            const { webContents: allContents } = require("electron");
            const crypto = require("crypto");
            const noteRel = String(process.env.PAPERREADER_SMOKE_NOTE);
            const findGuest = () =>
              allContents
                .getAllWebContents()
                .find((c) => c.getType() === "webview" && /^app:\/\/local\/note-viewer\.html\?n=/.test(c.getURL() || ""));
            const tabCount = () => wc.executeJavaScript(`document.querySelectorAll('#tabbar .tab').length`);
            const waitFor = async (read, ok, tries = 80) => {
              let value;
              for (let i = 0; i < tries; i++) {
                value = await Promise.resolve().then(read).catch(() => undefined);
                if (ok(value)) return value;
                await delay(250);
              }
              return value;
            };
            const tabsBefore = await tabCount();
            const opened = await wc.executeJavaScript(`openNoteFromShell(${JSON.stringify({ rel: noteRel })})`);
            const guest = await waitFor(findGuest, Boolean, 40);
            if (!guest) throw new Error("note guest not found");
            const guestState = () => guest.executeJavaScript(`document.documentElement.dataset.state || ""`);
            await waitFor(guestState, (s) => s === "ready" || s === "error");
            const probe = await guest.executeJavaScript(`(() => {
                const d = document.documentElement.dataset;
                const imgs = [...document.images];
                return {
                  origin: location.origin,
                  process: typeof process,
                  require: typeof require,
                  paperBridge: typeof paperBridge,
                  state: d.state || "",
                  cspViolations: Number(d.cspViolations || 0),
                  katex: document.querySelectorAll(".katex").length,
                  images: imgs.length,
                  imagesLoaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length,
                  imagesBroken: imgs.filter((i) => i.complete && i.naturalWidth === 0).length,
                  callouts: document.querySelectorAll(".callout").length,
                  mermaidBlocks: document.querySelectorAll(".mermaid-block").length,
                };
              })()`);
            const nav = await wc.executeJavaScript(`(() => {
                const read = document.getElementById("nav-read");
                return {
                  navUrlStartsWithNote: document.getElementById("nav-url").textContent.startsWith("笔记 · "),
                  read: read.hidden ? null : read.textContent.trim(),
                  ext: document.getElementById("nav-ext").textContent.trim(),
                };
              })()`);
            console.log("[smoke] note:", JSON.stringify({ opened, tabsBefore, tabsAfter: await tabCount(), probe, nav }));

            // Open the first folded callout (where the note template keeps its
            // diagrams) with a real click through the guest's DevTools protocol.
            const hasSummary = await guest.executeJavaScript(`(() => {
                const all = [...document.querySelectorAll("details.callout:not([open]) > summary")];
                const el = all.find((s) => s.parentElement.querySelector(".mermaid-block")) || all[0];
                if (!el) return null;
                el.setAttribute("data-smoke-target", "1");
                el.scrollIntoView({ block: "center" });
                return { withMermaid: !!el.parentElement.querySelector(".mermaid-block") };
              })()`);
            let mermaid = null;
            if (hasSummary) {
              await delay(700);
              const at = await guest.executeJavaScript(`(() => {
                  const r = document.querySelector('[data-smoke-target="1"]').getBoundingClientRect();
                  return { x: Math.round(r.left + Math.min(40, r.width / 2)), y: Math.round(r.top + r.height / 2) };
                })()`);
              try {
                if (!guest.debugger.isAttached()) guest.debugger.attach("1.3");
                await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
                await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
                await guest.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
              } catch (error) {
                console.log("[smoke] note callout click failed:", error && error.message);
              }
              const rendered = await waitFor(
                () => guest.executeJavaScript(`Number(document.documentElement.dataset.mermaidRendered || 0)`),
                (n) => !hasSummary.withMermaid || n >= 1,
                40
              );
              mermaid = { ...hasSummary, rendered };
            }

            const pdfButton = await guest.executeJavaScript(`(() => {
                const b = [...document.querySelectorAll("button")].find((x) => /原文/.test(x.textContent || "") && !x.disabled);
                if (!b) return false;
                b.click();
                return true;
              })()`);
            const pdfReady = pdfButton
              ? await waitFor(() => guest.executeJavaScript(`document.documentElement.dataset.pdfReady || ""`), (v) => v === "1")
              : "no-enabled-button";

            // The guest cannot reach the shell page, and its popups become tabs.
            const beforeUrl = guest.getURL();
            await guest.executeJavaScript(`location.href = "app://local/shell.html"; true`).catch(() => {});
            await delay(700);
            const navLocked = guest.getURL() === beforeUrl;
            const tabsBeforePopup = await tabCount();
            await guest.executeJavaScript(`window.open("https://example.com/"); true`).catch(() => {});
            await delay(1500);
            const tabsAfterPopup = await tabCount();
            const metric = app.getAppMetrics().find((m) => m.pid === guest.getOSProcessId());

            // Opening the same note again focuses its tab.
            const tabsBeforeReopen = await tabCount();
            await wc.executeJavaScript(`openNoteFromShell(${JSON.stringify({ rel: noteRel })})`);
            await delay(800);
            const tabsAfterReopen = await tabCount();

            let write = null;
            if (process.env.PAPERREADER_SMOKE_NOTE_WRITE === "1") {
              const vaultReal = await vaultFiles.vaultRealpath(settings.load().vaultPath);
              const { real } = await vaultFiles.resolveInsideVault(vaultReal, `${noteRel}.md`);
              const hash = () => crypto.createHash("sha256").update(fs.readFileSync(real)).digest("hex");
              const checked = () => /^\s*[-*+]\s+\[[xX]\]/.test(fs.readFileSync(real, "utf8").replace(/\s+$/, "").split(/\r\n|\n|\r/).pop());
              const original = hash();
              const clickRead = async () => {
                await wc.executeJavaScript(`document.getElementById("nav-read").click(); true`);
                await waitFor(() => wc.executeJavaScript(`document.getElementById("nav-read").disabled`), (d) => d === false, 40);
                await delay(400);
              };
              const before = checked();
              await clickRead();
              const flipped = checked();
              await clickRead();
              write = { before, flipped, after: checked(), restored: hash() === original };
            }

            const notePng = String(process.env.PAPERREADER_SMOKE).replace(/\.png$/i, "") + ".note.png";
            // A locked screen or a busy GPU can refuse a capture: report the
            // checks anyway.
            let noteCapture = notePng;
            try {
              fs.writeFileSync(notePng, (await guest.capturePage()).toPNG());
            } catch (error) {
              noteCapture = `capture failed: ${error && error.message}`;
            }
            console.log(
              "[smoke] note-checks:",
              JSON.stringify({
                mermaid,
                pdfReady,
                navLocked,
                popupAddsTab: tabsAfterPopup === tabsBeforePopup + 1,
                sandboxed: metric ? metric.sandboxed : null,
                reopenKeepsTabs: tabsAfterReopen === tabsBeforeReopen,
                write,
                notePng: noteCapture,
              })
            );
          }
          try {
            const img = await wc.capturePage();
            fs.writeFileSync(process.env.PAPERREADER_SMOKE, img.toPNG());
            console.log("[smoke] captured to", process.env.PAPERREADER_SMOKE);
          } catch (error) {
            console.log("[smoke] capture failed:", error && error.message);
          }
        } catch (e) {
          console.error("[smoke] failed:", e);
        }
        // never leave a real read running after a smoke test
        try {
          for (const j of queue.snapshot()) {
            if (j.state === "running" || j.state === "queued") {
              queue.cancel(j.id);
              console.log("[smoke] canceled", j.id);
            }
          }
          for (const j of translateService ? translateService.list() : []) {
            if (j.state === "running" || j.state === "queued") {
              translateService.cancel(j.jobId);
              console.log("[smoke] canceled", j.jobId);
            }
          }
        } catch {}
        await delay(1200);
        app.quit();
      })();
    });
  }
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 640,
    height: 760,
    title: "PaperReader 设置",
    parent: mainWindow || undefined,
    modal: false,
    backgroundColor: "#ffffff",
    webPreferences: {
      preload: path.join(APP_DIR, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  if (settingsWindow.removeMenu) settingsWindow.removeMenu();
  settingsWindow.loadURL("app://local/settings.html");
  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

function trustedAppPage(event, allowedUrls) {
  const frameUrl = (event && event.senderFrame && event.senderFrame.url) || "";
  return !!(
    event &&
    event.sender &&
    allowedUrls.includes(frameUrl) &&
    ((mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) ||
      (settingsWindow && !settingsWindow.isDestroyed() && event.sender === settingsWindow.webContents))
  );
}

function zoteroCredentialReason(error) {
  const code = error && error.code;
  const reasons = {
    INVALID_API_KEY: "API key 应为 24 位字母或数字",
    AUTH_REJECTED: "Zotero 拒绝了这个 API key；请确认 key 未撤销",
    INSUFFICIENT_PERMISSIONS: "API key 必须允许个人文献库的读取和写入",
    REQUEST_ABORTED: "验证 Zotero API key 超时，请检查网络后重试",
    NETWORK_ERROR: "无法连接 Zotero API，请检查网络后重试",
    NETWORK_UNAVAILABLE: "当前环境无法连接 Zotero API",
    INVALID_RESPONSE: "Zotero 返回了无法识别的验证结果",
    SECURE_STORAGE_UNAVAILABLE: "系统安全存储不可用，PaperReader 不会明文保存 API key",
    INSECURE_STORAGE_BACKEND: "系统只提供明文凭据后端，PaperReader 已拒绝保存 API key",
  };
  return reasons[code] || "Zotero API key 验证或保存失败";
}

// ----- IPC -----
function wireIpc() {
  ipcMain.handle("paper:read", async (_e, payload) => {
    await initialSettingsReady;
    await startupMaintenanceReady;
    if (!paperCacheDir) {
      createSettingsWindow();
      return { ok: false, reason: "PaperReader 缓存目录不可用，请重启 App 后重试" };
    }
    let probe;
    try {
      probe = await probeEnvironment(settings.load());
    } catch (error) {
      console.error("[main] environment probe failed:", error && error.message);
      createSettingsWindow();
      return { ok: false, reason: "环境检测失败，请打开设置后重试" };
    }
    if (!probe.ready) {
      createSettingsWindow();
      const cliName = probe.provider === "codex"
        ? "Codex CLI"
        : probe.provider === "claude"
          ? "claude"
          : "Trae CLI";
      const reason = !probe.vault.ok
        ? probe.vault.reason || "vault 未就绪"
        : !probe.cli.ok
          ? probe.cli.reason || `${cliName} 未就绪`
          : probe.python && !probe.python.ok
            ? probe.python.reason
            : "环境未就绪";
      return { ok: false, reason };
    }
    if (payload.url) {
      const dup = queue.findActiveByUrl(payload.url);
      if (dup) return { ok: false, reason: "already-running", jobId: dup.id };
    }
    const job = queue.enqueue(payload, {
      pythonPath: probe.python && probe.python.path,
      pythonReadRoots: probe.python && probe.python.readRoots,
    });
    return { ok: true, jobId: job.id, state: job.state };
  });

  ipcMain.handle("paper:cancel", (_e, jobId) => queue.cancel(jobId));
  ipcMain.handle("job:list", () => queue.snapshot());
  ipcMain.handle("job:openFolder", (_e, jobId) => queue.openFolder(jobId));
  ipcMain.handle("job:openInObsidian", (event, jobId) => {
    if (!trustedAppPage(event, SHELL_PAGES)) return { ok: false, reason: "untrusted" };
    const r = queue.openInObsidian(typeof jobId === "string" ? jobId : "");
    // Never hand the obsidian:// URI (an absolute path) back to a renderer.
    return {
      ok: !!(r && r.ok),
      ...(r && r.fallback ? { fallback: r.fallback } : {}),
      ...(r && !r.ok && r.reason ? { reason: r.reason } : {}),
    };
  });

  // Already-read indicator: scan the local vault for existing notes, and open one.
  ipcMain.handle("vault:readPapers", async () => {
    await initialSettingsReady;
    return readPapersInBackground(settings.load().vaultPath);
  });
  ipcMain.handle("vault:openNote", (event, relNoExt) => {
    if (!trustedAppPage(event, SHELL_PAGES)) return { ok: false, reason: "untrusted" };
    const s = settings.load();
    const rel = typeof relNoExt === "string" && relNoExt.length <= 1000 ? vaultFiles.cleanVaultRel(`${relNoExt}.md`) : null;
    if (!s.vaultPath || !rel) return { ok: false, reason: "no-path" };
    const uri = obsidianNoteUri(s.vaultPath, rel);
    if (!uri) return { ok: false, reason: "not-found" };
    shell.openExternal(uri);
    return { ok: true };
  });

  // Manual 已读: flip the checkbox at the end of the note's .md (syncs via
  // Obsidian). One byte is changed in place after the same checks the note
  // reader uses; nothing else in the note is rewritten.
  const READ_REASONS = Object.freeze({
    UNTRUSTED_CALLER: "已拒绝非 App 主窗口的写入请求",
    NO_VAULT: "尚未设置 Obsidian vault",
    NOT_FOUND: "找不到这篇笔记（可能已移动、改名或删除）",
    UNSAFE_PATH: "出于安全原因，不能写入这个笔记路径",
    TOO_LARGE: "笔记超过 2 MB，请在 Obsidian 中修改",
    WRITE_CONFLICT: "笔记正在被其他程序修改，请稍后重试",
    WRITE_FAILED: "无法写入已读标记（笔记可能被占用或正在同步），请稍后重试",
  });
  ipcMain.handle("vault:setReadStatus", async (event, relNoExt, read) => {
    const failRead = (code) => ({ ok: false, code, reason: READ_REASONS[code] || READ_REASONS.WRITE_FAILED });
    if (!trustedAppPage(event, SHELL_PAGES)) return failRead("UNTRUSTED_CALLER");
    if (typeof relNoExt !== "string" || !relNoExt || relNoExt.length > 1000) return failRead("NOT_FOUND");
    await initialSettingsReady;
    try {
      const vaultReal = await vaultFiles.vaultRealpath(settings.load().vaultPath);
      const result = await vaultFiles.setReadInFile(vaultReal, relNoExt, !!read);
      vaultScanCache = null;
      if (noteView) noteView.invalidate();
      return { ok: true, read: result.read };
    } catch (error) {
      const code = error && error.code;
      return failRead(Object.prototype.hasOwnProperty.call(READ_REASONS, code) ? code : "WRITE_FAILED");
    }
  });

  ipcMain.handle("settings:get", async () => {
    await initialSettingsReady;
    return settings.load();
  });
  ipcMain.handle("settings:set", async (_e, patch) => {
    await initialSettingsReady;
    const current = settings.load();
    if (
      patch &&
      Object.prototype.hasOwnProperty.call(patch, "zoteroLinkedAttachmentRoot") &&
      patch.zoteroLinkedAttachmentRoot !== current.zoteroLinkedAttachmentRoot
    ) {
      throw new Error("Zotero 链接附件目录只能通过系统目录选择器修改");
    }
    const merged = settings.merge(patch);
    invalidateEnvironmentCaches();
    return merged;
  });
  ipcMain.handle("env:probe", async (_e, draft, options) => {
    await initialSettingsReady;
    return probeEnvironment(
      { ...settings.load(), ...(draft || {}) },
      { force: !!(options && options.force) }
    );
  });
  // Live model list for the settings picker (Trae only): shells out to
  // `trae-cli models --json` so the UI reflects what's actually reachable +
  // each model's current load, instead of a stale hardcoded list.
  ipcMain.handle("trae:models", async () => {
    await initialSettingsReady;
    return runBackgroundTask("listTraeModels", { traePath: settings.load().traePath });
  });
  // Settings picker: the models the current upstream offers Codex, grouped by
  // provider with each model's reasoning levels, plus what a reading job
  // would run with for the draft model/effort (only those two draft fields
  // and the refresh flag are trusted) and what "auto" resolves to.
  ipcMain.handle("codex:modelChoice", async (_e, draft) => {
    await initialSettingsReady;
    const current = settings.load();
    if (draft && typeof draft === "object") {
      if (typeof draft.codexModel === "string") current.codexModel = draft.codexModel.trim();
      if (typeof draft.codexReasoningEffort === "string") {
        current.codexReasoningEffort = draft.codexReasoningEffort.trim();
      }
    }
    try {
      const catalog = await loadCodexCatalog({ refresh: !!(draft && draft.refresh === true) });
      return {
        ok: true,
        ...chooseCodexModel(current, catalog),
        effortAuto: chooseCodexModel({ ...current, codexReasoningEffort: "" }, catalog).reasoningEffort,
        auto: chooseCodexModel({ ...current, codexModel: "", codexReasoningEffort: "" }, catalog),
        catalog: catalogSummary(catalog),
        upstream: catalog.upstream,
        models: (catalog.models || [])
          .filter((model) => model.visibility !== "hide")
          .map((model) => ({
            slug: model.slug,
            label: model.label || model.displayName || model.slug,
            group: model.group || "",
            efforts: (model.efforts || []).filter((effort) => codexModels.EFFORT_ORDER.includes(effort)),
          })),
      };
    } catch (error) {
      return { ok: false, reason: (error && error.message) || String(error) };
    }
  });
  ipcMain.handle("settings:open", () => {
    createSettingsWindow();
    return { ok: true };
  });

  // The API key is never part of config.json or the public website bundle.
  // Only the immutable shell may load it, and only the Settings window may
  // replace/clear it after Zotero verifies personal-library write access.
  ipcMain.handle("zotero:getSession", (event) => {
    if (!trustedAppPage(event, ["app://local/shell.html"])) return null;
    try {
      return zoteroCredentialStore.load();
    } catch (error) {
      console.error("[main] Zotero credential load failed:", error && error.code);
      return null;
    }
  });
  ipcMain.handle("zotero:credentialStatus", (event) => {
    if (!trustedAppPage(event, ["app://local/shell.html", "app://local/settings.html"])) {
      return { configured: false, usable: false, errorCode: "UNTRUSTED_CALLER" };
    }
    return zoteroCredentialStore.status();
  });
  ipcMain.handle("zotero:verifyAndSaveCredentials", async (event, apiKey) => {
    if (!trustedAppPage(event, ["app://local/settings.html"])) {
      return { ok: false, code: "UNTRUSTED_CALLER", reason: "已拒绝非设置窗口的凭据修改" };
    }
    try {
      const credentials = await verifyZoteroApiKey(apiKey, {
        fetchImpl: net.fetch,
        signal: AbortSignal.timeout(30_000),
      });
      const status = zoteroCredentialStore.save(credentials);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("zotero:credentialsChanged", { configured: true });
      }
      return { ok: true, configured: true, userId: credentials.userId, usable: status.usable };
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || "CREDENTIAL_SAVE_FAILED",
        reason: zoteroCredentialReason(error),
      };
    }
  });
  ipcMain.handle("zotero:clearCredentials", (event) => {
    if (!trustedAppPage(event, ["app://local/settings.html"])) {
      return { ok: false, code: "UNTRUSTED_CALLER" };
    }
    try {
      const result = zoteroCredentialStore.clear();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("zotero:credentialsChanged", { configured: false });
      }
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, code: error && error.code, reason: "无法清除本机 Zotero 凭据" };
    }
  });
  ipcMain.handle("zotero:setupStatus", (event, draftRoot) => {
    if (!trustedAppPage(event, ["app://local/settings.html", "app://local/shell.html"])) {
      return { detected: false, reason: "已拒绝非 App 页面检测" };
    }
    const configuredRoot =
      typeof draftRoot === "string" ? draftRoot.trim() : settings.load().zoteroLinkedAttachmentRoot;
    try {
      const detected = readZoteroBaseAttachmentPath(zoteroProfileLookupOptions());
      const zoteroBaseDir = resolveOneDriveRoot(detected);
      let appRoot = "";
      try {
        if (configuredRoot) appRoot = resolveOneDriveRoot(configuredRoot);
      } catch {}
      return {
        detected: true,
        zoteroBaseDir,
        configuredRoot,
        match: !!appRoot && samePlatformPath(appRoot, zoteroBaseDir),
      };
    } catch (error) {
      return { detected: false, configuredRoot, reason: linkedPdfErrorReason(error) };
    }
  });

  // A sandboxed live report is data, not an authority. The trusted shell may
  // consume one recent browser-process input for one validated mutation. No
  // reusable capability is returned to the report frame.
  ipcMain.handle("report:consumeGesture", (event, payload) => {
    const frameUrl = (event.senderFrame && event.senderFrame.url) || "";
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      frameUrl !== "app://local/shell.html"
    ) {
      return { allowed: false, code: "UNTRUSTED_CALLER" };
    }
    const allowedActions = new Set([
      "paper-read",
      "paper-translate",
      "translation-open",
      "vault-open",
      "vault-update",
      "zotero-add",
      "zotero-remove",
    ]);
    const action = payload && payload.action;
    const reportFile = payload && payload.reportFile;
    const identity = payload && payload.identity;
    if (
      !allowedActions.has(action) ||
      !/^\d{4}_\d{2}_\d{2}\.html$/.test(reportFile || "") ||
      typeof identity !== "string" ||
      identity.length > 200 ||
      /[\u0000-\u001f\u007f]/.test(identity)
    ) {
      return { allowed: false, code: "INVALID_GESTURE_SCOPE" };
    }
    if (!mainWindow.isFocused()) {
      return { allowed: false, code: "WINDOW_NOT_FOCUSED" };
    }
    return reportGestureGate.consume();
  });

  // "Open in system browser" from a web tab's nav row.
  ipcMain.handle("open-external", (_e, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) shell.openExternal(url);
    return { ok: true };
  });

  // ----- local full-text translation (arXiv LaTeX → Chinese PDF) -----
  // Only the immutable shell starts/cancels jobs; Settings manages the
  // endpoint, model and optional API key. Paths and tokens stay in main.
  const translateUnavailable = { ok: false, code: "UNAVAILABLE", reason: "翻译服务不可用，请重启 App" };
  ipcMain.handle("translate:start", async (event, payload) => {
    if (!trustedAppPage(event, SHELL_PAGES)) {
      return { ok: false, code: "UNTRUSTED_CALLER", reason: "已拒绝非 App 主窗口的翻译请求" };
    }
    await initialSettingsReady;
    await startupMaintenanceReady;
    if (!translateService) return translateUnavailable;
    const result = await translateService.start(payload && typeof payload === "object" ? payload : {});
    if (!result.ok && ["TEX_NOT_FOUND", "NO_ENDPOINT", "BAD_BASE_URL"].includes(result.code)) {
      createSettingsWindow();
    }
    return result;
  });
  ipcMain.handle("translate:cancel", (event, jobId) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return false;
    return translateService.cancel(typeof jobId === "string" ? jobId : "");
  });
  ipcMain.handle("translate:list", (event) => {
    if (!trustedAppPage(event, APP_PAGES) || !translateService) return [];
    return translateService.list();
  });
  ipcMain.handle("translate:outputs", (event, baseIds) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return {};
    return translateService.outputs(baseIds);
  });
  // Base ids of translations finished in the last two weeks (startup Zotero check).
  ipcMain.handle("translate:recent", (event) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return [];
    return translateService.recentBaseIds();
  });
  ipcMain.handle("translate:openFolder", async (event, arxivId) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return { ok: false };
    const dir = translateService.folderFor(typeof arxivId === "string" ? arxivId : "");
    if (!dir) return { ok: false, reason: "找不到这篇论文的译文" };
    const error = await shell.openPath(dir);
    return { ok: !error, reason: error || undefined };
  });
  ipcMain.handle("translate:openFile", async (event, arxivId, name) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return { ok: false };
    const file = translateService.filePath(
      typeof arxivId === "string" ? arxivId : "",
      name === "original.pdf" ? "original.pdf" : "zh.pdf"
    );
    if (!file) return { ok: false, reason: "找不到这篇论文的译文" };
    const error = await shell.openPath(file);
    return { ok: !error, reason: error || undefined };
  });
  ipcMain.handle("translate:remove", (event, arxivId) => {
    if (!trustedAppPage(event, SHELL_PAGES) || !translateService) return { ok: false };
    return translateService.remove(typeof arxivId === "string" ? arxivId : "");
  });
  ipcMain.handle("translate:models", async (event, draft) => {
    if (!trustedAppPage(event, APP_PAGES) || !translateService) return translateUnavailable;
    await initialSettingsReady;
    return translateService.models({
      draftBaseUrl: draft && typeof draft.baseUrl === "string" ? draft.baseUrl : undefined,
      refresh: !!(draft && draft.refresh === true),
    });
  });
  ipcMain.handle("translate:probe", async (event, draft) => {
    if (!trustedAppPage(event, APP_PAGES) || !translateService) return translateUnavailable;
    await initialSettingsReady;
    return translateService.probe({
      draftTexDir: draft && typeof draft.texDir === "string" ? draft.texDir : undefined,
    });
  });
  ipcMain.handle("translate:saveKey", (event, apiKey) => {
    if (!trustedAppPage(event, ["app://local/settings.html"]) || !translateService) {
      return { ok: false, code: "UNTRUSTED_CALLER", reason: "已拒绝非设置窗口的凭据修改" };
    }
    try {
      return { ok: true, ...translateService.keyStore.save(apiKey) };
    } catch (error) {
      return { ok: false, code: (error && error.code) || "SAVE_FAILED", reason: (error && error.message) || "保存失败" };
    }
  });
  ipcMain.handle("translate:clearKey", (event) => {
    if (!trustedAppPage(event, ["app://local/settings.html"]) || !translateService) {
      return { ok: false, code: "UNTRUSTED_CALLER" };
    }
    try {
      return { ok: true, ...translateService.keyStore.clear() };
    } catch (error) {
      return { ok: false, reason: (error && error.message) || "清除失败" };
    }
  });

  // ----- in-app note reader -----
  // The shell asks for a note by vault-relative path, job or base id; main
  // returns an opaque token for app://local/note-viewer.html?n=<token> plus
  // what the shell needs for its nav bar. The reader page itself has no IPC.
  const NOTE_REASONS = Object.freeze({
    UNTRUSTED_CALLER: "已拒绝非 App 主窗口的笔记请求",
    UNAVAILABLE: "笔记阅读器不可用，请重启 App",
    NO_VAULT: "尚未设置 Obsidian vault，请在设置中选择",
    INVALID_SELECTOR: "无效的笔记请求",
    NOT_READY: "笔记还在生成中，完成后再打开",
    NOT_FOUND: "找不到这篇笔记：它可能已在 Obsidian 中移动、重命名或删除",
    TOO_LARGE: "笔记超过 2 MB，请在 Obsidian 中打开",
    UNREADABLE: "笔记文件暂时无法读取（可能正在同步或尚未从 OneDrive 下载）",
    UNSAFE_PATH: "出于安全原因，这个笔记路径不能在应用内打开",
    EXPIRED: "阅读器链接已失效，请从报告卡片或侧栏重新打开",
    VAULT_CHANGED: "笔记库已切换，请从报告重新打开",
  });
  const noteFail = (code) => ({ ok: false, code, reason: NOTE_REASONS[code] || NOTE_REASONS.NOT_FOUND });
  const withReason = (r) => {
    if (r && r.ok) return r;
    const failed = noteFail((r && r.code) || "NOT_FOUND");
    // A note too large to show can still be opened in Obsidian from the nav.
    if (r && r.code === "TOO_LARGE" && typeof r.rel === "string" && typeof r.token === "string") {
      return { ...failed, token: r.token, rel: r.rel };
    }
    return failed;
  };
  ipcMain.handle("note:view", async (event, selector) => {
    if (!trustedAppPage(event, SHELL_PAGES)) return noteFail("UNTRUSTED_CALLER");
    await initialSettingsReady;
    if (!noteView) return noteFail("UNAVAILABLE");
    const s = selector && typeof selector === "object" ? selector : {};
    const baseId = typeof s.baseId === "string" ? s.baseId.trim().toLowerCase() : "";
    if (baseId && !/^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})$/.test(baseId)) return noteFail("INVALID_SELECTOR");
    if (typeof s.token === "string") {
      return /^[a-f0-9]{32}$/.test(s.token) ? withReason(await noteView.view({ token: s.token })) : noteFail("INVALID_SELECTOR");
    }
    if (typeof s.jobId === "string") {
      if (!/^job_\d{1,9}$/.test(s.jobId)) return noteFail("INVALID_SELECTOR");
      const found = queue.noteFor(s.jobId);
      if (found.state === "missing") return noteFail("NOT_FOUND");
      if (found.state !== "done") return noteFail("NOT_READY");
      if (found.note) return withReason(await noteView.view({ abs: found.note, baseId: found.baseId || "" }));
      return found.baseId ? withReason(await noteView.view({ baseId: found.baseId })) : noteFail("NOT_FOUND");
    }
    if (typeof s.rel === "string") {
      return s.rel.length <= 1000 ? withReason(await noteView.view({ rel: s.rel, baseId })) : noteFail("INVALID_SELECTOR");
    }
    // An `abs` selector is main-internal only and never read from a renderer.
    return baseId ? withReason(await noteView.view({ baseId })) : noteFail("INVALID_SELECTOR");
  });
  ipcMain.handle("settings:pickTexDir", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openDirectory"],
      title: "选择 TeX 的 bin 目录（包含 xelatex）",
    });
    return r.canceled ? null : r.filePaths[0];
  });

  // Fetch arXiv metadata for a link/ID (read-modal "加入 Zotero"). Done in the
  // main process via net.fetch — the arXiv Atom API sets no CORS headers.
  ipcMain.handle("arxiv:meta", async (_e, idOrUrl) => {
    const id = arxivIdFromInput(idOrUrl);
    if (!id) return { ok: false, reason: "无法识别 arXiv ID" };
    try {
      const res = await net.fetch(
        `http://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}&max_results=1`,
        { signal: AbortSignal.timeout(15000) }
      );
      if (!res.ok) return { ok: false, reason: `arXiv HTTP ${res.status}` };
      const meta = parseArxivAtom(await res.text(), id);
      if (!meta) return { ok: false, reason: "未找到该论文（或解析失败）" };
      return { ok: true, id, meta };
    } catch (e) {
      return { ok: false, reason: e.message || String(e) };
    }
  });

  // Materialise an arXiv PDF inside Zotero's OneDrive-backed Linked
  // Attachment Base Directory. The renderer supplies only a canonical source
  // URL; the root and final filename remain main-process controlled.
  ipcMain.handle("zotero:writeLinkedPdf", async (event, payload) => {
    const sourceUrl = payload && payload.sourceUrl;
    const frameUrl = (event.senderFrame && event.senderFrame.url) || "";
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      frameUrl !== "app://local/shell.html"
    ) {
      return { ok: false, code: "UNTRUSTED_CALLER", reason: "已拒绝非 App 主窗口的附件写入请求" };
    }
    const operationKey = typeof sourceUrl === "string" ? sourceUrl : "";
    return zoteroPdfWrites.enqueue(operationKey, async () => {
      try {
        const root = resolveVerifiedZoteroRoot(settings.load().zoteroLinkedAttachmentRoot);
        // Large PDFs over a slow or flaky proxy: a stalled transfer (nothing
        // for 60 s) is retried up to three times; a slow but steady one is never
        // cut off before the overall 20-minute cap.
        const stored = await saveArxivPdf({
          root,
          url: sourceUrl,
          fetchImpl: net.fetch,
          idleTimeoutMs: 60 * 1000,
          retries: 3,
          signal: AbortSignal.timeout(20 * 60 * 1000),
          onRetry: (info) =>
            diag("zotero.pdf.retry", {
              attempt: info && info.attempt,
              code: (info && info.code) || "",
              status: info && info.status,
              waitMs: info && info.waitMs,
            }),
        });
        const cloud = await verifyOneDriveCloudFile(path.join(root, stored.filename));
        if (!cloud.confirmed) {
          const error = new Error("OneDrive cloud confirmation is unavailable");
          error.code = "CLOUD_CONFIRM_UNAVAILABLE";
          throw error;
        }
        await verifySavedPdf({
          root,
          filename: stored.filename,
          bytes: stored.bytes,
          sha256: stored.sha256,
        });
        return { ...stored, cloudConfirmed: true };
      } catch (error) {
        const code = (error && error.code) || "LINKED_PDF_FAILED";
        diag("zotero.pdf.failed", { code, message: (error && error.message) || "" });
        return {
          ok: false,
          code,
          reason: linkedPdfErrorReason(error),
        };
      }
    });
  });

  // Copy the newest finished Chinese translation of a paper into the same
  // verified OneDrive root as `<arxivId>.zh.pdf` (no overwrite: an existing
  // file with other bytes gets a hash name). The renderer names only the
  // paper; main picks the store file and the destination.
  ipcMain.handle("zotero:writeLinkedTranslation", async (event, payload) => {
    const frameUrl = (event.senderFrame && event.senderFrame.url) || "";
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      frameUrl !== "app://local/shell.html"
    ) {
      return { ok: false, code: "UNTRUSTED_CALLER", reason: "已拒绝非 App 主窗口的附件写入请求" };
    }
    const id = typeof (payload && payload.baseId) === "string" ? payload.baseId.trim().toLowerCase() : "";
    const fail = (code) => ({ ok: false, code, reason: linkedPdfErrorReason({ code }) });
    if (!isArxivId(id) || /v\d+$/.test(id)) return fail("INVALID_ID");
    if (!translateService) return fail("NO_TRANSLATION");
    if (typeof saveLocalPdf !== "function") return fail("UNSUPPORTED_BUILD");
    if (translateService.queue.findActive(id)) return fail("TRANSLATION_BUSY");
    const first = translateService.outputFor(id);
    if (!first) return fail("NO_TRANSLATION");
    return zoteroPdfWrites.enqueue(`translation:${first.arxivId}:${first.finishedAt || ""}`, async () => {
      try {
        // Re-checked after the queue wait: a 补译 may have started or finished.
        if (translateService.queue.findActive(id)) return fail("TRANSLATION_BUSY");
        const meta = translateService.outputFor(id);
        const source = meta && translateService.filePath(id, "zh.pdf");
        if (!meta || !source) return fail("NO_TRANSLATION");
        const root = resolveVerifiedZoteroRoot(settings.load().zoteroLinkedAttachmentRoot);
        const stored = await saveLocalPdf({ root, sourcePath: source, filename: `${dirNameFor(meta.arxivId)}.zh.pdf` });
        const cloud = await verifyOneDriveCloudFile(path.join(root, stored.filename));
        if (!cloud.confirmed) {
          const error = new Error("OneDrive cloud confirmation is unavailable");
          error.code = "CLOUD_CONFIRM_UNAVAILABLE";
          throw error;
        }
        await verifySavedPdf({ root, filename: stored.filename, bytes: stored.bytes, sha256: stored.sha256 });
        return {
          ...stored,
          cloudConfirmed: true,
          arxivId: meta.arxivId,
          finishedAt: meta.finishedAt || "",
          untranslated: (meta.stats && meta.stats.untranslated) || 0,
        };
      } catch (error) {
        const code = (error && error.code) || "LINKED_PDF_FAILED";
        diag("zotero.translation-pdf.failed", { baseId: id, code, message: (error && error.message) || "" });
        return {
          ok: false,
          code,
          reason: linkedPdfErrorReason(error),
        };
      }
    });
  });

  // Diagnostics from the shell (Zotero saves and the like): an event name and
  // a few short fields; main adds the time and scrubs credentials.
  ipcMain.handle("diag:log", (event, entry) => {
    if (!trustedAppPage(event, SHELL_PAGES)) return { ok: false };
    const e = entry && typeof entry === "object" ? entry : {};
    if (typeof e.event !== "string" || !DIAG_EVENT_RE.test(e.event) || !/^(?:zotero|translate|reading|note)\./.test(e.event)) {
      return { ok: false };
    }
    const fields = {};
    for (const key of ["baseId", "code", "message", "status", "reason"]) {
      const value = e[key];
      if (typeof value === "string") fields[key] = value.slice(0, 500);
      else if (typeof value === "number" && Number.isFinite(value)) fields[key] = value;
    }
    diag(e.event, fields);
    return { ok: true };
  });
  ipcMain.handle("diag:openFolder", async (event) => {
    if (!trustedAppPage(event, APP_PAGES) || !diagLog) return { ok: false };
    try {
      await fs.promises.mkdir(diagLog.dir, { recursive: true });
      const error = await shell.openPath(diagLog.dir);
      return { ok: !error };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle("settings:pickVault", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openDirectory"],
      title: "选择用于保存论文笔记的 Obsidian vault",
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("settings:pickCodex", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openFile"],
      title: "选择 Codex CLI 可执行文件",
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("settings:pickClaude", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openFile"],
      title: "选择 claude 可执行文件",
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("settings:pickTrae", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openFile"],
      title: "选择 Trae CLI 可执行文件",
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("settings:pickPython", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openFile"],
      title: "选择 Python 3 可执行文件（需已安装 PyMuPDF）",
    });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle("settings:pickZoteroAttachmentRoot", async () => {
    const r = await dialog.showOpenDialog(settingsWindow || mainWindow, {
      properties: ["openDirectory"],
      title: "选择 Zotero 链接附件基准目录",
    });
    if (r.canceled) return null;
    try {
      const root = resolveVerifiedZoteroRoot(r.filePaths[0]);
      settings.merge({ zoteroLinkedAttachmentRoot: root });
      return root;
    } catch (error) {
      await dialog.showMessageBox(settingsWindow || mainWindow, {
        type: "error",
        title: "Zotero 目录不匹配",
        message: linkedPdfErrorReason(error),
        detail: "请在 Zotero → 设置 → 高级 → 文件和文件夹中确认 Linked Attachment Base Directory。",
        buttons: ["知道了"],
      });
      return null;
    }
  });
}

app.whenReady().then(() => {
  if (!singleInstance) return; // quitting: the running instance was focused instead
  // Dev (`electron .`) otherwise shows the default Electron dock icon; use ours.
  // Packaged builds get the icon from the .app bundle, so only override in dev.
  if (!app.isPackaged && process.platform === "darwin" && app.dock) {
    try {
      app.dock.setIcon(path.join(APP_DIR, "build", "icon.png"));
    } catch {}
  }
  registerAppProtocol();
  ensureSite();
  zoteroCredentialStore = createZoteroCredentialStore({
    safeStorage,
    userDataDir: app.getPath("userData"),
  });
  try {
    paperCacheDir = preparePaperCacheDir();
  } catch (error) {
    paperCacheDir = null;
    console.error("[main] app cache initialization failed:", error && error.message);
  }
  initialSettingsReady = firstRunInit();
  try {
    diagLog = createDiagLog({ dir: path.join(app.getPath("userData"), "logs") });
  } catch (error) {
    diagLog = null;
    console.error("[main] diagnostics log unavailable:", error && error.message);
  }

  try {
    translateService = createTranslateService({
      userDataDir: app.getPath("userData"),
      // Build scratch lives in paper-cache (swept at startup); finished
      // outputs live in <userData>/translations and are never swept.
      scratchRoot: path.join(paperCacheDir || path.join(app.getPath("userData"), "paper-cache"), "translate"),
      loadSettings: () => settings.load(),
      fetchImpl: netFetch,
      safeStorage,
      appVersion: app.getVersion(),
      onProgress: (evt) => {
        if (evt && evt.state === "error") {
          diag("translate.fail", { jobId: evt.jobId || "", arxivId: evt.arxivId || "", code: evt.errorCode || "", message: evt.errorText || "" });
        } else if (evt && evt.state === "queued" && evt.autoRetries > 0 && evt.lastErrorCode) {
          diag("translate.retry", { jobId: evt.jobId || "", arxivId: evt.arxivId || "", code: evt.lastErrorCode, message: evt.label || "" });
        } else if (evt && evt.state === "done" && evt.untranslated > 0) {
          diag("translate.partial", { jobId: evt.jobId || "", arxivId: evt.arxivId || "", untranslated: evt.untranslated });
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("translate:progress", evt);
        }
      },
    });
  } catch (error) {
    translateService = null;
    console.error("[main] translation service initialization failed:", error && error.message);
  }

  noteView = createNoteView({
    getVaultPath: () => settings.load().vaultPath,
    getScan: (force) => readPapersInBackground(settings.load().vaultPath, { force }),
    translations: {
      meta: (baseId) => {
        const m = translateService && translateService.outputFor(baseId);
        return m ? { arxivId: m.arxivId, finishedAt: m.finishedAt || "", untranslated: (m.stats && m.stats.untranslated) || 0 } : null;
      },
      zhFile: (baseId) => (translateService ? translateService.filePath(baseId, "zh.pdf") : null),
      origFile: (baseId) => (translateService ? translateService.filePath(baseId, "original.pdf") : null),
    },
  });

  queue = new JobQueue({
    settings: () => settings.load(),
    cacheDir: paperCacheDir,
    resolveModel: (s, job) => resolveJobModel(s, job),
    diag,
    onProgress: (evt) => {
      if (evt && evt.state === "done") {
        vaultScanCache = null;
        if (noteView) noteView.invalidate();
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("paper:progress", evt);
      }
    },
  });

  wireIpc();
  createMainWindow();

  // Reclaim scratch files after first-run discovery, but never block Electron's
  // main thread while walking/deleting a large cache tree.
  startupMaintenanceReady = initialSettingsReady
    .then(() =>
      paperCacheDir ? runBackgroundTask("sweepCache", { cacheDir: paperCacheDir }) : null
    )
    .then((swept) => {
      if (swept && (swept.files || swept.dirs)) {
        console.log(`[main] cache sweep removed ${swept.files} files, ${swept.dirs} dirs`);
      }
    })
    .catch((error) => {
      console.error("[main] startup cache sweep failed:", error);
      return null;
    });

  // arXiv PDFs that earlier translations could not fetch (rate limit, dropped
  // proxy connection): one gentle background pass after startup, through the
  // same polite arXiv gate as everything else.
  const originalRepairTimer = setTimeout(() => {
    if (!translateService || typeof translateService.repairMissingOriginals !== "function") return;
    translateService
      .repairMissingOriginals()
      .then((result) => {
        if (result && result.checked) diag("translate.original-repair", { checked: result.checked, repaired: result.repaired });
      })
      .catch(() => {});
  }, 90 * 1000);
  if (typeof originalRepairTimer.unref === "function") originalRepairTimer.unref();

  // <webview> guests: route their popups (in-page links opening new windows) to
  // in-app tabs as well, so nothing ever spawns a native window. A guest can
  // never navigate to app:// or file:// pages; a reader page can only move
  // between notes and hands web links to their own tab.
  app.on("web-contents-created", (_e, contents) => {
    if (typeof contents.getType === "function" && contents.getType() === "webview") {
      contents.setWindowOpenHandler(({ url }) => routeOpenUrl(url));
      const guard = (event, url) => {
        const verdict = classifyGuestNavigation(contents.getURL(), url);
        if (verdict === "allow") return;
        event.preventDefault();
        if (verdict === "open-tab") routeOpenUrl(url);
      };
      contents.on("will-navigate", guard);
      contents.on("will-redirect", guard);
      contents.on("context-menu", (_event, params) => {
        if (!NOTE_VIEWER_NAV_RE.test(contents.getURL())) return;
        const items = [];
        if (params.selectionText) items.push({ label: "复制", role: "copy" });
        items.push({ label: "全选", role: "selectAll" });
        if (params.linkURL && classifyOpenUrl(params.linkURL) === "web") {
          items.push({ type: "separator" });
          items.push({ label: "复制链接地址", click: () => clipboard.writeText(params.linkURL) });
          items.push({ label: "在新标签页打开链接", click: () => routeOpenUrl(params.linkURL) });
        }
        if (mainWindow && !mainWindow.isDestroyed()) Menu.buildFromTemplate(items).popup({ window: mainWindow });
      });
    }
  });

  // app:// reader pages never need device permissions or downloads.
  const isAppGuest = (contents, url) =>
    !!contents && typeof contents.getType === "function" && contents.getType() === "webview" && /^app:/i.test(String(url || contents.getURL() || ""));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    // No page launches another program (obsidian:, zotero:, ms-word:, …) by
    // navigating; the App opens Obsidian and files from the main process.
    if (permission === "openExternal") return callback(false);
    if (isAppGuest(contents, details && details.requestingUrl) && permission !== "clipboard-sanitized-write") return callback(false);
    return callback(true);
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
    if (isAppGuest(contents, requestingOrigin) && permission !== "clipboard-sanitized-write") return false;
    return true;
  });
  session.defaultSession.on("will-download", (event, _item, contents) => {
    if (isAppGuest(contents)) event.preventDefault();
  });

  // If prerequisites are missing, surface settings after the background probe.
  // The main window is already interactive while login-shell/CLI checks run.
  initialSettingsReady
    .then((current) => probeEnvironment(current, { force: true }))
    .then((probe) => {
      if (!probe.ready) createSettingsWindow();
    })
    .catch((error) => {
      console.error("[main] startup environment probe failed:", error && error.message);
      createSettingsWindow();
    });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Stop local translations on quit: cancelling aborts the job, which kills any
// running XeLaTeX/BibTeX/xdvipdfmx process tree instead of orphaning it.
app.on("before-quit", () => {
  if (!translateService) return;
  for (const job of translateService.list()) {
    if (job.state === "running" || job.state === "queued") translateService.cancel(job.jobId);
  }
});
