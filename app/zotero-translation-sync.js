// Shell glue that stores the App's finished Chinese translation of a paper in
// that paper's Zotero item, as a second linked file next to the original PDF.
//
// Loaded by shell.html between zotero-save.js and renderer.js. renderer.js
// creates one instance and calls trigger(baseId, reason):
//   "after-add"        after a successful Add (Saver.onAdded),
//   "translation-done" when a translation (or 补译) finishes,
//   "manual"           from the 存入 Zotero buttons,
// and reconcile(baseIds) once at startup for recently translated papers.
// The Saver (zotero-save.js) does all Zotero work and re-checks everything
// live; this module decides whether to ask it, keeps a per-paper state for the
// buttons and shows the toasts. The zoteroAttachTranslation setting gates only
// the automatic triggers.
//
// Nothing automatic is dropped silently: a translation that finishes while its
// paper is still being added waits for that Add, and an automatic attempt that
// fails (or whose checks fail) is tried again after RETRY_DELAYS_MS. Only then
// does the paper show a failed state, whose reason the button tooltip carries,
// plus one toast. That needs a paper known to be PaperReader's in Zotero: while
// membership cannot be looked up (Zotero unreachable, nothing loaded yet), the
// retries are quiet and end idle, and reconcile() waits as a whole. Quiet
// outcomes stay quiet: not in Zotero, user-owned, no translation yet, and an
// attached copy that is older than the newest local translation (the button
// stays offered, its tooltip says so).
(function (global) {
  const ROOT_COLLECTION_NAME = "Daily Paper";
  const BASE_ID_RE = /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})$/;
  const REASONS = Object.freeze(["after-add", "translation-done", "manual"]);
  // Automatic attempts that fail are tried again after these delays.
  const RETRY_DELAYS_MS = Object.freeze([30 * 1000, 2 * 60 * 1000, 8 * 60 * 1000]);
  // reconcile() looks at one paper at a time, with this pause between attempts.
  const RECONCILE_GAP_MS = 1500;

  const TEXT = Object.freeze({
    addedWithPaper: "已把中文译文附加到 Zotero 条目",
    attached: "中文译文已存入 Zotero",
    updated: "Zotero 中的译文已更新为最新版本",
    keptAnnotated: "旧版译文含你的批注，已保留；新版译文已作为另一份附件加入",
    notInZotero: "这篇论文还不在 Zotero 中：在报告卡片上点「Add to Zotero」会同时保存原文和译文",
    userOwned: "该论文是你自己的 Zotero 条目，PaperReader 不会改动它",
    noTranslation: "还没有这篇论文的中文译文",
    busy: "译文正在生成，完成后会自动存入",
    originalMissing: "Zotero 条目缺少原文 PDF，请先在论文卡片上重新「Add to Zotero」修复",
    current: "Zotero 条目中已是最新的中文译文",
    outdated: "Zotero 条目中的译文不是最新版本，点「存入 Zotero」可更新",
    unsupported: "当前 App 版本不支持存入译文，请重启 App",
    noZotero: "请先在设置中配置 Zotero",
    working: "正在存入…",
    unknownError: "未知错误",
    labelIdle: "存入 Zotero",
    labelPending: "存入中…",
    labelDone: "已在 Zotero",
    labelFailed: "重试存入 Zotero",
    titleDone: "Zotero 条目中已有这份译文",
    retrying: "稍后会自动重试，也可点击立即重试",
    removalNote: "已存入 Zotero 的译文副本不受影响。",
  });

  function failureText(reason) {
    return `译文未能存入 Zotero：${reason}（可在右侧「阅读任务」或译文页顶部点「存入 Zotero」重试）`;
  }

  function normalizeBaseId(value) {
    const id = typeof value === "string" ? value.trim().toLowerCase() : "";
    return BASE_ID_RE.test(id) ? id : "";
  }

  function errorText(error) {
    const text = error && typeof error.message === "string" ? error.message : String(error || "");
    return text.trim() || TEXT.unknownError;
  }

  // Saver status -> what the paper's buttons show and what the user is told.
  // `toast` is shown for every trigger; `explain` only for manual ones.
  function outcomeFor(result, reason) {
    const status = result && result.ok === true ? result.status : "";
    const afterAdd = reason === "after-add";
    switch (status) {
      case "attached":
        return { state: "done", reason: "", toast: afterAdd ? TEXT.addedWithPaper : TEXT.attached, kind: "success" };
      case "replaced":
        return {
          state: "done",
          reason: "",
          toast: result.kept > 0 ? TEXT.keptAnnotated : afterAdd ? TEXT.addedWithPaper : TEXT.updated,
          kind: "success",
        };
      case "unchanged":
        return { state: "done", reason: "", explain: TEXT.current };
      case "outdated":
        return { state: "idle", reason: TEXT.outdated, explain: TEXT.outdated };
      case "not-in-zotero":
        return { state: "idle", reason: TEXT.notInZotero, explain: TEXT.notInZotero };
      case "skipped-unmanaged":
        return { state: "idle", reason: TEXT.userOwned, explain: TEXT.userOwned };
      case "no-translation":
        return { state: "idle", reason: TEXT.noTranslation, explain: TEXT.noTranslation };
      case "busy":
        return { state: "idle", reason: TEXT.busy, explain: TEXT.busy };
      case "original-missing":
        return { state: "idle", reason: TEXT.originalMissing, explain: TEXT.originalMissing };
      case "unsupported":
        return { state: "idle", reason: TEXT.unsupported, explain: TEXT.unsupported };
      case "skipped-removed":
        return { state: "idle", reason: "" };
      default: {
        const why = (result && typeof result.reason === "string" && result.reason.trim()) || TEXT.unknownError;
        return { state: "failed", reason: why, toast: failureText(why), kind: "error" };
      }
    }
  }

  // Timers for retries and reconcile pauses: injected ones (tests) or the
  // window's. Handles are unref'd where possible so a pending retry never
  // keeps a Node process alive. Without any timer an automatic failure is
  // final at once (there is no way to try later).
  function resolveTimers(custom) {
    const source = custom && typeof custom.setTimeout === "function" ? custom : global;
    if (!source || typeof source.setTimeout !== "function") return null;
    return {
      set(fn, ms) {
        const handle = source.setTimeout(fn, ms);
        if (handle && typeof handle.unref === "function") handle.unref();
        return handle;
      },
      clear(handle) {
        if (typeof source.clearTimeout === "function") source.clearTimeout(handle);
      },
    };
  }

  function retryDelays(value) {
    if (!Array.isArray(value)) return RETRY_DELAYS_MS;
    const delays = value.filter((ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0);
    return delays.length === value.length ? Object.freeze(delays.slice()) : RETRY_DELAYS_MS;
  }

  function create(options = {}) {
    const { getSaver, getSettings, translateOutputs, toast, onChange } = options || {};
    if (typeof getSaver !== "function") {
      throw new TypeError("ZoteroTranslationSync.create needs getSaver()");
    }
    const timers = resolveTimers(options && options.timers);
    const delays = retryDelays(options && options.retryDelaysMs);
    const gapMs =
      options && typeof options.reconcileGapMs === "number" && options.reconcileGapMs >= 0
        ? options.reconcileGapMs
        : RECONCILE_GAP_MS;
    const entries = new Map(); // baseId -> { state, reason, inflight, retry }
    const toasted = new WeakMap(); // result/error object -> Set of messages already shown

    function snapshot(id) {
      const entry = id ? entries.get(id) : null;
      if (!entry) return Object.freeze({ state: "idle", reason: "" });
      if (entry.inflight > 0) return Object.freeze({ state: "pending", reason: "" });
      return Object.freeze({ state: entry.state, reason: entry.reason });
    }

    function changed(id) {
      if (typeof onChange !== "function") return;
      try {
        onChange(id, snapshot(id));
      } catch (error) {
        console.warn("[zotero-translation-sync] onChange failed:", error);
      }
    }

    // Merged triggers of one paper resolve with the same result (or error)
    // object; show each message once per paper and object. Papers that share
    // an error (one failed request answering several of them) each get their
    // own toast.
    function say(message, kind, source, id) {
      if (!message || typeof toast !== "function") return;
      if (source && typeof source === "object") {
        let seen = toasted.get(source);
        if (!seen) toasted.set(source, (seen = new Set()));
        const key = `${id || ""}\u0000${message}`;
        if (seen.has(key)) return;
        seen.add(key);
      }
      try {
        toast(message, kind || "info");
      } catch (error) {
        console.warn("[zotero-translation-sync] toast failed:", error);
      }
    }

    function currentSaver() {
      try {
        const saver = getSaver();
        return saver && typeof saver.attachTranslation === "function" ? saver : null;
      } catch {
        return null;
      }
    }

    async function automaticEnabled() {
      const settings = typeof getSettings === "function" ? await getSettings() : null;
      return !(settings && settings.zoteroAttachTranslation === false);
    }

    // The newest local translation of a paper as main reports it ({ arxivId,
    // finishedAt, ... }); true when this build cannot tell (main re-checks);
    // null when there is none.
    async function localTranslation(id) {
      if (typeof translateOutputs !== "function") return true;
      const outputs = await translateOutputs([id]);
      return (outputs && outputs[id]) || null;
    }

    function latestHint(local) {
      if (!local || typeof local !== "object" || typeof local.arxivId !== "string" || !local.arxivId) {
        return null;
      }
      return { arxivId: local.arxivId, finishedAt: typeof local.finishedAt === "string" ? local.finishedAt : "" };
    }

    function managedIn(map, id) {
      const hit = map && map[id];
      return !!(hit && hit.state === "managed");
    }

    // Whether the paper is PaperReader's in Zotero, from the Saver's index
    // (fresh enough, or refreshed now). When that fails, the last index this
    // session loaded still answers; with nothing loaded the lookup throws and
    // the paper's membership is unknown.
    async function isManaged(saver, id) {
      if (typeof saver.listAddedMap !== "function") return false;
      try {
        return managedIn(await saver.listAddedMap(ROOT_COLLECTION_NAME), id);
      } catch (error) {
        let known = null;
        try {
          known = typeof saver.knownAddedMap === "function" ? saver.knownAddedMap(ROOT_COLLECTION_NAME) : null;
        } catch {
          known = null;
        }
        if (known && typeof known === "object") return managedIn(known, id);
        throw error;
      }
    }

    function cancelRetry(entry) {
      const scheduled = entry.retry;
      if (!scheduled) return null;
      entry.retry = null;
      if (timers) timers.clear(scheduled.timer);
      return scheduled;
    }

    // One pending retry per paper; a later failure never lowers its count.
    function scheduleRetry(id, entry, retry) {
      const previous = cancelRetry(entry);
      if (previous) {
        retry.attempt = Math.max(retry.attempt, previous.attempt);
        retry.replace = retry.replace || previous.replace;
      }
      const delay = delays[Math.min(retry.attempt, delays.length) - 1];
      entry.retry = retry;
      retry.timer = timers.set(() => {
        if (entry.retry !== retry) return;
        entry.retry = null;
        run(id, retry.reason, { attempt: retry.attempt, replace: retry.replace }).catch((error) => {
          console.warn("[zotero-translation-sync] retry failed:", error);
        });
      }, delay);
    }

    // ctx.attempt: how many automatic attempts came before this one;
    // ctx.replace: an earlier trigger of this paper asked for "replace".
    async function run(id, reason, ctx = {}) {
      const manual = reason === "manual";
      const saver = currentSaver();
      if (!saver) {
        if (manual) say(TEXT.noZotero, "info");
        return snapshot(id);
      }
      let entry = entries.get(id);
      if (!entry) entries.set(id, (entry = { state: "idle", reason: "", inflight: 0, retry: null }));
      if (manual && entry.inflight > 0) {
        say(TEXT.working, "info");
        return snapshot(id);
      }
      // This run replaces a scheduled retry of the same paper and keeps the
      // stronger mode of whatever asked for it.
      const superseded = cancelRetry(entry);
      const replace =
        manual ||
        reason === "translation-done" ||
        !!(ctx && ctx.replace) ||
        !!(superseded && superseded.replace);
      const attempt = !manual && ctx && Number.isSafeInteger(ctx.attempt) && ctx.attempt > 0 ? ctx.attempt : 0;
      // Only a paper known to be PaperReader's in Zotero may end failed or be
      // toasted about: a click, or an Add that just succeeded, says so at once;
      // translation-done and reconcile learn it from the index. Until then an
      // automatic failure is retried quietly and ends idle.
      let known = manual || reason === "after-add";
      let latest = null;

      let began = false;
      const begin = () => {
        if (began) return;
        began = true;
        entry.inflight += 1;
        changed(id);
      };
      let source = null;
      // The Saver statuses "busy" and "no-translation" of an automatic trigger
      // stay quiet but get another look later (a 补译 may fail without a done
      // event; main may not see a just-finished translation yet).
      let soft = false;
      // Resolves the outcome to record, or null when an automatic trigger
      // stops quietly before anything was attempted.
      const attemptRun = async () => {
        // A click shows 存入中… at once, so a second click cannot slip through
        // while the checks below are still running.
        if (manual) begin();
        else if (!(await automaticEnabled())) return null;
        if (reason !== "translation-done") {
          const local = await localTranslation(id);
          if (!local) {
            return manual ? { state: "idle", reason: TEXT.noTranslation, explain: TEXT.noTranslation } : null;
          }
          latest = latestHint(local);
        }
        if (reason === "translation-done" || reason === "reconcile") {
          // A translation that finishes while its paper is still being added
          // waits for that Add instead of concluding "not in Zotero".
          const adding = typeof saver.pendingAdd === "function" ? saver.pendingAdd(id) : null;
          if (adding) {
            begin();
            await adding;
          }
          if (!(await isManaged(saver, id))) return null;
          known = true;
        }
        begin();
        const options = { mode: replace ? "replace" : "add-only" };
        // add-only compares an attached copy with the newest local translation.
        if (!replace && latest) options.latest = latest;
        const result = await saver.attachTranslation(id, options);
        source = result;
        const status = result && result.ok === true ? result.status : "";
        soft = !manual && (status === "busy" || status === "no-translation");
        return outcomeFor(result, reason);
      };

      let outcome = null;
      try {
        let failure = null;
        try {
          outcome = await attemptRun();
          if (!manual && outcome && outcome.state === "failed") {
            failure = outcome.reason;
            outcome = null;
          }
        } catch (error) {
          source = error;
          const why = errorText(error);
          if (manual) outcome = { state: "failed", reason: why, toast: failureText(why), kind: "error" };
          else failure = why;
        }
        if (!manual && (failure !== null || soft)) {
          const next = attempt + 1;
          const visible = failure !== null && known;
          if (timers && next <= delays.length) {
            scheduleRetry(id, entry, { reason, replace, attempt: next, timer: null });
            if (visible) outcome = { state: "retrying", reason: failure };
          } else if (visible) {
            outcome = { state: "failed", reason: failure, toast: failureText(failure), kind: "error" };
          } else if (failure !== null && (entry.state !== "idle" || entry.reason)) {
            // Membership never became known: give up quietly.
            outcome = { state: "idle", reason: "" };
          }
        }
        if (outcome && outcome.state === "done") cancelRetry(entry);
        if (!outcome && entry.state === "retrying" && !entry.retry) outcome = { state: "idle", reason: "" };
        // reconcile() is silent unless something fails.
        if (reason === "reconcile" && outcome && outcome.kind === "success") {
          outcome = { state: outcome.state, reason: outcome.reason };
        }
      } finally {
        if (began) entry.inflight -= 1;
        if (outcome) {
          entry.state = outcome.state;
          entry.reason = outcome.reason;
        }
        if (began || outcome) changed(id);
      }
      if (outcome) {
        if (outcome.toast) say(outcome.toast, outcome.kind, source, id);
        else if (manual && outcome.explain) say(outcome.explain, "info", source, id);
      }
      return snapshot(id);
    }

    function trigger(baseId, reason) {
      const id = normalizeBaseId(baseId);
      if (!id || !REASONS.includes(reason)) return Promise.resolve(snapshot(""));
      return run(id, reason).catch((error) => {
        console.warn("[zotero-translation-sync] trigger failed:", error);
        return snapshot(id);
      });
    }

    // ---- reconcile: missing copies of recently translated papers ----

    const reconcileQueue = [];
    const reconcileQueued = new Set();
    let reconcileRun = null;

    function pause(ms) {
      if (!(ms > 0) || !timers) return Promise.resolve();
      return new Promise((resolve) => timers.set(resolve, ms));
    }

    // One IPC for the local translations and one index lookup for the whole
    // batch. Throws when either cannot answer: then nobody knows which papers
    // are PaperReader's in Zotero.
    async function batchLookups(saver, batch) {
      const outputs = typeof translateOutputs === "function" ? await translateOutputs(batch) : null;
      if (typeof saver.listAddedMap !== "function") throw new Error("Zotero index unavailable");
      const managed = await saver.listAddedMap(ROOT_COLLECTION_NAME);
      if (!managed || typeof managed !== "object") throw new Error("Zotero index unavailable");
      return { outputs, managed };
    }

    async function drainReconcile(totals) {
      let attempted = 0;
      // Visible failures in a row. Each one makes the next paper wait one more
      // backoff step; after the last step the rest is left for the next
      // startup, so an outage costs a few failed papers, not every one.
      let failures = 0;
      while (reconcileQueue.length) {
        const batch = reconcileQueue.splice(0, reconcileQueue.length);
        totals.requested += batch.length;
        let lookups = null;
        let disabled = false;
        for (let wait = 0; ; wait += 1) {
          const saver = currentSaver();
          let enabled = !!saver;
          try {
            enabled = enabled && (await automaticEnabled());
          } catch {
            // Each paper's own run re-checks the setting.
          }
          if (!enabled) {
            disabled = true;
            break;
          }
          try {
            lookups = await batchLookups(saver, batch);
            break;
          } catch {
            // Zotero (or main) cannot answer yet. The whole batch waits quietly
            // and asks again a bounded number of times; ids queued meanwhile
            // join it. Nothing is attempted, so nothing can fail visibly.
            if (!timers || wait >= delays.length) break;
            await pause(delays[wait]);
            const joined = reconcileQueue.splice(0, reconcileQueue.length);
            totals.requested += joined.length;
            batch.push(...joined);
          }
        }
        if (!lookups) {
          for (const id of batch) reconcileQueued.delete(id);
          if (disabled) totals.skipped += batch.length;
          else totals.unavailable += batch.length;
          continue;
        }
        const { outputs, managed } = lookups;
        for (const id of batch) {
          reconcileQueued.delete(id);
          if ((outputs && !outputs[id]) || !managedIn(managed, id)) {
            totals.skipped += 1;
            continue;
          }
          if (failures > delays.length) {
            totals.unavailable += 1;
            continue;
          }
          totals.eligible += 1;
          if (attempted > 0) await pause(failures ? delays[failures - 1] : gapMs);
          attempted += 1;
          const result = await run(id, "reconcile").catch(() => snapshot(id));
          failures = result.state === "retrying" || result.state === "failed" ? failures + 1 : 0;
          if (result.state === "done") totals.done += 1;
          else if (result.state === "retrying") totals.retrying += 1;
          else if (result.state === "failed") totals.failed += 1;
          else if (result.reason === TEXT.outdated) totals.outdated += 1;
          else totals.skipped += 1;
        }
      }
    }

    /**
     * Attach missing translation copies of the given papers ("add-only": a
     * paper whose item already holds the newest translation is left alone; an
     * older copy is reported, not replaced). Only papers the Zotero index lists
     * as PaperReader's are tried, one at a time with a pause in between,
     * silent unless something fails, and failures take the automatic retry
     * path. While the index (or main's list of translations) cannot be read,
     * the whole batch waits quietly (RETRY_DELAYS_MS) and then gives up; when
     * attempts keep failing, each next paper waits one more step and after
     * the last step the rest is left alone (at most four visible failures).
     * Ids already queued are merged. Resolves a frozen summary once the queue
     * is empty: { requested, eligible, done, retrying, failed, skipped,
     * unavailable (given up while Zotero could not be read), outdated }.
     */
    function reconcile(baseIds) {
      for (const value of Array.isArray(baseIds) ? baseIds : []) {
        const id = normalizeBaseId(value);
        if (!id || reconcileQueued.has(id)) continue;
        reconcileQueued.add(id);
        reconcileQueue.push(id);
      }
      if (!reconcileRun) {
        const totals = {
          requested: 0,
          eligible: 0,
          done: 0,
          retrying: 0,
          failed: 0,
          skipped: 0,
          unavailable: 0,
          outdated: 0,
        };
        reconcileRun = drainReconcile(totals)
          .catch((error) => {
            console.warn("[zotero-translation-sync] reconcile failed:", error);
          })
          .then(() => {
            reconcileRun = null;
            return Object.freeze(totals);
          });
      }
      return reconcileRun;
    }

    function state(baseId) {
      return snapshot(normalizeBaseId(baseId));
    }

    // Label, disabled flag and tooltip of the 存入 Zotero button family.
    function button(baseId) {
      const current = state(baseId);
      if (current.state === "pending") {
        return Object.freeze({ label: TEXT.labelPending, disabled: true, title: "" });
      }
      if (current.state === "done") {
        return Object.freeze({ label: TEXT.labelDone, disabled: true, title: TEXT.titleDone });
      }
      if (current.state === "failed") {
        return Object.freeze({ label: TEXT.labelFailed, disabled: false, title: current.reason });
      }
      if (current.state === "retrying") {
        const title = current.reason ? `${current.reason}（${TEXT.retrying}）` : TEXT.retrying;
        return Object.freeze({ label: TEXT.labelFailed, disabled: false, title });
      }
      return Object.freeze({ label: TEXT.labelIdle, disabled: false, title: current.reason });
    }

    return Object.freeze({ trigger, state, button, reconcile });
  }

  global.ZoteroTranslationSync = Object.freeze({ create, TEXT, REASONS, RETRY_DELAYS_MS });
})(window);
