# 设计：移除 CLI 渠道，会话改为 Agent 群聊

状态：已实施。

## 1. 目标

1. 移除 CLI 渠道（`worklite chat`、`wlc` 远程终端及其服务端支撑）。
2. Web 会话改为群聊。成员固定为 Chat、代码助手、小程序助手、运维助手。用户在输入框 `@` 成员即直接调用该 Agent。
3. Web 对话页改为三栏：会话列表 | 运行面板 | 群聊。运行面板实时显示当前会话中各 Agent 的运行步骤。

已确认的决定：

| 问题 | 决定 |
| --- | --- |
| 未 @ 的消息 | Web：由 Fast Router 调用 Jev 分派给 Chat、代码助手、小程序助手或运维助手；微信：交给 Chat |
| @代码助手 的语义 | 代码助手作为群成员直接执行并在群里回复，不经过 `run_bg_task` |
| 左侧区域 | 三栏，运行面板显示实时步骤 |
| 微信 | 只对 Chat，不解析 @，不显示运行面板 |

## 2. 现状（与本设计相关的部分）

- `conversations.channel` 取值 `web | cli | wechat`。每个会话一个 Chat 回合队列（`ChatService.queues`）。
- Chat 通过 `run_bg_task` 把任务派给代码助手或小程序助手，任务记在 `bg_tasks` 表和 `chat-agent/bg-tasks/<任务 ID>/`。结果以 `result` 消息投递，不进入 Chat 模型上下文。续办靠任务 ID 和 `previousRun` 摘要。
- 任务步骤写在任务目录的 `activity.jsonl`（`infrastructure/task-activity.ts`），只有 CLI 通过 `/api/message-channels/messages/bg-tasks*` 读取。
- Chat 自身的工具调用只在 `channel === 'cli'` 时以 `tool` 事件和 `tool` 消息发布（`chat.service.ts:193`）。
- Chat 模型上下文存在 `conversation_model_messages`，只属于 Chat。

## 3. 移除 CLI

### 3.1 删除

| 位置 | 内容 |
| --- | --- |
| `apps/cli/` | OpenTUI 终端整个包 |
| `scripts/cli/` | 除 `worklite start/restart` 仍需要的参数解析与错误输出外全部删除 |
| `scripts/wlc.mjs`、`scripts/worklite-chat.mjs`、`scripts/refresh-cli.mjs` | 删除 |
| `scripts/install-command.mjs` | 删除 `wlc` 安装分支 |
| `scripts/remote-web.mjs`、`scripts/managed-runtime.mjs` | 删除客户端发布物路由和 JSON 登录（仅供 `wlc login`），保留浏览器登录 |
| `scripts/worklite.mjs` | 只保留 `start`、`restart`（`chat`、`sessions`、`login`、`logout`、`status` 删除，见待确认 Q1） |
| `package.json` | 删除 `cli:install`、`cli:install-wlc`、`test:cli` |
| `ConversationChannel` | 去掉 `'cli'`；`conversations.controller.ts` 的 `CHANNELS` 同步 |
| `ConversationPayloads.tool`、流事件 `tool`、`ChatService` 中的 `activeTool`/`toolSummary` | 删除。Chat 工具调用改由运行面板展示（第 5 节） |
| `/api/message-channels/messages/*`（`bg-tasks`、`bg-tasks/:id`、`chat-usage/:id`）及 `BgTaskList*`、`BgTaskDetailMessage`、`ChatUsageMessage` | 仅 CLI 使用，删除 |
| 文档 | `docs/guide/cli.md` 删除；`README.md` CLI 段落、`quick_start.md`、`remote_access.md` 的 `wlc` 部分、`guide-library.ts` 章节清单、架构图 `system.html` 更新 |

不受影响：Gateway 的 `cli/responses` 提供商协议（Codex 订阅），名字相同但与 CLI 渠道无关。

### 3.2 数据

drizzle 迁移只改结构。已有 `channel = 'cli'` 的会话行如何处理见 Q2。

## 4. 群聊模型

### 4.1 成员

在 `contracts` 中定义成员表，替代 `BACKGROUND_AGENTS`：

