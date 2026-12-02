# PaperReader v0.4.0

[中文版本](README_ZH.md) · [Windows roadmap](../docs/WINDOWS_ROADMAP.md) · [Security](../SECURITY.md)

PaperReader is the desktop companion to Robotics Daily Papers. Browse daily reports, save papers and translated PDFs to Zotero, translate arXiv LaTeX papers locally, and create or read Obsidian notes inside the app. The public website provides read-only reports; Zotero, local translation, and note-writing controls are available in the desktop app.

v0.4.0 is available on [GitHub Releases](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/releases/tag/v0.4.0):

| Platform | Installer |
|---|---|
| macOS 12+, Apple Silicon (M1 and newer) | `PaperReader-0.4.0-arm64.dmg` |
| macOS 12+, Intel | `PaperReader-0.4.0-x64.dmg` |
| Windows 10 and Windows 11, `x64` | `PaperReader-0.4.0-x64-Setup.exe` |

The release also includes `SHA256SUMS.txt`. Functional changes in v0.4.0 were tested locally on Windows 10/11 `x64`; the macOS DMGs pass CI tests and binary/DMG audits without separate physical-Mac workflow testing in this cycle. Windows `arm64` and Linux installers are not available.

## Download and install

Download the installer for your machine and `SHA256SUMS.txt` from the release above. Both macOS installers are unsigned and unnotarized; the Windows installer has no Authenticode signature. SHA-256 checks detect a damaged or mismatched download, but do not replace code signing or establish authenticity if the release channel is compromised.

### macOS

In Terminal, open your Downloads directory and run the command matching your Mac:

```bash
cd ~/Downloads
# Apple Silicon
grep 'PaperReader-0.4.0-arm64.dmg$' SHA256SUMS.txt | shasum -a 256 -c -
# Intel
grep 'PaperReader-0.4.0-x64.dmg$' SHA256SUMS.txt | shasum -a 256 -c -
```

