// Model and reasoning-effort selection for Codex reading jobs.
//
// Which model names are valid depends on the upstream Codex is pointed at: a
// relay serves its own list, a gateway set with `openai_base_url` (magpie)
// serves the models it routes for Codex, and the official backend only accepts
// the models of the signed-in account (and gates newer ones by client
// version). Codex keeps the last list it fetched in
// <CODEX_HOME>/models_cache.json; relays and gateways expose /models. A job
// resolves its model against that catalog instead of trusting a hard-coded
// name, and failures Codex reports are classified so the queue can recover
// (fall back, cool down) instead of failing the paper outright.

const fs = require("fs");
const path = require("path");

const EFFORT_ORDER = Object.freeze(["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
// Deep-reading a paper wants real reasoning; the catalog's own defaults are
// tuned for quick chat turns ("low" for the current top models).
const AUTO_EFFORT = "high";

function effortList(levels) {
  return (Array.isArray(levels) ? levels : [])
    .map((level) => (typeof level === "string" ? level : level && level.effort))
    .filter((effort) => typeof effort === "string" && effort);
}

// magpie names a model "<model> · <provider>"; the provider part tells
// same-named models of different providers apart.
function labelGroup(label) {
  const match = /\s[·•]\s([^·•]+)$/.exec(label);
  return match ? match[1].trim() : "";
}

function normalizeCatalogModel(entry) {
  if (!entry || typeof entry !== "object") return null;
  const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
  if (!slug) return null;
  const displayName = typeof entry.display_name === "string" && entry.display_name ? entry.display_name : slug;
  return {
    slug,
    displayName,
    label: displayName,
    group: labelGroup(displayName),
    priority: Number.isFinite(entry.priority) ? entry.priority : null,
    visibility: entry.visibility === "hide" ? "hide" : "list",
    defaultEffort: typeof entry.default_reasoning_level === "string" ? entry.default_reasoning_level : "",
    efforts: effortList(entry.supported_reasoning_levels),
    contextWindow: Number.isFinite(entry.context_window) ? entry.context_window : null,
  };
}

// Codex's own catalog of the signed-in account's models (written by the CLI /
// desktop app whenever they refresh). Null when absent or unreadable.
function readCodexModelsCache(codexHome, fsImpl = fs) {
  let raw;
  try {
    raw = JSON.parse(fsImpl.readFileSync(path.join(codexHome, "models_cache.json"), "utf8"));
  } catch {
    return null;
  }
  const models = (Array.isArray(raw && raw.models) ? raw.models : [])
    .map(normalizeCatalogModel)
    .filter(Boolean);
  if (!models.length) return null;
  return {
    fetchedAt: typeof raw.fetched_at === "string" ? raw.fetched_at : "",
    clientVersion: typeof raw.client_version === "string" ? raw.client_version : "",
    models,
  };
}

function modelListEntries(body) {
  return Array.isArray(body)
    ? body
    : body && Array.isArray(body.data)
      ? body.data
      : body && Array.isArray(body.models)
        ? body.models
        : [];
}

// A relay's or gateway's /models answer: OpenAI's `{data:[{id}]}` shape or
// `{models:[...]}`. magpie adds a display name, a provider label and each
// model's reasoning levels; a plain relay lists bare ids.
function parseRelayModels(body) {
  const models = [];
  const seen = new Set();
  for (const entry of modelListEntries(body)) {
    const raw = typeof entry === "string" ? entry : entry && (entry.id || entry.slug);
    const slug = typeof raw === "string" ? raw.trim() : "";
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const info = entry && typeof entry === "object" ? entry : {};
    const displayName =
      typeof info.display_name === "string" && info.display_name.trim() ? info.display_name.trim() : slug;
    const label =
      typeof info.magpie_label === "string" && info.magpie_label.trim() ? info.magpie_label.trim() : displayName;
    const levels = Array.isArray(info.supported_reasoning_levels) && info.supported_reasoning_levels.length
      ? info.supported_reasoning_levels
      : info.reasoning_levels;
    models.push({
      slug,
      displayName,
      label,
      group: labelGroup(label),
      priority: null,
      visibility: "list",
      defaultEffort: "",
      efforts: effortList(levels),
      contextWindow: Number.isFinite(info.context_window) ? info.context_window : null,
    });
  }
  return models;
}

async function fetchModelList(url, headers, options) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") return null;
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs || 8000),
    });
    if (!res || !res.ok) return null;
    const body = await res.json();
    const models = parseRelayModels(body);
    if (!models.length) return null;
    const magpie = modelListEntries(body).some((entry) => entry && typeof entry.magpie_label === "string");
    return { models, vendor: magpie ? "magpie" : "" };
  } catch {
    return null;
  }
}

