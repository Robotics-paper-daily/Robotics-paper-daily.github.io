"use strict";

function classifyOpenUrl(value) {
  if (typeof value !== "string" || !value) return "deny";
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? "web" : "deny";
  } catch {
    return "deny";
  }
}

// In-app reader pages that may run inside a <webview> guest. Everything else a
// guest shows is a plain http(s) page.
const TRANSLATION_VIEWER_URL_RE = /^app:\/\/local\/translate-viewer\.html\?zh=[a-f0-9]{32}&/;
const NOTE_VIEWER_URL_RE = /^app:\/\/local\/note-viewer\.html\?n=[a-f0-9]{32}$/;
// A note may link to another note (same tab), optionally at a heading.
const NOTE_VIEWER_NAV_RE = /^app:\/\/local\/note-viewer\.html\?n=[a-f0-9]{32}(?:#[^\s]{0,512})?$/;

// The only URLs a <webview> may be created for.
function isAllowedWebviewSrc(src) {
  if (typeof src !== "string") return false;
  return classifyOpenUrl(src) === "web" || TRANSLATION_VIEWER_URL_RE.test(src) || NOTE_VIEWER_URL_RE.test(src);
}

const withoutHash = (url) => String(url || "").replace(/#.*$/s, "");

// Schemes a web page may navigate to in place. Anything else (obsidian:,
// zotero:, mailto:, ms-word:, search-ms:, …) would make the operating system
// launch another program without a click, so it is denied.
const WEB_GUEST_SCHEMES = new Set(["http:", "https:", "about:", "blob:"]);

// What a guest may do when it (or a link in it) starts a navigation:
//   "allow"    - let it happen in place
//   "open-tab" - cancel it and open the target as its own web tab
//   "deny"     - cancel it
// A web page can only move between web pages (never to an app:// or file://
// page or a custom protocol), and a reader page can only reload itself, move
// between notes, or hand an http(s) link to a new tab.
function classifyGuestNavigation(currentUrl, targetUrl) {
  if (typeof targetUrl !== "string") return "deny";
  let target;
  try {
    target = new URL(targetUrl);
  } catch {
    return "deny";
  }
  const current = typeof currentUrl === "string" ? currentUrl : "";
  if (!current || current === "about:blank") {
    // Still loading its first page (e.g. a redirect of the tab's own URL).
    return isAllowedWebviewSrc(targetUrl) || NOTE_VIEWER_NAV_RE.test(targetUrl) ? "allow" : "deny";
  }
  if (/^app:/i.test(current)) {
    if (withoutHash(current) === withoutHash(targetUrl)) return "allow"; // reload
    if (/^app:\/\/local\/note-viewer\.html\?/.test(current) && NOTE_VIEWER_NAV_RE.test(targetUrl)) return "allow";
    return classifyOpenUrl(targetUrl) === "web" ? "open-tab" : "deny";
  }
  return WEB_GUEST_SCHEMES.has(target.protocol) ? "allow" : "deny";
}

module.exports = {
  NOTE_VIEWER_NAV_RE,
  NOTE_VIEWER_URL_RE,
  TRANSLATION_VIEWER_URL_RE,
  classifyGuestNavigation,
  classifyOpenUrl,
  isAllowedWebviewSrc,
};
