// In-memory job queue: each job is one local AI CLI paper-reading run.
// Bounded concurrency, url-dedup, cross-platform tree-kill cancel, a wall-clock
// watchdog, and post-run mapping back to the produced note folder.

const { shell } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const codexAdapter = require("./spawn-codex");
const claudeAdapter = require("./spawn-claude");
const traeAdapter = require("./spawn-trae");
const { makeParser, mapEvent } = require("./stream-parser");
const { cleanPaperCache, normalizeAppCacheDir } = require("./cache-clean");
const { repairFigures } = require("./figure-repair");
const { findBundledPaperReadingSkill } = require("./skill-locator");
const { classifyCodexFailure } = require("./codex-models");

let _seq = 0;
const nextId = () => "job_" + ++_seq;

function localDate() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function baseArxivId(id) {
  return id ? String(id).replace(/v\d+$/i, "") : null;
}

function safeExistingNote(vaultPath, notePath) {
  let root;
  let note;
  try {
    root = fs.realpathSync(vaultPath);
    const candidate = path.isAbsolute(notePath) ? notePath : path.resolve(root, notePath);
    note = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  const rel = path.relative(root, note);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
  return note;
}

// obsidian://open?path=<absolute note path>. Obsidian opens the most specific
// registered vault that contains the path, so a different vault that merely
// shares the configured vault's folder name can no longer capture the link.
// The configured vault spelling is kept (it is what Obsidian registered).
// Returns null when the note is missing or resolves outside the vault.
function obsidianNoteUri(vaultPath, notePath) {
  if (!vaultPath || !notePath) return null;
  const note = safeExistingNote(vaultPath, notePath);
  if (!note) return null;
  let rel;
  try {
    rel = path.relative(fs.realpathSync(vaultPath), note);
  } catch {
    return null;
  }
  return `obsidian://open?path=${encodeURIComponent(path.join(path.resolve(vaultPath), rel))}`;
}

// Codex exits 0 even when its sandbox declined every command, so a missing
// note should name that cause instead of looking like a silent success.
function sandboxDenial(stderr) {
  const m = /windows sandbox: [^\n"]+|elevated windows sandbox [^\n"]+|rejected: blocked by policy/i.exec(
    stderr || ""
  );
  return m ? m[0].trim() : null;
}

// Long papers at a high reasoning effort can take well over 20 minutes.
const WATCHDOG_MS = 30 * 60 * 1000;
// Upstream rate limits (429) are short-lived; a job is cooled down and retried
// a few times while the queue halves its parallelism for a while.
const RATE_LIMIT_MAX_RETRIES = 3;
// How many rejected models a job may step past before giving up.
const MODEL_FALLBACK_MAX = 2;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 5 * 60 * 1000;
const CAP_RESTORE_MS = 10 * 60 * 1000;
// Dropped connections, 5xx answers and a gateway's bare "Bad Request" right
// after it switched transports usually pass within minutes. Such a job is
// queued again after a growing pause instead of failing. The pauses add up to
// more than ten minutes, so a gateway's temporary fallback (magpie switches a
// refused WebSocket to plain HTTP for 10 minutes, and continued turns fail
// there with a bare 400) is outlasted.
const TRANSIENT_DELAYS_MS = [45 * 1000, 3 * 60 * 1000, 8 * 60 * 1000];
// A bare 400 might also be a request the upstream will never accept: try it
// twice at most.
const BARE_BAD_REQUEST_MAX_RETRIES = 2;
// Several transient failures close together mean the network or the upstream
// is down: the whole queue holds for a minute instead of starting new jobs
// into the outage.
const TRANSIENT_BURST = 3;
const TRANSIENT_BURST_WINDOW_MS = 2 * 60 * 1000;
const TRANSIENT_QUEUE_COOLDOWN_MS = 60 * 1000;

// A 400 that explains itself (context too long, invalid parameter, policy) is
// final; a bare "Bad Request" is not. "invalid_request_error" is only the type
// name every 400 carries.
const BAD_REQUEST_DETAIL_RE =
  /context|length|too (?:long|large)|maximum|token|invalid|not valid|unsupported|not supported|schema|parameter|policy|safety|filter|refus|must be|required|missing|unknown|exceed|instructions|store/i;
const NETWORK_FAILURE_RE =
  /connection lost|connection error|unexpected EOF|stream disconnected|stream closed before|error sending request|connection (?:reset|refused|closed|aborted)|socket disconnected|socket hang up|fetch failed|proxy connection ended|upstream connect error|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+|network (?:error|is unreachable)|(?:request|stream|response|upstream|idle|connect) timed? ?out/i;
const SERVER_FAILURE_RE =
  /\b(?:status(?: code)?|HTTP(?:\/\d(?:\.\d)?)?)["'\s:=]{0,4}5(?:00|02|03|04)\b|\b5(?:00|02|03|04)\s+(?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)|bad gateway|service unavailable|gateway time-?out|server_error|overloaded|temporarily unavailable/i;

// The last few non-empty lines of a stderr tail: an earlier, recovered
// "stream disconnected" must not make a later, permanent failure look
// transient.
function lastLines(text, n = 3) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-n)
    .join("\n");
}

