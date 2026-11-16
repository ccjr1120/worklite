# WorkLite 本地部署

首次部署需要 Node.js 22、pnpm 10 和 `lsof`：

```sh
pnpm deploy:local
```

部署成功后会自动检查并在 `~/.local/bin` 安装指向此项目的 `worklite` 命令。如果该目录不在 PATH 中，将安装脚本提示的 `export` 命令加入 shell 配置并重新加载。项目目录需要保留在原位置。

之后可在任意目录执行：

```sh
worklite start
worklite restart
```

命令启动上次成功部署的版本，默认地址为 http://127.0.0.1:23390/，不会重新构建或修改部署版本。更新项目代码后仍需在项目目录运行 `pnpm deploy:local`；重启电脑后可运行 `worklite start`。数据保存在项目的 `.data/deployment` 中。

## Agent 配置文件

Agent 配置保存在 `~/.worklite/agents/`，可用 `WORKLITE_AGENTS_DIR` 指定其他绝对目录。配置目录独立于部署版本。首次启动会将已有 Agent、子 Agent、已分配的 Skills 和私有 Tools 迁移成文件，保留原 ID、执行记录和引擎会话。

```text
~/.worklite/agents/qcoder/
├── AGENT.md
├── skills/<skill>/SKILL.md
├── tools/<tool>.yaml
└── subagents/
    ├── im-claude/AGENT.md
    └── im-codex/AGENT.md
```

`AGENT.md` 使用 YAML frontmatter 保存配置，正文是提示词，例如：

```markdown
---
id: agt_example
name: example
responsibility: 完成项目任务
runtime:
  kind: native
model: provider/model
collaboration:
  publicModels:
    - provider/model
  capabilities: []
---

这里填写 Agent 的完整提示词。
```

子 Agent 的归属来自 `subagents/` 目录，不在 frontmatter 中填写 `subAgentIds`。私有工具在 `tools/*.yaml` 中声明 `name`、`description`、`inputSchema`、`handler`；Skills 的 `SKILL.md`、脚本和参考文件放在自身的 `skills/` 下。共享 Skill 被选中时会复制到该 Agent，之后独立维护。MCP 配置只保存服务器 ID，凭据仍由平台管理。`tools/` 与 `subagents/` 只属于 native Agent；Codex/Claude 包不生成这些目录。创建或修改会严格校验暂存包和最终目录，最终配置与运行索引都可读取后才提交，失败时恢复文件及索引。

平台列表和 Chat 的 `@` 入口只显示顶层 Agent。通过主 Agent 配置管理子 Agent；子 Agent API 使用 `/api/agents/:parentId/sub-agents/:childId`，不能从全局入口直接运行。配置页面的保存操作也写入这些文件；手工编辑文件在后续读取/调用时生效，正在执行的任务继续使用已捕获的配置。删除配置文件不会从数据库恢复旧定义；删除主 Agent 会一次级联删除其全部后代，不需要先清空子 Agent；删除操作保留历史执行数据并停用被删除 Agent 的定时任务。数据库 Agent 行仅为运行索引，不能再作为配置来源直接编辑。

迁移状态记录在数据库中。移动目录时需要同时调整 `WORKLITE_AGENTS_DIR` 和迁移记录中的根路径；只修改环境变量会拒绝启动，避免误导入另一套配置。

## Chat 会话生命周期

会话与当前模型轮次分别保存：`chat_conversation_sessions` 保存 `active / terminating / terminated`，执行通过 `conversationId` 绑定母会话。`POST /api/chat/conversations` 创建空会话，不调用模型、不影响已有会话；`POST /api/chat/conversations/:id/terminate` 接收会话 ID，先统一封锁全部执行与出站，再停止并等待各运行时清理，收回待答，最后标记已终止。清理失败会保留整会话封锁，重试同一接口或重启后继续清理，不返回部分成功。历史保留只读，已完成执行的状态和结果不被取消覆盖。

`ChatChannelManager` 统一维护渠道目录和单向可见性：Web 展示 Web 与微信会话的原始消息、回复和附件；微信只投递微信会话的输出。查看会话不会创建微信路由，也不会复制消息或再次调用模型。跨渠道提交仍被拒绝，Web 查看微信会话不会将 Web 输入发送到微信；已有微信路由即使误绑 Web 会话，出站也会被管理器拦截。

渠道通过 `ChatDispatchService.registerChannel(instanceId)` 获取自己的 Chat 端口，提供创建、入站、派发、终止与统一输出订阅。Web 默认使用 `web`；微信使用 `wechat`，开新对话前先终止旧会话，关闭提示由微信自己发送。`POST /api/chat/conversations/:id/input` 接受 Chat 定义的入站信封：`message`（文本和附件引用）、`answer`、`authorization_result`、`reconnect_result`。回答和恢复结果必须绑定原 `questionId`。原 `/api/chat/dispatch` 继续兼容；渠道负责渲染、传输与重试，订阅异常不会阻断其他订阅者。

