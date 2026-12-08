# WorkLite 本地部署

首次部署需要 Node.js 22、pnpm 10 和 `lsof`：

```sh
pnpm deploy:local
```

部署成功后会自动检查并在 `~/.local/bin` 安装指向此项目的 `worklite` 命令。如果该目录不在 PATH 中，将安装脚本提示的 `export` 命令加入 shell 配置并重新加载。项目目录需要保留在原位置。

macOS 使用 `~/Applications/WorkLite.app` 启动。首次安装应用时，在主仓库运行 `scripts/macos-launcher/build.sh`。之后可以双击应用，也可以在任意目录执行：

```sh
worklite start
worklite restart
```

命令启动上次成功部署的版本，默认地址为 http://127.0.0.1:23390/，不会重新构建或修改部署版本。更新项目代码后仍需在项目目录运行 `pnpm deploy:local`；重启电脑后可运行 `worklite start`。数据保存在项目的 `.data/deployment` 中。

## Chat 和后台任务 Agent

架构图位于 Web 的「文档」→「技术架构」，用 `GET /api/architecture` 返回的当前 Agent 包配置和 `apps/web/src/features/architecture/system.html` 重新生成。缩放比例、画布位置和展开状态保存在当前浏览器中，重新打开时自动恢复。Chat、代码助手和小程序助手共用 Agent Runtime。Chat 和两个后台任务 Agent 通过 `agentLoop` 调用 Gateway。后台任务 Agent 选择各自的子 Agent 执行工作并汇总回报。Web、终端和微信消费会话消息，终端另外读取消息渠道封装的后台任务列表。

先在「模型提供商」配置可用模型，再为 Chat 写入 `~/.worklite/agents/chat-agent/model.json`：

```json
{ "model": "<提供商名称>/<模型 ID>" }
```

`model` 也可以是按优先级排列的字符串数组。Chat 在回合开始时读取模型选择。提示词、技能清单、工具和 MCP 在实例注册时加载。

| Agent 包路径（相对于 `~/.worklite/agents/`） | 用途 |
| --- | --- |
| `chat-agent/prompts/*.md` | 按文件名顺序加载系统指令 |
| `chat-agent/skills/<技能>/SKILL.md` | 加载自定义技能的名称、用途与路径 |
| `chat-agent/tools/read.json`、`read_background_progress.json` | 定义文件读取与后台任务进度查询的参数 |
| `chat-agent/mcps.json` | 将 HTTP 或 stdio MCP 服务的工具注册到 Chat |
| `代码助手/`、`小程序助手/` | 后台任务 Agent 的独立目录，包内 `prompts/*.md` 和 `skills/` 配置系统指令和技能 |
| `代码助手/subagents/<名称>/AGENT.md` | 定义子 Agent 的指令及 `description`、`engine`、`model`、`skills`、`tools` |
| `chat-agent/bg-tasks/<任务 ID>/` | 各任务的要求、后续要求与工具记录 |

通过 `WORKLITE_AGENTS_DIR` 可指定另一个 Agent 包根目录。MCP 配置形如 `{"servers":{"docs":{"url":"https://example.com/mcp"}}}`。stdio 服务使用 `command`、`args` 和 `env`，HTTP 服务可配置 `headers`。

Web 侧栏的「文档」分组包含「使用指南」与「技术架构」。指南基线在 [docs/guide](docs/guide) 中维护，Web 和 Chat 读取同一套章节。Chat 查不到 WorkLite 产品问题时会派 Coder 只读调查，核验后的补充保存在主机的 WorkLite 数据目录。当前实例状态实时查询，已有后台任务的状态按任务 ID 查询。

代码助手和小程序助手是独立的 Agent 实例，沿用 Chat 的 Gateway 模型顺序。它们通过 `run_sub_agent` 选择各自的子 Agent。小程序助手的 `operator` 使用本 Agent 包中配置的小程序技能。

自定义子 Agent 可以选择 `engine: native`、`engine: codex` 或 `engine: claude`。省略 `engine` 时使用 WorkLite 的 Agent Loop，省略 `model` 时采用 Chat 的模型配置。外部引擎使用自己的默认模型，或使用 `model` 指定的模型。Claude 的 Gateway 模型使用 Anthropic Messages 协议，Codex 的 Gateway 模型须支持 Responses 协议。自定义子 Agent 可通过 `tools` 分配 `read`、`edit`、`write` 或 `bash`，外部引擎通过 MCP 使用这些工具。

例如，要让 `im-cc` 使用 Claude Code，在 `代码助手/subagents/im-cc/AGENT.md` 写入以下配置。`im-codex` 可用同样的格式并指定 `engine: codex`。

