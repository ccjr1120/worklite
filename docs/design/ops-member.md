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

### 接管授权和空间归属

ops 与 cloud-viewer 共用宿主提供的 `ego_browser`。长流程、多视图比对或反复失败时，ops 可委派 Codex 在成员目录的 workspace 续办。宿主按轮挂载 MCP 工具，子 Agent 只使用该工具。原生 shell 仍可能绕过工具访问 CLI，提示词禁止这种调用，工具审计无法覆盖旁路。

长期授权允许接管用户已有空间，无需逐次确认。云资源写操作仍须用户明确指定资源和动作。默认 `space: 0`，数字按 ID、字符串按完整名称唯一匹配。以空间 0 的 Profile 为授权边界，无法核对时拒绝。锁内再次核对 ID、名称、Profile、创建者和控制权，不按名称创建空间。claim 或 takeOver 后、task.profileId 缺失时以及 detach 交还前，再用 listTaskSpaces 按 ID 复核名称、创建者、控制权和 Profile。所有 handOff 前必须明确匹配 Profile。其他操作的唯一同名同 ID 条目仍缺 Profile 时记录 warning，沿用接管前锁内核验结果。身份不符时不操作也不 handOff。

| 控制权 | 行为 |
| --- | --- |
| user | attach 按数字 ID 调用 claimTaskSpace，resume 另需匹配 delegated 记录 |
| agentDelegatedToUser | 主 Agent 用 delegated 记录 resume，调用 takeOverTaskSpace，用户空间还要求记录控制权匹配 |
| agent | 使用 taskSpace(id)，仅限已绑定且满足当前操作条件的空间 |
| 已结束或未知 | 拒绝并保留绑定，未知控制权记 unknown |

用户空间禁止 open、goto、back 和 close，禁止 finish、关闭标签或清理同 Profile 共享的 Cookie、缓存。完成后 detach 调用 handOff，保留 delegated 记录。close 仅限 ops。宿主和 CLI 在 finish 前均要求 listTaskSpaces 明确返回 createdBy=agent，绑定为 managed-task、originalCreatedBy=agent、phase=attached，ID、Profile、名称一致且双方控制权均为 agent。来源缺失或不符一律拒绝。自建空间如 ops-cloud 可从 p1 开始，本工具不创建或认领未登记的 Agent 空间。

### 标签和交接

attach 和 resume 在 CLI 内筛选 tabs。仅允许 HTTPS 精确主机 `home.console.aliyun.com`、`ecs.console.aliyun.com`、`console.cucloud.cn`，禁止账号、密码、端口。可按 host 缩小范围。筛选后必须唯一，历史 label 和活动状态均不能消除歧义。多候选立即停止，返回 multiple_authorized_tabs 和候选 hostname 列表，不 adopt 或操作页面。仅唯一候选可沿用其历史 label。空集返回 no_authorized_tab，均尝试交还。仅对筛选后的未纳管标签 adopt，按返回的 label 重新校验 URL 后读取快照。后续动作只操作绑定标签，关闭后返回 ATTACHED_TAB_MISSING，不回退 p1。

交互前后检查页面，离开范围或遇登录验证就交还并报告。用户完成后 resume 重新筛选，不自动导航。用户主动接管或 SDK 硬停止时停止并报告。页面变化后刷新快照，禁止操作登录和终端控件，fill 仅限搜索框。截图放在成员目录 screenshots。

### 状态与审计

成员目录下 `browser/attachments/<profileId>-<spaceId>.json` 保存空间来源、控制权、阶段、时间与标签 label、host、pathname，不保存 query、fragment、targetId、ref、Cookie 或页面正文。目录 0700，文件 0600，临时文件 rename 原子替换。共用 `locks/<profileId>-<spaceId>.lock`，独占创建并记录随机 token、pid 和时间。短暂的 SQLite 写锁串行化锁文件变更，超过 60 秒复核 token 后原子替换，释放仅删除本次 token 对应的锁。读写均按字段白名单重建绑定和标签，非法绑定返回 invalid_binding。

绑定按 mode 核对 originalCreatedBy 和 createdBy，user-space 对应 user，managed-task 对应 agent。创建者必须与实时条目一致，否则拒绝。宿主在用户空间可能接管的 attach 或 resume 调用操作 CLI 前，先写入 attaching、claimAttempted=true、claimSucceeded=null，表示可能已尝试接管。CLI 在调用 claimTaskSpace 或 takeOverTaskSpace 前设置 claimAttempted，返回 claimSucceeded 和可选的脱敏 claimError。宿主从 marker 解析并校验字段，随绑定原子保存，按本次接管结果处理。

合法 Binding 组合如下。两列 claim 字段按同一行配对，绑定不保存 claimError。任何不合法组合在进入 operate 前返回 invalid_binding 并审计。

| mode | phase | ownership | claimAttempted | claimSucceeded |
| --- | --- | --- | --- | --- |
| user-space | attaching | user 或 agentDelegatedToUser | true | null |
| user-space | attached | agent | true | true |
| user-space | delegated | user 或 agentDelegatedToUser | true 或 unknown | true 或 null |
| user-space | delegated | user 或 agentDelegatedToUser | false | false |
| user-space | recovery_required | unknown | true 或 unknown | true 或 null |
| managed-task | attaching | agentDelegatedToUser | false | null 或 false |
| managed-task | delegated | user 或 agentDelegatedToUser | false | null 或 false |
| managed-task | attached | agent | false | null |
| managed-task | recovery_required | unknown | false | null |