// Whether a failed run is worth repeating later: null, or { kind, label }.
// The text is the run's final error (its error events) plus the last lines of
// its stderr.
function classifyTransientFailure(text) {
  const s = String(text || "");
  const bareBadRequest = s
    .split(/\r?\n/)
    .some((line) => /Bad Request/i.test(line) && !BAD_REQUEST_DETAIL_RE.test(line.replace(/invalid_request_error/gi, "")));
  if (bareBadRequest) return { kind: "bad-request", label: "上游返回 400 Bad Request（多为网关切换连接方式或网络波动）" };
  if (NETWORK_FAILURE_RE.test(s)) return { kind: "network", label: "网络连接中断" };
  if (SERVER_FAILURE_RE.test(s)) return { kind: "server", label: "上游服务暂时不可用" };
  return null;
}

// Without an upstream catalog the settings pass through unchanged.
function defaultResolveModel(s) {
  return {
    model: (s && s.codexModel) || "",
    reasoningEffort: (s && s.codexReasoningEffort) || "",
    note: "",
  };
}

class JobQueue {
  // settings: () => current settings object; onProgress: (evt) => void;
  // cacheDir: the main-process-derived <userData>/paper-cache path;
  // resolveModel: async (settings, job) => { model, reasoningEffort, note }
  // for Codex jobs (defaults to the raw settings).
  constructor({ settings, onProgress, cacheDir, resolveModel, diag }) {
    this.settings = settings;
    this.onProgress = onProgress || (() => {});
    this.cacheDir = normalizeAppCacheDir(cacheDir);
    this.resolveModel = typeof resolveModel === "function" ? resolveModel : defaultResolveModel;
    this.jobs = [];
    this._cooldownUntil = 0;
    this._capOverride = null;
    this._capRestoreAt = 0;
    this._pumpTimer = null;
    this._pumpAt = 0;
    this._transientAt = [];
    // Optional diagnostics sink: (event, fields) => void. Never gets secrets.
    this.diag = typeof diag === "function" ? diag : () => {};
  }

  snapshot() {
    return this.jobs.map((j) => ({
      id: j.id,
      paperIndex: j.payload.paperIndex,
      reportFile: j.payload.reportFile,
      url: j.payload.url,
      arxivId: j.payload.arxivId,
      title: j.title,
      state: j.state,
      phase: j.phase,
      label: j.label,
      startedAt: j.startedAt,
      durationMs: j.durationMs,
      usage: j.usage,
      costUsd: j.costUsd,
      provider: j.provider,
      folderPath: j.folderPath,
      noteRel: j.noteRel || null,
      errorText: j.errorText,
      model: j.model,
      reasoningEffort: j.reasoningEffort,
      attempt: j.attempt,
    }));
  }

  findActiveByUrl(url) {
    return this.jobs.find(
      (j) => j.payload.url === url && (j.state === "queued" || j.state === "running")
    );
  }

  _runningCount() {
    return this.jobs.filter((j) => j.state === "running").length;
  }

