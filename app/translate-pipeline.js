// One paper, end to end: arXiv e-print → Chinese PDF via the local LLM API
// and XeLaTeX. Pure orchestration over injected dependencies so it can run
// in tests without network, TeX, or Electron.
//
// Steps: resolve model + TeX → download e-print → unpack safely → find main
// .tex and inline \input files → segment → (baseline compile of the untouched
// source runs in parallel, and arXiv's PDF downloads in the background) →
// translate units in batches → assemble + compile → if the translation
// introduced TeX errors, revert the offending units and recompile (log line
// mapping, runaway-argument text, moving arguments, then bisection as a last
// resort) → install zh.pdf (+ arXiv's PDF) in the store. When the baseline
// fails only because of the inlining (the original tree compiles), the text is
// flattened conservatively and translated once more (cached segments reused).

const fs = require("fs");
const path = require("path");
const source = require("./arxiv-source");
const project = require("./tex-project");
const seg = require("./tex-segment");
const compiler = require("./tex-compile");
const { createLlmClient } = require("./llm-client");
const translator = require("./paper-translator");

// Preference order when no model is configured (first id/substring match in
// the endpoint's /models list wins). Fast, inexpensive models first.
const PREFERRED_MODELS = [
  "yzy-cc/claude-haiku-4-5",
  "claude-haiku-4-5",
  "claude-haiku",
  "gemini-2.5-flash",
  "deepseek-chat",
  "deepseek-v3",
  "qwen-plus",
  "gpt-4o-mini",
  "gpt-4.1-mini",
];

const MAX_FIX_ROUNDS = 4;
// Where ctex is loaded, in the order tried by the baseline compile.
const PLACEMENTS = Object.freeze(["after-class", "before-document"]);
const MAX_BISECT_COMPILES = 6;
// arXiv's PDF: total budget from the start of the download (gate waits and
// retries included), and how long a finished translation waits for it.
const ORIGINAL_PDF_BUDGET_MS = 10 * 60 * 1000;
const ORIGINAL_PDF_GRACE_MS = 20 * 1000;
// failure.log: the first error is near the start of a TeX log, the summary at the end.
const LOG_HEAD_CHARS = 8 * 1024;
const LOG_TAIL_CHARS = 12 * 1024;

class PipelineError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "PipelineError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function abortError() {
  return Object.assign(new Error("aborted"), { name: "AbortError", code: "ABORTED" });
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

async function pickModel(client, configured, signal) {
  if (configured) return configured;
  let models = [];
  try {
    models = await client.listModels(signal);
  } catch (error) {
    // A cancel while the list loads is a cancel, not a configuration problem.
    if (error && error.code === "ABORTED") throw error;
    throw new PipelineError("NO_MODEL", `未设置翻译模型，且无法从接口获取模型列表：${error.message}`);
  }
  const ids = models.map((m) => m.id);
  for (const want of PREFERRED_MODELS) {
    const exact = ids.find((id) => id === want);
    if (exact) return exact;
  }
  for (const want of PREFERRED_MODELS) {
    const partial = ids.find((id) => id.toLowerCase().includes(want.toLowerCase()));
    if (partial) return partial;
  }
  if (ids.length === 1) return ids[0];
  throw new PipelineError("NO_MODEL", "未设置翻译模型：请在设置 → 全文翻译中选择一个模型");
}

// Multiset difference of error messages (line numbers differ between the
// baseline and translated builds, messages do not).
function newErrors(errors, baselineErrors) {
  const budget = new Map();
  for (const e of baselineErrors || []) budget.set(compiler.errorKey(e), (budget.get(compiler.errorKey(e)) || 0) + 1);
  const out = [];
  for (const e of errors || []) {
    const key = compiler.errorKey(e);
    const left = budget.get(key) || 0;
    if (left > 0) budget.set(key, left - 1);
    else out.push(e);
  }
  return out;
}

function mapErrorsToUnits(errors, unitLines, lineOffset, mainBase) {
  const hits = new Set();
  const translated = unitLines.filter((u) => u.translated);
  for (const e of errors) {
    if (!e.line || !e.file || path.posix.basename(e.file) !== mainBase) continue;
    const line = e.line - lineOffset;
    let unit = translated.find((u) => line >= u.startLine && line <= u.endLine);
    if (!unit) {
      // Errors are often detected a little after the text that caused them.
      const before = translated.filter((u) => u.endLine <= line && line - u.endLine <= 40);
      unit = before[before.length - 1];
    }
    if (unit) hits.add(unit.id);
  }
  return hits;
}

