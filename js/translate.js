// Wires up the "翻译" buttons on daily reports.
//
// Public website (no app bridge): hand the paper to hjfy.top, which translates
// arXiv papers when the id is appended to /arxiv/ (unchanged behaviour).
//
// PaperReader desktop app: translate the full paper locally instead. The
// sandboxed report asks the shell (PaperReaderReportBridge, see app-rpc.js) to
// start a job that downloads the arXiv LaTeX source, translates it with the
// user's local OpenAI-compatible model API and compiles a Chinese PDF with
// XeLaTeX. When the job is done the same button opens the side-by-side viewer.

(function () {
  // hjfy.top auto-translates when the arXiv ID is appended to /arxiv/.
  // E.g. https://hjfy.top/arxiv/2604.24681v1
  const HJFY_BASE = "https://hjfy.top";
  const HJFY_DEEP_LINK = (arxivUrl) => {
    const id = extractArxivIdLocal(arxivUrl);
    return id ? `${HJFY_BASE}/arxiv/${id}` : null;
  };

  function extractArxivIdLocal(url) {
    if (!url) return null;
    const m = url.match(/arxiv\.org\/(?:abs|pdf)\/([^?#\s]+?)(?:\.pdf)?$/i);
    return m ? m[1] : null;
  }

  function baseArxivId(id) {
    return id ? String(id).replace(/v\d+$/i, "").toLowerCase() : null;
  }

  function readPapersData() {
    const tag = document.getElementById("papers-data");
    if (!tag) return [];
    try {
      return JSON.parse(tag.textContent);
    } catch (e) {
      console.error("[translate] failed to parse #papers-data:", e);
      return [];
    }
  }

  function showToast(msg, kind = "info") {
    let tray = document.getElementById("toast-tray");
    if (!tray) {
      tray = document.createElement("div");
      tray.id = "toast-tray";
      document.body.appendChild(tray);
    }
    const t = document.createElement("div");
    t.className = `toast toast-${kind}`;
    t.textContent = msg;
    tray.appendChild(t);
    requestAnimationFrame(() => t.classList.add("show"));
    setTimeout(() => {
      t.classList.remove("show");
      setTimeout(() => t.remove(), 300);
    }, 4000);
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      // Fallback for browsers that block writeText() in some contexts.
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch (e2) {
        console.warn("[translate] clipboard fallback failed:", e2);
        return false;
      }
    }
  }

  async function handleWebClick(paper) {
    const arxivUrl = paper.url || "";
    const deepLink = HJFY_DEEP_LINK(arxivUrl);

    if (deepLink) {
      // hjfy.top auto-starts translation when given /arxiv/<id>.
      window.open(deepLink, "_blank", "noopener");
      return;
    }

    // Couldn't extract an arXiv ID — fall back to clipboard + homepage flow.
    const copied = await copyToClipboard(arxivUrl);
    window.open(HJFY_BASE, "_blank", "noopener");
    if (copied) {
      showToast("链接已复制，在 hjfy.top 粘贴即可翻译", "success");
    } else {
      showToast(`请手动复制到 hjfy.top：${arxivUrl}`, "info");
    }
  }

  // ---------------------------------------------------------------------------
  // App mode: local full-text translation

  const reportBridge = window.PaperReaderReportBridge;
  const appBridge =
    reportBridge && reportBridge.appEnabled && typeof reportBridge.translate === "function"
      ? reportBridge
      : null;

  const LABELS = {
    idle: "翻译",
    queued: "排队中",
    running: "翻译中",
    done: "译文",
    error: "失败·重试",
    blocked: "无法翻译",
  };

  const TITLES = {
    idle: "用本地大模型翻译全文：下载 arXiv LaTeX 源码 → 编译中文 PDF，可与原文并排阅读",
    queued: "已在排队，可在右侧「阅读任务」查看进度或取消",
    running: "正在翻译，可在右侧「阅读任务」查看进度或取消",
    done: "打开本地中文译文（可与原文对照阅读）",
    error: "翻译失败，点击重试（原因见右侧「阅读任务」）",
    blocked: "这篇论文无法本地翻译",
  };

  function injectAppStyles() {
    if (document.getElementById("translate-local-styles")) return;
    const css =
      ".translate-btn[data-tr-state=queued],.translate-btn[data-tr-state=running]{color:#6d28d9;background-color:rgba(124,58,237,.1);border-color:rgba(124,58,237,.3);cursor:progress}" +
      ".translate-btn[data-tr-state=running] .report-icon{animation:translate-pulse 1.2s ease-in-out infinite}" +
      "@keyframes translate-pulse{50%{opacity:.35}}" +
      ".translate-btn[data-tr-state=done]{color:#fff;background:linear-gradient(135deg,#7c3aed,#8b5cf6);border-color:transparent;box-shadow:0 4px 12px rgba(124,58,237,.28)}" +
      ".translate-btn[data-tr-state=done]:hover{filter:brightness(1.08);color:#fff}" +
      ".translate-btn[data-tr-state=error]{color:#b91c1c;background-color:rgba(185,28,28,.08);border-color:rgba(185,28,28,.3)}" +
      ".translate-btn[data-tr-state=blocked]{color:#64748b;background-color:rgba(100,116,139,.06);border-style:dashed;cursor:help}" +
      ".translate-btn .translate-label{font-variant-numeric:tabular-nums}" +
      ".translate-resume-btn{display:inline-flex;align-items:center;margin-left:.35rem;padding:.5rem .75rem;font:inherit;font-size:.8rem;font-weight:600;color:#6d28d9;background:rgba(124,58,237,.08);border:1px solid rgba(124,58,237,.3);border-radius:.5rem;cursor:pointer;vertical-align:middle}" +
      ".translate-resume-btn:hover{background:rgba(124,58,237,.16)}";
    const style = document.createElement("style");
    style.id = "translate-local-styles";
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
  }

  function labelElement(btn) {
    let label = btn.querySelector(".translate-label");
    if (label) return label;
    label = btn.querySelector("span:not([class])");
    if (!label) {
      label = document.createElement("span");
      btn.appendChild(label);
    }
    label.classList.add("translate-label");
    return label;
  }

  // The card's small 补译 button (only for a translation with untranslated
  // segments): created next to the main button, hidden otherwise.
  const resumeButtons = new Map(); // main button -> 补译 button

  function setAppState(btn, state, text, title, untranslated = 0) {
    btn.dataset.trState = state;
    btn.setAttribute("aria-busy", state === "queued" || state === "running" ? "true" : "false");
    labelElement(btn).textContent = text || LABELS[state] || LABELS.idle;
    btn.title = title || TITLES[state] || TITLES.idle;
    const resume = resumeButtons.get(btn);
    if (resume) {
      const show = state === "done" && untranslated > 0;
      resume.style.display = show ? "" : "none";
      if (show) resume.title = `重新翻译未译的 ${untranslated} 段（已译段落直接复用，不重复请求）`;
    }
  }

  function runningText(status) {
    if (Number.isFinite(status.percent) && status.percent > 0 && status.percent < 100) {
      return `翻译中 ${Math.round(status.percent)}%`;
    }
    return LABELS.running;
  }

  // Short fixed strings from the shell only (it never relays error messages).
  function shortText(value, max) {
    return typeof value === "string" ? value.slice(0, max) : "";
  }

  function applyStatus(btn, status) {
    if (!status) return;
    switch (status.state) {
      case "queued":
        setAppState(btn, "queued");
        break;
      case "running":
        setAppState(btn, "running", runningText(status));
        break;
      case "done": {
        const n = Number.isInteger(status.untranslated) && status.untranslated > 0 ? status.untranslated : 0;
        if (n) {
          setAppState(btn, "done", `译文（${n} 段未译）`, `有 ${n} 段未能翻译、保留了英文原文；点击打开译文，点旁边的「补译」重新翻译这些段落`, n);
        } else {
          setAppState(btn, "done");
        }
        break;
      }
      case "error":
        if (status.retryable === false) {
          setAppState(btn, "blocked", shortText(status.reason, 20) || LABELS.blocked, shortText(status.hint, 200) || TITLES.blocked);
        } else {
          setAppState(btn, "error", shortText(status.reason, 20) || LABELS.error, shortText(status.hint, 200) || TITLES.error);
        }
        break;
      case "canceled":
      case "removed":
      case "idle":
        setAppState(btn, "idle");
        break;
      default:
        break;
    }
  }

  function initApp(papers, buttons) {
    injectAppStyles();
    const byBaseId = new Map(); // baseId -> [button]

    const forEachButton = (baseId, fn) => {
      for (const btn of byBaseId.get(baseId) || []) fn(btn);
    };

    // Re-read the state of some papers; a paper without any job or output
    // goes back to 翻译 when resetMissing is set (e.g. its folder was deleted).
    function refreshStatus(baseIds, resetMissing) {
      if (!baseIds.length || typeof appBridge.translationStatus !== "function") return Promise.resolve();
      return Promise.resolve(appBridge.translationStatus(baseIds))
        .then((map) => {
          for (const baseId of baseIds) {
            const status = map && Object.prototype.hasOwnProperty.call(map, baseId) ? map[baseId] : null;
            if (status) forEachButton(baseId, (btn) => applyStatus(btn, status));
            else if (resetMissing) forEachButton(baseId, (btn) => setAppState(btn, "idle"));
          }
        })
        .catch(() => {});
    }

    function start(btn, paper, baseId) {
      setAppState(btn, "queued", "启动中");
      Promise.resolve(appBridge.translate({ url: paper.url, title: paper.title }, btn.dataset.paperIndex))
        .then((r) => {
          if (r && r.ok) {
            forEachButton(baseId, (b) => applyStatus(b, { state: r.state === "running" ? "running" : "queued" }));
            return;
          }
          setAppState(btn, "idle");
          showToast(`无法开始翻译：${(r && r.reason) || "未知错误"}`, "error");
          refreshStatus([baseId], false);
        })
        .catch((e) => {
          setAppState(btn, "idle");
          showToast(`无法开始翻译：${e.message}`, "error");
          refreshStatus([baseId], false);
        });
    }

    function onClick(btn, paper, baseId) {
      const state = btn.dataset.trState || "idle";
      if (state === "queued" || state === "running") {
        showToast(state === "queued" ? "已在排队，可在右侧「阅读任务」查看进度或取消" : "正在翻译，可在右侧「阅读任务」查看进度或取消", "info");
        return;
      }
      if (state === "blocked") {
        showToast(btn.title || TITLES.blocked, "info");
        return;
      }
      if (state === "done") {
        Promise.resolve(appBridge.openTranslation(baseId))
          .then((r) => {
            if (r && r.ok === false) throw new Error(r.reason || "还没有这篇论文的译文");
          })
          .catch((e) => {
            showToast(`打开译文失败：${e.message}`, "error");
            refreshStatus([baseId], true);
          });
        return;
      }
      start(btn, paper, baseId);
    }

    function addResumeButton(btn, paper, baseId) {
      const resume = document.createElement("button");
      resume.type = "button";
      resume.className = "translate-resume-btn";
      resume.textContent = "补译";
      resume.style.display = "none";
      resume.addEventListener("click", (event) => {
        if (event && typeof event.stopPropagation === "function") event.stopPropagation();
        if (btn.dataset.trState === "done") start(btn, paper, baseId);
      });
      if (typeof btn.insertAdjacentElement === "function") btn.insertAdjacentElement("afterend", resume);
      else if (btn.parentNode) btn.parentNode.insertBefore(resume, btn.nextSibling);
      else return;
      resumeButtons.set(btn, resume);
    }

    buttons.forEach((btn) => {
      const idx = parseInt(btn.dataset.paperIndex, 10);
      const paper = papers[idx];
      if (!paper) {
        btn.style.display = "none";
        return;
      }
      const baseId = baseArxivId(extractArxivIdLocal(paper.url || ""));
      if (!baseId) {
        // Not an arXiv paper: keep the website behaviour.
        btn.addEventListener("click", () => handleWebClick(paper));
        return;
      }
      addResumeButton(btn, paper, baseId);
      setAppState(btn, "idle");
      if (!byBaseId.has(baseId)) byBaseId.set(baseId, []);
      byBaseId.get(baseId).push(btn);
      btn.addEventListener("click", () => onClick(btn, paper, baseId));
    });

    if (typeof appBridge.onTranslateProgress === "function") {
      appBridge.onTranslateProgress((evt) => {
        if (!evt || typeof evt.baseId !== "string") return;
        forEachButton(evt.baseId, (btn) => applyStatus(btn, evt));
      });
    }

    refreshStatus([...byBaseId.keys()], false);
  }

  function initWeb(papers, buttons) {
    buttons.forEach((btn) => {
      const idx = parseInt(btn.dataset.paperIndex, 10);
      const paper = papers[idx];
      if (!paper) {
        btn.style.display = "none";
        return;
      }
      btn.addEventListener("click", () => handleWebClick(paper));
    });
  }

  function init() {
    const papers = readPapersData();
    const buttons = document.querySelectorAll(".translate-btn");
    if (appBridge) initApp(papers, buttons);
    else initWeb(papers, buttons);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