  enqueue(payload, runtime = {}) {
    const job = {
      id: nextId(),
      payload,
      state: "queued",
      phase: "",
      label: "排队中",
      title: payload.title || payload.url,
      startedAt: Date.now(),
      child: null,
      stderr: "",
      folderPath: null,
      notePath: null,
      errorText: "",
      t0: 0,
      dateAtStart: null,
      watchdog: null,
      _result: null,
      usage: null,
      costUsd: null,
      durationMs: null,
      endedAt: 0,
      provider: null,
      model: "",
      reasoningEffort: "",
      modelNote: "",
      modelFallback: false,
      excludedModels: [],
      attempt: 0,
      rateLimitRetries: 0,
      transientRetries: 0,
      notBefore: 0,
      runtime: {
        pythonPath: typeof runtime.pythonPath === "string" ? runtime.pythonPath : "",
        pythonReadRoots: Array.isArray(runtime.pythonReadRoots)
          ? runtime.pythonReadRoots.slice()
          : [],
      },
    };
    this.jobs.push(job);
    this._emit(job);
    this._pump();
    return job;
  }

  _emit(job, extra) {
    this.onProgress({
      jobId: job.id,
      paperIndex: job.payload.paperIndex,
      reportFile: job.payload.reportFile,
      url: job.payload.url,
      arxivId: job.payload.arxivId,
      title: job.title,
      state: job.state,
      phase: job.phase,
      label: job.label,
      folderPath: job.folderPath,
      noteRel: job.noteRel || null,
      errorText: job.errorText,
      startedAt: job.startedAt,
      durationMs: job.durationMs,
      usage: job.usage,
      costUsd: job.costUsd,
      provider: job.provider,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      attempt: job.attempt,
      ...(extra || {}),
    });
  }

  _effectiveCap(s) {
    if (this._capOverride != null && Date.now() >= this._capRestoreAt) this._capOverride = null;
    let cap = s.concurrency || 2;
    if (this._capOverride != null) cap = Math.min(cap, this._capOverride);
    return Math.max(1, cap);
  }

  _pump() {
    const s = this.settings();
    const now = Date.now();
    if (now < this._cooldownUntil) {
      this._schedulePump(this._cooldownUntil - now);
      return;
    }
    const cap = this._effectiveCap(s);
    let nextDue = 0;
    for (const job of this.jobs) {
      if (job.state !== "queued") continue;
      if (job.notBefore > now) {
        nextDue = nextDue ? Math.min(nextDue, job.notBefore) : job.notBefore;
        continue;
      }
      if (this._runningCount() >= cap) break;
      this._start(job, s);
    }
    if (nextDue) this._schedulePump(nextDue - now);
  }

  // One pending timer at most; an earlier pump re-evaluates everything anyway.
  _schedulePump(delayMs) {
    const at = Date.now() + Math.max(250, delayMs || 0);
    if (this._pumpTimer && this._pumpAt <= at) return;
    if (this._pumpTimer) clearTimeout(this._pumpTimer);
    this._pumpAt = at;
    this._pumpTimer = setTimeout(() => {
      this._pumpTimer = null;
      this._pump();
    }, at - Date.now());
    if (typeof this._pumpTimer.unref === "function") this._pumpTimer.unref();
  }