// "Runaway argument?" is followed by the start of the runaway text; find the
// translated unit whose restored LaTeX contains it.
function runawayUnits(log, assembledTex, unitLines) {
  const hits = new Set();
  const lines = assembledTex.split("\n");
  for (const m of String(log || "").matchAll(/Runaway argument\?\s*\n([^\n]{8,})/g)) {
    const needle = m[1].replace(/\s+$/, "").slice(0, 60);
    if (needle.length < 8) continue;
    for (const u of unitLines) {
      if (!u.translated) continue;
      const text = lines.slice(u.startLine - 1, u.endLine).join("\n");
      if (text.includes(needle)) hits.add(u.id);
    }
  }
  return hits;
}

// Plain recursive copy of files and directories (symlinks are skipped; the
// unpacker never writes any). Not fs.cpSync: its native implementation
// crashes some Node 24 releases outright (0xC0000409, no exception) when the
// path contains non-ASCII characters, e.g. under a Chinese Windows user name.
// Async: it runs on the Electron main thread, and a source can hold thousands
// of figure files.
async function copyTree(src, dest) {
  await fs.promises.mkdir(dest, { recursive: true });
  for (const entry of await fs.promises.readdir(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await fs.promises.copyFile(from, to);
  }
}

function tail(text, max = 200000) {
  const s = String(text || "");
  return s.length > max ? s.slice(s.length - max) : s;
}

// The start and the end of a long log, with a marker where the middle was cut:
// TeX's first error (the cause) is near the start, the summary at the end.
function headTail(text, head = LOG_HEAD_CHARS, end = LOG_TAIL_CHARS) {
  const s = String(text || "");
  if (s.length <= head + end) return s;
  const omitted = s.length - head - end;
  return `${s.slice(0, head)}\n\n[... PaperReader: ${omitted} characters omitted ...]\n\n${s.slice(s.length - end)}`;
}

function firstErrors(parsed, n = 3) {
  return (parsed && parsed.errors ? parsed.errors : []).slice(0, n).map((e) => `${e.file || "?"}:${e.line || "?"}: ${e.message}`);
}

// The PDF driver's own complaint (an image Ghostscript cannot convert, ...)
// when the XeLaTeX passes themselves were clean.
function driverProblem(result) {
  const d = result && result.driver;
  if (!d || d.code === 0 || d.code == null) return "";
  const lines = String(d.output || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const pick = [...lines].reverse().find((l) => /error|fatal|fail|cannot|can't|unable|not found|invalid/i.test(l)) || lines[lines.length - 1] || "";
  return `xdvipdfmx 无法生成 PDF${pick ? `（${pick.slice(0, 200)}）` : ""}`;
}

function driverLog(result) {
  const d = result && result.driver;
  return d && d.code ? `\n--- xdvipdfmx (exit ${d.code}) ---\n${d.output || ""}` : "";
}

// Failures that loading ctex at the other place cannot fix: compiling the
// baseline again would only double the wait.
function placementCannotHelp(result) {
  if (!result) return false;
  if (result.error && result.error.code === "TEX_TIMEOUT") return true;
  const errors = result.parsed && result.parsed.errors;
  return !!(result.driver && result.driver.code && !(errors && errors.length));
}

// A failed baseline that inlining \input files may have caused: TeX ran and
// reported errors (not a missing engine, a timeout or a PDF-driver problem)
// on a text with inlined files.
function inliningMayBeAtFault(baseline, flat) {
  return !!(flat && flat.inlined.length && baseline && !baseline.ok && !baseline.aborted && !baseline.error && !placementCannotHelp(baseline));
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ctx: {
//   arxivId, title, workRoot, store, settings: { baseUrl, apiKey, model, concurrency, texDir, glossary, fontset, reasoningEffort,
//     downloadOriginal, originalPdfBudgetMs, originalPdfGraceMs, originalPdfBackoffMs, breakerBackoffMs },
//   signal, report(update), deps: { fetchArxiv, fetchLlm, gate, findTex, compile, userAgent }
// }
// `cleanup` collects functions that stop background work (see runPipeline).
async function runSteps(ctx, cleanup) {
  const { arxivId, store, signal } = ctx;
  const settings = ctx.settings || {};
  const deps = ctx.deps || {};
  const emit = typeof ctx.report === "function" ? ctx.report : () => {};
  let lastPercent = 0;
  const report = (update) => {
    if (update && Number.isFinite(update.percent)) lastPercent = Math.max(lastPercent, update.percent);
    emit(update);
  };
  const started = Date.now();
  if (!source.isArxivId(arxivId)) throw new PipelineError("BAD_ID", `无效的 arXiv 编号：${arxivId}`);
  if (!ctx.workRoot || !path.isAbsolute(ctx.workRoot)) throw new PipelineError("BAD_WORKDIR", "work directory must be absolute");

  // --- environment ---------------------------------------------------------
  report({ phase: "init", label: "检查环境", percent: 2 });
  const tex = (deps.findTex || compiler.findTex)({ configuredDir: settings.texDir || "" });
  if (!tex) throw new PipelineError("TEX_NOT_FOUND", "未找到 XeLaTeX：请安装 TeX Live 或 MiKTeX，或在设置中指定 TeX 的 bin 目录");
  const client = createLlmClient({
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    fetchImpl: deps.fetchLlm,
    timeoutMs: settings.requestTimeoutMs || 150000,
    maxRetries: settings.requestRetries == null ? 3 : settings.requestRetries,
    userAgent: deps.userAgent,
  });
  const model = await pickModel(client, settings.model, signal);
  throwIfAborted(signal);

  // --- source --------------------------------------------------------------
  report({ phase: "download", label: "下载 LaTeX 源码", percent: 5, model });
  let reportedMb = 0;
  const eprint = await source.fetchEprint(arxivId, {
    fetchImpl: deps.fetchArxiv,
    gate: deps.gate,
    signal,
    userAgent: deps.userAgent,
    // Large sources (tens of MB of figures) take a while: show the bytes.
    onProgress: (received, declared) => {
      const mb = Math.floor(received / 1048576);
      if (mb <= reportedMb) return;
      reportedMb = mb;
      const of = declared ? `/${Math.max(mb, Math.ceil(declared / 1048576))}` : "";
      report({ phase: "download", label: `下载 LaTeX 源码 ${mb}${of} MB`, percent: 5, model });
    },
  });
  throwIfAborted(signal);
  report({ phase: "extract", label: "解压源码", percent: 9, model });
  fs.mkdirSync(ctx.workRoot, { recursive: true });
  const srcDir = path.join(ctx.workRoot, "src");
  const unpacked = await source.unpackEprint(eprint.body, srcDir, { filename: eprint.filename });
  if (unpacked.kind === "pdf" || unpacked.kind === "ps") {
    throw new PipelineError("NO_SOURCE", "该论文在 arXiv 上只有 PDF，没有 LaTeX 源码，暂时无法本地翻译");
  }
  if (unpacked.kind !== "source") {
    throw new PipelineError("BAD_SOURCE", unpacked.kind === "html" ? "arXiv 返回了网页而不是源码（可能被限流），请稍后重试" : "无法识别 arXiv 返回的源码格式");
  }

  report({ phase: "prepare", label: "解析论文结构", percent: 12, model });
  const files = project.listFiles(srcDir);
  const found = project.findMainTex(srcDir, files);
  if (!found.main) throw new PipelineError("NO_MAIN_TEX", "源码中找不到主 .tex 文件（含 \\documentclass 与 \\begin{document}）");
  const mainRel = found.main;
  // The text to translate: the main file with its \input files inlined. The
  // conservative flattening inlines top-level inputs only (the fallback when
  // inlining into an argument broke the baseline, see below).
  const prepareSource = (conservative) => {
    const flat = project.flattenInputs(srcDir, mainRel, conservative ? { conservative: true } : {});
    let segmentation;
    try {
      segmentation = seg.segment(flat.text);
    } catch (error) {
      throw new PipelineError("SEGMENT_FAILED", `解析 LaTeX 失败：${error.message}`);
    }
    if (!segmentation.units.length) throw new PipelineError("NOTHING_TO_TRANSLATE", "没有找到可翻译的正文");
    return { flat, segmentation, units: segmentation.units, conservative };
  };
  let doc = prepareSource(false);

  // arXiv's PDF downloads in the background from here on (see finalize).
  const originalPdf = startOriginalPdf(arxivId, { settings, deps, signal });
  cleanup.push(originalPdf.stop);

  const mainDirRel = path.posix.dirname(mainRel) === "." ? "" : path.posix.dirname(mainRel);
  const mainBase = path.posix.basename(mainRel);
  const jobname = mainBase.replace(/\.[^.]+$/, "");
  // compile() always runs XeLaTeX on <jobname>.tex: write the prepared main
  // file under that name (a .ltx/.latex main would otherwise never be found).
  const mainOut = `${jobname}.tex`;
  const workDir = path.join(ctx.workRoot, "work");
  const baseDir = path.join(ctx.workRoot, "baseline");
  await Promise.all([copyTree(srcDir, workDir), copyTree(srcDir, baseDir)]);
  throwIfAborted(signal);
  // pdfTeX-only lines, 8-bit font encodings and CJK packages also hide in
  // \input'ed preamble files and in the paper's own .sty/.cls files.
  compiler.normalizeSourceTree(workDir, mainRel);
  compiler.normalizeSourceTree(baseDir, mainRel);
  const workCwd = path.join(workDir, ...mainDirRel.split("/").filter(Boolean));
  const baseCwd = path.join(baseDir, ...mainDirRel.split("/").filter(Boolean));
  const doCompile = deps.compile || compiler.compile;
  const fontset = settings.fontset || undefined;

  // A controller that also aborts when the caller's signal does.
  const linkedAbort = () => {
    const controller = new AbortController();
    const forward = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", forward, { once: true });
    }
    return {
      signal: controller.signal,
      abort: () => controller.abort(),
      release: () => {
        if (signal) signal.removeEventListener("abort", forward);
      },
    };
  };

  // Baseline: `text` without any translation under XeLaTeX + ctex, in the
  // baseline copy. It picks where ctex is loaded (right after \documentclass,
  // or just before \begin{document}; tried in `order`) and tells pre-existing
  // TeX errors apart from translation damage. Rejects only when aborted.
  const compileBaseline = async (text, abortSignal, order = PLACEMENTS) => {
    let last = null;
    for (const placement of order) {
      let prepared;
      try {
        prepared = compiler.prepareForXelatex(text, { fontset, placement });
      } catch (error) {
        last = { ok: false, parsed: { errors: [], fatal: true }, error, placement };
        continue;
      }
      compiler.cleanBuildArtifacts(baseCwd, jobname);
      fs.writeFileSync(path.join(baseCwd, mainOut), prepared.tex, "utf8");
      let result;
      try {
        result = await doCompile({ tex, workDir: baseCwd, jobname, signal: abortSignal, startedAt: Date.now() - 1000, timeoutMs: settings.passTimeoutMs });
      } catch (error) {
        if (error && error.code === "ABORTED") throw error;
        result = { ok: false, parsed: { errors: [], fatal: true }, error };
      }
      last = { ...result, placement };
      if (result.ok || placementCannotHelp(result)) return last;
    }
    return last;
  };

  const compileProblem = (result) => firstErrors(result.parsed, 1)[0] || driverProblem(result) || (result.error && result.error.message) || "未生成 PDF";
  const compileLog = (result) => headTail(`${result.log || ""}${driverLog(result)}`);
  // `inlined`: the failed baseline of the flattened text, when the original
  // tree (TeX reading the \input files itself) failed as well.
  const sourceDoesNotCompile = (baseline, inlined = null) =>
    new PipelineError("ORIGINAL_DOES_NOT_COMPILE", `原始 LaTeX 在 XeLaTeX 下无法编译：${compileProblem(baseline)}`, {
      log: inlined
        ? `${compileLog(baseline)}\n\n--- PaperReader: with the \\input files inlined ---\n${firstErrors(inlined.parsed, 5).join("\n") || compileProblem(inlined)}\n`
        : compileLog(baseline),
    });
  // The original tree compiles here, the text with inlined \input files does not.
  const inliningBreaksCompile = (baseline) =>
    new PipelineError("FLATTEN_BREAKS_COMPILE", `原始 LaTeX 可以编译，但合并 \\input 文件后无法编译：${compileProblem(baseline)}`, {
      log: compileLog(baseline),
    });

  // --- translate -----------------------------------------------------------
  const cache = store.readJson(arxivId, "segments.json") || {};
  const glossaryKey = `__glossary__:${model}`;
  let glossaryDecision; // this run's glossary once chosen (false = none)
  const cacheApi = {
    get: (k) => (Object.prototype.hasOwnProperty.call(cache, k) ? cache[k] : undefined),
    set: (k, v) => {
      cache[k] = v;
      // Segment keys include the glossary. Record the one these segments were
      // translated with (also "none"), so a re-run (补译) reuses it and its
      // finished segments are cache hits instead of being translated again.
      if (glossaryDecision !== undefined && !Object.prototype.hasOwnProperty.call(cache, glossaryKey)) {
        cache[glossaryKey] = glossaryDecision;
      }
    },
  };
  const saveCache = () => {
    try {
      store.writeText(arxivId, "segments.json", JSON.stringify(cache));
    } catch {}
  };

  // One glossary per job: the segment cache keys include it, so a second
  // round (conservative flattening) finds the first round's segments.
  let glossary; // undefined until decided (null = none)
  const decideGlossary = async (units, translateSignal) => {
    if (glossary !== undefined) return glossary;
    if (settings.glossary === false) return (glossary = null);
    report({ phase: "glossary", label: "提取术语表", percent: 15, model });
    const titleUnit = units.find((u) => u.kind === "title");
    const abstractText = units
      .filter((u) => u.kind === "abstract")
      .map((u) => u.src.replace(/<\/?x\d+\/?>/g, " "))
      .join(" ")
      .slice(0, 3000);
    const headings = units.filter((u) => u.kind === "heading").map((u) => u.src.replace(/<\/?x\d+\/?>/g, " ").trim()).slice(0, 40);
    const cachedGlossary = cacheApi.get(glossaryKey);
    if (cachedGlossary !== undefined) return (glossary = cachedGlossary || null);
    let built = null;
    try {
      built = await translator.buildGlossary(client, {
        model,
        title: ctx.title || (titleUnit ? titleUnit.src.replace(/<\/?x\d+\/?>/g, " ") : ""),
        abstract: abstractText,
        headings,
        signal: translateSignal,
        reasoningEffort: settings.reasoningEffort,
      });
    } catch (error) {
      if (error && (error.code === "ABORTED" || error.code === "AUTH")) throw error;
      built = null;
    }
    glossaryDecision = built || false;
    return (glossary = built);
  };

  // One round: the baseline of `doc` compiles (unless `knownBaseline` is
  // given) while its units are translated. The translation stops early (before
  // spending more tokens) when the baseline fails. Resolves { translated,
  // baseline } with the baseline settled; translated is null when it was
  // stopped that way.
  const runRound = async (doc, order, knownBaseline = null) => {
    const translation = linkedAbort();
    // The baseline compile has its own controller (linked to the caller's
    // signal) so that a job failing for another reason during translation
    // (rejected API key, no usable translation, ...) does not leave XeLaTeX
    // running behind it.
    const baselineRun = linkedAbort();
    const baselinePromise = (knownBaseline ? Promise.resolve(knownBaseline) : compileBaseline(doc.flat.text, baselineRun.signal, order)).then(
      (baseline) => {
        baselineRun.release();
        if (!baseline || !baseline.ok) translation.abort();
        return baseline;
      },
      (error) => {
        baselineRun.release();
        return { ok: false, aborted: true, error, parsed: { errors: [], fatal: true } };
      }
    );
    // Stop the baseline (if still running) and wait until its TeX run is gone.
    const stopBaseline = async () => {
      baselineRun.abort();
      await baselinePromise;
    };
    const units = doc.units;
    const stats = {}; // this round's counters, also when it is stopped early
    let progress = { done: 0, total: units.length, failed: 0 };
    let pause = null; // the endpoint is down: { retryAt, probing }
    let ticker = null;
    const showProgress = () => {
      const { done, total, failed } = progress;
      let label = `翻译 ${done}/${total}${failed ? `（${failed} 段保留原文）` : ""}`;
      if (pause) {
        label = pause.probing ? "接口暂时不可用，正在重试…" : `接口暂时不可用，${Math.max(1, Math.ceil((pause.retryAt - Date.now()) / 1000))} 秒后重试`;
      }
      report({ phase: "translate", label, percent: 18 + Math.round((60 * done) / Math.max(1, total)), model, detail: { done, total, failed } });
    };
    let translated;
    try {
      const chosen = await decideGlossary(units, translation.signal);
      if (translation.signal.aborted) throw abortError();
      report({ phase: "translate", label: `翻译 0/${units.length}`, percent: 18, model, detail: { done: 0, total: units.length } });
      let lastSave = Date.now();
      translated = await translator.translateUnits(units, {
        client,
        model,
        signal: translation.signal,
        cache: cacheApi,
        concurrency: settings.concurrency || 6,
        title: ctx.title || "",
        glossary: chosen,
        reasoningEffort: settings.reasoningEffort,
        breakerBackoffMs: settings.breakerBackoffMs,
        stats,
        onProgress: ({ done, total, failed }) => {
          progress = { done, total, failed };
          showProgress();
          if (Date.now() - lastSave > 5000) {
            lastSave = Date.now();
            saveCache();
          }
        },
        // The endpoint stopped answering: the translator waits and probes it.
        onStatus: (status) => {
          clearInterval(ticker);
          ticker = null;
          pause = status && status.paused ? { retryAt: status.retryAt || 0, probing: !!status.probing } : null;
          // Keep the countdown honest while the job waits.
          if (pause && !pause.probing) ticker = setInterval(showProgress, 5000);
          showProgress();
        },
      });
    } catch (error) {
      if (error && error.code === "ABORTED" && !(signal && signal.aborted)) {
        // Our own early stop: the baseline found that this text cannot compile.
        const baseline = await baselinePromise;
        if (baseline && !baseline.ok && !baseline.aborted) return { translated: null, baseline, stats };
      }
      await stopBaseline();
      throw error;
    } finally {
      clearInterval(ticker);
      saveCache();
      translation.release();
    }
    throwIfAborted(signal);
    if (!translated.translations.size) {
      await stopBaseline();
      throw new PipelineError("TRANSLATE_FAILED", `模型没有返回可用的译文（${translated.failed[0] ? translated.failed[0].reason : "无响应"}）`);
    }
    report({ phase: "compile", label: "等待原文编译检查", percent: 80, model });
    const baseline = await baselinePromise;
    throwIfAborted(signal);
    return { translated, baseline, stats };
  };

  let outcome = await runRound(doc, PLACEMENTS);
  // Requests and tokens of a first round that was dropped still count.
  const spent = { requests: 0, promptTokens: 0, completionTokens: 0 };
  if (!outcome.baseline || !outcome.baseline.ok) {
    const failed = outcome.baseline || {};
    if (!inliningMayBeAtFault(outcome.baseline, doc.flat)) throw sourceDoesNotCompile(failed);
    // The text with inlined \input files does not compile here. When the
    // original tree does (TeX reading those files itself), the inlining is at
    // fault: translate a conservatively flattened text instead (top-level
    // inputs only; the segment cache makes the second round cheap). At most one
    // extra baseline and one extra round.
    report({ phase: "compile", label: "检查原始源码能否编译", percent: lastPercent, model });
    const mainText = project.readTexFile(path.join(srcDir, ...mainRel.split("/"))).text;
    const unflattened = await compileBaseline(mainText, signal);
    throwIfAborted(signal);
    if (!unflattened || !unflattened.ok) throw sourceDoesNotCompile(unflattened || {}, failed);
    const fallback = prepareSource(true);
    if (fallback.flat.text === doc.flat.text) throw inliningBreaksCompile(failed);
    doc = fallback;
    for (const key of Object.keys(spent)) spent[key] += outcome.stats[key] || 0;
    report({ phase: "prepare", label: "改为只合并顶层 \\input 文件，重新翻译", percent: lastPercent, model });
    const order = [unflattened.placement, ...PLACEMENTS.filter((p) => p !== unflattened.placement)];
    outcome = await runRound(doc, order, doc.flat.text === mainText ? unflattened : null);
    if (!outcome.baseline || !outcome.baseline.ok) throw inliningBreaksCompile(outcome.baseline || {});
  }
  const { units, segmentation, flat } = doc;
  const { translated, baseline } = outcome;
  const translations = translated.translations;
  const placement = baseline.placement;

  // --- compile + recovery ----------------------------------------------------
  const reverted = new Set();
  const compileOnce = async (label, percent) => {
    report({ phase: "compile", label, percent, model });
    const asm = seg.assemble(segmentation, translations, { reverted });
    const prep = compiler.prepareForXelatex(asm.tex, { fontset, placement });
    // A broken .aux/.toc from a failed attempt would fail the next one.
    compiler.cleanBuildArtifacts(workCwd, jobname);
    fs.writeFileSync(path.join(workCwd, mainOut), prep.tex, "utf8");
    const result = await doCompile({
      tex,
      workDir: workCwd,
      jobname,
      signal,
      startedAt: Date.now() - 1000,
      timeoutMs: settings.passTimeoutMs,
      onPass: (pass) => report({ phase: "compile", label: `${label}（${pass}）`, percent, model }),
    });
    return { asm, prep, result };
  };

  let round = 0;
  let attempt = await compileOnce("编译中文 PDF", 82);
  let accepted = null;
  let warnings = [];
  const isClean = (a) => a.result.ok && newErrors(a.result.parsed.errors, baseline.parsed.errors).length === 0;
  for (;;) {
    throwIfAborted(signal);
    if (isClean(attempt)) {
      accepted = attempt;
      break;
    }
    if (round >= MAX_FIX_ROUNDS) break;
    round++;
    const fresh = newErrors(attempt.result.parsed.errors, baseline.parsed.errors);
    let culprits = mapErrorsToUnits(fresh, attempt.asm.unitLines, attempt.prep.lineOffset, mainOut);
    for (const id of runawayUnits(attempt.result.log, attempt.asm.tex, attempt.asm.unitLines)) culprits.add(id);
    culprits = new Set([...culprits].filter((id) => !reverted.has(id)));
    if (!culprits.size) {
      // Headings, captions and the title are moving arguments: their errors
      // surface in .aux/.toc/.out rather than at a body line.
      culprits = new Set(
        attempt.asm.unitLines
          .filter((u) => u.translated && !reverted.has(u.id))
          .map((u) => units[u.id - 1])
          .filter((u) => u && u.kind !== "paragraph" && u.kind !== "abstract")
          .map((u) => u.id)
      );
      if (!culprits.size) break;
    }
    for (const id of culprits) reverted.add(id);
    attempt = await compileOnce(`修复编译错误（第 ${round} 轮，回退 ${reverted.size} 段为原文）`, 84 + round * 2);
  }

  if (!accepted && !attempt.result.ok) {
    // Last resort: bisection over the remaining translated units, assuming a
    // single bad unit. Each probe is a full compile, so the budget is small.
    let suspects = attempt.asm.unitLines.filter((u) => u.translated && !reverted.has(u.id)).map((u) => u.id);
    let budget = MAX_BISECT_COMPILES;
    while (suspects.length > 1 && budget-- > 0) {
      const half = suspects.slice(0, Math.ceil(suspects.length / 2));
      for (const id of half) reverted.add(id);
      const probe = await compileOnce(`定位出错段落（剩余 ${suspects.length} 段）`, 92);
      for (const id of half) reverted.delete(id);
      suspects = probe.result.ok ? half : suspects.slice(half.length);
    }
    for (const id of suspects) reverted.add(id);
    attempt = await compileOnce("重新编译中文 PDF", 94);
    if (!attempt.result.ok) {
      throw new PipelineError("COMPILE_FAILED", `中文 PDF 编译失败：${firstErrors(attempt.result.parsed, 1)[0] || driverProblem(attempt.result) || "XeLaTeX 未生成 PDF"}`, {
        log: headTail(attempt.result.log || ""),
      });
    }
  }
  if (!accepted) {
    accepted = attempt;
    warnings = newErrors(attempt.result.parsed.errors, baseline.parsed.errors).slice(0, 5).map((e) => `${e.file}:${e.line}: ${e.message}`);
  }

  // --- finalize --------------------------------------------------------------
  report({ phase: "finalize", label: "保存译文", percent: 96, model });
  // arXiv's PDF is in hand (or given up) before the store is touched: a cancel
  // while waiting for it must leave a previous translation of this version intact.
  const pdf = await finishOriginalPdf(originalPdf, settings.originalPdfGraceMs == null ? ORIGINAL_PDF_GRACE_MS : settings.originalPdfGraceMs);
  throwIfAborted(signal);
  let originalTmp = null;
  let originalReason = pdf.ok ? "" : pdf.reason || "error";
  if (pdf.ok) {
    try {
      originalTmp = path.join(ctx.workRoot, "original.pdf");
      fs.writeFileSync(originalTmp, pdf.body);
    } catch {
      originalTmp = null;
      originalReason = "write-failed";
    }
  }
  store.installFile(arxivId, "zh.pdf", accepted.result.pdfPath);
  try {
    store.writeText(arxivId, "build.log", tail(accepted.result.log));
  } catch {}
  let originalOk = false;
  if (originalTmp) {
    try {
      store.installFile(arxivId, "original.pdf", originalTmp);
      originalOk = true;
    } catch {
      originalReason = "install-failed";
    }
  }
  const translatedCount = accepted.asm.unitLines.filter((u) => u.translated).length;
  const meta = store.writeMeta(arxivId, {
    status: "done",
    title: ctx.title || "",
    model,
    apiHost: hostOf(client.baseUrl),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    pages: accepted.result.parsed.pages || 0,
    // Without arXiv's PDF, why (for a later repair): see source.pdfFailureReason.
    files: originalOk ? { zh: true, original: true } : { zh: true, original: false, originalReason },
    stats: {
      units: units.length,
      translated: translatedCount,
      untranslated: units.length - translatedCount,
      failed: translated.failed.length,
      reverted: reverted.size,
      fixRounds: round,
      requests: spent.requests + translated.stats.requests,
      cached: translated.stats.cached,
      promptTokens: spent.promptTokens + translated.stats.promptTokens,
      completionTokens: spent.completionTokens + translated.stats.completionTokens,
      missingChars: (accepted.result.parsed.missingChars || []).length,
      ctexPlacement: placement,
      warnings,
    },
    source: {
      main: mainRel,
      files: files.length,
      inlined: flat.inlined.length,
      skipped: unpacked.skipped.length,
      // \input files kept as \input (their text stays untranslated), and the
      // conservative flattening when inlining broke the baseline.
      ...(flat.deferred.length ? { deferred: flat.deferred.slice(0, 50) } : {}),
      ...(doc.conservative ? { flatten: "conservative" } : {}),
    },
  });
  report({ phase: "done", label: "翻译完成", percent: 100, model });
  return meta;
}

// Everything a failed or cancelled job must not leave running (arXiv's PDF
// download) is stopped when the pipeline settles.
async function runPipeline(ctx) {
  const cleanup = [];
  try {
    return await runSteps(ctx, cleanup);
  } finally {
    for (const stop of cleanup.splice(0)) {
      try {
        stop();
      } catch {}
    }
  }
}

// arXiv's PDF in the background (best effort, see source.fetchPdfWithRetries).
// `promise` never rejects: { ok: true, body } or { ok: false, reason }.
function startOriginalPdf(arxivId, { settings, deps, signal }) {
  if (settings.downloadOriginal === false) return { promise: Promise.resolve({ ok: false, reason: "disabled" }), stop() {} };
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forward, { once: true });
  }
  const release = () => {
    if (signal) signal.removeEventListener("abort", forward);
  };
  const promise = source
    .fetchPdfWithRetries(arxivId, {
      fetchImpl: deps.fetchArxiv,
      gate: deps.gate,
      signal: controller.signal,
      userAgent: deps.userAgent,
      budgetMs: settings.originalPdfBudgetMs || ORIGINAL_PDF_BUDGET_MS,
      backoffMs: settings.originalPdfBackoffMs,
    })
    .catch((error) => ({ ok: false, reason: error && error.code === "ABORTED" ? "aborted" : "error" }))
    .finally(release);
  return {
    promise,
    stop: () => {
      release();
      controller.abort();
    },
  };
}

// The background download's result, waiting at most `graceMs` for it (a
// finished translation is not held up by a slow arXiv); it is stopped either way.
async function finishOriginalPdf(task, graceMs) {
  let timer = null;
  const grace = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), Math.max(0, graceMs));
  });
  try {
    return await Promise.race([task.promise, grace]);
  } finally {
    clearTimeout(timer);
    task.stop();
  }
}

module.exports = {
  MAX_FIX_ROUNDS,
  ORIGINAL_PDF_BUDGET_MS,
  ORIGINAL_PDF_GRACE_MS,
  PLACEMENTS,
  PREFERRED_MODELS,
  PipelineError,
  headTail,
  mapErrorsToUnits,
  newErrors,
  pickModel,
  runPipeline,
  runawayUnits,
};