```ts
export const GROUP_AGENTS = { chat: 'Chat', coder: '代码助手', miniprogram: '小程序助手', ops: '运维助手' } as const;
export type GroupAgentId = keyof typeof GROUP_AGENTS;
```

成员固定，不支持增删（与 Agent 包目录一一对应）。

### 4.2 消息

`conversation_messages` 增加 `author` 列：`'user'` 或 `GroupAgentId`。载荷调整：

| kind | 载荷 | 说明 |
| --- | --- | --- |
| `input` | `{ text, mentions: GroupAgentId[], mentionPositions?, voice?, quote? }` | 用户消息。`mentions` 为空时 Web 由 Fast Router 分派，微信交给 Chat |
| `note` | `{ text, options?, replyDurationMs?, runId? }` | 成员回复，作者见 `author`。`options` 由 Fast Router 的低置信度提问生成 |
| `handoff` | `{ text, target: GroupAgentId, runId }` | Chat 在群里 @ 其他成员（替代 `run_bg_task`） |
| `artifact` | `{ path, description?, runId }` | 产物 |

`result` 删除。代码助手完成后的回报就是它自己的一条 `note`，失败时是一条说明失败原因的 `note`。

#### Web 群聊消息引用

仅在用户文本消息或成员 note 的正文区域，桌面悬停或窄屏长按后点「引用」。引用摘要和 Fast Router 选项按钮均不触发引用。头像长按仍用于 @，正文保留文本选择和复制。输入区显示可取消的「正在引用」预览，仅随文本发送，失败时保留，成功后清除。引用不写入草稿或输入历史，刷新或切群即丢弃。语音发送不附引用。

发送到 `POST /api/conversations/:id/messages` 的引用只含 `quote.messageId`。服务端按会话和消息 ID 读取原记录，仅允许非空用户文本 input（无 voice）及成员 note（含 Fast Router）。跨群、缺失、不可引用或与 voice 同发均返回 400。服务端从原记录生成 `input.payload.quote = { messageId, author, text }`，作者为「用户」或成员显示名，正文最多 2000 个 Unicode 码点，不展开嵌套引用。客户端提供的作者和原文不参与生成。消息详情及 SSE 返回快照，Web 在正文上方显示作者和摘要，点击滚动至原消息。

同一 clientMessageId 重试时比较引用 ID，变更返回 409。路由判断、任务标题和 @ 位置沿用新正文。Fast Router 选成员、选任务及新建任务选项携带引用 ID，重发时重新校验。GroupTurn 在启动任务和投递补充消息时，将不可信引用文本编码为 JSON 字符串，放在「【引用消息】」段，再以「【当前请求】」段传入新正文。

### 4.3 路由规则

1. 用户消息：`mentions` 中的每个成员各收到一次；`mentions` 为空时，Web 由 Fast Router 分派（见 4.3.1），微信只给 Chat。
2. Chat 可调用新工具 `mention_agent({ agent, text, workingDirectory? })`，在群里追加一条 `handoff` 消息并触发目标成员，然后 Chat 本回合照常结束（沿用 `dispatchReply` 的回合结束逻辑）。
3. 代码助手、小程序助手和运维助手的回复不触发任何成员，也不能 @ 别人。这样不会出现 Agent 之间互相触发的循环。
4. Web 文本请求包含 `{ text, mentions, mentionPositions?, quote? }`。`mentions` 由输入框的 @ 选择器产生，服务端校验成员 ID 与正文提及位置，不从正文解析。

Web 录音点击发送后，先上传至 `POST /api/asr/transcribe`，再将服务端返回的文字和从正文识别的 @ 提及提交至现有群聊发送接口。草稿独立保留。普通 Web 消息可携带 `clientMessageId`（UUID）；同一录音重试复用会话、转写结果和标识。服务端按消息主键识别已落库的请求，重复提交不再触发路由。

#### 4.3.1 Fast Router

Fast Router 是群里的第四个成员，只在 Web 消息的 `mentions` 为空时分派，不能被 @，不运行回合，没有运行记录，其 note 仅在用户主动引用时作为引用上下文投递。