CLI 在 claim 或 takeOver 成功返回时明确设置成功标志，因此用户空间 attached 要求 true/true。自建空间无需用户空间 claim，resume 时的 takeOver 结果仅用于本次调用判定和审计。明确失败的 name_in_use 也只进入调用结果和审计。

CLI 明确未尝试或接管失败时，宿主先原子写回原绑定。没有原绑定或写回失败时，写入 delegated、claimAttempted=false、claimSucceeded=false，表示本次未接管。写入仍失败则删除绑定文件。删除也失败时，当前 API 进程按 profileId-spaceId 标记 untrusted，拒绝 attach、detach、resume 等操作，提示人工核对控制权。首次和后续拒绝均审计为 failed，记录 rollback_failed 或 untrusted 及 phaseBefore、phaseAfter。

CLI 异常、超时或 marker 丢失时，已预写的用户空间改写为 recovery_required（unknown/null）。CLI 已返回尝试但结果不确定时保留 true/null。恢复记录的 ownership 为 unknown。写入 recovery_required 或 delegated 后须回读内容一致。CLI 异常后恢复写入失败或无法确认时，不能假定未接管，也不重试交还，直接通过 failClosed 返回 rollback_failed 并标记 untrusted。

进程硬崩溃或恢复写入失败且无法回滚时，untrusted 硬拒绝操作，需人工核对控制权。标记只在进程内共享，确认绑定文件已删除才在当前进程解除。重启会丢失内存标记，但重新取得锁后发现用户空间仍为 attaching，会在 operate 前重新标记 untrusted。仅凭本地记录无法证明实际接管归属。

detach 的锁外查询只定位锁。锁内 CLI 用 listTaskSpaces 核验 ID、Profile、名称和创建者。下表的成功包括实时 user 或 agentDelegatedToUser 时幂等确认，以及实时 agent 经再次核验后 handOff 成功。明确拒绝指创建者不符或缺少交还资格。不确定包括锁内查询异常、marker 丢失、space_changed、控制权未知或 handOff 未确认。

| detach 前阶段 | 成功且写入确认 | 已交还但写入未确认 | 明确拒绝 | 不确定且恢复写入确认 | 恢复写入未确认 |
| --- | --- | --- | --- | --- | --- |
| attaching（仅自建空间可跨调用恢复） | delegated | untrusted | attaching | recovery_required | untrusted |
| attached | delegated | untrusted | attached | recovery_required | untrusted |
| recovery_required | delegated | untrusted | recovery_required | recovery_required | untrusted |
| delegated（只核验，不写入） | delegated | — | delegated | delegated | — |

两种模式的 detach 在实时控制权为 user 或 agentDelegatedToUser 时均按已归用户处理，返回成功并审计 completed。显式或自动交还、幂等确认后，若 delegated 保存或回读确认失败，立即锁定为进程内 untrusted，返回 persisted_after_handoff_unknown 并审计 failed，不再写 recovery_required。需人工核对后清理绑定文件或重启，重启本身不会修复旧文件。

显式 detach、release、stop 和异常自动交还都在 release 内重新读取实时身份、Profile 和控制权，统一通过 canHandOff 才调用 handOff。必须实时为 agent 且阶段不是 delegated。managed-task 要求已登记为 Agent 自建。user-space 还要求 claimAttempted 为 true 或 unknown 且 claimSucceeded 不为 false。本次调用预写的 attaching 可以在接管核验后自动交还，跨调用残留的用户空间 attaching 一律拒绝。delegated 只核验，任何结果均不改绑定、不 handOff。锁内 CLI 抛错或无法确认仍由用户持有时可返回 delegated_unknown。

managed-task 的 detach 只交还控制权，绝不调用 finish。恢复关闭链为 detach → resume → close。仅主 Agent 可凭已有 delegated 记录 resume，cloud-viewer 收到 resume_denied。自建空间实时为 agentDelegatedToUser 时调用 takeOverTaskSpace，为 agent 时调用 taskSpace。重新筛选唯一标签并恢复 attached 后才可按原条件 close。

成员 audit.jsonl 记录 started、completed 或 failed、actor、mode、接管归因字段、空间、Profile、前后控制权、锁内阶段 phaseBefore 和 phaseAfter、标签、主机及业务状态。拒绝记 failed，摘要最多 2000 字，不记录填写值。审计无法开始时禁止接管，仍可 detach。完成审计失败时按下表处理。锁定后尝试补记 failed，审计仍不可写时在正文提示补记失败。

| 完成审计失败后的绑定复核 | 终态 |
| --- | --- |
| attached | 恢复写入确认后为 recovery_required，否则锁定为 untrusted |
| 显式或自动交还成功、幂等确认已归用户，复核为同一空间的合法 delegated（含 managed-task） | 即使业务失败也保持 delegated，返回 audit_failed，ownershipAfter 保留实测的 user 或 agentDelegatedToUser，正文仅为「审计写入失败。」 |
| 审计前回读或失败后复核抛错、文件缺失、格式或空间身份无效，或与锁内预期绑定不一致且无法确认合法 delegated | 锁定为 untrusted，返回硬错误。锁定时已缺失的文件持续缺失不会解锁 |

结果不确定时 ownershipAfter 记 unknown。原生工具及 Codex MCP 的运行记录在摘要前将 ego_browser 输入 value 替换为 [redacted]，URL 仅留 origin 和 pathname。