After the check reports `OK`, open the DMG and drag PaperReader to Applications. If macOS blocks the first launch because the developer is unidentified or the app is not notarized, follow the per-app approval steps in [Troubleshooting](#troubleshooting).

### Windows

In PowerShell, open your Downloads directory and calculate the installer hash:

```powershell
Set-Location "$env:USERPROFILE\Downloads"
Get-FileHash .\PaperReader-0.4.0-x64-Setup.exe -Algorithm SHA256
```

Compare the hash with the matching line in `SHA256SUMS.txt`. Once they match, run the Setup installer and choose an installation directory. It installs for the current user. If Microsoft Defender SmartScreen warns and you trust the downloaded file, choose **More info** → **Run anyway**. These options may be unavailable on a managed device.

### Upgrading and uninstalling

PaperReader does not download or install new app versions. To upgrade, quit the app, download and verify the newer installer, then replace the existing app in Applications on macOS or run the newer Setup installer on Windows.

Settings, cached reports, and encrypted Zotero credentials are kept in `~/Library/Application Support/PaperReader/` on macOS or `%APPDATA%\PaperReader\` on Windows. Replacing the app reuses these files. Windows uninstall also preserves this directory; remove it separately only if you want to clear the local data. Your Obsidian vault and OneDrive PDFs remain in the locations you selected.

## Requirements

Reading the daily reports requires only PaperReader. To use **Add to Zotero**, install Zotero desktop and OneDrive, sign in to both, and keep them running. Windows also requires OneDrive Files On-Demand to remain enabled.

For **帮我读** (Read with AI), prepare:

- A dedicated Obsidian vault containing `.obsidian/`. Use a folder for paper notes, not your home directory or an entire `Documents` or `Downloads` directory. The vault must not overlap PaperReader's settings or cache. Codex also rejects vaults overlapping `$CODEX_HOME` or SSH directories.
- One installed and authenticated AI CLI: [OpenAI Codex CLI (`codex`)](https://developers.openai.com/codex/cli/), [Claude Code (`claude`)](https://docs.anthropic.com/en/docs/claude-code/getting-started), or an independently provided TraeCode CLI (`trae-cli` / `trae-agent`). PaperReader does not distribute or provide accounts for TraeCode CLI.
- Python 3 with PyMuPDF (`fitz`) for PDF extraction.

The app uses the login session managed by the selected CLI. It does not collect or save AI-service credentials. Available models, usage limits, and charges follow that account.

For **翻译** (local full-text translation), prepare:

- A TeX distribution with XeLaTeX and the `ctex` package: [TeX Live](https://tug.org/texlive/) (full scheme, or `tlmgr install ctex`) or [MiKTeX](https://miktex.org/). PaperReader finds `xelatex` on `PATH` and in the standard TeX Live/MiKTeX locations; you can also choose its `bin` folder in Settings.
- An OpenAI-compatible chat API. A local gateway such as magpie (`127.0.0.1:3425`), Ollama (`11434`) or LM Studio (`1234`) is detected automatically; any other endpoint (with an optional API key) can be entered in Settings.

### Python on macOS

Create an isolated environment:

```bash
python3 -m venv "$HOME/.paperreader-python"
"$HOME/.paperreader-python/bin/python3" -m pip install 'PyMuPDF>=1.24,<2'
"$HOME/.paperreader-python/bin/python3" -c 'import fitz; print(fitz.VersionBind)'
```

In PaperReader settings, select this environment's `python3` under **Python 3 解释器** (Python 3 interpreter). To use automatic detection instead, add `$HOME/.paperreader-python/bin` to your login-shell `PATH` and restart PaperReader.

### Python on Windows

Install Python 3 and its `py` launcher from [python.org](https://www.python.org/downloads/), then run in PowerShell:

```powershell
py -3 -m venv "$env:USERPROFILE\.paperreader-python"
& "$env:USERPROFILE\.paperreader-python\Scripts\python.exe" -m pip install "PyMuPDF>=1.24,<2"
& "$env:USERPROFILE\.paperreader-python\Scripts\python.exe" -c "import fitz; print(fitz.VersionBind)"
```

Select that `python.exe` under **Python 3 解释器** in PaperReader settings. When the field is empty, the app tries `py -3`, `python`, and `python3` in order. It rejects Microsoft Store launch stubs and requires the detected interpreter to import PyMuPDF successfully.

## First-run setup

PaperReader currently uses Chinese interface labels. The steps below quote those labels with English explanations.

### Zotero and OneDrive

1. Sign in to Zotero desktop with the personal-library account you will use in PaperReader. Enable Zotero Sync and complete one manual sync.
2. Start OneDrive and wait until it is signed in and syncing.
3. In Zotero, open **Settings → Advanced → Files and Folders**. Set **Linked Attachment Base Directory** to a dedicated folder inside OneDrive, such as `OneDrive/Zotero-Attachments`.
4. Open [Zotero's key creation page](https://www.zotero.org/settings/keys/new). Create a private 24-character API key with personal-library read and write access.
5. Open PaperReader settings, paste the key into **Zotero API Key**, and choose **验证并安全保存** (Verify and securely save) or **保存全部设置** (Save all settings). The user ID is detected from the key; you do not need to enter it.
6. Check **Zotero 链接附件基准目录** (Zotero linked attachment base directory). If the app has not filled it in, select the same OneDrive folder configured in Zotero.

The folder must be within the current OneDrive account's local sync directory and match Zotero's active profile. PaperReader checks the actual resolved path, including links and aliases, before writing. After moving the folder or switching Zotero profiles, confirm the path again.

Zotero credentials are encrypted using the operating system's secure-storage facility: Keychain-backed storage on macOS and DPAPI on Windows. If encryption is unavailable, the app refuses to save the key. The settings page does not reveal a saved key; leaving the field blank keeps it unchanged.

If you used the retired v0.2 browser integration, revoke any Zotero key or WebDAV password saved in that integration before entering replacement credentials.

### Obsidian and AI reading

1. Select your paper-note vault under **Obsidian 笔记库路径** (Obsidian vault path).
2. Choose **Codex**, **Claude**, or **Trae** under **本地 AI CLI**. The app detects an installed CLI; use the file picker if detection fails.
3. Complete login in the selected CLI's own terminal interface.
4. Select a Python interpreter as described above, then choose **重新检测** (Check again).
5. Once the required checks pass, choose **保存全部设置** (Save all settings).

On first setup, discovery prefers Codex, then Claude, then Trae. It preserves a provider you have already selected. The `paper-reading` skill is bundled with the app; you do not need to install it in the vault.

For notes across devices, use either a vault in OneDrive or a vault outside OneDrive with Obsidian Sync. Do not use both synchronizers on the same vault. Keep Zotero's linked-PDF directory outside the vault, and wait for sync to finish before editing the same note on another device.

## Saving papers to Zotero

Choose **Add to Zotero** on a paper card or search result, or enter an arXiv link. PaperReader downloads and validates the PDF, checks local OneDrive file state, and creates the Zotero item and linked attachment. Zotero syncs the library record; OneDrive syncs the PDF. Wait for PaperReader's final success, then sync Zotero desktop to see the new item.

On Windows, the current check only tests the local reparse-point attribute. It does not prove that the PDF has finished uploading, has no cloud conflict, or is available on another device. Confirm synchronization in OneDrive before relying on cross-device access; further real-device validation is tracked in the [Windows roadmap](../docs/WINDOWS_ROADMAP.md).

The Zotero PDF/OneDrive queue has a fixed concurrency of **4**. Additional papers wait in submission order (FIFO), including batches larger than ten. Repeated requests for the same paper operation are merged while queued or running. This queue is independent of AI reading concurrency.

Cards and search results are saved under `Daily Paper/<report date>`. Manually entered arXiv links use `Daily Paper/<arXiv first-published date>`, which may differ from the day you save the paper.

If a save fails after the PDF is written to the OneDrive folder, leave that file in place and retry the same paper. PaperReader can reuse the validated file and reconcile an existing Zotero item. A PDF appearing in OneDrive alone does not mean the complete save succeeded.

PaperReader also checks the personal library for existing arXiv papers. Existing items are shown as **In Zotero**, **已在库中**, or **已在 Zotero** (Already in Zotero), depending on the view, without creating another copy. Repair and removal are available only for items with the `paperreader-managed-v1` tag that still belong to the `Daily Paper` collection tree. Legacy or manually created items without that tag remain read-only in PaperReader, even when they are inside that tree.

Removing an eligible item deletes its Zotero record and linked-attachment records. It leaves the PDFs in OneDrive.

PaperReader can also keep a paper's Chinese translation in the same Zotero item. When a local translation finishes for a paper that is already in Zotero, or when you add a paper that already has one, PaperReader copies the Chinese PDF into the same OneDrive folder as `<arXiv id>.zh.pdf` (for example `2611.10967v1.zh.pdf`) and adds it to the item as a second linked attachment named **中文译文（PaperReader · v1）**, with the number of untranslated paragraphs when there are any. **存入 Zotero** in the sidebar or in a translation tab's toolbar does the same on demand. A newer translation, for example after **补译**, replaces the older copy in Zotero; an older copy that has annotations or notes is kept as well. Translation copies use the same fixed 4-slot FIFO queue and OneDrive checks as original PDFs, and PaperReader never deletes a file from OneDrive. Only items with the `paperreader-managed-v1` tag receive translations. To stop the automatic copies, clear **自动把中文译文存入同一个 Zotero 条目** in Settings; **存入 Zotero** still works.

Many saves at once are expected. PaperReader keeps at most three Zotero requests in flight, pauses when Zotero asks it to slow down (`Backoff` or `Retry-After`), and retries reads and failed requests a few times before it reports an error. After its own saves it fetches only what changed in the library instead of reading the whole library again. A PDF download that stalls for a minute is retried up to three times; a slow but steady download is not cut off. If storing a translation copy fails, PaperReader tries again after 30 seconds, 2 minutes and 8 minutes; meanwhile the button reads **重试存入 Zotero** and a click retries at once. A little after startup, PaperReader also checks the last two weeks' translations and adds any copy that is missing from its paper's Zotero item.

## Reading papers and opening notes

Choose **帮我读** on a paper card to start an AI reading task. Progress appears in the app. The resulting folder, `<vault>/<date>/<title>/`, normally contains a Markdown note, the original PDF, and extracted figures. When the paper provides an open-source implementation, the task also downloads relevant source files.

When the task finishes, the card shows **读笔记** (Read note); a paper that already has a note shows **笔记** (Note). Both open the note in a reader tab inside PaperReader, as do **阅读笔记** in the sidebar, **笔记** in the search panel, and **笔记** in the toolbar of a translation tab. To open the note in Obsidian instead, hold Ctrl (⌘ on macOS) or Shift while clicking the card button, or choose **在 Obsidian 中打开** in the reader tab. Obsidian remains where notes are stored, synced and edited; the reader only displays them.

The reader shows the note with its figures, formulas, Mermaid flowcharts, callouts and tables, together with a table of contents and a find bar (Ctrl/⌘+F). Links to other notes open in the same tab; use back and forward to return. **原文 PDF** and **中文译文** open the paper's PDF from the note folder, or its local Chinese translation, in a side pane next to the note. Obsidian features that the reader does not support, such as raw HTML, embedded notes (`![[note]]`) and Dataview queries, are shown as plain text with a hint to open the note in Obsidian. The reader remembers your reading position, text size and pane width.

To mark a paper as read, choose **标为已读** in the reader tab or on the card, or check the final `- [ ] ✅ 已读` checkbox in Obsidian so it becomes `- [x]`. PaperReader changes only that checkbox in the file. If the note is being changed at the same moment, for example by Obsidian or a sync, PaperReader stops and asks you to try again instead of overwriting it. Only this checkbox changes the card to **✓ 已读**; generating or opening the note does not mark it read.

Temporary extraction files are stored outside the vault in PaperReader's `paper-cache/` directory and cleaned after the task. Completed notes, PDFs, figures, and downloaded source files stay in the vault and sync with it.

When a reading task fails because the network or the model service briefly stops answering (a dropped connection, a 5xx answer, or a gateway's bare **400 Bad Request**), PaperReader queues it again after 45 seconds, then 3 and 8 minutes, and the sidebar shows the countdown. A bare 400 is retried at most twice. Several such failures close together pause the whole reading queue for a minute. A 429 still cools the queue down and lowers its parallelism, and a used-up account quota still ends the task.

## Translating papers

Choose **翻译** on a paper card to translate the whole paper into Chinese on this computer. The task downloads the paper's LaTeX source from arXiv, splits it into paragraphs, captions, headings and the title, and sends only that prose to the configured model API. Formulas, citations, references, labels, URLs, tables and code never reach the model: they are replaced by numbered tags and restored exactly afterwards. A translated paragraph whose tags do not come back intact keeps its English text. The translated source is then compiled with XeLaTeX and `ctex`, so the Chinese PDF keeps the paper's own layout, equations, figures and bibliography. When XeLaTeX reports an error caused by a translated paragraph, that paragraph is reverted to English and the PDF is rebuilt.

Progress appears in the sidebar with a **译** tag, and a task can be cancelled there. When it finishes, the card shows **译文**; it opens a reader tab with the Chinese PDF, next to arXiv's original when the window is wide enough (translation on the left). The reader can show 译文, 原文 or 对照 and remembers whether you last chose 译文 or 对照; it can also swap the two sides and keep them scrolling together. **用系统阅读器打开** opens the Chinese PDF in your default PDF app. In the sidebar, **文件夹** shows the saved files and **删除** removes a translation.

If the model keeps failing on some paragraphs, the paper still finishes with those paragraphs in English, and the card says how many (for example **译文（3 段未译）**). **补译**, next to the card button or in the sidebar, translates only those paragraphs again; the rest come from the cache. Papers that cannot be translated show the reason on the card (**无源码** for PDF-only papers, **无法编译·重试** when the original LaTeX does not compile with your TeX). When the model API stops answering, the task pauses and tries again after 15 and 30 seconds, then after 1, 2 and 2 minutes, and the card says **接口暂时不可用**; it stops with **接口不可用·重试** only when the API has not answered for about six minutes. A task that fails on the network, a rate limit or an unreachable API is queued once more about two minutes later, and the paragraphs already translated are reused. If arXiv's PDF could not be downloaded together with the translation, PaperReader fetches it again in the background. Text in files that a paper loads inside a command's argument, such as a teaser figure inside `\twocolumn[...]`, stays in English.

Translations are stored per arXiv version in PaperReader's `translations/` folder (in the app's settings directory), together with arXiv's PDF and a cache of translated paragraphs, and are kept until you delete them (**删除** in the sidebar, or delete the folder). A typical paper takes 2–5 minutes. Papers that arXiv provides only as PDF, without LaTeX source, cannot be translated this way. The public website keeps its **翻译 (hjfy)** link to hjfy.top.

## Settings

AI reading concurrency defaults to `10` and can be set from 1–16. It is independent of the fixed Zotero PDF queue. Lower it if your AI account reaches a usage limit or tasks often wait for capacity. A single read is stopped after 30 minutes.

| Setting | Default | Meaning |
|---|---|---|
| `provider` | Codex; first setup detects available CLIs | AI service used for reading |
| `vaultPath` | Detected when possible | Obsidian note destination |
| `zoteroLinkedAttachmentRoot` | Detected when possible | OneDrive folder configured in Zotero |
| `zoteroAttachTranslation` | `true` | Copy a finished Chinese translation into the paper's Zotero item as a second linked attachment |
| `codexPath`, `claudePath`, `traePath` | Detected | Optional CLI executable paths. An empty `codexPath` uses the newest Codex found on this machine (PATH, npm global, the Codex desktop app's managed CLI, standalone); Settings flags an explicit path that is older than another install |
| `pythonPath` | Detected | Python interpreter with PyMuPDF installed |
| `codexModel` | Empty | Settings lists the models the current upstream offers Codex, grouped by provider so the same model name from different providers stays distinct: a gateway that `config.toml` sets with `openai_base_url` (magpie serves the models picked for Codex there), a relay's `/models`, or Codex's own `models_cache.json`. Empty follows Codex's own default `model` from `config.toml` when the upstream offers it, else the top listed model. A name the upstream does not list falls back to that list, and a run the upstream still rejects as unsupported moves on to the next listed model. A 429 from the upstream cools the job down and retries up to three times while the queue temporarily halves its parallelism; relay runs also get a larger Codex retry budget |
| `codexReasoningEffort` | Empty | Settings offers only the levels the chosen model supports. Empty uses Codex's own `model_reasoning_effort` for its default model, else `high` when the model supports it; a level the model does not offer is clamped to the nearest one it does |
| `model` | `sonnet` | Claude model alias |
| `maxBudgetUsd` | `0` | Claude per-read budget in USD; `0` disables the cap |
| `traeModel` | `gpt-5.4` | Trae model; refresh its available models in settings |
| `traeBackendVariant` | `max` | Trae context mode |
| `traeReasoningEffort` | `ultra` | Trae reasoning effort |
| `concurrency` | `10` | Simultaneous AI reads, from 1–16 |
| `liveBase` | Project GitHub Pages URL | Daily report source; empty uses offline content |
| `translateBaseUrl` | Empty | OpenAI-compatible API for **翻译**. Empty detects a local gateway (magpie, Ollama, LM Studio, vLLM, llama.cpp). An optional API key is saved separately with operating-system encryption, never in `config.json` |
| `translateModel` | Empty | Translation model from the endpoint's `/models` list. Empty picks a fast model such as Claude Haiku when the endpoint offers one |
| `translateEffort` | Empty | `reasoning_effort` sent with each request (`minimal`–`high`); empty uses the endpoint default |
| `translateConcurrency` | `6` | Parallel translation requests per paper, from 1–16. Up to two papers are translated at once |
| `translateTexDir` | Empty | TeX `bin` folder containing `xelatex`; empty searches `PATH`, TeX Live and MiKTeX |

Switching providers preserves each provider's settings. Codex tasks do not load your personal `config.toml`; they only follow its default `model`, `model_reasoning_effort` and `openai_base_url`, and the selected relay's connection fields. Choose any other model or reasoning effort in PaperReader.

## Privacy and permissions

AI reading sends paper content, prompts, and generated context to the selected AI service through its CLI. Its own terms also govern diagnostics and account usage. PaperReader does not collect AI login credentials or include analytics or telemetry. Report retrieval and Zotero saving connect to the report website, arXiv, Zotero, and OneDrive.

Codex tasks can read the required runtime, bundled skill, Python environment, selected vault content outside `.obsidian`, and app reading cache. They can write the allowed vault content and cache, and access the network. Task commands cannot read `$CODEX_HOME`, SSH files, PaperReader settings, or unrelated home-directory files; `.obsidian` settings and plugins are excluded from both reading and writing. Codex itself still uses its existing CLI login. This permission configuration is a beta additional safeguard, not a complete operating-system security boundary.

Claude and Trae use their own non-interactive modes with permission prompts bypassed. They do not receive the same file-access restrictions as Codex. Use a dedicated vault and only run tasks with a CLI account you trust.

Published report pages cannot access Zotero credentials or write directly to your files. Papers, PDFs, web pages, and linked repositories are still untrusted inputs; stop a reading task if its commands or output are unrelated to paper analysis. See the [security policy](../SECURITY.md) for implementation details and vulnerability reporting.

**翻译** sends the paper's prose (not its formulas or references) to the configured model API; with a remote endpoint that text leaves this computer. LaTeX sources are untrusted: they are unpacked into a fresh folder with path, link and size checks, and compiled with shell escape disabled and TeX file access limited to the build folder. Downloads from arXiv are spaced at least three seconds apart. Translations are derivative works of the papers; keep them for personal use unless a paper's license allows sharing.

## Troubleshooting

- **API key rejected:** use a 24-character key with personal-library read and write access. Group-only or read-only access is insufficient. Confirm Zotero desktop uses the same account.
- **Attachment directory mismatch:** check the active Zotero profile and select the same OneDrive folder in PaperReader. A shortcut or symbolic link does not bypass this check.
- **OneDrive file-state check fails:** check that OneDrive is running, signed in, and syncing the selected directory. On Windows, keep Files On-Demand enabled. Retry after sync resumes.
- **PDF is in OneDrive but the Zotero item is missing:** wait for the app's final result. After success, sync Zotero desktop and search by arXiv ID. Check `Daily Paper/<report date>` for cards/search or `Daily Paper/<first-published date>` for manual arXiv links.
- **Item appears on zotero.org but not in Zotero desktop:** run Zotero Sync and check its sync errors.
- **Another device cannot open the linked PDF:** set Zotero's Linked Attachment Base Directory to that device's local copy of the same OneDrive folder and wait for the PDF to download.
- **A failed save left a PDF behind:** keep the file and retry the same paper. Removing a Zotero item also leaves its OneDrive PDF in place.
- **An existing item cannot be repaired or removed:** check that it has the `paperreader-managed-v1` tag and remains inside `Daily Paper`. Other items are read-only in PaperReader.
- **CLI not found or not logged in:** install and log in to the selected CLI in a terminal, then select its executable in settings. Trae requires a separately provided CLI and account.
- **`fitz` is missing:** follow the Python setup above and select that environment's interpreter. Choose **重新检测** to check it again.
- **Something was unstable:** **诊断日志** (diagnostics log) in Settings opens the folder with `diagnostics.log`, a record of failures and automatic retries of reading tasks, translations and Zotero saves. It contains no keys; check it for private paper titles or paths before you share it.
- **Notes conflict across devices:** use only one sync service for the vault and let the latest copy finish syncing before opening it elsewhere.
- **AI quota exhausted:** lower **AI 精读并发数** (AI reading concurrency), change the model, or use another configured provider. This does not change Zotero's four-task PDF queue.
- **macOS warns about an unidentified developer or missing notarization:** verify that you trust the official download, try opening it, then go to **System Settings → Privacy & Security → Open Anyway → Open**. Older macOS versions use **System Preferences → Security & Privacy**. See [Apple's instructions](https://support.apple.com/en-us/102445). These steps do not apply to damaged-app or malware warnings; do not disable Gatekeeper globally.
- **SmartScreen warns on Windows:** verify the installer, then use **More info → Run anyway** if available and you trust the file. Managed-device policy may prevent this. Do not disable SmartScreen or Defender globally.

For support, review logs or screenshots before sharing them. The app's data directory contains `config.json`, encrypted `zotero-credentials.secure.json`, cached reports in `site-cache/`, and temporary files in `paper-cache/`; do not attach the directory or your vault to a public issue without removing private information.

## Development

Run from source on macOS or Windows:

```bash
cd app
npm ci
npm test
npm start
```

The app uses Electron 43 and electron-builder 26, with versions locked in `package-lock.json`. `prestart` refreshes the bundled report snapshot. `run-windows.bat` is a source-development helper, not a product installer; use the Setup installer for normal Windows use.

Current source builds target macOS 12 and later on both architectures and use ad-hoc code signing (`mac.identity: "-"`) to seal the complete app bundle after packaging. This is not a Developer ID signature or Apple notarization; changing source alone does not replace published downloads. macOS may still require per-app first-launch approval. Do not set the identity to `null`: skipping signing leaves the packaged Electron bundle with invalid signature metadata.

After building, run `node release-audit.js --dist` on macOS. It checks the app and helper Info.plists, every bundled Mach-O deployment target, and complete signature integrity. A newer build SDK alone does not require a newer operating system. Compatibility below macOS 12 is not claimed; AI CLIs, Python/PyMuPDF, Zotero, and OneDrive must also support the user's OS. Before release, test the complete workflows on the oldest supported OS as well as a current Mac.

Build the macOS installers on macOS with `npm run dist:mac`, or the Windows installer on Windows x64 with `npm run dist:win`. The `Build PaperReader` workflow runs tests, builds and audits packages, and generates checksums. A `v*` tag also publishes the three installers and merged `SHA256SUMS.txt` to GitHub Releases. Maintainer steps are in the [release checklist](../RELEASE_CHECKLIST.md); Windows implementation and remaining work are in the [Windows roadmap](../docs/WINDOWS_ROADMAP.md).

To publish from `main`, commit and push all changes, then open **Actions → Build PaperReader → Run workflow**, select **main**, and leave **publish_release** checked. The version in `app/package.json` selects the Release: `0.4.0` replaces all three installers and the checksum manifest under `v0.4.0`; a new version creates a new Release. Both platform builds and the audits must pass. The macOS job mounts both final DMGs and verifies their contents before upload. The publication job downloads all uploaded files and checks them against this build's hashes before reporting success. Uncheck **publish_release** to generate Actions artifacts only.

Existing release tags are not moved. A build-source section in the Release notes links to the exact installer commit and Actions run; GitHub's source archives still follow the tag. Manual publication stops if `main` has advanced since the run started; start a new run from `main` in that case. Replacing release assets is not atomic: if an upload fails, the run fails and must be repeated to restore a consistent set. Immutable Releases require a new version. CI verifies binary requirements and signing, but macOS 12 full-workflow testing remains a separate release check.

| File | Role |
|---|---|
| `main.js`, `preload.js` | App lifecycle, local operations, and the report bridge |
| `renderer.js`, `shell.html` | Navigation, reading tasks, and Zotero controls |
| `report-sandbox.js`, `report-gesture.js` | Report isolation and user-action checks |
| `zotero-credentials.js`, `zotero-key-verify.js` | Credential encryption and key verification |
| `zotero-profile.js` | Zotero profile and attachment-directory detection |
| `zotero-linked-store.js`, `onedrive-cloud-verify.js` | PDF validation, local storage, and OneDrive file-state checks |
| `zotero-pdf-queue.js`, `zotero-save.js` | PDF queue and Zotero item handling |
| `job-queue.js`, `spawn-codex.js`, `spawn-claude.js`, `spawn-trae.js` | AI task scheduling and CLI adapters |
| `skill-locator.js`, `vault-scan.js`, `cache-clean.js` | Bundled skill, note detection, and temporary-file cleanup |
| `sync-site.js` | Bundled report snapshot |