Agent 的完整定义、Skills、私有工具、可达子 Agent 和 MCP 配置在执行启动时捕获；继续原执行保留快照，新执行使用最新定义。Chat 自身每轮重新装配共享配置。Agent 提问时执行和母会话同步挂起，用户从会话回答后原执行继续；取消单执行只撤回它所属的问题，终止整会话则撤回所有问题并停止后续投递。

## Agent → Chat 投递

Agent 使用 `send_chat_message` 向所属 Chat 投递 `note`、结构化 `progress`、`question`、`result` 或 `artifact`。工具由执行上下文绑定目标会话，不接受会话或执行 ID；投递仅追加 Agent 侧事件，不唤醒 Chat 模型，不伪造用户消息。`question` 与待回答记录、等待状态在同一事务中提交，回答继续原执行。

执行状态和派发通知仍由平台负责。默认在有实质进展时汇报、需要决定时提问、收尾时交付结果。Agent 的 `AGENT.md` 正文或 `skills/chat-delivery/SKILL.md` 可覆盖投递时机；新调用加载，运行中的调用使用快照。状态所有权、终态交付、schema 和长度限制不可覆盖。周期汇报仅作结构化兜底，不再要求模型复述；工具开始通知保留，20 秒心跳已取消。

微信只发送文本和原生附件，没有交互卡片。微信的进度摘要只读取结构化 items；正文按 3500 UTF-8 字节分片发送，保留全部条目。无结果的终态由平台合成“完成（无结果输出）”“失败：错误码”或“已取消”。投递支持持久化 dedupeKey、每执行递增 seq、60 秒内进度合并和 sent/rejected 审计。

授权二维码刷新留在授权页及过期自动刷新流程内部，模型工具不再提供 `refresh_agent_action`。

## 运行时与微信配置

Chat 历史过长时会先压缩上下文。网页显示当前压缩轮次及已完成分段；微信发送开始、分段进度和完成反馈，中间进度最多每 30 秒一次，最终回复照常发送。进度单独保存为执行事件，不会作为助手回复重新进入模型上下文。

长期记忆工具默认可用。Chat 用 `search_memories` 按项目或主题关键词检索，再按需读取；所有记忆分类都不再自动注入正文或目录。设置中的记忆列表仍可用于人工管理。

Chat 在空输入框中提供推荐输入：新对话可从梳理目标开始；任务运行中可追问进展，结束后可检查结果、排查失败或讨论下一步。同一对话中的多个任务会一起参与推荐，已结束任务不会从上下文中移除。按 Tab 将推荐填入草稿，按 Enter 发送，按 Esc 忽略；任务状态变化后可产生新的推荐。

Chat 只使用 native 模型循环，通过配置的 Provider 和模型运行。每轮捕获当前选择的 Skills、提示词和模型配置；平台工具按需发现。旧 Codex/Claude Chat 会话在启动时转为 native，保留历史消息、工具证据和后台 Agent；未完成的引擎操作标记为中断且不会自动重放。原先使用本机默认模型的 Chat 需要先配置 Provider 和模型。

Codex App Server 和 Claude Agent SDK 也是内置 Agent 运行时，无需插件配置。Codex 使用主机上可用的 `codex` 命令和 `CODEX_HOME`（默认 `~/.codex`）配置；显式选择 Gateway 模型时注入本次执行的 Responses Provider。旧会话保留已捕获的启动配置。Codex 的 `service_tier = "fast"` 会在本次进程中覆盖为上游接受的 `priority`，不会修改用户的 `config.toml`。Claude 默认配置位于 `~/.worklite/claude`；也可直接选择 `anthropic/messages` 的 Gateway 模型。

Chat 运行中可排队发送或立即改方向；独立 Agent 收到新要求后会先中断当前轮并等待引擎收尾，再沿用同一 `executionId` 和 Codex thread / Claude session 继续；历史、部分回复和已有项目产出保留。Chat 中已派发的独立后台 Agent 不受改方向影响；要修改其任务，使用 `run_agent mode=continue` 指定原 `executionId`。显式停止优先于尚在等待收尾的新消息，停止后仍可按原执行继续。待回答的问题继续使用原回答入口。

`codex/responses` Provider 反代与 Codex App Server / Claude Agent SDK 引擎运行时共存。Provider 页面可创建该协议，也可通过 Codex 账号池登录或导入 OAuth 账号；账号连接后会自动同步默认 `codex` Provider 及模型目录。反代转发 Responses、模型发现和图片生成，在上游边界把 `service_tier: "fast"` 转为 `priority`。已存在及新建的活动 Provider 不会再被启动迁移删除或强制切换运行时；旧退役身份、已完成的迁移标记和已经切换到引擎的配置继续保留。尚未完成的退役身份迁移仍修正 Chat、Agent、版本、执行快照及 Agent 文件配置；保留历史消息、工具证据及引擎支持的推理强度/服务档位；旧 Provider 请求 JSON 参数不适用于引擎，迁移时移除。拥有子 Agent 或能力工具的旧 Agent 通过受限 MCP 保留其委派与工具能力。没有默认项目目录的 Agent 仍须在派发时提供绝对项目目录。

