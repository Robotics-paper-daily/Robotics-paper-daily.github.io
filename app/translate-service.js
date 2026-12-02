"use strict";

// Main-process facade for local full-text translation: owns the translation
// store (<userData>/translations), the TranslateQueue, the polite arXiv gate,
// local-endpoint detection, the optional API key (OS-encrypted, never in
// config.json), and the TeX probe shown in Settings.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { TranslationStore, baseIdOf } = require("./translation-store");
const { TranslateQueue } = require("./translate-queue");
const { createArxivGate, isArxivId, fetchPdfWithRetries } = require("./arxiv-source");
const { createLlmClient, normalizeBaseUrl, isLoopback } = require("./llm-client");
const texCompile = require("./tex-compile");
const { secureStorageStatus } = require("./zotero-credentials");

// Well-known local OpenAI-compatible gateways, tried in order when the
// configured base URL is empty ("auto").
const LOCAL_CANDIDATES = Object.freeze([
  "http://127.0.0.1:3425/v1", // magpie
  "http://127.0.0.1:11434/v1", // Ollama
  "http://127.0.0.1:1234/v1", // LM Studio
  "http://127.0.0.1:8000/v1", // vLLM
  "http://127.0.0.1:8080/v1", // llama.cpp server
]);
const ENDPOINT_TTL_MS = 5 * 60 * 1000;
// arXiv's PDF is optional for a translation and its download may have failed
// (rate limit, a dropped proxy connection). It is fetched again later: two
// minutes after such a job, and at startup for translations of the last 30 days.
const ORIGINAL_REPAIR_DELAY_MS = 2 * 60 * 1000;
const ORIGINAL_REPAIR_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const ORIGINAL_REPAIR_TIMEOUT_MS = 5 * 60 * 1000;
// Reasons a later download cannot fix: arXiv has no such PDF, refuses it, or
// the user turned the download off.
// (A 403 or an HTML page instead of the PDF is usually a temporary block of
// the exit IP, so "forbidden" and "not-pdf" are tried again later.)
const PERMANENT_ORIGINAL_REASONS = new Set(["not-found", "disabled", "too-large"]);
const KEY_FILE = "translate-api.secure.json";
const MAX_KEY_LENGTH = 512;
const EFFORTS = Object.freeze(["", "minimal", "low", "medium", "high"]);

function translateSettingsFrom(s = {}) {
  const concurrency = Number(s.translateConcurrency);
  return {
    baseUrl: typeof s.translateBaseUrl === "string" ? s.translateBaseUrl.trim() : "",
    model: typeof s.translateModel === "string" ? s.translateModel.trim() : "",
    concurrency: Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 16 ? concurrency : 6,
    texDir: typeof s.translateTexDir === "string" ? s.translateTexDir.trim() : "",
    reasoningEffort: EFFORTS.includes(s.translateEffort) ? s.translateEffort : "",
  };
}

// ---------------------------------------------------------------------------
// Optional API key for keyed endpoints (cloud APIs). Encrypted with Electron
// safeStorage like the Zotero key; plaintext is never written to disk.

