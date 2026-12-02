// Background queue for local full-text translation jobs.
//
// Separate from the Codex reading JobQueue (job-queue.js): translation needs
// no CLI/vault, runs its own pipeline in-process (network + XeLaTeX child
// processes), and must not drive the 帮我读 buttons. Jobs are in memory; the
// finished state is rebuilt from the TranslationStore on restart.

const fs = require("fs");
const path = require("path");
const { runPipeline } = require("./translate-pipeline");
const { baseIdOf } = require("./translation-store");
const { isArxivId } = require("./arxiv-source");

const DEFAULT_WATCHDOG_MS = 60 * 60 * 1000;
// A job that failed on the network, a rate limit or an unreachable model API
// is queued once more after a pause (the outages behind these are usually
// minutes long); a second such failure is final.
const AUTO_RETRY_MAX = 1;
const AUTO_RETRY_DELAY_MS = 2 * 60 * 1000;
const TRANSIENT_CODES = new Set(["NETWORK", "TIMEOUT", "RATE_LIMITED", "ARXIV_RATE_LIMITED", "API_UNAVAILABLE"]);

function isTransientTranslationError(error) {
  if (!error || typeof error.code !== "string") return false;
  if (TRANSIENT_CODES.has(error.code)) return true;
  const message = String(error.message || "");
  if (error.code === "HTTP" || error.code === "ARXIV_HTTP") {
    return Number(error.status) >= 500 || /\b(?:429|50[0234])\b/.test(message);
  }
  // arXiv answered with a web page instead of the source: usually throttling.
  return error.code === "BAD_SOURCE" && /限流/.test(message);
}
// setTimeout's ceiling: longer delays (and Infinity) are turned into 1 ms.
const MAX_TIMER_MS = 2 ** 31 - 1;
const ACTIVE = new Set(["queued", "running"]);

function friendlyError(error) {
  if (!error) return "未知错误";
  if (error.code === "ABORTED") return "已取消";
  const known = {
    NETWORK: "无法连接",
    TIMEOUT: "请求超时",
    AUTH: "接口拒绝了凭据（检查 API Key）",
    NOT_FOUND: "接口或模型不存在（检查 Base URL / 模型）",
    RATE_LIMITED: "接口限流，请稍后重试",
    ARXIV_NOT_FOUND: "arXiv 上找不到这篇论文",
    ARXIV_HTTP: "arXiv 请求失败",
    DOWNLOAD_TOO_LARGE: "源码包过大",
    ARCHIVE_CORRUPT: "源码包已损坏",
    ARCHIVE_TOO_LARGE: "源码包解压后过大",
    ARCHIVE_TOO_MANY_FILES: "源码包文件过多",
  };
  const prefix = Object.prototype.hasOwnProperty.call(known, error.code) ? known[error.code] : "";
  const raw = typeof error === "object" ? error.message : error;
  const message = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, 400);
  if (!message) return prefix || "未知错误";
  return prefix && !message.includes(prefix) ? `${prefix}：${message}` : message;
}

class TranslateQueue {
  constructor(options = {}) {
    if (!options.store) throw new Error("TranslateQueue needs a store");
    if (!options.scratchRoot || !path.isAbsolute(options.scratchRoot)) throw new Error("TranslateQueue needs an absolute scratchRoot");
    this.store = options.store;
    this.scratchRoot = options.scratchRoot;
    this.getSettings = options.getSettings || (() => ({}));
    this.onProgress = options.onProgress || (() => {});
    this.deps = options.deps || {};
    this.runner = options.runner || runPipeline;
    this.maxConcurrent = Math.max(1, Math.min(4, options.maxConcurrent || 1));
    this.autoRetryMax = Number.isInteger(options.autoRetryMax) && options.autoRetryMax >= 0 ? options.autoRetryMax : AUTO_RETRY_MAX;
    this.autoRetryDelayMs = Number.isFinite(options.autoRetryDelayMs) && options.autoRetryDelayMs >= 0 ? options.autoRetryDelayMs : AUTO_RETRY_DELAY_MS;
    this.watchdogMs = Math.min(options.watchdogMs || DEFAULT_WATCHDOG_MS, MAX_TIMER_MS);
    this.jobs = new Map();
    this.order = [];
    this.seq = 0;
    this.running = 0;
  }