1. 用户消息先写入群，Fast Router 随后向 Jev（`jev-desc/jev-latest`，代码常量）一次提 7 个是非问题：`coder_task`、`redeploy_action`、`miniprogram_task`、`continues_last_speaker`、`ack_only`、`names_coder`、`names_miniprogram`。状态是最近 6 条群消息（带作者，超过 600 字的截断）和新消息。请求经 Gateway 的 System One 接口发送，用量按会话 ID 和 `surface=router` 归入 Fast Router。
2. 决策表在代码里（`fast-router.ts`），按顺序判断，第一条命中即返回：只是致谢或确认交给 Chat；没有点名成员且 `redeploy_action` 达到 0.8 时，Fast Router 自己执行重新部署（见下）；明确点名某个成员且领先次高分至少 0.4 交给该成员；是接续上文且上一条发言的是代码助手、小程序助手或运维助手，沿用该成员；代码、小程序或运维任务有明显赢家（高于 0.7 且领先至少 0.4）交给赢家；其余以 Chat 为目标。所有自动分派都要求置信度达到 `HANDOFF_MIN_CONFIDENCE`（0.8）。
3. 达到门槛时，以 Fast Router 的名义在群里追加一条 `handoff`（正文为空，没有 `runId`，带 `confidence`：命中规则的那个判断值，交给 Chat 的兜底情况为 1 减各成员任务分数的最高值，Web 显示为「置信度 N%」），再唤醒目标成员，包括 Chat。转交置信度低于 0.8 时不追加 `handoff`、不唤醒任何成员，只以 Fast Router 的名义追加一条带 `options` 的 `note`。Chat、代码助手、小程序助手和运维助手各对应一个 `{ label, text, mentions }` 选项。标签取成员名，正文为 `@成员名 原始请求`，`mentions` 只含目标成员 ID，会话详情和 SSE 都传递完整载荷。
4. 直接动作：Fast Router 对清晰的单工具请求直接执行，不唤醒成员、不追加 `handoff`。目前只有 `redeploy`（`fast-router-actions.ts`）：任何群里有成员运行或排队时，追加 `note` 拒绝；否则追加 `note`「已开始重新部署，服务将短暂重启」，并在 `WORKLITE_PROJECT_ROOT`（部署时由运行器写入环境）下以脱离 API 进程的方式执行 `pnpm deploy:local`，成功后执行 `worklite restart`，输出写入 `.data/deployment/router-redeploy.log`。重启会结束 API 进程，所以没有「成功」消息，用户以页面版本号变化确认；无法启动进程时追加路由失败的 `note`。
5. Jev 调用失败、超时或回答缺项时，Fast Router 在群里追加一条 `note`：`路由失败：<原因>`，不转给 Chat。用户重发或直接 @ 即可。
6. `author` 增加 `router`，`note` 与 `handoff` 的 `runId` 改为可选。

### 4.4 并发与队列

`ChatService.queues` 的键从 `conversationId` 改为 `(conversationId, agent)`，抽成通用的 `GroupTurnService`：

- 同一成员在同一会话中串行，新消息排队（现有队列行为）。
- 不同成员并行。用户 @代码助手 后可以继续和 Chat 对话。
- `busy` 流事件改为 `{ type: 'busy', agent, busy }`。停止按钮按成员停止，放在运行面板里该次运行上。

### 4.5 各成员看到的上下文

`conversation_model_messages` 主键加 `agent`，每个成员一份模型上下文。

- 回合输入取自投递给该成员的用户消息或转交正文。运行中收到的续办消息按任务 ID 交给对应成员。
- Chat 保存完整上下文（现状）。
- 代码助手、小程序助手只保存"收到的消息 + 自己的最终回复"，工具步骤只写运行记录。原因：编码运行通常有几十到上百步工具调用，全部留在上下文会很快撑爆窗口。续办因此不再需要任务 ID，用户直接再次 @ 即可。

### 4.6 工作目录

代码任务仍需要项目绝对路径。代码助手可以在群里直接提问，本回合结束，用户回复时再 @ 它，这样替代了原来"缺信息就记为失败"的处理。

路径保存在 `conversation_agent_cursors` 同一行的 `working_directory` 列，由代码助手的工具 `set_working_directory` 设置，`mention_agent` 带了 `workingDirectory` 时直接写入。文件和 bash 工具继续用 `insideDirectory` 约束在该目录内。

