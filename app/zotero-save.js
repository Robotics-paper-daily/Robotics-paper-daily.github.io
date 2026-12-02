// App-side Zotero "save a paper" core, shared by the report iframe, search
// panel, and read-modal. Zotero Web API owns collections/item metadata; the
// privileged Electron bridge downloads the PDF into Zotero's OneDrive-backed
// Linked Attachment Base Directory and returns an `attachments:` path.
//
// Requires js/zotero.js (ZoteroClient, extractArxivId, baseArxivId). Callers
// own their UI; this module never falls back to a linked URL and never reports
// success until both the local file and linked-file metadata are present.
//
// A managed item may also get a second linked file: the App's local Chinese
// translation (`attachments:<id>.zh.pdf`, tagged paperreader-translation-v1).
// See attachTranslation(); it never PATCHes and deletes only its own tagged,
// child-less translation copies.
//
// Inventory: with the real client the whole-library presence index lives in
// ZoteroClient.syncLibraryInventory (one full load, then `?since=` deltas; the
// client's own writes are applied locally). Every mutation still starts from a
// fresh round, normally a single request, so no write of ours ever forces a
// rescan. Clients without that method (older builds, test doubles) use the
// snapshot-plus-library-version path below.
(function (global) {
  const ROOT_COLLECTION_NAME = "Daily Paper";
  const ADDED_MAP_TTL_MS = 5 * 60 * 1000;
  // Local on purpose: the Node test sandbox exposes only window, extractArxivId,
  // baseArxivId, ZoteroClient, Date and console. A test pins TRANSLATION_TAG to
  // js/zotero.js's PAPERREADER_TRANSLATION_TAG.
  const TRANSLATION_TAG = "paperreader-translation-v1";
  // `.zh` is outside the arXiv id grammar, so an original never matches.
  const TRANSLATION_PATH_RE = /^attachments:[^/\\]+\.zh(?:\.[0-9a-f]{64})?\.pdf$/i;
  const TRANSLATION_STEM_RE = /^attachments:([^/\\]+?)\.zh(?:\.[0-9a-f]{64})?\.pdf$/i;
  const BASE_ID_RE = /^(?:\d{4}\.\d{4,5}|[a-z][a-z0-9.-]*\/\d{7})$/;

  function codedError(message, code) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function itemKeyOf(item) {
    return (item && (item.key || (item.data && item.data.key))) || "";
  }

  function isLinkedTranslationPath(data) {
    return !!data && data.linkMode === "linked_file" && TRANSLATION_PATH_RE.test(data.path || "");
  }

  // The original PDF of a paper: a flat `attachments:` linked file. A
  // translation copy is not the original: an item holding only a `.zh.pdf`
  // must still be repaired by Add.
  function isOriginalLinkedPdf(item) {
    const data = (item && item.data) || {};
    return (
      data.linkMode === "linked_file" &&
      /^attachments:[^/\\]+$/i.test(data.path || "") &&
      /\.pdf$/i.test(data.path || "") &&
      (!data.contentType || data.contentType === "application/pdf") &&
      !TRANSLATION_PATH_RE.test(data.path || "")
    );
  }

  function hasTranslationTag(data) {
    const tags = data && Array.isArray(data.tags) ? data.tags : [];
    return tags.some(
      (entry) => (typeof entry === "string" ? entry : entry && entry.tag) === TRANSLATION_TAG
    );
  }

  // "Ours": a linked translation copy of exactly this parent that carries the
  // tag. The translation flow never deletes anything else.
  function isOwnTranslation(item, parentKey) {
    const data = (item && item.data) || {};
    return (
      !!itemKeyOf(item) &&
      data.parentItem === parentKey &&
      isLinkedTranslationPath(data) &&
      hasTranslationTag(data)
    );
  }

  // The paper a translation path belongs to ("hep-th_9901001v3" -> "hep-th/9901001").
  function translationPathBaseId(zoteroPath) {
    const match = TRANSLATION_STEM_RE.exec(zoteroPath || "");
    if (!match) return "";
    return String(baseArxivId(match[1].replace("_", "/")) || "").toLowerCase();
  }

  // "2608.12345v2" -> { base: "2608.12345", version: 2 }; no version -> 0.
  function splitVersion(stem) {
    const match = /^(.*?)(?:v([1-9]\d*))?$/i.exec(String(stem || "").toLowerCase());
    return { base: match[1], version: match[2] ? Number(match[2]) : 0 };
  }

  // The newest local translation as the caller knows it: { arxivId,
  // finishedAt } from the App's translation store, or null.
  function latestHint(value) {
    const arxivId = value && typeof value.arxivId === "string" ? value.arxivId.trim() : "";
    if (!arxivId) return null;
    return {
      arxivId,
      finishedAt: typeof value.finishedAt === "string" ? value.finishedAt : "",
    };
  }

  // Zotero's dateAdded has whole seconds and comes from another clock.
  const ATTACHED_BEFORE_TOLERANCE_MS = 60 * 1000;

  // Whether the attached translation copies already include the newest local
  // translation: a copy of the same arXiv version (plain or content-addressed
  // name) that was not attached clearly before that translation finished (a
  // 补译 keeps the version), or a copy of a newer version. With nothing known
  // about the newest translation, any copy counts.
  function holdsNewestTranslation(copies, latest) {
    if (!latest) return true;
    const wanted = splitVersion(latest.arxivId.replace(/\//g, "_"));
    const finishedAt = Date.parse(latest.finishedAt || "");
    return copies.some((item) => {
      const data = (item && item.data) || {};
      const match = TRANSLATION_STEM_RE.exec(data.path || "");
      if (!match) return false;
      const held = splitVersion(match[1]);
      if (held.base !== wanted.base) return false;
      if (held.version !== wanted.version) return held.version > wanted.version;
      const addedAt = Date.parse(data.dateAdded || "");
      return !(
        Number.isFinite(finishedAt) &&
        Number.isFinite(addedAt) &&
        addedAt + ATTACHED_BEFORE_TOLERANCE_MS < finishedAt
      );
    });
  }

  // { baseId: { state: "managed", itemKey } | { state: "existing" } }
  function flatAddedMap(inventory) {
    const flat = {};
    for (const [baseId, descriptor] of Object.entries(inventory || {})) {
      const managedKey = descriptor.managedKeys && descriptor.managedKeys[0];
      flat[baseId] = managedKey
        ? { state: "managed", itemKey: managedKey }
        : { state: "existing" };
    }
    return flat;
  }

  function translationTitle(file) {
    const version = /v([1-9]\d*)$/i.exec(String((file && file.arxivId) || ""));
    const gaps = Number(file && file.untranslated);
    const parts = ["PaperReader"];
    if (version) parts.push(`v${version[1]}`);
    if (Number.isSafeInteger(gaps) && gaps > 0) parts.push(`${gaps} 段未译`);
    return `中文译文（${parts.join(" · ")}）`;
  }

  function canonicalPaper(paper) {
    const source = (paper && paper.url) || "";
    const normalized = source.replace(/^http:\/\//i, "https://");
    const arxivId = extractArxivId(normalized);
    if (!arxivId) throw new Error("无法识别 arXiv ID，不能创建本地链接附件");
    return {
      arxivId,
      baseId: String(baseArxivId(arxivId) || arxivId).toLowerCase(),
      pdfUrl: `https://arxiv.org/pdf/${arxivId}`,
    };
  }

  function collectionDate(paper) {
    const candidate = String((paper && (paper.date || paper.published)) || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(candidate)) return candidate;
    return new Date().toLocaleDateString("sv"); // YYYY-MM-DD
  }

  function linkedFileResult(item) {
    const data = (item && item.data) || {};
    return {
      ok: true,
      storage: "linked-file",
      state: "existing",
      zoteroPath: data.path || "",
      attachmentKey: item && (item.key || data.key),
    };
  }

  class Saver {
    constructor(client, bridge) {
      this.client = client;
      this.bridge = bridge || null;
      this._addedMap = null;
      this._addedMapPromise = null;
      this._addedMapLoadedAt = 0;
      this._libraryInventory = null;
      this._libraryInventoryPromise = null;
      this._libraryInventoryLoadedAt = 0;
      this._libraryInventoryVersion = null;
      this._inFlight = new Map();
      // baseId -> Date.now() of the last remove() that reached its delete.
      this._removedAt = new Map();
      // baseId -> { promise, next } for attachTranslation (one run per paper).
      this._translationOps = new Map();
      // Optional observer: (result, baseId) after every successful Add.
      this.onAdded = null;
    }

    _usesIndex() {
      return !!this.client && typeof this.client.syncLibraryInventory === "function";
    }

    async _collectionFor(paper) {
      const rootKey = await this.client.getOrCreateCollection(ROOT_COLLECTION_NAME);
      return this.client.getOrCreateCollection(collectionDate(paper), rootKey);
    }

    async _loadAddedMap(force = false) {
      if (
        !force &&
        this._libraryInventory &&
        Date.now() - this._libraryInventoryLoadedAt < ADDED_MAP_TTL_MS
      ) {
        return this._addedMap || {};
      }
      if (
        !force &&
        this._addedMap &&
        Date.now() - this._addedMapLoadedAt < ADDED_MAP_TTL_MS
      ) {
        return this._addedMap;
      }
      if (!this._addedMapPromise) {
        const load =
          typeof this.client.listDailyPaperArxivKeysMap === "function"
            ? this.client.listDailyPaperArxivKeysMap(ROOT_COLLECTION_NAME)
            : this.client.listDailyPaperArxivMap(ROOT_COLLECTION_NAME);
        this._addedMapPromise = Promise.resolve(load)
          .then((map) => {
            const normalized = {};
            for (const [id, value] of Object.entries(map || {})) {
              const keys = Array.isArray(value) ? value : [value];
              normalized[String(id).toLowerCase()] = [
                ...new Set(keys.filter((key) => typeof key === "string" && key)),
              ];
            }
            this._addedMap = normalized;
            this._addedMapLoadedAt = Date.now();
            return normalized;
          })
          .finally(() => {
            this._addedMapPromise = null;
          });
      }
      return this._addedMapPromise;
    }

    /** Normalise an inventory and make it the Saver's current snapshot. */
    _adoptInventory(inventory) {
      const normalized = {};
      const managedMap = {};
      for (const [id, value] of Object.entries(inventory || {})) {
        const descriptor = value && typeof value === "object" ? value : {};
        const managedKeys = [
          ...new Set(
            (Array.isArray(descriptor.managedKeys) ? descriptor.managedKeys : [])
              .filter((key) => typeof key === "string" && key)
          ),
        ];
        const libraryKeys = [
          ...new Set(
            [
              ...(Array.isArray(descriptor.libraryKeys) ? descriptor.libraryKeys : []),
              ...managedKeys,
            ].filter((key) => typeof key === "string" && key)
          ),
        ];
        if (!libraryKeys.length) continue;
        const baseId = String(id).toLowerCase();
        normalized[baseId] = { libraryKeys, managedKeys };
        if (managedKeys.length) managedMap[baseId] = managedKeys;
      }
      this._libraryInventory = normalized;
      this._libraryInventoryLoadedAt = Date.now();
      this._libraryInventoryVersion = Number.isSafeInteger(
        this.client.lastLibraryInventoryVersion
      )
        ? this.client.lastLibraryInventoryVersion
        : null;
      this._addedMap = managedMap;
      this._addedMapLoadedAt = this._libraryInventoryLoadedAt;
      return normalized;
    }

    /**
     * Load a presence index for every recognizable arXiv item in the personal
     * library while keeping the much narrower App-managed/removable set
     * explicit. Reinstalling the App must restore "In Zotero" state for items
     * outside Daily Paper (or with a legacy item type), but those items must
     * never silently become deletion targets.
     *
     * `force` asks for a fresh answer (a sync round dispatched after this
     * call); otherwise anything younger than ADDED_MAP_TTL_MS is reused.
     */
    async _loadLibraryInventory(force = false) {
      if (this._usesIndex()) {
        const result = await this.client.syncLibraryInventory(
          ROOT_COLLECTION_NAME,
          force ? { fresh: true } : { maxAgeMs: ADDED_MAP_TTL_MS }
        );
        return this._adoptInventory(result && result.inventory);
      }
      if (
        !force &&
        this._libraryInventory &&
        Date.now() - this._libraryInventoryLoadedAt < ADDED_MAP_TTL_MS
      ) {
        return this._libraryInventory;
      }
      if (!this._libraryInventoryPromise) {
        const supportsInventory =
          typeof this.client.listLibraryArxivInventory === "function";
        const load = supportsInventory
          ? this.client.listLibraryArxivInventory(ROOT_COLLECTION_NAME)
          : this._loadAddedMap(force).then((managedMap) => {
              const compatibility = {};
              for (const [id, keys] of Object.entries(managedMap || {})) {
                compatibility[id] = { libraryKeys: keys, managedKeys: keys };
              }
              return compatibility;
            });
        this._libraryInventoryPromise = Promise.resolve(load)
          .then((inventory) => this._adoptInventory(inventory))
          .finally(() => {
            this._libraryInventoryPromise = null;
          });
      }
      return this._libraryInventoryPromise;
    }

    /**
     * A five-minute presence cache keeps report navigation fast, but a write
     * must not trust it blindly. With the incremental index every mutation
     * gets a fresh round: one request when nothing changed, a small delta
     * otherwise. Without it, Zotero's library version makes the common
     * unchanged case one lightweight request while forcing a complete rebuild
     * whenever the library changed.
     */
    async _loadMutationInventory() {
      if (this._usesIndex()) return this._loadLibraryInventory(true);
      // The first mutation always starts from a fresh snapshot. More
      // importantly, a missing/invalid version must fail closed: App writes
      // deliberately clear `_libraryInventoryVersion`, so trusting the
      // remaining five-minute inventory here would make the next mutation use
      // stale authorization and duplicate-detection state.
      if (!this._libraryInventory) {
        return this._loadLibraryInventory(true);
      }
      if (
        typeof this.client.getLibraryVersion !== "function" ||
        !Number.isSafeInteger(this._libraryInventoryVersion)
      ) {
        return this._loadLibraryInventory(true);
      }
      const currentVersion = await this.client.getLibraryVersion();
      if (
        Number.isSafeInteger(currentVersion) &&
        currentVersion === this._libraryInventoryVersion
      ) {
        return this._libraryInventory;
      }
      return this._loadLibraryInventory(true);
    }

    async _resolveInventoryMatch(inventory, identity) {
      const match = inventory[identity.baseId] || {
        libraryKeys: [],
        managedKeys: [],
      };
      const candidates = match.managedKeys || [];
      const itemKey = candidates[0] || null;

      if (!itemKey && match.libraryKeys && match.libraryKeys.length) {
        return {
          itemKey: null,
          outcome: {
            ok: true,
            status: "already-in-library",
            itemKey: match.libraryKeys[0],
            managed: false,
            libraryMatch: true,
          },
        };
      }

      for (const candidateKey of candidates) {
        const existing = await this._findAnyLinkedPdf(candidateKey);
        if (existing) {
          return {
            itemKey: candidateKey,
            outcome: {
              ok: true,
              status: "already-added",
              itemKey: candidateKey,
              managed: true,
              pdf: linkedFileResult(existing),
            },
          };
        }
      }
      return { itemKey, outcome: null };
    }

    async _writePdf(pdfUrl) {
      if (!this.bridge || typeof this.bridge.zoteroWriteLinkedPdf !== "function") {
        throw new Error("当前 App 不支持本地 Zotero 链接附件，请升级或重启 App");
      }
      const result = await this.bridge.zoteroWriteLinkedPdf({ sourceUrl: pdfUrl });
      if (!result || !result.ok) {
        throw new Error((result && result.reason) || "PDF 写入 OneDrive 失败");
      }
      if (result.cloudConfirmed !== true) {
        throw new Error("OneDrive 尚未确认云端提交，已停止创建 Zotero 元数据");
      }
      if (!/^attachments:[^/\\]+$/i.test(result.zoteroPath || "")) {
        throw new Error("App 返回了无效的 Zotero 相对附件路径");
      }
      return result;
    }

    async _findAnyLinkedPdf(parentKey) {
      const children = await this.client.listChildAttachments(parentKey);
      return children.find(isOriginalLinkedPdf) || null;
    }

    async _ensureLinkedAttachment(parentKey, file) {
      let attachment = await this.client.findLinkedFileAttachment(parentKey, file.zoteroPath);
      if (!attachment) {
        try {
          await this.client.createLinkedFileAttachment(parentKey, {
            path: file.zoteroPath,
            title: "Full Text PDF",
            contentType: "application/pdf",
          });
        } catch (error) {
          // A lost response or a reused write token can surface as an error even
          // though Zotero committed the create. Re-query before declaring failure.
          attachment = await this.client.findLinkedFileAttachment(parentKey, file.zoteroPath);
          if (!attachment) throw error;
        }
      }
      attachment =
        attachment || (await this.client.findLinkedFileAttachment(parentKey, file.zoteroPath));
      const data = (attachment && attachment.data) || {};
      if (
        !attachment ||
        data.parentItem !== parentKey ||
        data.linkMode !== "linked_file" ||
        data.path !== file.zoteroPath
      ) {
        throw new Error("Zotero linked-file 元数据反查失败，请重试");
      }
      return attachment;
    }

    async _add(paper, identity) {
      let inventory = await this._loadMutationInventory();
      let resolved = await this._resolveInventoryMatch(inventory, identity);
      if (resolved.outcome) return resolved.outcome;
      let itemKey = resolved.itemKey;

      // Download and atomically commit the file before creating new metadata,
      // so a failed download never leaves a new empty Zotero parent item.
      const file = await this._writePdf(identity.pdfUrl);

      // OneDrive confirmation can take minutes. Zotero may have changed while
      // the file was being committed, so revalidate the whole-library presence
      // and the narrow managed set again before any parent/attachment POST.
      inventory = await this._loadMutationInventory();
      resolved = await this._resolveInventoryMatch(inventory, identity);
      if (resolved.outcome) return resolved.outcome;
      itemKey = resolved.itemKey;

      if (
        itemKey &&
        typeof this.client.isItemManagedInCollectionTree === "function" &&
        !(await this.client.isItemManagedInCollectionTree(
          itemKey,
          ROOT_COLLECTION_NAME,
          identity.baseId
        ))
      ) {
        // The item moved or changed after the inventory read. Refresh once and
        // resolve its current state; if it is still reported as managed but
        // fails the live check, stop instead of attaching to an ambiguous item.
        inventory = await this._loadLibraryInventory(true);
        resolved = await this._resolveInventoryMatch(inventory, identity);
        if (resolved.outcome) return resolved.outcome;
        itemKey = resolved.itemKey;
        if (
          itemKey &&
          !(await this.client.isItemManagedInCollectionTree(
            itemKey,
            ROOT_COLLECTION_NAME,
            identity.baseId
          ))
        ) {
          throw new Error("Zotero 条目在写入期间发生变化，已停止创建附件");
        }
      }

      let repaired = !!itemKey;
      if (!itemKey) {
        const collectionKey = await this._collectionFor(paper);

        // Collection creation itself advances the library version. Take one
        // final fresh look immediately before creating the parent so an item
        // added concurrently in Zotero is reused instead of duplicated.
        inventory = await this._loadLibraryInventory(true);
        resolved = await this._resolveInventoryMatch(inventory, identity);
        if (resolved.outcome) return resolved.outcome;
        itemKey = resolved.itemKey;
        repaired = !!itemKey;

        if (
          itemKey &&
          typeof this.client.isItemManagedInCollectionTree === "function" &&
          !(await this.client.isItemManagedInCollectionTree(
            itemKey,
            ROOT_COLLECTION_NAME,
            identity.baseId
          ))
        ) {
          throw new Error("Zotero 条目在写入期间发生变化，已停止创建附件");
        }

        if (!itemKey) {
          try {
            itemKey = await this.client.createPreprintItem(paper, collectionKey);
          } catch (error) {
            // As with attachments, a lost successful response may become a 412
            // on the idempotent retry. Refresh the source-of-truth map before
            // deciding the parent creation really failed.
            this._addedMap = null;
            this._addedMapLoadedAt = 0;
            this._libraryInventory = null;
            this._libraryInventoryLoadedAt = 0;
            this._libraryInventoryVersion = null;
            const refreshed = await this._loadLibraryInventory(true);
            itemKey =
              (refreshed[identity.baseId] &&
                refreshed[identity.baseId].managedKeys[0]) ||
              null;
            if (!itemKey) throw error;
            repaired = true;
          }
          (this._addedMap || (this._addedMap = {}))[identity.baseId] = [itemKey];
          const current = this._libraryInventory || inventory;
          current[identity.baseId] = {
            libraryKeys: [itemKey],
            managedKeys: [itemKey],
          };
        }
      }

      // Parent/attachment writes advance Zotero's library version. Without
      // the incremental index, invalidate the snapshot before the child create
      // so even a lost response cannot leave a future mutation trusting the
      // pre-write version.
      this._libraryInventoryVersion = null;
      const attachment = await this._ensureLinkedAttachment(itemKey, file);
      return {
        ok: true,
        status: repaired ? "repaired" : "complete",
        itemKey,
        managed: true,
        pdf: {
          ...file,
          storage: "linked-file",
          attachmentKey: attachment.key || (attachment.data && attachment.data.key),
        },
      };
    }

    add(paper) {
      let identity;
      try {
        identity = canonicalPaper(paper || {});
      } catch (error) {
        return Promise.reject(error);
      }
      const current = this._inFlight.get(identity.baseId);
      if (current) return current;
      const operation = this._add(paper || {}, identity)
        .then((result) => {
          // One notification per real (merged) Add; the observer can never
          // change or fail the Add itself, not even with a rejected promise.
          if (typeof this.onAdded === "function") {
            try {
              const observed = this.onAdded(result, identity.baseId);
              if (observed && typeof observed.then === "function") observed.then(undefined, () => {});
            } catch {}
          }
          return result;
        })
        .finally(() => {
          if (this._inFlight.get(identity.baseId) === operation) {
            this._inFlight.delete(identity.baseId);
          }
        });
      this._inFlight.set(identity.baseId, operation);
      return operation;
    }

    /**
     * The Add of `baseId` that is still running, as a promise that resolves
     * true (it succeeded) or false (it failed) and never rejects; null when no
     * Add of that paper is in flight. Lets a translation that finishes during
     * the Add wait for it instead of concluding "not in Zotero".
     */
    pendingAdd(baseId) {
      const id = typeof baseId === "string" ? baseId.trim().toLowerCase() : "";
      const current = id ? this._inFlight.get(id) : null;
      return current ? current.then(() => true, () => false) : null;
    }

    async remove(itemKey, expectedBaseId) {
      let duplicateKeys = [];
      let knownItem = false;
      let matchedBaseId = null;
      // Decide from the snapshot this call loaded: concurrent operations may
      // replace the Saver's current snapshot at any time.
      const inventory = await this._loadMutationInventory();
      for (const [baseId, descriptor] of Object.entries(inventory || {})) {
        const list = (descriptor && descriptor.managedKeys) || [];
        if (list.includes(itemKey)) {
          knownItem = true;
          matchedBaseId = baseId;
          duplicateKeys = list.filter((key) => key !== itemKey);
          break;
        }
      }
      const normalizedExpectedBaseId = expectedBaseId
        ? String(expectedBaseId).toLowerCase()
        : null;
      if (
        normalizedExpectedBaseId &&
        matchedBaseId &&
        normalizedExpectedBaseId !== matchedBaseId
      ) {
        throw new Error("Zotero 条目的 arXiv 身份已变化，已拒绝删除");
      }
      if (itemKey && !knownItem) {
        throw new Error("拒绝删除不属于 Daily Paper 集合树的 Zotero 条目");
      }
      if (
        itemKey &&
        typeof this.client.isItemManagedInCollectionTree === "function" &&
        !(await this.client.isItemManagedInCollectionTree(
          itemKey,
          ROOT_COLLECTION_NAME,
          normalizedExpectedBaseId || matchedBaseId
        ))
      ) {
        throw new Error("Zotero 条目已移出集合树或身份已变化，已拒绝删除");
      }
      if (itemKey) {
        // A translation copy still waiting for OneDrive must not be attached
        // to an item that is being removed (attachTranslation checks this).
        const removedBaseId = normalizedExpectedBaseId || matchedBaseId;
        if (removedBaseId) this._removedAt.set(removedBaseId, Date.now());
        await this.client.deleteItem(itemKey);
      }
      this._libraryInventoryVersion = null;
      if (this._addedMap) {
        for (const [id, keys] of Object.entries(this._addedMap)) {
          const remaining = (Array.isArray(keys) ? keys : [keys]).filter(
            (key) => key !== itemKey
          );
          if (remaining.length) this._addedMap[id] = remaining;
          else delete this._addedMap[id];
        }
      }
      let libraryMatchRemaining = false;
      if (matchedBaseId && inventory[matchedBaseId]) {
        const descriptor = inventory[matchedBaseId];
        descriptor.managedKeys = descriptor.managedKeys.filter((key) => key !== itemKey);
        descriptor.libraryKeys = descriptor.libraryKeys.filter((key) => key !== itemKey);
        libraryMatchRemaining =
          descriptor.managedKeys.length === 0 && descriptor.libraryKeys.length > 0;
        if (!descriptor.libraryKeys.length) delete inventory[matchedBaseId];
      }
      // Zotero intentionally does not delete linked-file bytes.
      return {
        ok: true,
        linkedFilePreserved: true,
        remainingItemKey: duplicateKeys[0] || null,
        remainingDuplicates: duplicateKeys.length,
        libraryMatchRemaining,
      };
    }

    async listAddedMap(rootName) {
      const requestedRoot = rootName || ROOT_COLLECTION_NAME;
      if (requestedRoot !== ROOT_COLLECTION_NAME) {
        return this.client.listDailyPaperArxivMap(requestedRoot);
      }
      return flatAddedMap(await this._loadLibraryInventory());
    }

    /**
     * The same map as listAddedMap, from the last inventory this Saver loaded
     * and without any request; null before the first successful load. Lets a
     * caller tell "Zotero is unreachable, but this paper is known" from
     * "nothing is known".
     */
    knownAddedMap(rootName) {
      if ((rootName || ROOT_COLLECTION_NAME) !== ROOT_COLLECTION_NAME) return null;
      return this._libraryInventory ? flatAddedMap(this._libraryInventory) : null;
    }

    // ---- the local Chinese translation as a second linked file ----

    /** Live re-check of the mutation boundary; true when the client cannot check. */
    async _stillManaged(itemKey, baseId) {
      if (typeof this.client.isItemManagedInCollectionTree !== "function") return true;
      return !!(await this.client.isItemManagedInCollectionTree(
        itemKey,
        ROOT_COLLECTION_NAME,
        baseId
      ));
    }

    // Main picks the newest finished translation itself and returns only
    // Zotero-relative metadata. As with _writePdf, nothing counts as written
    // until main reports a cloud-confirmed, re-verified copy of this paper.
    async _writeTranslationPdf(baseId) {
      const result = await this.bridge.zoteroWriteLinkedTranslation({ baseId });
      if (!result || !result.ok) {
        throw codedError(
          (result && result.reason) || "译文写入 OneDrive 失败",
          (result && result.code) || "LINKED_PDF_FAILED"
        );
      }
      if (result.cloudConfirmed !== true) {
        throw codedError(
          "OneDrive 尚未确认云端提交，已停止创建 Zotero 元数据",
          "CLOUD_CONFIRM_UNAVAILABLE"
        );
      }
      const arxivId = typeof result.arxivId === "string" ? result.arxivId : "";
      if (
        !TRANSLATION_PATH_RE.test(result.zoteroPath || "") ||
        translationPathBaseId(result.zoteroPath) !== baseId ||
        (arxivId && String(baseArxivId(arxivId) || "").toLowerCase() !== baseId)
      ) {
        throw codedError("App 返回了无效的 Zotero 译文附件路径", "INVALID_TRANSLATION_PATH");
      }
      return result;
    }

    async _attachTranslation(baseId, mode, latest) {
      if (!this.bridge || typeof this.bridge.zoteroWriteLinkedTranslation !== "function") {
        return { ok: true, status: "unsupported" };
      }
      const startedAt = Date.now();
      const pendingAdd = this._inFlight.get(baseId);
      if (pendingAdd) await pendingAdd.catch(() => {});

      // Managed items only, and only one whose original linked PDF exists:
      // a translation never creates (or adopts) a parent of its own.
      const match = (await this._loadMutationInventory())[baseId];
      if (!match || !match.libraryKeys.length) return { ok: true, status: "not-in-zotero" };
      if (!match.managedKeys.length) return { ok: true, status: "skipped-unmanaged" };
      let parentKey = null;
      let kids = null;
      for (const key of match.managedKeys) {
        const children = await this.client.listChildAttachments(key);
        if (children.some(isOriginalLinkedPdf)) {
          parentKey = key;
          kids = children;
          break;
        }
      }
      if (!parentKey) return { ok: true, status: "original-missing" };
      if (!(await this._stillManaged(parentKey, baseId))) {
        return { ok: true, status: "skipped-unmanaged" };
      }

      if (mode === "add-only") {
        const copies = kids.filter((it) => isLinkedTranslationPath(it.data || {}));
        if (copies.length) {
          // A copy is there. It only counts as current when it holds the
          // newest local translation; an older one is reported, not replaced:
          // add-only never deletes, and the user may have removed the newer
          // copy in Zotero on purpose.
          return { ok: true, status: holdsNewestTranslation(copies, latest) ? "unchanged" : "outdated" };
        }
      }

      let file;
      try {
        file = await this._writeTranslationPdf(baseId);
      } catch (error) {
        const code = error && error.code;
        if (code === "NO_TRANSLATION") return { ok: true, status: "no-translation" };
        if (code === "TRANSLATION_BUSY") return { ok: true, status: "busy" };
        if (code === "UNSUPPORTED_BUILD") return { ok: true, status: "unsupported" };
        throw error;
      }

      // The OneDrive wait can take minutes: re-check removal and the live
      // boundary before any metadata write.
      if ((this._removedAt.get(baseId) || 0) >= startedAt) {
        return { ok: true, status: "skipped-removed" };
      }
      if (!(await this._stillManaged(parentKey, baseId))) {
        return { ok: true, status: "skipped-unmanaged" };
      }

      kids = await this.client.listChildAttachments(parentKey);
      // One attachment per path: the same path, tagged or not, is current.
      let current =
        kids.find((it) => {
          const data = it.data || {};
          return data.linkMode === "linked_file" && data.path === file.zoteroPath;
        }) || null;
      let created = false;
      if (!current) {
        this._libraryInventoryVersion = null;
        try {
          await this.client.createLinkedFileAttachment(parentKey, {
            path: file.zoteroPath,
            title: translationTitle(file),
            contentType: "application/pdf",
            tags: [TRANSLATION_TAG],
          });
        } catch (error) {
          // A lost response or a reused write token: accept a committed create.
          kids = await this.client.listChildAttachments(parentKey);
          if (!kids.some((it) => isOwnTranslation(it, parentKey) && it.data.path === file.zoteroPath)) {
            throw error;
          }
        }
        kids = await this.client.listChildAttachments(parentKey);
        current =
          kids.find((it) => isOwnTranslation(it, parentKey) && it.data.path === file.zoteroPath) ||
          null;
        if (!current) throw new Error("Zotero 译文附件元数据反查失败，请重试");
        created = true;
      }

      // Older copies: only tagged ones of this parent, and never one that has
      // annotations (child items). Never PATCH, never touch OneDrive files.
      let removed = 0;
      let kept = 0;
      const currentKey = itemKeyOf(current);
      for (const stale of kids.filter(
        (it) => isOwnTranslation(it, parentKey) && itemKeyOf(it) !== currentKey
      )) {
        try {
          if (await this.client.hasChildItems(itemKeyOf(stale))) {
            kept += 1;
            continue;
          }
          this._libraryInventoryVersion = null;
          await this.client.deleteItem(itemKeyOf(stale)); // version-checked DELETE
          removed += 1;
        } catch {
          kept += 1;
        }
      }
      const status = created
        ? removed || kept
          ? "replaced"
          : "attached"
        : removed
          ? "replaced"
          : "unchanged";
      return {
        ok: true,
        status,
        attachmentKey: currentKey,
        zoteroPath: file.zoteroPath,
        removed,
        kept,
        arxivId: file.arxivId || "",
      };
    }

    _runTranslationOp(baseId, mode, latest) {
      const entry = { promise: null, next: null };
      this._translationOps.set(baseId, entry);
      entry.promise = this._attachTranslation(baseId, mode, latest).finally(() => {
        const follow = entry.next;
        if (follow) {
          this._runTranslationOp(baseId, follow.mode, follow.latest).then(follow.resolve, follow.reject);
        } else if (this._translationOps.get(baseId) === entry) {
          this._translationOps.delete(baseId);
        }
      });
      return entry.promise;
    }

    /**
     * Store the App's newest finished translation of `baseId` (lower-case,
     * no version) as a second linked file of its managed item.
     * mode "replace" (default; translation done or manual) attaches the newest
     * copy and deletes older tagged, child-less copies; "add-only" (after an
     * Add, reconcile) writes only when no translation attachment exists. With
     * options.latest = { arxivId, finishedAt } (the newest local translation),
     * add-only reports an attached copy that is older as "outdated" instead of
     * "unchanged". One run per paper: requests arriving meanwhile share one
     * follow-up, which uses "replace" if any of them asked for it and the
     * latest hint given. Resolves { ok: true, status, ... } where status
     * is attached | replaced | unchanged | outdated | not-in-zotero |
     * skipped-unmanaged | original-missing | no-translation | busy |
     * unsupported | skipped-removed; rejects (Error with .message, maybe .code)
     * on a real failure.
     */
    attachTranslation(baseId, options = {}) {
      const id = typeof baseId === "string" ? baseId.trim().toLowerCase() : "";
      if (!BASE_ID_RE.test(id)) return Promise.reject(codedError("无效的论文编号", "INVALID_ID"));
      const mode = options && options.mode === "add-only" ? "add-only" : "replace";
      const latest = latestHint(options && options.latest);
      const active = this._translationOps.get(id);
      if (!active) return this._runTranslationOp(id, mode, latest);
      if (!active.next) {
        const next = { mode, latest, promise: null, resolve: null, reject: null };
        next.promise = new Promise((resolve, reject) => {
          next.resolve = resolve;
          next.reject = reject;
        });
        active.next = next;
      } else {
        if (mode === "replace") active.next.mode = "replace";
        if (latest) active.next.latest = latest;
      }
      return active.next.promise;
    }
  }

  // Build a Saver from the user's locally encrypted Zotero Web API session.
  // File bytes are handled separately by the App's linked-file flow.
  function fromSession(session, bridge) {
    if (
      !session ||
      !session.apiKey ||
      !session.userId ||
      typeof ZoteroClient === "undefined"
    ) {
      return null;
    }
    return new Saver(new ZoteroClient(session.apiKey, session.userId), bridge);
  }

  global.ZoteroSave = { fromSession, Saver, ROOT_COLLECTION_NAME, TRANSLATION_TAG };
})(window);