  _public(job) {
    return {
      kind: "translate",
      jobId: job.jobId,
      arxivId: job.arxivId,
      baseId: job.baseId,
      title: job.title,
      reportFile: job.reportFile,
      paperIndex: job.paperIndex,
      state: job.state,
      phase: job.phase,
      label: job.label,
      percent: job.percent,
      model: job.model || "",
      errorCode: job.errorCode || "",
      errorText: job.errorText || "",
      startedAt: job.startedAt,
      runStartedAt: job.runStartedAt || 0,
      finishedAt: job.finishedAt || 0,
      durationMs: job.finishedAt ? job.finishedAt - (job.runStartedAt || job.startedAt) : 0,
      token: job.token || "",
      hasOriginal: !!job.hasOriginal,
      detail: job.detail || null,
      usage: job.usage || null,
      units: job.units || 0,
      untranslated: job.untranslated || 0,
      autoRetries: job.autoRetries || 0,
      lastErrorCode: job.lastErrorCode || "",
    };
  }

  _emit(job) {
    try {
      this.onProgress(this._public(job));
    } catch {}
  }

  snapshot() {
    return this.order.map((id) => this._public(this.jobs.get(id)));
  }

  get(jobId) {
    const job = this.jobs.get(jobId);
    return job ? this._public(job) : null;
  }

  findActive(arxivId) {
    const base = baseIdOf(arxivId);
    for (const id of this.order) {
      const job = this.jobs.get(id);
      if (ACTIVE.has(job.state) && job.baseId === base) return this._public(job);
    }
    return null;
  }

