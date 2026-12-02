# v0.4.0

[English release notes](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/RELEASES_NOTES.md)

PaperReader v0.4.0 新增本地全文 LaTeX 论文翻译、支持双栏 PDF 对照的应用内笔记阅读页、中文译文同步挂载 Zotero 等功能，并集中改进了 Codex 精读队列重试、Zotero 文献库增量同步和每日论文抓取的稳定性。

## 更新与优化内容

- 本地全文论文翻译（`翻译`）：自动下载 arXiv LaTeX 源码包，保留公式、图表、引用结构，将正文段落发往本机模型网关（如 magpie、Ollama、LM Studio）或自定义 OpenAI 兼容接口翻译，再调用本地 XeLaTeX 编译中文 PDF。单段编译报错时会保留英文原文，后续可点 `补译` 单独重翻未译段落；内置阅读页支持单看中文或与原版 PDF 左右同步滚动对照。
- 应用内笔记阅读页（`读笔记` / `笔记`）：精读生成或笔记库已有的 Markdown 笔记可直接在软件标签页内打开，支持本地配图、KaTeX 公式、Mermaid 流程图、目录跳转、页内查找、直接切换末尾「已读」复选框，也可在侧栏并排打开原文或中文译文 PDF。按住 Ctrl/⌘ 或 Shift 点击按钮（或点工具栏入口）仍可调用 Obsidian 打开，并改为按文件绝对路径定位，避免同名笔记库串库。
- Zotero 译文挂载与增量同步：翻译完成后可将 `<id>.zh.pdf` 复制到 OneDrive 附件目录并挂入受管 Zotero 条目下，旧译文若已有 Zotero 批注则保留不覆盖。保存论文后的文献库刷新改为增量同步，不再每次全库重扫，同时限制 Zotero API 并发请求数、遵循 `Backoff` 与 `Retry-After` 退避要求，并对偶发服务端报错和停滞的 PDF 下载做自动重试。
- Codex 运行环境与精读队列容错：本机存在多个 Codex 版本时自动优先选用最新版，兼容自定义中转与本地网关并按来源列出可选模型，补齐 Windows 沙箱配置以避免非交互模式下无法写入笔记。上游拒绝某个模型时会自动尝试备选模型；遇到网络断连、5xx 或网关空 400 报错时按退避间隔自动重试，遇到 429 限流时临时下调队列并发；修复含 `$` 公式文本注入日报脚本时的字符替换损坏，并在设置页增加脱敏诊断日志 `diagnostics.log` 目录入口。
- 每日 arXiv 抓取容错：当 `export.arxiv.org/api/query` 返回 403 或请求失败时，自动切换至官方 OAI-PMH 接口继续抓取，并为 Stage-2 大模型评分阶段增加进度落盘，中断后重跑无需重复评分已处理完的论文。

## 测试说明

本版目前仅在 Windows 10/11 x64 本机完成了功能与安装测试；macOS（Apple Silicon 与 Intel）DMG 已通过 CI 测试套件、最低系统版本检查、ad-hoc 签名校验和 DMG 挂载检查，但本轮尚未在 Mac 实机上单独重跑完整交互流程。

## 下载

从 [v0.4.0 Release](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/releases/tag/v0.4.0) 下载对应系统的安装包和 `SHA256SUMS.txt`：

- `PaperReader-0.4.0-arm64.dmg`：Apple Silicon Mac，macOS 12 或更高版本。
- `PaperReader-0.4.0-x64.dmg`：Intel Mac，macOS 12 或更高版本。
- `PaperReader-0.4.0-x64-Setup.exe`：Windows 10/11 x64，按当前用户安装，可自选安装目录。
- `SHA256SUMS.txt`：以上三份安装包的 SHA-256 校验值。

打开安装包前请先核对 `SHA256SUMS.txt`。三份安装包均未签名，macOS 版本也未做 Apple 公证，首次启动可能被系统拦截。校验值用于确认文件未损坏，不能替代代码签名。校验命令、首次启动步骤和配置说明见[安装指南](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/app/README_ZH.md)。

## 升级

新版本需手动覆盖安装。macOS 用户请先退出 PaperReader，校验新版后替换 `/Applications` 中的应用；设置、日报缓存、本地译文和加密凭据保存在 `~/Library/Application Support/PaperReader/`，升级时保留该目录即可。

Windows 用户请退出 PaperReader，直接运行 `PaperReader-0.4.0-x64-Setup.exe` 覆盖安装。`%APPDATA%\PaperReader\` 下的用户数据在覆盖升级和卸载时均会保留。

如果移动过 OneDrive 目录或切换过 Zotero 配置，继续保存论文前请先到 PaperReader 设置页核对链接附件目录。

> **v0.2 用户请注意：**请撤销并重新生成所有曾存入旧版加密网页凭据包的 Zotero API key 和 WebDAV 密码。早期 Git 历史中可能仍保留旧凭据包，升级软件不会使旧密钥失效。

## 使用限制

- 暂不支持 Windows arm64 和 Linux。
- 本地全文翻译需要本机安装包含 `xelatex`、`bibtex` 和 `ctex` 宏包的 TeX 发行版（TeX Live 或 MiKTeX），且仅适用于提供了 LaTeX 源码的 arXiv 论文，纯 PDF 投稿无法通过此流程编译。
- Windows 的链接附件目录必须位于当前登录账号的 OneDrive 文件夹内并开启“文件随选”（Files On-Demand），通过本机同步状态检查后才会写入 Zotero 元数据。
- 若 PDF 写入本地目录后 Zotero 接口报错，文件可能留在 OneDrive 中，排错后重试即可；移除受管 Zotero 条目不会删除 OneDrive 里的 PDF。
- AI 精读需单独安装并登录对应命令行工具，并配置带 PyMuPDF 的 Python 3，可用模型与额度取决于对应账号。

凭据保存、AI 权限边界与数据处理细节见[安全说明](https://github.com/Robotics-paper-daily/Robotics-paper-daily.github.io/blob/main/SECURITY_ZH.md)。