async function fetchRelayModels(baseUrl, token, options = {}) {
  if (!/^https?:\/\//i.test(String(baseUrl || ""))) return null;
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetchModelList(String(baseUrl).replace(/\/$/, "") + "/models", headers, options);
}

// A gateway behind `openai_base_url` takes Codex's own ChatGPT login, which
// PaperReader never reads, so its list is fetched without a key: magpie
// serves it at <origin>/v1/models and narrows it to the models the user
// picked for the agent the User-Agent names — Codex's here.
async function fetchGatewayModels(baseUrl, options = {}) {
  let url;
  try {
    url = new URL(String(baseUrl || ""));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const headers = {
    Accept: "application/json",
    "User-Agent": options.clientVersion ? `codex_cli_rs/${options.clientVersion}` : "codex_cli_rs",
  };
  const candidates = new Set([`${url.origin}/v1/models`, String(baseUrl).replace(/\/$/, "") + "/models"]);
  for (const candidate of candidates) {
    const result = await fetchModelList(candidate, headers, options);
    if (result) return result;
  }
  return null;
}

// A relay only lists names; borrow effort levels and ordering from Codex's
// catalog for the names both know.
function mergeCatalogs(primary, hints) {
  const bySlug = new Map((hints || []).map((model) => [model.slug, model]));
  return (primary || []).map((model) => {
    const hint = bySlug.get(model.slug);
    if (!hint) return model;
    const displayName = model.displayName === model.slug ? hint.displayName : model.displayName;
    const label = model.label === model.displayName ? displayName : model.label;
    return {
      ...model,
      priority: model.priority == null ? hint.priority : model.priority,
      defaultEffort: model.defaultEffort || hint.defaultEffort,
      efforts: model.efforts && model.efforts.length ? model.efforts : hint.efforts,
      contextWindow: model.contextWindow == null ? hint.contextWindow : model.contextWindow,
      displayName,
      label,
      group: model.group || labelGroup(label),
    };
  });
}

function byPriority(a, b) {
  const pa = a.priority == null ? Number.POSITIVE_INFINITY : a.priority;
  const pb = b.priority == null ? Number.POSITIVE_INFINITY : b.priority;
  return pa - pb;
}

// `explicit` says the level is the user's own choice, which earns a note when
// it has to be changed; Codex's default level is adjusted silently.
function chooseEffort(entry, preferred, autoEffort, explicit) {
  const supported = (entry.efforts || []).filter((effort) => EFFORT_ORDER.includes(effort));
  // Unknown support: pass the preference through and let Codex validate it.
  if (!supported.length) return { value: preferred, note: "" };
  const wanted = preferred || autoEffort;
  if (supported.includes(wanted)) return { value: wanted, note: "" };
  const target = EFFORT_ORDER.indexOf(wanted);
  let best = null;
  for (const effort of supported) {
    const distance = EFFORT_ORDER.indexOf(effort) - target;
    if (
      !best ||
      Math.abs(distance) < Math.abs(best.distance) ||
      (Math.abs(distance) === Math.abs(best.distance) && distance < best.distance)
    ) {
      best = { effort, distance };
    }
  }
  return {
    value: best.effort,
    note: explicit ? `推理强度 ${preferred} 该模型不支持，改用 ${best.effort}` : "",
  };
}

// The user's preference checked against the upstream catalog. Without a
// catalog the preference passes through unchanged (today's behaviour).
//
// "Auto" follows Codex's own default model and effort (`defaultModel` /
// `defaultEffort`, from config.toml), so a reading job runs what the user
// picked for Codex — in magpie, say — whenever the catalog offers it.
//
// `trustMissing` says whether a model absent from the catalog is really
// unavailable. A relay's or gateway's /models answer is live, so yes. Codex's
// cache file is rewritten by whichever Codex process refreshed it last, and an
// older CLI only sees the models it is allowed to use, so a name missing there
// may still work: keep the choice and let the run's own fallback decide.
function resolveModelChoice(options = {}) {
  // Models the upstream already rejected in this job never come back; the
  // CLI default ("") may be one of them.
  const excluded = new Set(
    (Array.isArray(options.excludeModels) ? options.excludeModels : []).map((m) => String(m || "").trim())
  );
  const usable = (value) => {
    const name = String(value || "").trim();
    return excluded.has(name) ? "" : name;
  };
  const preferred = usable(options.preferredModel);
  const codexDefault = usable(options.defaultModel);
  const preferredEffort = String(options.preferredEffort || "").trim();
  const defaultEffort = String(options.defaultEffort || "").trim();
  const autoEffort = options.autoEffort || AUTO_EFFORT;
  const trustMissing = options.trustMissing !== false;
  const models = (Array.isArray(options.catalogModels) ? options.catalogModels : []).filter(
    (model) => model && typeof model.slug === "string" && model.slug && !excluded.has(model.slug)
  );
  const source = options.catalogSource || "none";
  if (!models.length) {
    const model = preferred || codexDefault;
    const followsDefault = !preferred && !!model;
    return {
      model,
      reasoningEffort: preferredEffort || (followsDefault ? defaultEffort : ""),
      note: followsDefault ? `跟随 Codex 默认模型 ${model}` : "",
      source: "none",
      fallback: false,
      unverified: false,
    };
  }
  // Hidden catalog entries may be chosen explicitly but are never picked for
  // the user, nor are models without reasoning (gateways list helper models
  // too); with nothing listed left, the CLI default is the only option.
  const listed = [...models].filter((model) => model.visibility !== "hide").sort(byPriority);
  const autoPick =
    (codexDefault && models.find((model) => model.slug === codexDefault)) ||
    listed.find((model) => model.efforts && model.efforts.length) ||
    listed[0] ||
    null;
  let entry = preferred ? models.find((model) => model.slug === preferred) : null;
  let note = "";
  let fallback = false;
  let unverified = false;
  if (!entry && preferred && !trustMissing) {
    entry = { slug: preferred, efforts: [], defaultEffort: "" };
    unverified = true;
    note = `目录中未见 ${preferred}（目录可能由其他版本的 Codex 刷新）；先按该模型运行，上游拒绝时自动回退到目录中的其他模型`;
  } else if (!entry && !preferred && codexDefault && !trustMissing && !models.some((m) => m.slug === codexDefault)) {
    entry = { slug: codexDefault, efforts: [], defaultEffort: "" };
    unverified = true;
    note = `目录中未见 Codex 默认模型 ${codexDefault}（目录可能由其他版本的 Codex 刷新）；先按该模型运行，上游拒绝时自动回退到目录中的其他模型`;
  } else if (!entry && !autoPick) {
    return {
      model: "",
      reasoningEffort: preferredEffort,
      note: excluded.size ? "目录中已没有其他可用模型" : "",
      source,
      fallback: excluded.size > 0,
      unverified: false,
    };
  } else if (!entry) {
    entry = autoPick;
    const rejected = [...excluded].filter(Boolean);
    if (rejected.length) {
      fallback = true;
      note = `上游拒绝了 ${rejected.join("、")}，改用 ${entry.slug}`;
    } else if (preferred) {
      fallback = true;
      note = `首选模型 ${preferred} 不在当前上游的模型目录中，改用 ${entry.slug}`;
    } else if (entry.slug === codexDefault) {
      note = `跟随 Codex 默认模型 ${entry.slug}`;
    } else {
      note = `按当前上游目录自动选择 ${entry.slug}`;
    }
  }
  const followsDefaultEffort = !preferredEffort && !!defaultEffort && entry.slug === codexDefault;
  const effort = chooseEffort(
    entry,
    preferredEffort || (followsDefaultEffort ? defaultEffort : ""),
    autoEffort,
    !!preferredEffort
  );
  return {
    model: entry.slug,
    reasoningEffort: effort.value,
    note: [note, effort.note].filter(Boolean).join("；"),
    source,
    fallback,
    unverified,
  };
}

// What a failed Codex run means for the queue. The texts come from Codex's
// error events plus its stderr tail.
function classifyCodexFailure(text) {
  const s = String(text || "");
  if (
    /model is not supported|not supported when using codex|unsupported model|model_not_found|invalid model/i.test(s)
  ) {
    return { kind: "model-unsupported" };
  }
  const reset = /resets?_in_seconds"?\s*[:=]\s*(\d+)|resets? in (\d+)\s*s/i.exec(s);
  if (/usage[_ ]limit|hit your usage limit|insufficient_quota|quota (?:exceeded|exhausted)/i.test(s)) {
    return {
      kind: "usage-limit",
      resetsInSeconds: reset ? Number(reset[1] || reset[2]) : null,
    };
  }
  if (/\b429\b|too many requests|rate[_ ]limit/i.test(s)) return { kind: "rate-limit" };
  return { kind: "other" };
}

module.exports = {
  EFFORT_ORDER,
  AUTO_EFFORT,
  readCodexModelsCache,
  parseRelayModels,
  fetchRelayModels,
  fetchGatewayModels,
  mergeCatalogs,
  resolveModelChoice,
  classifyCodexFailure,
};
