// Minimal OpenAI-compatible chat client for the translation feature.
//
// The default endpoint is a local gateway (e.g. magpie at
// http://127.0.0.1:3425/v1, keyless), but any OpenAI-compatible base URL works
// (DeepSeek, SiliconFlow, vLLM, Ollama's /v1, ...). The API key is optional
// and is only ever sent as an Authorization header to the configured base URL.

const DEFAULT_BASE_URL = "http://127.0.0.1:3425/v1";

class LlmError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "LlmError";
    this.code = code;
    Object.assign(this, extra);
  }
}

function normalizeBaseUrl(value) {
  const raw = String(value || "").trim() || DEFAULT_BASE_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new LlmError("BAD_BASE_URL", "invalid API base URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LlmError("BAD_BASE_URL", "API base URL must be http(s)");
  }
  if (parsed.username || parsed.password) throw new LlmError("BAD_BASE_URL", "credentials in the URL are not allowed");
  if (parsed.search || parsed.hash) throw new LlmError("BAD_BASE_URL", "API base URL must not contain a query string or fragment");
  // Accept a pasted full endpoint.
  const pathname = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/(?:chat\/completions|completions|models)$/i, "")
    .replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

function isLoopback(url) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

function retryAfterMs(response, fallback) {
  const value = response && response.headers && response.headers.get("retry-after");
  const seconds = Number(value);
  if (value && Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0) * 1000, 60000);
  return fallback;
}

function messageText(choice) {
  const content = choice && choice.message && choice.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : "")).join("");
  }
  return "";
}

// Which optional parameter a 400 error complains about, if any we sent.
function droppableParam(body, detail) {
  const text = String(detail || "").toLowerCase();
  for (const name of ["temperature", "reasoning_effort"]) {
    if (Object.prototype.hasOwnProperty.call(body, name) && text.includes(name)) return name;
  }
  return null;
}

function describeHttpError(status, bodyText) {
  let detail = "";
  try {
    const data = JSON.parse(bodyText);
    detail = (data && data.error && (typeof data.error === "string" ? data.error : data.error.message || data.error.code)) || (data && data.message) || "";
  } catch {
    detail = String(bodyText || "").slice(0, 200);
  }
  return String(detail || "").replace(/\s+/g, " ").trim().slice(0, 300);
}

function createLlmClient(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new LlmError("NO_FETCH", "fetch is unavailable");
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  const timeoutMs = options.timeoutMs || 180000;
  const maxRetries = options.maxRetries == null ? 4 : options.maxRetries;
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (options.userAgent) headers["User-Agent"] = options.userAgent;
  // Optional request parameters this endpoint rejected (learned per client).
  const unsupported = new Set();

  async function request(method, pathname, body, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    const onAbort = () => controller.abort(abortError());
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const response = await fetchImpl(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      return { response, text };
    } catch (error) {
      if (signal && signal.aborted) throw abortError();
      if (controller.signal.aborted) throw new LlmError("TIMEOUT", `LLM request timed out after ${Math.round(timeoutMs / 1000)} s`);
      throw new LlmError("NETWORK", `cannot reach ${baseUrl}: ${error && error.message}`, { cause: error });
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async function chat(messages, chatOptions = {}) {
    const model = chatOptions.model || options.model;
    if (!model) throw new LlmError("NO_MODEL", "no translation model configured");
    const body = { model, messages, stream: false };
    if (chatOptions.maxTokens) body.max_tokens = chatOptions.maxTokens;
    if (chatOptions.temperature != null && !unsupported.has("temperature")) body.temperature = chatOptions.temperature;
    if (chatOptions.reasoningEffort && !unsupported.has("reasoning_effort")) body.reasoning_effort = chatOptions.reasoningEffort;
    Object.assign(body, options.extraBody || {}, chatOptions.extraBody || {});
    let attempt = 0;
    for (;;) {
      attempt++;
      const started = Date.now();
      let response;
      let text;
      try {
        ({ response, text } = await request("POST", "/chat/completions", body, chatOptions.signal));
      } catch (error) {
        // A timed-out request is retried once: a gateway that hangs would
        // otherwise cost (maxRetries + 1) × timeoutMs per call.
        if (error.code === "ABORTED" || attempt > maxRetries || (error.code === "TIMEOUT" && attempt >= 2)) throw error;
        await sleep(Math.min(30000, 1500 * 2 ** (attempt - 1)), chatOptions.signal);
        continue;
      }
      if (response.ok) {
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          throw new LlmError("BAD_RESPONSE", "LLM returned invalid JSON");
        }
        const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
        const content = messageText(choice);
        if (!content && attempt <= maxRetries) {
          await sleep(1000 * attempt, chatOptions.signal);
          continue;
        }
        return {
          text: content,
          finishReason: choice && choice.finish_reason,
          usage: (data && data.usage) || null,
          model: (data && data.model) || model,
          ms: Date.now() - started,
        };
      }
      const detail = describeHttpError(response.status, text);
      if (response.status === 401 || response.status === 403) {
        throw new LlmError("AUTH", `LLM API rejected the credentials (${response.status})${detail ? `: ${detail}` : ""}`, { status: response.status });
      }
      if (response.status === 404) {
        throw new LlmError("NOT_FOUND", `endpoint or model not found (${response.status})${detail ? `: ${detail}` : ""}`, { status: response.status });
      }
      // Reasoning models reject sampling parameters ("Unsupported parameter:
      // 'temperature'"), some gateways reject reasoning_effort. Drop the
      // offending optional parameter once for this client and retry at once.
      if (response.status === 400) {
        const dropped = droppableParam(body, detail);
        if (dropped) {
          unsupported.add(dropped);
          delete body[dropped];
          attempt--;
          continue;
        }
      }
      const retryable = response.status === 429 || response.status === 408 || response.status >= 500;
      if (!retryable || attempt > maxRetries) {
        throw new LlmError(response.status === 429 ? "RATE_LIMITED" : "HTTP", `LLM API error ${response.status}${detail ? `: ${detail}` : ""}`, { status: response.status });
      }
      await sleep(retryAfterMs(response, Math.min(60000, 2000 * 2 ** (attempt - 1))), chatOptions.signal);
    }
  }

  async function listModels(signal) {
    const { response, text } = await request("GET", "/models", null, signal);
    if (response.status === 401 || response.status === 403) {
      throw new LlmError("AUTH", `LLM API rejected the credentials (${response.status})`, { status: response.status });
    }
    if (!response.ok) {
      const detail = describeHttpError(response.status, text);
      throw new LlmError("HTTP", `model list failed (${response.status})${detail ? `: ${detail}` : ""}`, { status: response.status });
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError("BAD_RESPONSE", "model list is not JSON");
    }
    const list = Array.isArray(data && data.data) ? data.data : Array.isArray(data) ? data : [];
    return list
      .filter((m) => m && typeof m.id === "string")
      .map((m) => ({ id: m.id, label: typeof m.magpie_label === "string" ? m.magpie_label : m.display_name || m.id, ownedBy: m.owned_by || "" }));
  }

  return { baseUrl, chat, listModels, hasKey: !!apiKey, loopback: isLoopback(baseUrl) };
}

module.exports = { DEFAULT_BASE_URL, LlmError, createLlmClient, isLoopback, normalizeBaseUrl };