```markdown
---
description: 实现并验证代码变更
engine: claude
---
按代码助手提供的目标和约束执行，回报变更与验证结果。
```

Chat 接收的代码任务需要项目绝对路径，并在派发前收集必要信息。内置工具 `run_bg_task` 在受理后立即返回任务标识并结束当前 Chat 回合。任务独立执行，缺少必须确认的信息时记为失败。通过原任务 ID 续办时，原 Agent 读取前次要求和已有回报，再派发新的子 Agent 会话。WorkLite 重启时将中断的后台任务记为失败。

派发或续办时需指定 `mode`。默认由 Chat 选择 `silent`；用户明确要求完成后把结果投递到消息渠道供用户查看时选择 `call_back`。两种模式在任务完成或失败后都会把结果作为消息投递到消息渠道，CLI 渲染为卡片，且都不写入 Chat 的模型上下文。两种模式的状态都可在 CLI 后台任务列表查看。

微信在 Chat 的「微信设置」扫码绑定，发送「新对话」切换当前对话。微信正文每片最多 3,500 UTF-8 字节，确认后记录分片位置，附件通过微信原生图片或文件发送。Chat 和后台任务 Agent 可通过回复末尾的 `产物：<绝对路径>` 交付文件。

`/api/conversations` 用于创建和列出会话。会话详情包含已保存的消息和待执行的消息。客户端以最后处理的消息序号连接 `/api/conversations/:id/events?after=<序号>`，然后接收实时更新。

## CLI Chat

```sh
worklite
worklite chat --continue
worklite chat --resume <会话 ID>
worklite sessions --search <关键词>
worklite chat -p "你好"
worklite chat --json "你好"
```

输入 `/` 打开 OpenTUI 命令菜单，用方向键选择，Tab 补全，Enter 执行。命令只有 `/new`、`/clear`（两者都开始新会话）、`/resume <会话 ID>`、`/split`、`/unsplit`、`/reload` 和 `/exit`，输入框直接输入 `exit` 也会退出。`/split` 在下方打开第二个独立会话面板，点击或按 F2 切换焦点，`/unsplit` 收起。

生成回复时可以继续发送消息，服务端按提交顺序执行。队列在重连后可见，保存在当前服务进程内。Esc 先关闭菜单。输入框为空时，Esc 撤回最后一条排队消息供编辑，队列为空时停止本轮。交互式 CLI 显示 Chat 工具的名称和状态，已结束的调用可随会话重放。

默认使用 OpenTUI 渲染 Markdown。`--plain` 使用线性终端，`--api-url` 或 `WORKLITE_API_URL` 可指定服务地址。单次模式随当前 Chat 回合结束而退出，派发任务时输出受理回执。`--continue` 按 API 地址恢复最近使用的终端会话。会话入口和输入历史默认保存在 `~/.worklite/cli/`，可用 `WORKLITE_CLI_HOME` 指定其他目录。

消息渠道将后台任务状态封装为 `bg-task-list` 消息，通过 `GET /api/message-channels/messages/bg-tasks` 提供给 OpenTUI。Running Tasks 显示各渠道的待执行和执行中任务。Completed Tasks 显示最近七条已结束的任务，包括完成、失败和取消。

## 通过 HTTPS 登录远端 WorkLite

在运行 WorkLite 的主机上创建 `~/.worklite/remote-web.json`。以下示例把 HTTPS 入口绑定到主机的内网地址。

```json
{
  "origin": "https://10.100.10.107:23443",
  "listenHost": "10.100.10.107",
  "certificateFile": "remote-fullchain.pem",
  "keyFile": "remote-key.pem",
  "username": "worklite",
  "passwordFile": "remote-web.password"
}
```

证书必须覆盖 `origin` 中的主机名或 IP。浏览器和 Node.js 都需要信任签发方。使用组织内 CA 时，CLI 可以通过 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` 加载 CA 证书。文件路径相对于配置文件。密码文件需要权限 `0600` 或更严格，可以用 `(umask 077; openssl rand -hex 24 > ~/.worklite/remote-web.password)` 生成。持有此管理员密码的人可以操作服务器上的 WorkLite。

使用 Caddy 管理局域网 HTTPS 时，将配置中的 `certificateFile` 和 `keyFile` 替换为 `caddyExecutable`，值为安装的 Caddy 2 可执行文件的绝对路径。`listenHost` 填写局域网接口地址，`origin` 可以使用与本机 Web 相同的端口，例如 `https://192.168.1.10:23390`。WorkLite 随应用启动 Caddy。Caddy 通过回环地址将请求转发至 WorkLite 登录入口。经公网服务器中转时，`origin` 填服务器的 HTTPS 地址，`listenHost` 填 `::1`；中转程序以 PROXY 协议传递来源 IP，经 SSH 反向隧道连到该回环地址。Caddy 只接受来自回环地址的 PROXY 协议头。每个来源 IP 在 2 小时内最多尝试登录 3 次，登录成功后清零；全部来源合计每分钟最多 120 次。计数保存在内存中，重启后清空。首次访问前，在客户端信任 Caddy 的公开根证书 `~/.worklite/caddy-data/caddy/pki/authorities/local/root.crt`。