  _start(job, s) {
    const provider = ["codex", "claude", "trae"].includes(s.provider) ? s.provider : "codex";
    const adapter =
      provider === "codex" ? codexAdapter : provider === "claude" ? claudeAdapter : traeAdapter;
    const executablePath = provider === "codex"
      ? adapter.resolveCodexPath(s.codexPath)
      : provider === "claude"
        ? adapter.resolveClaudePath(s.claudePath)
        : adapter.resolveTraePath(s.traePath);
    if (!executablePath) {
      const name = provider === "codex" ? "Codex CLI" : provider === "claude" ? "claude" : "Trae CLI";
      return this._fail(job, `${name} 未找到（请在设置中指定路径）`);
    }
    if (!s.vaultPath || !fs.existsSync(s.vaultPath)) return this._fail(job, "vault 路径无效");
    const skillPath = findBundledPaperReadingSkill();
    if (!skillPath) return this._fail(job, "App 内置的 paper-reading 技能缺失");
    if (!this.cacheDir) return this._fail(job, "App 缓存目录无效，请重启 PaperReader");

    job.provider = provider;
    job.state = "running";
    job.phase = "init";
    job.label = "启动中";
    job.t0 = Date.now();
    job.dateAtStart = localDate();
    this._emit(job);

    const context = { provider, adapter, executablePath, skillPath };
    if (provider !== "codex") return this._launch(job, s, context, defaultResolveModel(s));
    // Resolve the model against the current upstream before spawning. After a
    // rejection the resolver sees `job.excludedModels` and picks the next
    // model of the catalog; the CLI default may itself have been rejected.
    Promise.resolve()
      .then(() => this.resolveModel(s, job))
      .catch(() => defaultResolveModel(s))
      .then((resolved) => {
        if (job.state !== "running" || job.child) return; // canceled while resolving
        const choice = resolved || defaultResolveModel(s);
        const excluded = job.excludedModels || [];
        if (excluded.length && excluded.includes(choice.model || "")) {
          const tried = excluded.map((m) => m || "Codex 默认模型").join("、");
          return this._fail(job, `当前上游不支持已尝试的模型（${tried}），请在设置中填写该账号可用的模型`);
        }
        this._launch(job, s, context, choice);
      });
  }

  _launch(job, s, { provider, adapter, executablePath, skillPath }, choice) {
    job.model = provider === "codex" ? choice.model || "" : "";
    job.reasoningEffort = provider === "codex" ? choice.reasoningEffort || "" : "";
    job.modelNote = (provider === "codex" && choice.note) || "";
    if (provider === "codex") {
      const shown = job.model || "Codex 默认模型";
      this._emit(job, {
        detail:
          `模型 ${shown}${job.reasoningEffort ? " @ " + job.reasoningEffort : ""}` +
          (job.modelNote ? `（${job.modelNote}）` : ""),
      });
    }

    let child;
    try {
      if (provider === "codex") {
        child = adapter.spawnRead({
          codexPath: executablePath,
          vaultPath: s.vaultPath,
          cacheDir: this.cacheDir,
          skillPath,
          url: job.payload.url,
          query: job.payload.query,
          model: job.model,
          reasoningEffort: job.reasoningEffort,
          pythonPath: job.runtime && job.runtime.pythonPath,
          pythonReadRoots: job.runtime && job.runtime.pythonReadRoots,
        });
      } else if (provider === "claude") {
        child = adapter.spawnRead({
          claudePath: executablePath,
          vaultPath: s.vaultPath,
          cacheDir: this.cacheDir,
          skillPath,
          url: job.payload.url,
          query: job.payload.query,
          model: s.model,
          permissionMode: s.permissionMode,
          maxBudgetUsd: s.maxBudgetUsd,
          pythonPath: job.runtime && job.runtime.pythonPath,
        });
      } else {
        child = adapter.spawnRead({
          traePath: executablePath,
          vaultPath: s.vaultPath,
          cacheDir: this.cacheDir,
          skillPath,
          url: job.payload.url,
          query: job.payload.query,
          model: s.traeModel,
          backendVariant: s.traeBackendVariant,
          reasoningEffort: s.traeReasoningEffort,
          permissionMode: s.permissionMode,
          pythonPath: job.runtime && job.runtime.pythonPath,
        });
      }
    } catch (e) {
      return this._fail(job, "spawn 失败：" + e.message);
    }
    job.child = child;

    const parser = makeParser((raw) => this._onEvent(job, raw));
    child.stdout.on("data", (d) => parser.feed(d));
    child.stderr.on("data", (d) => {
      job.stderr = (job.stderr + d).slice(-8192);
    });
    child.on("error", (e) => this._fail(job, "进程错误：" + e.message));
    child.on("close", (code) => {
      parser.flush();
      this._onClose(job, code);
    });

    job.watchdog = setTimeout(() => {
      if (job.state === "running") {
        this._cancelChild(job);
        this._fail(job, `超时（>${Math.round(WATCHDOG_MS / 60000)}min）已终止`);
      }
    }, WATCHDOG_MS);
  }