  enqueue(payload = {}) {
    const arxivId = String(payload.arxivId || "");
    if (!isArxivId(arxivId)) throw Object.assign(new Error(`无效的 arXiv 编号：${arxivId}`), { code: "BAD_ID" });
    const active = this.findActive(arxivId);
    if (active) return { ...active, deduped: true };
    const jobId = `tr_${++this.seq}`;
    const job = {
      jobId,
      arxivId,
      baseId: baseIdOf(arxivId),
      title: String(payload.title || "").slice(0, 400),
      reportFile: typeof payload.reportFile === "string" ? payload.reportFile : "",
      paperIndex: Number.isInteger(payload.paperIndex) ? payload.paperIndex : -1,
      state: "queued",
      phase: "queued",
      label: "排队中",
      percent: 0,
      startedAt: Date.now(),
      controller: new AbortController(),
      autoRetries: 0,
      notBefore: 0,
    };
    this.jobs.set(jobId, job);
    this.order.push(jobId);
    this._emit(job);
    this._pump();
    return this._public(job);
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job || !ACTIVE.has(job.state)) return false;
    if (job.state === "queued") {
      job.state = "canceled";
      job.phase = "canceled";
      job.label = "已取消";
      job.finishedAt = Date.now();
      this._emit(job);
      return true;
    }
    job.canceled = true;
    job.controller.abort();
    return true;
  }

  _pump() {
    while (this.running < this.maxConcurrent) {
      const now = Date.now();
      const queued = this.order.map((id) => this.jobs.get(id)).filter((j) => j.state === "queued");
      const next = queued.find((j) => !(j.notBefore > now));
      if (!next) {
        // Only jobs waiting out a pause: come back when the first one is due.
        const due = queued.reduce((min, j) => Math.min(min, j.notBefore), Infinity);
        if (Number.isFinite(due)) this._schedulePump(due - now);
        return;
      }
      this.running++;
      this._run(next)
        .catch(() => {})
        .finally(() => {
          this.running--;
          this._pump();
        });
    }
  }

  _schedulePump(delayMs) {
    const at = Date.now() + Math.max(250, delayMs);
    if (this._pumpTimer && this._pumpAt <= at) return;
    if (this._pumpTimer) clearTimeout(this._pumpTimer);
    this._pumpAt = at;
    this._pumpTimer = setTimeout(() => {
      this._pumpTimer = null;
      this._pump();
    }, Math.min(at - Date.now(), MAX_TIMER_MS));
    if (typeof this._pumpTimer.unref === "function") this._pumpTimer.unref();
  }

  async _run(job) {
    job.state = "running";
    job.runStartedAt = Date.now();
    job.phase = "init";
    job.label = "准备中";
    this._emit(job);
    const workRoot = path.join(this.scratchRoot, job.jobId);
    const watchdog = setTimeout(() => {
      job.timedOut = true;
      job.controller.abort();
    }, this.watchdogMs);
    try {
      // A settings failure (no endpoint, bad base URL) is this job's error:
      // running the pipeline with {} would silently use built-in defaults.
      const settings = await this.getSettings();
      // An automatic retry keeps the failed attempt's log next to the job dir.
      if (job.autoRetries) {
        try {
          fs.renameSync(path.join(workRoot, "failure.log"), path.join(this.scratchRoot, `${job.jobId}.attempt${job.autoRetries}.failure.log`));
        } catch {}
      }
      // Synchronous on purpose (normally a no-op: job dirs are fresh): jobs
      // must reach the shared arXiv gate in the order they were started.
      fs.rmSync(workRoot, { recursive: true, force: true });
      const meta = await this.runner({
        arxivId: job.arxivId,
        title: job.title,
        workRoot,
        store: this.store,
        settings,
        signal: job.controller.signal,
        deps: this.deps,
        report: (update) => {
          if (!update || job.state !== "running") return;
          if (update.phase) job.phase = update.phase;
          if (update.label) job.label = update.label;
          if (Number.isFinite(update.percent)) job.percent = Math.max(job.percent || 0, Math.min(100, update.percent));
          if (update.model) job.model = update.model;
          if (update.detail) job.detail = update.detail;
          this._emit(job);
        },
      });
      // Clean up before announcing the result, so that the terminal state and
      // its event are published together.
      await fs.promises.rm(workRoot, { recursive: true, force: true }).catch(() => {});
      const stats = meta && meta.stats;
      job.units = (stats && Number.isInteger(stats.units) && stats.units) || 0;
      job.untranslated = (stats && Number.isInteger(stats.untranslated) && stats.untranslated > 0 && stats.untranslated) || 0;
      job.state = "done";
      job.phase = "done";
      // Segments the model kept failing on stay in English: say so.
      job.label = job.untranslated ? `翻译完成（${job.untranslated} 段未译）` : "翻译完成";
      job.percent = 100;
      job.token = meta && meta.token;
      job.hasOriginal = !!(meta && meta.files && meta.files.original);
      job.model = (meta && meta.model) || job.model;
      if (stats && (stats.promptTokens || stats.completionTokens)) {
        job.usage = { input: stats.promptTokens || 0, output: stats.completionTokens || 0 };
      }
      job.finishedAt = Date.now();
    } catch (error) {
      if (!job.canceled) {
        try {
          if (error && error.log) {
            fs.mkdirSync(workRoot, { recursive: true });
            fs.writeFileSync(path.join(workRoot, "failure.log"), String(error.log));
          }
        } catch {}
      }
      // Keep only the logs of a failed or canceled job: the unpacked source
      // and its two build copies can be hundreds of MB, and every retry gets
      // a fresh work directory.
      await Promise.all(
        ["src", "work", "baseline"].map((sub) => fs.promises.rm(path.join(workRoot, sub), { recursive: true, force: true }).catch(() => {}))
      );
      if (!job.canceled && !job.timedOut && (job.autoRetries || 0) < this.autoRetryMax && isTransientTranslationError(error)) {
        // Queue it again after a pause; finished segments come from the cache.
        job.autoRetries = (job.autoRetries || 0) + 1;
        const delayMs = Math.round(this.autoRetryDelayMs * (1 + Math.random() * 0.2));
        job.state = "queued";
        job.phase = "queued";
        job.label = `暂时失败（${friendlyError(error).slice(0, 60)}），${Math.round(delayMs / 1000)} 秒后自动重试`;
        job.percent = 0;
        job.controller = new AbortController();
        job.notBefore = Date.now() + delayMs;
        job.lastErrorCode = error.code;
        return;
      }
      job.finishedAt = Date.now();
      if (job.canceled) {
        job.state = "canceled";
        job.phase = "canceled";
        job.label = "已取消";
      } else {
        job.state = "error";
        job.phase = "error";
        job.errorCode = job.timedOut ? "WATCHDOG" : (error && error.code) || "ERROR";
        job.errorText = job.timedOut ? `超过 ${Math.round(this.watchdogMs / 60000)} 分钟未完成，已停止` : friendlyError(error);
        job.label = "翻译失败";
      }
    } finally {
      clearTimeout(watchdog);
      this._emit(job);
    }
  }
}

module.exports = { TranslateQueue, friendlyError, isTransientTranslationError };
