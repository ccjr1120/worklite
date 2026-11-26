# CLI Running Task 状态与左右详情

在已有全局 coder / 跨对话转交与所选详情基础上增量维护。

## 行为

- Running Task 位于 Chat 左侧。终端至少 140 列、12 行时，从左到右依次是选择列表、所选详情、Chat；列表固定保留 32 列，侧栏最多 92 列且不超过终端宽度的一半。
- 运行列表只展示未结束任务，选中项结束后自动选择剩余第一项并更新详情。列表底部按最近完成时间展示成功任务，每个任务只占一行，最多同时显示 5 个，滚动可查看更早的记录。较矮的终端优先给运行任务保留空间。`/coders` 仍可查看历史记录。
- 100–139 列或 8–11 行收起详情；高度至少 12 行时在栏顶保留所选项的模型和 token。少于 100 列或 8 行隐藏整个侧栏，恢复尺寸后保留选择。
- 点击列表任意行或 Alt+↑/↓ 选择；详情与列表各自滚动。选中项消失后选第一项，全局列表为空时显示空态。
- 运行任务每项三行：标题行单行截断；第二行为该任务 Progress 块最新一条消息（无消息时用当前工具 `Running <tool>` 占位，都没有则隐藏该行）；第三行为 `Worked for 2m 30s` 形式的耗时（缺少开始时间时隐藏）。token 仅在所选项指标中显示。刷新复用节点，详情文本更新时保留滚动位置，只有切换选择时回到详情顶部。
- 字标改为逐字设计的 5 行、68 列宽字符画，重新安排两列字距，80 列完整显示。较窄窗口切换紧凑字符画，所有输出行均限制在可用宽度内。
- CLI 正文不再打印结构化 progress、旧 progressReport、派发后的“已经在执行”提示及其重复回声；仍保存进度证据供侧栏读取。结果、问题、附件和可能包含必要异常的 note 继续投递；隐藏的进度不会让真实待答问题被误判为已经展示。

## 重新部署后仍在右侧的原因（2026-11-17）

- `faa2d7df` 已合入本地 main，但只修改 Web Chat 的 `apps/web/src/features/chat/running-tasks.tsx` 等文件；OpenTUI 的 `apps/cli/src/terminal.mjs` 仍沿用右侧布局。并非改动遗留在未合并分支。
- 实际命令 `~/.local/bin/worklite` 指向主仓库 `scripts/worklite.mjs`，`scripts/cli/launch.mjs` 优先用项目 Bun 启动 `apps/cli/dist/main.mjs`，无产物时才用源码。排查时运行进程确为此 dist 入口。
- `8417eccc` 已让 `scripts/upgrade-runner.mjs` 构建 CLI，并由 `scripts/refresh-cli.mjs` 在部署就绪后安装依赖、重建主仓库 CLI 和检查命令链接；Chat redeploy 通过 `UpgradesService.complete` 执行相同刷新。最近部署日志也记录了 CLI 构建。
- 修改前直接加载已部署 dist，用 OpenTUI 测试渲染器在 180×28 下复现：Chat x=0，侧栏 x=90，且同时包含 running 和 completed。源码自身即为右侧布局，重新构建也会得到右侧。
- 本次同时修正 CLI 布局与终态过滤，并将部署构建测试扩展为真实加载 dist 渲染验证。部署会更新磁盘产物，已打开的 Bun 进程不会热更新界面；更新后退出并重新打开 `worklite`。

## 真实数据来源

继续使用 `/chat/coders` 的现有两秒串行轮询，没有新增注册表、数据库表或轮询通道。