  _onEvent(job, raw) {
    const ev = mapEvent(raw);
    if (!ev) return;
    switch (ev.kind) {
      case "init":
        if (Array.isArray(ev.skills) && !ev.skills.includes("paper-reading")) {
          job.label = "⚠ 未发现 paper-reading 技能（vault 路径可能不对）";
          this._emit(job, { phase: "warn", label: job.label });
        }
        return;
      case "warn":
        this._emit(job, { phase: "warn", label: ev.label });
        return;
      case "phase":
        job.phase = ev.phase;
        job.label = ev.label;
        if (ev.phase === "write" && ev.detail && /\.md$/i.test(ev.detail)) {
          job.notePath = ev.detail;
        }
        this._emit(job, { detail: ev.detail });
        return;
      case "text":
        this._emit(job, { phase: job.phase || "running", label: job.label, detail: ev.text });
        return;
      case "done":
        if (!job._result || !job._result.isError) job._result = ev;
        job.usage = ev.usage || null;
        job.costUsd = ev.costUsd != null ? ev.costUsd : null;
        if (ev.isError) job.errorText = ev.resultText || "读取出错";
        return;
    }
  }

  _onClose(job, code) {
    if (job.watchdog) {
      clearTimeout(job.watchdog);
      job.watchdog = null;
    }
    if (["canceled", "error", "done"].includes(job.state)) return this._pump();

    const res = job._result;
    if (res && res.isError) {
      return this._failOrRecover(job, job.errorText || `读取失败 (code ${code})`);
    }
    if (code !== 0) {
      const tail = (job.stderr || "").trim().split("\n").filter(Boolean).pop();
      return this._failOrRecover(job, tail || `退出码 ${code}`);
    }
    if (!res && code === 0) {
      return this._fail(job, "CLI 已退出，但未返回完成事件");
    }

    job.folderPath = this._resolveFolder(job);
    if (!job.folderPath) {
      const denial = sandboxDenial(job.stderr);
      return this._fail(
        job,
        denial
          ? `CLI 已完成，但未找到本次生成的笔记（Codex 沙箱拒绝了命令：${denial}）`
          : "CLI 已完成，但未找到本次生成的笔记"
      );
    }
    job.endedAt = Date.now();
    job.durationMs = job.endedAt - job.startedAt;
    job.state = "done";
    job.phase = "done";
    job.label = "已生成";
    job.noteRel = this._noteRel(job);
    this._emit(job);
    this._repairFigures(job);
    this._cleanCache(job);
    this._pump();
  }

  // Backstop for dangling figure embeds: if the note references figures the read
  // never actually downloaded, fetch them from the arxiv HTML. Async + best-effort
  // — only adds missing files, never edits the note. (See app/figure-repair.js.)
  _repairFigures(job) {
    if (!job.folderPath) return;
    const vaultPath = this.settings().vaultPath;
    const python = (job.runtime && job.runtime.pythonPath) || undefined;
    repairFigures(job.folderPath, vaultPath, { provider: job.provider, python })
      .then((r) => {
        if (r && r.fetched > 0) {
          this._emit(job, { phase: "done", label: `已生成（补回 ${r.fetched} 张缺图）` });
        }
        if (r && r.failures && r.failures.length) {
          console.warn("[queue] figure repair partial:", job.id, JSON.stringify(r.failures));
        }
      })
      .catch((e) => console.error("[queue] figure repair failed:", e));
  }

  // After a note is produced, drop this paper's intermediate files from the
  // app-owned cache. Per-paper only: concurrent reads may still use the root.
  _cleanCache(job) {
    try {
      let id = job.payload.arxivId;
      if (job.folderPath) {
        const pdf = fs.readdirSync(job.folderPath).find((f) => /\.pdf$/i.test(f));
        if (pdf) id = pdf.replace(/\.pdf$/i, ""); // base id from the produced folder (covers name-based reads)
      }
      cleanPaperCache(this.cacheDir, id);
    } catch {}
  }