function createApiKeyStore({ safeStorage, userDataDir, platform = process.platform }) {
  if (typeof userDataDir !== "string" || !path.isAbsolute(userDataDir)) {
    throw new TypeError("userDataDir must be an absolute path");
  }
  const file = path.join(userDataDir, KEY_FILE);

  function storage() {
    return secureStorageStatus(safeStorage, platform);
  }

  function status() {
    const state = storage();
    let configured = false;
    try {
      configured = fs.statSync(file).isFile();
    } catch {}
    if (!configured || !state.available) return { configured, usable: false, code: state.available ? null : state.code };
    // A file that no longer decrypts (corrupt, other OS account, reset
    // keychain) is saved but not usable: Settings asks to re-save it.
    const usable = !!load();
    return { configured, usable, code: usable ? null : "DECRYPTION_FAILED" };
  }

  function load() {
    let raw;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      return "";
    }
    if (!storage().available) return "";
    try {
      const data = JSON.parse(raw);
      if (!data || data.version !== 1 || typeof data.ciphertext !== "string") return "";
      return safeStorage.decryptString(Buffer.from(data.ciphertext, "base64"));
    } catch {
      return "";
    }
  }

  function save(apiKey) {
    const key = typeof apiKey === "string" ? apiKey.trim() : "";
    // Bearer tokens are printable ASCII. Anything else (zero-width spaces,
    // full-width IME characters, CJK) can never be sent in an HTTP header:
    // fetch would throw on every request, including endpoint detection.
    if (!key || key.length > MAX_KEY_LENGTH || !/^[\x21-\x7e]+$/.test(key)) {
      throw Object.assign(new Error("API Key 格式无效"), { code: "INVALID_API_KEY" });
    }
    const state = storage();
    if (!state.available) {
      throw Object.assign(new Error("系统安全存储不可用，PaperReader 不会明文保存 API Key"), { code: state.code });
    }
    const ciphertext = safeStorage.encryptString(key);
    const plain = Buffer.from(key);
    // Containment is only meaningful for keys long enough not to occur by
    // chance (Chromium's ciphertext always starts with "v10"/"v11").
    if (!Buffer.isBuffer(ciphertext) || !ciphertext.length || ciphertext.equals(plain) || (key.length >= 8 && ciphertext.includes(plain))) {
      throw Object.assign(new Error("加密结果无效"), { code: "ENCRYPTION_FAILED" });
    }
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, ciphertext: ciphertext.toString("base64") }), { flag: "wx", mode: 0o600 });
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw error;
    }
    return status();
  }

  function clear() {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (!error || error.code !== "ENOENT") throw error;
    }
    return status();
  }

  return Object.freeze({ file: () => file, status, load, save, clear });
}

// ---------------------------------------------------------------------------
// TeX probe (Settings + start precheck)

// stdout of a finished command, or null when it could not run. With
// `notFoundExitCode`, that exit status with no output counts as "" (kpsewhich
// exits 1 and prints nothing when the file is not found).
function execText(file, args, timeoutMs, { notFoundExitCode = null } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      const text = String(stdout || "").trim();
      if (!error) return resolve(text);
      resolve(notFoundExitCode != null && error.code === notFoundExitCode && !error.killed && !text ? "" : null);
    });
  });
}

async function probeTex(configuredDir, options = {}) {
  const tex = (options.findTex || texCompile.findTex)({ configuredDir });
  if (!tex) {
    return {
      ok: false,
      reason: configuredDir
        ? "设置的 TeX 目录中没有 xelatex"
        : "未找到 XeLaTeX：请安装 TeX Live（含 ctex 宏包）或 MiKTeX",
    };
  }
  const version = await execText(tex.xelatex, ["--version"], 15000);
  const kpsewhich = path.join(tex.binDir, `kpsewhich${process.platform === "win32" ? ".exe" : ""}`);
  let ctex = null;
  if (fs.existsSync(kpsewhich)) {
    ctex = await execText(kpsewhich, ["ctex.sty"], 15000, { notFoundExitCode: 1 });
  }
  const result = {
    ok: !!version && ctex !== "",
    binDir: tex.binDir,
    source: tex.source,
    version: version ? version.split(/\r?\n/)[0] : "",
    bibtex: !!tex.bibtex,
    biber: !!tex.biber,
    ctex: ctex == null ? "unknown" : ctex ? "ok" : "missing",
    // A configured folder without xelatex is skipped in favour of auto-detection.
    configuredIgnored: !!configuredDir && tex.source !== "configured",
  };
  if (!version) result.reason = "xelatex 无法运行";
  else if (ctex === "") result.reason = "TeX 发行版缺少 ctex 宏包（TeX Live: tlmgr install ctex）";
  return result;
}

// ---------------------------------------------------------------------------

