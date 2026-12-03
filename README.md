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

## CLI Chat

CLI 直接连接已运行的 WorkLite API，交互界面使用 [OpenTUI](https://opentui.com/)。在仓库根目录运行 `pnpm install --filter @worklite/cli` 安装固定版本的 OpenTUI 和项目内 Bun 运行时；`worklite` 自动调用它们，不要求全局安装或升级 Bun。CLI 构建命令为 `pnpm --filter @worklite/cli build`，交互模式优先运行 `apps/cli/dist` 产物，未构建时使用源码；纯文本与单次/JSON 模式使用源码。部署及 Chat redeploy 会构建 CLI，并在服务就绪后重新安装主项目 CLI 依赖、构建并刷新 `worklite` 入口；尚未安装时执行 `node scripts/install-command.mjs`。已打开的 CLI 进程不会热更新；更新后输入 `/reload` 重新打开 CLI。服务端及单次/JSON 模式继续使用 Node.js 22+。

```sh
worklite                              # 进入空的新对话
worklite chat --new                    # 新会话
worklite chat --continue               # 恢复上次 CLI 会话
worklite sessions                     # 查看会话 ID
worklite chat --resume <ID>            # 恢复指定会话
worklite status                       # 检查连接
worklite --help
```

交互界面包含可滚动消息区、流式 Markdown、代码高亮和固定在底部的多行输入框。Enter 发送，Ctrl+J、终端支持的 Shift+Enter 或反斜杠+Enter 换行。输入 `/` 打开命令菜单，↑↓ 选择、Tab 补全、Enter 执行、Esc 关闭。输入为空时 ↑↓ 找回最近输入的消息，包括 `/clear` 和 `/reload` 之前发送的消息。PgUp/PgDn 或鼠标滚轮查看历史，Ctrl+Home/End 跳到开头/结尾；离开底部后，新回复不会打断正在查看的位置。支持多行编辑和终端的 bracketed paste；粘贴多行后按 Enter 才会发送。回复逐步显示，并保留正在编辑的草稿。执行期间 Enter 将消息加入队列。鼠标拖动选择正文或代码，Ctrl+C、终端可上报的 Cmd+C 或 Ctrl+Shift+C 复制选区，保留草稿和执行；本机优先写系统剪贴板，远程终端使用 OSC 52（需终端允许）。也可用终端支持的 Shift+拖动与原生复制快捷键旁路。没有选区时，Ctrl+C 优先清空已有草稿，输入为空时停止执行、空闲时退出；Esc 在没有打开菜单时撤回最新一条排队消息，把它填入输入框。已有草稿会保留，撤回的消息另起一行，按 Enter 才会发送。队列和输入框都为空时，Esc 停止当前轮次（包括模型生成和工具执行），并保持 CLI 打开。再次快速按下 Ctrl+C 可立即退出。F1 显示现有命令帮助，不改变草稿。

常用命令：

| 命令 | 行为 |
| --- | --- |
| `/help`、F1 | 查看全部命令和快捷键 |
| `/new`、`/clear` | 切换到新会话，保留旧会话和服务端任务 |
| `/sessions [关键词]`、`/more` | 搜索会话和翻页 |
| `/resume <序号或ID>` | 恢复会话；省略参数时列出会话 |
| `/coders` | 查看全局 coder 列表、状态和所属对话（含可供转交的序号/ID） |
| `/transfer <coder序号或ID> <会话ID\|here>` | 将运行中的 coder 转交到指定会话或当前会话；空白当前会话会自动创建 |
| `/history` | 查看当前对话 |
| `/model [提供商/模型或序号]` | 打开模型选择器或直接切换 Chat 模型。设置与 Web 共用，从下一轮生效 |
| `/status` | 查看执行状态和恢复所需的会话 ID |
| `/cancel` | 停止当前执行 |
| `/retry` | 重连；提交未确认时使用原 submissionId 重试，避免重复执行 |
| `/answer new\|adopt\|fail` | 按待回答问题的提示处理新会话或恢复操作 |
| `/reload` | 重新启动 CLI 并加载最新代码，进入空白新对话；保留旧会话和服务端任务，沿用连接地址与显示设置 |
| `/exit`、Ctrl+D | 退出 CLI，保留服务端任务 |

追问显示可选择的选项，输入为空时 ↑↓ 选择、Enter 确认，也可输入序号或直接回答。`/sessions` 打开会话选择器，可输入文字筛选当前页、↑↓ 选择、Enter 恢复，Esc 返回原草稿；`/sessions 关键词` 搜索服务端会话。其他渠道的会话可以查看；服务端仍按原有渠道规则限制发送，CLI 不会绕过该限制。连接断开后会按事件游标重连并去重，重试耗尽时可用 `/retry`，不会自动重启模型任务。OpenTUI 在独立的全屏区域显示对话，退出时恢复原终端；消息在应用内滚动。`--plain` 保留线性文本交互。

终端宽度达到 100 列时，左侧常驻任务区域以列表展示全局 coder（独立 Agent execution，不包含 Chat），显示名称、任务、状态及所属对话。数据通过 `GET /chat/coders` 在进入 CLI 时立即获取，此后每 2 秒串行刷新，与当前对话 SSE 分离；切换会话或进入尚未发送消息的新对话时仍保留全局列表。列表在最左侧，点击或 Alt+↑/↓ 选择 coder；至少 140 列且 12 行时，在列表与 Chat 之间并排展示所选 coder 的执行转录：任务、状态、模型和已消耗 token，以及按执行顺序排列的说明、思考摘要、工具调用与输出。仅刷新当前所选 coder 的已有详情接口，工具输出默认预览 4 行，点击工具记录展开参数和完整输出，再次点击收起；新记录自动跟随到底部，向上滚动阅读时保留位置，详情和列表分别滚动。侧栏最多占一半宽度，列表至少保留 32 列；100–139 列或较矮窗口收起详情，高度允许时模型和 token 在栏顶显示，少于 100 列或 8 行时隐藏侧栏，放宽窗口后恢复选择。输入焦点、草稿和原有快捷键保持不变。模型和 token 取自已有运行启动快照、原生调用账本和引擎 usage 事件；未知字段不显示，Codex 累计快照不重复相加。全局列表为空时展示居中的字符机器人插画。活动任务全部显示，已结束任务（completed / succeeded / failed / cancelled）移出侧栏；选中任务结束后自动选择剩余第一项。`/coders` 可查看包含历史记录的完整列表和转交所需的 ID。

先用 `/coders` 查看 coder 序号，用 `/sessions` 查目标会话 ID，再执行 `/transfer 1 <会话ID>`，或用 `/transfer <coderID> here` 接到当前对话。`/resume` 和 `/new` 均保留服务端运行任务。转交调用 `POST /chat/coders/:id/transfer`，请求体为 `{kind: "execution", conversationId, expectedConversationId}`；会校验同一工作区、目标会话存在且未结束、coder 仍在运行及归属未被别人修改。同一目标的重试不会重复转交。等待回答中的 coder 需先回答再转交。

转交不重启执行，不移动已有消息或派发调用，不向对话插入额外痕迹；后续进度、提问和结果投递给目标会话。归属更新复用 `agent_executions.conversation_id` 和 `chat_agent.dispatched` 绑定，同时记录 `chat_coder.transferred` 审计，无需数据库迁移。

消息队列不再显示已消费的条目；仅有投递回执仍保留，服务端将同 ID 排队消息写入用户消息记录、确认消费后立即移出列表，无需等待回复。内部保留消费回执以防旧快照恢复条目或重复发送，最后一条移除后隐藏队列区域；Agent 的完成记录继续按上述策略保留。

脚本调用使用 `-p` / `--print`，回复后退出；stdin 或 stdout 不是终端时也自动进入单次模式。交互和单次模式每次启动都默认进入新对话，首次发送消息时创建服务端会话；显式加 `--continue` 恢复上次 CLI 会话，或加 `--resume <ID>` 指定会话。

```sh
worklite chat -p "总结今天的任务"
cat notes.txt | worklite chat -p "提取待办"   # 参数中的消息与 stdin 一起提交
worklite chat --continue -p "继续"
worklite chat --new --json "你好" | jq .text
worklite chat --api-url http://127.0.0.1:23391/api -p "你好"
```

文本模式将本轮回复流式写入 stdout；错误和继续回答的提示写入 stderr。`--json` 等待本轮结束，在 stdout 输出一个 JSON 对象，包含 `conversationId`、`status`、`text`、`messages`、`pendingQuestion` 和 `error`。它不是 JSONL 事件流。失败时也会返回 JSON 错误对象。退出码为：`0` 成功、`1` 失败、`2` 参数错误、`3` 等待回答、`124` 超时、`130` 中断。遇到 `3` 时，使用返回的会话 ID 继续回答。

`--timeout <秒>` 控制单次调用的总等待时间（默认 300 秒）；超时退出会保留服务端任务，可用返回的会话 ID 恢复。单次执行时 Ctrl+C 会尝试停止服务端执行后退出；服务不可用时最多等待 5 秒。

`WORKLITE_API_URL` 可代替 `--api-url`，默认从当前本地部署读取端口，worktree 共享主仓库的部署位置。CLI 恢复记录默认位于 `~/.worklite/cli/last-conversation.json`，按 API 地址隔离；`WORKLITE_CLI_HOME` 可指定独立目录。最近 200 条交互消息保存在同目录的 `input-history/` 下，按 API 地址隔离。`--plain` 使用线性文本交互；`TERM=dumb` 自动使用纯文本。`--no-color`、`NO_COLOR` 让 OpenTUI 使用单色主题。Banner 按终端能力使用逐字 RGB 渐变或 256 色色阶；无颜色能力时保留纯字符画，窄屏或短屏使用紧凑标识。Agent 列表位于左侧，首次全局查询后在至少 100 列、8 行时显示。CLI 正文过滤结构化 progress、旧 progressReport 及派发进度提示，进度仍保留在任务状态中；结果、提问与异常提示继续显示。重定向输出不加载 OpenTUI，不含颜色和终端控制序列。`--no-input` 可显式禁用交互。

在 TUI 中，按 `Ctrl+V` 粘贴剪贴板图片，也可以使用终端支持的 `Cmd+V`，或把本地图片文件拖进终端（需要终端以 bracketed paste 传入文件路径）。支持 PNG、JPEG、GIF 和 WebP，单张最多 10 MB。图片上传后会在输入框上方显示缩略图，并在草稿内插入可编辑的图片引用。删除引用会隐藏对应预览。上传期间 Enter 不会提前发送，上传失败会保留已有草稿。可单独发送图片，也可附上文字。普通文本和多行粘贴保持原有行为。通过 SSH 使用时，路径必须指向运行 CLI 的机器上的文件，系统剪贴板图片粘贴适用于本机终端。

交互设计参考 [Claude Code 的输入、快捷键和恢复方式](https://code.claude.com/docs/en/interactive-mode)、[GitHub CLI 的终端与无颜色配置](https://cli.github.com/manual/gh_help_environment) 和 [Command Line Interface Guidelines](https://clig.dev/) 的管道、错误和退出约定。交互渲染使用 OpenTUI 的原生布局、Textarea、ScrollBox、Select 和 Markdown 组件；会话与 SSE 传输继续复用同一套逻辑。纯文本交互保留 readline。

CLI 回归测试：`pnpm test:cli`，包含 Node 子进程和 HTTP/SSE 测试，以及 OpenTUI 原生帧、键盘、中文/Emoji、多行粘贴、菜单、选择器、滚动、窗口缩放和资源清理测试。可用 `pnpm --filter @worklite/cli preview` 输出示例界面的原生渲染帧。

## 后台任务目录与 Agent 配置

后台任务的本地文件统一放在 `~/.worklite/bg-tasks/`，可通过 `WORKLITE_BG_TASKS_DIR` 指定根目录。

- `agents/<名称>/` 保存 Agent 配置、工具、记忆、子 Agent 和包内产物。启动时从这里加载 Agent。
- 其他任务使用 `<类别>/<任务名>/`，脚本、配置和状态都放在任务名目录内。Chat 只在新增后台任务对象时请用户选择存放类别，用户已指定时直接使用。向已有 Agent 派发一次性工作、安装私有 Skill、更新或继续已有任务时，直接使用对应的 Agent 或任务。
- `.runtime/sessions/session-*/` 保存执行引擎恢复会话所需的内部资源。类别列表只展示可见的类别目录。

任务执行记录和调度由 WorkLite 的共享数据库管理；被监控项目的工作目录独立指定。

```text
~/.worklite/bg-tasks/agents/qcoder/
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

## Chat 会话生命周期

会话与当前模型轮次分别保存：`chat_conversation_sessions` 保存 `active / terminating / terminated`，后台任务的 `conversationId` 指定报告投递的会话。`POST /api/chat/conversations` 创建空会话，`POST /api/chat/conversations/:id/terminate` 结束该 Chat 轮次并关闭投递。工作区内的后台执行、任务提问和定时计划继续运行，可从其他会话按任务 ID 处理。

`ChatChannelManager` 统一维护渠道目录和单向可见性：Web 展示 Web 与微信会话的原始消息、回复和附件；微信只投递微信会话的输出。查看会话不会创建微信路由，也不会复制消息或再次调用模型。跨渠道提交仍被拒绝，Web 查看微信会话不会将 Web 输入发送到微信；已有微信路由即使误绑 Web 会话，出站也会被管理器拦截。

渠道通过 `ChatDispatchService.registerChannel(instanceId)` 获取自己的 Chat 端口，提供创建、入站、派发、终止与统一输出订阅。Web 默认使用 `web`；微信使用 `wechat`，开新对话前先终止旧会话，关闭提示由微信自己发送。`POST /api/chat/conversations/:id/input` 接受 Chat 定义的入站信封：`message`（文本和附件引用）、`answer`、`authorization_result`、`reconnect_result`。回答和恢复结果必须绑定原 `questionId`。原 `/api/chat/dispatch` 继续兼容；渠道负责渲染、传输与重试，订阅异常不会阻断其他订阅者。

Agent 的运行引擎、指令、Skills、私有工具、可达子 Agent 和 MCP 配置在执行启动时捕获。继续同一执行开启新一轮时，使用 Agent 当前配置的模型、Provider 和模型参数。引擎会话沿用原引擎和会话 ID，无法恢复会话或使用所选模型时会报错。投递给正在运行轮次的消息沿用该轮模型。Chat 自身每轮重新装配共享配置。后台 Agent 提问时，待答记录保存在该任务。收到回答后继续原执行。取消单执行会撤回其待答记录，关闭会话后仍可通过任务 ID 回答后台任务的待答。

## 后台任务上报

后台任务记录 Chat 派发后即可继续对话的独立 Agent 工作。Chat 自身的运行状态由当前对话轮次记录。后台 Agent 用 `report_background_task` 把进度、结果、附件和待答问题写入各自的任务记录。Chat 用 `read_background_progress` 跨会话查看整个工作区，包括运行中的 Agent 任务、启用的定时计划和状态监控；按任务 ID 可读取报告。任务状态由平台维护。Chat 自己需要用户决定时调用 `ask_question`。用户回答后台任务的问题后，Chat 可用 `answer_background_question` 把回答交给原任务。

Chat 派发 `run_bg_task` 时通过 `onCompletion` 决定上报方式。`deliver` 直接交付完成结果，`follow_up` 唤起 Chat 处理后续工作，`silent` 把进度、结果、失败和待答问题保存在任务内，供主动查询。静默任务的待答问题会暂停该任务。

在 `mode=new` 时填写 `intervalSeconds` 即可立即运行第一轮，各轮结束后按指定间隔创建新的 bg task。需要按具体时刻触发时改用 calendar 规则：`cron`（5 段表达式，按 `timezone` 时区求值）或 `dailyAt`（`"09:00"`，可配 `weekdays`），首轮在这些规则的下一匹配时刻开始，而不是立即开始。intervalSeconds 与 calendar 规则互斥，calendar 派发只返回 `scheduleId` 和 `nextRunAt`，尚未生成执行。夏令时跳过的墙上时间当天不触发，重复的墙上时间只触发一次。每轮使用同一上报方式，调度器每 10 秒检查一次。Chat 可用 `manage_agent_schedule` 列出工作区的定时任务、用 `update` 改写其定时规则（`intervalSeconds` 或 calendar 规则），或 `stop` 停止后续轮次。

`run_bg_task` 用 `kind` 区分任务类型，默认 `agent`（委派给 Agent）。`kind=status` 用原生状态面板定时刷新 GitHub Actions，通过回执的 `snapshotPath` 读取快照。测试类型 `noop` 仅执行一次。看板可请求 `GET /api/chat/background-tasks?scheduleId=…` 获取每轮执行，再按 `executionId` 请求 `GET /api/chat/background-tasks/progress?taskId=…` 读取结果。

微信发送 Chat 自己的文本和原生附件，正文按 3500 UTF-8 字节分片。

授权二维码刷新留在授权页及过期自动刷新流程内部，模型工具不再提供 `refresh_agent_action`。

## Chat 与微信配置

Chat 每次请求保留当前轮的用户指令、追加消息和工具结果。历史从最近一轮向前选择，最多 30 轮、60 条模型消息、260,000 个 UTF-8 字节（按序列化消息计算）。超过 18 条消息或 32,000 字节的历史轮优先保留用户指令、最多 2,000 字符的最终答复，以及预算内最近的完整工具调用与结果。超过历史窗口的早期轮次仍可在聊天记录中查看。

长期记忆可在设置中的记忆列表管理。

Chat 在空输入框中提供推荐输入：新对话可从梳理目标开始；任务运行中可追问进展，结束后可检查结果、排查失败或讨论下一步。同一对话中的多个任务会一起参与推荐，已结束任务不会从上下文中移除。按 Tab 将推荐填入草稿，按 Enter 发送，按 Esc 忽略；任务状态变化后可产生新的推荐。

Chat 通过配置的 Provider 和模型使用内置模型循环。Chat 没有运行时选项，配置接口、Skill 和执行快照均不包含 `runtime`。每轮捕获当前选择的 Skills、提示词和模型配置；Chat 直接使用对话、本机操作、附件、任务派发和跟进工具。截图等本机任务可以读取已选 Skill，执行其命令，再返回登记后的图片。更换 Agent 的模型或运行时由 Chat 直接处理。模型按已登记的 `供应商名/模型 ID` 查询，父 Agent 和子 Agent 分别更新。发布、部署、Provider 配置等管理请求按职责派给顶层 Agent，由它使用已配置的能力执行、核验并返回结果。Chat 需要先配置 Provider 和模型。

Codex App Server 和 Claude Agent SDK 是内置 Agent 运行时，无需插件配置。Codex 使用主机上可用的 `codex` 命令和 `CODEX_HOME`（默认 `~/.codex`）配置；显式选择 Gateway 模型时注入本次执行的 Responses Provider。旧会话保留已捕获的启动配置。Codex 的 `service_tier = "fast"` 会在本次进程中覆盖为上游接受的 `priority`，不会修改用户的 `config.toml`。Claude 默认配置位于 `~/.worklite/claude`；也可直接选择 `anthropic/messages` 的 Gateway 模型。

Chat 运行中可排队发送或立即改方向；独立 Agent 收到新要求后会先中断当前轮并等待引擎收尾，再沿用同一 `executionId` 和 Codex thread / Claude session 继续；历史、部分回复和已有项目产出保留。Chat 中已派发的独立后台 Agent 不受改方向影响；要修改其任务，使用 `run_bg_task mode=continue` 指定原 `executionId`。显式停止优先于尚在等待收尾的新消息，停止后仍可按原执行继续。待回答的问题继续使用原回答入口。

Codex App Server 和 Claude Agent SDK 可使用各自的引擎运行时，也可通过 WorkLite Gateway 使用选定的模型。拥有子 Agent 或能力工具的引擎 Agent 通过受限 MCP 获得委派与工具能力。没有默认项目目录的 Agent 仍须在派发时提供绝对项目目录。

### Antigravity Agent 运行时

在 Agent 配置页的「运行时」选择 **Antigravity**，填写主机上的项目绝对路径，也可在派发时传入 `projectDirectory`。使用文件配置时设置 `runtime.kind: antigravity`。模型留空时使用本机 `agy` 的默认模型，也可填写 Antigravity 模型 ID（`AGENT.md` 的 `model`）。认证沿用运行 WorkLite 服务的系统用户的 CLI 登录。

WorkLite 通过 `agy acp` 启动引擎，已验证版本为 `1.5.11`。可用 `WORKLITE_AGY_BIN` 指定可执行文件，默认查找 `~/.local/bin/agy`，之后由 `PATH` 解析 `agy`。继续执行会恢复原 ACP 会话。WorkLite 会传入 Agent 提示词、选中的 Skills，以及按当前工具权限筛选后的 MCP 连接。独立 Agent 可通过 `runtime.approvalPolicy: ask` 将 ACP 工具审批交给 WorkLite。Antigravity Agent 直接使用 CLI 提供的模型。Chat 和 Workflow 可以从 WorkLite Gateway 选择已连接的订阅模型。

设置 `WORKLITE_LIVE_AGY_SMOKE=1` 可运行 `antigravity-live.smoke.test.ts`，验证真实 MCP 调用和续跑。

验证：`pnpm typecheck`；构建使用 `pnpm --filter @worklite/gateway build`、API 的 `nest build --builder webpack --webpackPath webpack.config.js` 和 Web 的 `vite build`。

微信私聊在 Chat 的“渠道”中配置。公众号登录在具备 `wechat-official-account/publish` 能力的 Agent 配置页管理，公众号会话由工作区共享。

公众号登录默认在 WorkLite 所在主机打开真实的 `mp.weixin.qq.com` 官方登录浏览器，优先使用已安装的 Chrome/Edge，失败时尝试内置 Chromium。请在该窗口完成登录；平台保存登录态并续接原任务，将文章保存进草稿箱。等待窗口最多保留 15 分钟，关闭或过期后需要重新发起登录。对话与微信返回官方登录入口，不再为登录创建自定义扫码页。发布确认使用的历史扫码页仍可读取。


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
  --data-urlencode 'conversationId=aex_…'
```

接口按请求开始时间返回，每页一个 `item`。将 `nextCursor` 原样作为下一页的 `cursor` 查询参数，直至其为 `null`。建议在会话执行结束后读取所有页。每页包含保留期和最早保留边界。对于 JSON 请求，`requestSectionBytes` 给出 system、tools、messages 三部分各自的 UTF-8 字节数，按对应 JSON 值计算。原始 SSE 位于 `response.body`，其中保留事件边界、增量和结束标记。

回放令牌可读取本 Gateway 的正文，应仅交给授权运维人员。常规日志列表和界面保持元数据访问。HTTP 凭据头不进入正文记录，正文内的隐私内容或凭据仍会原样保存。正文压缩后存入 Gateway SQLite，未单独加密。限制数据库、WAL、备份、导出文件和令牌的访问，并根据磁盘容量设置有限保留期。关闭采集会停止新正文写入并关闭回放访问，已保存的正文随请求日志到期清理。

回放覆盖保留窗口内实际记录、带相应归因的 Gateway 调用。关闭采集期间、已过期或绕过 Gateway 的内容无法补录。Chat 的运行状态、仅本地发生的工具活动等仍由各自的执行记录提供。

## 数据保留与空间回收

默认每 15 分钟由独立 worker 清理一次；有积压时每 5 秒继续一批。删除每批最多 500 条，空间回收每次写锁最多移动 16 页，每轮最多 1024 页。清理、存量压缩、增量 vacuum 和 WAL 截断均不在 API / Gateway 主线程执行。

| 记录 | 默认策略 | 配置 |
| --- | --- | --- |
| 命令输出 | 3 天后仅保留 stdout/stderr 合计末尾 16 KiB | `COMMAND_STREAM_RETENTION_DAYS`、`COMMAND_STREAM_TAIL_KILOBYTES` |
| 已结束命令及其事件 | 30 天后删除，工具结果仍保留 | `COMMAND_HISTORY_RETENTION_DAYS` |
| 执行与运行时事件 | 7 天；保留最新快照和会话重连序号 | `RUN_EVENT_RETENTION_DAYS` |
| 已成功消费的工具包副本 | 所属执行完成后，清除超过 7 天的副本；失败和活跃执行保留以供重试 | `TOOL_PACKAGE_RETENTION_DAYS` |
| API 请求日志 | 1 天 | `API_REQUEST_LOG_RETENTION_DAYS` |
| Gateway 请求日志（含已开启采集的正文） | 12 小时 | `GATEWAY_REQUEST_LOG_RETENTION_HOURS` |
| Gateway 请求统计 | 90 天 | `GATEWAY_STATS_RETENTION_DAYS` |

所有保留期设为 `0` 均可关闭对应清理。清除频率由 `SQLITE_MAINTENANCE_INTERVAL_MINUTES` 设置，积压重试间隔由 `SQLITE_MAINTENANCE_CATCH_UP_SECONDS` 设置，批量大小由 `SQLITE_MAINTENANCE_BATCH_ROWS` 设置。完整默认值见 `.env.example`。过期的回放和请求明细不等于没有发生过请求；Agent 历史、保存的对话、结果、产物和运行时用量摘要继续保留。超过 Gateway 统计保留期的用量应以已保存的运行时摘要为准，两者不能相加。

新安装在建表前启用增量空间回收；`auto_vacuum=NONE` 的数据库不会在线执行全库 `VACUUM`，需要安排停机转换；`INCREMENTAL` 数据库会自动归还空闲页。

需要立即处理积压时，可在仓库根目录运行 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite.db --catch-up`，Gateway 使用 `node scripts/sqlite-maintenance.cjs .data/deployment/worklite-gateway.db --gateway --catch-up`。命令使用独立连接，遵循相同保留期，不启动或重启服务。不要同时对同一数据库运行多个维护命令。

WorkLite Gateway 管理模型供应商、请求记录与用量归因。自定义 API Key 供应商使用各自配置的 HTTP 地址和协议。

## CLI 订阅

1. 安装官方 `codex` 和 `agy` CLI。Codex 订阅使用 App Server，已用 `0.172.0` 检查协议。Antigravity 订阅需要 `agy 1.5.16` 或更新版本。
2. 在模型提供商页面的「账号池」中连接账号。「连接 Codex」打开官方 ChatGPT 浏览器授权，本机授权会自动完成。远程浏览器无法返回运行 Gateway 的主机时，粘贴浏览器地址栏中的完整回调地址。
3. 「连接 Antigravity」打开官方 Google 授权页面。把授权码或完整回调地址粘贴到 WorkLite。每个 Codex 和 Antigravity 账号都使用部署数据目录下独立的 `subscriptions/<账号 ID>/auth` 作为 CLI 配置目录。
4. 授权后，模型按 `codex` 和 `antigravity` 提供商列出，分别使用 `codex/<model>` 和 `antigravity/<model>`。Gateway 通过官方 CLI 提供 Responses 聊天、流式响应和工具调用。网关可在返回首个文本或工具调用前切换同一提供商的故障账号。CLI 订阅对独立图片生成和 `/v1/responses/compact` 返回暂不支持。

本地全量回归使用 `pnpm test`。网关测试可单独运行 `pnpm exec vitest run --project gateway`。
