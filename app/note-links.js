// Shared link grammar of the in-app note reader.
//
// Loaded by the main process (note-view.js collects the targets a note
// references and resolves them inside the vault) and by the reader page
// (note-render.mjs looks every link up under the same key). Both sides must
// derive identical keys, so every rule lives in this one file.
//
// UMD: `module.exports` in Node, `window.PRNoteLinks` as a classic script.
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module && module.exports) module.exports = api;
  else root.PRNoteLinks = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_INNER = 512; // characters inside [[…]] or (…)
  const MAX_TARGETS = 1000; // distinct link targets collected per note

  const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
  const TEXT_EXT = new Set(
    (
      "py ipynb yaml yml json jsonl toml ini cfg conf sh bash zsh bat ps1 c h cc cpp cxx hpp hh cu cuh cs java kt " +
      "scala js mjs cjs ts tsx jsx rs go rb lua m r jl swift sql tex bib sty cls txt log csv tsv patch diff rst " +
      "cmake proto gradle mk"
    ).split(" ")
  );
  // Known types the reader never serves. Anything not listed in one of the
  // sets is treated as a note name ("Model-R1.5" is a note, not a ".5" file).
  const UNSUPPORTED_EXT = new Set(
    (
      "svg html htm xhtml mhtml xml zip tar gz tgz bz2 xz 7z rar exe dll msi com scr lnk bmp tif tiff ico heic " +
      "avif mp4 mov avi mkv webm mp3 wav flac ogg doc docx xls xlsx ppt pptx npy npz pt pth ckpt bin pkl h5 " +
      "hdf5 onnx safetensors canvas excalidraw"
    ).split(" ")
  );

  // Fresh regexes per call: a shared /g regex would carry lastIndex around.
  const wikilinkRe = () => /(!?)\[\[([^\[\]\r\n]{1,512})\]\]/g;
  // One level of balanced parentheses is part of the destination, as in
  // markdown-it: [x](a(1).md). The two alternatives start differently, so the
  // scan stays linear.
  const mdLinkRe = () => /\]\(\s*<?((?:[^()\s>]|\([^()\s>]{0,512}\)){1,512})>?\s*\)/g;

  // "a/b#Heading|alias" -> parts. `embed` (a leading "!") turns an alias such
  // as "600" or "600x400" into a size.
  function parseWikiInner(inner, options) {
    const embed = !!(options && options.embed);
    const text = String(inner == null ? "" : inner);
    let target = text;
    let alias = "";
    const bar = text.indexOf("|");
    if (bar !== -1) {
      target = text.slice(0, bar);
      // Inside tables the pipe is written "\|".
      if (target.endsWith("\\")) target = target.slice(0, -1);
      alias = text.slice(bar + 1).trim();
    }
    let path = target;
    let sub = "";
    const hash = target.indexOf("#");
    if (hash !== -1) {
      path = target.slice(0, hash);
      sub = target.slice(hash + 1).trim();
    }
    const pageMatch = /^page=([1-9]\d{0,4})$/.exec(sub);
    let width = null;
    let height = null;
    if (embed) {
      const size = /^(\d{1,4})(?:x(\d{1,4}))?$/.exec(alias);
      if (size) {
        width = Number(size[1]);
        height = size[2] ? Number(size[2]) : null;
        alias = "";
      }
    }
    return { path: path.trim(), sub, alias, page: pageMatch ? Number(pageMatch[1]) : null, width, height };
  }

  // The lookup key of a link target. "" means "this note".
  function targetKey(path) {
    let key = String(path == null ? "" : path).trim().replace(/\\/g, "/");
    key = key.replace(/\/{2,}/g, "/");
    while (key.startsWith("./")) key = key.slice(2);
    return key;
  }

  // A markdown link destination -> { key, sub }, or null when it is not a
  // relative file link (any scheme, "#…", "/…", "//…").
  function parseHref(href) {
    const raw = String(href == null ? "" : href).trim();
    if (!raw || raw.length > MAX_INNER) return null;
    if (raw.startsWith("#") || raw.startsWith("/") || raw.startsWith("\\")) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) return null;
    const hash = raw.indexOf("#");
    const decode = (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    };
    const key = targetKey(decode(hash === -1 ? raw : raw.slice(0, hash)));
    if (!key) return null;
    return { key, sub: hash === -1 ? "" : decode(raw.slice(hash + 1)).trim() };
  }

  function hrefKey(href) {
    const parsed = parseHref(href);
    return parsed ? parsed.key : null;
  }

  // Every distinct target key a note references, in order of first use.
  function collectTargets(text) {
    const source = String(text == null ? "" : text);
    const keys = [];
    const seen = new Set();
    let truncated = false;
    const add = (key) => {
      if (!key || seen.has(key)) return;
      if (keys.length >= MAX_TARGETS) {
        truncated = true;
        return;
      }
      seen.add(key);
      keys.push(key);
    };
    for (const match of source.matchAll(wikilinkRe())) {
      add(targetKey(parseWikiInner(match[2], { embed: match[1] === "!" }).path));
    }
    for (const match of source.matchAll(mdLinkRe())) add(hrefKey(match[1]));
    return { keys, truncated };
  }

  function extensionOf(key) {
    const name = String(key || "").split("/").pop();
    const dot = name.lastIndexOf(".");
    if (dot <= 0) return "";
    const ext = name.slice(dot + 1).toLowerCase();
    return /^[a-z0-9]{1,12}$/.test(ext) ? ext : "";
  }

  function insideCodeFolder(key) {
    const parts = String(key || "").split("/");
    return parts.slice(0, -1).some((part) => part.toLowerCase() === "code");
  }

  // note | image | pdf | text | unsupported
  function classifyKey(key) {
    const ext = extensionOf(key);
    if (IMAGE_EXT.has(ext)) return "image";
    if (ext === "pdf") return "pdf";
    if (ext === "md") return insideCodeFolder(key) ? "text" : "note";
    if (TEXT_EXT.has(ext)) return "text";
    if (UNSUPPORTED_EXT.has(ext)) return "unsupported";
    // No extension, or something that only looks like one.
    return !ext && insideCodeFolder(key) ? "text" : "note";
  }

  return Object.freeze({
    MAX_INNER,
    MAX_TARGETS,
    classifyKey,
    collectTargets,
    extensionOf,
    hrefKey,
    insideCodeFolder,
    mdLinkRe,
    parseHref,
    parseWikiInner,
    targetKey,
    wikilinkRe,
  });
});
