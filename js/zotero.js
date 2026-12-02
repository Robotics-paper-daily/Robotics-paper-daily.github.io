// Minimal Zotero Web API v3 client for the PaperReader desktop App.
// Covers credential checks, collection get/create, preprint and linked-file
// metadata, reconciliation, and deletion. Personal user libraries only.
// PDF bytes are committed to the configured OneDrive-backed linked attachment
// directory by the Electron main process before this client creates metadata.
//
// Behaviour under load (many Adds and translation copies at once):
// - Every request goes through one scheduler per client: at most
//   MAX_CONCURRENT_REQUESTS in flight, writes first, and a client-wide pause
//   whenever Zotero asks for one (Backoff on any response, Retry-After on
//   429/503).
// - Reads retry 429/5xx, network failures and timeouts with jittered
//   exponential backoff. Writes keep their write-token rules (see _post).
// - The whole-library inventory is an incremental index: one full load, then
//   `?since=` deltas plus `/deleted?since=`. The client applies its own writes
//   to the index, so they never force a rescan, and a library that changes
//   while pages are being read is simply fetched again in the next round.
//
// Docs: https://www.zotero.org/support/dev/web_api/v3/start

(function (global) {
  const API = "https://api.zotero.org";
  const REQUEST_TIMEOUT_MS = 60 * 1000;
  // Zotero answers overload/maintenance with 429/503 (+ Retry-After), sometimes
  // with a bare 5xx, and a single object inside a 200 multi-object write can
  // fail with code 500 "An error occurred". All are transient, so reads and
  // writes back off and retry a few times instead of failing the whole save.
  const TRANSIENT_HTTP_STATUS = new Set([429, 500, 502, 503, 504]);
  // A whole write may also meet 409 "library locked" while another client
  // writes. Nothing was committed, so the same request is simply retried.
  const WRITE_RETRY_STATUS = new Set([409, ...TRANSIENT_HTTP_STATUS]);
  const RETRY_DELAYS_MS = [1000, 2000, 4000];
  const MAX_CONCURRENT_REQUESTS = 3;
  const READ_ATTEMPTS = 5;
  const READ_RETRY_BASE_MS = 1000;
  // No single wait (Retry-After, Backoff, retry delay) is longer than this.
  const MAX_WAIT_MS = 60 * 1000;
  const PAGE_LIMIT = 100;
  // `itemKey=` / `collectionKey=` accept up to 50 keys; `limit` must say so
  // too, because the default page size is 25.
  const KEY_BATCH_LIMIT = 50;
  // A collection name is not provenance: users may already have their own
  // `Daily Paper` tree. Only items carrying this marker may be repaired or
  // removed by PaperReader. Unmarked matches remain visible as library
  // presence, but are always treated as user-owned/read-only.
  const PAPERREADER_MANAGED_TAG = "paperreader-managed-v1";
  // Marks the second linked-file attachment of a managed item: the App's local
  // Chinese translation PDF. Only an attachment carrying this tag (plus the
  // `.zh` path shape the Saver checks) may ever be replaced by PaperReader.
  const PAPERREADER_TRANSLATION_TAG = "paperreader-translation-v1";
  // `/items/top` can also contain standalone files and notes. They are not
  // bibliographic parent items and must not make a paper look bound merely
  // because a filename/note happens to contain an arXiv ID.
  const NON_BIBLIOGRAPHIC_TYPES = new Set(["attachment", "note", "annotation"]);

  function noop() {}

  function unref(handle) {
    if (handle && typeof handle.unref === "function") handle.unref();
    return handle;
  }

  /**
   * At most `maxConcurrent` requests in flight; writes jump the read queue
   * (they are serialised anyway, so at most one waits). While Zotero asked
   * for a pause, nothing new is sent. A job holds its slot until its body has
   * been read. Without a timer (test sandboxes) a pause cannot be waited out
   * and is ignored.
   */
  class RequestScheduler {
    constructor(maxConcurrent, timers) {
      this.maxConcurrent = maxConcurrent;
      this.timers = timers;
      this.active = 0;
      this.writes = [];
      this.reads = [];
      this.pausedUntil = 0;
      this._wakeTimer = null;
    }

    run(task, priority) {
      return new Promise((resolve, reject) => {
        (priority ? this.writes : this.reads).push({ task, resolve, reject });
        this._pump();
      });
    }

    pause(ms) {
      if (!(ms > 0)) return;
      const until = this.timers.now() + ms;
      if (until > this.pausedUntil) this.pausedUntil = until;
    }

    _pump() {
      while (this.active < this.maxConcurrent && (this.writes.length || this.reads.length)) {
        const wait = this.pausedUntil - this.timers.now();
        if (wait > 0 && typeof this.timers.setTimeout === "function") {
          // pausedUntil only grows, so an existing wake-up is never too late.
          if (!this._wakeTimer) {
            this._wakeTimer = unref(
              this.timers.setTimeout(() => {
                this._wakeTimer = null;
                this._pump();
              }, wait)
            );
          }
          return;
        }
        const job = this.writes.length ? this.writes.shift() : this.reads.shift();
        this.active += 1;
        let result;
        try {
          result = Promise.resolve(job.task());
        } catch (error) {
          result = Promise.reject(error);
        }
        result
          .then(job.resolve, job.reject)
          .then(() => {
            this.active -= 1;
            this._pump();
          });
      }
    }
  }

  /**
   * Incremental index of the library's top-level items and its collections.
   * It keeps only what the inventory needs (type, arXiv id, provenance tag,
   * collection membership) and derives `{ baseId: { libraryKeys, managedKeys } }`
   * on demand. Each local write gets a stamp: data read by a round that was
   * dispatched before that write can never override it.
   */
  class LibraryIndex {
    constructor() {
      this.items = new Map();
      this.collections = new Map();
      this.version = null;
      this.loaded = false;
      this.syncedAt = 0;
      this.clock = 0;
      this.stamps = new Map();
      this.derived = new Map();
    }

    touch(kind, key) {
      this.clock += 1;
      this.stamps.set(`${kind}:${key}`, this.clock);
      this.derived.clear();
    }

    newerThan(kind, key, stamp) {
      const local = this.stamps.get(`${kind}:${key}`);
      return local != null && local > stamp;
    }

    putLocalItem(object) {
      const record = itemRecord(object);
      if (!record) return;
      this.touch("item", record.key);
      if (record.trashed || record.child) this.items.delete(record.key);
      else this.items.set(record.key, record);
    }

    putLocalCollection(object) {
      const record = collectionRecord(object);
      if (!record) return;
      this.touch("collection", record.key);
      if (record.trashed) this.collections.delete(record.key);
      else this.collections.set(record.key, record);
    }

    dropLocal(kind, key) {
      if (!key) return;
      this.touch(kind, key);
      (kind === "item" ? this.items : this.collections).delete(key);
    }

    findCollection(name, parentKey) {
      for (const record of this.collections.values()) {
        if (record.name === name && (record.parent || null) === (parentKey || null)) {
          return record.key;
        }
      }
      return null;
    }

    _build(rootName) {
      let built = this.derived.get(rootName);
      if (built) return built;
      const childrenOf = new Map();
      const roots = [];
      for (const record of this.collections.values()) {
        if (record.parent) {
          if (!childrenOf.has(record.parent)) childrenOf.set(record.parent, []);
          childrenOf.get(record.parent).push(record.key);
        } else if (record.name === rootName) {
          roots.push(record.key);
        }
      }
      const tree = new Set();
      const stack = roots.slice();
      while (stack.length) {
        const key = stack.pop();
        if (tree.has(key)) continue;
        tree.add(key);
        for (const child of childrenOf.get(key) || []) stack.push(child);
      }
      const inventory = {};
      for (const record of this.items.values()) {
        if (!record.baseId) continue;
        const entry =
          inventory[record.baseId] ||
          (inventory[record.baseId] = { libraryKeys: [], managedKeys: [] });
        entry.libraryKeys.push(record.key);
        if (record.managed && record.collections.some((key) => tree.has(key))) {
          entry.managedKeys.push(record.key);
        }
      }
      built = { tree, inventory };
      this.derived.set(rootName, built);
      return built;
    }

    managedTree(rootName) {
      return this._build(rootName).tree;
    }

    inventory(rootName) {
      const source = this._build(rootName).inventory;
      const copy = {};
      for (const [baseId, entry] of Object.entries(source)) {
        copy[baseId] = {
          libraryKeys: entry.libraryKeys.slice(),
          managedKeys: entry.managedKeys.slice(),
        };
      }
      return copy;
    }
  }

  class ZoteroClient {
    /**
     * @param {string} apiKey
     * @param {string} userId
     * @param {object} [options] tuning for tests and diagnostics:
     *   maxConcurrent, requestTimeoutMs, readAttempts, retryBaseMs, maxWaitMs,
     *   random, setTimeout, clearTimeout, now.
     */
    constructor(apiKey, userId, options = {}) {
      const opts = options && typeof options === "object" ? options : {};
      this.apiKey = apiKey;
      this.userId = userId;
      this._collectionCreates = new Map();
      this._writeQueue = Promise.resolve();
      this.retryDelaysMs = RETRY_DELAYS_MS;
      this.lastLibraryInventoryVersion = null;
      this.requestTimeoutMs = positiveInteger(opts.requestTimeoutMs, REQUEST_TIMEOUT_MS);
      this.readAttempts = positiveInteger(opts.readAttempts, READ_ATTEMPTS);
      this.retryBaseMs = nonNegativeNumber(opts.retryBaseMs, READ_RETRY_BASE_MS);
      this.maxWaitMs = positiveInteger(opts.maxWaitMs, MAX_WAIT_MS);
      this._random = typeof opts.random === "function" ? opts.random : Math.random;
      this._timers = {
        setTimeout:
          typeof opts.setTimeout === "function"
            ? opts.setTimeout
            : typeof global.setTimeout === "function"
              ? global.setTimeout.bind(global)
              : null,
        now: typeof opts.now === "function" ? opts.now : () => Date.now(),
      };
      this._scheduler = new RequestScheduler(
        positiveInteger(opts.maxConcurrent, MAX_CONCURRENT_REQUESTS),
        this._timers
      );
      this._index = new LibraryIndex();
      this._round = null;
      this._nextRound = null;
      // Counters for diagnostics and tests; never contain secrets.
      this.stats = {
        requests: 0,
        retries: 0,
        pauses: 0,
        fullLoads: 0,
        deltaRounds: 0,
        unchangedRounds: 0,
      };
      // Optional observer: ({ type: "retry" | "pause" | "sync", ... }) => void.
      this.onEvent = null;
      this._headers = {
        "Zotero-API-Key": apiKey,
        "Zotero-API-Version": "3",
        "Content-Type": "application/json",
      };
    }

    _emit(event) {
      if (typeof this.onEvent !== "function") return;
      try {
        this.onEvent(event);
      } catch {}
    }

    _sleep(ms) {
      if (!(ms > 0) || typeof this._timers.setTimeout !== "function") return Promise.resolve();
      return new Promise((resolve) => unref(this._timers.setTimeout(resolve, ms)));
    }

    /** Equal-jitter exponential delay for retry number `attempt` (1-based). */
    _retryDelay(attempt) {
      const exponential = this.retryBaseMs * Math.pow(2, Math.max(0, attempt - 1));
      const capped = Math.min(exponential, this.maxWaitMs);
      return Math.round(capped / 2 + (capped / 2) * this._random());
    }

    /** Honour Backoff (any response) and Retry-After (429/503) client-wide. */
    _observe(res) {
      const headers = res && res.headers;
      if (!headers || typeof headers.get !== "function") return;
      const backoff = retryAfterMs(headers.get("Backoff"), this.maxWaitMs);
      if (backoff > 0) {
        this.stats.pauses += 1;
        this._scheduler.pause(backoff);
        this._emit({ type: "pause", cause: "Backoff", ms: backoff });
      }
      if (res.status === 429 || res.status === 503) {
        const retryAfter = retryAfterMs(headers.get("Retry-After"), this.maxWaitMs);
        if (retryAfter > 0) {
          this.stats.pauses += 1;
          this._scheduler.pause(retryAfter);
          this._emit({ type: "pause", cause: "Retry-After", ms: retryAfter });
        }
      }
    }

    /**
     * One attempt through the scheduler. The slot is held until the body has
     * been read, so the concurrency cap also covers large pages.
     */
    _send(path, opts, hooks) {
      const method = String(opts.method || "GET").toUpperCase();
      return this._scheduler.run(async () => {
        if (hooks && typeof hooks.onDispatch === "function") hooks.onDispatch();
        this.stats.requests += 1;
        const requestOptions = { ...opts };
        if (
          !requestOptions.signal &&
          global.AbortSignal &&
          typeof global.AbortSignal.timeout === "function"
        ) {
          requestOptions.signal = global.AbortSignal.timeout(this.requestTimeoutMs);
        }
        const res = await fetch(`${API}${path}`, {
          ...requestOptions,
          headers: { ...this._headers, ...(opts.headers || {}) },
        });
        let text = "";
        if (res && typeof res.text === "function") {
          try {
            text = String(await res.text());
          } catch (error) {
            // A broken successful body is a failed attempt; an error response
            // keeps its status even when its body cannot be read.
            if (res.ok) throw error;
          }
        }
        this._observe(res);
        return bufferedResponse(res, text);
      }, method !== "GET");
    }

    /**
     * Send one request. GETs are retried on 429/5xx, network failures and
     * timeouts (READ_ATTEMPTS in total, Retry-After honoured, otherwise
     * jittered exponential backoff). Writes are sent once: their callers own
     * retries because only they know how to reconcile an uncertain write.
     */
    async _req(path, opts = {}, hooks = null) {
      const method = String(opts.method || "GET").toUpperCase();
      const attempts = method === "GET" ? this.readAttempts : 1;
      for (let attempt = 1; ; attempt += 1) {
        let res;
        try {
          res = await this._send(path, opts, hooks);
        } catch (error) {
          if (attempt >= attempts || (opts.signal && opts.signal.aborted)) throw error;
          const wait = this._retryDelay(attempt);
          this.stats.retries += 1;
          this._emit({ type: "retry", method, endpoint: endpointOf(path), status: null, attempt, waitMs: wait });
          await this._sleep(wait);
          continue;
        }
        if (res.ok) return res;
        const text = await res.text();
        const error = new Error(
          `Zotero ${opts.method || "GET"} ${path} → ${res.status}: ${text.slice(0, 200)}`
        );
        // Let callers distinguish a real HTTP response from a fetch-level
        // network failure. In particular, a 412 must not be retried as a new
        // create request.
        error.zoteroHttpStatus = res.status;
        error.retryAfterMs = retryAfterMs(res.headers.get("Retry-After"), this.maxWaitMs);
        if (attempt >= attempts || !TRANSIENT_HTTP_STATUS.has(res.status)) throw error;
        const wait = error.retryAfterMs != null ? error.retryAfterMs : this._retryDelay(attempt);
        this.stats.retries += 1;
        this._emit({ type: "retry", method, endpoint: endpointOf(path), status: res.status, attempt, waitMs: wait });
        await this._sleep(wait);
      }
    }

    /**
     * Run library writes one at a time. Concurrent saves otherwise race
     * parent/attachment writes into the same library, which is when Zotero
     * intermittently fails an object with code 500. Reads stay parallel.
     */
    _exclusiveWrite(task) {
      const run = this._writeQueue.then(task, task);
      this._writeQueue = run.then(
        () => {},
        () => {}
      );
      return run;
    }

    /**
     * POST one logical Zotero write. Zotero uses Zotero-Write-Token to make
     * retried creates idempotent, so the token is generated once and reused
     * for every retry of this request: after a fetch-level failure, and after
     * a transient 409/429/5xx (Retry-After honoured). If an earlier attempt was
     * in fact committed, the retry gets 412, which callers already reconcile by
     * re-reading. Other HTTP failures (400, 403, 412, ...) are not retried.
     */
    async _post(path, body) {
      const opts = {
        method: "POST",
        headers: { "Zotero-Write-Token": randomWriteToken() },
        body: JSON.stringify(body),
      };
      return this._exclusiveWrite(async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await this._req(path, opts);
          } catch (error) {
            const status = error && error.zoteroHttpStatus;
            const retryable = status == null || WRITE_RETRY_STATUS.has(status);
            if (!retryable || attempt >= this.retryDelaysMs.length) throw error;
            const wait = error.retryAfterMs != null ? error.retryAfterMs : this.retryDelaysMs[attempt];
            this.stats.retries += 1;
            this._emit({ type: "retry", method: "POST", endpoint: endpointOf(path), status: status == null ? null : status, attempt: attempt + 1, waitMs: wait });
            await this._sleep(wait);
          }
        }
      });
    }

    /**
     * Create one object and return its success entry ({ key, version, data }).
     * A per-object code 5xx (or a 409 library lock) means that object was not
     * written, so it is retried with backoff as a fresh request (new write
     * token: the 200 response stored the old one). Validation failures such as
     * 400 are returned immediately.
     */
    async _createOneObject(path, object, label) {
      for (let attempt = 0; ; attempt += 1) {
        const res = await this._post(path, [object]);
        const data = await res.json();
        const failed = data && data.failed && Object.values(data.failed)[0];
        if (!failed) {
          const success = data && data.successful && data.successful["0"];
          const key = success && ((success.data && success.data.key) || success.key);
          if (!key) throw new Error(`${label}: no success entry returned`);
          return { key, version: success.version, data: success.data || {} };
        }
        const code = Number(failed.code);
        if ((code >= 500 || code === 409) && attempt < this.retryDelaysMs.length) {
          await this._sleep(this.retryDelaysMs[attempt]);
          continue;
        }
        const error = new Error(
          `${label} failed: ${failed.message || JSON.stringify(failed)}` +
            (attempt ? `（Zotero 服务器暂时出错，已自动重试 ${attempt} 次，请稍后再试）` : "")
        );
        error.zoteroObjectCode = code;
        throw error;
      }
    }

    async _createOne(path, object, label) {
      return (await this._createOneObject(path, object, label)).key;
    }

    /** Smoke-test the credentials. Throws on failure. */
    async verify() {
      await this._req(`/users/${this.userId}/items/top?limit=1`);
    }

    /** Return the monotonic personal-library version used for cache revalidation. */
    async getLibraryVersion() {
      const res = await this._req(
        `/users/${this.userId}/items/top?limit=1&format=versions`
      );
      return libraryVersionOf(res);
    }

    /**
     * Find the first collection named `name`. If `parentKey` is null, looks
     * among top-level collections; otherwise among children of `parentKey`.
     */
    async findCollection(name, parentKey) {
      const path = parentKey
        ? `/users/${this.userId}/collections/${parentKey}/collections`
        : `/users/${this.userId}/collections/top`;
      const list = await this._getAllPaged(path);
      const hit = list.find((c) => c.data && c.data.name === name);
      return hit ? hit.data.key : null;
    }

    async createCollection(name, parentKey) {
      const body = [{ name, parentCollection: parentKey || false }];
      const res = await this._post(`/users/${this.userId}/collections`, body);
      const data = await res.json();
      const success = data && data.successful && data.successful["0"];
      const key = success && ((success.data && success.data.key) || success.key);
      if (!key) {
        throw new Error(
          `create collection: no success entry. failed=${JSON.stringify((data && data.failed) || {})}`
        );
      }
      this._index.putLocalCollection({
        key,
        version: success.version,
        data: { name, parentCollection: parentKey || false, ...(success.data || {}), key },
      });
      return key;
    }

    getOrCreateCollection(name, parentKey = null) {
      const lockKey = `${parentKey || "__root__"}\u0000${name}`;
      const current = this._collectionCreates.get(lockKey);
      if (current) return current;
      const operation = (async () => {
        // A synced index already knows every collection; the network lookup
        // remains the fallback before anything is created.
        const known = this._index.loaded ? this._index.findCollection(name, parentKey) : null;
        if (known) return known;
        const existing = await this.findCollection(name, parentKey);
        if (existing) return existing;
        try {
          return await this.createCollection(name, parentKey);
        } catch (error) {
          // If the create response was lost, the idempotent retry can correctly
          // return 412 even though the collection now exists. Re-read before
          // surfacing the error so callers don't create a duplicate on retry.
          const committed = await this.findCollection(name, parentKey);
          if (committed) return committed;
          throw error;
        }
      })().finally(() => {
        if (this._collectionCreates.get(lockKey) === operation) {
          this._collectionCreates.delete(lockKey);
        }
      });
      this._collectionCreates.set(lockKey, operation);
      return operation;
    }

    /**
     * Create a Zotero "preprint" item from arxiv metadata.
     * @param {{title, summary, url, authors, keywords?}} paper
     * @param {string} collectionKey  parent collection
     * @returns {Promise<string>}  the new item key
     */
    async createPreprintItem(paper, collectionKey) {
      const arxivId = extractArxivId(paper.url);
      const cleanArxivId = arxivId ? arxivId.replace(/v\d+$/i, "") : "";
      const item = {
        itemType: "preprint",
        title: paper.title || "",
        abstractNote: paper.summary || "",
        creators: (paper.authors || []).map((name) => ({
          creatorType: "author",
          name: String(name),
        })),
        url: paper.url || "",
        repository: "arXiv",
        archiveID: arxivId || "",
        libraryCatalog: "arXiv.org",
        DOI: cleanArxivId ? `10.48550/arXiv.${cleanArxivId}` : "",
        collections: collectionKey ? [collectionKey] : [],
        tags: [
          ...(paper.keywords || [])
            .map((t) => String(t).trim())
            .filter(Boolean)
            .filter((tag) => tag !== PAPERREADER_MANAGED_TAG)
            .map((tag) => ({ tag })),
          { tag: PAPERREADER_MANAGED_TAG },
        ],
      };

      try {
        const created = await this._createOneObject(
          `/users/${this.userId}/items`,
          item,
          "create item"
        );
        this._index.putLocalItem({
          key: created.key,
          version: created.version,
          data: { ...item, ...created.data, key: created.key },
        });
        return created.key;
      } catch (error) {
        const committed = await this.findPreprintItem(paper, collectionKey).catch(() => null);
        if (committed) {
          this._index.putLocalItem(committed);
          return committed.key || committed.data.key;
        }
        throw error;
      }
    }

    async findPreprintItem(paper, collectionKey) {
      const target = baseArxivId(extractArxivId(paper && paper.url));
      if (!target) return null;
      const path = collectionKey
        ? `/users/${this.userId}/collections/${collectionKey}/items`
        : `/users/${this.userId}/items`;
      const items = await this._getAllPaged(path, { itemType: "preprint" });
      return (
        items.find((candidate) => {
          const data = candidate.data || {};
          return (
            baseArxivId(itemArxivId(data)) === target &&
            hasPaperReaderManagedTag(data)
          );
        }) || null
      );
    }

    /**
     * Create a linked-file child attachment. The path is interpreted by
     * Zotero (for example, "attachments:paper.pdf" when a linked attachment
     * base directory is configured); this request never uploads file bytes.
     *
     * Deliberately omit url/filename/md5/mtime: those fields describe linked
     * URLs or Zotero-managed storage files, not linked files. Tags are sent
     * only when the caller passes a non-empty list (the translation copy).
     *
     * @param {string} parentKey
     * @param {{path: string, title?: string, contentType?: string, tags?: string[]}} fileMeta
     * @returns {Promise<string>} attachment item key
     */
    async createLinkedFileAttachment(parentKey, fileMeta) {
      if (!fileMeta || !fileMeta.path) {
        throw new Error("create linked-file attachment: path is required");
      }
      const item = {
        itemType: "attachment",
        parentItem: parentKey,
        linkMode: "linked_file",
        title: fileMeta.title || "Full Text PDF",
        path: fileMeta.path,
        contentType: fileMeta.contentType || "application/pdf",
      };
      if (Array.isArray(fileMeta.tags) && fileMeta.tags.length) {
        item.tags = fileMeta.tags.map((t) => ({ tag: String(t) }));
      }
      return this._createOne(
        `/users/${this.userId}/items`,
        item,
        "create linked-file attachment"
      );
    }

    /**
     * Whether an item has any child item at all. For an attachment that means
     * annotations (or notes) the user made on it, so the caller must keep it.
     * Read-only: one GET of at most one child. An unexpected body throws
     * instead of answering "no children", so doubt never permits a delete.
     */
    async hasChildItems(itemKey) {
      if (typeof itemKey !== "string" || !/^[A-Z0-9]{8}$/i.test(itemKey)) {
        throw new Error("check child items: invalid Zotero item key");
      }
      const res = await this._req(`/users/${this.userId}/items/${itemKey}/children?limit=1`);
      const body = await res.json();
      if (!Array.isArray(body)) throw new Error("check child items: unexpected Zotero response");
      return body.length > 0;
    }

    /** Return all child attachment items, preserving the Web API envelope. */
    async listChildAttachments(parentKey) {
      const items = await this._getAllPaged(
        `/users/${this.userId}/items/${parentKey}/children`,
        { itemType: "attachment" }
      );
      // Keep this defensive filter for mocked/older endpoints that may ignore
      // itemType. Callers always receive attachment items only.
      return items.filter((item) => item && item.data && item.data.itemType === "attachment");
    }

    /**
     * Find the first linked-file child. If path is provided it must match
     * data.path exactly. Returns the original Web API item object or null.
     */
    async findLinkedFileAttachment(parentKey, path = null) {
      const items = await this.listChildAttachments(parentKey);
      return (
        items.find((item) => {
          const data = item.data || {};
          return (
            data.linkMode === "linked_file" &&
            (path == null || data.path === path)
          );
        }) || null
      );
    }

    /** Current version of one item, or null when it no longer exists. */
    async _itemVersion(itemKey) {
      let res;
      try {
        res = await this._req(`/users/${this.userId}/items/${itemKey}`);
      } catch (error) {
        if (error && error.zoteroHttpStatus === 404) return null;
        throw error;
      }
      const body = await res.json();
      const version = firstSafeInteger(
        body && body.version,
        body && body.data && body.data.version,
        libraryVersionOf(res)
      );
      return version == null ? undefined : version;
    }

    /**
     * Delete one item, version-checked. An uncertain attempt (network failure,
     * timeout, 409/429/5xx) is never retried blindly: a fresh read decides.
     * Gone means done; the same version means nothing was committed, so the
     * DELETE is sent again; any other version means someone changed the item,
     * which stops here. A 412 or 404 is likewise only accepted once a read
     * proves the item is gone.
     */
    async deleteItem(itemKey) {
      const path = `/users/${this.userId}/items/${itemKey}`;
      // DELETE requires If-Unmodified-Since-Version, so fetch current version first.
      const version = await this._itemVersion(itemKey);
      if (version === null) {
        // Retrying a delete after a lost successful response starts here. A
        // missing item is the desired postcondition, not a new failure.
        this._index.dropLocal("item", itemKey);
        return;
      }
      for (let attempt = 0; ; attempt += 1) {
        let error;
        try {
          await this._exclusiveWrite(() =>
            this._req(path, {
              method: "DELETE",
              headers: { "If-Unmodified-Since-Version": String(version) },
            })
          );
          this._index.dropLocal("item", itemKey);
          return;
        } catch (caught) {
          error = caught;
        }
        const status = error && error.zoteroHttpStatus;
        const uncertain = status == null || WRITE_RETRY_STATUS.has(status);
        if (!uncertain && status !== 404 && status !== 412) throw error;
        // The response may have been lost after Zotero committed the delete.
        // Re-read; only absence proves that the postcondition was reached.
        let now;
        try {
          now = await this._itemVersion(itemKey);
        } catch {
          throw error;
        }
        if (now === null) {
          this._index.dropLocal("item", itemKey);
          return;
        }
        if (!uncertain || now !== version || attempt >= this.retryDelaysMs.length) throw error;
        const wait = error.retryAfterMs != null ? error.retryAfterMs : this.retryDelaysMs[attempt];
        this.stats.retries += 1;
        this._emit({ type: "retry", method: "DELETE", endpoint: endpointOf(path), status: status == null ? null : status, attempt: attempt + 1, waitMs: wait });
        await this._sleep(wait);
      }
    }

    // ---- read-only reconcile: which Daily Paper items are already added ----

    // GET a list endpoint with full pagination (Zotero caps page size at 100).
    async _getAllPagedResult(path, params = {}) {
      const limit = PAGE_LIMIT;
      let start = 0;
      let out = [];
      const libraryVersions = [];
      for (;;) {
        const qs = new URLSearchParams({
          ...params,
          limit: String(limit),
          start: String(start),
        });
        const res = await this._req(`${path}?${qs.toString()}`);
        const libraryVersion = libraryVersionOf(res);
        if (libraryVersion != null) libraryVersions.push(libraryVersion);
        const batch = await res.json();
        // Only an empty list ends the listing; anything else is not a list
        // and must not read as "no more items" (callers would create
        // duplicates of what they could not see).
        if (!Array.isArray(batch)) throw notAList(path);
        if (batch.length === 0) break;
        out = out.concat(batch);
        const total = parseInt(res.headers.get("Total-Results") || "0", 10);
        start += batch.length;
        if (batch.length < limit || (total && out.length >= total)) break;
      }
      return { items: out, libraryVersions };
    }

    async _getAllPaged(path, params = {}) {
      return (await this._getAllPagedResult(path, params)).items;
    }

    /**
     * Build { baseArxivId: itemKey } for every preprint already filed under the
     * `Daily Paper` collection tree. Read-only: if the root collection doesn't
     * exist yet (nothing ever added), returns {} without creating anything.
     */
    async listDailyPaperArxivKeysMap(rootName) {
      const rootKey = await this.findCollection(rootName, null);
      if (!rootKey) return {};
      const collections = await this._getAllPaged(`/users/${this.userId}/collections`);
      const treeKeys = subtreeKeys(collections, rootKey);
      const items = await this._getAllPaged(`/users/${this.userId}/items`, {
        itemType: "preprint",
      });
      const map = {};
      for (const it of items) {
        const d = it.data || {};
        const cols = Array.isArray(d.collections) ? d.collections : [];
        if (!cols.some((k) => treeKeys.has(k))) continue;
        if (!hasPaperReaderManagedTag(d)) continue;
        const base = baseArxivId(itemArxivId(d));
        if (!base || !it.key) continue;
        if (!map[base]) map[base] = [];
        if (!map[base].includes(it.key)) map[base].push(it.key);
      }
      return map;
    }

    async listDailyPaperArxivMap(rootName) {
      const keysById = await this.listDailyPaperArxivKeysMap(rootName);
      const map = {};
      for (const [base, keys] of Object.entries(keysById)) {
        if (Array.isArray(keys) && keys.length) map[base] = keys[0];
      }
      return map;
    }

    // ---- the incremental whole-library index ----

    /**
     * Resolve `{ inventory, version, syncedAt }`, where inventory maps every
     * lower-cased arXiv base id in the personal library to
     * `{ libraryKeys, managedKeys }`.
     *
     * `libraryKeys` contains matching top-level items of any Zotero item type
     * and in any collection. `managedKeys` is deliberately narrower: only
     * preprints with the PaperReader tag filed in the `rootName` collection
     * subtree. Callers can therefore show honest whole-library presence
     * without treating an arbitrary user-owned item as safe to delete.
     *
     * options.fresh: the answer must reflect a sync round dispatched after
     *   this call (and therefore after every write that finished before it). It
     *   joins a round that has not sent its first request yet, or else waits
     *   for the running round and joins the single follow-up round.
     * options.maxAgeMs: without `fresh`, a loaded index younger than this is
     *   answered without any request (omit to accept any loaded index).
     */
    syncLibraryInventory(rootName, options = {}) {
      const opts = options && typeof options === "object" ? options : {};
      const index = this._index;
      if (
        !opts.fresh &&
        index.loaded &&
        (opts.maxAgeMs == null || this._timers.now() - index.syncedAt <= opts.maxAgeMs)
      ) {
        return Promise.resolve(this._inventoryResult(rootName));
      }
      const round = !opts.fresh && this._round ? this._round : this._roundFor();
      return round.promise.then(() => this._inventoryResult(rootName));
    }

    /** Fresh inventory of the whole library (see syncLibraryInventory). */
    async listLibraryArxivInventory(rootName) {
      return (await this.syncLibraryInventory(rootName, { fresh: true })).inventory;
    }

    _inventoryResult(rootName) {
      const index = this._index;
      return {
        inventory: index.inventory(rootName),
        version: index.version,
        syncedAt: index.syncedAt,
      };
    }

    _roundFor() {
      const current = this._round;
      if (current && !current.dispatched) return current;
      if (this._nextRound) return this._nextRound;
      const round = { dispatched: false, stamp: 0, at: 0, promise: null };
      if (!current) {
        round.promise = this._startRound(round);
      } else {
        this._nextRound = round;
        round.promise = current.promise.then(noop, noop).then(() => {
          if (this._nextRound === round) this._nextRound = null;
          return this._startRound(round);
        });
      }
      return round;
    }

    _startRound(round) {
      this._round = round;
      const run = this._runRound(round);
      const settle = () => {
        if (this._round === round) this._round = null;
      };
      run.then(settle, settle);
      return run;
    }

    async _runRound(round) {
      const index = this._index;
      const observed = [];
      const hooks = {
        onDispatch: () => {
          if (round.dispatched) return;
          round.dispatched = true;
          round.stamp = index.clock;
          round.at = this._timers.now();
        },
      };
      const since = index.loaded ? index.version : null;
      const kind =
        since == null
          ? await this._fullLoad(round, hooks, observed)
          : await this._deltaLoad(round, hooks, observed, since);
      // The sync point is the earliest library version any response of this
      // round reported (normally the first): everything changed after it is
      // listed again by the next `?since=`.
      let version = observed.length ? Math.min(...observed) : null;
      if (since != null && version != null && version < since) version = null;
      index.version = kind === "unchanged" ? since : version;
      index.loaded = true;
      index.syncedAt = round.at || this._timers.now();
      index.derived.clear();
      this.lastLibraryInventoryVersion = index.version;
      if (kind === "full") this.stats.fullLoads += 1;
      else if (kind === "delta") this.stats.deltaRounds += 1;
      else this.stats.unchangedRounds += 1;
      this._emit({ type: "sync", kind, version: index.version });
    }

    /**
     * First load: all collections and all top-level items, paginated, both in
     * parallel. If the library changed while the pages were read, pages may
     * have shifted and skipped an unchanged object; unpaginated key lists then
     * decide membership, and any missing object is fetched by key.
     */
    async _fullLoad(round, hooks, observed) {
      const prefix = `/users/${this.userId}`;
      const [collectionObjects, itemObjects] = await Promise.all([
        this._pagedListing(`${prefix}/collections`, {}, hooks, observed),
        this._pagedListing(
          `${prefix}/items/top`,
          { sort: "dateAdded", direction: "asc" },
          hooks,
          observed
        ),
      ]);
      const collections = new Map();
      for (const object of collectionObjects) putRecord(collections, collectionRecord(object));
      const items = new Map();
      for (const object of itemObjects) putRecord(items, itemRecord(object));
      if (new Set(observed).size > 1) {
        const [collectionVersions, itemVersions] = await Promise.all([
          this._getVersions(`${prefix}/collections?format=versions`, hooks, observed),
          this._getVersions(`${prefix}/items/top?format=versions`, hooks, observed),
        ]);
        await Promise.all([
          this._completeFromVersions(collections, collectionVersions, `${prefix}/collections`, "collectionKey", {}, collectionRecord, hooks, observed),
          this._completeFromVersions(items, itemVersions, `${prefix}/items`, "itemKey", { includeTrashed: "1" }, itemRecord, hooks, observed),
        ]);
      }
      // Local writes newer than this round win over what it read.
      const index = this._index;
      for (const [tag, stamp] of index.stamps) {
        if (stamp <= round.stamp) continue;
        const split = tag.indexOf(":");
        const kind = tag.slice(0, split);
        const key = tag.slice(split + 1);
        const target = kind === "item" ? items : collections;
        const local = (kind === "item" ? index.items : index.collections).get(key);
        if (local) target.set(key, local);
        else target.delete(key);
      }
      index.items = items;
      index.collections = collections;
      return "full";
    }

    async _completeFromVersions(map, versions, path, keyParam, extra, toRecord, hooks, observed) {
      if (!versions) return;
      for (const key of [...map.keys()]) {
        if (!Object.prototype.hasOwnProperty.call(versions, key)) map.delete(key);
      }
      const missing = Object.keys(versions).filter((key) => !map.has(key));
      const objects = await this._fetchByKeys(path, keyParam, missing, extra, hooks, observed);
      for (const object of objects) putRecord(map, toRecord(object));
    }

    /**
     * One delta round. A first request that reports the stored version means
     * nothing at all changed. Otherwise: changed collections, changed top-level
     * items (trash included, so a trashed item leaves the inventory) and the
     * deletion log since the sync point, then the changed objects by key.
     */
    async _deltaLoad(round, hooks, observed, since) {
      const prefix = `/users/${this.userId}`;
      const listing = await this._getVersions(
        `${prefix}/items/top?since=${since}&format=versions&includeTrashed=1`,
        hooks,
        observed
      );
      if (!listing) throw new Error("Zotero 返回了无法识别的条目版本列表");
      if (observed.length && observed[0] === since && !Object.keys(listing).length) {
        return "unchanged";
      }
      const [collectionListing, deleted] = await Promise.all([
        this._getVersions(`${prefix}/collections?since=${since}&format=versions`, hooks, observed),
        this._getJson(`${prefix}/deleted?since=${since}`, hooks, observed),
      ]);
      if (!collectionListing) throw new Error("Zotero 返回了无法识别的集合版本列表");
      if (!deleted || typeof deleted !== "object" || Array.isArray(deleted)) {
        throw new Error("Zotero 返回了无法识别的删除记录");
      }
      const index = this._index;
      const stale = (map, key, listed) => {
        const record = map.get(key);
        return !record || record.version == null || !(record.version >= listed);
      };
      const itemKeys = Object.keys(listing).filter((key) => stale(index.items, key, listing[key]));
      const collectionKeys = Object.keys(collectionListing).filter((key) =>
        stale(index.collections, key, collectionListing[key])
      );
      const [itemObjects, collectionObjects] = await Promise.all([
        this._fetchByKeys(`${prefix}/items`, "itemKey", itemKeys, { includeTrashed: "1" }, hooks, observed),
        this._fetchByKeys(`${prefix}/collections`, "collectionKey", collectionKeys, {}, hooks, observed),
      ]);
      const stamp = round.stamp;
      const apply = (kind, map, keys, objects, toRecord, removed) => {
        for (const key of removed) {
          if (typeof key === "string" && !index.newerThan(kind, key, stamp)) map.delete(key);
        }
        const seen = new Set();
        for (const object of objects) {
          const record = toRecord(object);
          if (!record) continue;
          seen.add(record.key);
          if (index.newerThan(kind, record.key, stamp)) continue;
          putRecord(map, record);
        }
        // Asked for but not returned: deleted or trashed meanwhile.
        for (const key of keys) {
          if (!seen.has(key) && !index.newerThan(kind, key, stamp)) map.delete(key);
        }
      };
      apply("collection", index.collections, collectionKeys, collectionObjects, collectionRecord,
        Array.isArray(deleted.collections) ? deleted.collections : []);
      apply("item", index.items, itemKeys, itemObjects, itemRecord,
        Array.isArray(deleted.items) ? deleted.items : []);
      return "delta";
    }

    async _pagedListing(path, params, hooks, observed) {
      const first = await this._getPage(path, params, 0, hooks, observed);
      const out = first.items.slice();
      if (first.items.length < PAGE_LIMIT) return out;
      if (first.total && out.length >= first.total) return out;
      let next = PAGE_LIMIT;
      if (first.total > next) {
        // Known size: read the remaining pages concurrently (the scheduler
        // still bounds what is in flight).
        const starts = [];
        for (let start = next; start < first.total; start += PAGE_LIMIT) starts.push(start);
        const pages = await Promise.all(
          starts.map((start) => this._getPage(path, params, start, hooks, observed))
        );
        for (const page of pages) out.push(...page.items);
        const last = pages[pages.length - 1];
        if (!last || last.items.length < PAGE_LIMIT || out.length >= first.total) return out;
        next = starts[starts.length - 1] + PAGE_LIMIT;
      }
      for (;;) {
        const page = await this._getPage(path, params, next, hooks, observed);
        out.push(...page.items);
        if (page.items.length < PAGE_LIMIT) return out;
        next += PAGE_LIMIT;
      }
    }

    async _getPage(path, params, start, hooks, observed) {
      const qs = new URLSearchParams({
        ...params,
        limit: String(PAGE_LIMIT),
        start: String(start),
      });
      const res = await this._req(`${path}?${qs.toString()}`, {}, hooks);
      noteVersion(res, observed);
      const batch = await res.json();
      if (!Array.isArray(batch)) throw notAList(path);
      return {
        items: batch,
        total: parseInt(res.headers.get("Total-Results") || "0", 10) || 0,
      };
    }

    async _getJson(path, hooks, observed) {
      const res = await this._req(path, {}, hooks);
      noteVersion(res, observed);
      return res.json();
    }

    async _getVersions(path, hooks, observed) {
      const body = await this._getJson(path, hooks, observed);
      if (!body || typeof body !== "object" || Array.isArray(body)) return null;
      for (const value of Object.values(body)) {
        if (!Number.isSafeInteger(value)) return null;
      }
      return body;
    }

    async _fetchByKeys(path, keyParam, keys, extra, hooks, observed) {
      if (!keys.length) return [];
      const batches = [];
      for (let i = 0; i < keys.length; i += KEY_BATCH_LIMIT) {
        batches.push(keys.slice(i, i + KEY_BATCH_LIMIT));
      }
      const pages = await Promise.all(
        batches.map(async (batch) => {
          const qs = new URLSearchParams({
            ...extra,
            [keyParam]: batch.join(","),
            limit: String(KEY_BATCH_LIMIT),
          });
          const body = await this._getJson(`${path}?${qs.toString()}`, hooks, observed);
          // A key that is missing from a real list was deleted or trashed; a
          // body that is no list at all says nothing about any key.
          if (!Array.isArray(body)) throw notAList(path);
          return body;
        })
      );
      return [].concat(...pages);
    }

    /**
     * Revalidate the narrow deletion boundary immediately before a mutation:
     * a fresh index round (normally one request) for the collection tree, and
     * one GET of the item itself.
     */
    async isItemManagedInCollectionTree(itemKey, rootName, expectedBaseId) {
      if (!/^[A-Z0-9]{8}$/i.test(itemKey || "")) return false;
      const itemRequest = this._req(`/users/${this.userId}/items/${itemKey}`)
        .then((res) => res.json())
        .catch((error) => {
          if (error && error.zoteroHttpStatus === 404) return null;
          throw error;
        });
      const [, item] = await Promise.all([
        this.syncLibraryInventory(rootName, { fresh: true }),
        itemRequest,
      ]);
      if (!item) return false;
      const managedTreeKeys = this._index.managedTree(rootName);
      const data = item.data || {};
      const itemCollections = Array.isArray(data.collections) ? data.collections : [];
      const actualBaseId = baseArxivId(itemArxivId(data));
      const identityMatches =
        !expectedBaseId ||
        (actualBaseId &&
          String(actualBaseId).toLowerCase() === String(expectedBaseId).toLowerCase());
      return (
        data.itemType === "preprint" &&
        !data.deleted &&
        hasPaperReaderManagedTag(data) &&
        identityMatches &&
        itemCollections.some((collectionKey) => managedTreeKeys.has(collectionKey))
      );
    }
  }

  function bufferedResponse(res, text) {
    return {
      ok: !!(res && res.ok),
      status: res && res.status,
      headers: res && res.headers ? res.headers : { get: () => null },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }

  function notAList(path) {
    return new Error(`Zotero 返回了无法识别的列表数据（${endpointOf(path)}）`);
  }

  function libraryVersionOf(res) {
    const raw = res && res.headers && res.headers.get("Last-Modified-Version");
    const version = Number(raw);
    return raw != null && raw !== "" && Number.isSafeInteger(version) && version >= 0
      ? version
      : null;
  }

  function noteVersion(res, observed) {
    const version = libraryVersionOf(res);
    if (version != null) observed.push(version);
  }

  function firstSafeInteger(...values) {
    for (const value of values) {
      if (Number.isSafeInteger(value) && value >= 0) return value;
    }
    return null;
  }

  function positiveInteger(value, fallback) {
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  function nonNegativeNumber(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
  }

  function putRecord(map, record) {
    if (!record) return;
    if (record.trashed || record.child) map.delete(record.key);
    else map.set(record.key, record);
  }

  function itemRecord(object) {
    const data = (object && object.data) || {};
    const key = (object && object.key) || data.key;
    if (typeof key !== "string" || !key) return null;
    const itemType = typeof data.itemType === "string" ? data.itemType : "";
    const base = NON_BIBLIOGRAPHIC_TYPES.has(itemType) ? null : baseArxivId(itemArxivId(data));
    return {
      key,
      version: firstSafeInteger(object && object.version, data.version),
      baseId: base ? String(base).toLowerCase() : null,
      managed: itemType === "preprint" && hasPaperReaderManagedTag(data),
      collections: Array.isArray(data.collections)
        ? data.collections.filter((value) => typeof value === "string")
        : [],
      trashed: !!data.deleted,
      child: !!data.parentItem,
    };
  }

  function collectionRecord(object) {
    const data = (object && object.data) || {};
    const key = (object && object.key) || data.key;
    if (typeof key !== "string" || !key) return null;
    return {
      key,
      version: firstSafeInteger(object && object.version, data.version),
      name: typeof data.name === "string" ? data.name : "",
      parent: typeof data.parentCollection === "string" && data.parentCollection
        ? data.parentCollection
        : null,
      trashed: !!data.deleted,
      child: false,
    };
  }

  /** "/users/123/items/ABCD?x" -> "/users/:id/items/ABCD" (diagnostics only). */
  function endpointOf(path) {
    return String(path || "").split("?")[0].replace(/^\/users\/[^/]+/, "/users/:id");
  }

  /** Retry-After/Backoff in ms (delta-seconds or HTTP date), capped; null if absent. */
  function retryAfterMs(value, cap = MAX_WAIT_MS) {
    if (value == null || value === "") return null;
    const seconds = Number(value);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    if (!Number.isFinite(ms)) return null;
    return Math.min(Math.max(ms, 0), cap);
  }

  /** Generate the 32-character idempotency token expected by Zotero writes. */
  function randomWriteToken() {
    const alphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const bytes = new Uint8Array(32);
    const cryptoObject = global.crypto;
    if (cryptoObject && typeof cryptoObject.getRandomValues === "function") {
      cryptoObject.getRandomValues(bytes);
    } else {
      // Older/non-secure browser contexts may not expose Web Crypto. A write
      // token is an idempotency nonce rather than a secret, so Math.random is
      // a safe compatibility fallback here.
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    let token = "";
    for (let i = 0; i < bytes.length; i += 1) {
      token += alphabet[bytes[i] % alphabet.length];
    }
    return token;
  }

  /** Pull an ID only from a canonical arxiv.org URL (never a lookalike host). */
  function extractArxivId(url) {
    if (!url) return null;
    const m = String(url).trim().match(
      /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)(?:\.pdf)?(?:[/?#].*)?$/i
    );
    return m ? m[1] : null;
  }

  /** Find a canonical arxiv.org URL embedded in a multi-line Extra field. */
  function arxivIdFromTextUrl(value) {
    if (!value) return null;
    const m = String(value).match(
      /(?:^|[\s(])https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)(?:\.pdf)?(?=$|[/?#\s)])/i
    );
    return m ? m[1] : null;
  }

  /** Strip the trailing version: "2606.13675v1" → "2606.13675". */
  function baseArxivId(id) {
    return id ? String(id).replace(/v\d+$/i, "") : null;
  }

  /** Best-effort arxiv id (with version, if present) from a Zotero item's data. */
  function itemArxivId(d) {
    if (!d) return null;
    if (d.archiveID) {
      const value = String(d.archiveID).trim();
      const idPattern =
        "((?:\\d{4}\\.\\d{4,5}|[a-z][a-z0-9.-]*\\/\\d{7})(?:v\\d+)?)";
      const prefixed = value.match(
        new RegExp(`^arxiv(?:\\.org)?(?:\\s+id)?\\s*[:=]\\s*${idPattern}$`, "i")
      );
      if (prefixed) return prefixed[1];
      const context = `${d.repository || ""} ${d.libraryCatalog || ""}`;
      const bare = value.match(new RegExp(`^${idPattern}$`, "i"));
      if (bare && /\barxiv(?:\.org)?\b/i.test(context)) return bare[1];
    }
    if (d.DOI) {
      const doi = String(d.DOI).trim().match(
        /^(?:https?:\/\/(?:dx\.)?doi\.org\/)?10\.48550\/arxiv\.((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)$/i
      );
      if (doi) return doi[1];
    }
    if (d.url) {
      const x = extractArxivId(d.url);
      if (x) return x;
    }
    if (d.extra) {
      const value = String(d.extra);
      const urlId = arxivIdFromTextUrl(value);
      if (urlId) return urlId;
      const current = value.match(
        /\barxiv(?:\s+id)?\s*[:=]\s*(\d{4}\.\d{4,5})(v\d+)?/i
      );
      if (current) return current[1] + (current[2] || "");
      const old = value.match(
        /\barxiv(?:\s+id)?\s*[:=]\s*([a-z][a-z0-9.-]*\/\d{7})(v\d+)?/i
      );
      if (old) return old[1] + (old[2] || "");
      const doi = value.match(
        /10\.48550\/arxiv\.((?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})(?:v\d+)?)/i
      );
      if (doi) return doi[1];
    }
    return null;
  }

  /** Set of collection keys in the subtree rooted at rootKey (inclusive). */
  function subtreeKeys(collections, rootKey) {
    const childrenOf = new Map();
    for (const c of collections || []) {
      const key = c.key || (c.data && c.data.key);
      const parent = (c.data && c.data.parentCollection) || "__root__";
      if (!childrenOf.has(parent)) childrenOf.set(parent, []);
      childrenOf.get(parent).push(key);
    }
    const set = new Set([rootKey]);
    const stack = [rootKey];
    while (stack.length) {
      const cur = stack.pop();
      for (const k of childrenOf.get(cur) || []) {
        if (k && !set.has(k)) {
          set.add(k);
          stack.push(k);
        }
      }
    }
    return set;
  }

  function hasPaperReaderManagedTag(data) {
    const tags = data && Array.isArray(data.tags) ? data.tags : [];
    return tags.some((entry) => {
      const value = typeof entry === "string" ? entry : entry && entry.tag;
      return value === PAPERREADER_MANAGED_TAG;
    });
  }

  global.ZoteroClient = ZoteroClient;
  global.extractArxivId = extractArxivId;
  global.baseArxivId = baseArxivId;
  global.PAPERREADER_MANAGED_TAG = PAPERREADER_MANAGED_TAG;
  global.PAPERREADER_TRANSLATION_TAG = PAPERREADER_TRANSLATION_TAG;
  global.ZOTERO_REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
})(window);