function createTranslateService(options = {}) {
  const {
    userDataDir,
    scratchRoot,
    loadSettings,
    fetchImpl,
    safeStorage,
    onProgress,
    // Tests shorten the arXiv PDF repair: { budgetMs, backoffMs }.
    originalRepair = {},
    appVersion = "0",
    platform = process.platform,
  } = options;
  if (typeof loadSettings !== "function") throw new TypeError("loadSettings is required");
  const store = new TranslationStore(path.join(userDataDir, "translations"));
  const keyStore = createApiKeyStore({ safeStorage, userDataDir, platform });
  const gate = createArxivGate(3000);
  const userAgent = `PaperReader/${appVersion} (personal desktop reader; local paper translation)`;
  let endpointCache = null; // { at, baseUrl }

  // The saved key belongs to the configured base URL only: auto-detection
  // probes well-known local ports that anything on this machine may listen
  // on, and auto mode only ever selects a gateway that answered keyless.
  async function probeEndpoint(baseUrl, signal, apiKey = "") {
    const client = createLlmClient({ baseUrl, apiKey, fetchImpl, timeoutMs: 2500, maxRetries: 0, userAgent });
    const models = await client.listModels(signal);
    return { baseUrl: client.baseUrl, models };
  }

  // "" = auto: first local gateway that answers GET /models.
  async function resolveEndpoint(configured, { refresh = false } = {}) {
    if (configured) return normalizeBaseUrl(configured);
    if (!refresh && endpointCache && Date.now() - endpointCache.at < ENDPOINT_TTL_MS) return endpointCache.baseUrl;
    for (const candidate of LOCAL_CANDIDATES) {
      try {
        const hit = await probeEndpoint(candidate, AbortSignal.timeout(1500));
        if (hit.models.length) {
          endpointCache = { at: Date.now(), baseUrl: hit.baseUrl };
          return hit.baseUrl;
        }
      } catch {}
    }
    endpointCache = null;
    return "";
  }

  async function effectiveSettings() {
    const t = translateSettingsFrom(loadSettings());
    const baseUrl = await resolveEndpoint(t.baseUrl);
    if (!baseUrl) {
      throw Object.assign(new Error("未检测到本地大模型接口：请在设置 → 全文翻译中填写 API 地址"), { code: "NO_ENDPOINT" });
    }
    return {
      baseUrl,
      apiKey: t.baseUrl ? keyStore.load() : "",
      model: t.model,
      concurrency: t.concurrency,
      texDir: t.texDir,
      reasoningEffort: t.reasoningEffort || undefined,
    };
  }

  const queue = new TranslateQueue({
    store,
    scratchRoot,
    maxConcurrent: 2,
    getSettings: effectiveSettings,
    onProgress: (evt) => {
      // A job that could not reach the model API invalidates the auto-detected
      // endpoint, so the next job probes the local ports again.
      if (evt && evt.state === "error" && (evt.errorCode === "API_UNAVAILABLE" || evt.errorCode === "NETWORK")) endpointCache = null;
      if (evt && evt.state === "done" && !evt.hasOriginal && evt.arxivId) {
        const timer = setTimeout(() => {
          repairOriginal(evt.arxivId).catch(() => {});
        }, ORIGINAL_REPAIR_DELAY_MS);
        if (typeof timer.unref === "function") timer.unref();
      }
      if (typeof onProgress === "function") onProgress(evt);
    },
    deps: { fetchArxiv: fetchImpl, fetchLlm: fetchImpl, gate, userAgent },
  });

  // Fast checks before a job is queued, so a missing TeX / endpoint shows up
  // immediately instead of as a failed job.
  async function precheck() {
    const t = translateSettingsFrom(loadSettings());
    if (!texCompile.findTex({ configuredDir: t.texDir })) {
      return { ok: false, code: "TEX_NOT_FOUND", reason: "未找到 XeLaTeX：请安装 TeX Live（含 ctex），或在设置 → 全文翻译中指定 TeX 的 bin 目录" };
    }
    let baseUrl = "";
    try {
      baseUrl = await resolveEndpoint(t.baseUrl);
    } catch (error) {
      return { ok: false, code: "BAD_BASE_URL", reason: error.message };
    }
    if (!baseUrl) {
      return { ok: false, code: "NO_ENDPOINT", reason: "未检测到本地大模型接口：请在设置 → 全文翻译中填写 API 地址" };
    }
    return { ok: true, baseUrl };
  }

  async function start(payload = {}) {
    const arxivId = typeof payload.arxivId === "string" ? payload.arxivId.trim() : "";
    if (!isArxivId(arxivId)) return { ok: false, code: "BAD_ID", reason: "无效的 arXiv 编号" };
    const active = queue.findActive(arxivId);
    if (active) return { ok: true, jobId: active.jobId, state: active.state, deduped: true };
    const check = await precheck();
    if (!check.ok) return check;
    const job = queue.enqueue({
      arxivId,
      title: typeof payload.title === "string" ? payload.title.slice(0, 400) : "",
      reportFile: typeof payload.reportFile === "string" && /^\d{4}_\d{2}_\d{2}\.html$/.test(payload.reportFile) ? payload.reportFile : "",
      paperIndex: Number.isInteger(payload.paperIndex) && payload.paperIndex >= 0 ? payload.paperIndex : -1,
    });
    return { ok: true, jobId: job.jobId, state: job.state };
  }

  function outputs(baseIds) {
    const wanted = (Array.isArray(baseIds) ? baseIds : []).slice(0, 500).filter((b) => typeof b === "string" && /^[\w./-]{1,64}$/.test(b));
    const out = {};
    for (const [baseId, meta] of store.byBaseIds(wanted)) {
      out[baseId] = {
        arxivId: meta.arxivId,
        token: meta.token,
        title: meta.title || "",
        model: meta.model || "",
        finishedAt: meta.finishedAt || "",
        pages: meta.pages || 0,
        hasOriginal: !!(meta.files && meta.files.original),
        stats: meta.stats || null,
      };
    }
    return out;
  }

  function outputFor(arxivOrBaseId) {
    const id = String(arxivOrBaseId || "");
    if (!isArxivId(id)) return null;
    const exact = store.readMeta(id);
    if (exact && exact.status === "done" && exact.token) return exact;
    const best = store.byBaseIds([baseIdOf(id)]).get(baseIdOf(id));
    return best || null;
  }

  function folderFor(arxivOrBaseId) {
    const meta = outputFor(arxivOrBaseId);
    return meta ? store.dirFor(meta.arxivId) : null;
  }

  function filePath(arxivOrBaseId, name) {
    const meta = outputFor(arxivOrBaseId);
    if (!meta) return null;
    return store.resolveToken(meta.token, name);
  }

  // Fetch arXiv's PDF for a finished translation that has none. One download
  // per paper at a time, through the polite gate; never while a job for the
  // paper runs, and only into the same finished translation it was asked for.
  const originalRepairs = new Map(); // arxivId -> Promise
  function repairOriginal(arxivOrBaseId) {
    const meta = outputFor(arxivOrBaseId);
    if (!meta) return Promise.resolve({ ok: false, status: "no-translation" });
    if (meta.files && meta.files.original) return Promise.resolve({ ok: true, status: "present" });
    if (meta.files && PERMANENT_ORIGINAL_REASONS.has(meta.files.originalReason)) {
      return Promise.resolve({ ok: false, status: "unavailable", reason: meta.files.originalReason });
    }
    const id = meta.arxivId;
    if (queue.findActive(id)) return Promise.resolve({ ok: false, status: "busy" });
    if (originalRepairs.has(id)) return originalRepairs.get(id);
    const run = (async () => {
      let tmpDir = null;
      try {
        const pdf = await fetchPdfWithRetries(id, {
          fetchImpl,
          gate,
          userAgent,
          budgetMs: Number.isFinite(originalRepair.budgetMs) ? originalRepair.budgetMs : ORIGINAL_REPAIR_TIMEOUT_MS,
          backoffMs: originalRepair.backoffMs,
        });
        if (!pdf || !pdf.ok) {
          return { ok: false, status: "failed", code: (pdf && pdf.reason) || "" };
        }
        const base = scratchRoot || path.join(userDataDir, "paper-cache");
        await fs.promises.mkdir(base, { recursive: true });
        tmpDir = await fs.promises.mkdtemp(path.join(base, "original-"));
        const tmp = path.join(tmpDir, "original.pdf");
        await fs.promises.writeFile(tmp, pdf.body);
        const now = store.readMeta(id);
        if (queue.findActive(id) || !now || now.status !== "done" || now.token !== meta.token) {
          return { ok: false, status: "changed" };
        }
        store.installFile(id, "original.pdf", tmp);
        // A fresh files record: the earlier failure reason no longer applies.
        store.writeMeta(id, { files: { zh: true, original: true } });
        return { ok: true, status: "repaired", arxivId: id };
      } catch (error) {
        return { ok: false, status: "failed", code: (error && error.code) || "" };
      } finally {
        if (tmpDir) await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        originalRepairs.delete(id);
      }
    })();
    originalRepairs.set(id, run);
    return run;
  }

  // Base ids of translations finished within maxAgeMs, newest first (no
  // tokens, no paths): the shell checks these against Zotero at startup.
  function recentBaseIds({ maxAgeMs = 14 * 24 * 60 * 60 * 1000, limit = 200 } = {}) {
    const cutoff = Date.now() - maxAgeMs;
    const seen = new Set();
    const out = [];
    for (const meta of store
      .list()
      .filter((m) => Date.parse(m.finishedAt || "") > cutoff)
      .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))) {
      if (seen.has(meta.baseId)) continue;
      seen.add(meta.baseId);
      out.push(meta.baseId);
      if (out.length >= limit) break;
    }
    return out;
  }

  // Startup sweep: recent translations without arXiv's PDF, one at a time.
  async function repairMissingOriginals({ limit = 20, maxAgeMs = ORIGINAL_REPAIR_MAX_AGE_MS } = {}) {
    const cutoff = Date.now() - maxAgeMs;
    const due = store
      .list()
      .filter(
        (m) =>
          !(m.files && m.files.original) &&
          !(m.files && PERMANENT_ORIGINAL_REASONS.has(m.files.originalReason)) &&
          Date.parse(m.finishedAt || "") > cutoff
      )
      .slice(0, limit);
    let repaired = 0;
    for (const meta of due) {
      const result = await repairOriginal(meta.arxivId);
      if (result && result.status === "repaired") repaired += 1;
    }
    return { checked: due.length, repaired };
  }

  function remove(arxivId) {
    if (!isArxivId(arxivId)) return { ok: false };
    if (queue.findActive(arxivId)) return { ok: false, reason: "翻译进行中，无法删除" };
    store.remove(arxivId);
    return { ok: true };
  }

  async function models({ draftBaseUrl, refresh = false } = {}) {
    const t = translateSettingsFrom(loadSettings());
    const configured = typeof draftBaseUrl === "string" ? draftBaseUrl.trim() : t.baseUrl;
    let baseUrl = "";
    try {
      baseUrl = await resolveEndpoint(configured, { refresh });
    } catch (error) {
      return { ok: false, reason: error.message };
    }
    if (!baseUrl) return { ok: false, reason: "未检测到本地大模型接口", candidates: LOCAL_CANDIDATES };
    try {
      const hit = await probeEndpoint(baseUrl, AbortSignal.timeout(10000), configured ? keyStore.load() : "");
      return { ok: true, baseUrl: hit.baseUrl, auto: !configured, loopback: isLoopback(hit.baseUrl), models: hit.models };
    } catch (error) {
      return { ok: false, baseUrl, reason: (error && error.message) || String(error) };
    }
  }

  async function probe({ draftTexDir } = {}) {
    const t = translateSettingsFrom(loadSettings());
    const texDir = typeof draftTexDir === "string" ? draftTexDir.trim() : t.texDir;
    return { tex: await probeTex(texDir), key: keyStore.status() };
  }

  return Object.freeze({
    store,
    queue,
    keyStore,
    start,
    cancel: (jobId) => queue.cancel(jobId),
    list: () => queue.snapshot(),
    outputs,
    outputFor,
    folderFor,
    filePath,
    remove,
    repairOriginal,
    repairMissingOriginals,
    recentBaseIds,
    models,
    probe,
    precheck,
    resolveFile: (token, name) => store.resolveToken(token, name),
  });
}

module.exports = {
  LOCAL_CANDIDATES,
  createApiKeyStore,
  createTranslateService,
  probeTex,
  translateSettingsFrom,
};
