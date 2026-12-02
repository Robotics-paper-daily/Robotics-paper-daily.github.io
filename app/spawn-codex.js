// Resolve the OpenAI Codex CLI and run one non-interactive paper-reading job.
//
// Authentication stays entirely inside Codex: PaperReader never asks for or
// stores an OpenAI API key. The child inherits the user's normal Codex login.
// A named permission profile denies reads outside minimal runtime paths, the
// bundled skill, and the selected Obsidian vault/App cache workspace roots. The
// two workspace roots remain writable and outbound network access stays enabled
// for paper/repo downloads. Approval prompts are disabled for this headless run.

const { spawn, execSync, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const { enrichedPath } = require("./spawn-claude");
const { normalizeAppCacheDir } = require("./cache-clean");

function existing(candidate) {
  try {
    return candidate && fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function windowsNativeFromShim(shimPath) {
  if (!shimPath || process.platform !== "win32") return null;
  const lower = shimPath.toLowerCase();
  if (lower.endsWith(".exe")) return existing(shimPath);
  if (!lower.endsWith(".cmd") && !lower.endsWith(".ps1")) return null;
  const target = process.arch === "arm64" ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc";
  const platformPackage = process.arch === "arm64" ? "codex-win32-arm64" : "codex-win32-x64";
  const root = path.dirname(shimPath);
  return existing(
    path.join(
      root,
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      platformPackage,
      "vendor",
      target,
      "bin",
      "codex.exe"
    )
  );
}

function usableCandidate(candidate) {
  const found = existing(candidate);
  if (!found) return null;
  if (process.platform !== "win32") return found;
  return /\.exe$/i.test(found) ? found : windowsNativeFromShim(found);
}

// The CLI that the Codex desktop app keeps up to date lives under a hashed
// directory (<bin>/<hash>/codex[.exe]) that is never on PATH.
function managedCliCandidates(binDir, exeName) {
  if (!binDir) return [];
  try {
    return fs
      .readdirSync(binDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(binDir, entry.name, exeName))
      .filter((candidate) => existing(candidate));
  } catch {
    return [];
  }
}

function npmGlobalPrefix() {
  try {
    return execSync("npm prefix -g", {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

// Every place a Codex CLI may be installed, in discovery order. A machine often
// carries several: an npm global install (which never updates itself), the
// desktop app's auto-updated CLI, a standalone package. Entries are not yet
// validated; `listCodexInstalls` keeps the usable ones.
function codexInstallCandidates(platform = process.platform, env = process.env) {
  const home = env.HOME || env.USERPROFILE || "";
  const out = [];
  const add = (candidate, source) => {
    if (candidate) out.push({ path: candidate, source });
  };
  if (platform === "win32") {
    try {
      for (const found of execSync("where.exe codex", {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)) {
        add(found, "path");
      }
    } catch {}
    add(home && path.join(home, ".local", "bin", "codex.exe"), "local-bin");
    add(
      env.LOCALAPPDATA &&
        path.join(env.LOCALAPPDATA, "Programs", "OpenAI", "Codex", "bin", "codex.exe"),
      "codex-app"
    );
    for (const candidate of managedCliCandidates(
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "OpenAI", "Codex", "bin"),
      "codex.exe"
    )) {
      add(candidate, "codex-app");
    }
    add(
      home && path.join(home, ".codex", "packages", "standalone", "current", "bin", "codex.exe"),
      "standalone"
    );
    add(home && path.join(home, ".codex", "packages", "standalone", "current", "codex.exe"), "standalone");
    const prefix = npmGlobalPrefix();
    if (prefix) {
      add(path.join(prefix, "codex.exe"), "npm");
      add(path.join(prefix, "codex.cmd"), "npm");
    }
    return out;
  }

  try {
    const shell = env.SHELL || "/bin/sh";
    const found = execFileSync(shell, ["-lic", "command -v codex"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    add(found, "path");
  } catch {}
  const prefix = npmGlobalPrefix();
  if (prefix) add(path.join(prefix, "bin", "codex"), "npm");
  add("/opt/homebrew/bin/codex", "homebrew");
  add("/usr/local/bin/codex", "homebrew");
  add(home && path.join(home, ".local", "bin", "codex"), "local-bin");
  // Best effort for the macOS desktop app's managed CLI; harmless when absent.
  for (const candidate of managedCliCandidates(
    home && path.join(home, "Library", "Application Support", "Codex", "bin"),
    "codex"
  )) {
    add(candidate, "codex-app");
  }
  return out;
}

function parseCodexVersion(text) {
  const m = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(text || ""));
  if (!m) return null;
  return { text: m[0], parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || "" };
}

function comparePrerelease(a, b) {
  const left = a.split(".");
  const right = b.split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    const ln = /^\d+$/.test(left[i]);
    const rn = /^\d+$/.test(right[i]);
    if (ln && rn) {
      if (Number(left[i]) !== Number(right[i])) return Number(left[i]) - Number(right[i]);
    } else if (ln !== rn) {
      return ln ? -1 : 1;
    } else if (left[i] !== right[i]) {
      return left[i] < right[i] ? -1 : 1;
    }
  }
  return 0;
}

// Semver-style order on "codex-cli X.Y.Z[-pre]" strings. A release outranks
// its prereleases; an unparseable version sorts below everything.
function compareCodexVersions(a, b) {
  const pa = parseCodexVersion(a);
  const pb = parseCodexVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i += 1) {
    if (pa.parts[i] !== pb.parts[i]) return pa.parts[i] - pb.parts[i];
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

const VERSION_CACHE = new Map();

function codexVersionOf(binaryPath, run = execFileSync) {
  let key;
  try {
    const stat = fs.statSync(binaryPath);
    key = `${binaryPath}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return "";
  }
  if (VERSION_CACHE.has(key)) return VERSION_CACHE.get(key);
  let version = "";
  try {
    const parsed = parseCodexVersion(
      run(binaryPath, ["--version"], {
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
    );
    version = parsed ? parsed.text : "";
  } catch {}
  VERSION_CACHE.set(key, version);
  return version;
}

// Usable installs, newest first. Installs whose version could not be read keep
// their discovery order after the versioned ones.
function listCodexInstalls(options = {}) {
  const platform = options.platform || process.platform;
  const candidates = Array.isArray(options.candidates)
    ? options.candidates
    : codexInstallCandidates(platform, options.env || process.env);
  const run = options.run || execFileSync;
  const seen = new Set();
  const installs = [];
  for (const candidate of candidates) {
    const usable = usableCandidate(candidate.path);
    if (!usable) continue;
    let key = usable;
    try {
      key = fs.realpathSync.native(usable);
    } catch {}
    if (platform === "win32") key = key.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    installs.push({
      path: usable,
      source: candidate.source || "path",
      version: codexVersionOf(usable, run),
      order: installs.length,
    });
  }
  return installs
    .sort((a, b) => compareCodexVersions(b.version, a.version) || a.order - b.order)
    .map(({ order, ...install }) => install);
}

// An explicit path is honoured as-is; otherwise the newest install wins so the
// desktop app's auto-updated CLI is not shadowed by a stale npm global.
function resolveCodexPath(override, options = {}) {
  const explicit = usableCandidate(override);
  if (explicit) return explicit;
  const installs = listCodexInstalls(options);
  return installs.length ? installs[0].path : null;
}

function exactSkillPath(skillPath) {
  if (
    typeof skillPath !== "string" ||
    !path.isAbsolute(skillPath) ||
    path.basename(skillPath).toLowerCase() !== "skill.md"
  ) {
    throw new TypeError("an absolute bundled paper-reading SKILL.md path is required");
  }
  return skillPath;
}

function buildPrompt(arg) {
  const { url, query, skillPath } = typeof arg === "string" ? { url: arg } : arg || {};
  const skill = exactSkillPath(skillPath);
  const prefix =
    "First read and follow the paper-reading skill instructions from this exact file:\n" +
    skill +
    "\nResolve every relative script or resource path from that skill's directory. ";
  if (query && !url) {
    return (
      prefix +
      'Deep-read a paper given by name/description and write its structured Obsidian note:\n"' +
      query +
      '"\nFirst identify the single matching paper on arXiv, then deep-read that paper. ' +
      "If you cannot confidently identify one match, stop instead of guessing. " +
      "If a note for this arXiv id exists, overwrite it without asking. " +
      "Do not ask questions; proceed end to end and finish by printing the final note's absolute path."
    );
  }
  return (
    prefix +
    "Deep-read this paper and write its structured Obsidian note: " +
    url +
    "\nIf a note for this arXiv id exists, overwrite it without asking. " +
    "Do not ask questions; proceed end to end and finish by printing the final note's absolute path."
  );
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function resolveUserHome(env = process.env) {
  const candidate = typeof env.HOME === "string" && env.HOME.trim()
    ? env.HOME.trim()
    : typeof env.USERPROFILE === "string"
      ? env.USERPROFILE.trim()
      : "";
  return candidate && path.isAbsolute(candidate) ? path.resolve(candidate) : null;
}

function resolveCodexHome(env = process.env) {
  const configured = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  const userHome = resolveUserHome(env);
  const candidate = configured || (userHome ? path.join(userHome, ".codex") : "");
  if (!candidate || !path.isAbsolute(candidate)) {
    throw new TypeError("an absolute Codex home is required to protect login material");
  }
  return path.resolve(candidate);
}

function isWithin(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

function safeReadRoots(values, protectedHome, userHome = null) {
  const roots = [];
  const inferredUserHome = path.basename(protectedHome) === ".codex"
    ? path.dirname(protectedHome)
    : null;
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string" || !path.isAbsolute(value)) continue;
    const normalized = path.resolve(value);
    if (
      normalized === path.parse(normalized).root ||
      normalized === userHome ||
      normalized === inferredUserHome ||
      isWithin(protectedHome, normalized) ||
      roots.includes(normalized)
    ) {
      continue;
    }
    roots.push(normalized);
  }
  return roots.slice(0, 64);
}

function safeVaultPath(value, userHome = null) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new TypeError("an absolute Obsidian vault path is required");
  }
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  let resolvedUserHome = userHome && path.isAbsolute(userHome) ? path.resolve(userHome) : null;
  try {
    if (resolvedUserHome) resolvedUserHome = fs.realpathSync.native(resolvedUserHome);
  } catch {}
  if (
    resolved === path.parse(resolved).root ||
    resolved === resolvedUserHome ||
    (resolvedUserHome && isWithin(resolved, resolvedUserHome))
  ) {
    throw new TypeError("the Obsidian vault cannot contain a filesystem or user-home root");
  }
  if (resolvedUserHome) {
    const relative = path.relative(resolvedUserHome, resolved);
    const broadHomeRoots = new Set([
      ".codex",
      ".config",
      ".local",
      ".ssh",
      "AppData",
      "Applications",
      "Desktop",
      "Documents",
      "Downloads",
      "Library",
      "Movies",
      "Music",
      "Pictures",
      "Public",
    ]);
    if (relative && !relative.includes(path.sep) && broadHomeRoots.has(relative)) {
      throw new TypeError("the Obsidian vault must be a dedicated folder, not a broad home folder");
    }
  }
  return resolved;
}

function pathsOverlap(left, right) {
  const canonical = (value) => {
    let resolved = path.resolve(value);
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {}
    return resolved;
  };
  const resolvedLeft = canonical(left);
  const resolvedRight = canonical(right);
  return isWithin(resolvedLeft, resolvedRight) || isWithin(resolvedRight, resolvedLeft);
}

function assertRuntimePathsSeparated({ vaultPath, cacheDir, codexHome, userHome }) {
  const protectedPaths = [
    { label: "App userData", value: path.dirname(cacheDir) },
    { label: "Codex home", value: codexHome },
    { label: "SSH directory", value: userHome && path.join(userHome, ".ssh") },
  ];
  for (const item of protectedPaths) {
    if (item.value && pathsOverlap(vaultPath, path.resolve(item.value))) {
      throw new TypeError(`the Obsidian vault must not overlap ${item.label}`);
    }
  }
}

function permissionProfileConfig({
  codexHome,
  userHome,
  vaultPath,
  skillPath,
  pythonReadRoots,
  platform = process.platform,
}) {
  const protectedHome = resolveCodexHome({ CODEX_HOME: codexHome });
  const protectedVault = safeVaultPath(vaultPath, userHome);
  const skillDir = path.dirname(exactSkillPath(skillPath));
  if (isWithin(protectedHome, skillDir)) {
    throw new TypeError("the bundled skill must live outside Codex home");
  }
  const runtimeRoots = safeReadRoots(pythonReadRoots, protectedHome, userHome);
  if (!runtimeRoots.length) {
    throw new TypeError("absolute Python runtime read roots are required");
  }
  // Codex >= 0.164 refuses to start the elevated Windows sandbox unless
  // `:root` is readable; that backend never enforced read denials anyway, so
  // nothing is lost there. The explicit deny rules below still apply, and
  // 0.164 enforces them with deny ACLs — so `:tmpdir` must not be denied on
  // Windows, where TMP/TEMP below point at the writable app cache directory.
  const win = platform === "win32";
  const rules = [
    [":root", win ? "read" : "deny"],
    [":minimal", "read"],
    ...(win ? [] : [[":tmpdir", "deny"], [":slash_tmp", "deny"]]),
    [protectedHome, "deny"],
    ...(userHome ? [[path.join(userHome, ".ssh"), "deny"]] : []),
    // Notes and attachments belong in the vault, but Obsidian configuration
    // and community-plugin code must never be modified by an unattended job.
    [path.join(protectedVault, ".obsidian"), "deny"],
    [skillDir, "read"],
    ...runtimeRoots.map((root) => [root, "read"]),
  ];
  return (
    'permissions.paperreader={extends=":workspace",filesystem={' +
    rules.map(([target, access]) => `${tomlString(target)}=${tomlString(access)}`).join(",") +
    "},network={enabled=true}}"
  );
}

// Account switchers (e.g. Cockpit) select a relay by writing `model_provider`
// and its `[model_providers.<id>]` table into the user's config.toml, which
// --ignore-user-config otherwise drops: Codex then sends the relay key from
// auth.json to api.openai.com and gets 401. Forward only that provider's
// connection fields. A relay key kept in `experimental_bearer_token` (auth.json
// may then hold an unrelated OAuth login) never goes into argv: it reaches the
// Codex process through PROVIDER_KEY_ENV, named by the forwarded `env_key`.
// Codex prefers that key over auth.json, and inherit="core" plus the default
// *KEY* excludes keep it out of the model's shell commands.
const PROVIDER_KEY_ENV = "PAPERREADER_CODEX_PROVIDER_KEY";
const PROVIDER_FIELDS = new Set([
  "name",
  "base_url",
  "wire_api",
  "requires_openai_auth",
  "env_key",
  "supports_websockets",
  "request_max_retries",
  "stream_max_retries",
  "stream_idle_timeout_ms",
]);

function parseTomlScalar(raw) {
  const value = raw.replace(/\s+#.*$/, "").trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (/^'[^']*'$/.test(value)) return value.slice(1, -1);
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+$/.test(value)) return Number(value);
  return undefined;
}

function readUserCodexProvider(codexHome, fsImpl = fs) {
  let text;
  try {
    text = fsImpl.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return null;
  }
  let id = null;
  let table = null;
  let bearerToken = null;
  let section = "";
  for (const line of text.split(/\r?\n/)) {
    const header = /^\s*\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/.exec(line);
    if (header) {
      section = header[1].replace(/["']/g, "");
      continue;
    }
    const kv = /^\s*([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    if (!section && kv[1] === "model_provider") id = parseTomlScalar(kv[2]);
    else if (id && section === `model_providers.${id}`) {
      const value = parseTomlScalar(kv[2]);
      if (value === undefined) continue;
      if (PROVIDER_FIELDS.has(kv[1])) (table = table || {})[kv[1]] = value;
      else if (kv[1] === "experimental_bearer_token" && typeof value === "string" && value) {
        bearerToken = value;
      }
    }
  }
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id) || id === "openai") return null;
  if (table && table.base_url !== undefined && !/^https?:\/\//i.test(String(table.base_url))) {
    return null;
  }
  // TOML puts top-level keys before every table, so one pass sees the id
  // first. Built-in providers (oss, ollama, ...) have no table: id only.
  return { id, table, bearerToken };
}

// Top-level choices of the user's Codex that PaperReader follows although it
// ignores the rest of config.toml: the default model and reasoning effort
// (what "auto" means) and `openai_base_url`, which points the built-in OpenAI
// provider at a gateway such as magpie (http://127.0.0.1:3425/backend-api/codex).
function readUserCodexDefaults(codexHome, fsImpl = fs) {
  const defaults = { model: "", reasoningEffort: "", openaiBaseUrl: "" };
  let text;
  try {
    text = fsImpl.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  } catch {
    return defaults;
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break;
    const kv = /^\s*([A-Za-z0-9_]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const value = parseTomlScalar(kv[2]);
    if (typeof value !== "string" || !value.trim()) continue;
    if (kv[1] === "model") defaults.model = value.trim();
    else if (kv[1] === "model_reasoning_effort") defaults.reasoningEffort = value.trim();
    else if (kv[1] === "openai_base_url") {
      try {
        const url = new URL(value.trim());
        if (url.protocol === "http:" || url.protocol === "https:") defaults.openaiBaseUrl = value.trim();
      } catch {}
    }
  }
  return defaults;
}

// Which upstream a Codex job would talk to: a relay selected in config.toml,
// a gateway named by `openai_base_url`, or the official backend with whatever
// `codex login` stored. Only the login *mode* is read from auth.json, never
// its tokens.
function describeCodexUpstream(codexHome) {
  let provider = null;
  try {
    provider = readUserCodexProvider(codexHome);
  } catch {}
  let authMode = "";
  try {
    const auth = JSON.parse(fs.readFileSync(path.join(codexHome, "auth.json"), "utf8"));
    if (auth && typeof auth.auth_mode === "string") authMode = auth.auth_mode;
  } catch {}
  if (provider) {
    return {
      kind: "relay",
      id: provider.id,
      name: (provider.table && provider.table.name) || provider.id,
      baseUrl: (provider.table && provider.table.base_url) || "",
      authMode,
    };
  }
  const gateway = readUserCodexDefaults(codexHome).openaiBaseUrl;
  if (gateway) {
    return { kind: "gateway", id: "openai", name: `网关 ${new URL(gateway).host}`, baseUrl: gateway, authMode };
  }
  return {
    kind: "official",
    id: "openai",
    name: authMode === "chatgpt" ? "OpenAI（ChatGPT 账号登录）" : authMode ? "OpenAI（API key）" : "OpenAI",
    baseUrl: "",
    authMode,
  };
}

// Codex gives up on a 429/5xx after a few seconds of backoff, which a relay's
// momentary saturation easily outlasts; a relay run gets more patience unless
// the user's own table says otherwise. (Built-in providers cannot be tuned.)
const RELAY_RETRY_DEFAULTS = Object.freeze({ request_max_retries: 8, stream_max_retries: 8 });

function providerArgs(provider) {
  if (!provider) return [];
  const args = ["--config", `model_provider=${tomlString(provider.id)}`];
  let table = provider.bearerToken
    ? { ...(provider.table || {}), env_key: PROVIDER_KEY_ENV }
    : provider.table;
  if (table) {
    table = { ...table };
    for (const [key, value] of Object.entries(RELAY_RETRY_DEFAULTS)) {
      if (table[key] === undefined) table[key] = value;
    }
  }
  if (table) {
    const fields = Object.entries(table).map(([key, value]) =>
      `${key}=${typeof value === "string" ? tomlString(value) : String(value)}`
    );
    args.push("--config", `model_providers.${provider.id}={${fields.join(",")}}`);
  }
  return args;
}

function safePythonExecutable(value, runtimeRoots) {
  if (typeof value !== "string" || !path.isAbsolute(value)) {
    throw new TypeError("an absolute probed Python executable is required");
  }
  const executable = path.resolve(value);
  if (!runtimeRoots.some((root) => isWithin(root, executable))) {
    throw new TypeError("the Python executable must be inside a probed read root");
  }
  return executable;
}

function buildArgv({
  vaultPath,
  cacheDir,
  url,
  query,
  skillPath,
  model,
  reasoningEffort,
  codexHome,
  userHome,
  pythonPath,
  pythonReadRoots,
  provider = null,
  openaiBaseUrl = "",
  platform = process.platform,
}) {
  const ownedCacheDir = normalizeAppCacheDir(cacheDir);
  if (!ownedCacheDir) throw new TypeError("a valid app-owned paper-cache directory is required");
  const protectedCodexHome = resolveCodexHome(
    codexHome ? { CODEX_HOME: codexHome } : process.env
  );
  const protectedUserHome = userHome
    ? resolveUserHome({ HOME: userHome })
    : resolveUserHome(process.env);
  const protectedVault = safeVaultPath(vaultPath, protectedUserHome);
  assertRuntimePathsSeparated({
    vaultPath: protectedVault,
    cacheDir: ownedCacheDir,
    codexHome: protectedCodexHome,
    userHome: protectedUserHome,
  });
  const protectedPythonRoots = safeReadRoots(
    pythonReadRoots,
    protectedCodexHome,
    protectedUserHome
  );
  const protectedPython = safePythonExecutable(pythonPath, protectedPythonRoots);
  const argv = [
    "--search",
    "--ask-for-approval",
    "never",
    "exec",
    "--json",
    "--ephemeral",
    "--strict-config",
    // Keep the user's Codex authentication, but do not load arbitrary user
    // MCP/plugin/hook configuration or exec-policy rules into an unattended
    // PaperReader job.
    "--ignore-user-config",
    "--ignore-rules",
    "--config",
    `projects.${tomlString(protectedVault)}.trust_level="untrusted"`,
    // The CLI otherwise discovers global and vault-local AGENTS.md files even
    // when config.toml is ignored. The bundled skill is the only instruction
    // file this unattended job should receive.
    "--config",
    "project_doc_max_bytes=0",
    "--config",
    "project_doc_fallback_filenames=[]",
    "--disable",
    "plugins",
    "--disable",
    "apps",
    "--disable",
    "hooks",
    "--disable",
    "skill_search",
    "--disable",
    "shell_snapshot",
    "--skip-git-repo-check",
    ...providerArgs(provider),
    // A relay replaces the built-in provider; only without one does the
    // user's gateway URL for it matter.
    ...(openaiBaseUrl && !provider ? ["--config", `openai_base_url=${tomlString(openaiBaseUrl)}`] : []),
    "--config",
    'default_permissions="paperreader"',
    "--config",
    permissionProfileConfig({
      codexHome: protectedCodexHome,
      userHome: protectedUserHome,
      vaultPath: protectedVault,
      skillPath,
      pythonReadRoots: protectedPythonRoots,
      platform,
    }),
    // On Windows only the elevated sandbox backend can apply this profile (the
    // user config that normally selects it is ignored above). Without it, every
    // non-read-only command is declined under --ask-for-approval never and the
    // job exits 0 without writing a note.
    ...(platform === "win32" ? ["--config", 'windows.sandbox="elevated"'] : []),
    "--config",
    'shell_environment_policy.inherit="core"',
    "--config",
    "shell_environment_policy.ignore_default_excludes=false",
    "--config",
    "allow_login_shell=false",
    "--config",
    `shell_environment_policy.set.PAPERREADER_CACHE_DIR=${tomlString(ownedCacheDir)}`,
    "--config",
    `shell_environment_policy.set.PAPERREADER_PYTHON=${tomlString(protectedPython)}`,
    "--config",
    `shell_environment_policy.set.TMPDIR=${tomlString(ownedCacheDir)}`,
    "--config",
    `shell_environment_policy.set.TMP=${tomlString(ownedCacheDir)}`,
    "--config",
    `shell_environment_policy.set.TEMP=${tomlString(ownedCacheDir)}`,
    "--config",
    'shell_environment_policy.set.PYTHONDONTWRITEBYTECODE="1"',
    "--add-dir",
    ownedCacheDir,
    "--color",
    "never",
    "-C",
    protectedVault,
  ];
  if (model) argv.push("--model", model);
  if (reasoningEffort) {
    argv.push("--config", `model_reasoning_effort=${tomlString(reasoningEffort)}`);
  }
  argv.push(buildPrompt({ url, query, skillPath }));
  return argv;
}

function spawnEnvironment(codexPath, cacheDir, baseEnv = process.env, provider = null) {
  const ownedCacheDir = normalizeAppCacheDir(cacheDir);
  if (!ownedCacheDir) throw new TypeError("a valid app-owned paper-cache directory is required");
  const env = { ...baseEnv, PAPERREADER_CACHE_DIR: ownedCacheDir };
  // Authentication must come from `codex login`, not ambient secrets that the
  // model's shell subprocesses could inherit. CODEX_HOME is intentionally kept
  // so the CLI can find the credentials managed by `codex login`.
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  delete env.CODEX_ACCESS_TOKEN;
  // Only the selected relay's own key (see readUserCodexProvider) may fill it.
  delete env[PROVIDER_KEY_ENV];
  if (provider && provider.bearerToken) env[PROVIDER_KEY_ENV] = provider.bearerToken;
  if (process.platform !== "win32") env.PATH = enrichedPath(codexPath, env.PATH);
  return env;
}

function spawnOptions(vaultPath, env) {
  return {
    cwd: vaultPath,
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  };
}

function spawnRead({
  codexPath,
  vaultPath,
  cacheDir,
  skillPath,
  url,
  query,
  model,
  reasoningEffort,
  pythonPath,
  pythonReadRoots,
}) {
  const codexHome = resolveCodexHome(process.env);
  const userHome = resolveUserHome(process.env);
  const provider = readUserCodexProvider(codexHome);
  const argv = buildArgv({
    vaultPath,
    cacheDir,
    skillPath,
    url,
    query,
    model,
    reasoningEffort,
    codexHome,
    userHome,
    pythonPath,
    pythonReadRoots,
    provider,
    openaiBaseUrl: readUserCodexDefaults(codexHome).openaiBaseUrl,
  });
  const env = spawnEnvironment(codexPath, cacheDir, process.env, provider);
  const child = spawn(codexPath, argv, spawnOptions(vaultPath, env));
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  return child;
}

module.exports = {
  resolveCodexPath,
  listCodexInstalls,
  codexInstallCandidates,
  compareCodexVersions,
  buildPrompt,
  buildArgv,
  resolveUserHome,
  resolveCodexHome,
  safeReadRoots,
  safePythonExecutable,
  safeVaultPath,
  pathsOverlap,
  assertRuntimePathsSeparated,
  permissionProfileConfig,
  readUserCodexProvider,
  readUserCodexDefaults,
  describeCodexUpstream,
  spawnEnvironment,
  spawnOptions,
  spawnRead,
};
