# CI 失败自动修复（opencode）

`.github/workflows/ci-autofix-opencode.yml` 负责在 `Tests` 工作流（`test.yml`）于 main 失败后自动修代码。只覆盖 `Tests`，`Web CI`、`CodeQL` 等其它工作流不在范围内。

## 触发

- 自动：`Tests` 运行结束且结论是 `failure` 或 `timed_out`，分支为 main，触发方式是 push 或 workflow_dispatch。
- 手动：Actions 页选「CI 失败自动修复（opencode）」→ Run workflow。
  - `model`：下拉选模型；选「默认」时依次看仓库 Variable `OPENCODE_MODEL`、内置默认 `opencode/deepseek-v4.1-flash-free`。
  - `models`：逗号分隔的模型队列，填了就忽略下拉，按顺序逐个试。
  - `run_id`：只修指定的失败运行，留空自动找 main 上最近一次失败的 `Tests`。

## 流程

1. gate 步骤取失败运行的日志。失败提交正文带 `Autofix-Engine:` 就跳过，避免修完再失败又修一遍；日志命中配额、磁盘、runner 掉线等基础设施错误也跳过，这些改代码没用。
2. 检出失败提交，装 Node 24、Go 1.26、Node 依赖（`npm install --ignore-scripts`），补上 CI 同款的 `config/local-paths.txt`。
3. 把日志末尾和解析出的失败项写进提示词，让 opencode 改代码。提示词里说明了不能碰 `.github/workflows/`，也不许削弱断言来让测试变绿。
4. 改动要过 `npm run lint` 和 `node test-all.mjs --quick`。某个模型退出码非 0、没改任何文件或验收没过，就还原工作区换下一个模型，全部失败才放弃。
5. 验收通过后提交并推送 main，提交作者固定为 `mfd2033`，正文带 `Autofix-Engine: opencode`、`Autofix-Run:`、`Autofix-Model:`。推送前会确认 `origin/main` 还停在失败提交上，main 前进了就放弃本轮。
6. `GITHUB_TOKEN` 推的提交不会再触发 push 事件，所以最后用 `gh workflow run test.yml --ref main` 派发一次 `Tests` 复验。

## 前提与边界

- 仓库 Settings → Actions → General 的 Workflow permissions 需要是 Read and write，workflow 才能推送修复提交和派发 CI。
- 这个 workflow 自己运行结束会发通知邮件：成功时发「自动修复成功」，失败（所有模型都没修好或放弃推送）时发失败提醒。它的名字已登记在 `notify-failure-email.yml` 的 workflow 名单里。
- 自动修复只修一轮：修复提交带着 `Autofix-Engine:`，不会再触发下一轮。
- 本地验收只跑 `lint` 和 `test-all.mjs --quick`，不跑 Go 测试、托盘测试和 cv-visual，所以复验的那次 `Tests` 仍可能因为其它 job 变红。