验证：`pnpm typecheck`；构建使用 `pnpm --filter @portkey-ai/gateway build`、API 的 `nest build --builder webpack --webpackPath webpack.config.js` 和 Web 的 `vite build`。可选真实引擎冒烟：设置 `WORKLITE_LIVE_CODEX_SMOKE=1` 运行 `chat-runtime-live.smoke.test.ts`；设置 `WORKLITE_LIVE_CLAUDE_MODEL=<Provider名>/<模型>` 运行 `chat-runtime-claude-live.smoke.test.ts`。两者均只调用临时 MCP 工具，不改项目代码。

微信私聊在 Chat 的“渠道”中配置。公众号登录在具备 `wechat-official-account/publish` 能力的 Agent 配置页管理，公众号会话仍由工作区共享。数据库升级会将微信凭据和连接状态从旧插件表迁移到渠道表，保留公众号会话和历史记录；独立 Codex CLI Chat 已移除。

公众号登录默认在 WorkLite 所在主机打开真实的 `mp.weixin.qq.com` 官方登录浏览器，优先使用已安装的 Chrome/Edge，失败时尝试内置 Chromium。请在该窗口完成登录；平台保存登录态并续接原任务，将文章保存进草稿箱。等待窗口最多保留 15 分钟，关闭或过期后需要重新发起登录。对话与微信返回官方登录入口，不再为登录创建自定义扫码页。发布确认使用的历史扫码页仍可读取。


## 数据保留与空间回收

默认每 15 分钟由独立 worker 清理一次；有积压时每 5 秒继续一批。删除每批最多 500 条，空间回收每次写锁最多移动 16 页，每轮最多 1024 页。清理、存量压缩、增量 vacuum 和 WAL 截断均不在 API / Gateway 主线程执行。

| 记录 | 默认策略 | 配置 |
| --- | --- | --- |
| 命令输出 | 3 天后仅保留 stdout/stderr 合计末尾 16 KiB | `COMMAND_STREAM_RETENTION_DAYS`、`COMMAND_STREAM_TAIL_KILOBYTES` |
| 已结束命令及其事件 | 30 天后删除，工具结果仍保留 | `COMMAND_HISTORY_RETENTION_DAYS` |
| 执行、运行时事件与已结束项目任务活动 | 7 天；保留最新快照、会话重连序号和任务轮次/steer 记录 | `RUN_EVENT_RETENTION_DAYS` |
| 已成功消费的工具包副本 | 所属执行完成后，清除超过 7 天的副本；失败和活跃执行保留以供重试 | `TOOL_PACKAGE_RETENTION_DAYS` |
| API 请求日志 | 1 天 | `API_REQUEST_LOG_RETENTION_DAYS` |
| Gateway 请求和响应正文 | 12 小时 | `GATEWAY_REQUEST_LOG_RETENTION_HOURS` |
| Gateway 请求统计 | 90 天 | `GATEWAY_STATS_RETENTION_DAYS` |

所有保留期设为 `0` 均可关闭对应清理。清除频率由 `SQLITE_MAINTENANCE_INTERVAL_MINUTES` 设置，积压重试间隔由 `SQLITE_MAINTENANCE_CATCH_UP_SECONDS` 设置，批量大小由 `SQLITE_MAINTENANCE_BATCH_ROWS` 设置。完整默认值见 `.env.example`。过期的回放和请求明细不等于没有发生过请求；Agent 历史、保存的对话、结果、产物和运行时用量摘要继续保留。超过 Gateway 统计保留期的用量应以已保存的运行时摘要为准，两者不能相加。

旧数据会在后台分批处理：会话消息和项目活动迁到逐条存储，Skill 包、能力快照、工具输出和大事件正文无损压缩；兼容读取原有 JSON。迁移不会自动重试任务。新安装在建表前启用增量空间回收；历史 `auto_vacuum=NONE` 数据库不会在线执行全库 `VACUUM`，需要安排停机转换；已有 `INCREMENTAL` 数据库会自动归还空闲页。

需要立即处理存量时，可在仓库根目录运行 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite.db --catch-up`，Gateway 使用 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite-gateway.db --gateway --catch-up`。使用新存储格式前应先启动已升级版本以完成迁移；仍在运行旧版本时加 `--legacy-safe`，仅执行旧格式兼容的过期清理和空间回收。命令使用独立连接，遵循相同保留期，不启动或重启服务。不要同时对同一数据库运行多个维护命令。

本地全量回归使用 `pnpm test`，覆盖工作区测试与 Gateway 的 WorkLite/纯工具单元测试。Gateway 也可单独运行 `pnpm --filter @portkey-ai/gateway test:gateway`。第三方上游 Jest 测试保留在 `test:upstream`、`test:plugins` 中，真实服务集成测试需配置各自凭据；不会混入本地 Vitest 回归。真实 Codex/Claude 冒烟仍需显式设置对应环境变量。
