# 运维助手

首次运行 ops 时，WorkLite 在成员目录 `~/.worklite/agents/运维助手/` 创建空的 `servers.json`。每次工具调用重新读取该文件。运维助手按用户要求在云控制台核实实例，通过 register_server 登记实例 ID、主机地址和可选管理页。SSH、健康检查与服务命令可按需配置。以下为完整配置示例。

```json
{
  "servers": [{
    "id": "SERVER_ID",
    "host": "host.example.invalid",
    "ssh": { "user": "SSH_USER", "port": 22, "keyPathEnv": "OPS_KEY_PATH" },
    "health": { "type": "http", "url": "https://host.example.invalid/health" },
    "discovery": { "enumerate": ["systemd", "docker"], "cli": ["systemctl", "docker", "kubectl"] },
    "managementUrl": "https://console.example.invalid/status",
    "services": { "SERVICE_ID": { "restart": "RESTART_PRESET", "deploy": "DEPLOY_PRESET" } }
  }]
}
```

- 每项必须有唯一的 `id`、主机名或 IP `host`、一个 `health` 和按服务 ID 索引的 `services` 对象。仅巡检的服务器可填空服务对象。
- 健康检查三选一。HTTP 用示例中的结构，2xx 为成功。TCP 用 `{"type":"port","port":443}` 连接登记主机。SSH 用 `{"type":"command","command":"READ_ONLY_HEALTH_PRESET"}`，填写只读命令，以退出码判断。
- SSH 检查和服务写操作需要 `ssh.user`。端口默认 22。`keyPath` 填私钥绝对路径，或用 `keyPathEnv` 指向保存该路径的进程环境变量，两者至多选一。省略时使用 SSH 默认身份。提前配置运行用户的 known_hosts。凭据只登记路径或环境变量名，不将秘密写入 URL、命令或输出。
- `restart`、`deploy` 分别为该服务在目标服务器执行的固定命令，可独立省略。工具仅接收服务器和服务 ID。未配置时报告缺少对应命令，未知服务器直接报错。

## 工具与审计

`list_servers()` 返回 ID 列表，`get_server(server)` 返回主机、服务名、巡检类型和管理页，`check_server(server)` 执行健康检查。`restart_service(server, service)`、`deploy(server, service)` 无二次确认。已选定的命令执行前后向成员目录的 `audit.jsonl` 追加记录，含调用 ID、时间、服务器、服务、动作、原命令、状态与最多 2000 字的单行输出摘要。只有开始记录时应按结果未明处理。

## 浏览器核对

SSH 失败回退浏览器核对。命令已发出但中断时先查状态再决定，不能重复触发部署。任务已取消时停止，在后续回合调用健康检查。

1. 为资产配置只读状态页 `managementUrl`。准备一个具备该页访问权限、提供 `browser_navigate({url})` 并在导航结果中返回页面快照的浏览器 MCP。
2. 在运维助手目录创建 `mcps.json`。stdio 示例为 `{"servers":{"browser":{"command":"/ABSOLUTE/PATH/TO/BROWSER_MCP","args":[]}}}`。Streamable HTTP 可用 `{"servers":{"browser":{"url":"https://mcp.example.invalid/browser"}}}`。替换占位值，并按 MCP 要求配置浏览器会话。
3. 兜底时运行时连接名为 `browser` 的服务，只导航到当前资产的管理页，读取结果后关闭连接。该资产核对工具只返回页面摘要。未配置、连接失败或页面需要登录时，以实际可读取的状态为准。

## 自助发现

先登记资产与健康检查。需要远程枚举时，配置 SSH，并在可选的 discovery 对象中逐项启用能力。enumerate 和 cli 的允许值见上方完整示例，省略的数组为空。systemd 枚举运行中的服务单元，docker 枚举运行中的容器名。cli 只用 command -v 检查所选程序。模型只传资产 ID。

- discover_services(server) 返回健康状态、登记服务、与登记名不匹配的待确认候选、枚举失败说明及下一步。名称匹配无法识别业务别名，由用户确认并手工登记。
- discover_capabilities(server) 返回 CLI 探测状态、browser MCP 实际公布且封装允许使用的导航工具名及建议。
- inspect_management(server) 按上述浏览器步骤核对已登记页面。模型依据页面摘要报告服务与状态，将未登记项列入待确认清单。三个工具均不写回资产。

## 云控制台

安装并启动 ego lite，让 API 进程能调用 ego-browser。可设置 EGO_BROWSER_BIN，否则先查用户目录的 .local/bin/ego-browser，再查 PATH。下次注册 ops 时自动补齐 skills/ego-browser/SKILL.md 和 subagents/cloud-viewer/AGENT.md。种子以 wx 模式只补缺。已有安装需将 ~/.worklite/agents/运维助手/subagents/cloud-viewer/AGENT.md 及对应技能正文同步至当前种子（engine: codex，tools: []）。运行时直接读取技能正文加入主、子 Agent 系统提示。用户在 ego lite 自行完成登录。

在群里要求运维助手查看指定地域的阿里云 ECS 实例、详情或监控，或查看指定项目的联通云资源。主 Agent 直接调用 ego_browser 在任务空间从 p1 开始，可导航、快照、点击、填写、按键、等待、后退、截图和关闭空间。默认空间 ops-cloud，可指定 ops-cloud- 开头的独立空间。工具检测到登录验证后调用 handOff，将该空间交给用户。用户在聊天确认后，主 Agent 用 resume 续办原空间；空间已归还则直接继续，仍在交接状态则调用 takeOverTaskSpace。优先读取交接时的标签，按返回的页面标签继续操作。登录状态仍待确认时可重新打开目标控制台一次。云控制台工具无需配置资产或 MCP。动作写入成员审计文件，截图保存在成员目录的 screenshots 下。变更资源须有明确指令。主 Agent 不能完成长流程、多视图或反复失败的任务时才委派 cloud-viewer。Codex App Server 在成员目录下的 workspace 执行子任务，直接调用 CLI。cloud-viewer 在任务工作目录通过 Codex shell 直接运行 ego-browser CLI。域名与写操作授权由提示词约束，CLI 可使用已登录会话访问其他页面或更改资源，且不经过主 Agent 工具的动作审计。
