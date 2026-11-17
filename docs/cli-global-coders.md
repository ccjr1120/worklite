# CLI 全局 coder 与转交

## 现状与实现

此前 `scripts/cli/agents.mjs` 从当前会话快照的 `toolCalls` 提取独立 Agent invocation 和旧项目任务。`Conversation.pollActivity` 只在当前会话存在活动任务时每两秒读取该会话；切换/清空时 `OpenTuiTerminal.resetConversation` 清除侧栏，所以其他会话的执行不可见。

现在复用既有 Agent execution、项目任务和 Chat 投递机制，没有新增任务注册表或数据库表：

- `GET /api/chat/coders`：返回当前工作区的独立 Agent executions 和旧项目任务，包含名称、任务、状态、当前工具活动、所属会话 ID/标题；不包含 Chat 自身。CLI 启动即读，此后每两秒串行刷新，不依赖当前会话或 SSE。
- `POST /api/chat/coders/:id/transfer`：请求体 `{ kind: "execution" | "project_task", conversationId, expectedConversationId }`。事务内校验工作区、目标为未结束的 Chat、执行仍在运行、原归属与预期一致；相同目标重试不重复写转交记录。
- Agent 更新 `agent_executions.conversation_id` 和 `chat_agent.dispatched` 审计绑定的 `conversationId`。绑定的 `dispatchConversationId` 保留派发来源，避免旧调用在回执尚未保存时重放并启动重复执行；独立启动的 Agent 首次绑定时保留已有 native invocation ID。
- 旧项目任务更新 `chat_codex_tasks.execution_id`，移除原会话与目标会话的旧订阅。后台回调及投递事务读取最新归属，已失效的订阅定时器退出。
- 每次真正投递时读取当前归属，因此转交前排队、转交后提交的输出也进入目标会话。进度合并限定在同一目标会话，避免覆盖原会话旧消息。
- 历史消息和派发调用留在原会话，原调用不再携带转出 execution 的实时 invocation 状态。不插入额外转出/转入消息；仅记录 `chat_coder.transferred` 审计。执行不重启，不改模型上下文或运行时会话。

无需数据库迁移。只支持转交运行中的 coder；已有待回答问题时先回答，再转交。转交后的新提问由目标会话接收。

## CLI 使用

```text
/coders
/sessions
/transfer 1 <目标会话ID>
/transfer <coderID> here
```

序号对应最近一次 `/coders` 打印的列表，不会随后台排序悄悄改变。`here` 表示当前会话；当前仍是未发送消息的新会话时，通过已有创建接口注册一个 CLI 会话再接收转交。

`/new`、`/resume`、`/clear` 保留全局侧栏；`/resume` 可离开仍在执行的会话，不停止其后台任务。宽度至少 100 列时侧栏显示全部活动任务和最近八条结束记录，并显示所属对话；`/coders` 列出完整结果。窗口变窄、滚动和更新不改变编辑焦点、草稿及队列行为。

## 修改文件

实现与说明：

- `apps/api/src/modules/agents/chat-coders.ts`
- `apps/api/src/modules/agents/agent-executions.service.ts`
- `apps/api/src/modules/agents/chat-dispatch.controller.ts`
- `apps/api/src/modules/agents/chat-message-channel.service.ts`
- `packages/contracts/src/index.ts`
- `scripts/cli/coders.mjs`
- `scripts/worklite-chat.mjs`
- `scripts/cli/conversation.mjs`
- `scripts/cli/terminal.mjs`
- `apps/cli/src/terminal.mjs`
- `README.md`
- `docs/cli-global-coders.md`

回归测试：

- `apps/api/src/modules/agents/chat-coders.test.ts`
- `apps/api/src/modules/agents/chat-background-agent.test.ts`
- `scripts/cli/coders.test.mjs`
- `scripts/cli/agents.test.mjs`（移除已被全局轮询替代的会话轮询测试）
- `scripts/cli/cli.test.mjs`
- `apps/cli/src/terminal.test.mjs`

## 验证结果

2026-11-17，在独立 worktree 内执行：

| 命令 | 结果 |
| --- | --- |
| `pnpm exec vitest run apps/api/src/modules/agents --maxWorkers=4` | 702 通过，3 跳过；60 个测试文件通过、2 个跳过。跳过项包括两个 live smoke 和一个已有 suggestions 测试。 |
| `pnpm test:cli` | Node CLI 91 通过，Bun/OpenTUI 56 通过，无失败。涵盖全局列表、切换保留、空新会话转入、稳定序号、轮询串行和迟到响应。 |
| `pnpm --filter @worklite/api typecheck` | 通过。 |
| `pnpm --filter @worklite/contracts typecheck` | 通过。 |
| `pnpm --filter @worklite/api exec nest build --builder webpack --webpackPath webpack.config.js` | webpack 构建通过。 |
| `pnpm --filter @worklite/cli build` | Bun 构建通过。 |
| `pnpm exec eslint scripts/worklite-chat.mjs scripts/cli apps/cli/src apps/api/src packages/contracts/src --max-warnings=0` | 通过，零警告。 |
| `git diff --check` | 通过。 |

新 worktree 初装采用离线缓存，起初缺少 Bun 与 SQLite 原生安装产物；完成本地依赖初始化后重跑，上表为最终结果。验证使用自动测试与终端渲染器，没有操作真实运行中的 coder，也没有运行 live smoke、推送或部署。