| 展示字段 | 来源及语义 |
| --- | --- |
| 成员、状态、归属 | 既有 `agent_executions` / `chat_codex_tasks`，进度报告不覆盖权威状态 |
| 进度、阶段 | 当前所属会话已保存的 progressReport，按 execution / invocation ID 匹配；旧任务复用已有 `deriveTaskStage` 和持久活动记录 |
| 当前工具 | 既有运行活动解析、正在运行的工具调用、原生 invocation 当前活动；结束后不再显示旧工具为运行中 |
| 引擎模型 | `agent_runtime_sessions.launch.model`；旧项目任务的已记录 model |
| 原生模型 | `agent.invocation` 中实际模型轮次报告的 model。本次让同一账本随 usage 保存该字段，未完成首个模型轮次或旧记录缺字段时不推测 |
| 原生 token | root invocation 已有 usage.totalTokens，不额外叠加子调用、缓存或网关账单 |
| 引擎 token | `agent_runtime_events` 的 usage / 旧项目任务活动：Codex 为同一 thread 的累计快照，取已知累计值避免重复相加；Claude 为每次调用 result 的总量，逐次累计，包含同一 runtime run 内的回答继续或投递重试 |

缺失、空模型或无效 token 不显示；真实记录为 0 时显示 0。引擎默认模型未记录时不会拿当前 Agent 配置补成“实际模型”。跨对话转交继续使用上一批实现，进度只读取最新归属会话，不复制旧消息。

## 改动文件

实现：

- `apps/cli/src/terminal.mjs`：左右面板、选择、滚动、折叠、指标与尺寸分配。
- `scripts/cli/agents.mjs`：同一快照的状态、详情与指标格式化。
- `scripts/cli/banner.mjs`：加宽各个字形、字距和窄屏字符画。
- `scripts/cli/conversation.mjs`、`scripts/worklite-chat.mjs`：正文进度过滤及问题可见性。
- `apps/api/src/modules/agents/chat-coders.ts`：从已有记录读取全局模型、token、阶段、工具与进度。
- `apps/api/src/modules/agents/agent-collaboration.service.ts`：原生实际模型随 usage 写入已有 invocation。
- `apps/api/src/modules/agents/chat-project-tasks.service.ts`：收窄 `deriveTaskStage` 参数类型供同一逻辑复用，无阶段算法改动。
- `packages/contracts/src/index.ts`：可选模型、token、进度字段。
- `README.md`、本说明。

测试：`apps/cli/src/terminal.test.mjs`、`scripts/cli/{agents,banner,cli}.test.mjs`、`apps/api/src/modules/agents/{chat-coders,agent-collaboration.service}.test.ts`。

## 本轮验证

- `pnpm test:cli`：Node 94、Bun/OpenTUI 58 项通过，含构建后直接加载 dist 的布局、终态过滤和选择回退验证。
- Web RunningTasks / Chat 页面与 UpgradesService 回归：43 项通过。
- `pnpm typecheck`：11 项任务成功（5 项缓存命中）；CLI、API webpack、Web Vite 构建通过。
- 修改文件 ESLint 零警告，`git diff --check` 通过。

## 上一批验证（6331df2f）

2026-11-17，在本次独立 worktree 中执行：

| 命令 | 结果 |
| --- | --- |
| `pnpm test:cli` | Node 94 通过，Bun/OpenTUI 58 通过，无失败 |
| `pnpm exec vitest run apps/api/src/modules/agents --maxWorkers=4` | 706 通过、3 个原有跳过；60 文件通过、2 跳过 |
| `pnpm --filter @worklite/api typecheck` | 通过 |
| `pnpm --filter @worklite/contracts typecheck` | 通过 |
| `pnpm --filter @worklite/cli build` | 通过 |
| `pnpm --filter @worklite/api exec nest build --builder webpack --webpackPath webpack.config.js` | webpack 通过 |
| `pnpm exec eslint scripts/worklite-chat.mjs scripts/cli apps/cli/src apps/api/src/modules/agents/chat-coders.ts apps/api/src/modules/agents/chat-coders.test.ts apps/api/src/modules/agents/chat-project-tasks.service.ts apps/api/src/modules/agents/agent-collaboration.service.ts apps/api/src/modules/agents/agent-collaboration.service.test.ts packages/contracts/src --max-warnings=0` | 通过，零警告 |
| `git diff --check` | 通过 |

另用 OpenTUI 原生测试渲染器检查了 160×24 字符帧，确认详情在左、列表在右，模型、token、工具及输入框在各自区域内。没有使用 CUA，没有操作真实 coder、推送、部署或刷新已安装 CLI。