  // Failures that a fresh attempt can fix are requeued instead of failed: a
  // model the current upstream rejects falls back to the CLI default (Codex),
  // a 429 cools down and retries (Codex), and dropped connections, 5xx answers
  // and bare 400s wait and retry (every provider). A used-up account quota is
  // final.
  _failOrRecover(job, msg) {
    // The session may break after the note was written (a dropped stream on a
    // late turn): keep that note instead of reading the paper again.
    const written = this._freshNoteFolder(job);
    if (written) return this._finishWithNote(job, written, msg);
    const text = `${msg}\n${job.errorText || ""}\n${job.stderr || ""}`;
    if (job.provider === "codex") {
      const failure = classifyCodexFailure(text);
      if (failure.kind === "model-unsupported" && (job.excludedModels || []).length < MODEL_FALLBACK_MAX) {
        job.excludedModels = [...(job.excludedModels || []), job.model || ""];
        return this._requeue(job, {
          modelFallback: true,
          label: `模型 ${job.model || "（Codex 默认）"} 当前上游不支持，改用目录中的其他模型重试`,
        });
      }
      if (failure.kind === "rate-limit" && job.rateLimitRetries < RATE_LIMIT_MAX_RETRIES) {
        job.rateLimitRetries += 1;
        const delayMs = Math.min(
          RATE_LIMIT_COOLDOWN_MS * job.rateLimitRetries,
          RATE_LIMIT_MAX_COOLDOWN_MS
        );
        this._throttle(delayMs);
        return this._requeue(job, {
          delayMs,
          label:
            `上游限流（429），${Math.round(delayMs / 1000)} 秒后自动重试` +
            `（第 ${job.rateLimitRetries}/${RATE_LIMIT_MAX_RETRIES} 次）`,
        });
      }
      if (failure.kind === "usage-limit") {
        const reset = failure.resetsInSeconds
          ? `，约 ${Math.max(1, Math.ceil(failure.resetsInSeconds / 60))} 分钟后重置`
          : "";
        return this._fail(job, `账号用量已达上限${reset}：${msg}`);
      }
      if (failure.kind === "rate-limit") return this._fail(job, msg);
    }
    const transient = classifyTransientFailure(`${msg}\n${job.errorText || ""}\n${lastLines(job.stderr, 3)}`);
    const retries = job.transientRetries || 0;
    const limit = transient && transient.kind === "bad-request" ? BARE_BAD_REQUEST_MAX_RETRIES : TRANSIENT_DELAYS_MS.length;
    if (transient && retries < limit) {
      job.transientRetries = retries + 1;
      // A little jitter keeps jobs that failed together from retrying together.
      const delayMs = Math.round(TRANSIENT_DELAYS_MS[retries] * (1 + Math.random() * 0.2));
      this._noteTransient();
      this.diag("reading.retry", {
        jobId: job.id,
        provider: job.provider,
        model: job.model || "",
        kind: transient.kind,
        retry: job.transientRetries,
        delayMs,
        message: String(msg || "").slice(0, 300),
      });
      return this._requeue(job, {
        delayMs,
        label: `${transient.label}，${Math.round(delayMs / 1000)} 秒后自动重试（第 ${job.transientRetries}/${limit} 次）`,
      });
    }
    return this._fail(job, msg);
  }

  // The folder of a note this run itself reported writing, if that note is
  // still there and was written after the run started; otherwise null.
  _freshNoteFolder(job) {
    if (!job || !job.notePath) return null;
    const note = safeExistingNote(this.settings().vaultPath, job.notePath);
    if (!note || !/\.md$/i.test(note)) return null;
    try {
      if (fs.statSync(note).mtimeMs < (job.t0 || job.startedAt || 0) - 5000) return null;
    } catch {
      return null;
    }
    return path.dirname(note);
  }

