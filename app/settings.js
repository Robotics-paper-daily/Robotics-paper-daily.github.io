// Persistent app settings, stored as config.json under the Electron userData
// dir (e.g. %APPDATA%\PaperReader\config.json on Windows). Pure main-process
// module — requires electron's `app` for the path.

const { app } = require("electron");
const path = require("path");
const fs = require("fs");

const DEFAULTS = {
  vaultPath: "", // Obsidian vault used as the notes destination
  zoteroLinkedAttachmentRoot: "", // must match Zotero's Linked Attachment Base Directory
  // After an Add or a finished translation, copy the local Chinese translation
  // PDF into the same Zotero item as a second linked file. Only an explicit
  // false turns it off; the manual 存入 Zotero button works either way.
  zoteroAttachTranslation: true,
  // Codex is the portable fresh-install default. First-run discovery follows
  // Codex -> Claude -> Trae; an existing explicit provider choice is never
  // changed.
  provider: "codex",
  codexPath: "", // optional override; "" = auto-resolve (spawn-codex.js)
  claudePath: "", // optional override; "" = auto-resolve (spawn-claude.js)
  traePath: "", // optional override; "" = auto-resolve (spawn-trae.js)
  pythonPath: "", // optional interpreter override; "" = auto-probe (env-probe.js)
  concurrency: 10, // simultaneous reads
  model: "sonnet", // --model alias; "" = CLI/settings default
  codexModel: "", // empty = Codex's own default model (config.toml), else the upstream catalog's pick
  codexReasoningEffort: "", // empty = Codex's own default effort for that model, else high
  traeModel: "gpt-5.4",
  traeBackendVariant: "max",
  traeReasoningEffort: "ultra",
  permissionMode: "bypassPermissions",
  maxBudgetUsd: 0, // 0 = no cap; else passed as --max-budget-usd
  liveBase: "https://robotics-paper-daily.github.io", // pull latest papers from here; "" = bundled/offline only
  // Local full-text translation (arXiv LaTeX → Chinese PDF). The optional API
  // key is stored separately with OS encryption, never here.
  translateBaseUrl: "", // OpenAI-compatible API base; "" = auto-detect a local gateway
  translateModel: "", // "" = auto (a fast model from the endpoint's list)
  translateEffort: "", // reasoning_effort sent with each request; "" = endpoint default
  translateConcurrency: 6, // parallel translation requests per paper
  translateTexDir: "", // TeX bin directory containing xelatex; "" = auto
};

const TRANSLATE_EFFORTS = Object.freeze(["", "minimal", "low", "medium", "high"]);

function normalizeTranslateBaseUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error("翻译 API 地址无效，应类似 http://127.0.0.1:3425/v1");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("翻译 API 地址必须以 http:// 或 https:// 开头");
  }
  if (url.username || url.password) {
    throw new Error("翻译 API 地址中不能包含账号或密码；API Key 请单独保存");
  }
  return trimmed;
}

const PROVIDERS = Object.freeze(["codex", "claude", "trae"]);

function validProvider(value) {
  return PROVIDERS.includes(value);
}

function configFile() {
  return path.join(app.getPath("userData"), "config.json");
}

function readSaved() {
  try {
    return { exists: true, saved: JSON.parse(fs.readFileSync(configFile(), "utf8")) };
  } catch (error) {
    return { exists: !!error && error.code !== "ENOENT", saved: null, error };
  }
}

function load() {
  const { saved, error } = readSaved();
  if (saved) {
    const loaded = {
      ...DEFAULTS,
      ...saved,
      provider: validProvider(saved.provider) ? saved.provider : DEFAULTS.provider,
    };
    loaded.zoteroLinkedAttachmentRoot = normalizeZoteroLinkedAttachmentRoot(
      loaded.zoteroLinkedAttachmentRoot,
      false
    );
    loaded.zoteroAttachTranslation = loaded.zoteroAttachTranslation !== false;
    return loaded;
  }
  if (error && error.code !== "ENOENT") console.error("[settings] read failed:", error);
  return { ...DEFAULTS };
}

function providerConfigured() {
  const { exists, saved } = readSaved();
  return exists && !!(saved && validProvider(saved.provider));
}