### 4.7 删除的后台任务机制

- `bg_tasks` 表、`BgTasksService`、`chat-agent/bg-tasks/` 目录。
- Chat 工具 `run_bg_task`、`cancel_bg_task`、`read_background_progress`、`list_background_tasks`，以及 `silent`/`call_back` 模式。
- `CoderObserver.onQuestion` 抛错的约定。

`investigate`（Chat 派 Coder 只读调查产品问题）保留为 Chat 内部工具，不在群里显示为成员发言，其步骤作为 Chat 运行的子步骤显示在运行面板。

### 4.8 重启

WorkLite 重启时，未完成的运行记为 `interrupted`，并以该成员名义在群里追加一条中断说明。

## 5. 运行记录与运行面板

### 5.1 数据

新增两张表，替代 `activity.jsonl`：

```
agent_runs(id, conversation_id, agent, trigger_message_id, status, started_at, finished_at, error)
  status: running | completed | failed | cancelled | interrupted

agent_run_steps(sequence, run_id, parent_step_id, kind, name, status, input, output, at)
  kind: message | tool | sub_agent
```

- `task-activity.ts` 改为 `RunRecorder` 接口，DB 实现。Chat、代码助手、小程序助手、子 Agent（native/codex/claude 引擎）都通过它记录。
- 子 Agent 的步骤以 `parent_step_id` 指向派发它的 `run_sub_agent` 步骤，面板据此嵌套显示。
- `input`/`output` 沿用现有 240 字符摘要，不存完整内容。

### 5.2 接口

- `GET /api/conversations/:id/runs`：该会话的运行列表。
- `GET /api/conversations/:id/runs/:runId`：该次运行的步骤。
- 会话事件流增加 `{ type: 'run', run }`（运行开始、状态变化）和 `{ type: 'run-step', runId, step }`（新增或更新步骤）。断线重连沿用 `after=<序号>`，运行和步骤通过重新拉取上面两个接口补齐。

### 5.3 展示

按 AGENTS.md「产品 UI 展示」规则，只展示运行逻辑本身：

- 运行列表：成员名、状态、耗时。最新在上，运行中的自动展开。运行中的耗时由独立组件每秒刷新，页面隐藏时暂停刷新，恢复可见时按开始时间立即重算。
- 展开后按时间顺序显示步骤：模型说明文字、工具名 + 状态（可展开看输入/输出摘要）、子 Agent 嵌套块。
- 运行中的条目带"停止"按钮。
- 点击群里某条 Agent 回复，运行面板定位到对应 `runId`。

窄屏（`md` 以下）运行面板放在群聊信息页，见 `mobile-group-chat-ui.md`。

## 6. 群聊 UI

历史气泡按消息顺序渲染，流式气泡跟在历史消息之后。仅收到文本增量时复用历史气泡、运行标题和图片列表，消息入库并推送后更新历史。

- Web 在 Fast Router 提问正文下显示选项按钮。点击后通过与输入框相同的消息接口发送选项的 `text`、`mentions` 及可选的 `taskId`、`stop`、`quote`，直接投递给指定成员。发送期间禁用该提问的全部选项，成功后在当前群聊页面挂载期间保持禁用，失败时重新启用。
- 每条 Agent 消息上方显示作者名。用户消息里的 @ 显示为标签。
- 输入框输入 `@` 弹出成员菜单（方向键选择、Enter 确认），选中后插入标签并写入 `mentions`。
- 输入框内容只有一个 `/word` 时弹出命令菜单：`/new` 与 `/clear` 效果相同，新建群聊；`/resume` 列出最近 20 个群聊并切换。命令进入的群聊，输入框自动获得焦点。命令只在前端执行，不发送消息。
- 输入框上方显示当前忙碌的成员（如"代码助手 运行中"），点击跳到运行面板对应条目。
- 发送按钮不再因为 Chat 忙碌而禁用，消息进入目标成员的队列。
- 输入框上方显示排队中的消息（`queuedMessages` 与 `queue` 事件）；按 Esc 撤回最新一条，菜单弹出时 Esc 只关菜单。

## 7. 微信

