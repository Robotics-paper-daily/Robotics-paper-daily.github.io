# v0.4.0

[中文发布说明](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/RELEASES_NOTES_ZH.md)

PaperReader v0.4.0 adds local full-text LaTeX paper translation, an in-app note reader with side-by-side PDF view, translated-PDF attachment sync for Zotero, and a set of stability fixes for Codex reading queues, Zotero API sync, and daily arXiv fetching.

## Changes and improvements

- Local full-text translation (`翻译`): downloads arXiv LaTeX source archives, keeps equations, figures, tables, and citations intact while sending prose paragraphs to a local gateway (such as magpie, Ollama, or LM Studio) or any OpenAI-compatible API, and compiles a Chinese PDF locally with XeLaTeX. Paragraphs that fail TeX compilation stay in English and can be retranslated later with `补译`. Built-in tabs support reading the Chinese PDF alone or scrolling it side by side with the original PDF.
- In-app note reader (`读笔记` / `笔记`): opens generated or existing Markdown notes directly in a PaperReader tab with local figures, KaTeX math, Mermaid flowcharts, table of contents, find-in-page, read-status toggling, and an optional side pane for the original or translated PDF. Holding Ctrl/⌘ or Shift (or clicking the toolbar button) opens the note in Obsidian by file path, avoiding collisions when multiple vaults share a folder name.
- Zotero translation attachments and incremental sync: copies finished Chinese PDFs (`<id>.zh.pdf`) into the configured OneDrive attachment folder and links them under managed Zotero items, leaving older copies untouched if they already contain Zotero annotations. Library refreshes after saves now fetch incremental changes instead of rescanning the entire library, cap concurrent Zotero API requests, respect `Backoff` and `Retry-After` headers, and retry transient server errors or stalled PDF downloads.
- Codex runtime and reading queue resilience: selects the newest installed Codex binary when multiple installations exist, forwards custom relay or local gateway settings, groups available models by upstream source, and configures the Windows sandbox so non-interactive runs can write notes reliably. Rejected models fall back to the next available catalog model; transient network drops, 5xx errors, and bare gateway 400 responses retry automatically with backoff; HTTP 429 cooldowns temporarily halve queue concurrency. Also fixes `$` replacement corruption when injecting scripts into reports containing LaTeX math, and adds a credential-scrubbed `diagnostics.log` folder shortcut in Settings.
- Daily arXiv fetch failover: falls back to official arXiv OAI-PMH harvesting when `export.arxiv.org/api/query` returns HTTP 403 or fails, and saves Stage-2 LLM rating progress on disk so interrupted runs do not re-score completed papers.

## Testing note

Only the Windows 10/11 x64 build has been tested locally on a real machine for this release. The macOS Apple Silicon and Intel DMGs pass the CI test suites, minimum-OS binary checks, ad-hoc signature checks, and DMG mount audits, but have not yet gone through a separate manual end-to-end run on macOS hardware for v0.4.0.

## Downloads

Download the installer for your system and `SHA256SUMS.txt` from the [v0.4.0 Release](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/releases/tag/v0.4.0):

- `PaperReader-0.4.0-arm64.dmg`: Apple Silicon Macs, macOS 12 or later.
- `PaperReader-0.4.0-x64.dmg`: Intel Macs, macOS 12 or later.
- `PaperReader-0.4.0-x64-Setup.exe`: Windows 10/11 x64, per-user installer with configurable install directory.
- `SHA256SUMS.txt`: SHA-256 checksums for all three installers.

Check the download against `SHA256SUMS.txt` before opening it. All three installers are unsigned, and the macOS builds are not notarized, so the OS may block the first launch. A checksum catches corrupted downloads but does not replace code signing. See the [installation guide](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/app/README.md) for verification, first-launch steps, and setup.

## Upgrading

Updates are installed manually. On macOS, quit PaperReader and replace `/Applications/PaperReader.app` with the verified new build. Settings, cached reports, local translations, and encrypted credentials are kept in `~/Library/Application Support/PaperReader/`.

On Windows, quit PaperReader and run `PaperReader-0.4.0-x64-Setup.exe` over the existing installation. User data in `%APPDATA%\PaperReader\` is preserved across upgrades and uninstalls.

If you move your OneDrive folder or switch Zotero profiles, recheck the linked-attachment directory in PaperReader Settings before saving new papers.

> **For v0.2 users:** revoke and replace any Zotero API key or WebDAV password that was stored in the retired encrypted website bundle. Earlier Git history may still contain that bundle, and upgrading does not invalidate old keys.

## Limitations

- Windows arm64 and Linux are not supported.
- Local full-text translation requires a local TeX installation (TeX Live or MiKTeX) providing `xelatex`, `bibtex`, and `ctex`, and only works for arXiv papers that publish LaTeX source files rather than PDF-only uploads.
- On Windows, the linked-attachment directory must be inside the signed-in OneDrive folder with Files On-Demand enabled. PaperReader checks local sync status before creating Zotero metadata.
- If a Zotero write fails after the PDF has been copied, the file may remain in OneDrive; retry after fixing the error. Removing a managed Zotero item does not delete its linked PDFs.
- AI reading requires a separately installed and logged-in CLI plus Python 3 with PyMuPDF. Model availability and rate limits depend on your account.

See the [Security Policy](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/SECURITY.md) for credential storage, AI permissions, and data handling details.
