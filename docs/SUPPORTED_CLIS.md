# Supported CLIs

Career-ops is AI-agnostic and runs on several command-line agent tools. The core logic is shared via `AGENTS.md`, while CLI-specific nuances are handled through entry wrappers in the repository root.

| CLI | Entry File | How to Invoke |
| --- | --- | --- |
| Claude Code | `CLAUDE.md` | Interactive: `claude` (then `/career-ops`). Headless/Batch: `claude -p "prompt"` |
| Cursor | `AGENTS.md` | Interactive: open the project in Cursor and ask for `career-ops` (skill entrypoint at `.cursor/skills/career-ops/SKILL.md`) |
| Codex | `CODEX.md` (see [`docs/CODEX.md`](CODEX.md)) | Interactive: `codex` (then use plain text). Headless/Batch: `codex exec "prompt"` |
| OpenCode | `OPENCODE.md` | Interactive: `opencode` (then `/career-ops`). Headless/Batch: `opencode run "prompt"` |
| Antigravity CLI | `AGENTS.md` | Interactive: `agy` (then `/career-ops`). Headless/Batch: `agy -p "prompt"` |
| Grok Build CLI | `AGENTS.md` | Interactive: `grok` (then `/career-ops`). Headless/Batch: `grok -p "prompt"` |
| Qwen | `AGENTS.md` | Interactive: `qwen`. Headless/Batch: `qwen -p "prompt"` |
| Kimi | `KIMI.md` | Interactive: `kimi` |
| GitHub Copilot CLI | `AGENTS.md` | Headless/Batch: `copilot -p "prompt"` |
| Qoder CN | — (not verified as an entrypoint) | Headless/Batch: `qoderclicn -p "prompt"` (the CN build's binary; the dashboard drives it over `--output-format stream-json`, see [ADR-0052](adr/0052-qoder-cn-stream-json-engine.md)) |
| CodeBuddy | — (not verified as an entrypoint) | Headless/Batch: `codebuddy -p "prompt"` (the dashboard drives it over `--output-format stream-json`, see [ADR-0053](adr/0053-codebuddy-cli-engine-and-vendor-bundle-discovery.md)). Ships as an extensionless `#!/usr/bin/env node` script in both of its channels — the vendor's own installer (`%USERPROFILE%\AppData\Local\codebuddy\bin`) and the copy WorkBuddy bundles inside its install tree — so the dashboard resolves it and runs it through the interpreter. Permissions travel as `--settings`, not as tool flags: the flag forms were measured to fail here |
| 千问办公 (QwenWorkCN) | — (dashboard-driven only) | 引擎 id `qwenwork`。自动发现其安装目录里的 qwen-code 运行时（`…/resources/agent-sdk/components/qwencode/<ver>/runtime/qwen-code/cli.js`，安装根默认 `F:\QwenWorkCN`，也可用 `QWENWORK_HOME` 指定），经 OpenAI 兼容的千问办公 MaaS 派发：先用本机登录态（Electron safeStorage 加密，解密仅在内存进行、不解明文落盘）向 `gateway.qwenwork.cn/api/desktop-sessions` 铸造 access key，再以 `OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL` 注入内置 qwen-code。模型目录取自同账号的 `api/desktop/chat-modes`。`--approval-mode auto-edit` 允许落盘（evaluate/pdf 写报告），shell 仍被审批挡住、headless 下不可用。多账号：配置页「千问办公账号」面板按登录态快照管理账号（千问办公 2.9.4 起强制 userData 必须是 `%APPDATA%\QwenWorkCN`，带 `--user-data-dir` 多开会启动失败）。先在千问办公里登录目标账号，再点「保存当前登录为账号」，把 `Local State` 与 `auth-v2.dat` 复制到 `data/qwenwork-homes/<id>/`；同一用户名重复保存只更新登录态。默认账号直接用 `%APPDATA%\QwenWorkCN`，跟随当前登录、不可移除。面板头部「打开千问办公」拉起官方单实例（不带 `--user-data-dir`），列表里切换「使用中」账号即可换账号评估；快照过期会显示「已过期」，重新登录后再保存一次。账号登记表只存别名，不回显 token。切换当前账号后模型目录随之刷新，评估、批量菜单也能按次选账号 |
| CodeArts（码道 CLI） | — (dashboard-driven only) | Headless/Batch: `codearts run "prompt"`（引擎 id `codearts`）。华为云 AK/SK 经环境变量 `CODEARTS_CLI_AK` / `CODEARTS_CLI_SK` 授权（浏览器登录只在 TUI 生效）。worker 路径用 `codearts run --format json --auto`，事件流与 OpenCode 同形；只读 kind（pdf / research）自动加 `--agent career-ops-ro`（只启用 read/list/glob/grep/webfetch，代理定义由运行时写进 CLI 配置）。官方安装脚本的真 exe 在 `~/.codeartsdoer/installers/bin`；装在别处时在配置页「指定目录」填 `<安装根>\bin`（例如 `D:\tools\codearts-cli\bin`）。多账号：配置页上传华为云 credentials.csv 新增账号（别名可空，默认取 CSV 的 User Name；env 账号是默认、不可移除），每个账号独立隔离目录 `data/codearts-homes/<id>/`（`KERNEL_DATA_DIR` / `KERNEL_STATE_DIR` / `KERNEL_CONFIG_DIR` 互不串），凭据只存本机 `data/codearts-accounts.json`、不回显 SK；评估 / 批量菜单可临时选账号 |
| Gemini | `GEMINI.md` | Legacy wrapper redirecting to `AGENTS.md` (transitioned to Antigravity CLI). |