- 收到的消息全部交给 Chat，不解析 @。
- Chat 通过 `mention_agent` 派出的成员，其回复和产物仍投递到微信，正文前加 `【代码助手】`。不投递就收不到结果，这是现在 `result` 投递的对应行为。
- 不发送运行步骤。

## 8. 架构图和文档

同一提交更新 `apps/web/src/features/architecture/system.html`、`diagram.test.ts`，以及 `docs/guide` 中的 `agents.md`、`background_tasks.md`（改写为群聊说明或删除）、`channels.md`、`records.md`。

## 9. 实施拆分

| 步骤 | 内容 | 验证 |
| --- | --- | --- |
| 1 | 移除 CLI（第 3 节） | `pnpm typecheck`、`lint`、`knip`、`test`，`worklite start/restart` 正常 |
| 2 | 群聊数据与路由：成员表、`author`、`mentions`、按成员的队列与上下文、`mention_agent`、删除 bg-task | `conversation-flow.test.ts` 改写为群聊场景：未 @、@单个、@多个、Chat 转交、并行、停止、重启中断 |
| 3 | 运行记录：`agent_runs`、`agent_run_steps`、`RunRecorder`、接口与事件 | 服务测试覆盖子 Agent 嵌套和断线补齐 |
| 4 | Web 三栏、@ 选择器、运行面板 | 组件测试，本地部署后手动检查 |
| 5 | 微信投递调整、文档、架构图 | 微信投递测试、`diagram.test.ts` |

每步一个分支和 worktree，合并后再开下一步。

## 10. 已定事项

- **Q1** `worklite` 命令只保留 `start`、`restart`，`status` 一并删除。
- **Q2** 已有的 `cli` 会话不做数据转换（遵循 AGENTS.md「不保留兼容性」），Web 列表只列 `web` 会话，旧行不再显示。
- **Q3** 代码助手、小程序助手只保留"收到的消息 + 最终回复"，工具步骤只写运行记录。
- **Q4** 代码助手、小程序助手和运维助手不能 @ 任何成员。
- **Q5** 一条消息同时 @ 多个成员时，各成员并行处理。
- **Q6** Chat 不查询其他成员的进度，只能看到群里已发出的消息；进度只在运行面板显示。

运维助手的资产字段、服务与能力发现、预设命令和浏览器核对见 [运维助手](ops-member.md)。

运维助手直接使用宿主 ego_browser，长流程、多视图或反复失败时可委派 cloud-viewer（Codex App Server），由宿主通过 MCP 挂载同一工具。两者共用空间绑定、锁和按 actor 区分的审计。接管已有空间已获长期授权，默认空间 0，仅纳管同 Profile 内三个授权 HTTPS 主机的标签。禁止自动导航或关闭用户空间，完成或需要验证时交还。CLI 返回 claimAttempted、claimSucceeded 和脱敏 claimError。接管前预写 attaching 和 true/null，表示可能已尝试。未尝试或明确失败时依次尝试恢复原绑定、写 delegated（false/false）、删除文件。全部失败返回 rollback_failed，进程内标记 untrusted 并拒绝操作，需人工核对控制权。结果丢失写 recovery_required 和 unknown/null。detach 在锁内核验身份和控制权，已归用户则确认 delegated。仅 attaching、attached、recovery_required 在实时 agent 时可交还，不确定时写 recovery_required。managed-task 须为已登记自建空间，user-space 另需 claimAttempted 为 true 且 claimSucceeded 不为 false。delegated 再次 detach 只幂等核验，失败也不升级。审计记录 phaseBefore 和 phaseAfter。自建空间可按 detach → resume → close 恢复关闭。仅主 Agent 可凭 delegated 记录 resume，自建空间由用户代管时 takeOverTaskSpace，仍由 agent 持有时 taskSpace，恢复 attached 后才可关闭。筛选后多候选必须停止，历史标签不消除歧义。仅 ops 可关闭经 SDK 核实由 Agent 创建的已绑定自建空间。运行记录在摘要前隐藏 ego_browser 填写值和 URL 查询及片段。云资源写操作仍须明确指定资源和动作。禁止子 Agent 直接调用 CLI，原生 shell 仍存在绕过工具控制与审计的风险。子任务结论由运维助手在群内回复。