在主机上部署此版本并执行 `worklite restart`。浏览器访问配置的 HTTPS 地址即可登录。客户端必须能直接访问主机的 HTTPS 端口，例如通过同一局域网或 VPN。

在客户端的项目目录中运行 `pnpm cli:install` 安装终端客户端，然后用服务器地址登录：

```sh
worklite login https://10.100.10.107:23443
worklite chat
worklite status
worklite logout
```

如果默认安装路径已有一个 WorkLite 启动脚本，可以用 `WORKLITE_CLI_BIN_DIR="$HOME/.local/worklite-client/bin" pnpm cli:install` 把客户端装到独立目录。把该目录放到当前 shell 的 `PATH` 最前面即可使用客户端。

CLI 默认使用账号 `worklite`，可以通过 `worklite login <地址> --username <账号>` 指定其他账号。登录时会隐藏密码输入。登录后，`chat`、`sessions` 和 `status` 默认连接保存的地址。Chat 的 Agent 和文件操作在远端主机运行，项目路径使用远端主机上的路径。WorkLite 登录会话在服务端没有固定有效期，会话摘要保存在 `~/.worklite/remote-web-sessions.json`，服务器重启后仍有效。退出登录会撤销当前会话，修改管理员密码并重启会撤销此前的登录会话。浏览器 Cookie 在访问时续期，清除 Cookie 后需要重新登录。

在客户端运行 `pnpm cli:install-wlc` 安装 `wlc`。用 `wlc login https://10.100.10.107:23443` 登录一次，之后直接运行 `wlc`。每次进入 Chat 前，`wlc` 都会通过 HTTPS 检查服务端已发布的客户端。版本变化时，它会先验证并安装到 `~/.worklite/cli/client-releases/`，再进入 Chat。服务端运行 `pnpm --filter @worklite/cli build` 即可发布客户端更新。

## 远程 Gateway API Key

通过 HTTPS 登录 WorkLite，在「模型提供商」页面的 Gateway 区域生成 API 密钥。完整密钥只显示一次，可以按名称撤销。密钥的摘要持久化在服务端，重启后仍可使用。

第三方客户端使用 `https://10.100.10.107:23443/api/gateway/v1` 作为 Base URL，通过 `Authorization: Bearer <gateway-api-key>` 或 `x-api-key` 传入密钥。客户端需要信任签发 HTTPS 证书的 CA。用 `GET /models` 查看模型 ID，模型名格式为 `供应商名/模型名`。

## Gateway 会话回放

Gateway 默认只保存请求元数据和用量。需要回放时，在部署进程的环境中设置以下变量并重启 Gateway。使用托管部署时，在运行部署命令的环境中设置这些变量。

```sh
export GATEWAY_REQUEST_LOG_CAPTURE_BODIES=true
export GATEWAY_REQUEST_LOG_REPLAY_TOKEN="$(openssl rand -hex 32)"
export GATEWAY_REQUEST_LOG_RETENTION_HOURS=24
```

采集适用于经过 Gateway 模型处理器的 JSON 请求和响应，以及发给客户端的原始 SSE 文本。每次调用单独保存，包含提交给 Gateway 的 system / instructions、工具定义、消息和模型输出。每个正文默认最多 16 MiB，可用 `GATEWAY_REQUEST_LOG_MAX_BODY_MIB` 设为 1–64 MiB。超限正文会被省略，回放仍返回这次调用的元数据。失败或中断的响应可能显示为不可用。

在 Gateway 所在主机运行以下命令，把示例值换成 Chat 会话 ID。也可换用 `agentExecutionId`、`agentRunId`、`workflowRunId` 或 `teamRunId`，每次只传一个归因字段。

```sh
curl -fsS -G 'http://127.0.0.1:23392/worklite/request-logs/replay' \
  -H "Authorization: Bearer ${GATEWAY_REQUEST_LOG_REPLAY_TOKEN}" \
  --data-urlencode 'conversationId=conv_…'
```