  // The run failed after its note was written: done, with the failure named.
  _finishWithNote(job, folder, msg) {
    job.folderPath = folder;
    job.endedAt = Date.now();
    job.durationMs = job.endedAt - job.startedAt;
    job.state = "done";
    job.phase = "done";
    const reason = String(msg || "").replace(/\s+/g, " ").trim().slice(0, 80);
    job.label = reason ? `已生成（笔记写完后会话中断：${reason}）` : "已生成（笔记写完后会话中断）";
    job.noteRel = this._noteRel(job);
    this.diag("reading.done-after-failure", {
      jobId: job.id,
      provider: job.provider || "",
      model: job.model || "",
      message: String(msg || "").slice(0, 300),
    });
    this._emit(job);
    this._repairFigures(job);
    this._cleanCache(job);
    this._pump();
  }

  // Remember transient failures; a burst holds the whole queue for a while.
  _noteTransient() {
    const now = Date.now();
    this._transientAt = this._transientAt.filter((at) => now - at < TRANSIENT_BURST_WINDOW_MS);
    this._transientAt.push(now);
    if (this._transientAt.length >= TRANSIENT_BURST) {
      this._cooldownUntil = Math.max(this._cooldownUntil, now + TRANSIENT_QUEUE_COOLDOWN_MS);
    }
  }

  _throttle(delayMs) {
    // Halve whatever parallelism is currently in effect (the setting or an
    // earlier override).
    const base = this._effectiveCap(this.settings());
    this._capOverride = Math.max(1, Math.floor(base / 2));
    this._capRestoreAt = Date.now() + CAP_RESTORE_MS;
    this._cooldownUntil = Math.max(this._cooldownUntil, Date.now() + delayMs);
  }

  _requeue(job, { delayMs = 0, label, modelFallback = false } = {}) {
    if (job.watchdog) {
      clearTimeout(job.watchdog);
      job.watchdog = null;
    }
    job.child = null;
    job.stderr = "";
    job._result = null;
    job.notePath = null;
    job.noteRel = null;
    job.errorText = "";
    job.usage = null;
    job.costUsd = null;
    job.phase = "";
    job.state = "queued";
    job.label = label || "排队中";
    job.attempt += 1;
    if (modelFallback) job.modelFallback = true;
    job.notBefore = Date.now() + delayMs;
    this._emit(job, { detail: job.label });
    this._pump();
  }

  _fail(job, msg) {
    if (job.watchdog) {
      clearTimeout(job.watchdog);
      job.watchdog = null;
    }
    if (!job.durationMs) job.durationMs = Date.now() - job.startedAt;
    job.state = "error";
    job.phase = "error";
    job.label = msg;
    job.errorText = msg;
    this.diag("reading.fail", {
      jobId: job.id,
      provider: job.provider || "",
      model: job.model || "",
      attempt: job.attempt || 0,
      message: String(msg || "").slice(0, 500),
    });
    this._emit(job);
    this._pump();
  }

