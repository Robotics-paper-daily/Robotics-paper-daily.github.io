// Shared helpers for the manual "已读" checkbox at the END of a paper note.
// The note ends with a clickable Obsidian task line:  - [ ] ✅ 已读
// Toggling it in Obsidian (or in the app) flips [ ] ↔ [x]; it lives in the note
// so it syncs with the user's Obsidian sync. The app reads it to mark cards and
// can write it back. Pure string helpers — used by vault-scan.js (read) and
// main.js (write), and unit-tested.

// Matches the read-checkbox line: "- [ ] ✅ 已读" / "- [x] 已读" (emoji optional).
const READ_RE = /^[ \t]*-[ \t]*\[([ xX])\][ \t]*(?:✅[ \t]*)?已读[ \t]*$/m;

function isReadChecked(text) {
  const m = (text || "").match(READ_RE);
  return !!(m && (m[1] === "x" || m[1] === "X"));
}

// Return the note text with the 已读 checkbox set to `read`. Flips an existing
// checkbox in place; if none exists, appends one (under a rule) at the very end.
function setReadInNoteText(text, read) {
  const line = `- [${read ? "x" : " "}] ✅ 已读`;
  if (READ_RE.test(text || "")) return (text || "").replace(READ_RE, line);
  const base = (text || "").replace(/\s*$/, "");
  return `${base}\n\n---\n${line}\n`;
}

// The LAST read-checkbox line of a note: { index, line, checked }, or null.
// `index` is the offset of the line start and `line` the line without its
// line ending, so a writer can patch exactly that line.
function lastReadMatch(text) {
  let last = null;
  for (const match of String(text || "").matchAll(new RegExp(READ_RE.source, "gm"))) last = match;
  return last ? { index: last.index, line: last[0], checked: last[1] === "x" || last[1] === "X" } : null;
}

// The 已读 line the whole App reads and writes is the last one that starts
// within the note's last READ_TAIL_BYTES bytes, where the note template puts
// it. The reader, the vault scan and the writer all use this one rule, so a
// line further up (an example in a code block, an older line above an
// appendix) never makes them disagree.
const READ_TAIL_BYTES = 4096;

// `tail` holds the note's last READ_TAIL_BYTES + 1 bytes, or the whole note
// when it is shorter; the extra byte shows whether the window starts a line.
// Returns true or false for the line in the window, or null when there is none.
function readStateOfTail(tail) {
  const bytes = Buffer.isBuffer(tail) ? tail : Buffer.from(String(tail || ""), "utf8");
  let start = 0;
  if (bytes.length > READ_TAIL_BYTES) {
    start = bytes.length - READ_TAIL_BYTES;
    if (bytes[start - 1] !== 0x0a) {
      // The window begins inside a line that started before it.
      const newline = bytes.indexOf(0x0a, start);
      if (newline < 0) return null;
      start = newline + 1;
    }
  }
  const match = lastReadMatch(bytes.subarray(start).toString("utf8"));
  return match ? match.checked : null;
}

module.exports = { isReadChecked, setReadInNoteText, lastReadMatch, readStateOfTail, READ_RE, READ_TAIL_BYTES };