接口按请求开始时间返回，每页一个 `item`。将 `nextCursor` 原样作为下一页的 `cursor` 查询参数，直至其为 `null`。建议在会话执行结束后读取所有页。每页包含保留期和最早保留边界。对于 JSON 请求，`requestSectionBytes` 给出 system、tools、messages 三部分各自的 UTF-8 字节数，按对应 JSON 值计算。原始 SSE 位于 `response.body`，其中保留事件边界、增量和结束标记。

回放令牌可读取本 Gateway 的正文，应仅交给授权运维人员。常规日志列表和界面保持元数据访问。HTTP 凭据头不进入正文记录，正文内的隐私内容或凭据仍会原样保存。正文压缩后存入 Gateway SQLite，未单独加密。限制数据库、WAL、备份、导出文件和令牌的访问，并根据磁盘容量设置有限保留期。关闭采集会停止新正文写入并关闭回放访问，已保存的正文随请求日志到期清理。

回放覆盖保留窗口内实际记录、带相应归因的 Gateway 调用。关闭采集期间、已过期或绕过 Gateway 的内容无法补录。Chat 的运行状态、仅本地发生的工具活动等仍由各自的执行记录提供。

## 数据保留与空间回收

默认每 15 分钟由独立 worker 清理一次；有积压时每 5 秒继续一批。删除每批最多 500 条，空间回收每次写锁最多移动 16 页，每轮最多 1024 页。清理、增量 vacuum 和 WAL 截断均不在 API / Gateway 主线程执行。

| 记录 | 默认策略 | 配置 |
| --- | --- | --- |
| 命令输出 | 3 天后仅保留 stdout/stderr 合计末尾 16 KiB | `COMMAND_STREAM_RETENTION_DAYS`、`COMMAND_STREAM_TAIL_KILOBYTES` |
| 已结束命令及其事件 | 30 天后删除，工具结果仍保留 | `COMMAND_HISTORY_RETENTION_DAYS` |
| API 请求日志 | 1 天 | `API_REQUEST_LOG_RETENTION_DAYS` |
| Gateway 请求日志（含已开启采集的正文） | 12 小时 | `GATEWAY_REQUEST_LOG_RETENTION_HOURS` |
| Gateway 请求统计 | 90 天 | `GATEWAY_STATS_RETENTION_DAYS` |

所有保留期设为 `0` 均可关闭对应清理。清除频率由 `SQLITE_MAINTENANCE_INTERVAL_MINUTES` 设置，积压重试间隔由 `SQLITE_MAINTENANCE_CATCH_UP_SECONDS` 设置，批量大小由 `SQLITE_MAINTENANCE_BATCH_ROWS` 设置。完整默认值见 `.env.example`。过期的回放和请求明细不等于没有发生过请求；已保存的对话、任务结果和产物引用独立保留。

新安装在建表前启用增量空间回收；`auto_vacuum=NONE` 的数据库不会在线执行全库 `VACUUM`，需要安排停机转换；`INCREMENTAL` 数据库会自动归还空闲页。

需要立即处理积压时，可在仓库根目录运行 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite.db --catch-up`，Gateway 使用 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite-gateway.db --gateway --catch-up`。命令使用独立连接，遵循相同保留期，不启动或重启服务。不要同时对同一数据库运行多个维护命令。

WorkLite Gateway 管理模型供应商、请求记录与用量归因。自定义 API Key 供应商使用各自配置的 HTTP 地址和协议。

## CLI 订阅

1. 安装官方 `codex` 和 `agy` CLI。Codex 订阅使用 App Server，已用 `0.172.0` 检查协议。Antigravity 订阅需要 `agy 1.5.16` 或更新版本。
2. 在模型提供商页面的「账号池」中连接账号。「连接 Codex」打开官方 ChatGPT 浏览器授权，本机授权会自动完成。远程浏览器无法返回运行 Gateway 的主机时，粘贴浏览器地址栏中的完整回调地址。
3. 「连接 Antigravity」打开官方 Google 授权页面。把授权码或完整回调地址粘贴到 WorkLite。每个 Codex 和 Antigravity 账号都使用部署数据目录下独立的 `subscriptions/<账号 ID>/auth` 作为 CLI 配置目录。
4. 授权后，模型按 `codex` 和 `antigravity` 提供商列出，分别使用 `codex/<model>` 和 `antigravity/<model>`。Gateway 通过官方 CLI 提供 Responses 聊天、流式响应和工具调用。网关可在返回首个文本或工具调用前切换同一提供商的故障账号。CLI 订阅对独立图片生成和 `/v1/responses/compact` 返回暂不支持。

本地全量回归使用 `pnpm test`。网关测试可单独运行 `pnpm exec vitest run --project gateway`。