  // Map a finished job to the produced folder: the newest dir under
  // <vault>/<dateAtStart>/ created after the job started, preferring one that
  // contains <id>.pdf (exact even with concurrent reads into the same date).
  _resolveFolder(job) {
    const s = this.settings();
    if (job.notePath) {
      const note = safeExistingNote(s.vaultPath, job.notePath);
      if (note) {
        try {
          if (fs.statSync(note).mtimeMs >= job.t0 - 5000) {
            const folder = path.dirname(note);
            const id = baseArxivId(job.payload.arxivId);
            if (!id || fs.existsSync(path.join(folder, id + ".pdf"))) return folder;
          }
        } catch {}
      }
    }
    const dir = path.join(s.vaultPath, job.dateAtStart || localDate());
    if (!fs.existsSync(dir)) return null;
    let entries = [];
    try {
      entries = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => {
          const p = path.join(dir, d.name);
          let t = 0;
          try {
            const st = fs.statSync(p);
            t = Math.max(st.birthtimeMs || 0, st.mtimeMs || 0);
            for (const file of fs.readdirSync(p)) {
              if (!/\.(md|pdf)$/i.test(file)) continue;
              try {
                t = Math.max(t, fs.statSync(path.join(p, file)).mtimeMs || 0);
              } catch {}
            }
          } catch {}
          return { p, t };
        });
    } catch {
      return null;
    }
    const pool = entries.filter((e) => e.t >= job.t0 - 5000);
    if (!pool.length) return null;
    const id = baseArxivId(job.payload.arxivId);
    if (id) {
      const m = pool.find((e) => fs.existsSync(path.join(e.p, id + ".pdf")));
      if (m) return m.p;
      return null;
    }
    const candidates = pool.filter((e) => {
      const expected = path.join(e.p, path.basename(e.p) + ".md");
      return fs.existsSync(expected);
    });
    return candidates.length === 1 ? candidates[0].p : null;
  }

  cancel(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, reason: "not-found" };
    if (job.state === "queued" || job.state === "running") {
      job.durationMs = Date.now() - job.startedAt;
    }
    if (job.state === "queued") {
      job.state = "canceled";
      job.label = "已取消";
      this._emit(job);
      return { ok: true };
    }
    if (job.state === "running") {
      job.state = "canceled";
      job.label = "已取消";
      this._cancelChild(job);
      this._emit(job);
      this._pump();
      return { ok: true };
    }
    return { ok: false, reason: "not-active" };
  }

  _cancelChild(job) {
    const child = job.child;
    if (!child || child.pid == null) return;
    try {
      if (process.platform === "win32") {
        // /T kills the CLI + its subprocess tree; /F forces termination.
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        try {
          process.kill(-child.pid, "SIGTERM"); // negative pid = the process group
        } catch {
          child.kill("SIGTERM");
        }
        setTimeout(() => {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {}
        }, 3000);
      }
    } catch (e) {
      console.error("[queue] cancel kill failed:", e);
    }
  }

  // The note a finished job produced: the canonical <folder>/<folder name>.md
  // first (the CLI's last reported ".md" write can be a code README), then the
  // reported path. Relative paths resolve against the vault, never the process
  // working directory, and the result must stay inside the vault.
  _noteAbs(job) {
    const vaultPath = this.settings().vaultPath;
    if (!vaultPath || !job) return null;
    const candidates = [];
    if (job.folderPath) candidates.push(path.join(job.folderPath, path.basename(job.folderPath) + ".md"));
    if (job.notePath) candidates.push(job.notePath);
    for (const candidate of candidates) {
      if (!/\.md$/i.test(candidate)) continue;
      const note = safeExistingNote(vaultPath, candidate);
      if (note && /\.md$/i.test(note)) return note;
    }
    return null;
  }

  // Vault-relative note path ("/" separators, no ".md") for the shell.
  _noteRel(job) {
    const note = this._noteAbs(job);
    if (!note) return null;
    try {
      const rel = path.relative(fs.realpathSync(this.settings().vaultPath), note);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
      return rel.split(path.sep).join("/").replace(/\.md$/i, "");
    } catch {
      return null;
    }
  }

  // For the in-app reader: { state: "missing" } | { state } while not done |
  // { state: "done", note: <absolute path> | null, baseId }.
  noteFor(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { state: "missing" };
    if (job.state !== "done") return { state: job.state };
    const baseId = baseArxivId(job.payload && job.payload.arxivId);
    return { state: "done", note: this._noteAbs(job), baseId: baseId ? baseId.toLowerCase() : "" };
  }

  _notePathFor(job) {
    return this._noteAbs(job);
  }

  openFolder(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job || !job.folderPath) return { ok: false, reason: "no-folder" };
    shell.openPath(job.folderPath);
    return { ok: true };
  }

  // Opens the note by absolute path (see obsidianNoteUri); falls back to
  // opening the folder if the note can't be resolved inside the vault.
  openInObsidian(jobId) {
    const job = this.jobs.find((j) => j.id === jobId);
    if (!job) return { ok: false, reason: "not-found" };
    const note = this._notePathFor(job);
    const uri = note && obsidianNoteUri(this.settings().vaultPath, note);
    if (!uri) {
      if (job.folderPath) {
        shell.openPath(job.folderPath);
        return { ok: true, fallback: "folder" };
      }
      return { ok: false, reason: "no-note" };
    }
    shell.openExternal(uri);
    return { ok: true, uri };
  }
}

module.exports = { JobQueue, localDate, baseArxivId, safeExistingNote, obsidianNoteUri, classifyTransientFailure };