function clampInt(v, lo, hi, fallback) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function normalizeZoteroLinkedAttachmentRoot(value, rejectInvalid) {
  if (typeof value !== "string") {
    if (rejectInvalid) throw new Error("Zotero 链接附件基准目录必须为空或绝对路径");
    return "";
  }
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (!path.isAbsolute(trimmed)) {
    if (rejectInvalid) throw new Error("Zotero 链接附件基准目录必须为空或绝对路径");
    return "";
  }
  return trimmed;
}

// Merge a partial patch, validate, persist, return the full settings object.
function merge(patch) {
  const hasZoteroLinkedAttachmentRoot = Object.prototype.hasOwnProperty.call(
    patch || {},
    "zoteroLinkedAttachmentRoot"
  );
  let base;
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    base = {
      ...DEFAULTS,
      ...raw,
      provider: validProvider(raw.provider) ? raw.provider : DEFAULTS.provider,
    };
  } catch (e) {
    if (e && e.code !== "ENOENT") throw new Error("现有配置无法读取，请先修复 config.json：" + e.message);
    base = { ...DEFAULTS };
  }
  const next = { ...base, ...(patch || {}) };
  next.concurrency = clampInt(next.concurrency, 1, 16, DEFAULTS.concurrency);
  next.zoteroLinkedAttachmentRoot = normalizeZoteroLinkedAttachmentRoot(
    next.zoteroLinkedAttachmentRoot,
    hasZoteroLinkedAttachmentRoot
  );
  next.zoteroAttachTranslation = next.zoteroAttachTranslation !== false;
  if (!validProvider(next.provider)) next.provider = DEFAULTS.provider;
  if (typeof next.vaultPath !== "string") next.vaultPath = "";
  if (typeof next.codexPath !== "string") next.codexPath = "";
  if (typeof next.claudePath !== "string") next.claudePath = "";
  if (typeof next.traePath !== "string") next.traePath = "";
  if (typeof next.pythonPath !== "string") next.pythonPath = "";
  else next.pythonPath = next.pythonPath.trim();
  if (typeof next.liveBase !== "string") next.liveBase = DEFAULTS.liveBase;
  next.liveBase = next.liveBase.trim().replace(/\/$/, "");
  if (!["sonnet", "opus", "haiku", ""].includes(next.model)) {
    // allow full model ids too, just don't allow garbage types
    if (typeof next.model !== "string") next.model = DEFAULTS.model;
  }
  if (typeof next.codexModel !== "string") next.codexModel = "";
  else next.codexModel = next.codexModel.trim();
  if (!["", "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(next.codexReasoningEffort)) {
    next.codexReasoningEffort = "";
  }
  if (typeof next.traeModel !== "string" || !next.traeModel.trim()) {
    next.traeModel = DEFAULTS.traeModel;
  } else next.traeModel = next.traeModel.trim();
  if (typeof next.traeBackendVariant !== "string") {
    next.traeBackendVariant = DEFAULTS.traeBackendVariant;
  }
  if (typeof next.traeReasoningEffort !== "string") {
    next.traeReasoningEffort = DEFAULTS.traeReasoningEffort;
  }
  if (!next.traeBackendVariant || next.traeBackendVariant !== "max") next.traeBackendVariant = "";
  if (!["low", "medium", "high", "xhigh", "max", "ultra"].includes(next.traeReasoningEffort)) {
    next.traeReasoningEffort = DEFAULTS.traeReasoningEffort;
  }
  const n = parseFloat(next.maxBudgetUsd);
  next.maxBudgetUsd = Number.isFinite(n) && n > 0 ? n : 0;
  next.translateBaseUrl = normalizeTranslateBaseUrl(next.translateBaseUrl);
  next.translateModel =
    typeof next.translateModel === "string" ? next.translateModel.trim().slice(0, 200) : "";
  if (!TRANSLATE_EFFORTS.includes(next.translateEffort)) next.translateEffort = "";
  next.translateConcurrency = clampInt(next.translateConcurrency, 1, 16, DEFAULTS.translateConcurrency);
  next.translateTexDir = typeof next.translateTexDir === "string" ? next.translateTexDir.trim() : "";
  try {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify(next, null, 2), "utf8");
  } catch (e) {
    throw new Error("配置保存失败：" + e.message);
  }
  return next;
}

module.exports = { load, merge, configFile, providerConfigured, DEFAULTS };
